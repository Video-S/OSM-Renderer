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
  const materialSlots = new Set<string>();
  const staticBatchesByLayer: Counts = {};
  const instancedBatchesByLayer: Counts = {};
  const instancesByLayer: Counts = {};
  let physicalPointObjectTris = 0;
  let physicalPointObjectBatches = 0;
  let structuralLandmarkTris = 0;
  let structuralLandmarkBatches = 0;
  for (const mesh of t.meshes) {
    inc(staticBatchesByLayer, mesh.layer, 1);
    for (const slot of mesh.materialSlotKeys) materialSlots.add(slot);
    if (mesh.layer === 'foliage') {
      const meshTris = Math.floor((mesh.indices?.length ?? Math.floor(mesh.positions.length / 3)) / 3);
      if (mesh.name.startsWith('StreetFurniture_')) {
        physicalPointObjectTris += meshTris;
        physicalPointObjectBatches += 1;
      } else if (mesh.name === 'PointLandmarks_3D') {
        structuralLandmarkTris += meshTris;
        structuralLandmarkBatches += 1;
      }
    }
  }
  for (const batch of t.instancedBatches) {
    inc(instancedBatchesByLayer, batch.layer, 1);
    inc(instancesByLayer, batch.layer, batch.instanceCount);
    materialSlots.add(batch.materialSlotKey);
  }
  const landuseTris = g.byLayer.landuse?.triangles ?? 0;
  const parksTris = g.byLayer.parks?.triangles ?? 0;
  const waterTris = g.byLayer.water?.triangles ?? 0;
  const foliageTris = g.byLayer.foliage?.triangles ?? 0;
  const barriersTris = g.byLayer.barriers?.triangles ?? 0;
  const landAndWaterStatic = landuseTris + parksTris + waterTris;
  const landAndWater = landAndWaterStatic + foliageTris;
  const physicalObjectsAndBarriers = barriersTris + physicalPointObjectTris + structuralLandmarkTris;

  const counts: Counts = {
    manifest: m.triCount,
    header: t.totalTriangles,
    decoded: g.totalTriangles,
    static: g.staticTriangles,
    instanced: g.instancedTriangles,
    instances: g.totalInstances,
    staticBatches: t.meshes.length,
    instancedBatches: t.instancedBatches.length,
    materialSlots: materialSlots.size,
    manifestVertices: m.vertexCount,
    headerVertices: t.totalVertices,
    decodedVertices: g.totalVertices,
    compressedBytes: m.compressedBytes,
    rawBytes: m.rawBytes,
    buildingBatches: g.byLayer.buildings?.meshCount ?? 0,
    nonBuilding: g.totalTriangles - (g.byLayer.buildings?.triangles ?? 0),
    landAndWaterStatic,
    landAndWater,
    nonLandAndWater: g.totalTriangles - landAndWater,
    barriersTriangles: barriersTris,
    physicalPointObjectTriangles: physicalPointObjectTris,
    physicalPointObjectBatches,
    structuralLandmarkTriangles: structuralLandmarkTris,
    structuralLandmarkBatches,
    physicalObjectsAndBarriers,
    nonPhysicalObjects: g.totalTriangles - physicalObjectsAndBarriers,
    decodedMinusHeader: g.totalTriangles - t.totalTriangles,
    headerMinusManifest: t.totalTriangles - m.triCount,
  };
  for (const [layer, s] of Object.entries(g.byLayer)) {
    counts['triangles.' + layer] = s.triangles;
    counts['vertices.' + layer] = s.vertices;
    counts['staticBatches.' + layer] = staticBatchesByLayer[layer] ?? 0;
    counts['instancedBatches.' + layer] = instancedBatchesByLayer[layer] ?? 0;
    counts['instances.' + layer] = instancesByLayer[layer] ?? 0;
  }
  for (const b of t.instancedBatches)
    inc(counts, 'prototype.' + b.prototypeKind, getInstancedBatchTriangleCount(b));
  return counts;
}

function readOptionalBakeTelemetry(baseDir: string): {
  durationMs?: number;
  peakRssMb?: number;
  peakHeapUsedMb?: number;
} | null {
  for (const name of ['bake-report.json', 'pilot-bake-report.json', 'report.json']) {
    const candidate = path.join(baseDir, name);
    if (!fs.existsSync(candidate)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(candidate, 'utf8'));
      const durationMs =
        typeof parsed.totalWallTimeMs === 'number'
          ? parsed.totalWallTimeMs
          : typeof parsed.durationMs === 'number'
            ? parsed.durationMs
            : undefined;
      const peakRssMb =
        typeof parsed.peakRssMb === 'number'
          ? parsed.peakRssMb
          : typeof parsed.peakMemory?.rssMb === 'number'
            ? parsed.peakMemory.rssMb
            : undefined;
      const peakHeapUsedMb =
        typeof parsed.peakHeapUsedMb === 'number'
          ? parsed.peakHeapUsedMb
          : typeof parsed.peakMemory?.heapUsedMb === 'number'
            ? parsed.peakMemory.heapUsedMb
            : undefined;
      if (durationMs !== undefined || peakRssMb !== undefined || peakHeapUsedMb !== undefined) {
        return { durationMs, peakRssMb, peakHeapUsedMb };
      }
    } catch {
      // Ignore malformed optional sibling report
    }
  }
  return null;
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
  const landWaterFeatures = new Set<string>();
  const barrierFeatures = new Set<string>();
  const physicalPointObjectFeatures = new Set<string>();
  const uniqueMaterialSlots = new Set<string>();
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
        const lwIds = new Set<string>();
        const barIds = new Set<string>();
        const ptObjIds = new Set<string>();
        for (const mesh of t.meshes) {
          for (const slot of mesh.materialSlotKeys) uniqueMaterialSlots.add(slot);
          if (mesh.layer === 'buildings') {
            const indices = mesh.faceRanges.map((r) => r.infoIdx);
            if (mesh.singleFeatureIdx >= 0) indices.push(mesh.singleFeatureIdx);
            for (const i of indices) ids.add(t.featureInfos[i].id);
          } else if (
            mesh.layer === 'landuse' ||
            mesh.layer === 'parks' ||
            mesh.layer === 'water'
          ) {
            const indices = mesh.faceRanges
              .filter((r) => r.endFace > r.startFace)
              .map((r) => r.infoIdx);
            if (mesh.singleFeatureIdx >= 0) indices.push(mesh.singleFeatureIdx);
            for (const i of indices) lwIds.add(t.featureInfos[i].id);
          } else if (mesh.layer === 'barriers') {
            const indices = mesh.faceRanges
              .filter((r) => r.endFace > r.startFace)
              .map((r) => r.infoIdx);
            if (mesh.singleFeatureIdx >= 0) indices.push(mesh.singleFeatureIdx);
            for (const i of indices) barIds.add(t.featureInfos[i].id);
          } else if (
            mesh.layer === 'foliage' &&
            (mesh.name.startsWith('StreetFurniture_') || mesh.name === 'PointLandmarks_3D')
          ) {
            const indices = mesh.faceRanges
              .filter((r) => r.endFace > r.startFace)
              .map((r) => r.infoIdx);
            if (mesh.singleFeatureIdx >= 0) indices.push(mesh.singleFeatureIdx);
            for (const i of indices) ptObjIds.add(t.featureInfos[i].id);
          }
        }
        for (const batch of t.instancedBatches) {
          uniqueMaterialSlots.add(batch.materialSlotKey);
        }
        for (const fid of ids) volumes.add(fid);
        for (const fid of lwIds) landWaterFeatures.add(fid);
        for (const fid of barIds) barrierFeatures.add(fid);
        for (const fid of ptObjIds) physicalPointObjectFeatures.add(fid);
        counts.buildingFragments = ids.size;
        counts.landAndWaterFragments = lwIds.size;
        counts.barrierFragments = barIds.size;
        counts.physicalPointObjectFragments = ptObjIds.size;
        tiles.set(id, { counts, origin: [meta.minTx, meta.minTy].join('/') });
        for (const [k, v] of Object.entries(counts)) inc(totals, k, v);
      }
    } finally {
      pack.close();
    }
  }
  if (tiles.size !== target.size) throw Error('Incomplete matched coverage');
  totals.buildingVolumes = volumes.size;
  totals.landAndWaterFeatures = landWaterFeatures.size;
  totals.barrierFeatures = barrierFeatures.size;
  totals.physicalPointObjectFeatures = physicalPointObjectFeatures.size;
  totals.uniqueMaterialSlots = uniqueMaterialSlots.size;
  return { policy, totals, tiles, bakeTelemetry: readOptionalBakeTelemetry(base) };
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
      buildingDelta: (x.counts['triangles.buildings'] ?? 0) - (y.counts['triangles.buildings'] ?? 0),
      landAndWaterDelta: x.counts.landAndWater - y.counts.landAndWater,
      nonLandAndWaterDelta: x.counts.nonLandAndWater - y.counts.nonLandAndWater,
      physicalObjectsAndBarriersDelta:
        x.counts.physicalObjectsAndBarriers - y.counts.physicalObjectsAndBarriers,
      nonPhysicalObjectsDelta: x.counts.nonPhysicalObjects - y.counts.nonPhysicalObjects,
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
    bakeTelemetry:
      baseline.bakeTelemetry || candidate.bakeTelemetry
        ? { baseline: baseline.bakeTelemetry, candidate: candidate.bakeTelemetry }
        : undefined,
    nonBuildingChanges: differences
      .filter((t) => t.nonBuildingDelta !== 0)
      .sort((a, b) => Math.abs(b.nonBuildingDelta) - Math.abs(a.nonBuildingDelta)),
    nonLandAndWaterChanges: differences
      .filter((t) => t.nonLandAndWaterDelta !== 0)
      .sort((a, b) => Math.abs(b.nonLandAndWaterDelta) - Math.abs(a.nonLandAndWaterDelta)),
    nonPhysicalObjectsChanges: differences
      .filter((t) => t.nonPhysicalObjectsDelta !== 0)
      .sort((a, b) => Math.abs(b.nonPhysicalObjectsDelta) - Math.abs(a.nonPhysicalObjectsDelta)),
  };
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  if (process.argv.length !== 4) throw Error('Expected candidate and baseline mosaic.json paths');
  console.log(JSON.stringify(compareMosaics(process.argv[2], process.argv[3]), null, 2));
}
