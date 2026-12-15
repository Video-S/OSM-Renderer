import { OverijsselOsmStore } from './OverijsselOsmStore';
import {
  createRegionalMosaicPlan,
  getRegionalShardQueryBounds,
  type RegionalMosaicIndex,
} from '../../world/tiling/RegionalMosaicPlan';
import { LocalGeoJsonProvider, clipPolygonRingsToBox } from '../../world/LocalGeoJsonProvider';
import { classifyGeoJsonFeature } from '../../world/FeatureCatalogue';
import {
  isBuriedOrNonSurfaceWaterway,
  isSurfaceExposedLinearWaterway,
  isSurfaceExposedWaterBody,
  resolveLandWaterExclusion,
} from '../../world/LocalLandWaterSemantics';
import { resolveAndValidatePlanarPolygons } from '../../world/PlanarLayerValidator';
import type { DecodedTilePayload } from '../../world/tiling/TilePackContract';
import type { CoordinateTransformer } from '../../world/WorldCoordinates';
import type { RepresentativeElementSample } from './GeographicCoverageAudit';

const LAND_WATER_LAYER_SET = new Set<string>(['landuse', 'parks', 'water']);
const MAX_SAMPLES_PER_BUCKET = 20;

export interface LocalLandWaterAuditReport {
  reconciled: boolean;
  /** Total geometry-backed (tile, featureId) fragments across decoded landuse, parks, and water meshes */
  generatedGeometryFragments: number;
  /** FeatureInfos in landuse/parks/water categories present in metadata without any triangle-backed mesh reference */
  metadataOnlyFeatureInfos: number;
  /** Decoded geometry totals by relevant Local 3D layer */
  geometryByLayer: Record<
    'landuse' | 'parks' | 'water' | 'foliage',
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
  /** Unique rendered source feature IDs observed in decoded geometry */
  renderedUniqueSourceIds: {
    total: number;
    landuse: number;
    parks: number;
    waterBodies: number;
    linearWaterways: number;
    shrubbery: number;
    explicitSurfaceOverrides: number;
    intermittentWater: number;
  };
  /** Counts of rendered unique source IDs by subtype (top buckets) */
  renderedBySubtype: Record<string, number>;
  /** Full source-to-geometry reconciliation (populated when SQLite index and full mosaic are available) */
  reconciliation: {
    rawSourceIdentities: number;
    logicalAssembledFeatures: number;
    eligiblePhysicalSurfaces: number;
    intentionallyExcluded: {
      total: number;
      byReason: Record<string, number>;
    };
    invalidSourceGeometry: {
      total: number;
      byReason: Record<string, number>;
    };
    supersededBySpecificSurface: {
      total: number;
      deduplicatedOrUnioned: number;
      fullyCarvedByHigherSurface: number;
      waterwaySupersededByWaterBody: number;
    };
    unexplainedLoss: {
      total: number;
      samples: RepresentativeElementSample[];
    };
  };
  representativeSamples: {
    shrubbery: RepresentativeElementSample[];
    explicitSurfaceOverrides: RepresentativeElementSample[];
    intermittentWater: RepresentativeElementSample[];
    waterBodies: RepresentativeElementSample[];
    linearWaterways: RepresentativeElementSample[];
    supersededSurfaces: RepresentativeElementSample[];
    intentionallyExcluded: RepresentativeElementSample[];
    invalidGeometry: RepresentativeElementSample[];
    unexplainedLoss: RepresentativeElementSample[];
  };
}

function isLandOrWaterCandidateTags(tags: Record<string, unknown>): boolean {
  if (!tags || typeof tags !== 'object') return false;
  if (
    tags.landuse ||
    tags.natural ||
    tags.leisure ||
    tags.waterway ||
    tags.water ||
    tags.wetland ||
    tags.place === 'square' ||
    tags.amenity === 'parking' ||
    tags.amenity === 'parking_space' ||
    tags.amenity === 'marketplace' ||
    tags.amenity === 'school' ||
    tags.amenity === 'university' ||
    tags.amenity === 'college' ||
    tags.amenity === 'kindergarten' ||
    tags.amenity === 'hospital' ||
    tags.amenity === 'clinic' ||
    tags.amenity === 'grave_yard' ||
    tags.amenity === 'place_of_worship' ||
    tags.amenity === 'townhall' ||
    tags.amenity === 'community_centre' ||
    tags.amenity === 'social_facility' ||
    tags.amenity === 'courthouse' ||
    tags.amenity === 'police' ||
    tags.amenity === 'fire_station' ||
    tags.amenity === 'prison' ||
    tags.amenity === 'bus_station' ||
    tags.amenity === 'ferry_terminal' ||
    tags.amenity === 'bicycle_parking' ||
    tags.aeroway === 'aerodrome' ||
    tags.aeroway === 'apron' ||
    tags.aeroway === 'helipad' ||
    tags.tourism === 'camp_site' ||
    tags.tourism === 'caravan_site' ||
    tags.tourism === 'picnic_site' ||
    tags.tourism === 'theme_park' ||
    tags.tourism === 'zoo' ||
    tags.tourism === 'resort' ||
    tags.boundary === 'national_park' ||
    tags.boundary === 'protected_area' ||
    tags.golf
  ) {
    // Skip pure point trees/shrubs/nodes when checking surface candidates (handled by geometry type check)
    return true;
  }
  return false;
}

function isSurfaceOrWaterwayGeometryType(geomType: string | undefined): boolean {
  return (
    geomType === 'Polygon' ||
    geomType === 'MultiPolygon' ||
    geomType === 'LineString' ||
    geomType === 'MultiLineString'
  );
}

function isLandWaterFeatureInfoCategory(category: string): boolean {
  return (
    category === 'Landuse & Zoning' ||
    category === 'Terrain & Nature' ||
    category === 'Forest & Woodland' ||
    category === 'Water & Waterway'
  );
}

function computeGeoJsonCentroidLonLat(geometry: any): [number, number] | undefined {
  if (!geometry || !geometry.coordinates) return undefined;
  let minLon = Infinity;
  let maxLon = -Infinity;
  let minLat = Infinity;
  let maxLat = -Infinity;
  const visit = (coord: any) => {
    if (!Array.isArray(coord)) return;
    if (typeof coord[0] === 'number' && typeof coord[1] === 'number') {
      if (Number.isFinite(coord[0]) && Number.isFinite(coord[1])) {
        if (coord[0] < minLon) minLon = coord[0];
        if (coord[0] > maxLon) maxLon = coord[0];
        if (coord[1] < minLat) minLat = coord[1];
        if (coord[1] > maxLat) maxLat = coord[1];
      }
      return;
    }
    for (const child of coord) visit(child);
  };
  visit(geometry.coordinates);
  if (!Number.isFinite(minLon)) return undefined;
  return [
    Number(((minLon + maxLon) * 0.5).toFixed(6)),
    Number(((minLat + maxLat) * 0.5).toFixed(6)),
  ];
}

function computeLocalRingCentroidLonLat(
  rings: [number, number][][] | undefined,
  projection: CoordinateTransformer
): [number, number] | undefined {
  const outer = rings?.[0];
  if (!outer || outer.length === 0) return undefined;
  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (const [x, z] of outer) {
    if (!Number.isFinite(x) || !Number.isFinite(z)) continue;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  if (!Number.isFinite(minX)) return undefined;
  const [lon, lat] = projection.toGeo((minX + maxX) * 0.5, (minZ + maxZ) * 0.5);
  return [Number(lon.toFixed(6)), Number(lat.toFixed(6))];
}

function computeLocalPointsCentroidLonLat(
  points: [number, number][] | undefined,
  projection: CoordinateTransformer
): [number, number] | undefined {
  if (!points || points.length === 0) return undefined;
  const mid = points[Math.floor(points.length / 2)];
  if (!mid || !Number.isFinite(mid[0]) || !Number.isFinite(mid[1])) return undefined;
  const [lon, lat] = projection.toGeo(mid[0], mid[1]);
  return [Number(lon.toFixed(6)), Number(lat.toFixed(6))];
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

/**
 * Local 3D land, ground-cover, and surface hydrology coverage audit (TKT-052).
 * Distinguishes geometry-backed fragments from metadata-only infos, and separates
 * intentionally excluded, invalid, and superseded surfaces from unexplained loss.
 */
export class LocalLandWaterAudit {
  private readonly layerStats: Record<
    'landuse' | 'parks' | 'water' | 'foliage',
    {
      staticBatches: number;
      instancedBatches: number;
      triangles: number;
      vertices: number;
      instances: number;
      materialSlots: Set<string>;
    }
  > = {
    landuse: {
      staticBatches: 0,
      instancedBatches: 0,
      triangles: 0,
      vertices: 0,
      instances: 0,
      materialSlots: new Set<string>(),
    },
    parks: {
      staticBatches: 0,
      instancedBatches: 0,
      triangles: 0,
      vertices: 0,
      instances: 0,
      materialSlots: new Set<string>(),
    },
    water: {
      staticBatches: 0,
      instancedBatches: 0,
      triangles: 0,
      vertices: 0,
      instances: 0,
      materialSlots: new Set<string>(),
    },
    foliage: {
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
  private readonly renderedLanduseSourceIds = new Set<string>();
  private readonly renderedParkSourceIds = new Set<string>();
  private readonly renderedWaterBodySourceIds = new Set<string>();
  private readonly renderedLinearWaterwaySourceIds = new Set<string>();
  private readonly renderedShrubberySourceIds = new Set<string>();
  private readonly renderedExplicitSurfaceSourceIds = new Set<string>();
  private readonly renderedIntermittentWaterSourceIds = new Set<string>();
  private readonly renderedSourceIdsBySubtype = new Map<string, Set<string>>();

  // Reconciliation accumulators
  private readonly rawSourceIdentities = new Set<string>();
  private readonly logicalAssembledIdentities = new Set<string>();
  private readonly eligiblePhysicalIdentities = new Set<string>();
  private readonly excludedIdentities = new Set<string>();
  private readonly excludedByReason = new Map<string, Set<string>>();
  private readonly invalidIdentities = new Set<string>();
  private readonly invalidByReason = new Map<string, Set<string>>();
  private readonly supersededDeduplicatedIds = new Set<string>();
  private readonly supersededCarvedIds = new Set<string>();
  private readonly supersededWaterwayIds = new Set<string>();
  private readonly unexplainedLossIds = new Set<string>();

  private readonly sampleBuckets: LocalLandWaterAuditReport['representativeSamples'] = {
    shrubbery: [],
    explicitSurfaceOverrides: [],
    intermittentWater: [],
    waterBodies: [],
    linearWaterways: [],
    supersededSurfaces: [],
    intentionallyExcluded: [],
    invalidGeometry: [],
    unexplainedLoss: [],
  };
  private readonly sampleSeen = new Map<string, Set<string>>();

  private pushSample(
    bucket: keyof LocalLandWaterAuditReport['representativeSamples'],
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

    for (const mesh of tile.meshes) {
      const layer = mesh.layer;
      const vertCount = Math.floor(mesh.positions.length / 3);
      const triCount = Math.floor((mesh.indices?.length ?? vertCount) / 3);
      if (triCount > 0) {
        if (mesh.singleFeatureIdx >= 0) {
          referencedFeatureIndices.add(mesh.singleFeatureIdx);
        }
        for (const range of mesh.faceRanges) {
          if (range.endFace > range.startFace) {
            referencedFeatureIndices.add(range.infoIdx);
          }
        }
      }

      if (layer === 'landuse' || layer === 'parks' || layer === 'water' || layer === 'foliage') {
        const stats = this.layerStats[layer];
        stats.staticBatches += 1;
        stats.vertices += vertCount;
        stats.triangles += triCount;
        for (const slot of mesh.materialSlotKeys) {
          stats.materialSlots.add(slot);
          this.allMaterialSlots.add(slot);
        }

        if (LAND_WATER_LAYER_SET.has(layer) && triCount > 0) {
          const isExplicitSurfaceSlot = mesh.materialSlotKeys.some((k) => k.includes(':surface_'));
          const isIntermittentWaterSlot = mesh.materialSlotKeys.includes('water:intermittent');

          const meshFeatureIndices = new Set<number>();
          if (mesh.singleFeatureIdx >= 0) {
            meshFeatureIndices.add(mesh.singleFeatureIdx);
          }
          for (const range of mesh.faceRanges) {
            if (range.endFace > range.startFace) {
              meshFeatureIndices.add(range.infoIdx);
            }
          }

          for (const idx of meshFeatureIndices) {
            referencedFeatureIndices.add(idx);
            const info = tile.featureInfos[idx];
            if (!info) continue;

            const fragKey = `${tile.tx}/${tile.ty}/${layer}/${info.id}`;
            this.geometryFragments.add(fragKey);

            const sourceIds =
              info.sourceFeatureIds && info.sourceFeatureIds.length > 0
                ? info.sourceFeatureIds
                : [info.sourceFeatureId || info.id];

            for (const sid of sourceIds) {
              if (!sid) continue;
              this.renderedAllSourceIds.add(sid);
              const subtypeKey = `${layer}:${info.subtype || 'unknown'}`;
              this.recordRenderedSubtype(subtypeKey, sid);

              if (layer === 'landuse') {
                this.renderedLanduseSourceIds.add(sid);
              } else if (layer === 'parks') {
                this.renderedParkSourceIds.add(sid);
                if (info.subtype === 'shrubbery') {
                  this.renderedShrubberySourceIds.add(sid);
                  this.pushSample('shrubbery', {
                    id: sid,
                    summary: `${info.primaryTag} (tile ${tile.tx},${tile.ty})`,
                  });
                }
              } else if (layer === 'water') {
                if (info.primaryTag?.startsWith('waterway=')) {
                  this.renderedLinearWaterwaySourceIds.add(sid);
                  this.pushSample('linearWaterways', {
                    id: sid,
                    summary: `${info.primaryTag} w=${info.width ?? '?'}m (tile ${tile.tx},${tile.ty})`,
                  });
                } else {
                  this.renderedWaterBodySourceIds.add(sid);
                  this.pushSample('waterBodies', {
                    id: sid,
                    summary: `${info.primaryTag} (tile ${tile.tx},${tile.ty})`,
                  });
                }
                if (isIntermittentWaterSlot) {
                  this.renderedIntermittentWaterSourceIds.add(sid);
                  this.pushSample('intermittentWater', {
                    id: sid,
                    summary: `${info.primaryTag} intermittent (tile ${tile.tx},${tile.ty})`,
                  });
                }
              }

              if (isExplicitSurfaceSlot) {
                this.renderedExplicitSurfaceSourceIds.add(sid);
                this.pushSample('explicitSurfaceOverrides', {
                  id: sid,
                  summary: `${info.primaryTag} surface=${String(info.osmTags?.surface ?? '')} (${mesh.materialSlotKeys.join(',')})`,
                });
              }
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
      const layer = batch.layer;
      if (layer === 'landuse' || layer === 'parks' || layer === 'water' || layer === 'foliage') {
        const stats = this.layerStats[layer];
        stats.instancedBatches += 1;
        stats.instances += batch.instanceCount;
        stats.materialSlots.add(batch.materialSlotKey);
        this.allMaterialSlots.add(batch.materialSlotKey);
      }
    }

    // Count metadata-only land/water featureInfos that have no backing mesh triangles
    for (let i = 0; i < tile.featureInfos.length; i++) {
      if (referencedFeatureIndices.has(i)) continue;
      const info = tile.featureInfos[i];
      if (info && isLandWaterFeatureInfoCategory(info.category)) {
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
        const result = store.queryBBox({
          ...getRegionalShardQueryBounds(shard, raw.config.contextMarginMeters),
          locationName: grid.name,
        });

        const geojsonFeaturesById = new Map<string, any>();
        for (const f of result.geojson.features) {
          const props = (f.properties ?? {}) as Record<string, unknown>;
          const geomType = f.geometry?.type as string | undefined;
          const fid = String(f.id ?? props.id ?? '');
          if (!fid || !isSurfaceOrWaterwayGeometryType(geomType)) continue;
          if (!isLandOrWaterCandidateTags(props)) continue;

          // Exclude pure building/highway/railway features unless they explicitly carry a land/water tag
          if (props.building && !props.landuse && !props.natural && !props.leisure && !props.waterway) {
            continue;
          }

          geojsonFeaturesById.set(fid, f);
          this.rawSourceIdentities.add(fid);
          this.logicalAssembledIdentities.add(fid);

          const exclusion = resolveLandWaterExclusion(props as any, geomType || '');
          if (exclusion.excluded) {
            this.excludedIdentities.add(fid);
            this.addReasonId(this.excludedByReason, exclusion.reason, fid);
            this.pushSample('intentionallyExcluded', {
              id: fid,
              lonLat: computeGeoJsonCentroidLonLat(f.geometry),
              summary: exclusion.reason,
            });
            continue;
          }

          if (props.waterway && (geomType === 'LineString' || geomType === 'MultiLineString')) {
            if (isBuriedOrNonSurfaceWaterway(props)) {
              const reason =
                String(props.tunnel || '').toLowerCase() === 'culvert' ||
                String(props.waterway || '').toLowerCase() === 'culvert'
                  ? 'buried_culvert'
                  : 'underground_waterway';
              this.excludedIdentities.add(fid);
              this.addReasonId(this.excludedByReason, reason, fid);
              this.pushSample('intentionallyExcluded', {
                id: fid,
                lonLat: computeGeoJsonCentroidLonLat(f.geometry),
                summary: reason,
              });
              continue;
            }
          }

          const classified = classifyGeoJsonFeature(props as any, geomType as any);
          if (
            classified.category === 'landuse' ||
            classified.category === 'park' ||
            classified.category === 'water_polygon' ||
            classified.category === 'water_line'
          ) {
            this.eligiblePhysicalIdentities.add(fid);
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
          if (
            reason.includes('landuse') ||
            reason.includes('park') ||
            reason.includes('water') ||
            reason.includes('waterway')
          ) {
            for (const sid of entry.sampleIds) {
              this.invalidIdentities.add(sid);
              this.addReasonId(this.invalidByReason, reason, sid);
              const f = geojsonFeaturesById.get(sid);
              this.pushSample('invalidGeometry', {
                id: sid,
                lonLat: f ? computeGeoJsonCentroidLonLat(f.geometry) : undefined,
                summary: reason,
              });
            }
          }
        }

        const { resolvedById, resolvedLinearWaterwaysById } = resolveAndValidatePlanarPolygons(
          parsed.landuse || [],
          parsed.parks || [],
          parsed.waterBodies || [],
          parsed.linearWaterways || [],
          { runPostResolutionAudit: false }
        );

        const checkPolygonFeature = (
          id: string,
          sourceId: string,
          polygon: [number, number][][],
          label: string
        ) => {
          const intersectsAnyTile = grid.tiles.some((tile) => {
            const { minX, minZ, maxX, maxZ } = tile.localBounds;
            return clipPolygonRingsToBox(polygon, minX, minZ, maxX, maxZ).polygons.length > 0;
          });
          if (!intersectsAnyTile) return;

          const resolved = resolvedById.get(id);
          if (!resolved) {
            this.invalidIdentities.add(sourceId);
            this.addReasonId(this.invalidByReason, 'degenerate_planar_polygon', sourceId);
            this.pushSample('invalidGeometry', {
              id: sourceId,
              lonLat: computeLocalRingCentroidLonLat(polygon, grid.projection),
              summary: `${label}: degenerate_planar_polygon`,
            });
            return;
          }

          if (resolved.isDeduplicatedInto) {
            this.supersededDeduplicatedIds.add(sourceId);
            this.pushSample('supersededSurfaces', {
              id: sourceId,
              lonLat: computeLocalRingCentroidLonLat(polygon, grid.projection),
              summary: `${label}: deduplicated_into_${resolved.isDeduplicatedInto}`,
            });
            return;
          }

          if (resolved.resolvedMultiPolygon.length === 0) {
            this.supersededCarvedIds.add(sourceId);
            this.pushSample('supersededSurfaces', {
              id: sourceId,
              lonLat: computeLocalRingCentroidLonLat(polygon, grid.projection),
              summary: `${label}: carved_by_higher_surface`,
            });
            return;
          }

          // Feature has surviving geometry inside mosaic tiles; confirm it rendered in decoded tiles
          if (!this.renderedAllSourceIds.has(sourceId)) {
            // Confirm whether any surviving resolved polygon component actually overlaps a tile
            const survivingInTile = grid.tiles.some((tile) => {
              const { minX, minZ, maxX, maxZ } = tile.localBounds;
              return resolved.resolvedMultiPolygon.some(
                (rings) => clipPolygonRingsToBox(rings, minX, minZ, maxX, maxZ).polygons.length > 0
              );
            });
            if (!survivingInTile) {
              this.supersededCarvedIds.add(sourceId);
              this.pushSample('supersededSurfaces', {
                id: sourceId,
                lonLat: computeLocalRingCentroidLonLat(polygon, grid.projection),
                summary: `${label}: carved_within_tile_bounds`,
              });
              return;
            }
            this.unexplainedLossIds.add(sourceId);
            this.pushSample('unexplainedLoss', {
              id: sourceId,
              lonLat: computeLocalRingCentroidLonLat(polygon, grid.projection),
              summary: `${label}: missing_from_decoded_tiles`,
            });
          }
        };

        for (const lu of parsed.landuse) {
          checkPolygonFeature(lu.id, lu.sourceFeatureId || lu.id, lu.polygon, `landuse=${lu.landuseType}`);
        }
        for (const pk of parsed.parks) {
          checkPolygonFeature(pk.id, pk.sourceFeatureId || pk.id, pk.polygon, `park=${pk.subtype}`);
        }
        for (const wb of parsed.waterBodies) {
          if (!isSurfaceExposedWaterBody(wb)) {
            const sid = wb.sourceFeatureId || wb.id;
            this.excludedIdentities.add(sid);
            this.addReasonId(this.excludedByReason, 'non_surface_water_body', sid);
            continue;
          }
          checkPolygonFeature(wb.id, wb.sourceFeatureId || wb.id, wb.polygon, `water=${wb.waterType}`);
        }
        for (const ww of parsed.linearWaterways) {
          const sid = ww.sourceFeatureId || ww.id;
          if (!isSurfaceExposedLinearWaterway(ww)) {
            this.excludedIdentities.add(sid);
            this.addReasonId(this.excludedByReason, 'buried_or_underground_waterway', sid);
            continue;
          }
          const intersectsAnyTile = grid.tiles.some((tile) => {
            const { minX, minZ, maxX, maxZ } = tile.localBounds;
            return polylineIntersectsBox(ww.points, minX, minZ, maxX, maxZ);
          });
          if (!intersectsAnyTile) continue;

          const resolvedWw = resolvedLinearWaterwaysById.get(ww.id);
          if (resolvedWw?.fullySupersededByWaterBody) {
            this.supersededWaterwayIds.add(sid);
            this.pushSample('supersededSurfaces', {
              id: sid,
              lonLat: computeLocalPointsCentroidLonLat(ww.points, grid.projection),
              summary: `waterway=${ww.waterwayType}: superseded_by_water_body`,
            });
            continue;
          }

          if (!this.renderedAllSourceIds.has(sid)) {
            this.unexplainedLossIds.add(sid);
            this.pushSample('unexplainedLoss', {
              id: sid,
              lonLat: computeLocalPointsCentroidLonLat(ww.points, grid.projection),
              summary: `waterway=${ww.waterwayType}: missing_from_decoded_tiles`,
            });
          }
        }
      }
    } finally {
      store.close();
    }
  }

  report(reconciled: boolean): LocalLandWaterAuditReport {
    const supersededAll = new Set<string>([
      ...this.supersededDeduplicatedIds,
      ...this.supersededCarvedIds,
      ...this.supersededWaterwayIds,
    ]);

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

    return {
      reconciled,
      generatedGeometryFragments: this.geometryFragments.size,
      metadataOnlyFeatureInfos: this.metadataOnlyFeatureInfos,
      geometryByLayer: {
        landuse: {
          staticBatches: this.layerStats.landuse.staticBatches,
          instancedBatches: this.layerStats.landuse.instancedBatches,
          triangles: this.layerStats.landuse.triangles,
          vertices: this.layerStats.landuse.vertices,
          instances: this.layerStats.landuse.instances,
          uniqueMaterialSlots: this.layerStats.landuse.materialSlots.size,
        },
        parks: {
          staticBatches: this.layerStats.parks.staticBatches,
          instancedBatches: this.layerStats.parks.instancedBatches,
          triangles: this.layerStats.parks.triangles,
          vertices: this.layerStats.parks.vertices,
          instances: this.layerStats.parks.instances,
          uniqueMaterialSlots: this.layerStats.parks.materialSlots.size,
        },
        water: {
          staticBatches: this.layerStats.water.staticBatches,
          instancedBatches: this.layerStats.water.instancedBatches,
          triangles: this.layerStats.water.triangles,
          vertices: this.layerStats.water.vertices,
          instances: this.layerStats.water.instances,
          uniqueMaterialSlots: this.layerStats.water.materialSlots.size,
        },
        foliage: {
          staticBatches: this.layerStats.foliage.staticBatches,
          instancedBatches: this.layerStats.foliage.instancedBatches,
          triangles: this.layerStats.foliage.triangles,
          vertices: this.layerStats.foliage.vertices,
          instances: this.layerStats.foliage.instances,
          uniqueMaterialSlots: this.layerStats.foliage.materialSlots.size,
        },
      },
      uniqueMaterialSlotsTotal: this.allMaterialSlots.size,
      renderedUniqueSourceIds: {
        total: this.renderedAllSourceIds.size,
        landuse: this.renderedLanduseSourceIds.size,
        parks: this.renderedParkSourceIds.size,
        waterBodies: this.renderedWaterBodySourceIds.size,
        linearWaterways: this.renderedLinearWaterwaySourceIds.size,
        shrubbery: this.renderedShrubberySourceIds.size,
        explicitSurfaceOverrides: this.renderedExplicitSurfaceSourceIds.size,
        intermittentWater: this.renderedIntermittentWaterSourceIds.size,
      },
      renderedBySubtype,
      reconciliation: {
        rawSourceIdentities: this.rawSourceIdentities.size,
        logicalAssembledFeatures: this.logicalAssembledIdentities.size,
        eligiblePhysicalSurfaces: this.eligiblePhysicalIdentities.size,
        intentionallyExcluded: {
          total: this.excludedIdentities.size,
          byReason: toCountRecord(this.excludedByReason),
        },
        invalidSourceGeometry: {
          total: this.invalidIdentities.size,
          byReason: toCountRecord(this.invalidByReason),
        },
        supersededBySpecificSurface: {
          total: supersededAll.size,
          deduplicatedOrUnioned: this.supersededDeduplicatedIds.size,
          fullyCarvedByHigherSurface: this.supersededCarvedIds.size,
          waterwaySupersededByWaterBody: this.supersededWaterwayIds.size,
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
