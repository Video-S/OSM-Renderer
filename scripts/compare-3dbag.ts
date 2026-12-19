/** Matched full-scene decode, reconstruction, ownership, group-replacement and seam checks. */
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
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

type Counts = Record<string, number>;
const read = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8'));
const now = () => performance.now();
function stats(c: Counts) {
  const a = Object.values(c).sort((a, b) => a - b);
  return {
    n: a.length,
    min: a[0],
    median: a[Math.floor(a.length * 0.5)],
    p95: a[Math.floor(a.length * 0.95)],
    max: a.at(-1),
  };
}
const [, , base, candidate, output] = process.argv;
const left: RegionalMosaicIndex = read(path.join(base, 'mosaic.json')),
  right: RegionalMosaicIndex = read(path.join(candidate, 'mosaic.json'));
assert.deepEqual(left.config, right.config);
assert.equal(left.sourceSha256, right.sourceSha256);
assert(!left.buildingProvider && right.buildingProvider);
const plan = createRegionalMosaicPlan(left.config);
const margins: Record<string, number> = {};
const decisions = new Map<string, string>(),
  disagreements = new Set<string>();
const coverage: Record<string, { count: number; area: number }> = {};
const coverageByDetail: Record<string, { count: number; area: number }> = {};
const waivedSummary: Record<string, { count: number; area: number }> = {};
const topByCategory: Record<string, any[]> = {};

const biggest: Record<string, unknown> = {};
const audits = new Map<string, any>();
const independentPartAudits = new Map<string, any>();
for (const shard of plan.shards) {
  const bounds = shard.grid.studyUtmBounds;
  for (const r of read(path.join(candidate, shard.id + '.sqlite.buildings.json'))) {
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
    )
      continue;
    const target = r.isIndependentPart ? independentPartAudits : audits;
    const entry = target.get(r.id);
    if (entry) {
      entry.area += r.area;
      if (typeof r.physicalArea === 'number') {
        entry.physicalArea = (entry.physicalArea ?? entry.area) + r.physicalArea;
      }
    } else {
      target.set(r.id, r);
    }
  }
}
for (const r of audits.values()) {
  const k = r.reason || r.source;
  const row = (coverage[k] ??= { count: 0, area: 0 });
  row.count++;
  row.area += r.area;
  if (!biggest[k] || r.area > (biggest[k] as any).area) biggest[k] = r;

  const dk = r.reason
    ? r.detail
      ? `${r.reason}:${r.detail}`
      : r.reason
    : r.groupReplaced
      ? `${r.source}:group-replaced`
      : `${r.source}:single`;
  const drow = (coverageByDetail[dk] ??= { count: 0, area: 0 });
  drow.count++;
  drow.area += r.area;

  if (Array.isArray(r.waivedChecks)) {
    for (const w of r.waivedChecks) {
      const wrow = (waivedSummary[w] ??= { count: 0, area: 0 });
      wrow.count++;
      wrow.area += r.area;
    }
  }

  const list = (topByCategory[k] ??= []);
  list.push(r);
  list.sort((a, b) => b.area - a.area);
  if (list.length > 5) list.length = 5;
}
const nonBuilding: number[] = [];

interface SeenComponentRecord {
  lod: string;
  logical: string;
  sourceFeatureId: string;
  sourceFeatureIds?: string[];
  groupReplaced: boolean;
  regularized: boolean;
}

function run(dir: string, imported: boolean) {
  const totals: Counts = {},
    perBuilding: Counts = {},
    slots = new Set<string>(),
    bslots = new Set<string>();
  const seen = new Map<string, SeenComponentRecord>(),
    logicalSeen = new Set<string>(),
    crossing = new Set<string>(),
    owner = new Map<string, string>();
  const root = new T.Group(),
    materialRegistry = new ThemeMaterialRegistry();
  const add = (k: string, v: number) => {
    totals[k] = (totals[k] || 0) + v;
  };
  const seams = new Map<string, Map<string, [number, number]>>();
  let index = 0;
  for (const shard of plan.shards) {
    const pack = new TilePackSqliteStore(path.join(dir, shard.id + '.sqlite'));
    const meta = pack.getMetadata();
    assert.equal(
      meta.lodPolicyHash.split(':')[1],
      imported ? right.buildingProvider?.identity : undefined,
    );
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
      if (imported) {
        if (nonBuilding[index] !== cost.nonBuilding) add('nonBuildingChangedTiles', 1);
      } else nonBuilding.push(cost.nonBuilding);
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
          const info = d.featureInfos[r.infoIdx],
            id = info.id;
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
          if (!disagreements.has(id)) assert.equal(lod, decisions.get(id));
          const b = shard.grid.studyUtmBounds;
          for (let j = r.startFace * 3; j < r.endFace * 3; j++) {
            const i = (g.indices?.[j] ?? j) * 3;
            const e =
                m.minEasting + d.tileSizeMeters / 2 + g.positions[i] + g.localPositionOffset[0],
              h = g.positions[i + 1],
              north =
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
              )
                continue;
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
  // Compare both directions without rounding neighbouring vertices into different bins.
  const unmatched: string[] = [];
  let seamVertices = 0,
    maxNearestMetres = 0;
  for (const [key, pts] of seams) {
    for (const [id, p] of pts) {
      seamVertices++;
      let nearest = Infinity;
      for (const [other, q] of pts)
        if (other.split('/')[0] !== id.split('/')[0])
          nearest = Math.min(nearest, Math.hypot(p[0] - q[0], p[1] - q[1]));
      if (nearest > 0.002) unmatched.push(key + '/' + id + ' gap ' + nearest);
      if (isFinite(nearest)) maxNearestMetres = Math.max(maxNearestMetres, nearest);
    }
  }
  return {
    totals,
    slots: slots.size,
    buildingSlots: bslots.size,
    distribution: stats(perBuilding),
    seen,
    logicalSeen,
    crossing: crossing.size,
    importedCrossings: [...crossing].filter((k) => seen.get(k)?.lod !== 'osm').length,
    regularizedComponents: [...seen.values()].filter((r) => r.regularized).length,
    seamVertices,
    maxNearestMetres,
    discrepantCrossings: [...crossing].filter((k) => disagreements.has(k)),
    unpaired: unmatched.length,
    examples: unmatched.slice(0, 10),
  };
}
const { seen: a, logicalSeen: logicalA, ...baseline } = run(base, false);
const { seen: b, logicalSeen: logicalB, ...enabled } = run(candidate, true);

// Reconcile accounted whole-group substitutions: a candidate host with `_3d:groupReplaced === true`
// replaces its baseline logical parent's member parts and remainders while preserving logical identity.
const replacedByLogical = new Map<string, SeenComponentRecord>();
for (const rec of b.values()) {
  if (rec.groupReplaced) replacedByLogical.set(rec.logical, rec);
}
const groupReplacements: Array<{
  logical: string;
  hostComponent: string;
  lod: string;
  replacedBaselineComponents: string[];
}> = [];
const accountedMissing = new Set<string>();
const accountedExtra = new Set<string>();

for (const [logical, hostRec] of replacedByLogical) {
  const baselineComps = [...a.entries()]
    .filter(([, rec]) => rec.logical === logical)
    .map(([compId]) => compId);
  if (baselineComps.length > 0) {
    for (const compId of baselineComps) accountedMissing.add(compId);
    for (const [compId, rec] of b.entries()) {
      if (rec === hostRec) accountedExtra.add(compId);
    }
    groupReplacements.push({
      logical,
      hostComponent: [...b.entries()].find(([, rec]) => rec === hostRec)?.[0] ?? logical,
      lod: hostRec.lod,
      replacedBaselineComponents: baselineComps,
    });
  }
}

const missing = [...a.keys()].filter((k) => !b.has(k) && !accountedMissing.has(k)),
  extra = [...b.keys()].filter((k) => !a.has(k) && !accountedExtra.has(k));
const logicalMissing = [...logicalA].filter((k) => !logicalB.has(k)),
  logicalExtra = [...logicalB].filter((k) => !logicalA.has(k));
const absentImports = [...audits.values()].filter((r) => r.source !== 'osm' && !b.has(r.component));

const totalLogical = audits.size;
const totalAreaM2 = [...audits.values()].reduce((s, r) => s + Number(r.area || 0), 0);
const share = (count: number, area: number) => ({
  count,
  pctCount: totalLogical > 0 ? Number(((100 * count) / totalLogical).toFixed(3)) : 0,
  areaM2: Number(area.toFixed(2)),
  pctArea: totalAreaM2 > 0 ? Number(((100 * area) / totalAreaM2).toFixed(3)) : 0,
});

const lodKeys = ['2.2', '1.3', '1.2'] as const;
const byLod: Record<string, ReturnType<typeof share>> = {};
let importedCount = 0;
let importedArea = 0;
for (const lk of lodKeys) {
  const row = coverage[lk] ?? { count: 0, area: 0 };
  importedCount += row.count;
  importedArea += row.area;
  byLod[lk] = share(row.count, row.area);
}
const fallbackCount = totalLogical - importedCount;
const fallbackArea = totalAreaM2 - importedArea;

function classifyCeilingBucket(r: any): string {
  if (!r.reason) return 'imported';
  const reason = String(r.reason);
  const detail = String(r.detail ?? '');
  if (
    reason === 'open-or-elevated' ||
    reason === 'group' ||
    reason === 'ambiguous' ||
    reason === 'no-single-id' ||
    (reason === 'unavailable' && detail === 'non-pand-bag-id')
  ) {
    return 'structuralExclusions';
  }
  if (
    (reason === 'unavailable' && detail === 'spatial-reid-match') ||
    (reason === 'disagreement' && detail === 'moderate-edge-shift')
  ) {
    return 'borderlineWatchlist';
  }
  if (reason === 'unavailable') {
    return 'sourceUnavailable';
  }
  if (
    reason === 'quality' ||
    reason === 'no-valid-lod' ||
    reason === 'invalid-footprint-or-ground' ||
    reason === 'invalid-shell' ||
    reason === 'duplicate'
  ) {
    return 'sourceQualityAndGeometry';
  }
  return 'spatialAndSafetyVetoes';
}

const ceilingRaw: Record<string, { count: number; area: number }> = {
  imported: { count: 0, area: 0 },
  structuralExclusions: { count: 0, area: 0 },
  sourceUnavailable: { count: 0, area: 0 },
  sourceQualityAndGeometry: { count: 0, area: 0 },
  spatialAndSafetyVetoes: { count: 0, area: 0 },
  borderlineWatchlist: { count: 0, area: 0 },
};
for (const r of audits.values()) {
  const bucket = classifyCeilingBucket(r);
  ceilingRaw[bucket].count++;
  ceilingRaw[bucket].area += Number(r.area || 0);
}
const ceilingBreakdown = Object.fromEntries(
  Object.entries(ceilingRaw).map(([k, v]) => [k, share(v.count, v.area)]),
);

let importedNewlyOccupiedAreaM2 = 0;
let importedUnoccupiedOsmAreaM2 = 0;
let priorityWaivedCount = 0;
let priorityWaivedOsmAreaM2 = 0;
let priorityWaivedNewlyOccupiedAreaM2 = 0;
let priorityWaivedUnoccupiedOsmAreaM2 = 0;
for (const r of audits.values()) {
  if (r.source !== 'osm' && r.metrics) {
    const newOcc = Number(r.metrics.newlyOccupiedAreaM2 ?? 0);
    const unocc = Number(r.metrics.unoccupiedOsmAreaM2 ?? 0);
    importedNewlyOccupiedAreaM2 += newOcc;
    importedUnoccupiedOsmAreaM2 += unocc;
    if (Array.isArray(r.waivedChecks) && r.waivedChecks.includes('3dbag-priority')) {
      priorityWaivedCount++;
      priorityWaivedOsmAreaM2 += Number(r.area || 0);
      priorityWaivedNewlyOccupiedAreaM2 += newOcc;
      priorityWaivedUnoccupiedOsmAreaM2 += unocc;
    }
  }
}

const coverageSummary = {
  totalLogical,
  totalAreaM2: Number(totalAreaM2.toFixed(2)),
  imported: share(importedCount, importedArea),
  byLod,
  fallback: share(fallbackCount, fallbackArea),
  footprintAreaChanges: {
    importedNewlyOccupiedAreaM2: Number(importedNewlyOccupiedAreaM2.toFixed(2)),
    importedUnoccupiedOsmAreaM2: Number(importedUnoccupiedOsmAreaM2.toFixed(2)),
    importedNetAreaDeltaM2: Number(
      (importedNewlyOccupiedAreaM2 - importedUnoccupiedOsmAreaM2).toFixed(2),
    ),
    priorityWaivedCount,
    priorityWaivedOsmAreaM2: Number(priorityWaivedOsmAreaM2.toFixed(2)),
    priorityWaivedNewlyOccupiedAreaM2: Number(priorityWaivedNewlyOccupiedAreaM2.toFixed(2)),
    priorityWaivedUnoccupiedOsmAreaM2: Number(priorityWaivedUnoccupiedOsmAreaM2.toFixed(2)),
  },
  byCategory: Object.entries(coverage)
    .sort((x, y) => y[1].count - x[1].count || x[0].localeCompare(y[0]))
    .map(([category, v]) => ({ category, ...share(v.count, v.area) })),
  byDetail: Object.entries(coverageByDetail)
    .sort((x, y) => y[1].count - x[1].count || x[0].localeCompare(y[0]))
    .map(([detail, v]) => ({ detail, ...share(v.count, v.area) })),
  waivedChecks: Object.entries(waivedSummary)
    .sort((x, y) => y[1].count - x[1].count || x[0].localeCompare(y[0]))
    .map(([check, v]) => ({ check, ...share(v.count, v.area) })),
  ceilingBreakdown,
};

const independentPartSummary = {
  count: independentPartAudits.size,
  imported: [...independentPartAudits.values()].filter((r) => r.source !== 'osm').length,
  fallback: [...independentPartAudits.values()].filter((r) => r.source === 'osm').length,
  osmAreaM2: Number(
    [...independentPartAudits.values()].reduce((s, r) => s + Number(r.area || 0), 0).toFixed(2),
  ),
  physicalAreaM2: Number(
    [...independentPartAudits.values()]
      .reduce((s, r) => s + Number(r.physicalArea ?? r.area ?? 0), 0)
      .toFixed(2),
  ),
};

const result = {
  identity: right.buildingProvider.identity,
  selectionPolicy: (right.buildingProvider as any).selectionPolicy ?? 'conservative',
  preparePolicy: (right.buildingProvider as any).info?.preparePolicy ?? 'prepare-v1',
  screenPolicy: (right.buildingProvider as any).info?.screen?.policy ?? 'unknown',
  coverage,
  coverageByDetail,
  coverageSummary,
  independentParts: independentPartSummary,
  waivedSummary,
  biggest,
  topByCategory,
  groupReplacements: {
    count: groupReplacements.length,
    replacedBaselineComponentCount: accountedMissing.size,
    entries: groupReplacements,
  },
  logical: audits.size,
  decisionDifferences: disagreements.size,
  minOutsideDistance: disagreements.size
    ? Math.min(...[...disagreements].map((k) => margins[k]))
    : null,
  missing,
  extra,
  logicalMissing,
  logicalExtra,
  absentImports: absentImports.length,
  baseline,
  enabled,
};
fs.writeFileSync(output, JSON.stringify(result, null, 2) + '\n');
console.log({
  identity: result.identity,
  selectionPolicy: result.selectionPolicy,
  preparePolicy: result.preparePolicy,
  screenPolicy: result.screenPolicy,
  logical: audits.size,
  independentParts: independentPartSummary.count,
  imported: coverageSummary.imported,
  byLod: coverageSummary.byLod,
  footprintAreaChanges: coverageSummary.footprintAreaChanges,
  ceilingBreakdown,
  groupReplacements: groupReplacements.length,
  missing: missing.length,
  extra: extra.length,
  logicalMissing: logicalMissing.length,
  logicalExtra: logicalExtra.length,
  decisionDifferences: disagreements.size,
  unpaired: enabled.unpaired,
});
