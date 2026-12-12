import {
  REGIONAL_VECTOR_LAYER_IDS,
  REGIONAL_VECTOR_LAYER_SPEC_BY_ID,
  decodeRegionalLayerPayload,
  type EncodedRegionalVectorLayerPayload,
  type RegionalVectorFeature,
  type RegionalVectorLayerId,
  type RegionalVectorMapManifest,
} from './RegionalVectorMapContract';

export type RegionalLayerLoadStatus = 'idle' | 'loading' | 'loaded' | 'error';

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

export interface RegionalLayerLifecycleEntry {
  layerId: RegionalVectorLayerId;
  status: RegionalLayerLoadStatus;
  error: string | null;
  attempts: number;
  timing: RegionalLayerTimingBreakdown | null;
}

export interface RegionalLayerLoadOutcome {
  layerId: RegionalVectorLayerId;
  status: 'loaded' | 'error' | 'aborted';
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
}

export interface RegionalLayerLifecycleHooks<TConverted> {
  manifest: RegionalVectorMapManifest;
  /** Fetches an encoded RVMAP1 layer payload using the session AbortSignal. */
  fetchLayerPayload: (
    url: string,
    layerId: RegionalVectorLayerId,
    signal: AbortSignal
  ) => Promise<EncodedRegionalVectorLayerPayload>;
  /** Converts decoded RVMAP1 features into renderer-specific features (e.g. OpenLayers Features). */
  convertFeatures: (features: RegionalVectorFeature[], layerId: RegionalVectorLayerId) => TConverted;
  /** Commits converted features into the active map's layer source. Only invoked while session is active. */
  commitLayer: (layerId: RegionalVectorLayerId, converted: TConverted) => void;
  /** Optional notification callback whenever per-layer lifecycle state changes. Only invoked while active. */
  onStateChange?: (snapshot: RegionalLayerLifecycleSnapshot) => void;
}

let nextSessionId = 1;

function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const name = (err as { name?: string }).name;
  return name === 'AbortError';
}

/**
 * Session-scoped asynchronous layer loader for the TKT-043 Regional Vector Map.
 *
 * Guarantees:
 * - Every map mount / dataset switch owns a distinct monotonic `sessionId` and `AbortController`.
 * - Calling `dispose()` aborts all in-flight fetches and prevents any late-resolving response from
 *   mutating sources, diagnostics, or React state (preventing stale writes during TKT-044 switching).
 * - Asynchronous detail-layer failures are captured explicitly per layer without unhandled rejections
 *   or 60 Hz zoom-driven retry storms, and can be recovered via `retryLayer()` / `retryFailedLayers()`.
 * - Records fine-grained first-time layer load timings (fetch / decode / feature convert / source commit).
 */
export class RegionalLayerLifecycleController<TConverted> {
  public readonly sessionId: number;
  private readonly abortController: AbortController;
  private readonly entries: Record<RegionalVectorLayerId, RegionalLayerLifecycleEntry>;
  private readonly inflight = new Map<RegionalVectorLayerId, Promise<RegionalLayerLoadOutcome>>();
  private disposed = false;

  constructor(private readonly hooks: RegionalLayerLifecycleHooks<TConverted>) {
    this.sessionId = nextSessionId++;
    this.abortController = new AbortController();
    this.entries = {} as Record<RegionalVectorLayerId, RegionalLayerLifecycleEntry>;
    for (const id of REGIONAL_VECTOR_LAYER_IDS) {
      this.entries[id] = {
        layerId: id,
        status: 'idle',
        error: null,
        attempts: 0,
        timing: null,
      };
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
    this.inflight.clear();
    try {
      this.abortController.abort();
    } catch {
      // ignore abort errors
    }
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

    for (const id of REGIONAL_VECTOR_LAYER_IDS) {
      const e = this.entries[id];
      byLayer[id] = {
        ...e,
        timing: e.timing ? { ...e.timing } : null,
      };
      if (e.status === 'loaded') {
        loadedLayers.push(id);
        if (e.timing) {
          loadedFeatureCount += e.timing.featureCount;
          loadedVertexCount += e.timing.vertexCount;
          totalCompressedBytesLoaded += e.timing.compressedBytes;
        }
      } else if (e.status === 'loading') {
        loadingLayers.push(id);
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
    };
  }

  hasInflightLoads(): boolean {
    return this.inflight.size > 0;
  }

  async waitForInflight(): Promise<void> {
    while (!this.disposed && this.inflight.size > 0) {
      const pending = Array.from(this.inflight.values());
      await Promise.all(pending);
    }
  }

  /**
   * Loads a layer if not already loaded. Coalesces concurrent callers onto the same in-flight promise.
   * When `allowRetry` is false (default for passive zoom triggers), layers currently in `'error'`
   * state are NOT automatically re-fetched to prevent retry storms during panning/zooming.
   */
  loadLayer(
    layerId: RegionalVectorLayerId,
    options?: { allowRetry?: boolean }
  ): Promise<RegionalLayerLoadOutcome> {
    if (this.disposed) {
      return Promise.resolve({ layerId, status: 'aborted' });
    }
    const entry = this.entries[layerId];
    if (entry.status === 'loaded') {
      return Promise.resolve({ layerId, status: 'loaded' });
    }
    const existing = this.inflight.get(layerId);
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

    const manifestEntry = this.hooks.manifest.layers.find((l) => l.layerId === layerId);
    if (!manifestEntry) {
      entry.status = 'error';
      entry.error = `Layer "${layerId}" missing from regional manifest.`;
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
          manifestEntry.url,
          layerId,
          this.abortController.signal
        );
        if (this.disposed || this.abortController.signal.aborted) {
          return { layerId, status: 'aborted' as const };
        }
        const tAfterFetch = performance.now();

        const decoded = decodeRegionalLayerPayload(encoded);
        if (this.disposed || this.abortController.signal.aborted) {
          return { layerId, status: 'aborted' as const };
        }
        const tAfterDecode = performance.now();

        const converted = this.hooks.convertFeatures(decoded, layerId);
        if (this.disposed || this.abortController.signal.aborted) {
          return { layerId, status: 'aborted' as const };
        }
        const tAfterConvert = performance.now();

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
        this.inflight.delete(layerId);
      }
    })();

    this.inflight.set(layerId, task);
    return task;
  }

  /**
   * Triggers passive loading for all layers visible at `resolutionMetersPerPx`.
   * Never throws unhandled rejections and skips layers in `'error'` state until explicitly retried.
   */
  ensureForResolution(resolutionMetersPerPx: number): Promise<RegionalLayerLoadOutcome[]> {
    if (this.disposed) return Promise.resolve([]);
    const tasks: Promise<RegionalLayerLoadOutcome>[] = [];
    for (const layerId of REGIONAL_VECTOR_LAYER_IDS) {
      const spec = REGIONAL_VECTOR_LAYER_SPEC_BY_ID[layerId];
      if (
        spec.maxResolutionMetersPerPx === null ||
        resolutionMetersPerPx <= spec.maxResolutionMetersPerPx
      ) {
        if (this.entries[layerId].status === 'idle' || this.entries[layerId].status === 'loading') {
          tasks.push(this.loadLayer(layerId, { allowRetry: false }));
        }
      }
    }
    return Promise.all(tasks);
  }

  /** Explicitly retries a single failed layer. */
  retryLayer(layerId: RegionalVectorLayerId): Promise<RegionalLayerLoadOutcome> {
    return this.loadLayer(layerId, { allowRetry: true });
  }

  /** Explicitly retries all layers currently in `'error'` state. */
  retryFailedLayers(): Promise<RegionalLayerLoadOutcome[]> {
    if (this.disposed) return Promise.resolve([]);
    const failedIds = REGIONAL_VECTOR_LAYER_IDS.filter(
      (id) => this.entries[id].status === 'error'
    );
    return Promise.all(failedIds.map((id) => this.loadLayer(id, { allowRetry: true })));
  }
}
