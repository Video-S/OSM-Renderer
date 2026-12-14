import { OverijsselOsmStore } from './OverijsselOsmStore';
import {
  createRegionalMosaicPlan,
  type RegionalMosaicIndex,
} from '../../world/tiling/RegionalMosaicPlan';
import { LocalGeoJsonProvider, clipPolygonRingsToBox } from '../../world/LocalGeoJsonProvider';
import type { DecodedTilePayload } from '../../world/tiling/TilePackContract';
import { exclusion, isPart, roofTypes, buildingColor } from '../../world/BuildingVolumes';

/** Geometry stays shard-local. Identity sets span all decoded shards. */
export class LocalBuildingAudit {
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
      const shape = String(t['roof:shape'] || 'flat');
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
    try {
      for (const { grid } of createRegionalMosaicPlan(raw.config).shards) {
        const source = new Set<string>();
        const result = store.queryBBox({
          ...grid.studyExpandedGeoBounds,
          locationName: grid.name,
          auditBuildingSource: (id, t) => {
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
          { coordinateTransformer: grid.projection, disableRegionClipping: true },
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
            if (!this.actual.has(id)) {
              const key = isPart(b.osmTags ?? {}) ? 'missingPartFragments' : 'missingOutlineFragments';
              this.increment(key);
              this.sample(key, id);
            }
          }
        }
      }
    } finally {
      store.close();
    }
  }
  report(reconciled: boolean) {
    return {
      reconciled,
      fragments: this.actual.size,
      counts: this.counts,
      unique: Object.fromEntries([...this.ids].map(([k, v]) => [k, v.size])),
      samples: this.samples,
    };
  }
}
