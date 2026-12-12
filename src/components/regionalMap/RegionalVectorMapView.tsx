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
import { Draw, Modify, defaults as defaultInteractions } from 'ol/interaction.js';
import ScaleLine from 'ol/control/ScaleLine.js';
import {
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
  Route,
  ShieldAlert,
  StepForward,
  Truck,
  X,
} from 'lucide-react';
import {
  REGIONAL_VECTOR_LAYER_IDS,
  REGIONAL_VECTOR_LAYER_SPEC_BY_ID,
  decodeRegionalLayerPayload,
  utmToRegionalDestination,
  type EncodedRegionalVectorLayerPayload,
  type RegionalDestinationHandoff,
  type RegionalVectorFeature,
  type RegionalVectorLayerId,
  type RegionalVectorMapManifest,
} from '../../world/regionalMap/RegionalVectorMapContract';
import {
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
  ensureUtm32NOlProjection,
  regionalFeatureToOlFeature,
} from '../../world/regionalMap/RegionalMapProjectionOl';
import {
  DESTINATION_MARKER_STYLE,
  styleExtractBoundary,
  styleIntelSectorFeature,
  styleLandWaterFeature,
  styleMovingUnitFeature,
  styleOperationalRouteFeature,
  styleOperationalZoneFeature,
  styleSettlementFeature,
  styleStrategicFootprintFeature,
  styleTransportFeature,
} from '../../world/regionalMap/RegionalMapStyles';

export type RegionalInteractionTool = 'select' | 'draw_route' | 'draw_zone';

export interface SelectedRegionalItem {
  domain: 'static_geography' | 'synthetic_unit' | 'synthetic_route' | 'synthetic_zone' | 'synthetic_intel' | 'coordinate_pin';
  id: string;
  title: string;
  subtitle: string;
  attributes: Array<{ label: string; value: string }>;
  isSyntheticDemo: boolean;
}

export interface RegionalVectorMapDiagnostics {
  ready: boolean;
  sourceKind: 'sqlite_pack' | 'synthetic_fallback' | null;
  regionId: string | null;
  snapshotId: string | null;
  snapshotMode: string | null;
  fileSizeBytes: number;
  manifestLoadMs: number;
  initialOverviewLoadMs: number;
  loadedLayers: RegionalVectorLayerId[];
  layerLoadTimesMs: Partial<Record<RegionalVectorLayerId, number>>;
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
  lastDestination: RegionalDestinationHandoff | null;
}

interface RegionalVectorMapHarnessApi {
  waitUntilReady: (timeoutMs?: number) => Promise<RegionalVectorMapDiagnostics>;
  getDiagnostics: () => RegionalVectorMapDiagnostics;
  setView: (centerUtm: [number, number], resolutionMetersPerPx: number) => Promise<void>;
  panStep: (dxMeters: number, dyMeters: number) => Promise<number>;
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

export interface RegionalVectorMapViewProps {
  apiBaseUrl?: string;
}

const STATIC_LAYER_TOGGLES: ReadonlyArray<{ id: RegionalVectorLayerId; label: string }> = [
  { id: 'extract_boundary', label: 'Extract Boundary' },
  { id: 'land_water_overview', label: 'Land & Water' },
  { id: 'transport_primary', label: 'Primary Roads & Rail' },
  { id: 'transport_secondary', label: 'Secondary Roads' },
  { id: 'strategic_footprints', label: 'Major Footprints' },
  { id: 'settlements_major', label: 'Settlements & Stations' },
  { id: 'settlements_minor', label: 'Districts & POIs' },
];

export const RegionalVectorMapView: React.FC<RegionalVectorMapViewProps> = ({
  apiBaseUrl = '/api/regional-map',
}) => {
  const mapContainerRef = useRef<HTMLDivElement | null>(null);
  const olMapRef = useRef<OlMap | null>(null);

  // OpenLayers VectorSources separated cleanly by static geography vs dynamic synthetic state
  const staticSourcesRef = useRef<Record<RegionalVectorLayerId, VectorSource> | null>(null);
  const staticLayersRef = useRef<Record<RegionalVectorLayerId, VectorLayer<VectorSource> | VectorImageLayer<VectorSource>> | null>(null);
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

  const [loadedLayers, setLoadedLayers] = useState<RegionalVectorLayerId[]>([]);
  const loadedLayersSetRef = useRef<Set<RegionalVectorLayerId>>(new Set());
  const inflightLayerPromisesRef = useRef<Map<RegionalVectorLayerId, Promise<void>>>(new Map());

  const [staticVisibility, setStaticVisibility] = useState<Record<RegionalVectorLayerId, boolean>>({
    extract_boundary: true,
    land_water_overview: true,
    transport_primary: true,
    settlements_major: true,
    transport_secondary: true,
    settlements_minor: true,
    strategic_footprints: true,
  });

  const [overlayVisibility, setOverlayVisibility] = useState<OperationalOverlayVisibility>(
    DEFAULT_OVERLAY_VISIBILITY
  );

  const [overlayState, setOverlayState] = useState<RegionalOperationalOverlayState | null>(null);
  const overlayStateRef = useRef<RegionalOperationalOverlayState | null>(null);

  const [activeTool, setActiveTool] = useState<RegionalInteractionTool>('select');
  const activeToolRef = useRef<RegionalInteractionTool>('select');
  activeToolRef.current = activeTool;

  const [newRoutePurpose, setNewRoutePurpose] = useState<OperationalRoutePurpose>('logistics');
  const [newZoneKind, setNewZoneKind] = useState<OperationalZoneKind>('security');
  const [isPlayingUnits, setIsPlayingUnits] = useState<boolean>(true);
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
    layerLoadTimesMs: {} as Partial<Record<RegionalVectorLayerId, number>>,
    loadedFeatureCount: 0,
    loadedVertexCount: 0,
    totalCompressedBytesLoaded: 0,
    lastRenderMs: 0,
    lastOverlayUpdateMs: 0,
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

  const loadLayerIfNeeded = useCallback(
    async (
      layerId: RegionalVectorLayerId,
      activeManifest: RegionalVectorMapManifest
    ): Promise<void> => {
      if (loadedLayersSetRef.current.has(layerId)) {
        return;
      }
      const existingPromise = inflightLayerPromisesRef.current.get(layerId);
      if (existingPromise) {
        return existingPromise;
      }
      const entry = activeManifest.layers.find((l) => l.layerId === layerId);
      if (!entry) return;

      const task = (async () => {
        const t0 = performance.now();
        try {
          const res = await fetch(entry.url);
          if (!res.ok) {
            throw new Error(`HTTP ${res.status} loading regional layer "${layerId}"`);
          }
          const encoded = (await res.json()) as EncodedRegionalVectorLayerPayload;
          const decoded: RegionalVectorFeature[] = decodeRegionalLayerPayload(encoded);
          const olFeatures = decoded.map(regionalFeatureToOlFeature);

          const src = staticSourcesRef.current?.[layerId];
          if (src) {
            src.clear(true);
            src.addFeatures(olFeatures);
          }

          const elapsedMs = Number((performance.now() - t0).toFixed(2));
          loadedLayersSetRef.current.add(layerId);
          perfStatsRef.current.layerLoadTimesMs[layerId] = elapsedMs;
          perfStatsRef.current.loadedFeatureCount += entry.featureCount;
          perfStatsRef.current.loadedVertexCount += entry.vertexCount;
          perfStatsRef.current.totalCompressedBytesLoaded += entry.compressedBytes;
          setLoadedLayers(Array.from(loadedLayersSetRef.current));
        } finally {
          inflightLayerPromisesRef.current.delete(layerId);
        }
      })();

      inflightLayerPromisesRef.current.set(layerId, task);
      return task;
    },
    []
  );

  const ensureDetailLayersForResolution = useCallback(
    (resolution: number, activeManifest: RegionalVectorMapManifest) => {
      for (const layerId of REGIONAL_VECTOR_LAYER_IDS) {
        const spec = REGIONAL_VECTOR_LAYER_SPEC_BY_ID[layerId];
        if (
          spec.maxResolutionMetersPerPx === null ||
          resolution <= spec.maxResolutionMetersPerPx
        ) {
          void loadLayerIfNeeded(layerId, activeManifest);
        }
      }
    },
    [loadLayerIfNeeded]
  );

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
        (f) => {
          const feat = f as Feature<Geometry>;
          const domain = String(feat.get('featureDomain') ?? '');
          const prio = priorityOrder[domain] ?? 0;
          if (prio > bestPriority) {
            bestPriority = prio;
            bestFeature = feat;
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
        const anchor = (feat.get('anchorUtm') as [number, number] | undefined) ?? coordinateUtm;
        const name = (feat.get('name') as string | null) ?? null;
        const ref = (feat.get('ref') as string | null) ?? null;
        const kind = String(feat.get('kind') ?? 'feature');
        const osmType = (feat.get('osmType') as RegionalVectorFeature['osmType']) ?? 'way';
        const osmId = Number(feat.get('osmId') ?? 0);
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
          { label: 'Layer', value: String(feat.get('layerId') ?? '') },
        ];
        if (ref) attrs.push({ label: 'Route Ref', value: ref });
        if (feat.get('areaSqMeters')) {
          attrs.push({
            label: 'Area',
            value: `${(Number(feat.get('areaSqMeters')) / 10_000).toFixed(2)} ha`,
          });
        }
        if (feat.get('lengthMeters')) {
          attrs.push({
            label: 'Segment Length',
            value: `${(Number(feat.get('lengthMeters')) / 1000).toFixed(2)} km`,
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

  // Initialize OpenLayers map, load offline manifest & overview layers
  useEffect(() => {
    let disposed = false;
    const container = mapContainerRef.current;
    if (!container) return;

    const utmProjection = ensureUtm32NOlProjection();

    const staticSources: Record<RegionalVectorLayerId, VectorSource> = {
      extract_boundary: new VectorSource(),
      land_water_overview: new VectorSource(),
      transport_primary: new VectorSource(),
      settlements_major: new VectorSource(),
      transport_secondary: new VectorSource(),
      settlements_minor: new VectorSource(),
      strategic_footprints: new VectorSource(),
    };
    staticSourcesRef.current = staticSources;

    // Static base layers use VectorImageLayer so interactive pan/zoom blits cached offscreen bitmaps
    const extractLayer = new VectorImageLayer({
      source: staticSources.extract_boundary,
      style: styleExtractBoundary,
      imageRatio: 1.5,
      zIndex: 5,
    });
    const landWaterLayer = new VectorImageLayer({
      source: staticSources.land_water_overview,
      style: styleLandWaterFeature,
      imageRatio: 1.5,
      zIndex: 10,
    });
    const footprintsLayer = new VectorImageLayer({
      source: staticSources.strategic_footprints,
      style: styleStrategicFootprintFeature,
      maxResolution: REGIONAL_VECTOR_LAYER_SPEC_BY_ID.strategic_footprints.maxResolutionMetersPerPx ?? undefined,
      imageRatio: 1.5,
      zIndex: 18,
    });
    const transportSecondaryLayer = new VectorImageLayer({
      source: staticSources.transport_secondary,
      style: styleTransportFeature,
      maxResolution: REGIONAL_VECTOR_LAYER_SPEC_BY_ID.transport_secondary.maxResolutionMetersPerPx ?? undefined,
      imageRatio: 1.5,
      zIndex: 25,
    });
    const transportPrimaryLayer = new VectorImageLayer({
      source: staticSources.transport_primary,
      style: styleTransportFeature,
      imageRatio: 1.5,
      zIndex: 30,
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

    staticLayersRef.current = {
      extract_boundary: extractLayer,
      land_water_overview: landWaterLayer,
      transport_primary: transportPrimaryLayer,
      settlements_major: settlementsMajorLayer,
      transport_secondary: transportSecondaryLayer,
      settlements_minor: settlementsMinorLayer,
      strategic_footprints: footprintsLayer,
    };

    // Dynamic operational overlay layers (strictly decoupled from static geography)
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
      zIndex: 15,
    });
    const zonesLayer = new VectorLayer({
      source: zonesSource,
      style: styleOperationalZoneFeature,
      zIndex: 50,
    });
    const routesLayer = new VectorLayer({
      source: routesSource,
      style: styleOperationalRouteFeature,
      zIndex: 55,
    });
    const unitsLayer = new VectorLayer({
      source: unitsSource,
      style: styleMovingUnitFeature,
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
        landWaterLayer,
        extractLayer,
        intelLayer,
        footprintsLayer,
        transportSecondaryLayer,
        transportPrimaryLayer,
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
        minResolution: 1.5,
        maxResolution: 180,
      }),
    });

    olMapRef.current = map;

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
    extractLayer.on('prerender', () => {
      renderStartMs = performance.now();
    });
    map.on('postrender', () => {
      if (renderStartMs > 0) {
        perfStatsRef.current.lastRenderMs = Number((performance.now() - renderStartMs).toFixed(3));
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
        if (manifestRef.current) {
          ensureDetailLayersForResolution(res, manifestRef.current);
        }
      }
    });

    // Fetch offline manifest and initial overview layers
    (async () => {
      try {
        const tManifest0 = performance.now();
        const res = await fetch(`${apiBaseUrl.replace(/\/+$/, '')}/manifest`);
        if (!res.ok) {
          const text = await res.text();
          throw new Error(`Manifest HTTP ${res.status}: ${text}`);
        }
        const loadedManifest = (await res.json()) as RegionalVectorMapManifest;
        if (disposed) return;

        perfStatsRef.current.manifestLoadMs = Number((performance.now() - tManifest0).toFixed(2));
        manifestRef.current = loadedManifest;
        setManifest(loadedManifest);

        // Fit map view cleanly to the region's UTM bounds
        const b = loadedManifest.metadata.utmBounds;
        const center: [number, number] = [
          (b.minEasting + b.maxEasting) * 0.5,
          (b.minNorthing + b.maxNorthing) * 0.5,
        ];
        const mapSize = map.getSize() ?? [1280, 720];
        const fitRes = Math.max(
          (b.maxEasting - b.minEasting) / Math.max(320, mapSize[0] * 0.9),
          (b.maxNorthing - b.minNorthing) / Math.max(240, mapSize[1] * 0.9)
        );
        const tOv0 = performance.now();
        map.getView().setCenter(center);
        map.getView().setResolution(Math.min(180, Math.max(4, fitRes)));
        setViewResolution(map.getView().getResolution() ?? 42);

        // Initialize deterministic synthetic operational overlays
        const initialOverlays = createSyntheticOperationalOverlays(loadedManifest.metadata);
        overlayStateRef.current = initialOverlays;
        setOverlayState(initialOverlays);
        syncOperationalLayersFromState(initialOverlays);

        // Load overview layers in parallel (awaiting any in-flight fetches triggered by resolution change)
        const overviewIds: RegionalVectorLayerId[] = [
          'extract_boundary',
          'land_water_overview',
          'transport_primary',
          'settlements_major',
        ];
        await Promise.all(overviewIds.map((id) => loadLayerIfNeeded(id, loadedManifest)));
        if (disposed) return;

        perfStatsRef.current.initialOverviewLoadMs = Number((performance.now() - tOv0).toFixed(2));
        isReadyRef.current = true;
        setIsReady(true);

        // Also trigger any detail layers already visible at initial resolution
        const currentRes = map.getView().getResolution() ?? 42;
        ensureDetailLayersForResolution(currentRes, loadedManifest);
      } catch (err) {
        if (!disposed) {
          setLoadError(err instanceof Error ? err.message : String(err));
        }
      }
    })();

    return () => {
      disposed = true;
      isReadyRef.current = false;
      map.setTarget(undefined);
      olMapRef.current = null;
    };
  }, [
    apiBaseUrl,
    ensureDetailLayersForResolution,
    inspectHitAtCoordinate,
    loadLayerIfNeeded,
    syncOperationalLayersFromState,
  ]);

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
    const buildDiagnostics = (): RegionalVectorMapDiagnostics => {
      const view = olMapRef.current?.getView();
      const center = view?.getCenter() ?? [0, 0];
      const m = manifestRef.current;
      const ov = overlayStateRef.current;
      return {
        ready: isReadyRef.current,
        sourceKind: m?.sourceKind ?? null,
        regionId: m?.metadata.regionId ?? null,
        snapshotId: m?.metadata.snapshotId ?? null,
        snapshotMode: m?.metadata.snapshotMode ?? null,
        fileSizeBytes: m?.fileSizeBytes ?? 0,
        manifestLoadMs: perfStatsRef.current.manifestLoadMs,
        initialOverviewLoadMs: perfStatsRef.current.initialOverviewLoadMs,
        loadedLayers: Array.from(loadedLayersSetRef.current),
        layerLoadTimesMs: { ...perfStatsRef.current.layerLoadTimesMs },
        loadedFeatureCount: perfStatsRef.current.loadedFeatureCount,
        loadedVertexCount: perfStatsRef.current.loadedVertexCount,
        totalCompressedBytesLoaded: perfStatsRef.current.totalCompressedBytesLoaded,
        currentResolutionMetersPerPx: view?.getResolution() ?? 0,
        currentCenterUtm: [center[0], center[1]],
        lastRenderMs: perfStatsRef.current.lastRenderMs,
        lastOverlayUpdateMs: perfStatsRef.current.lastOverlayUpdateMs,
        syntheticUnitCount: ov?.units.length ?? 0,
        syntheticRouteCount: ov?.routes.length ?? 0,
        syntheticZoneCount: ov?.zones.length ?? 0,
        syntheticIntelCount: ov?.intelSectors.length ?? 0,
        lastDestination: lastDestinationRef.current,
      };
    };

    const waitNextFrame = (): Promise<void> =>
      new Promise((resolve) => requestAnimationFrame(() => resolve()));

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
      setView: async (centerUtm, resolutionMetersPerPx) => {
        const map = olMapRef.current;
        if (!map) return;
        map.getView().setCenter(centerUtm);
        map.getView().setResolution(resolutionMetersPerPx);
        map.renderSync();
        if (manifestRef.current) {
          ensureDetailLayersForResolution(resolutionMetersPerPx, manifestRef.current);
          // Wait for any triggered detail layer fetches to settle
          const inflight = Array.from(inflightLayerPromisesRef.current.values());
          if (inflight.length > 0) {
            await Promise.all(inflight);
          }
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
          const frac = ((i * 0.137) % 1);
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
      delete window.__REGIONAL_VECTOR_MAP_HARNESS__;
    };
  }, [ensureDetailLayersForResolution, inspectHitAtCoordinate, syncMovingUnitsFast]);

  const handleZoomBy = (factor: number) => {
    const view = olMapRef.current?.getView();
    if (!view) return;
    const current = view.getResolution() ?? 42;
    view.animate({
      resolution: Math.min(180, Math.max(1.5, current * factor)),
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

  const scaleLabel = useMemo(() => {
    if (viewResolution >= 30) return 'Overview';
    if (viewResolution >= 12) return 'Regional';
    return 'District';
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
          <a
            href="/"
            className="inline-flex items-center gap-1 px-2 py-1 rounded border border-slate-700 text-[11px] font-medium text-slate-300 hover:text-slate-100 hover:bg-slate-900 whitespace-nowrap shrink-0 transition"
            title="Return to Local 3D Viewer"
          >
            <ArrowLeft className="w-3 h-3" />
            3D View
          </a>
        </div>

        {/* Scrollable Planning Controls */}
        <div className="flex-1 overflow-y-auto px-3.5 py-3 space-y-4">
          {/* Dataset Provenance */}
          <section className="space-y-1.5 border-b border-slate-800/80 pb-3">
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                Geographic Source
              </span>
              <span className="text-[10px] font-mono tabular-nums text-slate-300 px-1.5 py-0.5 rounded bg-slate-900 border border-slate-800">
                {manifest?.sourceKind === 'sqlite_pack' ? 'RVMAP1 SQLite' : 'Synthetic Fixture'}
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
                  {loadedLayers.length} / {REGIONAL_VECTOR_LAYER_IDS.length} loaded
                </dd>
              </dl>
            ) : loadError ? (
              <p className="text-xs text-red-400">{loadError}</p>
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
              <button
                type="button"
                onClick={handleResetSyntheticOverlays}
                className="text-[10px] text-slate-400 hover:text-slate-200 underline cursor-pointer"
              >
                Reset
              </button>
            </div>
            <p className="text-[11px] text-slate-400 leading-snug">
              Non-authoritative demonstration data proving dynamic symbols, editable routes, area planning, and decoupled intelligence.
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
            <div className="flex items-center gap-1.5">
              <Layers className="w-3.5 h-3.5 text-slate-400" />
              <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                Static OSM Geography
              </span>
            </div>
            <div className="space-y-1">
              {STATIC_LAYER_TOGGLES.map((layer) => {
                const visible = staticVisibility[layer.id];
                const isLoaded = loadedLayers.includes(layer.id);
                const spec = REGIONAL_VECTOR_LAYER_SPEC_BY_ID[layer.id];
                return (
                  <button
                    key={layer.id}
                    type="button"
                    onClick={() =>
                      setStaticVisibility((prev) => ({ ...prev, [layer.id]: !prev[layer.id] }))
                    }
                    className={`w-full flex items-center justify-between px-2.5 py-1 rounded border text-[11px] cursor-pointer transition ${
                      visible
                        ? 'bg-slate-900/80 border-slate-800 text-slate-200'
                        : 'bg-slate-950 border-slate-900 text-slate-500'
                    }`}
                  >
                    <span className="truncate">{layer.label}</span>
                    <span className="text-[10px] font-mono text-slate-400 shrink-0 ml-2">
                      {!visible
                        ? 'Hidden'
                        : isLoaded
                          ? spec.tier
                          : `<= ${spec.maxResolutionMetersPerPx} m/px`}
                    </span>
                  </button>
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
