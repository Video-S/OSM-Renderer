import { OverijsselOsmStore } from './OverijsselOsmStore';
import {
  createRegionalMosaicPlan,
  getRegionalShardQueryBounds,
  type RegionalMosaicIndex,
} from '../../world/tiling/RegionalMosaicPlan';
import { LocalGeoJsonProvider, clipPolygonRingsToBox } from '../../world/LocalGeoJsonProvider';
import { resolveBarrierStructuralContexts } from '../../world/StructuralContextResolver';
import { resolvePhysicalObjectContexts } from '../../world/PhysicalObjectContextResolver';
import { resolveSurfaceVisibility } from '../../world/SurfaceVisibilityPolicy';
import {
  PHYSICAL_POINT_OBJECT_TYPES,
  classifyPhysicalPointObject,
} from '../../world/LocalPhysicalObjectSemantics';
import { pointInHalfOpenBox } from '../../world/tiling/TileGrid';
import type { DecodedTilePayload } from '../../world/tiling/TilePackContract';
import type { CoordinateTransformer } from '../../world/WorldCoordinates';
import type { RepresentativeElementSample } from './GeographicCoverageAudit';

const MAX_SAMPLES_PER_BUCKET = 20;

const PHYSICAL_OBJECT_CATEGORIES = new Set<string>([
  'Barrier & Wall',
  'Access & Barrier',
  'Building Entrance',
  'Public Transport',
  'Traffic Control',
  'Street Furniture & Amenity',
]);

export interface LocalPhysicalObjectsAuditReport {
  reconciled: boolean;
  generatedGeometryFragments: number;
  metadataOnlyFeatureInfos: number;
  duplicatePointObjectTiles: {
    count: number;
    samples: RepresentativeElementSample[];
  };
  geometryByGroup: Record<
    'barriers' | 'physicalPointObjects' | 'structuralLandmarks' | 'foliageInstances',
    {
      staticBatches: number;
      instancedBatches: number;
      triangles: number;
      vertices: number;
      instances: number;
      uniqueMaterialSlots: number;
    }
  >;
  uniqueMaterialSlotsTotal: number;
  renderedUniqueSourceIds: {
    total: number;
    barriers: number;
    accessControl: number;
    buildingEntrances: number;
    publicTransport: number;
    trafficControl: number;
    streetFurniture: number;
    structuralLandmarks: number;
  };
  renderedBySubtype: Record<string, number>;
  reconciliation: {
    rawSourceIdentitiesPreGeoJson: number;
    droppedBeforeGeoJson: {
      total: number;
      samples: RepresentativeElementSample[];
    };
    eligiblePhysicalObjects: number;
    intentionallyExcluded: {
      total: number;
      byReason: Record<string, number>;
    };
    metadataOnly: {
      total: number;
      byReason: Record<string, number>;
    };
    deduplicatedObjects: {
      total: number;
      byReason: Record<string, number>;
    };
    invalidSourceGeometry: {
      total: number;
      byReason: Record<string, number>;
    };
    unexplainedLoss: {
      total: number;
      samples: RepresentativeElementSample[];
    };
  };
  representativeSamples: {
    barriers: RepresentativeElementSample[];
    accessControl: RepresentativeElementSample[];
    buildingEntrances: RepresentativeElementSample[];
    publicTransport: RepresentativeElementSample[];
    trafficControl: RepresentativeElementSample[];
    streetFurniture: RepresentativeElementSample[];
    metadataOnly: RepresentativeElementSample[];
    intentionallyExcluded: RepresentativeElementSample[];
    deduplicatedObjects: RepresentativeElementSample[];
    unexplainedLoss: RepresentativeElementSample[];
  };
}

function isPhysicalObjectCandidateRawTags(
  type: 'node' | 'way' | 'relation',
  tags: Record<string, string>
): boolean {
  if (type === 'way' || type === 'relation') {
    if (tags.barrier && tags.barrier !== 'no') return true;
    return false;
  }
  // Nodes: delegate to classifyPhysicalPointObject so raw pre-GeoJSON candidate set matches semantics
  const classified = classifyPhysicalPointObject(tags as Record<string, unknown>);
  return classified !== null;
}

function polylineIntersectsBox(
  points: [number, number][],
  minX: number,
  minZ: number,
  maxX: number,
  maxZ: number
): boolean {
  if (!points || points.length < 2) return false;
  let pMinX = Infinity;
  let pMaxX = -Infinity;
  let pMinZ = Infinity;
  let pMaxZ = -Infinity;
  for (const [x, z] of points) {
    if (x >= minX && x <= maxX && z >= minZ && z <= maxZ) return true;
    if (x < pMinX) pMinX = x;
    if (x > pMaxX) pMaxX = x;
    if (z < pMinZ) pMinZ = z;
    if (z > pMaxZ) pMaxZ = z;
  }
  return !(pMaxX < minX || pMinX > maxX || pMaxZ < minZ || pMinZ > maxZ);
}

function toLonLat(
  x: number,
  z: number,
  projection: CoordinateTransformer
): [number, number] | undefined {
  if (!Number.isFinite(x) || !Number.isFinite(z)) return undefined;
  const [lon, lat] = projection.toGeo(x, z);
  if (!Number.isFinite(lon) || !Number.isFinite(lat)) return undefined;
  return [Number(lon.toFixed(6)), Number(lat.toFixed(6))];
}

function computeLocalPointsMidLonLat(
  points: [number, number][] | undefined,
  projection: CoordinateTransformer
): [number, number] | undefined {
  if (!points || points.length === 0) return undefined;
  const mid = points[Math.floor(points.length / 2)];
  return mid ? toLonLat(mid[0], mid[1], projection) : undefined;
}

/**
 * Local 3D physical objects and access infrastructure coverage audit (TKT-053).
 * Verifies geometry-backed emission, deterministic single-tile point ownership,
 * pre-GeoJSON SQLite source retention, and explicit exclusion/metadata-only/deduplication accounting.
 */
export class LocalPhysicalObjectsAudit {
  private readonly groupStats: Record<
    'barriers' | 'physicalPointObjects' | 'structuralLandmarks' | 'foliageInstances',
    {
      staticBatches: number;
      instancedBatches: number;
      triangles: number;
      vertices: number;
      instances: number;
      materialSlots: Set<string>;
    }
  > = {
    barriers: {
      staticBatches: 0,
      instancedBatches: 0,
      triangles: 0,
      vertices: 0,
      instances: 0,
      materialSlots: new Set<string>(),
    },
    physicalPointObjects: {
      staticBatches: 0,
      instancedBatches: 0,
      triangles: 0,
      vertices: 0,
      instances: 0,
      materialSlots: new Set<string>(),
    },
    structuralLandmarks: {
      staticBatches: 0,
      instancedBatches: 0,
      triangles: 0,
      vertices: 0,
      instances: 0,
      materialSlots: new Set<string>(),
    },
    foliageInstances: {
      staticBatches: 0,
      instancedBatches: 0,
      triangles: 0,
      vertices: 0,
      instances: 0,
      materialSlots: new Set<string>(),
    },
  };

  private readonly allMaterialSlots = new Set<string>();
  private readonly geometryFragments = new Set<string>();
  private metadataOnlyFeatureInfos = 0;

  private readonly renderedAllSourceIds = new Set<string>();
  private readonly renderedBarrierSourceIds = new Set<string>();
  private readonly renderedPointObjectSourceIds = new Set<string>();
  private readonly renderedAccessControlIds = new Set<string>();
  private readonly renderedEntranceIds = new Set<string>();
  private readonly renderedPublicTransportIds = new Set<string>();
  private readonly renderedTrafficControlIds = new Set<string>();
  private readonly renderedStreetFurnitureIds = new Set<string>();
  private readonly renderedStructuralLandmarkIds = new Set<string>();
  private readonly renderedSourceIdsBySubtype = new Map<string, Set<string>>();

  // Track which tiles emitted each point node/* source ID to catch duplicate cross-tile point ownership
  private readonly pointNodeTiles = new Map<string, Set<string>>();

  // Reconciliation accumulators
  private readonly rawPreGeoJsonIds = new Set<string>();
  private readonly droppedBeforeGeoJsonIds = new Set<string>();
  private readonly droppedBeforeGeoJsonSamples: RepresentativeElementSample[] = [];
  private readonly eligiblePhysicalIds = new Set<string>();
  private readonly excludedIds = new Set<string>();
  private readonly excludedByReason = new Map<string, Set<string>>();
  private readonly metadataOnlyIds = new Set<string>();
  private readonly metadataOnlyByReason = new Map<string, Set<string>>();
  private readonly deduplicatedIds = new Set<string>();
  private readonly deduplicatedByReason = new Map<string, Set<string>>();
  private readonly invalidIds = new Set<string>();
  private readonly invalidByReason = new Map<string, Set<string>>();
  private readonly unexplainedLossIds = new Set<string>();

  private readonly sampleBuckets: LocalPhysicalObjectsAuditReport['representativeSamples'] = {
    barriers: [],
    accessControl: [],
    buildingEntrances: [],
    publicTransport: [],
    trafficControl: [],
    streetFurniture: [],
    metadataOnly: [],
    intentionallyExcluded: [],
    deduplicatedObjects: [],
    unexplainedLoss: [],
  };
  private readonly sampleSeen = new Map<string, Set<string>>();

  private pushSample(
    bucket: keyof LocalPhysicalObjectsAuditReport['representativeSamples'],
    sample: RepresentativeElementSample
  ): void {
    const arr = this.sampleBuckets[bucket];
    if (arr.length >= MAX_SAMPLES_PER_BUCKET) return;
    let seen = this.sampleSeen.get(bucket);
    if (!seen) {
      seen = new Set<string>();
      this.sampleSeen.set(bucket, seen);
    }
    if (seen.has(sample.id)) return;
    seen.add(sample.id);
    arr.push(sample);
  }

  private addReasonId(map: Map<string, Set<string>>, reason: string, id: string): void {
    let set = map.get(reason);
    if (!set) {
      set = new Set<string>();
      map.set(reason, set);
    }
    set.add(id);
  }

  private recordRenderedSubtype(subtype: string, sourceId: string): void {
    let set = this.renderedSourceIdsBySubtype.get(subtype);
    if (!set) {
      set = new Set<string>();
      this.renderedSourceIdsBySubtype.set(subtype, set);
    }
    set.add(sourceId);
  }

  observe(tile: DecodedTilePayload): void {
    const referencedFeatureIndices = new Set<number>();
    const tileKey = `${tile.tx}/${tile.ty}`;

    for (const mesh of tile.meshes) {
      const vertCount = Math.floor(mesh.positions.length / 3);
      const triCount = Math.floor((mesh.indices?.length ?? vertCount) / 3);
      const meshFeatureIndices = new Set<number>();
      if (triCount > 0) {
        if (mesh.singleFeatureIdx >= 0) {
          referencedFeatureIndices.add(mesh.singleFeatureIdx);
          meshFeatureIndices.add(mesh.singleFeatureIdx);
        }
        for (const range of mesh.faceRanges) {
          if (range.endFace > range.startFace) {
            referencedFeatureIndices.add(range.infoIdx);
            meshFeatureIndices.add(range.infoIdx);
          }
        }
      }

      const isBarrierMesh = mesh.layer === 'barriers';
      const isPhysicalPointMesh =
        mesh.layer === 'foliage' && mesh.name.startsWith('StreetFurniture_');
      const isStructuralLandmarkMesh =
        mesh.layer === 'foliage' && mesh.name === 'PointLandmarks_3D';

      if (!isBarrierMesh && !isPhysicalPointMesh && !isStructuralLandmarkMesh) continue;

      const groupKey = isBarrierMesh
        ? 'barriers'
        : isPhysicalPointMesh
          ? 'physicalPointObjects'
          : 'structuralLandmarks';
      const stats = this.groupStats[groupKey];
      stats.staticBatches += 1;
      stats.vertices += vertCount;
      stats.triangles += triCount;
      for (const slot of mesh.materialSlotKeys) {
        stats.materialSlots.add(slot);
        this.allMaterialSlots.add(slot);
      }

      if (triCount === 0) continue;

      for (const idx of meshFeatureIndices) {
        const info = tile.featureInfos[idx];
        if (!info) continue;

        this.geometryFragments.add(`${tileKey}/${groupKey}/${info.id}`);
        const sourceIds =
          info.sourceFeatureIds && info.sourceFeatureIds.length > 0
            ? info.sourceFeatureIds
            : [info.sourceFeatureId || info.id];

        for (const sid of sourceIds) {
          if (!sid) continue;
          this.renderedAllSourceIds.add(sid);
          const subtypeKey = `${groupKey}:${info.subtype || 'unknown'}`;
          this.recordRenderedSubtype(subtypeKey, sid);

          if (isBarrierMesh) {
            this.renderedBarrierSourceIds.add(sid);
            this.pushSample('barriers', {
              id: sid,
              summary: `${info.primaryTag} h=${info.height ?? '?'}m w=${info.width ?? '?'}m (tile ${tile.tx},${tile.ty})`,
            });
          } else {
            this.renderedPointObjectSourceIds.add(sid);
            if (sid.startsWith('node/')) {
              let tset = this.pointNodeTiles.get(sid);
              if (!tset) {
                tset = new Set<string>();
                this.pointNodeTiles.set(sid, tset);
              }
              tset.add(tileKey);
            }

            if (isStructuralLandmarkMesh) {
              this.renderedStructuralLandmarkIds.add(sid);
            } else if (info.category === 'Access & Barrier') {
              this.renderedAccessControlIds.add(sid);
              this.pushSample('accessControl', {
                id: sid,
                summary: `${info.primaryTag} (tile ${tile.tx},${tile.ty})`,
              });
            } else if (info.category === 'Building Entrance') {
              this.renderedEntranceIds.add(sid);
              this.pushSample('buildingEntrances', {
                id: sid,
                summary: `${info.primaryTag} (tile ${tile.tx},${tile.ty})`,
              });
            } else if (info.category === 'Public Transport') {
              this.renderedPublicTransportIds.add(sid);
              this.pushSample('publicTransport', {
                id: sid,
                summary: `${info.primaryTag} (tile ${tile.tx},${tile.ty})`,
              });
            } else if (info.category === 'Traffic Control') {
              this.renderedTrafficControlIds.add(sid);
              this.pushSample('trafficControl', {
                id: sid,
                summary: `${info.primaryTag} (tile ${tile.tx},${tile.ty})`,
              });
            } else {
              this.renderedStreetFurnitureIds.add(sid);
              this.pushSample('streetFurniture', {
                id: sid,
                summary: `${info.primaryTag} (tile ${tile.tx},${tile.ty})`,
              });
            }
          }
        }
      }
    }

    for (const batch of tile.instancedBatches) {
      if (batch.instanceCount > 0 && batch.instanceFeatureIdxs) {
        for (let i = 0; i < batch.instanceFeatureIdxs.length; i++) {
          const idx = batch.instanceFeatureIdxs[i];
          if (idx >= 0) referencedFeatureIndices.add(idx);
        }
      }
      if (batch.layer === 'foliage') {
        const stats = this.groupStats.foliageInstances;
        stats.instancedBatches += 1;
        stats.instances += batch.instanceCount;
        stats.materialSlots.add(batch.materialSlotKey);
        this.allMaterialSlots.add(batch.materialSlotKey);
      }
    }

    // Detect metadata-only featureInfos in physical-object categories with zero backing geometry
    for (let i = 0; i < tile.featureInfos.length; i++) {
      if (referencedFeatureIndices.has(i)) continue;
      const info = tile.featureInfos[i];
      if (info && PHYSICAL_OBJECT_CATEGORIES.has(info.category)) {
        this.metadataOnlyFeatureInfos += 1;
      }
    }
  }

  reconcile(raw: RegionalMosaicIndex, indexPath?: string): void {
    if (!indexPath) return;
    const store = new OverijsselOsmStore(indexPath, {
      expectedSha256: raw.sourceSha256,
      expectedSnapshotId: raw.snapshotId,
      allowCustomSnapshot: true,
    });
    try {
      for (const shard of createRegionalMosaicPlan(raw.config).shards) {
        const { grid } = shard;
        const rawCandidatesInShard = new Map<
          string,
          { type: 'node' | 'way' | 'relation'; tags: Record<string, string>; lonLat?: [number, number] }
        >();

        const result = store.queryBBox({
          ...getRegionalShardQueryBounds(shard, raw.config.contextMarginMeters),
          locationName: grid.name,
          auditRawElement: (id, type, tags, lonLat) => {
            if (!isPhysicalObjectCandidateRawTags(type, tags)) return;
            // For nodes, restrict pre-GeoJSON accounting to nodes within the shard's own tile bounds
            if (type === 'node' && lonLat) {
              const [lx, lz] = grid.projection.toLocal(lonLat[0], lonLat[1]);
              const inTile = grid.tiles.some((t) => pointInHalfOpenBox(lx, lz, t.localBounds));
              if (!inTile) return;
            }
            this.rawPreGeoJsonIds.add(id);
            rawCandidatesInShard.set(id, { type, tags, lonLat });
          },
        });

        const geoJsonIds = new Set<string>();
        for (const f of result.geojson.features) {
          const fid = String(f.id ?? f.properties?.id ?? '');
          if (fid) geoJsonIds.add(fid);
        }

        // Check pre-GeoJSON conversion retention for candidate nodes and barrier ways
        for (const [id, entry] of rawCandidatesInShard.entries()) {
          if (!geoJsonIds.has(id) && entry.type === 'node') {
            this.droppedBeforeGeoJsonIds.add(id);
            if (this.droppedBeforeGeoJsonSamples.length < MAX_SAMPLES_PER_BUCKET) {
              this.droppedBeforeGeoJsonSamples.push({
                id,
                lonLat: entry.lonLat,
                summary: Object.entries(entry.tags)
                  .slice(0, 3)
                  .map(([k, v]) => `${k}=${v}`)
                  .join(','),
              });
            }
          }
        }

        const parsed = new LocalGeoJsonProvider().parseGeoJson(
          result.geojson,
          grid.name,
          undefined,
          undefined,
          {
            coordinateTransformer: grid.projection,
            disableRegionClipping: true,
          }
        );

        for (const [reason, entry] of Object.entries(
          parsed.diagnostics?.rejectedInvalid.byReason ?? {}
        )) {
          if (reason.includes('barrier') || reason.includes('landmark')) {
            for (const sid of entry.sampleIds) {
              this.invalidIds.add(sid);
              this.addReasonId(this.invalidByReason, reason, sid);
            }
          }
        }

        const barrierResolution = resolveBarrierStructuralContexts(
          parsed.barriers || [],
          parsed.roads || [],
          parsed.railways || []
        );
        const physicalPlan = resolvePhysicalObjectContexts({
          barriers: parsed.barriers || [],
          landmarks: parsed.landmarks || [],
          roads: parsed.roads || [],
          railways: parsed.railways || [],
          buildings: parsed.buildings || [],
          landuse: parsed.landuse || [],
        });

        // Reconcile barriers
        for (const bar of parsed.barriers || []) {
          const sid = bar.sourceFeatureId || bar.id;
          if (bar.barrierType === 'tree_row') continue; // Represented via foliage instances

          const intersectsAnyTile = grid.tiles.some((tile) => {
            const { minX, minZ, maxX, maxZ } = tile.localBounds;
            if (bar.geometryMode === 'polygonal_footprint' && bar.polygon) {
              return clipPolygonRingsToBox(bar.polygon, minX, minZ, maxX, maxZ).polygons.length > 0;
            }
            return polylineIntersectsBox(bar.points, minX, minZ, maxX, maxZ);
          });
          if (!intersectsAnyTile) continue;

          const ctx = barrierResolution.contextsById.get(bar.id);
          if (resolveSurfaceVisibility(bar) === 'concealed_indoor') {
            this.excludedIds.add(sid);
            this.addReasonId(this.excludedByReason, 'concealed_indoor_barrier', sid);
            this.pushSample('intentionallyExcluded', {
              id: sid,
              lonLat: computeLocalPointsMidLonLat(bar.points, grid.projection),
              summary: `barrier=${bar.barrierType}: concealed_indoor`,
            });
            continue;
          }
          if (ctx?.rendersInSubterraneanLayer) {
            this.excludedIds.add(sid);
            this.addReasonId(this.excludedByReason, 'underground_barrier', sid);
            this.pushSample('intentionallyExcluded', {
              id: sid,
              lonLat: computeLocalPointsMidLonLat(bar.points, grid.projection),
              summary: `barrier=${bar.barrierType}: underground`,
            });
            continue;
          }

          // Skip if gate openings carved away 100% of a tiny barrier segment
          const cutSegs = physicalPlan.cutBarrierPolylinesById.get(bar.id);
          if (cutSegs && cutSegs.length === 0) {
            this.deduplicatedIds.add(sid);
            this.addReasonId(this.deduplicatedByReason, 'barrier_fully_occupied_by_gate_opening', sid);
            continue;
          }

          this.eligiblePhysicalIds.add(sid);
          if (!this.renderedBarrierSourceIds.has(sid)) {
            this.unexplainedLossIds.add(sid);
            this.pushSample('unexplainedLoss', {
              id: sid,
              lonLat: computeLocalPointsMidLonLat(bar.points, grid.projection),
              summary: `barrier=${bar.barrierType} (${bar.geometryMode ?? 'open_linear'}): missing_from_decoded_tiles`,
            });
          }
        }

        // Reconcile physical point objects & structural landmarks
        for (const lm of parsed.landmarks || []) {
          if (lm.landmarkType === 'tree') continue; // Foliage instances
          const inTile = grid.tiles.some((t) =>
            pointInHalfOpenBox(lm.position[0], lm.position[1], t.localBounds)
          );
          if (!inTile) continue;

          const sid = lm.sourceFeatureId || lm.id;
          const lmCtx = physicalPlan.contextsByLandmarkId.get(lm.id);
          const lonLat = toLonLat(lm.position[0], lm.position[1], grid.projection);

          if (lmCtx?.suppressedReason === 'excluded_non_physical') {
            this.excludedIds.add(sid);
            this.addReasonId(this.excludedByReason, lm.representationReason ?? 'excluded_non_physical', sid);
            this.pushSample('intentionallyExcluded', {
              id: sid,
              lonLat,
              summary: `${lm.primaryTag}: ${lm.representationReason ?? 'excluded_non_physical'}`,
            });
            continue;
          }
          if (lmCtx?.suppressedReason === 'underground' || lmCtx?.suppressedReason === 'concealed_indoor') {
            this.excludedIds.add(sid);
            this.addReasonId(this.excludedByReason, lmCtx.suppressedReason, sid);
            this.pushSample('intentionallyExcluded', {
              id: sid,
              lonLat,
              summary: `${lm.primaryTag}: ${lmCtx.suppressedReason}`,
            });
            continue;
          }
          if (lmCtx?.suppressedReason === 'metadata_only' || lm.landmarkType === 'poi') {
            this.metadataOnlyIds.add(sid);
            this.addReasonId(this.metadataOnlyByReason, lm.representationReason ?? 'metadata_only', sid);
            this.pushSample('metadataOnly', {
              id: sid,
              lonLat,
              summary: `${lm.primaryTag}: ${lm.representationReason ?? 'metadata_only'}`,
            });
            continue;
          }
          if (lmCtx?.suppressedReason === 'deduplicated_stop') {
            this.deduplicatedIds.add(sid);
            this.addReasonId(this.deduplicatedByReason, 'deduplicated_transit_stop', sid);
            this.pushSample('deduplicatedObjects', {
              id: sid,
              lonLat,
              summary: `${lm.primaryTag}: deduplicated_stop`,
            });
            continue;
          }

          if (!PHYSICAL_POINT_OBJECT_TYPES.has(lm.landmarkType) && lm.landmarkType === 'transit_stop') {
            this.metadataOnlyIds.add(sid);
            this.addReasonId(this.metadataOnlyByReason, 'legacy_transit_stop_metadata_only', sid);
            continue;
          }

          this.eligiblePhysicalIds.add(sid);
          if (!this.renderedPointObjectSourceIds.has(sid)) {
            this.unexplainedLossIds.add(sid);
            this.pushSample('unexplainedLoss', {
              id: sid,
              lonLat,
              summary: `${lm.primaryTag} (${lm.landmarkType}): missing_from_decoded_tiles`,
            });
          }
        }
      }
    } finally {
      store.close();
    }
  }

  report(reconciled: boolean): LocalPhysicalObjectsAuditReport {
    const duplicatePointSamples: RepresentativeElementSample[] = [];
    let duplicatePointCount = 0;
    for (const [sid, tiles] of this.pointNodeTiles.entries()) {
      if (tiles.size > 1) {
        duplicatePointCount += 1;
        if (duplicatePointSamples.length < MAX_SAMPLES_PER_BUCKET) {
          duplicatePointSamples.push({
            id: sid,
            summary: `emitted in ${tiles.size} tiles: ${Array.from(tiles).join(', ')}`,
          });
        }
      }
    }

    const renderedBySubtype = Object.fromEntries(
      Array.from(this.renderedSourceIdsBySubtype.entries())
        .map(([k, set]) => [k, set.size] as const)
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    );

    const toCountRecord = (map: Map<string, Set<string>>): Record<string, number> =>
      Object.fromEntries(
        Array.from(map.entries())
          .map(([k, set]) => [k, set.size] as const)
          .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      );

    const serializeGroup = (
      g: typeof this.groupStats.barriers
    ) => ({
      staticBatches: g.staticBatches,
      instancedBatches: g.instancedBatches,
      triangles: g.triangles,
      vertices: g.vertices,
      instances: g.instances,
      uniqueMaterialSlots: g.materialSlots.size,
    });

    return {
      reconciled,
      generatedGeometryFragments: this.geometryFragments.size,
      metadataOnlyFeatureInfos: this.metadataOnlyFeatureInfos,
      duplicatePointObjectTiles: {
        count: duplicatePointCount,
        samples: duplicatePointSamples,
      },
      geometryByGroup: {
        barriers: serializeGroup(this.groupStats.barriers),
        physicalPointObjects: serializeGroup(this.groupStats.physicalPointObjects),
        structuralLandmarks: serializeGroup(this.groupStats.structuralLandmarks),
        foliageInstances: serializeGroup(this.groupStats.foliageInstances),
      },
      uniqueMaterialSlotsTotal: this.allMaterialSlots.size,
      renderedUniqueSourceIds: {
        total: this.renderedAllSourceIds.size,
        barriers: this.renderedBarrierSourceIds.size,
        accessControl: this.renderedAccessControlIds.size,
        buildingEntrances: this.renderedEntranceIds.size,
        publicTransport: this.renderedPublicTransportIds.size,
        trafficControl: this.renderedTrafficControlIds.size,
        streetFurniture: this.renderedStreetFurnitureIds.size,
        structuralLandmarks: this.renderedStructuralLandmarkIds.size,
      },
      renderedBySubtype,
      reconciliation: {
        rawSourceIdentitiesPreGeoJson: this.rawPreGeoJsonIds.size,
        droppedBeforeGeoJson: {
          total: this.droppedBeforeGeoJsonIds.size,
          samples: this.droppedBeforeGeoJsonSamples,
        },
        eligiblePhysicalObjects: this.eligiblePhysicalIds.size,
        intentionallyExcluded: {
          total: this.excludedIds.size,
          byReason: toCountRecord(this.excludedByReason),
        },
        metadataOnly: {
          total: this.metadataOnlyIds.size,
          byReason: toCountRecord(this.metadataOnlyByReason),
        },
        deduplicatedObjects: {
          total: this.deduplicatedIds.size,
          byReason: toCountRecord(this.deduplicatedByReason),
        },
        invalidSourceGeometry: {
          total: this.invalidIds.size,
          byReason: toCountRecord(this.invalidByReason),
        },
        unexplainedLoss: {
          total: this.unexplainedLossIds.size,
          samples: this.sampleBuckets.unexplainedLoss,
        },
      },
      representativeSamples: this.sampleBuckets,
    };
  }
}
