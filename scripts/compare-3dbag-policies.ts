/** Direct matched policy comparison (e.g. v6 vs v6-priority, v6 vs v8-auth, or v6-priority vs v8-auth). */
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import * as T from 'three';
import { TilePackSqliteStore } from '../src/server/tiles/TilePackSqliteStore';
import { inflateTilePayload } from '../src/server/tiles/TileCompression';
import { deflateSync } from 'node:zlib';
import {
  encodeDecodedTilePayloadToBinary,
  decodeTileBinary,
} from '../src/world/tiling/TileBinaryCodec';
import { ThemeMaterialRegistry } from '../src/world/tiling/ThemeMaterialRegistry';
import { reconstructTileSceneFromDecoded } from '../src/world/tiling/TileSceneReconstructor';
import { resolveInspectedFeature } from '../src/world/GeometryBuilder';
import { geometryCost } from './compare-local-building-cost';
import {
  createRegionalMosaicPlan,
  type RegionalMosaicIndex,
} from '../src/world/tiling/RegionalMosaicPlan';
import { utm32NToGeo } from '../src/world/tiling/RegionalProjection';
import type { BagAuditEntry } from '../src/server/tiles/BagProvider';
import type { PhysicalObjectResolutionDiagnostics } from '../src/world/PhysicalObjectContextResolver';

type Counts = Record<string, number>;
const read = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8'));
const now = () => performance.now();

function round2(n: number): number {
  return Number(n.toFixed(2));
}

function round3(n: number): number {
  return Number(n.toFixed(3));
}

function pctDelta(a: number, b: number): number {
  return a > 0 ? round3(((b - a) * 100) / a) : 0;
}

function stats(c: Counts) {
  const a = Object.values(c).sort((a, b) => a - b);
  return {
    n: a.length,
    min: a[0] ?? 0,
    median: a[Math.floor(a.length * 0.5)] ?? 0,
    p95: a[Math.floor(a.length * 0.95)] ?? 0,
    max: a.at(-1) ?? 0,
  };
}

function categoryOf(r: BagAuditEntry): string {
  return r.reason || r.source;
}

function detailOf(r: BagAuditEntry): string {
  if (r.reason) {
    return r.detail ? `${r.reason}:${r.detail}` : r.reason;
  }
  return r.groupReplaced ? `${r.source}:group-replaced` : `${r.source}:single`;
}

function isImported(r: BagAuditEntry | undefined): boolean {
  return Boolean(r && r.source !== 'osm');
}

function physicalAreaOf(r: BagAuditEntry): number {
  if (typeof r.physicalArea === 'number' && Number.isFinite(r.physicalArea)) {
    return r.physicalArea;
  }
  if (isImported(r) && typeof r.metrics?.bagAreaM2 === 'number' && Number.isFinite(r.metrics.bagAreaM2)) {
    return r.metrics.bagAreaM2;
  }
  return r.area;
}

export interface DecodedMosaicSummary {
  totals: Counts;
  slots: number;
  buildingSlots: number;
  distribution: ReturnType<typeof stats>;
  crossing: number;
  importedCrossings: number;
  groupReplacedComponents: number;
  regularizedComponents: number;
  seamVertices: number;
  maxNearestMetres: number;
  discrepantCrossings: string[];
  decisionDifferences: number;
  minOutsideDistance: number | null;
  unpaired: number;
  examples: string[];
}

/**
 * Computes exact geometry, batching, storage, and seam deltas from two decoded mosaic summaries.
 * Exported for unit/regression verification of metric-key mappings (TKT-056 WP7).
 */
export function buildGeometryDeltaSummary(
  leftDecoded: Pick<
    DecodedMosaicSummary,
    'totals' | 'decisionDifferences' | 'unpaired' | 'maxNearestMetres' | 'discrepantCrossings'
  >,
  rightDecoded: Pick<
    DecodedMosaicSummary,
    'totals' | 'decisionDifferences' | 'unpaired' | 'maxNearestMetres' | 'discrepantCrossings'
  >,
  logicalMissingCount: number,
  logicalExtraCount: number,
) {
  const leftBuildingTris = leftDecoded.totals['triangles.buildings'] ?? 0;
  const rightBuildingTris = rightDecoded.totals['triangles.buildings'] ?? 0;
  const leftTotalTris = leftDecoded.totals.decoded ?? 0;
  const rightTotalTris = rightDecoded.totals.decoded ?? 0;
  const leftBuildingVerts = leftDecoded.totals['vertices.buildings'] ?? 0;
  const rightBuildingVerts = rightDecoded.totals['vertices.buildings'] ?? 0;
  const leftTotalVerts = leftDecoded.totals.decodedVertices ?? 0;
  const rightTotalVerts = rightDecoded.totals.decodedVertices ?? 0;
  const leftBatches = leftDecoded.totals.buildingBatches ?? 0;
  const rightBatches = rightDecoded.totals.buildingBatches ?? 0;
  const leftDraws = leftDecoded.totals.buildingDraws ?? 0;
  const rightDraws = rightDecoded.totals.buildingDraws ?? 0;

  return {
    buildingTriangles: {
      v6: leftBuildingTris,
      priority: rightBuildingTris,
      delta: rightBuildingTris - leftBuildingTris,
      deltaPct: pctDelta(leftBuildingTris, rightBuildingTris),
    },
    totalDecodedTriangles: {
      v6: leftTotalTris,
      priority: rightTotalTris,
      delta: rightTotalTris - leftTotalTris,
      deltaPct: pctDelta(leftTotalTris, rightTotalTris),
    },
    buildingVertices: {
      v6: leftBuildingVerts,
      priority: rightBuildingVerts,
      delta: rightBuildingVerts - leftBuildingVerts,
      deltaPct: pctDelta(leftBuildingVerts, rightBuildingVerts),
    },
    totalDecodedVertices: {
      v6: leftTotalVerts,
      priority: rightTotalVerts,
      delta: rightTotalVerts - leftTotalVerts,
      deltaPct: pctDelta(leftTotalVerts, rightTotalVerts),
    },
    buildingBatches: {
      v6: leftBatches,
      priority: rightBatches,
      delta: rightBatches - leftBatches,
    },
    buildingDraws: {
      v6: leftDraws,
      priority: rightDraws,
      delta: rightDraws - leftDraws,
    },
    compressedBytes: {
      v6: leftDecoded.totals.compressedBytes ?? 0,
      priority: rightDecoded.totals.compressedBytes ?? 0,
      delta: (rightDecoded.totals.compressedBytes ?? 0) - (leftDecoded.totals.compressedBytes ?? 0),
      deltaPct: pctDelta(
        leftDecoded.totals.compressedBytes ?? 0,
        rightDecoded.totals.compressedBytes ?? 0,
      ),
    },
    rawBytes: {
      v6: leftDecoded.totals.rawBytes ?? 0,
      priority: rightDecoded.totals.rawBytes ?? 0,
      delta: (rightDecoded.totals.rawBytes ?? 0) - (leftDecoded.totals.rawBytes ?? 0),
      deltaPct: pctDelta(leftDecoded.totals.rawBytes ?? 0, rightDecoded.totals.rawBytes ?? 0),
    },
    buildingIsolatedDeflate: {
      v6: leftDecoded.totals.buildingIsolatedDeflate ?? 0,
      priority: rightDecoded.totals.buildingIsolatedDeflate ?? 0,
      delta:
        (rightDecoded.totals.buildingIsolatedDeflate ?? 0) -
        (leftDecoded.totals.buildingIsolatedDeflate ?? 0),
      deltaPct: pctDelta(
        leftDecoded.totals.buildingIsolatedDeflate ?? 0,
        rightDecoded.totals.buildingIsolatedDeflate ?? 0,
      ),
    },
    nonBuildingChangedTiles: rightDecoded.totals.nonBuildingChangedTiles ?? 0,
    nonBuildingNonFoliageChangedTiles: rightDecoded.totals.nonBuildingNonFoliageChangedTiles ?? 0,
    logicalMissing: logicalMissingCount,
    logicalExtra: logicalExtraCount,
    v6DecisionDifferences: leftDecoded.decisionDifferences,
    priorityDecisionDifferences: rightDecoded.decisionDifferences,
    v6UnpairedSeams: leftDecoded.unpaired,
    priorityUnpairedSeams: rightDecoded.unpaired,
    priorityMaxSeamNearestMetres: rightDecoded.maxNearestMetres,
    priorityDiscrepantCrossings: rightDecoded.discrepantCrossings,
  };
}

interface SidecarLoadResult {
  audits: Map<string, BagAuditEntry>;
  independentPartAudits: Map<string, BagAuditEntry>;
  decisions: Map<string, string>;
  disagreements: Set<string>;
  margins: Record<string, number>;
  physicalObjectDiagnostics: PhysicalObjectResolutionDiagnostics | null;
}

function loadSidecars(dir: string, plan: ReturnType<typeof createRegionalMosaicPlan>): SidecarLoadResult {
  const margins: Record<string, number> = {};
  const decisions = new Map<string, string>();
  const disagreements = new Set<string>();
  const audits = new Map<string, BagAuditEntry>();
  const independentPartAudits = new Map<string, BagAuditEntry>();
  let physicalObjectDiagnostics: PhysicalObjectResolutionDiagnostics | null = null;

  for (const shard of plan.shards) {
    const bounds = shard.grid.studyUtmBounds;
    const rows = read(path.join(dir, shard.id + '.sqlite.buildings.json')) as BagAuditEntry[];
    for (const r of rows) {
      const key = r.component;
      const distance = Math.max(
        0,
        bounds.minEasting - r.e,
        r.e - bounds.maxEasting,
        bounds.minNorthing - r.n,
        r.n - bounds.maxNorthing,
      );
      margins[key] = Math.max(distance, margins[key] ?? 0);
      if (decisions.has(key) && decisions.get(key) !== r.source) disagreements.add(key);
      decisions.set(key, r.source);
      if (
        r.e < bounds.minEasting ||
        r.e >= bounds.maxEasting ||
        r.n < bounds.minNorthing ||
        r.n >= bounds.maxNorthing
      ) {
        continue;
      }
      const targetMap = r.isIndependentPart ? independentPartAudits : audits;
      const existing = targetMap.get(r.id);
      if (existing) {
        existing.area += r.area;
        existing.physicalArea = physicalAreaOf(existing) + physicalAreaOf(r);
      } else {
        targetMap.set(r.id, { ...r, physicalArea: physicalAreaOf(r) });
      }
    }

    const physObjPath = path.join(dir, shard.id + '.sqlite.physical-objects.json');
    if (fs.existsSync(physObjPath)) {
      const diag = read(physObjPath) as PhysicalObjectResolutionDiagnostics;
      if (!physicalObjectDiagnostics) {
        physicalObjectDiagnostics = { ...diag };
      } else {
        for (const [k, v] of Object.entries(diag)) {
          if (typeof v === 'number') {
            const target = physicalObjectDiagnostics as unknown as Record<string, number>;
            target[k] = (target[k] ?? 0) + v;
          }
        }
      }
    }
  }
  return {
    audits,
    independentPartAudits,
    decisions,
    disagreements,
    margins,
    physicalObjectDiagnostics,
  };
}

interface SeenComponentRecord {
  lod: string;
  logical: string;
  sourceFeatureId: string;
  sourceFeatureIds?: string[];
  groupReplaced: boolean;
  regularized: boolean;
}

function decodeMosaic(
  dir: string,
  expectedIdentity: string,
  expectedSnapshotId: string,
  expectedSourceSha256: string,
  allowCustomSnapshot: boolean,
  sidecar: SidecarLoadResult,
  plan: ReturnType<typeof createRegionalMosaicPlan>,
  referenceNonBuilding?: number[],
  referenceNonBuildingNonFoliage?: number[],
) {
  const totals: Counts = {};
  const perBuilding: Counts = {};
  const slots = new Set<string>();
  const bslots = new Set<string>();
  const seen = new Map<string, SeenComponentRecord>();
  const logicalSeen = new Set<string>();
  const crossing = new Set<string>();
  const owner = new Map<string, string>();
  const nonBuildingPerTile: number[] = [];
  const nonBuildingNonFoliagePerTile: number[] = [];
  const root = new T.Group();
  const materialRegistry = new ThemeMaterialRegistry();
  const add = (k: string, v: number) => {
    totals[k] = (totals[k] || 0) + v;
  };
  const seams = new Map<string, Map<string, [number, number]>>();
  let index = 0;

  for (const shard of plan.shards) {
    const pack = new TilePackSqliteStore(
      path.join(dir, shard.id + '.sqlite'),
      allowCustomSnapshot
        ? { allowCustomSnapshot: true, expectedSnapshotId, expectedSourceSha256 }
        : undefined,
    );
    const meta = pack.getMetadata();
    assert.equal(meta.lodPolicyHash.split(':')[1], expectedIdentity);
    for (const tile of shard.grid.tiles) {
      const { tx, ty } = tile;
      let t = now();
      const { manifest: m, compressedPayload } = pack.getTileCompressed(0, tx, ty)!;
      add('readMs', now() - t);
      t = now();
      const d = decodeTileBinary(inflateTilePayload(compressedPayload, tile.id));
      add('inflateDecodeMs', now() - t);
      assert.equal(d.tx, tx);
      assert.equal(d.ty, ty);
      const cost = geometryCost(d, m);
      const buildingInfo = d.featureInfos.filter((f) => f.category === 'Building');
      const map = new Map(buildingInfo.map((f, i) => [f, i]));
      const meshes = d.meshes
        .filter((g) => g.layer === 'buildings')
        .map((g) => ({
          ...g,
          faceRanges: g.faceRanges.map((r) => ({
            ...r,
            infoIdx: map.get(d.featureInfos[r.infoIdx])!,
          })),
          singleFeatureIdx: map.get(d.featureInfos[g.singleFeatureIdx]) ?? -1,
        }));
      const isolated = encodeDecodedTilePayloadToBinary({
        ...d,
        featureInfos: buildingInfo,
        meshes,
        instancedBatches: [],
      });
      add('buildingIsolatedBytes', isolated.length);
      add('buildingIsolatedDeflate', deflateSync(isolated).length);
      add(
        'drawEstimate',
        d.instancedBatches.length + d.meshes.reduce((n, g) => n + (g.groups.length || 1), 0),
      );
      for (const [k, v] of Object.entries(cost)) add(k, v);
      const nonBuildingNonFoliage =
        (cost.nonBuilding ?? 0) - (cost['triangles.foliage'] ?? 0);
      if (referenceNonBuilding) {
        if (referenceNonBuilding[index] !== cost.nonBuilding) add('nonBuildingChangedTiles', 1);
      } else {
        nonBuildingPerTile.push(cost.nonBuilding);
      }
      if (referenceNonBuildingNonFoliage) {
        if (referenceNonBuildingNonFoliage[index] !== nonBuildingNonFoliage) {
          add('nonBuildingNonFoliageChangedTiles', 1);
        }
      } else {
        nonBuildingNonFoliagePerTile.push(nonBuildingNonFoliage);
      }
      index++;

      t = now();
      const built = reconstructTileSceneFromDecoded(d, { materialRegistry });
      add('reconstructMs', now() - t);
      t = now();
      const group = new T.Group();
      group.position.set(m.tileCenterX, 0, m.tileCenterZ);
      for (const obj of Object.values(built.scene)) if (obj instanceof T.Object3D) group.add(obj);
      root.add(group);
      root.updateMatrixWorld(true);
      add('attachMs', now() - t);

      for (const g of d.meshes) {
        g.materialSlotKeys.forEach((k) => slots.add(k));
        add('staticDraws', g.groups.length || 1);
        if (g.layer !== 'buildings') continue;
        g.materialSlotKeys.forEach((k) => bslots.add(k));
        add('buildingDraws', g.groups.length || 1);
        assert(g.positions.every(Number.isFinite) && g.normals?.every(Number.isFinite));
        const n = g.indices?.length ?? g.positions.length / 3;
        let end = 0;
        for (const s of g.groups) {
          assert(s.start === end && s.count > 0 && s.materialIndex < g.materialSlotKeys.length);
          end += s.count;
        }
        assert.equal(end, n);
        let cursor = 0;
        for (const r of g.faceRanges) {
          assert.equal(r.startFace, cursor);
          cursor = r.endFace;
          const info = d.featureInfos[r.infoIdx];
          const id = info.id;
          const lod = String(info.osmTags?.['_3d:lod'] ?? 'osm');
          const logical = String(info.osmTags?.['_3d:parent'] ?? info.sourceFeatureId ?? id);
          if (seen.has(id)) assert.equal(seen.get(id)!.lod, lod, id);
          seen.set(id, {
            lod,
            logical,
            sourceFeatureId: info.sourceFeatureId || id,
            sourceFeatureIds: info.sourceFeatureIds,
            groupReplaced: info.osmTags?.['_3d:groupReplaced'] === true,
            regularized: info.osmTags?.['_3d:regularized'] === true,
          });
          logicalSeen.add(logical);
          if (owner.has(id) && owner.get(id) !== shard.id) crossing.add(id);
          owner.set(id, shard.id);
          perBuilding[logical] = (perBuilding[logical] || 0) + r.endFace - r.startFace;
          if (lod === 'osm') continue;
          if (!sidecar.disagreements.has(id)) assert.equal(lod, sidecar.decisions.get(id));
          const b = shard.grid.studyUtmBounds;
          for (let j = r.startFace * 3; j < r.endFace * 3; j++) {
            const i = (g.indices?.[j] ?? j) * 3;
            const e =
              m.minEasting + d.tileSizeMeters / 2 + g.positions[i] + g.localPositionOffset[0];
            const h = g.positions[i + 1];
            const north =
              m.minNorthing +
              d.tileSizeMeters / 2 -
              g.positions[i + 2] -
              g.localPositionOffset[2];
            assert(
              e >= m.minEasting - 0.002 &&
                e <= m.maxEasting + 0.002 &&
                north >= m.minNorthing - 0.002 &&
                north <= m.maxNorthing + 0.002,
            );
            for (const [axis, v, lo, hi, other] of [
              ['E', e, b.minEasting, b.maxEasting, north],
              ['N', north, b.minNorthing, b.maxNorthing, e],
            ] as const) {
              if (v !== lo && v !== hi) continue;
              const outer = plan.grid.studyUtmBounds;
              if (
                [outer.minEasting, outer.maxEasting, outer.minNorthing, outer.maxNorthing].includes(
                  v,
                )
              ) {
                continue;
              }
              const k = [id, axis, v].join('/');
              if (!seams.has(k)) seams.set(k, new Map());
              seams.get(k)!.set([shard.id, other, h].join('/'), [other, h]);
            }
          }
        }
        assert.equal(cursor * 3, n);
      }

      for (const mesh of built.scene.interactiveMeshes.buildings) {
        assert(mesh.visible && mesh.parent && mesh.geometry.attributes.position.count > 0);
        const info = resolveInspectedFeature({ object: mesh, faceIndex: 0 });
        assert(info?.sourceFeatureId);
        const bounds = new T.Box3().setFromObject(mesh);
        assert(!bounds.isEmpty() && Number.isFinite(bounds.max.y));
        add('checkedMeshes', 1);
      }
      root.remove(group);
      built.dispose();
    }
    pack.close();
  }
  materialRegistry.dispose();

  const unmatched: string[] = [];
  let seamVertices = 0;
  let maxNearestMetres = 0;
  for (const [key, pts] of seams) {
    for (const [id, p] of pts) {
      seamVertices++;
      let nearest = Infinity;
      for (const [other, q] of pts) {
        if (other.split('/')[0] !== id.split('/')[0]) {
          nearest = Math.min(nearest, Math.hypot(p[0] - q[0], p[1] - q[1]));
        }
      }
      if (nearest > 0.002) unmatched.push(key + '/' + id + ' gap ' + nearest);
      if (Number.isFinite(nearest)) maxNearestMetres = Math.max(maxNearestMetres, nearest);
    }
  }

  return {
    totals,
    slots: slots.size,
    buildingSlots: bslots.size,
    distribution: stats(perBuilding),
    seen,
    logicalSeen,
    nonBuildingPerTile,
    nonBuildingNonFoliagePerTile,
    crossing: crossing.size,
    importedCrossings: [...crossing].filter((k) => seen.get(k)?.lod !== 'osm').length,
    groupReplacedComponents: [...seen.values()].filter((r) => r.groupReplaced).length,
    regularizedComponents: [...seen.values()].filter((r) => r.regularized).length,
    seamVertices,
    maxNearestMetres,
    discrepantCrossings: [...crossing].filter((k) => sidecar.disagreements.has(k)),
    decisionDifferences: sidecar.disagreements.size,
    minOutsideDistance: sidecar.disagreements.size
      ? Math.min(...[...sidecar.disagreements].map((k) => sidecar.margins[k]))
      : null,
    unpaired: unmatched.length,
    examples: unmatched.slice(0, 10),
  };
}

export function summarizeAudits(audits: Map<string, BagAuditEntry>) {
  const totalLogical = audits.size;
  let totalAreaM2 = 0;
  let totalPhysicalAreaM2 = 0;
  const byCategory: Record<string, { count: number; area: number; physicalArea: number }> = {};
  const byDetail: Record<string, { count: number; area: number; physicalArea: number }> = {};
  const waived: Record<string, { count: number; area: number }> = {};
  let groupReplacedCount = 0;
  let groupReplacedPartsTotal = 0;

  for (const r of audits.values()) {
    const pArea = physicalAreaOf(r);
    totalAreaM2 += r.area;
    totalPhysicalAreaM2 += pArea;
    const c = categoryOf(r);
    const crow = (byCategory[c] ??= { count: 0, area: 0, physicalArea: 0 });
    crow.count++;
    crow.area += r.area;
    crow.physicalArea += pArea;

    const d = detailOf(r);
    const drow = (byDetail[d] ??= { count: 0, area: 0, physicalArea: 0 });
    drow.count++;
    drow.area += r.area;
    drow.physicalArea += pArea;

    if (r.groupReplaced) {
      groupReplacedCount++;
      groupReplacedPartsTotal += r.replacedPartCount ?? 0;
    }

    if (Array.isArray(r.waivedChecks)) {
      for (const w of r.waivedChecks) {
        const wrow = (waived[w] ??= { count: 0, area: 0 });
        wrow.count++;
        wrow.area += r.area;
      }
    }
  }

  const share = (count: number, area: number, physicalArea: number) => ({
    count,
    pctCount: totalLogical > 0 ? round3((100 * count) / totalLogical) : 0,
    areaM2: round2(area),
    pctArea: totalAreaM2 > 0 ? round3((100 * area) / totalAreaM2) : 0,
    physicalAreaM2: round2(physicalArea),
    pctPhysicalArea:
      totalPhysicalAreaM2 > 0 ? round3((100 * physicalArea) / totalPhysicalAreaM2) : 0,
  });

  const lodKeys = ['2.2', '1.3', '1.2'] as const;
  const byLod: Record<string, ReturnType<typeof share>> = {};
  let importedCount = 0;
  let importedArea = 0;
  let importedPhysicalArea = 0;
  for (const lk of lodKeys) {
    const row = byCategory[lk] ?? { count: 0, area: 0, physicalArea: 0 };
    importedCount += row.count;
    importedArea += row.area;
    importedPhysicalArea += row.physicalArea;
    byLod[lk] = share(row.count, row.area, row.physicalArea);
  }

  return {
    totalLogical,
    totalAreaM2: round2(totalAreaM2),
    totalPhysicalAreaM2: round2(totalPhysicalAreaM2),
    imported: share(importedCount, importedArea, importedPhysicalArea),
    byLod,
    fallback: share(
      totalLogical - importedCount,
      totalAreaM2 - importedArea,
      totalPhysicalAreaM2 - importedPhysicalArea,
    ),
    groupReplacedCount,
    groupReplacedPartsTotal,
    byCategory,
    byDetail,
    waived,
  };
}

function summarizeFootprintAreaChange(entries: BagAuditEntry[]) {
  let count = 0;
  let withMetricsCount = 0;
  let osmFootprintAreaM2 = 0;
  let bagFootprintAreaM2 = 0;
  let newlyOccupiedAreaM2 = 0;
  let unoccupiedOsmAreaM2 = 0;
  for (const r of entries) {
    count++;
    osmFootprintAreaM2 += r.area;
    const m = r.metrics;
    if (
      m &&
      typeof m.newlyOccupiedAreaM2 === 'number' &&
      typeof m.unoccupiedOsmAreaM2 === 'number'
    ) {
      withMetricsCount++;
      bagFootprintAreaM2 += m.bagAreaM2 ?? r.area + m.newlyOccupiedAreaM2 - m.unoccupiedOsmAreaM2;
      newlyOccupiedAreaM2 += m.newlyOccupiedAreaM2;
      unoccupiedOsmAreaM2 += m.unoccupiedOsmAreaM2;
    }
  }
  return {
    count,
    withMetricsCount,
    metricsComplete: count === withMetricsCount,
    osmFootprintAreaM2: round2(osmFootprintAreaM2),
    bagFootprintAreaM2: round2(bagFootprintAreaM2),
    newlyOccupiedAreaM2: round2(newlyOccupiedAreaM2),
    unoccupiedOsmAreaM2: round2(unoccupiedOsmAreaM2),
    netAreaDeltaM2: round2(newlyOccupiedAreaM2 - unoccupiedOsmAreaM2),
  };
}

function formatSample(id: string, left: BagAuditEntry, right: BagAuditEntry) {
  const [lon, lat] = utm32NToGeo(right.e, right.n);
  return {
    id,
    ref: right.ref || left.ref,
    areaM2: round2(right.area),
    physicalAreaM2: round2(physicalAreaOf(right)),
    lon: Number(lon.toFixed(6)),
    lat: Number(lat.toFixed(6)),
    e: round2(right.e),
    n: round2(right.n),
    v6: {
      source: left.source,
      reason: left.reason,
      detail: left.detail ?? null,
      groupReplaced: Boolean(left.groupReplaced),
      waivedChecks: left.waivedChecks ?? [],
    },
    priority: {
      source: right.source,
      reason: right.reason,
      detail: right.detail ?? null,
      groupReplaced: Boolean(right.groupReplaced),
      waivedChecks: right.waivedChecks ?? [],
      conflict: right.conflict ?? null,
    },
    metrics: right.metrics ?? left.metrics ?? null,
  };
}

export function runPolicyComparison(
  v6Dir: string,
  priorityDir: string,
  output: string,
  allowCustomSnapshot = false,
) {
  const leftIndex: RegionalMosaicIndex = read(path.join(v6Dir, 'mosaic.json'));
  const rightIndex: RegionalMosaicIndex = read(path.join(priorityDir, 'mosaic.json'));
  assert.deepEqual(leftIndex.config, rightIndex.config);
  assert.equal(leftIndex.snapshotId, rightIndex.snapshotId);
  assert.equal(leftIndex.sourceSha256, rightIndex.sourceSha256);
  assert(leftIndex.buildingProvider && rightIndex.buildingProvider);
  assert.notEqual(
    leftIndex.buildingProvider.identity,
    rightIndex.buildingProvider.identity,
    'Expected two distinct 3DBAG provider identities (e.g. v6 vs v6-priority or v6-priority vs v8-auth)',
  );

  const plan = createRegionalMosaicPlan(leftIndex.config);
  const leftSidecar = loadSidecars(v6Dir, plan);
  const rightSidecar = loadSidecars(priorityDir, plan);

  assert.equal(
    leftSidecar.audits.size,
    rightSidecar.audits.size,
    `Logical building count mismatch: baseline=${leftSidecar.audits.size} candidate=${rightSidecar.audits.size}`,
  );

  const v6Summary = summarizeAudits(leftSidecar.audits);
  const prioritySummary = summarizeAudits(rightSidecar.audits);
  const totalLogical = prioritySummary.totalLogical;
  const totalAreaM2 = prioritySummary.totalAreaM2;

  const shareOfRegion = (count: number, area: number) => ({
    count,
    pctCount: totalLogical > 0 ? round3((100 * count) / totalLogical) : 0,
    areaM2: round2(area),
    pctArea: totalAreaM2 > 0 ? round3((100 * area) / totalAreaM2) : 0,
  });

  const retainedPairs: Array<{ id: string; left: BagAuditEntry; right: BagAuditEntry }> = [];
  const recoveredPairs: Array<{ id: string; left: BagAuditEntry; right: BagAuditEntry }> = [];
  const regressedPairs: Array<{ id: string; left: BagAuditEntry; right: BagAuditEntry }> = [];
  const lodChangedPairs: Array<{ id: string; left: BagAuditEntry; right: BagAuditEntry }> = [];
  const newlyRevealedConflictPairs: Array<{ id: string; left: BagAuditEntry; right: BagAuditEntry }> = [];
  const implausibleRejectionPairs: Array<{ id: string; left: BagAuditEntry; right: BagAuditEntry }> = [];

  const recoveredByLod: Record<
    string,
    { count: number; area: number; newlyOccupied: number; unoccupiedOsm: number }
  > = {};
  const recoveredByPriorCategory: Record<string, { count: number; area: number }> = {};
  const recoveredByPriorDetail: Record<string, { count: number; area: number }> = {};
  const regressedByPriorLod: Record<string, { count: number; area: number }> = {};
  const regressedByNewDetail: Record<string, { count: number; area: number }> = {};
  const conflictTransitions: Record<string, { count: number; area: number }> = {};

  for (const [id, right] of rightSidecar.audits) {
    const left = leftSidecar.audits.get(id);
    assert(left, `Logical building ${id} present in candidate sidecars but missing in baseline sidecars`);
    const leftImp = isImported(left);
    const rightImp = isImported(right);

    if (leftImp && rightImp) {
      retainedPairs.push({ id, left, right });
      if (left.source !== right.source) {
        lodChangedPairs.push({ id, left, right });
      }
    } else if (!leftImp && rightImp) {
      recoveredPairs.push({ id, left, right });
      const lrow = (recoveredByLod[right.source] ??= {
        count: 0,
        area: 0,
        newlyOccupied: 0,
        unoccupiedOsm: 0,
      });
      lrow.count++;
      lrow.area += right.area;
      lrow.newlyOccupied += right.metrics?.newlyOccupiedAreaM2 ?? 0;
      lrow.unoccupiedOsm += right.metrics?.unoccupiedOsmAreaM2 ?? 0;

      const pcat = categoryOf(left);
      const pcrow = (recoveredByPriorCategory[pcat] ??= { count: 0, area: 0 });
      pcrow.count++;
      pcrow.area += right.area;

      const pdet = detailOf(left);
      const pdrow = (recoveredByPriorDetail[pdet] ??= { count: 0, area: 0 });
      pdrow.count++;
      pdrow.area += right.area;
    } else if (leftImp && !rightImp) {
      regressedPairs.push({ id, left, right });
      const plrow = (regressedByPriorLod[left.source] ??= { count: 0, area: 0 });
      plrow.count++;
      plrow.area += right.area;

      const ndet = detailOf(right);
      const ndrow = (regressedByNewDetail[ndet] ??= { count: 0, area: 0 });
      ndrow.count++;
      ndrow.area += right.area;
    } else {
      const ldet = detailOf(left);
      const rdet = detailOf(right);
      if (ldet !== rdet) {
        const tkey = `${ldet} -> ${rdet}`;
        const trow = (conflictTransitions[tkey] ??= { count: 0, area: 0 });
        trow.count++;
        trow.area += right.area;
        if (
          right.reason === 'neighbour' ||
          right.reason === 'outside-envelope' ||
          right.reason === 'group' ||
          right.reason.startsWith('crossing-')
        ) {
          newlyRevealedConflictPairs.push({ id, left, right });
        }
      }
      if (
        right.reason === 'disagreement' &&
        (right.detail?.startsWith('implausible-') || right.detail === 'disjoint-ref-bag')
      ) {
        implausibleRejectionPairs.push({ id, left, right });
      }
    }
  }

  const allCategories = new Set([
    ...Object.keys(v6Summary.byCategory),
    ...Object.keys(prioritySummary.byCategory),
  ]);
  const rejectionChangesByCategory = [...allCategories]
    .map((category) => {
      const v6 = v6Summary.byCategory[category] ?? { count: 0, area: 0, physicalArea: 0 };
      const pr = prioritySummary.byCategory[category] ?? { count: 0, area: 0, physicalArea: 0 };
      return {
        category,
        v6Count: v6.count,
        priorityCount: pr.count,
        deltaCount: pr.count - v6.count,
        v6AreaM2: round2(v6.area),
        priorityAreaM2: round2(pr.area),
        deltaAreaM2: round2(pr.area - v6.area),
      };
    })
    .sort((a, b) => Math.abs(b.deltaCount) - Math.abs(a.deltaCount) || a.category.localeCompare(b.category));

  const allDetails = new Set([
    ...Object.keys(v6Summary.byDetail),
    ...Object.keys(prioritySummary.byDetail),
  ]);
  const rejectionChangesByDetail = [...allDetails]
    .map((detail) => {
      const v6 = v6Summary.byDetail[detail] ?? { count: 0, area: 0, physicalArea: 0 };
      const pr = prioritySummary.byDetail[detail] ?? { count: 0, area: 0, physicalArea: 0 };
      return {
        detail,
        v6Count: v6.count,
        priorityCount: pr.count,
        deltaCount: pr.count - v6.count,
        v6AreaM2: round2(v6.area),
        priorityAreaM2: round2(pr.area),
        deltaAreaM2: round2(pr.area - v6.area),
      };
    })
    .sort((a, b) => Math.abs(b.deltaCount) - Math.abs(a.deltaCount) || a.detail.localeCompare(b.detail));

  const v6ImportedAudits = [...leftSidecar.audits.values()].filter(isImported);
  const priorityImportedAudits = [...rightSidecar.audits.values()].filter(isImported);
  const priorityWaivedAudits = priorityImportedAudits.filter(
    (r) =>
      r.waivedChecks?.includes('3dbag-priority') ||
      r.waivedChecks?.includes('3dbag-authoritative'),
  );

  const v6FootprintChanges = summarizeFootprintAreaChange(v6ImportedAudits);
  const priorityFootprintChanges = summarizeFootprintAreaChange(priorityImportedAudits);
  const recoveredFootprintChanges = summarizeFootprintAreaChange(recoveredPairs.map((p) => p.right));
  const priorityWaivedFootprintChanges = summarizeFootprintAreaChange(priorityWaivedAudits);
  const regressedPriorFootprintChanges = summarizeFootprintAreaChange(
    regressedPairs.map((p) => p.left),
  );

  const {
    seen: _seenLeft,
    logicalSeen: logicalLeft,
    nonBuildingPerTile: leftNonBuilding,
    nonBuildingNonFoliagePerTile: leftNonBuildingNonFoliage,
    ...v6Decoded
  } = decodeMosaic(
    v6Dir,
    leftIndex.buildingProvider.identity,
    leftIndex.snapshotId,
    leftIndex.sourceSha256,
    allowCustomSnapshot,
    leftSidecar,
    plan,
  );
  const {
    seen: _seenRight,
    logicalSeen: logicalRight,
    nonBuildingPerTile: _rightNonBuilding,
    nonBuildingNonFoliagePerTile: _rightNonBuildingNonFoliage,
    ...priorityDecoded
  } = decodeMosaic(
    priorityDir,
    rightIndex.buildingProvider.identity,
    rightIndex.snapshotId,
    rightIndex.sourceSha256,
    allowCustomSnapshot,
    rightSidecar,
    plan,
    leftNonBuilding,
    leftNonBuildingNonFoliage,
  );

  const logicalMissing = [...logicalLeft].filter((k) => !logicalRight.has(k));
  const logicalExtra = [...logicalRight].filter((k) => !logicalLeft.has(k));

  const geometryDelta = buildGeometryDeltaSummary(
    v6Decoded,
    priorityDecoded,
    logicalMissing.length,
    logicalExtra.length,
  );

  const rightIndependentParts = [...rightSidecar.independentPartAudits.values()];
  const rightIndependentPartsImported = rightIndependentParts.filter(isImported);

  const result = {
    v6Provider: {
      identity: leftIndex.buildingProvider.identity,
      selectionPolicy: (leftIndex.buildingProvider as any).selectionPolicy ?? 'conservative',
      preparePolicy: (leftIndex.buildingProvider as any).info?.preparePolicy ?? 'unknown',
      screenPolicy: (leftIndex.buildingProvider as any).info?.screen?.policy ?? 'unknown',
    },
    priorityProvider: {
      identity: rightIndex.buildingProvider.identity,
      selectionPolicy: (rightIndex.buildingProvider as any).selectionPolicy ?? 'priority',
      preparePolicy: (rightIndex.buildingProvider as any).info?.preparePolicy ?? 'unknown',
      screenPolicy: (rightIndex.buildingProvider as any).info?.screen?.policy ?? 'unknown',
    },
    coverageComparison: {
      totalLogical,
      totalAreaM2,
      v6TotalPhysicalAreaM2: v6Summary.totalPhysicalAreaM2,
      priorityTotalPhysicalAreaM2: prioritySummary.totalPhysicalAreaM2,
      v6: {
        imported: v6Summary.imported,
        byLod: v6Summary.byLod,
        fallback: v6Summary.fallback,
        groupReplacedCount: v6Summary.groupReplacedCount,
        groupReplacedPartsTotal: v6Summary.groupReplacedPartsTotal,
      },
      priority: {
        imported: prioritySummary.imported,
        byLod: prioritySummary.byLod,
        fallback: prioritySummary.fallback,
        groupReplacedCount: prioritySummary.groupReplacedCount,
        groupReplacedPartsTotal: prioritySummary.groupReplacedPartsTotal,
      },
      delta: {
        importedCount: prioritySummary.imported.count - v6Summary.imported.count,
        importedPctCountPp: round3(
          prioritySummary.imported.pctCount - v6Summary.imported.pctCount,
        ),
        importedAreaM2: round2(prioritySummary.imported.areaM2 - v6Summary.imported.areaM2),
        importedPctAreaPp: round3(prioritySummary.imported.pctArea - v6Summary.imported.pctArea),
        importedPhysicalAreaM2: round2(
          prioritySummary.imported.physicalAreaM2 - v6Summary.imported.physicalAreaM2,
        ),
        importedPctPhysicalAreaPp: round3(
          prioritySummary.imported.pctPhysicalArea - v6Summary.imported.pctPhysicalArea,
        ),
        groupReplacedDelta: prioritySummary.groupReplacedCount - v6Summary.groupReplacedCount,
        byLod: Object.fromEntries(
          (['2.2', '1.3', '1.2'] as const).map((lk) => [
            lk,
            {
              count: prioritySummary.byLod[lk].count - v6Summary.byLod[lk].count,
              areaM2: round2(prioritySummary.byLod[lk].areaM2 - v6Summary.byLod[lk].areaM2),
            },
          ]),
        ),
      },
    },
    retained: shareOfRegion(
      retainedPairs.length,
      retainedPairs.reduce((s, p) => s + p.right.area, 0),
    ),
    recovered: {
      total: shareOfRegion(
        recoveredPairs.length,
        recoveredPairs.reduce((s, p) => s + p.right.area, 0),
      ),
      byLod: Object.fromEntries(
        (['2.2', '1.3', '1.2'] as const).map((lk) => {
          const row = recoveredByLod[lk] ?? {
            count: 0,
            area: 0,
            newlyOccupied: 0,
            unoccupiedOsm: 0,
          };
          return [
            lk,
            {
              ...shareOfRegion(row.count, row.area),
              pctOfRecovered:
                recoveredPairs.length > 0 ? round3((100 * row.count) / recoveredPairs.length) : 0,
              newlyOccupiedAreaM2: round2(row.newlyOccupied),
              unoccupiedOsmAreaM2: round2(row.unoccupiedOsm),
            },
          ];
        }),
      ),
      byPriorV6Category: Object.entries(recoveredByPriorCategory)
        .sort((a, b) => b[1].count - a[1].count || a[0].localeCompare(b[0]))
        .map(([category, v]) => ({ category, ...shareOfRegion(v.count, v.area) })),
      byPriorV6Detail: Object.entries(recoveredByPriorDetail)
        .sort((a, b) => b[1].count - a[1].count || a[0].localeCompare(b[0]))
        .map(([detail, v]) => ({ detail, ...shareOfRegion(v.count, v.area) })),
    },
    regressed: {
      total: shareOfRegion(
        regressedPairs.length,
        regressedPairs.reduce((s, p) => s + p.right.area, 0),
      ),
      byPriorV6Lod: Object.entries(regressedByPriorLod)
        .sort((a, b) => b[1].count - a[1].count || a[0].localeCompare(b[0]))
        .map(([lod, v]) => ({ lod, ...shareOfRegion(v.count, v.area) })),
      byNewPriorityDetail: Object.entries(regressedByNewDetail)
        .sort((a, b) => b[1].count - a[1].count || a[0].localeCompare(b[0]))
        .map(([detail, v]) => ({ detail, ...shareOfRegion(v.count, v.area) })),
      entries: [...regressedPairs]
        .sort((a, b) => b.right.area - a.right.area || a.id.localeCompare(b.id))
        .slice(0, 50)
        .map((p) => formatSample(p.id, p.left, p.right)),
    },
    independentParts: {
      evaluated: rightIndependentParts.length,
      imported: rightIndependentPartsImported.length,
      importedAreaM2: round2(
        rightIndependentPartsImported.reduce((s, r) => s + physicalAreaOf(r), 0),
      ),
    },
    entranceAttachment: {
      v6: leftSidecar.physicalObjectDiagnostics,
      priority: rightSidecar.physicalObjectDiagnostics,
    },
    lodChanges: {
      count: lodChangedPairs.length,
      entries: lodChangedPairs.slice(0, 25).map((p) => formatSample(p.id, p.left, p.right)),
    },
    footprintAreaChanges: {
      v6Imported: v6FootprintChanges,
      priorityImported: priorityFootprintChanges,
      recoveredOnly: recoveredFootprintChanges,
      priorityWaivedOnly: priorityWaivedFootprintChanges,
      regressedPrior: regressedPriorFootprintChanges,
      deltaAllImported: v6FootprintChanges.metricsComplete
        ? {
            newlyOccupiedAreaM2: round2(
              priorityFootprintChanges.newlyOccupiedAreaM2 - v6FootprintChanges.newlyOccupiedAreaM2,
            ),
            unoccupiedOsmAreaM2: round2(
              priorityFootprintChanges.unoccupiedOsmAreaM2 - v6FootprintChanges.unoccupiedOsmAreaM2,
            ),
            netAreaDeltaM2: round2(
              priorityFootprintChanges.netAreaDeltaM2 - v6FootprintChanges.netAreaDeltaM2,
            ),
          }
        : null,
    },
    rejectionChanges: {
      byCategory: rejectionChangesByCategory,
      byDetail: rejectionChangesByDetail,
      conflictTransitions: Object.entries(conflictTransitions)
        .sort((a, b) => b[1].count - a[1].count || a[0].localeCompare(b[0]))
        .map(([transition, v]) => ({ transition, ...shareOfRegion(v.count, v.area) })),
      newlyRevealedConflicts: shareOfRegion(
        newlyRevealedConflictPairs.length,
        newlyRevealedConflictPairs.reduce((s, p) => s + p.right.area, 0),
      ),
      implausibleRejections: shareOfRegion(
        implausibleRejectionPairs.length,
        implausibleRejectionPairs.reduce((s, p) => s + p.right.area, 0),
      ),
    },
    geometryAndSeamComparison: {
      delta: geometryDelta,
      logicalMissing,
      logicalExtra,
      v6: v6Decoded,
      priority: priorityDecoded,
    },
    inspectionSamples: {
      largestRecovered: [...recoveredPairs]
        .sort((a, b) => b.right.area - a.right.area || a.id.localeCompare(b.id))
        .slice(0, 15)
        .map((p) => formatSample(p.id, p.left, p.right)),
      largestNewlyOccupiedArea: [...recoveredPairs]
        .sort(
          (a, b) =>
            (b.right.metrics?.newlyOccupiedAreaM2 ?? 0) -
              (a.right.metrics?.newlyOccupiedAreaM2 ?? 0) || a.id.localeCompare(b.id),
        )
        .slice(0, 15)
        .map((p) => formatSample(p.id, p.left, p.right)),
      largestUnoccupiedOsmArea: [...recoveredPairs]
        .sort(
          (a, b) =>
            (b.right.metrics?.unoccupiedOsmAreaM2 ?? 0) -
              (a.right.metrics?.unoccupiedOsmAreaM2 ?? 0) || a.id.localeCompare(b.id),
        )
        .slice(0, 15)
        .map((p) => formatSample(p.id, p.left, p.right)),
      largestHoleMismatchRecovered: [...recoveredPairs]
        .filter((p) => p.left.detail === 'hole-mismatch')
        .sort((a, b) => b.right.area - a.right.area || a.id.localeCompare(b.id))
        .slice(0, 15)
        .map((p) => formatSample(p.id, p.left, p.right)),
      largestRegressed: [...regressedPairs]
        .sort((a, b) => b.right.area - a.right.area || a.id.localeCompare(b.id))
        .slice(0, 15)
        .map((p) => formatSample(p.id, p.left, p.right)),
      largestNewlyRevealedConflicts: [...newlyRevealedConflictPairs]
        .sort((a, b) => b.right.area - a.right.area || a.id.localeCompare(b.id))
        .slice(0, 15)
        .map((p) => formatSample(p.id, p.left, p.right)),
      largestImplausibleRejections: [...implausibleRejectionPairs]
        .sort((a, b) => b.right.area - a.right.area || a.id.localeCompare(b.id))
        .slice(0, 15)
        .map((p) => formatSample(p.id, p.left, p.right)),
    },
  };

  fs.writeFileSync(output, JSON.stringify(result, null, 2) + '\n');
  return result;
}

const isEntrypoint =
  Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isEntrypoint) {
  const cliArgs = process.argv.slice(2);
  const allowCustomSnapshot = cliArgs.includes('--allow-custom-snapshot');
  const positional = cliArgs.filter((a) => a !== '--allow-custom-snapshot');
  const [v6Dir, priorityDir, output] = positional;
  if (!v6Dir || !priorityDir || !output) {
    console.error(
      'Usage: node --import tsx scripts/compare-3dbag-policies.ts <baseline-dir> <candidate-dir> <output.json> [--allow-custom-snapshot]',
    );
    process.exit(1);
  }
  const result = runPolicyComparison(v6Dir, priorityDir, output, allowCustomSnapshot);
  const g = result.geometryAndSeamComparison.delta;
  console.log({
    v6Identity: result.v6Provider.identity,
    priorityIdentity: result.priorityProvider.identity,
    totalLogical: result.coverageComparison.totalLogical,
    v6Imported: result.coverageComparison.v6.imported,
    priorityImported: result.coverageComparison.priority.imported,
    retainedCount: result.retained.count,
    recoveredTotal: result.recovered.total,
    recoveredByLod: {
      '2.2': result.recovered.byLod['2.2'].count,
      '1.3': result.recovered.byLod['1.3'].count,
      '1.2': result.recovered.byLod['1.2'].count,
    },
    regressedCount: result.regressed.total.count,
    groupReplaced: {
      v6: result.coverageComparison.v6.groupReplacedCount,
      priority: result.coverageComparison.priority.groupReplacedCount,
      delta: result.coverageComparison.delta.groupReplacedDelta,
    },
    independentPartsImported: result.independentParts.imported,
    recoveredFootprintAreaChanges: {
      newlyOccupiedAreaM2: result.footprintAreaChanges.recoveredOnly.newlyOccupiedAreaM2,
      unoccupiedOsmAreaM2: result.footprintAreaChanges.recoveredOnly.unoccupiedOsmAreaM2,
      netAreaDeltaM2: result.footprintAreaChanges.recoveredOnly.netAreaDeltaM2,
    },
    geometryDelta: {
      buildingTriangles: g.buildingTriangles,
      totalDecodedTriangles: g.totalDecodedTriangles,
      buildingBatches: g.buildingBatches,
      buildingDraws: g.buildingDraws,
      nonBuildingChangedTiles: g.nonBuildingChangedTiles,
      nonBuildingNonFoliageChangedTiles: g.nonBuildingNonFoliageChangedTiles,
      priorityDecisionDifferences: g.priorityDecisionDifferences,
      priorityUnpairedSeams: g.priorityUnpairedSeams,
      logicalMissing: g.logicalMissing,
      logicalExtra: g.logicalExtra,
    },
  });
}
