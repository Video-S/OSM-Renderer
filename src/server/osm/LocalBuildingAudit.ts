import { DatabaseSync } from 'node:sqlite';
import { ringEvidence, roofOutcome, sourceRings } from './BuildingReview';
import type { GroupReview } from '../../world/BuildingVolumes';
import { OverijsselOsmStore } from './OverijsselOsmStore';
import {
  createRegionalMosaicPlan,
  getRegionalShardQueryBounds,
  type RegionalMosaicIndex,
} from '../../world/tiling/RegionalMosaicPlan';
import { LocalGeoJsonProvider, clipPolygonRingsToBox } from '../../world/LocalGeoJsonProvider';
import type { DecodedTilePayload } from '../../world/tiling/TilePackContract';
import { exclusion, isPart, roofTypes, buildingColor } from '../../world/BuildingVolumes';

/** Geometry stays shard-local. Identity sets span all decoded shards. */
export class LocalBuildingAudit {
  private roofPairs = new Map<string, string>();
  private plans = new Map<string, string>();
  private roofConflicts = new Set<string>();
  private groupReview = new Map<string, GroupReview>();
  private elevatedGroupReview = new Map<string, GroupReview>();
  private rejected = new Map<
    string,
    { observations: number; projected: string[]; source: ReturnType<typeof sourceRings> }
  >();
  private conversions = new Map<string, { kind: string; via?: string; outline?: string }>();
  private provenance = new Set<string>();
  private ids = new Map<string, Set<string>>();
  private counts: Record<string, number> = Object.create(null);
  private actual = new Set<string>();
  private samples: Record<string, string[]> = Object.create(null);
  private add(kind: string, id: string) {
    const group = this.ids.get(kind) ?? new Set<string>();
    group.add(id);
    this.ids.set(kind, group);
  }
  private increment(key: string, n = 1) {
    this.counts[key] = (this.counts[key] ?? 0) + n;
  }
  private sample(key: string, id: string) {
    const a = (this.samples[key] ??= []);
    if (a.length < 30 && !a.includes(id)) a.push(id);
  }
  observe(tile: DecodedTilePayload) {
    for (const m of tile.meshes) {
      if (m.layer !== 'buildings') continue;
      this.increment('batches');
      this.increment('vertices', m.positions.length / 3);
      this.increment('triangles', (m.indices?.length ?? m.positions.length / 3) / 3);
      for (const k of m.materialSlotKeys) this.add('materialSlots', k);
    }
    const referenced = new Set<number>();
    for (const m of tile.meshes) {
      if (m.layer !== 'buildings') continue;
      if (m.singleFeatureIdx >= 0) referenced.add(m.singleFeatureIdx);
      for (const range of m.faceRanges)
        if (range.endFace > range.startFace) referenced.add(range.infoIdx);
    }
    for (const index of referenced) {
      const f = tile.featureInfos[index];
      if (f.category !== 'Building') continue;
      const t = f.osmTags;
      for (const id of f.sourceFeatureIds ?? []) this.provenance.add(id);
      const requested = String(t['roof:shape'] || 'flat').toLowerCase();
      const emitted = String(t['_3d:roof'] ?? '');
      const pair = JSON.stringify([requested, emitted]);
      if (this.roofPairs.has(f.id) && this.roofPairs.get(f.id) !== pair) this.roofConflicts.add(f.id);
      this.roofPairs.set(f.id, pair);
      if (t['_3d:incomplete'] && t['_3d:parent']) this.add('incompleteParents', String(t['_3d:parent']));
      if (t['_3d:remainder']) this.add('retainedRemainders', f.id);
      const fragment = [tile.tx, tile.ty, f.id].join('/');
      if (this.actual.has(fragment)) continue;
      this.actual.add(fragment);
      this.add('volumes', f.id);
      this.add(isPart(t) ? 'parts' : 'outlines', f.sourceFeatureId);
      if (t['_3d:parent']) {
        this.add('outlines', String(t['_3d:parent']));
        this.add('groups', String(t['_3d:parent']));
      }
      for (const key of ['association', 'height', 'base', 'roof', 'rise', 'incomplete']) {
        const value = t['_3d:' + key];
        if (value !== undefined) {
          this.add(key + ':' + value, f.id);
          this.sample(key + ':' + value, f.sourceFeatureId);
        }
      }
      const shape = requested;
      if (t['roof:shape'])
        this.add((roofTypes.includes(shape) ? 'supported:' : 'unsupported:') + shape, f.sourceFeatureId);
      if (t['_3d:roof'] && shape !== t['_3d:roof']) this.add('roofFallbacks', f.id);
      for (const key of ['roof', 'building'] as const) {
        if (buildingColor(t, key))
          this.add(
            key +
              ':' +
              (buildingColor({ [key + ':colour']: t[key + ':colour'] }, key) ? 'colour' : 'material'),
            f.id,
          );
      }
    }
  }
  reconcile(raw: RegionalMosaicIndex, index?: string) {
    if (!index) return;
    const store = new OverijsselOsmStore(index, {
      expectedSha256: raw.sourceSha256,
      expectedSnapshotId: raw.snapshotId,
      allowCustomSnapshot: true,
    });
    const db = new DatabaseSync(index, { readOnly: true });
    try {
      for (const shard of createRegionalMosaicPlan(raw.config).shards) {
        const { grid } = shard;
        const levels = new Map<string, { via: string; outline?: string }>();
        const outer = new Map<string, string>();
        const rawParts = new Set<string>();
        const source = new Set<string>();
        const result = store.queryBBox({
          ...getRegionalShardQueryBounds(shard, raw.config.contextMarginMeters),
          locationName: grid.name,
          auditBuildingSource: (id, t, members = []) => {
            if (isPart(t)) rawParts.add(id);
            if (t.type === 'multipolygon')
              for (const m of members)
                if (m.type === 'way' && (!m.role || m.role === 'outer')) outer.set('way/' + m.ref, id);
            if (t.type === 'building') {
              const o = members.find((m) => m.role === 'outline');
              for (const m of members)
                if (m.type === 'relation' && /^level_-?\d+$/.test(m.role))
                  levels.set('relation/' + m.ref, { via: id, outline: o && o.type + '/' + o.ref });
            }
            if (t.type === 'building') {
              this.add('rawBuildingRelations', id);
              return;
            }
            if (!exclusion(t)) source.add(id);
            if (t['roof:shape']) this.add('rawShape:' + t['roof:shape'], id);
          },
        });
        const data = new LocalGeoJsonProvider().parseGeoJson(
          result.geojson,
          grid.name,
          undefined,
          undefined,
          {
            coordinateTransformer: grid.projection,
            disableRegionClipping: true,
            onBuildingGroup: (g) => {
              if (g.uncovered === null || g.uncovered > 0.05) this.groupReview.set(g.component, g);
              if (
                g.elevated > 0 ||
                (g.elevatedDisjoint ?? 0) > 0 ||
                (g.externalDisjointSkipped ?? 0) > 0
              ) {
                this.elevatedGroupReview.set(g.component, g);
              }
            },
            onRejectedBuildingRing: (id, ring) => {
              const entry = this.rejected.get(id) ?? {
                observations: 0,
                projected: [],
                source: sourceRings(db, id),
              };
              entry.observations++;
              const evidence = ringEvidence(ring);
              if (!entry.projected.includes(evidence)) entry.projected.push(evidence);
              this.rejected.set(id, entry);
            },
          },
        );
        for (const f of result.geojson.features) {
          const t = f.properties ?? {};
          if (!t.building && !isPart(t)) continue;
          source.delete(String(f.id));
          const reason = exclusion(t);
          this.add(
            reason ? 'excluded:' + reason : isPart(t) ? 'queryEligibleParts' : 'queryEligibleOutlines',
            String(f.id),
          );
          for (const id of [t._partRelations, t._outlineRelations].filter(Boolean).join(',').split(','))
            if (id) this.add('queryRelations', id);
        }
        for (const id of source) {
          const via = outer.get(id);
          const level = levels.get(id);
          const assembled =
            via &&
            result.geojson.features.some(
              (f: any) =>
                f.id === via &&
                ['Polygon', 'MultiPolygon'].includes(f.geometry?.type) &&
                !f.properties?.tainted,
            );
          const detail = level
            ? { kind: 'levelCollection', ...level }
            : assembled
              ? { kind: rawParts.has(id) ? 'partOnOuter' : 'multipolygonOuter', via }
              : { kind: 'unexplained', via };
          this.conversions.set(id, detail);
          this.add('rawIdsAbsentAfterConversion', id);
          this.sample('rawIdsAbsentAfterConversion', id);
        }
        for (const [key, reason] of Object.entries(data.diagnostics?.rejectedInvalid.byReason ?? {})) {
          if (key.includes('building')) {
            this.increment('rejectedInQueries:' + key, reason.count);
            for (const id of reason.sampleIds) this.sample(key, id);
          }
        }
        for (const b of data.buildings) {
          for (const tile of grid.tiles) {
            const { minX, minZ, maxX, maxZ } = tile.localBounds;
            if (!clipPolygonRingsToBox(b.footprint, minX, minZ, maxX, maxZ).polygons.length) continue;
            const id = [tile.tx, tile.ty, b.id].join('/');
            if (this.actual.has(id) && b.roofPlan) {
              const plan = b.roofPlan.shape;
              if (this.plans.has(b.id) && this.plans.get(b.id) !== plan) this.roofConflicts.add(b.id);
              this.plans.set(b.id, plan);
            }
            if (!this.actual.has(id)) {
              const key = isPart(b.osmTags ?? {}) ? 'missingPartFragments' : 'missingOutlineFragments';
              this.increment(key);
              this.sample(key, id);
            }
          }
        }
      }
    } finally {
      db.close();
      store.close();
    }
  }
  report(reconciled: boolean) {
    const roofTransitions: Record<string, number> = {};
    const fallbackSamples: Record<string, string[]> = {};
    for (const [id, pair] of this.roofPairs) {
      const [requested, emitted] = JSON.parse(pair);
      const reason = this.roofConflicts.has(id)
        ? 'inconsistent'
        : roofOutcome(requested, emitted, this.plans.get(id));
      const key =
        reason === 'inconsistent'
          ? reason
          : requested + ' -> ' + (emitted || 'unknown') + ' (' + reason + ')';
      roofTransitions[key] = (roofTransitions[key] ?? 0) + 1;
      if (reason !== 'emitted') {
        const list = (fallbackSamples[reason] ??= []);
        if (list.length < 30) list.push(id);
      }
    }
    const conversions = Object.fromEntries(
      [...this.conversions].map(([id, e]) => {
        const target = e.outline ?? e.via;
        const represented = !!target && this.ids.get('outlines')?.has(target) === true;
        return [
          id,
          {
            ...e,
            represented,
            pickProvenance: this.provenance.has(id),
            accounted:
              represented &&
              this.provenance.has(id) &&
              (e.kind === 'levelCollection' || e.kind === 'multipolygonOuter'),
          },
        ];
      }),
    );
    const elevatedGroups = [...this.elevatedGroupReview.values()].filter(
      (g) => this.ids.get('groups')?.has(g.parent) || this.ids.get('outlines')?.has(g.parent),
    );
    const elevatedGroupSummary = {
      totalGroupsWithElevatedOrDisjoint: elevatedGroups.length,
      completeGroupsCoveredOnlyByElevatedParts: elevatedGroups.filter(
        (g) => g.uncovered !== null && g.uncovered <= 0.05 && Boolean(g.elevatedPartsOnly),
      ).length,
      groupsWithDisjointElevatedMembers: elevatedGroups.filter((g) => (g.elevatedDisjoint ?? 0) > 0).length,
      groupsWithOverlappingElevatedMembers: elevatedGroups.filter((g) => (g.elevatedOverlapping ?? 0) > 0).length,
      groupsWithExternalDisjointSkipped: elevatedGroups.filter((g) => (g.externalDisjointSkipped ?? 0) > 0).length,
      totalRetainedAreaM2:
        Math.round(elevatedGroups.reduce((sum, g) => sum + (g.retained || 0), 0) * 100) / 100,
    };
    return {
      conversions,
      roofTransitions,
      fallbackSamples,
      inconsistentRoofIds: [...this.roofConflicts],
      incompleteGroups: [...this.groupReview.values()].filter((g) =>
        this.ids.get('incompleteParents')?.has(g.parent),
      ),
      elevatedGroupSummary,
      elevatedGroups,
      rejectedRingIdentities: this.rejected.size,
      rejectedRings: Object.fromEntries(this.rejected),
      reconciled,
      fragments: this.actual.size,
      counts: this.counts,
      unique: Object.fromEntries([...this.ids].map(([k, v]) => [k, v.size])),
      samples: this.samples,
    };
  }
}
