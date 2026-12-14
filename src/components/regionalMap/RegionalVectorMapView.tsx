import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import 'ol/ol.css';
import OlMap from 'ol/Map.js';
import View from 'ol/View.js';
import Feature from 'ol/Feature.js';
import Point from 'ol/geom/Point.js';
import LineString from 'ol/geom/LineString.js';
import Polygon from 'ol/geom/Polygon.js';
import type Geometry from 'ol/geom/Geometry.js';
import VectorLayer from 'ol/layer/Vector.js';
import VectorImageLayer from 'ol/layer/VectorImage.js';
import VectorSource from 'ol/source/Vector.js';
import { getCenter as getExtentCenter, isEmpty as isExtentEmpty } from 'ol/extent.js';
import { Draw, Modify, defaults as defaultInteractions } from 'ol/interaction.js';
import ScaleLine from 'ol/control/ScaleLine.js';
import {
  AlertTriangle,
  ArrowLeft,
  Compass,
  Crosshair,
  Eye,
  EyeOff,
  Layers,
  MapPin,
  Maximize2,
  Minus,
  MousePointerClick,
  Pause,
  Pentagon,
  Play,
  Plus,
  RefreshCw,
  Route,
  ShieldAlert,
  StepForward,
  Truck,
  X,
} from 'lucide-react';
import {
  REGIONAL_VECTOR_LAYER_IDS,
  REGIONAL_VECTOR_LAYER_SPEC_BY_ID,
  utmToRegionalDestination,
  type EncodedRegionalVectorLayerPayload,
  type RegionalDestinationHandoff,
  type RegionalVectorFeature,
  type RegionalVectorLayerId,
  type RegionalVectorMapManifest,
} from '../../world/regionalMap/RegionalVectorMapContract';
import {
  REGIONAL_DEFAULT_MEMORY_POLICY,
  REGIONAL_V12_BASELINE_MEMORY_POLICY,
  RegionalLayerLifecycleController,
  type RegionalChunkMemoryPolicy,
  type RegionalLayerChunkStats,
  type RegionalLayerLifecycleSnapshot,
  type RegionalLayerTimingBreakdown,
  type RegionalMemoryPolicyMode,
} from '../../world/regionalMap/RegionalLayerLifecycle';
import {
  ALL_OVERLAYS_VISIBLE,
  DEFAULT_OVERLAY_VISIBILITY,
  addOperationalRoute,
  addOperationalZone,
  advanceSyntheticOverlays,
  buildOperationalRouteOverlay,
  buildOperationalZoneOverlay,
  createSyntheticOperationalOverlays,
  updateRouteWaypoints,
  updateZoneRing,
  type OperationalOverlayVisibility,
  type OperationalRoutePurpose,
  type OperationalZoneKind,
  type RegionalOperationalOverlayState,
  type SyntheticMovingUnit,
} from '../../world/regionalMap/RegionalOperationalOverlays';
import {
  decodeEncodedPayloadToOlFeatures,
  ensureUtm32NOlProjection,
  parseOsmIdentityFromFeatureId,
  regionalFeatureToOlFeature,
} from '../../world/regionalMap/RegionalMapProjectionOl';
import {
  DESTINATION_MARKER_STYLE,
  styleBuildingFootprintFeature,
  styleExtractBoundary,
  styleIntelSectorFeature,
  styleLandWaterFeature,
  styleMovingUnitFeature,
  styleOperationalRouteFeature,
  styleOperationalZoneFeature,
  styleSettlementFeature,
  styleTransportFeature,
  styleWaterFeature,
} from '../../world/regionalMap/RegionalMapStyles';
import type { UtmBox2D } from '../../world/tiling/TileGrid';
import { EPSG_25832_CODE } from '../../world/tiling/RegionalProjection';
import type { RegionalCameraSnapshot } from '../../world/dualMap/DualMapNavigationContract';

export type RegionalInteractionTool = 'select' | 'draw_route' | 'draw_zone';

export interface SelectedRegionalItem {
  domain: 'static_geography' | 'synthetic_unit' | 'synthetic_route' | 'synthetic_zone' | 'synthetic_intel' | 'coordinate_pin';
  id: string;
  title: string;
  subtitle: string;
  attributes: Array<{ label: string; value: string }>;
  isSyntheticDemo: boolean;
}

export interface RegionalMemorySample {
  supported: boolean;
  usedJsHeapMiB: number | null;
  totalJsHeapMiB: number | null;
  jsHeapLimitMiB: number | null;
}

export type RegionalContinuousPanMode = 'interactive_drag' | 'uncached_rerender';

export interface RegionalContinuousPanMetrics {
  mode: RegionalContinuousPanMode;
  resolutionMetersPerPx: number;
  durationMs: number;
  frameCount: number;
  frameIntervalsMs: number[];
  canvasRenderSamplesMs: number[];
  /** Post-interaction settled Canvas2D re-rasterization time (ms) when `mode === 'interactive_drag'`. */
  settledRerenderMs: number | null;
  peakJsHeapUsedMiB: number | null;
  memoryApiSupported: boolean;
}

export interface RegionalColdDetailZoomMetrics {
  startResolutionMetersPerPx: number;
  endResolutionMetersPerPx: number;
  totalWallMs: number;
  frameCount: number;
  frameIntervalsMs: number[];
  canvasRenderSamplesMs: number[];
  layersBefore: RegionalVectorLayerId[];
  layersAfter: RegionalVectorLayerId[];
  layersLoadedDuringRun: RegionalVectorLayerId[];
  layerTimings: Partial<Record<RegionalVectorLayerId, RegionalLayerTimingBreakdown>>;
  chunkStatsByLayer: Partial<Record<RegionalVectorLayerId, RegionalLayerChunkStats>>;
  loadedChunkCount: number;
  evictedChunkCount: number;
  failedLayers: Array<{ layerId: RegionalVectorLayerId; error: string; attempts: number }>;
  peakJsHeapUsedMiB: number | null;
  memoryApiSupported: boolean;
}

export interface RegionalVectorMapDiagnostics {
  ready: boolean;
  memoryPolicy: RegionalMemoryPolicyMode;
  sourceKind: 'sqlite_pack' | 'synthetic_fallback' | null;
  regionId: string | null;
  snapshotId: string | null;
  snapshotMode: string | null;
  fileSizeBytes: number;
  manifestLoadMs: number;
  initialOverviewLoadMs: number;
  loadedLayers: RegionalVectorLayerId[];
  loadingLayers: RegionalVectorLayerId[];
  failedLayers: Array<{ layerId: RegionalVectorLayerId; error: string; attempts: number }>;
  layerLoadTimesMs: Partial<Record<RegionalVectorLayerId, number>>;
  layerTimings: Partial<Record<RegionalVectorLayerId, RegionalLayerTimingBreakdown>>;
  chunkStatsByLayer: Partial<Record<RegionalVectorLayerId, RegionalLayerChunkStats>>;
  loadedChunkCount: number;
  evictedChunkCount: number;
  inactiveReleaseCount: number;
  reloadedChunkCount: number;
  staleChunksAbortedCount: number;
  activeEstimatedBytes: number;
  peakLoadedChunkCount: number;
  peakActiveFeatureCount: number;
  peakEstimatedBytes: number;
  loadedFeatureCount: number;
  loadedVertexCount: number;
  totalCompressedBytesLoaded: number;
  currentResolutionMetersPerPx: number;
  currentCenterUtm: [number, number];
  lastRenderMs: number;
  lastOverlayUpdateMs: number;
  syntheticUnitCount: number;
  syntheticRouteCount: number;
  syntheticZoneCount: number;
  syntheticIntelCount: number;
  overlaysEnabledCount: number;
  lastDestination: RegionalDestinationHandoff | null;
  memory: RegionalMemorySample;
}

interface RegionalVectorMapHarnessApi {
  waitUntilReady: (timeoutMs?: number) => Promise<RegionalVectorMapDiagnostics>;
  getDiagnostics: () => RegionalVectorMapDiagnostics;
  getMemorySample: () => RegionalMemorySample;
  getLoadedChunkKeys: (layerId?: RegionalVectorLayerId) => string[];
  flushInactiveReleases: () => number;
  jumpViewNoWait: (centerUtm: [number, number], resolutionMetersPerPx: number) => void;
  waitForInflight: () => Promise<void>;
  retryFailedLayers: () => Promise<void>;
  setOverlayVisibility: (
    vis: Partial<OperationalOverlayVisibility>,
    playingUnits?: boolean
  ) => Promise<void>;
  setView: (
    centerUtm: [number, number],
    resolutionMetersPerPx: number,
    options?: { waitForDetailLayers?: boolean }
  ) => Promise<void>;
  /** Synchronous Canvas2D renderSync() step cost (isolated from browser rAF pacing). */
  panStep: (dxMeters: number, dyMeters: number) => Promise<number>;
  /** Continuous requestAnimationFrame pan measurement (interactive ViewHint.INTERACTING drag or forced uncached re-render). */
  runContinuousPan: (options: {
    centerUtm: [number, number];
    resolutionMetersPerPx: number;
    durationMs?: number;
    radiusMeters?: number;
    waitForLayersFirst?: boolean;
    mode?: RegionalContinuousPanMode;
  }) => Promise<RegionalContinuousPanMetrics>;
  /** Measures rAF frame pacing & Canvas2D render samples while Playwright performs a real pointer drag. */
  startPassiveRenderCapture: () => void;
  stopPassiveRenderCapture: () => {
    frameIntervalsMs: number[];
    canvasRenderSamplesMs: number[];
    peakJsHeapUsedMiB: number | null;
    memoryApiSupported: boolean;
  };
  /** Continuous rAF zoom from overview to local detail measuring first-time layer & spatial chunk loading + frame pacing. */
  runContinuousZoomToDetail: (options: {
    centerUtm: [number, number];
    startResolutionMetersPerPx: number;
    endResolutionMetersPerPx: number;
    durationMs?: number;
    settleTimeoutMs?: number;
  }) => Promise<RegionalColdDetailZoomMetrics>;
  pickAtUtm: (utmEasting: number, utmNorthing: number) => {
    pixel: [number, number];
    roundTripUtm: [number, number];
    utmErrorMeters: number;
    destination: RegionalDestinationHandoff | null;
    pickedFeatureId: string | null;
    pickedDomain: string | null;
  };
  stepSyntheticOverlays: (deltaSeconds: number, steps: number) => {
    totalMs: number;
    avgStepMs: number;
    maxStepMs: number;
    unitCount: number;
  };
  setStressUnitCount: (count: number) => number;
  getLastDestination: () => RegionalDestinationHandoff | null;
}

declare global {
  interface Window {
    __REGIONAL_VECTOR_MAP_HARNESS__?: RegionalVectorMapHarnessApi;
  }
}

function readBrowserMemorySample(): RegionalMemorySample {
  const perf = performance as Performance & {
    memory?: {
      usedJSHeapSize?: number;
      totalJSHeapSize?: number;
      jsHeapSizeLimit?: number;
    };
  };
  const mem = perf.memory;
  if (!mem || typeof mem.usedJSHeapSize !== 'number') {
    return {
      supported: false,
      usedJsHeapMiB: null,
      totalJsHeapMiB: null,
      jsHeapLimitMiB: null,
    };
  }
  const toMiB = (b: number) => Number((b / (1024 * 1024)).toFixed(2));
  return {
    supported: true,
    usedJsHeapMiB: toMiB(mem.usedJSHeapSize),
    totalJsHeapMiB: typeof mem.totalJSHeapSize === 'number' ? toMiB(mem.totalJSHeapSize) : null,
    jsHeapLimitMiB: typeof mem.jsHeapSizeLimit === 'number' ? toMiB(mem.jsHeapSizeLimit) : null,
  };
}

export interface RegionalVectorMapViewProps {
  apiBaseUrl?: string;
  memoryPolicy?: RegionalMemoryPolicyMode;
  /** Optional saved regional camera restored on mode switch (TKT-044). */
  initialCamera?: RegionalCameraSnapshot | null;
  /** Registers a synchronous zero-overhead regional camera reader for mode switches (TKT-044). */
  onRegisterCameraReader?: (reader: (() => RegionalCameraSnapshot | null) | null) => void;
  /** Explicit workspace mode switch back to Local 3D preserving saved local camera (TKT-044). */
  onSwitchToLocal?: () => void;
  /** Explicit destination handoff into Local 3D at the selected coordinates (TKT-044). */
  onEnterLocalDestination?: (handoff: RegionalDestinationHandoff) => void;
  /** Reports regional map initialization readiness to the dual-map workspace coordinator. */
  onReadinessChange?: (status: 'loading' | 'ready' | 'failed', message?: string | null) => void;
  /** Optional cached manifest metadata used only when bounded_warm_cache policy is enabled. */
  cachedManifest?: RegionalVectorMapManifest | null;
  /** Optional callback invoked when a manifest is loaded. */
  onManifestLoaded?: (manifest: RegionalVectorMapManifest) => void;
}

function resolveRuntimeMemoryPolicy(
  propMode?: RegionalMemoryPolicyMode
): RegionalChunkMemoryPolicy {
  const params =
    typeof window !== 'undefined' ? new URLSearchParams(window.location.search) : null;
  const queryMode = params?.get('memoryPolicy')?.trim().toLowerCase();
  const mode: RegionalMemoryPolicyMode =
    propMode ?? (queryMode === 'baseline' ? 'baseline' : 'optimized');

  const base: RegionalChunkMemoryPolicy =
    mode === 'baseline'
      ? { ...REGIONAL_V12_BASELINE_MEMORY_POLICY }
      : { ...REGIONAL_DEFAULT_MEMORY_POLICY };

  // Optional diagnostic overrides (used by synthetic benchmark stress checks; default production values untouched)
  if (params && mode === 'optimized') {
    const maxChunksRaw = params.get('maxChunks');
    if (maxChunksRaw !== null) {
      const n = Number(maxChunksRaw);
      if (Number.isFinite(n) && n >= 1) base.maxLoadedChunksPerLayer = Math.round(n);
    }
    const maxFeaturesRaw = params.get('maxChunkFeatures');
    if (maxFeaturesRaw !== null) {
      const n = Number(maxFeaturesRaw);
      if (Number.isFinite(n) && n >= 100) base.maxLoadedFeaturesPerLayer = Math.round(n);
    }
    const graceRaw = params.get('chunkGraceMs');
    if (graceRaw !== null) {
      const n = Number(graceRaw);
      if (Number.isFinite(n) && n >= 0) base.inactiveChunkReleaseGraceMs = Math.round(n);
    }
  }
  return base;
}

const STATIC_LAYER_TOGGLES: ReadonlyArray<{ id: RegionalVectorLayerId; label: string }> = [
  { id: 'extract_boundary', label: 'Extract Boundary' },
  { id: 'land_water_overview', label: 'Major Land & Forests (≥ 2.5 ha)' },
  { id: 'land_regional', label: 'Regional Land & Parks (0.25–2.5 ha)' },
  { id: 'land_local', label: 'Local Parks, Grass & Parking' },
  { id: 'land_detail', label: 'Micro Land & Gardens (< 250 m²)' },
  { id: 'water_overview', label: 'Lakes, Rivers & Canals' },
  { id: 'water_regional', label: 'Water Bodies & Surface Streams' },
  { id: 'water_detail', label: 'Ponds, Ditches & Drains' },
  { id: 'transport_primary', label: 'Primary Roads & Rail' },
  { id: 'transport_secondary', label: 'Secondary Roads' },
  { id: 'transport_local', label: 'Local Streets & Service' },
  { id: 'transport_paths', label: 'Paths, Cycleways & Tracks' },
  { id: 'buildings_major', label: 'Buildings (≥ 400 m²)' },
  { id: 'buildings_detail', label: 'All Buildings (< 400 m²)' },
  { id: 'settlements_major', label: 'Settlements & Stations' },
  { id: 'settlements_minor', label: 'Districts & POIs' },
];

export const RegionalVectorMapView: React.FC<RegionalVectorMapViewProps> = ({
  apiBaseUrl = '/api/regional-map',
  memoryPolicy,
  initialCamera = null,
  onRegisterCameraReader,
  onSwitchToLocal,
  onEnterLocalDestination,
  onReadinessChange,
  cachedManifest = null,
  onManifestLoaded,
}) => {
  const mapContainerRef = useRef<HTMLDivElement | null>(null);
  const olMapRef = useRef<OlMap | null>(null);
  const initialCameraRef = useRef<RegionalCameraSnapshot | null>(initialCamera);
  const cachedManifestRef = useRef<RegionalVectorMapManifest | null>(cachedManifest);
  const onManifestLoadedRef = useRef(onManifestLoaded);
  onManifestLoadedRef.current = onManifestLoaded;
  const onReadinessChangeRef = useRef(onReadinessChange);
  onReadinessChangeRef.current = onReadinessChange;
  const resolvedMemoryPolicyRef = useRef<RegionalChunkMemoryPolicy>(
    resolveRuntimeMemoryPolicy(memoryPolicy)
  );

  // OpenLayers VectorSources separated cleanly by static geography vs dynamic synthetic state
  const staticSourcesRef = useRef<Record<RegionalVectorLayerId, VectorSource> | null>(null);
  const staticLayersRef = useRef<Record<RegionalVectorLayerId, VectorLayer<VectorSource> | VectorImageLayer<VectorSource>> | null>(null);
  const chunkFeaturesRef = useRef<Map<string, Feature<Geometry>[]>>(new Map());
  const intelSourceRef = useRef<VectorSource | null>(null);
  const zonesSourceRef = useRef<VectorSource | null>(null);
  const routesSourceRef = useRef<VectorSource | null>(null);
  const unitsSourceRef = useRef<VectorSource | null>(null);
  const destinationSourceRef = useRef<VectorSource | null>(null);

  const intelLayerRef = useRef<VectorLayer<VectorSource> | null>(null);
  const zonesLayerRef = useRef<VectorLayer<VectorSource> | null>(null);
  const routesLayerRef = useRef<VectorLayer<VectorSource> | null>(null);
  const unitsLayerRef = useRef<VectorLayer<VectorSource> | null>(null);

  const drawInteractionRef = useRef<Draw | null>(null);
  const modifyRoutesInteractionRef = useRef<Modify | null>(null);
  const modifyZonesInteractionRef = useRef<Modify | null>(null);

  const [manifest, setManifest] = useState<RegionalVectorMapManifest | null>(null);
  const manifestRef = useRef<RegionalVectorMapManifest | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [isReady, setIsReady] = useState<boolean>(false);
  const isReadyRef = useRef<boolean>(false);
  const [reloadNonce, setReloadNonce] = useState<number>(0);

  const lifecycleRef = useRef<RegionalLayerLifecycleController<Feature<Geometry>[]> | null>(null);
  const [layerSnapshot, setLayerSnapshot] = useState<RegionalLayerLifecycleSnapshot | null>(null);

  const [staticVisibility, setStaticVisibility] = useState<Record<RegionalVectorLayerId, boolean>>({
    extract_boundary: true,
    land_water_overview: true,
    land_regional: true,
    land_local: true,
    land_detail: true,
    water_overview: true,
    water_regional: true,
    water_detail: true,
    transport_primary: true,
    settlements_major: true,
    transport_secondary: true,
    transport_local: true,
    transport_paths: true,
    settlements_minor: true,
    buildings_major: true,
    buildings_detail: true,
  });

  const [overlayVisibility, setOverlayVisibility] = useState<OperationalOverlayVisibility>(
    DEFAULT_OVERLAY_VISIBILITY
  );
  const overlayVisibilityRef = useRef<OperationalOverlayVisibility>(DEFAULT_OVERLAY_VISIBILITY);
  overlayVisibilityRef.current = overlayVisibility;

  const [overlayState, setOverlayState] = useState<RegionalOperationalOverlayState | null>(null);
  const overlayStateRef = useRef<RegionalOperationalOverlayState | null>(null);

  const [activeTool, setActiveTool] = useState<RegionalInteractionTool>('select');
  const activeToolRef = useRef<RegionalInteractionTool>('select');
  activeToolRef.current = activeTool;

  const [newRoutePurpose, setNewRoutePurpose] = useState<OperationalRoutePurpose>('logistics');
  const [newZoneKind, setNewZoneKind] = useState<OperationalZoneKind>('security');
  const [isPlayingUnits, setIsPlayingUnits] = useState<boolean>(false);
  const [demoSpeedMultiplier, setDemoSpeedMultiplier] = useState<number>(20);

  const [selectedItem, setSelectedItem] = useState<SelectedRegionalItem | null>(null);
  const [lastDestination, setLastDestination] = useState<RegionalDestinationHandoff | null>(null);
  const lastDestinationRef = useRef<RegionalDestinationHandoff | null>(null);
  const [cursorUtm, setCursorUtm] = useState<[number, number] | null>(null);
  const [viewResolution, setViewResolution] = useState<number>(42);

  // Performance & diagnostics refs (read by benchmark harness without forcing React re-renders)
  const perfStatsRef = useRef({
    manifestLoadMs: 0,
    initialOverviewLoadMs: 0,
    lastRenderMs: 0,
    lastOverlayUpdateMs: 0,
  });
  const renderCaptureRef = useRef<{ active: boolean; samples: number[] }>({
    active: false,
    samples: [],
  });
  const passiveRafCaptureRef = useRef<{
    active: boolean;
    rafId: number;
    prevTs: number;
    frameIntervalsMs: number[];
    peakJsHeapUsedMiB: number | null;
    memoryApiSupported: boolean;
  }>({
    active: false,
    rafId: 0,
    prevTs: 0,
    frameIntervalsMs: [],
    peakJsHeapUsedMiB: null,
    memoryApiSupported: false,
  });

  const syncOperationalLayersFromState = useCallback(
    (state: RegionalOperationalOverlayState, selectedId: string | null = null) => {
      const t0 = performance.now();
      const intelSrc = intelSourceRef.current;
      const zonesSrc = zonesSourceRef.current;
      const routesSrc = routesSourceRef.current;
      const unitsSrc = unitsSourceRef.current;
      if (!intelSrc || !zonesSrc || !routesSrc || !unitsSrc) return;

      intelSrc.clear(true);
      for (const sec of state.intelSectors) {
        const f = new Feature<Geometry>({ geometry: new Polygon([sec.ringUtm]) });
        f.setId(sec.id);
        f.setProperties({
          featureDomain: 'synthetic_intel',
          featureId: sec.id,
          sectorName: sec.sectorName,
          intelStatus: sec.status,
          areaSqKm: sec.areaSqKm,
          observationAgeHours: sec.observationAgeHours,
          confidenceLabel: sec.confidenceLabel,
          summary: sec.summary,
          isSyntheticDemo: true,
        });
        intelSrc.addFeature(f);
      }

      zonesSrc.clear(true);
      for (const zone of state.zones) {
        const f = new Feature<Geometry>({ geometry: new Polygon([zone.ringUtm]) });
        f.setId(zone.id);
        f.setProperties({
          featureDomain: 'synthetic_zone',
          featureId: zone.id,
          name: zone.name,
          zoneKind: zone.kind,
          areaSqKm: zone.areaSqKm,
          notes: zone.notes,
          isSelected: zone.id === selectedId,
          isSyntheticDemo: true,
        });
        zonesSrc.addFeature(f);
      }

      routesSrc.clear(true);
      for (const route of state.routes) {
        const f = new Feature<Geometry>({ geometry: new LineString(route.waypointsUtm) });
        f.setId(route.id);
        f.setProperties({
          featureDomain: 'synthetic_route',
          featureId: route.id,
          name: route.name,
          routePurpose: route.purpose,
          lengthMeters: route.lengthMeters,
          assumedSpeedKmh: route.assumedSpeedKmh,
          estimatedDurationMin: route.estimatedDurationMin,
          notes: route.notes,
          isSelected: route.id === selectedId,
          isSyntheticDemo: true,
        });
        routesSrc.addFeature(f);
      }

      unitsSrc.clear(true);
      for (const unit of state.units) {
        const f = new Feature<Geometry>({ geometry: new Point(unit.positionUtm) });
        f.setId(unit.id);
        f.setProperties({
          featureDomain: 'synthetic_unit',
          featureId: unit.id,
          label: unit.label,
          unitKind: unit.kind,
          headingRad: unit.headingRad,
          speedMetersPerSec: unit.speedMetersPerSec,
          statusNote: unit.statusNote,
          isSelected: unit.id === selectedId,
          isSyntheticDemo: true,
        });
        unitsSrc.addFeature(f);
      }

      perfStatsRef.current.lastOverlayUpdateMs = Number((performance.now() - t0).toFixed(3));
    },
    []
  );

  // Fast incremental update for moving units only (avoids rebuilding static/route/zone layers at 30–60 Hz)
  const syncMovingUnitsFast = useCallback((units: readonly SyntheticMovingUnit[]) => {
    const t0 = performance.now();
    const unitsSrc = unitsSourceRef.current;
    if (!unitsSrc) return;

    const existingCount = unitsSrc.getFeatures().length;
    if (existingCount !== units.length) {
      unitsSrc.clear(true);
      for (const unit of units) {
        const f = new Feature<Geometry>({ geometry: new Point(unit.positionUtm) });
        f.setId(unit.id);
        f.setProperties({
          featureDomain: 'synthetic_unit',
          featureId: unit.id,
          label: unit.label,
          unitKind: unit.kind,
          headingRad: unit.headingRad,
          speedMetersPerSec: unit.speedMetersPerSec,
          statusNote: unit.statusNote,
          isSyntheticDemo: true,
        });
        unitsSrc.addFeature(f);
      }
    } else {
      for (const unit of units) {
        const feat = unitsSrc.getFeatureById(unit.id);
        if (!feat) continue;
        const geom = feat.getGeometry() as Point | undefined;
        if (geom) {
          geom.setCoordinates(unit.positionUtm);
        }
        feat.set('headingRad', unit.headingRad, true);
      }
      unitsSrc.changed();
    }

    perfStatsRef.current.lastOverlayUpdateMs = Number((performance.now() - t0).toFixed(3));
  }, []);

  const handleRetryLayer = useCallback((layerId: RegionalVectorLayerId) => {
    void lifecycleRef.current?.retryLayer(layerId);
  }, []);

  const handleRetryFailedLayers = useCallback(() => {
    void lifecycleRef.current?.retryFailedLayers();
  }, []);

  const setDestinationMarker = useCallback(
    (
      utmEasting: number,
      utmNorthing: number,
      selectedFeature?: Pick<
        RegionalVectorFeature,
        'id' | 'name' | 'kind' | 'osmType' | 'osmId'
      > | null
    ): RegionalDestinationHandoff | null => {
      const activeManifest = manifestRef.current;
      if (!activeManifest) return null;

      const dest = utmToRegionalDestination({
        utmEasting,
        utmNorthing,
        metadata: activeManifest.metadata,
        selectedFeature: selectedFeature ?? null,
      });

      const destSrc = destinationSourceRef.current;
      if (destSrc) {
        destSrc.clear(true);
        const pin = new Feature<Geometry>({ geometry: new Point([utmEasting, utmNorthing]) });
        pin.setId('regional-destination-pin');
        destSrc.addFeature(pin);
      }

      lastDestinationRef.current = dest;
      setLastDestination(dest);
      return dest;
    },
    []
  );

  const inspectHitAtCoordinate = useCallback(
    (
      pixel: [number, number],
      coordinateUtm: [number, number]
    ): {
      destination: RegionalDestinationHandoff | null;
      pickedFeatureId: string | null;
      pickedDomain: string | null;
    } => {
      const map = olMapRef.current;
      if (!map) {
        return { destination: null, pickedFeatureId: null, pickedDomain: null };
      }

      let bestFeature: Feature<Geometry> | null = null;
      let bestLayerId: string = '';
      const priorityOrder: Record<string, number> = {
        synthetic_unit: 5,
        synthetic_route: 4,
        synthetic_zone: 3,
        static_geography: 2,
        synthetic_intel: 1,
      };
      let bestPriority = -1;

      map.forEachFeatureAtPixel(
        pixel,
        (f, layer) => {
          const feat = f as Feature<Geometry>;
          const layerTag = layer ? String(layer.get('regionalLayerId') ?? '') : '';
          const domain = String(
            feat.get('featureDomain') ?? (layerTag ? 'static_geography' : '')
          );
          const prio = priorityOrder[domain] ?? 0;
          if (prio > bestPriority) {
            bestPriority = prio;
            bestFeature = feat;
            bestLayerId = layerTag;
          }
          return false;
        },
        { hitTolerance: 6 }
      );

      if (!bestFeature) {
        const dest = setDestinationMarker(coordinateUtm[0], coordinateUtm[1], null);
        setSelectedItem({
          domain: 'coordinate_pin',
          id: dest ? dest.tileId : 'pin',
          title: 'Geographic Destination',
          subtitle: 'EPSG:25832 Coordinate Selection',
          isSyntheticDemo: false,
          attributes: dest
            ? [
                { label: 'UTM Easting', value: `${dest.utmEasting.toFixed(1)} m` },
                { label: 'UTM Northing', value: `${dest.utmNorthing.toFixed(1)} m` },
                { label: 'WGS84', value: `${dest.lat.toFixed(5)}°N, ${dest.lon.toFixed(5)}°E` },
                { label: '3D Local (x, z)', value: `${dest.worldX.toFixed(1)} m, ${dest.worldZ.toFixed(1)} m` },
                { label: '1,024 m Tile', value: `${dest.tileId} (${dest.withinRegionGrid ? 'in grid' : 'outside grid'})` },
              ]
            : [],
        });
        return { destination: dest, pickedFeatureId: null, pickedDomain: 'coordinate_pin' };
      }

      const feat = bestFeature as Feature<Geometry>;
      const domain = String(feat.get('featureDomain') ?? 'static_geography');
      const featureId = String(feat.get('featureId') ?? feat.getId() ?? 'unknown');

      if (domain === 'static_geography') {
        let anchor = feat.get('anchorUtm') as [number, number] | undefined;
        if (!anchor) {
          const geom = feat.getGeometry();
          const ext = geom ? geom.getExtent() : null;
          if (ext && !isExtentEmpty(ext)) {
            const c = getExtentCenter(ext);
            anchor = [c[0], c[1]];
          } else {
            anchor = coordinateUtm;
          }
        }
        const name = (feat.get('name') as string | null) ?? null;
        const ref = (feat.get('ref') as string | null) ?? null;
        const kind = String(feat.get('kind') ?? 'feature');
        const parsedOsm = parseOsmIdentityFromFeatureId(featureId);
        const osmType =
          (feat.get('osmType') as RegionalVectorFeature['osmType'] | undefined) ??
          parsedOsm.osmType;
        const rawOsmId = feat.get('osmId');
        const osmId = typeof rawOsmId === 'number' ? rawOsmId : parsedOsm.osmId;
        const layerLabel = String(feat.get('layerId') ?? bestLayerId ?? '');
        const dest = setDestinationMarker(coordinateUtm[0], coordinateUtm[1], {
          id: featureId,
          name: name ?? ref ?? undefined,
          kind,
          osmType,
          osmId,
        });
        const attrs: Array<{ label: string; value: string }> = [
          { label: 'Stable Feature ID', value: featureId },
          { label: 'Category', value: kind.replace(/_/g, ' ') },
          { label: 'Layer', value: layerLabel },
        ];
        if (ref) attrs.push({ label: 'Route Ref', value: ref });
        const placement = feat.get('placement') as string | undefined;
        const gradeLayer = feat.get('layer') as number | undefined;
        if (placement) {
          const placementLabel =
            placement === 'elevated'
              ? 'Bridge / Elevated'
              : placement === 'underground_tunnel'
                ? 'Tunnel / Underground'
                : placement === 'covered_passage'
                  ? 'Covered Passage'
                  : placement === 'open_cutting'
                    ? 'Open Cutting'
                    : placement.replace(/_/g, ' ');
          attrs.push({
            label: 'Grade Separation',
            value:
              typeof gradeLayer === 'number' && gradeLayer !== 0
                ? `${placementLabel} (layer ${gradeLayer > 0 ? `+${gradeLayer}` : gradeLayer})`
                : placementLabel,
          });
        } else if (typeof gradeLayer === 'number' && gradeLayer !== 0) {
          attrs.push({
            label: 'OSM Layer',
            value: gradeLayer > 0 ? `+${gradeLayer}` : String(gradeLayer),
          });
        }
        if (feat.get('intermittent') === 'yes') {
          attrs.push({
            label: 'Hydrology',
            value: 'Intermittent / Seasonal',
          });
        }
        if (feat.get('areaSqMeters')) {
          const sqm = Number(feat.get('areaSqMeters'));
          attrs.push({
            label: 'Area',
            value: sqm >= 10_000 ? `${(sqm / 10_000).toFixed(2)} ha` : `${Math.round(sqm)} m²`,
          });
        }
        if (feat.get('lengthMeters')) {
          const meters = Number(feat.get('lengthMeters'));
          attrs.push({
            label: 'Segment Length',
            value: meters >= 1_000 ? `${(meters / 1000).toFixed(2)} km` : `${Math.round(meters)} m`,
          });
        }
        attrs.push({
          label: 'Feature Anchor UTM',
          value: `${anchor[0].toFixed(1)} E, ${anchor[1].toFixed(1)} N`,
        });
        attrs.push({
          label: 'Geometry Policy',
          value: 'Generalized Display (Non-Authoritative)',
        });
        setSelectedItem({
          domain: 'static_geography',
          id: featureId,
          title: name ?? ref ?? kind.replace(/_/g, ' '),
          subtitle: `OSM ${osmType} #${osmId}`,
          isSyntheticDemo: false,
          attributes: attrs,
        });
        return { destination: dest, pickedFeatureId: featureId, pickedDomain: domain };
      }

      if (domain === 'synthetic_unit') {
        const dest = setDestinationMarker(coordinateUtm[0], coordinateUtm[1], null);
        setSelectedItem({
          domain: 'synthetic_unit',
          id: featureId,
          title: String(feat.get('label') ?? featureId),
          subtitle: 'Synthetic Moving Operational Symbol',
          isSyntheticDemo: true,
          attributes: [
            { label: 'Unit Type', value: String(feat.get('unitKind') ?? '').replace(/_/g, ' ') },
            {
              label: 'Demo Speed',
              value: `${(Number(feat.get('speedMetersPerSec') ?? 0) * 3.6).toFixed(1)} km/h`,
            },
            { label: 'Status', value: String(feat.get('statusNote') ?? '') },
            { label: 'Authority', value: 'Synthetic Demo — Not Live Simulation' },
          ],
        });
        return { destination: dest, pickedFeatureId: featureId, pickedDomain: domain };
      }

      if (domain === 'synthetic_route') {
        const dest = setDestinationMarker(coordinateUtm[0], coordinateUtm[1], null);
        setSelectedItem({
          domain: 'synthetic_route',
          id: featureId,
          title: String(feat.get('name') ?? featureId),
          subtitle: 'Synthetic Planned Route Overlay',
          isSyntheticDemo: true,
          attributes: [
            { label: 'Purpose', value: String(feat.get('routePurpose') ?? '') },
            {
              label: 'Corridor Length',
              value: `${(Number(feat.get('lengthMeters') ?? 0) / 1000).toFixed(2)} km`,
            },
            {
              label: 'Demo Duration Est.',
              value: `${Number(feat.get('estimatedDurationMin') ?? 0).toFixed(1)} min @ ${Number(feat.get('assumedSpeedKmh') ?? 30)} km/h`,
            },
            { label: 'Editing', value: 'Drag vertices directly on map to edit waypoints' },
          ],
        });
        return { destination: dest, pickedFeatureId: featureId, pickedDomain: domain };
      }

      if (domain === 'synthetic_zone') {
        const dest = setDestinationMarker(coordinateUtm[0], coordinateUtm[1], null);
        setSelectedItem({
          domain: 'synthetic_zone',
          id: featureId,
          title: String(feat.get('name') ?? featureId),
          subtitle: 'Synthetic Area Planning Polygon',
          isSyntheticDemo: true,
          attributes: [
            { label: 'Zone Role', value: String(feat.get('zoneKind') ?? '') },
            { label: 'Area', value: `${Number(feat.get('areaSqKm') ?? 0).toFixed(2)} km²` },
            { label: 'Notes', value: String(feat.get('notes') ?? '') },
            { label: 'Editing', value: 'Drag polygon vertices directly on map to reshape' },
          ],
        });
        return { destination: dest, pickedFeatureId: featureId, pickedDomain: domain };
      }

      // synthetic_intel
      const dest = setDestinationMarker(coordinateUtm[0], coordinateUtm[1], null);
      const age = feat.get('observationAgeHours');
      setSelectedItem({
        domain: 'synthetic_intel',
        id: featureId,
        title: String(feat.get('sectorName') ?? featureId),
        subtitle: 'Synthetic Player Intelligence Sector',
        isSyntheticDemo: true,
        attributes: [
          { label: 'Intel State', value: String(feat.get('confidenceLabel') ?? '') },
          {
            label: 'Observation Age',
            value: typeof age === 'number' ? `${age.toFixed(1)} hours` : 'Never scouted',
          },
          { label: 'Area', value: `${Number(feat.get('areaSqKm') ?? 0).toFixed(2)} km²` },
          { label: 'Separation', value: 'Decoupled from static OSM geography' },
        ],
      });
      return { destination: dest, pickedFeatureId: featureId, pickedDomain: domain };
    },
    [setDestinationMarker]
  );

  // Initialize OpenLayers map, load offline manifest & overview layers (session-scoped lifecycle)
  useEffect(() => {
    let disposed = false;
    const manifestAbortController = new AbortController();
    const container = mapContainerRef.current;
    if (!container) return;

    setLoadError(null);
    setIsReady(false);
    isReadyRef.current = false;
    setManifest(null);
    manifestRef.current = null;
    setLayerSnapshot(null);
    perfStatsRef.current = {
      manifestLoadMs: 0,
      initialOverviewLoadMs: 0,
      lastRenderMs: 0,
      lastOverlayUpdateMs: 0,
    };

    const utmProjection = ensureUtm32NOlProjection();
    chunkFeaturesRef.current.clear();

    const staticSources: Record<RegionalVectorLayerId, VectorSource> = {
      extract_boundary: new VectorSource(),
      land_water_overview: new VectorSource(),
      land_regional: new VectorSource(),
      land_local: new VectorSource(),
      land_detail: new VectorSource(),
      water_overview: new VectorSource(),
      water_regional: new VectorSource(),
      water_detail: new VectorSource(),
      transport_primary: new VectorSource(),
      settlements_major: new VectorSource(),
      transport_secondary: new VectorSource(),
      transport_local: new VectorSource(),
      transport_paths: new VectorSource(),
      settlements_minor: new VectorSource(),
      buildings_major: new VectorSource(),
      buildings_detail: new VectorSource(),
    };
    staticSourcesRef.current = staticSources;

    // Deterministic TKT-050 Regional 2D drawing stack:
    // 1. Broad functional land-use backgrounds & overview ground cover (`land_water_overview`: 4, `land_regional`: 6, `land_local`: 8, `land_detail`: 10)
    // 2. Water bodies & linear surface waterways (`water_overview`: 13, `water_regional`: 14, `water_detail`: 15)
    // 3. Transport infrastructure (`transport_paths`: 20, `transport_local`: 22, `transport_secondary`: 24, `transport_primary`: 26)
    // 4. Physical building footprints (`buildings_major`: 32, `buildings_detail`: 34)
    // 5. Map annotations & operational overlays (`settlements_minor`: 42, `settlements_major`: 45, overlays: 50–75)
    // Within each land layer, `styleLandWaterFeature` orders `broad_landuse` < `ground_cover` < `paved_civic` (< legacy `water_body`).
    const extractLayer = new VectorImageLayer({
      source: staticSources.extract_boundary,
      style: styleExtractBoundary,
      imageRatio: 1.25,
      zIndex: 2,
    });
    const landWaterLayer = new VectorImageLayer({
      source: staticSources.land_water_overview,
      style: styleLandWaterFeature,
      imageRatio: 1.25,
      zIndex: 4,
    });
    const landRegionalLayer = new VectorImageLayer({
      source: staticSources.land_regional,
      style: styleLandWaterFeature,
      maxResolution: REGIONAL_VECTOR_LAYER_SPEC_BY_ID.land_regional.maxResolutionMetersPerPx ?? undefined,
      imageRatio: 1.25,
      zIndex: 6,
    });
    const landLocalLayer = new VectorImageLayer({
      source: staticSources.land_local,
      style: styleLandWaterFeature,
      maxResolution: REGIONAL_VECTOR_LAYER_SPEC_BY_ID.land_local.maxResolutionMetersPerPx ?? undefined,
      imageRatio: 1.25,
      zIndex: 8,
    });
    const landDetailLayer = new VectorImageLayer({
      source: staticSources.land_detail,
      style: styleLandWaterFeature,
      maxResolution: REGIONAL_VECTOR_LAYER_SPEC_BY_ID.land_detail.maxResolutionMetersPerPx ?? undefined,
      imageRatio: 1.25,
      zIndex: 10,
    });
    const waterOverviewLayer = new VectorImageLayer({
      source: staticSources.water_overview,
      style: styleWaterFeature,
      imageRatio: 1.25,
      zIndex: 13,
    });
    const waterRegionalLayer = new VectorImageLayer({
      source: staticSources.water_regional,
      style: styleWaterFeature,
      maxResolution: REGIONAL_VECTOR_LAYER_SPEC_BY_ID.water_regional.maxResolutionMetersPerPx ?? undefined,
      imageRatio: 1.25,
      zIndex: 14,
    });
    const waterDetailLayer = new VectorImageLayer({
      source: staticSources.water_detail,
      style: styleWaterFeature,
      maxResolution: REGIONAL_VECTOR_LAYER_SPEC_BY_ID.water_detail.maxResolutionMetersPerPx ?? undefined,
      imageRatio: 1.25,
      zIndex: 15,
    });
    const transportPathsLayer = new VectorImageLayer({
      source: staticSources.transport_paths,
      style: styleTransportFeature,
      maxResolution: REGIONAL_VECTOR_LAYER_SPEC_BY_ID.transport_paths.maxResolutionMetersPerPx ?? undefined,
      imageRatio: 1.25,
      zIndex: 20,
    });
    const transportLocalLayer = new VectorImageLayer({
      source: staticSources.transport_local,
      style: styleTransportFeature,
      maxResolution: REGIONAL_VECTOR_LAYER_SPEC_BY_ID.transport_local.maxResolutionMetersPerPx ?? undefined,
      imageRatio: 1.25,
      zIndex: 22,
    });
    const transportSecondaryLayer = new VectorImageLayer({
      source: staticSources.transport_secondary,
      style: styleTransportFeature,
      maxResolution: REGIONAL_VECTOR_LAYER_SPEC_BY_ID.transport_secondary.maxResolutionMetersPerPx ?? undefined,
      imageRatio: 1.25,
      zIndex: 24,
    });
    const transportPrimaryLayer = new VectorImageLayer({
      source: staticSources.transport_primary,
      style: styleTransportFeature,
      imageRatio: 1.25,
      zIndex: 26,
    });
    const buildingsMajorLayer = new VectorImageLayer({
      source: staticSources.buildings_major,
      style: styleBuildingFootprintFeature,
      maxResolution: REGIONAL_VECTOR_LAYER_SPEC_BY_ID.buildings_major.maxResolutionMetersPerPx ?? undefined,
      imageRatio: 1.25,
      zIndex: 32,
    });
    const buildingsDetailLayer = new VectorImageLayer({
      source: staticSources.buildings_detail,
      style: styleBuildingFootprintFeature,
      maxResolution: REGIONAL_VECTOR_LAYER_SPEC_BY_ID.buildings_detail.maxResolutionMetersPerPx ?? undefined,
      imageRatio: 1.25,
      zIndex: 34,
    });
    const settlementsMinorLayer = new VectorLayer({
      source: staticSources.settlements_minor,
      style: styleSettlementFeature,
      declutter: true,
      maxResolution: REGIONAL_VECTOR_LAYER_SPEC_BY_ID.settlements_minor.maxResolutionMetersPerPx ?? undefined,
      zIndex: 42,
    });
    const settlementsMajorLayer = new VectorLayer({
      source: staticSources.settlements_major,
      style: styleSettlementFeature,
      declutter: true,
      zIndex: 45,
    });

    const staticLayerMap: Record<
      RegionalVectorLayerId,
      VectorLayer<VectorSource> | VectorImageLayer<VectorSource>
    > = {
      extract_boundary: extractLayer,
      land_water_overview: landWaterLayer,
      land_regional: landRegionalLayer,
      land_local: landLocalLayer,
      land_detail: landDetailLayer,
      water_overview: waterOverviewLayer,
      water_regional: waterRegionalLayer,
      water_detail: waterDetailLayer,
      transport_primary: transportPrimaryLayer,
      settlements_major: settlementsMajorLayer,
      transport_secondary: transportSecondaryLayer,
      transport_local: transportLocalLayer,
      transport_paths: transportPathsLayer,
      settlements_minor: settlementsMinorLayer,
      buildings_major: buildingsMajorLayer,
      buildings_detail: buildingsDetailLayer,
    };
    for (const id of REGIONAL_VECTOR_LAYER_IDS) {
      staticLayerMap[id].set('regionalLayerId', id);
    }
    staticLayersRef.current = staticLayerMap;

    // Dynamic operational overlay layers (strictly decoupled from static geography; default OFF for clean geography)
    const intelSource = new VectorSource();
    const zonesSource = new VectorSource();
    const routesSource = new VectorSource();
    const unitsSource = new VectorSource();
    const destinationSource = new VectorSource();

    intelSourceRef.current = intelSource;
    zonesSourceRef.current = zonesSource;
    routesSourceRef.current = routesSource;
    unitsSourceRef.current = unitsSource;
    destinationSourceRef.current = destinationSource;

    const intelLayer = new VectorLayer({
      source: intelSource,
      style: styleIntelSectorFeature,
      visible: overlayVisibilityRef.current.showIntel,
      zIndex: 17,
    });
    const zonesLayer = new VectorLayer({
      source: zonesSource,
      style: styleOperationalZoneFeature,
      visible: overlayVisibilityRef.current.showZones,
      zIndex: 50,
    });
    const routesLayer = new VectorLayer({
      source: routesSource,
      style: styleOperationalRouteFeature,
      visible: overlayVisibilityRef.current.showRoutes,
      zIndex: 55,
    });
    const unitsLayer = new VectorLayer({
      source: unitsSource,
      style: styleMovingUnitFeature,
      visible: overlayVisibilityRef.current.showUnits,
      zIndex: 65,
    });
    const destinationLayer = new VectorLayer({
      source: destinationSource,
      style: DESTINATION_MARKER_STYLE,
      zIndex: 75,
    });

    intelLayerRef.current = intelLayer;
    zonesLayerRef.current = zonesLayer;
    routesLayerRef.current = routesLayer;
    unitsLayerRef.current = unitsLayer;

    const map = new OlMap({
      target: container,
      controls: [new ScaleLine({ units: 'metric', bar: false })],
      interactions: defaultInteractions({
        altShiftDragRotate: false,
        pinchRotate: false,
      }),
      layers: [
        extractLayer,
        landWaterLayer,
        landRegionalLayer,
        landLocalLayer,
        landDetailLayer,
        waterOverviewLayer,
        waterRegionalLayer,
        waterDetailLayer,
        intelLayer,
        transportPathsLayer,
        transportLocalLayer,
        transportSecondaryLayer,
        transportPrimaryLayer,
        buildingsMajorLayer,
        buildingsDetailLayer,
        settlementsMinorLayer,
        settlementsMajorLayer,
        zonesLayer,
        routesLayer,
        unitsLayer,
        destinationLayer,
      ],
      view: new View({
        projection: utmProjection,
        center: [345_088, 5_794_816],
        resolution: 42,
        minResolution: 1.0,
        maxResolution: 180,
      }),
    });

    olMapRef.current = map;

    const readViewportUtmBounds = (): UtmBox2D | null => {
      const view = map.getView();
      const size = map.getSize();
      if (!size || size[0] <= 0 || size[1] <= 0) return null;
      const ext = view.calculateExtent(size);
      if (!ext || !Number.isFinite(ext[0]) || !Number.isFinite(ext[2])) return null;
      return {
        minEasting: ext[0],
        minNorthing: ext[1],
        maxEasting: ext[2],
        maxNorthing: ext[3],
      };
    };

    const syncViewportDetailLayers = () => {
      const controller = lifecycleRef.current;
      if (!controller || controller.isDisposed()) return;
      const res = map.getView().getResolution();
      if (typeof res !== 'number' || !Number.isFinite(res)) return;
      void controller.ensureForViewport(res, readViewportUtmBounds());
    };

    // Interactive vertex modification for routes & zones (active during select mode)
    const modifyRoutes = new Modify({ source: routesSource });
    modifyRoutes.on('modifyend', () => {
      const current = overlayStateRef.current;
      if (!current) return;
      let next = current;
      for (const f of routesSource.getFeatures()) {
        const id = String(f.getId() ?? '');
        const geom = f.getGeometry() as LineString | undefined;
        if (id && geom) {
          const coords = geom.getCoordinates().map((c): [number, number] => [c[0], c[1]]);
          next = updateRouteWaypoints(next, id, coords);
        }
      }
      overlayStateRef.current = next;
      setOverlayState(next);
    });

    const modifyZones = new Modify({ source: zonesSource });
    modifyZones.on('modifyend', () => {
      const current = overlayStateRef.current;
      if (!current) return;
      let next = current;
      for (const f of zonesSource.getFeatures()) {
        const id = String(f.getId() ?? '');
        const geom = f.getGeometry() as Polygon | undefined;
        if (id && geom) {
          const ring = geom.getCoordinates()[0]?.map((c): [number, number] => [c[0], c[1]]) ?? [];
          if (ring.length >= 4) {
            next = updateZoneRing(next, id, ring);
          }
        }
      }
      overlayStateRef.current = next;
      setOverlayState(next);
    });

    map.addInteraction(modifyRoutes);
    map.addInteraction(modifyZones);
    modifyRoutesInteractionRef.current = modifyRoutes;
    modifyZonesInteractionRef.current = modifyZones;

    let renderStartMs = 0;
    const markRenderStart = () => {
      if (renderStartMs === 0) {
        renderStartMs = performance.now();
      }
    };
    landWaterLayer.on('prerender', markRenderStart);
    extractLayer.on('prerender', markRenderStart);
    map.on('postrender', () => {
      if (renderStartMs > 0) {
        const renderMs = Number((performance.now() - renderStartMs).toFixed(3));
        perfStatsRef.current.lastRenderMs = renderMs;
        if (renderCaptureRef.current.active) {
          renderCaptureRef.current.samples.push(renderMs);
        }
        renderStartMs = 0;
      }
    });

    map.on('pointermove', (evt) => {
      if (evt.dragging) return;
      const coord = evt.coordinate;
      if (coord && coord.length >= 2) {
        setCursorUtm([coord[0], coord[1]]);
      }
    });

    map.on('singleclick', (evt) => {
      if (activeToolRef.current !== 'select') return;
      const coord = evt.coordinate;
      const pixel = evt.pixel;
      if (coord && pixel) {
        inspectHitAtCoordinate([pixel[0], pixel[1]], [coord[0], coord[1]]);
      }
    });

    map.getView().on('change:resolution', () => {
      const res = map.getView().getResolution();
      if (typeof res === 'number' && Number.isFinite(res)) {
        setViewResolution(res);
        syncViewportDetailLayers();
      }
    });

    // Stream spatial chunks intersecting the settled viewport after panning or zooming
    map.on('moveend', () => {
      syncViewportDetailLayers();
    });

    // Fetch offline manifest (or reuse opt-in bounded warm manifest metadata) and initial overview layers
    onReadinessChangeRef.current?.('loading', 'Loading regional vector map...');
    (async () => {
      try {
        const tManifest0 = performance.now();
        let loadedManifest: RegionalVectorMapManifest;
        if (cachedManifestRef.current) {
          loadedManifest = cachedManifestRef.current;
        } else {
          const res = await fetch(`${apiBaseUrl.replace(/\/+$/, '')}/manifest`, {
            signal: manifestAbortController.signal,
          });
          if (!res.ok) {
            const text = await res.text();
            throw new Error(`Manifest HTTP ${res.status}: ${text}`);
          }
          loadedManifest = (await res.json()) as RegionalVectorMapManifest;
        }
        if (disposed || manifestAbortController.signal.aborted) return;

        perfStatsRef.current.manifestLoadMs = Number((performance.now() - tManifest0).toFixed(2));
        manifestRef.current = loadedManifest;
        setManifest(loadedManifest);
        onManifestLoadedRef.current?.(loadedManifest);

        const activePolicy = resolveRuntimeMemoryPolicy(memoryPolicy);
        resolvedMemoryPolicyRef.current = activePolicy;

        const controller = new RegionalLayerLifecycleController<Feature<Geometry>[]>({
          manifest: loadedManifest,
          maxLoadedChunksPerLayer: activePolicy.maxLoadedChunksPerLayer,
          maxLoadedFeaturesPerLayer: activePolicy.maxLoadedFeaturesPerLayer,
          maxEstimatedBytesPerLayer: activePolicy.maxEstimatedBytesPerLayer,
          maxTotalLoadedChunks: activePolicy.maxTotalLoadedChunks,
          maxTotalLoadedFeatures: activePolicy.maxTotalLoadedFeatures,
          maxTotalEstimatedBytes: activePolicy.maxTotalEstimatedBytes,
          inactiveChunkReleaseGraceMs: activePolicy.inactiveChunkReleaseGraceMs,
          maxConcurrentChunkLoads: activePolicy.maxConcurrentChunkLoads,
          cancelStaleChunkRequests: activePolicy.cancelStaleChunkRequests,
          fetchLayerPayload: async (url, layerId, signal) => {
            const layerRes = await fetch(url, { signal });
            if (!layerRes.ok) {
              throw new Error(`HTTP ${layerRes.status} loading regional layer "${layerId}"`);
            }
            return (await layerRes.json()) as EncodedRegionalVectorLayerPayload;
          },
          ...(activePolicy.compactOlFeatures
            ? {
                convertEncodedPayload: (encoded) => {
                  const res = decodeEncodedPayloadToOlFeatures(encoded, { compact: true });
                  return {
                    converted: res.features,
                    featureCount: res.featureCount,
                    vertexCount: res.vertexCount,
                  };
                },
              }
            : {}),
          convertFeatures: (decoded) => decoded.map(regionalFeatureToOlFeature),
          commitLayer: (layerId, olFeatures) => {
            const src = staticSources[layerId];
            if (!src) return;
            src.clear(true);
            src.addFeatures(olFeatures);
          },
          commitLayerChunk: (layerId, chunkKey, olFeatures) => {
            const src = staticSources[layerId];
            if (!src) return;
            const mapKey = `${layerId}/${chunkKey}`;
            const prev = chunkFeaturesRef.current.get(mapKey);
            if (prev && prev.length > 0) {
              src.removeFeatures(prev);
            }
            chunkFeaturesRef.current.set(mapKey, olFeatures);
            if (olFeatures.length > 0) {
              src.addFeatures(olFeatures);
            }
          },
          evictLayerChunk: (layerId, chunkKey) => {
            const src = staticSources[layerId];
            const mapKey = `${layerId}/${chunkKey}`;
            const prev = chunkFeaturesRef.current.get(mapKey);
            if (src && prev && prev.length > 0) {
              src.removeFeatures(prev);
            }
            chunkFeaturesRef.current.delete(mapKey);
          },
          clearLayerChunks: (layerId) => {
            const src = staticSources[layerId];
            if (src) {
              src.clear(true);
            }
            const prefix = `${layerId}/`;
            for (const key of Array.from(chunkFeaturesRef.current.keys())) {
              if (key.startsWith(prefix)) {
                chunkFeaturesRef.current.delete(key);
              }
            }
            staticLayersRef.current?.[layerId]?.changed();
          },
          onStateChange: (snapshot) => {
            if (!disposed) {
              setLayerSnapshot(snapshot);
            }
          },
        });
        lifecycleRef.current = controller;
        setLayerSnapshot(controller.getSnapshot());

        // Restore saved regional camera when returning from Local 3D, or fit region extent initially
        const savedCam = initialCameraRef.current;
        const b = loadedManifest.metadata.utmBounds;
        const defaultCenter: [number, number] = [
          (b.minEasting + b.maxEasting) * 0.5,
          (b.minNorthing + b.maxNorthing) * 0.5,
        ];
        const mapSize = map.getSize() ?? [1280, 720];
        const fitRes = Math.max(
          (b.maxEasting - b.minEasting) / Math.max(320, mapSize[0] * 0.9),
          (b.maxNorthing - b.minNorthing) / Math.max(240, mapSize[1] * 0.9)
        );
        const startCenter: [number, number] =
          savedCam &&
          Number.isFinite(savedCam.centerUtm[0]) &&
          Number.isFinite(savedCam.centerUtm[1])
            ? [savedCam.centerUtm[0], savedCam.centerUtm[1]]
            : defaultCenter;
        const startRes =
          savedCam && Number.isFinite(savedCam.resolutionMetersPerPx) && savedCam.resolutionMetersPerPx > 0
            ? Math.min(180, Math.max(1.0, savedCam.resolutionMetersPerPx))
            : Math.min(180, Math.max(4, fitRes));

        const tOv0 = performance.now();
        map.getView().setCenter(startCenter);
        map.getView().setResolution(startRes);
        setViewResolution(map.getView().getResolution() ?? startRes);

        // Initialize deterministic synthetic operational overlays (hidden by default for clean geography)
        const initialOverlays = createSyntheticOperationalOverlays(loadedManifest.metadata);
        overlayStateRef.current = initialOverlays;
        setOverlayState(initialOverlays);
        syncOperationalLayersFromState(initialOverlays);

        // Load overview layers in parallel (filtered by manifest availability for v1.2–v1.4 backward compatibility)
        const manifestLayerIds = new Set(loadedManifest.layers.map((l) => l.layerId));
        const candidateOverviewIds: RegionalVectorLayerId[] = [
          'extract_boundary',
          'land_water_overview',
          'water_overview',
          'transport_primary',
          'settlements_major',
        ];
        const overviewIds = candidateOverviewIds.filter((id) => manifestLayerIds.has(id));
        const outcomes = await Promise.all(overviewIds.map((id) => controller.loadLayer(id)));
        if (disposed || controller.isDisposed()) return;

        const failedOverview = outcomes.filter((o) => o.status === 'error');
        if (failedOverview.length === overviewIds.length) {
          const errMsg =
            failedOverview[0]?.error ?? 'All regional overview layers failed to load.';
          setLoadError(errMsg);
          onReadinessChangeRef.current?.('failed', errMsg);
          return;
        }

        perfStatsRef.current.initialOverviewLoadMs = Number((performance.now() - tOv0).toFixed(2));
        isReadyRef.current = true;
        setIsReady(true);
        onReadinessChangeRef.current?.('ready', null);

        // Also trigger any detail layers or spatial chunks already visible at initial viewport
        syncViewportDetailLayers();
      } catch (err) {
        const isAbort =
          err && typeof err === 'object' && (err as { name?: string }).name === 'AbortError';
        if (!disposed && !isAbort) {
          const msg = err instanceof Error ? err.message : String(err);
          setLoadError(msg);
          onReadinessChangeRef.current?.('failed', msg);
        }
      }
    })();

    return () => {
      disposed = true;
      manifestAbortController.abort();
      lifecycleRef.current?.dispose();
      lifecycleRef.current = null;
      chunkFeaturesRef.current.clear();
      if (drawInteractionRef.current) {
        map.removeInteraction(drawInteractionRef.current);
        drawInteractionRef.current = null;
      }
      if (modifyRoutesInteractionRef.current) {
        map.removeInteraction(modifyRoutesInteractionRef.current);
        modifyRoutesInteractionRef.current = null;
      }
      if (modifyZonesInteractionRef.current) {
        map.removeInteraction(modifyZonesInteractionRef.current);
        modifyZonesInteractionRef.current = null;
      }
      for (const id of REGIONAL_VECTOR_LAYER_IDS) {
        staticSources[id].clear(true);
      }
      intelSource.clear(true);
      zonesSource.clear(true);
      routesSource.clear(true);
      unitsSource.clear(true);
      destinationSource.clear(true);
      staticSourcesRef.current = null;
      staticLayersRef.current = null;
      intelSourceRef.current = null;
      zonesSourceRef.current = null;
      routesSourceRef.current = null;
      unitsSourceRef.current = null;
      destinationSourceRef.current = null;
      intelLayerRef.current = null;
      zonesLayerRef.current = null;
      routesLayerRef.current = null;
      unitsLayerRef.current = null;
      manifestRef.current = null;
      isReadyRef.current = false;
      if (passiveRafCaptureRef.current.rafId) {
        cancelAnimationFrame(passiveRafCaptureRef.current.rafId);
        passiveRafCaptureRef.current.rafId = 0;
        passiveRafCaptureRef.current.active = false;
      }
      map.setTarget(undefined);
      map.dispose();
      olMapRef.current = null;
    };
  }, [
    apiBaseUrl,
    inspectHitAtCoordinate,
    memoryPolicy,
    reloadNonce,
    syncOperationalLayersFromState,
  ]);

  // Register synchronous zero-overhead regional camera reader for dual-map mode switches
  useEffect(() => {
    if (!onRegisterCameraReader) return;
    onRegisterCameraReader(() => {
      const view = olMapRef.current?.getView();
      if (!view) return null;
      const center = view.getCenter();
      const res = view.getResolution();
      if (
        !center ||
        center.length < 2 ||
        !Number.isFinite(center[0]) ||
        !Number.isFinite(center[1]) ||
        typeof res !== 'number' ||
        !Number.isFinite(res)
      ) {
        return null;
      }
      return {
        projectionId: EPSG_25832_CODE,
        centerUtm: [center[0], center[1]],
        resolutionMetersPerPx: res,
      };
    });
    return () => {
      onRegisterCameraReader(null);
    };
  }, [onRegisterCameraReader]);

  // Synchronize static & operational layer visibility toggles
  useEffect(() => {
    const layers = staticLayersRef.current;
    if (!layers) return;
    for (const id of REGIONAL_VECTOR_LAYER_IDS) {
      layers[id].setVisible(staticVisibility[id]);
    }
  }, [staticVisibility]);

  useEffect(() => {
    unitsLayerRef.current?.setVisible(overlayVisibility.showUnits);
    routesLayerRef.current?.setVisible(overlayVisibility.showRoutes);
    zonesLayerRef.current?.setVisible(overlayVisibility.showZones);
    intelLayerRef.current?.setVisible(overlayVisibility.showIntel);
  }, [overlayVisibility]);

  // Switch between Select/Modify, Draw Route, and Draw Zone tools
  useEffect(() => {
    const map = olMapRef.current;
    if (!map) return;

    if (drawInteractionRef.current) {
      map.removeInteraction(drawInteractionRef.current);
      drawInteractionRef.current = null;
    }

    const isSelect = activeTool === 'select';
    modifyRoutesInteractionRef.current?.setActive(isSelect);
    modifyZonesInteractionRef.current?.setActive(isSelect);

    if (activeTool === 'draw_route' && routesSourceRef.current) {
      const draw = new Draw({
        source: new VectorSource(),
        type: 'LineString',
      });
      draw.on('drawend', (evt) => {
        const geom = evt.feature.getGeometry() as LineString | undefined;
        const current = overlayStateRef.current;
        if (!geom || !current) return;
        const coords = geom.getCoordinates().map((c): [number, number] => [c[0], c[1]]);
        if (coords.length < 2) return;
        const routeNum = current.routes.length + 1;
        const newRoute = buildOperationalRouteOverlay({
          id: `demo-route-custom-${Date.now()}`,
          name: `Planned ${newRoutePurpose} Route #${routeNum} (Demo)`,
          purpose: newRoutePurpose,
          waypointsUtm: coords,
          assumedSpeedKmh: newRoutePurpose === 'logistics' ? 35 : newRoutePurpose === 'patrol' ? 28 : 20,
          notes: 'User-drawn synthetic planning route (non-authoritative demo).',
        });
        const next = addOperationalRoute(current, newRoute);
        overlayStateRef.current = next;
        setOverlayState(next);
        syncOperationalLayersFromState(next, newRoute.id);
        setActiveTool('select');
      });
      map.addInteraction(draw);
      drawInteractionRef.current = draw;
    } else if (activeTool === 'draw_zone' && zonesSourceRef.current) {
      const draw = new Draw({
        source: new VectorSource(),
        type: 'Polygon',
      });
      draw.on('drawend', (evt) => {
        const geom = evt.feature.getGeometry() as Polygon | undefined;
        const current = overlayStateRef.current;
        if (!geom || !current) return;
        const ring = geom.getCoordinates()[0]?.map((c): [number, number] => [c[0], c[1]]) ?? [];
        if (ring.length < 4) return;
        const zoneNum = current.zones.length + 1;
        const newZone = buildOperationalZoneOverlay({
          id: `demo-zone-custom-${Date.now()}`,
          name: `Planned ${newZoneKind} Zone #${zoneNum} (Demo)`,
          kind: newZoneKind,
          ringUtm: ring,
          notes: 'User-drawn synthetic planning polygon (non-authoritative demo).',
        });
        const next = addOperationalZone(current, newZone);
        overlayStateRef.current = next;
        setOverlayState(next);
        syncOperationalLayersFromState(next, newZone.id);
        setActiveTool('select');
      });
      map.addInteraction(draw);
      drawInteractionRef.current = draw;
    }
  }, [activeTool, newRoutePurpose, newZoneKind, syncOperationalLayersFromState]);

  // Deterministic animation loop for synthetic moving symbols (paused cleanly when toggled off or hidden)
  useEffect(() => {
    if (!isPlayingUnits || !overlayVisibility.showUnits) return;
    let rafId = 0;
    let lastTs = performance.now();

    const tick = (now: number) => {
      const dtSec = Math.min(0.1, Math.max(0, (now - lastTs) / 1000));
      lastTs = now;
      const current = overlayStateRef.current;
      if (current && dtSec > 0) {
        const next = advanceSyntheticOverlays(current, dtSec * demoSpeedMultiplier);
        overlayStateRef.current = next;
        syncMovingUnitsFast(next.units);
      }
      rafId = requestAnimationFrame(tick);
    };

    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [demoSpeedMultiplier, isPlayingUnits, overlayVisibility.showUnits, syncMovingUnitsFast]);

  // Expose deterministic benchmark & verification harness on window
  useEffect(() => {
    const readCurrentViewportBounds = (): UtmBox2D | null => {
      const map = olMapRef.current;
      if (!map) return null;
      const size = map.getSize();
      if (!size || size[0] <= 0 || size[1] <= 0) return null;
      const ext = map.getView().calculateExtent(size);
      if (!ext || !Number.isFinite(ext[0]) || !Number.isFinite(ext[2])) return null;
      return {
        minEasting: ext[0],
        minNorthing: ext[1],
        maxEasting: ext[2],
        maxNorthing: ext[3],
      };
    };

    const buildDiagnostics = (): RegionalVectorMapDiagnostics => {
      const view = olMapRef.current?.getView();
      const center = view?.getCenter() ?? [0, 0];
      const m = manifestRef.current;
      const ov = overlayStateRef.current;
      const snap = lifecycleRef.current?.getSnapshot();
      const layerLoadTimesMs: Partial<Record<RegionalVectorLayerId, number>> = {};
      const layerTimings: Partial<Record<RegionalVectorLayerId, RegionalLayerTimingBreakdown>> = {};
      const chunkStatsByLayer: Partial<Record<RegionalVectorLayerId, RegionalLayerChunkStats>> = {};
      if (snap) {
        for (const id of REGIONAL_VECTOR_LAYER_IDS) {
          const timing = snap.byLayer[id]?.timing;
          if (timing) {
            layerLoadTimesMs[id] = timing.totalMs;
            layerTimings[id] = timing;
          }
          const chStats = snap.byLayer[id]?.chunkStats;
          if (chStats) {
            chunkStatsByLayer[id] = chStats;
          }
        }
      }
      const vis = overlayVisibilityRef.current;
      const overlaysEnabledCount =
        (vis.showUnits ? 1 : 0) +
        (vis.showRoutes ? 1 : 0) +
        (vis.showZones ? 1 : 0) +
        (vis.showIntel ? 1 : 0);

      return {
        ready: isReadyRef.current,
        memoryPolicy: resolvedMemoryPolicyRef.current.mode,
        sourceKind: m?.sourceKind ?? null,
        regionId: m?.metadata.regionId ?? null,
        snapshotId: m?.metadata.snapshotId ?? null,
        snapshotMode: m?.metadata.snapshotMode ?? null,
        fileSizeBytes: m?.fileSizeBytes ?? 0,
        manifestLoadMs: perfStatsRef.current.manifestLoadMs,
        initialOverviewLoadMs: perfStatsRef.current.initialOverviewLoadMs,
        loadedLayers: snap?.loadedLayers ?? [],
        loadingLayers: snap?.loadingLayers ?? [],
        failedLayers: snap?.failedLayers ?? [],
        layerLoadTimesMs,
        layerTimings,
        chunkStatsByLayer,
        loadedChunkCount: snap?.loadedChunkCount ?? 0,
        evictedChunkCount: snap?.evictedChunkCount ?? 0,
        inactiveReleaseCount: snap?.inactiveReleaseCount ?? 0,
        reloadedChunkCount: snap?.reloadedChunkCount ?? 0,
        staleChunksAbortedCount: snap?.staleChunksAbortedCount ?? 0,
        activeEstimatedBytes: snap?.activeEstimatedBytes ?? 0,
        peakLoadedChunkCount: snap?.peakLoadedChunkCount ?? 0,
        peakActiveFeatureCount: snap?.peakActiveFeatureCount ?? 0,
        peakEstimatedBytes: snap?.peakEstimatedBytes ?? 0,
        loadedFeatureCount: snap?.loadedFeatureCount ?? 0,
        loadedVertexCount: snap?.loadedVertexCount ?? 0,
        totalCompressedBytesLoaded: snap?.totalCompressedBytesLoaded ?? 0,
        currentResolutionMetersPerPx: view?.getResolution() ?? 0,
        currentCenterUtm: [center[0], center[1]],
        lastRenderMs: perfStatsRef.current.lastRenderMs,
        lastOverlayUpdateMs: perfStatsRef.current.lastOverlayUpdateMs,
        syntheticUnitCount: ov?.units.length ?? 0,
        syntheticRouteCount: ov?.routes.length ?? 0,
        syntheticZoneCount: ov?.zones.length ?? 0,
        syntheticIntelCount: ov?.intelSectors.length ?? 0,
        overlaysEnabledCount,
        lastDestination: lastDestinationRef.current,
        memory: readBrowserMemorySample(),
      };
    };

    const waitNextFrame = (): Promise<number> =>
      new Promise((resolve) => requestAnimationFrame((ts) => resolve(ts)));

    window.__REGIONAL_VECTOR_MAP_HARNESS__ = {
      waitUntilReady: async (timeoutMs = 15_000) => {
        const deadline = performance.now() + timeoutMs;
        while (!isReadyRef.current && performance.now() < deadline) {
          await new Promise((r) => setTimeout(r, 25));
        }
        await waitNextFrame();
        return buildDiagnostics();
      },
      getDiagnostics: buildDiagnostics,
      getMemorySample: readBrowserMemorySample,
      getLoadedChunkKeys: (layerId = 'buildings_detail') =>
        lifecycleRef.current?.getLoadedChunkKeys(layerId) ?? [],
      flushInactiveReleases: () => lifecycleRef.current?.flushInactiveReleases() ?? 0,
      jumpViewNoWait: (centerUtm, resolutionMetersPerPx) => {
        const map = olMapRef.current;
        if (!map) return;
        map.getView().setCenter(centerUtm);
        map.getView().setResolution(resolutionMetersPerPx);
        const controller = lifecycleRef.current;
        if (controller && !controller.isDisposed()) {
          void controller.ensureForViewport(
            resolutionMetersPerPx,
            readCurrentViewportBounds()
          );
        }
      },
      waitForInflight: async () => {
        const controller = lifecycleRef.current;
        if (controller && !controller.isDisposed()) {
          await controller.waitForInflight();
        }
        olMapRef.current?.renderSync();
        await waitNextFrame();
      },
      retryFailedLayers: async () => {
        const controller = lifecycleRef.current;
        if (!controller || controller.isDisposed()) return;
        await controller.retryFailedLayers();
        olMapRef.current?.renderSync();
        await waitNextFrame();
      },
      setOverlayVisibility: async (vis, playingUnits) => {
        const next: OperationalOverlayVisibility = {
          ...overlayVisibilityRef.current,
          ...vis,
        };
        overlayVisibilityRef.current = next;
        setOverlayVisibility(next);
        unitsLayerRef.current?.setVisible(next.showUnits);
        routesLayerRef.current?.setVisible(next.showRoutes);
        zonesLayerRef.current?.setVisible(next.showZones);
        intelLayerRef.current?.setVisible(next.showIntel);
        if (typeof playingUnits === 'boolean') {
          setIsPlayingUnits(playingUnits);
        }
        olMapRef.current?.renderSync();
        await waitNextFrame();
      },
      setView: async (centerUtm, resolutionMetersPerPx, options) => {
        const map = olMapRef.current;
        if (!map) return;
        map.getView().setCenter(centerUtm);
        map.getView().setResolution(resolutionMetersPerPx);
        map.renderSync();
        const controller = lifecycleRef.current;
        if (controller && !controller.isDisposed() && options?.waitForDetailLayers !== false) {
          await controller.ensureForViewport(
            resolutionMetersPerPx,
            readCurrentViewportBounds()
          );
          await controller.waitForInflight();
        }
        map.renderSync();
        await waitNextFrame();
      },
      panStep: async (dxMeters, dyMeters) => {
        const map = olMapRef.current;
        if (!map) return 0;
        const t0 = performance.now();
        const view = map.getView();
        const c = view.getCenter() ?? [0, 0];
        view.setCenter([c[0] + dxMeters, c[1] + dyMeters]);
        map.renderSync();
        const elapsed = performance.now() - t0;
        await waitNextFrame();
        return Number(elapsed.toFixed(3));
      },
      startPassiveRenderCapture: () => {
        const cap = passiveRafCaptureRef.current;
        if (cap.rafId) cancelAnimationFrame(cap.rafId);
        cap.active = true;
        cap.prevTs = 0;
        cap.frameIntervalsMs = [];
        cap.peakJsHeapUsedMiB = null;
        cap.memoryApiSupported = false;
        renderCaptureRef.current = { active: true, samples: [] };

        const sampleLoop = (ts: number) => {
          if (!cap.active) return;
          if (cap.prevTs > 0) {
            cap.frameIntervalsMs.push(Number((ts - cap.prevTs).toFixed(3)));
          }
          cap.prevTs = ts;
          const m = readBrowserMemorySample();
          if (m.supported && m.usedJsHeapMiB !== null) {
            cap.memoryApiSupported = true;
            cap.peakJsHeapUsedMiB =
              cap.peakJsHeapUsedMiB === null
                ? m.usedJsHeapMiB
                : Math.max(cap.peakJsHeapUsedMiB, m.usedJsHeapMiB);
          }
          cap.rafId = requestAnimationFrame(sampleLoop);
        };
        cap.rafId = requestAnimationFrame(sampleLoop);
      },
      stopPassiveRenderCapture: () => {
        const cap = passiveRafCaptureRef.current;
        cap.active = false;
        if (cap.rafId) {
          cancelAnimationFrame(cap.rafId);
          cap.rafId = 0;
        }
        renderCaptureRef.current.active = false;
        return {
          frameIntervalsMs: [...cap.frameIntervalsMs],
          canvasRenderSamplesMs: [...renderCaptureRef.current.samples],
          peakJsHeapUsedMiB: cap.peakJsHeapUsedMiB,
          memoryApiSupported: cap.memoryApiSupported,
        };
      },
      runContinuousPan: async (options) => {
        const mode: RegionalContinuousPanMode = options.mode ?? 'interactive_drag';
        const map = olMapRef.current;
        if (!map) {
          return {
            mode,
            resolutionMetersPerPx: options.resolutionMetersPerPx,
            durationMs: 0,
            frameCount: 0,
            frameIntervalsMs: [],
            canvasRenderSamplesMs: [],
            settledRerenderMs: null,
            peakJsHeapUsedMiB: null,
            memoryApiSupported: false,
          };
        }
        const durationMs = Math.max(300, options.durationMs ?? 1_200);
        const radiusMeters = options.radiusMeters ?? options.resolutionMetersPerPx * 40;
        const view = map.getView();
        view.setCenter(options.centerUtm);
        view.setResolution(options.resolutionMetersPerPx);
        const controller = lifecycleRef.current;
        if (controller && !controller.isDisposed() && options.waitForLayersFirst !== false) {
          await controller.ensureForViewport(
            options.resolutionMetersPerPx,
            readCurrentViewportBounds()
          );
          await controller.waitForInflight();
        }
        // Let initial offscreen VectorImageLayer bitmaps render cleanly before panning begins
        map.renderSync();
        await waitNextFrame();
        await waitNextFrame();

        renderCaptureRef.current = { active: true, samples: [] };
        const frameIntervalsMs: number[] = [];
        let peakMem: number | null = null;
        let memSupported = false;
        const recordMem = () => {
          const m = readBrowserMemorySample();
          if (m.supported && m.usedJsHeapMiB !== null) {
            memSupported = true;
            peakMem = peakMem === null ? m.usedJsHeapMiB : Math.max(peakMem, m.usedJsHeapMiB);
          }
        };
        recordMem();

        // Engage OpenLayers ViewHint.INTERACTING during interactive_drag (matching DragPan.js),
        // or omit it during uncached_rerender to explicitly measure worst-case per-frame re-rasterization
        if (mode === 'interactive_drag') {
          view.beginInteraction();
        }

        const startTs = await waitNextFrame();
        let prevTs = startTs;
        let lastTs = startTs;
        while (lastTs - startTs < durationMs) {
          const progress = Math.min(1, (lastTs - startTs) / durationMs);
          const angle = progress * Math.PI * 2;
          view.setCenter([
            options.centerUtm[0] + Math.cos(angle) * radiusMeters,
            options.centerUtm[1] + Math.sin(angle) * radiusMeters * 0.7,
          ]);
          const nextTs = await waitNextFrame();
          frameIntervalsMs.push(Number((nextTs - prevTs).toFixed(3)));
          prevTs = nextTs;
          lastTs = nextTs;
          recordMem();
        }
        const panCanvasSamples = [...renderCaptureRef.current.samples];
        renderCaptureRef.current.active = false;

        let settledRerenderMs: number | null = null;
        if (mode === 'interactive_drag') {
          const tSettle0 = performance.now();
          view.endInteraction();
          map.renderSync();
          settledRerenderMs = Number((performance.now() - tSettle0).toFixed(2));
          await waitNextFrame();
        }

        if (controller && !controller.isDisposed()) {
          await controller.ensureForViewport(
            options.resolutionMetersPerPx,
            readCurrentViewportBounds()
          );
          await controller.waitForInflight();
        }

        return {
          mode,
          resolutionMetersPerPx: options.resolutionMetersPerPx,
          durationMs: Number((lastTs - startTs).toFixed(2)),
          frameCount: frameIntervalsMs.length,
          frameIntervalsMs,
          canvasRenderSamplesMs: panCanvasSamples,
          settledRerenderMs,
          peakJsHeapUsedMiB: peakMem,
          memoryApiSupported: memSupported,
        };
      },
      runContinuousZoomToDetail: async (options) => {
        const map = olMapRef.current;
        const controller = lifecycleRef.current;
        if (!map || !controller) {
          return {
            startResolutionMetersPerPx: options.startResolutionMetersPerPx,
            endResolutionMetersPerPx: options.endResolutionMetersPerPx,
            totalWallMs: 0,
            frameCount: 0,
            frameIntervalsMs: [],
            canvasRenderSamplesMs: [],
            layersBefore: [],
            layersAfter: [],
            layersLoadedDuringRun: [],
            layerTimings: {},
            chunkStatsByLayer: {},
            loadedChunkCount: 0,
            evictedChunkCount: 0,
            failedLayers: [],
            peakJsHeapUsedMiB: null,
            memoryApiSupported: false,
          };
        }

        const durationMs = Math.max(300, options.durationMs ?? 1_000);
        const settleTimeoutMs = Math.max(2_000, options.settleTimeoutMs ?? 12_000);
        const view = map.getView();
        view.setCenter(options.centerUtm);
        view.setResolution(options.startResolutionMetersPerPx);
        map.renderSync();
        await waitNextFrame();
        await waitNextFrame();

        const beforeSnap = controller.getSnapshot();
        const layersBefore = [...beforeSnap.loadedLayers];
        const beforeSet = new Set(layersBefore);

        renderCaptureRef.current = { active: true, samples: [] };
        const frameIntervalsMs: number[] = [];
        let peakMem: number | null = null;
        let memSupported = false;
        const recordMem = () => {
          const m = readBrowserMemorySample();
          if (m.supported && m.usedJsHeapMiB !== null) {
            memSupported = true;
            peakMem = peakMem === null ? m.usedJsHeapMiB : Math.max(peakMem, m.usedJsHeapMiB);
          }
        };
        recordMem();

        const logStart = Math.log(options.startResolutionMetersPerPx);
        const logEnd = Math.log(options.endResolutionMetersPerPx);

        const wallStart = performance.now();
        view.beginInteraction();
        const startTs = await waitNextFrame();
        let prevTs = startTs;
        let lastTs = startTs;

        // Smooth exponential rAF zoom-in (engaging OpenLayers interaction hint just like mouse-wheel/pinch zoom)
        while (lastTs - startTs < durationMs) {
          const t = Math.min(1, (lastTs - startTs) / durationMs);
          const res = Math.exp(logStart + (logEnd - logStart) * t);
          view.setResolution(res);
          const nextTs = await waitNextFrame();
          frameIntervalsMs.push(Number((nextTs - prevTs).toFixed(3)));
          prevTs = nextTs;
          lastTs = nextTs;
          recordMem();
        }
        view.setResolution(options.endResolutionMetersPerPx);
        view.endInteraction();
        void controller.ensureForViewport(
          options.endResolutionMetersPerPx,
          readCurrentViewportBounds()
        );

        // Keep capturing rAF intervals while newly triggered detail layers & spatial chunks finish loading/rendering
        const settleDeadline = performance.now() + settleTimeoutMs;
        let settleFramesRemaining = 4;
        while (performance.now() < settleDeadline) {
          const nextTs = await waitNextFrame();
          frameIntervalsMs.push(Number((nextTs - prevTs).toFixed(3)));
          prevTs = nextTs;
          recordMem();
          if (!controller.hasInflightLoads()) {
            settleFramesRemaining -= 1;
            if (settleFramesRemaining <= 0) break;
          }
        }
        renderCaptureRef.current.active = false;
        const totalWallMs = Number((performance.now() - wallStart).toFixed(2));

        const afterSnap = controller.getSnapshot();
        const layersLoadedDuringRun = afterSnap.loadedLayers.filter((id) => !beforeSet.has(id));
        const layerTimings: Partial<Record<RegionalVectorLayerId, RegionalLayerTimingBreakdown>> = {};
        const chunkStatsByLayer: Partial<Record<RegionalVectorLayerId, RegionalLayerChunkStats>> = {};
        for (const id of REGIONAL_VECTOR_LAYER_IDS) {
          const timing = afterSnap.byLayer[id]?.timing;
          if (timing) layerTimings[id] = timing;
          const chStats = afterSnap.byLayer[id]?.chunkStats;
          if (chStats) chunkStatsByLayer[id] = chStats;
        }

        return {
          startResolutionMetersPerPx: options.startResolutionMetersPerPx,
          endResolutionMetersPerPx: options.endResolutionMetersPerPx,
          totalWallMs,
          frameCount: frameIntervalsMs.length,
          frameIntervalsMs,
          canvasRenderSamplesMs: [...renderCaptureRef.current.samples],
          layersBefore,
          layersAfter: [...afterSnap.loadedLayers],
          layersLoadedDuringRun,
          layerTimings,
          chunkStatsByLayer,
          loadedChunkCount: afterSnap.loadedChunkCount,
          evictedChunkCount: afterSnap.evictedChunkCount,
          failedLayers: afterSnap.failedLayers,
          peakJsHeapUsedMiB: peakMem,
          memoryApiSupported: memSupported,
        };
      },
      pickAtUtm: (utmEasting, utmNorthing) => {
        const map = olMapRef.current;
        if (!map) {
          return {
            pixel: [0, 0],
            roundTripUtm: [0, 0],
            utmErrorMeters: Infinity,
            destination: null,
            pickedFeatureId: null,
            pickedDomain: null,
          };
        }
        const pixel = map.getPixelFromCoordinate([utmEasting, utmNorthing]) as [number, number];
        const roundTrip = map.getCoordinateFromPixel(pixel) as [number, number];
        const utmErrorMeters = Math.hypot(
          roundTrip[0] - utmEasting,
          roundTrip[1] - utmNorthing
        );
        const hit = inspectHitAtCoordinate(pixel, roundTrip);
        return {
          pixel,
          roundTripUtm: roundTrip,
          utmErrorMeters,
          destination: hit.destination,
          pickedFeatureId: hit.pickedFeatureId,
          pickedDomain: hit.pickedDomain,
        };
      },
      stepSyntheticOverlays: (deltaSeconds, steps) => {
        let totalMs = 0;
        let maxStepMs = 0;
        const count = Math.max(1, steps);
        for (let i = 0; i < count; i++) {
          const current = overlayStateRef.current;
          if (!current) break;
          const t0 = performance.now();
          const next = advanceSyntheticOverlays(current, deltaSeconds);
          overlayStateRef.current = next;
          syncMovingUnitsFast(next.units);
          olMapRef.current?.renderSync();
          const elapsed = performance.now() - t0;
          totalMs += elapsed;
          if (elapsed > maxStepMs) maxStepMs = elapsed;
        }
        return {
          totalMs: Number(totalMs.toFixed(3)),
          avgStepMs: Number((totalMs / count).toFixed(3)),
          maxStepMs: Number(maxStepMs.toFixed(3)),
          unitCount: overlayStateRef.current?.units.length ?? 0,
        };
      },
      setStressUnitCount: (targetCount) => {
        const current = overlayStateRef.current;
        if (!current || current.units.length === 0) return 0;
        const baseUnits = current.units;
        const clamped = Math.max(1, Math.min(250, Math.round(targetCount)));
        const nextUnits: SyntheticMovingUnit[] = [];
        for (let i = 0; i < clamped; i++) {
          const template = baseUnits[i % baseUnits.length];
          const frac = (i * 0.137) % 1;
          const dist = template.corridorLengthMeters * frac;
          nextUnits.push({
            ...template,
            id: i < baseUnits.length ? template.id : `demo-stress-unit-${i + 1}`,
            label: i < baseUnits.length ? template.label : `Unit-${String(i + 1).padStart(2, '0')} (Demo)`,
            distanceMeters: dist,
          });
        }
        const stepped = advanceSyntheticOverlays(
          { ...current, units: nextUnits },
          0.01
        );
        overlayStateRef.current = stepped;
        syncMovingUnitsFast(stepped.units);
        olMapRef.current?.renderSync();
        return stepped.units.length;
      },
      getLastDestination: () => lastDestinationRef.current,
    };

    return () => {
      if (passiveRafCaptureRef.current.rafId) {
        cancelAnimationFrame(passiveRafCaptureRef.current.rafId);
      }
      delete window.__REGIONAL_VECTOR_MAP_HARNESS__;
    };
  }, [inspectHitAtCoordinate, syncMovingUnitsFast]);

  const handleZoomBy = (factor: number) => {
    const view = olMapRef.current?.getView();
    if (!view) return;
    const current = view.getResolution() ?? 42;
    view.animate({
      resolution: Math.min(180, Math.max(1.0, current * factor)),
      duration: 160,
    });
  };

  const handleResetView = () => {
    const map = olMapRef.current;
    const activeManifest = manifestRef.current;
    if (!map || !activeManifest) return;
    const b = activeManifest.metadata.utmBounds;
    const mapSize = map.getSize() ?? [1280, 720];
    const fitRes = Math.max(
      (b.maxEasting - b.minEasting) / Math.max(320, mapSize[0] * 0.9),
      (b.maxNorthing - b.minNorthing) / Math.max(240, mapSize[1] * 0.9)
    );
    map.getView().animate({
      center: [(b.minEasting + b.maxEasting) * 0.5, (b.minNorthing + b.maxNorthing) * 0.5],
      resolution: Math.min(180, Math.max(4, fitRes)),
      duration: 200,
    });
  };

  const handleStepUnitsOnce = () => {
    const current = overlayStateRef.current;
    if (!current) return;
    const next = advanceSyntheticOverlays(current, 30);
    overlayStateRef.current = next;
    setOverlayState(next);
    syncMovingUnitsFast(next.units);
  };

  const handleResetSyntheticOverlays = () => {
    if (!manifestRef.current) return;
    const fresh = createSyntheticOperationalOverlays(manifestRef.current.metadata);
    overlayStateRef.current = fresh;
    setOverlayState(fresh);
    syncOperationalLayersFromState(fresh);
    setSelectedItem(null);
  };

  const anyOverlayVisible =
    overlayVisibility.showUnits ||
    overlayVisibility.showRoutes ||
    overlayVisibility.showZones ||
    overlayVisibility.showIntel;

  const handleToggleAllOverlays = () => {
    if (anyOverlayVisible) {
      setOverlayVisibility(DEFAULT_OVERLAY_VISIBILITY);
      setIsPlayingUnits(false);
    } else {
      setOverlayVisibility(ALL_OVERLAYS_VISIBLE);
      setIsPlayingUnits(true);
    }
  };

  const scaleLabel = useMemo(() => {
    if (viewResolution >= 30) return 'Overview';
    if (viewResolution >= 14) return 'Regional';
    if (viewResolution > 6) return 'District';
    return 'Local';
  }, [viewResolution]);

  return (
    <div
      data-testid="regional-vector-map-root"
      className="h-screen w-screen bg-slate-950 text-slate-100 flex overflow-hidden select-none"
    >
      {/* Left Strategic Planning Sidebar */}
      <aside className="w-[292px] shrink-0 h-full bg-slate-950 border-r border-slate-800 flex flex-col min-h-0">
        {/* Top Brand & Standalone Return Link */}
        <div className="px-3.5 py-3 border-b border-slate-800 flex items-center justify-between gap-2 shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            <div className="w-7 h-7 rounded bg-cyan-500/15 border border-cyan-500/35 flex items-center justify-center text-cyan-300 shrink-0">
              <Compass className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <h1 className="text-xs font-semibold tracking-tight text-slate-100 truncate">
                Regional Vector Map
              </h1>
              <p className="text-[11px] text-slate-400 truncate">
                TKT-043 · Offline EPSG:25832
              </p>
            </div>
          </div>
          {onSwitchToLocal ? (
            <button
              type="button"
              data-testid="btn-switch-to-local-3d"
              onClick={onSwitchToLocal}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded border border-cyan-500/40 bg-cyan-500/15 hover:bg-cyan-500/25 text-[11px] font-medium text-cyan-200 whitespace-nowrap shrink-0 transition cursor-pointer"
              title="Switch to Local 3D View (M)"
            >
              <ArrowLeft className="w-3 h-3" />
              Local 3D
            </button>
          ) : (
            <a
              href="/"
              className="inline-flex items-center gap-1 px-2 py-1 rounded border border-slate-700 text-[11px] font-medium text-slate-300 hover:text-slate-100 hover:bg-slate-900 whitespace-nowrap shrink-0 transition"
              title="Return to Local 3D Viewer"
            >
              <ArrowLeft className="w-3 h-3" />
              3D View
            </a>
          )}
        </div>

        {/* Scrollable Planning Controls */}
        <div className="flex-1 overflow-y-auto px-3.5 py-3 space-y-4">
          {/* Dataset Provenance */}
          <section className="space-y-1.5 border-b border-slate-800/80 pb-3">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                Geographic Source
              </span>
              <span
                className={`text-[10px] font-mono tabular-nums px-1.5 py-0.5 rounded border ${
                  manifest?.metadata.snapshotMode === 'canonical'
                    ? 'text-emerald-300 bg-emerald-950/50 border-emerald-700/60'
                    : manifest?.metadata.snapshotMode === 'custom'
                      ? 'text-sky-300 bg-sky-950/50 border-sky-700/60'
                      : 'text-amber-300 bg-amber-950/50 border-amber-700/60'
                }`}
              >
                {manifest?.metadata.snapshotMode === 'canonical'
                  ? 'Canonical OSM'
                  : manifest?.metadata.snapshotMode === 'custom'
                    ? 'Custom OSM'
                    : manifest?.sourceKind === 'sqlite_pack'
                      ? 'Synthetic Pack'
                      : 'Dev Synthetic'}
              </span>
            </div>
            {manifest ? (
              <dl className="grid grid-cols-2 gap-x-2 gap-y-1 text-[11px]">
                <dt className="text-slate-400">Region</dt>
                <dd className="text-slate-200 font-mono text-right truncate" title={manifest.metadata.regionId}>
                  {manifest.metadata.regionId}
                </dd>
                <dt className="text-slate-400">Snapshot</dt>
                <dd className="text-slate-200 font-mono text-right truncate" title={manifest.metadata.snapshotId}>
                  {manifest.metadata.snapshotId}
                </dd>
                <dt className="text-slate-400">Pack Size</dt>
                <dd className="text-slate-200 font-mono tabular-nums text-right">
                  {(manifest.fileSizeBytes / 1024).toFixed(1)} KiB
                </dd>
                <dt className="text-slate-400">Detail Tiers</dt>
                <dd className="text-slate-200 font-mono tabular-nums text-right">
                  {layerSnapshot?.loadedLayers.length ?? 0} / {REGIONAL_VECTOR_LAYER_IDS.length} loaded
                </dd>
              </dl>
            ) : loadError ? (
              <div className="space-y-2 rounded border border-red-800/70 bg-red-950/40 p-2">
                <p className="text-[11px] text-red-300 leading-snug break-words">{loadError}</p>
                <button
                  type="button"
                  data-testid="btn-retry-manifest"
                  onClick={() => setReloadNonce((n) => n + 1)}
                  className="inline-flex items-center gap-1 px-2 py-1 rounded border border-red-700/70 bg-red-900/50 hover:bg-red-900 text-[11px] font-medium text-red-100 cursor-pointer"
                >
                  <RefreshCw className="w-3 h-3" />
                  Retry Map Load
                </button>
              </div>
            ) : (
              <p className="text-xs text-slate-400">Loading offline manifest...</p>
            )}
          </section>

          {/* Planning & Selection Tools */}
          <section className="space-y-2 border-b border-slate-800/80 pb-3">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-400 block">
              Planning Interaction
            </span>
            <div className="grid grid-cols-3 gap-1">
              <button
                type="button"
                data-testid="tool-select"
                onClick={() => setActiveTool('select')}
                className={`flex flex-col items-center gap-1 py-2 px-1.5 rounded border text-[11px] font-medium cursor-pointer transition ${
                  activeTool === 'select'
                    ? 'bg-cyan-500/15 border-cyan-500/40 text-cyan-200'
                    : 'bg-slate-900 border-slate-800 text-slate-400 hover:text-slate-200'
                }`}
              >
                <MousePointerClick className="w-3.5 h-3.5" />
                Inspect
              </button>
              <button
                type="button"
                data-testid="tool-draw-route"
                onClick={() => setActiveTool('draw_route')}
                className={`flex flex-col items-center gap-1 py-2 px-1.5 rounded border text-[11px] font-medium cursor-pointer transition ${
                  activeTool === 'draw_route'
                    ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-200'
                    : 'bg-slate-900 border-slate-800 text-slate-400 hover:text-slate-200'
                }`}
              >
                <Route className="w-3.5 h-3.5" />
                Draw Route
              </button>
              <button
                type="button"
                data-testid="tool-draw-zone"
                onClick={() => setActiveTool('draw_zone')}
                className={`flex flex-col items-center gap-1 py-2 px-1.5 rounded border text-[11px] font-medium cursor-pointer transition ${
                  activeTool === 'draw_zone'
                    ? 'bg-amber-500/15 border-amber-500/40 text-amber-200'
                    : 'bg-slate-900 border-slate-800 text-slate-400 hover:text-slate-200'
                }`}
              >
                <Pentagon className="w-3.5 h-3.5" />
                Draw Zone
              </button>
            </div>

            {activeTool === 'draw_route' && (
              <div className="space-y-1.5 pt-1">
                <label className="text-[11px] text-slate-400 block">
                  Route purpose (click points, double-click to finish):
                </label>
                <div className="grid grid-cols-3 gap-1">
                  {(['logistics', 'patrol', 'expedition'] as const).map((p) => (
                    <button
                      key={p}
                      type="button"
                      onClick={() => setNewRoutePurpose(p)}
                      className={`py-1 px-1.5 rounded border text-[11px] capitalize cursor-pointer ${
                        newRoutePurpose === p
                          ? 'bg-slate-800 border-emerald-500/50 text-emerald-200'
                          : 'bg-slate-900 border-slate-800 text-slate-400'
                      }`}
                    >
                      {p}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {activeTool === 'draw_zone' && (
              <div className="space-y-1.5 pt-1">
                <label className="text-[11px] text-slate-400 block">
                  Zone role (click polygon vertices, double-click to close):
                </label>
                <div className="grid grid-cols-3 gap-1">
                  {(['security', 'exploration', 'logistics'] as const).map((k) => (
                    <button
                      key={k}
                      type="button"
                      onClick={() => setNewZoneKind(k)}
                      className={`py-1 px-1.5 rounded border text-[11px] capitalize cursor-pointer ${
                        newZoneKind === k
                          ? 'bg-slate-800 border-amber-500/50 text-amber-200'
                          : 'bg-slate-900 border-slate-800 text-slate-400'
                      }`}
                    >
                      {k}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {activeTool === 'select' && (
              <p className="text-[11px] text-slate-400 leading-relaxed">
                Click geography or overlays to inspect and set a destination. Drag vertices on routes or zones to edit.
              </p>
            )}
          </section>

          {/* Synthetic Operational Overlays Section */}
          <section className="space-y-2 border-b border-slate-800/80 pb-3">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-amber-300">
                Synthetic Demo Overlays
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  data-testid="btn-toggle-all-overlays"
                  onClick={handleToggleAllOverlays}
                  className="text-[10px] font-medium text-cyan-300 hover:text-cyan-200 underline cursor-pointer"
                >
                  {anyOverlayVisible ? 'Hide All' : 'Show All'}
                </button>
                <button
                  type="button"
                  onClick={handleResetSyntheticOverlays}
                  className="text-[10px] text-slate-400 hover:text-slate-200 underline cursor-pointer"
                >
                  Reset
                </button>
              </div>
            </div>
            <p className="text-[11px] text-slate-400 leading-snug">
              Hidden by default for unobstructed geography. Toggle on to test dynamic symbols, editable routes, area planning, and decoupled intelligence.
            </p>

            {/* Overlay visibility toggles */}
            <div className="space-y-1">
              {[
                {
                  key: 'showUnits' as const,
                  label: `Moving Symbols (${overlayState?.units.length ?? 0})`,
                  icon: Truck,
                  accent: 'text-emerald-400',
                },
                {
                  key: 'showRoutes' as const,
                  label: `Planned Routes (${overlayState?.routes.length ?? 0})`,
                  icon: Route,
                  accent: 'text-emerald-300',
                },
                {
                  key: 'showZones' as const,
                  label: `Planning Zones (${overlayState?.zones.length ?? 0})`,
                  icon: Pentagon,
                  accent: 'text-amber-400',
                },
                {
                  key: 'showIntel' as const,
                  label: `Intel Sectors (${overlayState?.intelSectors.length ?? 0})`,
                  icon: ShieldAlert,
                  accent: 'text-red-400',
                },
              ].map((item) => {
                const Icon = item.icon;
                const enabled = overlayVisibility[item.key];
                return (
                  <button
                    key={item.key}
                    type="button"
                    data-testid={`toggle-${item.key}`}
                    onClick={() =>
                      setOverlayVisibility((prev) => ({ ...prev, [item.key]: !prev[item.key] }))
                    }
                    className={`w-full flex items-center justify-between px-2.5 py-1.5 rounded border text-xs cursor-pointer transition ${
                      enabled
                        ? 'bg-slate-900 border-slate-700 text-slate-100'
                        : 'bg-slate-950 border-slate-800/80 text-slate-500'
                    }`}
                  >
                    <span className="flex items-center gap-2 min-w-0">
                      <Icon className={`w-3.5 h-3.5 shrink-0 ${enabled ? item.accent : 'text-slate-600'}`} />
                      <span className="truncate">{item.label}</span>
                    </span>
                    {enabled ? <Eye className="w-3.5 h-3.5 text-slate-300" /> : <EyeOff className="w-3.5 h-3.5 text-slate-600" />}
                  </button>
                );
              })}
            </div>

            {/* Moving symbol playback controls */}
            <div className="flex items-center justify-between gap-1.5 pt-1">
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  data-testid="btn-play-pause-units"
                  onClick={() => setIsPlayingUnits((v) => !v)}
                  className="inline-flex items-center gap-1 px-2 py-1 rounded border border-slate-700 bg-slate-900 hover:bg-slate-800 text-[11px] font-medium text-slate-200 cursor-pointer"
                >
                  {isPlayingUnits ? <Pause className="w-3 h-3" /> : <Play className="w-3 h-3" />}
                  {isPlayingUnits ? 'Pause' : 'Play'}
                </button>
                <button
                  type="button"
                  data-testid="btn-step-units"
                  onClick={handleStepUnitsOnce}
                  className="inline-flex items-center gap-1 px-2 py-1 rounded border border-slate-800 bg-slate-900 hover:bg-slate-800 text-[11px] font-medium text-slate-300 cursor-pointer"
                  title="Advance synthetic symbols by 30 seconds"
                >
                  <StepForward className="w-3 h-3" />
                  +30s
                </button>
              </div>
              <div className="flex items-center gap-0.5">
                {[1, 20, 60].map((mult) => (
                  <button
                    key={mult}
                    type="button"
                    onClick={() => setDemoSpeedMultiplier(mult)}
                    className={`px-1.5 py-1 rounded border text-[10px] font-mono tabular-nums cursor-pointer ${
                      demoSpeedMultiplier === mult
                        ? 'bg-cyan-500/15 border-cyan-500/40 text-cyan-200'
                        : 'bg-slate-900 border-slate-800 text-slate-400'
                    }`}
                  >
                    {mult}x
                  </button>
                ))}
              </div>
            </div>
          </section>

          {/* Static Geography Layers */}
          <section className="space-y-1.5">
            <div className="flex items-center justify-between gap-1.5">
              <div className="flex items-center gap-1.5">
                <Layers className="w-3.5 h-3.5 text-slate-400" />
                <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                  Static OSM Geography
                </span>
              </div>
              {layerSnapshot && layerSnapshot.failedLayers.length > 0 && (
                <button
                  type="button"
                  data-testid="btn-retry-failed-layers"
                  onClick={handleRetryFailedLayers}
                  className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border border-red-700/70 bg-red-950/60 hover:bg-red-900/60 text-[10px] font-medium text-red-200 cursor-pointer"
                >
                  <RefreshCw className="w-2.5 h-2.5" />
                  Retry ({layerSnapshot.failedLayers.length})
                </button>
              )}
            </div>
            {layerSnapshot && layerSnapshot.failedLayers.length > 0 && (
              <div
                data-testid="regional-layer-error-banner"
                className="rounded border border-red-800/70 bg-red-950/40 px-2 py-1.5 text-[11px] text-red-200 flex items-start gap-1.5"
              >
                <AlertTriangle className="w-3.5 h-3.5 text-red-400 shrink-0 mt-0.5" />
                <span className="leading-snug">
                  {layerSnapshot.failedLayers.length} detail layer
                  {layerSnapshot.failedLayers.length > 1 ? 's' : ''} failed to load. Zooming will
                  not spam retries; click Retry to recover.
                </span>
              </div>
            )}
            <div className="space-y-1">
              {STATIC_LAYER_TOGGLES.map((layer) => {
                const visible = staticVisibility[layer.id];
                const entry = layerSnapshot?.byLayer[layer.id];
                const status = entry?.status ?? 'idle';
                const spec = REGIONAL_VECTOR_LAYER_SPEC_BY_ID[layer.id];
                return (
                  <div key={layer.id} className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() =>
                        setStaticVisibility((prev) => ({ ...prev, [layer.id]: !prev[layer.id] }))
                      }
                      className={`flex-1 min-w-0 flex items-center justify-between px-2.5 py-1 rounded border text-[11px] cursor-pointer transition ${
                        status === 'error'
                          ? 'bg-red-950/30 border-red-800/70 text-red-200'
                          : visible
                            ? 'bg-slate-900/80 border-slate-800 text-slate-200'
                            : 'bg-slate-950 border-slate-900 text-slate-500'
                      }`}
                    >
                      <span className="truncate">{layer.label}</span>
                      <span
                        className={`text-[10px] font-mono shrink-0 ml-2 ${
                          status === 'error'
                            ? 'text-red-300'
                            : status === 'loading'
                              ? 'text-cyan-300'
                              : 'text-slate-400'
                        }`}
                      >
                        {!visible
                          ? 'Hidden'
                          : status === 'error'
                            ? 'Error'
                            : status === 'loading'
                              ? 'Loading...'
                              : status === 'loaded'
                                ? entry?.chunkStats
                                  ? `${entry.chunkStats.loadedChunkCount}/${entry.chunkStats.totalAvailableChunks} ch`
                                  : spec.tier
                                : `<= ${spec.maxResolutionMetersPerPx} m/px`}
                      </span>
                    </button>
                    {status === 'error' && (
                      <button
                        type="button"
                        data-testid={`btn-retry-layer-${layer.id}`}
                        onClick={() => handleRetryLayer(layer.id)}
                        title={entry?.error ?? `Retry loading ${layer.label}`}
                        aria-label={`Retry loading ${layer.label}`}
                        className="p-1.5 rounded border border-red-800/70 bg-red-950/50 hover:bg-red-900/60 text-red-200 cursor-pointer shrink-0"
                      >
                        <RefreshCw className="w-3 h-3" />
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          </section>
        </div>

        {/* Footer Coordinate Readout */}
        <div className="px-3.5 py-2 border-t border-slate-800 bg-slate-950 shrink-0 text-[11px] font-mono tabular-nums text-slate-400 flex items-center justify-between">
          <span>
            {cursorUtm
              ? `E ${Math.round(cursorUtm[0])} · N ${Math.round(cursorUtm[1])}`
              : 'EPSG:25832 Ready'}
          </span>
          <span className="text-slate-300">
            {viewResolution.toFixed(1)} m/px ({scaleLabel})
          </span>
        </div>
      </aside>

      {/* Main Interactive OpenLayers Canvas Viewport */}
      <main className="relative flex-1 h-full min-w-0 bg-[#0b1220]">
        <div
          ref={mapContainerRef}
          data-testid="regional-map-canvas-container"
          className="w-full h-full"
        />

        {/* Compact Map Zoom Controls (Top-Right) */}
        <div className="absolute top-3 right-3 z-20 flex flex-col gap-1 bg-slate-950/90 border border-slate-800 rounded-md p-1">
          <button
            type="button"
            data-testid="btn-zoom-in"
            onClick={() => handleZoomBy(0.6)}
            title="Zoom in"
            aria-label="Zoom in"
            className="w-8 h-8 flex items-center justify-center rounded hover:bg-slate-800 text-slate-200 cursor-pointer"
          >
            <Plus className="w-4 h-4" />
          </button>
          <button
            type="button"
            data-testid="btn-zoom-out"
            onClick={() => handleZoomBy(1.65)}
            title="Zoom out"
            aria-label="Zoom out"
            className="w-8 h-8 flex items-center justify-center rounded hover:bg-slate-800 text-slate-200 cursor-pointer"
          >
            <Minus className="w-4 h-4" />
          </button>
          <div className="h-px bg-slate-800 my-0.5" />
          <button
            type="button"
            data-testid="btn-reset-view"
            onClick={handleResetView}
            title="Fit full region extent"
            aria-label="Fit full region extent"
            className="w-8 h-8 flex items-center justify-center rounded hover:bg-slate-800 text-slate-200 cursor-pointer"
          >
            <Maximize2 className="w-3.5 h-3.5" />
          </button>
        </div>

        {/* Selection & Destination Handoff Inspector Drawer (Top-Left floating, non-overlapping) */}
        {selectedItem && (
          <div
            data-testid="regional-selection-inspector"
            className="absolute top-3 left-3 z-20 w-[330px] bg-slate-950/95 border border-slate-700 rounded-md p-3 space-y-2.5"
          >
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <div className="flex items-center gap-1.5">
                  <MapPin className="w-3.5 h-3.5 text-cyan-400 shrink-0" />
                  <h2 className="text-xs font-semibold text-slate-100 truncate">
                    {selectedItem.title}
                  </h2>
                </div>
                <p className="text-[11px] text-slate-400 truncate mt-0.5">
                  {selectedItem.subtitle}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setSelectedItem(null)}
                aria-label="Close inspector"
                className="p-1 rounded text-slate-400 hover:text-slate-100 hover:bg-slate-800 cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>

            <dl className="grid grid-cols-[120px_1fr] gap-x-2 gap-y-1 text-[11px] border-t border-slate-800 pt-2">
              {selectedItem.attributes.map((attr) => (
                <React.Fragment key={attr.label}>
                  <dt className="text-slate-400 truncate">{attr.label}</dt>
                  <dd className="text-slate-200 font-mono tabular-nums text-right truncate" title={attr.value}>
                    {attr.value}
                  </dd>
                </React.Fragment>
              ))}
            </dl>

            {lastDestination && (
              <div className="border-t border-slate-800 pt-2 space-y-1">
                <div className="flex items-center justify-between text-[11px]">
                  <span className="inline-flex items-center gap-1 font-medium text-cyan-300">
                    <Crosshair className="w-3 h-3" />
                    Local 3D Destination Output
                  </span>
                  <span className="font-mono text-[10px] text-slate-400">
                    {lastDestination.tileId}
                  </span>
                </div>
                <div className="text-[10px] font-mono tabular-nums text-slate-300 bg-slate-900 border border-slate-800 rounded px-2 py-1.5 space-y-0.5">
                  <div>
                    UTM: {lastDestination.utmEasting.toFixed(1)} E, {lastDestination.utmNorthing.toFixed(1)} N
                  </div>
                  <div>
                    3D World: x={lastDestination.worldX.toFixed(1)} m, z={lastDestination.worldZ.toFixed(1)} m
                  </div>
                  <div>
                    WGS84: {lastDestination.lat.toFixed(5)}°, {lastDestination.lon.toFixed(5)}°
                  </div>
                </div>
                {onEnterLocalDestination && (
                  <button
                    type="button"
                    data-testid="btn-enter-local-destination"
                    onClick={() => onEnterLocalDestination(lastDestination)}
                    className="w-full mt-1.5 inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded border border-cyan-500/50 bg-cyan-500/20 hover:bg-cyan-500/30 text-xs font-semibold text-cyan-100 transition cursor-pointer"
                  >
                    <Crosshair className="w-3.5 h-3.5" />
                    Enter Local 3D View Here
                  </button>
                )}
              </div>
            )}
          </div>
        )}

        {/* Loading Banner */}
        {!isReady && !loadError && (
          <div className="absolute inset-0 z-30 bg-slate-950/75 flex items-center justify-center">
            <div className="px-4 py-3 rounded-md bg-slate-900 border border-slate-700 text-xs text-slate-200">
              Loading offline regional vector map...
            </div>
          </div>
        )}

        {/* Mandatory OpenStreetMap Attribution Footer */}
        <div
          data-testid="osm-attribution-footer"
          className="absolute bottom-2 right-3 z-20 px-2.5 py-1 rounded bg-slate-950/90 border border-slate-800 text-[10px] text-slate-400"
        >
          {manifest?.metadata.attribution ??
            '© OpenStreetMap contributors (ODbL 1.0) · Offline Vector Map'}
        </div>
      </main>
    </div>
  );
};

export default RegionalVectorMapView;
