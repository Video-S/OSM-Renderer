import {
  EPSG_25832_CODE,
  RegionalProjection,
  geoToUtm32N,
  utm32NToGeo,
} from '../tiling/RegionalProjection';
import { formatTileId, type GeoBBox, type UtmBox2D } from '../tiling/TileGrid';

/**
 * Versioned contract for the TKT-043 Lightweight Regional Vector Map (`RVMAP1`).
 *
 * Architectural invariants:
 * - Originates directly from the canonical Overijssel OSM dataset (`OverijsselOsmStore`)
 *   with zero dependency on `OSMTILE1` 3D baked triangles.
 * - Uses exact ETRS89 / UTM Zone 32N (`EPSG:25832`) coordinates aligned to `RegionalProjection`
 *   and `RegionalMosaicPlan` so feature selection and destinations round-trip cleanly with the
 *   existing 3D local renderer.
 * - Includes ALL valid physical OSM building footprints regardless of semantic classification
 *   or assumed strategic importance; scale-dependent tiering (`buildings_major` vs spatially
 *   chunked `buildings_detail`) is grounded strictly in geometric footprint area (visual pixel
 *   significance) and computational/memory cost.
 * - Generalized vector geometry is explicitly marked non-authoritative for routing/simulation:
 *   visual display simplification remains independent of future authoritative navigation graphs.
 */
export const RVMAP_FORMAT_ID = 'RVMAP1';
export const RVMAP_SCHEMA_VERSION = '1.5.0';
export const RVMAP_BUILDER_VERSION = '1.5.0-tkt050';
export const RVMAP_SUPPORTED_SCHEMA_VERSIONS = Object.freeze([
  '1.2.0',
  '1.3.0',
  '1.4.0',
  '1.5.0',
] as const);
export type RegionalVectorSchemaVersion = (typeof RVMAP_SUPPORTED_SCHEMA_VERSIONS)[number];

export function isSupportedRvmapSchemaVersion(
  version: unknown
): version is RegionalVectorSchemaVersion {
  return (
    typeof version === 'string' &&
    (RVMAP_SUPPORTED_SCHEMA_VERSIONS as readonly string[]).includes(version)
  );
}

/** Decimeter quantization factor (10 units per meter -> <= 0.1 m quantization error). */
export const RVMAP_COORDINATE_SCALE = 10;

/**
 * Aligned spatial chunk size (meters) for dense close-zoom layers (`buildings_detail`,
 * `transport_local`, `transport_paths`, `land_local`, `land_detail`, `water_detail`).
 * Matches the 4 × 1,024 m regional shard footprint used across `RegionalMosaicPlan`.
 */
export const RVMAP_DEFAULT_CHUNK_SIZE_METERS = 4_096;

/**
 * Footprint area threshold (m²) separating `buildings_major` (visible at district scale `<= 14 m/px`)
 * from `buildings_detail` (all smaller valid physical buildings `< 400 m²`, spatially chunked and
 * streamed on demand at local scale `<= 6 m/px`). Grounded purely in visual pixel size: at `14 m/px`,
 * a `400 m²` (`~20×20 m`) footprint spans `~1.4×1.4 px`; smaller buildings are sub-pixel until zoomed in.
 */
export const RVMAP_MAJOR_BUILDING_MIN_AREA_SQM = 400;

/** Minimum non-degenerate polygon area (m²) for retaining a physical building footprint. */
export const RVMAP_MIN_PHYSICAL_BUILDING_AREA_SQM = 1.0;

/** Progressive land-surface area thresholds (m²) governing zoom-tier placement (never permanent exclusion). */
export const RVMAP_LAND_OVERVIEW_MIN_AREA_SQM = 25_000;
export const RVMAP_LAND_REGIONAL_MIN_AREA_SQM = 2_500;
export const RVMAP_LAND_LOCAL_MIN_AREA_SQM = 250;
export const RVMAP_MIN_PHYSICAL_LAND_AREA_SQM = 1.0;

/** Progressive water-body area & linear-waterway length thresholds (m² / m). */
export const RVMAP_WATER_OVERVIEW_MIN_AREA_SQM = 8_000;
export const RVMAP_WATER_REGIONAL_MIN_AREA_SQM = 1_000;
export const RVMAP_WATER_LOCAL_STYLE_MIN_AREA_SQM = 100;
export const RVMAP_MIN_PHYSICAL_WATER_AREA_SQM = 1.0;
export const RVMAP_MIN_PHYSICAL_WATERWAY_LENGTH_METERS = 0.5;

/** Minimum non-degenerate multipolygon hole/island area (m²) retained across buildings, land, and water. */
export const RVMAP_MIN_PHYSICAL_HOLE_AREA_SQM = 4.0;

/** Documented maximum round-trip tolerance (meters) for quantized regional vector anchors. */
export const RVMAP_QUANTIZED_ANCHOR_TOLERANCE_METERS = 0.15;

/** Documented maximum round-trip tolerance (meters) for continuous cursor/destination UTM <-> WGS84 <-> local transforms. */
export const RVMAP_DESTINATION_ROUNDTRIP_TOLERANCE_METERS = 0.01;

export type RegionalVectorLayerId =
  | 'extract_boundary'
  | 'land_water_overview'
  | 'land_regional'
  | 'land_local'
  | 'land_detail'
  | 'water_overview'
  | 'water_regional'
  | 'water_detail'
  | 'transport_primary'
  | 'settlements_major'
  | 'transport_secondary'
  | 'settlements_minor'
  | 'buildings_major'
  | 'transport_local'
  | 'buildings_detail'
  | 'transport_paths';

export type RegionalVectorDetailTier = 'overview' | 'regional' | 'district' | 'local';

export type RegionalVectorLayerDeliveryMode = 'monolithic' | 'chunked';

export type RegionalVectorGeomType = 'Point' | 'LineString' | 'Polygon' | 'MultiPolygon';

export type RegionalOsmElementType = 'node' | 'way' | 'relation' | 'synthetic';

export interface RegionalVectorLayerSpec {
  id: RegionalVectorLayerId;
  label: string;
  tier: RegionalVectorDetailTier;
  /** Whether the layer is fetched as one whole-region blob or streamed via aligned UTM spatial chunks. */
  deliveryMode: RegionalVectorLayerDeliveryMode;
  /** Chunk size in UTM meters when `deliveryMode === 'chunked'`; null for monolithic layers. */
  chunkSizeMeters: number | null;
  /** Maximum map resolution (meters per pixel) at which this layer is fetched & rendered; null = always active. */
  maxResolutionMetersPerPx: number | null;
  /** Minimum map resolution (meters per pixel); null = visible down to closest regional zoom. */
  minResolutionMetersPerPx: number | null;
  /** Douglas-Peucker simplification tolerance in UTM meters applied during offline preparation. */
  simplifyToleranceMeters: number;
  /** Minimum polygon area (m²) retained in this layer, if polygonal. */
  minAreaSqMeters: number;
  /** Minimum polyline length (m) retained in this layer, if linear. */
  minLengthMeters: number;
}

export const REGIONAL_VECTOR_LAYER_SPECS: readonly RegionalVectorLayerSpec[] = Object.freeze([
  {
    id: 'extract_boundary',
    label: 'Extract Boundary',
    tier: 'overview',
    deliveryMode: 'monolithic',
    chunkSizeMeters: null,
    maxResolutionMetersPerPx: null,
    minResolutionMetersPerPx: null,
    simplifyToleranceMeters: 25,
    minAreaSqMeters: 0,
    minLengthMeters: 0,
  },
  {
    id: 'land_water_overview',
    label: 'Land Overview (≥ 25,000 m²)',
    tier: 'overview',
    deliveryMode: 'monolithic',
    chunkSizeMeters: null,
    maxResolutionMetersPerPx: null,
    minResolutionMetersPerPx: null,
    simplifyToleranceMeters: 10.0,
    minAreaSqMeters: RVMAP_LAND_OVERVIEW_MIN_AREA_SQM,
    minLengthMeters: 0,
  },
  {
    id: 'land_regional',
    label: 'Regional Land & Parks (≥ 2,500 m²)',
    tier: 'regional',
    deliveryMode: 'monolithic',
    chunkSizeMeters: null,
    maxResolutionMetersPerPx: 28,
    minResolutionMetersPerPx: null,
    simplifyToleranceMeters: 4.0,
    minAreaSqMeters: RVMAP_LAND_REGIONAL_MIN_AREA_SQM,
    minLengthMeters: 0,
  },
  {
    id: 'land_local',
    label: 'Neighbourhood Parks, Parking & Surfaces',
    tier: 'district',
    deliveryMode: 'chunked',
    chunkSizeMeters: RVMAP_DEFAULT_CHUNK_SIZE_METERS,
    maxResolutionMetersPerPx: 14,
    minResolutionMetersPerPx: null,
    simplifyToleranceMeters: 1.5,
    minAreaSqMeters: RVMAP_LAND_LOCAL_MIN_AREA_SQM,
    minLengthMeters: 0,
  },
  {
    id: 'land_detail',
    label: 'Fine Ground Cover (< 250 m²)',
    tier: 'local',
    deliveryMode: 'chunked',
    chunkSizeMeters: RVMAP_DEFAULT_CHUNK_SIZE_METERS,
    maxResolutionMetersPerPx: 6,
    minResolutionMetersPerPx: null,
    simplifyToleranceMeters: 0.8,
    minAreaSqMeters: RVMAP_MIN_PHYSICAL_LAND_AREA_SQM,
    minLengthMeters: 0,
  },
  {
    id: 'water_overview',
    label: 'Major Lakes, Rivers & Canals',
    tier: 'overview',
    deliveryMode: 'monolithic',
    chunkSizeMeters: null,
    maxResolutionMetersPerPx: null,
    minResolutionMetersPerPx: null,
    simplifyToleranceMeters: 5.0,
    minAreaSqMeters: RVMAP_WATER_OVERVIEW_MIN_AREA_SQM,
    minLengthMeters: RVMAP_MIN_PHYSICAL_WATERWAY_LENGTH_METERS,
  },
  {
    id: 'water_regional',
    label: 'Medium Water & Streams',
    tier: 'regional',
    deliveryMode: 'monolithic',
    chunkSizeMeters: null,
    maxResolutionMetersPerPx: 28,
    minResolutionMetersPerPx: null,
    simplifyToleranceMeters: 2.0,
    minAreaSqMeters: RVMAP_WATER_REGIONAL_MIN_AREA_SQM,
    minLengthMeters: RVMAP_MIN_PHYSICAL_WATERWAY_LENGTH_METERS,
  },
  {
    id: 'water_detail',
    label: 'Ponds, Ditches & Drains',
    tier: 'district',
    deliveryMode: 'chunked',
    chunkSizeMeters: RVMAP_DEFAULT_CHUNK_SIZE_METERS,
    maxResolutionMetersPerPx: 14,
    minResolutionMetersPerPx: null,
    simplifyToleranceMeters: 1.0,
    minAreaSqMeters: RVMAP_MIN_PHYSICAL_WATER_AREA_SQM,
    minLengthMeters: RVMAP_MIN_PHYSICAL_WATERWAY_LENGTH_METERS,
  },
  {
    id: 'transport_primary',
    label: 'Primary Roads & Rail',
    tier: 'overview',
    deliveryMode: 'monolithic',
    chunkSizeMeters: null,
    maxResolutionMetersPerPx: null,
    minResolutionMetersPerPx: null,
    simplifyToleranceMeters: 3.0,
    minAreaSqMeters: 0,
    minLengthMeters: 0,
  },
  {
    id: 'settlements_major',
    label: 'Settlements & Stations',
    tier: 'overview',
    deliveryMode: 'monolithic',
    chunkSizeMeters: null,
    maxResolutionMetersPerPx: null,
    minResolutionMetersPerPx: null,
    simplifyToleranceMeters: 0,
    minAreaSqMeters: 0,
    minLengthMeters: 0,
  },
  {
    id: 'transport_secondary',
    label: 'Secondary Connectors',
    tier: 'regional',
    deliveryMode: 'monolithic',
    chunkSizeMeters: null,
    maxResolutionMetersPerPx: 28,
    minResolutionMetersPerPx: null,
    simplifyToleranceMeters: 2.0,
    minAreaSqMeters: 0,
    minLengthMeters: 0,
  },
  {
    id: 'settlements_minor',
    label: 'Districts & POIs',
    tier: 'regional',
    deliveryMode: 'monolithic',
    chunkSizeMeters: null,
    maxResolutionMetersPerPx: 24,
    minResolutionMetersPerPx: null,
    simplifyToleranceMeters: 0,
    minAreaSqMeters: 0,
    minLengthMeters: 0,
  },
  {
    id: 'buildings_major',
    label: 'Buildings (≥ 400 m²)',
    tier: 'district',
    deliveryMode: 'monolithic',
    chunkSizeMeters: null,
    maxResolutionMetersPerPx: 14,
    minResolutionMetersPerPx: null,
    simplifyToleranceMeters: 1.5,
    minAreaSqMeters: RVMAP_MAJOR_BUILDING_MIN_AREA_SQM,
    minLengthMeters: 0,
  },
  {
    id: 'transport_local',
    label: 'Local Streets & Service Roads',
    tier: 'district',
    deliveryMode: 'chunked',
    chunkSizeMeters: RVMAP_DEFAULT_CHUNK_SIZE_METERS,
    maxResolutionMetersPerPx: 14,
    minResolutionMetersPerPx: null,
    simplifyToleranceMeters: 1.0,
    minAreaSqMeters: 0,
    minLengthMeters: 0,
  },
  {
    id: 'buildings_detail',
    label: 'All Buildings (< 400 m²)',
    tier: 'local',
    deliveryMode: 'chunked',
    chunkSizeMeters: RVMAP_DEFAULT_CHUNK_SIZE_METERS,
    maxResolutionMetersPerPx: 6,
    minResolutionMetersPerPx: null,
    simplifyToleranceMeters: 0.6,
    minAreaSqMeters: RVMAP_MIN_PHYSICAL_BUILDING_AREA_SQM,
    minLengthMeters: 0,
  },
  {
    id: 'transport_paths',
    label: 'Paths, Cycleways & Tracks',
    tier: 'local',
    deliveryMode: 'chunked',
    chunkSizeMeters: RVMAP_DEFAULT_CHUNK_SIZE_METERS,
    maxResolutionMetersPerPx: 6,
    minResolutionMetersPerPx: null,
    simplifyToleranceMeters: 0.7,
    minAreaSqMeters: 0,
    minLengthMeters: 0,
  },
]);

export const REGIONAL_VECTOR_LAYER_IDS: readonly RegionalVectorLayerId[] = Object.freeze(
  REGIONAL_VECTOR_LAYER_SPECS.map((s) => s.id)
);

export const REGIONAL_VECTOR_LAYER_SPEC_BY_ID: Readonly<
  Record<RegionalVectorLayerId, RegionalVectorLayerSpec>
> = Object.freeze(
  REGIONAL_VECTOR_LAYER_SPECS.reduce(
    (acc, spec) => {
      acc[spec.id] = spec;
      return acc;
    },
    {} as Record<RegionalVectorLayerId, RegionalVectorLayerSpec>
  )
);

export function formatRegionalChunkKey(cx: number, cy: number): string {
  return `${cx}:${cy}`;
}

export function utmToRegionalChunkCoord(
  utmEasting: number,
  utmNorthing: number,
  chunkSizeMeters: number = RVMAP_DEFAULT_CHUNK_SIZE_METERS
): { cx: number; cy: number } {
  return {
    cx: Math.floor(utmEasting / chunkSizeMeters),
    cy: Math.floor(utmNorthing / chunkSizeMeters),
  };
}

export function utmBoundsToRegionalChunkRange(
  bounds: UtmBox2D,
  chunkSizeMeters: number = RVMAP_DEFAULT_CHUNK_SIZE_METERS
): { minCx: number; maxCx: number; minCy: number; maxCy: number } {
  return {
    minCx: Math.floor(bounds.minEasting / chunkSizeMeters),
    maxCx: Math.floor(bounds.maxEasting / chunkSizeMeters),
    minCy: Math.floor(bounds.minNorthing / chunkSizeMeters),
    maxCy: Math.floor(bounds.maxNorthing / chunkSizeMeters),
  };
}

/**
 * Deterministic policy fingerprint covering feature selection & generalization tolerances.
 * Pure JS FNV-1a + structural serialization so both browser and server can verify parity.
 */
export function computeGeneralizationPolicyHash(): string {
  const canonical = JSON.stringify({
    format: RVMAP_FORMAT_ID,
    schemaVersion: RVMAP_SCHEMA_VERSION,
    coordScale: RVMAP_COORDINATE_SCALE,
    completePhysicalBuildingRepresentation: true,
    majorBuildingMinAreaSqm: RVMAP_MAJOR_BUILDING_MIN_AREA_SQM,
    minPhysicalBuildingAreaSqm: RVMAP_MIN_PHYSICAL_BUILDING_AREA_SQM,
    chunkSizeMeters: RVMAP_DEFAULT_CHUNK_SIZE_METERS,
    extentAwareChunkBounds: true,
    multipolygonHolesAndDisconnectedOuters: true,
    buildingMultipolygonDeduplicationAndOuterInheritance: true,
    buildingNetAreaTieringAndTolerance: true,
    buildingTopologyValidatedSimplification: true,
    multiTagPhysicalBuildingPreservation: true,
    completePhysicalTransportRepresentation: true,
    transportGradeSeparationMetadata: true,
    transportLoopSafeSimplification: true,
    transportConnectedComponentContinuity: true,
    pinnedJunctionVertices: true,
    completePhysicalLandWaterRepresentation: true,
    buriedCulvertSurfaceSuppression: true,
    landWaterTopologyValidatedSimplification: true,
    minPhysicalHoleAreaSqm: RVMAP_MIN_PHYSICAL_HOLE_AREA_SQM,
    specs: REGIONAL_VECTOR_LAYER_SPECS,
  });
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  for (let i = 0; i < canonical.length; i++) {
    const c = canonical.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= c + ((i & 0xff) << 3);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  const hex1 = (h1 >>> 0).toString(16).padStart(8, '0');
  const hex2 = (h2 >>> 0).toString(16).padStart(8, '0');
  return `rvpol-${hex1}${hex2}`;
}

export interface RegionalVectorFeature {
  /** Stable snapshot-qualified feature ID, e.g. `osm:way:123456` or `osm:node:789`. */
  id: string;
  osmType: RegionalOsmElementType;
  osmId: number;
  layerId: RegionalVectorLayerId;
  /** Factual geographic classification used for neutral cartographic styling & inspection. */
  kind: string;
  geomType: RegionalVectorGeomType;
  /**
   * Decoded UTM EPSG:25832 coordinates in meters:
   * - Point: `[easting, northing]`
   * - LineString: `[easting, northing][]`
   * - Polygon: `[easting, northing][][]` (outer ring + optional holes)
   * - MultiPolygon: `[easting, northing][][][]` (array of polygons, each `[outer, ...holes]`)
   */
  coords:
    | [number, number]
    | [number, number][]
    | [number, number][][]
    | [number, number][][][];
  /** Representative anchor in absolute UTM EPSG:25832 meters. */
  anchorUtm: [number, number];
  name?: string;
  ref?: string;
  rank: number;
  areaSqMeters?: number;
  lengthMeters?: number;
  /** Compact selected semantic tags (never raw full OSM tag dumps). */
  tags?: Record<string, string>;
}

export interface EncodedRegionalVectorFeature {
  id: string;
  ot: 'n' | 'w' | 'r' | 's';
  oid: number;
  k: string;
  gt: 'P' | 'L' | 'A' | 'M';
  /** Quantized decimeter integer coordinates relative to metadata origin (flat delta-encoded per ring). */
  c: number[] | number[][] | number[][][];
  /** Quantized decimeter anchor `[dE, dN]` relative to metadata origin. */
  a: [number, number];
  n?: string;
  ref?: string;
  rk: number;
  ar?: number;
  ln?: number;
  t?: Record<string, string>;
}

export interface RegionalVectorChunkDescriptor {
  cx: number;
  cy: number;
  chunkSizeMeters: number;
}

export interface EncodedRegionalVectorLayerPayload {
  format: typeof RVMAP_FORMAT_ID;
  schemaVersion: RegionalVectorSchemaVersion;
  layerId: RegionalVectorLayerId;
  tier: RegionalVectorDetailTier;
  nonAuthoritativeDisplayGeometry: true;
  originEasting: number;
  originNorthing: number;
  coordScale: number;
  /** Present when this payload represents a single spatial chunk of a chunked layer. */
  chunk?: RegionalVectorChunkDescriptor;
  features: EncodedRegionalVectorFeature[];
}

export interface RegionalVectorChunkManifestSummary {
  cx: number;
  cy: number;
  featureCount: number;
  vertexCount: number;
  rawBytes: number;
  compressedBytes: number;
  sha256: string;
}

export interface RegionalVectorLayerStats {
  layerId: RegionalVectorLayerId;
  tier: RegionalVectorDetailTier;
  deliveryMode: RegionalVectorLayerDeliveryMode;
  chunkSizeMeters: number | null;
  chunkCount: number;
  featureCount: number;
  vertexCount: number;
  rawBytes: number;
  compressedBytes: number;
  sha256: string;
}

export interface RegionalVectorOmittedCounts {
  incidentalNodes: number;
  incidentalWays: number;
  minorRoadsOmitted: number;
  isolatedShortTransportOmitted: number;
  nonPhysicalBuildingsOmitted: number;
  degenerateBuildingsOmitted: number;
  smallAreasOmitted: number;
  smallHolesOmitted: number;
  incompleteRelationPartsOmitted: number;
  nonPhysicalRelationsOmitted: number;
  /** Explicit count of incomplete building multipolygon relations omitted rather than emitting misleading solid footprints (v1.3.0+). */
  incompleteBuildingRelationsOmitted?: number;
  /** Count of building rings/polygons that required progressive simplification fallback to preserve valid topology (v1.3.0+). */
  buildingSimplificationFallbacks?: number;
  /** Count of source building polygons rejected due to invalid unrecoverable source topology (v1.3.0+). */
  buildingTopologyRejected?: number;
  /** Explicit count of non-physical lifecycle highway ways omitted (`proposed`, `abandoned`, `disused`, `demolished`, `razed`, `removed`, `destroyed`, `no`) (v1.4.0+). */
  nonPhysicalHighwaysOmitted?: number;
  /** Explicit count of under-construction highway ways omitted (`highway=construction`) (v1.4.0+). */
  constructionHighwaysOmitted?: number;
  /** Explicit count of indoor corridor highway ways omitted (`highway=corridor` or `indoor=yes`) (v1.4.0+). */
  indoorCorridorsOmitted?: number;
  /** Explicit count of non-linear point-only or platform/rest-area highway tags on ways omitted from linear road/path layers (v1.4.0+). */
  nonLinearHighwayTagsOmitted?: number;
  /** Explicit count of degenerate highway ways (`< 2` resolved nodes, zero length, or unrecoverable polygon area) omitted (v1.4.0+). */
  degenerateHighwaysOmitted?: number;
  /** Count of transport polylines/loops that required progressive simplification fallback to avoid collapsing valid geometry (v1.4.0+). */
  highwaySimplificationFallbacks?: number;
  /** Explicit count of non-physical lifecycle land/water features omitted (`proposed`, `abandoned`, `disused`, `demolished`, `razed`, `removed`, `destroyed`, `no`) (v1.5.0+). */
  nonPhysicalLandWaterOmitted?: number;
  /** Explicit count of underground/buried culvert or tunnelled waterways excluded from exposed surface water layers (v1.5.0+). */
  buriedCulvertsOmitted?: number;
  /** Explicit count of non-surface parking structures (multi-storey/underground/rooftop) and micro individual parking stalls (`amenity=parking_space`) omitted from surface parking (v1.5.0+). */
  nonSurfaceOrStallParkingOmitted?: number;
  /** Explicit count of degenerate land/water polygons (`< 1.0 m²` or `< 4` nodes) and waterways (`<= 0.5 m` or `< 2` nodes) omitted (v1.5.0+). */
  degenerateLandWaterOmitted?: number;
  /** Count of land/water polygons or waterways that required progressive simplification fallback to preserve valid topology/geometry (v1.5.0+). */
  landWaterSimplificationFallbacks?: number;
  /** Count of source land/water polygons rejected due to invalid unrecoverable source topology (v1.5.0+). */
  landWaterTopologyRejected?: number;
  /** Explicit count of incomplete land/water multipolygon relations omitted because outer rings could not be assembled (v1.5.0+). */
  incompleteLandWaterRelationsOmitted?: number;
  /** Explicit count of multipolygon relations omitted due to exceeding the defensive member-count ceiling (v1.5.0+). */
  largeRelationsMemberLimitOmitted?: number;
}

export interface RegionalVectorTileGridAlignment {
  tileSizeMeters: number;
  minTx: number;
  maxTx: number;
  minTy: number;
  maxTy: number;
  cols: number;
  rows: number;
}

export interface RegionalVectorMapMetadata {
  format: typeof RVMAP_FORMAT_ID;
  schemaVersion: RegionalVectorSchemaVersion;
  regionId: string;
  regionName: string;
  snapshotId: string;
  snapshotMode: 'canonical' | 'custom' | 'synthetic';
  sourceSha256: string;
  sourceFile: string;
  osmTimestampIso: string;
  attribution: string;
  projectionId: typeof EPSG_25832_CODE;
  originEasting: number;
  originNorthing: number;
  utmBounds: UtmBox2D;
  geoBounds: GeoBBox;
  tileGrid: RegionalVectorTileGridAlignment;
  generalizationPolicyHash: string;
  /** Explicit architectural marker: generalized display geometry is NOT an authoritative navigation graph. */
  nonAuthoritativeDisplayGeometry: true;
  extractBoundaryStatus: 'clipped_to_overijssel' | 'within_extract' | 'synthetic';
  generatedAtIso: string;
  builderVersion: string;
  totalFeatures: number;
  totalVertices: number;
  totalRawBytes: number;
  totalCompressedBytes: number;
  omittedCounts: RegionalVectorOmittedCounts;
}

/**
 * Compact tuple describing an available chunk in the manifest:
 * - Legacy v1.2.0: `[cx, cy, featureCount, compressedBytes]`
 * - Extent-aware v1.3.0: `[cx, cy, featureCount, compressedBytes, minEasting, minNorthing, maxEasting, maxNorthing]`
 *   where the trailing 4 integers are conservative UTM EPSG:25832 bounds enclosing every geometry vertex
 *   in the chunk (so buildings straddling nominal chunk edges remain discoverable from any intersecting viewport).
 */
export type RegionalVectorChunkIndexTuple =
  | readonly [number, number, number, number]
  | readonly [number, number, number, number, number, number, number, number];

export interface ParsedRegionalChunkIndexEntry {
  cx: number;
  cy: number;
  featureCount: number;
  compressedBytes: number;
  bounds: UtmBox2D;
  hasActualBounds: boolean;
}

export function parseRegionalChunkIndexTuple(
  tuple: RegionalVectorChunkIndexTuple,
  chunkSizeMeters: number = RVMAP_DEFAULT_CHUNK_SIZE_METERS
): ParsedRegionalChunkIndexEntry {
  const [cx, cy, featureCount, compressedBytes] = tuple;
  if (
    tuple.length >= 8 &&
    Number.isFinite(tuple[4]) &&
    Number.isFinite(tuple[5]) &&
    Number.isFinite(tuple[6]) &&
    Number.isFinite(tuple[7]) &&
    tuple[6] >= tuple[4] &&
    tuple[7] >= tuple[5]
  ) {
    return {
      cx,
      cy,
      featureCount,
      compressedBytes,
      bounds: {
        minEasting: tuple[4],
        minNorthing: tuple[5],
        maxEasting: tuple[6],
        maxNorthing: tuple[7],
      },
      hasActualBounds: true,
    };
  }
  return {
    cx,
    cy,
    featureCount,
    compressedBytes,
    bounds: {
      minEasting: cx * chunkSizeMeters,
      minNorthing: cy * chunkSizeMeters,
      maxEasting: (cx + 1) * chunkSizeMeters,
      maxNorthing: (cy + 1) * chunkSizeMeters,
    },
    hasActualBounds: false,
  };
}

/**
 * Computes conservative integer-meter UTM EPSG:25832 bounds enclosing all geometry coordinates
 * of the supplied features, padded outward by `RVMAP_QUANTIZED_ANCHOR_TOLERANCE_METERS` so
 * decimeter quantization rounding can never place a decoded vertex outside the stored chunk bounds.
 */
export function computeRegionalFeaturesUtmBounds(
  features: readonly RegionalVectorFeature[]
): UtmBox2D | null {
  let minE = Infinity;
  let minN = Infinity;
  let maxE = -Infinity;
  let maxN = -Infinity;

  const visitPt = (pt: readonly [number, number]) => {
    const e = pt[0];
    const n = pt[1];
    if (e < minE) minE = e;
    if (e > maxE) maxE = e;
    if (n < minN) minN = n;
    if (n > maxN) maxN = n;
  };

  for (const f of features) {
    visitPt(f.anchorUtm);
    if (f.geomType === 'Point') {
      visitPt(f.coords as [number, number]);
    } else if (f.geomType === 'LineString') {
      for (const pt of f.coords as [number, number][]) visitPt(pt);
    } else if (f.geomType === 'Polygon') {
      for (const ring of f.coords as [number, number][][]) {
        for (const pt of ring) visitPt(pt);
      }
    } else {
      for (const poly of f.coords as [number, number][][][]) {
        for (const ring of poly) {
          for (const pt of ring) visitPt(pt);
        }
      }
    }
  }

  if (!Number.isFinite(minE) || !Number.isFinite(minN)) {
    return null;
  }

  const pad = RVMAP_QUANTIZED_ANCHOR_TOLERANCE_METERS;
  return {
    minEasting: Math.floor(minE - pad),
    minNorthing: Math.floor(minN - pad),
    maxEasting: Math.ceil(maxE + pad),
    maxNorthing: Math.ceil(maxN + pad),
  };
}

export interface RegionalVectorLayerManifestEntry {
  layerId: RegionalVectorLayerId;
  label: string;
  tier: RegionalVectorDetailTier;
  deliveryMode: RegionalVectorLayerDeliveryMode;
  chunkSizeMeters: number | null;
  chunkCount: number;
  maxResolutionMetersPerPx: number | null;
  minResolutionMetersPerPx: number | null;
  featureCount: number;
  vertexCount: number;
  rawBytes: number;
  compressedBytes: number;
  sha256: string;
  /** Whole-layer endpoint for monolithic layers; null when `deliveryMode === 'chunked'`. */
  url: string | null;
  /** URL template with `{cx}` and `{cy}` placeholders when `deliveryMode === 'chunked'`. */
  chunkUrlTemplate: string | null;
  /** Non-empty spatial chunks available for streaming (`[cx, cy, featureCount, compressedBytes, minE?, minN?, maxE?, maxN?]`). */
  availableChunks?: RegionalVectorChunkIndexTuple[];
}

export interface RegionalVectorMapManifest {
  available: true;
  sourceKind: 'sqlite_pack' | 'synthetic_fallback';
  packPath: string | null;
  fileSizeBytes: number;
  metadata: RegionalVectorMapMetadata;
  layers: RegionalVectorLayerManifestEntry[];
}

/**
 * Interoperable geographic destination payload emitted by the regional vector map
 * for future TKT-044 local 3D handoff and deterministic coordinate verification.
 */
export interface RegionalDestinationHandoff {
  source: 'regional_vector_map';
  regionId: string;
  snapshotId: string;
  sourceSha256: string;
  projectionId: typeof EPSG_25832_CODE;
  utmEasting: number;
  utmNorthing: number;
  lon: number;
  lat: number;
  /** Local study-world `(x, z)` aligned to `metadata.originEasting / originNorthing` (+X East, +Z South). */
  worldX: number;
  worldZ: number;
  tileSizeMeters: number;
  tx: number;
  ty: number;
  tileId: string;
  withinRegionGrid: boolean;
  withinOverijsselExtract: boolean | null;
  selectedFeatureId: string | null;
  selectedFeatureName: string | null;
  selectedFeatureKind: string | null;
  osmType: RegionalOsmElementType | null;
  osmId: number | null;
}

export function formatOsmStableFeatureId(
  osmType: RegionalOsmElementType,
  osmId: number
): string {
  return `osm:${osmType}:${osmId}`;
}

function encodeOsmType(t: RegionalOsmElementType): 'n' | 'w' | 'r' | 's' {
  switch (t) {
    case 'node':
      return 'n';
    case 'way':
      return 'w';
    case 'relation':
      return 'r';
    default:
      return 's';
  }
}

function decodeOsmType(t: 'n' | 'w' | 'r' | 's'): RegionalOsmElementType {
  switch (t) {
    case 'n':
      return 'node';
    case 'w':
      return 'way';
    case 'r':
      return 'relation';
    default:
      return 'synthetic';
  }
}

function encodePointRingDelta(
  pts: readonly [number, number][],
  originE: number,
  originN: number,
  scale: number
): number[] {
  const out: number[] = new Array(pts.length * 2);
  let prevX = 0;
  let prevY = 0;
  for (let i = 0; i < pts.length; i++) {
    const qx = Math.round((pts[i][0] - originE) * scale);
    const qy = Math.round((pts[i][1] - originN) * scale);
    out[i * 2] = i === 0 ? qx : qx - prevX;
    out[i * 2 + 1] = i === 0 ? qy : qy - prevY;
    prevX = qx;
    prevY = qy;
  }
  return out;
}

function decodePointRingDelta(
  flat: readonly number[],
  originE: number,
  originN: number,
  scale: number
): [number, number][] {
  const count = Math.floor(flat.length / 2);
  const out: [number, number][] = new Array(count);
  const invScale = 1 / scale;
  let accX = 0;
  let accY = 0;
  for (let i = 0; i < count; i++) {
    const dx = flat[i * 2];
    const dy = flat[i * 2 + 1];
    accX = i === 0 ? dx : accX + dx;
    accY = i === 0 ? dy : accY + dy;
    out[i] = [originE + accX * invScale, originN + accY * invScale];
  }
  return out;
}

export function encodeRegionalLayerPayload(params: {
  layerId: RegionalVectorLayerId;
  originEasting: number;
  originNorthing: number;
  features: readonly RegionalVectorFeature[];
  coordScale?: number;
  chunk?: RegionalVectorChunkDescriptor;
}): {
  payload: EncodedRegionalVectorLayerPayload;
  vertexCount: number;
} {
  const scale = params.coordScale ?? RVMAP_COORDINATE_SCALE;
  const spec = REGIONAL_VECTOR_LAYER_SPEC_BY_ID[params.layerId];
  let vertexCount = 0;
  const encoded: EncodedRegionalVectorFeature[] = [];

  for (const f of params.features) {
    let c: number[] | number[][] | number[][][];
    let gt: 'P' | 'L' | 'A' | 'M';
    if (f.geomType === 'Point') {
      gt = 'P';
      const pt = f.coords as [number, number];
      c = [
        Math.round((pt[0] - params.originEasting) * scale),
        Math.round((pt[1] - params.originNorthing) * scale),
      ];
      vertexCount += 1;
    } else if (f.geomType === 'LineString') {
      gt = 'L';
      const pts = f.coords as [number, number][];
      c = encodePointRingDelta(pts, params.originEasting, params.originNorthing, scale);
      vertexCount += pts.length;
    } else if (f.geomType === 'Polygon') {
      gt = 'A';
      const rings = f.coords as [number, number][][];
      c = rings.map((ring) => {
        vertexCount += ring.length;
        return encodePointRingDelta(ring, params.originEasting, params.originNorthing, scale);
      });
    } else {
      gt = 'M';
      const polys = f.coords as [number, number][][][];
      c = polys.map((rings) =>
        rings.map((ring) => {
          vertexCount += ring.length;
          return encodePointRingDelta(ring, params.originEasting, params.originNorthing, scale);
        })
      );
    }

    const item: EncodedRegionalVectorFeature = {
      id: f.id,
      ot: encodeOsmType(f.osmType),
      oid: f.osmId,
      k: f.kind,
      gt,
      c,
      a: [
        Math.round((f.anchorUtm[0] - params.originEasting) * scale),
        Math.round((f.anchorUtm[1] - params.originNorthing) * scale),
      ],
      rk: f.rank,
    };
    if (f.name) item.n = f.name;
    if (f.ref) item.ref = f.ref;
    if (typeof f.areaSqMeters === 'number' && Number.isFinite(f.areaSqMeters)) {
      item.ar = Math.round(f.areaSqMeters);
    }
    if (typeof f.lengthMeters === 'number' && Number.isFinite(f.lengthMeters)) {
      item.ln = Math.round(f.lengthMeters);
    }
    if (f.tags && Object.keys(f.tags).length > 0) {
      item.t = f.tags;
    }
    encoded.push(item);
  }

  return {
    payload: {
      format: RVMAP_FORMAT_ID,
      schemaVersion: RVMAP_SCHEMA_VERSION,
      layerId: params.layerId,
      tier: spec.tier,
      nonAuthoritativeDisplayGeometry: true,
      originEasting: params.originEasting,
      originNorthing: params.originNorthing,
      coordScale: scale,
      ...(params.chunk ? { chunk: params.chunk } : {}),
      features: encoded,
    },
    vertexCount,
  };
}

export function decodeRegionalLayerPayload(
  payload: EncodedRegionalVectorLayerPayload
): RegionalVectorFeature[] {
  if (
    !payload ||
    payload.format !== RVMAP_FORMAT_ID ||
    !isSupportedRvmapSchemaVersion(payload.schemaVersion) ||
    !Array.isArray(payload.features)
  ) {
    throw new Error(
      `Invalid RVMAP1 layer payload (format=${String(payload?.format)}, schema=${String(payload?.schemaVersion)}).`
    );
  }
  const { originEasting, originNorthing, coordScale, layerId } = payload;
  if (!Number.isFinite(coordScale) || coordScale <= 0) {
    throw new Error(`Invalid RVMAP1 coordScale: ${String(coordScale)}`);
  }
  const invScale = 1 / coordScale;

  const features: RegionalVectorFeature[] = new Array(payload.features.length);
  for (let i = 0; i < payload.features.length; i++) {
    const f = payload.features[i];
    let geomType: RegionalVectorGeomType;
    let coords: RegionalVectorFeature['coords'];
    if (f.gt === 'P') {
      geomType = 'Point';
      const arr = f.c as number[];
      coords = [originEasting + arr[0] * invScale, originNorthing + arr[1] * invScale];
    } else if (f.gt === 'L') {
      geomType = 'LineString';
      coords = decodePointRingDelta(f.c as number[], originEasting, originNorthing, coordScale);
    } else if (f.gt === 'A') {
      geomType = 'Polygon';
      coords = (f.c as number[][]).map((ring) =>
        decodePointRingDelta(ring, originEasting, originNorthing, coordScale)
      );
    } else {
      geomType = 'MultiPolygon';
      coords = (f.c as number[][][]).map((poly) =>
        poly.map((ring) =>
          decodePointRingDelta(ring, originEasting, originNorthing, coordScale)
        )
      );
    }

    features[i] = {
      id: f.id,
      osmType: decodeOsmType(f.ot),
      osmId: f.oid,
      layerId,
      kind: f.k,
      geomType,
      coords,
      anchorUtm: [originEasting + f.a[0] * invScale, originNorthing + f.a[1] * invScale],
      ...(f.n ? { name: f.n } : {}),
      ...(f.ref ? { ref: f.ref } : {}),
      rank: f.rk,
      ...(typeof f.ar === 'number' ? { areaSqMeters: f.ar } : {}),
      ...(typeof f.ln === 'number' ? { lengthMeters: f.ln } : {}),
      ...(f.t ? { tags: f.t } : {}),
    };
  }
  return features;
}

/**
 * Computes an interoperable destination handoff payload from an absolute UTM EPSG:25832 point.
 */
export function utmToRegionalDestination(params: {
  utmEasting: number;
  utmNorthing: number;
  metadata: RegionalVectorMapMetadata;
  withinOverijsselExtract?: boolean | null;
  selectedFeature?: Pick<
    RegionalVectorFeature,
    'id' | 'name' | 'kind' | 'osmType' | 'osmId'
  > | null;
}): RegionalDestinationHandoff {
  const { utmEasting, utmNorthing, metadata, selectedFeature } = params;
  const projection = new RegionalProjection(metadata.originEasting, metadata.originNorthing);
  const [worldX, worldZ] = projection.utmToLocal(utmEasting, utmNorthing);
  const [lon, lat] = utm32NToGeo(utmEasting, utmNorthing);
  const tileSize = metadata.tileGrid.tileSizeMeters;
  const tx = Math.floor(utmEasting / tileSize);
  const ty = Math.floor(utmNorthing / tileSize);
  const withinRegionGrid =
    tx >= metadata.tileGrid.minTx &&
    tx <= metadata.tileGrid.maxTx &&
    ty >= metadata.tileGrid.minTy &&
    ty <= metadata.tileGrid.maxTy;

  return {
    source: 'regional_vector_map',
    regionId: metadata.regionId,
    snapshotId: metadata.snapshotId,
    sourceSha256: metadata.sourceSha256,
    projectionId: EPSG_25832_CODE,
    utmEasting,
    utmNorthing,
    lon,
    lat,
    worldX,
    worldZ,
    tileSizeMeters: tileSize,
    tx,
    ty,
    tileId: formatTileId(tx, ty),
    withinRegionGrid,
    withinOverijsselExtract: params.withinOverijsselExtract ?? null,
    selectedFeatureId: selectedFeature?.id ?? null,
    selectedFeatureName: selectedFeature?.name ?? null,
    selectedFeatureKind: selectedFeature?.kind ?? null,
    osmType: selectedFeature?.osmType ?? null,
    osmId: selectedFeature?.osmId ?? null,
  };
}

/**
 * Converts a WGS84 (lon, lat) point into an aligned RegionalDestinationHandoff.
 */
export function wgs84ToRegionalDestination(params: {
  lon: number;
  lat: number;
  metadata: RegionalVectorMapMetadata;
  withinOverijsselExtract?: boolean | null;
}): RegionalDestinationHandoff {
  const [utmEasting, utmNorthing] = geoToUtm32N(params.lon, params.lat);
  return utmToRegionalDestination({
    utmEasting,
    utmNorthing,
    metadata: params.metadata,
    withinOverijsselExtract: params.withinOverijsselExtract,
  });
}

/**
 * Converts a local 3D study-world `(worldX, worldZ)` point back into a RegionalDestinationHandoff.
 */
export function studyLocalToRegionalDestination(params: {
  worldX: number;
  worldZ: number;
  metadata: RegionalVectorMapMetadata;
  withinOverijsselExtract?: boolean | null;
}): RegionalDestinationHandoff {
  const projection = new RegionalProjection(
    params.metadata.originEasting,
    params.metadata.originNorthing
  );
  const [utmEasting, utmNorthing] = projection.localToUtm(params.worldX, params.worldZ);
  return utmToRegionalDestination({
    utmEasting,
    utmNorthing,
    metadata: params.metadata,
    withinOverijsselExtract: params.withinOverijsselExtract,
  });
}

/**
 * Validates metadata completeness and contract compatibility.
 */
export function validateRegionalVectorMapMetadata(
  meta: RegionalVectorMapMetadata
): { valid: boolean; errors: string[] } {
  const errors: string[] = [];
  if (meta.format !== RVMAP_FORMAT_ID) {
    errors.push(`Unsupported format "${String(meta.format)}" (expected "${RVMAP_FORMAT_ID}").`);
  }
  if (!isSupportedRvmapSchemaVersion(meta.schemaVersion)) {
    errors.push(
      `Unsupported schemaVersion "${String(meta.schemaVersion)}" (supported: ${RVMAP_SUPPORTED_SCHEMA_VERSIONS.join(', ')}).`
    );
  }
  if (meta.projectionId !== EPSG_25832_CODE) {
    errors.push(`Unsupported projectionId "${String(meta.projectionId)}" (expected "${EPSG_25832_CODE}").`);
  }
  if (!meta.snapshotId || !meta.sourceSha256) {
    errors.push('Missing snapshotId or sourceSha256 provenance.');
  }
  if (!meta.attribution || !meta.attribution.includes('OpenStreetMap')) {
    errors.push('Missing required OpenStreetMap attribution.');
  }
  if (meta.nonAuthoritativeDisplayGeometry !== true) {
    errors.push('Regional vector map must explicitly declare nonAuthoritativeDisplayGeometry=true.');
  }
  if (
    !Number.isFinite(meta.originEasting) ||
    !Number.isFinite(meta.originNorthing) ||
    meta.utmBounds.maxEasting <= meta.utmBounds.minEasting ||
    meta.utmBounds.maxNorthing <= meta.utmBounds.minNorthing
  ) {
    errors.push('Invalid UTM origin or bounds.');
  }
  if (
    !meta.tileGrid ||
    meta.tileGrid.tileSizeMeters <= 0 ||
    meta.tileGrid.cols <= 0 ||
    meta.tileGrid.rows <= 0
  ) {
    errors.push('Invalid aligned tileGrid metadata.');
  }
  return { valid: errors.length === 0, errors };
}

// ============================================================================
// Pure UTM geometry generalization helpers (Douglas-Peucker, length, area)
// ============================================================================

export function computePolylineLengthMeters(points: readonly [number, number][]): number {
  let len = 0;
  for (let i = 1; i < points.length; i++) {
    const dx = points[i][0] - points[i - 1][0];
    const dy = points[i][1] - points[i - 1][1];
    len += Math.hypot(dx, dy);
  }
  return len;
}

/**
 * Signed area of a closed or open polygon ring in UTM (E, N) meters.
 * Positive (> 0) indicates counter-clockwise (CCW) exterior orientation;
 * negative (< 0) indicates clockwise (CW) interior hole orientation.
 */
export function computeRingSignedAreaSqMeters(ring: readonly [number, number][]): number {
  if (ring.length < 3) return 0;
  let twiceArea = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    twiceArea += ring[j][0] * ring[i][1] - ring[i][0] * ring[j][1];
  }
  return twiceArea * 0.5;
}

export function computePolygonAreaSqMeters(ring: readonly [number, number][]): number {
  return Math.abs(computeRingSignedAreaSqMeters(ring));
}

/**
 * Ensures consistent ring winding order for Canvas2D / GeoJSON multipolygon rendering
 * (`ccw` for outer rings, `cw` for interior holes).
 */
export function ensureRingWindingUtm(
  ring: readonly [number, number][],
  orientation: 'ccw' | 'cw'
): [number, number][] {
  const signed = computeRingSignedAreaSqMeters(ring);
  const copy = ring.map((p): [number, number] => [p[0], p[1]]);
  const shouldReverse =
    (orientation === 'ccw' && signed < 0) || (orientation === 'cw' && signed > 0);
  if (shouldReverse) {
    copy.reverse();
  }
  return copy;
}

/**
 * Ray-casting point-in-polygon ring containment test in UTM coordinates.
 */
export function isPointInRingUtm(
  point: readonly [number, number],
  ring: readonly [number, number][]
): boolean {
  if (ring.length < 3) return false;
  const px = point[0];
  const py = point[1];
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0];
    const yi = ring[i][1];
    const xj = ring[j][0];
    const yj = ring[j][1];
    const intersects =
      yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi;
    if (intersects) inside = !inside;
  }
  return inside;
}

export function computePointsCentroid(points: readonly [number, number][]): [number, number] {
  if (points.length === 0) return [0, 0];
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const [x, y] of points) {
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  return [(minX + maxX) * 0.5, (minY + maxY) * 0.5];
}

function pointToSegmentDistSq(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number
): number {
  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 1e-12) {
    const ex = px - ax;
    const ey = py - ay;
    return ex * ex + ey * ey;
  }
  let t = ((px - ax) * dx + (py - ay) * dy) / lenSq;
  if (t < 0) t = 0;
  else if (t > 1) t = 1;
  const projX = ax + t * dx;
  const projY = ay + t * dy;
  const ex = px - projX;
  const ey = py - projY;
  return ex * ex + ey * ey;
}

/**
 * Iterative Douglas-Peucker polyline simplification in UTM meters.
 * Preserves first/last endpoints and any optional `pinnedIndices` (such as shared
 * transport T-junction vertices) so simplified visual networks stay connected.
 */
export function simplifyPolylineUtm(
  points: readonly [number, number][],
  toleranceMeters: number,
  pinnedIndices?: ReadonlySet<number>
): [number, number][] {
  if (points.length <= 2 || toleranceMeters <= 0) {
    return points.map((p) => [p[0], p[1]]);
  }
  const tolSq = toleranceMeters * toleranceMeters;
  const n = points.length;
  const keep = new Uint8Array(n);
  keep[0] = 1;
  keep[n - 1] = 1;

  // Build initial sub-spans split at pinned interior vertices so pinned junctions are never dropped
  const pinnedSorted: number[] = [0];
  if (pinnedIndices && pinnedIndices.size > 0) {
    const interior: number[] = [];
    for (const idx of pinnedIndices) {
      if (idx > 0 && idx < n - 1) {
        keep[idx] = 1;
        interior.push(idx);
      }
    }
    interior.sort((a, b) => a - b);
    for (const idx of interior) pinnedSorted.push(idx);
  }
  pinnedSorted.push(n - 1);

  const stack: Array<[number, number]> = [];
  for (let i = 0; i < pinnedSorted.length - 1; i++) {
    if (pinnedSorted[i + 1] - pinnedSorted[i] > 1) {
      stack.push([pinnedSorted[i], pinnedSorted[i + 1]]);
    }
  }

  while (stack.length > 0) {
    const [start, end] = stack.pop()!;
    let maxDistSq = -1;
    let maxIdx = -1;
    const [ax, ay] = points[start];
    const [bx, by] = points[end];
    for (let i = start + 1; i < end; i++) {
      const dSq = pointToSegmentDistSq(points[i][0], points[i][1], ax, ay, bx, by);
      if (dSq > maxDistSq) {
        maxDistSq = dSq;
        maxIdx = i;
      }
    }
    if (maxDistSq > tolSq && maxIdx > start && maxIdx < end) {
      keep[maxIdx] = 1;
      stack.push([start, maxIdx], [maxIdx, end]);
    }
  }

  const out: [number, number][] = [];
  for (let i = 0; i < n; i++) {
    if (keep[i]) out.push([points[i][0], points[i][1]]);
  }
  return out;
}

/**
 * Closed-ring Douglas-Peucker simplification in UTM meters.
 * Splits at the farthest antipodal vertex to preserve polygon shape cleanly and guarantees
 * a closed ring with >= 4 vertices (start === end) or returns null if collapsed.
 */
export function simplifyClosedRingUtm(
  ring: readonly [number, number][],
  toleranceMeters: number
): [number, number][] | null {
  if (ring.length < 4) return null;
  const isClosed =
    ring[0][0] === ring[ring.length - 1][0] && ring[0][1] === ring[ring.length - 1][1];
  const open = isClosed ? ring.slice(0, ring.length - 1) : ring.slice();
  if (open.length < 3) return null;
  if (toleranceMeters <= 0) {
    return [...open.map((p): [number, number] => [p[0], p[1]]), [open[0][0], open[0][1]]];
  }

  let farthestIdx = 1;
  let farthestDistSq = -1;
  const [sx, sy] = open[0];
  for (let i = 1; i < open.length; i++) {
    const dx = open[i][0] - sx;
    const dy = open[i][1] - sy;
    const dSq = dx * dx + dy * dy;
    if (dSq > farthestDistSq) {
      farthestDistSq = dSq;
      farthestIdx = i;
    }
  }

  const half1 = simplifyPolylineUtm(open.slice(0, farthestIdx + 1), toleranceMeters);
  const half2 = simplifyPolylineUtm([...open.slice(farthestIdx), open[0]], toleranceMeters);

  const combined: [number, number][] = [...half1, ...half2.slice(1)];
  if (combined.length < 4) {
    return null;
  }
  const last = combined[combined.length - 1];
  if (last[0] !== combined[0][0] || last[1] !== combined[0][1]) {
    combined.push([combined[0][0], combined[0][1]]);
  }
  return combined;
}

// ============================================================================
// Pure 2D UTM Polygon Topology Validation & Topology-Safe Simplification (TKT-048)
// ============================================================================

export interface UtmRingBBox {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

export function computeRingBBoxUtm(ring: readonly [number, number][]): UtmRingBBox {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < ring.length; i++) {
    const [x, y] = ring[i];
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  return { minX, maxX, minY, maxY };
}

/**
 * Strips consecutive duplicate vertices and returns open ring vertices (`[v0, ..., v_{m-1}]`),
 * without the closing duplicate endpoint.
 */
function stripClosedRingDuplicates(ring: readonly [number, number][], eps = 1e-7): [number, number][] {
  const open: [number, number][] = [];
  for (let i = 0; i < ring.length; i++) {
    const pt = ring[i];
    if (open.length > 0) {
      const prev = open[open.length - 1];
      if (Math.abs(pt[0] - prev[0]) <= eps && Math.abs(pt[1] - prev[1]) <= eps) {
        continue;
      }
    }
    open.push([pt[0], pt[1]]);
  }
  while (
    open.length > 1 &&
    Math.abs(open[0][0] - open[open.length - 1][0]) <= eps &&
    Math.abs(open[0][1] - open[open.length - 1][1]) <= eps
  ) {
    open.pop();
  }
  return open;
}

export function isPointOnSegmentUtm(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
  eps = 1e-5
): boolean {
  if (
    px < Math.min(ax, bx) - eps ||
    px > Math.max(ax, bx) + eps ||
    py < Math.min(ay, by) - eps ||
    py > Math.max(ay, by) + eps
  ) {
    return false;
  }
  return pointToSegmentDistSq(px, py, ax, ay, bx, by) <= eps * eps;
}

export function isPointOnRingBoundaryUtm(
  point: readonly [number, number],
  ring: readonly [number, number][],
  eps = 1e-5
): boolean {
  const open = stripClosedRingDuplicates(ring);
  const m = open.length;
  if (m < 2) return false;
  const [px, py] = point;
  for (let i = 0; i < m; i++) {
    const a = open[i];
    const b = open[(i + 1) % m];
    if (isPointOnSegmentUtm(px, py, a[0], a[1], b[0], b[1], eps)) {
      return true;
    }
  }
  return false;
}

export function isPointInOrOnRingUtm(
  point: readonly [number, number],
  ring: readonly [number, number][],
  eps = 1e-5
): boolean {
  return isPointOnRingBoundaryUtm(point, ring, eps) || isPointInRingUtm(point, ring);
}

function cross2d(ax: number, ay: number, bx: number, by: number, cx: number, cy: number): number {
  return (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
}

function segmentOverlapLengthCollinear(
  a1: readonly [number, number],
  a2: readonly [number, number],
  b1: readonly [number, number],
  b2: readonly [number, number]
): number {
  const dx = a2[0] - a1[0];
  const dy = a2[1] - a1[1];
  const useX = Math.abs(dx) >= Math.abs(dy);
  const aMin = Math.min(useX ? a1[0] : a1[1], useX ? a2[0] : a2[1]);
  const aMax = Math.max(useX ? a1[0] : a1[1], useX ? a2[0] : a2[1]);
  const bMin = Math.min(useX ? b1[0] : b1[1], useX ? b2[0] : b2[1]);
  const bMax = Math.max(useX ? b1[0] : b1[1], useX ? b2[0] : b2[1]);
  const overlapAxis = Math.min(aMax, bMax) - Math.max(aMin, bMin);
  if (overlapAxis <= 0) return 0;
  const segLen = Math.hypot(dx, dy);
  const axisSpan = Math.abs(useX ? dx : dy);
  return axisSpan > 1e-12 ? (overlapAxis * segLen) / axisSpan : 0;
}

/**
 * Tests whether two 2D segments properly cross or overlap collinearly along a positive-length sub-segment.
 * Single-point vertex touching is NOT considered a proper crossing (valid for hole-vertex-touches-outer).
 */
export function doSegmentsProperlyCrossOrOverlapUtm(
  a1: readonly [number, number],
  a2: readonly [number, number],
  b1: readonly [number, number],
  b2: readonly [number, number],
  eps = 1e-6
): boolean {
  if (
    Math.max(a1[0], a2[0]) < Math.min(b1[0], b2[0]) - eps ||
    Math.max(b1[0], b2[0]) < Math.min(a1[0], a2[0]) - eps ||
    Math.max(a1[1], a2[1]) < Math.min(b1[1], b2[1]) - eps ||
    Math.max(b1[1], b2[1]) < Math.min(a1[1], a2[1]) - eps
  ) {
    return false;
  }

  const lenA = Math.hypot(a2[0] - a1[0], a2[1] - a1[1]);
  const lenB = Math.hypot(b2[0] - b1[0], b2[1] - b1[1]);
  if (lenA <= eps || lenB <= eps) return false;

  const epsA = eps * lenA;
  const epsB = eps * lenB;

  const d1 = cross2d(b1[0], b1[1], b2[0], b2[1], a1[0], a1[1]);
  const d2 = cross2d(b1[0], b1[1], b2[0], b2[1], a2[0], a2[1]);
  const d3 = cross2d(a1[0], a1[1], a2[0], a2[1], b1[0], b1[1]);
  const d4 = cross2d(a1[0], a1[1], a2[0], a2[1], b2[0], b2[1]);

  if (
    ((d1 > epsB && d2 < -epsB) || (d1 < -epsB && d2 > epsB)) &&
    ((d3 > epsA && d4 < -epsA) || (d3 < -epsA && d4 > epsA))
  ) {
    return true;
  }

  // Collinear positive-length overlap (excludes single-point touching)
  if (
    Math.abs(d1) <= epsB &&
    Math.abs(d2) <= epsB &&
    Math.abs(d3) <= epsA &&
    Math.abs(d4) <= epsA
  ) {
    return segmentOverlapLengthCollinear(a1, a2, b1, b2) > 1e-4;
  }

  return false;
}

/**
 * Checks whether a closed polygon ring has any self-intersections, self-touches (pinches/figure-8s),
 * or collinear fold-back spikes.
 */
export function doesRingSelfIntersectUtm(
  ring: readonly [number, number][],
  eps = 1e-5
): boolean {
  const open = stripClosedRingDuplicates(ring, 1e-7);
  const m = open.length;
  if (m < 3) return true;

  // Check duplicate non-consecutive vertices (figure-8 pinch at a vertex)
  for (let i = 0; i < m; i++) {
    const a1 = open[i];
    const a2 = open[(i + 1) % m];
    const aMinX = Math.min(a1[0], a2[0]) - eps;
    const aMaxX = Math.max(a1[0], a2[0]) + eps;
    const aMinY = Math.min(a1[1], a2[1]) - eps;
    const aMaxY = Math.max(a1[1], a2[1]) + eps;

    for (let j = i + 1; j < m; j++) {
      const b1 = open[j];
      const b2 = open[(j + 1) % m];

      const isAdjacent = j === i + 1 || (i === 0 && j === m - 1);
      if (isAdjacent) {
        // Adjacent edges share exactly one endpoint; fail only if they fold back collinearly
        const shared = j === i + 1 ? a2 : a1;
        const otherA = j === i + 1 ? a1 : a2;
        const otherB = j === i + 1 ? b2 : b1;
        const vx = otherA[0] - shared[0];
        const vy = otherA[1] - shared[1];
        const wx = otherB[0] - shared[0];
        const wy = otherB[1] - shared[1];
        const vLen = Math.hypot(vx, vy);
        const wLen = Math.hypot(wx, wy);
        if (vLen <= eps || wLen <= eps) return true;
        const cross = Math.abs(vx * wy - vy * wx);
        const dot = vx * wx + vy * wy;
        if (cross <= eps * Math.max(vLen, wLen) && dot > 0) {
          return true;
        }
        continue;
      }

      if (
        Math.max(b1[0], b2[0]) < aMinX ||
        Math.min(b1[0], b2[0]) > aMaxX ||
        Math.max(b1[1], b2[1]) < aMinY ||
        Math.min(b1[1], b2[1]) > aMaxY
      ) {
        continue;
      }

      if (doSegmentsProperlyCrossOrOverlapUtm(a1, a2, b1, b2, 1e-6)) {
        return true;
      }
      // For a single simple ring, a non-adjacent vertex touching an edge is a self-intersection
      if (
        isPointOnSegmentUtm(a1[0], a1[1], b1[0], b1[1], b2[0], b2[1], eps) ||
        isPointOnSegmentUtm(a2[0], a2[1], b1[0], b1[1], b2[0], b2[1], eps) ||
        isPointOnSegmentUtm(b1[0], b1[1], a1[0], a1[1], a2[0], a2[1], eps) ||
        isPointOnSegmentUtm(b2[0], b2[1], a1[0], a1[1], a2[0], a2[1], eps)
      ) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Tests whether any edge of `ringA` properly crosses or collinearly overlaps any edge of `ringB`.
 */
export function doRingsEdgesProperlyCrossUtm(
  ringA: readonly [number, number][],
  ringB: readonly [number, number][]
): boolean {
  const openA = stripClosedRingDuplicates(ringA, 1e-7);
  const openB = stripClosedRingDuplicates(ringB, 1e-7);
  if (openA.length < 3 || openB.length < 3) return false;
  const boxA = computeRingBBoxUtm(openA);
  const boxB = computeRingBBoxUtm(openB);
  if (
    boxA.maxX < boxB.minX - 1e-5 ||
    boxB.maxX < boxA.minX - 1e-5 ||
    boxA.maxY < boxB.minY - 1e-5 ||
    boxB.maxY < boxA.minY - 1e-5
  ) {
    return false;
  }

  for (let i = 0; i < openA.length; i++) {
    const a1 = openA[i];
    const a2 = openA[(i + 1) % openA.length];
    const aMinX = Math.min(a1[0], a2[0]) - 1e-5;
    const aMaxX = Math.max(a1[0], a2[0]) + 1e-5;
    const aMinY = Math.min(a1[1], a2[1]) - 1e-5;
    const aMaxY = Math.max(a1[1], a2[1]) + 1e-5;
    for (let j = 0; j < openB.length; j++) {
      const b1 = openB[j];
      const b2 = openB[(j + 1) % openB.length];
      if (
        Math.max(b1[0], b2[0]) < aMinX ||
        Math.min(b1[0], b2[0]) > aMaxX ||
        Math.max(b1[1], b2[1]) < aMinY ||
        Math.min(b1[1], b2[1]) > aMaxY
      ) {
        continue;
      }
      if (doSegmentsProperlyCrossOrOverlapUtm(a1, a2, b1, b2, 1e-6)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Full-ring enclosure check: returns true iff `innerRing` lies completely inside (or touching at
 * discrete boundary vertices of) `outerRing`, with zero edge crossings, zero collinear edge
 * overlap, strictly smaller area, and at least one strictly interior point.
 */
export function isRingEnclosedByOuterUtm(
  innerRing: readonly [number, number][],
  outerRing: readonly [number, number][],
  eps = 1e-4
): boolean {
  const openInner = stripClosedRingDuplicates(innerRing, 1e-7);
  const openOuter = stripClosedRingDuplicates(outerRing, 1e-7);
  if (openInner.length < 3 || openOuter.length < 3) return false;

  const innerArea = computePolygonAreaSqMeters(openInner);
  const outerArea = computePolygonAreaSqMeters(openOuter);
  if (innerArea <= 0 || outerArea <= innerArea) return false;

  const innerBox = computeRingBBoxUtm(openInner);
  const outerBox = computeRingBBoxUtm(openOuter);
  if (
    innerBox.minX < outerBox.minX - eps ||
    innerBox.maxX > outerBox.maxX + eps ||
    innerBox.minY < outerBox.minY - eps ||
    innerBox.maxY > outerBox.maxY + eps
  ) {
    return false;
  }

  let hasStrictlyInteriorPoint = false;
  for (let i = 0; i < openInner.length; i++) {
    const v = openInner[i];
    const onB = isPointOnRingBoundaryUtm(v, openOuter, eps);
    if (!onB) {
      if (!isPointInRingUtm(v, openOuter)) return false;
      hasStrictlyInteriorPoint = true;
    }

    const next = openInner[(i + 1) % openInner.length];
    const mid: [number, number] = [(v[0] + next[0]) * 0.5, (v[1] + next[1]) * 0.5];
    const midOnB = isPointOnRingBoundaryUtm(mid, openOuter, eps);
    if (!midOnB) {
      if (!isPointInRingUtm(mid, openOuter)) return false;
      hasStrictlyInteriorPoint = true;
    }
  }

  if (!hasStrictlyInteriorPoint) return false;
  if (doRingsEdgesProperlyCrossUtm(openInner, openOuter)) return false;
  return true;
}

/**
 * Returns true if two rings overlap in area or have intersecting interiors (used to reject
 * overlapping/nested holes within the same outer polygon).
 */
export function doRingsOverlapOrIntersectUtm(
  ringA: readonly [number, number][],
  ringB: readonly [number, number][],
  eps = 1e-4
): boolean {
  const openA = stripClosedRingDuplicates(ringA, 1e-7);
  const openB = stripClosedRingDuplicates(ringB, 1e-7);
  if (openA.length < 3 || openB.length < 3) return false;

  const boxA = computeRingBBoxUtm(openA);
  const boxB = computeRingBBoxUtm(openB);
  if (
    boxA.maxX < boxB.minX - eps ||
    boxB.maxX < boxA.minX - eps ||
    boxA.maxY < boxB.minY - eps ||
    boxB.maxY < boxA.minY - eps
  ) {
    return false;
  }

  if (doRingsEdgesProperlyCrossUtm(openA, openB)) return true;

  // Check if any vertex or edge midpoint of A is strictly inside B, or vice versa
  for (let i = 0; i < openA.length; i++) {
    const v = openA[i];
    if (!isPointOnRingBoundaryUtm(v, openB, eps) && isPointInRingUtm(v, openB)) return true;
    const next = openA[(i + 1) % openA.length];
    const mid: [number, number] = [(v[0] + next[0]) * 0.5, (v[1] + next[1]) * 0.5];
    if (!isPointOnRingBoundaryUtm(mid, openB, eps) && isPointInRingUtm(mid, openB)) return true;
  }
  for (let i = 0; i < openB.length; i++) {
    const v = openB[i];
    if (!isPointOnRingBoundaryUtm(v, openA, eps) && isPointInRingUtm(v, openA)) return true;
    const next = openB[(i + 1) % openB.length];
    const mid: [number, number] = [(v[0] + next[0]) * 0.5, (v[1] + next[1]) * 0.5];
    if (!isPointOnRingBoundaryUtm(mid, openA, eps) && isPointInRingUtm(mid, openA)) return true;
  }
  return false;
}

export interface BuildingPolygonTopologyValidation {
  valid: boolean;
  reason?:
    | 'degenerate_outer'
    | 'outer_self_intersects'
    | 'degenerate_hole'
    | 'hole_self_intersects'
    | 'hole_escapes_outer'
    | 'holes_overlap'
    | 'net_area_too_small';
}

/**
 * Validates 2D OGC-style polygon topology for a building footprint (`outerRing` + `holes`).
 */
export function validateBuildingPolygonTopologyUtm(
  outerRing: readonly [number, number][],
  holes: readonly (readonly [number, number][])[] = [],
  minNetAreaSqMeters: number = RVMAP_MIN_PHYSICAL_BUILDING_AREA_SQM
): BuildingPolygonTopologyValidation {
  if (outerRing.length < 4) return { valid: false, reason: 'degenerate_outer' };
  const outerArea = computePolygonAreaSqMeters(outerRing);
  if (outerArea < minNetAreaSqMeters) return { valid: false, reason: 'degenerate_outer' };
  if (doesRingSelfIntersectUtm(outerRing)) return { valid: false, reason: 'outer_self_intersects' };

  let totalHoleArea = 0;
  for (let i = 0; i < holes.length; i++) {
    const h = holes[i];
    if (h.length < 4) return { valid: false, reason: 'degenerate_hole' };
    const hArea = computePolygonAreaSqMeters(h);
    if (hArea <= 0) return { valid: false, reason: 'degenerate_hole' };
    if (doesRingSelfIntersectUtm(h)) return { valid: false, reason: 'hole_self_intersects' };
    if (!isRingEnclosedByOuterUtm(h, outerRing)) return { valid: false, reason: 'hole_escapes_outer' };
    totalHoleArea += hArea;
  }

  for (let i = 0; i < holes.length; i++) {
    for (let j = i + 1; j < holes.length; j++) {
      if (doRingsOverlapOrIntersectUtm(holes[i], holes[j])) {
        return { valid: false, reason: 'holes_overlap' };
      }
    }
  }

  if (outerArea - totalHoleArea < minNetAreaSqMeters) {
    return { valid: false, reason: 'net_area_too_small' };
  }

  return { valid: true };
}

export interface SafeSimplifiedRingResult {
  ring: [number, number][];
  appliedToleranceMeters: number;
  fallbackUsed: boolean;
}

/**
 * Simplifies a single closed building ring with progressive tolerance fallback
 * (`tol -> 0.5*tol -> 0.25*tol -> 0`) so Douglas-Peucker simplification never introduces
 * self-intersections or discards a valid source building ring.
 */
export function simplifyBuildingRingSafelyUtm(
  ring: readonly [number, number][],
  toleranceMeters: number,
  minAreaSqMeters: number = RVMAP_MIN_PHYSICAL_BUILDING_AREA_SQM
): SafeSimplifiedRingResult | null {
  const open = stripClosedRingDuplicates(ring, 1e-7);
  if (open.length < 3) return null;
  const cleaned: [number, number][] = [...open, [open[0][0], open[0][1]]];

  const candidates =
    toleranceMeters > 0
      ? [toleranceMeters, toleranceMeters * 0.5, toleranceMeters * 0.25, 0]
      : [0];

  for (const tol of candidates) {
    const simp = simplifyClosedRingUtm(cleaned, tol);
    if (!simp) continue;
    if (computePolygonAreaSqMeters(simp) < minAreaSqMeters) continue;
    if (doesRingSelfIntersectUtm(simp)) continue;
    return {
      ring: simp,
      appliedToleranceMeters: tol,
      fallbackUsed: tol < toleranceMeters,
    };
  }
  return null;
}

export interface SafeSimplifiedBuildingPolygonResult {
  outer: [number, number][];
  holes: [number, number][][];
  appliedToleranceMeters: number;
  fallbackUsed: boolean;
}

/**
 * Simplifies a building polygon (outer ring + enclosed courtyard holes) with progressive
 * tolerance fallback (`tol -> 0.5*tol -> 0.25*tol -> 0`) validated against full 2D polygon
 * topology (`validateBuildingPolygonTopologyUtm`). Guarantees that valid source footprints
 * with holes never suffer simplification-induced self-intersections, hole escapes, or hole overlaps.
 */
export function simplifyBuildingPolygonSafelyUtm(
  rawOuter: readonly [number, number][],
  rawHoles: readonly (readonly [number, number][])[],
  toleranceMeters: number,
  minNetAreaSqMeters: number = RVMAP_MIN_PHYSICAL_BUILDING_AREA_SQM,
  minHoleAreaSqMeters: number = 4.0
): SafeSimplifiedBuildingPolygonResult | null {
  const outerOpen = stripClosedRingDuplicates(rawOuter, 1e-7);
  if (outerOpen.length < 3) return null;
  const cleanedOuter: [number, number][] = [...outerOpen, [outerOpen[0][0], outerOpen[0][1]]];
  const cleanedHoles: [number, number][][] = [];
  for (const h of rawHoles) {
    const ho = stripClosedRingDuplicates(h, 1e-7);
    if (ho.length < 3) continue;
    cleanedHoles.push([...ho, [ho[0][0], ho[0][1]]]);
  }

  const candidates =
    toleranceMeters > 0
      ? [toleranceMeters, toleranceMeters * 0.5, toleranceMeters * 0.25, 0]
      : [0];

  for (const tol of candidates) {
    const simpOuter = simplifyClosedRingUtm(cleanedOuter, tol);
    if (!simpOuter) continue;
    if (doesRingSelfIntersectUtm(simpOuter)) continue;

    let holeFallback = false;
    const simpHoles: [number, number][][] = [];
    let holesOk = true;
    for (const h of cleanedHoles) {
      const hCandidates = tol > 0 ? [tol, tol * 0.5, tol * 0.25, 0] : [0];
      let chosenHole: [number, number][] | null = null;
      for (const hTol of hCandidates) {
        const sh = simplifyClosedRingUtm(h, hTol);
        if (!sh) continue;
        if (computePolygonAreaSqMeters(sh) < minHoleAreaSqMeters) continue;
        if (doesRingSelfIntersectUtm(sh)) continue;
        if (!isRingEnclosedByOuterUtm(sh, simpOuter)) continue;
        chosenHole = sh;
        if (hTol < toleranceMeters) holeFallback = true;
        break;
      }
      if (!chosenHole) {
        holesOk = false;
        break;
      }
      simpHoles.push(chosenHole);
    }

    if (!holesOk) continue;

    const validation = validateBuildingPolygonTopologyUtm(
      simpOuter,
      simpHoles,
      minNetAreaSqMeters
    );
    if (validation.valid) {
      return {
        outer: simpOuter,
        holes: simpHoles,
        appliedToleranceMeters: tol,
        fallbackUsed: tol < toleranceMeters || holeFallback,
      };
    }
  }
  return null;
}

export interface SafeSimplifiedLandWaterPolygonResult {
  outer: [number, number][];
  holes: [number, number][][];
  appliedToleranceMeters: number;
  fallbackUsed: boolean;
  droppedMalformedHoles: number;
}

/**
 * Topology-safe polygon simplification for land-use, ground-cover, and water-body polygons
 * (TKT-050). First attempts strict all-holes-preserved progressive fallback via
 * `simplifyBuildingPolygonSafelyUtm`. If a real-world OSM multipolygon has a valid outer ring
 * but contains an unrecoverable/overlapping raw source inner ring, preserves the valid outer
 * ring plus all valid non-overlapping enclosed holes (reporting `droppedMalformedHoles`) rather
 * than silently dropping an entire lake or forest. Returns `null` if the outer ring itself has
 * unrecoverable self-intersecting or degenerate geometry.
 */
export function simplifyLandWaterPolygonSafelyUtm(
  rawOuter: readonly [number, number][],
  rawHoles: readonly (readonly [number, number][])[],
  toleranceMeters: number,
  minNetAreaSqMeters: number = RVMAP_MIN_PHYSICAL_LAND_AREA_SQM,
  minHoleAreaSqMeters: number = RVMAP_MIN_PHYSICAL_HOLE_AREA_SQM
): SafeSimplifiedLandWaterPolygonResult | null {
  const strict = simplifyBuildingPolygonSafelyUtm(
    rawOuter,
    rawHoles,
    toleranceMeters,
    minNetAreaSqMeters,
    minHoleAreaSqMeters
  );
  if (strict) {
    return {
      ...strict,
      droppedMalformedHoles: 0,
    };
  }
  if (rawHoles.length === 0) {
    return null;
  }

  // Fallback for valid outer rings paired with at least one malformed/overlapping OSM source inner ring
  const outerRes = simplifyBuildingRingSafelyUtm(rawOuter, toleranceMeters, minNetAreaSqMeters);
  if (!outerRes) return null;

  const simpOuter = outerRes.ring;
  const outerArea = computePolygonAreaSqMeters(simpOuter);
  const keptHoles: [number, number][][] = [];
  let keptHoleArea = 0;
  let droppedMalformedHoles = 0;
  let fallbackUsed = outerRes.fallbackUsed;

  const hCandidates =
    outerRes.appliedToleranceMeters > 0
      ? [
          outerRes.appliedToleranceMeters,
          outerRes.appliedToleranceMeters * 0.5,
          outerRes.appliedToleranceMeters * 0.25,
          0,
        ]
      : [0];

  for (const h of rawHoles) {
    const ho = stripClosedRingDuplicates(h, 1e-7);
    if (ho.length < 3) {
      droppedMalformedHoles += 1;
      continue;
    }
    const cleanedHole: [number, number][] = [...ho, [ho[0][0], ho[0][1]]];
    let chosen: [number, number][] | null = null;
    for (const hTol of hCandidates) {
      const sh = simplifyClosedRingUtm(cleanedHole, hTol);
      if (!sh) continue;
      const shArea = computePolygonAreaSqMeters(sh);
      if (shArea < minHoleAreaSqMeters) continue;
      if (doesRingSelfIntersectUtm(sh)) continue;
      if (!isRingEnclosedByOuterUtm(sh, simpOuter)) continue;
      let overlapsExisting = false;
      for (const existing of keptHoles) {
        if (doRingsOverlapOrIntersectUtm(sh, existing)) {
          overlapsExisting = true;
          break;
        }
      }
      if (overlapsExisting) continue;
      if (outerArea - (keptHoleArea + shArea) < minNetAreaSqMeters) continue;
      chosen = sh;
      keptHoleArea += shArea;
      if (hTol < toleranceMeters) fallbackUsed = true;
      break;
    }
    if (chosen) {
      keptHoles.push(chosen);
    } else {
      droppedMalformedHoles += 1;
    }
  }

  const finalCheck = validateBuildingPolygonTopologyUtm(simpOuter, keptHoles, minNetAreaSqMeters);
  if (!finalCheck.valid) return null;

  return {
    outer: simpOuter,
    holes: keptHoles,
    appliedToleranceMeters: outerRes.appliedToleranceMeters,
    fallbackUsed,
    droppedMalformedHoles,
  };
}

export interface SafeSimplifiedTransportLineResult {
  points: [number, number][];
  appliedToleranceMeters: number;
  fallbackUsed: boolean;
}

/**
 * Simplifies an open or closed linear transport polyline (roads, roundabouts, turning loops,
 * paths, tracks, railways) while preserving endpoints, shared OSM junction `pinnedIndices`,
 * and valid non-collapsed loop geometry.
 *
 * For closed loops (`points[0] === points[last]` with `>= 4` vertices, e.g. roundabouts or
 * cul-de-sac turning loops), pins the farthest antipodal vertex before Douglas-Peucker when
 * no interior vertex is already pinned so small loops never collapse to a degenerate 2-point segment.
 * Progressively falls back (`tol -> 0.5*tol -> 0.25*tol -> 0`) if simplification collapses
 * a valid line or closed loop.
 */
export function simplifyTransportLineSafelyUtm(
  points: readonly [number, number][],
  toleranceMeters: number,
  pinnedIndices?: ReadonlySet<number>
): SafeSimplifiedTransportLineResult | null {
  if (points.length < 2) return null;
  const rawLength = computePolylineLengthMeters(points);
  if (!Number.isFinite(rawLength) || rawLength <= 1e-4) {
    return null;
  }

  const isClosedLoop =
    points.length >= 4 &&
    Math.abs(points[0][0] - points[points.length - 1][0]) <= 1e-6 &&
    Math.abs(points[0][1] - points[points.length - 1][1]) <= 1e-6;

  let effectivePinned = pinnedIndices;
  if (isClosedLoop) {
    let hasInteriorPin = false;
    if (pinnedIndices) {
      for (const idx of pinnedIndices) {
        if (idx > 0 && idx < points.length - 1) {
          hasInteriorPin = true;
          break;
        }
      }
    }
    if (!hasInteriorPin) {
      let farthestIdx = 1;
      let farthestDistSq = -1;
      const [sx, sy] = points[0];
      for (let i = 1; i < points.length - 1; i++) {
        const dx = points[i][0] - sx;
        const dy = points[i][1] - sy;
        const dSq = dx * dx + dy * dy;
        if (dSq > farthestDistSq) {
          farthestDistSq = dSq;
          farthestIdx = i;
        }
      }
      const nextPinned = new Set<number>(pinnedIndices ? Array.from(pinnedIndices) : []);
      nextPinned.add(farthestIdx);
      effectivePinned = nextPinned;
    }
  }

  const minVertices = isClosedLoop ? 4 : 2;
  const minAcceptedLen = Math.min(rawLength * 0.5, 0.05);
  const candidates =
    toleranceMeters > 0
      ? [toleranceMeters, toleranceMeters * 0.5, toleranceMeters * 0.25, 0]
      : [0];

  for (const tol of candidates) {
    const simp = simplifyPolylineUtm(points, tol, effectivePinned);
    if (simp.length < minVertices) continue;
    const simpLen = computePolylineLengthMeters(simp);
    if (simpLen <= minAcceptedLen) continue;
    if (isClosedLoop) {
      const first = simp[0];
      const last = simp[simp.length - 1];
      if (Math.abs(first[0] - last[0]) > 1e-6 || Math.abs(first[1] - last[1]) > 1e-6) {
        continue;
      }
    }
    return {
      points: simp,
      appliedToleranceMeters: tol,
      fallbackUsed: tol < toleranceMeters,
    };
  }

  return {
    points: points.map((p): [number, number] => [p[0], p[1]]),
    appliedToleranceMeters: 0,
    fallbackUsed: toleranceMeters > 0,
  };
}


