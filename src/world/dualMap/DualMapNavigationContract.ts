import {
  EPSG_25832_CODE,
  RegionalProjection,
} from '../tiling/RegionalProjection';
import { formatTileId, type UtmBox2D } from '../tiling/TileGrid';
import type {
  RegionalDestinationHandoff,
  RegionalOsmElementType,
  RegionalVectorMapManifest,
} from '../regionalMap/RegionalVectorMapContract';
import type { TilePackMetadata } from '../tiling/TilePackContract';
import type { TilePackManifestPayload } from '../tiling/TileStreamManager';

/**
 * Active workspace map mode in the integrated dual-map application (TKT-044).
 * Exactly one map renderer is mounted and active at a time.
 */
export type MapWorkspaceMode = 'local' | 'regional';

/**
 * Outgoing renderer resource release policy during mode transitions.
 * - `full_release`: Unmount and fully dispose the outgoing renderer, WebGL/OpenLayers
 *   contexts, workers, buffers, and caches (default TKT-044 reference policy).
 * - `bounded_warm_cache`: Unmount and fully dispose the outgoing active renderer, while
 *   optionally retaining strictly bounded raw data/manifest metadata (never an active
 *   second renderer or GPU/DOM resources) for A/B return-latency comparison.
 */
export type DualMapTransitionPolicy = 'full_release' | 'bounded_warm_cache';

/**
 * Explicit coverage-based destination and renderer readiness state.
 * Geographic readiness is deliberately decoupled from future authoritative simulation readiness.
 */
export type DualMapReadinessStatus =
  | 'idle'
  | 'loading'
  | 'ready'
  | 'valid_empty'
  | 'outside_coverage'
  | 'snapshot_mismatch'
  | 'failed'
  | 'cancelled';

/**
 * Ongoing non-blocking viewport streaming state AFTER a destination transition has
 * already been presented to the user. Ordinary local panning/zooming updates this
 * telemetry without reopening the blocking destination-transition overlay or regressing
 * the transition's settled geographic readiness.
 */
export type ContinuousViewportStreamingStatus =
  | 'idle'
  | 'ready'
  | 'streaming'
  | 'valid_empty'
  | 'outside_coverage'
  | 'degraded';

export interface ContinuousViewportStreamingSnapshot {
  status: ContinuousViewportStreamingStatus;
  requiredTileCount: number;
  loadedVisibleTileCount: number;
  emptyVisibleTileCount: number;
  pendingVisibleTileCount: number;
  failedVisibleTileCount: number;
  errorMessage: string | null;
}

export interface LocalViewportCoverageSummaryInput {
  status: 'idle' | 'loading' | 'ready' | 'valid_empty' | 'outside_coverage' | 'failed';
  requiredTileCount: number;
  loadedVisibleTileCount: number;
  visibleNonEmptyTileCount: number;
  visibleEmptyTileCount: number;
  pendingVisibleTileCount: number;
  failedVisibleTileCount: number;
  lastError: string | null;
}

export interface LocalTransitionReadinessDecision {
  /** Latched true once the destination has been presented (`ready` or `valid_empty` with >= 1 rendered frame). */
  transitionSettled: boolean;
  /** Destination-transition status to emit while transition is unsettled (or at the moment of settlement); null during continuous post-arrival streaming. */
  transitionStatusToReport: DualMapReadinessStatus | null;
  /** True only while an actual unsettled destination transition requires a blocking overlay. */
  showBlockingDestinationOverlay: boolean;
  /** Non-blocking continuous viewport streaming state for diagnostics / post-arrival telemetry. */
  continuousStreaming: ContinuousViewportStreamingSnapshot;
}

/**
 * Pure policy separating destination-transition readiness from continuous local
 * viewport-streaming readiness (TKT-044 correction pass).
 *
 * - Before a destination is presented (`transitionAlreadySettled === false`),
 *   loading, failure, out-of-coverage, and presentation-frame gates drive the
 *   explicit destination transition lifecycle and blocking overlay.
 * - Once presented (`transitionAlreadySettled === true`), ordinary local panning
 *   and zooming NEVER re-triggers the blocking destination loading overlay or
 *   regresses destination transition readiness back to `'loading'`.
 */
export function evaluateLocalTransitionReadinessStep(params: {
  transitionAlreadySettled: boolean;
  viewportSummary: LocalViewportCoverageSummaryInput;
  framesRendered: number;
}): LocalTransitionReadinessDecision {
  const { transitionAlreadySettled, viewportSummary: summary, framesRendered } = params;

  const continuousStatus: ContinuousViewportStreamingStatus =
    summary.status === 'loading'
      ? 'streaming'
      : summary.status === 'failed'
        ? 'degraded'
        : summary.status;

  const continuousStreaming: ContinuousViewportStreamingSnapshot = {
    status: continuousStatus,
    requiredTileCount: summary.requiredTileCount,
    loadedVisibleTileCount: summary.loadedVisibleTileCount,
    emptyVisibleTileCount: summary.visibleEmptyTileCount,
    pendingVisibleTileCount: summary.pendingVisibleTileCount,
    failedVisibleTileCount: summary.failedVisibleTileCount,
    errorMessage: summary.lastError,
  };

  if (transitionAlreadySettled) {
    return {
      transitionSettled: true,
      transitionStatusToReport: null,
      showBlockingDestinationOverlay: false,
      continuousStreaming,
    };
  }

  if (summary.status === 'failed') {
    return {
      transitionSettled: false,
      transitionStatusToReport: 'failed',
      showBlockingDestinationOverlay: true,
      continuousStreaming,
    };
  }

  if (summary.status === 'outside_coverage') {
    return {
      transitionSettled: false,
      transitionStatusToReport: 'outside_coverage',
      showBlockingDestinationOverlay: true,
      continuousStreaming,
    };
  }

  if (summary.status === 'valid_empty') {
    if (framesRendered >= 1) {
      return {
        transitionSettled: true,
        transitionStatusToReport: 'valid_empty',
        showBlockingDestinationOverlay: false,
        continuousStreaming,
      };
    }
    return {
      transitionSettled: false,
      transitionStatusToReport: 'loading',
      showBlockingDestinationOverlay: true,
      continuousStreaming,
    };
  }

  if (summary.status === 'ready') {
    if (framesRendered >= 1) {
      return {
        transitionSettled: true,
        transitionStatusToReport: 'ready',
        showBlockingDestinationOverlay: false,
        continuousStreaming,
      };
    }
    return {
      transitionSettled: false,
      transitionStatusToReport: 'loading',
      showBlockingDestinationOverlay: true,
      continuousStreaming,
    };
  }

  return {
    transitionSettled: false,
    transitionStatusToReport: 'loading',
    showBlockingDestinationOverlay: true,
    continuousStreaming,
  };
}

/**
 * Serializable camera state for the Local 3D renderer.
 * Coordinates are stored in absolute ETRS89 / UTM Zone 32N (`EPSG:25832`) meters so
 * camera persistence remains invariant across local mosaics with different origins.
 */
export interface LocalCameraSnapshot {
  projectionId: typeof EPSG_25832_CODE;
  utmEasting: number;
  utmNorthing: number;
  zoom: number;
  azimuthDeg: number;
  tiltRad?: number;
}

/**
 * Serializable camera state for the Regional 2D vector map.
 */
export interface RegionalCameraSnapshot {
  projectionId: typeof EPSG_25832_CODE;
  centerUtm: [number, number];
  resolutionMetersPerPx: number;
}

/**
 * Explicit destination handoff request from the Regional 2D map into Local 3D.
 */
export interface DualMapDestinationRequest {
  requestId: number;
  kind: 'mode_switch' | 'enter_destination';
  projectionId: typeof EPSG_25832_CODE;
  utmEasting: number;
  utmNorthing: number;
  snapshotId: string | null;
  sourceSha256: string | null;
  regionId: string | null;
  selectedFeatureId: string | null;
  selectedFeatureName: string | null;
  selectedFeatureKind: string | null;
  osmType: RegionalOsmElementType | null;
  osmId: number | null;
  label: string;
  requestedAtMs: number;
  handoff?: RegionalDestinationHandoff | null;
}

/**
 * Detailed geographic readiness metrics evaluated from actual tile/layer coverage
 * (never from a wall-clock timer or mounted-canvas assumption).
 */
export interface DualMapReadinessDetail {
  requiredTileCount: number;
  loadedVisibleTileCount: number;
  emptyVisibleTileCount: number;
  pendingVisibleTileCount: number;
  failedVisibleTileCount: number;
  renderedFramesAtDestination: number;
  destinationTileId: string | null;
  withinMosaicGrid: boolean;
  snapshotCompatible: boolean;
  errorMessage: string | null;
}

/**
 * Explicit architectural boundary keeping geographic readiness decoupled from
 * future authoritative colony simulation state (TKT-044 / colony-sim design §13–15).
 */
export interface DualMapSimulationReadinessBoundary {
  geographyStatus: DualMapReadinessStatus;
  geographyReady: boolean;
  authoritativeSimulationReady: boolean;
  simulationReadinessReason: string;
  /** External simulation tick counter; mode switching must never advance, reset, or duplicate it. */
  simulationTickCount: number;
}

export interface DualMapTransitionRecord {
  transitionId: number;
  fromMode: MapWorkspaceMode;
  toMode: MapWorkspaceMode;
  kind: 'mode_switch' | 'enter_destination' | 'cancel';
  policy: DualMapTransitionPolicy;
  startedAtMs: number;
  completedAtMs: number | null;
  finalStatus: DualMapReadinessStatus;
  destinationUtm: [number, number] | null;
  destinationLabel: string | null;
}

export interface DualMapWorkspaceState {
  activeMode: MapWorkspaceMode;
  transitionPolicy: DualMapTransitionPolicy;
  transitionId: number;
  readinessStatus: DualMapReadinessStatus;
  readinessMessage: string | null;
  readinessDetail: DualMapReadinessDetail | null;
  continuousStreaming: ContinuousViewportStreamingSnapshot | null;
  savedLocalCamera: LocalCameraSnapshot | null;
  savedRegionalCamera: RegionalCameraSnapshot | null;
  activeDestinationRequest: DualMapDestinationRequest | null;
  lastCommittedDestination: DualMapDestinationRequest | null;
  simulationBoundary: DualMapSimulationReadinessBoundary;
  transitionHistory: DualMapTransitionRecord[];
}

export interface LocalMosaicCoverageDescriptor {
  snapshotId: string;
  sourceSha256?: string | null;
  originEasting: number;
  originNorthing: number;
  tileSizeMeters: number;
  minTx: number;
  maxTx: number;
  minTy: number;
  maxTy: number;
  utmBounds: UtmBox2D;
  /** Optional lookup distinguishing valid baked empty tiles from non-empty tiles. */
  isTileEmpty?: (tx: number, ty: number) => boolean | null;
}

export interface DestinationCompatibilityResult {
  compatible: boolean;
  status: 'ready' | 'valid_empty' | 'outside_coverage' | 'snapshot_mismatch' | 'invalid_coordinates';
  reason: string | null;
  utmEasting: number;
  utmNorthing: number;
  localWorldX: number | null;
  localWorldZ: number | null;
  tx: number | null;
  ty: number | null;
  tileId: string | null;
  snapshotMatches: boolean;
  withinMosaicGrid: boolean;
  destinationTileIsEmpty: boolean | null;
}

export const DEFAULT_LOCAL_CAMERA_ZOOM = 1.2;
export const DEFAULT_LOCAL_CAMERA_AZIMUTH_DEG = 45;
export const DEFAULT_LOCAL_CAMERA_TILT_RAD = Math.PI / 3.25;
export const DEFAULT_REGIONAL_RESOLUTION_M_PER_PX = 42;

/**
 * Converts an absolute EPSG:25832 UTM point into Local 3D world `(worldX, worldZ)`
 * for an arbitrary local mosaic origin, honoring `+X East, +Z South`.
 */
export function utmToLocalWorldForOrigin(
  utmEasting: number,
  utmNorthing: number,
  originEasting: number,
  originNorthing: number
): [number, number] {
  const projection = new RegionalProjection(originEasting, originNorthing);
  return projection.utmToLocal(utmEasting, utmNorthing);
}

/**
 * Converts Local 3D world `(worldX, worldZ)` into absolute EPSG:25832 UTM `(easting, northing)`
 * for an arbitrary local mosaic origin, honoring `+X East, +Z South`.
 */
export function localWorldToUtmForOrigin(
  worldX: number,
  worldZ: number,
  originEasting: number,
  originNorthing: number
): [number, number] {
  const projection = new RegionalProjection(originEasting, originNorthing);
  return projection.localToUtm(worldX, worldZ);
}

/**
 * Extracts a `LocalMosaicCoverageDescriptor` from a loaded local `TilePackMetadata`
 * and optional tile empty-state map.
 */
export function createLocalMosaicCoverageDescriptor(
  metadata: TilePackMetadata,
  tileEmptyMap?: ReadonlyMap<string, boolean>
): LocalMosaicCoverageDescriptor {
  const tileSize = metadata.tileSizeMeters;
  const minTx = metadata.minTx;
  const maxTx = metadata.maxTx;
  const minTy = metadata.minTy;
  const maxTy = metadata.maxTy;

  return {
    snapshotId: metadata.snapshotId,
    sourceSha256: metadata.sourceSha256 ?? null,
    originEasting: metadata.studyOriginEasting,
    originNorthing: metadata.studyOriginNorthing,
    tileSizeMeters: tileSize,
    minTx,
    maxTx,
    minTy,
    maxTy,
    utmBounds: {
      minEasting: minTx * tileSize,
      maxEasting: (maxTx + 1) * tileSize,
      minNorthing: minTy * tileSize,
      maxNorthing: (maxTy + 1) * tileSize,
    },
    isTileEmpty: tileEmptyMap
      ? (tx: number, ty: number) => {
          const key = formatTileId(tx, ty);
          return tileEmptyMap.has(key) ? Boolean(tileEmptyMap.get(key)) : null;
        }
      : undefined,
  };
}

/**
 * Validates whether a requested UTM destination is compatible with the active
 * local 3D mosaic (coordinate validity, canonical snapshot provenance, grid bounds,
 * and valid baked empty-tile distinction).
 */
export function validateDestinationCompatibility(
  destination: {
    utmEasting: number;
    utmNorthing: number;
    projectionId?: string;
    snapshotId?: string | null;
    sourceSha256?: string | null;
  },
  coverage: LocalMosaicCoverageDescriptor,
  options?: {
    requireMatchingSnapshot?: boolean;
  }
): DestinationCompatibilityResult {
  const requireMatchingSnapshot = options?.requireMatchingSnapshot ?? true;
  const { utmEasting, utmNorthing } = destination;

  if (
    destination.projectionId !== undefined &&
    destination.projectionId !== EPSG_25832_CODE
  ) {
    return {
      compatible: false,
      status: 'invalid_coordinates',
      reason: `Unsupported projection "${destination.projectionId}" (expected ${EPSG_25832_CODE}).`,
      utmEasting,
      utmNorthing,
      localWorldX: null,
      localWorldZ: null,
      tx: null,
      ty: null,
      tileId: null,
      snapshotMatches: false,
      withinMosaicGrid: false,
      destinationTileIsEmpty: null,
    };
  }

  if (
    !Number.isFinite(utmEasting) ||
    !Number.isFinite(utmNorthing) ||
    !Number.isFinite(coverage.originEasting) ||
    !Number.isFinite(coverage.originNorthing) ||
    !Number.isFinite(coverage.tileSizeMeters) ||
    coverage.tileSizeMeters <= 0
  ) {
    return {
      compatible: false,
      status: 'invalid_coordinates',
      reason: 'Destination or local mosaic origin coordinates are non-finite.',
      utmEasting,
      utmNorthing,
      localWorldX: null,
      localWorldZ: null,
      tx: null,
      ty: null,
      tileId: null,
      snapshotMatches: false,
      withinMosaicGrid: false,
      destinationTileIsEmpty: null,
    };
  }

  const hasDestSnapshot =
    typeof destination.snapshotId === 'string' && destination.snapshotId.trim().length > 0;
  const hasCoverageSnapshot =
    typeof coverage.snapshotId === 'string' && coverage.snapshotId.trim().length > 0;
  const snapshotIdMatches =
    !hasDestSnapshot ||
    !hasCoverageSnapshot ||
    destination.snapshotId === coverage.snapshotId;

  const hasDestHash =
    typeof destination.sourceSha256 === 'string' && destination.sourceSha256.trim().length > 0;
  const hasCoverageHash =
    typeof coverage.sourceSha256 === 'string' && coverage.sourceSha256.trim().length > 0;
  const sourceHashMatches =
    !hasDestHash ||
    !hasCoverageHash ||
    destination.sourceSha256 === coverage.sourceSha256;

  const snapshotMatches = snapshotIdMatches && sourceHashMatches;

  const [localWorldX, localWorldZ] = utmToLocalWorldForOrigin(
    utmEasting,
    utmNorthing,
    coverage.originEasting,
    coverage.originNorthing
  );
  const tx = Math.floor(utmEasting / coverage.tileSizeMeters);
  const ty = Math.floor(utmNorthing / coverage.tileSizeMeters);
  const tileId = formatTileId(tx, ty);
  const withinMosaicGrid =
    tx >= coverage.minTx &&
    tx <= coverage.maxTx &&
    ty >= coverage.minTy &&
    ty <= coverage.maxTy;

  if (requireMatchingSnapshot && !snapshotMatches) {
    const mismatchDetail = !snapshotIdMatches
      ? `regional destination uses snapshot "${destination.snapshotId}" while the active local mosaic uses "${coverage.snapshotId}"`
      : `regional destination source hash differs from the active local mosaic source hash`;
    return {
      compatible: false,
      status: 'snapshot_mismatch',
      reason: `Dataset snapshot mismatch: ${mismatchDetail}.`,
      utmEasting,
      utmNorthing,
      localWorldX,
      localWorldZ,
      tx,
      ty,
      tileId,
      snapshotMatches: false,
      withinMosaicGrid,
      destinationTileIsEmpty: null,
    };
  }

  if (!withinMosaicGrid) {
    return {
      compatible: false,
      status: 'outside_coverage',
      reason: `Destination ${tileId} (E ${Math.round(utmEasting)}, N ${Math.round(utmNorthing)}) lies outside the active local 3D mosaic grid (tx ${coverage.minTx}..${coverage.maxTx}, ty ${coverage.minTy}..${coverage.maxTy}).`,
      utmEasting,
      utmNorthing,
      localWorldX,
      localWorldZ,
      tx,
      ty,
      tileId,
      snapshotMatches,
      withinMosaicGrid: false,
      destinationTileIsEmpty: null,
    };
  }

  const destinationTileIsEmpty = coverage.isTileEmpty
    ? coverage.isTileEmpty(tx, ty)
    : null;

  if (destinationTileIsEmpty === true) {
    return {
      compatible: true,
      status: 'valid_empty',
      reason: `Destination tile ${tileId} is inside the local mosaic grid and validly baked as empty (no extract features in this cell).`,
      utmEasting,
      utmNorthing,
      localWorldX,
      localWorldZ,
      tx,
      ty,
      tileId,
      snapshotMatches,
      withinMosaicGrid: true,
      destinationTileIsEmpty: true,
    };
  }

  return {
    compatible: true,
    status: 'ready',
    reason: null,
    utmEasting,
    utmNorthing,
    localWorldX,
    localWorldZ,
    tx,
    ty,
    tileId,
    snapshotMatches,
    withinMosaicGrid: true,
    destinationTileIsEmpty,
  };
}

/**
 * Creates a normalized `DualMapDestinationRequest` from a regional map handoff payload.
 */
export function buildDestinationRequestFromHandoff(
  requestId: number,
  handoff: RegionalDestinationHandoff,
  nowMs: number = Date.now()
): DualMapDestinationRequest {
  const label =
    handoff.selectedFeatureName ||
    (handoff.selectedFeatureKind
      ? `${handoff.selectedFeatureKind} (${handoff.tileId})`
      : `Tile ${handoff.tileId}`);

  return {
    requestId,
    kind: 'enter_destination',
    projectionId: EPSG_25832_CODE,
    utmEasting: handoff.utmEasting,
    utmNorthing: handoff.utmNorthing,
    snapshotId: handoff.snapshotId || null,
    sourceSha256: handoff.sourceSha256 || null,
    regionId: handoff.regionId || null,
    selectedFeatureId: handoff.selectedFeatureId ?? null,
    selectedFeatureName: handoff.selectedFeatureName ?? null,
    selectedFeatureKind: handoff.selectedFeatureKind ?? null,
    osmType: handoff.osmType ?? null,
    osmId: handoff.osmId ?? null,
    label,
    requestedAtMs: nowMs,
    handoff,
  };
}

/**
 * Strictly bounded raw data cache used ONLY when `transitionPolicy === 'bounded_warm_cache'`.
 * Retains validated manifest metadata and a small LRU of raw compressed tile payloads —
 * never an active WebGL renderer, OpenLayers map, DOM canvas, worker, or GPU texture.
 */
export interface BoundedWarmCacheStats {
  enabled: boolean;
  cachedTileCount: number;
  cachedTileBytes: number;
  maxCachedTileCount: number;
  maxCachedTileBytes: number;
  hasLocalManifest: boolean;
  hasRegionalManifest: boolean;
  hits: number;
  misses: number;
  evictions: number;
}

export class DualMapBoundedWarmCache {
  private readonly maxTileCount: number;
  private readonly maxTileBytes: number;
  private enabled: boolean;
  private localManifest: TilePackManifestPayload | null = null;
  private regionalManifest: RegionalVectorMapManifest | null = null;
  private readonly tilePayloads = new Map<string, Uint8Array>();
  private totalTileBytes = 0;
  private hits = 0;
  private misses = 0;
  private evictions = 0;

  constructor(options?: {
    enabled?: boolean;
    maxTileCount?: number;
    maxTileBytes?: number;
  }) {
    this.enabled = Boolean(options?.enabled);
    this.maxTileCount = Math.max(1, Math.floor(options?.maxTileCount ?? 12));
    this.maxTileBytes = Math.max(256 * 1024, Math.floor(options?.maxTileBytes ?? 16 * 1024 * 1024));
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    if (!enabled) {
      this.clear();
    }
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  setLocalManifest(manifest: TilePackManifestPayload | null): void {
    if (!this.enabled) return;
    this.localManifest = manifest;
  }

  getLocalManifest(): TilePackManifestPayload | null {
    return this.enabled ? this.localManifest : null;
  }

  setRegionalManifest(manifest: RegionalVectorMapManifest | null): void {
    if (!this.enabled) return;
    this.regionalManifest = manifest;
  }

  getRegionalManifest(): RegionalVectorMapManifest | null {
    return this.enabled ? this.regionalManifest : null;
  }

  putTilePayload(key: string, bytes: Uint8Array): void {
    if (!this.enabled) return;
    if (bytes.byteLength > this.maxTileBytes) return;
    const existing = this.tilePayloads.get(key);
    if (existing) {
      this.totalTileBytes -= existing.byteLength;
      this.tilePayloads.delete(key);
    }
    // Store an owned detached copy so external worker transfers never neuter cache entries
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    this.tilePayloads.set(key, copy);
    this.totalTileBytes += copy.byteLength;

    while (
      this.tilePayloads.size > this.maxTileCount ||
      this.totalTileBytes > this.maxTileBytes
    ) {
      const oldestKey = this.tilePayloads.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.tilePayloads.get(oldestKey);
      this.tilePayloads.delete(oldestKey);
      if (oldest) {
        this.totalTileBytes = Math.max(0, this.totalTileBytes - oldest.byteLength);
      }
      this.evictions += 1;
    }
  }

  getTilePayload(key: string): ArrayBuffer | null {
    if (!this.enabled) return null;
    const existing = this.tilePayloads.get(key);
    if (!existing) {
      this.misses += 1;
      return null;
    }
    // Refresh LRU order
    this.tilePayloads.delete(key);
    this.tilePayloads.set(key, existing);
    this.hits += 1;
    const copy = new Uint8Array(existing.byteLength);
    copy.set(existing);
    return copy.buffer;
  }

  clear(): void {
    this.localManifest = null;
    this.regionalManifest = null;
    this.tilePayloads.clear();
    this.totalTileBytes = 0;
  }

  getStats(): BoundedWarmCacheStats {
    return {
      enabled: this.enabled,
      cachedTileCount: this.tilePayloads.size,
      cachedTileBytes: this.totalTileBytes,
      maxCachedTileCount: this.maxTileCount,
      maxCachedTileBytes: this.maxTileBytes,
      hasLocalManifest: this.localManifest !== null,
      hasRegionalManifest: this.regionalManifest !== null,
      hits: this.hits,
      misses: this.misses,
      evictions: this.evictions,
    };
  }
}

export interface DualMapWorkspaceCoordinatorOptions {
  initialMode?: MapWorkspaceMode;
  transitionPolicy?: DualMapTransitionPolicy;
  initialLocalCamera?: LocalCameraSnapshot | null;
  initialRegionalCamera?: RegionalCameraSnapshot | null;
  nowFn?: () => number;
  onStateChange?: (state: DualMapWorkspaceState) => void;
}

/**
 * Pure, renderer-agnostic dual-map workspace coordinator (TKT-044).
 *
 * Guarantees:
 * - Explicit mode switching (`local` <-> `regional`) with monotonic `transitionId` tokens.
 * - Independent camera state preservation per map mode across ordinary switches.
 * - Explicit destination entry overrides only local coordinates while preserving local viewing
 *   preferences (zoom, azimuth, tilt).
 * - Stale/cancelled transition completions are deterministically ignored.
 * - Geographic readiness stays explicitly decoupled from future authoritative simulation state.
 */
export class DualMapWorkspaceCoordinator {
  private readonly nowFn: () => number;
  private readonly onStateChange?: (state: DualMapWorkspaceState) => void;
  private state: DualMapWorkspaceState;
  private requestIdCounter = 0;
  private rollbackLocalCamera: LocalCameraSnapshot | null = null;

  constructor(options?: DualMapWorkspaceCoordinatorOptions) {
    this.nowFn = options?.nowFn ?? (() => Date.now());
    this.onStateChange = options?.onStateChange;
    const initialMode: MapWorkspaceMode = options?.initialMode ?? 'local';
    this.state = {
      activeMode: initialMode,
      transitionPolicy: options?.transitionPolicy ?? 'full_release',
      transitionId: 1,
      readinessStatus: 'loading',
      readinessMessage:
        initialMode === 'local'
          ? 'Initializing local 3D view...'
          : 'Initializing regional vector map...',
      readinessDetail: null,
      continuousStreaming: null,
      savedLocalCamera: options?.initialLocalCamera ? { ...options.initialLocalCamera } : null,
      savedRegionalCamera: options?.initialRegionalCamera
        ? {
            ...options.initialRegionalCamera,
            centerUtm: [...options.initialRegionalCamera.centerUtm] as [number, number],
          }
        : null,
      activeDestinationRequest: null,
      lastCommittedDestination: null,
      simulationBoundary: {
        geographyStatus: 'loading',
        geographyReady: false,
        authoritativeSimulationReady: false,
        simulationReadinessReason:
          'Authoritative colony simulation is not implemented in TKT-044; geographic readiness alone never implies simulation readiness.',
        simulationTickCount: 0,
      },
      transitionHistory: [],
    };
  }

  getState(): DualMapWorkspaceState {
    return {
      ...this.state,
      savedLocalCamera: this.state.savedLocalCamera
        ? { ...this.state.savedLocalCamera }
        : null,
      savedRegionalCamera: this.state.savedRegionalCamera
        ? {
            ...this.state.savedRegionalCamera,
            centerUtm: [...this.state.savedRegionalCamera.centerUtm] as [number, number],
          }
        : null,
      activeDestinationRequest: this.state.activeDestinationRequest
        ? { ...this.state.activeDestinationRequest }
        : null,
      lastCommittedDestination: this.state.lastCommittedDestination
        ? { ...this.state.lastCommittedDestination }
        : null,
      readinessDetail: this.state.readinessDetail
        ? { ...this.state.readinessDetail }
        : null,
      continuousStreaming: this.state.continuousStreaming
        ? { ...this.state.continuousStreaming }
        : null,
      simulationBoundary: { ...this.state.simulationBoundary },
      transitionHistory: this.state.transitionHistory.map((item) => ({ ...item })),
    };
  }

  setTransitionPolicy(policy: DualMapTransitionPolicy): void {
    if (this.state.transitionPolicy === policy) return;
    this.state = {
      ...this.state,
      transitionPolicy: policy,
    };
    this.emit();
  }

  saveLocalCamera(camera: LocalCameraSnapshot): void {
    if (
      !Number.isFinite(camera.utmEasting) ||
      !Number.isFinite(camera.utmNorthing) ||
      !Number.isFinite(camera.zoom) ||
      !Number.isFinite(camera.azimuthDeg)
    ) {
      return;
    }
    this.state = {
      ...this.state,
      savedLocalCamera: {
        projectionId: EPSG_25832_CODE,
        utmEasting: camera.utmEasting,
        utmNorthing: camera.utmNorthing,
        zoom: camera.zoom,
        azimuthDeg: camera.azimuthDeg,
        ...(typeof camera.tiltRad === 'number' && Number.isFinite(camera.tiltRad)
          ? { tiltRad: camera.tiltRad }
          : {}),
      },
    };
  }

  saveRegionalCamera(camera: RegionalCameraSnapshot): void {
    if (
      !Number.isFinite(camera.centerUtm[0]) ||
      !Number.isFinite(camera.centerUtm[1]) ||
      !Number.isFinite(camera.resolutionMetersPerPx) ||
      camera.resolutionMetersPerPx <= 0
    ) {
      return;
    }
    this.state = {
      ...this.state,
      savedRegionalCamera: {
        projectionId: EPSG_25832_CODE,
        centerUtm: [camera.centerUtm[0], camera.centerUtm[1]],
        resolutionMetersPerPx: camera.resolutionMetersPerPx,
      },
    };
  }

  /**
   * Explicitly updates external mock/authoritative simulation state (test hook / future boundary).
   * Mode switches never call this method.
   */
  setExternalSimulationBoundaryState(patch: {
    authoritativeSimulationReady?: boolean;
    simulationReadinessReason?: string;
    simulationTickCount?: number;
  }): void {
    this.state = {
      ...this.state,
      simulationBoundary: {
        ...this.state.simulationBoundary,
        ...(typeof patch.authoritativeSimulationReady === 'boolean'
          ? { authoritativeSimulationReady: patch.authoritativeSimulationReady }
          : {}),
        ...(typeof patch.simulationReadinessReason === 'string'
          ? { simulationReadinessReason: patch.simulationReadinessReason }
          : {}),
        ...(typeof patch.simulationTickCount === 'number'
          ? { simulationTickCount: patch.simulationTickCount }
          : {}),
      },
    };
    this.emit();
  }

  /**
   * Ordinary explicit mode switch (`local` <-> `regional`).
   * Preserves both renderers' independent saved camera states without overriding local location.
   */
  requestModeSwitch(
    targetMode: MapWorkspaceMode,
    options?: {
      outgoingLocalCamera?: LocalCameraSnapshot | null;
      outgoingRegionalCamera?: RegionalCameraSnapshot | null;
    }
  ): { transitionId: number; changed: boolean } {
    if (options?.outgoingLocalCamera) {
      this.saveLocalCamera(options.outgoingLocalCamera);
    }
    if (options?.outgoingRegionalCamera) {
      this.saveRegionalCamera(options.outgoingRegionalCamera);
    }

    if (
      targetMode === this.state.activeMode &&
      this.state.readinessStatus !== 'failed' &&
      this.state.readinessStatus !== 'snapshot_mismatch' &&
      this.state.readinessStatus !== 'outside_coverage'
    ) {
      return { transitionId: this.state.transitionId, changed: false };
    }

    const fromMode = this.state.activeMode;
    const now = this.nowFn();
    this.markUnfinishedHistoryCancelled(now);

    const nextTransitionId = this.state.transitionId + 1;
    const record: DualMapTransitionRecord = {
      transitionId: nextTransitionId,
      fromMode,
      toMode: targetMode,
      kind: 'mode_switch',
      policy: this.state.transitionPolicy,
      startedAtMs: now,
      completedAtMs: null,
      finalStatus: 'loading',
      destinationUtm:
        targetMode === 'local' && this.state.savedLocalCamera
          ? [this.state.savedLocalCamera.utmEasting, this.state.savedLocalCamera.utmNorthing]
          : targetMode === 'regional' && this.state.savedRegionalCamera
            ? [...this.state.savedRegionalCamera.centerUtm] as [number, number]
            : null,
      destinationLabel:
        targetMode === 'local' ? 'Restored Local 3D View' : 'Regional Vector Map',
    };

    const nextHistory = [...this.state.transitionHistory, record].slice(-50);

    // Ordinary switch to local clears any prior explicit destination override so savedLocalCamera is restored
    this.state = {
      ...this.state,
      activeMode: targetMode,
      transitionId: nextTransitionId,
      readinessStatus: 'loading',
      readinessMessage:
        targetMode === 'local'
          ? 'Restoring local 3D view...'
          : 'Loading regional vector map...',
      readinessDetail: null,
      continuousStreaming: null,
      activeDestinationRequest:
        targetMode === 'local' && this.state.savedLocalCamera
          ? {
              requestId: ++this.requestIdCounter,
              kind: 'mode_switch',
              projectionId: EPSG_25832_CODE,
              utmEasting: this.state.savedLocalCamera.utmEasting,
              utmNorthing: this.state.savedLocalCamera.utmNorthing,
              snapshotId: null,
              sourceSha256: null,
              regionId: null,
              selectedFeatureId: null,
              selectedFeatureName: null,
              selectedFeatureKind: null,
              osmType: null,
              osmId: null,
              label: 'Restored Local 3D Camera',
              requestedAtMs: now,
              handoff: null,
            }
          : null,
      simulationBoundary: {
        ...this.state.simulationBoundary,
        geographyStatus: 'loading',
        geographyReady: false,
      },
      transitionHistory: nextHistory,
    };

    this.emit();
    return { transitionId: nextTransitionId, changed: true };
  }

  /**
   * Explicit regional-to-local destination entry.
   * Overrides ONLY the local destination coordinates while preserving local viewing preferences
   * (zoom, azimuth, tilt) from `savedLocalCamera` when present.
   */
  requestEnterLocalDestination(
    handoff: RegionalDestinationHandoff,
    options?: {
      outgoingRegionalCamera?: RegionalCameraSnapshot | null;
    }
  ): { transitionId: number; request: DualMapDestinationRequest } {
    if (options?.outgoingRegionalCamera) {
      this.saveRegionalCamera(options.outgoingRegionalCamera);
    }

    const fromMode = this.state.activeMode;
    const now = this.nowFn();
    this.markUnfinishedHistoryCancelled(now);

    const nextTransitionId = this.state.transitionId + 1;
    const request = buildDestinationRequestFromHandoff(++this.requestIdCounter, handoff, now);

    // Preserve local viewing preferences (zoom, azimuth, tilt) while overriding target coordinates.
    // Retain a rollback copy so rejected (`snapshot_mismatch` / `outside_coverage`) or cancelled
    // destination requests never poison subsequent ordinary returns to Local 3D.
    const prevLocal = this.state.savedLocalCamera;
    if (this.rollbackLocalCamera === null) {
      this.rollbackLocalCamera = prevLocal ? { ...prevLocal } : null;
    }
    const nextLocalCamera: LocalCameraSnapshot = {
      projectionId: EPSG_25832_CODE,
      utmEasting: handoff.utmEasting,
      utmNorthing: handoff.utmNorthing,
      zoom: prevLocal?.zoom ?? DEFAULT_LOCAL_CAMERA_ZOOM,
      azimuthDeg: prevLocal?.azimuthDeg ?? DEFAULT_LOCAL_CAMERA_AZIMUTH_DEG,
      ...(prevLocal?.tiltRad !== undefined ? { tiltRad: prevLocal.tiltRad } : {}),
    };

    const record: DualMapTransitionRecord = {
      transitionId: nextTransitionId,
      fromMode,
      toMode: 'local',
      kind: 'enter_destination',
      policy: this.state.transitionPolicy,
      startedAtMs: now,
      completedAtMs: null,
      finalStatus: 'loading',
      destinationUtm: [handoff.utmEasting, handoff.utmNorthing],
      destinationLabel: request.label,
    };

    const nextHistory = [...this.state.transitionHistory, record].slice(-50);

    this.state = {
      ...this.state,
      activeMode: 'local',
      transitionId: nextTransitionId,
      readinessStatus: 'loading',
      readinessMessage: `Loading local 3D terrain at ${request.label}...`,
      readinessDetail: null,
      continuousStreaming: null,
      savedLocalCamera: nextLocalCamera,
      activeDestinationRequest: request,
      simulationBoundary: {
        ...this.state.simulationBoundary,
        geographyStatus: 'loading',
        geographyReady: false,
      },
      transitionHistory: nextHistory,
    };

    this.emit();
    return { transitionId: nextTransitionId, request };
  }

  /**
   * Cancels an in-progress destination transition and optionally returns to the regional map.
   */
  cancelActiveTransition(options?: { returnToRegional?: boolean }): {
    transitionId: number;
  } {
    const now = this.nowFn();
    this.markUnfinishedHistoryCancelled(now);

    const returnToRegional = options?.returnToRegional ?? true;
    const fromMode = this.state.activeMode;
    const toMode: MapWorkspaceMode = returnToRegional ? 'regional' : this.state.activeMode;
    const nextTransitionId = this.state.transitionId + 1;

    const record: DualMapTransitionRecord = {
      transitionId: nextTransitionId,
      fromMode,
      toMode,
      kind: 'cancel',
      policy: this.state.transitionPolicy,
      startedAtMs: now,
      completedAtMs: returnToRegional ? null : now,
      finalStatus: returnToRegional ? 'loading' : 'cancelled',
      destinationUtm: null,
      destinationLabel: returnToRegional ? 'Cancelled — Returned to Regional Map' : 'Cancelled',
    };

    const restoredSavedLocal =
      this.state.activeDestinationRequest?.kind === 'enter_destination' &&
      this.rollbackLocalCamera !== null
        ? { ...this.rollbackLocalCamera }
        : this.state.savedLocalCamera;
    this.rollbackLocalCamera = null;

    this.state = {
      ...this.state,
      activeMode: toMode,
      transitionId: nextTransitionId,
      readinessStatus: returnToRegional ? 'loading' : 'cancelled',
      readinessMessage: returnToRegional
        ? 'Returning to regional vector map...'
        : 'Destination transition cancelled.',
      readinessDetail: null,
      continuousStreaming: null,
      savedLocalCamera: restoredSavedLocal,
      activeDestinationRequest: null,
      simulationBoundary: {
        ...this.state.simulationBoundary,
        geographyStatus: returnToRegional ? 'loading' : 'cancelled',
        geographyReady: false,
      },
      transitionHistory: [...this.state.transitionHistory, record].slice(-50),
    };

    this.emit();
    return { transitionId: nextTransitionId };
  }

  /**
   * Reports non-blocking continuous local viewport-streaming telemetry for the active
   * transition without changing `readinessStatus`, `transitionHistory`, or `simulationBoundary`.
   */
  reportContinuousStreaming(
    transitionId: number,
    snapshot: ContinuousViewportStreamingSnapshot
  ): boolean {
    if (transitionId !== this.state.transitionId) {
      return false;
    }
    const prev = this.state.continuousStreaming;
    if (
      prev &&
      prev.status === snapshot.status &&
      prev.requiredTileCount === snapshot.requiredTileCount &&
      prev.loadedVisibleTileCount === snapshot.loadedVisibleTileCount &&
      prev.emptyVisibleTileCount === snapshot.emptyVisibleTileCount &&
      prev.pendingVisibleTileCount === snapshot.pendingVisibleTileCount &&
      prev.failedVisibleTileCount === snapshot.failedVisibleTileCount &&
      prev.errorMessage === snapshot.errorMessage
    ) {
      return false;
    }
    this.state = {
      ...this.state,
      continuousStreaming: { ...snapshot },
    };
    return true;
  }

  /**
   * Reports destination-transition geographic readiness for a specific transition token.
   * Obsolete completions (`transitionId !== active`) are strictly rejected so
   * stale async callbacks can never overwrite or corrupt a newer view session.
   * Once a transition has already settled as geographically presented (`ready` or
   * `valid_empty`), ordinary post-arrival streaming updates cannot regress it back to
   * `'loading'` or error states; use `reportContinuousStreaming` for ongoing telemetry.
   */
  reportReadiness(
    transitionId: number,
    status: DualMapReadinessStatus,
    options?: {
      message?: string | null;
      detail?: DualMapReadinessDetail | null;
    }
  ): boolean {
    if (transitionId !== this.state.transitionId) {
      return false;
    }
    const alreadyPresented =
      this.state.readinessStatus === 'ready' || this.state.readinessStatus === 'valid_empty';
    if (alreadyPresented) {
      return false;
    }
    const now = this.nowFn();
    const isTerminal =
      status === 'ready' ||
      status === 'valid_empty' ||
      status === 'outside_coverage' ||
      status === 'snapshot_mismatch' ||
      status === 'failed' ||
      status === 'cancelled';
    const geographyReady = status === 'ready' || status === 'valid_empty';

    const nextHistory = this.state.transitionHistory.map((item) =>
      item.transitionId === transitionId
        ? {
            ...item,
            finalStatus: status,
            completedAtMs: isTerminal && item.completedAtMs === null ? now : item.completedAtMs,
          }
        : item
    );

    const isRejectedDestination =
      status === 'snapshot_mismatch' || status === 'outside_coverage';
    let nextSavedLocalCamera = this.state.savedLocalCamera;
    if (geographyReady) {
      this.rollbackLocalCamera = null;
    } else if (
      isRejectedDestination &&
      this.state.activeDestinationRequest?.kind === 'enter_destination'
    ) {
      nextSavedLocalCamera = this.rollbackLocalCamera
        ? { ...this.rollbackLocalCamera }
        : null;
      this.rollbackLocalCamera = null;
    }

    this.state = {
      ...this.state,
      readinessStatus: status,
      readinessMessage:
        options?.message !== undefined
          ? options.message
          : status === 'ready'
            ? null
            : this.state.readinessMessage,
      readinessDetail:
        options?.detail !== undefined ? options.detail : this.state.readinessDetail,
      savedLocalCamera: nextSavedLocalCamera,
      lastCommittedDestination:
        geographyReady && this.state.activeDestinationRequest
          ? { ...this.state.activeDestinationRequest }
          : this.state.lastCommittedDestination,
      simulationBoundary: {
        ...this.state.simulationBoundary,
        geographyStatus: status,
        geographyReady,
        // Never mutate authoritativeSimulationReady or simulationTickCount here!
      },
      transitionHistory: nextHistory,
    };

    this.emit();
    return true;
  }

  private markUnfinishedHistoryCancelled(nowMs: number): void {
    this.state = {
      ...this.state,
      transitionHistory: this.state.transitionHistory.map((item) =>
        item.completedAtMs === null
          ? {
              ...item,
              completedAtMs: nowMs,
              finalStatus: 'cancelled' as const,
            }
          : item
      ),
    };
  }

  private emit(): void {
    this.onStateChange?.(this.getState());
  }
}
