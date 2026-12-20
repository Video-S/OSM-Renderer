import type {
  InfrastructurePointKind,
  InfrastructurePointMetadata,
  TopologySourceData,
  UnchainedRailwayPart,
  UnchainedRoadPart,
} from '../world/infrastructure/topology/types';
import type {
  ExplicitPlacementHints,
  InfrastructureEnclosureKind,
  InfrastructurePlacementClassification,
  InfrastructurePlacementConfidence,
  InfrastructurePlacementDiagnostics,
  InfrastructurePlacementKind,
  InfrastructureSupportingVerticalEvidence,
  InfrastructureVerticalRelation,
  TunnelConstructionSubtype,
} from '../world/InfrastructurePlacementClassifier';
import type {
  BarrierProfileVertex3D,
  BarrierStructuralContext,
  BarrierStructuralPlacementKind,
  StructuralContextDiagnostics,
} from '../world/StructuralContextResolver';

export type {
  BarrierProfileVertex3D,
  BarrierStructuralContext,
  BarrierStructuralPlacementKind,
  ExplicitPlacementHints,
  InfrastructureEnclosureKind,
  InfrastructurePlacementClassification,
  InfrastructurePlacementConfidence,
  InfrastructurePlacementDiagnostics,
  InfrastructurePlacementKind,
  InfrastructurePointKind,
  InfrastructurePointMetadata,
  InfrastructureSupportingVerticalEvidence,
  InfrastructureVerticalRelation,
  StructuralContextDiagnostics,
  TopologySourceData,
  TunnelConstructionSubtype,
  UnchainedRailwayPart,
  UnchainedRoadPart,
};

export type FeatureType =
  | 'building'
  | 'road'
  | 'railway'
  | 'water'
  | 'waterway'
  | 'park'
  | 'landuse'
  | 'barrier'
  | 'landmark'
  | 'ground'
  | 'unknown';

export type RoadClass =
  | 'motorway'
  | 'trunk'
  | 'primary'
  | 'secondary'
  | 'tertiary'
  | 'residential'
  | 'living_street'
  | 'service'
  | 'pedestrian'
  | 'footway'
  | 'cycleway'
  | 'bridleway'
  | 'steps'
  | 'path'
  | 'track'
  | 'runway'
  | 'taxiway'
  | 'platform'
  | 'pier'
  | 'raceway'
  | 'busway'
  | 'bus_guideway'
  | 'construction'
  | 'bridge'
  | 'unclassified';

export type RailwayType =
  | 'rail'
  | 'light_rail'
  | 'subway'
  | 'tram'
  | 'narrow_gauge'
  | 'monorail'
  | 'funicular'
  | 'miniature'
  | 'construction'
  | 'disused'
  | 'turntable'
  | 'roller_coaster'
  | 'aerialway'
  | 'unclassified';

export type WaterwayType =
  | 'river'
  | 'stream'
  | 'canal'
  | 'drain'
  | 'ditch'
  | 'brook'
  | 'fairway'
  | 'tidal_channel'
  | 'fish_pass'
  | 'wadi'
  | 'dock'
  | 'weir'
  | 'dam'
  | 'water_slide'
  | 'waterway';

export type WaterBodyType =
  | 'riverbank'
  | 'lake'
  | 'pond'
  | 'reservoir'
  | 'basin'
  | 'dock'
  | 'canal'
  | 'ocean'
  | 'swimming_pool'
  | 'salt_pond'
  | 'reef'
  | 'wetland'
  | 'water';

export type LanduseType =
  | 'residential'
  | 'commercial'
  | 'industrial'
  | 'retail'
  | 'construction'
  | 'brownfield'
  | 'landfill'
  | 'cemetery'
  | 'allotments'
  | 'institutional'
  | 'education'
  | 'healthcare'
  | 'civic'
  | 'religious'
  | 'military'
  | 'farmland'
  | 'farmyard'
  | 'orchard'
  | 'vineyard'
  | 'plant_nursery'
  | 'quarry'
  | 'railway'
  | 'garages'
  | 'parking'
  | 'parking_space'
  | 'apron'
  | 'aerodrome'
  | 'platform_area'
  | 'pedestrian_area'
  | 'plaza'
  | 'aeroway'
  | 'port'
  | 'depot'
  | 'static_caravan'
  | 'animal_keeping'
  | 'aquaculture'
  | 'winter_sports'
  | 'greenhouse_horticulture'
  | 'power'
  | 'water_works'
  | 'leisure_Select'
  | 'tourism_area'
  | 'landuse';

export type BarrierType =
  | 'hedge'
  | 'wall'
  | 'fence'
  | 'city_wall'
  | 'retaining_wall'
  | 'guard_rail'
  | 'handrail'
  | 'chain'
  | 'kerb'
  | 'ditch'
  | 'jersey_barrier'
  | 'block'
  | 'bollard'
  | 'gate'
  | 'swing_gate'
  | 'lift_gate'
  | 'cycle_barrier'
  | 'breakwater'
  | 'groyne'
  | 'embankment'
  | 'earth_bank'
  | 'cliff'
  | 'tree_row'
  | 'weir'
  | 'dam';

export type LandmarkType =
  | 'tree'
  | 'tower'
  | 'communication_tower'
  | 'observation_tower'
  | 'water_tower'
  | 'bell_tower'
  | 'cooling_tower'
  | 'lighthouse'
  | 'windmill'
  | 'wind_turbine'
  | 'mast'
  | 'chimney'
  | 'crane'
  | 'storage_tank'
  | 'obelisk'
  | 'power_tower'
  | 'power_pole'
  | 'monument'
  | 'memorial'
  | 'peak'
  | 'volcano'
  | 'bench'
  | 'picnic_table'
  | 'waste_basket'
  | 'street_lamp'
  | 'bicycle_parking'
  | 'fountain'
  | 'shelter'
  | 'post_box'
  | 'information'
  | 'fire_hydrant'
  | 'flagpole'
  | 'surveillance'
  | 'buffer_stop'
  | 'bollard'
  | 'gate'
  | 'swing_gate'
  | 'lift_gate'
  | 'cycle_barrier'
  | 'stile'
  | 'kissing_gate'
  | 'turnstile'
  | 'block'
  | 'jersey_barrier_point'
  | 'cattle_grid'
  | 'kerb_point'
  | 'height_restrictor'
  | 'barrier_chain_point'
  | 'entrance'
  | 'door'
  | 'bus_stop'
  | 'tram_stop'
  | 'subway_entrance'
  | 'traffic_signals'
  | 'crossing_markings'
  | 'traffic_sign'
  | 'railway_signal'
  | 'railway_level_crossing'
  | 'traffic_calming'
  | 'stop_position'
  | 'transit_station'
  | 'unmarked_crossing'
  | 'give_way'
  | 'stop'
  | 'transit_stop'
  | 'poi'
  | (string & {});

export interface RawGeoJsonProperties {
  id?: string | number;
  name?: string;
  building?: string | boolean;
  'building:levels'?: string | number;
  height?: string | number;
  min_height?: string | number;
  highway?: string;
  railway?: string;
  waterway?: string;
  natural?: string;
  water?: string;
  leisure?: string;
  landuse?: string;
  bridge?: string | boolean;
  tunnel?: string | boolean;
  amenity?: string;
  layer?: string | number;
  width?: string | number;
  gauge?: string | number;
  electrified?: string | boolean;
  surface?: string;
  nodes?: Array<string | number>;
  nodeIds?: Array<string | number>;
  _nodeIds?: Array<string | number>;
  _nodeIdsByPart?: Array<Array<string | number>>;
  _ringNodeIds?: Array<string | number>;
  [key: string]: unknown;
}

export interface RoadPortalConnectionSpec {
  roadFeatureId: string;
  sourceFeatureId: string;
  endpoint: 'start' | 'end';
  left: [number, number];
  right: [number, number];
}

/**
 * Rich metadata attached to every 3D geometry range / mesh / instance for universal hover & click inspection.
 */
export interface InspectableFeatureInfo {
  id: string;
  sourceFeatureId: string;
  sourceFeatureIds?: string[];
  portalConnections?: RoadPortalConnectionSpec[];
  name?: string;
  category: string; // e.g., 'Building', 'Road & Way', 'Terrain & Nature', 'Landuse & Zoning', 'Railway & Transit', 'Water', 'Barrier & Wall', '3D Tree & Landmark'
  cartoLabel: string; // Human-readable OSM Carto description
  primaryTag: string; // e.g., 'highway=track + tracktype=grade2'
  subtype: string;
  height?: number;
  heightFormatted?: string;
  levels?: number;
  width?: number;
  elevation?: number;
  layer?: number;
  isBridge?: boolean;
  isTunnel?: boolean;
  placementClassification?: InfrastructurePlacementClassification;
  type?: string; // Backward compatibility for buildingType
  amenity?: string;
  osmTags: Record<string, string | number | boolean>;
}

export interface BagRefClaim {
  sourceId: string;
  raw: string;
  role: 'feature' | 'building_relation' | 'multipolygon_outer';
}

export interface BuildingFeature {
  importedShell?: import('../world/BuildingShell').BuildingShell;
  /** Authoritative resolved physical geometry (3DBAG or procedural OSM) for downstream bounds, slicing, and entrance attachment. */
  physicalGeometry?: import('../world/BuildingShell').ResolvedBuildingPhysics;
  /** Preserved ref:bag identity evidence collected across ways, type=building relations, multipolygons, and outer ways before procedural filtering. */
  bagRefClaims?: BagRefClaim[];
  /** Deferred procedural OSM validity error when a ref:bag-bearing feature is retained until authoritative physical resolution completes. */
  proceduralInvalidReason?: string;
  roofPlan?: ReturnType<typeof import('../world/BuildingVolumes').dimensions>['roofPlan'];
  parentId?: string;
  association?: 'relation' | 'contained' | 'orphan' | 'ambiguous';
  incomplete?: boolean;
  liveClip?: number;
  fullFootprint?: [number, number][][];
  id: string;
  sourceFeatureId?: string;
  type: 'building';
  name?: string;
  footprint: [number, number][][]; // outer ring + optional hole rings in local meters [x, z]
  /** Verified per-vertex OSM node IDs for the outer ring when derived from a closed OSM way */
  outerRingOsmNodeIds?: (string | undefined)[];
  height: number; // meters
  minHeight: number; // meters from ground
  levels?: number;
  buildingType: string;
  buildingArchetype?: 'religious' | 'transit' | 'civic' | 'commercial' | 'industrial' | 'historic' | 'residential';
  isRoofOnly?: boolean;
  amenity?: string;
  cartoLabel?: string;
  primaryTag?: string;
  osmTags?: RawGeoJsonProperties;
}

export interface RoadFeature {
  id: string;
  sourceFeatureId?: string;
  sourceFeatureIds?: string[]; // All original source IDs contributing to this road (e.g. after chaining)
  type: 'road';
  name?: string;
  points: [number, number][]; // polyline points in local meters [x, z]
  nodeIds?: (string | number)[]; // OSM or topological node IDs for each point
  rawOsmNodeIds?: (string | undefined)[]; // Verified raw OSM node IDs per vertex
  roadClass: RoadClass;
  subtype?: string;
  width: number; // meters
  isBridge: boolean;
  isTunnel: boolean;
  layer: number;
  placementClassification?: InfrastructurePlacementClassification;
  cartoLabel?: string;
  primaryTag?: string;
  osmTags?: RawGeoJsonProperties;
}

export interface RailwayFeature {
  id: string;
  sourceFeatureId?: string;
  sourceFeatureIds?: string[]; // All original source IDs contributing to this railway
  type: 'railway';
  name?: string;
  points: [number, number][]; // polyline points in local meters [x, z]
  nodeIds?: (string | number)[]; // OSM or topological node IDs for each point
  rawOsmNodeIds?: (string | undefined)[]; // Verified raw OSM node IDs per vertex
  railwayType: RailwayType;
  width: number; // track bed width in meters
  isBridge: boolean;
  isTunnel: boolean;
  layer: number;
  placementClassification?: InfrastructurePlacementClassification;
  gauge?: number;
  electrified?: boolean;
  cartoLabel?: string;
  primaryTag?: string;
  osmTags?: RawGeoJsonProperties;
}

export interface WaterBodyFeature {
  id: string;
  sourceFeatureId?: string;
  type: 'water';
  name?: string;
  polygon: [number, number][][]; // outer ring + optional hole rings in local meters [x, z]
  waterType: WaterBodyType;
  isBridge?: boolean;
  isTunnel?: boolean;
  layer?: number;
  placementClassification?: InfrastructurePlacementClassification;
  intermittent?: boolean;
  seasonal?: boolean;
  cartoLabel?: string;
  primaryTag?: string;
  osmTags?: RawGeoJsonProperties;
}

export interface LinearWaterwayFeature {
  id: string;
  sourceFeatureId?: string;
  type: 'waterway';
  name?: string;
  points: [number, number][]; // polyline points in local meters [x, z]
  waterwayType: WaterwayType;
  width: number; // meters
  widthSource?: 'explicit_width' | 'estimated_width' | 'default';
  isBridge: boolean;
  isTunnel: boolean;
  layer: number;
  placementClassification?: InfrastructurePlacementClassification;
  intermittent?: boolean;
  seasonal?: boolean;
  cartoLabel?: string;
  primaryTag?: string;
  osmTags?: RawGeoJsonProperties;
}

export interface ParkFeature {
  id: string;
  sourceFeatureId?: string;
  type: 'park';
  name?: string;
  polygon: [number, number][][]; // outer ring + optional hole rings in local meters [x, z]
  subtype: string;
  physicalSurface?: string;
  surfaceRole?: 'physical_ground_cover' | 'functional_area' | 'paved_civic';
  has3DFoliage?: boolean;
  leafType?: 'broadleaved' | 'needleleaved' | 'mixed' | 'leafless';
  cartoLabel?: string;
  primaryTag?: string;
  osmTags?: RawGeoJsonProperties;
}

export interface LanduseFeature {
  id: string;
  sourceFeatureId?: string;
  type: 'landuse';
  name?: string;
  polygon: [number, number][][];
  landuseType: LanduseType;
  subtype?: string;
  physicalSurface?: string;
  surfaceRole?: 'physical_ground_cover' | 'functional_area' | 'paved_civic';
  cartoLabel?: string;
  primaryTag?: string;
  osmTags?: RawGeoJsonProperties;
}

export interface BarrierFeature {
  id: string;
  sourceFeatureId?: string;
  type: 'barrier';
  name?: string;
  points: [number, number][];
  /** Polygonal footprint (outer ring + optional holes) when geometryMode === 'polygonal_footprint' */
  polygon?: [number, number][][];
  nodeIds?: (string | number)[];
  rawOsmNodeIds?: (string | undefined)[];
  barrierType: BarrierType;
  geometryMode?:
    | 'open_linear'
    | 'closed_perimeter'
    | 'polygonal_footprint'
    | 'linear_bollard_row'
    | 'linear_gate';
  profileKind?:
    | 'solid_wall'
    | 'retaining_wall'
    | 'hedge'
    | 'fence_open'
    | 'guard_rail'
    | 'handrail'
    | 'chain'
    | 'kerb'
    | 'ditch'
    | 'jersey_barrier'
    | 'bollard_row'
    | 'linear_gate'
    | 'tree_row';
  materialBucket?:
    | 'hedge'
    | 'wall'
    | 'city_wall'
    | 'retaining_wall'
    | 'fence'
    | 'wood_fence'
    | 'guard_rail'
    | 'kerb'
    | 'ditch'
    | 'cliff';
  width: number;
  height: number;
  widthSource?: 'mapped' | 'default';
  heightSource?: 'mapped' | 'default';
  layer?: number;
  isBridge?: boolean;
  isTunnel?: boolean;
  placementClassification?: InfrastructurePlacementClassification;
  structuralContext?: BarrierStructuralContext;
  cartoLabel?: string;
  primaryTag?: string;
  osmTags?: RawGeoJsonProperties;
}

export interface PointLandmarkResolvedContext {
  baseY: number;
  yaw: number;
  offsetX?: number;
  offsetZ?: number;
  hostKind?: 'building' | 'road' | 'railway' | 'barrier' | 'platform' | 'ground';
  hostId?: string;
  associationMethod?: 'shared_osm_node' | 'spatial_proximity' | 'none';
  suppressedReason?:
    | 'underground'
    | 'concealed_indoor'
    | 'deduplicated_stop'
    | 'metadata_only'
    | 'excluded_non_physical';
  emitAttachedShelter?: boolean;
  emitAttachedBench?: boolean;
  emitAttachedBin?: boolean;
  resolvedSpanWidth?: number;
  hasCrossingMarkings?: boolean;
  crossingMarkingStyle?: 'zebra' | 'dashes' | 'dots' | 'lines' | 'surface';
  hasCrossingSignals?: boolean;
  isDwarfSignal?: boolean;
  hasLevelCrossingBarrier?: boolean;
  isExplicitDoor?: boolean;
  /** Entrance attachment outcome against the resolved building physical wall (TKT-056 WP6). */
  attachmentStatus?:
    | 'attached_physical_wall'
    | 'attached_osm_wall'
    | 'unresolved_distance'
    | 'ambiguous_host'
    | 'unassociated';
  /** Horizontal shift in meters applied when snapping an entrance to a resolved physical wall. */
  attachmentShiftM?: number;
  /** Physical geometry provider of the attached host building. */
  attachedProvider?: '3dbag' | 'osm';
}

export interface PointLandmarkFeature {
  id: string;
  sourceFeatureId?: string;
  /** Verified raw OSM node ID string (e.g. '45898349') when derived from an OSM node */
  rawOsmNodeId?: string;
  type: 'landmark';
  name?: string;
  position: [number, number]; // [x, z] in local meters
  landmarkType: LandmarkType;
  height: number;
  width?: number;
  heightSource?: 'mapped' | 'default';
  widthSource?: 'mapped' | 'default';
  layer?: number;
  isBridge?: boolean;
  isTunnel?: boolean;
  placementClassification?: InfrastructurePlacementClassification;
  physicalDomain?:
    | 'access_control'
    | 'building_entrance'
    | 'public_transport'
    | 'traffic_control'
    | 'street_furniture'
    | 'structural_landmark';
  representationMode?: 'physical_mesh' | 'metadata_only' | 'excluded_non_physical';
  representationReason?: string;
  resolvedContext?: PointLandmarkResolvedContext;
  leafType?: 'broadleaved' | 'needleleaved' | 'mixed' | 'leafless';
  cartoLabel?: string;
  primaryTag?: string;
  osmTags?: RawGeoJsonProperties;
}

// Retain SurfaceAreaFeature for backward compatibility if needed
export type SurfaceAreaFeature = WaterBodyFeature | ParkFeature;

export type MapFeature =
  | BuildingFeature
  | RoadFeature
  | RailwayFeature
  | WaterBodyFeature
  | LinearWaterwayFeature
  | ParkFeature
  | LanduseFeature
  | BarrierFeature
  | PointLandmarkFeature;

export interface FeatureDiagnosticBreakdown {
  count: number;
  sampleIds: string[];
}

export interface MapFeatureDiagnostics {
  /** 1. Total raw GeoJSON Feature objects received from source data */
  sourceFeaturesReceived: number;
  /** 2. Total source GeoJSON features successfully classified into a supported category */
  sourceFeaturesClassified: number;
  /** 3. Total source features whose geometry was valid and yielded parsed features */
  totalFeaturesParsed: number;
  /** 4. Total source features represented in the final 3D scene */
  sourceFeaturesRendered: number;
  /** 5. Total discrete Three.js meshes constructed in the scene graph */
  constructedMeshesCount: number;

  /** Counts of source features classified by category */
  parsedByCategory: {
    buildings: number;
    roads: number;
    railways: number;
    waterBodies: number;
    linearWaterways: number;
    parks: number;
    landuse: number;
    barriers?: number;
    landmarks?: number;
  };

  /** Parsed feature parts extracted during GeoJSON parsing (before 3D mesh generation) */
  parsedFeatureParts?: {
    total: number;
    byCategory: {
      buildings: number;
      roads: number;
      railways: number;
      waterBodies: number;
      linearWaterways: number;
      parks: number;
      landuse: number;
      barriers?: number;
      landmarks?: number;
    };
  };

  /** 3D geometry parts actually constructed in GeometryBuilder.buildScene() */
  geometryPartsGenerated: {
    total: number;
    byCategory: {
      buildings: number;
      roads: number;
      railways: number;
      waterBodies: number;
      linearWaterways: number;
      parks: number;
      landuse: number;
      barriers?: number;
      landmarks?: number;
    };
  };

  /** Features clipped or omitted at the loaded region boundary */
  featuresClippedByBoundary?: {
    clippedCount: number;
    omittedOutsideCount: number;
    sampleIds: string[];
  };

  /** Features completely removed by Boolean surface/carriageway subtraction */
  featuresFullySubtracted?: {
    count: number;
    sampleIds: string[];
  };

  /** Boolean clipping failures recorded during surface or road/path resolution */
  clippingFailures?: {
    count: number;
    sampleIds: string[];
  };

  /** Observable railway renderer fallback reason when graph mode falls back to legacy (Stage E3-A1) */
  railwayRendererFallback?: string;

  /** Count of classified features by human-readable OSM Carto subtype */
  cartoSubtypesCount?: Record<string, number>;

  /** Features skipped due to unsupported tags or non-linear infrastructure */
  skippedUnsupported: {
    total: number;
    byTag: Record<string, FeatureDiagnosticBreakdown>;
  };

  /** Features rejected due to malformed or degenerate coordinates */
  rejectedInvalid: {
    total: number;
    byReason: Record<string, FeatureDiagnosticBreakdown>;
  };

  /** Feature processing outcomes and lineage tracking */
  featureLineage?: {
    retainedCount: number;
    chainedGroupsCount: number;
    chainedFeaturesCount: number;
    deduplicatedCount: number;
    chainingMap: Record<string, string[]>; // compositeId -> constituent sourceFeatureIds
    deduplicatedMap: Record<string, string[]>; // canonicalId -> deduplicated duplicate sourceFeatureIds
  };

  /** Source features breakdown by GeoJSON geometry type */
  byGeometryType: {
    Point: number;
    MultiPoint: number;
    LineString: number;
    MultiLineString: number;
    Polygon: number;
    MultiPolygon: number;
    GeometryCollection: number;
    Unknown: number;
  };

  // Backward compatibility alias:
  totalFeaturesReceived: number;
  totalFeaturesRendered: number;

  /** Post-build planar polygon layering & Z-fighting validation report */
  planarValidation?: {
    isValid: boolean;
    totalPolygons: number;
    overlappingPairsChecked: number;
    conflictsResolved: number;
    minObservedSeparationMeters: number;
    maxStackDepth: number;
  };

  /** Semantic placement classification breakdown (Stage E4-T) */
  placementDiagnostics?: InfrastructurePlacementDiagnostics;

  /** Context-aware structural elevation breakdown for barriers & retaining walls (Stage E4-T2) */
  structuralContextDiagnostics?: StructuralContextDiagnostics;

  /** Conservative surface fallbacks applied to features with conflicting vertical tags (Stage E4-T2) */
  conflictingPlacementFallbacks?: {
    count: number;
    sampleIds: string[];
  };
}

export interface ProcessedMapData {
  regionName: string;
  centerLonLat: [number, number];
  bounds: {
    minX: number;
    maxX: number;
    minZ: number;
    maxZ: number;
    widthMeters: number;
    depthMeters: number;
  };
  buildings: BuildingFeature[];
  roads: RoadFeature[];
  railways: RailwayFeature[];
  waterBodies: WaterBodyFeature[];
  linearWaterways: LinearWaterwayFeature[];
  // For backward compatibility:
  water: WaterBodyFeature[];
  parks: ParkFeature[];
  landuse: LanduseFeature[];
  barriers: BarrierFeature[];
  landmarks: PointLandmarkFeature[];
  /** Non-destructive pre-deduplication and pre-chaining topology inputs (ADR-0009). */
  topologySource?: TopologySourceData;
  diagnostics: MapFeatureDiagnostics;
  stats: {
    totalBuildings: number;
    totalRoads: number;
    totalRoadSegments: number;
    totalRailways: number;
    totalRailwaySegments: number;
    totalWaterPolygons: number;
    totalLinearWaterways: number;
    totalParkPolygons: number;
    totalLandusePolygons: number;
    totalBarriers?: number;
    totalLandmarks?: number;
    areaKm2: number;
  };
}

export interface MapStyleTheme {
  id: 'tactical' | 'daylight' | 'dusk' | 'blueprint' | 'natural_daylight' | 'natural_cartographic' | 'natural_game';
  name: string;
  groundColor: string;
  gridColor: string;
  buildingWallColor: string;
  buildingRoofColor: string;
  buildingArchetypeColors?: {
    religious: { wall: string; roof: string };
    transit: { wall: string; roof: string };
    civic: { wall: string; roof: string };
    commercial: { wall: string; roof: string };
    industrial: { wall: string; roof: string };
    historic: { wall: string; roof: string };
  };
  waterColor: string;
  intermittentWaterColor?: string;
  parkColor: string;
  terrainColors?: Record<string, string>;
  surfaceColors?: Record<string, string>;
  foliageColors?: {
    trunk: string;
    broadleaved: string;
    needleleaved: string;
    leafless: string;
  };
  barrierColors?: {
    hedge: string;
    wall: string;
    city_wall: string;
    fence: string;
    cliff: string;
    retaining_wall?: string;
    wood_fence?: string;
    guard_rail?: string;
    kerb?: string;
    ditch?: string;
  };
  roadColors: Record<RoadClass, string>;
  railwayColors: {
    ballast: string;
    sleeper?: string;
    rail: string;
  };
  landuseColors: Record<string, string>;
  skyColor: string;
  fogColor: string;
  lightIntensity: number;
}
