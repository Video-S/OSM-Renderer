import {
  REGIONAL_VECTOR_LAYER_IDS,
  REGIONAL_VECTOR_LAYER_SPEC_BY_ID,
  decodeRegionalLayerPayload,
  formatRegionalChunkKey,
  utmBoundsToRegionalChunkRange,
  type EncodedRegionalVectorLayerPayload,
  type RegionalVectorFeature,
  type RegionalVectorLayerId,
  type RegionalVectorLayerManifestEntry,
  type RegionalVectorMapManifest,
} from './RegionalVectorMapContract';
import type { UtmBox2D } from '../tiling/TileGrid';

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

export interface RegionalLayerChunkStats {
  totalAvailableChunks: number;
  loadedChunkCount: number;
  loadingChunkCount: number;
  failedChunkCount: number;
  evictedChunkCount: number;
  activeFeatureCount: number;
  activeCompressedBytes: number;
  maxLoadedChunksBudget: number;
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
}

export interface RegionalLayerLifecycleHooks<TConverted> {
  manifest: RegionalVectorMapManifest;
  /** Maximum number of spatial chunks retained simultaneously per chunked layer (LRU eviction). Default: 16. */
  maxLoadedChunksPerLayer?: number;
  /** Fetches an encoded RVMAP1 monolithic layer or spatial chunk payload using the session AbortSignal. */
  fetchLayerPayload: (
    url: string,
    layerId: RegionalVectorLayerId,
    signal: AbortSignal
  ) => Promise<EncodedRegionalVectorLayerPayload>;
  /** Converts decoded RVMAP1 features into renderer-specific features (e.g. OpenLayers Features). */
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
  /** Optional notification callback whenever per-layer lifecycle state changes. Only invoked while active. */
  onStateChange?: (snapshot: RegionalLayerLifecycleSnapshot) => void;
}

interface ChunkMetaRecord {
  cx: number;
  cy: number;
  key: string;
  featureCount: number;
  compressedBytes: number;
}

interface LoadedChunkRecord {
  key: string;
  cx: number;
  cy: number;
  featureCount: number;
  vertexCount: number;
  compressedBytes: number;
  lastUsedSeq: number;
  timing: RegionalLayerTimingBreakdown;
}

interface FailedChunkRecord {
  key: string;
  cx: number;
  cy: number;
  error: string;
  attempts: number;
}

interface ChunkLayerRuntimeState {
  layerId: RegionalVectorLayerId;
  chunkSizeMeters: number;
  chunkUrlTemplate: string;
  availableByKey: Map<string, ChunkMetaRecord>;
  loadedByKey: Map<string, LoadedChunkRecord>;
  failedByKey: Map<string, FailedChunkRecord>;
  inflightByKey: Map<string, Promise<RegionalLayerLoadOutcome>>;
  evictedCount: number;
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
 * - Calling `dispose()` aborts all in-flight fetches and prevents any late-resolving response from
 *   mutating sources, diagnostics, or React state (preventing stale writes during TKT-044 switching).
 * - Monolithic layers load once on demand when resolution enters `<= maxResolutionMetersPerPx`.
 * - Chunked close-zoom layers (`buildings_detail`) stream ONLY spatial chunks intersecting the
 *   active viewport extent, with bounded LRU eviction keeping memory & RBush size strictly bounded.
 * - Asynchronous failures are captured explicitly per layer/chunk without unhandled rejections
 *   or 60 Hz retry storms, and can be recovered via `retryLayer()` / `retryFailedLayers()`.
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
  private disposed = false;

  constructor(private readonly hooks: RegionalLayerLifecycleHooks<TConverted>) {
    this.sessionId = nextSessionId++;
    this.abortController = new AbortController();
    this.maxLoadedChunksPerLayer = Math.max(4, hooks.maxLoadedChunksPerLayer ?? 16);
    this.entries = {} as Record<RegionalVectorLayerId, RegionalLayerLifecycleEntry>;

    for (const id of REGIONAL_VECTOR_LAYER_IDS) {
      const spec = REGIONAL_VECTOR_LAYER_SPEC_BY_ID[id];
      const manifestEntry = hooks.manifest.layers.find((l) => l.layerId === id);

      if (spec.deliveryMode === 'chunked' && spec.chunkSizeMeters !== null) {
        const availableByKey = new Map<string, ChunkMetaRecord>();
        for (const tuple of manifestEntry?.availableChunks ?? []) {
          const [cx, cy, featureCount, compressedBytes] = tuple;
          const key = formatRegionalChunkKey(cx, cy);
          availableByKey.set(key, { cx, cy, key, featureCount, compressedBytes });
        }
        const chunkState: ChunkLayerRuntimeState = {
          layerId: id,
          chunkSizeMeters: manifestEntry?.chunkSizeMeters ?? spec.chunkSizeMeters,
          chunkUrlTemplate:
            manifestEntry?.chunkUrlTemplate ?? `/api/regional-map/layers/${id}/chunks/{cx}/{cy}`,
          availableByKey,
          loadedByKey: new Map(),
          failedByKey: new Map(),
          inflightByKey: new Map(),
          evictedCount: 0,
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

  private syncChunkEntry(layerId: RegionalVectorLayerId): void {
    const ch = this.chunkLayers.get(layerId);
    if (!ch) return;
    const entry = this.entries[layerId];
    let activeFeatures = 0;
    let activeCompressed = 0;
    let totalFetchMs = 0;
    let totalDecodeMs = 0;
    let totalConvertMs = 0;
    let totalCommitMs = 0;
    let totalWallMs = 0;
    let totalVerts = 0;

    for (const rec of ch.loadedByKey.values()) {
      activeFeatures += rec.featureCount;
      activeCompressed += rec.compressedBytes;
      totalVerts += rec.vertexCount;
      totalFetchMs += rec.timing.fetchMs;
      totalDecodeMs += rec.timing.decodeMs;
      totalConvertMs += rec.timing.convertMs;
      totalCommitMs += rec.timing.commitMs;
      totalWallMs += rec.timing.totalMs;
    }

    entry.chunkStats = {
      totalAvailableChunks: ch.availableByKey.size,
      loadedChunkCount: ch.loadedByKey.size,
      loadingChunkCount: ch.inflightByKey.size,
      failedChunkCount: ch.failedByKey.size,
      evictedChunkCount: ch.evictedCount,
      activeFeatureCount: activeFeatures,
      activeCompressedBytes: activeCompressed,
      maxLoadedChunksBudget: this.maxLoadedChunksPerLayer,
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

    if (ch.inflightByKey.size > 0) {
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
      ch.inflightByKey.clear();
    }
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
    let loadedChunkCount = 0;
    let evictedChunkCount = 0;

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
    };
  }

  hasInflightLoads(): boolean {
    if (this.inflightMonolithic.size > 0) return true;
    for (const ch of this.chunkLayers.values()) {
      if (ch.inflightByKey.size > 0) return true;
    }
    return false;
  }

  async waitForInflight(): Promise<void> {
    while (!this.disposed && this.hasInflightLoads()) {
      const pending: Promise<unknown>[] = Array.from(this.inflightMonolithic.values());
      for (const ch of this.chunkLayers.values()) {
        for (const p of ch.inflightByKey.values()) pending.push(p);
      }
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
        this.inflightMonolithic.delete(layerId);
      }
    })();

    this.inflightMonolithic.set(layerId, task);
    return task;
  }

  private loadChunk(
    ch: ChunkLayerRuntimeState,
    meta: ChunkMetaRecord,
    protectedKeys: ReadonlySet<string>,
    options?: { allowRetry?: boolean }
  ): Promise<RegionalLayerLoadOutcome> {
    if (this.disposed) {
      return Promise.resolve({ layerId: ch.layerId, chunkKey: meta.key, status: 'aborted' });
    }
    const loaded = ch.loadedByKey.get(meta.key);
    if (loaded) {
      loaded.lastUsedSeq = ++ch.accessSeq;
      return Promise.resolve({ layerId: ch.layerId, chunkKey: meta.key, status: 'loaded' });
    }
    const inflight = ch.inflightByKey.get(meta.key);
    if (inflight) {
      return inflight;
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

    const url = ch.chunkUrlTemplate
      .replace('{cx}', String(meta.cx))
      .replace('{cy}', String(meta.cy));
    const prevAttempts = failed?.attempts ?? 0;
    ch.failedByKey.delete(meta.key);
    this.entries[ch.layerId].attempts += 1;
    this.syncChunkEntry(ch.layerId);
    this.emitChange();

    const task: Promise<RegionalLayerLoadOutcome> = (async () => {
      const tStart = performance.now();
      try {
        const encoded = await this.hooks.fetchLayerPayload(
          url,
          ch.layerId,
          this.abortController.signal
        );
        if (this.disposed || this.abortController.signal.aborted) {
          return { layerId: ch.layerId, chunkKey: meta.key, status: 'aborted' as const };
        }
        const tAfterFetch = performance.now();

        const decoded = decodeRegionalLayerPayload(encoded);
        if (this.disposed || this.abortController.signal.aborted) {
          return { layerId: ch.layerId, chunkKey: meta.key, status: 'aborted' as const };
        }
        const tAfterDecode = performance.now();

        const converted = this.hooks.convertFeatures(decoded, ch.layerId);
        if (this.disposed || this.abortController.signal.aborted) {
          return { layerId: ch.layerId, chunkKey: meta.key, status: 'aborted' as const };
        }
        const tAfterConvert = performance.now();

        if (this.hooks.commitLayerChunk) {
          this.hooks.commitLayerChunk(ch.layerId, meta.key, converted);
        } else {
          this.hooks.commitLayer(ch.layerId, converted);
        }
        const tAfterCommit = performance.now();

        const vertexCount = countDecodedVertices(decoded);
        ch.loadedByKey.set(meta.key, {
          key: meta.key,
          cx: meta.cx,
          cy: meta.cy,
          featureCount: decoded.length,
          vertexCount,
          compressedBytes: meta.compressedBytes,
          lastUsedSeq: ++ch.accessSeq,
          timing: {
            fetchMs: Number((tAfterFetch - tStart).toFixed(2)),
            decodeMs: Number((tAfterDecode - tAfterFetch).toFixed(2)),
            convertMs: Number((tAfterConvert - tAfterDecode).toFixed(2)),
            commitMs: Number((tAfterCommit - tAfterConvert).toFixed(2)),
            totalMs: Number((tAfterCommit - tStart).toFixed(2)),
            featureCount: decoded.length,
            vertexCount,
            compressedBytes: meta.compressedBytes,
          },
        });

        this.evictChunksOverBudget(ch, protectedKeys);
        this.syncChunkEntry(ch.layerId);
        this.emitChange();
        return { layerId: ch.layerId, chunkKey: meta.key, status: 'loaded' as const };
      } catch (err) {
        if (this.disposed || this.abortController.signal.aborted || isAbortError(err)) {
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
        this.syncChunkEntry(ch.layerId);
        this.emitChange();
        return { layerId: ch.layerId, chunkKey: meta.key, status: 'error' as const, error: message };
      } finally {
        ch.inflightByKey.delete(meta.key);
      }
    })();

    ch.inflightByKey.set(meta.key, task);
    return task;
  }

  private evictChunksOverBudget(
    ch: ChunkLayerRuntimeState,
    protectedKeys: ReadonlySet<string>
  ): void {
    if (ch.loadedByKey.size <= this.maxLoadedChunksPerLayer) return;
    const candidates = Array.from(ch.loadedByKey.values())
      .filter((rec) => !protectedKeys.has(rec.key))
      .sort((a, b) => a.lastUsedSeq - b.lastUsedSeq);

    while (ch.loadedByKey.size > this.maxLoadedChunksPerLayer && candidates.length > 0) {
      const victim = candidates.shift()!;
      ch.loadedByKey.delete(victim.key);
      ch.evictedCount += 1;
      this.hooks.evictLayerChunk?.(ch.layerId, victim.key);
    }
  }

  /**
   * Triggers passive loading for all monolithic layers visible at `resolutionMetersPerPx`,
   * and (when `viewportUtmBounds` is provided) streams spatial chunks intersecting the active
   * viewport for chunked close-zoom layers (`buildings_detail`) with bounded LRU eviction.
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
      if (!activeAtResolution) continue;

      if (spec.deliveryMode === 'chunked') {
        const ch = this.chunkLayers.get(layerId);
        if (!ch || !viewportUtmBounds) continue;
        const range = utmBoundsToRegionalChunkRange(viewportUtmBounds, ch.chunkSizeMeters);
        const visibleKeys = new Set<string>();
        const metasToEnsure: ChunkMetaRecord[] = [];
        for (let cy = range.minCy; cy <= range.maxCy; cy++) {
          for (let cx = range.minCx; cx <= range.maxCx; cx++) {
            const key = formatRegionalChunkKey(cx, cy);
            const meta = ch.availableByKey.get(key);
            if (!meta) continue;
            visibleKeys.add(key);
            metasToEnsure.push(meta);
          }
        }
        // Touch already-loaded visible chunks first so LRU never evicts in-view chunks
        for (const meta of metasToEnsure) {
          const existing = ch.loadedByKey.get(meta.key);
          if (existing) {
            existing.lastUsedSeq = ++ch.accessSeq;
          }
        }
        for (const meta of metasToEnsure) {
          if (!ch.loadedByKey.has(meta.key)) {
            tasks.push(this.loadChunk(ch, meta, visibleKeys, { allowRetry: false }));
          }
        }
        this.evictChunksOverBudget(ch, visibleKeys);
      } else if (
        this.entries[layerId].status === 'idle' ||
        this.entries[layerId].status === 'loading'
      ) {
        tasks.push(this.loadLayer(layerId, { allowRetry: false }));
      }
    }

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
      const protectedKeys = new Set(failedMetas.map((m) => m.key));
      return Promise.all(
        failedMetas.map((m) => this.loadChunk(ch, m, protectedKeys, { allowRetry: true }))
      ).then((outcomes) => {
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
