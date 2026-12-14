import {
  REGIONAL_VECTOR_LAYER_IDS,
  REGIONAL_VECTOR_LAYER_SPEC_BY_ID,
  decodeRegionalLayerPayload,
  formatRegionalChunkKey,
  parseRegionalChunkIndexTuple,
  type EncodedRegionalVectorLayerPayload,
  type RegionalVectorFeature,
  type RegionalVectorLayerId,
  type RegionalVectorLayerManifestEntry,
  type RegionalVectorMapManifest,
} from './RegionalVectorMapContract';
import type { UtmBox2D } from '../tiling/TileGrid';

export type RegionalLayerLoadStatus = 'idle' | 'loading' | 'loaded' | 'error';

export type RegionalMemoryPolicyMode = 'optimized' | 'baseline';

export interface RegionalChunkMemoryPolicy {
  mode: RegionalMemoryPolicyMode;
  /** Maximum spatial chunks retained simultaneously per chunked layer (LRU, protecting visible chunks). */
  maxLoadedChunksPerLayer: number;
  /** Adaptive feature-count budget per chunked layer (protects visible chunks; evicts dense urban chunks promptly). */
  maxLoadedFeaturesPerLayer: number;
  /** Adaptive estimated JS memory budget per chunked layer in bytes (protects visible chunks). */
  maxEstimatedBytesPerLayer: number;
  /** Combined chunk residency cap across all chunked layers (`buildings_detail`, `transport_local`, `transport_paths`, `land_local`, `land_detail`, `water_detail`). */
  maxTotalLoadedChunks: number;
  /** Combined feature residency cap across all chunked layers (strictly protects active viewport chunks). */
  maxTotalLoadedFeatures: number;
  /** Combined estimated JS memory cap across all chunked layers in bytes (strictly protects active viewport chunks). */
  maxTotalEstimatedBytes: number;
  /** Grace period (ms) before releasing all chunks of an inactive zoomed-out layer (`null` disables release). */
  inactiveChunkReleaseGraceMs: number | null;
  /** Maximum concurrent spatial chunk fetch/decode/commit pipelines (`Infinity` disables throttling). */
  maxConcurrentChunkLoads: number;
  /** Abort out-of-viewport in-flight chunk fetches and discard late stale completions. */
  cancelStaleChunkRequests: boolean;
  /** Decode `RVMAP1` payloads directly into flat OpenLayers geometries with lean feature metadata. */
  compactOlFeatures: boolean;
}

/**
 * Production default TKT-043 / TKT-049 / TKT-050 memory policy:
 * - Adaptive per-layer residency limits (`10` chunks / `45,000` features / `48 MiB` estimated per chunked layer)
 *   plus combined cross-layer limits (`42` chunks / `110,000` features / `96 MiB` estimated across
 *   `buildings_detail`, `transport_local`, `transport_paths`, `land_local`, `land_detail`, and
 *   `water_detail`) so dense urban Twente chunks trigger prompt LRU eviction while currently
 *   visible viewport chunks across all active chunked layers are strictly protected.
 * - Releases zoomed-out chunked layers after a `4,000 ms` grace period (cancelled immediately
 *   if the user zooms back in during rapid zoom reversals).
 * - Limits concurrent chunk preparation to `2` pipelines per layer (center-nearest first) to smooth transient peaks.
 * - Cancels out-of-viewport in-flight chunk requests and rejects late stale completions.
 */
export const REGIONAL_DEFAULT_MEMORY_POLICY: Readonly<RegionalChunkMemoryPolicy> = {
  mode: 'optimized',
  maxLoadedChunksPerLayer: 10,
  maxLoadedFeaturesPerLayer: 45_000,
  maxEstimatedBytesPerLayer: 48 * 1024 * 1024,
  maxTotalLoadedChunks: 42,
  maxTotalLoadedFeatures: 110_000,
  maxTotalEstimatedBytes: 96 * 1024 * 1024,
  inactiveChunkReleaseGraceMs: 4_000,
  maxConcurrentChunkLoads: 2,
  cancelStaleChunkRequests: true,
  compactOlFeatures: true,
};

/**
 * Reproducible `RVMAP1` v1.2.0 pre-optimization baseline policy (used for apples-to-apples
 * benchmark comparisons via `?memoryPolicy=baseline` / `--compare-baseline`).
 */
export const REGIONAL_V12_BASELINE_MEMORY_POLICY: Readonly<RegionalChunkMemoryPolicy> = {
  mode: 'baseline',
  maxLoadedChunksPerLayer: 16,
  maxLoadedFeaturesPerLayer: Number.POSITIVE_INFINITY,
  maxEstimatedBytesPerLayer: Number.POSITIVE_INFINITY,
  maxTotalLoadedChunks: Number.POSITIVE_INFINITY,
  maxTotalLoadedFeatures: Number.POSITIVE_INFINITY,
  maxTotalEstimatedBytes: Number.POSITIVE_INFINITY,
  inactiveChunkReleaseGraceMs: null,
  maxConcurrentChunkLoads: Number.POSITIVE_INFINITY,
  cancelStaleChunkRequests: false,
  compactOlFeatures: false,
};

/**
 * Deterministic JS heap footprint estimate for a resident OpenLayers spatial chunk.
 * Accounts for OpenLayers `Feature`, `Polygon`/`MultiPolygon` wrapper, RBush leaf entry,
 * flat coordinate buffer, and V8 object overhead.
 */
export function estimateRegionalChunkMemoryBytes(
  featureCount: number,
  vertexCount: number
): number {
  return Math.max(0, Math.round(featureCount * 640 + vertexCount * 40));
}

export interface RegionalLayerTimingBreakdown {
  fetchMs: number;
  decodeMs: number;
  convertMs: number;
  commitMs: number;
  totalMs: number;
  featureCount: number;
  vertexCount: number;
  compressedBytes: number;
}

export interface RegionalLayerChunkStats {
  totalAvailableChunks: number;
  loadedChunkCount: number;
  loadingChunkCount: number;
  queuedChunkCount: number;
  failedChunkCount: number;
  evictedChunkCount: number;
  inactiveReleaseCount: number;
  reloadedChunkCount: number;
  staleChunksAbortedCount: number;
  staleChunksSkippedCount: number;
  activeFeatureCount: number;
  activeCompressedBytes: number;
  activeEstimatedBytes: number;
  peakLoadedChunkCount: number;
  peakActiveFeatureCount: number;
  peakEstimatedBytes: number;
  maxLoadedChunksBudget: number;
  maxLoadedFeaturesBudget: number | null;
  maxEstimatedBytesBudget: number | null;
  inactiveReleasePending: boolean;
  lastReloadTotalMs: number | null;
}

export interface RegionalLayerLifecycleEntry {
  layerId: RegionalVectorLayerId;
  status: RegionalLayerLoadStatus;
  error: string | null;
  attempts: number;
  timing: RegionalLayerTimingBreakdown | null;
  chunkStats?: RegionalLayerChunkStats;
}

export interface RegionalLayerLoadOutcome {
  layerId: RegionalVectorLayerId;
  chunkKey?: string;
  status: 'loaded' | 'error' | 'aborted';
  reloaded?: boolean;
  error?: string;
}

export interface RegionalLayerLifecycleSnapshot {
  sessionId: number;
  disposed: boolean;
  loadedLayers: RegionalVectorLayerId[];
  loadingLayers: RegionalVectorLayerId[];
  failedLayers: Array<{ layerId: RegionalVectorLayerId; error: string; attempts: number }>;
  byLayer: Record<RegionalVectorLayerId, RegionalLayerLifecycleEntry>;
  loadedFeatureCount: number;
  loadedVertexCount: number;
  totalCompressedBytesLoaded: number;
  loadedChunkCount: number;
  evictedChunkCount: number;
  inactiveReleaseCount: number;
  reloadedChunkCount: number;
  staleChunksAbortedCount: number;
  activeEstimatedBytes: number;
  peakLoadedChunkCount: number;
  peakActiveFeatureCount: number;
  peakEstimatedBytes: number;
}

export interface RegionalLayerLifecycleHooks<TConverted> {
  manifest: RegionalVectorMapManifest;
  /** Maximum number of spatial chunks retained simultaneously per chunked layer (LRU eviction). Default: 10. */
  maxLoadedChunksPerLayer?: number;
  /** Adaptive feature-count budget per chunked layer (always protects visible viewport chunks). Default: 45,000. */
  maxLoadedFeaturesPerLayer?: number;
  /** Adaptive estimated-memory budget in bytes per chunked layer (always protects visible viewport chunks). Default: 48 MiB. */
  maxEstimatedBytesPerLayer?: number;
  /** Combined chunk residency cap across all chunked layers (strictly protects visible viewport chunks). Default: 42. */
  maxTotalLoadedChunks?: number;
  /** Combined feature residency cap across all chunked layers (strictly protects visible viewport chunks). Default: 110,000. */
  maxTotalLoadedFeatures?: number;
  /** Combined estimated JS memory cap across all chunked layers in bytes. Default: 96 MiB. */
  maxTotalEstimatedBytes?: number;
  /** Grace period (ms) before releasing chunks after zooming beyond `maxResolutionMetersPerPx`. `null` disables. Default: 4,000. */
  inactiveChunkReleaseGraceMs?: number | null;
  /** Maximum concurrent spatial chunk fetch/decode/commit tasks per chunked layer. Default: 2. */
  maxConcurrentChunkLoads?: number;
  /** Abort out-of-viewport in-flight chunk fetches and drop late stale completions. Default: true. */
  cancelStaleChunkRequests?: boolean;
  /** Fetches an encoded RVMAP1 monolithic layer or spatial chunk payload using an AbortSignal. */
  fetchLayerPayload: (
    url: string,
    layerId: RegionalVectorLayerId,
    signal: AbortSignal
  ) => Promise<EncodedRegionalVectorLayerPayload>;
  /**
   * Optional zero-intermediate fast path that decodes an encoded `RVMAP1` payload directly into
   * renderer-specific features without allocating intermediate `RegionalVectorFeature[]` objects.
   */
  convertEncodedPayload?: (
    payload: EncodedRegionalVectorLayerPayload,
    layerId: RegionalVectorLayerId
  ) => {
    converted: TConverted;
    featureCount: number;
    vertexCount: number;
  };
  /** Converts decoded RVMAP1 features into renderer-specific features (used when `convertEncodedPayload` is omitted). */
  convertFeatures: (features: RegionalVectorFeature[], layerId: RegionalVectorLayerId) => TConverted;
  /** Commits converted features for a monolithic layer into the active map's layer source. */
  commitLayer: (layerId: RegionalVectorLayerId, converted: TConverted) => void;
  /** Commits converted features for a single spatial chunk (`cx:cy`) of a chunked layer. */
  commitLayerChunk?: (
    layerId: RegionalVectorLayerId,
    chunkKey: string,
    converted: TConverted
  ) => void;
  /** Evicts a previously committed spatial chunk (`cx:cy`) from the active map's layer source. */
  evictLayerChunk?: (layerId: RegionalVectorLayerId, chunkKey: string) => void;
  /** Fast O(1) release of all spatial chunks of a chunked layer (e.g. `VectorSource.clear(true)` on zoom-out). */
  clearLayerChunks?: (layerId: RegionalVectorLayerId) => void;
  /** Optional notification callback whenever per-layer lifecycle state changes. Only invoked while active. */
  onStateChange?: (snapshot: RegionalLayerLifecycleSnapshot) => void;
}

interface ChunkMetaRecord {
  cx: number;
  cy: number;
  key: string;
  featureCount: number;
  compressedBytes: number;
  /** Conservative UTM geometry bounds enclosing all features owned by this chunk (v1.3.0) or nominal chunk box (v1.2.0 fallback). */
  bounds: UtmBox2D;
  hasActualBounds: boolean;
}

interface LoadedChunkRecord {
  key: string;
  cx: number;
  cy: number;
  featureCount: number;
  vertexCount: number;
  compressedBytes: number;
  estimatedBytes: number;
  lastUsedSeq: number;
  lastUsedGlobalSeq: number;
  timing: RegionalLayerTimingBreakdown;
}

interface FailedChunkRecord {
  key: string;
  cx: number;
  cy: number;
  error: string;
  attempts: number;
}

interface QueuedChunkEntry {
  meta: ChunkMetaRecord;
  distSq: number;
  allowRetry: boolean;
  promise: Promise<RegionalLayerLoadOutcome>;
  resolve: (outcome: RegionalLayerLoadOutcome) => void;
}

interface ChunkLayerRuntimeState {
  layerId: RegionalVectorLayerId;
  chunkSizeMeters: number;
  chunkUrlTemplate: string;
  availableByKey: Map<string, ChunkMetaRecord>;
  loadedByKey: Map<string, LoadedChunkRecord>;
  everLoadedKeys: Set<string>;
  failedByKey: Map<string, FailedChunkRecord>;
  inflightByKey: Map<string, Promise<RegionalLayerLoadOutcome>>;
  inflightAbortByKey: Map<string, AbortController>;
  /** Total unsettled fetchLayerPayload invocations (including aborted ones still unwinding). */
  activeFetchCount: number;
  queuedByKey: Map<string, QueuedChunkEntry>;
  activeAtCurrentResolution: boolean;
  activeViewportKeys: Set<string>;
  inactiveReleaseTimer: ReturnType<typeof setTimeout> | null;
  evictedCount: number;
  inactiveReleaseCount: number;
  reloadedChunkCount: number;
  staleChunksAbortedCount: number;
  staleChunksSkippedCount: number;
  peakLoadedChunkCount: number;
  peakActiveFeatureCount: number;
  peakEstimatedBytes: number;
  lastReloadTotalMs: number | null;
  accessSeq: number;
}

let nextSessionId = 1;

function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const name = (err as { name?: string }).name;
  return name === 'AbortError';
}

function countDecodedVertices(features: readonly RegionalVectorFeature[]): number {
  let count = 0;
  for (const f of features) {
    if (f.geomType === 'Point') count += 1;
    else if (f.geomType === 'LineString') count += (f.coords as [number, number][]).length;
    else if (f.geomType === 'Polygon') {
      for (const r of f.coords as [number, number][][]) count += r.length;
    } else {
      for (const poly of f.coords as [number, number][][][]) {
        for (const r of poly) count += r.length;
      }
    }
  }
  return count;
}

/**
 * Session-scoped asynchronous layer & spatial-chunk loader for the TKT-043 Regional Vector Map.
 *
 * Guarantees:
 * - Every map mount / dataset switch owns a distinct monotonic `sessionId` and `AbortController`.
 * - Calling `dispose()` cancels grace timers, drains queued chunks, aborts all in-flight fetches,
 *   and prevents any late-resolving response from mutating sources, diagnostics, or React state.
 * - Monolithic layers load once on demand when resolution enters `<= maxResolutionMetersPerPx`.
 * - Chunked close-zoom layers (`buildings_detail`) stream ONLY spatial chunks intersecting the
 *   active viewport extent with:
 *   1. Adaptive LRU residency budgets (chunk count, feature count, and estimated JS bytes),
 *      always protecting currently visible viewport chunks.
 *   2. Automatic inactive release after zooming beyond `maxResolutionMetersPerPx` (with a
 *      configurable grace period that cancels cleanly on quick zoom reversals).
 *   3. Bounded concurrent chunk preparation (prioritizing viewport-center chunks first) to
 *      control transient allocation peaks.
 *   4. Per-chunk abort cancellation and late-completion staleness rejection against LIVE
 *      viewport membership so obsolete geography can never be committed or evict active chunks.
 */
export class RegionalLayerLifecycleController<TConverted> {
  public readonly sessionId: number;
  private readonly abortController: AbortController;
  private readonly entries: Record<RegionalVectorLayerId, RegionalLayerLifecycleEntry>;
  private readonly inflightMonolithic = new Map<
    RegionalVectorLayerId,
    Promise<RegionalLayerLoadOutcome>
  >();
  private readonly chunkLayers = new Map<RegionalVectorLayerId, ChunkLayerRuntimeState>();
  private readonly maxLoadedChunksPerLayer: number;
  private readonly maxLoadedFeaturesPerLayer: number;
  private readonly maxEstimatedBytesPerLayer: number;
  private readonly maxTotalLoadedChunks: number;
  private readonly maxTotalLoadedFeatures: number;
  private readonly maxTotalEstimatedBytes: number;
  private readonly inactiveChunkReleaseGraceMs: number | null;
  private readonly maxConcurrentChunkLoads: number;
  private readonly cancelStaleChunkRequests: boolean;
  private globalAccessSeq = 0;
  private disposed = false;

  constructor(private readonly hooks: RegionalLayerLifecycleHooks<TConverted>) {
    this.sessionId = nextSessionId++;
    this.abortController = new AbortController();
    this.maxLoadedChunksPerLayer = Math.max(
      1,
      hooks.maxLoadedChunksPerLayer ?? REGIONAL_DEFAULT_MEMORY_POLICY.maxLoadedChunksPerLayer
    );
    this.maxLoadedFeaturesPerLayer =
      hooks.maxLoadedFeaturesPerLayer ?? REGIONAL_DEFAULT_MEMORY_POLICY.maxLoadedFeaturesPerLayer;
    this.maxEstimatedBytesPerLayer =
      hooks.maxEstimatedBytesPerLayer ?? REGIONAL_DEFAULT_MEMORY_POLICY.maxEstimatedBytesPerLayer;
    this.maxTotalLoadedChunks = Math.max(
      1,
      hooks.maxTotalLoadedChunks ?? REGIONAL_DEFAULT_MEMORY_POLICY.maxTotalLoadedChunks
    );
    this.maxTotalLoadedFeatures =
      hooks.maxTotalLoadedFeatures ?? REGIONAL_DEFAULT_MEMORY_POLICY.maxTotalLoadedFeatures;
    this.maxTotalEstimatedBytes =
      hooks.maxTotalEstimatedBytes ?? REGIONAL_DEFAULT_MEMORY_POLICY.maxTotalEstimatedBytes;
    this.inactiveChunkReleaseGraceMs =
      hooks.inactiveChunkReleaseGraceMs === undefined
        ? REGIONAL_DEFAULT_MEMORY_POLICY.inactiveChunkReleaseGraceMs
        : hooks.inactiveChunkReleaseGraceMs;
    this.maxConcurrentChunkLoads = Math.max(
      1,
      hooks.maxConcurrentChunkLoads ?? REGIONAL_DEFAULT_MEMORY_POLICY.maxConcurrentChunkLoads
    );
    this.cancelStaleChunkRequests =
      hooks.cancelStaleChunkRequests ?? REGIONAL_DEFAULT_MEMORY_POLICY.cancelStaleChunkRequests;
    this.entries = {} as Record<RegionalVectorLayerId, RegionalLayerLifecycleEntry>;

    for (const id of REGIONAL_VECTOR_LAYER_IDS) {
      const spec = REGIONAL_VECTOR_LAYER_SPEC_BY_ID[id];
      const manifestEntry = hooks.manifest.layers.find((l) => l.layerId === id);

      if (spec.deliveryMode === 'chunked' && spec.chunkSizeMeters !== null) {
        const chunkSizeMeters = manifestEntry?.chunkSizeMeters ?? spec.chunkSizeMeters;
        const availableByKey = new Map<string, ChunkMetaRecord>();
        for (const tuple of manifestEntry?.availableChunks ?? []) {
          const parsed = parseRegionalChunkIndexTuple(tuple, chunkSizeMeters);
          const key = formatRegionalChunkKey(parsed.cx, parsed.cy);
          availableByKey.set(key, {
            cx: parsed.cx,
            cy: parsed.cy,
            key,
            featureCount: parsed.featureCount,
            compressedBytes: parsed.compressedBytes,
            bounds: parsed.bounds,
            hasActualBounds: parsed.hasActualBounds,
          });
        }
        const chunkState: ChunkLayerRuntimeState = {
          layerId: id,
          chunkSizeMeters,
          chunkUrlTemplate:
            manifestEntry?.chunkUrlTemplate ?? `/api/regional-map/layers/${id}/chunks/{cx}/{cy}`,
          availableByKey,
          loadedByKey: new Map(),
          everLoadedKeys: new Set(),
          failedByKey: new Map(),
          inflightByKey: new Map(),
          inflightAbortByKey: new Map(),
          activeFetchCount: 0,
          queuedByKey: new Map(),
          activeAtCurrentResolution: false,
          activeViewportKeys: new Set(),
          inactiveReleaseTimer: null,
          evictedCount: 0,
          inactiveReleaseCount: 0,
          reloadedChunkCount: 0,
          staleChunksAbortedCount: 0,
          staleChunksSkippedCount: 0,
          peakLoadedChunkCount: 0,
          peakActiveFeatureCount: 0,
          peakEstimatedBytes: 0,
          lastReloadTotalMs: null,
          accessSeq: 0,
        };
        this.chunkLayers.set(id, chunkState);
      }

      this.entries[id] = {
        layerId: id,
        status: 'idle',
        error: null,
        attempts: 0,
        timing: null,
      };
      this.syncChunkEntry(id);
    }
  }

  private cancelInactiveReleaseTimer(ch: ChunkLayerRuntimeState): void {
    if (ch.inactiveReleaseTimer !== null) {
      clearTimeout(ch.inactiveReleaseTimer);
      ch.inactiveReleaseTimer = null;
    }
  }

  private releaseInactiveLayerChunks(ch: ChunkLayerRuntimeState): number {
    this.cancelInactiveReleaseTimer(ch);
    if (this.disposed || ch.activeAtCurrentResolution) return 0;
    const count = ch.loadedByKey.size;
    if (count === 0) return 0;

    if (this.hooks.clearLayerChunks) {
      this.hooks.clearLayerChunks(ch.layerId);
    } else if (this.hooks.evictLayerChunk) {
      for (const key of ch.loadedByKey.keys()) {
        this.hooks.evictLayerChunk(ch.layerId, key);
      }
    }
    ch.loadedByKey.clear();
    ch.inactiveReleaseCount += count;
    this.syncChunkEntry(ch.layerId);
    this.emitChange();
    return count;
  }

  private scheduleInactiveRelease(ch: ChunkLayerRuntimeState): void {
    if (this.disposed || ch.activeAtCurrentResolution) return;
    if (ch.loadedByKey.size === 0) {
      this.cancelInactiveReleaseTimer(ch);
      return;
    }
    if (this.inactiveChunkReleaseGraceMs === null) return;
    if (this.inactiveChunkReleaseGraceMs <= 0) {
      this.releaseInactiveLayerChunks(ch);
      return;
    }
    if (ch.inactiveReleaseTimer !== null) return;

    ch.inactiveReleaseTimer = setTimeout(() => {
      ch.inactiveReleaseTimer = null;
      this.releaseInactiveLayerChunks(ch);
    }, this.inactiveChunkReleaseGraceMs);
    this.syncChunkEntry(ch.layerId);
  }

  private cancelStaleQueuedAndInflight(
    ch: ChunkLayerRuntimeState,
    keepKeys: ReadonlySet<string> | null
  ): void {
    if (!this.cancelStaleChunkRequests) return;

    // 1. Drop queued chunks that are no longer needed before they ever hit network/decode
    for (const [key, entry] of ch.queuedByKey.entries()) {
      if (keepKeys && keepKeys.has(key)) continue;
      ch.queuedByKey.delete(key);
      ch.staleChunksSkippedCount += 1;
      entry.resolve({ layerId: ch.layerId, chunkKey: key, status: 'aborted' });
    }

    // 2. Abort in-flight chunk fetches that have left the active viewport or resolution band.
    // Detach them immediately from inflightByKey / inflightAbortByKey so an immediate revisit
    // to the same chunk launches a fresh fetch instead of awaiting the aborted promise.
    for (const [key, ac] of Array.from(ch.inflightAbortByKey.entries())) {
      if (keepKeys && keepKeys.has(key)) continue;
      ch.inflightAbortByKey.delete(key);
      ch.inflightByKey.delete(key);
      if (!ac.signal.aborted) {
        ch.staleChunksAbortedCount += 1;
        try {
          ac.abort();
        } catch {
          // ignore abort errors
        }
      }
    }
  }

  private syncChunkEntry(layerId: RegionalVectorLayerId): void {
    const ch = this.chunkLayers.get(layerId);
    if (!ch) return;
    const entry = this.entries[layerId];
    let activeFeatures = 0;
    let activeCompressed = 0;
    let activeEstimated = 0;
    let totalFetchMs = 0;
    let totalDecodeMs = 0;
    let totalConvertMs = 0;
    let totalCommitMs = 0;
    let totalWallMs = 0;
    let totalVerts = 0;

    for (const rec of ch.loadedByKey.values()) {
      activeFeatures += rec.featureCount;
      activeCompressed += rec.compressedBytes;
      activeEstimated += rec.estimatedBytes;
      totalVerts += rec.vertexCount;
      totalFetchMs += rec.timing.fetchMs;
      totalDecodeMs += rec.timing.decodeMs;
      totalConvertMs += rec.timing.convertMs;
      totalCommitMs += rec.timing.commitMs;
      totalWallMs += rec.timing.totalMs;
    }

    if (ch.loadedByKey.size > ch.peakLoadedChunkCount) {
      ch.peakLoadedChunkCount = ch.loadedByKey.size;
    }
    if (activeFeatures > ch.peakActiveFeatureCount) {
      ch.peakActiveFeatureCount = activeFeatures;
    }
    if (activeEstimated > ch.peakEstimatedBytes) {
      ch.peakEstimatedBytes = activeEstimated;
    }

    entry.chunkStats = {
      totalAvailableChunks: ch.availableByKey.size,
      loadedChunkCount: ch.loadedByKey.size,
      loadingChunkCount: ch.inflightByKey.size,
      queuedChunkCount: ch.queuedByKey.size,
      failedChunkCount: ch.failedByKey.size,
      evictedChunkCount: ch.evictedCount,
      inactiveReleaseCount: ch.inactiveReleaseCount,
      reloadedChunkCount: ch.reloadedChunkCount,
      staleChunksAbortedCount: ch.staleChunksAbortedCount,
      staleChunksSkippedCount: ch.staleChunksSkippedCount,
      activeFeatureCount: activeFeatures,
      activeCompressedBytes: activeCompressed,
      activeEstimatedBytes: activeEstimated,
      peakLoadedChunkCount: ch.peakLoadedChunkCount,
      peakActiveFeatureCount: ch.peakActiveFeatureCount,
      peakEstimatedBytes: ch.peakEstimatedBytes,
      maxLoadedChunksBudget: this.maxLoadedChunksPerLayer,
      maxLoadedFeaturesBudget: Number.isFinite(this.maxLoadedFeaturesPerLayer)
        ? this.maxLoadedFeaturesPerLayer
        : null,
      maxEstimatedBytesBudget: Number.isFinite(this.maxEstimatedBytesPerLayer)
        ? this.maxEstimatedBytesPerLayer
        : null,
      inactiveReleasePending: ch.inactiveReleaseTimer !== null,
      lastReloadTotalMs: ch.lastReloadTotalMs,
    };

    if (ch.loadedByKey.size > 0) {
      entry.timing = {
        fetchMs: Number(totalFetchMs.toFixed(2)),
        decodeMs: Number(totalDecodeMs.toFixed(2)),
        convertMs: Number(totalConvertMs.toFixed(2)),
        commitMs: Number(totalCommitMs.toFixed(2)),
        totalMs: Number(totalWallMs.toFixed(2)),
        featureCount: activeFeatures,
        vertexCount: totalVerts,
        compressedBytes: activeCompressed,
      };
    } else {
      entry.timing = null;
    }

    if (ch.inflightByKey.size > 0 || ch.queuedByKey.size > 0) {
      entry.status = 'loading';
      entry.error = null;
    } else if (ch.failedByKey.size > 0) {
      const firstErr = ch.failedByKey.values().next().value as FailedChunkRecord;
      entry.status = 'error';
      entry.error = `${ch.failedByKey.size} spatial chunk(s) failed (${firstErr.key}: ${firstErr.error})`;
    } else if (ch.loadedByKey.size > 0) {
      entry.status = 'loaded';
      entry.error = null;
    } else {
      entry.status = 'idle';
      entry.error = null;
    }
  }

  isDisposed(): boolean {
    return this.disposed;
  }

  getSignal(): AbortSignal {
    return this.abortController.signal;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.inflightMonolithic.clear();
    for (const ch of this.chunkLayers.values()) {
      this.cancelInactiveReleaseTimer(ch);
      for (const [key, entry] of ch.queuedByKey.entries()) {
        entry.resolve({ layerId: ch.layerId, chunkKey: key, status: 'aborted' });
      }
      ch.queuedByKey.clear();
      for (const ac of ch.inflightAbortByKey.values()) {
        try {
          ac.abort();
        } catch {
          // ignore
        }
      }
      ch.inflightAbortByKey.clear();
      ch.inflightByKey.clear();
      ch.activeViewportKeys.clear();
      ch.activeAtCurrentResolution = false;
    }
    try {
      this.abortController.abort();
    } catch {
      // ignore abort errors
    }
  }

  /**
   * Immediately executes any pending inactive zoomed-out chunk release (useful for
   * deterministic tests or immediate reclamation). Never releases chunks of active layers.
   */
  flushInactiveReleases(): number {
    if (this.disposed) return 0;
    let totalReleased = 0;
    for (const ch of this.chunkLayers.values()) {
      if (!ch.activeAtCurrentResolution && ch.loadedByKey.size > 0) {
        totalReleased += this.releaseInactiveLayerChunks(ch);
      }
    }
    return totalReleased;
  }

  private emitChange(): void {
    if (this.disposed) return;
    this.hooks.onStateChange?.(this.getSnapshot());
  }

  getSnapshot(): RegionalLayerLifecycleSnapshot {
    const loadedLayers: RegionalVectorLayerId[] = [];
    const loadingLayers: RegionalVectorLayerId[] = [];
    const failedLayers: Array<{ layerId: RegionalVectorLayerId; error: string; attempts: number }> = [];
    const byLayer = {} as Record<RegionalVectorLayerId, RegionalLayerLifecycleEntry>;
    let loadedFeatureCount = 0;
    let loadedVertexCount = 0;
    let totalCompressedBytesLoaded = 0;
    let loadedChunkCount = 0;
    let evictedChunkCount = 0;
    let inactiveReleaseCount = 0;
    let reloadedChunkCount = 0;
    let staleChunksAbortedCount = 0;
    let activeEstimatedBytes = 0;
    let peakLoadedChunkCount = 0;
    let peakActiveFeatureCount = 0;
    let peakEstimatedBytes = 0;

    for (const id of REGIONAL_VECTOR_LAYER_IDS) {
      this.syncChunkEntry(id);
      const e = this.entries[id];
      byLayer[id] = {
        ...e,
        timing: e.timing ? { ...e.timing } : null,
        ...(e.chunkStats ? { chunkStats: { ...e.chunkStats } } : {}),
      };
      if (e.chunkStats) {
        loadedChunkCount += e.chunkStats.loadedChunkCount;
        evictedChunkCount += e.chunkStats.evictedChunkCount;
        inactiveReleaseCount += e.chunkStats.inactiveReleaseCount;
        reloadedChunkCount += e.chunkStats.reloadedChunkCount;
        staleChunksAbortedCount +=
          e.chunkStats.staleChunksAbortedCount + e.chunkStats.staleChunksSkippedCount;
        activeEstimatedBytes += e.chunkStats.activeEstimatedBytes;
        peakLoadedChunkCount += e.chunkStats.peakLoadedChunkCount;
        peakActiveFeatureCount += e.chunkStats.peakActiveFeatureCount;
        peakEstimatedBytes += e.chunkStats.peakEstimatedBytes;
      }
      if (e.status === 'loaded') {
        loadedLayers.push(id);
        if (e.timing) {
          loadedFeatureCount += e.timing.featureCount;
          loadedVertexCount += e.timing.vertexCount;
          totalCompressedBytesLoaded += e.timing.compressedBytes;
        }
      } else if (e.status === 'loading') {
        loadingLayers.push(id);
        if (e.chunkStats && e.timing) {
          loadedFeatureCount += e.timing.featureCount;
          loadedVertexCount += e.timing.vertexCount;
          totalCompressedBytesLoaded += e.timing.compressedBytes;
        }
      } else if (e.status === 'error') {
        failedLayers.push({
          layerId: id,
          error: e.error ?? 'Unknown layer error',
          attempts: e.attempts,
        });
      }
    }

    return {
      sessionId: this.sessionId,
      disposed: this.disposed,
      loadedLayers,
      loadingLayers,
      failedLayers,
      byLayer,
      loadedFeatureCount,
      loadedVertexCount,
      totalCompressedBytesLoaded,
      loadedChunkCount,
      evictedChunkCount,
      inactiveReleaseCount,
      reloadedChunkCount,
      staleChunksAbortedCount,
      activeEstimatedBytes,
      peakLoadedChunkCount,
      peakActiveFeatureCount,
      peakEstimatedBytes,
    };
  }

  hasInflightLoads(): boolean {
    if (this.inflightMonolithic.size > 0) return true;
    for (const ch of this.chunkLayers.values()) {
      if (ch.inflightByKey.size > 0 || ch.queuedByKey.size > 0) return true;
    }
    return false;
  }

  async waitForInflight(): Promise<void> {
    while (!this.disposed && this.hasInflightLoads()) {
      const pending: Promise<unknown>[] = Array.from(this.inflightMonolithic.values());
      for (const ch of this.chunkLayers.values()) {
        for (const p of ch.inflightByKey.values()) pending.push(p);
        for (const q of ch.queuedByKey.values()) pending.push(q.promise);
      }
      if (pending.length === 0) break;
      await Promise.all(pending);
    }
  }

  getLoadedChunkKeys(layerId: RegionalVectorLayerId): string[] {
    const ch = this.chunkLayers.get(layerId);
    if (!ch) return [];
    return Array.from(ch.loadedByKey.keys());
  }

  /**
   * Loads a monolithic layer if not already loaded. Coalesces concurrent callers onto the same
   * in-flight promise. For chunked layers, use `ensureForViewport(...)`.
   */
  loadLayer(
    layerId: RegionalVectorLayerId,
    options?: { allowRetry?: boolean }
  ): Promise<RegionalLayerLoadOutcome> {
    if (this.disposed) {
      return Promise.resolve({ layerId, status: 'aborted' });
    }
    const spec = REGIONAL_VECTOR_LAYER_SPEC_BY_ID[layerId];
    if (spec.deliveryMode === 'chunked') {
      return Promise.resolve({ layerId, status: 'loaded' });
    }
    const entry = this.entries[layerId];
    if (entry.status === 'loaded') {
      return Promise.resolve({ layerId, status: 'loaded' });
    }
    const existing = this.inflightMonolithic.get(layerId);
    if (existing) {
      return existing;
    }
    if (entry.status === 'error' && !options?.allowRetry) {
      return Promise.resolve({
        layerId,
        status: 'error',
        error: entry.error ?? 'Layer failed to load',
      });
    }

    const manifestEntry: RegionalVectorLayerManifestEntry | undefined =
      this.hooks.manifest.layers.find((l) => l.layerId === layerId);
    if (!manifestEntry || !manifestEntry.url) {
      entry.status = 'error';
      entry.error = `Layer "${layerId}" missing URL in regional manifest.`;
      entry.attempts += 1;
      this.emitChange();
      return Promise.resolve({ layerId, status: 'error', error: entry.error });
    }

    entry.status = 'loading';
    entry.error = null;
    entry.attempts += 1;
    this.emitChange();

    const task: Promise<RegionalLayerLoadOutcome> = (async () => {
      const tStart = performance.now();
      try {
        const encoded = await this.hooks.fetchLayerPayload(
          manifestEntry.url!,
          layerId,
          this.abortController.signal
        );
        if (this.disposed || this.abortController.signal.aborted) {
          return { layerId, status: 'aborted' as const };
        }
        const tAfterFetch = performance.now();

        let converted: TConverted;
        let tAfterDecode: number;
        let tAfterConvert: number;
        if (this.hooks.convertEncodedPayload) {
          tAfterDecode = tAfterFetch;
          const direct = this.hooks.convertEncodedPayload(encoded, layerId);
          if (this.disposed || this.abortController.signal.aborted) {
            return { layerId, status: 'aborted' as const };
          }
          converted = direct.converted;
          tAfterConvert = performance.now();
        } else {
          const decoded = decodeRegionalLayerPayload(encoded);
          if (this.disposed || this.abortController.signal.aborted) {
            return { layerId, status: 'aborted' as const };
          }
          tAfterDecode = performance.now();

          converted = this.hooks.convertFeatures(decoded, layerId);
          if (this.disposed || this.abortController.signal.aborted) {
            return { layerId, status: 'aborted' as const };
          }
          tAfterConvert = performance.now();
        }

        this.hooks.commitLayer(layerId, converted);
        const tAfterCommit = performance.now();

        entry.status = 'loaded';
        entry.error = null;
        entry.timing = {
          fetchMs: Number((tAfterFetch - tStart).toFixed(2)),
          decodeMs: Number((tAfterDecode - tAfterFetch).toFixed(2)),
          convertMs: Number((tAfterConvert - tAfterDecode).toFixed(2)),
          commitMs: Number((tAfterCommit - tAfterConvert).toFixed(2)),
          totalMs: Number((tAfterCommit - tStart).toFixed(2)),
          featureCount: manifestEntry.featureCount,
          vertexCount: manifestEntry.vertexCount,
          compressedBytes: manifestEntry.compressedBytes,
        };
        this.emitChange();
        return { layerId, status: 'loaded' as const };
      } catch (err) {
        if (this.disposed || this.abortController.signal.aborted || isAbortError(err)) {
          return { layerId, status: 'aborted' as const };
        }
        const message = err instanceof Error ? err.message : String(err);
        entry.status = 'error';
        entry.error = message;
        this.emitChange();
        return { layerId, status: 'error' as const, error: message };
      } finally {
        this.inflightMonolithic.delete(layerId);
      }
    })();

    this.inflightMonolithic.set(layerId, task);
    return task;
  }

  private isChunkStillWanted(ch: ChunkLayerRuntimeState, chunkKey: string): boolean {
    if (!this.cancelStaleChunkRequests) return true;
    return ch.activeAtCurrentResolution && ch.activeViewportKeys.has(chunkKey);
  }

  private enqueueChunkLoad(
    ch: ChunkLayerRuntimeState,
    meta: ChunkMetaRecord,
    distSq: number,
    options?: { allowRetry?: boolean }
  ): Promise<RegionalLayerLoadOutcome> {
    if (this.disposed) {
      return Promise.resolve({ layerId: ch.layerId, chunkKey: meta.key, status: 'aborted' });
    }
    const loaded = ch.loadedByKey.get(meta.key);
    if (loaded) {
      loaded.lastUsedSeq = ++ch.accessSeq;
      loaded.lastUsedGlobalSeq = ++this.globalAccessSeq;
      return Promise.resolve({ layerId: ch.layerId, chunkKey: meta.key, status: 'loaded' });
    }
    const inflight = ch.inflightByKey.get(meta.key);
    const inflightAbort = ch.inflightAbortByKey.get(meta.key);
    if (inflight && (!inflightAbort || !inflightAbort.signal.aborted)) {
      return inflight;
    }
    if (inflight) {
      ch.inflightByKey.delete(meta.key);
      ch.inflightAbortByKey.delete(meta.key);
    }
    const queued = ch.queuedByKey.get(meta.key);
    if (queued) {
      queued.distSq = distSq;
      if (options?.allowRetry) queued.allowRetry = true;
      return queued.promise;
    }
    const failed = ch.failedByKey.get(meta.key);
    if (failed && !options?.allowRetry) {
      return Promise.resolve({
        layerId: ch.layerId,
        chunkKey: meta.key,
        status: 'error',
        error: failed.error,
      });
    }

    // Immediate launch if under concurrency budget
    if (ch.activeFetchCount < this.maxConcurrentChunkLoads) {
      return this.startChunkLoad(ch, meta, Boolean(options?.allowRetry));
    }

    let resolveFn!: (outcome: RegionalLayerLoadOutcome) => void;
    const promise = new Promise<RegionalLayerLoadOutcome>((resolve) => {
      resolveFn = resolve;
    });
    ch.queuedByKey.set(meta.key, {
      meta,
      distSq,
      allowRetry: Boolean(options?.allowRetry),
      promise,
      resolve: resolveFn,
    });
    this.syncChunkEntry(ch.layerId);
    this.emitChange();
    return promise;
  }

  private pumpChunkQueue(ch: ChunkLayerRuntimeState): void {
    while (
      !this.disposed &&
      ch.activeFetchCount < this.maxConcurrentChunkLoads &&
      ch.queuedByKey.size > 0
    ) {
      // Pick closest chunk to current viewport center
      let bestKey: string | null = null;
      let bestDistSq = Number.POSITIVE_INFINITY;
      for (const [key, entry] of ch.queuedByKey.entries()) {
        if (entry.distSq < bestDistSq) {
          bestDistSq = entry.distSq;
          bestKey = key;
        }
      }
      if (!bestKey) break;
      const next = ch.queuedByKey.get(bestKey)!;
      ch.queuedByKey.delete(bestKey);

      if (!this.isChunkStillWanted(ch, next.meta.key)) {
        ch.staleChunksSkippedCount += 1;
        next.resolve({
          layerId: ch.layerId,
          chunkKey: next.meta.key,
          status: 'aborted',
        });
        continue;
      }

      if (ch.loadedByKey.has(next.meta.key)) {
        next.resolve({
          layerId: ch.layerId,
          chunkKey: next.meta.key,
          status: 'loaded',
        });
        continue;
      }

      void this.startChunkLoad(ch, next.meta, next.allowRetry).then(next.resolve);
    }
  }

  private startChunkLoad(
    ch: ChunkLayerRuntimeState,
    meta: ChunkMetaRecord,
    allowRetry: boolean
  ): Promise<RegionalLayerLoadOutcome> {
    if (this.disposed) {
      return Promise.resolve({ layerId: ch.layerId, chunkKey: meta.key, status: 'aborted' });
    }
    const failed = ch.failedByKey.get(meta.key);
    if (failed && !allowRetry) {
      return Promise.resolve({
        layerId: ch.layerId,
        chunkKey: meta.key,
        status: 'error',
        error: failed.error,
      });
    }

    const url = ch.chunkUrlTemplate
      .replace('{cx}', String(meta.cx))
      .replace('{cy}', String(meta.cy));
    const prevAttempts = failed?.attempts ?? 0;
    const isReload = ch.everLoadedKeys.has(meta.key);
    ch.failedByKey.delete(meta.key);
    this.entries[ch.layerId].attempts += 1;

    const chunkAbort = new AbortController();
    ch.inflightAbortByKey.set(meta.key, chunkAbort);
    ch.activeFetchCount += 1;

    const task: Promise<RegionalLayerLoadOutcome> = (async () => {
      const tStart = performance.now();
      try {
        const encoded = await this.hooks.fetchLayerPayload(
          url,
          ch.layerId,
          chunkAbort.signal
        );
        if (
          this.disposed ||
          this.abortController.signal.aborted ||
          chunkAbort.signal.aborted
        ) {
          return { layerId: ch.layerId, chunkKey: meta.key, status: 'aborted' as const };
        }
        // Reject late-arriving response if viewport moved away while fetch was in flight
        if (!this.isChunkStillWanted(ch, meta.key)) {
          ch.staleChunksAbortedCount += 1;
          return { layerId: ch.layerId, chunkKey: meta.key, status: 'aborted' as const };
        }
        const tAfterFetch = performance.now();

        let converted: TConverted;
        let featureCount: number;
        let vertexCount: number;
        let tAfterDecode: number;
        let tAfterConvert: number;

        if (this.hooks.convertEncodedPayload) {
          tAfterDecode = tAfterFetch;
          const direct = this.hooks.convertEncodedPayload(encoded, ch.layerId);
          if (
            this.disposed ||
            this.abortController.signal.aborted ||
            chunkAbort.signal.aborted ||
            !this.isChunkStillWanted(ch, meta.key)
          ) {
            if (!this.disposed && !chunkAbort.signal.aborted) {
              ch.staleChunksAbortedCount += 1;
            }
            return { layerId: ch.layerId, chunkKey: meta.key, status: 'aborted' as const };
          }
          converted = direct.converted;
          featureCount = direct.featureCount;
          vertexCount = direct.vertexCount;
          tAfterConvert = performance.now();
        } else {
          const decoded = decodeRegionalLayerPayload(encoded);
          if (
            this.disposed ||
            this.abortController.signal.aborted ||
            chunkAbort.signal.aborted ||
            !this.isChunkStillWanted(ch, meta.key)
          ) {
            if (!this.disposed && !chunkAbort.signal.aborted) {
              ch.staleChunksAbortedCount += 1;
            }
            return { layerId: ch.layerId, chunkKey: meta.key, status: 'aborted' as const };
          }
          tAfterDecode = performance.now();

          converted = this.hooks.convertFeatures(decoded, ch.layerId);
          if (
            this.disposed ||
            this.abortController.signal.aborted ||
            chunkAbort.signal.aborted ||
            !this.isChunkStillWanted(ch, meta.key)
          ) {
            if (!this.disposed && !chunkAbort.signal.aborted) {
              ch.staleChunksAbortedCount += 1;
            }
            return { layerId: ch.layerId, chunkKey: meta.key, status: 'aborted' as const };
          }
          featureCount = decoded.length;
          vertexCount = countDecodedVertices(decoded);
          tAfterConvert = performance.now();
        }

        if (this.hooks.commitLayerChunk) {
          this.hooks.commitLayerChunk(ch.layerId, meta.key, converted);
        } else {
          this.hooks.commitLayer(ch.layerId, converted);
        }
        const tAfterCommit = performance.now();
        const totalMs = Number((tAfterCommit - tStart).toFixed(2));
        const estimatedBytes = estimateRegionalChunkMemoryBytes(featureCount, vertexCount);

        ch.loadedByKey.set(meta.key, {
          key: meta.key,
          cx: meta.cx,
          cy: meta.cy,
          featureCount,
          vertexCount,
          compressedBytes: meta.compressedBytes,
          estimatedBytes,
          lastUsedSeq: ++ch.accessSeq,
          lastUsedGlobalSeq: ++this.globalAccessSeq,
          timing: {
            fetchMs: Number((tAfterFetch - tStart).toFixed(2)),
            decodeMs: Number((tAfterDecode - tAfterFetch).toFixed(2)),
            convertMs: Number((tAfterConvert - tAfterDecode).toFixed(2)),
            commitMs: Number((tAfterCommit - tAfterConvert).toFixed(2)),
            totalMs,
            featureCount,
            vertexCount,
            compressedBytes: meta.compressedBytes,
          },
        });
        ch.everLoadedKeys.add(meta.key);
        if (isReload) {
          ch.reloadedChunkCount += 1;
          ch.lastReloadTotalMs = totalMs;
        }

        // Always evict against LIVE `activeViewportKeys` so required visible chunks are never evicted
        this.evictChunksOverBudget(ch);
        this.evictChunksOverCombinedBudget();
        return {
          layerId: ch.layerId,
          chunkKey: meta.key,
          status: 'loaded' as const,
          reloaded: isReload,
        };
      } catch (err) {
        if (
          this.disposed ||
          this.abortController.signal.aborted ||
          chunkAbort.signal.aborted ||
          isAbortError(err)
        ) {
          return { layerId: ch.layerId, chunkKey: meta.key, status: 'aborted' as const };
        }
        const message = err instanceof Error ? err.message : String(err);
        ch.failedByKey.set(meta.key, {
          key: meta.key,
          cx: meta.cx,
          cy: meta.cy,
          error: message,
          attempts: prevAttempts + 1,
        });
        return { layerId: ch.layerId, chunkKey: meta.key, status: 'error' as const, error: message };
      } finally {
        ch.activeFetchCount = Math.max(0, ch.activeFetchCount - 1);
        if (ch.inflightByKey.get(meta.key) === task) {
          ch.inflightByKey.delete(meta.key);
        }
        if (ch.inflightAbortByKey.get(meta.key) === chunkAbort) {
          ch.inflightAbortByKey.delete(meta.key);
        }
        if (!this.disposed) {
          this.pumpChunkQueue(ch);
          this.syncChunkEntry(ch.layerId);
          this.emitChange();
        }
      }
    })();

    ch.inflightByKey.set(meta.key, task);
    this.syncChunkEntry(ch.layerId);
    this.emitChange();
    return task;
  }

  private evictChunksOverBudget(ch: ChunkLayerRuntimeState): void {
    let totalFeatures = 0;
    let totalEstimatedBytes = 0;
    for (const rec of ch.loadedByKey.values()) {
      totalFeatures += rec.featureCount;
      totalEstimatedBytes += rec.estimatedBytes;
    }

    const isOverBudget = () =>
      ch.loadedByKey.size > this.maxLoadedChunksPerLayer ||
      totalFeatures > this.maxLoadedFeaturesPerLayer ||
      totalEstimatedBytes > this.maxEstimatedBytesPerLayer;

    if (!isOverBudget()) return;

    // Strictly protect LIVE viewport chunks (`ch.activeViewportKeys`)
    const candidates = Array.from(ch.loadedByKey.values())
      .filter((rec) => !ch.activeViewportKeys.has(rec.key))
      .sort((a, b) => a.lastUsedSeq - b.lastUsedSeq);

    while (isOverBudget() && candidates.length > 0) {
      const victim = candidates.shift()!;
      ch.loadedByKey.delete(victim.key);
      totalFeatures -= victim.featureCount;
      totalEstimatedBytes -= victim.estimatedBytes;
      ch.evictedCount += 1;
      this.hooks.evictLayerChunk?.(ch.layerId, victim.key);
    }
  }

  private evictChunksOverCombinedBudget(): void {
    let totalChunks = 0;
    let totalFeatures = 0;
    let totalEstimatedBytes = 0;
    for (const ch of this.chunkLayers.values()) {
      totalChunks += ch.loadedByKey.size;
      for (const rec of ch.loadedByKey.values()) {
        totalFeatures += rec.featureCount;
        totalEstimatedBytes += rec.estimatedBytes;
      }
    }

    const isOverCombined = () =>
      totalChunks > this.maxTotalLoadedChunks ||
      totalFeatures > this.maxTotalLoadedFeatures ||
      totalEstimatedBytes > this.maxTotalEstimatedBytes;

    if (!isOverCombined()) return;

    // Strictly protect LIVE viewport chunks across EVERY active chunked layer
    const candidates: Array<{ ch: ChunkLayerRuntimeState; rec: LoadedChunkRecord }> = [];
    for (const ch of this.chunkLayers.values()) {
      for (const rec of ch.loadedByKey.values()) {
        if (!ch.activeViewportKeys.has(rec.key)) {
          candidates.push({ ch, rec });
        }
      }
    }
    candidates.sort((a, b) => a.rec.lastUsedGlobalSeq - b.rec.lastUsedGlobalSeq);

    const touchedLayers = new Set<RegionalVectorLayerId>();
    while (isOverCombined() && candidates.length > 0) {
      const victim = candidates.shift()!;
      victim.ch.loadedByKey.delete(victim.rec.key);
      totalChunks -= 1;
      totalFeatures -= victim.rec.featureCount;
      totalEstimatedBytes -= victim.rec.estimatedBytes;
      victim.ch.evictedCount += 1;
      touchedLayers.add(victim.ch.layerId);
      this.hooks.evictLayerChunk?.(victim.ch.layerId, victim.rec.key);
    }
    for (const layerId of touchedLayers) {
      this.syncChunkEntry(layerId);
    }
  }

  /**
   * Triggers passive loading for all monolithic layers visible at `resolutionMetersPerPx`,
   * and (when `viewportUtmBounds` is provided) streams spatial chunks intersecting the active
   * viewport for chunked close-zoom layers (`buildings_detail`) with adaptive LRU eviction,
   * bounded concurrency, stale-request cancellation, and inactive zoom-out release.
   */
  ensureForViewport(
    resolutionMetersPerPx: number,
    viewportUtmBounds?: UtmBox2D | null
  ): Promise<RegionalLayerLoadOutcome[]> {
    if (this.disposed) return Promise.resolve([]);
    const tasks: Promise<RegionalLayerLoadOutcome>[] = [];

    for (const layerId of REGIONAL_VECTOR_LAYER_IDS) {
      const spec = REGIONAL_VECTOR_LAYER_SPEC_BY_ID[layerId];
      const activeAtResolution =
        spec.maxResolutionMetersPerPx === null ||
        resolutionMetersPerPx <= spec.maxResolutionMetersPerPx;

      if (spec.deliveryMode === 'chunked') {
        const ch = this.chunkLayers.get(layerId);
        if (!ch) continue;

        if (!activeAtResolution) {
          ch.activeAtCurrentResolution = false;
          ch.activeViewportKeys.clear();
          this.cancelStaleQueuedAndInflight(ch, null);
          this.scheduleInactiveRelease(ch);
          this.syncChunkEntry(layerId);
          continue;
        }

        ch.activeAtCurrentResolution = true;
        this.cancelInactiveReleaseTimer(ch);
        if (!viewportUtmBounds) continue;

        const vpCenterE = (viewportUtmBounds.minEasting + viewportUtmBounds.maxEasting) * 0.5;
        const vpCenterN = (viewportUtmBounds.minNorthing + viewportUtmBounds.maxNorthing) * 0.5;

        // Extent-aware chunk selection (TKT-048 F-03):
        // Select EVERY chunk whose conservative geometry bounds intersect the active viewport,
        // ensuring buildings that extend past their owning chunk's nominal edge or corner are
        // always discovered, loaded, and protected from eviction without duplicating geometry.
        const visibleKeys = new Set<string>();
        const metasToEnsure: Array<{ meta: ChunkMetaRecord; distSq: number }> = [];
        for (const meta of ch.availableByKey.values()) {
          const b = meta.bounds;
          if (
            b.maxEasting < viewportUtmBounds.minEasting ||
            b.minEasting > viewportUtmBounds.maxEasting ||
            b.maxNorthing < viewportUtmBounds.minNorthing ||
            b.minNorthing > viewportUtmBounds.maxNorthing
          ) {
            continue;
          }
          visibleKeys.add(meta.key);
          const clampedE = Math.max(b.minEasting, Math.min(vpCenterE, b.maxEasting));
          const clampedN = Math.max(b.minNorthing, Math.min(vpCenterN, b.maxNorthing));
          const boxDistSq =
            (clampedE - vpCenterE) * (clampedE - vpCenterE) +
            (clampedN - vpCenterN) * (clampedN - vpCenterN);
          const chunkCenterE = (meta.cx + 0.5) * ch.chunkSizeMeters;
          const chunkCenterN = (meta.cy + 0.5) * ch.chunkSizeMeters;
          const centerDistSq =
            (chunkCenterE - vpCenterE) * (chunkCenterE - vpCenterE) +
            (chunkCenterN - vpCenterN) * (chunkCenterN - vpCenterN);
          const distSq = boxDistSq > 0 ? boxDistSq + centerDistSq * 1e-6 : centerDistSq * 1e-6;
          metasToEnsure.push({ meta, distSq });
        }

        // Load viewport-center chunks first (nominal owning chunk before straddling neighbors)
        metasToEnsure.sort((a, b) => a.distSq - b.distSq || a.meta.key.localeCompare(b.meta.key));

        // Update LIVE viewport protection set & cancel out-of-viewport stale requests
        ch.activeViewportKeys = visibleKeys;
        this.cancelStaleQueuedAndInflight(ch, visibleKeys);

        // Touch already-loaded visible chunks first so LRU never evicts in-view chunks
        for (const item of metasToEnsure) {
          const existing = ch.loadedByKey.get(item.meta.key);
          if (existing) {
            existing.lastUsedSeq = ++ch.accessSeq;
            existing.lastUsedGlobalSeq = ++this.globalAccessSeq;
          }
        }
        for (const item of metasToEnsure) {
          if (!ch.loadedByKey.has(item.meta.key)) {
            tasks.push(this.enqueueChunkLoad(ch, item.meta, item.distSq, { allowRetry: false }));
          }
        }
        this.pumpChunkQueue(ch);
        this.evictChunksOverBudget(ch);
        this.syncChunkEntry(layerId);
      } else if (
        activeAtResolution &&
        (this.entries[layerId].status === 'idle' || this.entries[layerId].status === 'loading') &&
        this.hooks.manifest.layers.some((l) => l.layerId === layerId)
      ) {
        tasks.push(this.loadLayer(layerId, { allowRetry: false }));
      }
    }

    this.evictChunksOverCombinedBudget();
    return Promise.all(tasks);
  }

  /** Backward-compatible convenience wrapper for monolithic resolution checks. */
  ensureForResolution(resolutionMetersPerPx: number): Promise<RegionalLayerLoadOutcome[]> {
    return this.ensureForViewport(resolutionMetersPerPx, null);
  }

  /** Explicitly retries a single failed monolithic layer or all failed chunks of a chunked layer. */
  retryLayer(layerId: RegionalVectorLayerId): Promise<RegionalLayerLoadOutcome> {
    const ch = this.chunkLayers.get(layerId);
    if (ch) {
      const failedMetas: ChunkMetaRecord[] = [];
      for (const f of ch.failedByKey.values()) {
        const meta = ch.availableByKey.get(f.key);
        if (meta) failedMetas.push(meta);
      }
      if (failedMetas.length === 0) {
        return Promise.resolve({ layerId, status: 'loaded' });
      }
      // Protect retried chunks explicitly so stale checks do not drop user-triggered retries
      ch.activeAtCurrentResolution = true;
      for (const m of failedMetas) {
        ch.activeViewportKeys.add(m.key);
      }
      const promises = failedMetas.map((m, idx) =>
        this.enqueueChunkLoad(ch, m, idx, { allowRetry: true })
      );
      this.pumpChunkQueue(ch);
      return Promise.all(promises).then((outcomes) => {
        const firstErr = outcomes.find((o) => o.status === 'error');
        if (firstErr) return firstErr;
        return { layerId, status: 'loaded' as const };
      });
    }
    return this.loadLayer(layerId, { allowRetry: true });
  }

  /** Explicitly retries all layers and chunks currently in `'error'` state. */
  retryFailedLayers(): Promise<RegionalLayerLoadOutcome[]> {
    if (this.disposed) return Promise.resolve([]);
    const tasks: Promise<RegionalLayerLoadOutcome>[] = [];
    for (const id of REGIONAL_VECTOR_LAYER_IDS) {
      if (this.entries[id].status === 'error') {
        tasks.push(this.retryLayer(id));
      }
    }
    return Promise.all(tasks);
  }
}
