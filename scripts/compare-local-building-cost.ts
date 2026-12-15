import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { TilePackSqliteStore } from '../src/server/tiles/TilePackSqliteStore';
import {
  computeDecodedTileGeometryStats,
  getInstancedBatchTriangleCount,
} from '../src/world/tiling/TileGeometryStats';
import {
  createRegionalMosaicPlan,
  type RegionalMosaicIndex,
} from '../src/world/tiling/RegionalMosaicPlan';
import type { DecodedTilePayload, TileManifestEntry } from '../src/world/tiling/TilePackContract';

type Counts = Record<string, number>;
function inc(c: Counts, k: string, n: number) {
  c[k] = (c[k] ?? 0) + n;
}
export function geometryCost(t: DecodedTilePayload, m: TileManifestEntry) {
  const g = computeDecodedTileGeometryStats(t, 'lod0');
  const counts: Counts = {
    manifest: m.triCount,
    header: t.totalTriangles,
    decoded: g.totalTriangles,
    static: g.staticTriangles,
    instanced: g.instancedTriangles,
    instances: g.totalInstances,
    manifestVertices: m.vertexCount,
    headerVertices: t.totalVertices,
    decodedVertices: g.totalVertices,
    compressedBytes: m.compressedBytes,
    rawBytes: m.rawBytes,
    buildingBatches: g.byLayer.buildings?.meshCount ?? 0,
    nonBuilding: g.totalTriangles - (g.byLayer.buildings?.triangles ?? 0),
    decodedMinusHeader: g.totalTriangles - t.totalTriangles,
    headerMinusManifest: t.totalTriangles - m.triCount,
  };
  for (const [layer, s] of Object.entries(g.byLayer)) {
    counts['triangles.' + layer] = s.triangles;
    counts['vertices.' + layer] = s.vertices;
  }
  for (const b of t.instancedBatches)
    inc(counts, 'prototype.' + b.prototypeKind, getInstancedBatchTriangleCount(b));
  return counts;
}

function open(file: string) {
  const raw: RegionalMosaicIndex = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (raw.schemaVersion !== 1 || raw.consolidation) throw Error('Use original LOD0 mosaics');
  return { raw, base: path.dirname(file), plan: createRegionalMosaicPlan(raw.config) };
}
function read(input: ReturnType<typeof open>, target: Set<string>) {
  const { raw, base, plan } = input;
  const totals: Counts = {},
    tiles = new Map<string, { counts: Counts; origin: string }>();
  const volumes = new Set<string>();
  let policy = '';
  for (const shard of plan.shards) {
    const selected = shard.grid.tiles.filter((t) => target.has(t.id));
    if (!selected.length) continue;
    const ref = raw.shards.find((s) => s.id === shard.id);
    if (!ref) throw Error('Missing shard ' + shard.id);
    const pack = new TilePackSqliteStore(path.resolve(base, ref.file), {
      expectedSnapshotId: raw.snapshotId,
      expectedSourceSha256: raw.sourceSha256,
    });
    try {
      const meta = pack.getMetadata();
      const settings = JSON.stringify([
        meta.projectionId,
        meta.lodPolicyHash,
        meta.bakeSchemaVersion,
        meta.tileSizeMeters,
        meta.collarMeters,
      ]);
      if (
        (policy && policy !== settings) ||
        meta.tileSizeMeters !== raw.config.tileSizeMeters ||
        meta.collarMeters !== raw.config.collarMeters
      )
        throw Error('Mixed pack settings');
      policy = settings;
      for (const tile of selected) {
        const { tx, ty, id } = tile;
        const m = pack.getManifestEntry(0, tx, ty),
          t = pack.getTileDecoded(0, tx, ty);
        if (
          !m ||
          !t ||
          t.tx !== tx ||
          t.ty !== ty ||
          tiles.has(id) ||
          m.minEasting !== tile.utmBounds.minEasting ||
          m.minNorthing !== tile.utmBounds.minNorthing ||
          m.maxEasting !== tile.utmBounds.maxEasting ||
          m.maxNorthing !== tile.utmBounds.maxNorthing
        )
          throw Error('Tile mismatch ' + id);
        const counts = geometryCost(t, m);
        const ids = new Set<string>();
        for (const mesh of t.meshes.filter((m) => m.layer === 'buildings')) {
          const indices = mesh.faceRanges.map((r) => r.infoIdx);
          if (mesh.singleFeatureIdx >= 0) indices.push(mesh.singleFeatureIdx);
          for (const i of indices) ids.add(t.featureInfos[i].id);
        }
        for (const fid of ids) volumes.add(fid);
        counts.buildingFragments = ids.size;
        tiles.set(id, { counts, origin: [meta.minTx, meta.minTy].join('/') });
        for (const [k, v] of Object.entries(counts)) inc(totals, k, v);
      }
    } finally {
      pack.close();
    }
  }
  if (tiles.size !== target.size) throw Error('Incomplete matched coverage');
  totals.buildingVolumes = volumes.size;
  return { policy, totals, tiles };
}
export function compareMosaics(candidatePath: string, baselinePath: string) {
  const a = open(candidatePath),
    b = open(baselinePath);
  const signature = ({ raw: r }: ReturnType<typeof open>) =>
    JSON.stringify([
      r.snapshotId,
      r.sourceSha256,
      r.config.tileSizeMeters,
      r.config.contextMarginMeters,
      r.config.collarMeters,
      r.config.shardCols ?? r.config.shardDimension,
      r.config.shardRows ?? r.config.shardDimension,
    ]);
  if (signature(a) !== signature(b)) throw Error('Incompatible snapshot or bake configuration');
  const ids = new Set(a.plan.grid.tiles.map((t) => t.id));
  const candidate = read(a, ids),
    baseline = read(b, ids);
  if (candidate.policy !== baseline.policy) throw Error('Incompatible pack metadata');
  const delta: Counts = {};
  for (const k of new Set([...Object.keys(candidate.totals), ...Object.keys(baseline.totals)]))
    delta[k] = (candidate.totals[k] ?? 0) - (baseline.totals[k] ?? 0);
  const differences = [...ids].map((id) => {
    const x = candidate.tiles.get(id)!,
      y = baseline.tiles.get(id)!;
    return {
      id,
      sameShardOrigin: x.origin === y.origin,
      nonBuildingDelta: x.counts.nonBuilding - y.counts.nonBuilding,
    };
  });
  return {
    matchedTiles: ids.size,
    bounds: a.plan.grid.studyUtmBounds,
    policy: candidate.policy,
    differentShardOrigins: differences.filter((t) => !t.sameShardOrigin).length,
    baseline: baseline.totals,
    candidate: candidate.totals,
    delta,
    nonBuildingChanges: differences
      .filter((t) => t.nonBuildingDelta !== 0)
      .sort((a, b) => Math.abs(b.nonBuildingDelta) - Math.abs(a.nonBuildingDelta)),
  };
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  if (process.argv.length !== 4) throw Error('Expected candidate and baseline mosaic.json paths');
  console.log(JSON.stringify(compareMosaics(process.argv[2], process.argv[3]), null, 2));
}
