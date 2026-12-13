import {
  computePolygonAreaSqMeters,
  computePolylineLengthMeters,
  type RegionalVectorMapMetadata,
} from './RegionalVectorMapContract';

/**
 * Deterministic Synthetic Operational Overlays & Intelligence State (TKT-043).
 *
 * IMPORTANT ARCHITECTURAL BOUNDARY:
 * - All entities, routes, planning zones, and intelligence sectors defined here are
 *   SYNTHETIC DEMONSTRATION DATA (`isSyntheticDemo: true`, `nonAuthoritative: true`).
 * - They prove the regional vector map can support future colony-sim logistics,
 *   route planning, exploration, security planning, and intelligence overlays WITHOUT
 *   implementing gameplay rules, an authoritative simulation server, or a route solver.
 * - Static OSM geography stays completely decoupled from both operational overlays
 *   and player-filtered intelligence layers (`colony-sim-design-discussion.md` §13.3).
 */

export type SyntheticUnitKind = 'supply_convoy' | 'recon_patrol' | 'engineering_team';

export interface SyntheticMovingUnit {
  id: string;
  label: string;
  kind: SyntheticUnitKind;
  isSyntheticDemo: true;
  /** Route polyline in absolute UTM EPSG:25832 meters. */
  corridorUtm: [number, number][];
  /** Precomputed total corridor length in meters. */
  corridorLengthMeters: number;
  /** Nominal speed in meters per second (used strictly for deterministic demo movement). */
  speedMetersPerSec: number;
  /** Current distance offset along corridor in meters. */
  distanceMeters: number;
  /** Travel direction (+1 forward, -1 return). */
  direction: 1 | -1;
  /** Current interpolated UTM position [easting, northing]. */
  positionUtm: [number, number];
  /** Current heading in radians (0 = East, PI/2 = North). */
  headingRad: number;
  statusNote: string;
}

export type OperationalRoutePurpose = 'logistics' | 'patrol' | 'expedition';

export interface OperationalRouteOverlay {
  id: string;
  name: string;
  purpose: OperationalRoutePurpose;
  isSyntheticDemo: true;
  /** Ordered planning waypoints in absolute UTM EPSG:25832 meters (not an authoritative graph path). */
  waypointsUtm: [number, number][];
  lengthMeters: number;
  /** Illustrative nominal speed in km/h for demo duration estimation. */
  assumedSpeedKmh: number;
  estimatedDurationMin: number;
  notes: string;
}

export type OperationalZoneKind = 'security' | 'exploration' | 'logistics';

export interface OperationalZoneOverlay {
  id: string;
  name: string;
  kind: OperationalZoneKind;
  isSyntheticDemo: true;
  /** Closed polygon ring in absolute UTM EPSG:25832 meters. */
  ringUtm: [number, number][];
  areaSqKm: number;
  notes: string;
}

export type IntelligenceStatus =
  | 'observed_recent'
  | 'stale_recon'
  | 'unscouted'
  | 'hazard_reported';

/**
 * Player-filtered intelligence sector kept strictly independent of static OSM geography
 * so static roads/water/settlements remain readable regardless of intel freshness.
 */
export interface IntelligenceObservationOverlay {
  id: string;
  sectorName: string;
  status: IntelligenceStatus;
  isSyntheticDemo: true;
  ringUtm: [number, number][];
  areaSqKm: number;
  observationAgeHours: number | null;
  confidenceLabel: string;
  summary: string;
}

export interface RegionalOperationalOverlayState {
  isSyntheticDemo: true;
  nonAuthoritative: true;
  regionId: string;
  simTimeSec: number;
  units: SyntheticMovingUnit[];
  routes: OperationalRouteOverlay[];
  zones: OperationalZoneOverlay[];
  intelSectors: IntelligenceObservationOverlay[];
}

export interface OperationalOverlayVisibility {
  showUnits: boolean;
  showRoutes: boolean;
  showZones: boolean;
  showIntel: boolean;
}

export const DEFAULT_OVERLAY_VISIBILITY: OperationalOverlayVisibility = {
  showUnits: false,
  showRoutes: false,
  showZones: false,
  showIntel: false,
};

export const ALL_OVERLAYS_VISIBLE: OperationalOverlayVisibility = {
  showUnits: true,
  showRoutes: true,
  showZones: true,
  showIntel: true,
};

export function samplePointAlongPolylineUtm(
  points: readonly [number, number][],
  distanceMeters: number
): { positionUtm: [number, number]; headingRad: number } {
  if (points.length === 0) {
    return { positionUtm: [0, 0], headingRad: 0 };
  }
  if (points.length === 1) {
    return { positionUtm: [points[0][0], points[0][1]], headingRad: 0 };
  }
  let remaining = Math.max(0, distanceMeters);
  for (let i = 1; i < points.length; i++) {
    const ax = points[i - 1][0];
    const ay = points[i - 1][1];
    const bx = points[i][0];
    const by = points[i][1];
    const segLen = Math.hypot(bx - ax, by - ay);
    if (segLen <= 1e-6) continue;
    if (remaining <= segLen || i === points.length - 1) {
      const t = Math.min(1, Math.max(0, remaining / segLen));
      return {
        positionUtm: [ax + (bx - ax) * t, ay + (by - ay) * t],
        headingRad: Math.atan2(by - ay, bx - ax),
      };
    }
    remaining -= segLen;
  }
  const last = points[points.length - 1];
  const prev = points[points.length - 2];
  return {
    positionUtm: [last[0], last[1]],
    headingRad: Math.atan2(last[1] - prev[1], last[0] - prev[0]),
  };
}

function makeRectRing(
  centerE: number,
  centerN: number,
  halfWidthM: number,
  halfHeightM: number
): [number, number][] {
  return [
    [centerE - halfWidthM, centerN - halfHeightM],
    [centerE + halfWidthM, centerN - halfHeightM],
    [centerE + halfWidthM, centerN + halfHeightM],
    [centerE - halfWidthM, centerN + halfHeightM],
    [centerE - halfWidthM, centerN - halfHeightM],
  ];
}

function makeHexRing(
  centerE: number,
  centerN: number,
  radiusE: number,
  radiusN: number
): [number, number][] {
  const ring: [number, number][] = [];
  for (let i = 0; i < 6; i++) {
    const angle = (Math.PI / 3) * i + Math.PI / 6;
    ring.push([
      centerE + Math.cos(angle) * radiusE,
      centerN + Math.sin(angle) * radiusN,
    ]);
  }
  ring.push([ring[0][0], ring[0][1]]);
  return ring;
}

export function buildOperationalRouteOverlay(params: {
  id: string;
  name: string;
  purpose: OperationalRoutePurpose;
  waypointsUtm: [number, number][];
  assumedSpeedKmh: number;
  notes: string;
}): OperationalRouteOverlay {
  const lengthMeters = computePolylineLengthMeters(params.waypointsUtm);
  const speedMetersPerMin = (Math.max(1, params.assumedSpeedKmh) * 1000) / 60;
  const estimatedDurationMin = Number((lengthMeters / speedMetersPerMin).toFixed(1));
  return {
    id: params.id,
    name: params.name,
    purpose: params.purpose,
    isSyntheticDemo: true,
    waypointsUtm: params.waypointsUtm.map((p) => [p[0], p[1]]),
    lengthMeters: Math.round(lengthMeters),
    assumedSpeedKmh: params.assumedSpeedKmh,
    estimatedDurationMin,
    notes: params.notes,
  };
}

export function buildOperationalZoneOverlay(params: {
  id: string;
  name: string;
  kind: OperationalZoneKind;
  ringUtm: [number, number][];
  notes: string;
}): OperationalZoneOverlay {
  const ring = params.ringUtm.map((p): [number, number] => [p[0], p[1]]);
  if (
    ring.length >= 3 &&
    (ring[0][0] !== ring[ring.length - 1][0] || ring[0][1] !== ring[ring.length - 1][1])
  ) {
    ring.push([ring[0][0], ring[0][1]]);
  }
  const areaSqKm = Number((computePolygonAreaSqMeters(ring) / 1_000_000).toFixed(2));
  return {
    id: params.id,
    name: params.name,
    kind: params.kind,
    isSyntheticDemo: true,
    ringUtm: ring,
    areaSqKm,
    notes: params.notes,
  };
}

function createUnit(params: {
  id: string;
  label: string;
  kind: SyntheticUnitKind;
  corridorUtm: [number, number][];
  speedMetersPerSec: number;
  initialFraction: number;
  statusNote: string;
}): SyntheticMovingUnit {
  const corridorLengthMeters = computePolylineLengthMeters(params.corridorUtm);
  const distanceMeters = Math.max(
    0,
    Math.min(corridorLengthMeters, corridorLengthMeters * params.initialFraction)
  );
  const sampled = samplePointAlongPolylineUtm(params.corridorUtm, distanceMeters);
  return {
    id: params.id,
    label: params.label,
    kind: params.kind,
    isSyntheticDemo: true,
    corridorUtm: params.corridorUtm.map((p) => [p[0], p[1]]),
    corridorLengthMeters,
    speedMetersPerSec: params.speedMetersPerSec,
    distanceMeters,
    direction: 1,
    positionUtm: sampled.positionUtm,
    headingRad: sampled.headingRad,
    statusNote: params.statusNote,
  };
}

/**
 * Generates deterministic synthetic operational overlays scaled proportionally to the active
 * region's UTM bounds. Works identically on both synthetic corridor fixtures and real Twente packs.
 */
export function createSyntheticOperationalOverlays(
  metadata: RegionalVectorMapMetadata
): RegionalOperationalOverlayState {
  const { minEasting, maxEasting, minNorthing, maxNorthing } = metadata.utmBounds;
  const spanE = maxEasting - minEasting;
  const spanN = maxNorthing - minNorthing;
  const pt = (fx: number, fy: number): [number, number] => [
    minEasting + spanE * fx,
    minNorthing + spanN * fy,
  ];

  const routeEastWest = buildOperationalRouteOverlay({
    id: 'demo-route-logistics-01',
    name: 'Demo Supply Corridor A (W-E)',
    purpose: 'logistics',
    waypointsUtm: [pt(0.2, 0.56), pt(0.38, 0.52), pt(0.55, 0.48), pt(0.74, 0.41)],
    assumedSpeedKmh: 38,
    notes: 'Synthetic multi-waypoint supply route demonstration (no route solver).',
  });

  const routeNorthSouth = buildOperationalRouteOverlay({
    id: 'demo-route-patrol-02',
    name: 'Demo Perimeter Patrol B (N-S)',
    purpose: 'patrol',
    waypointsUtm: [pt(0.52, 0.76), pt(0.54, 0.58), pt(0.58, 0.44), pt(0.49, 0.27)],
    assumedSpeedKmh: 28,
    notes: 'Synthetic security patrol corridor demonstration.',
  });

  const routeExpedition = buildOperationalRouteOverlay({
    id: 'demo-route-expedition-03',
    name: 'Demo Recon Track C (NW)',
    purpose: 'expedition',
    waypointsUtm: [pt(0.42, 0.54), pt(0.32, 0.65), pt(0.24, 0.77)],
    assumedSpeedKmh: 22,
    notes: 'Synthetic exploration corridor into low-intelligence sector.',
  });

  const zones: OperationalZoneOverlay[] = [
    buildOperationalZoneOverlay({
      id: 'demo-zone-logistics-hub',
      name: 'Demo Logistics Staging Area',
      kind: 'logistics',
      ringUtm: makeHexRing(pt(0.44, 0.51)[0], pt(0.44, 0.51)[1], spanE * 0.055, spanN * 0.065),
      notes: 'Synthetic logistics planning polygon (editable vertices).',
    }),
    buildOperationalZoneOverlay({
      id: 'demo-zone-security-perimeter',
      name: 'Demo Eastern Approach Security Sector',
      kind: 'security',
      ringUtm: makeRectRing(pt(0.66, 0.43)[0], pt(0.66, 0.43)[1], spanE * 0.075, spanN * 0.075),
      notes: 'Synthetic area security patrol boundary demonstration.',
    }),
    buildOperationalZoneOverlay({
      id: 'demo-zone-exploration-nw',
      name: 'Demo NW Recon Objective Sector',
      kind: 'exploration',
      ringUtm: makeHexRing(pt(0.25, 0.74)[0], pt(0.25, 0.74)[1], spanE * 0.07, spanN * 0.08),
      notes: 'Synthetic exploration target polygon demonstration.',
    }),
  ];

  const intelSectors: IntelligenceObservationOverlay[] = [
    {
      id: 'demo-intel-central',
      sectorName: 'Central Corridor (Synthetic Intel)',
      status: 'observed_recent',
      isSyntheticDemo: true,
      ringUtm: makeRectRing(pt(0.48, 0.5)[0], pt(0.48, 0.5)[1], spanE * 0.14, spanN * 0.13),
      areaSqKm: Number(
        (computePolygonAreaSqMeters(
          makeRectRing(pt(0.48, 0.5)[0], pt(0.48, 0.5)[1], spanE * 0.14, spanN * 0.13)
        ) / 1_000_000).toFixed(2)
      ),
      observationAgeHours: 0.4,
      confidenceLabel: 'Recent Recon (< 1h)',
      summary: 'Synthetic demo: recent patrol transit; static geography unaffected.',
    },
    {
      id: 'demo-intel-east-hazard',
      sectorName: 'Eastern Industrial Fringe (Synthetic Intel)',
      status: 'hazard_reported',
      isSyntheticDemo: true,
      ringUtm: makeHexRing(pt(0.73, 0.4)[0], pt(0.73, 0.4)[1], spanE * 0.09, spanN * 0.1),
      areaSqKm: Number(
        (computePolygonAreaSqMeters(
          makeHexRing(pt(0.73, 0.4)[0], pt(0.73, 0.4)[1], spanE * 0.09, spanN * 0.1)
        ) / 1_000_000).toFixed(2)
      ),
      observationAgeHours: 3.5,
      confidenceLabel: 'Reported Disruption (3.5h ago)',
      summary: 'Synthetic demo: elevated activity reported; demonstrates decoupled intel styling.',
    },
    {
      id: 'demo-intel-north-stale',
      sectorName: 'Northern Woodland Belt (Synthetic Intel)',
      status: 'stale_recon',
      isSyntheticDemo: true,
      ringUtm: makeRectRing(pt(0.32, 0.75)[0], pt(0.32, 0.75)[1], spanE * 0.15, spanN * 0.11),
      areaSqKm: Number(
        (computePolygonAreaSqMeters(
          makeRectRing(pt(0.32, 0.75)[0], pt(0.32, 0.75)[1], spanE * 0.15, spanN * 0.11)
        ) / 1_000_000).toFixed(2)
      ),
      observationAgeHours: 31.0,
      confidenceLabel: 'Stale Recon (31h ago)',
      summary: 'Synthetic demo: outdated scouting snapshot; base OSM roads remain visible.',
    },
    {
      id: 'demo-intel-south-unscouted',
      sectorName: 'Southern Outer Sector (Synthetic Intel)',
      status: 'unscouted',
      isSyntheticDemo: true,
      ringUtm: makeRectRing(pt(0.35, 0.23)[0], pt(0.35, 0.23)[1], spanE * 0.16, spanN * 0.1),
      areaSqKm: Number(
        (computePolygonAreaSqMeters(
          makeRectRing(pt(0.35, 0.23)[0], pt(0.35, 0.23)[1], spanE * 0.16, spanN * 0.1)
        ) / 1_000_000).toFixed(2)
      ),
      observationAgeHours: null,
      confidenceLabel: 'Unscouted (Unknown Condition)',
      summary: 'Synthetic demo: geography is known from static OSM while current conditions remain unknown.',
    },
  ];

  // Create 12 deterministic moving units across corridors (also stress-testable in benchmarks)
  const units: SyntheticMovingUnit[] = [
    createUnit({
      id: 'demo-unit-convoy-01',
      label: 'Convoy-01 (Demo)',
      kind: 'supply_convoy',
      corridorUtm: routeEastWest.waypointsUtm,
      speedMetersPerSec: 11.0,
      initialFraction: 0.15,
      statusNote: 'Synthetic supply convoy moving along Corridor A',
    }),
    createUnit({
      id: 'demo-unit-convoy-02',
      label: 'Convoy-02 (Demo)',
      kind: 'supply_convoy',
      corridorUtm: routeEastWest.waypointsUtm,
      speedMetersPerSec: 9.5,
      initialFraction: 0.62,
      statusNote: 'Synthetic return haul along Corridor A',
    }),
    createUnit({
      id: 'demo-unit-patrol-01',
      label: 'Patrol-N1 (Demo)',
      kind: 'recon_patrol',
      corridorUtm: routeNorthSouth.waypointsUtm,
      speedMetersPerSec: 8.0,
      initialFraction: 0.28,
      statusNote: 'Synthetic perimeter patrol on Corridor B',
    }),
    createUnit({
      id: 'demo-unit-patrol-02',
      label: 'Recon-NW1 (Demo)',
      kind: 'recon_patrol',
      corridorUtm: routeExpedition.waypointsUtm,
      speedMetersPerSec: 6.5,
      initialFraction: 0.44,
      statusNote: 'Synthetic scouting team along Track C',
    }),
    createUnit({
      id: 'demo-unit-eng-01',
      label: 'Eng-Team-1 (Demo)',
      kind: 'engineering_team',
      corridorUtm: [pt(0.36, 0.46), pt(0.46, 0.5), pt(0.6, 0.47)],
      speedMetersPerSec: 7.5,
      initialFraction: 0.35,
      statusNote: 'Synthetic logistics maintenance unit',
    }),
    createUnit({
      id: 'demo-unit-convoy-03',
      label: 'Convoy-03 (Demo)',
      kind: 'supply_convoy',
      corridorUtm: [pt(0.28, 0.34), pt(0.46, 0.42), pt(0.68, 0.56)],
      speedMetersPerSec: 10.2,
      initialFraction: 0.5,
      statusNote: 'Synthetic cross-regional freight run',
    }),
  ];

  return {
    isSyntheticDemo: true,
    nonAuthoritative: true,
    regionId: metadata.regionId,
    simTimeSec: 0,
    units,
    routes: [routeEastWest, routeNorthSouth, routeExpedition],
    zones,
    intelSectors,
  };
}

/**
 * Pure deterministic step advancing synthetic moving symbols by `deltaSeconds`.
 * Bounces smoothly between corridor endpoints without modifying static geography.
 */
export function advanceSyntheticOverlays(
  state: RegionalOperationalOverlayState,
  deltaSeconds: number
): RegionalOperationalOverlayState {
  if (!Number.isFinite(deltaSeconds) || deltaSeconds <= 0) {
    return state;
  }
  const nextUnits: SyntheticMovingUnit[] = state.units.map((unit) => {
    const totalLen = unit.corridorLengthMeters;
    if (totalLen <= 1e-3) return unit;

    let dist = unit.distanceMeters + unit.direction * unit.speedMetersPerSec * deltaSeconds;
    let dir: 1 | -1 = unit.direction;
    // Reflect cleanly across corridor endpoints even for large demo time steps
    let guard = 0;
    while ((dist > totalLen || dist < 0) && guard < 16) {
      if (dist > totalLen) {
        dist = 2 * totalLen - dist;
        dir = -1;
      } else if (dist < 0) {
        dist = -dist;
        dir = 1;
      }
      guard += 1;
    }
    dist = Math.max(0, Math.min(totalLen, dist));
    const sampled = samplePointAlongPolylineUtm(unit.corridorUtm, dist);
    const headingRad = dir === 1 ? sampled.headingRad : sampled.headingRad + Math.PI;
    return {
      ...unit,
      distanceMeters: dist,
      direction: dir,
      positionUtm: sampled.positionUtm,
      headingRad,
    };
  });

  return {
    ...state,
    simTimeSec: state.simTimeSec + deltaSeconds,
    units: nextUnits,
  };
}

export function appendRouteWaypoint(
  state: RegionalOperationalOverlayState,
  routeId: string,
  waypointUtm: [number, number]
): RegionalOperationalOverlayState {
  return {
    ...state,
    routes: state.routes.map((route) => {
      if (route.id !== routeId) return route;
      return buildOperationalRouteOverlay({
        id: route.id,
        name: route.name,
        purpose: route.purpose,
        waypointsUtm: [...route.waypointsUtm, [waypointUtm[0], waypointUtm[1]]],
        assumedSpeedKmh: route.assumedSpeedKmh,
        notes: route.notes,
      });
    }),
  };
}

export function updateRouteWaypoints(
  state: RegionalOperationalOverlayState,
  routeId: string,
  waypointsUtm: [number, number][]
): RegionalOperationalOverlayState {
  if (waypointsUtm.length < 2) return state;
  return {
    ...state,
    routes: state.routes.map((route) => {
      if (route.id !== routeId) return route;
      return buildOperationalRouteOverlay({
        id: route.id,
        name: route.name,
        purpose: route.purpose,
        waypointsUtm,
        assumedSpeedKmh: route.assumedSpeedKmh,
        notes: route.notes,
      });
    }),
  };
}

export function updateZoneRing(
  state: RegionalOperationalOverlayState,
  zoneId: string,
  ringUtm: [number, number][]
): RegionalOperationalOverlayState {
  if (ringUtm.length < 3) return state;
  return {
    ...state,
    zones: state.zones.map((zone) => {
      if (zone.id !== zoneId) return zone;
      return buildOperationalZoneOverlay({
        id: zone.id,
        name: zone.name,
        kind: zone.kind,
        ringUtm,
        notes: zone.notes,
      });
    }),
  };
}

export function addOperationalRoute(
  state: RegionalOperationalOverlayState,
  route: OperationalRouteOverlay
): RegionalOperationalOverlayState {
  return {
    ...state,
    routes: [...state.routes, route],
  };
}

export function addOperationalZone(
  state: RegionalOperationalOverlayState,
  zone: OperationalZoneOverlay
): RegionalOperationalOverlayState {
  return {
    ...state,
    zones: [...state.zones, zone],
  };
}
