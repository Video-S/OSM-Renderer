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
export const RVMAP_SCHEMA_VERSION = '1.2.0';
export const RVMAP_BUILDER_VERSION = '1.2.0-tkt043';

/** Decimeter quantization factor (10 units per meter -> <= 0.1 m quantization error). */
export const RVMAP_COORDINATE_SCALE = 10;

/**
 * Aligned spatial chunk size (meters) for dense close-zoom layers (`buildings_detail`).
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

/** Documented maximum round-trip tolerance (meters) for quantized regional vector anchors. */
export const RVMAP_QUANTIZED_ANCHOR_TOLERANCE_METERS = 0.15;

/** Documented maximum round-trip tolerance (meters) for continuous cursor/destination UTM <-> WGS84 <-> local transforms. */
export const RVMAP_DESTINATION_ROUNDTRIP_TOLERANCE_METERS = 0.01;

export type RegionalVectorLayerId =
  | 'extract_boundary'
  | 'land_water_overview'
  | 'transport_primary'
  | 'settlements_major'
  | 'transport_secondary'
  | 'settlements_minor'
  | 'buildings_major'
  | 'buildings_detail';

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
    label: 'Land & Water',
    tier: 'overview',
    deliveryMode: 'monolithic',
    chunkSizeMeters: null,
    maxResolutionMetersPerPx: null,
    minResolutionMetersPerPx: null,
    simplifyToleranceMeters: 22,
    minAreaSqMeters: 25_000,
    minLengthMeters: 0,
  },
  {
    id: 'transport_primary',
    label: 'Primary Roads & Rail',
    tier: 'overview',
    deliveryMode: 'monolithic',
    chunkSizeMeters: null,
    maxResolutionMetersPerPx: null,
    minResolutionMetersPerPx: null,
    simplifyToleranceMeters: 14,
    minAreaSqMeters: 0,
    minLengthMeters: 40,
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
    simplifyToleranceMeters: 6,
    minAreaSqMeters: 0,
    minLengthMeters: 80,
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
    multipolygonHolesAndDisconnectedOuters: true,
    transportConnectedComponentContinuity: true,
    pinnedJunctionVertices: true,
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
  schemaVersion: typeof RVMAP_SCHEMA_VERSION;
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
  schemaVersion: typeof RVMAP_SCHEMA_VERSION;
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

/** Compact tuple describing an available chunk in the manifest: `[cx, cy, featureCount, compressedBytes]`. */
export type RegionalVectorChunkIndexTuple = [number, number, number, number];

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
  /** Non-empty spatial chunks available for streaming (`[cx, cy, featureCount, compressedBytes]`). */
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
    payload.schemaVersion !== RVMAP_SCHEMA_VERSION ||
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
  if (meta.schemaVersion !== RVMAP_SCHEMA_VERSION) {
    errors.push(
      `Unsupported schemaVersion "${String(meta.schemaVersion)}" (expected "${RVMAP_SCHEMA_VERSION}").`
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
