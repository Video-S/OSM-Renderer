import type {
  BarrierFeature,
  BuildingFeature,
  LanduseFeature,
  LinearWaterwayFeature,
  MapStyleTheme,
  ParkFeature,
  PointLandmarkFeature,
  ProcessedMapData,
  RailwayFeature,
  RoadFeature,
  WaterBodyFeature,
} from '../../types/MapFeature';
import * as THREE from 'three';
import {
  applyTunnelPortalGroundCutoutsToPlanarLayers,
  buildGraphAtGradeRoadGeometries,
  createShapesFromMultiPolygon,
  generateRoadRibbon,
  GeometryBuilder,
  resolveBarrierStructuralContexts,
  resolvePhysicalObjectContexts,
  SceneResourceManager,
  type BuiltSceneGeometry,
  type GeometryBuilderOptions,
  type GraphRoadGeometryBuildResult,
} from '../GeometryBuilder';
import type { RoadGeometryTraceTarget } from '../infrastructure/roads/GraphRoadGeometryBuilder';
import { resolveAndValidatePlanarPolygons } from '../PlanarLayerValidator';
import {
  isSurfaceExposedLinearWaterway,
  isSurfaceExposedWaterBody,
} from '../LocalLandWaterSemantics';
import { LocalGeoJsonProvider } from '../LocalGeoJsonProvider';
import {
  DEFAULT_INFRASTRUCTURE_RENDER_OPTIONS,
  normalizeInfrastructureRenderOptions,
  prepareInfrastructureRenderPreview,
  type InfrastructureRenderDescriptorBundle,
  type InfrastructureRenderOptions,
  type InfrastructureRenderPreviewResult,
  type RailwayEdgeRenderDescriptor,
  type RoadEdgeRenderDescriptor,
} from '../infrastructure/rendering/InfrastructureRenderAdapter';
import {
  resolveGraphGradeSeparatedPlans,
  type GraphGradeSeparatedResolutionResult,
} from '../BridgeAndTunnelBuilder';
import {
  ELEVATION_POLICY,
  getLanduseElevationAndOffset,
  getRailwayElevations,
  getRoadElevation,
} from '../ElevationPolicy';
import { classifyInfrastructurePlacement } from '../InfrastructurePlacementClassifier';
import { computeRailwayDensifiedPointsMap } from '../infrastructure/railways/RailwayGeometryBuilder';
import {
  computeContinuousTrackPhases,
  sortRailwaysMainlineFirst,
} from '../infrastructure/railways/RailwayTopology';
import { resolveSurfaceVisibility, VerifiedTunnelEntrances } from '../SurfaceVisibilityPolicy';
import { auditCollarSufficiency, type CollarAuditReport } from './CollarAudit';
import {
  boxesOverlap2D,
  computePointsBBox,
  computeRingBBox,
  type StudyGridSpec,
  type TileDescriptor,
} from './TileGrid';

export type ProcessMemoryTelemetrySource =
  | 'node-process'
  | 'browser-performance-memory'
  | 'unavailable';

export interface ProcessMemorySnapshot {
  available: boolean;
  source: ProcessMemoryTelemetrySource;
  rssMB: number | null;
  heapTotalMB: number | null;
  heapUsedMB: number | null;
  externalMB: number | null;
}

const toMemoryMB = (bytes: number): number =>
  Number((bytes / (1024 * 1024)).toFixed(2));

const maxNullableMetric = (a: number | null, b: number | null): number | null => {
  if (a === null) return b;
  if (b === null) return a;
  return Math.max(a, b);
};

export function mergeProcessMemoryPeak(
  peak: ProcessMemorySnapshot,
  sample: ProcessMemorySnapshot
): ProcessMemorySnapshot {
  const source: ProcessMemoryTelemetrySource =
    peak.source === 'node-process' || sample.source === 'node-process'
      ? 'node-process'
      : peak.source === 'browser-performance-memory' ||
          sample.source === 'browser-performance-memory'
        ? 'browser-performance-memory'
        : 'unavailable';

  return {
    available: peak.available || sample.available,
    source,
    rssMB: maxNullableMetric(peak.rssMB, sample.rssMB),
    heapTotalMB: maxNullableMetric(peak.heapTotalMB, sample.heapTotalMB),
    heapUsedMB: maxNullableMetric(peak.heapUsedMB, sample.heapUsedMB),
    externalMB: maxNullableMetric(peak.externalMB, sample.externalMB),
  };
}

export function captureProcessMemorySnapshot(): ProcessMemorySnapshot {
  if (
    typeof process !== 'undefined' &&
    process !== null &&
    typeof process.memoryUsage === 'function'
  ) {
    const mem = process.memoryUsage();
    return {
      available: true,
      source: 'node-process',
      rssMB: toMemoryMB(mem.rss),
      heapTotalMB: toMemoryMB(mem.heapTotal),
      heapUsedMB: toMemoryMB(mem.heapUsed),
      externalMB: toMemoryMB(mem.external),
    };
  }

  if (typeof performance !== 'undefined' && performance !== null) {
    const perfMemory = (
      performance as {
        memory?: {
          totalJSHeapSize?: unknown;
          usedJSHeapSize?: unknown;
        };
      }
    ).memory;
    if (perfMemory && typeof perfMemory === 'object') {
      const heapTotalMB =
        typeof perfMemory.totalJSHeapSize === 'number' &&
        Number.isFinite(perfMemory.totalJSHeapSize) &&
        perfMemory.totalJSHeapSize >= 0
          ? toMemoryMB(perfMemory.totalJSHeapSize)
          : null;
      const heapUsedMB =
        typeof perfMemory.usedJSHeapSize === 'number' &&
        Number.isFinite(perfMemory.usedJSHeapSize) &&
        perfMemory.usedJSHeapSize >= 0
          ? toMemoryMB(perfMemory.usedJSHeapSize)
          : null;

      if (heapTotalMB !== null || heapUsedMB !== null) {
        return {
          available: true,
          source: 'browser-performance-memory',
          rssMB: null,
          heapTotalMB,
          heapUsedMB,
          externalMB: null,
        };
      }
    }
  }

  return {
    available: false,
    source: 'unavailable',
    rssMB: null,
    heapTotalMB: null,
    heapUsedMB: null,
    externalMB: null,
  };
}

export interface IngestedStudyRegion {
  grid: StudyGridSpec;
  data: ProcessedMapData;
  descriptors: InfrastructureRenderDescriptorBundle | null;
  previewMeta: Pick<InfrastructureRenderPreviewResult, 'graph' | 'validation' | 'timing'>;
  infrastructureRenderOptions: InfrastructureRenderOptions;
  precomputedGlobalPlans: NonNullable<GeometryBuilderOptions['precomputedGlobalPlans']>;
  ingestTimeMs: number;
  memoryAfterIngest: ProcessMemorySnapshot;
}

export interface SingleSceneReferenceResult {
  scene: BuiltSceneGeometry;
  buildTimeMs: number;
  memoryAfterBuild: ProcessMemorySnapshot;
  dispose: () => void;
}

export interface BuiltTileEntry {
  tile: TileDescriptor;
  scene: BuiltSceneGeometry;
  buildTimeMs: number;
  inputCounts: {
    buildings: number;
    roads: number;
    railways: number;
    landuse: number;
    parks: number;
    waterBodies: number;
    linearWaterways: number;
    barriers: number;
    landmarks: number;
  };
}

export interface TiledStudyBuildResult {
  grid: StudyGridSpec;
  tiles: BuiltTileEntry[];
  collarAudit: CollarAuditReport;
  totalBuildTimeMs: number;
  maxTileBuildTimeMs: number;
  avgTileBuildTimeMs: number;
  peakMemory: ProcessMemorySnapshot;
  memoryAfterAllTiles: ProcessMemorySnapshot;
  dispose: () => void;
}

function cloneDiagnostics(src: ProcessedMapData['diagnostics']): ProcessedMapData['diagnostics'] {
  if (!src) return undefined;
  return JSON.parse(JSON.stringify(src));
}

function cloneProcessedDataForBuild(data: ProcessedMapData): ProcessedMapData {
  return {
    ...data,
    bounds: { ...data.bounds },
    buildings: data.buildings.map((b) => ({ ...b })),
    roads: data.roads.map((r) => ({
      ...r,
      points: r.points.map((p) => [p[0], p[1]] as [number, number]),
    })),
    railways: data.railways.map((r) => ({
      ...r,
      points: r.points.map((p) => [p[0], p[1]] as [number, number]),
    })),
    waterBodies: data.waterBodies.map((w) => ({ ...w })),
    linearWaterways: data.linearWaterways.map((w) => ({ ...w })),
    water: data.water.map((w) => ({ ...w })),
    parks: data.parks.map((p) => ({ ...p })),
    landuse: data.landuse.map((l) => ({ ...l })),
    barriers: data.barriers.map((b) => ({ ...b })),
    landmarks: data.landmarks.map((l) => ({ ...l })),
    diagnostics: cloneDiagnostics(data.diagnostics),
  };
}

function clonePreviewForBuild(
  preview: InfrastructureRenderPreviewResult | null
): InfrastructureRenderPreviewResult | null {
  if (!preview || !preview.descriptors) return preview;
  const d = preview.descriptors;
  const roadNodes = d.roadNodes.map((n) => ({
    ...n,
    incidentEdgeIds: [...n.incidentEdgeIds],
    gradeTransitionIds: [...n.gradeTransitionIds],
    levelCrossingIds: [...n.levelCrossingIds],
  }));
  const roadEdges = d.roadEdges.map((e) => ({
    ...e,
    points: e.points.map((p) => [p[0], p[1]] as [number, number]),
  }));
  const railwayNodes = d.railwayNodes.map((n) => ({
    ...n,
    incidentEdgeIds: [...n.incidentEdgeIds],
    gradeTransitionIds: [...n.gradeTransitionIds],
    levelCrossingIds: [...n.levelCrossingIds],
    flatCrossingIds: [...n.flatCrossingIds],
  }));
  const railwayEdges = d.railwayEdges.map((e) => ({
    ...e,
    points: e.points.map((p) => [p[0], p[1]] as [number, number]),
  }));

  return {
    ...preview,
    descriptors: {
      ...d,
      roadNodes,
      roadEdges,
      railwayNodes,
      railwayEdges,
      roadNodesById: new Map(roadNodes.map((n) => [n.id, n])),
      roadEdgesById: new Map(roadEdges.map((e) => [e.id, e])),
      railwayNodesById: new Map(railwayNodes.map((n) => [n.id, n])),
      railwayEdgesById: new Map(railwayEdges.map((e) => [e.id, e])),
    },
  };
}

/**
 * Ingests a canonical OSM GeoJSON study collection into the fixed ETRS89 / UTM Zone 32N
 * shifted local frame ONCE, builds the study-level InfrastructureGraph + render descriptors
 * ONCE, and precomputes shared global bridge/tunnel plans and railway sleeper phases.
 */
export function ingestCanonicalStudyGeoJson(
  geojson: any,
  grid: StudyGridSpec,
  options?: {
    onBuildingVolumes?: (all: BuildingFeature[], resolved: BuildingFeature[]) => void;
    resolveBuildingPhysics?: (
      all: BuildingFeature[],
      runProcedural: (subset: BuildingFeature[]) => BuildingFeature[],
    ) => BuildingFeature[];
    infrastructureRenderOptions?: Partial<InfrastructureRenderOptions>;
    /** Optional read-only source-targeted shared road builder trace. */
    roadGeometryTrace?: RoadGeometryTraceTarget;
  }
): IngestedStudyRegion {
  const t0 = performance.now();
  const provider = new LocalGeoJsonProvider();
  const data = provider.parseGeoJson(geojson, grid.name, undefined, undefined, {
    coordinateTransformer: grid.projection,
    disableRegionClipping: true,
    onBuildingVolumes: options?.onBuildingVolumes,
    resolveBuildingPhysics: options?.resolveBuildingPhysics,
  });

  const infraOpts = normalizeInfrastructureRenderOptions({
    ...DEFAULT_INFRASTRUCTURE_RENDER_OPTIONS,
    ...options?.infrastructureRenderOptions,
  });
  const preview = prepareInfrastructureRenderPreview(data, infraOpts);
  const descriptors = preview.descriptors;

  const roadGradeSeparatedPlans: GraphGradeSeparatedResolutionResult | null = descriptors
    ? resolveGraphGradeSeparatedPlans(descriptors, 'road', (edge) => {
        const roadEdge = descriptors.roadEdgesById.get(edge.id);
        const roadClass = roadEdge?.roadClass ?? 'residential';
        const isBridge = edge.placementClassification
          ? edge.placementClassification.isElevatedBridge
          : edge.isBridge;
        const isTunnel = edge.placementClassification
          ? edge.placementClassification.isSubterraneanTunnel
          : edge.isTunnel;
        return getRoadElevation(
          roadClass,
          edge.layer,
          isBridge,
          isTunnel,
          edge.sourceFeatureIds[0] || edge.id,
          edge.placementClassification?.supportingEvidence.maxheightMeters
        );
      })
    : null;

  const railwayGradeSeparatedPlans: GraphGradeSeparatedResolutionResult | null = descriptors
    ? resolveGraphGradeSeparatedPlans(descriptors, 'railway', (e) => {
        const railEdge = descriptors.railwayEdgesById.get(e.id);
        return getRailwayElevations(
          e.layer,
          e.placementClassification ? e.placementClassification.isElevatedBridge : e.isBridge,
          e.placementClassification ? e.placementClassification.isSubterraneanTunnel : e.isTunnel,
          {
            railwayType: railEdge?.railwayType,
            electrified: railEdge?.electrified,
            maxheightMeters: e.placementClassification?.supportingEvidence.maxheightMeters,
          }
        ).ballast;
      })
    : null;

  // Compute canonical global railway track phases and tile-invariant densified polylines
  let railwayTrackPhases = new Map<string, number>();
  let railwayDensifiedPointsByEdgeId = new Map<string, [number, number][]>();
  if (descriptors && descriptors.railwayEdges.length > 0) {
    const divergingEdgeIds = new Set<string>();
    for (const node of descriptors.railwayNodes) {
      if (
        node.isConfirmedSwitch &&
        node.turnoutTopology?.status === 'confirmed' &&
        node.turnoutTopology.divergingBranchEdgeId
      ) {
        divergingEdgeIds.add(node.turnoutTopology.divergingBranchEdgeId);
      }
    }
    const pseudoRailways: RailwayFeature[] = descriptors.railwayEdges
      .map((e) => {
        const placement =
          e.placementClassification ??
          classifyInfrastructurePlacement(e.primaryOsmTags as Record<string, string | number | boolean>, {
            isBridge: e.isBridge,
            isTunnel: e.isTunnel,
            layer: e.layer,
            featureDomain: 'railway',
          });
        const plan = railwayGradeSeparatedPlans?.plansByEdgeId.get(e.id);
        const snap = railwayGradeSeparatedPlans?.atGradePortalSnapsByEdgeId.get(e.id);
        const pts: [number, number][] = (plan?.points ?? e.points).map(
          (p) => [p[0], p[1]] as [number, number]
        );
        if (snap?.start && pts.length > 0) pts[0] = [snap.start[0], snap.start[1]];
        if (snap?.end && pts.length > 0) pts[pts.length - 1] = [snap.end[0], snap.end[1]];
        return {
          id: e.id,
          sourceFeatureId: e.sourceFeatureId,
          sourceFeatureIds: [...e.sourceFeatureIds],
          type: 'railway' as const,
          points: pts,
          railwayType: e.railwayType,
          width: e.width,
          layer: placement.hasConflict ? 0 : e.layer,
          isBridge: placement.hasConflict ? false : placement.rendersOnSurface ? false : e.isBridge,
          isTunnel: placement.hasConflict ? false : placement.isSubterraneanTunnel,
          placementClassification: placement,
          osmTags: e.primaryOsmTags as Record<string, string | number | boolean>,
        };
      })
      .filter((r) => resolveSurfaceVisibility(r) !== 'concealed_indoor');
    const sorted = sortRailwaysMainlineFirst(pseudoRailways, divergingEdgeIds);
    railwayTrackPhases = computeContinuousTrackPhases(sorted);
    railwayDensifiedPointsByEdgeId = computeRailwayDensifiedPointsMap(sorted, true);
  } else if (data.railways.length > 0) {
    const active = data.railways.filter((r) => resolveSurfaceVisibility(r) !== 'concealed_indoor');
    const sorted = sortRailwaysMainlineFirst(active);
    railwayTrackPhases = computeContinuousTrackPhases(sorted);
    railwayDensifiedPointsByEdgeId = computeRailwayDensifiedPointsMap(sorted, true);
  }

  const tunnelEntrances = new VerifiedTunnelEntrances(data.roads || [], data.railways || []);

  const existingParkingSpaceBoxes: Array<{ minX: number; maxX: number; minZ: number; maxZ: number }> = [];
  for (const item of data.landuse) {
    if (item.landuseType === 'parking_space' && item.polygon && item.polygon[0]?.length >= 3) {
      const bb = computeRingBBox(item.polygon);
      if (bb) existingParkingSpaceBoxes.push(bb);
    }
  }

  const {
    resolvedById: planarResolvedById,
    resolvedLinearWaterwaysById,
    report: planarReport,
  } = resolveAndValidatePlanarPolygons(
    data.landuse || [],
    data.parks || [],
    data.waterBodies || [],
    data.linearWaterways || []
  );
  const polygonRingsById = new Map<string, [number, number][][]>();
  for (const lu of data.landuse) {
    if (lu.polygon) polygonRingsById.set(lu.id, lu.polygon);
  }
  for (const pk of data.parks) {
    if (pk.polygon) polygonRingsById.set(pk.id, pk.polygon);
  }
  applyTunnelPortalGroundCutoutsToPlanarLayers(data, planarResolvedById, tunnelEntrances, 1.0);

  // Precompute unclipped 3D planar ShapeGeometries once so every tile clips the exact same 3D triangles
  const unclippedPlanarGeometriesById = new Map<string, THREE.BufferGeometry>();
  const buildUnclippedPlanarGeo = (
    id: string,
    fallbackPolygon: [number, number][][],
    yElev: number
  ) => {
    const resolved = planarResolvedById.get(id);
    if (resolved?.isDeduplicatedInto) return;
    const mp =
      resolved && resolved.resolvedMultiPolygon.length > 0
        ? resolved.resolvedMultiPolygon
        : resolved && resolved.resolvedMultiPolygon.length === 0
          ? []
          : [fallbackPolygon];
    if (mp.length === 0) return;
    const shapes = createShapesFromMultiPolygon(mp);
    if (shapes.length === 0) return;
    const g = new THREE.ShapeGeometry(shapes);
    g.rotateX(-Math.PI / 2);
    g.translate(0, yElev, 0);
    if (g.hasAttribute('uv')) g.deleteAttribute('uv');
    g.clearGroups();
    g.computeBoundingBox();
    unclippedPlanarGeometriesById.set(id, g);
  };

  for (const item of data.landuse || []) {
    try {
      const resolved = planarResolvedById.get(item.id);
      const subtype = item.landuseType || 'landuse';
      const tierInfo = getLanduseElevationAndOffset(subtype);
      const exactElevation = resolved ? resolved.elevationY : tierInfo.elevation;
      buildUnclippedPlanarGeo(item.id, item.polygon, exactElevation);
    } catch {
      // Skip invalid polygon
    }
  }
  for (const item of data.waterBodies || []) {
    if (!isSurfaceExposedWaterBody(item)) continue;
    try {
      buildUnclippedPlanarGeo(item.id, item.polygon, ELEVATION_POLICY.WATER_SURFACE);
    } catch {
      // Skip invalid polygon
    }
  }
  for (const item of data.parks || []) {
    try {
      const resolved = planarResolvedById.get(item.id);
      const exactParkY = resolved ? resolved.elevationY : ELEVATION_POLICY.PARKS;
      buildUnclippedPlanarGeo(item.id, item.polygon, exactParkY);
    } catch {
      // Skip invalid polygon
    }
  }

  // Precompute unclipped 3D linear waterway geometries once so every tile clips the exact same triangles
  const unclippedWaterwayGeometriesById = new Map<string, THREE.BufferGeometry>();
  for (const item of data.linearWaterways || []) {
    if (!isSurfaceExposedLinearWaterway(item)) continue;
    try {
      const resolvedWw = resolvedLinearWaterwaysById.get(item.id);
      if (resolvedWw?.fullySupersededByWaterBody) continue;
      let g: THREE.BufferGeometry | null = null;
      if (resolvedWw?.clippedAgainstWaterBodies) {
        const shapes =
          resolvedWw.resolvedMultiPolygon.length > 0
            ? createShapesFromMultiPolygon(resolvedWw.resolvedMultiPolygon)
            : [];
        if (shapes.length > 0) {
          g = new THREE.ShapeGeometry(shapes);
          g.rotateX(-Math.PI / 2);
          g.translate(0, ELEVATION_POLICY.WATER_SURFACE, 0);
          if (g.hasAttribute('uv')) g.deleteAttribute('uv');
          g.clearGroups();
        }
      } else {
        const width = item.width || 10.0;
        const ribbon = generateRoadRibbon(item.points, width, ELEVATION_POLICY.WATER_SURFACE, {
          roundCaps: true,
        });
        if (ribbon) {
          g = new THREE.BufferGeometry();
          g.setAttribute('position', new THREE.BufferAttribute(ribbon.positions, 3));
          g.setAttribute('normal', new THREE.BufferAttribute(ribbon.normals, 3));
          g.setIndex(new THREE.BufferAttribute(ribbon.indices, 1));
        }
      }
      if (g) {
        g.computeBoundingBox();
        unclippedWaterwayGeometriesById.set(item.id, g);
      }
    } catch {
      // Skip invalid linear waterway
    }
  }

  // Precompute global at-grade road geometries once on the batch so full blocker subtraction
  // and earcut validation run before 3D tile clipping
  let atGradeRoadPlan: GraphRoadGeometryBuildResult | null = null;
  if (descriptors) {
    const gradeTransitionCoords: [number, number][] = [];
    for (const r of data.roads || []) {
      if (!r.points || r.points.length < 2) continue;
      const placement =
        r.placementClassification ??
        classifyInfrastructurePlacement(r.osmTags, {
          isBridge: r.isBridge,
          isTunnel: r.isTunnel,
          layer: r.layer,
          featureDomain: 'road',
        });
      if (placement.hasConflict) continue;
      const visibility = resolveSurfaceVisibility(r);
      if (visibility === 'concealed_indoor') continue;
      if (visibility !== 'surface') {
        gradeTransitionCoords.push(r.points[0], r.points[r.points.length - 1]);
      }
    }
    const roadPlanResourceManager = new SceneResourceManager();
    atGradeRoadPlan = buildGraphAtGradeRoadGeometries({
      descriptors,
      roadWidthMultiplier: 1.0,
      surfaceFirst: true,
      gradeTransitionCoords,
      resourceManager: roadPlanResourceManager,
      roadGeometryTrace: options?.roadGeometryTrace,
    });
    atGradeRoadPlan.roadsByClass.forEach((items) => {
      for (const item of items) {
        item.geom.computeBoundingBox();
      }
    });
  }

  const barrierResolution = resolveBarrierStructuralContexts(
    data.barriers || [],
    data.roads || [],
    data.railways || []
  );

  const physicalObjectPlan = resolvePhysicalObjectContexts({
    barriers: data.barriers || [],
    landmarks: data.landmarks || [],
    roads: data.roads || [],
    railways: data.railways || [],
    buildings: data.buildings || [],
    landuse: data.landuse || [],
  });

  const ingestTimeMs = Number((performance.now() - t0).toFixed(2));
  return {
    grid,
    data,
    descriptors,
    previewMeta: {
      graph: preview.graph,
      validation: preview.validation,
      timing: preview.timing,
    },
    infrastructureRenderOptions: infraOpts,
    precomputedGlobalPlans: {
      roadGradeSeparatedPlans,
      railwayGradeSeparatedPlans,
      railwayTrackPhases,
      railwayDensifiedPointsByEdgeId,
      atGradeRoadPlan,
      barrierResolution,
      physicalObjectPlan,
      tunnelEntrances,
      existingParkingSpaceBoxes,
      planarResolution: {
        resolvedById: planarResolvedById,
        resolvedLinearWaterwaysById,
        report: planarReport,
        polygonRingsById,
        portalCutoutsApplied: true,
        unclippedGeometriesById: unclippedPlanarGeometriesById,
        unclippedWaterwayGeometriesById,
      },
    },
    ingestTimeMs,
    memoryAfterIngest: captureProcessMemorySnapshot(),
  };
}

/**
 * Builds the exact same-source single-scene reference clipped to `grid.studyLocalBounds`
 * using the canonical projection and global infrastructure plans.
 */
export function buildSingleSceneReference(
  ingested: IngestedStudyRegion,
  theme: MapStyleTheme,
  options?: {
    clipBuildingMeshes?: boolean;
    maxSceneTrees?: number;
    initialCameraZoom?: number;
  }
): SingleSceneReferenceResult {
  const t0 = performance.now();
  const buildData = cloneProcessedDataForBuild(ingested.data);
  const preview = clonePreviewForBuild(
    ingested.descriptors
      ? {
          options: ingested.infrastructureRenderOptions,
          graph: ingested.previewMeta.graph,
          descriptors: ingested.descriptors,
          validation: ingested.previewMeta.validation,
          timing: ingested.previewMeta.timing,
        }
      : null
  );

  const builder = new GeometryBuilder({
    initialCameraZoom: options?.initialCameraZoom ?? 1.0,
    infrastructureRenderOptions: ingested.infrastructureRenderOptions,
    infrastructureRenderPreview: preview,
    tileClipBounds: ingested.grid.studyLocalBounds,
    clipBuildingMeshes: options?.clipBuildingMeshes,
    maxSceneTrees: options?.maxSceneTrees ?? 100000,
    precomputedGlobalPlans: ingested.precomputedGlobalPlans,
  });

  const scene = builder.buildScene(buildData, theme);
  const buildTimeMs = Number((performance.now() - t0).toFixed(2));
  return {
    scene,
    buildTimeMs,
    memoryAfterBuild: captureProcessMemorySnapshot(),
    dispose: () => scene.dispose(),
  };
}

/**
 * Filters global ProcessedMapData and InfrastructureRenderDescriptorBundle down to features
 * overlapping `tile.collarLocalBounds` (including incident node arms so border junctions and
 * turnouts retain full neighborhood topology), while preserving unclipped feature geometries.
 */
export function sliceStudyInputsForTile(
  ingested: IngestedStudyRegion,
  tile: TileDescriptor
): {
  tileData: ProcessedMapData;
  tileDescriptors: InfrastructureRenderDescriptorBundle | null;
} {
  const { data, descriptors } = ingested;
  const collar = tile.collarLocalBounds;

  const buildings: BuildingFeature[] = data.buildings.filter((b) => {
    const bb = computeRingBBox(b.footprint);
    const sb = b.physicalGeometry?.boundsXZ ?? b.importedShell?.boundsXZ;
    if (!bb && !sb) return false;
    const merged =
      bb && sb
        ? {
            minX: Math.min(bb.minX, sb.minX),
            maxX: Math.max(bb.maxX, sb.maxX),
            minZ: Math.min(bb.minZ, sb.minZ),
            maxZ: Math.max(bb.maxZ, sb.maxZ),
          }
        : (bb ?? sb)!;
    return boxesOverlap2D(merged, collar, 2);
  });

  const resolvedPlanarById = ingested.precomputedGlobalPlans.planarResolution?.resolvedById;
  const planarItemOverlapsCollar = (id: string, polygon: [number, number][][]): boolean => {
    const resolved = resolvedPlanarById?.get(id);
    if (resolved?.isDeduplicatedInto) return false;
    if (resolved?.bbox && boxesOverlap2D(resolved.bbox, collar, 2)) {
      return true;
    }
    const bb = computeRingBBox(polygon);
    return bb ? boxesOverlap2D(bb, collar, 2) : false;
  };

  const landuse: LanduseFeature[] = data.landuse.filter((l) =>
    planarItemOverlapsCollar(l.id, l.polygon)
  );

  const parks: ParkFeature[] = data.parks.filter((p) =>
    planarItemOverlapsCollar(p.id, p.polygon)
  );

  const waterBodies: WaterBodyFeature[] = data.waterBodies.filter((w) =>
    planarItemOverlapsCollar(w.id, w.polygon)
  );

  const linearWaterways: LinearWaterwayFeature[] = data.linearWaterways.filter((w) => {
    const bb = computePointsBBox(w.points);
    return bb ? boxesOverlap2D(bb, collar, (w.width || 10) + 4) : false;
  });

  const barriers: BarrierFeature[] = data.barriers.filter((bar) => {
    const bb = bar.polygon ? computeRingBBox(bar.polygon) : computePointsBBox(bar.points);
    return bb ? boxesOverlap2D(bb, collar, 8) : false;
  });

  const landmarks: PointLandmarkFeature[] = data.landmarks.filter((lm) => {
    const [x, z] = lm.position;
    const inOrig =
      x >= collar.minX - 4 &&
      x <= collar.maxX + 4 &&
      z >= collar.minZ - 4 &&
      z <= collar.maxZ + 4;
    if (inOrig) return true;
    const ctx =
      ingested.precomputedGlobalPlans.physicalObjectPlan?.contextsByLandmarkId.get(lm.id) ??
      lm.resolvedContext;
    if (!ctx || (!ctx.offsetX && !ctx.offsetZ)) return false;
    const sx = x + (ctx.offsetX ?? 0);
    const sz = z + (ctx.offsetZ ?? 0);
    return (
      sx >= collar.minX - 4 &&
      sx <= collar.maxX + 4 &&
      sz >= collar.minZ - 4 &&
      sz <= collar.maxZ + 4
    );
  });

  const roads: RoadFeature[] = data.roads
    .filter((r) => {
      const bb = computePointsBBox(r.points);
      return bb ? boxesOverlap2D(bb, collar, r.width + 8) : false;
    })
    .map((r) => ({ ...r, points: r.points.map((p) => [p[0], p[1]] as [number, number]) }));

  const railways: RailwayFeature[] = data.railways
    .filter((r) => {
      const bb = computePointsBBox(r.points);
      return bb ? boxesOverlap2D(bb, collar, 16) : false;
    })
    .map((r) => ({ ...r, points: r.points.map((p) => [p[0], p[1]] as [number, number]) }));

  let tileDescriptors: InfrastructureRenderDescriptorBundle | null = null;
  if (descriptors) {
    // Select road edges overlapping tile collar + pull in incident edges for junction completeness
    const selectedRoadEdgeIds = new Set<string>();
    const activeRoadNodeIds = new Set<string>();
    for (const edge of descriptors.roadEdges) {
      const bb = computePointsBBox(edge.points as [number, number][]);
      if (bb && boxesOverlap2D(bb, collar, edge.width + 12)) {
        selectedRoadEdgeIds.add(edge.id);
        activeRoadNodeIds.add(edge.fromNodeId);
        activeRoadNodeIds.add(edge.toNodeId);
      }
    }
    for (const nid of activeRoadNodeIds) {
      const node = descriptors.roadNodesById.get(nid);
      if (!node) continue;
      for (const eid of node.incidentEdgeIds) {
        selectedRoadEdgeIds.add(eid);
      }
    }
    const finalRoadNodeIds = new Set<string>();
    const roadEdges: RoadEdgeRenderDescriptor[] = [];
    for (const eid of selectedRoadEdgeIds) {
      const e = descriptors.roadEdgesById.get(eid);
      if (!e) continue;
      roadEdges.push({
        ...e,
        points: e.points.map((p) => [p[0], p[1]] as [number, number]),
      });
      finalRoadNodeIds.add(e.fromNodeId);
      finalRoadNodeIds.add(e.toNodeId);
    }
    const roadNodes = [];
    for (const nid of finalRoadNodeIds) {
      const n = descriptors.roadNodesById.get(nid);
      if (n) {
        roadNodes.push({
          ...n,
          incidentEdgeIds: [...n.incidentEdgeIds],
          gradeTransitionIds: [...n.gradeTransitionIds],
          levelCrossingIds: [...n.levelCrossingIds],
        });
      }
    }

    // Select railway edges overlapping tile collar + pull in incident edges for turnout/sleeper continuity
    const selectedRailEdgeIds = new Set<string>();
    const activeRailNodeIds = new Set<string>();
    for (const edge of descriptors.railwayEdges) {
      const bb = computePointsBBox(edge.points as [number, number][]);
      if (bb && boxesOverlap2D(bb, collar, 16)) {
        selectedRailEdgeIds.add(edge.id);
        activeRailNodeIds.add(edge.fromNodeId);
        activeRailNodeIds.add(edge.toNodeId);
      }
    }
    for (const nid of activeRailNodeIds) {
      const node = descriptors.railwayNodesById.get(nid);
      if (!node) continue;
      for (const eid of node.incidentEdgeIds) {
        selectedRailEdgeIds.add(eid);
      }
    }
    const finalRailNodeIds = new Set<string>();
    const railwayEdges: RailwayEdgeRenderDescriptor[] = [];
    for (const eid of selectedRailEdgeIds) {
      const e = descriptors.railwayEdgesById.get(eid);
      if (!e) continue;
      railwayEdges.push({
        ...e,
        points: e.points.map((p) => [p[0], p[1]] as [number, number]),
      });
      finalRailNodeIds.add(e.fromNodeId);
      finalRailNodeIds.add(e.toNodeId);
    }
    const railwayNodes = [];
    for (const nid of finalRailNodeIds) {
      const n = descriptors.railwayNodesById.get(nid);
      if (n) {
        railwayNodes.push({
          ...n,
          incidentEdgeIds: [...n.incidentEdgeIds],
          gradeTransitionIds: [...n.gradeTransitionIds],
          levelCrossingIds: [...n.levelCrossingIds],
          flatCrossingIds: [...n.flatCrossingIds],
        });
      }
    }

    // Also include roads/railways matching selected edges so barriers / tunnel portals / diagnostics match
    const roadIdsSet = new Set(roads.map((r) => r.id));
    for (const re of roadEdges) {
      if (!roadIdsSet.has(re.id)) {
        const match = data.roads.find((r) => r.id === re.id);
        if (match) {
          roads.push({ ...match, points: match.points.map((p) => [p[0], p[1]] as [number, number]) });
          roadIdsSet.add(re.id);
        }
      }
    }
    const railIdsSet = new Set(railways.map((r) => r.id));
    for (const re of railwayEdges) {
      if (!railIdsSet.has(re.id)) {
        const match = data.railways.find((r) => r.id === re.id);
        if (match) {
          railways.push({ ...match, points: match.points.map((p) => [p[0], p[1]] as [number, number]) });
          railIdsSet.add(re.id);
        }
      }
    }

    tileDescriptors = {
      ...descriptors,
      roadNodes,
      roadEdges,
      railwayNodes,
      railwayEdges,
      roadNodesById: new Map(roadNodes.map((n) => [n.id, n])),
      roadEdgesById: new Map(roadEdges.map((e) => [e.id, e])),
      railwayNodesById: new Map(railwayNodes.map((n) => [n.id, n])),
      railwayEdgesById: new Map(railwayEdges.map((e) => [e.id, e])),
    };
  }

  const tileData: ProcessedMapData = {
    ...data,
    regionName: `${data.regionName}_${tile.id}`,
    bounds: {
      minX: tile.localBounds.minX,
      maxX: tile.localBounds.maxX,
      minZ: tile.localBounds.minZ,
      maxZ: tile.localBounds.maxZ,
      widthMeters: tile.localBounds.maxX - tile.localBounds.minX,
      depthMeters: tile.localBounds.maxZ - tile.localBounds.minZ,
    },
    buildings,
    roads,
    railways,
    waterBodies,
    linearWaterways,
    water: waterBodies,
    parks,
    landuse,
    barriers,
    landmarks,
    diagnostics: cloneDiagnostics(data.diagnostics),
  };

  return { tileData, tileDescriptors };
}

/**
 * Builds all tiles in `ingested.grid` using GeometryBuilder with exact tile clip bounds,
 * global precomputed plans/phases, and explicit 64m collar insufficiency auditing.
 */
export function buildTiledStudyScenes(
  ingested: IngestedStudyRegion,
  theme: MapStyleTheme,
  options?: {
    maxSceneTreesPerTile?: number;
    initialCameraZoom?: number;
    tileFilter?: (tile: TileDescriptor) => boolean;
  }
): TiledStudyBuildResult {
  const tAll0 = performance.now();
  const collarAudit = auditCollarSufficiency({
    data: ingested.data,
    grid: ingested.grid,
    descriptors: ingested.descriptors,
    roadGradeSeparatedPlans: ingested.precomputedGlobalPlans.roadGradeSeparatedPlans,
    railwayGradeSeparatedPlans: ingested.precomputedGlobalPlans.railwayGradeSeparatedPlans,
    hasGlobalAtGradeRoadPlan: Boolean(ingested.precomputedGlobalPlans.atGradeRoadPlan),
    hasGlobalBarrierResolution: Boolean(ingested.precomputedGlobalPlans.barrierResolution),
  });

  const builtTiles: BuiltTileEntry[] = [];
  let maxTileBuildTimeMs = 0;
  let peakMemory = captureProcessMemorySnapshot();

  const targetTiles = options?.tileFilter
    ? ingested.grid.tiles.filter(options.tileFilter)
    : ingested.grid.tiles;

  for (const tile of targetTiles) {
    const tTile0 = performance.now();
    const { tileData, tileDescriptors } = sliceStudyInputsForTile(ingested, tile);
    const preview: InfrastructureRenderPreviewResult | null = tileDescriptors
      ? {
          options: ingested.infrastructureRenderOptions,
          graph: ingested.previewMeta.graph,
          descriptors: tileDescriptors,
          validation: ingested.previewMeta.validation,
          timing: ingested.previewMeta.timing,
        }
      : null;

    const builder = new GeometryBuilder({
      initialCameraZoom: options?.initialCameraZoom ?? 1.0,
      infrastructureRenderOptions: ingested.infrastructureRenderOptions,
      infrastructureRenderPreview: preview,
      tileClipBounds: tile.localBounds,
      maxSceneTrees: options?.maxSceneTreesPerTile ?? 50000,
      precomputedGlobalPlans: ingested.precomputedGlobalPlans,
    });

    const scene = builder.buildScene(tileData, theme);
    const buildTimeMs = Number((performance.now() - tTile0).toFixed(2));
    if (buildTimeMs > maxTileBuildTimeMs) maxTileBuildTimeMs = buildTimeMs;

    const memNow = captureProcessMemorySnapshot();
    peakMemory = mergeProcessMemoryPeak(peakMemory, memNow);

    builtTiles.push({
      tile,
      scene,
      buildTimeMs,
      inputCounts: {
        buildings: tileData.buildings.length,
        roads: tileData.roads.length,
        railways: tileData.railways.length,
        landuse: tileData.landuse.length,
        parks: tileData.parks.length,
        waterBodies: tileData.waterBodies.length,
        linearWaterways: tileData.linearWaterways.length,
        barriers: tileData.barriers.length,
        landmarks: tileData.landmarks.length,
      },
    });
  }

  const totalBuildTimeMs = Number((performance.now() - tAll0).toFixed(2));
  const avgTileBuildTimeMs =
    builtTiles.length > 0
      ? Number(
          (
            builtTiles.reduce((sum, t) => sum + t.buildTimeMs, 0) / builtTiles.length
          ).toFixed(2)
        )
      : 0;

  const memoryAfterAllTiles = captureProcessMemorySnapshot();
  peakMemory = mergeProcessMemoryPeak(peakMemory, memoryAfterAllTiles);

  return {
    grid: ingested.grid,
    tiles: builtTiles,
    collarAudit,
    totalBuildTimeMs,
    maxTileBuildTimeMs,
    avgTileBuildTimeMs,
    peakMemory,
    memoryAfterAllTiles,
    dispose: () => {
      for (const entry of builtTiles) {
        entry.scene.dispose();
      }
    },
  };
}
