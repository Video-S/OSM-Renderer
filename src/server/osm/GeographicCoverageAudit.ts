import { LocalBuildingAudit } from './LocalBuildingAudit';
import { LocalLandWaterAudit } from './LocalLandWaterAudit';
import { LocalPhysicalObjectsAudit } from './LocalPhysicalObjectsAudit';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  scanOsmPbfFile,
  type DecodedOsmNode,
  type DecodedOsmRelation,
  type DecodedOsmWay,
  type OsmPbfHeaderInfo,
} from './OsmPbfReader';
import { computePbfFileDigests } from './OverijsselIndexBuilder';
import {
  OVERIJSSEL_PBF_EXPECTED_BYTES,
  OVERIJSSEL_PBF_EXPECTED_SHA256,
  OVERIJSSEL_SNAPSHOT_ID,
} from './overijsselConfig';
import { isPointInOverijssel } from './overijsselBoundary';
import { classifyGeoJsonFeature } from '../../world/FeatureCatalogue';
import {
  classifyInfrastructurePlacement,
  createEmptyPlacementDiagnostics,
  recordPlacementInDiagnostics,
  type InfrastructurePlacementDiagnostics,
} from '../../world/InfrastructurePlacementClassifier';
import { RegionalVectorMapSqliteStore } from '../regionalMap/RegionalVectorMapSqliteStore';
import {
  classifyPhysicalBuilding,
  classifyPhysicalHighway,
  classifyPhysicalLandOrWater,
  hasConflictingPrimaryNonBuildingRelationTag,
  selectLandWaterPolygonLayerId,
  type ExcludedLandWaterReason,
  type PhysicalHighwayLayerId,
  type PhysicalLandWaterClassification,
} from '../regionalMap/RegionalVectorMapBuilder';
import {
  computePolygonAreaSqMeters,
  computePolylineLengthMeters,
  decodeRegionalLayerPayload,
  isRingEnclosedByOuterUtm,
  parseRegionalChunkIndexTuple,
  REGIONAL_VECTOR_LAYER_IDS,
  REGIONAL_VECTOR_LAYER_SPEC_BY_ID,
  RVMAP_MIN_PHYSICAL_BUILDING_AREA_SQM,
  RVMAP_MIN_PHYSICAL_HOLE_AREA_SQM,
  RVMAP_MIN_PHYSICAL_LAND_AREA_SQM,
  RVMAP_MIN_PHYSICAL_WATER_AREA_SQM,
  RVMAP_MIN_PHYSICAL_WATERWAY_LENGTH_METERS,
  simplifyBuildingPolygonSafelyUtm,
  simplifyBuildingRingSafelyUtm,
  simplifyLandWaterPolygonSafelyUtm,
  type RegionalVectorFeature,
  type RegionalVectorLayerId,
  type RegionalVectorOmittedCounts,
} from '../../world/regionalMap/RegionalVectorMapContract';
import { TilePackSqliteStore } from '../tiles/TilePackSqliteStore';
import type { RegionalMosaicIndex } from '../../world/tiling/RegionalMosaicPlan';
import { geoToUtm32N, utm32NToGeo } from '../../world/tiling/RegionalProjection';

export const GEOGRAPHIC_AUDIT_SCHEMA_VERSION = '1.0.0';

export type CoverageState =
  | 'supported'
  | 'partially_supported'
  | 'unsupported'
  | 'incorrect'
  | 'intentionally_excluded'
  | 'unverified';

export type EvidenceBasis =
  | 'empirical_full_dataset'
  | 'empirical_subregion_pack'
  | 'implementation_and_tests'
  | 'unverified';

export type SemanticDataState =
  | 'available'
  | 'preserved'
  | 'transformed'
  | 'discarded'
  | 'missing_from_source'
  | 'requires_inference';

export type InputAvailabilityStatus = 'available' | 'unavailable' | 'incompatible' | 'error';

export type FindingSeverity = 'critical' | 'high' | 'medium' | 'low';

export type FindingCategory =
  | 'builder_defect'
  | 'runtime_defect'
  | 'pipeline_gap'
  | 'source_data_deficiency'
  | 'deliberate_policy'
  | 'topology_boundary_limitation';

export interface RepresentativeElementSample {
  id: string;
  lonLat?: [number, number];
  summary?: string;
}

export interface CountWithSamples {
  count: number;
  samples: RepresentativeElementSample[];
}

export interface InputAssetReport {
  role: 'pbf_source' | 'sqlite_index' | 'local_3d_mosaic' | 'regional_2d_pack';
  requestedPath: string | null;
  resolvedPath: string | null;
  status: InputAvailabilityStatus;
  fileSizeBytes: number | null;
  snapshotId: string | null;
  sourceSha256: string | null;
  matchesCanonicalSnapshot: boolean | null;
  coverageScope: 'full_overijssel' | 'subregion_twente' | 'synthetic_or_custom' | 'unknown';
  notes: string[];
}

export interface NamedCountEntry {
  key: string;
  count: number;
  samples?: string[];
}

export interface GeographicBoundsSummary {
  minLon: number;
  maxLon: number;
  minLat: number;
  maxLat: number;
}

export interface PbfSourceInventory {
  fileSizeBytes: number;
  sha256: string;
  md5: string;
  matchesCanonicalBytes: boolean;
  matchesCanonicalSha256: boolean;
  header: OsmPbfHeaderInfo;
  metadataDroppedByReader: string[];
  rawElementCounts: {
    nodesTotal: number;
    taggedNodes: number;
    untaggedNodes: number;
    waysTotal: number;
    taggedWays: number;
    untaggedWays: number;
    closedWays: number;
    openWays: number;
    degenerateWays: number;
    relationsTotal: number;
    taggedRelations: number;
    untaggedRelations: number;
  };
  geometryBreakdown: Record<string, number>;
  relationTypeCounts: NamedCountEntry[];
  invalidElements: {
    nonFiniteNodes: CountWithSamples;
    degenerateWays: CountWithSamples;
    emptyRelations: CountWithSamples;
    multipolygonsWithoutOuter: CountWithSamples;
    selfReferentialRelations: CountWithSamples;
  };
  geographicDistribution: {
    bounds: GeographicBoundsSummary | null;
    taggedNodesInsideOverijssel: number;
    taggedNodesOutsideOverijssel: number;
    gridCellResolutionDeg: number;
    populatedGridCells: number;
  };
  tagKeysTotalObserved: number;
  topTagKeys: NamedCountEntry[];
  topTagValues: NamedCountEntry[];
  topFeatureCombinations: NamedCountEntry[];
  primaryKeyCounts: Record<string, number>;
}

export interface RegionalBuildingRiskDiagnostics {
  physicalBuildingClosedWays: number;
  physicalBuildingMultipolygonRelations: number;
  logicalPhysicalBuildingsEstimate: number;
  duplicateTaggedBuildingMultipolygonOuters: CountWithSamples;
  outerOnlyTaggedBuildingMultipolygons: CountWithSamples;
  highwayPlusBuildingOverlapWays: CountWithSamples;
  barrierPlusArchitecturalOverlapWays: CountWithSamples;
  standaloneBuildingParts: CountWithSamples;
  typeBuildingRelations: CountWithSamples;
  nonPhysicalBuildingWays: CountWithSamples;
  nonPhysicalBuildingRelations: CountWithSamples;
  chimneyOrObeliskWaysWithoutBuildingTag: CountWithSamples;
  openOrDegenerateBuildingWays: CountWithSamples;
  unindexedBuildingWays: CountWithSamples;
  waysWithMissingNodeRefs: CountWithSamples;
  buildingsStraddling4096mChunkBoundary: CountWithSamples;
}

export interface SemanticNavigationObservedCounts {
  entranceNodes: number;
  doorNodes: number;
  barrierNodes: number;
  barrierOpenWays: number;
  barrierClosedWays: number;
  accessTaggedElements: number;
  footTaggedElements: number;
  bicycleTaggedElements: number;
  motorVehicleTaggedElements: number;
  hgvTaggedElements: number;
  onewayTaggedWays: number;
  turnLanesTaggedWays: number;
  turnRestrictionRelations: number;
  surfaceTaggedWays: number;
  smoothnessTaggedWays: number;
  inclineTaggedWays: number;
  widthTaggedWays: number;
  lanesTaggedWays: number;
  maxspeedTaggedWays: number;
  maxheightTaggedWays: number;
  maxweightTaggedWays: number;
  bridgeTaggedWays: number;
  tunnelTaggedWays: number;
  layerTaggedElements: number;
  coveredTaggedWays: number;
  cuttingTaggedWays: number;
  sidewalkTaggedWays: number;
  cyclewayTaggedWays: number;
  highwayCrossingNodes: number;
  railwayLevelCrossingNodes: number;
  railwaySwitchNodes: number;
  parkingAreas: number;
  parkingNodes: number;
  serviceRoads: number;
  addressHousenumberElements: number;
  roofShapeTaggedBuildings: number;
  buildingLevelsTaggedBuildings: number;
  heightTaggedBuildings: number;
  minHeightTaggedBuildings: number;
  indoorOrLevelTaggedElements: number;
}

export interface SqliteIndexInventory {
  metadata: Record<string, string>;
  tableRowCounts: {
    nodes: number;
    taggedNodeRtree: number;
    ways: number;
    wayRtree: number;
    relations: number;
    relationRtree: number;
  };
  unindexedElements: {
    taggedNodesMissingFromRtree: CountWithSamples;
    waysMissingFromRtree: CountWithSamples;
    relationsMissingFromRtree: CountWithSamples;
    relationsWithUnresolvedMembers: CountWithSamples;
    waysWithMissingNodeRefs: CountWithSamples;
  };
  rawVsLogicalCounts: {
    rawTaggedNodes: number;
    rawWays: number;
    rawTaggedWays: number;
    rawUntaggedWays: number;
    rawRelations: number;
    multipolygonRelations: number;
    multipolygonMemberWayRefsUnique: number;
    untaggedMultipolygonMemberWays: number;
    buildingRelations: number;
    logicalStandaloneBuildingWays: number;
    logicalMultipolygonBuildings: number;
    logicalBuildingsTotalEstimate: number;
  };
  local3dCatalogueSimulation: {
    byCategory: Record<string, number>;
    unsupportedTotal: number;
    unsupportedCollapsedAsUntaggedCount: number;
    unsupportedCollapsedAsUntaggedTopKeys: NamedCountEntry[];
    topUnsupportedTags: NamedCountEntry[];
    placementDiagnostics: InfrastructurePlacementDiagnostics;
  };
  regionalBuildingDiagnostics: RegionalBuildingRiskDiagnostics;
  semanticNavigationCounts: SemanticNavigationObservedCounts;
  tagKeysTotalObserved: number;
  topTagKeys: NamedCountEntry[];
  topTagValues: NamedCountEntry[];
  topFeatureCombinations: NamedCountEntry[];
  primaryKeyCounts: Record<string, number>;
  geographicDistribution: {
    bounds: GeographicBoundsSummary | null;
    taggedNodesInsideOverijssel: number;
    taggedNodesOutsideOverijssel: number;
    gridCellResolutionDeg: number;
    populatedGridCells: number;
  };
}

export interface PbfVsIndexDiscrepancyReport {
  compared: boolean;
  reasonIfNotCompared: string | null;
  snapshotShaMatches: boolean | null;
  nodeCountDelta: number;
  taggedNodeCountDelta: number;
  wayCountDelta: number;
  relationCountDelta: number;
  waysDroppedFromSpatialRtree: number;
  relationsDroppedFromSpatialRtree: number;
  metadataDroppedAtIngestion: string[];
  queryBBoxLimitations: string[];
  discrepancies: string[];
}

export interface BakedLocalMosaicAudit {
  mosaicPath: string;
  snapshotId: string;
  sourceSha256: string;
  regionName: string;
  tileSizeMeters: number;
  gridCols: number;
  gridRows: number;
  shardCount: number;
  totalTiles: number;
  nonEmptyTiles: number;
  emptyTiles: number;
  totalFeaturesInManifest: number;
  totalTriangles: number;
  totalVertices: number;
  totalCompressedBytes: number;
  totalRawBytes: number;
  buildingVolumes?: ReturnType<LocalBuildingAudit['report']>;
  landAndWater?: ReturnType<LocalLandWaterAudit['report']>;
  physicalObjects?: ReturnType<LocalPhysicalObjectsAudit['report']>;
  sampledTilesDecoded: number;
  sampledFeatureInfosTotal: number;
  sampledFeaturesByCategory: Record<string, number>;
  sampledFeaturesWithOsmTags: number;
  sampledFeaturesWithPlacementClassification: number;
  sampledFeaturesWithExplicitSourceId: number;
  sampledTopOsmTagKeys: NamedCountEntry[];
  coverageNote: string;
}

export interface BakedRegionalMapAudit {
  packPath: string;
  schemaVersion: string;
  extentAwareChunks: boolean;
  regionId: string;
  regionName: string;
  snapshotId: string;
  sourceSha256: string;
  snapshotMode: string;
  fileSizeBytes: number;
  totalFeatures: number;
  totalVertices: number;
  layerFeatureCounts: Record<string, number>;
  omittedCounts: RegionalVectorOmittedCounts;
  buildingsEmpirical: {
    buildingsMajorCount: number;
    buildingsDetailCount: number;
    buildingsDetailChunkCount: number;
    totalBuildingFeatures: number;
    wayBuildingFeatures: number;
    relationBuildingFeatures: number;
    multipolygonBuildingFeatures: number;
    buildingFeaturesWithHoles: number;
    totalBuildingHoles: number;
    incompleteBuildingRelations: number;
    duplicateBuildingFeatureIds: CountWithSamples;
    buildingsDetailStraddlingChunkBounds: CountWithSamples;
    chunkExtentViolations: CountWithSamples;
    areaBucketsSqMeters: {
      lt10: number;
      b10to100: number;
      b100to400: number;
      b400to2000: number;
      gte2000: number;
    };
    buildingTagKeysPreserved: NamedCountEntry[];
    nonPositiveAreaFeatures: number;
  };
  coverageNote: string;
}

export interface RegionalBuildingCompletenessAudit {
  regionId: string;
  packSchemaVersion: string;
  extentAwareChunks: boolean;
  sourceRegionCounts: {
    standaloneClosedBuildingWayCandidates: number;
    multipolygonBuildingRelationCandidates: number;
    suppressedMultipolygonOuterWays: number;
    nonPhysicalBuildingWays: number;
    nonPhysicalBuildingRelations: number;
    openOrDegenerateBuildingWays: number;
  };
  accountedExclusions: {
    missingNodeRefsOmitted: number;
    incompleteBuildingRelationsOmitted: number;
    subMinAreaOmitted: number;
    invalidSourceTopologyOmitted: number;
  };
  outputCounts: {
    buildingsMajorEmitted: number;
    buildingsDetailEmitted: number;
    totalEmittedBuildingFeatures: number;
    emittedWays: number;
    emittedRelations: number;
  };
  reconciliation: {
    expectedEmittedCount: number;
    actualEmittedCount: number;
    unexplainedMissingBuildings: CountWithSamples;
    unexplainedExtraBuildings: CountWithSamples;
    duplicateMultipolygonOuterEmissions: CountWithSamples;
    chunkExtentViolations: CountWithSamples;
    reconciledCleanly: boolean;
  };
}

export interface RegionalTransportCompletenessAudit {
  regionId: string;
  packSchemaVersion: string;
  extentAwareChunks: boolean;
  sourceRegionCounts: {
    highwayWayCandidates: number;
    highwayAreaMultipolygonCandidates: number;
    sourceHighwaysByValue: NamedCountEntry[];
  };
  accountedExclusions: {
    nonPhysicalLifecycleOmitted: number;
    constructionOmitted: number;
    indoorCorridorsOmitted: number;
    nonLinearHighwayTagsOmitted: number;
    suppressedHighwayAreaOuterWays: number;
    missingNodeRefsOmitted: number;
    degenerateZeroLengthOrAreaOmitted: number;
    incompleteHighwayAreaRelationsOmitted: number;
    invalidSourceTopologyOmitted: number;
  };
  outputCounts: {
    emittedByLayer: Record<PhysicalHighwayLayerId, number>;
    emittedByKind: NamedCountEntry[];
    totalEmittedHighwayFeatures: number;
    emittedHighwayWays: number;
    emittedHighwayRelations: number;
    emittedPedestrianAndServiceAreas: number;
    emittedClosedLoops: number;
    emittedGradeSeparated: {
      elevated: number;
      undergroundTunnel: number;
      coveredPassage: number;
      openCutting: number;
      nonZeroLayer: number;
    };
  };
  chunkDiagnostics: {
    transportLocalChunkCount: number;
    transportPathsChunkCount: number;
    straddlingNominalChunkBounds: CountWithSamples;
    chunkExtentViolations: CountWithSamples;
  };
  representativeInspectionSamples: {
    residential: RepresentativeElementSample[];
    pedestrianAreas: RepresentativeElementSample[];
    serviceAndDriveways: RepresentativeElementSample[];
    tracks: RepresentativeElementSample[];
    cyclewaysAndFootways: RepresentativeElementSample[];
    gradeSeparated: RepresentativeElementSample[];
  };
  reconciliation: {
    expectedEmittedCount: number;
    actualEmittedCount: number;
    unexplainedMissingTransport: CountWithSamples;
    unexplainedExtraTransport: CountWithSamples;
    duplicateTransportFeatureIds: CountWithSamples;
    chunkExtentViolations: CountWithSamples;
    reconciledCleanly: boolean;
  };
}

export type RegionalLandWaterLayerId =
  | 'land_water_overview'
  | 'land_regional'
  | 'land_local'
  | 'land_detail'
  | 'water_overview'
  | 'water_regional'
  | 'water_detail';

export interface RegionalLandWaterCompletenessAudit {
  regionId: string;
  packSchemaVersion: string;
  extentAwareChunks: boolean;
  sourceRegionCounts: {
    landWaterWayCandidates: number;
    landWaterMultipolygonCandidates: number;
    sourceCategoriesByKind: NamedCountEntry[];
  };
  accountedExclusions: {
    nonPhysicalLifecycleOmitted: number;
    buriedCulvertsOmitted: number;
    nonSurfaceOrStallParkingOmitted: number;
    suppressedLandWaterOuterWays: number;
    missingNodeRefsOmitted: number;
    degenerateAreaOrLengthOmitted: number;
    incompleteLandWaterRelationsOmitted: number;
    largeRelationsMemberLimitOmitted: number;
    invalidSourceTopologyOmitted: number;
  };
  outputCounts: {
    emittedByLayer: Record<RegionalLandWaterLayerId, number>;
    emittedByKind: NamedCountEntry[];
    totalEmittedLandFeatures: number;
    totalEmittedWaterBodyFeatures: number;
    totalEmittedSurfaceWaterwayFeatures: number;
    totalEmittedLandWaterFeatures: number;
    emittedWays: number;
    emittedRelations: number;
    emittedMultipolygonsWithHoles: number;
    totalPreservedHoles: number;
    emittedIntermittentFeatures: number;
    smallAreasOmittedInPackMetadata: number;
    simplificationFallbacksInPackMetadata: number;
  };
  chunkDiagnostics: {
    landLocalChunkCount: number;
    landDetailChunkCount: number;
    waterDetailChunkCount: number;
    straddlingNominalChunkBounds: CountWithSamples;
    chunkExtentViolations: CountWithSamples;
  };
  representativeInspectionSamples: {
    urbanParks: RepresentativeElementSample[];
    agricultural: RepresentativeElementSample[];
    forests: RepresentativeElementSample[];
    smallPonds: RepresentativeElementSample[];
    surfaceWaterways: RepresentativeElementSample[];
    intermittentWater: RepresentativeElementSample[];
    surfaceParkingAndCivic: RepresentativeElementSample[];
    chunkBoundaryStraddlers: RepresentativeElementSample[];
  };
  reconciliation: {
    expectedEmittedCount: number;
    actualEmittedCount: number;
    unexplainedMissingLandWater: CountWithSamples;
    unexplainedExtraLandWater: CountWithSamples;
    duplicateLandWaterFeatureIds: CountWithSamples;
    chunkExtentViolations: CountWithSamples;
    reconciledCleanly: boolean;
  };
}

export interface StageCoverageAssessment {
  state: CoverageState;
  evidenceBasis: EvidenceBasis;
  rationale: string;
}

export interface CoverageMatrixRow {
  categoryId: string;
  categoryLabel: string;
  osmTagSummary: string;
  rawElementCount: number | null;
  logicalFeatureCount: number | null;
  representativeIds: string[];
  stages: {
    source: StageCoverageAssessment;
    indexed: StageCoverageAssessment;
    semanticPreservation: StageCoverageAssessment;
    local3dLive: StageCoverageAssessment;
    local3dBaked: StageCoverageAssessment;
    regional2d: StageCoverageAssessment;
  };
  lossStage: string;
  semanticNavigationRelevance: 'high' | 'medium' | 'low' | 'none';
  notes: string;
}

export interface SemanticNavigationDomainAssessment {
  domainId: string;
  label: string;
  sourceDataState: SemanticDataState;
  indexedState: SemanticDataState;
  local3dPipelineState: SemanticDataState;
  regional2dState: SemanticDataState;
  mappedFacts: string;
  processingAssumptions: string;
  observedCounts: Record<string, number> | null;
  worldBuilderImplications: string;
}

export interface PrioritizedAuditFinding {
  id: string;
  title: string;
  severity: FindingSeverity;
  category: FindingCategory;
  scopeType: 'systematic' | 'feature_specific';
  pipelineStage: string;
  prevalence: {
    count: number | null;
    denominator: number | null;
    basis: EvidenceBasis;
    summary: string;
  };
  representativeSamples: RepresentativeElementSample[];
  evidence: string;
  impact: {
    local3d: string;
    regional2d: string;
    semantic: string;
    navigation: string;
  };
  recommendedSuccessorScope: string;
  remainingUncertainty: string;
}

export interface GeographicCoverageAuditReport {
  schemaVersion: string;
  ticketId: 'TKT-047';
  generatedAtIso: string;
  canonicalTarget: {
    snapshotId: string;
    expectedPbfSha256: string;
    expectedPbfBytes: number;
  };
  inputs: {
    pbfSource: InputAssetReport;
    sqliteIndex: InputAssetReport;
    local3dMosaic: InputAssetReport;
    regional2dPack: InputAssetReport;
  };
  evidenceSummary: {
    hasFullOverijsselPbf: boolean;
    hasFullOverijsselIndex: boolean;
    hasBakedLocal3dMosaic: boolean;
    hasBakedRegional2dPack: boolean;
    empiricalFullOverijsselRenderingVerified: boolean;
    unverifiedAreas: string[];
  };
  pbfInventory: PbfSourceInventory | null;
  sqliteInventory: SqliteIndexInventory | null;
  pbfVsIndexDiscrepancies: PbfVsIndexDiscrepancyReport;
  bakedLocalMosaic: BakedLocalMosaicAudit | null;
  bakedRegionalMap: BakedRegionalMapAudit | null;
  regionalBuildingCompleteness: RegionalBuildingCompletenessAudit | null;
  regionalTransportCompleteness: RegionalTransportCompletenessAudit | null;
  regionalLandWaterCompleteness: RegionalLandWaterCompletenessAudit | null;
  coverageMatrix: CoverageMatrixRow[];
  semanticNavigationAssessment: SemanticNavigationDomainAssessment[];
  findingsRegister: PrioritizedAuditFinding[];
}

export interface GeographicCoverageAuditOptions {
  pbfPath?: string | null;
  indexPath?: string | null;
  localMosaicPath?: string | null;
  regionalMapPath?: string | null;
  allowCustomSnapshot?: boolean;
  maxRepresentativeIds?: number;
  topTagKeysLimit?: number;
  topTagValuesLimit?: number;
  topCombinationsLimit?: number;
  localMosaicMaxSampleTiles?: number;
  generatedAtIso?: string;
  onProgress?: (message: string) => void;
}

// ============================================================================
// Constants & Shared Feature-Classification Helpers
// ============================================================================

const MAX_TRACKED_TAG_KEYS = 4096;
const MAX_TRACKED_TAG_VALUES = 8192;
const MAX_TRACKED_COMBINATIONS = 8192;
const GRID_CELL_RES_DEG = 0.1;

/**
 * Curated OSM keys whose `key=value` distribution is bounded and directly defines
 * geographic features, cartography, or navigation semantics. Free-text/ID keys
 * (`name`, `addr:housenumber`, `ref`, `source`, `bag:*`, etc.) are counted by key
 * frequency without exploding JS memory on millions of unique values.
 */
const FEATURE_VALUE_KEYS = new Set<string>([
  'building',
  'building:part',
  'highway',
  'railway',
  'waterway',
  'natural',
  'landuse',
  'leisure',
  'amenity',
  'barrier',
  'entrance',
  'door',
  'man_made',
  'shop',
  'tourism',
  'historic',
  'military',
  'aeroway',
  'power',
  'public_transport',
  'sport',
  'craft',
  'healthcare',
  'office',
  'place',
  'boundary',
  'type',
  'route',
  'restriction',
  'surface',
  'smoothness',
  'access',
  'foot',
  'bicycle',
  'motor_vehicle',
  'hgv',
  'oneway',
  'bridge',
  'tunnel',
  'covered',
  'cutting',
  'location',
  'parking',
  'service',
  'sidewalk',
  'cycleway',
  'crossing',
  'kerb',
  'tactile_paving',
  'wheelchair',
  'lit',
  'roof:shape',
  'indoor',
  'area',
  'water',
  'wetland',
  'leaf_type',
  'traffic_calming',
  'junction',
  'footway',
  'tracktype',
  'usage',
  'electrified',
  'gauge',
  'intermittent',
]);

/**
 * Primary feature-defining keys used in deterministic priority order to group
 * elements into an empirical dataset-derived taxonomy (never limited to keys
 * supported by existing renderers).
 */
const PRIMARY_FEATURE_KEYS: readonly string[] = [
  'building',
  'building:part',
  'highway',
  'railway',
  'waterway',
  'barrier',
  'entrance',
  'door',
  'natural',
  'landuse',
  'leisure',
  'amenity',
  'man_made',
  'power',
  'public_transport',
  'shop',
  'tourism',
  'historic',
  'military',
  'aeroway',
  'office',
  'craft',
  'healthcare',
  'sport',
  'place',
  'boundary',
  'route',
  'restriction',
  'indoor',
  'traffic_sign',
  'advertising',
  'telecom',
  'pipeline',
  'club',
  'emergency',
  'seamark:type',
  'addr:housenumber',
];

const SECONDARY_QUALIFIER_KEYS: readonly string[] = [
  'bridge',
  'tunnel',
  'covered',
  'oneway',
  'access',
  'surface',
  'service',
  'parking',
  'crossing',
  'area',
  'water',
  'restriction',
  'type',
];

const NON_PHYSICAL_BUILDING_VALUES = new Set<string>([
  'no',
  'demolished',
  'razed',
  'removed',
  'destroyed',
  'proposed',
  'planned',
]);

const REGIONAL_ARCHITECTURAL_MAN_MADE = new Set<string>([
  'tower',
  'silo',
  'storage_tank',
  'bunker_silo',
  'lighthouse',
  'windmill',
  'water_tower',
]);

function isRegionalPhysicalBuilding(
  tags: Record<string, string>
): 'valid' | 'non_physical' | null {
  const rawBuilding = tags.building?.trim().toLowerCase() ?? '';
  if (rawBuilding) {
    return NON_PHYSICAL_BUILDING_VALUES.has(rawBuilding) ? 'non_physical' : 'valid';
  }
  const isArch =
    tags.amenity === 'shelter' ||
    tags.aeroway === 'terminal' ||
    tags.aeroway === 'hangar' ||
    tags.historic === 'castle' ||
    tags.historic === 'fort' ||
    tags.historic === 'manor' ||
    tags.historic === 'city_gate' ||
    tags.military === 'bunker' ||
    Boolean(tags.man_made && REGIONAL_ARCHITECTURAL_MAN_MADE.has(tags.man_made.toLowerCase()));
  return isArch ? 'valid' : null;
}

function emptyCountWithSamples(): CountWithSamples {
  return { count: 0, samples: [] };
}

function recordCountSample(
  bucket: CountWithSamples,
  sample: RepresentativeElementSample,
  maxSamples: number
): void {
  bucket.count += 1;
  if (bucket.samples.length < maxSamples) {
    bucket.samples.push(sample);
  }
}

function incrementBoundedMap(
  map: Map<string, number>,
  key: string,
  maxEntries: number
): void {
  const prev = map.get(key);
  if (prev !== undefined) {
    map.set(key, prev + 1);
  } else if (map.size < maxEntries) {
    map.set(key, 1);
  }
}

function incrementBoundedSampledMap(
  map: Map<string, { count: number; samples: string[] }>,
  key: string,
  sampleId: string,
  maxEntries: number,
  maxSamples: number
): void {
  const prev = map.get(key);
  if (prev !== undefined) {
    prev.count += 1;
    if (prev.samples.length < maxSamples) {
      prev.samples.push(sampleId);
    }
  } else if (map.size < maxEntries) {
    map.set(key, { count: 1, samples: [sampleId] });
  }
}

function mapToSortedNamedCounts(
  map: Map<string, number>,
  limit: number
): NamedCountEntry[] {
  return Array.from(map.entries())
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .slice(0, limit)
    .map(([key, count]) => ({ key, count }));
}

function sampledMapToSortedNamedCounts(
  map: Map<string, { count: number; samples: string[] }>,
  limit: number
): NamedCountEntry[] {
  return Array.from(map.entries())
    .sort((a, b) => b[1].count - a[1].count || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .slice(0, limit)
    .map(([key, val]) => ({ key, count: val.count, samples: val.samples }));
}

function derivePrimaryKey(tags: Record<string, string>): string {
  for (const k of PRIMARY_FEATURE_KEYS) {
    if (tags[k] !== undefined && tags[k] !== '') {
      return k;
    }
  }
  const keys = Object.keys(tags).sort();
  return keys.length > 0 ? keys[0] : 'untagged';
}

function deriveFeatureCombinationSignature(
  tags: Record<string, string>,
  geomPrefix: 'node' | 'way[open]' | 'way[closed]' | 'relation'
): string {
  const parts: string[] = [];
  if (geomPrefix === 'relation' && tags.type) {
    parts.push(`type=${tags.type.trim().toLowerCase()}`);
  }
  const primaryFound: string[] = [];
  for (const k of PRIMARY_FEATURE_KEYS) {
    const raw = tags[k];
    if (raw !== undefined && raw !== '') {
      const val = FEATURE_VALUE_KEYS.has(k) ? raw.trim().toLowerCase() : '*';
      primaryFound.push(`${k}=${val}`);
      if (primaryFound.length >= 2) break;
    }
  }
  if (primaryFound.length === 0) {
    const firstKey = Object.keys(tags).sort()[0];
    if (firstKey) {
      const val = FEATURE_VALUE_KEYS.has(firstKey)
        ? String(tags[firstKey]).trim().toLowerCase()
        : '*';
      primaryFound.push(`${firstKey}=${val}`);
    } else {
      primaryFound.push('untagged');
    }
  }
  parts.push(...primaryFound);

  // Append at most 1 salient secondary semantic qualifier if not already included
  for (const sk of SECONDARY_QUALIFIER_KEYS) {
    if (sk === 'type' && geomPrefix === 'relation') continue;
    const raw = tags[sk];
    if (raw === undefined || raw === '') continue;
    const lower = raw.trim().toLowerCase();
    if (lower === 'no' || lower === 'false' || lower === '0') continue;
    if (parts.some((p) => p.startsWith(`${sk}=`))) continue;
    parts.push(`${sk}=${lower}`);
    break;
  }

  return `${geomPrefix}:${parts.join('+')}`;
}

function updateGeoBounds(
  bounds: GeographicBoundsSummary | null,
  lon: number,
  lat: number
): GeographicBoundsSummary {
  if (!bounds) {
    return { minLon: lon, maxLon: lon, minLat: lat, maxLat: lat };
  }
  if (lon < bounds.minLon) bounds.minLon = lon;
  if (lon > bounds.maxLon) bounds.maxLon = lon;
  if (lat < bounds.minLat) bounds.minLat = lat;
  if (lat > bounds.maxLat) bounds.maxLat = lat;
  return bounds;
}

function recordGridCell(cells: Set<string>, lon: number, lat: number): void {
  const gx = Math.floor(lon / GRID_CELL_RES_DEG);
  const gy = Math.floor(lat / GRID_CELL_RES_DEG);
  cells.add(`${gx}:${gy}`);
}

function parseTagsJson(raw: string | null): Record<string, string> | null {
  if (!raw || raw === '{}' || raw === 'null') return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object') return null;
    const out: Record<string, string> = {};
    let hasAny = false;
    for (const [k, v] of Object.entries(parsed)) {
      if (v !== undefined && v !== null) {
        out[k] = String(v);
        hasAny = true;
      }
    }
    return hasAny ? out : null;
  } catch {
    return null;
  }
}

function recordSemanticNavTags(
  counts: SemanticNavigationObservedCounts,
  tags: Record<string, string>,
  elementKind: 'node' | 'open_way' | 'closed_way' | 'relation'
): void {
  if (elementKind === 'node') {
    if (tags.entrance) counts.entranceNodes += 1;
    if (tags.door) counts.doorNodes += 1;
    if (tags.barrier) counts.barrierNodes += 1;
    if (tags.highway === 'crossing') counts.highwayCrossingNodes += 1;
    if (tags.railway === 'level_crossing') counts.railwayLevelCrossingNodes += 1;
    if (tags.railway === 'switch') counts.railwaySwitchNodes += 1;
    if (tags.amenity === 'parking') counts.parkingNodes += 1;
  } else if (elementKind === 'open_way' || elementKind === 'closed_way') {
    if (tags.barrier) {
      if (elementKind === 'closed_way') counts.barrierClosedWays += 1;
      else counts.barrierOpenWays += 1;
    }
    if (tags.oneway) counts.onewayTaggedWays += 1;
    if (tags['turn:lanes'] || tags['turn:lanes:forward'] || tags['turn:lanes:backward']) {
      counts.turnLanesTaggedWays += 1;
    }
    if (tags.surface) counts.surfaceTaggedWays += 1;
    if (tags.smoothness) counts.smoothnessTaggedWays += 1;
    if (tags.incline) counts.inclineTaggedWays += 1;
    if (tags.width) counts.widthTaggedWays += 1;
    if (tags.lanes) counts.lanesTaggedWays += 1;
    if (tags.maxspeed) counts.maxspeedTaggedWays += 1;
    if (tags.maxheight || tags['maxheight:physical']) counts.maxheightTaggedWays += 1;
    if (tags.maxweight) counts.maxweightTaggedWays += 1;
    if (tags.bridge && tags.bridge !== 'no') counts.bridgeTaggedWays += 1;
    if (tags.tunnel && tags.tunnel !== 'no') counts.tunnelTaggedWays += 1;
    if (tags.covered && tags.covered !== 'no') counts.coveredTaggedWays += 1;
    if (tags.cutting && tags.cutting !== 'no') counts.cuttingTaggedWays += 1;
    if (tags.sidewalk || tags['sidewalk:left'] || tags['sidewalk:right'] || tags['sidewalk:both']) {
      counts.sidewalkTaggedWays += 1;
    }
    if (tags.cycleway || tags['cycleway:left'] || tags['cycleway:right'] || tags['cycleway:both']) {
      counts.cyclewayTaggedWays += 1;
    }
    if (tags.highway === 'service') counts.serviceRoads += 1;
    if (elementKind === 'closed_way' && (tags.amenity === 'parking' || tags.parking)) {
      counts.parkingAreas += 1;
    }
    if (tags.building && tags.building !== 'no') {
      if (tags['roof:shape']) counts.roofShapeTaggedBuildings += 1;
      if (tags['building:levels']) counts.buildingLevelsTaggedBuildings += 1;
      if (tags.height) counts.heightTaggedBuildings += 1;
      if (tags.min_height || tags['building:min_level']) counts.minHeightTaggedBuildings += 1;
    }
  } else if (elementKind === 'relation') {
    if (tags.type === 'restriction' || tags.restriction) {
      counts.turnRestrictionRelations += 1;
    }
    if (tags.amenity === 'parking' || tags.parking) {
      counts.parkingAreas += 1;
    }
    if (tags.building && tags.building !== 'no') {
      if (tags['roof:shape']) counts.roofShapeTaggedBuildings += 1;
      if (tags['building:levels']) counts.buildingLevelsTaggedBuildings += 1;
      if (tags.height) counts.heightTaggedBuildings += 1;
      if (tags.min_height || tags['building:min_level']) counts.minHeightTaggedBuildings += 1;
    }
  }

  if (tags.access) counts.accessTaggedElements += 1;
  if (tags.foot) counts.footTaggedElements += 1;
  if (tags.bicycle) counts.bicycleTaggedElements += 1;
  if (tags.motor_vehicle) counts.motorVehicleTaggedElements += 1;
  if (tags.hgv) counts.hgvTaggedElements += 1;
  if (tags.layer !== undefined) counts.layerTaggedElements += 1;
  if (tags['addr:housenumber']) counts.addressHousenumberElements += 1;
  if (tags.indoor || tags.level) counts.indoorOrLevelTaggedElements += 1;
}

function createEmptySemanticNavCounts(): SemanticNavigationObservedCounts {
  return {
    entranceNodes: 0,
    doorNodes: 0,
    barrierNodes: 0,
    barrierOpenWays: 0,
    barrierClosedWays: 0,
    accessTaggedElements: 0,
    footTaggedElements: 0,
    bicycleTaggedElements: 0,
    motorVehicleTaggedElements: 0,
    hgvTaggedElements: 0,
    onewayTaggedWays: 0,
    turnLanesTaggedWays: 0,
    turnRestrictionRelations: 0,
    surfaceTaggedWays: 0,
    smoothnessTaggedWays: 0,
    inclineTaggedWays: 0,
    widthTaggedWays: 0,
    lanesTaggedWays: 0,
    maxspeedTaggedWays: 0,
    maxheightTaggedWays: 0,
    maxweightTaggedWays: 0,
    bridgeTaggedWays: 0,
    tunnelTaggedWays: 0,
    layerTaggedElements: 0,
    coveredTaggedWays: 0,
    cuttingTaggedWays: 0,
    sidewalkTaggedWays: 0,
    cyclewayTaggedWays: 0,
    highwayCrossingNodes: 0,
    railwayLevelCrossingNodes: 0,
    railwaySwitchNodes: 0,
    parkingAreas: 0,
    parkingNodes: 0,
    serviceRoads: 0,
    addressHousenumberElements: 0,
    roofShapeTaggedBuildings: 0,
    buildingLevelsTaggedBuildings: 0,
    heightTaggedBuildings: 0,
    minHeightTaggedBuildings: 0,
    indoorOrLevelTaggedElements: 0,
  };
}

// ============================================================================
// Stage 1: Streaming PBF Source Audit
// ============================================================================

async function auditPbfSource(
  pbfPath: string,
  options: {
    maxRepresentativeIds: number;
    topTagKeysLimit: number;
    topTagValuesLimit: number;
    topCombinationsLimit: number;
    onProgress: (msg: string) => void;
  }
): Promise<{ asset: InputAssetReport; inventory: PbfSourceInventory | null }> {
  const resolved = path.resolve(pbfPath);
  if (!fs.existsSync(resolved)) {
    return {
      asset: {
        role: 'pbf_source',
        requestedPath: pbfPath,
        resolvedPath: resolved,
        status: 'unavailable',
        fileSizeBytes: null,
        snapshotId: null,
        sourceSha256: null,
        matchesCanonicalSnapshot: null,
        coverageScope: 'unknown',
        notes: [`PBF file not found at "${resolved}".`],
      },
      inventory: null,
    };
  }

  options.onProgress(`[PBF] Computing file digests for ${resolved}...`);
  const digests = await computePbfFileDigests(resolved);
  const matchesCanonicalSha =
    digests.sha256.toLowerCase() === OVERIJSSEL_PBF_EXPECTED_SHA256.toLowerCase();
  const matchesCanonicalBytes = digests.bytes === OVERIJSSEL_PBF_EXPECTED_BYTES;

  const rawElementCounts = {
    nodesTotal: 0,
    taggedNodes: 0,
    untaggedNodes: 0,
    waysTotal: 0,
    taggedWays: 0,
    untaggedWays: 0,
    closedWays: 0,
    openWays: 0,
    degenerateWays: 0,
    relationsTotal: 0,
    taggedRelations: 0,
    untaggedRelations: 0,
  };

  const geometryBreakdown: Record<string, number> = {
    node_untagged: 0,
    node_tagged: 0,
    way_open: 0,
    way_closed: 0,
    way_degenerate: 0,
    relation_multipolygon: 0,
    relation_building: 0,
    relation_restriction: 0,
    relation_route: 0,
    relation_boundary: 0,
    relation_other: 0,
  };

  const invalidElements = {
    nonFiniteNodes: emptyCountWithSamples(),
    degenerateWays: emptyCountWithSamples(),
    emptyRelations: emptyCountWithSamples(),
    multipolygonsWithoutOuter: emptyCountWithSamples(),
    selfReferentialRelations: emptyCountWithSamples(),
  };

  const tagKeyCounts = new Map<string, number>();
  const tagValueCounts = new Map<string, number>();
  const combinationCounts = new Map<string, { count: number; samples: string[] }>();
  const relationTypeCounts = new Map<string, number>();
  const primaryKeyCounts: Record<string, number> = {};
  const gridCells = new Set<string>();
  let bounds: GeographicBoundsSummary | null = null;
  let taggedNodesInsideOverijssel = 0;
  let taggedNodesOutsideOverijssel = 0;

  const recordTags = (
    tags: Record<string, string>,
    geomPrefix: 'node' | 'way[open]' | 'way[closed]' | 'relation',
    elemId: string
  ) => {
    for (const [k, v] of Object.entries(tags)) {
      incrementBoundedMap(tagKeyCounts, k, MAX_TRACKED_TAG_KEYS);
      if (FEATURE_VALUE_KEYS.has(k)) {
        incrementBoundedMap(
          tagValueCounts,
          `${k}=${String(v).trim().toLowerCase()}`,
          MAX_TRACKED_TAG_VALUES
        );
      }
    }
    const primary = derivePrimaryKey(tags);
    primaryKeyCounts[primary] = (primaryKeyCounts[primary] ?? 0) + 1;

    const sig = deriveFeatureCombinationSignature(tags, geomPrefix);
    incrementBoundedSampledMap(
      combinationCounts,
      sig,
      elemId,
      MAX_TRACKED_COMBINATIONS,
      options.maxRepresentativeIds
    );
  };

  let headerInfo: OsmPbfHeaderInfo = {
    replicationTimestampUnix: null,
    source: null,
    writingProgram: null,
  };
  let lastProgressCount = 0;

  options.onProgress('[PBF] Streaming OSM nodes, ways, and relations...');
  await scanOsmPbfFile(resolved, {
    onHeader: (hdr) => {
      headerInfo = hdr;
    },
    onNode: (node: DecodedOsmNode) => {
      rawElementCounts.nodesTotal += 1;
      if (!Number.isFinite(node.lon) || !Number.isFinite(node.lat)) {
        recordCountSample(
          invalidElements.nonFiniteNodes,
          { id: `node/${node.id}` },
          options.maxRepresentativeIds
        );
        return;
      }
      bounds = updateGeoBounds(bounds, node.lon, node.lat);
      if (node.tags) {
        rawElementCounts.taggedNodes += 1;
        geometryBreakdown.node_tagged += 1;
        recordGridCell(gridCells, node.lon, node.lat);
        if (isPointInOverijssel(node.lat, node.lon)) {
          taggedNodesInsideOverijssel += 1;
        } else {
          taggedNodesOutsideOverijssel += 1;
        }
        recordTags(node.tags, 'node', `node/${node.id}`);
      } else {
        rawElementCounts.untaggedNodes += 1;
        geometryBreakdown.node_untagged += 1;
      }
      if (rawElementCounts.nodesTotal - lastProgressCount >= 500_000) {
        lastProgressCount = rawElementCounts.nodesTotal;
        options.onProgress(
          `[PBF] Scanned ${rawElementCounts.nodesTotal.toLocaleString('en-US')} nodes...`
        );
      }
    },
    onWay: (way: DecodedOsmWay) => {
      rawElementCounts.waysTotal += 1;
      const isDegenerate = way.refs.length < 2;
      const isClosed = way.refs.length >= 4 && way.refs[0] === way.refs[way.refs.length - 1];
      if (isDegenerate) {
        rawElementCounts.degenerateWays += 1;
        geometryBreakdown.way_degenerate += 1;
        recordCountSample(
          invalidElements.degenerateWays,
          { id: `way/${way.id}`, summary: `refs=${way.refs.length}` },
          options.maxRepresentativeIds
        );
      } else if (isClosed) {
        rawElementCounts.closedWays += 1;
        geometryBreakdown.way_closed += 1;
      } else {
        rawElementCounts.openWays += 1;
        geometryBreakdown.way_open += 1;
      }
      if (way.tags) {
        rawElementCounts.taggedWays += 1;
        recordTags(way.tags, isClosed ? 'way[closed]' : 'way[open]', `way/${way.id}`);
      } else {
        rawElementCounts.untaggedWays += 1;
      }
    },
    onRelation: (rel: DecodedOsmRelation) => {
      rawElementCounts.relationsTotal += 1;
      if (rel.members.length === 0) {
        recordCountSample(
          invalidElements.emptyRelations,
          { id: `relation/${rel.id}` },
          options.maxRepresentativeIds
        );
      }
      if (rel.members.some((m) => m.type === 'relation' && m.ref === rel.id)) {
        recordCountSample(
          invalidElements.selfReferentialRelations,
          { id: `relation/${rel.id}` },
          options.maxRepresentativeIds
        );
      }
      const relType = rel.tags?.type?.trim().toLowerCase() || '(untyped)';
      incrementBoundedMap(relationTypeCounts, relType, MAX_TRACKED_TAG_VALUES);

      if (relType === 'multipolygon') {
        geometryBreakdown.relation_multipolygon += 1;
        const hasOuter = rel.members.some(
          (m) => m.type === 'way' && (m.role === 'outer' || m.role === '')
        );
        if (!hasOuter) {
          recordCountSample(
            invalidElements.multipolygonsWithoutOuter,
            { id: `relation/${rel.id}`, summary: `members=${rel.members.length}` },
            options.maxRepresentativeIds
          );
        }
      } else if (relType === 'building') {
        geometryBreakdown.relation_building += 1;
      } else if (relType === 'restriction') {
        geometryBreakdown.relation_restriction += 1;
      } else if (relType === 'route' || relType === 'route_master' || relType === 'superroute') {
        geometryBreakdown.relation_route += 1;
      } else if (relType === 'boundary') {
        geometryBreakdown.relation_boundary += 1;
      } else {
        geometryBreakdown.relation_other += 1;
      }

      if (rel.tags) {
        rawElementCounts.taggedRelations += 1;
        recordTags(rel.tags, 'relation', `relation/${rel.id}`);
      } else {
        rawElementCounts.untaggedRelations += 1;
      }
    },
  });

  const snapshotId = matchesCanonicalSha
    ? OVERIJSSEL_SNAPSHOT_ID
    : `custom-${digests.sha256.slice(0, 8)}`;

  const inventory: PbfSourceInventory = {
    fileSizeBytes: digests.bytes,
    sha256: digests.sha256,
    md5: digests.md5,
    matchesCanonicalBytes,
    matchesCanonicalSha256: matchesCanonicalSha,
    header: headerInfo,
    metadataDroppedByReader: [
      'OSM element version, timestamp, changeset, uid, and user (DenseInfo / Info fields are intentionally skipped by OsmPbfReader.ts)',
    ],
    rawElementCounts,
    geometryBreakdown,
    relationTypeCounts: mapToSortedNamedCounts(relationTypeCounts, 40),
    invalidElements,
    geographicDistribution: {
      bounds,
      taggedNodesInsideOverijssel,
      taggedNodesOutsideOverijssel,
      gridCellResolutionDeg: GRID_CELL_RES_DEG,
      populatedGridCells: gridCells.size,
    },
    tagKeysTotalObserved: tagKeyCounts.size,
    topTagKeys: mapToSortedNamedCounts(tagKeyCounts, options.topTagKeysLimit),
    topTagValues: mapToSortedNamedCounts(tagValueCounts, options.topTagValuesLimit),
    topFeatureCombinations: sampledMapToSortedNamedCounts(
      combinationCounts,
      options.topCombinationsLimit
    ),
    primaryKeyCounts: Object.fromEntries(
      Object.entries(primaryKeyCounts).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    ),
  };

  return {
    asset: {
      role: 'pbf_source',
      requestedPath: pbfPath,
      resolvedPath: resolved,
      status: 'available',
      fileSizeBytes: digests.bytes,
      snapshotId,
      sourceSha256: digests.sha256,
      matchesCanonicalSnapshot: matchesCanonicalSha && matchesCanonicalBytes,
      coverageScope: matchesCanonicalSha ? 'full_overijssel' : 'synthetic_or_custom',
      notes: matchesCanonicalSha
        ? [`Verified canonical snapshot ${OVERIJSSEL_SNAPSHOT_ID} (${digests.bytes} bytes).`]
        : [
            `Non-canonical PBF snapshot (sha256=${digests.sha256.slice(0, 12)}..., ${digests.bytes} bytes).`,
          ],
    },
    inventory,
  };
}

// ============================================================================
// Stage 2: Streaming SQLite Spatial Index Audit (Read-Only, Bounded Memory)
// ============================================================================

function auditSqliteIndex(
  indexPath: string,
  options: {
    maxRepresentativeIds: number;
    topTagKeysLimit: number;
    topTagValuesLimit: number;
    topCombinationsLimit: number;
    onProgress: (msg: string) => void;
  }
): { asset: InputAssetReport; inventory: SqliteIndexInventory | null } {
  const resolved = path.resolve(indexPath);
  if (!fs.existsSync(resolved)) {
    return {
      asset: {
        role: 'sqlite_index',
        requestedPath: indexPath,
        resolvedPath: resolved,
        status: 'unavailable',
        fileSizeBytes: null,
        snapshotId: null,
        sourceSha256: null,
        matchesCanonicalSnapshot: null,
        coverageScope: 'unknown',
        notes: [`SQLite spatial index not found at "${resolved}".`],
      },
      inventory: null,
    };
  }

  const fileSizeBytes = fs.statSync(resolved).size;
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(resolved, { readOnly: true });
  } catch (err: any) {
    return {
      asset: {
        role: 'sqlite_index',
        requestedPath: indexPath,
        resolvedPath: resolved,
        status: 'error',
        fileSizeBytes,
        snapshotId: null,
        sourceSha256: null,
        matchesCanonicalSnapshot: null,
        coverageScope: 'unknown',
        notes: [`Failed to open SQLite index read-only: ${err?.message ?? String(err)}`],
      },
      inventory: null,
    };
  }

  try {
    const tableRows = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table'")
      .all() as Array<{ name: string }>;
    const tableSet = new Set(tableRows.map((r) => r.name));
    const requiredTables = [
      'metadata',
      'nodes',
      'tagged_node_rtree',
      'ways',
      'way_rtree',
      'relations',
      'relation_rtree',
    ];
    const missingTables = requiredTables.filter((t) => !tableSet.has(t));
    if (missingTables.length > 0) {
      return {
        asset: {
          role: 'sqlite_index',
          requestedPath: indexPath,
          resolvedPath: resolved,
          status: 'incompatible',
          fileSizeBytes,
          snapshotId: null,
          sourceSha256: null,
          matchesCanonicalSnapshot: null,
          coverageScope: 'unknown',
          notes: [`SQLite database missing required Overijssel tables: ${missingTables.join(', ')}`],
        },
        inventory: null,
      };
    }

    const metaRows = db.prepare('SELECT key, value FROM metadata').all() as Array<{
      key: string;
      value: string;
    }>;
    const metadata: Record<string, string> = {};
    for (const r of metaRows) metadata[r.key] = r.value;

    const snapshotId = metadata.snapshot_id ?? null;
    const sourceSha256 = metadata.source_sha256?.toLowerCase() ?? null;
    const matchesCanonical =
      snapshotId === OVERIJSSEL_SNAPSHOT_ID &&
      sourceSha256 === OVERIJSSEL_PBF_EXPECTED_SHA256.toLowerCase();

    options.onProgress(`[SQLite] Counting index table rows in ${resolved}...`);
    const countTable = (name: string): number =>
      Number((db.prepare(`SELECT COUNT(*) AS c FROM ${name}`).get() as { c: number }).c);

    const tableRowCounts = {
      nodes: countTable('nodes'),
      taggedNodeRtree: countTable('tagged_node_rtree'),
      ways: countTable('ways'),
      wayRtree: countTable('way_rtree'),
      relations: countTable('relations'),
      relationRtree: countTable('relation_rtree'),
    };

    const tagKeyCounts = new Map<string, number>();
    const tagValueCounts = new Map<string, number>();
    const combinationCounts = new Map<string, { count: number; samples: string[] }>();
    const primaryKeyCounts: Record<string, number> = {};
    const local3dByCategory: Record<string, number> = {};
    let unsupportedTotal = 0;
    let unsupportedCollapsedAsUntaggedCount = 0;
    const unsupportedCollapsedKeys = new Map<string, number>();
    const topUnsupportedTagsMap = new Map<string, { count: number; samples: string[] }>();
    const placementDiagnostics = createEmptyPlacementDiagnostics();
    const semanticNavigationCounts = createEmptySemanticNavCounts();

    const unindexedElements = {
      taggedNodesMissingFromRtree: emptyCountWithSamples(),
      waysMissingFromRtree: emptyCountWithSamples(),
      relationsMissingFromRtree: emptyCountWithSamples(),
      relationsWithUnresolvedMembers: emptyCountWithSamples(),
      waysWithMissingNodeRefs: emptyCountWithSamples(),
    };

    const regionalBuildingDiagnostics: RegionalBuildingRiskDiagnostics = {
      physicalBuildingClosedWays: 0,
      physicalBuildingMultipolygonRelations: 0,
      logicalPhysicalBuildingsEstimate: 0,
      duplicateTaggedBuildingMultipolygonOuters: emptyCountWithSamples(),
      outerOnlyTaggedBuildingMultipolygons: emptyCountWithSamples(),
      highwayPlusBuildingOverlapWays: emptyCountWithSamples(),
      barrierPlusArchitecturalOverlapWays: emptyCountWithSamples(),
      standaloneBuildingParts: emptyCountWithSamples(),
      typeBuildingRelations: emptyCountWithSamples(),
      nonPhysicalBuildingWays: emptyCountWithSamples(),
      nonPhysicalBuildingRelations: emptyCountWithSamples(),
      chimneyOrObeliskWaysWithoutBuildingTag: emptyCountWithSamples(),
      openOrDegenerateBuildingWays: emptyCountWithSamples(),
      unindexedBuildingWays: emptyCountWithSamples(),
      waysWithMissingNodeRefs: emptyCountWithSamples(),
      buildingsStraddling4096mChunkBoundary: emptyCountWithSamples(),
    };

    const gridCells = new Set<string>();
    let bounds: GeographicBoundsSummary | null = null;
    let taggedNodesInsideOverijssel = 0;
    let taggedNodesOutsideOverijssel = 0;

    const recordTagsAndSimulateCatalogue = (
      tags: Record<string, string>,
      geomPrefix: 'node' | 'way[open]' | 'way[closed]' | 'relation',
      geoJsonGeomType: 'Point' | 'LineString' | 'Polygon',
      elemId: string
    ) => {
      for (const [k, v] of Object.entries(tags)) {
        incrementBoundedMap(tagKeyCounts, k, MAX_TRACKED_TAG_KEYS);
        if (FEATURE_VALUE_KEYS.has(k)) {
          incrementBoundedMap(
            tagValueCounts,
            `${k}=${String(v).trim().toLowerCase()}`,
            MAX_TRACKED_TAG_VALUES
          );
        }
      }
      const primary = derivePrimaryKey(tags);
      primaryKeyCounts[primary] = (primaryKeyCounts[primary] ?? 0) + 1;
      const sig = deriveFeatureCombinationSignature(tags, geomPrefix);
      incrementBoundedSampledMap(
        combinationCounts,
        sig,
        elemId,
        MAX_TRACKED_COMBINATIONS,
        options.maxRepresentativeIds
      );

      // Run REAL FeatureCatalogue classifier directly (no parallel implementation)
      const props = { ...tags, id: elemId };
      const cls = classifyGeoJsonFeature(props, geoJsonGeomType);
      local3dByCategory[cls.category] = (local3dByCategory[cls.category] ?? 0) + 1;
      if (cls.category === 'unsupported') {
        unsupportedTotal += 1;
        if (cls.primaryTag === 'untagged') {
          unsupportedCollapsedAsUntaggedCount += 1;
          incrementBoundedMap(unsupportedCollapsedKeys, primary, MAX_TRACKED_TAG_KEYS);
        }
        incrementBoundedSampledMap(
          topUnsupportedTagsMap,
          cls.primaryTag === 'untagged' ? `${primary}=* (collapsed_as_untagged)` : cls.primaryTag,
          elemId,
          MAX_TRACKED_TAG_VALUES,
          options.maxRepresentativeIds
        );
      } else if (
        (cls.category === 'road' || cls.category === 'railway' || cls.category === 'water_line') &&
        cls.placementClassification
      ) {
        recordPlacementInDiagnostics(placementDiagnostics, cls.placementClassification);
      }
    };

    // Pass 1: Relations (streamed via iterate()) — collect multipolygon & building relation member way IDs
    // so Pass 2 (ways) can detect duplicates, outer-only-tagged building multipolygons, and raw-vs-logical counts!
    options.onProgress('[SQLite] Streaming relations table...');
    const mpBuildingOuterWayIds = new Set<number>();
    const mpUntaggedBuildingOuterWayToRel = new Map<number, number>();
    const allMultipolygonMemberWayIds = new Set<number>();
    const getNodeExistsStmt = db.prepare('SELECT 1 AS ok FROM nodes WHERE id = ?');
    const getWayExistsStmt = db.prepare('SELECT 1 AS ok FROM ways WHERE id = ?');
    const getRelExistsStmt = db.prepare('SELECT 1 AS ok FROM relations WHERE id = ?');

    let multipolygonRelations = 0;
    let buildingRelations = 0;

    const relIterStmt = db.prepare(`
      SELECT r.id, r.members_json, r.tags_json,
             rt.id AS rtree_id, rt.min_lon, rt.max_lon, rt.min_lat, rt.max_lat
      FROM relations r
      LEFT JOIN relation_rtree rt ON rt.id = r.id
      ORDER BY r.id ASC
    `);

    for (const row of relIterStmt.iterate() as IterableIterator<{
      id: number;
      members_json: string;
      tags_json: string | null;
      rtree_id: number | null;
      min_lon: number | null;
      max_lon: number | null;
      min_lat: number | null;
      max_lat: number | null;
    }>) {
      const tags = parseTagsJson(row.tags_json);
      const centerLonLat: [number, number] | undefined =
        row.min_lon !== null &&
        row.max_lon !== null &&
        row.min_lat !== null &&
        row.max_lat !== null
          ? [(row.min_lon + row.max_lon) * 0.5, (row.min_lat + row.max_lat) * 0.5]
          : undefined;

      if (row.rtree_id === null) {
        recordCountSample(
          unindexedElements.relationsMissingFromRtree,
          { id: `relation/${row.id}`, summary: tags?.type ? `type=${tags.type}` : 'untagged' },
          options.maxRepresentativeIds
        );
      }

      const members = JSON.parse(row.members_json) as Array<{
        type: string;
        ref: number;
        role: string;
      }>;

      let unresolvedMemberCount = 0;
      for (const m of members) {
        if (m.type === 'way') {
          if (!getWayExistsStmt.get(m.ref)) unresolvedMemberCount += 1;
        } else if (m.type === 'node') {
          if (!getNodeExistsStmt.get(m.ref)) unresolvedMemberCount += 1;
        } else if (m.type === 'relation') {
          if (!getRelExistsStmt.get(m.ref)) unresolvedMemberCount += 1;
        }
      }
      if (unresolvedMemberCount > 0) {
        recordCountSample(
          unindexedElements.relationsWithUnresolvedMembers,
          {
            id: `relation/${row.id}`,
            lonLat: centerLonLat,
            summary: `missingMembers=${unresolvedMemberCount}/${members.length}`,
          },
          options.maxRepresentativeIds
        );
      }

      if (!tags) continue;

      recordSemanticNavTags(semanticNavigationCounts, tags, 'relation');
      const relType = tags.type?.trim().toLowerCase() ?? '';
      const geoType: 'Polygon' | 'LineString' =
        relType === 'multipolygon' || relType === 'boundary' ? 'Polygon' : 'LineString';
      recordTagsAndSimulateCatalogue(tags, 'relation', geoType, `relation/${row.id}`);

      if (relType === 'building') {
        buildingRelations += 1;
        recordCountSample(
          regionalBuildingDiagnostics.typeBuildingRelations,
          { id: `relation/${row.id}`, lonLat: centerLonLat, summary: tags.name },
          options.maxRepresentativeIds
        );
      }

      if (relType === 'multipolygon') {
        multipolygonRelations += 1;
        const physBldg = isRegionalPhysicalBuilding(tags);
        const hasInnerWays = members.some((m) => m.type === 'way' && m.role === 'inner');

        for (const m of members) {
          if (m.type === 'way') {
            allMultipolygonMemberWayIds.add(m.ref);
            if (m.role === 'outer' || m.role === '') {
              if (physBldg === 'valid') {
                mpBuildingOuterWayIds.add(m.ref);
              } else if (physBldg === null && hasInnerWays) {
                mpUntaggedBuildingOuterWayToRel.set(m.ref, row.id);
              }
            }
          }
        }

        if (physBldg === 'valid') {
          regionalBuildingDiagnostics.physicalBuildingMultipolygonRelations += 1;
        } else if (physBldg === 'non_physical') {
          recordCountSample(
            regionalBuildingDiagnostics.nonPhysicalBuildingRelations,
            { id: `relation/${row.id}`, lonLat: centerLonLat, summary: `building=${tags.building}` },
            options.maxRepresentativeIds
          );
        }
      }
    }

    // Pass 2: Ways (streamed via iterate())
    options.onProgress('[SQLite] Streaming ways table...');
    let rawTaggedWays = 0;
    let rawUntaggedWays = 0;
    let untaggedMultipolygonMemberWays = 0;
    let logicalStandaloneBuildingWays = 0;
    const seenOuterOnlyBldgRels = new Set<number>();

    const wayIterStmt = db.prepare(`
      SELECT w.id, w.refs_json, w.tags_json,
             rt.id AS rtree_id, rt.min_lon, rt.max_lon, rt.min_lat, rt.max_lat
      FROM ways w
      LEFT JOIN way_rtree rt ON rt.id = w.id
      ORDER BY w.id ASC
    `);

    let scannedWays = 0;
    for (const row of wayIterStmt.iterate() as IterableIterator<{
      id: number;
      refs_json: string;
      tags_json: string | null;
      rtree_id: number | null;
      min_lon: number | null;
      max_lon: number | null;
      min_lat: number | null;
      max_lat: number | null;
    }>) {
      scannedWays += 1;
      if (scannedWays % 250_000 === 0) {
        options.onProgress(`[SQLite] Scanned ${scannedWays.toLocaleString('en-US')} ways...`);
      }

      const refs = JSON.parse(row.refs_json) as number[];
      const tags = parseTagsJson(row.tags_json);
      const isClosed = refs.length >= 4 && refs[0] === refs[refs.length - 1];
      const centerLonLat: [number, number] | undefined =
        row.min_lon !== null &&
        row.max_lon !== null &&
        row.min_lat !== null &&
        row.max_lat !== null
          ? [(row.min_lon + row.max_lon) * 0.5, (row.min_lat + row.max_lat) * 0.5]
          : undefined;

      if (row.rtree_id === null) {
        recordCountSample(
          unindexedElements.waysMissingFromRtree,
          { id: `way/${row.id}`, summary: `refs=${refs.length}` },
          options.maxRepresentativeIds
        );
      }

      // Check for missing node refs (check first, middle, last + full check on tagged ways if small or when rtree missing)
      let hasMissingNodeRef = false;
      if (row.rtree_id === null) {
        for (let i = 0; i < refs.length; i++) {
          if (!getNodeExistsStmt.get(refs[i])) {
            hasMissingNodeRef = true;
            break;
          }
        }
      } else if (refs.length > 0) {
        // Fast check on endpoints + midpoint; full scan on building ways (critical for RegionalVectorMapBuilder.resolveRefsToUtm)
        const isBuildingWay = Boolean(tags && isRegionalPhysicalBuilding(tags) === 'valid');
        if (isBuildingWay) {
          for (let i = 0; i < refs.length; i++) {
            if (!getNodeExistsStmt.get(refs[i])) {
              hasMissingNodeRef = true;
              break;
            }
          }
        } else {
          const probeIndices =
            refs.length <= 3 ? [0, refs.length - 1] : [0, refs.length >> 1, refs.length - 1];
          for (const idx of probeIndices) {
            if (!getNodeExistsStmt.get(refs[idx])) {
              hasMissingNodeRef = true;
              break;
            }
          }
        }
      }

      if (hasMissingNodeRef) {
        recordCountSample(
          unindexedElements.waysWithMissingNodeRefs,
          { id: `way/${row.id}`, lonLat: centerLonLat, summary: `refs=${refs.length}` },
          options.maxRepresentativeIds
        );
        if (tags && isRegionalPhysicalBuilding(tags) === 'valid') {
          recordCountSample(
            regionalBuildingDiagnostics.waysWithMissingNodeRefs,
            { id: `way/${row.id}`, lonLat: centerLonLat, summary: `building=${tags.building ?? 'arch'}` },
            options.maxRepresentativeIds
          );
        }
      }

      if (!tags) {
        rawUntaggedWays += 1;
        if (allMultipolygonMemberWayIds.has(row.id)) {
          untaggedMultipolygonMemberWays += 1;
        }
        continue;
      }

      rawTaggedWays += 1;
      recordSemanticNavTags(semanticNavigationCounts, tags, isClosed ? 'closed_way' : 'open_way');
      recordTagsAndSimulateCatalogue(
        tags,
        isClosed ? 'way[closed]' : 'way[open]',
        isClosed ? 'Polygon' : 'LineString',
        `way/${row.id}`
      );

      // Regional 2D building correctness checks
      if (tags['building:part'] && !tags.building) {
        recordCountSample(
          regionalBuildingDiagnostics.standaloneBuildingParts,
          {
            id: `way/${row.id}`,
            lonLat: centerLonLat,
            summary: `building:part=${tags['building:part']}`,
          },
          options.maxRepresentativeIds
        );
      }

      if (
        isClosed &&
        !tags.building &&
        (tags.man_made === 'chimney' || tags.man_made === 'obelisk')
      ) {
        recordCountSample(
          regionalBuildingDiagnostics.chimneyOrObeliskWaysWithoutBuildingTag,
          { id: `way/${row.id}`, lonLat: centerLonLat, summary: `man_made=${tags.man_made}` },
          options.maxRepresentativeIds
        );
      }

      const physBldg = isRegionalPhysicalBuilding(tags);
      if (physBldg === 'non_physical') {
        recordCountSample(
          regionalBuildingDiagnostics.nonPhysicalBuildingWays,
          { id: `way/${row.id}`, lonLat: centerLonLat, summary: `building=${tags.building}` },
          options.maxRepresentativeIds
        );
      } else if (physBldg === 'valid') {
        if (!isClosed) {
          recordCountSample(
            regionalBuildingDiagnostics.openOrDegenerateBuildingWays,
            { id: `way/${row.id}`, lonLat: centerLonLat, summary: `refs=${refs.length}` },
            options.maxRepresentativeIds
          );
        } else {
          regionalBuildingDiagnostics.physicalBuildingClosedWays += 1;
          if (!mpBuildingOuterWayIds.has(row.id)) {
            logicalStandaloneBuildingWays += 1;
          } else {
            recordCountSample(
              regionalBuildingDiagnostics.duplicateTaggedBuildingMultipolygonOuters,
              {
                id: `way/${row.id}`,
                lonLat: centerLonLat,
                summary: `building=${tags.building ?? 'arch'} (also outer of multipolygon)`,
              },
              options.maxRepresentativeIds
            );
          }

          const outerOnlyRelId = mpUntaggedBuildingOuterWayToRel.get(row.id);
          if (outerOnlyRelId !== undefined && !seenOuterOnlyBldgRels.has(outerOnlyRelId)) {
            seenOuterOnlyBldgRels.add(outerOnlyRelId);
            recordCountSample(
              regionalBuildingDiagnostics.outerOnlyTaggedBuildingMultipolygons,
              {
                id: `relation/${outerOnlyRelId}`,
                lonLat: centerLonLat,
                summary: `outer=way/${row.id} building=${tags.building ?? 'arch'}`,
              },
              options.maxRepresentativeIds
            );
          }

          if (tags.highway) {
            recordCountSample(
              regionalBuildingDiagnostics.highwayPlusBuildingOverlapWays,
              {
                id: `way/${row.id}`,
                lonLat: centerLonLat,
                summary: `highway=${tags.highway}+building=${tags.building ?? 'arch'}`,
              },
              options.maxRepresentativeIds
            );
          }

          if (tags.barrier && !tags.building && !tags.highway && !tags.landuse) {
            recordCountSample(
              regionalBuildingDiagnostics.barrierPlusArchitecturalOverlapWays,
              {
                id: `way/${row.id}`,
                lonLat: centerLonLat,
                summary: `barrier=${tags.barrier}`,
              },
              options.maxRepresentativeIds
            );
          }

          if (row.rtree_id === null) {
            recordCountSample(
              regionalBuildingDiagnostics.unindexedBuildingWays,
              { id: `way/${row.id}`, summary: `refs=${refs.length}` },
              options.maxRepresentativeIds
            );
          } else if (
            row.min_lon !== null &&
            row.max_lon !== null &&
            row.min_lat !== null &&
            row.max_lat !== null
          ) {
            const [eMin, nMin] = geoToUtm32N(row.min_lon, row.min_lat);
            const [eMax, nMax] = geoToUtm32N(row.max_lon, row.max_lat);
            const cs = REGIONAL_VECTOR_LAYER_SPEC_BY_ID.buildings_detail.chunkSizeMeters ?? 4096;
            if (
              Math.floor(eMin / cs) !== Math.floor(eMax / cs) ||
              Math.floor(nMin / cs) !== Math.floor(nMax / cs)
            ) {
              recordCountSample(
                regionalBuildingDiagnostics.buildingsStraddling4096mChunkBoundary,
                {
                  id: `way/${row.id}`,
                  lonLat: centerLonLat,
                  summary: `building=${tags.building ?? 'arch'}`,
                },
                options.maxRepresentativeIds
              );
            }
          }
        }
      }
    }

    regionalBuildingDiagnostics.logicalPhysicalBuildingsEstimate =
      logicalStandaloneBuildingWays +
      regionalBuildingDiagnostics.physicalBuildingMultipolygonRelations;

    // Pass 3: Tagged nodes (streamed via iterate() on nodes WHERE tags_json IS NOT NULL)
    options.onProgress('[SQLite] Streaming tagged nodes...');
    let rawTaggedNodes = 0;
    const nodeIterStmt = db.prepare(`
      SELECT n.id, n.lon, n.lat, n.tags_json, rt.id AS rtree_id
      FROM nodes n
      LEFT JOIN tagged_node_rtree rt ON rt.id = n.id
      WHERE n.tags_json IS NOT NULL AND n.tags_json != '{}'
      ORDER BY n.id ASC
    `);

    for (const row of nodeIterStmt.iterate() as IterableIterator<{
      id: number;
      lon: number;
      lat: number;
      tags_json: string;
      rtree_id: number | null;
    }>) {
      const tags = parseTagsJson(row.tags_json);
      if (!tags) continue;
      rawTaggedNodes += 1;
      bounds = updateGeoBounds(bounds, row.lon, row.lat);
      recordGridCell(gridCells, row.lon, row.lat);
      if (isPointInOverijssel(row.lat, row.lon)) {
        taggedNodesInsideOverijssel += 1;
      } else {
        taggedNodesOutsideOverijssel += 1;
      }
      if (row.rtree_id === null) {
        recordCountSample(
          unindexedElements.taggedNodesMissingFromRtree,
          { id: `node/${row.id}`, lonLat: [row.lon, row.lat] },
          options.maxRepresentativeIds
        );
      }
      recordSemanticNavTags(semanticNavigationCounts, tags, 'node');
      recordTagsAndSimulateCatalogue(tags, 'node', 'Point', `node/${row.id}`);
    }

    const inventory: SqliteIndexInventory = {
      metadata,
      tableRowCounts,
      unindexedElements,
      rawVsLogicalCounts: {
        rawTaggedNodes,
        rawWays: tableRowCounts.ways,
        rawTaggedWays,
        rawUntaggedWays,
        rawRelations: tableRowCounts.relations,
        multipolygonRelations,
        multipolygonMemberWayRefsUnique: allMultipolygonMemberWayIds.size,
        untaggedMultipolygonMemberWays,
        buildingRelations,
        logicalStandaloneBuildingWays,
        logicalMultipolygonBuildings:
          regionalBuildingDiagnostics.physicalBuildingMultipolygonRelations,
        logicalBuildingsTotalEstimate:
          regionalBuildingDiagnostics.logicalPhysicalBuildingsEstimate,
      },
      local3dCatalogueSimulation: {
        byCategory: Object.fromEntries(
          Object.entries(local3dByCategory).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        ),
        unsupportedTotal,
        unsupportedCollapsedAsUntaggedCount,
        unsupportedCollapsedAsUntaggedTopKeys: mapToSortedNamedCounts(
          unsupportedCollapsedKeys,
          30
        ),
        topUnsupportedTags: sampledMapToSortedNamedCounts(topUnsupportedTagsMap, 40),
        placementDiagnostics,
      },
      regionalBuildingDiagnostics,
      semanticNavigationCounts,
      tagKeysTotalObserved: tagKeyCounts.size,
      topTagKeys: mapToSortedNamedCounts(tagKeyCounts, options.topTagKeysLimit),
      topTagValues: mapToSortedNamedCounts(tagValueCounts, options.topTagValuesLimit),
      topFeatureCombinations: sampledMapToSortedNamedCounts(
        combinationCounts,
        options.topCombinationsLimit
      ),
      primaryKeyCounts: Object.fromEntries(
        Object.entries(primaryKeyCounts).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      ),
      geographicDistribution: {
        bounds,
        taggedNodesInsideOverijssel,
        taggedNodesOutsideOverijssel,
        gridCellResolutionDeg: GRID_CELL_RES_DEG,
        populatedGridCells: gridCells.size,
      },
    };

    return {
      asset: {
        role: 'sqlite_index',
        requestedPath: indexPath,
        resolvedPath: resolved,
        status: 'available',
        fileSizeBytes,
        snapshotId,
        sourceSha256,
        matchesCanonicalSnapshot: matchesCanonical,
        coverageScope: matchesCanonical ? 'full_overijssel' : 'synthetic_or_custom',
        notes: matchesCanonical
          ? [`Verified canonical SQLite index ${OVERIJSSEL_SNAPSHOT_ID}.`]
          : [
              `Non-canonical SQLite index (snapshot_id=${String(snapshotId)}, sha=${String(sourceSha256?.slice(0, 12))}).`,
            ],
      },
      inventory,
    };
  } finally {
    db.close();
  }
}

// ============================================================================
// Stage 3: PBF vs SQLite Discrepancy Analysis
// ============================================================================

function computePbfVsIndexDiscrepancies(
  pbf: PbfSourceInventory | null,
  idx: SqliteIndexInventory | null
): PbfVsIndexDiscrepancyReport {
  const queryBBoxLimitations = [
    'OverijsselOsmStore.queryBBox() does not expand members of COLLECTION_ONLY_RELATION_TYPES (route, superroute, route_master, network, public_transport, tmc, tmc:area) except route=ferry, and skips boundary=administrative expansion.',
    'OverijsselOsmStore.queryBBox() caps member expansion at <= 500 for restriction/enforcement/site/bridge/tunnel/waterway/railway/associatedStreet and <= 150 for unknown relation types, with max nesting depth < 2.',
    'osmtogeojson() drops non-geometry relations (type=restriction turn restrictions, type=building containers after role transfer, type=associatedStreet, type=enforcement) and suppresses incomplete multipolygons whose rings cannot be closed.',
  ];

  if (!pbf || !idx) {
    return {
      compared: false,
      reasonIfNotCompared: !pbf && !idx
        ? 'Neither canonical PBF nor SQLite spatial index was available.'
        : !pbf
          ? 'Canonical PBF file was not supplied or unavailable; source-to-index diff could not be measured.'
          : 'SQLite spatial index was not supplied or unavailable; source-to-index diff could not be measured.',
      snapshotShaMatches: null,
      nodeCountDelta: 0,
      taggedNodeCountDelta: 0,
      wayCountDelta: 0,
      relationCountDelta: 0,
      waysDroppedFromSpatialRtree: idx?.unindexedElements.waysMissingFromRtree.count ?? 0,
      relationsDroppedFromSpatialRtree: idx?.unindexedElements.relationsMissingFromRtree.count ?? 0,
      metadataDroppedAtIngestion: pbf?.metadataDroppedByReader ?? [
        'OSM element version, timestamp, changeset, uid, and user are not decoded by OsmPbfReader.ts.',
      ],
      queryBBoxLimitations,
      discrepancies: [],
    };
  }

  const idxSha = idx.metadata.source_sha256?.toLowerCase() ?? '';
  const snapshotShaMatches = idxSha === pbf.sha256.toLowerCase();
  const nodeCountDelta = idx.tableRowCounts.nodes - pbf.rawElementCounts.nodesTotal;
  const taggedNodeCountDelta =
    idx.rawVsLogicalCounts.rawTaggedNodes - pbf.rawElementCounts.taggedNodes;
  const wayCountDelta = idx.tableRowCounts.ways - pbf.rawElementCounts.waysTotal;
  const relationCountDelta = idx.tableRowCounts.relations - pbf.rawElementCounts.relationsTotal;
  const waysDroppedFromSpatialRtree = idx.unindexedElements.waysMissingFromRtree.count;
  const relationsDroppedFromSpatialRtree = idx.unindexedElements.relationsMissingFromRtree.count;

  const discrepancies: string[] = [];
  if (!snapshotShaMatches) {
    discrepancies.push(
      `Snapshot SHA-256 mismatch: PBF=${pbf.sha256} vs SQLite=${idxSha || '(missing)'}`
    );
  }
  if (nodeCountDelta !== 0) {
    discrepancies.push(
      `Node count discrepancy: PBF=${pbf.rawElementCounts.nodesTotal}, SQLite=${idx.tableRowCounts.nodes} (delta=${nodeCountDelta})`
    );
  }
  if (taggedNodeCountDelta !== 0) {
    discrepancies.push(
      `Tagged node count discrepancy: PBF=${pbf.rawElementCounts.taggedNodes}, SQLite=${idx.rawVsLogicalCounts.rawTaggedNodes} (delta=${taggedNodeCountDelta})`
    );
  }
  if (wayCountDelta !== 0) {
    discrepancies.push(
      `Way count discrepancy: PBF=${pbf.rawElementCounts.waysTotal}, SQLite=${idx.tableRowCounts.ways} (delta=${wayCountDelta})`
    );
  }
  if (relationCountDelta !== 0) {
    discrepancies.push(
      `Relation count discrepancy: PBF=${pbf.rawElementCounts.relationsTotal}, SQLite=${idx.tableRowCounts.relations} (delta=${relationCountDelta})`
    );
  }
  if (waysDroppedFromSpatialRtree > 0) {
    discrepancies.push(
      `${waysDroppedFromSpatialRtree} ways exist in SQLite "ways" table but are omitted from "way_rtree" (unresolved node coordinates; unreachable by spatial bbox queries).`
    );
  }
  if (relationsDroppedFromSpatialRtree > 0) {
    discrepancies.push(
      `${relationsDroppedFromSpatialRtree} relations exist in SQLite "relations" table but are omitted from "relation_rtree" (unresolved/deeply-nested members; unreachable by spatial bbox queries).`
    );
  }
  if (idx.unindexedElements.taggedNodesMissingFromRtree.count > 0) {
    discrepancies.push(
      `${idx.unindexedElements.taggedNodesMissingFromRtree.count} tagged nodes exist in SQLite "nodes" table but are missing from "tagged_node_rtree".`
    );
  }

  return {
    compared: true,
    reasonIfNotCompared: null,
    snapshotShaMatches,
    nodeCountDelta,
    taggedNodeCountDelta,
    wayCountDelta,
    relationCountDelta,
    waysDroppedFromSpatialRtree,
    relationsDroppedFromSpatialRtree,
    metadataDroppedAtIngestion: pbf.metadataDroppedByReader,
    queryBBoxLimitations,
    discrepancies,
  };
}

// ============================================================================
// Stage 4A: Optional Empirical Baked Local 3D Mosaic Audit
// ============================================================================

function auditLocalBakedMosaic(
  mosaicPath: string,
  options: {
    allowCustomSnapshot: boolean;
    indexPath?: string;
    maxSampleTiles: number;
    onProgress: (msg: string) => void;
  }
): { asset: InputAssetReport; audit: BakedLocalMosaicAudit | null } {
  const resolved = path.resolve(mosaicPath);
  if (!fs.existsSync(resolved)) {
    return {
      asset: {
        role: 'local_3d_mosaic',
        requestedPath: mosaicPath,
        resolvedPath: resolved,
        status: 'unavailable',
        fileSizeBytes: null,
        snapshotId: null,
        sourceSha256: null,
        matchesCanonicalSnapshot: null,
        coverageScope: 'unknown',
        notes: [`Local 3D mosaic descriptor not found at "${resolved}".`],
      },
      audit: null,
    };
  }

  try {
    const raw = JSON.parse(fs.readFileSync(resolved, 'utf-8')) as RegionalMosaicIndex;
    if (raw.schemaVersion !== 1 || !raw.config || !Array.isArray(raw.shards)) {
      return {
        asset: {
          role: 'local_3d_mosaic',
          requestedPath: mosaicPath,
          resolvedPath: resolved,
          status: 'incompatible',
          fileSizeBytes: fs.statSync(resolved).size,
          snapshotId: null,
          sourceSha256: null,
          matchesCanonicalSnapshot: null,
          coverageScope: 'unknown',
          notes: ['Mosaic JSON does not match RegionalMosaicIndex schemaVersion=1.'],
        },
        audit: null,
      };
    }

    const baseDir = path.dirname(resolved);
    const matchesCanonical =
      raw.snapshotId === OVERIJSSEL_SNAPSHOT_ID &&
      raw.sourceSha256.toLowerCase() === OVERIJSSEL_PBF_EXPECTED_SHA256.toLowerCase();

    let totalTiles = 0;
    let nonEmptyTiles = 0;
    let emptyTiles = 0;
    let totalFeaturesInManifest = 0;
    let totalTriangles = 0;
    let totalVertices = 0;
    let totalCompressedBytes = 0;
    let totalRawBytes = 0;
    let totalDiskBytes = 0;

    const nonEmptyTileRefs: Array<{ shardPath: string; lod: number; tx: number; ty: number }> = [];

    options.onProgress(
      `[Local 3D Mosaic] Scanning ${raw.shards.length} shards sequentially from ${resolved}...`
    );

    for (const shard of raw.shards) {
      const shardPath = path.resolve(baseDir, shard.file);
      if (!fs.existsSync(shardPath)) {
        throw new Error(`Missing shard file "${shardPath}" referenced by mosaic.json`);
      }
      totalDiskBytes += fs.statSync(shardPath).size;
      const store = new TilePackSqliteStore(shardPath, {
        allowCustomSnapshot: true,
        expectedSnapshotId: raw.snapshotId,
        expectedSourceSha256: raw.sourceSha256,
      });
      try {
        const manifests = store.listManifestEntries(0);
        for (const m of manifests) {
          totalTiles += 1;
          totalFeaturesInManifest += m.featureCount;
          totalTriangles += m.triCount;
          totalVertices += m.vertexCount;
          totalCompressedBytes += m.compressedBytes;
          totalRawBytes += m.rawBytes;
          if (m.isEmpty) {
            emptyTiles += 1;
          } else {
            nonEmptyTiles += 1;
            nonEmptyTileRefs.push({ shardPath, lod: m.lod, tx: m.tx, ty: m.ty });
          }
        }
      } finally {
        store.close();
      }
    }

    // Deterministic evenly spaced sample of non-empty tiles for inspecting featureInfos & osmTags
    const sampleStep =
      nonEmptyTileRefs.length <= options.maxSampleTiles
        ? 1
        : Math.max(1, Math.floor(nonEmptyTileRefs.length / options.maxSampleTiles));
    const selectedSampleRefs = nonEmptyTileRefs
      .filter((_, idx) => idx % sampleStep === 0)
      .slice(0, options.maxSampleTiles);

    const volumes = new LocalBuildingAudit();
    const landAndWater = new LocalLandWaterAudit();
    const physicalObjects = new LocalPhysicalObjectsAudit();
    const sampledFeaturesByCategory: Record<string, number> = {};
    const sampledTagKeyCounts = new Map<string, number>();
    let sampledFeatureInfosTotal = 0;
    let sampledFeaturesWithOsmTags = 0;
    let sampledFeaturesWithPlacementClassification = 0;
    let sampledFeaturesWithExplicitSourceId = 0;

    // Group selected samples by shard to open each shard at most once
    const byShard = new Map<string, typeof selectedSampleRefs>();
    for (const ref of selectedSampleRefs) {
      const arr = byShard.get(ref.shardPath) ?? [];
      arr.push(ref);
      byShard.set(ref.shardPath, arr);
    }

    for (const [shardPath, refs] of byShard.entries()) {
      const store = new TilePackSqliteStore(shardPath, {
        allowCustomSnapshot: true,
        expectedSnapshotId: raw.snapshotId,
        expectedSourceSha256: raw.sourceSha256,
      });
      try {
        for (const ref of refs) {
          const decoded = store.getTileDecoded(ref.lod, ref.tx, ref.ty);
          if (!decoded) continue;
          volumes.observe(decoded);
          landAndWater.observe(decoded);
          physicalObjects.observe(decoded);
          for (const fi of decoded.featureInfos) {
            sampledFeatureInfosTotal += 1;
            sampledFeaturesByCategory[fi.category] =
              (sampledFeaturesByCategory[fi.category] ?? 0) + 1;
            if (fi.sourceFeatureId && /^(node|way|relation)\/\d+/.test(fi.sourceFeatureId)) {
              sampledFeaturesWithExplicitSourceId += 1;
            }
            if (fi.placementClassification) {
              sampledFeaturesWithPlacementClassification += 1;
            }
            const tagKeys = Object.keys(fi.osmTags ?? {});
            if (tagKeys.length > 0) {
              sampledFeaturesWithOsmTags += 1;
              for (const tk of tagKeys) {
                incrementBoundedMap(sampledTagKeyCounts, tk, 1024);
              }
            }
          }
        }
      } finally {
        store.close();
      }
    }

    const regionName = raw.config.name ?? 'unnamed-mosaic';
    const isSubregionTwente =
      matchesCanonical && raw.config.cols * raw.config.rows <= 2500;

    const reconcile = Boolean((matchesCanonical || options.allowCustomSnapshot) && options.indexPath && fs.existsSync(options.indexPath)
      && selectedSampleRefs.length === nonEmptyTileRefs.length);
    if (reconcile) {
      volumes.reconcile(raw, options.indexPath);
      landAndWater.reconcile(raw, options.indexPath);
      physicalObjects.reconcile(raw, options.indexPath);
    }
    const audit: BakedLocalMosaicAudit = {
      buildingVolumes: volumes.report(reconcile),
      landAndWater: landAndWater.report(reconcile),
      physicalObjects: physicalObjects.report(reconcile),
      mosaicPath: resolved,
      snapshotId: raw.snapshotId,
      sourceSha256: raw.sourceSha256,
      regionName,
      tileSizeMeters: raw.config.tileSizeMeters ?? 1024,
      gridCols: raw.config.cols,
      gridRows: raw.config.rows,
      shardCount: raw.shards.length,
      totalTiles,
      nonEmptyTiles,
      emptyTiles,
      totalFeaturesInManifest,
      totalTriangles,
      totalVertices,
      totalCompressedBytes,
      totalRawBytes,
      sampledTilesDecoded: selectedSampleRefs.length,
      sampledFeatureInfosTotal,
      sampledFeaturesByCategory: Object.fromEntries(
        Object.entries(sampledFeaturesByCategory).sort(
          (a, b) => b[1] - a[1] || a[0].localeCompare(b[0])
        )
      ),
      sampledFeaturesWithOsmTags,
      sampledFeaturesWithPlacementClassification,
      sampledFeaturesWithExplicitSourceId,
      sampledTopOsmTagKeys: mapToSortedNamedCounts(sampledTagKeyCounts, 30),
      coverageNote: isSubregionTwente
        ? `Sub-region mosaic (${regionName}, ${raw.config.cols}×${raw.config.rows} tiles) covers Twente only — does NOT establish empirical full-Overijssel rendering coverage.`
        : `Custom/synthetic mosaic (${regionName}, ${raw.config.cols}×${raw.config.rows} tiles) — does NOT establish empirical full-Overijssel rendering coverage.`,
    };

    return {
      asset: {
        role: 'local_3d_mosaic',
        requestedPath: mosaicPath,
        resolvedPath: resolved,
        status: 'available',
        fileSizeBytes: totalDiskBytes,
        snapshotId: raw.snapshotId,
        sourceSha256: raw.sourceSha256,
        matchesCanonicalSnapshot: matchesCanonical,
        coverageScope: isSubregionTwente ? 'subregion_twente' : 'synthetic_or_custom',
        notes: [audit.coverageNote],
      },
      audit,
    };
  } catch (err: any) {
    return {
      asset: {
        role: 'local_3d_mosaic',
        requestedPath: mosaicPath,
        resolvedPath: resolved,
        status: 'error',
        fileSizeBytes: fs.existsSync(resolved) ? fs.statSync(resolved).size : null,
        snapshotId: null,
        sourceSha256: null,
        matchesCanonicalSnapshot: null,
        coverageScope: 'unknown',
        notes: [`Failed to inspect Local 3D mosaic: ${err?.message ?? String(err)}`],
      },
      audit: null,
    };
  }
}

// ============================================================================
// Stage 4B: Optional Empirical Baked Regional 2D Pack Audit
// ============================================================================

function computeFeatureBBoxUtm(
  feat: RegionalVectorFeature
): { minE: number; maxE: number; minN: number; maxN: number } | null {
  let minE = Infinity;
  let maxE = -Infinity;
  let minN = Infinity;
  let maxN = -Infinity;
  const visitPoints = (pts: [number, number][]) => {
    for (let i = 0; i < pts.length; i++) {
      const [e, n] = pts[i];
      if (e < minE) minE = e;
      if (e > maxE) maxE = e;
      if (n < minN) minN = n;
      if (n > maxN) maxN = n;
    }
  };
  if (feat.geomType === 'Point') {
    const [e, n] = feat.coords as [number, number];
    return { minE: e, maxE: e, minN: n, maxN: n };
  } else if (feat.geomType === 'LineString') {
    visitPoints(feat.coords as [number, number][]);
  } else if (feat.geomType === 'Polygon') {
    const rings = feat.coords as [number, number][][];
    if (rings[0]) visitPoints(rings[0]);
  } else if (feat.geomType === 'MultiPolygon') {
    const polys = feat.coords as [number, number][][][];
    for (const p of polys) {
      if (p[0]) visitPoints(p[0]);
    }
  } else {
    return null;
  }
  return Number.isFinite(minE) ? { minE, maxE, minN, maxN } : null;
}

function auditRegionalVectorMapPack(
  packPath: string,
  options: {
    maxRepresentativeIds: number;
    onProgress: (msg: string) => void;
  }
): { asset: InputAssetReport; audit: BakedRegionalMapAudit | null } {
  const resolved = path.resolve(packPath);
  if (!fs.existsSync(resolved)) {
    return {
      asset: {
        role: 'regional_2d_pack',
        requestedPath: packPath,
        resolvedPath: resolved,
        status: 'unavailable',
        fileSizeBytes: null,
        snapshotId: null,
        sourceSha256: null,
        matchesCanonicalSnapshot: null,
        coverageScope: 'unknown',
        notes: [`Regional 2D RVMAP1 pack not found at "${resolved}".`],
      },
      audit: null,
    };
  }

  let store: RegionalVectorMapSqliteStore;
  try {
    store = new RegionalVectorMapSqliteStore(resolved, {
      allowCustomSnapshot: true,
      allowSynthetic: true,
    });
  } catch (err: any) {
    return {
      asset: {
        role: 'regional_2d_pack',
        requestedPath: packPath,
        resolvedPath: resolved,
        status: 'error',
        fileSizeBytes: fs.statSync(resolved).size,
        snapshotId: null,
        sourceSha256: null,
        matchesCanonicalSnapshot: null,
        coverageScope: 'unknown',
        notes: [`Failed to open Regional 2D pack: ${err?.message ?? String(err)}`],
      },
      audit: null,
    };
  }

  try {
    const meta = store.getMetadata();
    const manifestLayers = store.listManifestLayers();
    const layerFeatureCounts: Record<string, number> = {};
    for (const l of manifestLayers) {
      layerFeatureCounts[l.layerId] = l.featureCount;
    }

    const matchesCanonical =
      meta.snapshotMode === 'canonical' &&
      meta.snapshotId === OVERIJSSEL_SNAPSHOT_ID &&
      meta.sourceSha256.toLowerCase() === OVERIJSSEL_PBF_EXPECTED_SHA256.toLowerCase();

    options.onProgress(`[Regional 2D Pack] Auditing buildings in ${resolved}...`);

    const seenBuildingIds = new Set<string>();
    const duplicateBuildingFeatureIds = emptyCountWithSamples();
    const buildingsDetailStraddlingChunkBounds = emptyCountWithSamples();
    const chunkExtentViolations = emptyCountWithSamples();
    const buildingTagKeyCounts = new Map<string, number>();

    let buildingsMajorCount = 0;
    let buildingsDetailCount = 0;
    let wayBuildingFeatures = 0;
    let relationBuildingFeatures = 0;
    let multipolygonBuildingFeatures = 0;
    let buildingFeaturesWithHoles = 0;
    let totalBuildingHoles = 0;
    let incompleteBuildingRelations = 0;
    let nonPositiveAreaFeatures = 0;
    const areaBucketsSqMeters = {
      lt10: 0,
      b10to100: 0,
      b100to400: 0,
      b400to2000: 0,
      gte2000: 0,
    };

    const inspectBuildingFeature = (
      feat: RegionalVectorFeature,
      nominalChunkBounds?: { minE: number; maxE: number; minN: number; maxN: number },
      storedChunkBounds?: { minE: number; maxE: number; minN: number; maxN: number } | null
    ) => {
      if (seenBuildingIds.has(feat.id)) {
        recordCountSample(
          duplicateBuildingFeatureIds,
          { id: feat.id, summary: `layer=${feat.layerId}` },
          options.maxRepresentativeIds
        );
      } else {
        seenBuildingIds.add(feat.id);
      }

      if (feat.osmType === 'way') wayBuildingFeatures += 1;
      else if (feat.osmType === 'relation') relationBuildingFeatures += 1;

      if (feat.geomType === 'MultiPolygon') {
        multipolygonBuildingFeatures += 1;
        const polys = feat.coords as [number, number][][][];
        let holes = 0;
        for (const p of polys) {
          if (p.length > 1) holes += p.length - 1;
        }
        if (holes > 0) {
          buildingFeaturesWithHoles += 1;
          totalBuildingHoles += holes;
        }
      } else if (feat.geomType === 'Polygon') {
        const rings = feat.coords as [number, number][][];
        if (rings.length > 1) {
          buildingFeaturesWithHoles += 1;
          totalBuildingHoles += rings.length - 1;
        }
      }

      if (feat.tags) {
        if (feat.tags.incomplete === 'true') incompleteBuildingRelations += 1;
        for (const k of Object.keys(feat.tags)) {
          incrementBoundedMap(buildingTagKeyCounts, k, 256);
        }
      }

      const area = feat.areaSqMeters ?? 0;
      if (!Number.isFinite(area) || area <= 0) {
        nonPositiveAreaFeatures += 1;
      } else if (area < 10) {
        areaBucketsSqMeters.lt10 += 1;
      } else if (area < 100) {
        areaBucketsSqMeters.b10to100 += 1;
      } else if (area < 400) {
        areaBucketsSqMeters.b100to400 += 1;
      } else if (area < 2000) {
        areaBucketsSqMeters.b400to2000 += 1;
      } else {
        areaBucketsSqMeters.gte2000 += 1;
      }

      if (nominalChunkBounds || storedChunkBounds) {
        const bbox = computeFeatureBBoxUtm(feat);
        if (bbox) {
          if (
            nominalChunkBounds &&
            (bbox.minE < nominalChunkBounds.minE ||
              bbox.maxE > nominalChunkBounds.maxE ||
              bbox.minN < nominalChunkBounds.minN ||
              bbox.maxN > nominalChunkBounds.maxN)
          ) {
            const lonLat = utm32NToGeo(feat.anchorUtm[0], feat.anchorUtm[1]);
            recordCountSample(
              buildingsDetailStraddlingChunkBounds,
              {
                id: feat.id,
                lonLat: [Number(lonLat[0].toFixed(6)), Number(lonLat[1].toFixed(6))],
                summary: `area=${Math.round(area)}m2`,
              },
              options.maxRepresentativeIds
            );
          }
          if (
            storedChunkBounds &&
            (bbox.minE < storedChunkBounds.minE - 1e-4 ||
              bbox.maxE > storedChunkBounds.maxE + 1e-4 ||
              bbox.minN < storedChunkBounds.minN - 1e-4 ||
              bbox.maxN > storedChunkBounds.maxN + 1e-4)
          ) {
            const lonLat = utm32NToGeo(feat.anchorUtm[0], feat.anchorUtm[1]);
            recordCountSample(
              chunkExtentViolations,
              {
                id: feat.id,
                lonLat: [Number(lonLat[0].toFixed(6)), Number(lonLat[1].toFixed(6))],
                summary: `bbox exceeds stored chunk bounds`,
              },
              options.maxRepresentativeIds
            );
          }
        }
      }
    };

    // Inspect buildings_major (monolithic)
    if ((layerFeatureCounts.buildings_major ?? 0) > 0) {
      const majorFeats = decodeRegionalLayerPayload(
        store.readEncodedLayerPayload('buildings_major')
      );
      buildingsMajorCount = majorFeats.length;
      for (const f of majorFeats) inspectBuildingFeature(f);
    }

    // Inspect buildings_detail chunk by chunk (bounded memory!)
    const detailChunks = store.listLayerChunks('buildings_detail');
    const chunkSize = REGIONAL_VECTOR_LAYER_SPEC_BY_ID.buildings_detail.chunkSizeMeters ?? 4096;
    let allChunksHaveExtentBounds = detailChunks.length > 0;
    for (const tuple of detailChunks) {
      const parsed = parseRegionalChunkIndexTuple(tuple, chunkSize);
      if (!parsed.hasActualBounds) {
        allChunksHaveExtentBounds = false;
      }
      const encoded = store.readEncodedLayerChunkPayload('buildings_detail', parsed.cx, parsed.cy);
      const chunkFeats = decodeRegionalLayerPayload(encoded);
      buildingsDetailCount += chunkFeats.length;
      const nominalChunkBounds = {
        minE: parsed.cx * chunkSize,
        maxE: (parsed.cx + 1) * chunkSize,
        minN: parsed.cy * chunkSize,
        maxN: (parsed.cy + 1) * chunkSize,
      };
      const storedChunkBounds = parsed.hasActualBounds
        ? {
            minE: parsed.bounds.minEasting,
            maxE: parsed.bounds.maxEasting,
            minN: parsed.bounds.minNorthing,
            maxN: parsed.bounds.maxNorthing,
          }
        : null;
      for (const f of chunkFeats) inspectBuildingFeature(f, nominalChunkBounds, storedChunkBounds);
    }
    if (
      detailChunks.length === 0 &&
      (meta.schemaVersion === '1.3.0' ||
        meta.schemaVersion === '1.4.0' ||
        meta.schemaVersion === '1.5.0')
    ) {
      allChunksHaveExtentBounds = true;
    }
    for (const chunkedLayer of [
      'transport_local',
      'transport_paths',
      'land_local',
      'land_detail',
      'water_detail',
    ] as const) {
      const chunks = store.listLayerChunks(chunkedLayer);
      const tChunkSize = REGIONAL_VECTOR_LAYER_SPEC_BY_ID[chunkedLayer].chunkSizeMeters ?? 4096;
      for (const tuple of chunks) {
        const parsed = parseRegionalChunkIndexTuple(tuple, tChunkSize);
        if (!parsed.hasActualBounds) {
          allChunksHaveExtentBounds = false;
        }
      }
    }

    const isTwenteSubregion =
      matchesCanonical && (meta.regionId.includes('twente') || meta.regionId.includes('hengelo'));

    const audit: BakedRegionalMapAudit = {
      packPath: resolved,
      schemaVersion: meta.schemaVersion,
      extentAwareChunks: allChunksHaveExtentBounds,
      regionId: meta.regionId,
      regionName: meta.regionName,
      snapshotId: meta.snapshotId,
      sourceSha256: meta.sourceSha256,
      snapshotMode: meta.snapshotMode,
      fileSizeBytes: store.getFileSizeBytes(),
      totalFeatures: meta.totalFeatures,
      totalVertices: meta.totalVertices,
      layerFeatureCounts: Object.fromEntries(
        REGIONAL_VECTOR_LAYER_IDS.map((id: RegionalVectorLayerId) => [
          id,
          layerFeatureCounts[id] ?? 0,
        ])
      ),
      omittedCounts: meta.omittedCounts,
      buildingsEmpirical: {
        buildingsMajorCount,
        buildingsDetailCount,
        buildingsDetailChunkCount: detailChunks.length,
        totalBuildingFeatures: buildingsMajorCount + buildingsDetailCount,
        wayBuildingFeatures,
        relationBuildingFeatures,
        multipolygonBuildingFeatures,
        buildingFeaturesWithHoles,
        totalBuildingHoles,
        incompleteBuildingRelations,
        duplicateBuildingFeatureIds,
        buildingsDetailStraddlingChunkBounds,
        chunkExtentViolations,
        areaBucketsSqMeters,
        buildingTagKeysPreserved: mapToSortedNamedCounts(buildingTagKeyCounts, 30),
        nonPositiveAreaFeatures,
      },
      coverageNote: isTwenteSubregion
        ? `Sub-region pack (${meta.regionId}, schema=${meta.schemaVersion}) covers Twente only — does NOT establish empirical full-Overijssel rendering coverage.`
        : `Pack (${meta.regionId}, schema=${meta.schemaVersion}, mode=${meta.snapshotMode}) covers its configured extent only.`,
    };

    return {
      asset: {
        role: 'regional_2d_pack',
        requestedPath: packPath,
        resolvedPath: resolved,
        status: 'available',
        fileSizeBytes: store.getFileSizeBytes(),
        snapshotId: meta.snapshotId,
        sourceSha256: meta.sourceSha256,
        matchesCanonicalSnapshot: matchesCanonical,
        coverageScope: isTwenteSubregion ? 'subregion_twente' : 'synthetic_or_custom',
        notes: [audit.coverageNote],
      },
      audit,
    };
  } finally {
    store.close();
  }
}

// ============================================================================
// Stage 4b: Source-to-Output Regional Building Identity Completeness Audit (TKT-048)
// ============================================================================

function stitchRefsAndPtsForAudit(
  segments: ReadonlyArray<{ refs: number[]; pts: [number, number][] }>
): { closed: [number, number][][]; unclosedCount: number } {
  const closed: [number, number][][] = [];
  const open: Array<{ refs: number[]; pts: [number, number][] }> = [];

  for (const seg of segments) {
    if (seg.pts.length < 2 || seg.refs.length !== seg.pts.length) continue;
    if (seg.refs.length >= 4 && seg.refs[0] === seg.refs[seg.refs.length - 1]) {
      closed.push(seg.pts);
    } else {
      open.push({ refs: seg.refs.slice(), pts: seg.pts.slice() });
    }
  }

  let merged = true;
  while (merged && open.length > 1) {
    merged = false;
    loop: for (let i = 0; i < open.length; i++) {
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
          break loop;
        }
      }
    }
  }

  if (open.length > 0) {
    const coordOpen: [number, number][][] = [];
    for (const seg of open) {
      const f = seg.pts[0];
      const l = seg.pts[seg.pts.length - 1];
      if (seg.pts.length >= 4 && f[0] === l[0] && f[1] === l[1]) {
        closed.push(seg.pts);
      } else {
        coordOpen.push(seg.pts);
      }
    }
    let coordMerged = true;
    while (coordMerged && coordOpen.length > 1) {
      coordMerged = false;
      cloop: for (let i = 0; i < coordOpen.length; i++) {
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
            break cloop;
          }
        }
      }
    }
    return { closed, unclosedCount: coordOpen.length };
  }

  return { closed, unclosedCount: 0 };
}

/**
 * Reconciles every OSM building candidate intersecting a regional vector map pack's bounds
 * in the SQLite spatial index against the exact emitted `buildings_major` + `buildings_detail`
 * feature identities in the `RVMAP1` pack. Accounts explicitly for standalone buildings,
 * multipolygon relations (including outer-only-tagged), suppressed multipolygon outer ways,
 * non-physical buildings, open/degenerate geometry, missing node refs, incomplete building
 * relations, sub-minimum-area slivers, and unrecoverable source topology, verifying zero
 * unexplained missing/extra buildings, zero duplicate multipolygon outer emissions, and
 * zero chunk extent violations.
 */
export function auditRegionalBuildingCompleteness(
  indexPath: string,
  packPath: string,
  options?: {
    maxRepresentativeIds?: number;
    onProgress?: (msg: string) => void;
  }
): RegionalBuildingCompletenessAudit {
  const maxSamples = options?.maxRepresentativeIds ?? 5;
  const onProgress = options?.onProgress ?? (() => {});
  const RTREE_PAD_DEG = 1e-4;
  const BATCH_SIZE = 500;

  const store = new RegionalVectorMapSqliteStore(path.resolve(packPath), {
    allowCustomSnapshot: true,
    allowSynthetic: true,
  });
  const db = new DatabaseSync(path.resolve(indexPath), { readOnly: true });

  try {
    const meta = store.getMetadata();
    const manifestLayers = store.listManifestLayers();
    const layerCounts: Record<string, number> = {};
    for (const l of manifestLayers) layerCounts[l.layerId] = l.featureCount;

    onProgress(
      `[Completeness] Reconciling source OSM buildings in "${meta.regionId}" against ${path.basename(packPath)}...`
    );

    const emittedWayIds = new Set<number>();
    const emittedRelIds = new Set<number>();
    const actualEmittedIds = new Set<string>();
    const chunkExtentViolations = emptyCountWithSamples();
    let buildingsMajorEmitted = 0;
    let buildingsDetailEmitted = 0;

    if ((layerCounts.buildings_major ?? 0) > 0) {
      const majorFeats = decodeRegionalLayerPayload(
        store.readEncodedLayerPayload('buildings_major')
      );
      buildingsMajorEmitted = majorFeats.length;
      for (const f of majorFeats) {
        actualEmittedIds.add(f.id);
        if (f.osmType === 'way') emittedWayIds.add(f.osmId);
        else if (f.osmType === 'relation') emittedRelIds.add(f.osmId);
      }
    }

    const detailChunks = store.listLayerChunks('buildings_detail');
    const chunkSize = REGIONAL_VECTOR_LAYER_SPEC_BY_ID.buildings_detail.chunkSizeMeters ?? 4096;
    let extentAwareChunks =
      detailChunks.length > 0 ||
      meta.schemaVersion === '1.3.0' ||
      meta.schemaVersion === '1.4.0' ||
      meta.schemaVersion === '1.5.0';
    for (const tuple of detailChunks) {
      const parsed = parseRegionalChunkIndexTuple(tuple, chunkSize);
      if (!parsed.hasActualBounds) extentAwareChunks = false;
      const chunkFeats = decodeRegionalLayerPayload(
        store.readEncodedLayerChunkPayload('buildings_detail', parsed.cx, parsed.cy)
      );
      buildingsDetailEmitted += chunkFeats.length;
      for (const f of chunkFeats) {
        actualEmittedIds.add(f.id);
        if (f.osmType === 'way') emittedWayIds.add(f.osmId);
        else if (f.osmType === 'relation') emittedRelIds.add(f.osmId);

        if (parsed.hasActualBounds) {
          const bbox = computeFeatureBBoxUtm(f);
          if (
            bbox &&
            (bbox.minE < parsed.bounds.minEasting - 1e-4 ||
              bbox.maxE > parsed.bounds.maxEasting + 1e-4 ||
              bbox.minN < parsed.bounds.minNorthing - 1e-4 ||
              bbox.maxN > parsed.bounds.maxNorthing + 1e-4)
          ) {
            const lonLat = utm32NToGeo(f.anchorUtm[0], f.anchorUtm[1]);
            recordCountSample(
              chunkExtentViolations,
              {
                id: f.id,
                lonLat: [Number(lonLat[0].toFixed(6)), Number(lonLat[1].toFixed(6))],
                summary: `chunk=${parsed.cx}:${parsed.cy}`,
              },
              maxSamples
            );
          }
        }
      }
    }

    const geoBBox = meta.geoBounds;
    const padMaxLon = geoBBox.maxLon + RTREE_PAD_DEG;
    const padMinLon = geoBBox.minLon - RTREE_PAD_DEG;
    const padMaxLat = geoBBox.maxLat + RTREE_PAD_DEG;
    const padMinLat = geoBBox.minLat - RTREE_PAD_DEG;

    // 1. Scan relations intersecting pack bounds
    const relRows = db
      .prepare(
        `SELECT rel.id, rel.members_json, rel.tags_json,
                r.min_lon, r.max_lon, r.min_lat, r.max_lat
         FROM relation_rtree r
         JOIN relations rel ON rel.id = r.id
         WHERE r.min_lon <= ? AND r.max_lon >= ? AND r.min_lat <= ? AND r.max_lat >= ?`
      )
      .all(padMaxLon, padMinLon, padMaxLat, padMinLat) as Array<{
      id: number;
      members_json: string;
      tags_json: string | null;
      min_lon: number;
      max_lon: number;
      min_lat: number;
      max_lat: number;
    }>;

    interface AuditBuildingRel {
      id: number;
      outerWayIds: number[];
      innerWayIds: number[];
      centerLonLat: [number, number];
    }

    const candidateRels = new Map<number, AuditBuildingRel>();
    const pendingUntagged: Array<AuditBuildingRel & { tags: Record<string, string> }> = [];
    const neededRelWayIds = new Set<number>();
    const governedBuildingOuterWayIds = new Set<number>();
    const outerWayToRelId = new Map<number, number>();
    let nonPhysicalBuildingRelations = 0;
    let incompleteBuildingRelationsOmitted = 0;

    for (const row of relRows) {
      const tags = parseTagsJson(row.tags_json);
      if (!tags || tags.type !== 'multipolygon') continue;

      const members = JSON.parse(row.members_json) as Array<{
        type: string;
        ref: number;
        role: string;
      }>;
      const outerWayIds: number[] = [];
      const innerWayIds: number[] = [];
      for (const m of members) {
        if (m.type !== 'way') continue;
        if (m.role === 'outer' || m.role === '') outerWayIds.push(m.ref);
        else if (m.role === 'inner') innerWayIds.push(m.ref);
      }

      const centerLonLat: [number, number] = [
        Number(((row.min_lon + row.max_lon) * 0.5).toFixed(6)),
        Number(((row.min_lat + row.max_lat) * 0.5).toFixed(6)),
      ];

      const physBldg = classifyPhysicalBuilding(tags);
      if (physBldg) {
        if (physBldg.status === 'non_physical') {
          nonPhysicalBuildingRelations += 1;
          for (const wid of outerWayIds) governedBuildingOuterWayIds.add(wid);
          continue;
        }
        if (outerWayIds.length === 0 || outerWayIds.length + innerWayIds.length > 50_000) {
          incompleteBuildingRelationsOmitted += 1;
          continue;
        }
        for (const wid of outerWayIds) {
          neededRelWayIds.add(wid);
          governedBuildingOuterWayIds.add(wid);
          outerWayToRelId.set(wid, row.id);
        }
        for (const wid of innerWayIds) neededRelWayIds.add(wid);
        candidateRels.set(row.id, { id: row.id, outerWayIds, innerWayIds, centerLonLat });
        continue;
      }

      if (
        !hasConflictingPrimaryNonBuildingRelationTag(tags) &&
        outerWayIds.length > 0 &&
        outerWayIds.length + innerWayIds.length <= 50_000
      ) {
        for (const wid of outerWayIds) neededRelWayIds.add(wid);
        for (const wid of innerWayIds) neededRelWayIds.add(wid);
        pendingUntagged.push({ id: row.id, tags, outerWayIds, innerWayIds, centerLonLat });
      }
    }

    const relWayRefs = new Map<number, number[]>();
    const relWayTags = new Map<number, Record<string, string> | null>();
    if (neededRelWayIds.size > 0) {
      const idsArr = Array.from(neededRelWayIds);
      for (let i = 0; i < idsArr.length; i += BATCH_SIZE) {
        const chunk = idsArr.slice(i, i + BATCH_SIZE);
        const rows = db
          .prepare(`SELECT id, refs_json, tags_json FROM ways WHERE id IN (${chunk.map(() => '?').join(',')})`)
          .all(...chunk) as Array<{ id: number; refs_json: string; tags_json: string | null }>;
        for (const r of rows) {
          relWayRefs.set(r.id, JSON.parse(r.refs_json) as number[]);
          relWayTags.set(r.id, parseTagsJson(r.tags_json));
        }
      }
    }

    for (const pending of pendingUntagged) {
      let hasValidOuter = false;
      let sawNonPhysical = false;
      let sawConflict = false;
      for (const wid of pending.outerWayIds) {
        const ot = relWayTags.get(wid);
        if (!ot) continue;
        const b = classifyPhysicalBuilding(ot);
        if (b?.status === 'valid') hasValidOuter = true;
        else if (b?.status === 'non_physical') sawNonPhysical = true;
        else if (hasConflictingPrimaryNonBuildingRelationTag(ot)) sawConflict = true;
      }
      if (hasValidOuter && !sawConflict) {
        for (const wid of pending.outerWayIds) {
          governedBuildingOuterWayIds.add(wid);
          outerWayToRelId.set(wid, pending.id);
        }
        candidateRels.set(pending.id, {
          id: pending.id,
          outerWayIds: pending.outerWayIds,
          innerWayIds: pending.innerWayIds,
          centerLonLat: pending.centerLonLat,
        });
      } else if (sawNonPhysical && !sawConflict) {
        nonPhysicalBuildingRelations += 1;
        for (const wid of pending.outerWayIds) governedBuildingOuterWayIds.add(wid);
      }
    }

    // 2. Scan ways intersecting pack bounds
    const wayIterStmt = db.prepare(
      `SELECT w.id, w.refs_json, w.tags_json,
              r.min_lon, r.max_lon, r.min_lat, r.max_lat
       FROM way_rtree r
       JOIN ways w ON w.id = r.id
       WHERE r.min_lon <= ? AND r.max_lon >= ? AND r.min_lat <= ? AND r.max_lat >= ?`
    );

    interface AuditBuildingWay {
      id: number;
      refs: number[];
      centerLonLat: [number, number];
    }

    const candidateWayIds = new Set<number>();
    const absentCandidateWays: AuditBuildingWay[] = [];
    let suppressedMultipolygonOuterWays = 0;
    let nonPhysicalBuildingWays = 0;
    let openOrDegenerateBuildingWays = 0;

    for (const row of wayIterStmt.iterate(padMaxLon, padMinLon, padMaxLat, padMinLat) as IterableIterator<{
      id: number;
      refs_json: string;
      tags_json: string | null;
      min_lon: number;
      max_lon: number;
      min_lat: number;
      max_lat: number;
    }>) {
      const tags = parseTagsJson(row.tags_json);
      if (!tags) continue;
      const phys = classifyPhysicalBuilding(tags);
      if (!phys) continue;

      if (governedBuildingOuterWayIds.has(row.id)) {
        suppressedMultipolygonOuterWays += 1;
        continue;
      }
      if (phys.status === 'non_physical') {
        nonPhysicalBuildingWays += 1;
        continue;
      }

      const refs = JSON.parse(row.refs_json) as number[];
      const isClosedArea = refs.length >= 4 && refs[0] === refs[refs.length - 1] && tags.area !== 'no';
      if (!isClosedArea) {
        openOrDegenerateBuildingWays += 1;
        continue;
      }

      candidateWayIds.add(row.id);
      if (!emittedWayIds.has(row.id)) {
        absentCandidateWays.push({
          id: row.id,
          refs,
          centerLonLat: [
            Number(((row.min_lon + row.max_lon) * 0.5).toFixed(6)),
            Number(((row.min_lat + row.max_lat) * 0.5).toFixed(6)),
          ],
        });
      }
    }

    const absentCandidateRels: AuditBuildingRel[] = [];
    for (const rel of candidateRels.values()) {
      if (!emittedRelIds.has(rel.id)) {
        absentCandidateRels.push(rel);
      }
    }

    // 3. Resolve node coordinates ONLY for absent candidates to classify exact omission reasons
    const absentNodeIds = new Set<number>();
    for (const w of absentCandidateWays) {
      for (const nid of w.refs) absentNodeIds.add(nid);
    }
    for (const rel of absentCandidateRels) {
      for (const wid of rel.outerWayIds) {
        for (const nid of relWayRefs.get(wid) ?? []) absentNodeIds.add(nid);
      }
      for (const wid of rel.innerWayIds) {
        for (const nid of relWayRefs.get(wid) ?? []) absentNodeIds.add(nid);
      }
    }

    const nodeUtmMap = new Map<number, [number, number]>();
    if (absentNodeIds.size > 0) {
      const arr = Array.from(absentNodeIds);
      for (let i = 0; i < arr.length; i += BATCH_SIZE) {
        const chunk = arr.slice(i, i + BATCH_SIZE);
        const rows = db
          .prepare(`SELECT id, lon, lat FROM nodes WHERE id IN (${chunk.map(() => '?').join(',')})`)
          .all(...chunk) as Array<{ id: number; lon: number; lat: number }>;
        for (const r of rows) {
          nodeUtmMap.set(r.id, geoToUtm32N(r.lon, r.lat));
        }
      }
    }

    const resolvePts = (refs: readonly number[]): [number, number][] | null => {
      const pts: [number, number][] = [];
      for (let i = 0; i < refs.length; i++) {
        const p = nodeUtmMap.get(refs[i]);
        if (!p) return null;
        pts.push(p);
      }
      return pts;
    };

    let missingNodeRefsOmitted = 0;
    let subMinAreaOmitted = 0;
    let invalidSourceTopologyOmitted = 0;
    const unexplainedMissingBuildings = emptyCountWithSamples();
    const unexplainedExtraBuildings = emptyCountWithSamples();
    const duplicateMultipolygonOuterEmissions = emptyCountWithSamples();

    for (const w of absentCandidateWays) {
      const pts = resolvePts(w.refs);
      if (!pts || pts.length < 4) {
        missingNodeRefsOmitted += 1;
        continue;
      }
      const area = computePolygonAreaSqMeters(pts);
      if (area < RVMAP_MIN_PHYSICAL_BUILDING_AREA_SQM) {
        subMinAreaOmitted += 1;
        continue;
      }
      const simp = simplifyBuildingRingSafelyUtm(pts, 0, RVMAP_MIN_PHYSICAL_BUILDING_AREA_SQM);
      if (!simp) {
        invalidSourceTopologyOmitted += 1;
        continue;
      }
      recordCountSample(
        unexplainedMissingBuildings,
        {
          id: `osm:way:${w.id}`,
          lonLat: w.centerLonLat,
          summary: `valid standalone building (${Math.round(area)} m²) missing from RVMAP1`,
        },
        maxSamples
      );
    }

    for (const rel of absentCandidateRels) {
      let missing = 0;
      const outerSegs: Array<{ refs: number[]; pts: [number, number][] }> = [];
      for (const wid of rel.outerWayIds) {
        const refs = relWayRefs.get(wid);
        const pts = refs ? resolvePts(refs) : null;
        if (!refs || !pts || pts.length < 2) {
          missing += 1;
        } else {
          outerSegs.push({ refs, pts });
        }
      }
      const innerSegs: Array<{ refs: number[]; pts: [number, number][] }> = [];
      for (const wid of rel.innerWayIds) {
        const refs = relWayRefs.get(wid);
        const pts = refs ? resolvePts(refs) : null;
        if (!refs || !pts || pts.length < 2) {
          missing += 1;
        } else {
          innerSegs.push({ refs, pts });
        }
      }
      const outerStitched = stitchRefsAndPtsForAudit(outerSegs);
      const innerStitched = stitchRefsAndPtsForAudit(innerSegs);
      if (
        missing > 0 ||
        outerStitched.unclosedCount > 0 ||
        innerStitched.unclosedCount > 0 ||
        outerStitched.closed.length === 0
      ) {
        incompleteBuildingRelationsOmitted += 1;
        continue;
      }

      const validOuters = outerStitched.closed
        .map((ring) => ({ ring, area: computePolygonAreaSqMeters(ring), holes: [] as [number, number][][], holeArea: 0 }))
        .filter((o) => o.area >= RVMAP_MIN_PHYSICAL_BUILDING_AREA_SQM)
        .sort((a, b) => b.area - a.area);
      if (validOuters.length === 0) {
        subMinAreaOmitted += 1;
        continue;
      }

      for (const innerRing of innerStitched.closed) {
        const ha = computePolygonAreaSqMeters(innerRing);
        if (ha < 4.0) continue;
        let bestIdx = -1;
        let bestArea = Infinity;
        for (let oi = 0; oi < validOuters.length; oi++) {
          if (
            validOuters[oi].area > ha &&
            validOuters[oi].area < bestArea &&
            isRingEnclosedByOuterUtm(innerRing, validOuters[oi].ring)
          ) {
            bestArea = validOuters[oi].area;
            bestIdx = oi;
          }
        }
        if (bestIdx >= 0) {
          validOuters[bestIdx].holes.push(innerRing);
          validOuters[bestIdx].holeArea += ha;
        }
      }

      const rawNet = validOuters.reduce((acc, o) => acc + Math.max(0, o.area - o.holeArea), 0);
      if (rawNet < RVMAP_MIN_PHYSICAL_BUILDING_AREA_SQM) {
        subMinAreaOmitted += 1;
        continue;
      }

      let validParts = 0;
      for (const o of validOuters) {
        if (
          simplifyBuildingPolygonSafelyUtm(
            o.ring,
            o.holes,
            0,
            RVMAP_MIN_PHYSICAL_BUILDING_AREA_SQM,
            4.0
          )
        ) {
          validParts += 1;
        }
      }
      if (validParts === 0) {
        invalidSourceTopologyOmitted += 1;
        continue;
      }

      recordCountSample(
        unexplainedMissingBuildings,
        {
          id: `osm:relation:${rel.id}`,
          lonLat: rel.centerLonLat,
          summary: `valid multipolygon building (${Math.round(rawNet)} m²) missing from RVMAP1`,
        },
        maxSamples
      );
    }

    // 4. Check for duplicate multipolygon outer emissions & unexplained extra emitted IDs
    for (const wid of emittedWayIds) {
      if (governedBuildingOuterWayIds.has(wid)) {
        const ownerRelId = outerWayToRelId.get(wid);
        recordCountSample(
          duplicateMultipolygonOuterEmissions,
          {
            id: `osm:way:${wid}`,
            summary: ownerRelId ? `outer way also governed by relation/${ownerRelId}` : 'governed multipolygon outer way',
          },
          maxSamples
        );
      } else if (!candidateWayIds.has(wid)) {
        recordCountSample(
          unexplainedExtraBuildings,
          { id: `osm:way:${wid}`, summary: 'emitted way not in eligible source candidates' },
          maxSamples
        );
      }
    }

    for (const rid of emittedRelIds) {
      if (!candidateRels.has(rid)) {
        recordCountSample(
          unexplainedExtraBuildings,
          { id: `osm:relation:${rid}`, summary: 'emitted relation not in eligible source candidates' },
          maxSamples
        );
      }
    }

    const totalAccountedAbsent =
      missingNodeRefsOmitted +
      incompleteBuildingRelationsOmitted +
      subMinAreaOmitted +
      invalidSourceTopologyOmitted;
    const expectedEmittedCount =
      candidateWayIds.size + candidateRels.size - totalAccountedAbsent;
    const actualEmittedCount = actualEmittedIds.size;

    const reconciledCleanly =
      unexplainedMissingBuildings.count === 0 &&
      unexplainedExtraBuildings.count === 0 &&
      duplicateMultipolygonOuterEmissions.count === 0 &&
      chunkExtentViolations.count === 0 &&
      expectedEmittedCount === actualEmittedCount;

    return {
      regionId: meta.regionId,
      packSchemaVersion: meta.schemaVersion,
      extentAwareChunks,
      sourceRegionCounts: {
        standaloneClosedBuildingWayCandidates: candidateWayIds.size,
        multipolygonBuildingRelationCandidates: candidateRels.size,
        suppressedMultipolygonOuterWays,
        nonPhysicalBuildingWays,
        nonPhysicalBuildingRelations,
        openOrDegenerateBuildingWays,
      },
      accountedExclusions: {
        missingNodeRefsOmitted,
        incompleteBuildingRelationsOmitted,
        subMinAreaOmitted,
        invalidSourceTopologyOmitted,
      },
      outputCounts: {
        buildingsMajorEmitted,
        buildingsDetailEmitted,
        totalEmittedBuildingFeatures: buildingsMajorEmitted + buildingsDetailEmitted,
        emittedWays: emittedWayIds.size,
        emittedRelations: emittedRelIds.size,
      },
      reconciliation: {
        expectedEmittedCount,
        actualEmittedCount,
        unexplainedMissingBuildings,
        unexplainedExtraBuildings,
        duplicateMultipolygonOuterEmissions,
        chunkExtentViolations,
        reconciledCleanly,
      },
    };
  } finally {
    store.close();
    db.close();
  }
}

// ============================================================================
// Stage 4c: Source-to-Output Regional Transport Completeness Audit (TKT-049)
// ============================================================================

const REGIONAL_TRANSPORT_LAYER_IDS: readonly PhysicalHighwayLayerId[] = [
  'transport_primary',
  'transport_secondary',
  'transport_local',
  'transport_paths',
];

/**
 * Reconciles every OSM `highway=*` element intersecting a regional vector map pack's bounds
 * in the SQLite spatial index against the exact emitted highway features across all four
 * progressive transport layers (`transport_primary`, `transport_secondary`, `transport_local`,
 * `transport_paths`), reusing `classifyPhysicalHighway` directly from `RegionalVectorMapBuilder`.
 *
 * Explicitly verifies:
 * - Zero unexplained missing or extra physical highways/paths/plazas,
 * - Zero duplicate transport feature IDs across or within transport tiers,
 * - Zero chunk extent containment violations across chunked `transport_local` and `transport_paths`,
 * - Explicit accounting for every non-physical lifecycle, construction, indoor corridor,
 *   non-linear tag, missing-node, or degenerate geometry exclusion.
 */
export function auditRegionalTransportCompleteness(
  indexPath: string,
  packPath: string,
  options?: {
    maxRepresentativeIds?: number;
    onProgress?: (msg: string) => void;
  }
): RegionalTransportCompletenessAudit {
  const maxSamples = options?.maxRepresentativeIds ?? 5;
  const onProgress = options?.onProgress ?? (() => {});
  const resolvedIndex = path.resolve(indexPath);
  const resolvedPack = path.resolve(packPath);

  const store = new RegionalVectorMapSqliteStore(resolvedPack, {
    allowCustomSnapshot: true,
    allowSynthetic: true,
  });
  const db = new DatabaseSync(resolvedIndex, { readOnly: true });

  try {
    const meta = store.getMetadata();
    const manifestLayerSet = new Set(store.listManifestLayers().map((l) => l.layerId));
    const geoBBox = meta.geoBounds;
    const RTREE_PAD_DEG = 1e-4;
    const padMaxLon = geoBBox.maxLon + RTREE_PAD_DEG;
    const padMinLon = geoBBox.minLon - RTREE_PAD_DEG;
    const padMaxLat = geoBBox.maxLat + RTREE_PAD_DEG;
    const padMinLat = geoBBox.minLat - RTREE_PAD_DEG;

    onProgress(
      `[Regional Transport Completeness] Scanning pack "${meta.regionId}" (${meta.schemaVersion})...`
    );

    const emittedByLayer: Record<PhysicalHighwayLayerId, number> = {
      transport_primary: 0,
      transport_secondary: 0,
      transport_local: 0,
      transport_paths: 0,
    };
    const emittedByKindMap = new Map<string, number>();
    const emittedHighwayIds = new Set<string>();
    const emittedWayIds = new Set<number>();
    const emittedRelIds = new Set<number>();
    const duplicateTransportFeatureIds = emptyCountWithSamples();
    const straddlingNominalChunkBounds = emptyCountWithSamples();
    const chunkExtentViolations = emptyCountWithSamples();

    let emittedPedestrianAndServiceAreas = 0;
    let emittedClosedLoops = 0;
    const emittedGradeSeparated = {
      elevated: 0,
      undergroundTunnel: 0,
      coveredPassage: 0,
      openCutting: 0,
      nonZeroLayer: 0,
    };

    const representativeInspectionSamples = {
      residential: [] as RepresentativeElementSample[],
      pedestrianAreas: [] as RepresentativeElementSample[],
      serviceAndDriveways: [] as RepresentativeElementSample[],
      tracks: [] as RepresentativeElementSample[],
      cyclewaysAndFootways: [] as RepresentativeElementSample[],
      gradeSeparated: [] as RepresentativeElementSample[],
    };

    const pushSample = (
      list: RepresentativeElementSample[],
      feat: RegionalVectorFeature,
      summary: string
    ) => {
      if (list.length >= maxSamples) return;
      const lonLat = utm32NToGeo(feat.anchorUtm[0], feat.anchorUtm[1]);
      list.push({
        id: feat.id,
        lonLat: [Number(lonLat[0].toFixed(6)), Number(lonLat[1].toFixed(6))],
        summary,
      });
    };

    const inspectTransportFeature = (
      layerId: PhysicalHighwayLayerId,
      feat: RegionalVectorFeature,
      nominalChunkBounds?: { minE: number; maxE: number; minN: number; maxN: number },
      storedChunkBounds?: { minE: number; maxE: number; minN: number; maxN: number } | null
    ) => {
      if (nominalChunkBounds || storedChunkBounds) {
        const bbox = computeFeatureBBoxUtm(feat);
        if (bbox) {
          if (
            nominalChunkBounds &&
            (bbox.minE < nominalChunkBounds.minE ||
              bbox.maxE > nominalChunkBounds.maxE ||
              bbox.minN < nominalChunkBounds.minN ||
              bbox.maxN > nominalChunkBounds.maxN)
          ) {
            const lonLat = utm32NToGeo(feat.anchorUtm[0], feat.anchorUtm[1]);
            recordCountSample(
              straddlingNominalChunkBounds,
              {
                id: feat.id,
                lonLat: [Number(lonLat[0].toFixed(6)), Number(lonLat[1].toFixed(6))],
                summary: `layer=${layerId} kind=${feat.kind}`,
              },
              maxSamples
            );
          }
          if (
            storedChunkBounds &&
            (bbox.minE < storedChunkBounds.minE - 1e-4 ||
              bbox.maxE > storedChunkBounds.maxE + 1e-4 ||
              bbox.minN < storedChunkBounds.minN - 1e-4 ||
              bbox.maxN > storedChunkBounds.maxN + 1e-4)
          ) {
            const lonLat = utm32NToGeo(feat.anchorUtm[0], feat.anchorUtm[1]);
            recordCountSample(
              chunkExtentViolations,
              {
                id: feat.id,
                lonLat: [Number(lonLat[0].toFixed(6)), Number(lonLat[1].toFixed(6))],
                summary: `layer=${layerId} bbox exceeds stored chunk bounds`,
              },
              maxSamples
            );
          }
        }
      }

      // Only reconcile highway=* features (railways and waterways share transport_primary/secondary)
      const hwTag = feat.tags?.highway;
      if (!hwTag) return;

      emittedByLayer[layerId] += 1;
      incrementBoundedMap(emittedByKindMap, feat.kind, 256);

      if (emittedHighwayIds.has(feat.id)) {
        recordCountSample(
          duplicateTransportFeatureIds,
          { id: feat.id, summary: `duplicate in ${layerId}` },
          maxSamples
        );
      } else {
        emittedHighwayIds.add(feat.id);
      }

      if (feat.osmType === 'way') emittedWayIds.add(feat.osmId);
      else if (feat.osmType === 'relation') emittedRelIds.add(feat.osmId);

      if (feat.geomType === 'Polygon' || feat.geomType === 'MultiPolygon') {
        emittedPedestrianAndServiceAreas += 1;
        pushSample(
          representativeInspectionSamples.pedestrianAreas,
          feat,
          `${feat.kind} (highway=${hwTag}, area=${Math.round(feat.areaSqMeters ?? 0)}m2)`
        );
      } else if (feat.geomType === 'LineString') {
        const pts = feat.coords as [number, number][];
        if (
          pts.length >= 4 &&
          Math.abs(pts[0][0] - pts[pts.length - 1][0]) < 1e-4 &&
          Math.abs(pts[0][1] - pts[pts.length - 1][1]) < 1e-4
        ) {
          emittedClosedLoops += 1;
        }
      }

      const placement = feat.tags?.placement;
      const layerVal = feat.tags?.layer;
      if (placement === 'elevated') emittedGradeSeparated.elevated += 1;
      else if (placement === 'underground_tunnel') emittedGradeSeparated.undergroundTunnel += 1;
      else if (placement === 'covered_passage') emittedGradeSeparated.coveredPassage += 1;
      else if (placement === 'open_cutting') emittedGradeSeparated.openCutting += 1;
      if (layerVal && layerVal !== '0') emittedGradeSeparated.nonZeroLayer += 1;

      if (placement || (layerVal && layerVal !== '0')) {
        pushSample(
          representativeInspectionSamples.gradeSeparated,
          feat,
          `${feat.kind} placement=${placement ?? 'surface'} layer=${layerVal ?? '0'}${feat.name ? ` "${feat.name}"` : ''}`
        );
      }
      if (feat.kind === 'residential' || feat.kind === 'living_street') {
        pushSample(
          representativeInspectionSamples.residential,
          feat,
          `${feat.kind}${feat.name ? ` "${feat.name}"` : ''}`
        );
      } else if (
        feat.kind === 'service' ||
        feat.kind === 'service_alley' ||
        feat.kind === 'service_driveway' ||
        feat.kind === 'service_parking_aisle'
      ) {
        pushSample(
          representativeInspectionSamples.serviceAndDriveways,
          feat,
          `${feat.kind}${feat.tags?.service ? ` (service=${feat.tags.service})` : ''}`
        );
      } else if (feat.kind === 'track') {
        pushSample(
          representativeInspectionSamples.tracks,
          feat,
          `track${feat.name ? ` "${feat.name}"` : ''}`
        );
      } else if (feat.kind === 'cycleway' || feat.kind === 'footway' || feat.kind === 'path') {
        pushSample(
          representativeInspectionSamples.cyclewaysAndFootways,
          feat,
          `${feat.kind}${feat.name ? ` "${feat.name}"` : ''}`
        );
      }
    };

    let transportLocalChunkCount = 0;
    let transportPathsChunkCount = 0;
    let extentAwareChunks =
      meta.schemaVersion === '1.3.0' ||
      meta.schemaVersion === '1.4.0' ||
      meta.schemaVersion === '1.5.0';

    for (const layerId of REGIONAL_TRANSPORT_LAYER_IDS) {
      if (!manifestLayerSet.has(layerId)) continue;
      const spec = REGIONAL_VECTOR_LAYER_SPEC_BY_ID[layerId];
      if (spec.deliveryMode === 'monolithic') {
        const feats = decodeRegionalLayerPayload(store.readEncodedLayerPayload(layerId));
        for (const f of feats) inspectTransportFeature(layerId, f);
      } else {
        const chunks = store.listLayerChunks(layerId);
        if (layerId === 'transport_local') transportLocalChunkCount = chunks.length;
        if (layerId === 'transport_paths') transportPathsChunkCount = chunks.length;
        const chunkSize = spec.chunkSizeMeters ?? 4096;
        for (const tuple of chunks) {
          const parsed = parseRegionalChunkIndexTuple(tuple, chunkSize);
          if (!parsed.hasActualBounds) extentAwareChunks = false;
          const chunkFeats = decodeRegionalLayerPayload(
            store.readEncodedLayerChunkPayload(layerId, parsed.cx, parsed.cy)
          );
          const nominalBounds = {
            minE: parsed.cx * chunkSize,
            maxE: (parsed.cx + 1) * chunkSize,
            minN: parsed.cy * chunkSize,
            maxN: (parsed.cy + 1) * chunkSize,
          };
          const storedBounds = parsed.hasActualBounds
            ? {
                minE: parsed.bounds.minEasting,
                maxE: parsed.bounds.maxEasting,
                minN: parsed.bounds.minNorthing,
                maxN: parsed.bounds.maxNorthing,
              }
            : null;
          for (const f of chunkFeats) {
            inspectTransportFeature(layerId, f, nominalBounds, storedBounds);
          }
        }
      }
    }

    onProgress(
      `[Regional Transport Completeness] Scanning SQLite source highway=* candidates in region bbox...`
    );

    const sourceHighwaysByValueMap = new Map<string, number>();
    let nonPhysicalLifecycleOmitted = 0;
    let constructionOmitted = 0;
    let indoorCorridorsOmitted = 0;
    let nonLinearHighwayTagsOmitted = 0;
    let suppressedHighwayAreaOuterWays = 0;
    let missingNodeRefsOmitted = 0;
    let degenerateZeroLengthOrAreaOmitted = 0;
    let incompleteHighwayAreaRelationsOmitted = 0;
    let invalidSourceTopologyOmitted = 0;

    const recordExclusion = (reason: string) => {
      if (reason === 'non_physical_lifecycle') nonPhysicalLifecycleOmitted += 1;
      else if (reason === 'under_construction') constructionOmitted += 1;
      else if (reason === 'indoor_corridor') indoorCorridorsOmitted += 1;
      else nonLinearHighwayTagsOmitted += 1;
    };

    // 1. Scan multipolygon relations for highway areas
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

    interface SourceHighwayAreaRel {
      id: number;
      layerId: PhysicalHighwayLayerId;
      outerWayIds: number[];
      innerWayIds: number[];
    }
    const candidateAreaRels: SourceHighwayAreaRel[] = [];
    const neededRelWayIds = new Set<number>();
    const suppressedHighwayAreaOuterWayIds = new Set<number>();

    for (const row of relRows) {
      const tags = parseTagsJson(row.tags_json);
      if (!tags || tags.type !== 'multipolygon' || !tags.highway) continue;
      if (classifyPhysicalBuilding(tags)) continue;

      incrementBoundedMap(sourceHighwaysByValueMap, tags.highway.trim().toLowerCase(), 512);
      const cls = classifyPhysicalHighway(tags, { isMultipolygon: true });
      if (!cls) continue;

      const members = JSON.parse(row.members_json) as Array<{
        type: string;
        ref: number;
        role: string;
      }>;
      const outerWayIds: number[] = [];
      const innerWayIds: number[] = [];
      for (const m of members) {
        if (m.type !== 'way') continue;
        if (m.role === 'outer' || m.role === '') outerWayIds.push(m.ref);
        else if (m.role === 'inner') innerWayIds.push(m.ref);
      }

      if (cls.status === 'excluded') {
        recordExclusion(cls.reason);
        for (const wid of outerWayIds) suppressedHighwayAreaOuterWayIds.add(wid);
        continue;
      }

      for (const wid of outerWayIds) suppressedHighwayAreaOuterWayIds.add(wid);
      if (outerWayIds.length === 0 || outerWayIds.length + innerWayIds.length > 50_000) {
        incompleteHighwayAreaRelationsOmitted += 1;
        continue;
      }
      for (const wid of outerWayIds) neededRelWayIds.add(wid);
      for (const wid of innerWayIds) neededRelWayIds.add(wid);
      candidateAreaRels.push({
        id: row.id,
        layerId: cls.layerId,
        outerWayIds,
        innerWayIds,
      });
    }

    const relWayRefs = new Map<number, number[]>();
    if (neededRelWayIds.size > 0) {
      const ids = Array.from(neededRelWayIds);
      for (let i = 0; i < ids.length; i += 500) {
        const chunk = ids.slice(i, i + 500);
        const rows = db
          .prepare(`SELECT id, refs_json FROM ways WHERE id IN (${chunk.map(() => '?').join(',')})`)
          .all(...chunk) as Array<{ id: number; refs_json: string }>;
        for (const r of rows) {
          relWayRefs.set(r.id, JSON.parse(r.refs_json) as number[]);
        }
      }
    }

    // 2. Scan ways in region bbox for highway=*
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

    interface SourceHighwayWay {
      id: number;
      refs: number[];
      layerId: PhysicalHighwayLayerId;
      geometryRole: 'line' | 'area';
      highwayTag: string;
    }
    const candidateWays: SourceHighwayWay[] = [];
    const neededNodeIds = new Set<number>();

    for (const rel of candidateAreaRels) {
      for (const wid of rel.outerWayIds) {
        const refs = relWayRefs.get(wid);
        if (refs) for (const n of refs) neededNodeIds.add(n);
      }
      for (const wid of rel.innerWayIds) {
        const refs = relWayRefs.get(wid);
        if (refs) for (const n of refs) neededNodeIds.add(n);
      }
    }

    for (const row of wayRows) {
      const tags = parseTagsJson(row.tags_json);
      if (!tags || !tags.highway) continue;
      incrementBoundedMap(sourceHighwaysByValueMap, tags.highway.trim().toLowerCase(), 512);
      const refs = JSON.parse(row.refs_json) as number[];
      const isClosedWay = refs.length >= 4 && refs[0] === refs[refs.length - 1];
      const cls = classifyPhysicalHighway(tags, { isClosedWay });
      if (!cls) continue;

      if (cls.status === 'excluded') {
        recordExclusion(cls.reason);
        continue;
      }

      if (cls.geometryRole === 'area') {
        if (suppressedHighwayAreaOuterWayIds.has(row.id)) {
          suppressedHighwayAreaOuterWays += 1;
          continue;
        }
        for (const n of refs) neededNodeIds.add(n);
        candidateWays.push({
          id: row.id,
          refs,
          layerId: cls.layerId,
          geometryRole: 'area',
          highwayTag: cls.highwayTag,
        });
      } else {
        if (refs.length < 2) {
          degenerateZeroLengthOrAreaOmitted += 1;
          continue;
        }
        for (const n of refs) neededNodeIds.add(n);
        candidateWays.push({
          id: row.id,
          refs,
          layerId: cls.layerId,
          geometryRole: 'line',
          highwayTag: cls.highwayTag,
        });
      }
    }

    // 3. Batch-resolve UTM coordinates
    const nodeUtmMap = new Map<number, [number, number]>();
    const nodeIdsArr = Array.from(neededNodeIds);
    const BATCH = 500;
    const stmt500 = db.prepare(
      `SELECT id, lon, lat FROM nodes WHERE id IN (${new Array(BATCH).fill('?').join(',')})`
    );
    for (let i = 0; i < nodeIdsArr.length; i += BATCH) {
      const chunk = nodeIdsArr.slice(i, i + BATCH);
      const rows = (
        chunk.length === BATCH
          ? stmt500.all(...chunk)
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

    const resolveRefs = (refs: readonly number[]): [number, number][] | null => {
      const pts: [number, number][] = [];
      for (let i = 0; i < refs.length; i++) {
        const p = nodeUtmMap.get(refs[i]);
        if (!p) return null;
        pts.push(p);
      }
      return pts;
    };

    const expectedIds = new Set<string>();

    // Evaluate highway-area relations
    for (const rel of candidateAreaRels) {
      let missing = 0;
      const outerSegs: Array<{ refs: number[]; pts: [number, number][] }> = [];
      for (const wid of rel.outerWayIds) {
        const refs = relWayRefs.get(wid);
        const pts = refs ? resolveRefs(refs) : null;
        if (!refs || !pts || pts.length < 2) missing += 1;
        else outerSegs.push({ refs, pts });
      }
      const innerSegs: Array<{ refs: number[]; pts: [number, number][] }> = [];
      for (const wid of rel.innerWayIds) {
        const refs = relWayRefs.get(wid);
        const pts = refs ? resolveRefs(refs) : null;
        if (!refs || !pts || pts.length < 2) missing += 1;
        else innerSegs.push({ refs, pts });
      }
      const oStitched = stitchRefsAndPtsForAudit(outerSegs);
      const iStitched = stitchRefsAndPtsForAudit(innerSegs);
      if (
        missing > 0 ||
        oStitched.unclosedCount > 0 ||
        iStitched.unclosedCount > 0 ||
        oStitched.closed.length === 0
      ) {
        incompleteHighwayAreaRelationsOmitted += 1;
        continue;
      }
      const validOuters = oStitched.closed
        .map((ring) => ({ ring, area: computePolygonAreaSqMeters(ring), holes: [] as [number, number][][] }))
        .filter((o) => o.area >= 1.0)
        .sort((a, b) => b.area - a.area);
      if (validOuters.length === 0) {
        degenerateZeroLengthOrAreaOmitted += 1;
        continue;
      }
      for (const hole of iStitched.closed) {
        const ha = computePolygonAreaSqMeters(hole);
        if (ha < 4.0) continue;
        let bestIdx = -1;
        let bestArea = Infinity;
        for (let oi = 0; oi < validOuters.length; oi++) {
          if (
            validOuters[oi].area > ha &&
            validOuters[oi].area < bestArea &&
            isRingEnclosedByOuterUtm(hole, validOuters[oi].ring)
          ) {
            bestArea = validOuters[oi].area;
            bestIdx = oi;
          }
        }
        if (bestIdx >= 0) validOuters[bestIdx].holes.push(hole);
      }
      const spec = REGIONAL_VECTOR_LAYER_SPEC_BY_ID[rel.layerId];
      let anyValid = false;
      for (const part of validOuters) {
        if (
          simplifyBuildingPolygonSafelyUtm(part.ring, part.holes, spec.simplifyToleranceMeters, 1.0, 4.0)
        ) {
          anyValid = true;
          break;
        }
      }
      if (!anyValid) {
        invalidSourceTopologyOmitted += 1;
        continue;
      }
      expectedIds.add(`osm:relation:${rel.id}`);
    }

    // Evaluate highway ways
    for (const cw of candidateWays) {
      const pts = resolveRefs(cw.refs);
      if (!pts) {
        missingNodeRefsOmitted += 1;
        continue;
      }
      if (cw.geometryRole === 'area') {
        if (pts.length < 4 || computePolygonAreaSqMeters(pts) < 1.0) {
          degenerateZeroLengthOrAreaOmitted += 1;
          continue;
        }
        const spec = REGIONAL_VECTOR_LAYER_SPEC_BY_ID[cw.layerId];
        if (!simplifyBuildingRingSafelyUtm(pts, spec.simplifyToleranceMeters, 1.0)) {
          invalidSourceTopologyOmitted += 1;
          continue;
        }
      } else {
        if (pts.length < 2 || computePolylineLengthMeters(pts) <= 1e-4) {
          degenerateZeroLengthOrAreaOmitted += 1;
          continue;
        }
      }
      expectedIds.add(`osm:way:${cw.id}`);
    }

    // 4. Reconcile expected vs actual emitted highway IDs
    const unexplainedMissingTransport = emptyCountWithSamples();
    const unexplainedExtraTransport = emptyCountWithSamples();

    for (const id of expectedIds) {
      if (!emittedHighwayIds.has(id)) {
        recordCountSample(unexplainedMissingTransport, { id }, maxSamples);
      }
    }
    for (const id of emittedHighwayIds) {
      if (!expectedIds.has(id)) {
        recordCountSample(unexplainedExtraTransport, { id }, maxSamples);
      }
    }

    const expectedEmittedCount = expectedIds.size;
    const actualEmittedCount = emittedHighwayIds.size;
    const reconciledCleanly =
      unexplainedMissingTransport.count === 0 &&
      unexplainedExtraTransport.count === 0 &&
      duplicateTransportFeatureIds.count === 0 &&
      chunkExtentViolations.count === 0 &&
      expectedEmittedCount === actualEmittedCount;

    return {
      regionId: meta.regionId,
      packSchemaVersion: meta.schemaVersion,
      extentAwareChunks,
      sourceRegionCounts: {
        highwayWayCandidates: candidateWays.length,
        highwayAreaMultipolygonCandidates: candidateAreaRels.length,
        sourceHighwaysByValue: mapToSortedNamedCounts(sourceHighwaysByValueMap, 40),
      },
      accountedExclusions: {
        nonPhysicalLifecycleOmitted,
        constructionOmitted,
        indoorCorridorsOmitted,
        nonLinearHighwayTagsOmitted,
        suppressedHighwayAreaOuterWays,
        missingNodeRefsOmitted,
        degenerateZeroLengthOrAreaOmitted,
        incompleteHighwayAreaRelationsOmitted,
        invalidSourceTopologyOmitted,
      },
      outputCounts: {
        emittedByLayer,
        emittedByKind: mapToSortedNamedCounts(emittedByKindMap, 40),
        totalEmittedHighwayFeatures:
          emittedByLayer.transport_primary +
          emittedByLayer.transport_secondary +
          emittedByLayer.transport_local +
          emittedByLayer.transport_paths,
        emittedHighwayWays: emittedWayIds.size,
        emittedHighwayRelations: emittedRelIds.size,
        emittedPedestrianAndServiceAreas,
        emittedClosedLoops,
        emittedGradeSeparated,
      },
      chunkDiagnostics: {
        transportLocalChunkCount,
        transportPathsChunkCount,
        straddlingNominalChunkBounds,
        chunkExtentViolations,
      },
      representativeInspectionSamples,
      reconciliation: {
        expectedEmittedCount,
        actualEmittedCount,
        unexplainedMissingTransport,
        unexplainedExtraTransport,
        duplicateTransportFeatureIds,
        chunkExtentViolations,
        reconciledCleanly,
      },
    };
  } finally {
    store.close();
    db.close();
  }
}

// ============================================================================
// Stage 4d: Source-to-Output Regional Land & Water Completeness Audit (TKT-050)
// ============================================================================

const REGIONAL_LAND_WATER_LAYER_IDS: readonly RegionalLandWaterLayerId[] = [
  'land_water_overview',
  'land_regional',
  'land_local',
  'land_detail',
  'water_overview',
  'water_regional',
  'water_detail',
];

const LAND_WATER_AUDIT_MAX_MEMBERS = 50_000;

/**
 * Reconciles every OSM land-use, physical ground-cover, paved civic/parking, water-body,
 * and linear surface-waterway candidate intersecting a Regional 2D pack's bounds in the
 * SQLite spatial index against the exact emitted `RVMAP1` v1.5.0 land & water layers
 * (`land_water_overview`, `land_regional`, `land_local`, `land_detail`, `water_overview`,
 * `water_regional`, `water_detail`), reusing `classifyPhysicalLandOrWater` and
 * `selectLandWaterPolygonLayerId` directly from `RegionalVectorMapBuilder`.
 */
export function auditRegionalLandWaterCompleteness(
  indexPath: string,
  packPath: string,
  options?: {
    maxRepresentativeIds?: number;
    onProgress?: (msg: string) => void;
  }
): RegionalLandWaterCompletenessAudit {
  const maxSamples = options?.maxRepresentativeIds ?? 5;
  const onProgress = options?.onProgress ?? (() => {});
  const RTREE_PAD_DEG = 1e-4;

  const store = new RegionalVectorMapSqliteStore(path.resolve(packPath), {
    allowCustomSnapshot: true,
    allowSynthetic: true,
  });
  const db = new DatabaseSync(path.resolve(indexPath), { readOnly: true });

  try {
    const meta = store.getMetadata();
    const manifestLayers = store.listManifestLayers();
    const manifestLayerSet = new Set<RegionalVectorLayerId>(manifestLayers.map((l) => l.layerId));

    onProgress(
      `[LandWaterCompleteness] Reconciling source OSM land & water in "${meta.regionId}" against ${path.basename(packPath)}...`
    );

    const emittedByLayer: Record<RegionalLandWaterLayerId, number> = {
      land_water_overview: 0,
      land_regional: 0,
      land_local: 0,
      land_detail: 0,
      water_overview: 0,
      water_regional: 0,
      water_detail: 0,
    };
    const emittedByKindMap = new Map<string, number>();
    const emittedLandWaterIds = new Set<string>();
    const emittedWayIds = new Set<number>();
    const emittedRelIds = new Set<number>();
    const duplicateLandWaterFeatureIds = emptyCountWithSamples();
    const straddlingNominalChunkBounds = emptyCountWithSamples();
    const chunkExtentViolations = emptyCountWithSamples();

    let totalEmittedLandFeatures = 0;
    let totalEmittedWaterBodyFeatures = 0;
    let totalEmittedSurfaceWaterwayFeatures = 0;
    let emittedMultipolygonsWithHoles = 0;
    let totalPreservedHoles = 0;
    let emittedIntermittentFeatures = 0;

    const representativeInspectionSamples: RegionalLandWaterCompletenessAudit['representativeInspectionSamples'] =
      {
        urbanParks: [],
        agricultural: [],
        forests: [],
        smallPonds: [],
        surfaceWaterways: [],
        intermittentWater: [],
        surfaceParkingAndCivic: [],
        chunkBoundaryStraddlers: [],
      };

    const pushSample = (
      arr: RepresentativeElementSample[],
      feat: RegionalVectorFeature,
      summary: string
    ) => {
      if (arr.length >= maxSamples) return;
      if (arr.some((s) => s.id === feat.id)) return;
      const lonLat = utm32NToGeo(feat.anchorUtm[0], feat.anchorUtm[1]);
      arr.push({
        id: feat.id,
        lonLat: [Number(lonLat[0].toFixed(6)), Number(lonLat[1].toFixed(6))],
        summary,
      });
    };

    const inspectLandWaterFeature = (
      layerId: RegionalLandWaterLayerId,
      feat: RegionalVectorFeature,
      nominalChunkBounds?: { minE: number; maxE: number; minN: number; maxN: number },
      storedChunkBounds?: { minE: number; maxE: number; minN: number; maxN: number } | null
    ) => {
      if (feat.osmType !== 'way' && feat.osmType !== 'relation') return;

      emittedByLayer[layerId] += 1;
      incrementBoundedMap(emittedByKindMap, feat.kind, 128);

      if (emittedLandWaterIds.has(feat.id)) {
        recordCountSample(
          duplicateLandWaterFeatureIds,
          { id: feat.id, summary: `layer=${layerId} kind=${feat.kind}` },
          maxSamples
        );
      } else {
        emittedLandWaterIds.add(feat.id);
      }

      if (feat.osmType === 'way') emittedWayIds.add(feat.osmId);
      else if (feat.osmType === 'relation') emittedRelIds.add(feat.osmId);

      const isWaterLine = feat.kind.startsWith('waterway_');
      const isWaterPoly = feat.kind === 'water_body' || feat.kind === 'water_pond';
      if (isWaterLine) totalEmittedSurfaceWaterwayFeatures += 1;
      else if (isWaterPoly) totalEmittedWaterBodyFeatures += 1;
      else totalEmittedLandFeatures += 1;

      if (feat.tags?.intermittent === 'yes') {
        emittedIntermittentFeatures += 1;
        pushSample(
          representativeInspectionSamples.intermittentWater,
          feat,
          `${feat.kind}${feat.name ? ` "${feat.name}"` : ''} (intermittent)`
        );
      }

      let holes = 0;
      if (feat.geomType === 'Polygon') {
        const rings = feat.coords as [number, number][][];
        if (rings.length > 1) holes = rings.length - 1;
      } else if (feat.geomType === 'MultiPolygon') {
        const polys = feat.coords as [number, number][][][];
        for (const p of polys) {
          if (p.length > 1) holes += p.length - 1;
        }
      }
      if (holes > 0) {
        emittedMultipolygonsWithHoles += 1;
        totalPreservedHoles += holes;
      }

      if (nominalChunkBounds || storedChunkBounds) {
        const bbox = computeFeatureBBoxUtm(feat);
        if (bbox) {
          if (
            nominalChunkBounds &&
            (bbox.minE < nominalChunkBounds.minE ||
              bbox.maxE > nominalChunkBounds.maxE ||
              bbox.minN < nominalChunkBounds.minN ||
              bbox.maxN > nominalChunkBounds.maxN)
          ) {
            const lonLat = utm32NToGeo(feat.anchorUtm[0], feat.anchorUtm[1]);
            recordCountSample(
              straddlingNominalChunkBounds,
              {
                id: feat.id,
                lonLat: [Number(lonLat[0].toFixed(6)), Number(lonLat[1].toFixed(6))],
                summary: `${layerId}:${feat.kind}`,
              },
              maxSamples
            );
            pushSample(
              representativeInspectionSamples.chunkBoundaryStraddlers,
              feat,
              `${layerId}:${feat.kind}`
            );
          }
          if (
            storedChunkBounds &&
            (bbox.minE < storedChunkBounds.minE - 1e-4 ||
              bbox.maxE > storedChunkBounds.maxE + 1e-4 ||
              bbox.minN < storedChunkBounds.minN - 1e-4 ||
              bbox.maxN > storedChunkBounds.maxN + 1e-4)
          ) {
            const lonLat = utm32NToGeo(feat.anchorUtm[0], feat.anchorUtm[1]);
            recordCountSample(
              chunkExtentViolations,
              {
                id: feat.id,
                lonLat: [Number(lonLat[0].toFixed(6)), Number(lonLat[1].toFixed(6))],
                summary: `${layerId}:${feat.kind} exceeds stored chunk bounds`,
              },
              maxSamples
            );
          }
        }
      }

      if (feat.kind === 'park' || feat.kind === 'playground' || feat.kind === 'pitch') {
        pushSample(
          representativeInspectionSamples.urbanParks,
          feat,
          `${feat.kind} (${layerId}${feat.areaSqMeters ? `, ${Math.round(feat.areaSqMeters)} m²` : ''})`
        );
      } else if (feat.kind === 'farmland' || feat.kind === 'meadow' || feat.kind === 'orchard') {
        pushSample(
          representativeInspectionSamples.agricultural,
          feat,
          `${feat.kind} (${layerId})`
        );
      } else if (feat.kind === 'forest' || feat.kind === 'heath' || feat.kind === 'wetland') {
        pushSample(
          representativeInspectionSamples.forests,
          feat,
          `${feat.kind} (${layerId}${holes > 0 ? `, ${holes} holes` : ''})`
        );
      } else if (feat.kind === 'water_pond') {
        pushSample(
          representativeInspectionSamples.smallPonds,
          feat,
          `water_pond (${Math.round(feat.areaSqMeters ?? 0)} m²)`
        );
      } else if (isWaterLine) {
        pushSample(
          representativeInspectionSamples.surfaceWaterways,
          feat,
          `${feat.kind} (${layerId}${feat.name ? `, "${feat.name}"` : ''})`
        );
      } else if (feat.kind === 'parking' || feat.kind === 'civic_square') {
        pushSample(
          representativeInspectionSamples.surfaceParkingAndCivic,
          feat,
          `${feat.kind} (${layerId})`
        );
      }
    };

    let landLocalChunkCount = 0;
    let landDetailChunkCount = 0;
    let waterDetailChunkCount = 0;
    let extentAwareChunks =
      meta.schemaVersion === '1.3.0' ||
      meta.schemaVersion === '1.4.0' ||
      meta.schemaVersion === '1.5.0';

    for (const layerId of REGIONAL_LAND_WATER_LAYER_IDS) {
      if (!manifestLayerSet.has(layerId)) continue;
      const spec = REGIONAL_VECTOR_LAYER_SPEC_BY_ID[layerId];
      if (spec.deliveryMode === 'monolithic') {
        const feats = decodeRegionalLayerPayload(store.readEncodedLayerPayload(layerId));
        for (const f of feats) inspectLandWaterFeature(layerId, f);
      } else {
        const chunks = store.listLayerChunks(layerId);
        if (layerId === 'land_local') landLocalChunkCount = chunks.length;
        if (layerId === 'land_detail') landDetailChunkCount = chunks.length;
        if (layerId === 'water_detail') waterDetailChunkCount = chunks.length;
        const chunkSize = spec.chunkSizeMeters ?? 4096;
        for (const tuple of chunks) {
          const parsed = parseRegionalChunkIndexTuple(tuple, chunkSize);
          if (!parsed.hasActualBounds) extentAwareChunks = false;
          const chunkFeats = decodeRegionalLayerPayload(
            store.readEncodedLayerChunkPayload(layerId, parsed.cx, parsed.cy)
          );
          const nominalBounds = {
            minE: parsed.cx * chunkSize,
            maxE: (parsed.cx + 1) * chunkSize,
            minN: parsed.cy * chunkSize,
            maxN: (parsed.cy + 1) * chunkSize,
          };
          const storedBounds = parsed.hasActualBounds
            ? {
                minE: parsed.bounds.minEasting,
                maxE: parsed.bounds.maxEasting,
                minN: parsed.bounds.minNorthing,
                maxN: parsed.bounds.maxNorthing,
              }
            : null;
          for (const f of chunkFeats) {
            inspectLandWaterFeature(layerId, f, nominalBounds, storedBounds);
          }
        }
      }
    }

    // Reconcile against SQLite spatial index inside pack bounds
    const geoBBox = meta.geoBounds;
    const padMaxLon = geoBBox.maxLon + RTREE_PAD_DEG;
    const padMinLon = geoBBox.minLon - RTREE_PAD_DEG;
    const padMaxLat = geoBBox.maxLat + RTREE_PAD_DEG;
    const padMinLat = geoBBox.minLat - RTREE_PAD_DEG;

    let nonPhysicalLifecycleOmitted = 0;
    let buriedCulvertsOmitted = 0;
    let nonSurfaceOrStallParkingOmitted = 0;
    let suppressedLandWaterOuterWays = 0;
    let missingNodeRefsOmitted = 0;
    let degenerateAreaOrLengthOmitted = 0;
    let incompleteLandWaterRelationsOmitted = 0;
    let largeRelationsMemberLimitOmitted = 0;
    let invalidSourceTopologyOmitted = 0;
    const sourceCategoriesByKindMap = new Map<string, number>();

    const recordLwExclusion = (reason: ExcludedLandWaterReason) => {
      if (reason === 'non_physical_lifecycle') nonPhysicalLifecycleOmitted += 1;
      else if (reason === 'buried_culvert') buriedCulvertsOmitted += 1;
      else if (reason === 'non_surface_or_stall_parking') nonSurfaceOrStallParkingOmitted += 1;
    };

    // 1. Scan multipolygon relations intersecting pack bounds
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

    interface SourceLwRel {
      id: number;
      domain: 'land' | 'water_body';
      kind: string;
      outerWayIds: number[];
      innerWayIds: number[];
    }
    interface PendingUntaggedLwRel {
      id: number;
      tags: Record<string, string>;
      outerWayIds: number[];
      innerWayIds: number[];
    }

    const candidateRels: SourceLwRel[] = [];
    const pendingUntagged: PendingUntaggedLwRel[] = [];
    const neededRelWayIds = new Set<number>();
    const suppressedOuterWayIds = new Set<number>();

    const parseRelWays = (membersJson: string) => {
      const members = JSON.parse(membersJson) as Array<{ type: string; ref: number; role: string }>;
      const outerWayIds: number[] = [];
      const innerWayIds: number[] = [];
      for (const m of members) {
        if (m.type !== 'way') continue;
        if (m.role === 'outer' || m.role === '') outerWayIds.push(m.ref);
        else if (m.role === 'inner') innerWayIds.push(m.ref);
      }
      return { outerWayIds, innerWayIds };
    };

    for (const row of relRows) {
      const tags = parseTagsJson(row.tags_json);
      if (!tags || tags.type !== 'multipolygon') continue;

      // Preserve exact builder relation precedence: building -> highway_area -> land_water -> untagged outer inheritance
      if (classifyPhysicalBuilding(tags)) continue;
      if (tags.highway && classifyPhysicalHighway(tags, { isMultipolygon: true })) continue;

      const landWater = classifyPhysicalLandOrWater(tags, { isMultipolygon: true });
      if (landWater) {
        const { outerWayIds, innerWayIds } = parseRelWays(row.members_json);
        if (landWater.status === 'excluded') {
          recordLwExclusion(landWater.reason);
          for (const wid of outerWayIds) suppressedOuterWayIds.add(wid);
          continue;
        }
        if (landWater.geometryRole === 'area') {
          incrementBoundedMap(sourceCategoriesByKindMap, landWater.kind, 128);
          const totalWayMembers = outerWayIds.length + innerWayIds.length;
          if (totalWayMembers > LAND_WATER_AUDIT_MAX_MEMBERS) {
            largeRelationsMemberLimitOmitted += 1;
            incompleteLandWaterRelationsOmitted += 1;
            for (const wid of outerWayIds) suppressedOuterWayIds.add(wid);
            continue;
          }
          if (outerWayIds.length === 0) {
            incompleteLandWaterRelationsOmitted += 1;
            continue;
          }
          for (const wid of outerWayIds) {
            neededRelWayIds.add(wid);
            suppressedOuterWayIds.add(wid);
          }
          for (const wid of innerWayIds) neededRelWayIds.add(wid);
          candidateRels.push({
            id: row.id,
            domain: landWater.domain === 'water_body' ? 'water_body' : 'land',
            kind: landWater.kind,
            outerWayIds,
            innerWayIds,
          });
          continue;
        }
      }

      const { outerWayIds, innerWayIds } = parseRelWays(row.members_json);
      if (outerWayIds.length + innerWayIds.length > LAND_WATER_AUDIT_MAX_MEMBERS) {
        largeRelationsMemberLimitOmitted += 1;
        continue;
      }
      if (outerWayIds.length > 0 && !tags.boundary && !tags.route) {
        for (const wid of outerWayIds) neededRelWayIds.add(wid);
        for (const wid of innerWayIds) neededRelWayIds.add(wid);
        pendingUntagged.push({ id: row.id, tags, outerWayIds, innerWayIds });
      }
    }

    const relWayRefs = new Map<number, number[]>();
    const relWayTags = new Map<number, Record<string, string> | null>();
    if (neededRelWayIds.size > 0) {
      const ids = Array.from(neededRelWayIds);
      for (let i = 0; i < ids.length; i += 500) {
        const chunk = ids.slice(i, i + 500);
        const rows = db
          .prepare(`SELECT id, refs_json, tags_json FROM ways WHERE id IN (${chunk.map(() => '?').join(',')})`)
          .all(...chunk) as Array<{ id: number; refs_json: string; tags_json: string | null }>;
        for (const r of rows) {
          relWayRefs.set(r.id, JSON.parse(r.refs_json) as number[]);
          relWayTags.set(r.id, parseTagsJson(r.tags_json));
        }
      }
    }

    // Resolve outer-only-tagged land/water multipolygons (respecting building precedence)
    for (const pending of pendingUntagged) {
      let hasValidBuilding = false;
      let sawNonPhysicalBuilding = false;
      let sawBuildingConflict = hasConflictingPrimaryNonBuildingRelationTag(pending.tags);
      let bestLw: Extract<PhysicalLandWaterClassification, { status: 'valid' }> | null = null;
      let excludedReason: ExcludedLandWaterReason | null = null;

      for (const wid of pending.outerWayIds) {
        const ot = relWayTags.get(wid);
        if (!ot) continue;
        const b = classifyPhysicalBuilding(ot);
        if (b?.status === 'valid') hasValidBuilding = true;
        else if (b?.status === 'non_physical') sawNonPhysicalBuilding = true;
        else if (hasConflictingPrimaryNonBuildingRelationTag(ot)) sawBuildingConflict = true;

        const lw = classifyPhysicalLandOrWater(ot, { isMultipolygon: true });
        if (lw?.status === 'valid' && lw.geometryRole === 'area') {
          if (!bestLw || lw.rank > bestLw.rank) bestLw = lw;
        } else if (lw?.status === 'excluded') {
          excludedReason = lw.reason;
        }
      }

      if ((hasValidBuilding || sawNonPhysicalBuilding) && !sawBuildingConflict) {
        continue;
      }
      if (bestLw) {
        incrementBoundedMap(sourceCategoriesByKindMap, bestLw.kind, 128);
        for (const wid of pending.outerWayIds) suppressedOuterWayIds.add(wid);
        candidateRels.push({
          id: pending.id,
          domain: bestLw.domain === 'water_body' ? 'water_body' : 'land',
          kind: bestLw.kind,
          outerWayIds: pending.outerWayIds,
          innerWayIds: pending.innerWayIds,
        });
      } else if (excludedReason) {
        recordLwExclusion(excludedReason);
        for (const wid of pending.outerWayIds) suppressedOuterWayIds.add(wid);
      }
    }

    // 2. Scan ways intersecting pack bounds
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

    interface SourceLwWay {
      id: number;
      refs: number[];
      geometryRole: 'area' | 'line';
      domain: 'land' | 'water_body' | 'waterway_surface';
      kind: string;
    }
    const candidateWays: SourceLwWay[] = [];
    const neededNodeIds = new Set<number>();

    for (const rel of candidateRels) {
      for (const wid of rel.outerWayIds) {
        const refs = relWayRefs.get(wid);
        if (refs) for (const n of refs) neededNodeIds.add(n);
      }
      for (const wid of rel.innerWayIds) {
        const refs = relWayRefs.get(wid);
        if (refs) for (const n of refs) neededNodeIds.add(n);
      }
    }

    for (const row of wayRows) {
      const tags = parseTagsJson(row.tags_json);
      if (!tags) continue;
      const mayHaveLandWater = Boolean(
        tags.landuse ||
          tags.natural ||
          tags.waterway ||
          tags.water ||
          tags.wetland ||
          tags.leisure ||
          tags.amenity ||
          tags.place ||
          tags.aeroway ||
          tags.tourism ||
          tags.military
      );
      if (!mayHaveLandWater) continue;

      const refs = JSON.parse(row.refs_json) as number[];
      const isClosedWay = refs.length >= 4 && refs[0] === refs[refs.length - 1];
      const cls = classifyPhysicalLandOrWater(tags, { isClosedWay });
      if (!cls) continue;

      if (cls.status === 'excluded') {
        if (!suppressedOuterWayIds.has(row.id)) {
          recordLwExclusion(cls.reason);
        }
        continue;
      }

      if (cls.geometryRole === 'area') {
        if (suppressedOuterWayIds.has(row.id)) {
          suppressedLandWaterOuterWays += 1;
          continue;
        }
        incrementBoundedMap(sourceCategoriesByKindMap, cls.kind, 128);
        if (!isClosedWay || tags.area === 'no') {
          degenerateAreaOrLengthOmitted += 1;
          continue;
        }
        for (const n of refs) neededNodeIds.add(n);
        candidateWays.push({
          id: row.id,
          refs,
          geometryRole: 'area',
          domain: cls.domain === 'water_body' ? 'water_body' : 'land',
          kind: cls.kind,
        });
      } else {
        incrementBoundedMap(sourceCategoriesByKindMap, cls.kind, 128);
        if (refs.length < 2) {
          degenerateAreaOrLengthOmitted += 1;
          continue;
        }
        for (const n of refs) neededNodeIds.add(n);
        candidateWays.push({
          id: row.id,
          refs,
          geometryRole: 'line',
          domain: 'waterway_surface',
          kind: cls.kind,
        });
      }
    }

    // 3. Batch-resolve UTM coordinates
    const nodeUtmMap = new Map<number, [number, number]>();
    const nodeIdsArr = Array.from(neededNodeIds);
    const BATCH = 500;
    const stmt500 = db.prepare(
      `SELECT id, lon, lat FROM nodes WHERE id IN (${new Array(BATCH).fill('?').join(',')})`
    );
    for (let i = 0; i < nodeIdsArr.length; i += BATCH) {
      const chunk = nodeIdsArr.slice(i, i + BATCH);
      const rows = (
        chunk.length === BATCH
          ? stmt500.all(...chunk)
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

    const resolveRefs = (refs: readonly number[]): [number, number][] | null => {
      const pts: [number, number][] = [];
      for (let i = 0; i < refs.length; i++) {
        const p = nodeUtmMap.get(refs[i]);
        if (!p) return null;
        pts.push(p);
      }
      return pts;
    };

    const expectedIds = new Set<string>();

    // Evaluate land/water multipolygon relations (matching builder partial-closed-outer retention)
    for (const rel of candidateRels) {
      const outerSegs: Array<{ refs: number[]; pts: [number, number][] }> = [];
      for (const wid of rel.outerWayIds) {
        const refs = relWayRefs.get(wid);
        const pts = refs ? resolveRefs(refs) : null;
        if (refs && pts && pts.length >= 2) outerSegs.push({ refs, pts });
      }
      const innerSegs: Array<{ refs: number[]; pts: [number, number][] }> = [];
      for (const wid of rel.innerWayIds) {
        const refs = relWayRefs.get(wid);
        const pts = refs ? resolveRefs(refs) : null;
        if (refs && pts && pts.length >= 2) innerSegs.push({ refs, pts });
      }
      const oStitched = stitchRefsAndPtsForAudit(outerSegs);
      const iStitched = stitchRefsAndPtsForAudit(innerSegs);
      if (oStitched.closed.length === 0) {
        incompleteLandWaterRelationsOmitted += 1;
        continue;
      }
      const minOuterArea =
        rel.domain === 'water_body'
          ? RVMAP_MIN_PHYSICAL_WATER_AREA_SQM
          : RVMAP_MIN_PHYSICAL_LAND_AREA_SQM;

      const validOuters = oStitched.closed
        .map((ring) => ({
          ring,
          area: computePolygonAreaSqMeters(ring),
          holes: [] as [number, number][][],
          holeArea: 0,
        }))
        .filter((o) => o.area >= minOuterArea)
        .sort((a, b) => b.area - a.area);
      if (validOuters.length === 0) {
        degenerateAreaOrLengthOmitted += 1;
        continue;
      }
      for (const hole of iStitched.closed) {
        const ha = computePolygonAreaSqMeters(hole);
        if (ha < RVMAP_MIN_PHYSICAL_HOLE_AREA_SQM) continue;
        let bestIdx = -1;
        let bestArea = Infinity;
        for (let oi = 0; oi < validOuters.length; oi++) {
          if (
            validOuters[oi].area > ha &&
            validOuters[oi].area < bestArea &&
            isRingEnclosedByOuterUtm(hole, validOuters[oi].ring)
          ) {
            bestArea = validOuters[oi].area;
            bestIdx = oi;
          }
        }
        if (bestIdx >= 0) {
          validOuters[bestIdx].holes.push(hole);
          validOuters[bestIdx].holeArea += ha;
        }
      }
      const rawNetArea = validOuters.reduce(
        (acc, p) => acc + Math.max(0, p.area - p.holeArea),
        0
      );
      if (rawNetArea < minOuterArea) {
        degenerateAreaOrLengthOmitted += 1;
        continue;
      }
      const targetLayerId = selectLandWaterPolygonLayerId(rel.domain, rawNetArea);
      const spec = REGIONAL_VECTOR_LAYER_SPEC_BY_ID[targetLayerId];
      let anyValid = false;
      for (const part of validOuters) {
        if (
          simplifyLandWaterPolygonSafelyUtm(
            part.ring,
            part.holes,
            spec.simplifyToleranceMeters,
            minOuterArea,
            RVMAP_MIN_PHYSICAL_HOLE_AREA_SQM
          )
        ) {
          anyValid = true;
          break;
        }
      }
      if (!anyValid) {
        invalidSourceTopologyOmitted += 1;
        continue;
      }
      expectedIds.add(`osm:relation:${rel.id}`);
    }

    // Evaluate land/water ways
    for (const cw of candidateWays) {
      const pts = resolveRefs(cw.refs);
      if (!pts) {
        missingNodeRefsOmitted += 1;
        continue;
      }
      if (cw.geometryRole === 'area') {
        const domain: 'land' | 'water_body' = cw.domain === 'water_body' ? 'water_body' : 'land';
        const minArea =
          domain === 'water_body'
            ? RVMAP_MIN_PHYSICAL_WATER_AREA_SQM
            : RVMAP_MIN_PHYSICAL_LAND_AREA_SQM;
        const area = computePolygonAreaSqMeters(pts);
        if (pts.length < 4 || area < minArea) {
          degenerateAreaOrLengthOmitted += 1;
          continue;
        }
        const targetLayerId = selectLandWaterPolygonLayerId(domain, area);
        const spec = REGIONAL_VECTOR_LAYER_SPEC_BY_ID[targetLayerId];
        if (!simplifyBuildingRingSafelyUtm(pts, spec.simplifyToleranceMeters, minArea)) {
          invalidSourceTopologyOmitted += 1;
          continue;
        }
      } else {
        if (
          pts.length < 2 ||
          computePolylineLengthMeters(pts) <= RVMAP_MIN_PHYSICAL_WATERWAY_LENGTH_METERS
        ) {
          degenerateAreaOrLengthOmitted += 1;
          continue;
        }
      }
      expectedIds.add(`osm:way:${cw.id}`);
    }

    // 4. Reconcile expected vs actual emitted land/water IDs
    const unexplainedMissingLandWater = emptyCountWithSamples();
    const unexplainedExtraLandWater = emptyCountWithSamples();

    for (const id of expectedIds) {
      if (!emittedLandWaterIds.has(id)) {
        recordCountSample(unexplainedMissingLandWater, { id }, maxSamples);
      }
    }
    for (const id of emittedLandWaterIds) {
      if (!expectedIds.has(id)) {
        recordCountSample(unexplainedExtraLandWater, { id }, maxSamples);
      }
    }

    const expectedEmittedCount = expectedIds.size;
    const actualEmittedCount = emittedLandWaterIds.size;
    const reconciledCleanly =
      unexplainedMissingLandWater.count === 0 &&
      unexplainedExtraLandWater.count === 0 &&
      duplicateLandWaterFeatureIds.count === 0 &&
      chunkExtentViolations.count === 0 &&
      expectedEmittedCount === actualEmittedCount;

    return {
      regionId: meta.regionId,
      packSchemaVersion: meta.schemaVersion,
      extentAwareChunks,
      sourceRegionCounts: {
        landWaterWayCandidates: candidateWays.length,
        landWaterMultipolygonCandidates: candidateRels.length,
        sourceCategoriesByKind: mapToSortedNamedCounts(sourceCategoriesByKindMap, 40),
      },
      accountedExclusions: {
        nonPhysicalLifecycleOmitted,
        buriedCulvertsOmitted,
        nonSurfaceOrStallParkingOmitted,
        suppressedLandWaterOuterWays,
        missingNodeRefsOmitted,
        degenerateAreaOrLengthOmitted,
        incompleteLandWaterRelationsOmitted,
        largeRelationsMemberLimitOmitted,
        invalidSourceTopologyOmitted,
      },
      outputCounts: {
        emittedByLayer,
        emittedByKind: mapToSortedNamedCounts(emittedByKindMap, 40),
        totalEmittedLandFeatures,
        totalEmittedWaterBodyFeatures,
        totalEmittedSurfaceWaterwayFeatures,
        totalEmittedLandWaterFeatures:
          totalEmittedLandFeatures +
          totalEmittedWaterBodyFeatures +
          totalEmittedSurfaceWaterwayFeatures,
        emittedWays: emittedWayIds.size,
        emittedRelations: emittedRelIds.size,
        emittedMultipolygonsWithHoles,
        totalPreservedHoles,
        emittedIntermittentFeatures,
        smallAreasOmittedInPackMetadata: meta.omittedCounts.smallAreasOmitted ?? 0,
        simplificationFallbacksInPackMetadata:
          meta.omittedCounts.landWaterSimplificationFallbacks ?? 0,
      },
      chunkDiagnostics: {
        landLocalChunkCount,
        landDetailChunkCount,
        waterDetailChunkCount,
        straddlingNominalChunkBounds,
        chunkExtentViolations,
      },
      representativeInspectionSamples,
      reconciliation: {
        expectedEmittedCount,
        actualEmittedCount,
        unexplainedMissingLandWater,
        unexplainedExtraLandWater,
        duplicateLandWaterFeatureIds,
        chunkExtentViolations,
        reconciledCleanly,
      },
    };
  } finally {
    store.close();
    db.close();
  }
}

// ============================================================================
// Stage 5: Geographic Coverage Matrix
// ============================================================================

function buildCoverageMatrix(params: {
  pbf: PbfSourceInventory | null;
  idx: SqliteIndexInventory | null;
  localMosaic: BakedLocalMosaicAudit | null;
  regionalPack: BakedRegionalMapAudit | null;
  regionalBuildingCompleteness: RegionalBuildingCompletenessAudit | null;
  regionalTransportCompleteness: RegionalTransportCompletenessAudit | null;
  regionalLandWaterCompleteness: RegionalLandWaterCompletenessAudit | null;
  hasFullCanonicalSource: boolean;
}): CoverageMatrixRow[] {
  const {
    pbf,
    idx,
    localMosaic,
    regionalPack,
    regionalBuildingCompleteness,
    regionalTransportCompleteness,
    regionalLandWaterCompleteness,
    hasFullCanonicalSource,
  } = params;
  const sourceBasis: EvidenceBasis =
    pbf || idx
      ? hasFullCanonicalSource
        ? 'empirical_full_dataset'
        : 'empirical_subregion_pack'
      : 'unverified';
  const bakedLocalBasis: EvidenceBasis = localMosaic
    ? 'empirical_subregion_pack'
    : 'implementation_and_tests';
  const bakedRegionalBasis: EvidenceBasis = regionalPack
    ? 'empirical_subregion_pack'
    : 'implementation_and_tests';

  const pk = (key: string): number | null => {
    if (idx) return idx.primaryKeyCounts[key] ?? 0;
    if (pbf) return pbf.primaryKeyCounts[key] ?? 0;
    return null;
  };

  const tv = (tagEq: string): number | null => {
    const list = idx?.topTagValues ?? pbf?.topTagValues;
    if (!list) return null;
    const found = list.find((e) => e.key === tagEq);
    return found ? found.count : 0;
  };

  const sampleIdsForPrefix = (substr: string): string[] => {
    const combos = idx?.topFeatureCombinations ?? pbf?.topFeatureCombinations ?? [];
    const out: string[] = [];
    for (const c of combos) {
      if (c.key.includes(substr) && c.samples) {
        for (const s of c.samples) {
          if (!out.includes(s)) out.push(s);
          if (out.length >= 4) return out;
        }
      }
    }
    return out;
  };

  const bldgDiag = idx?.regionalBuildingDiagnostics;
  const sem = idx?.semanticNavigationCounts ?? null;

  const isRegionalPackTkt048Verified = Boolean(
    regionalPack &&
      (regionalPack.schemaVersion === '1.3.0' ||
        regionalPack.schemaVersion === '1.4.0' ||
        regionalPack.schemaVersion === '1.5.0') &&
      regionalPack.extentAwareChunks &&
      regionalPack.buildingsEmpirical.duplicateBuildingFeatureIds.count === 0 &&
      regionalPack.buildingsEmpirical.chunkExtentViolations.count === 0 &&
      (!regionalBuildingCompleteness || regionalBuildingCompleteness.reconciliation.reconciledCleanly)
  );

  const isRegionalPackTkt049Verified = Boolean(
    regionalPack &&
      (regionalPack.schemaVersion === '1.4.0' || regionalPack.schemaVersion === '1.5.0') &&
      regionalPack.extentAwareChunks &&
      (!regionalTransportCompleteness ||
        regionalTransportCompleteness.reconciliation.reconciledCleanly)
  );

  const isRegionalPackTkt050Verified = Boolean(
    regionalPack &&
      regionalPack.schemaVersion === '1.5.0' &&
      regionalPack.extentAwareChunks &&
      (!regionalLandWaterCompleteness ||
        regionalLandWaterCompleteness.reconciliation.reconciledCleanly)
  );

  const hasRegionalBuildingDefects = !isRegionalPackTkt048Verified &&
    (bldgDiag !== undefined
      ? bldgDiag.duplicateTaggedBuildingMultipolygonOuters.count > 0 ||
        bldgDiag.outerOnlyTaggedBuildingMultipolygons.count > 0 ||
        bldgDiag.highwayPlusBuildingOverlapWays.count > 0 ||
        bldgDiag.barrierPlusArchitecturalOverlapWays.count > 0 ||
        bldgDiag.buildingsStraddling4096mChunkBoundary.count > 0
      : true);

  const sampledLocal3dBuildingCount = localMosaic
    ? (localMosaic.sampledFeaturesByCategory.Building ??
      localMosaic.sampledFeaturesByCategory.building ??
      0)
    : 0;

  const rows: CoverageMatrixRow[] = [
    {
      categoryId: 'buildings_physical',
      categoryLabel: 'Buildings (physical footprints & multipolygons)',
      osmTagSummary: 'building=* (excl. non-physical), architectural amenity/historic/man_made',
      rawElementCount: pk('building'),
      logicalFeatureCount: idx ? idx.rawVsLogicalCounts.logicalBuildingsTotalEstimate : null,
      representativeIds: sampleIdsForPrefix('building='),
      stages: {
        source: {
          state: pbf || idx ? 'supported' : 'unverified',
          evidenceBasis: sourceBasis,
          rationale: 'Present as closed ways and type=multipolygon relations (plus rare unclosed ways).',
        },
        indexed: {
          state: idx ? 'supported' : 'unverified',
          evidenceBasis: idx ? sourceBasis : 'implementation_and_tests',
          rationale:
            'Stored with full tags and refs in OverijsselIndexBuilder; ways with missing node refs are omitted from way_rtree.',
        },
        semanticPreservation: {
          state: 'partially_supported',
          evidenceBasis: 'implementation_and_tests',
          rationale:
            'Local 3D preserves full osmTags on BuildingFeature & OSMTILE1 featureInfos; Regional 2D strips tags to {building, amenity, parts, holes} and drops tags in compact runtime OL mode. Height/levels/roof:shape/addr:* are not preserved in Regional 2D.',
        },
        local3dLive: {
          state: 'partially_supported',
          evidenceBasis: 'implementation_and_tests',
          rationale:
            'Extrudes closed Polygon/MultiPolygon buildings with holes, height, min_height, levels, and roof-only archetypes. TKT-051 adds lifecycle filtering and pitched forms.',
        },
        local3dBaked: {
          state: localMosaic ? 'partially_supported' : 'unverified',
          evidenceBasis: bakedLocalBasis,
          rationale: localMosaic
            ? `Uses same GeometryBuilder path baked into OSMTILE1 (${sampledLocal3dBuildingCount} sampled building featureInfos); check buildingVolumes for TKT-051 provenance.`
            : 'No baked Local 3D mosaic supplied; shares live GeometryBuilder behavior plus tile-boundary clipping.',
        },
        regional2d: {
          state: isRegionalPackTkt048Verified
            ? 'supported'
            : hasRegionalBuildingDefects
              ? 'incorrect'
              : 'partially_supported',
          evidenceBasis: bakedRegionalBasis,
          rationale: isRegionalPackTkt048Verified
            ? `RVMAP1 v${regionalPack?.schemaVersion ?? '1.3.0'} renders buildings_major (>=400 m², <=14 m/px) and extent-aware chunked buildings_detail (<400 m², <=6 m/px) with multipolygon outer deduplication, outer-tag inheritance, multi-tag preservation, net-area topology-safe simplification, and 0 chunk extent violations${regionalBuildingCompleteness ? ` (reconciled ${regionalBuildingCompleteness.reconciliation.actualEmittedCount.toLocaleString('en-US')} buildings with 0 unexplained missing/extra IDs)` : ''}.`
            : 'RVMAP1 v1.2.0 renders buildings_major (>=400 m², <=14 m/px) and chunked buildings_detail (<400 m², <=6 m/px), but exhibits confirmed defects: (1) duplicate emission of outer ways that also carry building=* on multipolygon relations (painting over courtyard holes), (2) lost courtyard holes on outer-only-tagged multipolygons, (3) highway/barrier+building overlap ways swallowed before building check, (4) centroid-only 4,096 m chunk assignment causing boundary straddler pop-in, (5) independent outer/hole DP simplification.',
        },
      },
      lossStage: isRegionalPackTkt048Verified
        ? 'local3d_non_physical_filter / regional2d_tag_stripping'
        : 'regional2d_builder_and_chunking / local3d_non_physical_filter',
      semanticNavigationRelevance: 'high',
      notes:
        'Zoom-dependent visibility (>14 m/px no buildings; 6–14 m/px >=400 m² only) is deliberate scale policy and distinct from builder/chunking defects.',
    },
    {
      categoryId: 'building_parts_and_3d_relations',
      categoryLabel: 'Building parts & 3D building relations',
      osmTagSummary: 'building:part=*, type=building relations',
      rawElementCount:
        idx !== null
          ? idx.regionalBuildingDiagnostics.standaloneBuildingParts.count +
            idx.regionalBuildingDiagnostics.typeBuildingRelations.count
          : pk('building:part'),
      logicalFeatureCount: null,
      representativeIds: sampleIdsForPrefix('building:part='),
      stages: {
        source: {
          state: pbf || idx ? 'supported' : 'unverified',
          evidenceBasis: sourceBasis,
          rationale: 'Mapped in OSM for multi-level/complex roofs, towers, and overhangs.',
        },
        indexed: {
          state: idx ? 'supported' : 'unverified',
          evidenceBasis: idx ? sourceBasis : 'implementation_and_tests',
          rationale: 'Stored in ways/relations tables; building roles are transferred before osmtogeojson.',
        },
        semanticPreservation: {
          state: 'partially_supported',
          evidenceBasis: 'implementation_and_tests',
          rationale: 'TKT-051 retains outline, relation and part IDs on resolved members.',
        },
        local3dLive: {
          state: 'partially_supported',
          evidenceBasis: 'implementation_and_tests',
          rationale: 'Local 3D groups eligible parts by explicit role or polygon containment.',
        },
        local3dBaked: {
          state: 'partially_supported',
          evidenceBasis: bakedLocalBasis,
          rationale: 'TKT-051 candidates clip completed volumes. Historical packs require rebaking.',
        },
        regional2d: {
          state: 'unsupported',
          evidenceBasis: bakedRegionalBasis,
          rationale: 'RegionalVectorMapBuilder ignores building:part=* (incidentalWays) and rejects type=building relations (only type=multipolygon accepted).',
        },
      },
      lossStage: 'ambiguous_or_incomplete_membership',
      semanticNavigationRelevance: 'medium',
      notes: 'Important when complex structures have overhang/passage clearances or no standalone building=* outline.',
    },
    {
      categoryId: 'non_physical_buildings',
      categoryLabel: 'Non-physical / demolished / proposed buildings',
      osmTagSummary: 'building=demolished|razed|removed|destroyed|proposed|planned|no',
      rawElementCount: bldgDiag
        ? bldgDiag.nonPhysicalBuildingWays.count + bldgDiag.nonPhysicalBuildingRelations.count
        : null,
      logicalFeatureCount: bldgDiag
        ? bldgDiag.nonPhysicalBuildingWays.count + bldgDiag.nonPhysicalBuildingRelations.count
        : null,
      representativeIds: bldgDiag?.nonPhysicalBuildingWays.samples.map((s) => s.id) ?? [],
      stages: {
        source: {
          state: pbf || idx ? 'supported' : 'unverified',
          evidenceBasis: sourceBasis,
          rationale: 'Lifecycle-tagged OSM elements representing non-existent or planned buildings.',
        },
        indexed: {
          state: idx ? 'supported' : 'unverified',
          evidenceBasis: idx ? sourceBasis : 'implementation_and_tests',
          rationale: 'Preserved verbatim in SQLite index.',
        },
        semanticPreservation: {
          state: 'partially_supported',
          evidenceBasis: 'implementation_and_tests',
          rationale: 'Local 3D additionally excludes construction and underground-only volumes.',
        },
        local3dLive: {
          state: 'intentionally_excluded', evidenceBasis: 'implementation_and_tests',
          rationale: 'Lifecycle filter applied before volume generation.',
        },
        local3dBaked: {
          state: 'unverified', evidenceBasis: bakedLocalBasis,
          rationale: 'Requires candidate rebake and source comparison.',
        },
        regional2d: {
          state: 'intentionally_excluded',
          evidenceBasis: bakedRegionalBasis,
          rationale: 'Explicitly excluded via NON_PHYSICAL_BUILDING_VALUES and counted in omittedCounts.nonPhysicalBuildingsOmitted.',
        },
      },
      lossStage: 'historical_local3d_packs',
      semanticNavigationRelevance: 'high',
      notes: 'Demolished/proposed buildings rendered as solid obstacles corrupt both visual truth and future walkable/footprint semantics.',
    },
    {
      categoryId: 'roads_vehicular',
      categoryLabel: 'Vehicular roads & streets',
      osmTagSummary: 'highway=motorway|trunk|primary|secondary|tertiary|unclassified|residential|living_street|service|track|*_link',
      rawElementCount: pk('highway'),
      logicalFeatureCount: null,
      representativeIds: sampleIdsForPrefix('highway='),
      stages: {
        source: {
          state: pbf || idx ? 'supported' : 'unverified',
          evidenceBasis: sourceBasis,
          rationale: 'Open and closed ways with rich width/lanes/oneway/surface/access/maxspeed tags.',
        },
        indexed: {
          state: idx ? 'supported' : 'unverified',
          evidenceBasis: idx ? sourceBasis : 'implementation_and_tests',
          rationale: 'Indexed in way_rtree; OverijsselOsmStore attaches verified _nodeIds via OsmNodeIdEnricher.',
        },
        semanticPreservation: {
          state: 'partially_supported',
          evidenceBasis: 'implementation_and_tests',
          rationale:
            'RoadNetworkBuilder preserves roadClass, width, oneway, surface, lanes, layer, bridge/tunnel/placementClassification, and OSM node IDs. Access tags (access/motor_vehicle/hgv/foot/bicycle), maxspeed, maxheight, smoothness, sidewalk, and turn:lanes remain in raw osmTags only and are not normalized into graph semantics; Regional 2D strips all routing tags.',
        },
        local3dLive: {
          state: 'supported',
          evidenceBasis: 'implementation_and_tests',
          rationale: 'E2+ surface-first road renderer with graph topology, junctions, bridges, tunnels, and markings (owner-accepted TKT-026). Note: highway=proposed|planned|abandoned|razed are unsupported.',
        },
        local3dBaked: {
          state: localMosaic ? 'partially_supported' : 'unverified',
          evidenceBasis: bakedLocalBasis,
          rationale: localMosaic
            ? 'Baked via E2+ surface-first into OSMTILE1 shards; broader cross-shard seam continuity across 218 Twente interfaces remains open (TKT-032/TKT-034).'
            : 'No baked Local 3D mosaic supplied; cross-shard seam gate (TKT-032) remains open.',
        },
        regional2d: {
          state: isRegionalPackTkt049Verified ? 'supported' : 'partially_supported',
          evidenceBasis: bakedRegionalBasis,
          rationale: isRegionalPackTkt049Verified
            ? `RVMAP1 v1.4.0 renders all eligible physical roads across 4 progressive tiers (transport_primary, transport_secondary <=28 m/px, chunked transport_local <=14 m/px, chunked transport_paths <=6 m/px) with 0 length/isolation omission, cross-tier shared-node pinning, and 0 chunk extent violations${regionalTransportCompleteness ? ` (reconciled ${regionalTransportCompleteness.reconciliation.actualEmittedCount.toLocaleString('en-US')} highway features with 0 unexplained missing/extra IDs)` : ''}.`
            : 'RVMAP1 v1.2.0/v1.3.0 renders motorway..tertiary + unclassified across transport_primary & transport_secondary, omitting residential, living_street, service, track, footway, cycleway, path, steps, pedestrian (minorRoadsOmitted) and isolated short segments.',
        },
      },
      lossStage: isRegionalPackTkt049Verified
        ? 'semantic_access_unmodeled'
        : 'regional2d_minor_road_omission / semantic_access_unmodeled',
      semanticNavigationRelevance: 'high',
      notes: 'E2+ renders surface geometry accurately; Regional 2D v1.4.0 renders road/pedestrian areas (area=yes) as paved polygons while keeping closed loops (roundabouts) as LineStrings.',
    },
    {
      categoryId: 'pedestrian_and_cycle_paths',
      categoryLabel: 'Pedestrian, cycle & micro-mobility paths',
      osmTagSummary: 'highway=footway|cycleway|path|pedestrian|steps|bridleway|corridor|elevator',
      rawElementCount:
        tv('highway=footway') !== null
          ? (tv('highway=footway') ?? 0) +
            (tv('highway=cycleway') ?? 0) +
            (tv('highway=path') ?? 0) +
            (tv('highway=pedestrian') ?? 0) +
            (tv('highway=steps') ?? 0)
          : null,
      logicalFeatureCount: null,
      representativeIds: sampleIdsForPrefix('highway=footway'),
      stages: {
        source: {
          state: pbf || idx ? 'supported' : 'unverified',
          evidenceBasis: sourceBasis,
          rationale: 'Dense Dutch cycleway/footway/steps network including crossing ways and sidewalk tags on parent roads.',
        },
        indexed: {
          state: idx ? 'supported' : 'unverified',
          evidenceBasis: idx ? sourceBasis : 'implementation_and_tests',
          rationale: 'Fully indexed in way_rtree with node refs.',
        },
        semanticPreservation: {
          state: 'partially_supported',
          evidenceBasis: 'implementation_and_tests',
          rationale:
            'Classified as non-vehicular road classes in Local 3D (footway/cycleway/path/pedestrian/steps). Implicit sidewalks tagged via sidewalk=* on road ways are NOT synthesized into pedestrian edges; highway=elevator and crossing=* attributes are unmodeled.',
        },
        local3dLive: {
          state: 'partially_supported',
          evidenceBasis: 'implementation_and_tests',
          rationale: 'Footways, cycleways, paths, pedestrian ways, and steps render on E2+ surface; highway=corridor/elevator and point highway=crossing/steps are unsupported.',
        },
        local3dBaked: {
          state: localMosaic ? 'partially_supported' : 'unverified',
          evidenceBasis: bakedLocalBasis,
          rationale: 'Baked in OSMTILE1 when classified by FeatureCatalogue; point crossings and implicit sidewalks absent.',
        },
        regional2d: {
          state: isRegionalPackTkt049Verified ? 'supported' : 'intentionally_excluded',
          evidenceBasis: bakedRegionalBasis,
          rationale: isRegionalPackTkt049Verified
            ? 'RVMAP1 v1.4.0 renders pedestrian streets/plazas in chunked transport_local (<=14 m/px) and cycleways, footways, paths, bridleways, tracks, and steps in chunked transport_paths (<=6 m/px). Indoor corridors (highway=corridor / indoor=yes) are explicitly excluded.'
            : 'Explicitly excluded in RVMAP1 v1.2.0/v1.3.0 OMITTED_MINOR_HIGHWAYS (minorRoadsOmitted); addressed by TKT-049 in v1.4.0.',
        },
      },
      lossStage: isRegionalPackTkt049Verified
        ? 'local3d_point_crossings_and_sidewalk_tags'
        : 'regional2d_policy / local3d_point_crossings_and_sidewalk_tags',
      semanticNavigationRelevance: 'high',
      notes: 'Critical for pedestrian navigation and colony-agent movement in World Builder.',
    },
    {
      categoryId: 'railways_and_transit',
      categoryLabel: 'Railways, tramways & rail topology nodes',
      osmTagSummary: 'railway=rail|light_rail|tram|subway|narrow_gauge|monorail|preserved|disused|switch|level_crossing|crossing|platform',
      rawElementCount: pk('railway'),
      logicalFeatureCount: null,
      representativeIds: sampleIdsForPrefix('railway='),
      stages: {
        source: {
          state: pbf || idx ? 'supported' : 'unverified',
          evidenceBasis: sourceBasis,
          rationale: 'Rail ways plus topological point nodes (switch, level_crossing, crossing, buffer_stop, signal, station).',
        },
        indexed: {
          state: idx ? 'supported' : 'unverified',
          evidenceBasis: idx ? sourceBasis : 'implementation_and_tests',
          rationale: 'Indexed in way_rtree and tagged_node_rtree.',
        },
        semanticPreservation: {
          state: 'partially_supported',
          evidenceBasis: 'implementation_and_tests',
          rationale:
            'LocalGeoJsonProvider captures railway=switch|level_crossing|railway_crossing|crossing into topologyInfrastructurePoints and preserves gauge/electrified/service/usage on rail parts. Public transport relations (type=route/public_transport) and signals/buffer_stops are discarded.',
        },
        local3dLive: {
          state: 'supported',
          evidenceBasis: 'implementation_and_tests',
          rationale: 'R+ surface-first railway renderer (ballast, 3D sleepers, twin rails, switches, crossings, owner-accepted TKT-026). Railway platforms render as landuse; signals/buffer_stops unsupported.',
        },
        local3dBaked: {
          state: localMosaic ? 'partially_supported' : 'unverified',
          evidenceBasis: bakedLocalBasis,
          rationale: 'Baked into OSMTILE1 with sleeper boxes; cross-shard sleeper/ribbon phase continuity remains part of open TKT-032/TKT-034 gate.',
        },
        regional2d: {
          state: 'partially_supported',
          evidenceBasis: bakedRegionalBasis,
          rationale: 'Renders railway=rail and railway=light_rail (splitting yard/spur/siding into transport_secondary). Omits tram/narrow_gauge/disused/preserved and level_crossing nodes.',
        },
      },
      lossStage: 'regional2d_non_mainline_rail / transit_relations',
      semanticNavigationRelevance: 'high',
      notes: 'Railways act as both transit corridors and major pedestrian/vehicle barriers except at level_crossing / grade-separated crossings.',
    },
    {
      categoryId: 'bridges_tunnels_grade_separation',
      categoryLabel: 'Bridges, tunnels, culverts & vertical layers',
      osmTagSummary: 'bridge=*, tunnel=*, layer=*, covered=*, cutting=*, location=underground, man_made=bridge',
      rawElementCount: sem
        ? sem.bridgeTaggedWays + sem.tunnelTaggedWays + sem.coveredTaggedWays + sem.cuttingTaggedWays
        : null,
      logicalFeatureCount: null,
      representativeIds: sampleIdsForPrefix('bridge='),
      stages: {
        source: {
          state: pbf || idx ? 'supported' : 'unverified',
          evidenceBasis: sourceBasis,
          rationale: 'Tagged on highway/railway/waterway ways and occasionally man_made=bridge polygons.',
        },
        indexed: {
          state: idx ? 'supported' : 'unverified',
          evidenceBasis: idx ? sourceBasis : 'implementation_and_tests',
          rationale: 'All vertical/placement tags preserved in SQLite.',
        },
        semanticPreservation: {
          state: 'supported',
          evidenceBasis: 'implementation_and_tests',
          rationale:
            'InfrastructurePlacementClassifier.ts cleanly separates elevated bridges, subterranean tunnels, culverts, building_passages, covered arcades, open cuttings, relative layer<0, and conflicting tags, and persists placementClassification into OSMTILE1.',
        },
        local3dLive: {
          state: 'partially_supported',
          evidenceBasis: 'implementation_and_tests',
          rationale:
            'Generates elevated bridge decks/substructure/piers, tunnel portals/underground traces, and surface covered/culvert spans. Multi-tier (>2 level) stacking, man_made=bridge outline polygons, and maxheight clearances are only partially represented.',
        },
        local3dBaked: {
          state: localMosaic ? 'partially_supported' : 'unverified',
          evidenceBasis: bakedLocalBasis,
          rationale:
            'Placement classification survives into OSMTILE1 featureInfos; long bridges/tunnels crossing 4×4 shard boundaries remain subject to TKT-032 seam verification.',
        },
        regional2d: {
          state: isRegionalPackTkt049Verified ? 'partially_supported' : 'unsupported',
          evidenceBasis: bakedRegionalBasis,
          rationale: isRegionalPackTkt049Verified
            ? 'RVMAP1 v1.4.0 classifies bridges, tunnels, covered passages, cuttings, and layer values via InfrastructurePlacementClassifier and renders 2D visual stacking/styling (elevated bridge casing, dashed muted tunnels, covered casings). Vertical clearances remain out of scope for 2D regional maps.'
            : 'RVMAP1 v1.2.0/v1.3.0 flattens transport ways to 2D without grade-separation styling or layer stacking.',
        },
      },
      lossStage: isRegionalPackTkt049Verified
        ? 'shard_boundary_long_spans / clearance_tags'
        : 'regional2d_2d_flattening / shard_boundary_long_spans',
      semanticNavigationRelevance: 'high',
      notes: 'Essential for distinguishing true at-grade junctions from grade-separated non-intersecting crossings.',
    },
    {
      categoryId: 'barriers_linear_and_area',
      categoryLabel: 'Linear & polygonal barriers (walls, fences, hedges, kerbs)',
      osmTagSummary: 'barrier=wall|fence|hedge|retaining_wall|city_wall|guard_rail|handrail|ditch|jersey_barrier|kerb|embankment|*',
      rawElementCount: sem ? sem.barrierOpenWays + sem.barrierClosedWays : pk('barrier'),
      logicalFeatureCount: sem ? sem.barrierOpenWays + sem.barrierClosedWays : null,
      representativeIds: sampleIdsForPrefix('barrier='),
      stages: {
        source: {
          state: pbf || idx ? 'supported' : 'unverified',
          evidenceBasis: sourceBasis,
          rationale: 'Mapped as open ways, closed area ways (e.g. hedges/walls), and point nodes.',
        },
        indexed: {
          state: idx ? 'supported' : 'unverified',
          evidenceBasis: idx ? sourceBasis : 'implementation_and_tests',
          rationale: 'Stored in SQLite way_rtree.',
        },
        semanticPreservation: {
          state: 'partially_supported',
          evidenceBasis: 'implementation_and_tests',
          rationale:
            'Local 3D preserves 11 linear barrier subtypes (plus natural=tree_row) with osmTags and rawOsmNodeIds; closed polygonal barriers and uncatalogued linear barriers (kerb, embankment, cable_barrier, bollard lines) are dropped.',
        },
        local3dLive: {
          state: 'partially_supported',
          evidenceBasis: 'implementation_and_tests',
          rationale:
            'Renders 11 linear barrier values as extruded walls/hedges/fences. Drops closed Polygon barriers (FeatureCatalogue checks isLine only) and uncatalogued barrier=* values (kerb, gate on way, block, etc.).',
        },
        local3dBaked: {
          state: localMosaic ? 'partially_supported' : 'unverified',
          evidenceBasis: bakedLocalBasis,
          rationale: 'Same linear subset baked into OSMTILE1 barriers layer.',
        },
        regional2d: {
          state: 'intentionally_excluded',
          evidenceBasis: bakedRegionalBasis,
          rationale: 'Explicitly skipped at RegionalVectorMapBuilder.ts line 791 as sub-regional micro-detail (incidentalWays).',
        },
      },
      lossStage: 'feature_catalogue_polygon_and_subtype_filter',
      semanticNavigationRelevance: 'high',
      notes: 'Barriers constrain pedestrian/vehicle traversal; closed-way hedges/fences are common in Dutch residential areas and currently lost.',
    },
    {
      categoryId: 'barriers_point_gates_bollards',
      categoryLabel: 'Point barriers & access controls (gates, bollards, stiles)',
      osmTagSummary: 'node barrier=gate|bollard|lift_gate|swing_gate|cycle_barrier|stile|kissing_gate|block|cattle_grid|toll_booth',
      rawElementCount: sem ? sem.barrierNodes : null,
      logicalFeatureCount: sem ? sem.barrierNodes : null,
      representativeIds: sampleIdsForPrefix('node:barrier='),
      stages: {
        source: {
          state: pbf || idx ? 'supported' : 'unverified',
          evidenceBasis: sourceBasis,
          rationale: 'Mapped directly on road/path way nodes to denote passability restrictions.',
        },
        indexed: {
          state: idx ? 'supported' : 'unverified',
          evidenceBasis: idx ? sourceBasis : 'implementation_and_tests',
          rationale: 'Stored in nodes and tagged_node_rtree with full access/foot/bicycle/locked tags.',
        },
        semanticPreservation: {
          state: 'unsupported',
          evidenceBasis: 'implementation_and_tests',
          rationale:
            'Not captured by LocalGeoJsonProvider.classifyInfrastructurePointKind() and rejected by FeatureCatalogue (barrier only matches LineString). Discarded before topology graph construction.',
        },
        local3dLive: {
          state: 'unsupported',
          evidenceBasis: 'implementation_and_tests',
          rationale: 'All point barrier=* nodes return category="unsupported".',
        },
        local3dBaked: {
          state: 'unsupported',
          evidenceBasis: bakedLocalBasis,
          rationale: 'Absent from OSMTILE1 packs.',
        },
        regional2d: {
          state: 'intentionally_excluded',
          evidenceBasis: bakedRegionalBasis,
          rationale: 'Excluded as sub-regional micro-detail (incidentalNodes).',
        },
      },
      lossStage: 'local_geojson_provider_and_feature_catalogue',
      semanticNavigationRelevance: 'high',
      notes: 'High-priority navigation gap: bollards and gates split vehicular from pedestrian/cyclist access on shared ways.',
    },
    {
      categoryId: 'entrances_and_doors',
      categoryLabel: 'Building entrances & doors',
      osmTagSummary: 'entrance=*, door=*',
      rawElementCount: sem ? sem.entranceNodes + sem.doorNodes : pk('entrance'),
      logicalFeatureCount: sem ? sem.entranceNodes + sem.doorNodes : null,
      representativeIds: sampleIdsForPrefix('entrance='),
      stages: {
        source: {
          state: pbf || idx ? 'supported' : 'unverified',
          evidenceBasis: sourceBasis,
          rationale: 'Point nodes typically placed directly on building outline rings, often with addr:housenumber/access/wheelchair.',
        },
        indexed: {
          state: idx ? 'supported' : 'unverified',
          evidenceBasis: idx ? sourceBasis : 'implementation_and_tests',
          rationale: 'Preserved in nodes and tagged_node_rtree.',
        },
        semanticPreservation: {
          state: 'unsupported',
          evidenceBasis: 'implementation_and_tests',
          rationale: 'Completely discarded by FeatureCatalogue (not even in diagnostic candidateKeys -> collapsed to "untagged") and ignored by RegionalVectorMapBuilder.',
        },
        local3dLive: {
          state: 'unsupported',
          evidenceBasis: 'implementation_and_tests',
          rationale: 'Dropped as unsupported ("untagged").',
        },
        local3dBaked: {
          state: 'unsupported',
          evidenceBasis: bakedLocalBasis,
          rationale: 'Absent from OSMTILE1 packs.',
        },
        regional2d: {
          state: 'intentionally_excluded',
          evidenceBasis: bakedRegionalBasis,
          rationale: 'Sub-regional building access detail (incidentalNodes).',
        },
      },
      lossStage: 'feature_catalogue_unrecognized_key',
      semanticNavigationRelevance: 'high',
      notes: 'Does not require 3D rendering to be critical for World Builder semantic building-entry graphs.',
    },
    {
      categoryId: 'waterways_and_water_bodies',
      categoryLabel: 'Waterways (rivers, canals, streams, ditches) & water bodies',
      osmTagSummary: 'waterway=*, natural=water|wetland|coastline, landuse=reservoir|basin',
      rawElementCount:
        pk('waterway') !== null ? (pk('waterway') ?? 0) + (tv('natural=water') ?? 0) : null,
      logicalFeatureCount: null,
      representativeIds: sampleIdsForPrefix('waterway='),
      stages: {
        source: {
          state: pbf || idx ? 'supported' : 'unverified',
          evidenceBasis: sourceBasis,
          rationale: 'Linear waterways (including Dutch ditch/drain networks), polygonal water bodies, and multipolygon lakes/rivers.',
        },
        indexed: {
          state: idx ? 'supported' : 'unverified',
          evidenceBasis: idx ? sourceBasis : 'implementation_and_tests',
          rationale: 'Indexed in way_rtree and relation_rtree; waterway=* collection relations are not expanded beyond 500 members.',
        },
        semanticPreservation: {
          state: 'partially_supported',
          evidenceBasis: 'implementation_and_tests',
          rationale:
            'Local 3D preserves waterwayType, width, intermittent, culvert placementClassification, and osmTags; linear waterway relations (type=waterway) are skipped by FeatureCatalogue. Regional 2D keeps rivers/canals and water bodies >= 8,000 m².',
        },
        local3dLive: {
          state: 'supported',
          evidenceBasis: 'implementation_and_tests',
          rationale: 'Renders polygonal water bodies and linear river/canal/stream/brook/ditch/drain ribbons with explicit width parsing, intermittent/seasonal styling, buried-culvert exclusion, open-air layer<0 surface retention, and linear-vs-water-body coplanar deduplication (TKT-052).',
        },
        local3dBaked: {
          state: localMosaic ? 'partially_supported' : 'unverified',
          evidenceBasis: bakedLocalBasis,
          rationale: 'Baked in OSMTILE1 water layer (including WaterSurfaces_intermittent); check landAndWater audit diagnostics and open TKT-032 cross-shard seam validation.',
        },
        regional2d: {
          state: isRegionalPackTkt050Verified ? 'supported' : 'partially_supported',
          evidenceBasis: bakedRegionalBasis,
          rationale: isRegionalPackTkt050Verified
            ? `RVMAP1 v1.5.0 renders all eligible physical water bodies (>=1 m²) and linear surface waterways (rivers, canals, streams, ditches, drains) across progressive tiers (water_overview, water_regional <=28 m/px, chunked water_detail <=14 m/px with <100 m² ponds styled at <=6 m/px), retaining islands >=4 m², preserving intermittent/seasonal tags, and explicitly excluding buried culverts${regionalLandWaterCompleteness ? ` (${regionalLandWaterCompleteness.outputCounts.totalEmittedWaterBodyFeatures.toLocaleString('en-US')} water bodies + ${regionalLandWaterCompleteness.outputCounts.totalEmittedSurfaceWaterwayFeatures.toLocaleString('en-US')} surface waterways)` : ''}.`
            : 'Renders major water polygons (>=8,000 m²) and linear river/canal waterways; legacy v1.2–v1.4 packs omit streams/ditches/drains and small ponds (<8,000 m²).',
        },
      },
      lossStage: isRegionalPackTkt050Verified
        ? 'linear_waterway_relations / buried_culvert_surface_exclusion'
        : 'regional2d_small_water_and_ditches / linear_waterway_relations',
      semanticNavigationRelevance: 'high',
      notes: 'Waterways and ditches are major traversal obstacles in Overijssel/Twente outside bridges and culverts.',
    },
    {
      categoryId: 'landuse_natural_and_open_areas',
      categoryLabel: 'Land use, parks, forests & natural ground cover',
      osmTagSummary: 'landuse=*, natural=*, leisure=park|garden|pitch|playground|nature_reserve|*',
      rawElementCount:
        pk('landuse') !== null
          ? (pk('landuse') ?? 0) + (pk('natural') ?? 0) + (pk('leisure') ?? 0)
          : null,
      logicalFeatureCount: null,
      representativeIds: sampleIdsForPrefix('landuse='),
      stages: {
        source: {
          state: pbf || idx ? 'supported' : 'unverified',
          evidenceBasis: sourceBasis,
          rationale: 'Extensive agricultural, forest, meadow, residential, industrial, commercial, heath, wetland, and park polygons/multipolygons.',
        },
        indexed: {
          state: idx ? 'supported' : 'unverified',
          evidenceBasis: idx ? sourceBasis : 'implementation_and_tests',
          rationale: 'Indexed in way_rtree and relation_rtree; RVMAP1 v1.5.0 raises relation member ceiling to 50,000.',
        },
        semanticPreservation: {
          state: 'partially_supported',
          evidenceBasis: 'implementation_and_tests',
          rationale:
            'Local 3D classifies most common landuse/natural/leisure polygons with surface-priority subtraction, but flattens fine distinctions (e.g. crop, wood density, private vs public access) and ignores non-forest open-area traversability semantics.',
        },
        local3dLive: {
          state: 'supported',
          evidenceBasis: 'implementation_and_tests',
          rationale: 'Renders landuse, natural ground cover (including natural=shrubbery, scrub, heath, moor, wetland, fell, meadow, grass, woodland/forest), parks/gardens/pitches/playgrounds, and civic/parking plazas with physical surface=* precedence and semantic surface ownership (TKT-052).',
        },
        local3dBaked: {
          state: localMosaic ? 'partially_supported' : 'unverified',
          evidenceBasis: bakedLocalBasis,
          rationale: 'Baked into landuse/parks/foliage layers with theme-registered explicit surface slots; check landAndWater audit diagnostics and open TKT-032 cross-shard seam parity.',
        },
        regional2d: {
          state: isRegionalPackTkt050Verified ? 'supported' : 'partially_supported',
          evidenceBasis: bakedRegionalBasis,
          rationale: isRegionalPackTkt050Verified
            ? `RVMAP1 v1.5.0 renders all eligible physical land-use, agricultural, forest, park, grass, garden, pitch, playground, wetland, heath, and paved civic/parking polygons (>=1 m²) across 4 progressive tiers (land_water_overview, land_regional <=28 m/px, chunked land_local <=14 m/px, chunked land_detail <=6 m/px) with deterministic layer ordering, multipolygon outer deduplication, and 0 unexplained omissions${regionalLandWaterCompleteness ? ` (reconciled ${regionalLandWaterCompleteness.reconciliation.actualEmittedCount.toLocaleString('en-US')} total land/water features)` : ''}.`
            : 'Legacy v1.2–v1.4 packs emit only coarse land_water_overview (>=25,000 m² for landuse/forest/built_up/heath_wetland); smaller parcels and farmland omitted.',
        },
      },
      lossStage: isRegionalPackTkt050Verified
        ? 'semantic_traversability_unmodeled'
        : 'regional2d_overview_min_area / semantic_traversability_unmodeled',
      semanticNavigationRelevance: 'medium',
      notes: 'Important for classifying open traversable terrain, movement cost modifiers, and resource zones.',
    },
    {
      categoryId: 'parking_and_service_access',
      categoryLabel: 'Parking lots, service areas & civic yards',
      osmTagSummary: 'amenity=parking|parking_space|fuel|loading_dock, parking=*, highway=service',
      rawElementCount: sem ? sem.parkingAreas + sem.parkingNodes + sem.serviceRoads : null,
      logicalFeatureCount: null,
      representativeIds: sampleIdsForPrefix('amenity=parking'),
      stages: {
        source: {
          state: pbf || idx ? 'supported' : 'unverified',
          evidenceBasis: sourceBasis,
          rationale: 'Mapped as surface parking polygons, parking_space polygons, nodes, multi-storey buildings, and service/parking_aisle ways.',
        },
        indexed: {
          state: idx ? 'supported' : 'unverified',
          evidenceBasis: idx ? sourceBasis : 'implementation_and_tests',
          rationale: 'Fully indexed in SQLite.',
        },
        semanticPreservation: {
          state: 'partially_supported',
          evidenceBasis: 'implementation_and_tests',
          rationale:
            'Local 3D renders parking polygons with procedural stall lines and service roads as road features, but does not link parking polygons to connecting service/parking_aisle graph edges or preserve capacity/fee/access semantics structurally.',
        },
        local3dLive: {
          state: 'partially_supported',
          evidenceBasis: 'implementation_and_tests',
          rationale: 'Surface parking polygons and service ways render; amenity=parking point nodes are unsupported.',
        },
        local3dBaked: {
          state: localMosaic ? 'partially_supported' : 'unverified',
          evidenceBasis: bakedLocalBasis,
          rationale: 'Baked as landuse + road meshes in OSMTILE1.',
        },
        regional2d: {
          state: isRegionalPackTkt050Verified ? 'partially_supported' : 'unverified',
          evidenceBasis: bakedRegionalBasis,
          rationale: 'RVMAP1 v1.5 includes eligible surface parking polygons. Individual stalls and routing semantics remain excluded.',
        },
      },
      lossStage: 'semantic_lot_to_road_connectivity / parking_nodes',
      semanticNavigationRelevance: 'high',
      notes: 'Relevant to vehicle staging, loading, and last-mile service access in World Builder.',
    },
    {
      categoryId: 'turn_restrictions_and_traffic_controls',
      categoryLabel: 'Turn restrictions, crossings & traffic control nodes',
      osmTagSummary: 'type=restriction relations, highway=traffic_signals|stop|give_way|crossing|turning_circle|mini_roundabout',
      rawElementCount: sem
        ? sem.turnRestrictionRelations + sem.highwayCrossingNodes
        : pk('restriction'),
      logicalFeatureCount: sem ? sem.turnRestrictionRelations + sem.highwayCrossingNodes : null,
      representativeIds: sampleIdsForPrefix('type=restriction'),
      stages: {
        source: {
          state: pbf || idx ? 'supported' : 'unverified',
          evidenceBasis: sourceBasis,
          rationale: 'Mapped via type=restriction relations (from/via/to members) and highway=* nodes on ways.',
        },
        indexed: {
          state: idx ? 'supported' : 'unverified',
          evidenceBasis: idx ? sourceBasis : 'implementation_and_tests',
          rationale: 'Stored verbatim in SQLite relations and tagged_node_rtree tables.',
        },
        semanticPreservation: {
          state: 'partially_supported',
          evidenceBasis: 'implementation_and_tests',
          rationale:
            'highway=crossing nodes are captured in topologyInfrastructurePoints. ALL type=restriction relations are dropped by osmtogeojson before LocalGeoJsonProvider; traffic_signals/stop/give_way/mini_roundabout are dropped by FeatureCatalogue.',
        },
        local3dLive: {
          state: 'unsupported',
          evidenceBasis: 'implementation_and_tests',
          rationale: 'Not rendered visually (except street_lamp); type=restriction relations never reach LocalGeoJsonProvider.',
        },
        local3dBaked: {
          state: 'unsupported',
          evidenceBasis: bakedLocalBasis,
          rationale: 'Not present in OSMTILE1 payloads.',
        },
        regional2d: {
          state: 'intentionally_excluded',
          evidenceBasis: bakedRegionalBasis,
          rationale: 'Non-physical traffic-rule relations and point traffic controls excluded from 2D strategic overview.',
        },
      },
      lossStage: 'osmtogeojson_drops_restriction_relations / feature_catalogue',
      semanticNavigationRelevance: 'high',
      notes: 'Turn restrictions are preserved in SQLite `relations` and must be read directly from the SQLite store (bypassing osmtogeojson) by future World Builder navigation builders.',
    },
    {
      categoryId: 'street_furniture_and_pois',
      categoryLabel: 'Street furniture, trees, landmarks & POIs',
      osmTagSummary: 'natural=tree, highway=street_lamp, amenity=bench|waste_basket|*, shop=*, tourism=*, historic=*, man_made=*',
      rawElementCount:
        pk('amenity') !== null
          ? (pk('amenity') ?? 0) +
            (pk('shop') ?? 0) +
            (pk('tourism') ?? 0) +
            (pk('historic') ?? 0) +
            (pk('man_made') ?? 0)
          : null,
      logicalFeatureCount: null,
      representativeIds: sampleIdsForPrefix('node:amenity='),
      stages: {
        source: {
          state: pbf || idx ? 'supported' : 'unverified',
          evidenceBasis: sourceBasis,
          rationale: 'High-volume point nodes (trees, lamps, benches, waste baskets, shops, public transport stops, utilities).',
        },
        indexed: {
          state: idx ? 'supported' : 'unverified',
          evidenceBasis: idx ? sourceBasis : 'implementation_and_tests',
          rationale: 'Stored in tagged_node_rtree and nodes table with all tags.',
        },
        semanticPreservation: {
          state: 'partially_supported',
          evidenceBasis: 'implementation_and_tests',
          rationale:
            'FeatureCatalogue classifies natural=tree, highway=street_lamp, amenity=fountain/bench/post_box/bicycle_parking, and selected man_made/historic/tourism landmarks; most shops, benches/waste_baskets/bus_stops/utility poles/advertising/information nodes are dropped as unsupported.',
        },
        local3dLive: {
          state: 'partially_supported',
          evidenceBasis: 'implementation_and_tests',
          rationale: 'Renders individual 3D trees and selected point landmarks; most urban street furniture and commercial POIs are unsupported.',
        },
        local3dBaked: {
          state: localMosaic ? 'partially_supported' : 'unverified',
          evidenceBasis: bakedLocalBasis,
          rationale: 'Trees instanced into foliage batches; unsupported POIs absent from OSMTILE1.',
        },
        regional2d: {
          state: 'partially_supported',
          evidenceBasis: bakedRegionalBasis,
          rationale: 'Captures place=* settlements, railway=station/halt nodes, and hospital/emergency nodes only; other POIs intentionally excluded (incidentalNodes).',
        },
      },
      lossStage: 'feature_catalogue_poi_filter',
      semanticNavigationRelevance: 'low',
      notes: 'Shops/amenities/public_transport stops are semantically useful for World Builder POI/resource tagging even if unrendered.',
    },
    {
      categoryId: 'utilities_power_and_pipelines',
      categoryLabel: 'Power, telecom & utility infrastructure',
      osmTagSummary: 'power=*, telecom=*, pipeline=*, man_made=pipeline|mast|works|wastewater_plant',
      rawElementCount:
        pk('power') !== null
          ? (pk('power') ?? 0) + (pk('telecom') ?? 0) + (pk('pipeline') ?? 0)
          : null,
      logicalFeatureCount: null,
      representativeIds: sampleIdsForPrefix('power='),
      stages: {
        source: {
          state: pbf || idx ? 'supported' : 'unverified',
          evidenceBasis: sourceBasis,
          rationale: 'Power lines, towers, poles, substations, generators, transformers, pipelines, telecom cabinets.',
        },
        indexed: {
          state: idx ? 'supported' : 'unverified',
          evidenceBasis: idx ? sourceBasis : 'implementation_and_tests',
          rationale: 'Stored verbatim in SQLite index.',
        },
        semanticPreservation: {
          state: 'partially_supported',
          evidenceBasis: 'implementation_and_tests',
          rationale: 'Only power=substation/plant polygons are classified (as industrial landuse); power=line/tower/pole/generator/transformer, telecom=*, and pipeline=* are discarded.',
        },
        local3dLive: {
          state: 'unsupported',
          evidenceBasis: 'implementation_and_tests',
          rationale: 'Power lines, poles, towers, wind turbines, solar panels, and pipelines are unsupported (except substation/plant polygons).',
        },
        local3dBaked: {
          state: 'unsupported',
          evidenceBasis: bakedLocalBasis,
          rationale: 'Absent from OSMTILE1 packs (except substation/plant landuse).',
        },
        regional2d: {
          state: 'unsupported',
          evidenceBasis: bakedRegionalBasis,
          rationale: 'No regional utility layer implemented.',
        },
      },
      lossStage: 'feature_catalogue_and_regional_builder',
      semanticNavigationRelevance: 'low',
      notes: 'Relevant for future colony infrastructure/power-grid semantics, not required for baseline pathfinding.',
    },
    {
      categoryId: 'addresses_and_places',
      categoryLabel: 'Addresses, settlements & administrative boundaries',
      osmTagSummary: 'addr:housenumber, place=*, boundary=administrative',
      rawElementCount:
        sem !== null
          ? sem.addressHousenumberElements + (pk('place') ?? 0) + (pk('boundary') ?? 0)
          : pk('place'),
      logicalFeatureCount: null,
      representativeIds: sampleIdsForPrefix('place='),
      stages: {
        source: {
          state: pbf || idx ? 'supported' : 'unverified',
          evidenceBasis: sourceBasis,
          rationale: 'Standalone Dutch BAG address nodes, address tags on buildings, place=* settlement nodes, and boundary=administrative relations.',
        },
        indexed: {
          state: idx ? 'supported' : 'unverified',
          evidenceBasis: idx ? sourceBasis : 'implementation_and_tests',
          rationale: 'Stored in SQLite; OverijsselSearchIndex indexes names/places/addresses into FTS5. boundary=administrative relations are not member-expanded in queryBBox().',
        },
        semanticPreservation: {
          state: 'partially_supported',
          evidenceBasis: 'implementation_and_tests',
          rationale:
            'Addresses attached directly to building ways survive in BuildingFeature.osmTags; standalone addr:housenumber nodes (common in Dutch BAG data!) are dropped by FeatureCatalogue as "untagged".',
        },
        local3dLive: {
          state: 'unsupported',
          evidenceBasis: 'implementation_and_tests',
          rationale: 'Standalone address nodes, place nodes, and administrative boundaries are not rendered in Local 3D.',
        },
        local3dBaked: {
          state: 'unsupported',
          evidenceBasis: bakedLocalBasis,
          rationale: 'Standalone address nodes absent from OSMTILE1; building-attached addr:* survives in osmTags.',
        },
        regional2d: {
          state: 'partially_supported',
          evidenceBasis: bakedRegionalBasis,
          rationale: 'place=city|town|village|hamlet|suburb nodes rendered in settlements_major/minor; administrative boundaries and address nodes excluded (boundary_context uses static Overijssel extract polygon only).',
        },
      },
      lossStage: 'feature_catalogue_standalone_addr_nodes / query_bbox_boundary_skip',
      semanticNavigationRelevance: 'medium',
      notes: 'Standalone BAG address nodes in Overijssel often mark building units/entrances and should be spatially associated with buildings in a semantic World Builder.',
    },
  ];

  // Dynamically append any additional primary OSM keys observed in the dataset that are NOT
  // already covered above so unsupported source features are NEVER silently dropped!
  const coveredPrimaryKeys = new Set<string>([
    'building',
    'building:part',
    'highway',
    'railway',
    'waterway',
    'barrier',
    'entrance',
    'door',
    'natural',
    'landuse',
    'leisure',
    'amenity',
    'man_made',
    'power',
    'telecom',
    'pipeline',
    'shop',
    'tourism',
    'historic',
    'place',
    'boundary',
    'restriction',
    'addr:housenumber',
    'untagged',
  ]);

  const observedPrimaryCounts = idx?.primaryKeyCounts ?? pbf?.primaryKeyCounts ?? {};
  const extraPrimaryKeys = Object.entries(observedPrimaryCounts)
    .filter(([k, cnt]) => cnt > 0 && !coveredPrimaryKeys.has(k))
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 20);

  for (const [extraKey, cnt] of extraPrimaryKeys) {
    rows.push({
      categoryId: `discovered_unmapped_${extraKey.replace(/[^a-z0-9_]/gi, '_')}`,
      categoryLabel: `Discovered OSM domain: ${extraKey}=*`,
      osmTagSummary: `${extraKey}=* (dataset-derived, unmapped in current renderers)`,
      rawElementCount: cnt,
      logicalFeatureCount: null,
      representativeIds: sampleIdsForPrefix(`${extraKey}=`),
      stages: {
        source: {
          state: 'supported',
          evidenceBasis: sourceBasis,
          rationale: `Observed ${cnt.toLocaleString('en-US')} raw elements in audited dataset.`,
        },
        indexed: {
          state: idx ? 'supported' : 'unverified',
          evidenceBasis: idx ? sourceBasis : 'implementation_and_tests',
          rationale: 'Stored in SQLite nodes/ways/relations tables with full tags_json.',
        },
        semanticPreservation: {
          state: 'unsupported',
          evidenceBasis: 'implementation_and_tests',
          rationale: `Key "${extraKey}" is not normalized into semantic/topology models and may be collapsed to "untagged" in FeatureCatalogue diagnostics.`,
        },
        local3dLive: {
          state: 'unsupported',
          evidenceBasis: 'implementation_and_tests',
          rationale: `No dedicated Local 3D renderer handling for primary key "${extraKey}".`,
        },
        local3dBaked: {
          state: 'unsupported',
          evidenceBasis: bakedLocalBasis,
          rationale: 'Not emitted into OSMTILE1 tile payloads.',
        },
        regional2d: {
          state: 'unsupported',
          evidenceBasis: bakedRegionalBasis,
          rationale: 'Not emitted into RVMAP1 regional layers.',
        },
      },
      lossStage: 'feature_catalogue_and_regional_builder',
      semanticNavigationRelevance:
        extraKey === 'public_transport' ||
        extraKey === 'route' ||
        extraKey === 'indoor' ||
        extraKey === 'aeroway' ||
        extraKey === 'military'
          ? 'medium'
          : 'low',
      notes: 'Automatically derived from dataset inventory so unmapped OSM categories are explicitly accounted for.',
    });
  }

  return rows;
}

// ============================================================================
// Stage 6: Semantic & Navigation Readiness Assessment (Section 8)
// ============================================================================

function buildSemanticNavigationAssessment(
  idx: SqliteIndexInventory | null,
  regionalPack: BakedRegionalMapAudit | null = null
): SemanticNavigationDomainAssessment[] {
  const s = idx?.semanticNavigationCounts ?? null;
  const packVer = regionalPack?.schemaVersion ?? '1.5.0';
  const hasV13Buildings = packVer >= '1.3.0';
  const hasV14Transport = packVer >= '1.4.0';
  const hasV15LandWater = packVer >= '1.5.0';

  return [
    {
      domainId: 'feature_identity_provenance',
      label: 'Stable geographic feature identity and provenance',
      sourceDataState: 'available',
      indexedState: 'preserved',
      local3dPipelineState: 'transformed',
      regional2dState: 'preserved',
      mappedFacts:
        'OSM element type (node/way/relation) and 64-bit numeric ID plus canonical PBF SHA-256 snapshot identity.',
      processingAssumptions:
        'Local 3D appends part suffixes (way/123-0), merges chained roads into sourceFeatureIds arrays, and strips PBF version/changeset/timestamp metadata at ingestion. Regional 2D emits stable osm:<type>:<id> IDs (lazily parsed in compact mode), but loses member-way-to-relation links.',
      observedCounts: idx
        ? {
            nodes: idx.tableRowCounts.nodes,
            ways: idx.tableRowCounts.ways,
            relations: idx.tableRowCounts.relations,
          }
        : null,
      worldBuilderImplications:
        'SQLite index already provides a deterministic snapshot-pinned identity foundation; World Builder should keep canonical (osmType, osmId) separate from derived display-geometry part IDs.',
    },
    {
      domainId: 'building_footprints_and_entrances',
      label: 'Building footprints and entrances',
      sourceDataState: 'available',
      indexedState: 'preserved',
      local3dPipelineState: 'transformed',
      regional2dState: 'transformed',
      mappedFacts:
        'Building footprints (closed ways + multipolygon outer/inner rings), building:part=*, height/levels, and entrance=*/door=* point nodes on building perimeters.',
      processingAssumptions: hasV13Buildings
        ? 'TKT-051 interprets building parts and vertical intervals. Entrance nodes remain separate work. Regional 2D (v1.3.0+) simplifies footprints topology-safely (0.6 m / 1.5 m), retains courtyard holes >= 4 m², and deduplicates multipolygon outer ways, while omitting entrance/door nodes and building:part=*.'
        : 'TKT-051 interprets building parts and vertical intervals. Entrance nodes remain separate work. Legacy Regional 2D (v1.2.0) simplifies footprints (0.6 m / 1.5 m), drops holes < 4 m², and duplicates multipolygon outer ways carrying building=*.',
      observedCounts: s
        ? {
            logicalBuildingsEstimate: idx!.rawVsLogicalCounts.logicalBuildingsTotalEstimate,
            entranceNodes: s.entranceNodes,
            doorNodes: s.doorNodes,
            standaloneBuildingParts: idx!.regionalBuildingDiagnostics.standaloneBuildingParts.count,
            buildingLevelsTagged: s.buildingLevelsTaggedBuildings,
            heightTagged: s.heightTaggedBuildings,
          }
        : null,
      worldBuilderImplications:
        'Semantic World Builder must read buildings + entrances directly from SQLite, filter non-physical lifecycle tags, deduplicate multipolygon member ways, and bind entrance nodes to building footprints via shared OSM node IDs.',
    },
    {
      domainId: 'connectivity_and_junctions',
      label: 'Connectivity and junctions',
      sourceDataState: 'available',
      indexedState: 'preserved',
      local3dPipelineState: 'preserved',
      regional2dState: 'discarded',
      mappedFacts:
        'Explicit shared OSM node IDs between intersecting road/path/railway ways, railway=switch, railway=level_crossing, and highway=crossing nodes.',
      processingAssumptions: hasV14Transport
        ? 'Local 3D RoadNetworkBuilder/RailwayNetworkBuilder use verified _nodeIds where aligned (1e-7 deg tolerance) and fall back to 0.15 m spatial snapping (TopologicalNodeIndex) when node IDs are absent or clipped at tile borders. Clipping introduces synthetic boundary vertices with undefined OSM node IDs. Regional 2D (v1.4.0+) pins shared OSM junction vertices during simplification for visual continuity across all road/path/rail/waterway tiers, but does not emit an authoritative routing graph or node IDs.'
        : 'Local 3D RoadNetworkBuilder/RailwayNetworkBuilder use verified _nodeIds where aligned (1e-7 deg tolerance) and fall back to 0.15 m spatial snapping (TopologicalNodeIndex) when node IDs are absent or clipped at tile borders. Clipping introduces synthetic boundary vertices with undefined OSM node IDs. Legacy Regional 2D (v1.2.0/v1.3.0) uses a transient DisjointSet for visual continuity only and discards all topology.',
      observedCounts: s
        ? {
            highwayCrossingNodes: s.highwayCrossingNodes,
            railwayLevelCrossingNodes: s.railwayLevelCrossingNodes,
            railwaySwitchNodes: s.railwaySwitchNodes,
          }
        : null,
      worldBuilderImplications:
        'Headless navigation graphs should be built directly from SQLite way node-ref sequences (never from tile-clipped rendering geometry) to avoid synthetic boundary breaks and snapping ambiguities.',
    },
    {
      domainId: 'pedestrian_and_vehicle_access',
      label: 'Pedestrian and vehicle access',
      sourceDataState: 'available',
      indexedState: 'preserved',
      local3dPipelineState: 'discarded',
      regional2dState: 'discarded',
      mappedFacts:
        'Explicit access=*, foot=*, bicycle=*, motor_vehicle=*, hgv=*, wheelchair=*, sidewalk=*, cycleway=*, maxspeed=*, maxheight=*, maxweight=* tags.',
      processingAssumptions: hasV14Transport
        ? 'Local 3D infers vehicular vs non-vehicular purely from highway=* class (isNonVehicularRoadClass) for rendering elevation/width only; access restrictions and modal permissions are NOT parsed into topology edges (only left verbatim inside raw osmTags on rendered features). Regional 2D (v1.4.0+) renders eligible residential streets, service roads, tracks, cycleways, footways, paths, and steps across progressive tiers, but strips all routing/access restriction tags.'
        : 'Local 3D infers vehicular vs non-vehicular purely from highway=* class (isNonVehicularRoadClass) for rendering elevation/width only; access restrictions and modal permissions are NOT parsed into topology edges (only left verbatim inside raw osmTags on rendered features). Legacy Regional 2D discards all access tags and minor/pedestrian ways.',
      observedCounts: s
        ? {
            accessTagged: s.accessTaggedElements,
            footTagged: s.footTaggedElements,
            bicycleTagged: s.bicycleTaggedElements,
            motorVehicleTagged: s.motorVehicleTaggedElements,
            hgvTagged: s.hgvTaggedElements,
            sidewalkTagged: s.sidewalkTaggedWays,
            cyclewayTagged: s.cyclewayTaggedWays,
            maxspeedTagged: s.maxspeedTaggedWays,
          }
        : null,
      worldBuilderImplications:
        'Future navigation must explicitly distinguish mapped access tags from default country-specific (NL) modal permissions (requires_inference when unmapped).',
    },
    {
      domainId: 'directionality_and_turn_restrictions',
      label: 'Directionality and turn restrictions',
      sourceDataState: 'available',
      indexedState: 'preserved',
      local3dPipelineState: 'transformed',
      regional2dState: 'discarded',
      mappedFacts:
        'oneway=* tags, junction=roundabout, turn:lanes=* tags, and type=restriction relations (from/via/to members).',
      processingAssumptions:
        'RoadNetworkBuilder normalizes oneway=* into forward/reverse/bidirectional/unknown and preserves attribute_break nodes where oneway changes. However, type=restriction relations are completely discarded by osmtogeojson, and turn:lanes=* are not parsed.',
      observedCounts: s
        ? {
            onewayTaggedWays: s.onewayTaggedWays,
            turnLanesTaggedWays: s.turnLanesTaggedWays,
            turnRestrictionRelations: s.turnRestrictionRelations,
          }
        : null,
      worldBuilderImplications:
        'Direct SQLite relation ingestion is mandatory to preserve turn restrictions; implied oneway on motorway/roundabout requires explicit inference rules separate from raw oneway=* facts.',
    },
    {
      domainId: 'barriers_and_gates',
      label: 'Barriers and gates',
      sourceDataState: 'available',
      indexedState: 'preserved',
      local3dPipelineState: 'transformed',
      regional2dState: 'discarded',
      mappedFacts:
        'Linear barriers (walls, fences, hedges, retaining_walls, guard_rails), polygonal barriers, and point barrier nodes (gates, bollards, lift_gates, cycle_barriers, stiles, blocks) on way vertices.',
      processingAssumptions:
        'Local 3D preserves only 11 linear barrier values (with default heights 1.6 m / widths 0.5 m when unmapped) and discards ALL point barriers (gates/bollards/stiles) and ALL closed-polygon barriers.',
      observedCounts: s
        ? {
            barrierNodes: s.barrierNodes,
            barrierOpenWays: s.barrierOpenWays,
            barrierClosedWays: s.barrierClosedWays,
          }
        : null,
      worldBuilderImplications:
        'Point barriers on road/path nodes are essential for modal passability (e.g. bollards blocking cars while permitting pedestrians/bikes) and must be preserved semantically even without 3D models.',
    },
    {
      domainId: 'bridges_tunnels_grade_separation',
      label: 'Bridges, tunnels and grade separation',
      sourceDataState: 'available',
      indexedState: 'preserved',
      local3dPipelineState: 'preserved',
      regional2dState: hasV14Transport ? 'transformed' : 'discarded',
      mappedFacts:
        'bridge=*, tunnel=*, layer=*, covered=*, cutting=*, location=underground, culvert=*, incline=*, ele=*, level=*, maxheight=*.',
      processingAssumptions: hasV14Transport
        ? 'InfrastructurePlacementClassifier.ts provides strong deterministic separation of physical placement vs relative layer, but LocalGeoJsonProvider also applies a heuristic demoting short bridges (<15 m) crossing narrow streams/ditches to at-grade culverts (assumption, not raw OSM fact). Regional 2D (v1.4.0+) reuses InfrastructurePlacementClassifier to preserve placement and layer values for 2D visual stacking/styling (bridges/tunnels/covered passages/cuttings), without encoding 3D vertical clearances.'
        : 'InfrastructurePlacementClassifier.ts provides strong deterministic separation of physical placement vs relative layer, but LocalGeoJsonProvider also applies a heuristic demoting short bridges (<15 m) crossing narrow streams/ditches to at-grade culverts (assumption, not raw OSM fact).',
      observedCounts: s
        ? {
            bridgeTaggedWays: s.bridgeTaggedWays,
            tunnelTaggedWays: s.tunnelTaggedWays,
            coveredTaggedWays: s.coveredTaggedWays,
            cuttingTaggedWays: s.cuttingTaggedWays,
            layerTaggedElements: s.layerTaggedElements,
            maxheightTaggedWays: s.maxheightTaggedWays,
          }
        : null,
      worldBuilderImplications:
        'InfrastructurePlacementClassifier.ts is directly reusable by the future semantic World Builder; raw bridge tags should remain distinguishable from rendering-only short-culvert heuristics.',
    },
    {
      domainId: 'surface_characteristics',
      label: 'Surface characteristics',
      sourceDataState: 'available',
      indexedState: 'preserved',
      local3dPipelineState: 'transformed',
      regional2dState: 'discarded',
      mappedFacts: 'surface=*, smoothness=*, tracktype=*, incline=*, width=*, lit=*, tactile_paving=*.',
      processingAssumptions:
        'RoadNetworkBuilder preserves raw surface=* string and uses it as an attribute_break boundary, but Local 3D rendering does not yet map all surface/smoothness/tracktype values to distinct traversal/visual classes and falls back to roadClass width defaults when width=* is absent (requires_inference for untagged roads).',
      observedCounts: s
        ? {
            surfaceTaggedWays: s.surfaceTaggedWays,
            smoothnessTaggedWays: s.smoothnessTaggedWays,
            inclineTaggedWays: s.inclineTaggedWays,
            widthTaggedWays: s.widthTaggedWays,
          }
        : null,
      worldBuilderImplications:
        'Track explicit vs inferred surface/width so future vehicle speed and off-road cost models know confidence levels.',
    },
    {
      domainId: 'traversable_open_areas',
      label: 'Potentially traversable open areas',
      sourceDataState: 'requires_inference',
      indexedState: 'preserved',
      local3dPipelineState: 'transformed',
      regional2dState: 'transformed',
      mappedFacts:
        'Explicit pedestrian plazas (highway=pedestrian+area=yes), parks, squares, meadows, farmland, forests, heath, pitches, and private/fenced enclosures.',
      processingAssumptions: hasV15LandWater
        ? 'OSM rarely tags open-area walkability explicitly; traversability must be inferred from landuse/natural/leisure + access=* + enclosing barriers + water/building subtractions. Current Local 3D surface-priority subtraction and Regional 2D (v1.5.0) progressive land/water surface rendering are visual representations only, not semantic walkability.'
        : 'OSM rarely tags open-area walkability explicitly; traversability must be inferred from landuse/natural/leisure + access=* + enclosing barriers + water/building subtractions. Current Local 3D surface-priority subtraction is purely visual (z-fighting prevention), not semantic walkability.',
      observedCounts: idx
        ? {
            landusePrimaryElements: idx.primaryKeyCounts.landuse ?? 0,
            naturalPrimaryElements: idx.primaryKeyCounts.natural ?? 0,
            leisurePrimaryElements: idx.primaryKeyCounts.leisure ?? 0,
          }
        : null,
      worldBuilderImplications:
        'World Builder semantic terrain layers should derive traversability separately from rendering polygon subtraction and preserve access/private/military/wetland constraints.',
    },
    {
      domainId: 'parking_and_service_access',
      label: 'Parking and service access',
      sourceDataState: 'available',
      indexedState: 'preserved',
      local3dPipelineState: 'transformed',
      regional2dState: hasV15LandWater ? 'transformed' : hasV14Transport ? 'transformed' : 'discarded',
      mappedFacts:
        'amenity=parking polygons/nodes, parking=surface|multi-storey|underground, highway=service (service=parking_aisle|driveway|alley|emergency_access).',
      processingAssumptions: hasV15LandWater
        ? 'Local 3D renders surface parking lots with procedural stall markings and renders service roads, but does not link parking polygons to access edges or parse service=* subtypes into structured navigation semantics. Regional 2D renders service roads/aisles/driveways (v1.4.0+) and surface parking polygons (v1.5.0+) for cartographic display only, excluding parking_space stalls and non-surface garages and stripping capacity/access tags.'
        : hasV14Transport
          ? 'Local 3D renders surface parking lots with procedural stall markings and renders service roads, but does not link parking polygons to access edges or parse service=* subtypes into structured navigation semantics. Regional 2D (v1.4.0) renders service roads/aisles/driveways (transport_local/transport_paths) but omits parking polygons.'
          : 'Local 3D renders surface parking lots with procedural stall markings and renders service roads, but does not link parking polygons to access edges or parse service=* subtypes into structured navigation semantics. Legacy Regional 2D omits both.',
      observedCounts: s
        ? {
            parkingAreas: s.parkingAreas,
            parkingNodes: s.parkingNodes,
            serviceRoads: s.serviceRoads,
          }
        : null,
      worldBuilderImplications:
        'Preserve service=* subtypes and parking=* attributes in semantic model so vehicle/delivery staging can distinguish public parking, driveways, alleys, and emergency-only access.',
    },
  ];
}

// ============================================================================
// Stage 7: Prioritized Findings Register
// ============================================================================

function buildFindingsRegister(params: {
  pbf: PbfSourceInventory | null;
  idx: SqliteIndexInventory | null;
  pbfVsIdx: PbfVsIndexDiscrepancyReport;
  localMosaic: BakedLocalMosaicAudit | null;
  regionalPack: BakedRegionalMapAudit | null;
  regionalBuildingCompleteness: RegionalBuildingCompletenessAudit | null;
  regionalTransportCompleteness: RegionalTransportCompletenessAudit | null;
  hasFullCanonicalSource: boolean;
}): PrioritizedAuditFinding[] {
  const {
    idx,
    pbfVsIdx,
    regionalPack,
    regionalBuildingCompleteness,
    hasFullCanonicalSource,
  } = params;
  const bldg = idx?.regionalBuildingDiagnostics ?? null;
  const sem = idx?.semanticNavigationCounts ?? null;
  const srcBasis: EvidenceBasis = idx
    ? hasFullCanonicalSource
      ? 'empirical_full_dataset'
      : 'empirical_subregion_pack'
    : 'implementation_and_tests';

  const logicalBldgs = idx?.rawVsLogicalCounts.logicalBuildingsTotalEstimate ?? null;
  const isTkt048ResolvedInPack = Boolean(
    regionalPack &&
      (regionalPack.schemaVersion === '1.3.0' ||
        regionalPack.schemaVersion === '1.4.0' ||
        regionalPack.schemaVersion === '1.5.0') &&
      regionalPack.extentAwareChunks &&
      regionalPack.buildingsEmpirical.duplicateBuildingFeatureIds.count === 0 &&
      regionalPack.buildingsEmpirical.chunkExtentViolations.count === 0 &&
      (!regionalBuildingCompleteness || regionalBuildingCompleteness.reconciliation.reconciledCleanly)
  );
  const resolvedVer = regionalPack?.schemaVersion ?? '1.3.0';

  const findings: PrioritizedAuditFinding[] = [
    {
      id: 'F-01',
      title: isTkt048ResolvedInPack
        ? `[RESOLVED in RVMAP1 v${resolvedVer} / TKT-048] Regional 2D multipolygon building outer-way deduplication & courtyard hole preservation`
        : 'Regional 2D duplicates multipolygon building outer ways & obscures courtyard holes',
      severity: isTkt048ResolvedInPack ? 'low' : 'high',
      category: 'builder_defect',
      scopeType: 'systematic',
      pipelineStage: 'RegionalVectorMapBuilder (way_rtree vs relation_rtree)',
      prevalence: {
        count: isTkt048ResolvedInPack
          ? regionalBuildingCompleteness?.reconciliation.duplicateMultipolygonOuterEmissions.count ?? 0
          : bldg
            ? bldg.duplicateTaggedBuildingMultipolygonOuters.count +
              bldg.outerOnlyTaggedBuildingMultipolygons.count
            : null,
        denominator: isTkt048ResolvedInPack
          ? regionalPack?.buildingsEmpirical.totalBuildingFeatures ?? logicalBldgs
          : logicalBldgs,
        basis: isTkt048ResolvedInPack ? 'empirical_subregion_pack' : srcBasis,
        summary: isTkt048ResolvedInPack
          ? `RESOLVED in RVMAP1 v${resolvedVer}: 0 duplicate multipolygon outer emissions across ${(regionalPack?.buildingsEmpirical.totalBuildingFeatures ?? 0).toLocaleString('en-US')} audited buildings (${(regionalPack?.buildingsEmpirical.buildingFeaturesWithHoles ?? 0).toLocaleString('en-US')} buildings with preserved holes)`
          : bldg
            ? `${bldg.duplicateTaggedBuildingMultipolygonOuters.count} duplicate-tagged multipolygon outer ways + ${bldg.outerOnlyTaggedBuildingMultipolygons.count} outer-only-tagged building multipolygons (holes lost)`
            : 'Confirmed in legacy RVMAP1 v1.2.0 builder; real Overijssel counts pending owner run.',
      },
      representativeSamples: isTkt048ResolvedInPack
        ? []
        : [
            ...(bldg?.duplicateTaggedBuildingMultipolygonOuters.samples.slice(0, 3) ?? []),
            ...(bldg?.outerOnlyTaggedBuildingMultipolygons.samples.slice(0, 2) ?? []),
          ],
      evidence: isTkt048ResolvedInPack
        ? `Fixed in TKT-048: RegionalVectorMapBuilder stitches multipolygons by OSM node ID, inherits outer-way building tags when unambiguous, suppresses standalone emission of outer ways governed by building multipolygons, and verified 0 duplicate multipolygon outer emissions and 0 unexplained missing/extra buildings on this v${resolvedVer} pack.`
        : 'Legacy RVMAP1 v1.2.0 emits every closed way carrying building=* without excluding ways owned as outer members by type=multipolygon building relations. When both carry building=*, a solid outer polygon is drawn under/over the holed relation polygon, visually filling courtyard holes and double-counting the building.',
      impact: {
        local3d: 'None (osmtogeojson deduplicates multipolygon member ways).',
        regional2d: isTkt048ResolvedInPack
          ? 'Resolved in audited v1.3.0+ pack (0 duplicates, courtyard holes preserved).'
          : 'Courtyard holes filled in visually; duplicate building features in RVMAP1.',
        semantic: isTkt048ResolvedInPack
          ? 'None.'
          : 'Double-counted buildings or lost interior courtyards if RVMAP1 were misused semantically.',
        navigation: isTkt048ResolvedInPack
          ? 'None.'
          : 'Corrupts courtyard passability if derived from Regional 2D geometry.',
      },
      recommendedSuccessorScope: isTkt048ResolvedInPack
        ? 'Closed in TKT-048 (owner-accepted); regression-tested.'
        : 'Regional 2D building multipolygon deduplication & outer-tag inheritance fix in RegionalVectorMapBuilder (TKT-048).',
      remainingUncertainty: isTkt048ResolvedInPack
        ? 'Verified empirically on the audited sub-region pack; full-Overijssel bake remains future scope.'
        : 'Exact Overijssel count and visual impact on Twente complexes require owner execution on overijssel-261114-8ae28196.sqlite.',
    },
    {
      id: 'F-02',
      title: isTkt048ResolvedInPack
        ? `[RESOLVED in RVMAP1 v${resolvedVer} / TKT-048] Multi-tag way classification preserves physical building footprints alongside highway/barrier tags`
        : 'Regional 2D swallows building footprints also tagged with highway=* (and barrier+* architectural structures)',
      severity: isTkt048ResolvedInPack ? 'low' : 'high',
      category: 'builder_defect',
      scopeType: 'feature_specific',
      pipelineStage: 'RegionalVectorMapBuilder way classification loop',
      prevalence: {
        count: isTkt048ResolvedInPack
          ? regionalBuildingCompleteness?.reconciliation.unexplainedMissingBuildings.count ?? 0
          : bldg
            ? bldg.highwayPlusBuildingOverlapWays.count +
              bldg.barrierPlusArchitecturalOverlapWays.count
            : null,
        denominator: isTkt048ResolvedInPack
          ? regionalPack?.buildingsEmpirical.totalBuildingFeatures ?? logicalBldgs
          : logicalBldgs,
        basis: isTkt048ResolvedInPack ? 'empirical_subregion_pack' : srcBasis,
        summary: isTkt048ResolvedInPack
          ? `RESOLVED in RVMAP1 v${resolvedVer}: 0 unexplained missing multi-tag building footprints in audited pack`
          : bldg
            ? `${bldg.highwayPlusBuildingOverlapWays.count} highway+building ways + ${bldg.barrierPlusArchitecturalOverlapWays.count} barrier+architectural ways`
            : 'Confirmed in legacy RVMAP1 v1.2.0 way loop; real Overijssel counts pending owner run.',
      },
      representativeSamples: isTkt048ResolvedInPack
        ? []
        : [
            ...(bldg?.highwayPlusBuildingOverlapWays.samples.slice(0, 3) ?? []),
            ...(bldg?.barrierPlusArchitecturalOverlapWays.samples.slice(0, 2) ?? []),
          ],
      evidence: isTkt048ResolvedInPack
        ? `Fixed in TKT-048: RegionalVectorMapBuilder evaluates physical building classification independently of highway/railway/barrier branches and respects area=no semantics. Source-to-output reconciliation confirmed 0 unexplained missing buildings on this v${resolvedVer} pack.`
        : 'Legacy RVMAP1 v1.2.0 handles `if (tags.highway)` and `if (tags.barrier ...)` BEFORE calling `classifyPhysicalBuilding(tags)`, silently discarding closed multi-tag footprints.',
      impact: {
        local3d: 'None (FeatureCatalogue checks building BEFORE highway).',
        regional2d: isTkt048ResolvedInPack
          ? 'Resolved in audited v1.3.0+ pack.'
          : 'Affected covered canopies, skybridges, transit shelters, and pedestrian-hall buildings are completely missing.',
        semantic: isTkt048ResolvedInPack ? 'None.' : 'Missing physical structures in regional view.',
        navigation: 'None (non-authoritative layer).',
      },
      recommendedSuccessorScope: isTkt048ResolvedInPack
        ? 'Closed in TKT-048 (owner-accepted); regression-tested.'
        : 'Decouple multi-tag way classification in RegionalVectorMapBuilder (TKT-048).',
      remainingUncertainty: isTkt048ResolvedInPack
        ? 'None on audited pack; full-Overijssel bake remains future scope.'
        : 'Exact real Overijssel prevalence pending owner audit run.',
    },
    {
      id: 'F-03',
      title: isTkt048ResolvedInPack
        ? `[RESOLVED in RVMAP1 v${resolvedVer} / TKT-048] Extent-aware 4,096 m chunk bounds eliminate boundary-straddling pop-in`
        : 'Regional 2D 4,096 m chunk assignment uses centroid-only without overlap, causing boundary-straddling buildings to pop in/out',
      severity: isTkt048ResolvedInPack ? 'low' : 'high',
      category: 'runtime_defect',
      scopeType: 'systematic',
      pipelineStage: 'RegionalVectorMapSqliteStore partitioning & RegionalLayerLifecycle viewport range',
      prevalence: {
        count: isTkt048ResolvedInPack
          ? regionalPack?.buildingsEmpirical.chunkExtentViolations.count ?? 0
          : regionalPack?.buildingsEmpirical.buildingsDetailStraddlingChunkBounds.count ??
            bldg?.buildingsStraddling4096mChunkBoundary.count ??
            null,
        denominator: regionalPack?.buildingsEmpirical.buildingsDetailCount ?? logicalBldgs,
        basis: regionalPack ? 'empirical_subregion_pack' : srcBasis,
        summary: isTkt048ResolvedInPack
          ? `RESOLVED in RVMAP1 v${resolvedVer}: extentAwareChunks=true with 0 stored chunk extent violations across ${(regionalPack?.buildingsEmpirical.buildingsDetailStraddlingChunkBounds.count ?? 0).toLocaleString('en-US')} nominal-boundary-straddling detail buildings`
          : regionalPack
            ? `${regionalPack.buildingsEmpirical.buildingsDetailStraddlingChunkBounds.count} baked buildings_detail footprints extend outside their assigned 4,096 m chunk bounds`
            : bldg
              ? `${bldg.buildingsStraddling4096mChunkBoundary.count} indexed building ways straddle a 4,096 m chunk border`
              : 'Confirmed in legacy RVMAP1 v1.2.0 chunk partitioning.',
      },
      representativeSamples: isTkt048ResolvedInPack
        ? []
        : regionalPack?.buildingsEmpirical.buildingsDetailStraddlingChunkBounds.samples ??
          bldg?.buildingsStraddling4096mChunkBoundary.samples ??
          [],
      evidence: isTkt048ResolvedInPack
        ? `Fixed in TKT-048: RVMAP1 v${resolvedVer} stores conservative actual UTM geometry bounds per chunk (8-tuple chunk index) and RegionalLayerLifecycle queries every chunk whose geometry extent intersects the viewport without duplicating geometry. Audited pack verified 0 chunk extent violations.`
        : 'Legacy RVMAP1 v1.2.0 assigns each buildings_detail feature to one chunk using only feat.anchorUtm while querying nominal chunk bounds with zero overlap, causing boundary-straddling buildings to pop in/out near viewport edges.',
      impact: {
        local3d: 'None (Local 3D uses 128 m collar + tile-local clipping).',
        regional2d: isTkt048ResolvedInPack
          ? 'Resolved in audited v1.3.0+ pack (0 chunk extent violations).'
          : 'Buildings along 4,096 m chunk lines appear clipped/missing near screen edges until the centroid crosses into the viewport.',
        semantic: 'None.',
        navigation: 'None.',
      },
      recommendedSuccessorScope: isTkt048ResolvedInPack
        ? 'Closed in TKT-048 (owner-accepted); reused for transport_local and transport_paths in TKT-049.'
        : 'Store conservative actual chunk geometry extents in RVMAP1 and query extent-aware chunk bounds (TKT-048).',
      remainingUncertainty: isTkt048ResolvedInPack
        ? 'None for buildings_detail on audited pack.'
        : 'Visual prominence across urban Twente 4,096 m borders pending owner inspection.',
    },
    {
      id: 'F-04',
      title: isTkt048ResolvedInPack
        ? `[RESOLVED in RVMAP1 v${resolvedVer} / TKT-048] Net-area tolerance selection, node-ID ring stitching, and topology-safe building simplification`
        : 'Regional 2D simplification & hole handling lack post-DP topology validation and mix major/detail tolerances on courtyard buildings',
      severity: isTkt048ResolvedInPack ? 'low' : 'medium',
      category: 'builder_defect',
      scopeType: 'systematic',
      pipelineStage: 'RegionalVectorMapBuilder geometry simplification',
      prevalence: {
        count: isTkt048ResolvedInPack
          ? regionalPack?.omittedCounts.buildingTopologyRejected ?? 0
          : regionalPack?.buildingsEmpirical.buildingFeaturesWithHoles ??
            bldg?.physicalBuildingMultipolygonRelations ??
            null,
        denominator: regionalPack?.buildingsEmpirical.totalBuildingFeatures ?? logicalBldgs,
        basis: regionalPack ? 'empirical_subregion_pack' : srcBasis,
        summary: isTkt048ResolvedInPack
          ? `RESOLVED in RVMAP1 v${resolvedVer}: ${regionalPack?.omittedCounts.buildingTopologyRejected ?? 0} topology rejections, ${regionalPack?.omittedCounts.buildingSimplificationFallbacks ?? 0} safe simplification fallbacks across ${(regionalPack?.buildingsEmpirical.totalBuildingFeatures ?? 0).toLocaleString('en-US')} buildings`
          : regionalPack
            ? `${regionalPack.buildingsEmpirical.buildingFeaturesWithHoles} baked buildings with ${regionalPack.buildingsEmpirical.totalBuildingHoles} holes; ${regionalPack.omittedCounts.smallHolesOmitted} small holes + ${regionalPack.omittedCounts.incompleteRelationPartsOmitted} incomplete parts omitted`
            : 'Confirmed in legacy RVMAP1 v1.2.0 builder.',
      },
      representativeSamples: [],
      evidence: isTkt048ResolvedInPack
        ? `Fixed in TKT-048: RegionalVectorMapBuilder stitches member ways by OSM node ID, computes net area (outer minus holes) before tier/tolerance selection, validates outer/hole non-self-intersection and enclosure after Douglas-Peucker simplification with progressive tolerance fallback (${regionalPack?.omittedCounts.buildingSimplificationFallbacks ?? 0} fallbacks, ${regionalPack?.omittedCounts.buildingTopologyRejected ?? 0} rejections).`
        : 'Legacy RVMAP1 v1.2.0 simplified outer rings and inner holes independently without post-DP self-intersection/containment checks and matched open rings by UTM floats rather than OSM node IDs.',
      impact: {
        local3d: 'None.',
        regional2d: isTkt048ResolvedInPack
          ? 'Resolved in audited v1.3.0+ pack.'
          : 'Distorted/self-intersecting simplified courtyard polygons and dropped holes on concave/complex footprints.',
        semantic: 'None (display geometry only).',
        navigation: 'None.',
      },
      recommendedSuccessorScope: isTkt048ResolvedInPack
        ? 'Closed in TKT-048 (owner-accepted); regression-tested.'
        : 'Node-ID-based ring stitching, net-area tolerance selection, and post-simplification containment/self-intersection guard (TKT-048).',
      remainingUncertainty: isTkt048ResolvedInPack
        ? 'None on audited pack.'
        : 'Specific distorted footprints in Twente should be visually sampled by owner using high-hole-count relation IDs.',
    },
    {
      id: 'F-05',
      title: 'Regional 2D zoom-dependent visibility (buildings_major <=14 m/px, buildings_detail <=6 m/px) hides residential buildings at mid-zoom',
      severity: 'low',
      category: 'deliberate_policy',
      scopeType: 'systematic',
      pipelineStage: 'RegionalVectorMapContract layer resolution thresholds',
      prevalence: {
        count: regionalPack?.buildingsEmpirical.buildingsDetailCount ?? null,
        denominator: regionalPack?.buildingsEmpirical.totalBuildingFeatures ?? null,
        basis: regionalPack ? 'empirical_subregion_pack' : 'implementation_and_tests',
        summary: regionalPack
          ? `${regionalPack.buildingsEmpirical.buildingsDetailCount} / ${regionalPack.buildingsEmpirical.totalBuildingFeatures} buildings (< 400 m²) appear only at <= 6 m/px`
          : 'Deliberate RVMAP1 v1.2.0 scale policy: buildings_major (>=400 m²) <=14 m/px; buildings_detail (<400 m²) <=6 m/px.',
      },
      representativeSamples: [],
      evidence:
        'Documented in ADR-0019 and tkt043-regional-vector-map.md as deliberate visual-significance and memory-bounded chunk streaming policy — NOT a data-loss defect, though easily perceived as "missing buildings" between 14 m/px and 6 m/px.',
      impact: {
        local3d: 'None.',
        regional2d: 'Houses/sheds (<400 m²) are invisible between 14 m/px and 6 m/px.',
        semantic: 'None.',
        navigation: 'None.',
      },
      recommendedSuccessorScope:
        'Keep as documented scale policy unless owner requests adjusting buildings_detail maxResolutionMetersPerPx or adding a UI scale hint.',
      remainingUncertainty: 'Owner preference on whether 6 m/px threshold matches regional inspection expectations.',
    },
    {
      id: 'F-06',
      title: 'Building parts and relations require Local 3D candidate verification',
      severity: 'medium',
      category: 'pipeline_gap',
      scopeType: 'feature_specific',
      pipelineStage: 'osmtogeojson + FeatureCatalogue + RegionalVectorMapBuilder',
      prevalence: {
        count: bldg
          ? bldg.standaloneBuildingParts.count + bldg.typeBuildingRelations.count
          : null,
        denominator: logicalBldgs,
        basis: srcBasis,
        summary: bldg
          ? `${bldg.standaloneBuildingParts.count} standalone building:part ways + ${bldg.typeBuildingRelations.count} type=building relations`
          : 'Confirmed in FeatureCatalogue.ts and RegionalVectorMapBuilder.ts; real Overijssel count pending owner run.',
      },
      representativeSamples: [
        ...(bldg?.standaloneBuildingParts.samples.slice(0, 3) ?? []),
        ...(bldg?.typeBuildingRelations.samples.slice(0, 2) ?? []),
      ],
      evidence:
        'TKT-051 preserves roles through conversion. Regional coverage is outline-based.',
      impact: {
        local3d: 'Incomplete or ambiguous groups need review.',
        regional2d: 'Missing parts where no enclosing building=* outline exists.',
        semantic: 'Loses 3D vertical volume breakdown and overhang clearances.',
        navigation: 'Low unless parts define covered passage clearances.',
      },
      recommendedSuccessorScope:
        'Check candidate orphan counts and parent suppression.',
      remainingUncertainty: 'How many Overijssel building:part ways lack a parent building=* outline.',
    },
    {
      id: 'F-07',
      title: 'Historical Local 3D packs may contain non-physical buildings',
      severity: 'medium',
      category: 'builder_defect',
      scopeType: 'feature_specific',
      pipelineStage: 'FeatureCatalogue.ts line 340',
      prevalence: {
        count: bldg
          ? bldg.nonPhysicalBuildingWays.count + bldg.nonPhysicalBuildingRelations.count
          : null,
        denominator: logicalBldgs,
        basis: srcBasis,
        summary: bldg
          ? `${bldg.nonPhysicalBuildingWays.count} ways + ${bldg.nonPhysicalBuildingRelations.count} relations with demolished/razed/proposed/planned building tags`
          : 'Confirmed in FeatureCatalogue.ts line 340 vs RegionalVectorMapBuilder.ts line 313.',
      },
      representativeSamples: [
        ...(bldg?.nonPhysicalBuildingWays.samples.slice(0, 3) ?? []),
        ...(bldg?.nonPhysicalBuildingRelations.samples.slice(0, 2) ?? []),
      ],
      evidence:
        'TKT-051 filters absent buildings before volume preparation. Legacy assets predate this change.',
      impact: {
        local3d: 'Ghost/demolished buildings extruded as solid obstacles.',
        regional2d: 'Correctly excluded.',
        semantic: 'False physical obstacles if reusing FeatureCatalogue.',
        navigation: 'Blocks walkable space on demolished/proposed lots.',
      },
      recommendedSuccessorScope:
        'Verify lifecycle exclusions on new candidate assets.',
      remainingUncertainty: 'Prevalence of building=ruins/construction policy preference.',
    },
    {
      id: 'F-08',
      title: 'Critical semantic & navigation features (entrances, point barriers/gates, turn restrictions, access tags) are discarded by rendering pipelines',
      severity: 'high',
      category: 'pipeline_gap',
      scopeType: 'systematic',
      pipelineStage: 'OverijsselOsmStore.queryBBox() -> osmtogeojson -> FeatureCatalogue',
      prevalence: {
        count: sem
          ? sem.entranceNodes +
            sem.barrierNodes +
            sem.turnRestrictionRelations +
            sem.accessTaggedElements
          : null,
        denominator: idx ? idx.tableRowCounts.nodes + idx.tableRowCounts.ways + idx.tableRowCounts.relations : null,
        basis: srcBasis,
        summary: sem
          ? `${sem.entranceNodes} entrances, ${sem.barrierNodes} point barriers/gates, ${sem.turnRestrictionRelations} turn-restriction relations, ${sem.accessTaggedElements} access-tagged elements`
          : 'Confirmed across OverijsselOsmStore.ts, osmtogeojson, LocalGeoJsonProvider.ts, and FeatureCatalogue.ts.',
      },
      representativeSamples: [],
      evidence:
        'Although the canonical SQLite spatial index preserves all tags, nodes, and relations verbatim, `osmtogeojson` drops all `type=restriction` relations, `LocalGeoJsonProvider` only captures 5 rail/crossing point kinds, and `FeatureCatalogue` discards `entrance=*`, `door=*`, all point `barrier=*` nodes (gates/bollards/stiles), polygonal barriers, standalone `addr:housenumber` nodes, and does not normalize `access`/`foot`/`bicycle`/`motor_vehicle`/`maxspeed`/`sidewalk`.',
      impact: {
        local3d: 'Low visual impact for turn restrictions/access; missing gates/bollards/polygonal hedges visually.',
        regional2d: 'Intentionally excluded at regional scale.',
        semantic: 'Major gap — rendering GeoJSON path cannot serve as the World Builder semantic source.',
        navigation: 'Blocking gap for accurate pedestrian/vehicle routing and building-entry graphs.',
      },
      recommendedSuccessorScope:
        'Design direct SQLite-to-Semantic World Builder extraction pipeline bypassing osmtogeojson and renderer-only FeatureCatalogue filtering.',
      remainingUncertainty: 'Exact Overijssel density of entrances, bollards, gates, and turn restrictions pending owner audit run.',
    },
    {
      id: 'F-09',
      title: 'FeatureCatalogue diagnostic blind spot collapses uncatalogued tagged OSM features into "untagged"',
      severity: 'medium',
      category: 'pipeline_gap',
      scopeType: 'systematic',
      pipelineStage: 'FeatureCatalogue.ts lines 1800–1829 (candidateKeys fallback)',
      prevalence: {
        count: idx?.local3dCatalogueSimulation.unsupportedCollapsedAsUntaggedCount ?? null,
        denominator: idx?.local3dCatalogueSimulation.unsupportedTotal ?? null,
        basis: srcBasis,
        summary: idx
          ? `${idx.local3dCatalogueSimulation.unsupportedCollapsedAsUntaggedCount} / ${idx.local3dCatalogueSimulation.unsupportedTotal} unsupported elements collapsed as primaryTag="untagged"`
          : 'Confirmed in FeatureCatalogue.ts lines 1800–1829.',
      },
      representativeSamples: [],
      evidence:
        'Unsupported features whose primary key is not in the 19-entry hardcoded `candidateKeys` array (e.g., `entrance`, `public_transport`, `addr:housenumber`, `route`, `restriction`, `sport`, `craft`, `healthcare`, `telecom`, `pipeline`, `traffic_sign`) are reported as `primaryTag: "untagged"` in `MapFeatureDiagnostics.skippedUnsupported`.',
      impact: {
        local3d: 'Masks genuine unsupported feature categories in live/baked diagnostics.',
        regional2d: 'None.',
        semantic: 'Distorts coverage tracking if relying on FeatureCatalogue diagnostics alone.',
        navigation: 'Hides dropped entrances/restrictions in old diagnostic summaries.',
      },
      recommendedSuccessorScope:
        'Replace fixed candidateKeys fallback with dynamic first-non-metadata-tag reporting or rely on GeographicCoverageAudit for inventory.',
      remainingUncertainty: 'None — deterministically reproduced in unit tests.',
    },
    {
      id: 'F-10',
      title: 'Source/index spatial gaps: ways with missing node refs, unindexed relations, and PBF metadata omission',
      severity: 'medium',
      category: 'source_data_deficiency',
      scopeType: 'systematic',
      pipelineStage: 'OsmPbfReader -> OverijsselIndexBuilder -> RegionalVectorMapBuilder',
      prevalence: {
        count: idx
          ? idx.unindexedElements.waysMissingFromRtree.count +
            idx.unindexedElements.relationsMissingFromRtree.count +
            idx.unindexedElements.waysWithMissingNodeRefs.count
          : null,
        denominator: idx ? idx.tableRowCounts.ways + idx.tableRowCounts.relations : null,
        basis: srcBasis,
        summary: idx
          ? `${idx.unindexedElements.waysMissingFromRtree.count} unindexed ways, ${idx.unindexedElements.relationsMissingFromRtree.count} unindexed relations, ${idx.unindexedElements.waysWithMissingNodeRefs.count} ways with missing node refs`
          : 'Confirmed in OverijsselIndexBuilder.ts & RegionalVectorMapBuilder.resolveRefsToUtm().',
      },
      representativeSamples: [
        ...(idx?.unindexedElements.waysMissingFromRtree.samples.slice(0, 2) ?? []),
        ...(idx?.unindexedElements.relationsMissingFromRtree.samples.slice(0, 2) ?? []),
        ...(idx?.unindexedElements.waysWithMissingNodeRefs.samples.slice(0, 2) ?? []),
      ],
      evidence:
        'Extract boundary cuts can leave ways referencing nodes outside the Overijssel PBF extract or relations referencing missing members. OverijsselIndexBuilder omits 0-node ways and unresolved relations from R*Tree tables, while `RegionalVectorMapBuilder.resolveRefsToUtm()` drops an entire way if even a single node ref is missing. `OsmPbfReader` also omits OSM version/changeset/timestamp metadata. ' +
        (pbfVsIdx.discrepancies.length > 0
          ? `Observed PBF-vs-SQLite discrepancies: ${pbfVsIdx.discrepancies.join('; ')}`
          : ''),
      impact: {
        local3d: 'Partial/clipped border elements near Overijssel provincial boundary.',
        regional2d: 'Whole border-crossing ways/buildings dropped if 1 node ref is missing.',
        semantic: 'Incomplete cross-border relations along Gelderland/Drenthe/DE borders.',
        navigation: 'Expected extract boundary edge; must be explicitly flagged rather than silently dropped.',
      },
      recommendedSuccessorScope:
        'Report extract-border incomplete elements explicitly in World Builder preparation; consider partial-ref recovery only where topologically valid.',
      remainingUncertainty: 'Exact provincial-border count pending owner run on canonical Overijssel PBF + SQLite.',
    },
    {
      id: 'F-11',
      title: 'Cross-shard seams (TKT-032), sub-region Twente coverage vs full Overijssel, and clipping boundaries remain open',
      severity: 'high',
      category: 'topology_boundary_limitation',
      scopeType: 'systematic',
      pipelineStage: 'OfflineHengeloTileBaker (4×4 shards) & RegionalVectorMapBuilder (region preset)',
      prevalence: {
        count: null,
        denominator: null,
        basis: 'unverified',
        summary:
          '218 shard interfaces / 99 junctions in twente-full-1024m remain open (TKT-032/TKT-034); existing Twente packs do not cover western/northern Overijssel (Zwolle, Deventer, Kampen, Hardenberg, Steenwijkerland).',
      },
      representativeSamples: [],
      evidence:
        'Manifest/SHA integrity (120/120 shards, 1,920/1,920 tiles) does not prove geometric or semantic cross-shard parity for long bridges, tunnels, railways, sleeper phases, or large multipolygon water/landuse relations (`TKT-032` blocked, `scripts/audit-regional-seams.ts`). Existing Twente mosaics and `twente-full-v12.rvmap.sqlite` cover only the 49.152 × 40.960 km Twente footprint, not all of Overijssel.',
      impact: {
        local3d: 'Potential geometry/elevation/sleeper-phase seams at 4,096 m shard borders; no baked tiles outside Twente.',
        regional2d: 'No baked RVMAP1 pack outside Twente yet.',
        semantic: 'Future semantic world representation must NOT partition topology along visual render shard seams.',
        navigation: 'Routing graph must be continuous across shard boundaries.',
      },
      recommendedSuccessorScope:
        'Complete TKT-032 seam audit across Twente before scaling bakes; keep semantic/navigation data continuous across Overijssel.',
      remainingUncertainty: 'Broader Twente seam audit results and full-Overijssel bake sizing remain unmeasured.',
    },
  ];

  return findings;
}

// ============================================================================
// Main Orchestrator
// ============================================================================

export async function runGeographicCoverageAudit(
  options: GeographicCoverageAuditOptions = {}
): Promise<GeographicCoverageAuditReport> {
  const onProgress = options.onProgress ?? (() => {});
  const maxRepresentativeIds = options.maxRepresentativeIds ?? 5;
  const topTagKeysLimit = options.topTagKeysLimit ?? 80;
  const topTagValuesLimit = options.topTagValuesLimit ?? 120;
  const topCombinationsLimit = options.topCombinationsLimit ?? 100;
  const localMosaicMaxSampleTiles = options.localMosaicMaxSampleTiles ?? 32;
  const generatedAtIso = options.generatedAtIso ?? new Date().toISOString();

  const unavailableAsset = (
    role: InputAssetReport['role'],
    requestedPath: string | null | undefined,
    note: string
  ): InputAssetReport => ({
    role,
    requestedPath: requestedPath ?? null,
    resolvedPath: requestedPath ? path.resolve(requestedPath) : null,
    status: 'unavailable',
    fileSizeBytes: null,
    snapshotId: null,
    sourceSha256: null,
    matchesCanonicalSnapshot: null,
    coverageScope: 'unknown',
    notes: [note],
  });

  // 1. PBF Source Audit
  const pbfResult = options.pbfPath
    ? await auditPbfSource(options.pbfPath, {
        maxRepresentativeIds,
        topTagKeysLimit,
        topTagValuesLimit,
        topCombinationsLimit,
        onProgress,
      })
    : {
        asset: unavailableAsset('pbf_source', null, 'No --pbf path supplied.'),
        inventory: null,
      };

  // 2. SQLite Spatial Index Audit
  const idxResult = options.indexPath
    ? auditSqliteIndex(options.indexPath, {
        maxRepresentativeIds,
        topTagKeysLimit,
        topTagValuesLimit,
        topCombinationsLimit,
        onProgress,
      })
    : {
        asset: unavailableAsset('sqlite_index', null, 'No --index path supplied.'),
        inventory: null,
      };

  // 3. PBF vs SQLite Discrepancies
  const pbfVsIndexDiscrepancies = computePbfVsIndexDiscrepancies(
    pbfResult.inventory,
    idxResult.inventory
  );

  // 4. Optional Baked Local 3D Mosaic Audit
  const localMosaicResult = options.localMosaicPath
    ? auditLocalBakedMosaic(options.localMosaicPath, {
        allowCustomSnapshot: Boolean(options.allowCustomSnapshot),
        indexPath: options.indexPath,
        maxSampleTiles: localMosaicMaxSampleTiles,
        onProgress,
      })
    : {
        asset: unavailableAsset('local_3d_mosaic', null, 'No --local-mosaic path supplied.'),
        audit: null,
      };

  // 5. Optional Baked Regional 2D Pack Audit
  const regionalMapResult = options.regionalMapPath
    ? auditRegionalVectorMapPack(options.regionalMapPath, {
        maxRepresentativeIds,
        onProgress,
      })
    : {
        asset: unavailableAsset('regional_2d_pack', null, 'No --regional-map path supplied.'),
        audit: null,
      };

  // 5b. Source-to-output Regional 2D building identity completeness reconciliation (TKT-048)
  const regionalBuildingCompleteness =
    idxResult.asset.status === 'available' &&
    regionalMapResult.asset.status === 'available' &&
    options.indexPath &&
    options.regionalMapPath
      ? auditRegionalBuildingCompleteness(options.indexPath, options.regionalMapPath, {
          maxRepresentativeIds,
          onProgress,
        })
      : null;

  // 5c. Source-to-output Regional 2D road & path completeness reconciliation (TKT-049)
  const regionalTransportCompleteness =
    idxResult.asset.status === 'available' &&
    regionalMapResult.asset.status === 'available' &&
    options.indexPath &&
    options.regionalMapPath
      ? auditRegionalTransportCompleteness(options.indexPath, options.regionalMapPath, {
          maxRepresentativeIds,
          onProgress,
        })
      : null;

  // 5d. Source-to-output Regional 2D land & water coverage reconciliation (TKT-050)
  const regionalLandWaterCompleteness =
    idxResult.asset.status === 'available' &&
    regionalMapResult.asset.status === 'available' &&
    options.indexPath &&
    options.regionalMapPath
      ? auditRegionalLandWaterCompleteness(options.indexPath, options.regionalMapPath, {
          maxRepresentativeIds,
          onProgress,
        })
      : null;

  const hasFullOverijsselPbf =
    pbfResult.asset.status === 'available' && pbfResult.asset.matchesCanonicalSnapshot === true;
  const hasFullOverijsselIndex =
    idxResult.asset.status === 'available' && idxResult.asset.matchesCanonicalSnapshot === true;
  const hasFullCanonicalSource = hasFullOverijsselPbf || hasFullOverijsselIndex;

  const unverifiedAreas: string[] = [];
  if (!hasFullOverijsselPbf) {
    unverifiedAreas.push(
      'Canonical full-Overijssel PBF source inventory (overijssel-261114.osm.pbf not audited in this run).'
    );
  }
  if (!hasFullOverijsselIndex) {
    unverifiedAreas.push(
      'Canonical full-Overijssel SQLite spatial index audit (overijssel-261114-8ae28196.sqlite not audited in this run).'
    );
  }
  if (localMosaicResult.asset.status !== 'available') {
    unverifiedAreas.push(
      'Empirical baked Local 3D OSMTILE1 mosaic inspection (no mosaic.json available in this run).'
    );
  }
  if (regionalMapResult.asset.status !== 'available') {
    unverifiedAreas.push(
      'Empirical baked Regional 2D RVMAP1 pack inspection (no *.rvmap.sqlite available in this run).'
    );
  }
  unverifiedAreas.push(
    'Empirical full-Overijssel rendering coverage (existing Twente packs cover Twente only; full Overijssel has not been baked).'
  );
  unverifiedAreas.push(
    'Owner visual verification of representative land/water/road/seam locations on real hardware.'
  );

  const coverageMatrix = buildCoverageMatrix({
    pbf: pbfResult.inventory,
    idx: idxResult.inventory,
    localMosaic: localMosaicResult.audit,
    regionalPack: regionalMapResult.audit,
    regionalBuildingCompleteness,
    regionalTransportCompleteness,
    regionalLandWaterCompleteness,
    hasFullCanonicalSource,
  });

  const semanticNavigationAssessment = buildSemanticNavigationAssessment(
    idxResult.inventory,
    regionalMapResult.audit
  );

  const findingsRegister = buildFindingsRegister({
    pbf: pbfResult.inventory,
    idx: idxResult.inventory,
    pbfVsIdx: pbfVsIndexDiscrepancies,
    localMosaic: localMosaicResult.audit,
    regionalPack: regionalMapResult.audit,
    regionalBuildingCompleteness,
    regionalTransportCompleteness,
    hasFullCanonicalSource,
  });

  return {
    schemaVersion: GEOGRAPHIC_AUDIT_SCHEMA_VERSION,
    ticketId: 'TKT-047',
    generatedAtIso,
    canonicalTarget: {
      snapshotId: OVERIJSSEL_SNAPSHOT_ID,
      expectedPbfSha256: OVERIJSSEL_PBF_EXPECTED_SHA256,
      expectedPbfBytes: OVERIJSSEL_PBF_EXPECTED_BYTES,
    },
    inputs: {
      pbfSource: pbfResult.asset,
      sqliteIndex: idxResult.asset,
      local3dMosaic: localMosaicResult.asset,
      regional2dPack: regionalMapResult.asset,
    },
    evidenceSummary: {
      hasFullOverijsselPbf,
      hasFullOverijsselIndex,
      hasBakedLocal3dMosaic: localMosaicResult.asset.status === 'available',
      hasBakedRegional2dPack: regionalMapResult.asset.status === 'available',
      empiricalFullOverijsselRenderingVerified: false,
      unverifiedAreas,
    },
    pbfInventory: pbfResult.inventory,
    sqliteInventory: idxResult.inventory,
    pbfVsIndexDiscrepancies,
    bakedLocalMosaic: localMosaicResult.audit,
    bakedRegionalMap: regionalMapResult.audit,
    regionalBuildingCompleteness,
    regionalTransportCompleteness,
    regionalLandWaterCompleteness,
    coverageMatrix,
    semanticNavigationAssessment,
    findingsRegister,
  };
}

// ============================================================================
// Deterministic Markdown Report Formatter
// ============================================================================

function fmtNum(val: number | null | undefined): string {
  if (val === null || val === undefined) return 'unmeasured';
  return val.toLocaleString('en-US');
}

export function formatGeographicCoverageAuditMarkdown(
  report: GeographicCoverageAuditReport
): string {
  const lines: string[] = [];
  lines.push('# Geographic Coverage and Correctness Audit Report (`TKT-047`)');
  lines.push('');
  lines.push(`- **Schema version:** \`${report.schemaVersion}\``);
  lines.push(`- **Generated at:** \`${report.generatedAtIso}\``);
  lines.push(`- **Canonical target snapshot:** \`${report.canonicalTarget.snapshotId}\``);
  lines.push(
    `- **Empirical full-Overijssel rendering verified:** \`${report.evidenceSummary.empiricalFullOverijsselRenderingVerified}\``
  );
  lines.push('');

  lines.push('## 1. Audited Inputs and Availability');
  lines.push('');
  lines.push('| Input role | Status | Snapshot ID | Canonical match | Coverage scope | Notes |');
  lines.push('| --- | --- | --- | --- | --- | --- |');
  for (const asset of [
    report.inputs.pbfSource,
    report.inputs.sqliteIndex,
    report.inputs.local3dMosaic,
    report.inputs.regional2dPack,
  ]) {
    lines.push(
      `| \`${asset.role}\` | **${asset.status}** | ${asset.snapshotId ? `\`${asset.snapshotId}\`` : '—'} | ${asset.matchesCanonicalSnapshot === null ? '—' : String(asset.matchesCanonicalSnapshot)} | \`${asset.coverageScope}\` | ${asset.notes.join(' ')} |`
    );
  }
  lines.push('');

  if (report.evidenceSummary.unverifiedAreas.length > 0) {
    lines.push('### Explicitly Unverified Areas');
    lines.push('');
    for (const u of report.evidenceSummary.unverifiedAreas) {
      lines.push(`- ${u}`);
    }
    lines.push('');
  }

  if (report.pbfInventory) {
    const p = report.pbfInventory;
    lines.push('## 2. Canonical / Source PBF Inventory');
    lines.push('');
    lines.push(
      `- **File:** ${fmtNum(p.fileSizeBytes)} bytes · SHA-256 \`${p.sha256}\` · MD5 \`${p.md5}\``
    );
    lines.push(
      `- **Raw elements:** ${fmtNum(p.rawElementCounts.nodesTotal)} nodes (${fmtNum(p.rawElementCounts.taggedNodes)} tagged, ${fmtNum(p.rawElementCounts.untaggedNodes)} untagged) · ${fmtNum(p.rawElementCounts.waysTotal)} ways (${fmtNum(p.rawElementCounts.closedWays)} closed, ${fmtNum(p.rawElementCounts.openWays)} open, ${fmtNum(p.rawElementCounts.degenerateWays)} degenerate) · ${fmtNum(p.rawElementCounts.relationsTotal)} relations (${fmtNum(p.rawElementCounts.taggedRelations)} tagged)`
    );
    lines.push(
      `- **Geographic extent:** ${
        p.geographicDistribution.bounds
          ? `lon [${p.geographicDistribution.bounds.minLon.toFixed(4)}, ${p.geographicDistribution.bounds.maxLon.toFixed(4)}], lat [${p.geographicDistribution.bounds.minLat.toFixed(4)}, ${p.geographicDistribution.bounds.maxLat.toFixed(4)}]`
          : 'none'
      } · tagged nodes inside Overijssel: ${fmtNum(p.geographicDistribution.taggedNodesInsideOverijssel)}, outside: ${fmtNum(p.geographicDistribution.taggedNodesOutsideOverijssel)}`
    );
    lines.push(
      `- **Invalid/incomplete elements:** non-finite nodes=${fmtNum(p.invalidElements.nonFiniteNodes.count)}, degenerate ways=${fmtNum(p.invalidElements.degenerateWays.count)}, empty relations=${fmtNum(p.invalidElements.emptyRelations.count)}, multipolygons without outer=${fmtNum(p.invalidElements.multipolygonsWithoutOuter.count)}, self-referential relations=${fmtNum(p.invalidElements.selfReferentialRelations.count)}`
    );
    lines.push('');
  }

  if (report.sqliteInventory) {
    const s = report.sqliteInventory;
    lines.push('## 3. SQLite Spatial Index Inventory & Building Risk Diagnostics');
    lines.push('');
    lines.push(
      `- **Rows:** nodes=${fmtNum(s.tableRowCounts.nodes)}, tagged_node_rtree=${fmtNum(s.tableRowCounts.taggedNodeRtree)}, ways=${fmtNum(s.tableRowCounts.ways)}, way_rtree=${fmtNum(s.tableRowCounts.wayRtree)}, relations=${fmtNum(s.tableRowCounts.relations)}, relation_rtree=${fmtNum(s.tableRowCounts.relationRtree)}`
    );
    lines.push(
      `- **Raw vs. logical buildings:** ${fmtNum(s.regionalBuildingDiagnostics.physicalBuildingClosedWays)} closed building ways + ${fmtNum(s.regionalBuildingDiagnostics.physicalBuildingMultipolygonRelations)} building multipolygon relations → **${fmtNum(s.rawVsLogicalCounts.logicalBuildingsTotalEstimate)} logical physical buildings** (excluding ${fmtNum(s.regionalBuildingDiagnostics.duplicateTaggedBuildingMultipolygonOuters.count)} duplicate-tagged multipolygon outer ways)`
    );
    lines.push(
      `- **Regional 2D building defect candidates:** duplicate-tagged multipolygon outers=${fmtNum(s.regionalBuildingDiagnostics.duplicateTaggedBuildingMultipolygonOuters.count)}, outer-only-tagged multipolygons (holes lost)=${fmtNum(s.regionalBuildingDiagnostics.outerOnlyTaggedBuildingMultipolygons.count)}, highway+building overlaps=${fmtNum(s.regionalBuildingDiagnostics.highwayPlusBuildingOverlapWays.count)}, standalone building:part=${fmtNum(s.regionalBuildingDiagnostics.standaloneBuildingParts.count)}, type=building relations=${fmtNum(s.regionalBuildingDiagnostics.typeBuildingRelations.count)}, non-physical buildings=${fmtNum(s.regionalBuildingDiagnostics.nonPhysicalBuildingWays.count + s.regionalBuildingDiagnostics.nonPhysicalBuildingRelations.count)}, 4,096 m chunk-boundary straddlers=${fmtNum(s.regionalBuildingDiagnostics.buildingsStraddling4096mChunkBoundary.count)}`
    );
    lines.push(
      `- **Local 3D FeatureCatalogue simulation:** unsupported=${fmtNum(s.local3dCatalogueSimulation.unsupportedTotal)} (of which ${fmtNum(s.local3dCatalogueSimulation.unsupportedCollapsedAsUntaggedCount)} were collapsed as \`primaryTag="untagged"\`)`
    );
    lines.push('');
  }

  lines.push('## 4. Source (PBF) vs. Indexed (SQLite) Discrepancies');
  lines.push('');
  if (!report.pbfVsIndexDiscrepancies.compared) {
    lines.push(`- **Not compared:** ${report.pbfVsIndexDiscrepancies.reasonIfNotCompared}`);
  } else if (report.pbfVsIndexDiscrepancies.discrepancies.length === 0) {
    lines.push('- **Element count parity:** Exact match between PBF and SQLite tables (0 missing R*Tree rows).');
  } else {
    for (const d of report.pbfVsIndexDiscrepancies.discrepancies) {
      lines.push(`- ${d}`);
    }
  }
  for (const m of report.pbfVsIndexDiscrepancies.metadataDroppedAtIngestion) {
    lines.push(`- **Ingestion metadata loss:** ${m}`);
  }
  lines.push('');

  if (report.bakedLocalMosaic) {
    const m = report.bakedLocalMosaic;
    lines.push('## 5. Empirical Baked Local 3D Mosaic Summary');
    lines.push('');
    lines.push(
      `- **Region:** \`${m.regionName}\` (${m.gridCols}×${m.gridRows} tiles @ ${m.tileSizeMeters} m, ${m.shardCount} shards, ${fmtNum(m.nonEmptyTiles)} non-empty / ${fmtNum(m.emptyTiles)} empty tiles, ${fmtNum(m.totalFeaturesInManifest)} manifest features)`
    );
    lines.push(
      `- **Sampled decoded tiles:** ${m.sampledTilesDecoded} (${fmtNum(m.sampledFeatureInfosTotal)} featureInfos; with osmTags=${fmtNum(m.sampledFeaturesWithOsmTags)}, placementClassification=${fmtNum(m.sampledFeaturesWithPlacementClassification)})`
    );
    if (m.buildingVolumes) {
      const v = m.buildingVolumes;
      lines.push('', '### Local 3D buildings', '',
        `Decoded ${v.fragments} volume fragments. Source comparison ${v.reconciled ? 'ran for the full mosaic' : 'was unavailable or sampled'}.`,
        '', '| Metric | Count |', '|---|---:|');
      for (const [k,n] of Object.entries({...v.counts,...v.unique})) lines.push(`| ${k} | ${n} |`);
      lines.push("", "#### Requested and emitted roofs by component", "", "| Transition | Components |", "|---|---:|");
      for (const [k,n] of Object.entries(v.roofTransitions)) lines.push(`| ${k} | ${n} |`);
      lines.push("", "Rejected ring identities including partial component rejections = " + v.rejectedRingIdentities + ". See JSON for source checks, group areas, conversion dispositions and inconsistent roof IDs.");
      if (v.elevatedGroupSummary) {
        const es = v.elevatedGroupSummary;
        lines.push(
          '',
          `Elevated/disjoint building-part groups: ${es.totalGroupsWithElevatedOrDisjoint} total (` +
            `disjointElevatedMembers=${es.groupsWithDisjointElevatedMembers}, ` +
            `overlappingElevatedMembers=${es.groupsWithOverlappingElevatedMembers}, ` +
            `completeElevatedOnly=${es.completeGroupsCoveredOnlyByElevatedParts}, ` +
            `externalDisjointSkipped=${es.groupsWithExternalDisjointSkipped}, ` +
            `retainedArea=${es.totalRetainedAreaM2} m²).`,
        );
      }
      lines.push('', 'Query counts include surrounding context. See JSON samples for source IDs and missing tile fragments.', '');
    }
    if (m.landAndWater) {
      const lw = m.landAndWater;
      lines.push(
        '',
        '### Local 3D land, ground cover and water',
        '',
        `Decoded ${fmtNum(lw.generatedGeometryFragments)} geometry-backed land/water tile fragments (${fmtNum(lw.metadataOnlyFeatureInfos)} metadata-only featureInfos without backing triangles). Source comparison ${lw.reconciled ? 'ran for the full mosaic' : 'was unavailable or sampled'}.`,
        '',
        '| Metric | Count |',
        '|---|---:|',
        `| Rendered unique source IDs (total) | ${fmtNum(lw.renderedUniqueSourceIds.total)} |`,
        `| Rendered landuse source IDs | ${fmtNum(lw.renderedUniqueSourceIds.landuse)} |`,
        `| Rendered park / ground-cover source IDs | ${fmtNum(lw.renderedUniqueSourceIds.parks)} |`,
        `| Rendered water body source IDs | ${fmtNum(lw.renderedUniqueSourceIds.waterBodies)} |`,
        `| Rendered linear waterway source IDs | ${fmtNum(lw.renderedUniqueSourceIds.linearWaterways)} |`,
        `| Rendered natural=shrubbery source IDs | ${fmtNum(lw.renderedUniqueSourceIds.shrubbery)} |`,
        `| Rendered explicit surface=* override IDs | ${fmtNum(lw.renderedUniqueSourceIds.explicitSurfaceOverrides)} |`,
        `| Rendered intermittent/seasonal water IDs | ${fmtNum(lw.renderedUniqueSourceIds.intermittentWater)} |`,
        `| Landuse decoded triangles / batches | ${fmtNum(lw.geometryByLayer.landuse.triangles)} / ${fmtNum(lw.geometryByLayer.landuse.staticBatches)} |`,
        `| Parks decoded triangles / batches | ${fmtNum(lw.geometryByLayer.parks.triangles)} / ${fmtNum(lw.geometryByLayer.parks.staticBatches)} |`,
        `| Water decoded triangles / batches | ${fmtNum(lw.geometryByLayer.water.triangles)} / ${fmtNum(lw.geometryByLayer.water.staticBatches)} |`,
        `| Foliage instanced batches / instances | ${fmtNum(lw.geometryByLayer.foliage.instancedBatches)} / ${fmtNum(lw.geometryByLayer.foliage.instances)} |`,
        `| Unique land/water/foliage material slots | ${fmtNum(lw.uniqueMaterialSlotsTotal)} |`
      );
      if (lw.reconciled) {
        const rec = lw.reconciliation;
        lines.push(
          `| Raw source identities (query scope) | ${fmtNum(rec.rawSourceIdentities)} |`,
          `| Logical assembled features | ${fmtNum(rec.logicalAssembledFeatures)} |`,
          `| Eligible physical surfaces | ${fmtNum(rec.eligiblePhysicalSurfaces)} |`,
          `| Intentionally excluded | ${fmtNum(rec.intentionallyExcluded.total)} |`,
          `| Invalid source geometry | ${fmtNum(rec.invalidSourceGeometry.total)} |`,
          `| Superseded by specific surface | ${fmtNum(rec.supersededBySpecificSurface.total)} |`,
          `| Unexplained feature loss | ${fmtNum(rec.unexplainedLoss.total)} |`
        );
      }
      lines.push('');
    }
    if (m.physicalObjects) {
      const po = m.physicalObjects;
      lines.push(
        '',
        '### Local 3D physical objects and access infrastructure',
        '',
        `Decoded ${fmtNum(po.generatedGeometryFragments)} geometry-backed barrier and physical-object tile fragments (${fmtNum(po.metadataOnlyFeatureInfos)} metadata-only featureInfos without backing triangles; ${fmtNum(po.duplicatePointObjectTiles.count)} duplicate cross-tile point nodes). Source comparison ${po.reconciled ? 'ran for the full mosaic (including pre-GeoJSON SQLite check)' : 'was unavailable or sampled'}.`,
        '',
        '| Metric | Count |',
        '|---|---:|',
        `| Rendered unique source IDs (total) | ${fmtNum(po.renderedUniqueSourceIds.total)} |`,
        `| Rendered barriers | ${fmtNum(po.renderedUniqueSourceIds.barriers)} |`,
        `| Rendered access-control point objects | ${fmtNum(po.renderedUniqueSourceIds.accessControl)} |`,
        `| Rendered building entrances & doors | ${fmtNum(po.renderedUniqueSourceIds.buildingEntrances)} |`,
        `| Rendered public transport stops | ${fmtNum(po.renderedUniqueSourceIds.publicTransport)} |`,
        `| Rendered traffic control & crossings | ${fmtNum(po.renderedUniqueSourceIds.trafficControl)} |`,
        `| Rendered street furniture & structures | ${fmtNum(po.renderedUniqueSourceIds.streetFurniture)} |`,
        `| Rendered structural point landmarks | ${fmtNum(po.renderedUniqueSourceIds.structuralLandmarks)} |`,
        `| Barriers decoded triangles / batches | ${fmtNum(po.geometryByGroup.barriers.triangles)} / ${fmtNum(po.geometryByGroup.barriers.staticBatches)} |`,
        `| Physical point objects decoded triangles / batches | ${fmtNum(po.geometryByGroup.physicalPointObjects.triangles)} / ${fmtNum(po.geometryByGroup.physicalPointObjects.staticBatches)} |`,
        `| Structural point landmarks decoded triangles / batches | ${fmtNum(po.geometryByGroup.structuralLandmarks.triangles)} / ${fmtNum(po.geometryByGroup.structuralLandmarks.staticBatches)} |`,
        `| Duplicate cross-tile point nodes | ${fmtNum(po.duplicatePointObjectTiles.count)} |`,
        `| Unique barrier / furniture material slots | ${fmtNum(po.uniqueMaterialSlotsTotal)} |`
      );
      if (po.reconciled) {
        const rec = po.reconciliation;
        lines.push(
          `| Raw candidate identities (pre-GeoJSON SQLite) | ${fmtNum(rec.rawSourceIdentitiesPreGeoJson)} |`,
          `| Dropped before GeoJSON conversion | ${fmtNum(rec.droppedBeforeGeoJson.total)} |`,
          `| Eligible physical objects | ${fmtNum(rec.eligiblePhysicalObjects)} |`,
          `| Intentionally excluded | ${fmtNum(rec.intentionallyExcluded.total)} |`,
          `| Metadata-only (non-obstacle semantic nodes) | ${fmtNum(rec.metadataOnly.total)} |`,
          `| Deduplicated objects | ${fmtNum(rec.deduplicatedObjects.total)} |`,
          `| Invalid source geometry | ${fmtNum(rec.invalidSourceGeometry.total)} |`,
          `| Unexplained feature loss | ${fmtNum(rec.unexplainedLoss.total)} |`
        );
      }
      lines.push('');
    }
    lines.push(`- **Scope caveat:** ${m.coverageNote}`);
    lines.push('');
  }

  if (report.bakedRegionalMap) {
    const r = report.bakedRegionalMap;
    lines.push('## 6. Empirical Baked Regional 2D (`RVMAP1`) Summary');
    lines.push('');
    lines.push(
      `- **Region:** \`${r.regionId}\` (${r.regionName}, schema=\`${r.schemaVersion}\`, extentAwareChunks=\`${r.extentAwareChunks}\`, mode=\`${r.snapshotMode}\`, ${fmtNum(r.totalFeatures)} features, ${fmtNum(r.fileSizeBytes)} bytes)`
    );
    lines.push(
      `- **Buildings:** major=${fmtNum(r.buildingsEmpirical.buildingsMajorCount)}, detail=${fmtNum(r.buildingsEmpirical.buildingsDetailCount)} (${r.buildingsEmpirical.buildingsDetailChunkCount} chunks), multipolygons=${fmtNum(r.buildingsEmpirical.multipolygonBuildingFeatures)}, features with holes=${fmtNum(r.buildingsEmpirical.buildingFeaturesWithHoles)} (${fmtNum(r.buildingsEmpirical.totalBuildingHoles)} total holes), duplicate feature IDs=${fmtNum(r.buildingsEmpirical.duplicateBuildingFeatureIds.count)}, \`buildings_detail\` straddling nominal 4,096 m chunk lines=${fmtNum(r.buildingsEmpirical.buildingsDetailStraddlingChunkBounds.count)}, stored chunk extent violations=${fmtNum(r.buildingsEmpirical.chunkExtentViolations.count)}`
    );
    lines.push(`- **Scope caveat:** ${r.coverageNote}`);
    lines.push('');
  }

  if (report.regionalBuildingCompleteness) {
    const c = report.regionalBuildingCompleteness;
    lines.push('### 6b. Source-to-Output Regional Building Completeness Reconciliation (`TKT-048`)');
    lines.push('');
    lines.push(
      `- **Status:** \`reconciledCleanly=${c.reconciliation.reconciledCleanly}\` (schema=\`${c.packSchemaVersion}\`, extentAwareChunks=\`${c.extentAwareChunks}\`)`
    );
    lines.push(
      `- **Source candidates in region:** ${fmtNum(c.sourceRegionCounts.standaloneClosedBuildingWayCandidates)} standalone closed ways + ${fmtNum(c.sourceRegionCounts.multipolygonBuildingRelationCandidates)} building multipolygon relations (suppressed multipolygon outer ways=${fmtNum(c.sourceRegionCounts.suppressedMultipolygonOuterWays)}, non-physical ways=${fmtNum(c.sourceRegionCounts.nonPhysicalBuildingWays)}, non-physical relations=${fmtNum(c.sourceRegionCounts.nonPhysicalBuildingRelations)}, open/degenerate ways=${fmtNum(c.sourceRegionCounts.openOrDegenerateBuildingWays)})`
    );
    lines.push(
      `- **Accounted exclusions:** missing node refs=${fmtNum(c.accountedExclusions.missingNodeRefsOmitted)}, incomplete building relations=${fmtNum(c.accountedExclusions.incompleteBuildingRelationsOmitted)}, sub-1.0 m² slivers=${fmtNum(c.accountedExclusions.subMinAreaOmitted)}, unrecoverable source topology=${fmtNum(c.accountedExclusions.invalidSourceTopologyOmitted)}`
    );
    lines.push(
      `- **Reconciliation:** expected=${fmtNum(c.reconciliation.expectedEmittedCount)}, actual emitted=${fmtNum(c.reconciliation.actualEmittedCount)} (${fmtNum(c.outputCounts.buildingsMajorEmitted)} major + ${fmtNum(c.outputCounts.buildingsDetailEmitted)} detail; ${fmtNum(c.outputCounts.emittedWays)} ways + ${fmtNum(c.outputCounts.emittedRelations)} relations) · unexplained missing=${fmtNum(c.reconciliation.unexplainedMissingBuildings.count)}, unexplained extra=${fmtNum(c.reconciliation.unexplainedExtraBuildings.count)}, duplicate multipolygon outer emissions=${fmtNum(c.reconciliation.duplicateMultipolygonOuterEmissions.count)}, chunk extent violations=${fmtNum(c.reconciliation.chunkExtentViolations.count)}`
    );
    lines.push('');
  }

  if (report.regionalTransportCompleteness) {
    const t = report.regionalTransportCompleteness;
    lines.push('### 6c. Source-to-Output Regional Road & Path Coverage Reconciliation (`TKT-049`)');
    lines.push('');
    lines.push(
      `- **Status:** \`reconciledCleanly=${t.reconciliation.reconciledCleanly}\` (schema=\`${t.packSchemaVersion}\`, extentAwareChunks=\`${t.extentAwareChunks}\`)`
    );
    lines.push(
      `- **Emitted highway features by tier:** \`transport_primary\`=${fmtNum(t.outputCounts.emittedByLayer.transport_primary)}, \`transport_secondary\`=${fmtNum(t.outputCounts.emittedByLayer.transport_secondary)}, \`transport_local\`=${fmtNum(t.outputCounts.emittedByLayer.transport_local)} (${t.chunkDiagnostics.transportLocalChunkCount} chunks), \`transport_paths\`=${fmtNum(t.outputCounts.emittedByLayer.transport_paths)} (${t.chunkDiagnostics.transportPathsChunkCount} chunks) · total=${fmtNum(t.outputCounts.totalEmittedHighwayFeatures)} (${fmtNum(t.outputCounts.emittedHighwayWays)} ways + ${fmtNum(t.outputCounts.emittedHighwayRelations)} relations; ${fmtNum(t.outputCounts.emittedPedestrianAndServiceAreas)} paved/pedestrian areas, ${fmtNum(t.outputCounts.emittedClosedLoops)} closed linear loops)`
    );
    lines.push(
      `- **Grade-separated transport features:** elevated/bridges=${fmtNum(t.outputCounts.emittedGradeSeparated.elevated)}, underground/tunnels=${fmtNum(t.outputCounts.emittedGradeSeparated.undergroundTunnel)}, covered passages=${fmtNum(t.outputCounts.emittedGradeSeparated.coveredPassage)}, open cuttings=${fmtNum(t.outputCounts.emittedGradeSeparated.openCutting)}, non-zero \`layer\`=${fmtNum(t.outputCounts.emittedGradeSeparated.nonZeroLayer)}`
    );
    lines.push(
      `- **Accounted exclusions:** non-physical lifecycle=${fmtNum(t.accountedExclusions.nonPhysicalLifecycleOmitted)}, construction=${fmtNum(t.accountedExclusions.constructionOmitted)}, indoor corridors=${fmtNum(t.accountedExclusions.indoorCorridorsOmitted)}, non-linear highway tags=${fmtNum(t.accountedExclusions.nonLinearHighwayTagsOmitted)}, suppressed highway-area outer ways=${fmtNum(t.accountedExclusions.suppressedHighwayAreaOuterWays)}, missing node refs=${fmtNum(t.accountedExclusions.missingNodeRefsOmitted)}, degenerate zero-length/area=${fmtNum(t.accountedExclusions.degenerateZeroLengthOrAreaOmitted)}, incomplete area relations=${fmtNum(t.accountedExclusions.incompleteHighwayAreaRelationsOmitted)}, unrecoverable topology=${fmtNum(t.accountedExclusions.invalidSourceTopologyOmitted)}`
    );
    lines.push(
      `- **Reconciliation:** expected=${fmtNum(t.reconciliation.expectedEmittedCount)}, actual emitted=${fmtNum(t.reconciliation.actualEmittedCount)} · unexplained missing=${fmtNum(t.reconciliation.unexplainedMissingTransport.count)}, unexplained extra=${fmtNum(t.reconciliation.unexplainedExtraTransport.count)}, duplicate transport IDs=${fmtNum(t.reconciliation.duplicateTransportFeatureIds.count)}, nominal-border straddlers=${fmtNum(t.chunkDiagnostics.straddlingNominalChunkBounds.count)}, chunk extent violations=${fmtNum(t.reconciliation.chunkExtentViolations.count)}`
    );
    const fmtSamples = (samples: RepresentativeElementSample[]) =>
      samples
        .slice(0, 3)
        .map(
          (s) =>
            `\`${s.id}\`${s.lonLat ? ` (${s.lonLat[1].toFixed(5)}°N, ${s.lonLat[0].toFixed(5)}°E)` : ''}${s.summary ? ` [${s.summary}]` : ''}`
        )
        .join('; ') || 'none';
    lines.push(
      `- **Representative inspection samples (verified from pack):** residential: ${fmtSamples(t.representativeInspectionSamples.residential)} · pedestrian areas: ${fmtSamples(t.representativeInspectionSamples.pedestrianAreas)} · service/driveways: ${fmtSamples(t.representativeInspectionSamples.serviceAndDriveways)} · tracks: ${fmtSamples(t.representativeInspectionSamples.tracks)} · cycleways/footways: ${fmtSamples(t.representativeInspectionSamples.cyclewaysAndFootways)} · grade-separated: ${fmtSamples(t.representativeInspectionSamples.gradeSeparated)}`
    );
    lines.push('');
  }

  if (report.regionalLandWaterCompleteness) {
    const lw = report.regionalLandWaterCompleteness;
    lines.push('### 6d. Source-to-Output Regional Land & Water Coverage Reconciliation (`TKT-050`)');
    lines.push('');
    lines.push(
      `- **Status:** \`reconciledCleanly=${lw.reconciliation.reconciledCleanly}\` (schema=\`${lw.packSchemaVersion}\`, extentAwareChunks=\`${lw.extentAwareChunks}\`)`
    );
    lines.push(
      `- **Emitted land & water features by tier:** \`land_water_overview\`=${fmtNum(lw.outputCounts.emittedByLayer.land_water_overview)}, \`land_regional\`=${fmtNum(lw.outputCounts.emittedByLayer.land_regional)}, \`land_local\`=${fmtNum(lw.outputCounts.emittedByLayer.land_local)} (${lw.chunkDiagnostics.landLocalChunkCount} chunks), \`land_detail\`=${fmtNum(lw.outputCounts.emittedByLayer.land_detail)} (${lw.chunkDiagnostics.landDetailChunkCount} chunks) · \`water_overview\`=${fmtNum(lw.outputCounts.emittedByLayer.water_overview)}, \`water_regional\`=${fmtNum(lw.outputCounts.emittedByLayer.water_regional)}, \`water_detail\`=${fmtNum(lw.outputCounts.emittedByLayer.water_detail)} (${lw.chunkDiagnostics.waterDetailChunkCount} chunks) · total=${fmtNum(lw.outputCounts.totalEmittedLandWaterFeatures)} (${fmtNum(lw.outputCounts.totalEmittedLandFeatures)} land + ${fmtNum(lw.outputCounts.totalEmittedWaterBodyFeatures)} water bodies + ${fmtNum(lw.outputCounts.totalEmittedSurfaceWaterwayFeatures)} surface waterways; ${fmtNum(lw.outputCounts.emittedWays)} ways + ${fmtNum(lw.outputCounts.emittedRelations)} relations; ${fmtNum(lw.outputCounts.emittedMultipolygonsWithHoles)} polygons with ${fmtNum(lw.outputCounts.totalPreservedHoles)} preserved holes/islands; ${fmtNum(lw.outputCounts.emittedIntermittentFeatures)} intermittent/seasonal)`
    );
    lines.push(
      `- **Accounted exclusions:** non-physical lifecycle=${fmtNum(lw.accountedExclusions.nonPhysicalLifecycleOmitted)}, buried culverts=${fmtNum(lw.accountedExclusions.buriedCulvertsOmitted)}, non-surface/stall parking=${fmtNum(lw.accountedExclusions.nonSurfaceOrStallParkingOmitted)}, suppressed outer ways=${fmtNum(lw.accountedExclusions.suppressedLandWaterOuterWays)}, missing node refs=${fmtNum(lw.accountedExclusions.missingNodeRefsOmitted)}, degenerate area/length=${fmtNum(lw.accountedExclusions.degenerateAreaOrLengthOmitted)}, incomplete relations=${fmtNum(lw.accountedExclusions.incompleteLandWaterRelationsOmitted)}, member-limit relations=${fmtNum(lw.accountedExclusions.largeRelationsMemberLimitOmitted)}, unrecoverable topology=${fmtNum(lw.accountedExclusions.invalidSourceTopologyOmitted)} · pack \`smallAreasOmitted\`=${fmtNum(lw.outputCounts.smallAreasOmittedInPackMetadata)}, simplification fallbacks=${fmtNum(lw.outputCounts.simplificationFallbacksInPackMetadata)}`
    );
    lines.push(
      `- **Reconciliation:** expected=${fmtNum(lw.reconciliation.expectedEmittedCount)}, actual emitted=${fmtNum(lw.reconciliation.actualEmittedCount)} · unexplained missing=${fmtNum(lw.reconciliation.unexplainedMissingLandWater.count)}, unexplained extra=${fmtNum(lw.reconciliation.unexplainedExtraLandWater.count)}, duplicate land/water IDs=${fmtNum(lw.reconciliation.duplicateLandWaterFeatureIds.count)}, nominal-border straddlers=${fmtNum(lw.chunkDiagnostics.straddlingNominalChunkBounds.count)}, chunk extent violations=${fmtNum(lw.reconciliation.chunkExtentViolations.count)}`
    );
    const fmtLwSamples = (samples: RepresentativeElementSample[]) =>
      samples
        .slice(0, 3)
        .map(
          (s) =>
            `\`${s.id}\`${s.lonLat ? ` (${s.lonLat[1].toFixed(5)}°N, ${s.lonLat[0].toFixed(5)}°E)` : ''}${s.summary ? ` [${s.summary}]` : ''}`
        )
        .join('; ') || 'none';
    lines.push(
      `- **Representative inspection samples (verified from pack):** urban parks/pitches: ${fmtLwSamples(lw.representativeInspectionSamples.urbanParks)} · agricultural: ${fmtLwSamples(lw.representativeInspectionSamples.agricultural)} · forests/wetlands: ${fmtLwSamples(lw.representativeInspectionSamples.forests)} · small ponds: ${fmtLwSamples(lw.representativeInspectionSamples.smallPonds)} · surface waterways: ${fmtLwSamples(lw.representativeInspectionSamples.surfaceWaterways)} · intermittent: ${fmtLwSamples(lw.representativeInspectionSamples.intermittentWater)} · surface parking/civic: ${fmtLwSamples(lw.representativeInspectionSamples.surfaceParkingAndCivic)}`
    );
    lines.push('');
  }

  lines.push('## 7. Geographic Coverage Matrix');
  lines.push('');
  lines.push(
    '| Feature category | Raw count | Logical count | Source | Indexed | Semantic | Local 3D (live) | Local 3D (baked) | Regional 2D | Primary loss stage |'
  );
  lines.push('| --- | ---: | ---: | --- | --- | --- | --- | --- | --- | --- |');
  for (const row of report.coverageMatrix) {
    lines.push(
      `| ${row.categoryLabel} | ${fmtNum(row.rawElementCount)} | ${fmtNum(row.logicalFeatureCount)} | \`${row.stages.source.state}\` | \`${row.stages.indexed.state}\` | \`${row.stages.semanticPreservation.state}\` | \`${row.stages.local3dLive.state}\` | \`${row.stages.local3dBaked.state}\` | \`${row.stages.regional2d.state}\` | \`${row.lossStage}\` |`
    );
  }
  lines.push('');

  lines.push('## 8. Semantic and Navigation Information Readiness');
  lines.push('');
  lines.push('| Domain | Source | Indexed | Local 3D pipeline | Regional 2D | Mapped facts vs. assumptions |');
  lines.push('| --- | --- | --- | --- | --- | --- |');
  for (const d of report.semanticNavigationAssessment) {
    lines.push(
      `| ${d.label} | \`${d.sourceDataState}\` | \`${d.indexedState}\` | \`${d.local3dPipelineState}\` | \`${d.regional2dState}\` | ${d.mappedFacts} *Assumptions:* ${d.processingAssumptions} |`
    );
  }
  lines.push('');

  lines.push('## 9. Prioritized Findings Register');
  lines.push('');
  lines.push('| ID | Severity | Category | Stage | Prevalence | Summary / Recommended Successor Scope |');
  lines.push('| --- | --- | --- | --- | --- | --- |');
  for (const f of report.findingsRegister) {
    lines.push(
      `| **${f.id}** | \`${f.severity}\` | \`${f.category}\` | ${f.pipelineStage} | ${f.prevalence.summary} | **${f.title}.** *Next:* ${f.recommendedSuccessorScope} |`
    );
  }
  lines.push('');

  return lines.join('\n');
}
