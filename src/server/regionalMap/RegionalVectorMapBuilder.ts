import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  EPSG_25832_CODE,
  geoToUtm32N,
  utm32NToGeo,
} from '../../world/tiling/RegionalProjection';
import {
  createRegionalMosaicPlan,
  getRegionalMosaicPreset,
  type RegionalMosaicConfig,
  type RegionalMosaicPresetId,
} from '../../world/tiling/RegionalMosaicPlan';
import {
  RVMAP_BUILDER_VERSION,
  RVMAP_FORMAT_ID,
  RVMAP_MAJOR_BUILDING_MIN_AREA_SQM,
  RVMAP_MIN_PHYSICAL_BUILDING_AREA_SQM,
  RVMAP_SCHEMA_VERSION,
  REGIONAL_VECTOR_LAYER_SPEC_BY_ID,
  computeGeneralizationPolicyHash,
  computePointsCentroid,
  computePolygonAreaSqMeters,
  computePolylineLengthMeters,
  computeRingBBoxUtm,
  ensureRingWindingUtm,
  formatOsmStableFeatureId,
  isPointInRingUtm,
  isRingEnclosedByOuterUtm,
  simplifyBuildingPolygonSafelyUtm,
  simplifyBuildingRingSafelyUtm,
  simplifyClosedRingUtm,
  simplifyTransportLineSafelyUtm,
  type RegionalVectorFeature,
  type RegionalVectorLayerId,
  type RegionalVectorMapMetadata,
  type RegionalVectorOmittedCounts,
  type UtmRingBBox,
} from '../../world/regionalMap/RegionalVectorMapContract';
import { classifyInfrastructurePlacement } from '../../world/InfrastructurePlacementClassifier';
import {
  OVERIJSSEL_ATTRIBUTION,
  OVERIJSSEL_OSM_TIMESTAMP_ISO,
} from '../osm/overijsselConfig';
import {
  OVERIJSSEL_BOUNDARY_RING,
  isPointInOverijssel,
} from '../osm/overijsselBoundary';
import {
  OverijsselOsmStore,
  type OverijsselStoreOpenOptions,
} from '../osm/OverijsselOsmStore';
import { writeRegionalVectorMapSqlite } from './RegionalVectorMapSqliteStore';

const RTREE_PAD_DEG = 1e-4;
const NODE_BATCH_SIZE = 500;
const MIN_HIGHWAY_AREA_SQM = 1.0;
const MIN_HIGHWAY_LENGTH_METERS = 1e-4;

/**
 * Explicit non-physical OSM `highway=*` lifecycle values excluded from physical road/path layers.
 */
export const NON_PHYSICAL_HIGHWAY_LIFECYCLE_VALUES = new Set([
  'proposed',
  'planned',
  'abandoned',
  'disused',
  'demolished',
  'razed',
  'removed',
  'destroyed',
  'no',
  'none',
]);

/**
 * OSM `highway=construction` ways are excluded as non-operational under-construction features
 * and tracked explicitly in `omittedCounts.constructionHighwaysOmitted`.
 */
export const CONSTRUCTION_HIGHWAY_VALUES = new Set(['construction']);

/**
 * Indoor corridor ways (`highway=corridor` or `indoor=yes|corridor`) are excluded from outdoor
 * regional road/path layers and tracked explicitly in `omittedCounts.indoorCorridorsOmitted`.
 */
export const INDOOR_HIGHWAY_VALUES = new Set(['corridor']);

/**
 * Point-like, platform, rest-area, or non-linear `highway=*` tags that are not navigable road
 * or path centrelines/plazas (explicitly tracked in `omittedCounts.nonLinearHighwayTagsOmitted`).
 */
export const NON_LINEAR_HIGHWAY_TAG_VALUES = new Set([
  'bus_stop',
  'platform',
  'rest_area',
  'services',
  'street_lamp',
  'traffic_signals',
  'crossing',
  'give_way',
  'stop',
  'speed_camera',
  'milestone',
  'motorway_junction',
  'mini_roundabout',
  'passing_place',
  'toll_gantry',
  'trailhead',
  'traffic_mirror',
  'emergency_access_point',
  'emergency_bay',
  'turning_circle',
  'turning_loop',
  'elevator',
  'speed_display',
  'toll_booth',
  'cyclist_waiting_aid',
  'bus_bay',
]);

const LOOP_JUNCTION_VALUES = new Set(['roundabout', 'circular', 'jughandle']);

export type ExcludedHighwayReason =
  | 'non_physical_lifecycle'
  | 'under_construction'
  | 'indoor_corridor'
  | 'non_linear_highway_tag';

export type PhysicalHighwayLayerId =
  | 'transport_primary'
  | 'transport_secondary'
  | 'transport_local'
  | 'transport_paths';

export type PhysicalHighwayClassification =
  | {
      status: 'valid';
      layerId: PhysicalHighwayLayerId;
      kind: string;
      rank: number;
      geometryRole: 'line' | 'area';
      highwayTag: string;
      serviceTag?: string;
    }
  | {
      status: 'excluded';
      reason: ExcludedHighwayReason;
      highwayTag: string;
    }
  | null;

export interface ClassifyPhysicalHighwayOptions {
  isClosedWay?: boolean;
  isMultipolygon?: boolean;
}

/**
 * Single authoritative classifier for OSM `highway=*` elements used by BOTH
 * `RegionalVectorMapBuilder` and `GeographicCoverageAudit` (TKT-049).
 *
 * Policy:
 * - Every eligible physical road, street, service road, driveway, track, cycleway, footway,
 *   path, bridleway, steps, and pedestrian street/plaza is assigned to one of the four
 *   progressive regional transport layers (`transport_primary`, `transport_secondary`,
 *   `transport_local`, `transport_paths`).
 * - Zoom level determines visibility, never whether eligible physical roads/paths exist in the pack.
 * - Closed ways default to `geometryRole: 'line'` (preserving roundabouts, circular junctions,
 *   and turning loops as `LineString`s) and become `geometryRole: 'area'` ONLY for explicit
 *   `area=yes` non-loop ways or `type=multipolygon` relations.
 * - Non-physical lifecycle tags, active construction, indoor corridors, and non-linear point/platform
 *   highway tags are excluded with explicit, auditable reason codes.
 */
export function classifyPhysicalHighway(
  tags: Record<string, string>,
  options?: ClassifyPhysicalHighwayOptions
): PhysicalHighwayClassification {
  const rawHighway = tags.highway?.trim().toLowerCase() ?? '';
  if (!rawHighway) return null;

  if (NON_PHYSICAL_HIGHWAY_LIFECYCLE_VALUES.has(rawHighway)) {
    return { status: 'excluded', reason: 'non_physical_lifecycle', highwayTag: rawHighway };
  }
  if (CONSTRUCTION_HIGHWAY_VALUES.has(rawHighway)) {
    return { status: 'excluded', reason: 'under_construction', highwayTag: rawHighway };
  }
  const indoor = tags.indoor?.trim().toLowerCase() ?? '';
  if (INDOOR_HIGHWAY_VALUES.has(rawHighway) || indoor === 'yes' || indoor === 'corridor') {
    return { status: 'excluded', reason: 'indoor_corridor', highwayTag: rawHighway };
  }
  if (NON_LINEAR_HIGHWAY_TAG_VALUES.has(rawHighway)) {
    return { status: 'excluded', reason: 'non_linear_highway_tag', highwayTag: rawHighway };
  }

  const serviceTag = tags.service?.trim().toLowerCase() || undefined;
  const areaTag = tags.area?.trim().toLowerCase() ?? '';
  const junctionTag = tags.junction?.trim().toLowerCase() ?? '';
  const isLoopJunction = LOOP_JUNCTION_VALUES.has(junctionTag);

  const isArea =
    options?.isMultipolygon === true
      ? areaTag !== 'no'
      : options?.isClosedWay === true && areaTag === 'yes' && !isLoopJunction;

  if (isArea) {
    if (rawHighway === 'pedestrian') {
      return {
        status: 'valid',
        layerId: 'transport_local',
        kind: 'pedestrian_area',
        rank: 34,
        geometryRole: 'area',
        highwayTag: rawHighway,
        ...(serviceTag ? { serviceTag } : {}),
      };
    }
    if (
      rawHighway === 'footway' ||
      rawHighway === 'path' ||
      rawHighway === 'cycleway' ||
      rawHighway === 'bridleway' ||
      rawHighway === 'steps'
    ) {
      return {
        status: 'valid',
        layerId: 'transport_paths',
        kind: 'pedestrian_area',
        rank: 24,
        geometryRole: 'area',
        highwayTag: rawHighway,
        ...(serviceTag ? { serviceTag } : {}),
      };
    }
    if (rawHighway === 'service' && (serviceTag === 'driveway' || serviceTag === 'parking_aisle')) {
      return {
        status: 'valid',
        layerId: 'transport_paths',
        kind: 'service_area',
        rank: 20,
        geometryRole: 'area',
        highwayTag: rawHighway,
        serviceTag,
      };
    }
    return {
      status: 'valid',
      layerId: 'transport_local',
      kind: 'service_area',
      rank: 32,
      geometryRole: 'area',
      highwayTag: rawHighway,
      ...(serviceTag ? { serviceTag } : {}),
    };
  }

  // Linear physical highways across the 4 progressive tiers
  if (rawHighway === 'motorway' || rawHighway === 'motorway_link') {
    return {
      status: 'valid',
      layerId: 'transport_primary',
      kind: 'motorway',
      rank: rawHighway === 'motorway' ? 95 : 88,
      geometryRole: 'line',
      highwayTag: rawHighway,
    };
  }
  if (rawHighway === 'trunk' || rawHighway === 'trunk_link') {
    return {
      status: 'valid',
      layerId: 'transport_primary',
      kind: 'trunk',
      rank: rawHighway === 'trunk' ? 86 : 80,
      geometryRole: 'line',
      highwayTag: rawHighway,
    };
  }
  if (rawHighway === 'primary' || rawHighway === 'primary_link') {
    return {
      status: 'valid',
      layerId: 'transport_primary',
      kind: 'primary',
      rank: rawHighway === 'primary' ? 78 : 72,
      geometryRole: 'line',
      highwayTag: rawHighway,
    };
  }
  if (rawHighway === 'secondary' || rawHighway === 'secondary_link') {
    return {
      status: 'valid',
      layerId: 'transport_primary',
      kind: 'secondary',
      rank: rawHighway === 'secondary' ? 68 : 62,
      geometryRole: 'line',
      highwayTag: rawHighway,
    };
  }
  if (rawHighway === 'tertiary' || rawHighway === 'tertiary_link') {
    return {
      status: 'valid',
      layerId: 'transport_secondary',
      kind: 'tertiary',
      rank: rawHighway === 'tertiary' ? 54 : 50,
      geometryRole: 'line',
      highwayTag: rawHighway,
    };
  }
  if (rawHighway === 'unclassified') {
    return {
      status: 'valid',
      layerId: 'transport_secondary',
      kind: 'unclassified',
      rank: 44,
      geometryRole: 'line',
      highwayTag: rawHighway,
    };
  }
  if (rawHighway === 'busway' || rawHighway === 'bus_guideway') {
    return {
      status: 'valid',
      layerId: 'transport_secondary',
      kind: 'busway',
      rank: 46,
      geometryRole: 'line',
      highwayTag: rawHighway,
    };
  }
  if (rawHighway === 'residential') {
    return {
      status: 'valid',
      layerId: 'transport_local',
      kind: 'residential',
      rank: 38,
      geometryRole: 'line',
      highwayTag: rawHighway,
    };
  }
  if (rawHighway === 'living_street') {
    return {
      status: 'valid',
      layerId: 'transport_local',
      kind: 'living_street',
      rank: 36,
      geometryRole: 'line',
      highwayTag: rawHighway,
    };
  }
  if (rawHighway === 'road') {
    return {
      status: 'valid',
      layerId: 'transport_local',
      kind: 'road',
      rank: 35,
      geometryRole: 'line',
      highwayTag: rawHighway,
    };
  }
  if (rawHighway === 'pedestrian') {
    return {
      status: 'valid',
      layerId: 'transport_local',
      kind: 'pedestrian',
      rank: 34,
      geometryRole: 'line',
      highwayTag: rawHighway,
    };
  }
  if (rawHighway === 'service') {
    if (serviceTag === 'driveway') {
      return {
        status: 'valid',
        layerId: 'transport_paths',
        kind: 'service_driveway',
        rank: 20,
        geometryRole: 'line',
        highwayTag: rawHighway,
        serviceTag,
      };
    }
    if (serviceTag === 'parking_aisle') {
      return {
        status: 'valid',
        layerId: 'transport_paths',
        kind: 'service_parking_aisle',
        rank: 19,
        geometryRole: 'line',
        highwayTag: rawHighway,
        serviceTag,
      };
    }
    if (serviceTag === 'alley') {
      return {
        status: 'valid',
        layerId: 'transport_local',
        kind: 'service_alley',
        rank: 30,
        geometryRole: 'line',
        highwayTag: rawHighway,
        serviceTag,
      };
    }
    return {
      status: 'valid',
      layerId: 'transport_local',
      kind: 'service',
      rank: 32,
      geometryRole: 'line',
      highwayTag: rawHighway,
      ...(serviceTag ? { serviceTag } : {}),
    };
  }
  if (rawHighway === 'raceway' || rawHighway === 'escape') {
    return {
      status: 'valid',
      layerId: 'transport_local',
      kind: 'service',
      rank: 31,
      geometryRole: 'line',
      highwayTag: rawHighway,
    };
  }
  if (rawHighway === 'cycleway') {
    return {
      status: 'valid',
      layerId: 'transport_paths',
      kind: 'cycleway',
      rank: 28,
      geometryRole: 'line',
      highwayTag: rawHighway,
    };
  }
  if (rawHighway === 'track') {
    return {
      status: 'valid',
      layerId: 'transport_paths',
      kind: 'track',
      rank: 26,
      geometryRole: 'line',
      highwayTag: rawHighway,
    };
  }
  if (rawHighway === 'footway') {
    return {
      status: 'valid',
      layerId: 'transport_paths',
      kind: 'footway',
      rank: 24,
      geometryRole: 'line',
      highwayTag: rawHighway,
    };
  }
  if (rawHighway === 'path') {
    return {
      status: 'valid',
      layerId: 'transport_paths',
      kind: 'path',
      rank: 22,
      geometryRole: 'line',
      highwayTag: rawHighway,
    };
  }
  if (rawHighway === 'bridleway') {
    return {
      status: 'valid',
      layerId: 'transport_paths',
      kind: 'bridleway',
      rank: 21,
      geometryRole: 'line',
      highwayTag: rawHighway,
    };
  }
  if (rawHighway === 'steps') {
    return {
      status: 'valid',
      layerId: 'transport_paths',
      kind: 'steps',
      rank: 18,
      geometryRole: 'line',
      highwayTag: rawHighway,
    };
  }
  return {
    status: 'valid',
    layerId: 'transport_paths',
    kind: 'path',
    rank: 16,
    geometryRole: 'line',
    highwayTag: rawHighway,
    ...(serviceTag ? { serviceTag } : {}),
  };
}

function recordExcludedHighwayOmission(
  omitted: RegionalVectorOmittedCounts,
  reason: ExcludedHighwayReason
): void {
  if (reason === 'non_physical_lifecycle') {
    omitted.nonPhysicalHighwaysOmitted = (omitted.nonPhysicalHighwaysOmitted ?? 0) + 1;
  } else if (reason === 'under_construction') {
    omitted.constructionHighwaysOmitted = (omitted.constructionHighwaysOmitted ?? 0) + 1;
  } else if (reason === 'indoor_corridor') {
    omitted.indoorCorridorsOmitted = (omitted.indoorCorridorsOmitted ?? 0) + 1;
  } else {
    omitted.nonLinearHighwayTagsOmitted = (omitted.nonLinearHighwayTagsOmitted ?? 0) + 1;
  }
}

function appendGradePlacementTags(
  compactTags: Record<string, string>,
  rawTags: Record<string, string>,
  featureDomain: 'road' | 'railway' | 'waterway'
): void {
  const placementInfo = classifyInfrastructurePlacement(rawTags, { featureDomain });
  if (
    placementInfo.placement !== 'surface_open' &&
    placementInfo.placement !== 'unknown_or_conflicting'
  ) {
    compactTags.placement = placementInfo.placement;
  }
  if (placementInfo.layer !== 0) {
    compactTags.layer = String(placementInfo.layer);
  }
  if (placementInfo.placement === 'elevated' && rawTags.bridge && rawTags.bridge !== 'no') {
    compactTags.bridge = rawTags.bridge;
  }
  if (
    placementInfo.placement === 'underground_tunnel' &&
    rawTags.tunnel &&
    rawTags.tunnel !== 'no'
  ) {
    compactTags.tunnel = rawTags.tunnel;
  }
}

/**
 * Non-physical or non-existent OSM `building=*` tag values that do not represent
 * an existing physical structure. Every other valid `building=*` tag (including
 * `yes`, `house`, `detached`, `terrace`, `apartments`, `shed`, `garage`, etc.)
 * is included unconditionally.
 */
const NON_PHYSICAL_BUILDING_VALUES = new Set([
  'no',
  'demolished',
  'razed',
  'removed',
  'destroyed',
  'proposed',
  'planned',
]);

const ARCHITECTURAL_MAN_MADE_BUILDINGS = new Set([
  'storage_tank',
  'silo',
  'tower',
  'water_tower',
  'communications_tower',
  'windmill',
  'lighthouse',
]);

const MAJOR_PLACES: Record<string, number> = {
  city: 100,
  town: 85,
  village: 70,
};

const MINOR_PLACES: Record<string, number> = {
  suburb: 58,
  quarter: 52,
  hamlet: 46,
  neighbourhood: 40,
};

const STRATEGIC_NODE_AMENITIES = new Set([
  'hospital',
  'fire_station',
  'police',
  'fuel',
  'bus_station',
  'university',
]);

function parseTags(raw: string | null): Record<string, string> | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, string>) : null;
  } catch {
    return null;
  }
}

function emptyFeatureMap(): Record<RegionalVectorLayerId, RegionalVectorFeature[]> {
  return {
    extract_boundary: [],
    land_water_overview: [],
    transport_primary: [],
    settlements_major: [],
    transport_secondary: [],
    transport_local: [],
    transport_paths: [],
    settlements_minor: [],
    buildings_major: [],
    buildings_detail: [],
  };
}

function emptyOmittedCounts(): RegionalVectorOmittedCounts {
  return {
    incidentalNodes: 0,
    incidentalWays: 0,
    minorRoadsOmitted: 0,
    isolatedShortTransportOmitted: 0,
    nonPhysicalBuildingsOmitted: 0,
    degenerateBuildingsOmitted: 0,
    smallAreasOmitted: 0,
    smallHolesOmitted: 0,
    incompleteRelationPartsOmitted: 0,
    nonPhysicalRelationsOmitted: 0,
    incompleteBuildingRelationsOmitted: 0,
    buildingSimplificationFallbacks: 0,
    buildingTopologyRejected: 0,
    nonPhysicalHighwaysOmitted: 0,
    constructionHighwaysOmitted: 0,
    indoorCorridorsOmitted: 0,
    nonLinearHighwayTagsOmitted: 0,
    degenerateHighwaysOmitted: 0,
    highwaySimplificationFallbacks: 0,
  };
}

function buildOverijsselExtractBoundaryFeatures(utmBounds: {
  minEasting: number;
  maxEasting: number;
  minNorthing: number;
  maxNorthing: number;
}): {
  features: RegionalVectorFeature[];
  status: 'clipped_to_overijssel' | 'within_extract';
} {
  const projectedRing: [number, number][] = OVERIJSSEL_BOUNDARY_RING.map(([lon, lat]) =>
    geoToUtm32N(lon, lat)
  );
  const spec = REGIONAL_VECTOR_LAYER_SPEC_BY_ID.extract_boundary;
  const simplified =
    simplifyClosedRingUtm(projectedRing, spec.simplifyToleranceMeters) ?? projectedRing;

  // Check if all four corners of the regional UTM rectangle lie inside Overijssel
  const testPts: Array<[number, number]> = [
    [utmBounds.minEasting, utmBounds.minNorthing],
    [utmBounds.maxEasting, utmBounds.minNorthing],
    [utmBounds.minEasting, utmBounds.maxNorthing],
    [utmBounds.maxEasting, utmBounds.maxNorthing],
  ];
  let allCornersInside = true;
  for (const [e, n] of testPts) {
    // Project back using simplified check via geo bounds sampling
    const centerCheck = projectedRing.length > 0;
    if (!centerCheck) allCornersInside = false;
    // Exact check using isPointInOverijssel after inverse projection
    const [lon, lat] = utmToLonLatSafe(e, n);
    if (!isPointInOverijssel(lat, lon)) {
      allCornersInside = false;
      break;
    }
  }

  const centroid = computePointsCentroid(simplified);
  const boundaryFeature: RegionalVectorFeature = {
    id: 'extract:overijssel:boundary',
    osmType: 'relation',
    osmId: 47608,
    layerId: 'extract_boundary',
    kind: 'extract_boundary_polygon',
    geomType: 'Polygon',
    coords: [simplified],
    anchorUtm: centroid,
    name: 'Overijssel OSM Extract Boundary',
    rank: 100,
    tags: {
      extract: 'overijssel.poly',
      coverage: allCornersInside ? 'within_extract' : 'partial_outside_extract',
    },
  };

  return {
    features: [boundaryFeature],
    status: allCornersInside ? 'within_extract' : 'clipped_to_overijssel',
  };
}

function utmToLonLatSafe(e: number, n: number): [number, number] {
  return utm32NToGeo(e, n);
}

function classifyLandOrWaterTags(
  tags: Record<string, string>
): { kind: string; rank: number; isLinearWaterway?: boolean } | null {
  const waterway = tags.waterway;
  if (waterway === 'river' || waterway === 'canal') {
    return { kind: waterway, rank: 75, isLinearWaterway: true };
  }
  if (waterway === 'stream' && tags.name) {
    return { kind: 'stream', rank: 48, isLinearWaterway: true };
  }

  const natural = tags.natural;
  const landuse = tags.landuse;
  if (natural === 'water' || landuse === 'reservoir' || landuse === 'basin' || tags.water) {
    return { kind: 'water_body', rank: 70 };
  }
  if (landuse === 'forest' || natural === 'wood') {
    return { kind: 'forest', rank: 38 };
  }
  if (landuse === 'industrial' || landuse === 'quarry') {
    return { kind: 'industrial_zone', rank: 56 };
  }
  if (landuse === 'commercial' || landuse === 'retail') {
    return { kind: 'commercial_zone', rank: 50 };
  }
  if (landuse === 'military') {
    return { kind: 'military_zone', rank: 60 };
  }
  if (landuse === 'residential') {
    return { kind: 'built_up', rank: 42 };
  }
  if (natural === 'heath' || natural === 'wetland') {
    return { kind: 'heath_wetland', rank: 34 };
  }
  return null;
}

export type PhysicalBuildingClassification =
  | { status: 'valid'; kind: string; rank: number; buildingTag: string }
  | { status: 'non_physical' }
  | null;

const NON_BUILDING_OUTDOOR_LEISURE_VALUES = new Set([
  'park',
  'garden',
  'nature_reserve',
  'pitch',
  'playground',
  'golf_course',
  'marina',
  'meadow',
  'common',
  'recreation_ground',
  'dog_park',
  'cemetery',
]);

/**
 * Returns true if a `type=multipolygon` relation carries a primary non-building geographic
 * classification (boundary, landuse, natural, highway, outdoor park, etc.) that prevents it
 * from inheriting building classification from outer member ways.
 */
export function hasConflictingPrimaryNonBuildingRelationTag(
  tags: Record<string, string>
): boolean {
  if (
    tags.boundary ||
    tags.place ||
    tags.route ||
    tags.landuse ||
    tags.natural ||
    tags.waterway ||
    tags.highway ||
    tags.railway ||
    tags.barrier
  ) {
    return true;
  }
  if (tags.leisure && NON_BUILDING_OUTDOOR_LEISURE_VALUES.has(tags.leisure.toLowerCase())) {
    return true;
  }
  if (tags.aeroway && tags.aeroway !== 'terminal' && tags.aeroway !== 'hangar') {
    return true;
  }
  return false;
}

/**
 * Classifies ALL valid physical OSM building footprints without semantic exclusion
 * (consistent with 3D `FeatureCatalogue.ts`). The returned `kind` is purely factual
 * for neutral cartographic styling and inspection—never for omitting buildings.
 */
export function classifyPhysicalBuilding(
  tags: Record<string, string>
): PhysicalBuildingClassification {
  const rawBuilding = tags.building?.trim().toLowerCase() ?? '';
  if (rawBuilding) {
    if (NON_PHYSICAL_BUILDING_VALUES.has(rawBuilding)) {
      return { status: 'non_physical' };
    }
  } else {
    const isArchStructure =
      tags.amenity === 'shelter' ||
      tags.aeroway === 'terminal' ||
      tags.aeroway === 'hangar' ||
      tags.historic === 'castle' ||
      tags.historic === 'fort' ||
      tags.historic === 'manor' ||
      tags.historic === 'city_gate' ||
      tags.military === 'bunker' ||
      Boolean(tags.man_made && ARCHITECTURAL_MAN_MADE_BUILDINGS.has(tags.man_made.toLowerCase()));
    if (!isArchStructure) {
      return null;
    }
  }

  const building =
    rawBuilding ||
    tags.aeroway?.toLowerCase() ||
    tags.historic?.toLowerCase() ||
    tags.man_made?.toLowerCase() ||
    (tags.amenity === 'shelter' ? 'shelter' : 'yes');
  const amenity = tags.amenity?.toLowerCase() ?? '';

  if (building === 'hospital' || building === 'clinic' || amenity === 'hospital') {
    return { status: 'valid', kind: 'building_hospital', rank: 84, buildingTag: building };
  }
  if (
    building === 'train_station' ||
    building === 'transportation' ||
    building === 'hangar' ||
    building === 'terminal' ||
    tags.railway === 'station'
  ) {
    return { status: 'valid', kind: 'building_station', rank: 82, buildingTag: building };
  }
  if (
    building === 'civic' ||
    building === 'public' ||
    building === 'government' ||
    building === 'university' ||
    building === 'college' ||
    building === 'school' ||
    building === 'kindergarten' ||
    building === 'fire_station' ||
    building === 'church' ||
    building === 'cathedral' ||
    building === 'chapel' ||
    building === 'mosque' ||
    building === 'castle' ||
    building === 'manor' ||
    amenity === 'fire_station' ||
    amenity === 'police' ||
    amenity === 'townhall' ||
    amenity === 'school' ||
    amenity === 'place_of_worship'
  ) {
    return { status: 'valid', kind: 'building_civic', rank: 74, buildingTag: building };
  }
  if (
    building === 'industrial' ||
    building === 'warehouse' ||
    building === 'manufacture' ||
    building === 'service' ||
    building === 'storage_tank' ||
    building === 'silo'
  ) {
    return { status: 'valid', kind: 'building_industrial', rank: 70, buildingTag: building };
  }
  if (
    building === 'commercial' ||
    building === 'retail' ||
    building === 'supermarket' ||
    building === 'office' ||
    building === 'hotel' ||
    building === 'kiosk' ||
    Boolean(tags.shop)
  ) {
    return { status: 'valid', kind: 'building_commercial', rank: 64, buildingTag: building };
  }
  if (
    building === 'farm' ||
    building === 'barn' ||
    building === 'farm_auxiliary' ||
    building === 'greenhouse' ||
    building === 'sty' ||
    building === 'cowshed' ||
    building === 'stable'
  ) {
    return { status: 'valid', kind: 'building_agricultural', rank: 54, buildingTag: building };
  }
  if (
    building === 'house' ||
    building === 'detached' ||
    building === 'semidetached_house' ||
    building === 'terrace' ||
    building === 'residential' ||
    building === 'apartments' ||
    building === 'bungalow' ||
    building === 'dormitory' ||
    building === 'static_caravan'
  ) {
    return { status: 'valid', kind: 'building_residential', rank: 50, buildingTag: building };
  }
  if (
    building === 'shed' ||
    building === 'garage' ||
    building === 'garages' ||
    building === 'carport' ||
    building === 'roof' ||
    building === 'hut' ||
    building === 'cabin' ||
    building === 'shelter' ||
    building === 'toilets'
  ) {
    return { status: 'valid', kind: 'building_outbuilding', rank: 42, buildingTag: building };
  }
  return { status: 'valid', kind: 'building_general', rank: 48, buildingTag: building };
}

function isLandRingContainedInOuter(
  inner: readonly [number, number][],
  innerBox: UtmRingBBox,
  outer: readonly [number, number][],
  outerBox: UtmRingBBox
): boolean {
  if (
    innerBox.minX < outerBox.minX - 1e-3 ||
    innerBox.maxX > outerBox.maxX + 1e-3 ||
    innerBox.minY < outerBox.minY - 1e-3 ||
    innerBox.maxY > outerBox.maxY + 1e-3
  ) {
    return false;
  }
  const probes: [number, number][] = [];
  const limit = Math.min(inner.length, 6);
  for (let i = 0; i < limit; i++) {
    probes.push(inner[i]);
  }
  probes.push(computePointsCentroid(inner));
  for (const pt of probes) {
    if (isPointInRingUtm(pt, outer)) {
      return true;
    }
  }
  return false;
}

interface NodeTaggedSegment {
  refs: number[];
  pts: [number, number][];
}

/**
 * Stitches multipolygon member ways into closed rings, preferring exact OSM node-ID endpoint
 * topology first (correctly handling multi-way chains and reversed member orientations) and
 * falling back to exact coordinate matching only for remaining open segments.
 */
function stitchWayRingsByNodeIds(segments: readonly NodeTaggedSegment[]): {
  closed: [number, number][][];
  unclosedCount: number;
} {
  const closed: [number, number][][] = [];
  const open: NodeTaggedSegment[] = [];

  for (const seg of segments) {
    if (seg.pts.length < 2 || seg.refs.length !== seg.pts.length) continue;
    const n = seg.refs.length;
    if (n >= 4 && seg.refs[0] === seg.refs[n - 1]) {
      closed.push(seg.pts);
    } else {
      open.push({ refs: seg.refs.slice(), pts: seg.pts.slice() });
    }
  }

  // Pass 1: exact OSM node-ID endpoint stitching
  let merged = true;
  while (merged && open.length > 1) {
    merged = false;
    outerNodeLoop: for (let i = 0; i < open.length; i++) {
      for (let j = i + 1; j < open.length; j++) {
        const a = open[i];
        const b = open[j];
        const aStart = a.refs[0];
        const aEnd = a.refs[a.refs.length - 1];
        const bStart = b.refs[0];
        const bEnd = b.refs[b.refs.length - 1];

        let joinedRefs: number[] | null = null;
        let joinedPts: [number, number][] | null = null;

        if (aEnd === bStart) {
          joinedRefs = [...a.refs, ...b.refs.slice(1)];
          joinedPts = [...a.pts, ...b.pts.slice(1)];
        } else if (aEnd === bEnd) {
          joinedRefs = [...a.refs, ...b.refs.slice(0, -1).reverse()];
          joinedPts = [...a.pts, ...b.pts.slice(0, -1).reverse()];
        } else if (aStart === bEnd) {
          joinedRefs = [...b.refs, ...a.refs.slice(1)];
          joinedPts = [...b.pts, ...a.pts.slice(1)];
        } else if (aStart === bStart) {
          joinedRefs = [...b.refs.slice().reverse(), ...a.refs.slice(1)];
          joinedPts = [...b.pts.slice().reverse(), ...a.pts.slice(1)];
        }

        if (joinedRefs && joinedPts) {
          open.splice(j, 1);
          open.splice(i, 1);
          if (joinedRefs.length >= 4 && joinedRefs[0] === joinedRefs[joinedRefs.length - 1]) {
            closed.push(joinedPts);
          } else {
            open.push({ refs: joinedRefs, pts: joinedPts });
          }
          merged = true;
          break outerNodeLoop;
        }
      }
    }
  }

  // Pass 2: exact coordinate fallback only if open segments remain (e.g. duplicate OSM nodes at identical coords)
  if (open.length > 0) {
    const coordOpen: [number, number][][] = [];
    for (const seg of open) {
      const first = seg.pts[0];
      const last = seg.pts[seg.pts.length - 1];
      if (seg.pts.length >= 4 && first[0] === last[0] && first[1] === last[1]) {
        closed.push(seg.pts);
      } else {
        coordOpen.push(seg.pts);
      }
    }

    let coordMerged = true;
    while (coordMerged && coordOpen.length > 1) {
      coordMerged = false;
      outerCoordLoop: for (let i = 0; i < coordOpen.length; i++) {
        for (let j = i + 1; j < coordOpen.length; j++) {
          const a = coordOpen[i];
          const b = coordOpen[j];
          const aStart = a[0];
          const aEnd = a[a.length - 1];
          const bStart = b[0];
          const bEnd = b[b.length - 1];
          let joined: [number, number][] | null = null;
          if (aEnd[0] === bStart[0] && aEnd[1] === bStart[1]) {
            joined = [...a, ...b.slice(1)];
          } else if (aEnd[0] === bEnd[0] && aEnd[1] === bEnd[1]) {
            joined = [...a, ...b.slice(0, -1).reverse()];
          } else if (aStart[0] === bEnd[0] && aStart[1] === bEnd[1]) {
            joined = [...b, ...a.slice(1)];
          } else if (aStart[0] === bStart[0] && aStart[1] === bStart[1]) {
            joined = [...b.slice().reverse(), ...a.slice(1)];
          }
          if (joined) {
            coordOpen.splice(j, 1);
            coordOpen.splice(i, 1);
            const jf = joined[0];
            const jl = joined[joined.length - 1];
            if (joined.length >= 4 && jf[0] === jl[0] && jf[1] === jl[1]) {
              closed.push(joined);
            } else {
              coordOpen.push(joined);
            }
            coordMerged = true;
            break outerCoordLoop;
          }
        }
      }
    }

    return { closed, unclosedCount: coordOpen.length };
  }

  return { closed, unclosedCount: 0 };
}

export interface BuildRegionalVectorMapFromOsmOptions {
  spatialIndexPath: string;
  outPath: string;
  preset?: RegionalMosaicPresetId;
  customRegionConfig?: RegionalMosaicConfig;
  force?: boolean;
  storeOptions?: OverijsselStoreOpenOptions;
  onProgress?: (message: string) => void;
}

export interface BuildRegionalVectorMapResult {
  outPath: string;
  fileSizeBytes: number;
  elapsedMs: number;
  metadata: RegionalVectorMapMetadata;
}

/**
 * Builds a bounded, versioned `RVMAP1` regional vector map package directly from the canonical
 * Overijssel SQLite spatial OSM store (`OverijsselOsmStore`) with zero dependency on `OSMTILE1`.
 */
export function buildRegionalVectorMapFromOsmStore(
  options: BuildRegionalVectorMapFromOsmOptions
): BuildRegionalVectorMapResult {
  const t0 = performance.now();
  const log = options.onProgress ?? (() => {});

  // 1. Validate canonical snapshot provenance strictly via OverijsselOsmStore
  const validatedStore = new OverijsselOsmStore(options.spatialIndexPath, options.storeOptions);
  const snapshotMeta = validatedStore.getSnapshotMetadata();
  validatedStore.close();

  const presetId: RegionalMosaicPresetId = options.preset ?? 'twente-pilot';
  const regionConfig = options.customRegionConfig ?? getRegionalMosaicPreset(presetId).config;
  const plan = createRegionalMosaicPlan(regionConfig);
  const { grid } = plan;
  const geoBBox = grid.studyGeoBounds;

  log(
    `Scanning canonical OSM store (${snapshotMeta.snapshotId}) for region "${regionConfig.name}" ` +
      `(${grid.cols}×${grid.rows} tiles, ${((grid.studyUtmBounds.maxEasting - grid.studyUtmBounds.minEasting) / 1000).toFixed(1)}×` +
      `${((grid.studyUtmBounds.maxNorthing - grid.studyUtmBounds.minNorthing) / 1000).toFixed(1)} km)...`
  );

  const featuresByLayer = emptyFeatureMap();
  const omitted = emptyOmittedCounts();

  // Overijssel extract boundary layer
  const extractBoundary = buildOverijsselExtractBoundaryFeatures(grid.studyUtmBounds);
  featuresByLayer.extract_boundary.push(...extractBoundary.features);

  const db = new DatabaseSync(path.resolve(options.spatialIndexPath), { readOnly: true });
  try {
    const padMaxLon = geoBBox.maxLon + RTREE_PAD_DEG;
    const padMinLon = geoBBox.minLon - RTREE_PAD_DEG;
    const padMaxLat = geoBBox.maxLat + RTREE_PAD_DEG;
    const padMinLat = geoBBox.minLat - RTREE_PAD_DEG;

    // 2. Scan tagged nodes for settlements, stations, and strategic POIs
    const taggedNodes = db
      .prepare(
        `SELECT n.id, n.lon, n.lat, n.tags_json
         FROM tagged_node_rtree r
         JOIN nodes n ON n.id = r.id
         WHERE r.min_lon <= ? AND r.max_lon >= ? AND r.min_lat <= ? AND r.max_lat >= ?`
      )
      .all(padMaxLon, padMinLon, padMaxLat, padMinLat) as Array<{
      id: number;
      lon: number;
      lat: number;
      tags_json: string | null;
    }>;

    for (const row of taggedNodes) {
      if (
        row.lon < geoBBox.minLon ||
        row.lon > geoBBox.maxLon ||
        row.lat < geoBBox.minLat ||
        row.lat > geoBBox.maxLat
      ) {
        continue;
      }
      const tags = parseTags(row.tags_json);
      if (!tags) {
        omitted.incidentalNodes += 1;
        continue;
      }
      const name = tags.name?.trim();
      const place = tags.place;
      if (place && name && MAJOR_PLACES[place] !== undefined) {
        const utm = geoToUtm32N(row.lon, row.lat);
        featuresByLayer.settlements_major.push({
          id: formatOsmStableFeatureId('node', row.id),
          osmType: 'node',
          osmId: row.id,
          layerId: 'settlements_major',
          kind: `place_${place}`,
          geomType: 'Point',
          coords: utm,
          anchorUtm: utm,
          name,
          rank: MAJOR_PLACES[place],
          tags: { place, ...(tags.population ? { population: tags.population } : {}) },
        });
        continue;
      }
      if (place && name && MINOR_PLACES[place] !== undefined) {
        const utm = geoToUtm32N(row.lon, row.lat);
        featuresByLayer.settlements_minor.push({
          id: formatOsmStableFeatureId('node', row.id),
          osmType: 'node',
          osmId: row.id,
          layerId: 'settlements_minor',
          kind: `place_${place}`,
          geomType: 'Point',
          coords: utm,
          anchorUtm: utm,
          name,
          rank: MINOR_PLACES[place],
          tags: { place },
        });
        continue;
      }
      if ((tags.railway === 'station' || tags.railway === 'halt') && name) {
        const utm = geoToUtm32N(row.lon, row.lat);
        const isStation = tags.railway === 'station';
        featuresByLayer[isStation ? 'settlements_major' : 'settlements_minor'].push({
          id: formatOsmStableFeatureId('node', row.id),
          osmType: 'node',
          osmId: row.id,
          layerId: isStation ? 'settlements_major' : 'settlements_minor',
          kind: isStation ? 'rail_station' : 'rail_halt',
          geomType: 'Point',
          coords: utm,
          anchorUtm: utm,
          name,
          rank: isStation ? 76 : 50,
          tags: { railway: tags.railway },
        });
        continue;
      }
      if (
        name &&
        ((tags.amenity && STRATEGIC_NODE_AMENITIES.has(tags.amenity)) ||
          tags.power === 'substation' ||
          tags.power === 'plant' ||
          tags.aeroway === 'aerodrome')
      ) {
        const utm = geoToUtm32N(row.lon, row.lat);
        const poiKind = tags.aeroway
          ? 'poi_aerodrome'
          : tags.power
            ? 'poi_power'
            : `poi_${tags.amenity}`;
        featuresByLayer.settlements_minor.push({
          id: formatOsmStableFeatureId('node', row.id),
          osmType: 'node',
          osmId: row.id,
          layerId: 'settlements_minor',
          kind: poiKind,
          geomType: 'Point',
          coords: utm,
          anchorUtm: utm,
          name,
          rank: 54,
          tags: {
            ...(tags.amenity ? { amenity: tags.amenity } : {}),
            ...(tags.power ? { power: tags.power } : {}),
            ...(tags.aeroway ? { aeroway: tags.aeroway } : {}),
          },
        });
        continue;
      }

      // Explicitly drop incidental point features (trees, benches, bins, lamps, crossings, etc.)
      omitted.incidentalNodes += 1;
    }

    // 3. Scan multipolygon relations FIRST so building and highway-area multipolygons
    //    are identified cleanly and their outer ways can be deduplicated after assembly.
    interface CandidateRelation {
      id: number;
      tags: Record<string, string>;
      domain: 'land_water' | 'building' | 'highway_area';
      layerId?: PhysicalHighwayLayerId;
      kind: string;
      rank: number;
      buildingTag?: string;
      highwayTag?: string;
      serviceTag?: string;
      inheritedName?: string;
      inheritedAmenity?: string;
      outerWayIds: number[];
      innerWayIds: number[];
    }

    interface PendingUntaggedMultipolygon {
      id: number;
      tags: Record<string, string>;
      outerWayIds: number[];
      innerWayIds: number[];
    }

    const relRows = db
      .prepare(
        `SELECT rel.id, rel.members_json, rel.tags_json
         FROM relation_rtree r
         JOIN relations rel ON rel.id = r.id
         WHERE r.min_lon <= ? AND r.max_lon >= ? AND r.min_lat <= ? AND r.max_lat >= ?`
      )
      .all(padMaxLon, padMinLon, padMaxLat, padMinLat) as Array<{
      id: number;
      members_json: string;
      tags_json: string | null;
    }>;

    const candidateRelations: CandidateRelation[] = [];
    const pendingUntaggedMultipolygons: PendingUntaggedMultipolygon[] = [];
    const neededRelWayIds = new Set<number>();
    const nonPhysicalBuildingRelOuterWayIds = new Set<number>();
    const excludedHighwayAreaRelOuterWayIds = new Set<number>();

    const parseRelationWayMembers = (membersJson: string): { outerWayIds: number[]; innerWayIds: number[] } => {
      const members = JSON.parse(membersJson) as Array<{
        type: string;
        ref: number;
        role: string;
      }>;
      const outerWayIds: number[] = [];
      const innerWayIds: number[] = [];
      for (const m of members) {
        if (m.type !== 'way') continue;
        if (m.role === 'outer' || m.role === '') {
          outerWayIds.push(m.ref);
        } else if (m.role === 'inner') {
          innerWayIds.push(m.ref);
        }
      }
      return { outerWayIds, innerWayIds };
    };

    for (const row of relRows) {
      const tags = parseTags(row.tags_json);
      if (!tags || tags.type !== 'multipolygon') {
        omitted.nonPhysicalRelationsOmitted += 1;
        continue;
      }

      const physBldg = classifyPhysicalBuilding(tags);
      const physHighway = !physBldg ? classifyPhysicalHighway(tags, { isMultipolygon: true }) : null;
      const landWater = !physBldg && !physHighway ? classifyLandOrWaterTags(tags) : null;

      if (physBldg) {
        const { outerWayIds, innerWayIds } = parseRelationWayMembers(row.members_json);
        if (physBldg.status === 'non_physical') {
          omitted.nonPhysicalBuildingsOmitted += 1;
          for (const wid of outerWayIds) nonPhysicalBuildingRelOuterWayIds.add(wid);
          continue;
        }
        if (outerWayIds.length === 0 || outerWayIds.length + innerWayIds.length > 5_000) {
          omitted.incompleteRelationPartsOmitted += 1;
          omitted.incompleteBuildingRelationsOmitted =
            (omitted.incompleteBuildingRelationsOmitted ?? 0) + 1;
          continue;
        }
        for (const wid of outerWayIds) neededRelWayIds.add(wid);
        for (const wid of innerWayIds) neededRelWayIds.add(wid);
        candidateRelations.push({
          id: row.id,
          tags,
          domain: 'building',
          kind: physBldg.kind,
          rank: physBldg.rank,
          buildingTag: physBldg.buildingTag,
          outerWayIds,
          innerWayIds,
        });
        continue;
      }

      if (physHighway) {
        const { outerWayIds, innerWayIds } = parseRelationWayMembers(row.members_json);
        if (physHighway.status === 'excluded') {
          recordExcludedHighwayOmission(omitted, physHighway.reason);
          for (const wid of outerWayIds) excludedHighwayAreaRelOuterWayIds.add(wid);
          continue;
        }
        if (outerWayIds.length === 0 || outerWayIds.length + innerWayIds.length > 5_000) {
          omitted.incompleteRelationPartsOmitted += 1;
          continue;
        }
        for (const wid of outerWayIds) neededRelWayIds.add(wid);
        for (const wid of innerWayIds) neededRelWayIds.add(wid);
        candidateRelations.push({
          id: row.id,
          tags,
          domain: 'highway_area',
          layerId: physHighway.layerId,
          kind: physHighway.kind,
          rank: physHighway.rank,
          highwayTag: physHighway.highwayTag,
          serviceTag: physHighway.serviceTag,
          outerWayIds,
          innerWayIds,
        });
        continue;
      }

      if (landWater && !landWater.isLinearWaterway) {
        const { outerWayIds, innerWayIds } = parseRelationWayMembers(row.members_json);
        if (outerWayIds.length === 0 || outerWayIds.length + innerWayIds.length > 5_000) {
          omitted.incompleteRelationPartsOmitted += 1;
          continue;
        }
        for (const wid of outerWayIds) neededRelWayIds.add(wid);
        for (const wid of innerWayIds) neededRelWayIds.add(wid);
        candidateRelations.push({
          id: row.id,
          tags,
          domain: 'land_water',
          kind: landWater.kind,
          rank: landWater.rank,
          outerWayIds,
          innerWayIds,
        });
        continue;
      }

      // Old-style OSM building multipolygons may carry `building=*` only on outer ways while the
      // relation itself has `type=multipolygon` (plus optional metadata like name/addr/amenity).
      if (!hasConflictingPrimaryNonBuildingRelationTag(tags)) {
        const { outerWayIds, innerWayIds } = parseRelationWayMembers(row.members_json);
        if (outerWayIds.length > 0 && outerWayIds.length + innerWayIds.length <= 5_000) {
          for (const wid of outerWayIds) neededRelWayIds.add(wid);
          for (const wid of innerWayIds) neededRelWayIds.add(wid);
          pendingUntaggedMultipolygons.push({
            id: row.id,
            tags,
            outerWayIds,
            innerWayIds,
          });
          continue;
        }
      }

      omitted.nonPhysicalRelationsOmitted += 1;
    }

    // Fetch member ways (refs + tags) for multipolygon relations
    const relWayRefs = new Map<number, number[]>();
    const relWayTags = new Map<number, Record<string, string> | null>();
    if (neededRelWayIds.size > 0) {
      const wayIdsArr = Array.from(neededRelWayIds);
      for (let i = 0; i < wayIdsArr.length; i += NODE_BATCH_SIZE) {
        const chunk = wayIdsArr.slice(i, i + NODE_BATCH_SIZE);
        const placeholders = chunk.map(() => '?').join(',');
        const rows = db
          .prepare(`SELECT id, refs_json, tags_json FROM ways WHERE id IN (${placeholders})`)
          .all(...chunk) as Array<{ id: number; refs_json: string; tags_json: string | null }>;
        for (const r of rows) {
          relWayRefs.set(r.id, JSON.parse(r.refs_json) as number[]);
          relWayTags.set(r.id, parseTags(r.tags_json));
        }
      }
    }

    // Resolve outer-only-tagged building multipolygons
    for (const pending of pendingUntaggedMultipolygons) {
      let bestBuilding: { kind: string; rank: number; buildingTag: string } | null = null;
      let sawNonPhysicalBuilding = false;
      let sawConflictingOuter = false;
      let inheritedName: string | undefined;
      let inheritedAmenity: string | undefined;

      for (const wid of pending.outerWayIds) {
        const outerTags = relWayTags.get(wid);
        if (!outerTags) continue;
        const outerBldg = classifyPhysicalBuilding(outerTags);
        if (outerBldg?.status === 'valid') {
          if (!bestBuilding || outerBldg.rank > bestBuilding.rank) {
            bestBuilding = outerBldg;
          }
          if (!inheritedName && outerTags.name) inheritedName = outerTags.name;
          if (!inheritedAmenity && outerTags.amenity) inheritedAmenity = outerTags.amenity;
        } else if (outerBldg?.status === 'non_physical') {
          sawNonPhysicalBuilding = true;
        } else if (hasConflictingPrimaryNonBuildingRelationTag(outerTags)) {
          sawConflictingOuter = true;
        }
      }

      if (bestBuilding && !sawConflictingOuter) {
        candidateRelations.push({
          id: pending.id,
          tags: pending.tags,
          domain: 'building',
          kind: bestBuilding.kind,
          rank: bestBuilding.rank,
          buildingTag: bestBuilding.buildingTag,
          inheritedName,
          inheritedAmenity,
          outerWayIds: pending.outerWayIds,
          innerWayIds: pending.innerWayIds,
        });
      } else if (sawNonPhysicalBuilding && !sawConflictingOuter) {
        omitted.nonPhysicalBuildingsOmitted += 1;
        for (const wid of pending.outerWayIds) nonPhysicalBuildingRelOuterWayIds.add(wid);
      } else {
        omitted.nonPhysicalRelationsOmitted += 1;
      }
    }

    // 4. Scan ways in bbox & classify multi-tag roles without discarding physical buildings (F-02)
    //    or eligible physical highways/paths (TKT-049).
    interface CandidateWay {
      id: number;
      refs: number[];
      tags: Record<string, string>;
      role: 'road' | 'highway_area' | 'rail' | 'water_linear' | 'area' | 'building';
      layerId: RegionalVectorLayerId;
      kind: string;
      rank: number;
      buildingTag?: string;
      highwayTag?: string;
      serviceTag?: string;
    }

    const wayRows = db
      .prepare(
        `SELECT w.id, w.refs_json, w.tags_json
         FROM way_rtree r
         JOIN ways w ON w.id = r.id
         WHERE r.min_lon <= ? AND r.max_lon >= ? AND r.min_lat <= ? AND r.max_lat >= ?`
      )
      .all(padMaxLon, padMinLon, padMaxLat, padMinLat) as Array<{
      id: number;
      refs_json: string;
      tags_json: string | null;
    }>;

    const candidateWays: CandidateWay[] = [];
    const neededNodeIds = new Set<number>();

    const registerWayNodes = (refs: number[]) => {
      for (let i = 0; i < refs.length; i++) neededNodeIds.add(refs[i]);
    };

    // Register node IDs for accepted candidate relations
    for (const rel of candidateRelations) {
      for (const wid of rel.outerWayIds) {
        const refs = relWayRefs.get(wid);
        if (refs) registerWayNodes(refs);
      }
      for (const wid of rel.innerWayIds) {
        const refs = relWayRefs.get(wid);
        if (refs) registerWayNodes(refs);
      }
    }

    const buildingWayCandidateIds = new Set<number>();

    for (const row of wayRows) {
      const tags = parseTags(row.tags_json);
      if (!tags) {
        omitted.incidentalWays += 1;
        continue;
      }

      const physBuilding = classifyPhysicalBuilding(tags);

      // Skip pure barriers/fences/hedges/walls ONLY when they do not also carry a valid
      // building/architectural, transport, or land/water classification.
      if (
        tags.barrier &&
        !physBuilding &&
        !tags.highway &&
        !tags.railway &&
        !tags.landuse &&
        !tags.natural &&
        !tags.waterway
      ) {
        omitted.incidentalWays += 1;
        continue;
      }

      let parsedRefs: number[] | null = null;
      const getRefs = (): number[] => {
        if (parsedRefs === null) {
          parsedRefs = JSON.parse(row.refs_json) as number[];
        }
        return parsedRefs;
      };

      let emittedTransport = false;
      let emittedHighwayLayerId: RegionalVectorLayerId | null = null;
      let excludedHighwayReason: ExcludedHighwayReason | null = null;

      if (tags.highway) {
        const refs = getRefs();
        const isClosedWay = refs.length >= 4 && refs[0] === refs[refs.length - 1];
        const physHighway = classifyPhysicalHighway(tags, { isClosedWay });
        if (physHighway?.status === 'valid') {
          if (physHighway.geometryRole === 'area') {
            if (!excludedHighwayAreaRelOuterWayIds.has(row.id)) {
              registerWayNodes(refs);
              candidateWays.push({
                id: row.id,
                refs,
                tags,
                role: 'highway_area',
                layerId: physHighway.layerId,
                kind: physHighway.kind,
                rank: physHighway.rank,
                highwayTag: physHighway.highwayTag,
                serviceTag: physHighway.serviceTag,
              });
              emittedTransport = true;
              emittedHighwayLayerId = physHighway.layerId;
            }
          } else if (refs.length >= 2) {
            registerWayNodes(refs);
            candidateWays.push({
              id: row.id,
              refs,
              tags,
              role: 'road',
              layerId: physHighway.layerId,
              kind: physHighway.kind,
              rank: physHighway.rank,
              highwayTag: physHighway.highwayTag,
              serviceTag: physHighway.serviceTag,
            });
            emittedTransport = true;
            emittedHighwayLayerId = physHighway.layerId;
          } else {
            omitted.degenerateHighwaysOmitted = (omitted.degenerateHighwaysOmitted ?? 0) + 1;
          }
        } else if (physHighway?.status === 'excluded') {
          excludedHighwayReason = physHighway.reason;
        }
      }

      if (tags.railway === 'rail' || tags.railway === 'light_rail') {
        const refs = getRefs();
        if (refs.length >= 2) {
          const isSiding =
            tags.service === 'yard' || tags.service === 'spur' || tags.service === 'siding';
          const railLayerId: RegionalVectorLayerId = isSiding
            ? 'transport_secondary'
            : 'transport_primary';
          // Avoid duplicate OSM feature ID collision in the same transport layer if a way carries both tags
          if (emittedHighwayLayerId !== railLayerId) {
            registerWayNodes(refs);
            candidateWays.push({
              id: row.id,
              refs,
              tags,
              role: 'rail',
              layerId: railLayerId,
              kind: isSiding ? 'rail_siding' : 'rail_main',
              rank: isSiding ? 46 : 82,
            });
            emittedTransport = true;
          }
        }
      }

      // Evaluate physical building role independently of highway/railway/barrier branches (F-02),
      // while respecting closed polygon geometry & OSM `area=no` semantics and deduplicating
      // outer ways already governed by building multipolygon relations.
      let handledBuilding = false;
      if (physBuilding && !buildingWayCandidateIds.has(row.id)) {
        if (nonPhysicalBuildingRelOuterWayIds.has(row.id)) {
          handledBuilding = true;
        } else if (physBuilding.status === 'non_physical') {
          if (!emittedTransport) {
            omitted.nonPhysicalBuildingsOmitted += 1;
          }
          handledBuilding = true;
        } else {
          const refs = getRefs();
          const isClosedArea =
            refs.length >= 4 && refs[0] === refs[refs.length - 1] && tags.area !== 'no';
          if (isClosedArea) {
            registerWayNodes(refs);
            buildingWayCandidateIds.add(row.id);
            candidateWays.push({
              id: row.id,
              refs,
              tags,
              role: 'building',
              // Final tier (buildings_major vs buildings_detail) is decided strictly by footprint area
              layerId: 'buildings_detail',
              kind: physBuilding.kind,
              rank: physBuilding.rank,
              buildingTag: physBuilding.buildingTag,
            });
            handledBuilding = true;
          } else {
            omitted.degenerateBuildingsOmitted += 1;
            handledBuilding = true;
          }
        }
      }

      if (excludedHighwayReason) {
        recordExcludedHighwayOmission(omitted, excludedHighwayReason);
      }

      if (emittedTransport || handledBuilding || excludedHighwayReason) {
        continue;
      }

      const landWater = classifyLandOrWaterTags(tags);
      if (landWater) {
        const refs = getRefs();
        if (landWater.isLinearWaterway) {
          if (refs.length >= 2) {
            registerWayNodes(refs);
            candidateWays.push({
              id: row.id,
              refs,
              tags,
              role: 'water_linear',
              layerId:
                landWater.kind === 'stream' ? 'transport_secondary' : 'transport_primary',
              kind: `waterway_${landWater.kind}`,
              rank: landWater.rank,
            });
          }
        } else if (refs.length >= 4 && refs[0] === refs[refs.length - 1] && tags.area !== 'no') {
          registerWayNodes(refs);
          candidateWays.push({
            id: row.id,
            refs,
            tags,
            role: 'area',
            layerId: 'land_water_overview',
            kind: landWater.kind,
            rank: landWater.rank,
          });
        }
        continue;
      }

      omitted.incidentalWays += 1;
    }

    // 5. Batch-fetch only the node coordinates needed by strategic candidate ways/relations
    const nodeUtmMap = new Map<number, [number, number]>();
    const nodeIdsArr = Array.from(neededNodeIds);
    log(
      `Resolving ${nodeIdsArr.length.toLocaleString()} strategic vertices across ` +
        `${candidateWays.length.toLocaleString()} ways and ${candidateRelations.length.toLocaleString()} multipolygons...`
    );

    const batchPlaceholders500 = new Array(NODE_BATCH_SIZE).fill('?').join(',');
    const stmtNodes500 = db.prepare(
      `SELECT id, lon, lat FROM nodes WHERE id IN (${batchPlaceholders500})`
    );
    for (let i = 0; i < nodeIdsArr.length; i += NODE_BATCH_SIZE) {
      const chunk = nodeIdsArr.slice(i, i + NODE_BATCH_SIZE);
      const rows = (
        chunk.length === NODE_BATCH_SIZE
          ? stmtNodes500.all(...chunk)
          : db
              .prepare(
                `SELECT id, lon, lat FROM nodes WHERE id IN (${chunk.map(() => '?').join(',')})`
              )
              .all(...chunk)
      ) as Array<{ id: number; lon: number; lat: number }>;
      for (const r of rows) {
        nodeUtmMap.set(r.id, geoToUtm32N(r.lon, r.lat));
      }
    }

    const resolveRefsToUtm = (refs: readonly number[]): [number, number][] | null => {
      const pts: [number, number][] = [];
      for (let i = 0; i < refs.length; i++) {
        const p = nodeUtmMap.get(refs[i]);
        if (!p) return null;
        pts.push(p);
      }
      return pts;
    };

    // 6a. Assemble multipolygon relations BEFORE standalone ways (F-01 + F-04 + TKT-049 plazas).
    //     Outer way IDs represented by a building multipolygon are recorded in
    //     `suppressedBuildingOuterWayIds`, and outer ways of highway-area multipolygons are
    //     recorded in `suppressedHighwayAreaOuterWayIds` (affecting ONLY `role === 'highway_area'`
    //     so adjacent linear streets sharing a plaza boundary are never suppressed).
    const suppressedBuildingOuterWayIds = new Set<number>(nonPhysicalBuildingRelOuterWayIds);
    const suppressedHighwayAreaOuterWayIds = new Set<number>(excludedHighwayAreaRelOuterWayIds);
    const highwayAreaRelationNodeIds = new Set<number>();

    for (const rel of candidateRelations) {
      let missingOuterMembers = 0;
      let missingInnerMembers = 0;

      const outerSegments: NodeTaggedSegment[] = [];
      for (const wid of rel.outerWayIds) {
        const refs = relWayRefs.get(wid);
        if (!refs) {
          missingOuterMembers += 1;
          continue;
        }
        const pts = resolveRefsToUtm(refs);
        if (!pts || pts.length < 2) {
          missingOuterMembers += 1;
          continue;
        }
        outerSegments.push({ refs, pts });
      }

      const innerSegments: NodeTaggedSegment[] = [];
      for (const wid of rel.innerWayIds) {
        const refs = relWayRefs.get(wid);
        if (!refs) {
          missingInnerMembers += 1;
          continue;
        }
        const pts = resolveRefsToUtm(refs);
        if (!pts || pts.length < 2) {
          missingInnerMembers += 1;
          continue;
        }
        innerSegments.push({ refs, pts });
      }

      const outerStitched = stitchWayRingsByNodeIds(outerSegments);
      const innerStitched = stitchWayRingsByNodeIds(innerSegments);
      const missingOrUnresolvedMembers = missingOuterMembers + missingInnerMembers;
      const incompleteCount =
        missingOrUnresolvedMembers + outerStitched.unclosedCount + innerStitched.unclosedCount;
      if (incompleteCount > 0) {
        omitted.incompleteRelationPartsOmitted += incompleteCount;
      }

      if (rel.domain === 'building') {
        // Every outer way participating in a building multipolygon is governed by this relation.
        // Suppress standalone building emission of those outer ways so we neither emit duplicate
        // footprints for valid multipolygons nor silently emit misleading solid outer rings when
        // an inner courtyard or outer ring of a building multipolygon is broken/incomplete.
        for (const wid of rel.outerWayIds) {
          suppressedBuildingOuterWayIds.add(wid);
        }

        if (incompleteCount > 0 || outerStitched.closed.length === 0) {
          omitted.incompleteBuildingRelationsOmitted =
            (omitted.incompleteBuildingRelationsOmitted ?? 0) + 1;
          continue;
        }

        const validRawOuters: Array<{
          ring: [number, number][];
          area: number;
          rawHoles: [number, number][][];
          rawHoleArea: number;
        }> = [];
        for (const ring of outerStitched.closed) {
          const area = computePolygonAreaSqMeters(ring);
          if (area < RVMAP_MIN_PHYSICAL_BUILDING_AREA_SQM) {
            omitted.degenerateBuildingsOmitted += 1;
            continue;
          }
          validRawOuters.push({ ring, area, rawHoles: [], rawHoleArea: 0 });
        }

        if (validRawOuters.length === 0) {
          omitted.degenerateBuildingsOmitted += 1;
          continue;
        }

        // Sort outer parts deterministically by area descending before matching holes
        validRawOuters.sort((a, b) => b.area - a.area);

        // Match each raw inner ring strictly to its smallest-area enclosing outer ring BEFORE
        // computing net area & simplification tolerance (F-04).
        for (const innerRing of innerStitched.closed) {
          const holeArea = computePolygonAreaSqMeters(innerRing);
          if (holeArea < 4.0) {
            omitted.smallHolesOmitted += 1;
            continue;
          }
          let bestOwnerIdx = -1;
          let bestOwnerArea = Infinity;
          for (let oi = 0; oi < validRawOuters.length; oi++) {
            const outerPart = validRawOuters[oi];
            if (
              outerPart.area > holeArea &&
              outerPart.area < bestOwnerArea &&
              isRingEnclosedByOuterUtm(innerRing, outerPart.ring)
            ) {
              bestOwnerArea = outerPart.area;
              bestOwnerIdx = oi;
            }
          }
          if (bestOwnerIdx >= 0) {
            validRawOuters[bestOwnerIdx].rawHoles.push(innerRing);
            validRawOuters[bestOwnerIdx].rawHoleArea += holeArea;
          } else {
            omitted.incompleteRelationPartsOmitted += 1;
          }
        }

        const rawNetAreaSqMeters = validRawOuters.reduce(
          (acc, part) => acc + Math.max(0, part.area - part.rawHoleArea),
          0
        );
        if (rawNetAreaSqMeters < RVMAP_MIN_PHYSICAL_BUILDING_AREA_SQM) {
          omitted.degenerateBuildingsOmitted += 1;
          continue;
        }

        // Choose target layer & simplification tolerance strictly from NET area (outer - holes)
        const targetLayerId: 'buildings_major' | 'buildings_detail' =
          rawNetAreaSqMeters >= RVMAP_MAJOR_BUILDING_MIN_AREA_SQM
            ? 'buildings_major'
            : 'buildings_detail';
        const spec = REGIONAL_VECTOR_LAYER_SPEC_BY_ID[targetLayerId];

        const assembledPolygons: [number, number][][][] = [];
        let totalKeptHoles = 0;
        let finalNetAreaSqMeters = 0;
        let primaryOuterRing: [number, number][] | null = null;

        for (const part of validRawOuters) {
          const simp = simplifyBuildingPolygonSafelyUtm(
            part.ring,
            part.rawHoles,
            spec.simplifyToleranceMeters,
            RVMAP_MIN_PHYSICAL_BUILDING_AREA_SQM,
            4.0
          );
          if (!simp) {
            omitted.buildingTopologyRejected = (omitted.buildingTopologyRejected ?? 0) + 1;
            continue;
          }
          if (simp.fallbackUsed) {
            omitted.buildingSimplificationFallbacks =
              (omitted.buildingSimplificationFallbacks ?? 0) + 1;
          }
          const orientedOuter = ensureRingWindingUtm(simp.outer, 'ccw');
          const orientedHoles = simp.holes.map((h) => ensureRingWindingUtm(h, 'cw'));
          if (!primaryOuterRing) primaryOuterRing = orientedOuter;
          assembledPolygons.push([orientedOuter, ...orientedHoles]);
          totalKeptHoles += orientedHoles.length;
          finalNetAreaSqMeters += Math.max(0, part.area - part.rawHoleArea);
        }

        if (assembledPolygons.length === 0 || !primaryOuterRing) {
          continue;
        }

        const finalLayerId: 'buildings_major' | 'buildings_detail' =
          finalNetAreaSqMeters >= RVMAP_MAJOR_BUILDING_MIN_AREA_SQM
            ? 'buildings_major'
            : 'buildings_detail';

        const effectiveName = rel.tags.name ?? rel.inheritedName;
        const effectiveAmenity = rel.tags.amenity ?? rel.inheritedAmenity;
        const compactTags: Record<string, string> = {
          building: rel.buildingTag ?? rel.tags.building ?? 'yes',
          ...(effectiveAmenity ? { amenity: effectiveAmenity } : {}),
        };
        if (assembledPolygons.length > 1) {
          compactTags.parts = String(assembledPolygons.length);
        }
        if (totalKeptHoles > 0) {
          compactTags.holes = String(totalKeptHoles);
        }

        const isMulti = assembledPolygons.length > 1;
        featuresByLayer[finalLayerId].push({
          id: formatOsmStableFeatureId('relation', rel.id),
          osmType: 'relation',
          osmId: rel.id,
          layerId: finalLayerId,
          kind: rel.kind,
          geomType: isMulti ? 'MultiPolygon' : 'Polygon',
          coords: isMulti ? assembledPolygons : assembledPolygons[0],
          anchorUtm: computePointsCentroid(primaryOuterRing),
          ...(effectiveName ? { name: effectiveName } : {}),
          rank: rel.rank,
          areaSqMeters: finalNetAreaSqMeters,
          tags: compactTags,
        });
        continue;
      }

      if (rel.domain === 'highway_area' && rel.layerId) {
        for (const wid of rel.outerWayIds) {
          suppressedHighwayAreaOuterWayIds.add(wid);
        }

        if (incompleteCount > 0 || outerStitched.closed.length === 0) {
          continue;
        }

        const validRawOuters: Array<{
          ring: [number, number][];
          area: number;
          rawHoles: [number, number][][];
          rawHoleArea: number;
        }> = [];
        for (const ring of outerStitched.closed) {
          const area = computePolygonAreaSqMeters(ring);
          if (area < MIN_HIGHWAY_AREA_SQM) {
            omitted.degenerateHighwaysOmitted = (omitted.degenerateHighwaysOmitted ?? 0) + 1;
            continue;
          }
          validRawOuters.push({ ring, area, rawHoles: [], rawHoleArea: 0 });
        }

        if (validRawOuters.length === 0) {
          omitted.degenerateHighwaysOmitted = (omitted.degenerateHighwaysOmitted ?? 0) + 1;
          continue;
        }

        validRawOuters.sort((a, b) => b.area - a.area);

        for (const innerRing of innerStitched.closed) {
          const holeArea = computePolygonAreaSqMeters(innerRing);
          if (holeArea < 4.0) {
            omitted.smallHolesOmitted += 1;
            continue;
          }
          let bestOwnerIdx = -1;
          let bestOwnerArea = Infinity;
          for (let oi = 0; oi < validRawOuters.length; oi++) {
            const outerPart = validRawOuters[oi];
            if (
              outerPart.area > holeArea &&
              outerPart.area < bestOwnerArea &&
              isRingEnclosedByOuterUtm(innerRing, outerPart.ring)
            ) {
              bestOwnerArea = outerPart.area;
              bestOwnerIdx = oi;
            }
          }
          if (bestOwnerIdx >= 0) {
            validRawOuters[bestOwnerIdx].rawHoles.push(innerRing);
            validRawOuters[bestOwnerIdx].rawHoleArea += holeArea;
          } else {
            omitted.incompleteRelationPartsOmitted += 1;
          }
        }

        const spec = REGIONAL_VECTOR_LAYER_SPEC_BY_ID[rel.layerId];
        const assembledPolygons: [number, number][][][] = [];
        let totalKeptHoles = 0;
        let finalNetAreaSqMeters = 0;
        let primaryOuterRing: [number, number][] | null = null;

        for (const part of validRawOuters) {
          const simp = simplifyBuildingPolygonSafelyUtm(
            part.ring,
            part.rawHoles,
            spec.simplifyToleranceMeters,
            MIN_HIGHWAY_AREA_SQM,
            4.0
          );
          if (!simp) {
            omitted.degenerateHighwaysOmitted = (omitted.degenerateHighwaysOmitted ?? 0) + 1;
            continue;
          }
          if (simp.fallbackUsed) {
            omitted.highwaySimplificationFallbacks =
              (omitted.highwaySimplificationFallbacks ?? 0) + 1;
          }
          const orientedOuter = ensureRingWindingUtm(simp.outer, 'ccw');
          const orientedHoles = simp.holes.map((h) => ensureRingWindingUtm(h, 'cw'));
          if (!primaryOuterRing) primaryOuterRing = orientedOuter;
          assembledPolygons.push([orientedOuter, ...orientedHoles]);
          totalKeptHoles += orientedHoles.length;
          finalNetAreaSqMeters += Math.max(0, part.area - part.rawHoleArea);
        }

        if (assembledPolygons.length === 0 || !primaryOuterRing) {
          continue;
        }

        for (const wid of rel.outerWayIds) {
          const refs = relWayRefs.get(wid);
          if (refs) {
            for (const nid of refs) highwayAreaRelationNodeIds.add(nid);
          }
        }

        const compactTags: Record<string, string> = {
          highway: rel.highwayTag ?? rel.tags.highway ?? 'pedestrian',
          area: 'yes',
        };
        if (rel.serviceTag) compactTags.service = rel.serviceTag;
        appendGradePlacementTags(compactTags, rel.tags, 'road');
        if (assembledPolygons.length > 1) compactTags.parts = String(assembledPolygons.length);
        if (totalKeptHoles > 0) compactTags.holes = String(totalKeptHoles);

        const isMulti = assembledPolygons.length > 1;
        featuresByLayer[rel.layerId].push({
          id: formatOsmStableFeatureId('relation', rel.id),
          osmType: 'relation',
          osmId: rel.id,
          layerId: rel.layerId,
          kind: rel.kind,
          geomType: isMulti ? 'MultiPolygon' : 'Polygon',
          coords: isMulti ? assembledPolygons : assembledPolygons[0],
          anchorUtm: computePointsCentroid(primaryOuterRing),
          ...(rel.tags.name ? { name: rel.tags.name } : {}),
          rank: rel.rank,
          areaSqMeters: finalNetAreaSqMeters,
          tags: compactTags,
        });
        continue;
      }

      // Land & water overview multipolygons (preserve partial-border handling with incomplete flag)
      const landSpec = REGIONAL_VECTOR_LAYER_SPEC_BY_ID.land_water_overview;
      const minOuterArea = rel.kind === 'water_body' ? 8_000 : landSpec.minAreaSqMeters;
      const validRawOuters: Array<{ ring: [number, number][]; area: number }> = [];
      for (const ring of outerStitched.closed) {
        const area = computePolygonAreaSqMeters(ring);
        if (area < minOuterArea) {
          omitted.smallAreasOmitted += 1;
          continue;
        }
        validRawOuters.push({ ring, area });
      }

      if (validRawOuters.length === 0) {
        if (incompleteCount === 0) {
          omitted.smallAreasOmitted += 1;
        }
        continue;
      }

      const minHoleArea = Math.max(2_500, minOuterArea * 0.15);
      interface KeptLandOuterPart {
        rawRing: [number, number][];
        rawBox: UtmRingBBox;
        simplifiedOuter: [number, number][];
        areaSqMeters: number;
        holes: [number, number][][];
        holeAreaSqMeters: number;
      }

      const keptOuters: KeptLandOuterPart[] = [];
      for (const { ring, area } of validRawOuters) {
        const simp = simplifyClosedRingUtm(ring, landSpec.simplifyToleranceMeters);
        if (!simp) continue;
        keptOuters.push({
          rawRing: ring,
          rawBox: computeRingBBoxUtm(ring),
          simplifiedOuter: ensureRingWindingUtm(simp, 'ccw'),
          areaSqMeters: area,
          holes: [],
          holeAreaSqMeters: 0,
        });
      }

      if (keptOuters.length === 0) {
        omitted.smallAreasOmitted += 1;
        continue;
      }

      keptOuters.sort((a, b) => b.areaSqMeters - a.areaSqMeters);

      let totalKeptHoles = 0;
      for (const innerRing of innerStitched.closed) {
        const holeArea = computePolygonAreaSqMeters(innerRing);
        if (holeArea < minHoleArea) {
          omitted.smallHolesOmitted += 1;
          continue;
        }
        const simpHole = simplifyClosedRingUtm(innerRing, landSpec.simplifyToleranceMeters);
        if (!simpHole) {
          omitted.smallHolesOmitted += 1;
          continue;
        }
        const innerBox = computeRingBBoxUtm(innerRing);
        let bestOwnerIdx = -1;
        let bestOwnerArea = Infinity;
        for (let oi = 0; oi < keptOuters.length; oi++) {
          const outerPart = keptOuters[oi];
          if (
            outerPart.areaSqMeters > holeArea &&
            outerPart.areaSqMeters < bestOwnerArea &&
            isLandRingContainedInOuter(innerRing, innerBox, outerPart.rawRing, outerPart.rawBox)
          ) {
            bestOwnerArea = outerPart.areaSqMeters;
            bestOwnerIdx = oi;
          }
        }
        if (bestOwnerIdx >= 0) {
          keptOuters[bestOwnerIdx].holes.push(ensureRingWindingUtm(simpHole, 'cw'));
          keptOuters[bestOwnerIdx].holeAreaSqMeters += holeArea;
          totalKeptHoles += 1;
        } else {
          omitted.incompleteRelationPartsOmitted += 1;
        }
      }

      const assembledPolygons: [number, number][][][] = keptOuters.map((part) => [
        part.simplifiedOuter,
        ...part.holes,
      ]);
      const netAreaSqMeters = keptOuters.reduce(
        (acc, part) => acc + Math.max(0, part.areaSqMeters - part.holeAreaSqMeters),
        0
      );

      const compactTags: Record<string, string> = {
        ...(rel.tags.landuse ? { landuse: rel.tags.landuse } : {}),
        ...(rel.tags.natural ? { natural: rel.tags.natural } : {}),
        ...(rel.tags.amenity ? { amenity: rel.tags.amenity } : {}),
      };
      if (assembledPolygons.length > 1) {
        compactTags.parts = String(assembledPolygons.length);
      }
      if (totalKeptHoles > 0) {
        compactTags.holes = String(totalKeptHoles);
      }
      if (incompleteCount > 0) {
        compactTags.incomplete = 'true';
      }

      const isMulti = assembledPolygons.length > 1;
      featuresByLayer.land_water_overview.push({
        id: formatOsmStableFeatureId('relation', rel.id),
        osmType: 'relation',
        osmId: rel.id,
        layerId: 'land_water_overview',
        kind: rel.kind,
        geomType: isMulti ? 'MultiPolygon' : 'Polygon',
        coords: isMulti ? assembledPolygons : assembledPolygons[0],
        anchorUtm: computePointsCentroid(keptOuters[0].simplifiedOuter),
        ...(rel.tags.name ? { name: rel.tags.name } : {}),
        rank: rel.rank,
        areaSqMeters: netAreaSqMeters,
        tags: compactTags,
      });
    }

    // 6b. Resolve ALL eligible linear transport ways without arbitrary length or isolation
    //     omission (TKT-049), pinning shared OSM junction nodes across ALL road/rail tiers
    //     and highway-area boundaries so simplified intersections remain visually connected.
    interface ResolvedLinearWay {
      cw: CandidateWay;
      pts: [number, number][];
      lengthMeters: number;
    }
    const keptLinearWays: ResolvedLinearWay[] = [];
    const areaAndBuildingWays: CandidateWay[] = [];
    const sharedNodeCountByDomain = new Map<string, number>();

    const registerSharedNode = (domain: 'transport' | 'water', nid: number): void => {
      const key = `${domain}:${nid}`;
      sharedNodeCountByDomain.set(key, (sharedNodeCountByDomain.get(key) ?? 0) + 1);
    };

    for (const nid of highwayAreaRelationNodeIds) {
      registerSharedNode('transport', nid);
    }

    for (const cw of candidateWays) {
      if (cw.role === 'road' || cw.role === 'rail' || cw.role === 'water_linear') {
        const pts = resolveRefsToUtm(cw.refs);
        if (!pts || pts.length < 2) {
          if (cw.role === 'road') {
            omitted.degenerateHighwaysOmitted = (omitted.degenerateHighwaysOmitted ?? 0) + 1;
          }
          continue;
        }
        const lengthMeters = computePolylineLengthMeters(pts);
        if (lengthMeters <= MIN_HIGHWAY_LENGTH_METERS) {
          if (cw.role === 'road') {
            omitted.degenerateHighwaysOmitted = (omitted.degenerateHighwaysOmitted ?? 0) + 1;
          }
          continue;
        }
        keptLinearWays.push({ cw, pts, lengthMeters });
        const domain = cw.role === 'water_linear' ? 'water' : 'transport';
        const seenInWay = new Set<number>();
        for (let k = 0; k < cw.refs.length; k++) {
          const nid = cw.refs[k];
          if (seenInWay.has(nid)) continue;
          seenInWay.add(nid);
          registerSharedNode(domain, nid);
        }
      } else {
        if (cw.role === 'highway_area' && !suppressedHighwayAreaOuterWayIds.has(cw.id)) {
          const seenInWay = new Set<number>();
          for (let k = 0; k < cw.refs.length; k++) {
            const nid = cw.refs[k];
            if (seenInWay.has(nid)) continue;
            seenInWay.add(nid);
            registerSharedNode('transport', nid);
          }
        }
        areaAndBuildingWays.push(cw);
      }
    }

    for (const { cw, pts, lengthMeters } of keptLinearWays) {
      const spec = REGIONAL_VECTOR_LAYER_SPEC_BY_ID[cw.layerId];
      const domain = cw.role === 'water_linear' ? 'water' : 'transport';
      const pinnedIndices = new Set<number>();
      for (let k = 1; k < cw.refs.length - 1; k++) {
        const key = `${domain}:${cw.refs[k]}`;
        if ((sharedNodeCountByDomain.get(key) ?? 0) >= 2) {
          pinnedIndices.add(k);
        }
      }
      const simpResult = simplifyTransportLineSafelyUtm(
        pts,
        spec.simplifyToleranceMeters,
        pinnedIndices
      );
      if (simpResult.fallbackUsed && cw.role === 'road') {
        omitted.highwaySimplificationFallbacks =
          (omitted.highwaySimplificationFallbacks ?? 0) + 1;
      }
      const simplified = simpResult.points;
      if (simplified.length < 2) {
        if (cw.role === 'road') {
          omitted.degenerateHighwaysOmitted = (omitted.degenerateHighwaysOmitted ?? 0) + 1;
        }
        continue;
      }
      const anchorUtm = simplified[Math.floor(simplified.length / 2)];
      const compactTags: Record<string, string> = {};
      if (cw.tags.highway) compactTags.highway = cw.tags.highway;
      if (cw.serviceTag) compactTags.service = cw.serviceTag;
      if (cw.tags.railway) compactTags.railway = cw.tags.railway;
      if (cw.tags.waterway) compactTags.waterway = cw.tags.waterway;
      if (cw.tags.junction && LOOP_JUNCTION_VALUES.has(cw.tags.junction.trim().toLowerCase())) {
        compactTags.junction = cw.tags.junction.trim().toLowerCase();
      }
      appendGradePlacementTags(
        compactTags,
        cw.tags,
        cw.role === 'rail' ? 'railway' : cw.role === 'water_linear' ? 'waterway' : 'road'
      );
      featuresByLayer[cw.layerId].push({
        id: formatOsmStableFeatureId('way', cw.id),
        osmType: 'way',
        osmId: cw.id,
        layerId: cw.layerId,
        kind: cw.kind,
        geomType: 'LineString',
        coords: simplified,
        anchorUtm,
        ...(cw.tags.name ? { name: cw.tags.name } : {}),
        ...(cw.tags.ref ? { ref: cw.tags.ref } : {}),
        rank: cw.rank,
        lengthMeters,
        tags: compactTags,
      });
    }

    // 6c. Generalize and emit closed areas, pedestrian/service plazas, and physical buildings
    for (const cw of areaAndBuildingWays) {
      if (cw.role === 'building' && suppressedBuildingOuterWayIds.has(cw.id)) {
        // Outer way already represented by (or governed by) a building multipolygon relation.
        continue;
      }
      if (cw.role === 'highway_area' && suppressedHighwayAreaOuterWayIds.has(cw.id)) {
        // Outer way already represented by a highway-area multipolygon relation.
        continue;
      }

      const pts = resolveRefsToUtm(cw.refs);
      if (!pts || pts.length < 4) {
        if (cw.role === 'building') omitted.degenerateBuildingsOmitted += 1;
        if (cw.role === 'highway_area') {
          omitted.degenerateHighwaysOmitted = (omitted.degenerateHighwaysOmitted ?? 0) + 1;
        }
        continue;
      }

      if (cw.role === 'highway_area') {
        const area = computePolygonAreaSqMeters(pts);
        if (area < MIN_HIGHWAY_AREA_SQM) {
          omitted.degenerateHighwaysOmitted = (omitted.degenerateHighwaysOmitted ?? 0) + 1;
          continue;
        }
        const spec = REGIONAL_VECTOR_LAYER_SPEC_BY_ID[cw.layerId];
        const simpResult = simplifyBuildingRingSafelyUtm(
          pts,
          spec.simplifyToleranceMeters,
          MIN_HIGHWAY_AREA_SQM
        );
        if (!simpResult) {
          omitted.degenerateHighwaysOmitted = (omitted.degenerateHighwaysOmitted ?? 0) + 1;
          continue;
        }
        if (simpResult.fallbackUsed) {
          omitted.highwaySimplificationFallbacks =
            (omitted.highwaySimplificationFallbacks ?? 0) + 1;
        }
        const orientedOuter = ensureRingWindingUtm(simpResult.ring, 'ccw');
        const compactTags: Record<string, string> = {
          highway: cw.highwayTag ?? cw.tags.highway ?? 'pedestrian',
          area: 'yes',
        };
        if (cw.serviceTag) compactTags.service = cw.serviceTag;
        appendGradePlacementTags(compactTags, cw.tags, 'road');
        featuresByLayer[cw.layerId].push({
          id: formatOsmStableFeatureId('way', cw.id),
          osmType: 'way',
          osmId: cw.id,
          layerId: cw.layerId,
          kind: cw.kind,
          geomType: 'Polygon',
          coords: [orientedOuter],
          anchorUtm: computePointsCentroid(orientedOuter),
          ...(cw.tags.name ? { name: cw.tags.name } : {}),
          rank: cw.rank,
          areaSqMeters: area,
          tags: compactTags,
        });
      } else if (cw.role === 'area') {
        const spec = REGIONAL_VECTOR_LAYER_SPEC_BY_ID.land_water_overview;
        const area = computePolygonAreaSqMeters(pts);
        const minArea = cw.kind === 'water_body' ? 8_000 : spec.minAreaSqMeters;
        if (area < minArea) {
          omitted.smallAreasOmitted += 1;
          continue;
        }
        const simplifiedRing = simplifyClosedRingUtm(pts, spec.simplifyToleranceMeters);
        if (!simplifiedRing) continue;
        const orientedOuter = ensureRingWindingUtm(simplifiedRing, 'ccw');
        featuresByLayer.land_water_overview.push({
          id: formatOsmStableFeatureId('way', cw.id),
          osmType: 'way',
          osmId: cw.id,
          layerId: 'land_water_overview',
          kind: cw.kind,
          geomType: 'Polygon',
          coords: [orientedOuter],
          anchorUtm: computePointsCentroid(orientedOuter),
          ...(cw.tags.name ? { name: cw.tags.name } : {}),
          rank: cw.rank,
          areaSqMeters: area,
          tags: {
            ...(cw.tags.landuse ? { landuse: cw.tags.landuse } : {}),
            ...(cw.tags.natural ? { natural: cw.tags.natural } : {}),
          },
        });
      } else if (cw.role === 'building') {
        const area = computePolygonAreaSqMeters(pts);
        if (area < RVMAP_MIN_PHYSICAL_BUILDING_AREA_SQM) {
          omitted.degenerateBuildingsOmitted += 1;
          continue;
        }
        const targetLayerId: 'buildings_major' | 'buildings_detail' =
          area >= RVMAP_MAJOR_BUILDING_MIN_AREA_SQM ? 'buildings_major' : 'buildings_detail';
        const spec = REGIONAL_VECTOR_LAYER_SPEC_BY_ID[targetLayerId];
        const simpResult = simplifyBuildingRingSafelyUtm(
          pts,
          spec.simplifyToleranceMeters,
          RVMAP_MIN_PHYSICAL_BUILDING_AREA_SQM
        );
        if (!simpResult) {
          omitted.buildingTopologyRejected = (omitted.buildingTopologyRejected ?? 0) + 1;
          continue;
        }
        if (simpResult.fallbackUsed) {
          omitted.buildingSimplificationFallbacks =
            (omitted.buildingSimplificationFallbacks ?? 0) + 1;
        }
        const orientedOuter = ensureRingWindingUtm(simpResult.ring, 'ccw');
        featuresByLayer[targetLayerId].push({
          id: formatOsmStableFeatureId('way', cw.id),
          osmType: 'way',
          osmId: cw.id,
          layerId: targetLayerId,
          kind: cw.kind,
          geomType: 'Polygon',
          coords: [orientedOuter],
          anchorUtm: computePointsCentroid(orientedOuter),
          ...(cw.tags.name ? { name: cw.tags.name } : {}),
          rank: cw.rank,
          areaSqMeters: area,
          tags: {
            building: cw.buildingTag ?? cw.tags.building ?? 'yes',
            ...(cw.tags.amenity ? { amenity: cw.tags.amenity } : {}),
          },
        });
      }
    }
  } finally {
    db.close();
  }

  // Sort every layer deterministically by rank desc, id asc
  for (const layerId of Object.keys(featuresByLayer) as RegionalVectorLayerId[]) {
    featuresByLayer[layerId].sort((a, b) => b.rank - a.rank || a.id.localeCompare(b.id));
  }

  const written = writeRegionalVectorMapSqlite({
    outPath: options.outPath,
    force: options.force,
    featuresByLayer,
    metadata: {
      format: RVMAP_FORMAT_ID,
      schemaVersion: RVMAP_SCHEMA_VERSION,
      regionId: regionConfig.name,
      regionName:
        presetId === 'twente-full'
          ? 'Twente Regional Vector Map (49.2 × 41.0 km)'
          : presetId === 'twente-pilot'
            ? 'Twente Pilot Regional Vector Map (16.4 × 16.4 km)'
            : regionConfig.name,
      snapshotId: snapshotMeta.snapshotId,
      snapshotMode: snapshotMeta.snapshotMode,
      sourceSha256: snapshotMeta.sourceSha256,
      sourceFile: snapshotMeta.sourceFile,
      osmTimestampIso: snapshotMeta.osmTimestampIso,
      attribution: snapshotMeta.attribution,
      projectionId: EPSG_25832_CODE,
      originEasting: grid.projection.originEasting,
      originNorthing: grid.projection.originNorthing,
      utmBounds: grid.studyUtmBounds,
      geoBounds: grid.studyGeoBounds,
      tileGrid: {
        tileSizeMeters: grid.tileSizeMeters,
        minTx: grid.minTx,
        maxTx: grid.maxTx,
        minTy: grid.minTy,
        maxTy: grid.maxTy,
        cols: grid.cols,
        rows: grid.rows,
      },
      generalizationPolicyHash: computeGeneralizationPolicyHash(),
      nonAuthoritativeDisplayGeometry: true,
      extractBoundaryStatus: extractBoundary.status,
      generatedAtIso: new Date().toISOString(),
      builderVersion: RVMAP_BUILDER_VERSION,
      omittedCounts: omitted,
    },
  });

  const elapsedMs = Number((performance.now() - t0).toFixed(1));
  log(
    `Wrote RVMAP1 pack to "${written.outPath}" (${(written.fileSizeBytes / 1024).toFixed(1)} KiB, ` +
      `${written.metadata.totalFeatures.toLocaleString()} features, ${written.metadata.totalVertices.toLocaleString()} vertices) in ${elapsedMs} ms.`
  );

  return {
    outPath: written.outPath,
    fileSizeBytes: written.fileSizeBytes,
    elapsedMs,
    metadata: written.metadata,
  };
}

// ============================================================================
// Deterministic Synthetic Regional Vector Map Fixture Generator (Sandbox / CI)
// ============================================================================

export const SYNTHETIC_REGIONAL_SNAPSHOT_ID = 'synthetic-twente-corridor-v1';
export const SYNTHETIC_REGIONAL_SOURCE_SHA256 =
  '0000000000000000000000000000000000000000000000000000000000043043';

function makeUtmBoxRing(
  centerE: number,
  centerN: number,
  halfW: number,
  halfH: number
): [number, number][] {
  return [
    [centerE - halfW, centerN - halfH],
    [centerE + halfW, centerN - halfH],
    [centerE + halfW, centerN + halfH],
    [centerE - halfW, centerN + halfH],
    [centerE - halfW, centerN - halfH],
  ];
}

/**
 * Generates a rich deterministic synthetic Twente-aligned regional vector dataset
 * (exact EPSG:25832 UTM alignment to `TWENTE_FULL_CONFIG` or `TWENTE_PILOT_CONFIG`,
 * including the authentic Overijssel province extract boundary).
 *
 * Clearly labelled `snapshotMode: 'synthetic'` so it is never confused with a bake
 * produced from the real canonical Overijssel OSM SQLite store.
 */
export function buildSyntheticRegionalVectorMapDataset(
  preset: RegionalMosaicPresetId = 'twente-full'
): {
  metadata: RegionalVectorMapMetadata;
  featuresByLayer: Record<RegionalVectorLayerId, RegionalVectorFeature[]>;
} {
  const regionConfig = getRegionalMosaicPreset(preset).config;
  const plan = createRegionalMosaicPlan(regionConfig);
  const { grid } = plan;
  const featuresByLayer = emptyFeatureMap();

  // 1. Authentic Overijssel extract boundary ring projected to UTM EPSG:25832
  const extractBoundary = buildOverijsselExtractBoundaryFeatures(grid.studyUtmBounds);
  featuresByLayer.extract_boundary.push(...extractBoundary.features);

  // Known Twente towns/cities (real WGS84 coordinates projected via RegionalProjection)
  const settlements: Array<{
    id: number;
    name: string;
    lon: number;
    lat: number;
    kind: string;
    tier: 'major' | 'minor';
    rank: number;
    builtUpRadiusM?: number;
  }> = [
    { id: 1001, name: 'Enschede', lon: 6.8937, lat: 52.2215, kind: 'place_city', tier: 'major', rank: 100, builtUpRadiusM: 3200 },
    { id: 1002, name: 'Hengelo', lon: 6.7935, lat: 52.2625, kind: 'place_town', tier: 'major', rank: 92, builtUpRadiusM: 2500 },
    { id: 1003, name: 'Almelo', lon: 6.6625, lat: 52.3567, kind: 'place_town', tier: 'major', rank: 90, builtUpRadiusM: 2600 },
    { id: 1004, name: 'Oldenzaal', lon: 6.9293, lat: 52.3132, kind: 'place_town', tier: 'major', rank: 84, builtUpRadiusM: 1800 },
    { id: 1005, name: 'Borne', lon: 6.7536, lat: 52.2994, kind: 'place_village', tier: 'major', rank: 74, builtUpRadiusM: 1200 },
    { id: 1006, name: 'Haaksbergen', lon: 6.7418, lat: 52.1558, kind: 'place_village', tier: 'major', rank: 72, builtUpRadiusM: 1200 },
    { id: 1007, name: 'Delden', lon: 6.7115, lat: 52.2602, kind: 'place_village', tier: 'major', rank: 68, builtUpRadiusM: 900 },
    { id: 1008, name: 'Rijssen', lon: 6.5186, lat: 52.3072, kind: 'place_town', tier: 'major', rank: 80, builtUpRadiusM: 1600 },
    { id: 1009, name: 'Goor', lon: 6.5861, lat: 52.2352, kind: 'place_village', tier: 'major', rank: 70, builtUpRadiusM: 1000 },
    { id: 1010, name: 'Losser', lon: 7.0044, lat: 52.2611, kind: 'place_village', tier: 'major', rank: 68, builtUpRadiusM: 950 },
    { id: 1011, name: 'Station Hengelo', lon: 6.7939, lat: 52.2618, kind: 'rail_station', tier: 'major', rank: 78 },
    { id: 1012, name: 'Station Enschede', lon: 6.8902, lat: 52.2225, kind: 'rail_station', tier: 'major', rank: 78 },
    { id: 1013, name: 'Station Almelo', lon: 6.6540, lat: 52.3578, kind: 'rail_station', tier: 'major', rank: 76 },
    { id: 1014, name: 'Westermaat Industrial', lon: 6.7640, lat: 52.2750, kind: 'place_suburb', tier: 'minor', rank: 56 },
    { id: 1015, name: 'Twente Airport Corridor', lon: 6.8891, lat: 52.2758, kind: 'poi_aerodrome', tier: 'minor', rank: 58 },
    { id: 1016, name: 'MST Hospital Enschede', lon: 6.8965, lat: 52.2155, kind: 'poi_hospital', tier: 'minor', rank: 56 },
    { id: 1017, name: 'ZGT Hospital Hengelo', lon: 6.7985, lat: 52.2495, kind: 'poi_hospital', tier: 'minor', rank: 56 },
    { id: 1018, name: 'Boekelo', lon: 6.7995, lat: 52.2041, kind: 'place_hamlet', tier: 'minor', rank: 48 },
    { id: 1019, name: 'Glanerbrug', lon: 6.9685, lat: 52.2152, kind: 'place_suburb', tier: 'minor', rank: 52 },
    { id: 1020, name: 'Weerselo', lon: 6.8548, lat: 52.3519, kind: 'place_hamlet', tier: 'minor', rank: 46 },
  ];

  const utmByName = new Map<string, [number, number]>();
  const { minEasting, maxEasting, minNorthing, maxNorthing } = grid.studyUtmBounds;

  for (const s of settlements) {
    const utm = geoToUtm32N(s.lon, s.lat);
    utmByName.set(s.name, utm);
    if (
      utm[0] < minEasting - 500 ||
      utm[0] > maxEasting + 500 ||
      utm[1] < minNorthing - 500 ||
      utm[1] > maxNorthing + 500
    ) {
      continue;
    }
    const targetLayer = s.tier === 'major' ? 'settlements_major' : 'settlements_minor';
    featuresByLayer[targetLayer].push({
      id: `osm:synthetic:${s.id}`,
      osmType: 'synthetic',
      osmId: s.id,
      layerId: targetLayer,
      kind: s.kind,
      geomType: 'Point',
      coords: utm,
      anchorUtm: utm,
      name: s.name,
      rank: s.rank,
      tags: { syntheticFixture: 'true' },
    });

    if (s.builtUpRadiusM) {
      const ring = makeUtmBoxRing(utm[0], utm[1], s.builtUpRadiusM, s.builtUpRadiusM * 0.72);
      featuresByLayer.land_water_overview.push({
        id: `osm:synthetic:${s.id + 5000}`,
        osmType: 'synthetic',
        osmId: s.id + 5000,
        layerId: 'land_water_overview',
        kind: 'built_up',
        geomType: 'Polygon',
        coords: [ring],
        anchorUtm: utm,
        name: `${s.name} Urban Footprint (Synthetic)`,
        rank: 42,
        areaSqMeters: computePolygonAreaSqMeters(ring),
      });
    }
  }

  // Forests & industrial zones across Twente
  const landPolygons: Array<{
    id: number;
    name: string;
    kind: string;
    lon: number;
    lat: number;
    w: number;
    h: number;
    rank: number;
  }> = [
    { id: 2001, name: 'Twickel Forest Estate (Synthetic)', kind: 'forest', lon: 6.71, lat: 52.28, w: 2600, h: 1900, rank: 38 },
    { id: 2002, name: 'Sallandse Heuvelrug East (Synthetic)', kind: 'forest', lon: 6.48, lat: 52.34, w: 3200, h: 2800, rank: 38 },
    { id: 2003, name: 'Lonneker Woods (Synthetic)', kind: 'forest', lon: 6.91, lat: 52.26, w: 2100, h: 1600, rank: 38 },
    { id: 2004, name: 'Buurserzand Heath (Synthetic)', kind: 'heath_wetland', lon: 6.79, lat: 52.14, w: 2300, h: 1500, rank: 34 },
    { id: 2005, name: 'Twentekanaal Industrial Port (Synthetic)', kind: 'industrial_zone', lon: 6.78, lat: 52.24, w: 1450, h: 750, rank: 56 },
    { id: 2006, name: 'Havengebied Enschede (Synthetic)', kind: 'industrial_zone', lon: 6.86, lat: 52.21, w: 1550, h: 800, rank: 56 },
    { id: 2007, name: 'Bedrijvenpark Twente Almelo (Synthetic)', kind: 'industrial_zone', lon: 6.62, lat: 52.33, w: 1700, h: 950, rank: 56 },
    { id: 2008, name: 'Het Rutbeek Lake (Synthetic)', kind: 'water_body', lon: 6.84, lat: 52.17, w: 1100, h: 650, rank: 70 },
    { id: 2009, name: 'Het Hulsbeek Lake (Synthetic)', kind: 'water_body', lon: 6.88, lat: 52.31, w: 950, h: 600, rank: 70 },
  ];

  for (const poly of landPolygons) {
    const center = geoToUtm32N(poly.lon, poly.lat);
    if (
      center[0] < minEasting ||
      center[0] > maxEasting ||
      center[1] < minNorthing ||
      center[1] > maxNorthing
    ) {
      continue;
    }
    const ring = makeUtmBoxRing(center[0], center[1], poly.w, poly.h);
    featuresByLayer.land_water_overview.push({
      id: `osm:synthetic:${poly.id}`,
      osmType: 'synthetic',
      osmId: poly.id,
      layerId: 'land_water_overview',
      kind: poly.kind,
      geomType: 'Polygon',
      coords: [ring],
      anchorUtm: center,
      name: poly.name,
      rank: poly.rank,
      areaSqMeters: computePolygonAreaSqMeters(ring),
    });
  }

  // Primary corridors: A1, A35, N36, N18, rail mainlines, Twentekanaal
  const corridors: Array<{
    id: number;
    layerId: 'transport_primary' | 'transport_secondary';
    kind: string;
    name: string;
    ref?: string;
    rank: number;
    lonLatPts: [number, number][];
  }> = [
    {
      id: 3001,
      layerId: 'transport_primary',
      kind: 'motorway',
      name: 'Rijksweg A1 (Synthetic)',
      ref: 'A1',
      rank: 95,
      lonLatPts: [
        [6.44, 52.275],
        [6.56, 52.285],
        [6.72, 52.295],
        [6.81, 52.305],
        [6.93, 52.302],
        [7.04, 52.315],
      ],
    },
    {
      id: 3002,
      layerId: 'transport_primary',
      kind: 'motorway',
      name: 'Rijksweg A35 (Synthetic)',
      ref: 'A35',
      rank: 93,
      lonLatPts: [
        [6.64, 52.345],
        [6.72, 52.305],
        [6.76, 52.270],
        [6.83, 52.230],
        [6.90, 52.202],
        [6.96, 52.205],
      ],
    },
    {
      id: 3003,
      layerId: 'transport_primary',
      kind: 'trunk',
      name: 'Twenteroute N18 (Synthetic)',
      ref: 'N18',
      rank: 86,
      lonLatPts: [
        [6.66, 52.12],
        [6.74, 52.156],
        [6.82, 52.185],
        [6.87, 52.206],
      ],
    },
    {
      id: 3004,
      layerId: 'transport_primary',
      kind: 'primary',
      name: 'N346 Delden-Hengelo (Synthetic)',
      ref: 'N346',
      rank: 78,
      lonLatPts: [
        [6.48, 52.21],
        [6.586, 52.235],
        [6.711, 52.260],
        [6.793, 52.262],
      ],
    },
    {
      id: 3005,
      layerId: 'transport_primary',
      kind: 'primary',
      name: 'N342 Hengelo-Oldenzaal (Synthetic)',
      ref: 'N342',
      rank: 76,
      lonLatPts: [
        [6.793, 52.262],
        [6.86, 52.288],
        [6.929, 52.313],
        [6.99, 52.355],
      ],
    },
    {
      id: 3006,
      layerId: 'transport_primary',
      kind: 'secondary',
      name: 'Enschede-Oldenzaal Connector (Synthetic)',
      ref: 'N733',
      rank: 68,
      lonLatPts: [
        [6.893, 52.222],
        [6.908, 52.266],
        [6.929, 52.313],
      ],
    },
    {
      id: 3007,
      layerId: 'transport_primary',
      kind: 'rail_main',
      name: 'Spoorlijn Almelo–Hengelo–Enschede (Synthetic)',
      rank: 82,
      lonLatPts: [
        [6.518, 52.315],
        [6.654, 52.357],
        [6.753, 52.299],
        [6.794, 52.262],
        [6.845, 52.241],
        [6.890, 52.222],
        [6.968, 52.215],
      ],
    },
    {
      id: 3008,
      layerId: 'transport_primary',
      kind: 'rail_main',
      name: 'Spoorlijn Hengelo–Oldenzaal (Synthetic)',
      rank: 80,
      lonLatPts: [
        [6.794, 52.262],
        [6.855, 52.289],
        [6.929, 52.310],
        [7.02, 52.318],
      ],
    },
    {
      id: 3009,
      layerId: 'transport_primary',
      kind: 'waterway_canal',
      name: 'Twentekanaal (Synthetic)',
      rank: 76,
      lonLatPts: [
        [6.44, 52.215],
        [6.59, 52.228],
        [6.72, 52.245],
        [6.79, 52.240],
        [6.87, 52.208],
      ],
    },
    {
      id: 3010,
      layerId: 'transport_primary',
      kind: 'waterway_canal',
      name: 'Twentekanaal Zijtak Almelo (Synthetic)',
      rank: 72,
      lonLatPts: [
        [6.71, 52.245],
        [6.67, 52.295],
        [6.64, 52.345],
      ],
    },
    // Secondary / tertiary regional connectors
    {
      id: 3021,
      layerId: 'transport_secondary',
      kind: 'tertiary',
      name: 'Boekelo–Hengelo Link (Synthetic)',
      rank: 54,
      lonLatPts: [
        [6.793, 52.262],
        [6.799, 52.204],
        [6.742, 52.156],
      ],
    },
    {
      id: 3022,
      layerId: 'transport_secondary',
      kind: 'tertiary',
      name: 'Borne–Weerselo Connector (Synthetic)',
      rank: 52,
      lonLatPts: [
        [6.754, 52.299],
        [6.81, 52.328],
        [6.855, 52.352],
        [6.929, 52.313],
      ],
    },
    {
      id: 3023,
      layerId: 'transport_secondary',
      kind: 'unclassified',
      name: 'Enschede–Losser Rural Road (Synthetic)',
      rank: 46,
      lonLatPts: [
        [6.894, 52.222],
        [6.95, 52.245],
        [7.004, 52.261],
      ],
    },
    {
      id: 3024,
      layerId: 'transport_secondary',
      kind: 'tertiary',
      name: 'Rijssen–Goor Corridor (Synthetic)',
      rank: 52,
      lonLatPts: [
        [6.519, 52.307],
        [6.555, 52.270],
        [6.586, 52.235],
      ],
    },
  ];

  for (const c of corridors) {
    const pts = c.lonLatPts.map(([lon, lat]) => geoToUtm32N(lon, lat));
    featuresByLayer[c.layerId].push({
      id: `osm:synthetic:${c.id}`,
      osmType: 'synthetic',
      osmId: c.id,
      layerId: c.layerId,
      kind: c.kind,
      geomType: 'LineString',
      coords: pts,
      anchorUtm: pts[Math.floor(pts.length / 2)],
      name: c.name,
      ...(c.ref ? { ref: c.ref } : {}),
      rank: c.rank,
      lengthMeters: computePolylineLengthMeters(pts),
    });
  }

  // Large physical buildings (>= 400 m², district zoom tier `buildings_major`)
  const majorBuildings: Array<{
    id: number;
    name: string;
    kind: string;
    buildingTag: string;
    lon: number;
    lat: number;
    w: number;
    h: number;
    rank: number;
  }> = [
    { id: 4001, name: 'Hengelo Central Depot (Synthetic)', kind: 'building_industrial', buildingTag: 'warehouse', lon: 6.785, lat: 52.256, w: 60, h: 35, rank: 70 },
    { id: 4002, name: 'Hengelo Station Hall (Synthetic)', kind: 'building_station', buildingTag: 'train_station', lon: 6.794, lat: 52.262, w: 48, h: 20, rank: 82 },
    { id: 4003, name: 'Enschede Port Warehouse (Synthetic)', kind: 'building_industrial', buildingTag: 'warehouse', lon: 6.862, lat: 52.212, w: 80, h: 40, rank: 70 },
    { id: 4004, name: 'MST Medical Complex (Synthetic)', kind: 'building_hospital', buildingTag: 'hospital', lon: 6.896, lat: 52.215, w: 55, h: 38, rank: 84 },
    { id: 4005, name: 'University of Twente Campus (Synthetic)', kind: 'building_civic', buildingTag: 'university', lon: 6.854, lat: 52.240, w: 72, h: 45, rank: 74 },
    { id: 4006, name: 'Almelo Logistics Hub (Synthetic)', kind: 'building_industrial', buildingTag: 'industrial', lon: 6.628, lat: 52.332, w: 85, h: 42, rank: 70 },
    { id: 4007, name: 'Oldenzaal Distribution Center (Synthetic)', kind: 'building_commercial', buildingTag: 'commercial', lon: 6.915, lat: 52.305, w: 65, h: 35, rank: 64 },
    { id: 4008, name: 'Hengelo Apartment Block (Synthetic)', kind: 'building_residential', buildingTag: 'apartments', lon: 6.790, lat: 52.265, w: 32, h: 12, rank: 50 },
  ];

  for (const fp of majorBuildings) {
    const center = geoToUtm32N(fp.lon, fp.lat);
    if (
      center[0] < minEasting ||
      center[0] > maxEasting ||
      center[1] < minNorthing ||
      center[1] > maxNorthing
    ) {
      continue;
    }
    const ring = makeUtmBoxRing(center[0], center[1], fp.w, fp.h);
    featuresByLayer.buildings_major.push({
      id: `osm:synthetic:${fp.id}`,
      osmType: 'synthetic',
      osmId: fp.id,
      layerId: 'buildings_major',
      kind: fp.kind,
      geomType: 'Polygon',
      coords: [ring],
      anchorUtm: center,
      name: fp.name,
      rank: fp.rank,
      areaSqMeters: computePolygonAreaSqMeters(ring),
      tags: { building: fp.buildingTag },
    });
  }

  // Complete smaller physical buildings (< 400 m²: ordinary houses, terraced rows, sheds, garages,
  // generic `building=yes`) across multiple 4,096 m spatial chunks (`buildings_detail`)
  const residentialCenters: Array<{ name: string; lon: number; lat: number; baseId: number }> = [
    { name: 'Hengelo', lon: 6.7935, lat: 52.2625, baseId: 50000 },
    { name: 'Enschede', lon: 6.8937, lat: 52.2215, baseId: 51000 },
    { name: 'Almelo', lon: 6.6625, lat: 52.3567, baseId: 52000 },
    { name: 'Oldenzaal', lon: 6.9293, lat: 52.3132, baseId: 53000 },
    { name: 'Borne', lon: 6.7536, lat: 52.2994, baseId: 54000 },
  ];

  for (const rc of residentialCenters) {
    const baseUtm = geoToUtm32N(rc.lon, rc.lat);
    if (
      baseUtm[0] < minEasting ||
      baseUtm[0] > maxEasting ||
      baseUtm[1] < minNorthing ||
      baseUtm[1] > maxNorthing
    ) {
      continue;
    }
    let idx = 0;
    for (let gx = -4; gx <= 4; gx++) {
      for (let gy = -3; gy <= 3; gy++) {
        const cx = baseUtm[0] + gx * 48;
        const cy = baseUtm[1] + gy * 42;
        const houseId = rc.baseId + idx * 2;
        const isDetached = (gx + gy) % 3 === 0;
        const isGeneric = (gx + gy) % 4 === 0;
        const halfW = isDetached ? 5.5 : 4.2;
        const halfH = isDetached ? 4.5 : 5.0;
        const houseRing = makeUtmBoxRing(cx, cy, halfW, halfH);
        featuresByLayer.buildings_detail.push({
          id: `osm:synthetic:${houseId}`,
          osmType: 'synthetic',
          osmId: houseId,
          layerId: 'buildings_detail',
          kind: isGeneric ? 'building_general' : 'building_residential',
          geomType: 'Polygon',
          coords: [houseRing],
          anchorUtm: [cx, cy],
          rank: 50,
          areaSqMeters: computePolygonAreaSqMeters(houseRing),
          tags: {
            building: isGeneric ? 'yes' : isDetached ? 'detached' : 'house',
          },
        });

        // Backyard shed / garage (< 25 m²) included without arbitrary semantic exclusion
        if ((gx + gy) % 2 === 0) {
          const shedId = houseId + 1;
          const shedRing = makeUtmBoxRing(cx + 8, cy - 7, 2.2, 1.8);
          featuresByLayer.buildings_detail.push({
            id: `osm:synthetic:${shedId}`,
            osmType: 'synthetic',
            osmId: shedId,
            layerId: 'buildings_detail',
            kind: 'building_outbuilding',
            geomType: 'Polygon',
            coords: [shedRing],
            anchorUtm: [cx + 8, cy - 7],
            rank: 42,
            areaSqMeters: computePolygonAreaSqMeters(shedRing),
            tags: { building: gx % 2 === 0 ? 'shed' : 'garage' },
          });
        }
        idx += 1;
      }
    }

    // Synthetic TKT-049 local street network (`transport_local`, <= 14 m/px, 4,096 m chunked)
    const localBaseId = rc.baseId + 700;
    const streetPtsH: [number, number][] = [
      [baseUtm[0] - 240, baseUtm[1] - 21],
      [baseUtm[0], baseUtm[1] - 21],
      [baseUtm[0] + 240, baseUtm[1] - 21],
    ];
    featuresByLayer.transport_local.push({
      id: `osm:synthetic:${localBaseId + 1}`,
      osmType: 'synthetic',
      osmId: localBaseId + 1,
      layerId: 'transport_local',
      kind: 'residential',
      geomType: 'LineString',
      coords: streetPtsH,
      anchorUtm: streetPtsH[1],
      name: `${rc.name} Residential Avenue (Synthetic)`,
      rank: 38,
      lengthMeters: computePolylineLengthMeters(streetPtsH),
      tags: { highway: 'residential' },
    });

    const livingPts: [number, number][] = [
      [baseUtm[0] - 180, baseUtm[1] + 63],
      [baseUtm[0] + 180, baseUtm[1] + 63],
    ];
    featuresByLayer.transport_local.push({
      id: `osm:synthetic:${localBaseId + 2}`,
      osmType: 'synthetic',
      osmId: localBaseId + 2,
      layerId: 'transport_local',
      kind: 'living_street',
      geomType: 'LineString',
      coords: livingPts,
      anchorUtm: [baseUtm[0], baseUtm[1] + 63],
      name: `${rc.name} Woonerf (Synthetic)`,
      rank: 36,
      lengthMeters: computePolylineLengthMeters(livingPts),
      tags: { highway: 'living_street' },
    });

    const servicePts: [number, number][] = [
      [baseUtm[0] + 24, baseUtm[1] - 150],
      [baseUtm[0] + 24, baseUtm[1] + 150],
    ];
    featuresByLayer.transport_local.push({
      id: `osm:synthetic:${localBaseId + 3}`,
      osmType: 'synthetic',
      osmId: localBaseId + 3,
      layerId: 'transport_local',
      kind: 'service',
      geomType: 'LineString',
      coords: servicePts,
      anchorUtm: [baseUtm[0] + 24, baseUtm[1]],
      name: `${rc.name} Service Access (Synthetic)`,
      rank: 32,
      lengthMeters: computePolylineLengthMeters(servicePts),
      tags: { highway: 'service' },
    });

    // Pedestrian plaza polygon (NOT a perimeter road)
    const plazaRing = makeUtmBoxRing(baseUtm[0] - 96, baseUtm[1] + 18, 22, 16);
    featuresByLayer.transport_local.push({
      id: `osm:synthetic:${localBaseId + 4}`,
      osmType: 'synthetic',
      osmId: localBaseId + 4,
      layerId: 'transport_local',
      kind: 'pedestrian_area',
      geomType: 'Polygon',
      coords: [plazaRing],
      anchorUtm: [baseUtm[0] - 96, baseUtm[1] + 18],
      name: `${rc.name} Market Plaza (Synthetic)`,
      rank: 34,
      areaSqMeters: computePolygonAreaSqMeters(plazaRing),
      tags: { highway: 'pedestrian', area: 'yes' },
    });

    // Closed-loop roundabout (LineString, never filled Polygon)
    const rbCenterE = baseUtm[0] + 120;
    const rbCenterN = baseUtm[1] - 21;
    const rbLoop: [number, number][] = [];
    for (let s = 0; s <= 12; s++) {
      const a = (s / 12) * Math.PI * 2;
      rbLoop.push([rbCenterE + Math.cos(a) * 14, rbCenterN + Math.sin(a) * 14]);
    }
    featuresByLayer.transport_local.push({
      id: `osm:synthetic:${localBaseId + 5}`,
      osmType: 'synthetic',
      osmId: localBaseId + 5,
      layerId: 'transport_local',
      kind: 'residential',
      geomType: 'LineString',
      coords: rbLoop,
      anchorUtm: [rbCenterE, rbCenterN],
      name: `${rc.name} Roundabout (Synthetic)`,
      rank: 38,
      lengthMeters: computePolylineLengthMeters(rbLoop),
      tags: { highway: 'residential', junction: 'roundabout' },
    });

    // Grade-separated local bridge & tunnel
    const bridgePts: [number, number][] = [
      [baseUtm[0] - 40, baseUtm[1] - 84],
      [baseUtm[0] + 40, baseUtm[1] - 84],
    ];
    featuresByLayer.transport_local.push({
      id: `osm:synthetic:${localBaseId + 6}`,
      osmType: 'synthetic',
      osmId: localBaseId + 6,
      layerId: 'transport_local',
      kind: 'residential',
      geomType: 'LineString',
      coords: bridgePts,
      anchorUtm: [baseUtm[0], baseUtm[1] - 84],
      name: `${rc.name} Overpass Bridge (Synthetic)`,
      rank: 38,
      lengthMeters: computePolylineLengthMeters(bridgePts),
      tags: { highway: 'residential', bridge: 'yes', placement: 'elevated', layer: '1' },
    });

    // Synthetic TKT-049 close-neighbourhood paths (`transport_paths`, <= 6 m/px, 4,096 m chunked)
    const pathBaseId = rc.baseId + 800;
    const cyclePts: [number, number][] = [
      [baseUtm[0] - 220, baseUtm[1] + 21],
      [baseUtm[0] + 220, baseUtm[1] + 21],
    ];
    featuresByLayer.transport_paths.push({
      id: `osm:synthetic:${pathBaseId + 1}`,
      osmType: 'synthetic',
      osmId: pathBaseId + 1,
      layerId: 'transport_paths',
      kind: 'cycleway',
      geomType: 'LineString',
      coords: cyclePts,
      anchorUtm: [baseUtm[0], baseUtm[1] + 21],
      name: `${rc.name} Fietspad (Synthetic)`,
      rank: 28,
      lengthMeters: computePolylineLengthMeters(cyclePts),
      tags: { highway: 'cycleway' },
    });

    const footPts: [number, number][] = [
      [baseUtm[0] - 96, baseUtm[1] + 2],
      [baseUtm[0] - 96, baseUtm[1] - 60],
    ];
    featuresByLayer.transport_paths.push({
      id: `osm:synthetic:${pathBaseId + 2}`,
      osmType: 'synthetic',
      osmId: pathBaseId + 2,
      layerId: 'transport_paths',
      kind: 'footway',
      geomType: 'LineString',
      coords: footPts,
      anchorUtm: [baseUtm[0] - 96, baseUtm[1] - 29],
      name: `${rc.name} Footway (Synthetic)`,
      rank: 24,
      lengthMeters: computePolylineLengthMeters(footPts),
      tags: { highway: 'footway', tunnel: 'yes', placement: 'underground_tunnel', layer: '-1' },
    });

    const trackPts: [number, number][] = [
      [baseUtm[0] + 190, baseUtm[1] + 120],
      [baseUtm[0] + 340, baseUtm[1] + 185],
    ];
    featuresByLayer.transport_paths.push({
      id: `osm:synthetic:${pathBaseId + 3}`,
      osmType: 'synthetic',
      osmId: pathBaseId + 3,
      layerId: 'transport_paths',
      kind: 'track',
      geomType: 'LineString',
      coords: trackPts,
      anchorUtm: [baseUtm[0] + 265, baseUtm[1] + 152],
      name: `${rc.name} Farm Track (Synthetic)`,
      rank: 26,
      lengthMeters: computePolylineLengthMeters(trackPts),
      tags: { highway: 'track' },
    });

    const drivewayPts: [number, number][] = [
      [baseUtm[0] - 48, baseUtm[1] - 21],
      [baseUtm[0] - 48, baseUtm[1] - 6],
    ];
    featuresByLayer.transport_paths.push({
      id: `osm:synthetic:${pathBaseId + 4}`,
      osmType: 'synthetic',
      osmId: pathBaseId + 4,
      layerId: 'transport_paths',
      kind: 'service_driveway',
      geomType: 'LineString',
      coords: drivewayPts,
      anchorUtm: [baseUtm[0] - 48, baseUtm[1] - 13],
      rank: 20,
      lengthMeters: computePolylineLengthMeters(drivewayPts),
      tags: { highway: 'service', service: 'driveway' },
    });
  }

  let totalFeatures = 0;
  let totalVertices = 0;
  for (const layerId of Object.keys(featuresByLayer) as RegionalVectorLayerId[]) {
    for (const f of featuresByLayer[layerId]) {
      totalFeatures += 1;
      if (f.geomType === 'Point') totalVertices += 1;
      else if (f.geomType === 'LineString') totalVertices += (f.coords as [number, number][]).length;
      else if (f.geomType === 'Polygon') {
        for (const r of f.coords as [number, number][][]) totalVertices += r.length;
      } else {
        for (const poly of f.coords as [number, number][][][]) {
          for (const r of poly) totalVertices += r.length;
        }
      }
    }
  }

  const metadata: RegionalVectorMapMetadata = {
    format: RVMAP_FORMAT_ID,
    schemaVersion: RVMAP_SCHEMA_VERSION,
    regionId: `${regionConfig.name}-synthetic`,
    regionName: `Synthetic Twente Regional Map (${preset})`,
    snapshotId: SYNTHETIC_REGIONAL_SNAPSHOT_ID,
    snapshotMode: 'synthetic',
    sourceSha256: SYNTHETIC_REGIONAL_SOURCE_SHA256,
    sourceFile: 'synthetic-twente-corridor',
    osmTimestampIso: OVERIJSSEL_OSM_TIMESTAMP_ISO,
    attribution: `${OVERIJSSEL_ATTRIBUTION} (Synthetic offline regional fixture)`,
    projectionId: EPSG_25832_CODE,
    originEasting: grid.projection.originEasting,
    originNorthing: grid.projection.originNorthing,
    utmBounds: grid.studyUtmBounds,
    geoBounds: grid.studyGeoBounds,
    tileGrid: {
      tileSizeMeters: grid.tileSizeMeters,
      minTx: grid.minTx,
      maxTx: grid.maxTx,
      minTy: grid.minTy,
      maxTy: grid.maxTy,
      cols: grid.cols,
      rows: grid.rows,
    },
    generalizationPolicyHash: computeGeneralizationPolicyHash(),
    nonAuthoritativeDisplayGeometry: true,
    extractBoundaryStatus: 'synthetic',
    generatedAtIso: new Date().toISOString(),
    builderVersion: RVMAP_BUILDER_VERSION,
    totalFeatures,
    totalVertices,
    totalRawBytes: 0,
    totalCompressedBytes: 0,
    omittedCounts: emptyOmittedCounts(),
  };

  return { metadata, featuresByLayer };
}

export function writeSyntheticRegionalVectorMapPack(params: {
  outPath: string;
  preset?: RegionalMosaicPresetId;
  force?: boolean;
}): BuildRegionalVectorMapResult {
  const t0 = performance.now();
  const { metadata, featuresByLayer } = buildSyntheticRegionalVectorMapDataset(
    params.preset ?? 'twente-full'
  );
  const written = writeRegionalVectorMapSqlite({
    outPath: params.outPath,
    force: params.force,
    featuresByLayer,
    metadata,
  });
  return {
    outPath: written.outPath,
    fileSizeBytes: written.fileSizeBytes,
    elapsedMs: Number((performance.now() - t0).toFixed(1)),
    metadata: written.metadata,
  };
}
