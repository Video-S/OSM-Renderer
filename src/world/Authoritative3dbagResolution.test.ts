import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { deflateSync } from 'node:zlib';
import * as T from 'three';
import { convertBuildingMembers } from '../server/osm/OverijsselOsmStore';
import { BagProvider, type BagAuditEntry } from '../server/tiles/BagProvider';
import {
  bakeStudyRegionTilesToSqlite,
  disposeIngestedStudyRegionPlans,
} from '../server/tiles/OfflineHengeloTileBaker';
import { TilePackSqliteStore } from '../server/tiles/TilePackSqliteStore';
import { createAlignedStudyGrid } from './tiling/TileGrid';
import { ingestCanonicalStudyGeoJson } from './tiling/TiledStudyPipeline';
import { reconstructTileSceneFromDecoded } from './tiling/TileSceneReconstructor';
import { ThemeMaterialRegistry } from './tiling/ThemeMaterialRegistry';
import { resolveInspectedFeature } from './GeometryBuilder';

const anchor = createAlignedStudyGrid({
  name: 'tkt056-v8',
  centerLonLat: [6.89, 52.22],
  cols: 2,
  rows: 2,
  tileSizeMeters: 1024,
});
const { originEasting: E, originNorthing: N } = anchor.projection;
const SHA = 'c'.repeat(64);

function rectRing(x0: number, z0: number, x1: number, z1: number): [number, number][] {
  return [
    [x0, z0],
    [x1, z0],
    [x1, z1],
    [x0, z1],
    [x0, z0],
  ];
}

function polyArea(rings: [number, number][][]): number {
  const ringArea = (ring: [number, number][]) => {
    let s = 0;
    for (let i = 0; i < ring.length; i++) {
      const a = ring[i];
      const b = ring[(i + 1) % ring.length];
      s += a[0] * b[1] - b[0] * a[1];
    }
    return Math.abs(s) * 0.5;
  };
  if (!rings.length) return 0;
  let total = ringArea(rings[0]);
  for (let i = 1; i < rings.length; i++) total -= ringArea(rings[i]);
  return Math.max(0, total);
}

function toGeoPolygon(rings: [number, number][][], id: string, properties: Record<string, unknown>) {
  return {
    type: 'Feature' as const,
    id,
    properties,
    geometry: {
      type: 'Polygon' as const,
      coordinates: rings.map((r) => r.map(([x, z]) => anchor.projection.toGeo(x, z))),
    },
  };
}

/** Build Overpass-style node + way elements for a closed local ring. */
function makeOverpassWay(
  wayId: number,
  ringLocal: [number, number][],
  tags: Record<string, string>,
  nextNodeId: { value: number },
) {
  const nodes: Array<{ type: 'node'; id: number; lat: number; lon: number }> = [];
  const nodeIds: number[] = [];
  // Drop duplicate closing point for node creation, then close with first node ID
  for (let i = 0; i < ringLocal.length - 1; i++) {
    const id = nextNodeId.value++;
    const [lon, lat] = anchor.projection.toGeo(ringLocal[i][0], ringLocal[i][1]);
    nodes.push({ type: 'node', id, lat, lon });
    nodeIds.push(id);
  }
  nodeIds.push(nodeIds[0]);
  return {
    nodes,
    way: {
      type: 'way' as const,
      id: wayId,
      nodes: nodeIds,
      tags,
    },
  };
}

function buildBoxMeshFromRings(ringsLocal: [number, number][][], height: number) {
  const utmRings = ringsLocal.map((ring) => ring.map(([x, z]) => [E + x, z - N] as [number, number]));
  const walls: number[] = [];
  for (const r of utmRings) {
    for (let i = 0; i < r.length - 1; i++) {
      const a = r[i];
      const b = r[i + 1];
      walls.push(
        a[0], 0, a[1],
        a[0], height, a[1],
        b[0], 0, b[1],
        b[0], 0, b[1],
        a[0], height, a[1],
        b[0], height, b[1],
      );
    }
  }
  const outer = utmRings[0];
  const pts: T.Vector2[] = [
    ...outer.slice(0, -1).map(([x, z]) => new T.Vector2(x, z)),
    ...utmRings.slice(1).flatMap((h) => h.slice(0, -1).map(([x, z]) => new T.Vector2(x, z))),
  ];
  const faces = T.ShapeUtils.triangulateShape(
    outer.slice(0, -1).map(([x, z]) => new T.Vector2(x, z)),
    utmRings.slice(1).map((h) => h.slice(0, -1).map(([x, z]) => new T.Vector2(x, z))),
  );
  const roof: number[] = [];
  const ground: number[] = [];
  for (const [ia, ib, ic] of faces) {
    const pa = pts[ia];
    const pb = pts[ib];
    const pc = pts[ic];
    roof.push(pa.x, height, pa.y, pc.x, height, pc.y, pb.x, height, pb.y);
    ground.push(pa.x, 0, pa.y, pb.x, 0, pb.y, pc.x, 0, pc.y);
  }
  return {
    outline: utmRings,
    mesh: {
      RoofSurface: roof,
      GroundSurface: ground,
      WallSurface: walls,
    },
  };
}

/**
 * Builds a genuine stepped 3DBAG mesh with an 18 m main hall [0..28, 0..20]
 * and an adjoining 48 m tower [28..36, 4..16].
 */
function buildSteppedChurchMesh() {
  const hall = buildBoxMeshFromRings([rectRing(0, 0, 28, 20)], 18);
  const tower = buildBoxMeshFromRings([rectRing(28, 4, 36, 16)], 48);
  const unionOutlineLocal: [number, number][] = [
    [0, 0],
    [28, 0],
    [28, 4],
    [36, 4],
    [36, 16],
    [28, 16],
    [28, 20],
    [0, 20],
    [0, 0],
  ];
  const utmOutline = [unionOutlineLocal.map(([x, z]) => [E + x, z - N] as [number, number])];
  return {
    outline: utmOutline,
    height: 48,
    mesh: {
      RoofSurface: [...hall.mesh.RoofSurface, ...tower.mesh.RoofSurface],
      GroundSurface: [...hall.mesh.GroundSurface, ...tower.mesh.GroundSurface],
      WallSurface: [...hall.mesh.WallSurface, ...tower.mesh.WallSurface],
    },
  };
}

interface BagRowSpec {
  id: string;
  status: string;
  lod?: string;
  height?: number;
  ringsLocal?: [number, number][][];
  customBuilt?: {
    outline: [number, number][][];
    height: number;
    mesh: { RoofSurface: number[]; GroundSurface: number[]; WallSurface: number[] };
  };
  providerOverlaps?: Array<{ other: string; areaM2: number }>;
  screenCrossings?: Array<{ kind: string; id: string; areaM2: number }>;
}

function createScreenedBagDb(
  dir: string,
  rows: BagRowSpec[],
  screenPolicy: 'plan-v2' | 'plan-v3' | 'plan-v4' = 'plan-v4',
  ambiguousIds: string[] = [],
): string {
  const file = path.join(dir, `bag-${screenPolicy}-${Math.random().toString(36).slice(2, 8)}.sqlite`);
  const db = new DatabaseSync(file);
  db.exec(
    'create table metadata(info); create table buildings(id text primary key, x real, Xmax real, z real, Zmax real, status text, payload blob); create table ambiguous(id text primary key)',
  );
  db.prepare('insert into metadata values(?)').run(
    JSON.stringify({
      format: 1,
      osm: SHA,
      preparePolicy: 'prepare-v3',
      screen: { policy: screenPolicy },
      manifest: { release: 'tkt056-v8-fixture', bounds: [E - 8192, N - 8192, E + 8192, N + 8192] },
    }),
  );
  const ins = db.prepare('insert into buildings values(?,?,?,?,?,?,?)');
  for (const row of rows) {
    const built = row.customBuilt ?? (row.ringsLocal ? buildBoxMeshFromRings(row.ringsLocal, row.height ?? 12) : undefined);
    const height = row.customBuilt?.height ?? row.height ?? 12;
    const payloadObj: Record<string, unknown> = {
      lod: row.lod ?? (['2.2', '1.3', '1.2'].includes(row.status) ? row.status : '2.2'),
      height,
      quality: { b3_h_maaiveld: 20 },
      attempts: {},
    };
    let minX = NaN;
    let maxX = NaN;
    let minZ = NaN;
    let maxZ = NaN;
    if (built) {
      payloadObj.outline = built.outline;
      payloadObj.mesh = built.mesh;
      minX = Infinity;
      maxX = -Infinity;
      minZ = Infinity;
      maxZ = -Infinity;
      for (const ring of built.outline) {
        for (const [ux, uz] of ring) {
          if (ux < minX) minX = ux;
          if (ux > maxX) maxX = ux;
          if (uz < minZ) minZ = uz;
          if (uz > maxZ) maxZ = uz;
        }
      }
    }
    if (row.providerOverlaps) payloadObj.providerOverlaps = row.providerOverlaps;
    if (row.screenCrossings) payloadObj.screenCrossings = row.screenCrossings;
    ins.run(
      row.id,
      Number.isFinite(minX) ? minX : null,
      Number.isFinite(maxX) ? maxX : null,
      Number.isFinite(minZ) ? minZ : null,
      Number.isFinite(maxZ) ? maxZ : null,
      row.status,
      deflateSync(JSON.stringify(payloadObj)),
    );
  }
  const insAmb = db.prepare('insert into ambiguous values(?)');
  for (const id of ambiguousIds) insAmb.run(id);
  db.close();
  return file;
}

function ingestAndBakeAuthoritative(
  geojson: { type: 'FeatureCollection'; features: any[] },
  dbFile: string,
  outPath: string,
  grid = anchor,
) {
  const bag = new BagProvider(dbFile, SHA, 1024, { selectionPolicy: 'authoritative' });
  let audit: BagAuditEntry[] = [];
  const ingested = ingestCanonicalStudyGeoJson(geojson, grid, {
    resolveBuildingPhysics: (all, runProcedural) => {
      const out = bag.resolveAuthoritative(all, grid, runProcedural);
      audit = out.audit;
      return out.resolved;
    },
  });
  const identity = bag.identity;
  bag.close();

  bakeStudyRegionTilesToSqlite({
    ingested,
    outPath,
    providerIdentity: identity,
    snapshotId: 'synthetic',
    sourceSha256: SHA,
  });

  const buildings = ingested.data.buildings;
  disposeIngestedStudyRegionPlans(ingested);

  const store = new TilePackSqliteStore(outPath, {
    allowCustomSnapshot: true,
    expectedSnapshotId: 'synthetic',
    expectedSourceSha256: SHA,
  });
  const entries = store.listManifestEntries(0);
  const registry = new ThemeMaterialRegistry();

  let totalBuildingTriangles = 0;
  let maxBuildingY = -Infinity;
  const inspectedFeatureIds = new Set<string>();
  const meshDetails: Array<{
    name: string;
    vertices: Array<[number, number, number]>;
    triangles: Array<[[number, number, number], [number, number, number], [number, number, number]]>;
    inspected: Array<{ id: string; sourceFeatureId?: string; sourceFeatureIds?: string[] }>;
  }> = [];

  for (const entry of entries) {
    const decoded = store.getTileDecoded(0, entry.tx, entry.ty);
    if (!decoded) continue;
    const recon = reconstructTileSceneFromDecoded(decoded, {
      materialRegistry: registry,
      placementMode: 'study-world-mesh-offset',
    });
    const bGroup = recon.scene.buildingsGroup;
    bGroup.position.set(
      grid.projection.originEasting - E,
      0,
      N - grid.projection.originNorthing,
    );
    bGroup.updateMatrixWorld(true);
    bGroup.traverse((obj) => {
      const m = obj as T.Mesh;
      if (!m.isMesh || !m.geometry?.attributes?.position) return;
      const pos = m.geometry.attributes.position;
      const idx = m.geometry.index;
      const triCount = idx ? idx.count / 3 : pos.count / 3;
      totalBuildingTriangles += triCount;

      const verts: Array<[number, number, number]> = [];
      const v = new T.Vector3();
      for (let i = 0; i < pos.count; i++) {
        v.fromBufferAttribute(pos, i).applyMatrix4(m.matrixWorld);
        verts.push([v.x, v.y, v.z]);
        if (v.y > maxBuildingY) maxBuildingY = v.y;
      }

      const tris: Array<[[number, number, number], [number, number, number], [number, number, number]]> = [];
      const inspected: Array<{ id: string; sourceFeatureId?: string; sourceFeatureIds?: string[] }> = [];
      const seenInspected = new Set<string>();
      for (let f = 0; f < triCount; f++) {
        const i0 = idx ? idx.getX(f * 3) : f * 3;
        const i1 = idx ? idx.getX(f * 3 + 1) : f * 3 + 1;
        const i2 = idx ? idx.getX(f * 3 + 2) : f * 3 + 2;
        tris.push([verts[i0], verts[i1], verts[i2]]);
        const info = resolveInspectedFeature({ object: m, faceIndex: f });
        if (info && !seenInspected.has(info.id)) {
          seenInspected.add(info.id);
          inspected.push({
            id: info.id,
            sourceFeatureId: info.sourceFeatureId,
            sourceFeatureIds: info.sourceFeatureIds,
          });
          inspectedFeatureIds.add(info.id);
          if (info.sourceFeatureId) inspectedFeatureIds.add(info.sourceFeatureId);
          for (const sid of info.sourceFeatureIds ?? []) inspectedFeatureIds.add(sid);
        }
      }
      meshDetails.push({ name: m.name, vertices: verts, triangles: tris, inspected });
    });
    recon.dispose();
  }
  registry.dispose();
  store.close();

  return {
    identity,
    audit,
    buildings,
    totalBuildingTriangles,
    maxBuildingY,
    inspectedFeatureIds,
    meshDetails,
  };
}

test('Case 1. Moving sole ref:bag from commercial outline way to type=building relation renders the exact same 14 m LoD 2.2 shell once', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tkt056-v8-c1-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const ref = '0153100000100001';
  const dbFile = createScreenedBagDb(dir, [
    { id: ref, status: '2.2', height: 14, ringsLocal: [rectRing(0, 0, 24, 16)] },
  ]);

  const buildPayload = (refOnRelation: boolean) => {
    const nextNode = { value: 1000 };
    const outline = makeOverpassWay(
      101,
      rectRing(0, 0, 24, 16),
      refOnRelation ? { building: 'commercial', name: 'Market Hall' } : { building: 'commercial', name: 'Market Hall', 'ref:bag': ref },
      nextNode,
    );
    const part = makeOverpassWay(
      102,
      rectRing(2, 2, 22, 14),
      { 'building:part': 'yes', height: '8' },
      nextNode,
    );
    const rel = {
      type: 'relation' as const,
      id: 901,
      tags: refOnRelation ? { type: 'building', building: 'commercial', 'ref:bag': ref } : { type: 'building', building: 'commercial' },
      members: [
        { type: 'way', ref: 101, role: 'outline' },
        { type: 'way', ref: 102, role: 'part' },
      ],
    };
    return convertBuildingMembers({
      elements: [...outline.nodes, ...part.nodes, outline.way, part.way, rel],
    });
  };

  const onWay = ingestAndBakeAuthoritative(buildPayload(false), dbFile, path.join(dir, 'on-way.sqlite'));
  const onRel = ingestAndBakeAuthoritative(buildPayload(true), dbFile, path.join(dir, 'on-rel.sqlite'));

  assert.equal(onWay.buildings.length, 1, 'Way-tagged ref:bag must emit exactly 1 building');
  assert.equal(onRel.buildings.length, 1, 'Relation-tagged ref:bag must emit exactly 1 building');
  assert.ok(onWay.buildings[0].importedShell, 'Way-tagged building must import 3DBAG shell');
  assert.ok(onRel.buildings[0].importedShell, 'Relation-tagged building must import 3DBAG shell');
  assert.equal(onWay.audit.find((a) => a.source === '2.2')?.ref, ref);
  assert.equal(onRel.audit.find((a) => a.source === '2.2')?.ref, ref);
  assert.equal(onRel.totalBuildingTriangles, onWay.totalBuildingTriangles, 'Both must decode to identical triangle count');
  assert.ok(Math.abs(onWay.maxBuildingY - 14) < 0.05 && Math.abs(onRel.maxBuildingY - 14) < 0.05, 'Both must decode to 14 m height');
  assert.ok(onRel.inspectedFeatureIds.has('way/101'), 'Picking must preserve outline way ID');
  assert.ok(onRel.inspectedFeatureIds.has('relation/901'), 'Picking must preserve type=building relation ID');
  assert.ok(onRel.inspectedFeatureIds.has('way/102'), 'Picking must preserve absorbed part way ID');
});

test('Case 2. Moving sole ref:bag from multipolygon relation to sole outer way preserves link and renders same 14 m LoD 2.2 shell', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tkt056-v8-c2-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const ref = '0153100000100002';
  const dbFile = createScreenedBagDb(dir, [
    { id: ref, status: '2.2', height: 14, ringsLocal: [rectRing(0, 0, 30, 24), rectRing(10, 8, 20, 16)] },
  ]);

  const buildPayload = (refOnOuterWay: boolean) => {
    const nextNode = { value: 2000 };
    const outer = makeOverpassWay(
      201,
      rectRing(0, 0, 30, 24),
      refOnOuterWay ? { building: 'commercial', 'ref:bag': ref } : { building: 'commercial' },
      nextNode,
    );
    const inner = makeOverpassWay(202, rectRing(10, 8, 20, 16), {}, nextNode);
    const mp = {
      type: 'relation' as const,
      id: 902,
      tags: refOnOuterWay
        ? { type: 'multipolygon', building: 'commercial', name: 'Courtyard Block' }
        : { type: 'multipolygon', building: 'commercial', name: 'Courtyard Block', 'ref:bag': ref },
      members: [
        { type: 'way', ref: 201, role: 'outer' },
        { type: 'way', ref: 202, role: 'inner' },
      ],
    };
    return convertBuildingMembers({
      elements: [...outer.nodes, ...inner.nodes, outer.way, inner.way, mp],
    });
  };

  const onRel = ingestAndBakeAuthoritative(buildPayload(false), dbFile, path.join(dir, 'mp-rel.sqlite'));
  const onOuter = ingestAndBakeAuthoritative(buildPayload(true), dbFile, path.join(dir, 'mp-outer.sqlite'));

  assert.equal(onRel.buildings.length, 1);
  assert.equal(onOuter.buildings.length, 1);
  assert.ok(onRel.buildings[0].importedShell);
  assert.ok(onOuter.buildings[0].importedShell, 'Outer-way ref:bag must survive multipolygon conversion and link 3DBAG shell');
  assert.equal(onOuter.totalBuildingTriangles, onRel.totalBuildingTriangles);
  assert.ok(Math.abs(onOuter.maxBuildingY - 14) < 0.05);
  assert.ok(onOuter.inspectedFeatureIds.has('relation/902'), 'Picking must preserve multipolygon relation ID');
  assert.ok(onOuter.inspectedFeatureIds.has('way/201'), 'Picking must preserve outer way ID');
});

test('Case 3. Disconnected OSM polygons (MultiPolygon and multi-outline building relation) with one unambiguous BAG model emit once', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tkt056-v8-c3-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const refMp = '0153100000100003';
  const refRel = '0153100000100004';
  const dbFile = createScreenedBagDb(dir, [
    { id: refMp, status: '2.2', height: 13, ringsLocal: [rectRing(0, 0, 26, 14)] },
    { id: refRel, status: '2.2', height: 15, ringsLocal: [rectRing(60, 0, 86, 14)] },
  ]);

  const nextNode = { value: 3000 };
  // Multipolygon with two disjoint outers
  const mpOut1 = makeOverpassWay(301, rectRing(0, 0, 10, 14), {}, nextNode);
  const mpOut2 = makeOverpassWay(302, rectRing(16, 0, 26, 14), {}, nextNode);
  const mpRel = {
    type: 'relation' as const,
    id: 903,
    tags: { type: 'multipolygon', building: 'yes', 'ref:bag': refMp, name: 'Split Multipolygon' },
    members: [
      { type: 'way', ref: 301, role: 'outer' },
      { type: 'way', ref: 302, role: 'outer' },
    ],
  };

  // type=building relation with two disjoint outline ways
  const bOut1 = makeOverpassWay(303, rectRing(60, 0, 70, 14), { building: 'yes' }, nextNode);
  const bOut2 = makeOverpassWay(304, rectRing(76, 0, 86, 14), { building: 'yes' }, nextNode);
  const bRel = {
    type: 'relation' as const,
    id: 904,
    tags: { type: 'building', building: 'yes', 'ref:bag': refRel, name: 'Split Building Rel' },
    members: [
      { type: 'way', ref: 303, role: 'outline' },
      { type: 'way', ref: 304, role: 'outline' },
    ],
  };

  const geojson = convertBuildingMembers({
    elements: [
      ...mpOut1.nodes, ...mpOut2.nodes, mpOut1.way, mpOut2.way, mpRel,
      ...bOut1.nodes, ...bOut2.nodes, bOut1.way, bOut2.way, bRel,
    ],
  });

  const res = ingestAndBakeAuthoritative(geojson, dbFile, path.join(dir, 'disconnected.sqlite'));
  assert.equal(res.buildings.length, 2, 'Each disconnected logical building must be emitted exactly ONCE (no duplicate extrusion)');
  assert.ok(res.buildings.every((b) => Boolean(b.importedShell)), 'Both disconnected logical buildings must resolve to 3DBAG');
  assert.equal(res.audit.filter((a) => a.reason === 'multi-component').length, 0, 'No blanket multi-component rejection');
  assert.ok(res.inspectedFeatureIds.has('relation/903'));
  assert.ok(res.inspectedFeatureIds.has('way/303'));
  assert.ok(res.inspectedFeatureIds.has('way/304'));
  assert.ok(res.inspectedFeatureIds.has('relation/904'));
});

test('Case 4. Contradictory OSM height=4/min_height=5 and self-intersecting OSM ring survive when linked to valid 3DBAG, but fail on procedural fallback', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tkt056-v8-c4-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const refInterval = '0153100000100005';
  const refBowtie = '0153100000100006';
  const refMissing = '0153100000100099';
  const dbFile = createScreenedBagDb(dir, [
    { id: refInterval, status: '2.2', height: 11, ringsLocal: [rectRing(0, 0, 14, 12)] },
    { id: refBowtie, status: '2.2', height: 9, ringsLocal: [rectRing(30, 0, 44, 12)] },
  ]);

  // Self-intersecting bowtie ring
  const bowtieRing: [number, number][] = [
    [30, 0],
    [44, 12],
    [44, 0],
    [30, 12],
    [30, 0],
  ];
  const bowtieRingMissing: [number, number][] = [
    [90, 0],
    [104, 12],
    [104, 0],
    [90, 12],
    [90, 0],
  ];

  const geojson = {
    type: 'FeatureCollection' as const,
    features: [
      toGeoPolygon([rectRing(0, 0, 14, 12)], 'way/401', {
        building: 'yes',
        height: '4',
        min_height: '5',
        'ref:bag': refInterval,
      }),
      toGeoPolygon([bowtieRing], 'way/402', {
        building: 'yes',
        'ref:bag': refBowtie,
      }),
      // Controls with no valid 3DBAG row -> must be rejected on procedural fallback
      toGeoPolygon([rectRing(60, 0, 74, 12)], 'way/403', {
        building: 'yes',
        height: '4',
        min_height: '5',
        'ref:bag': refMissing,
      }),
      toGeoPolygon([bowtieRingMissing], 'way/404', {
        building: 'yes',
        'ref:bag': refMissing,
      }),
    ],
  };

  const res = ingestAndBakeAuthoritative(geojson, dbFile, path.join(dir, 'invalid-osm.sqlite'));
  const ids = res.buildings.map((b) => b.sourceFeatureId).sort();
  assert.deepEqual(ids, ['way/401', 'way/402'], 'Only 3DBAG-linked buildings survive; unlinked invalid OSM buildings are rejected');
  assert.ok(res.buildings.every((b) => Boolean(b.importedShell)));
  assert.ok(res.totalBuildingTriangles > 0, 'Decoded tiles must contain geometry for surviving 3DBAG buildings');
  assert.ok(Math.abs(res.maxBuildingY - 11) < 0.05);
  assert.ok(res.inspectedFeatureIds.has('way/401'));
  assert.ok(res.inspectedFeatureIds.has('way/402'));
});

test('Case 5. Overlapping unmatched procedural neighbour loses only the 2 m² overlap; invariant to reversed order and independent shard boundaries', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tkt056-v8-c5-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const refMain = '0153100000100007';
  const refThird = '0153100000100008';

  // Place 10 m × 10 m 3DBAG building right up to x = 0 ([-10, 0]) and unmatched neighbour crossing x = 0 ([-0.2, 9.8])!
  // That simultaneously tests the 20 cm × 10 m = 2 m² overlap AND an independently baked West/East shard boundary at x = 0!
  const dbFile = createScreenedBagDb(dir, [
    { id: refMain, status: '2.2', height: 12, ringsLocal: [rectRing(-10, 100, 0, 110)] },
    { id: refThird, status: '2.2', height: 9, ringsLocal: [rectRing(20, 100, 30, 110)] },
  ]);

  const baseFeatures = [
    toGeoPolygon([rectRing(-10, 100, 0, 110)], 'way/501', { building: 'house', 'ref:bag': refMain }),
    toGeoPolygon([rectRing(-0.2, 100, 9.8, 110)], 'way/502', { building: 'shed', height: '8' }),
    toGeoPolygon([rectRing(20, 100, 30, 110)], 'way/503', { building: 'house', 'ref:bag': refThird }),
  ];

  // Forward order
  const fwd = ingestAndBakeAuthoritative(
    { type: 'FeatureCollection', features: baseFeatures },
    dbFile,
    path.join(dir, 'fwd.sqlite'),
  );
  // Reversed order
  const rev = ingestAndBakeAuthoritative(
    { type: 'FeatureCollection', features: [...baseFeatures].reverse() },
    dbFile,
    path.join(dir, 'rev.sqlite'),
  );

  for (const [label, run] of [['forward', fwd], ['reversed', rev]] as const) {
    const bMain = run.buildings.find((b) => b.sourceFeatureId === 'way/501');
    const bNeighbour = run.buildings.find((b) => b.sourceFeatureId === 'way/502');
    const bThird = run.buildings.find((b) => b.sourceFeatureId === 'way/503');
    assert.ok(bMain?.importedShell, `[${label}] 3DBAG building must remain imported and unchanged`);
    assert.ok(Math.abs(polyArea(bMain.physicalGeometry!.footprint) - 100) < 0.05, `[${label}] 3DBAG area must stay 100 m²`);
    assert.ok(bNeighbour && !bNeighbour.importedShell, `[${label}] Unmatched neighbour must remain procedural`);
    const nbArea = polyArea(bNeighbour.physicalGeometry!.footprint);
    assert.ok(
      Math.abs(nbArea - 98) < 0.05,
      `[${label}] Neighbour must lose ONLY the 2 m² overlap (expected 98 m², got ${nbArea})`,
    );
    assert.ok(
      bNeighbour.physicalGeometry!.boundsXZ.minX >= -1e-3 &&
        Math.abs(bNeighbour.physicalGeometry!.boundsXZ.maxX - 9.8) < 1e-2,
      `[${label}] Trimmed neighbour X range must be [0, 9.8], got [${bNeighbour.physicalGeometry!.boundsXZ.minX}, ${bNeighbour.physicalGeometry!.boundsXZ.maxX}]`,
    );
    assert.ok(bThird?.importedShell, `[${label}] Third building must not change source`);
  }
  assert.deepEqual(
    [...fwd.audit].sort((a, b) => a.id.localeCompare(b.id)),
    [...rev.audit].sort((a, b) => a.id.localeCompare(b.id)),
    'Audit decisions must be invariant to reversed input order',
  );

  // Independently baked West (x in [-1024, 0]) and East (x in [0, 1024]) shards at boundary x = 0
  const westGrid = createAlignedStudyGrid({
    name: 'west',
    centerLonLat: anchor.projection.toGeo(-512, 512),
    cols: 1,
    rows: 1,
    tileSizeMeters: 1024,
  });
  const eastGrid = createAlignedStudyGrid({
    name: 'east',
    centerLonLat: anchor.projection.toGeo(512, 512),
    cols: 1,
    rows: 1,
    tileSizeMeters: 1024,
  });

  const westRun = ingestAndBakeAuthoritative(
    { type: 'FeatureCollection', features: baseFeatures },
    dbFile,
    path.join(dir, 'west.sqlite'),
    westGrid,
  );
  const eastRun = ingestAndBakeAuthoritative(
    { type: 'FeatureCollection', features: [...baseFeatures].reverse() },
    dbFile,
    path.join(dir, 'east.sqlite'),
    eastGrid,
  );

  assert.equal(westRun.audit.find((a) => a.id === 'way/501')?.source, '2.2');
  assert.equal(eastRun.audit.find((a) => a.id === 'way/501')?.source, '2.2');
  // In the west shard (x <= 0), way/502's 20 cm protrusion into [-0.2, 0] was trimmed away,
  // so west shard decoded meshes must NOT contain way/502 at all!
  assert.equal(westRun.inspectedFeatureIds.has('way/502'), false, 'West shard must not decode trimmed overlap of way/502');
  assert.equal(eastRun.inspectedFeatureIds.has('way/502'), true, 'East shard must decode trimmed remainder of way/502');
  const eastNeighbour = eastRun.buildings.find((b) => b.sourceFeatureId === 'way/502')!;
  assert.ok(Math.abs(polyArea(eastNeighbour.physicalGeometry!.footprint) - 98) < 0.05, 'East shard must compute exact 98 m² trimmed remainder');
});

test('Case 6. Stepped 3D church mesh (18 m main roof + 48 m tower) decodes both roof heights, walls/roofs, provenance; shorter 3DBAG also remains authoritative', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tkt056-v8-c6-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const refChurch = '0153100000100009';
  const refShort = '0153100000100010';
  const stepped = buildSteppedChurchMesh();

  const dbFile = createScreenedBagDb(dir, [
    { id: refChurch, status: '2.2', customBuilt: stepped },
    // Shorter 3DBAG model (12 m LoD 1.3) vs OSM height=48 -> 3DBAG must STILL win!
    { id: refShort, status: '1.3', lod: '1.3', height: 12, ringsLocal: [rectRing(60, 0, 80, 18)] },
  ]);

  const nextNode = { value: 6000 };
  const churchOutline = makeOverpassWay(601, rectRing(0, 0, 36, 20), { building: 'church', name: 'St. Jacobus', height: '12' }, nextNode);
  const navePart = makeOverpassWay(602, rectRing(0, 0, 28, 20), { 'building:part': 'nave', height: '14' }, nextNode);
  const towerPart = makeOverpassWay(603, rectRing(28, 4, 36, 16), { 'building:part': 'tower', min_height: '15', height: '30' }, nextNode);
  const churchRel = {
    type: 'relation' as const,
    id: 906,
    tags: { type: 'building', building: 'church', 'ref:bag': refChurch },
    members: [
      { type: 'way', ref: 601, role: 'outline' },
      { type: 'way', ref: 602, role: 'part' },
      { type: 'way', ref: 603, role: 'part' },
    ],
  };

  const geojson = convertBuildingMembers({
    elements: [...churchOutline.nodes, ...navePart.nodes, ...towerPart.nodes, churchOutline.way, navePart.way, towerPart.way, churchRel],
  });
  geojson.features.push(
    toGeoPolygon([rectRing(60, 0, 80, 18)], 'way/604', {
      building: 'office',
      height: '48',
      'ref:bag': refShort,
    }),
  );

  const res = ingestAndBakeAuthoritative(geojson, dbFile, path.join(dir, 'stepped-church.sqlite'));
  assert.equal(res.buildings.length, 2, 'Church + shorter office must each emit once');

  let hallMaxRoofY = -Infinity;
  let towerMaxRoofY = -Infinity;
  let shortMaxY = -Infinity;
  let churchRoofTris = 0;
  let churchWallTris = 0;

  for (const mesh of res.meshDetails) {
    for (const [a, b, c] of mesh.triangles) {
      const cx = (a[0] + b[0] + c[0]) / 3;
      const cy = (a[1] + b[1] + c[1]) / 3;
      const maxY = Math.max(a[1], b[1], c[1]);
      const minY = Math.min(a[1], b[1], c[1]);
      const isHorizontalRoof = Math.abs(maxY - minY) < 0.05 && cy > 1;
      const isWall = maxY - minY > 1;

      if (cx >= 0 && cx <= 37) {
        if (isHorizontalRoof) churchRoofTris++;
        if (isWall) churchWallTris++;
        if (isHorizontalRoof && cx < 27.5 && cy > hallMaxRoofY) hallMaxRoofY = cy;
        if (isHorizontalRoof && cx > 28.5 && cy > towerMaxRoofY) towerMaxRoofY = cy;
      }
      if (cx >= 59 && cx <= 81 && maxY > shortMaxY) {
        shortMaxY = maxY;
      }
    }
  }

  assert.ok(Math.abs(hallMaxRoofY - 18) < 0.05, `Expected 18 m main hall roof, got ${hallMaxRoofY}`);
  assert.ok(Math.abs(towerMaxRoofY - 48) < 0.05, `Expected 48 m tower roof, got ${towerMaxRoofY}`);
  assert.ok(churchRoofTris > 0 && churchWallTris > 0, 'Decoded church must contain both wall and roof coverage');
  assert.ok(res.inspectedFeatureIds.has('way/601'), 'Church picking must include outline way');
  assert.ok(res.inspectedFeatureIds.has('relation/906'), 'Church picking must include building relation');
  assert.ok(res.inspectedFeatureIds.has('way/602'), 'Church picking must include absorbed nave part');
  assert.ok(res.inspectedFeatureIds.has('way/603'), 'Church picking must include absorbed tower part');

  // Reversed height disagreement: shorter 12 m 3DBAG model overrides OSM height=48
  assert.ok(Math.abs(shortMaxY - 12) < 0.05, `Shorter 12 m 3DBAG model must remain authoritative over OSM height=48, got ${shortMaxY}`);
  assert.equal(res.audit.find((a) => a.id === 'way/604')?.source, '1.3');
});

test('Case 7. Controls: conflicting ref:bag claims, duplicate owners, irreconcilable 3DBAG-vs-3DBAG overlap with both IDs, version identity bump, and OSM-only route', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tkt056-v8-c7-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const refConflictA = '0153100000100011';
  const refConflictB = '0153100000100012';
  const refDup = '0153100000100013';
  const refClashA = '0153100000100014';
  const refClashB = '0153100000100015';
  const refQuality = '0153100000100016';

  const dbFile = createScreenedBagDb(dir, [
    { id: refConflictA, status: '2.2', height: 10, ringsLocal: [rectRing(0, 0, 12, 12)] },
    { id: refConflictB, status: '2.2', height: 10, ringsLocal: [rectRing(0, 0, 12, 12)] },
    { id: refDup, status: '2.2', height: 10, ringsLocal: [rectRing(30, 0, 42, 12)] },
    { id: refClashA, status: '2.2', height: 10, ringsLocal: [rectRing(80, 0, 94, 12)] },
    { id: refClashB, status: '2.2', height: 10, ringsLocal: [rectRing(90, 0, 104, 12)] },
    { id: refQuality, status: 'quality', height: 10, ringsLocal: [rectRing(130, 0, 142, 12)] },
  ]);

  const nextNode = { value: 7000 };
  // Conflicting ref:bag between outline way and its type=building relation
  const confWay = makeOverpassWay(701, rectRing(0, 0, 12, 12), { building: 'yes', 'ref:bag': refConflictA }, nextNode);
  const confRel = {
    type: 'relation' as const,
    id: 907,
    tags: { type: 'building', building: 'yes', 'ref:bag': refConflictB },
    members: [{ type: 'way', ref: 701, role: 'outline' }],
  };

  const geojson = convertBuildingMembers({
    elements: [...confWay.nodes, confWay.way, confRel],
  });
  geojson.features.push(
    // Two distinct logical buildings claiming same ref:bag
    toGeoPolygon([rectRing(30, 0, 42, 12)], 'way/702', { building: 'house', 'ref:bag': refDup }),
    toGeoPolygon([rectRing(50, 0, 62, 12)], 'way/703', { building: 'house', 'ref:bag': refDup }),
    // Genuine 3DBAG-vs-3DBAG overlap
    toGeoPolygon([rectRing(80, 0, 90, 12)], 'way/704', { building: 'house', 'ref:bag': refClashA }),
    toGeoPolygon([rectRing(92, 0, 102, 12)], 'way/705', { building: 'house', 'ref:bag': refClashB }),
    // Quality-rejected 3DBAG source
    toGeoPolygon([rectRing(130, 0, 142, 12)], 'way/706', { building: 'house', 'ref:bag': refQuality }),
    // Missing 3DBAG source
    toGeoPolygon([rectRing(160, 0, 172, 12)], 'way/707', { building: 'house', 'ref:bag': '0153100000100099' }),
  );

  const res = ingestAndBakeAuthoritative(geojson, dbFile, path.join(dir, 'controls.sqlite'));
  assert.match(res.identity, /^3dbag-v8-auth-/, 'Provider identity must be version-bumped to 3dbag-v8-auth');

  const auditById = new Map(res.audit.map((a) => [a.id, a]));
  assert.equal(auditById.get('way/701')?.reason, 'ambiguous', 'Conflicting outline vs relation ref:bag must be explicit conflict');
  assert.equal(auditById.get('way/702')?.reason, 'ambiguous', 'Duplicate logical owner A must be ambiguous');
  assert.equal(auditById.get('way/703')?.reason, 'ambiguous', 'Duplicate logical owner B must be ambiguous');

  const clashA = auditById.get('way/704');
  const clashB = auditById.get('way/705');
  assert.equal(clashA?.reason, 'conflict');
  assert.equal(clashA?.conflict?.otherId, 'way/705', '3DBAG-vs-3DBAG conflict must surface BOTH source IDs');
  assert.equal(clashB?.reason, 'conflict');
  assert.equal(clashB?.conflict?.otherId, 'way/704', '3DBAG-vs-3DBAG conflict must surface BOTH source IDs');

  assert.equal(auditById.get('way/706')?.reason, 'quality');
  assert.equal(auditById.get('way/707')?.reason, 'unavailable');
  assert.equal(res.buildings.filter((b) => b.importedShell).length, 0, 'All controls must cleanly fall back to OSM');

  // Authoritative requires plan-v4 (rejects plan-v3 cleanly)
  const dbV3 = createScreenedBagDb(dir, [], 'plan-v3');
  assert.throws(
    () => new BagProvider(dbV3, SHA, 1024, { selectionPolicy: 'authoritative' }),
    /plan-v4/,
  );

  // OSM-only route works cleanly with zero 3DBAG files
  const osmOnly = ingestCanonicalStudyGeoJson(geojson, anchor);
  assert.equal(osmOnly.data.buildings.length, 7);
  assert.ok(osmOnly.data.buildings.every((b) => !b.importedShell && b.physicalGeometry?.provider === 'osm'));
  disposeIngestedStudyRegionPlans(osmOnly);
});
