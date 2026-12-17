import fs from "node:fs";
import os from "node:os";
import { gzipSync } from "node:zlib";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import * as T from "three";
import {
  GeometryBuilder,
  resolveInspectedFeature,
} from "./src/world/GeometryBuilder.ts";
import { MAP_THEMES } from "./src/styles/mapThemes.ts";
import { createAlignedStudyGrid } from "./src/world/tiling/TileGrid.ts";
import {
  encodeBuiltTileToBinary,
  decodeTileBinary,
} from "./src/world/tiling/TileBinaryCodec.ts";
import { ThemeMaterialRegistry } from "./src/world/tiling/ThemeMaterialRegistry.ts";
import { reconstructTileSceneFromDecoded } from "./src/world/tiling/TileSceneReconstructor.ts";
const [, , root, mode] = process.argv;
const read = (name) => JSON.parse(fs.readFileSync(root + "/" + name + ".json"));
const now = () => performance.now();
function makeShell(s) {
  if (!s) return null;
  const g = new T.BufferGeometry(),
    cap = s.RoofSurface.concat(s.GroundSurface),
    wall = s.WallSurface;
  const p = new T.Float32BufferAttribute(cap.concat(wall), 3);
  assert(p.array.every(Number.isFinite));
  g.setAttribute("position", p);
  g.setAttribute("uv", new T.BufferAttribute(new Float32Array(p.count * 2), 2));
  g.addGroup(0, cap.length / 3, 0);
  g.addGroup(cap.length / 3, wall.length / 3, 1);
  g.computeVertexNormals();
  return g;
}
function distribution(counts) {
  const a = Object.values(counts).sort((a, b) => a - b);
  return [
    a.length,
    ...[0, 0.5, 0.95, 1].map((q) => a[Math.floor((a.length - 1) * q)]),
  ];
}
function surface(p, idx, start, end) {
  const a = new T.Vector3(),
    b = new T.Vector3(),
    c = new T.Vector3();
  let total = 0;
  for (let j = start * 3; j < end * 3; j += 3) {
    for (const [k, v] of [a, b, c].entries())
      v.fromArray(p, 3 * (idx?.[j + k] ?? j + k));
    total += b.sub(a).cross(c.sub(a)).length() / 2;
  }
  return total;
}
const results = {},
  all = {},
  digest = createHash("sha256");
const registry = new ThemeMaterialRegistry();
for (const [site, centerLonLat] of Object.entries(read("sites"))) {
  const grid = createAlignedStudyGrid({
    name: site,
    centerLonLat,
    cols: 2,
    rows: 2,
    tileSizeMeters: 1024,
  });
  const buildings = read(site + ".selected"),
    counts = {},
    slots = new Set();
  const m = (results[site] = {
    bakeMs: 0,
    loadMs: 0,
    decodeMs: 0,
    reconstructMs: 0,
    bytes: 0,
    gzip: 0,
    vertices: 0,
    triangles: 0,
    batches: 0,
    draws: 0,
    attributesBytes: 0,
    tiles: 0,
  });
  const areas = {},
    tiles = {};
  const start = now();
  const shells = mode === "candidate" ? read(site + ".shells") : {};
  m.prepareMs = now() - start;
  globalThis.importedShell = (id) => makeShell(shells[id]);
  const owners = new Map();
  for (const b of buildings) {
    owners.set(b.id, b.parentId || b.sourceFeatureId);
    if (shells[b.id])
      b.height = Math.max(
        ...shells[b.id].RoofSurface.filter((_, i) => i % 3 === 1),
      );
  }
  const data = {
    regionName: site,
    centerLonLat,
    buildings,
    roads: [],
    railways: [],
    waterBodies: [],
    linearWaterways: [],
    water: [],
    parks: [],
    landuse: [],
    barriers: [],
    landmarks: [],
    bounds: {
      minX: -1024,
      maxX: 1024,
      minZ: -1024,
      maxZ: 1024,
      widthMeters: 2048,
      depthMeters: 2048,
    },
  };
  for (const [i, tile] of grid.tiles.entries()) {
    let t = now();
    const scene = new GeometryBuilder({
      clipBuildingMeshes: true,
      tileClipBounds: tile.localBounds,
    }).buildScene(data, MAP_THEMES.tactical);
    scene.groundMesh = new T.Group();
    const bytes = encodeBuiltTileToBinary({ tile, scene });
    m.bakeMs += now() - t;
    digest.update(bytes);
    const file = root + "/" + site + "-" + mode + "-" + i + ".bin";
    fs.writeFileSync(file, bytes);
    m.bytes += bytes.length;
    m.gzip += gzipSync(bytes).length;
    t = now();
    const raw = new Uint8Array(fs.readFileSync(file));
    m.loadMs += now() - t;
    t = now();
    const d = decodeTileBinary(raw);
    m.decodeMs += now() - t;
    t = now();
    const rebuilt = reconstructTileSceneFromDecoded(d, {
      materialRegistry: registry,
      placementMode: "study-world-mesh-offset",
    });
    m.reconstructMs += now() - t;
    if (d.meshes.length) m.tiles++;
    rebuilt.scene.buildingsGroup.traverse((o) => {
      if (!o.isMesh) return;
      const info = resolveInspectedFeature({ object: o, faceIndex: 0 });
      assert(info && owners.has(info.id), "unpickable batch");
    });
    for (const g of d.meshes) {
      assert.equal(g.layer, "buildings");
      assert(
        g.positions.every(Number.isFinite) && g.normals.every(Number.isFinite),
      );
      m.batches++;
      m.draws += g.groups.length || 1;
      g.materialSlotKeys.forEach((k) => slots.add(k));
      m.vertices += g.positions.length / 3;
      m.attributesBytes += [
        "positions",
        "normals",
        "uvs",
        "indices",
        "colors",
      ].reduce((n, k) => n + (g[k]?.byteLength || 0), 0);
      const n = (g.indices || g.positions).length / (g.indices ? 3 : 9);
      m.triangles += n;
      let covered = 0;
      for (const r of g.faceRanges) {
        const info = d.featureInfos[r.infoIdx],
          id = owners.get(info.id);
        assert(id && info.sourceFeatureId);
        assert.equal(
          info.osmTags?.["_3d:height"] === "3DBAG",
          !!shells[info.id],
        );
        assert.equal(r.startFace, covered);
        covered = r.endFace;
        if (shells[info.id]) {
          const id = info.id;
          areas[id] =
            (areas[id] || 0) +
            surface(g.positions, g.indices, r.startFace, r.endFace);
          (tiles[id] ??= new Set()).add(i);
        }
        counts[id] = (counts[id] || 0) + r.endFace - r.startFace;
      }
      assert.equal(covered, n);
    }
  }
  m.crossingImports = Object.values(tiles).filter((t) => t.size > 1).length;
  for (const [id, shell] of Object.entries(shells)) {
    const area = Object.values(shell).reduce(
      (n, p) => n + surface(p, null, 0, p.length / 9),
      0,
    );
    assert(
      Math.abs(area - areas[id]) <= Math.max(0.01, area * 0.00001),
      id + " area " + area + " vs " + areas[id],
    );
  }
  m.slots = [...slots].sort();
  m.distribution = distribution(counts);
  assert.deepEqual(
    Object.keys(counts).sort(),
    [...new Set(owners.values())].sort(),
  );
  Object.assign(all, counts);
  console.log(site, m.triangles, m.batches);
}
const total = {};
for (const k of Object.keys(Object.values(results)[0]))
  if (typeof results.station[k] === "number")
    total[k] = Object.values(results).reduce((s, m) => s + m[k], 0);
total.distribution = distribution(all);
total.slots = [...new Set(Object.values(results).flatMap((m) => m.slots))];
fs.writeFileSync(
  root + "/" + mode + ".json",
  JSON.stringify(
    {
      mode,
      node: process.version,
      cpu: os.cpus()[0].model,
      os: os.release(),
      peakRssKiB: process.resourceUsage().maxRSS,
      sha256: digest.digest("hex"),
      total,
      results,
    },
    null,
    2,
  ),
);
