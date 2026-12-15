import type {
  InfrastructurePlacementClassification,
  LinearWaterwayFeature,
  RawGeoJsonProperties,
  WaterBodyFeature,
} from '../types/MapFeature';
import { classifyInfrastructurePlacement } from './InfrastructurePlacementClassifier';
import { resolveSurfaceVisibility } from './SurfaceVisibilityPolicy';

/**
 * Authoritative Local 3D land, ground-cover, functional-area, and surface-hydrology
 * semantics (TKT-052). Shared across FeatureCatalogue, LocalGeoJsonProvider,
 * PlanarLayerValidator, GeometryBuilder, ThemeMaterialRegistry, and LocalLandWaterAudit.
 */

export type LandWaterExclusionReason =
  | 'non_physical_lifecycle'
  | 'non_surface_parking'
  | 'buried_waterway'
  | 'indoor_area';

export type CanonicalPhysicalSurface =
  | 'asphalt'
  | 'concrete'
  | 'paving_stones'
  | 'gravel'
  | 'sand'
  | 'dirt'
  | 'clay'
  | 'grass'
  | 'artificial_turf'
  | 'wood'
  | 'rock';

export type SurfaceSemanticRole =
  | 'physical_ground_cover'
  | 'functional_area'
  | 'paved_civic';

export type WaterwayWidthSource = 'explicit_width' | 'estimated_width' | 'default';

export const CANONICAL_PHYSICAL_SURFACES: readonly CanonicalPhysicalSurface[] = [
  'asphalt',
  'concrete',
  'paving_stones',
  'gravel',
  'sand',
  'dirt',
  'clay',
  'grass',
  'artificial_turf',
  'wood',
  'rock',
] as const;

export const NON_PHYSICAL_LAND_WATER_LIFECYCLE = new Set<string>([
  'no',
  'proposed',
  'planned',
  'abandoned',
  'disused',
  'demolished',
  'razed',
  'removed',
  'destroyed',
]);

export const NON_SURFACE_PARKING_VALUES = new Set<string>([
  'underground',
  'multi-storey',
  'rooftop',
  'carports',
  'sheds',
  'garage_boxes',
]);

export const WATERWAY_DEFAULT_WIDTHS_METERS: Readonly<Record<string, number>> = {
  river: 18.0,
  fairway: 16.0,
  canal: 12.0,
  stream: 5.0,
  tidal_channel: 3.5,
  brook: 2.5,
  drain: 2.5,
  ditch: 2.0,
  fish_pass: 2.0,
  wadi: 3.0,
  weir: 4.0,
  dam: 4.0,
  lock_gate: 4.0,
};

const PAVED_PHYSICAL_SURFACE_SET = new Set<CanonicalPhysicalSurface>([
  'asphalt',
  'concrete',
  'paving_stones',
]);

const SURFACE_SYNONYM_MAP: Readonly<Record<string, CanonicalPhysicalSurface>> = {
  asphalt: 'asphalt',
  paved: 'asphalt',
  tarmac: 'asphalt',
  bitumen: 'asphalt',
  chipseal: 'asphalt',
  concrete: 'concrete',
  'concrete:plates': 'concrete',
  'concrete:lanes': 'concrete',
  cement: 'concrete',
  paving_stones: 'paving_stones',
  'paving_stones:30': 'paving_stones',
  'paving_stones:50': 'paving_stones',
  sett: 'paving_stones',
  unhewn_cobblestone: 'paving_stones',
  cobblestone: 'paving_stones',
  bricks: 'paving_stones',
  brick: 'paving_stones',
  flagstone: 'paving_stones',
  stone: 'paving_stones',
  interlocking_paver: 'paving_stones',
  gravel: 'gravel',
  fine_gravel: 'gravel',
  compacted: 'gravel',
  pebblestone: 'gravel',
  crushed_stone: 'gravel',
  shells: 'gravel',
  shell: 'gravel',
  unpaved: 'gravel',
  sand: 'sand',
  beach: 'sand',
  dune: 'sand',
  dirt: 'dirt',
  earth: 'dirt',
  ground: 'dirt',
  soil: 'dirt',
  mud: 'dirt',
  ash: 'dirt',
  clay: 'clay',
  tartan: 'clay',
  red_clay: 'clay',
  grass: 'grass',
  lawn: 'grass',
  meadow: 'grass',
  turf: 'grass',
  grass_paver: 'grass',
  moss: 'grass',
  artificial_turf: 'artificial_turf',
  astroturf: 'artificial_turf',
  acrylic: 'artificial_turf',
  rubber: 'artificial_turf',
  decoturf: 'artificial_turf',
  carpet: 'artificial_turf',
  synthetic: 'artificial_turf',
  wood: 'wood',
  woodchips: 'wood',
  bark: 'wood',
  mulch: 'wood',
  timber: 'wood',
  decking: 'wood',
  rock: 'rock',
  bare_rock: 'rock',
  slate: 'rock',
  shingle: 'rock',
  scree: 'rock',
};

function normTag(raw: unknown): string {
  if (raw === undefined || raw === null) return '';
  return String(raw).trim().toLowerCase();
}

function isTruthyOsmTag(raw: unknown): boolean {
  const v = normTag(raw);
  return v !== '' && v !== 'no' && v !== 'false' && v !== '0';
}

/**
 * Resolves an explicit OSM `surface=*` tag to a bounded canonical physical surface class.
 * Compound semicolon-delimited values (e.g. `asphalt;paving_stones`) evaluate the primary token first.
 */
export function resolvePhysicalSurface(
  props: RawGeoJsonProperties | Record<string, unknown> | undefined
): CanonicalPhysicalSurface | undefined {
  if (!props) return undefined;
  const raw = normTag(props.surface);
  if (!raw || raw === 'unknown') return undefined;
  const tokens = raw.split(/[;,/]/).map((t) => t.trim()).filter(Boolean);
  for (const token of tokens) {
    const mapped = SURFACE_SYNONYM_MAP[token];
    if (mapped) return mapped;
  }
  return undefined;
}

export function isPavedPhysicalSurface(
  surface: CanonicalPhysicalSurface | string | undefined
): boolean {
  if (!surface) return false;
  return PAVED_PHYSICAL_SURFACE_SET.has(surface as CanonicalPhysicalSurface);
}

/**
 * Returns the visual material bucket key for a landuse or park polygon.
 * Explicit `surface=*` overrides default material appearance while preserving the feature's
 * functional `subtype`, `primaryTag`, and `osmTags` for picking and inspection.
 * `parking_space` decals always retain their decal bucket key.
 */
export function getVisualSurfaceBucketKey(
  subtype: string,
  physicalSurface?: string
): string {
  if (subtype === 'parking_space') return 'parking_space';
  if (physicalSurface && SURFACE_SYNONYM_MAP[physicalSurface]) {
    return `surface_${SURFACE_SYNONYM_MAP[physicalSurface]}`;
  }
  return subtype;
}

/**
 * Determines whether a water feature is intermittent or seasonal based on mapped OSM tags.
 */
export function resolveIntermittentWater(
  props: RawGeoJsonProperties | Record<string, unknown> | undefined
): { intermittent: boolean; seasonal: boolean } {
  if (!props) return { intermittent: false, seasonal: false };
  const seasonal = isTruthyOsmTag(props.seasonal);
  const intermittent =
    isTruthyOsmTag(props.intermittent) ||
    seasonal ||
    normTag(props.waterway) === 'wadi' ||
    normTag(props.water) === 'intermittent';
  return { intermittent, seasonal };
}

/**
 * Parses an explicit OSM waterway `width` or `est_width` value with unit support
 * (`m`, `cm`, `mm`, `ft`, `'`, `yd`, `km`) and falls back to documented waterway-class defaults.
 */
export function parseWaterwayWidthMeters(
  props: RawGeoJsonProperties | Record<string, unknown> | undefined,
  waterwaySubtype: string
): { width: number; source: WaterwayWidthSource } {
  const defaultWidth = WATERWAY_DEFAULT_WIDTHS_METERS[waterwaySubtype] ?? 4.0;
  if (!props) return { width: defaultWidth, source: 'default' };

  const parseSingleDimension = (raw: unknown): number | null => {
    if (typeof raw === 'number') {
      return Number.isFinite(raw) && raw > 0 && raw <= 500 ? raw : null;
    }
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim().toLowerCase().replace(',', '.');
    if (!trimmed) return null;
    const match = trimmed.match(/^(-?\d+(?:\.\d+)?)\s*(m|meter|meters|metre|metres|cm|mm|ft|feet|foot|'|yd|yard|yards|km)?$/);
    if (!match) return null;
    const value = Number(match[1]);
    if (!Number.isFinite(value) || value <= 0) return null;
    const unit = match[2] ?? 'm';
    let meters = value;
    if (unit === 'cm') meters = value * 0.01;
    else if (unit === 'mm') meters = value * 0.001;
    else if (unit === 'ft' || unit === 'feet' || unit === 'foot' || unit === "'") meters = value * 0.3048;
    else if (unit === 'yd' || unit === 'yard' || unit === 'yards') meters = value * 0.9144;
    else if (unit === 'km') meters = value * 1000;
    if (!Number.isFinite(meters) || meters <= 0 || meters > 500) return null;
    return Number(Math.max(0.5, Math.min(250, meters)).toFixed(3));
  };

  const explicit = parseSingleDimension(props.width);
  if (explicit !== null) return { width: explicit, source: 'explicit_width' };

  const estimated = parseSingleDimension(props.est_width);
  if (estimated !== null) return { width: estimated, source: 'estimated_width' };

  return { width: defaultWidth, source: 'default' };
}

/**
 * Determines whether a waterway or water feature is buried, subterranean, culverted, or covered,
 * and therefore must NOT render as exposed surface water.
 *
 * Critically, a bare negative `layer` (e.g. `waterway=stream` + `layer=-1` under a road bridge)
 * is NOT sufficient evidence that water is buried; open-air negative-layer waterways remain exposed.
 */
export function isBuriedOrNonSurfaceWaterway(
  props?: RawGeoJsonProperties | Record<string, unknown>,
  placement?: InfrastructurePlacementClassification
): boolean {
  if (placement?.isSubterraneanTunnel || placement?.placement === 'underground_tunnel') {
    return true;
  }
  if (!props) return false;

  const waterway = normTag(props.waterway);
  const tunnel = normTag(props.tunnel);
  const culvert = normTag(props.culvert);
  const manMade = normTag(props.man_made);
  const location = normTag(props.location);
  const covered = normTag(props.covered);
  const indoor = normTag(props.indoor);

  if (
    waterway === 'culvert' ||
    manMade === 'culvert' ||
    isTruthyOsmTag(culvert) ||
    tunnel === 'culvert' ||
    tunnel === 'yes' ||
    tunnel === 'flooded' ||
    tunnel === 'building_passage' ||
    location === 'underground' ||
    location === 'indoor' ||
    indoor === 'yes' ||
    (covered !== '' && covered !== 'no' && covered !== 'false' && covered !== '0')
  ) {
    return true;
  }

  return false;
}

/**
 * Unified surface-exposure predicate for parsed `LinearWaterwayFeature` objects used by both
 * `PlanarLayerValidator` (ground-cover carving) and `GeometryBuilder` (mesh synthesis).
 */
export function isSurfaceExposedLinearWaterway(ww: LinearWaterwayFeature): boolean {
  if (ww.isTunnel) return false;
  if (isBuriedOrNonSurfaceWaterway(ww.osmTags, ww.placementClassification)) return false;
  if (resolveSurfaceVisibility(ww) !== 'surface') return false;
  return true;
}

/**
 * Unified surface-exposure predicate for parsed `WaterBodyFeature` objects used by both
 * `PlanarLayerValidator` (ground-cover carving) and `GeometryBuilder` (mesh synthesis).
 */
export function isSurfaceExposedWaterBody(wb: WaterBodyFeature): boolean {
  if (isBuriedOrNonSurfaceWaterway(wb.osmTags, wb.placementClassification)) return false;
  if (resolveSurfaceVisibility(wb) !== 'surface') return false;
  return true;
}

/**
 * Checks whether a raw GeoJSON feature's land/parking/water tags trigger an intentional
 * Local 3D exclusion (non-physical lifecycle, non-surface parking, or indoor-only area).
 */
export function resolveLandWaterExclusion(
  props: RawGeoJsonProperties,
  geomType: string
): { excluded: true; reason: LandWaterExclusionReason; primaryTag: string } | { excluded: false } {
  const isPolygon = geomType === 'Polygon' || geomType === 'MultiPolygon';
  const landuse = normTag(props.landuse);
  const natural = normTag(props.natural);
  const leisure = normTag(props.leisure);
  const amenity = normTag(props.amenity);
  const waterway = normTag(props.waterway);
  const water = normTag(props.water);
  const parking = normTag(props.parking);
  const location = normTag(props.location);
  const indoor = normTag(props.indoor);

  if (waterway && (NON_PHYSICAL_LAND_WATER_LIFECYCLE.has(waterway) || waterway === 'drystream')) {
    return {
      excluded: true,
      reason: 'non_physical_lifecycle',
      primaryTag: `waterway=${waterway}`,
    };
  }

  if (isPolygon) {
    if (water && NON_PHYSICAL_LAND_WATER_LIFECYCLE.has(water)) {
      return { excluded: true, reason: 'non_physical_lifecycle', primaryTag: `water=${water}` };
    }
    if (natural && NON_PHYSICAL_LAND_WATER_LIFECYCLE.has(natural)) {
      return { excluded: true, reason: 'non_physical_lifecycle', primaryTag: `natural=${natural}` };
    }
    if (landuse && NON_PHYSICAL_LAND_WATER_LIFECYCLE.has(landuse)) {
      return { excluded: true, reason: 'non_physical_lifecycle', primaryTag: `landuse=${landuse}` };
    }
    if (leisure && NON_PHYSICAL_LAND_WATER_LIFECYCLE.has(leisure)) {
      return { excluded: true, reason: 'non_physical_lifecycle', primaryTag: `leisure=${leisure}` };
    }

    // Non-surface parking structures & subterranean parking areas
    if (amenity === 'parking' || amenity === 'parking_space') {
      if (
        NON_SURFACE_PARKING_VALUES.has(parking) ||
        location === 'underground' ||
        location === 'rooftop' ||
        indoor === 'yes'
      ) {
        return {
          excluded: true,
          reason: 'non_surface_parking',
          primaryTag: parking
            ? `amenity=${amenity};parking=${parking}`
            : `amenity=${amenity};${location ? `location=${location}` : 'indoor=yes'}`,
        };
      }
    }

    // Indoor-only leisure/water polygons (e.g. indoor swimming pool or indoor pitch)
    if (
      (leisure === 'swimming_pool' ||
        leisure === 'pitch' ||
        leisure === 'playground' ||
        leisure === 'track' ||
        leisure === 'sports_centre' ||
        natural === 'water') &&
      (indoor === 'yes' || location === 'underground')
    ) {
      return {
        excluded: true,
        reason: 'indoor_area',
        primaryTag: leisure ? `leisure=${leisure};indoor=yes` : `natural=${natural};indoor=yes`,
      };
    }
  }

  if (!landuse && !natural && !leisure && !waterway && !water && !amenity) {
    for (const prefix of NON_PHYSICAL_LAND_WATER_LIFECYCLE) {
      for (const domainKey of ['landuse', 'natural', 'leisure', 'waterway', 'water'] as const) {
        const prefixed = `${prefix}:${domainKey}`;
        if (props[prefixed]) {
          return {
            excluded: true,
            reason: 'non_physical_lifecycle',
            primaryTag: `${prefixed}=${String(props[prefixed])}`,
          };
        }
      }
    }
  }

  return { excluded: false };
}

/**
 * Classifies whether a land/park subtype represents a broad functional container
 * (whose boundary describes purpose rather than physical ground cover), a paved civic lot,
 * or an explicit physical ground-cover surface.
 */
export function resolveSurfaceSemanticRole(
  category: 'landuse' | 'park',
  subtype: string,
  physicalSurface?: string
): SurfaceSemanticRole {
  if (physicalSurface) {
    return isPavedPhysicalSurface(physicalSurface) ? 'paved_civic' : 'physical_ground_cover';
  }
  if (
    subtype === 'parking' ||
    subtype === 'parking_space' ||
    subtype === 'plaza' ||
    subtype === 'square' ||
    subtype === 'civic_square' ||
    subtype === 'marketplace' ||
    subtype === 'aeroway' ||
    subtype === 'railway_platform'
  ) {
    return 'paved_civic';
  }
  if (category === 'park') {
    if (
      subtype === 'park' ||
      subtype === 'nature_reserve' ||
      subtype === 'protected_area' ||
      subtype === 'national_park' ||
      subtype === 'common' ||
      subtype === 'dog_park' ||
      subtype === 'recreation_ground' ||
      subtype === 'golf_course' ||
      subtype === 'sports_centre' ||
      subtype === 'stadium' ||
      subtype === 'water_park' ||
      subtype === 'horse_riding' ||
      subtype === 'resort'
    ) {
      return 'functional_area';
    }
    return 'physical_ground_cover';
  }
  return 'functional_area';
}

/**
 * Helper to derive a waterway's `InfrastructurePlacementClassification` using consistent domain semantics.
 */
export function classifyWaterwayPlacement(
  props: RawGeoJsonProperties
): InfrastructurePlacementClassification {
  return classifyInfrastructurePlacement(props, { featureDomain: 'waterway' });
}
