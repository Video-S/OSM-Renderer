/**
 * Reproducible Regional Vector Map Benchmark Runner (TKT-043)
 *
 * Evaluates the standalone offline Regional Vector Map (`?view=regional-map`) under
 * strict air-gapped network conditions (ALL non-localhost requests aborted and audited;
 * zero exemptions including external fonts):
 * - Package disk size, raw/compressed layer payload sizes, feature/vertex counts, spatial chunks
 * - Manifest & initial overview startup latency (with clean default geography / demo overlays off)
 * - Cold continuous zoom from overview (42 m/px) to local (3 m/px), loading all 4 detail layers
 *   including spatially chunked `buildings_detail`
 * - Genuine Playwright pointer drag (`DragPan` / `ViewHint.INTERACTING`) at regional scale (16 m/px)
 * - Steady-state pan across overview (42), regional (16), district (5), and local (2.5 m/px)
 * - Memory & chunk-lifecycle stress suite (with diagnostic-only Chromium `--expose-gc` +
 *   CDP `HeapProfiler.collectGarbage` to distinguish retained heap from transient allocations):
 *     (a) Repeated navigation across dense urban hubs triggering actual adaptive LRU eviction
 *     (b) Revisiting previously evicted urban chunks (reload latency & residency)
 *     (c) Zooming out past `buildings_detail`'s visibility threshold (grace period & full release)
 *     (d) Rapid navigation while chunk requests are pending (stale cancellation & zero obsolete retention)
 * - Optional `--compare-baseline` mode running `v1.2.0` (`?memoryPolicy=baseline`) vs
 *   `optimized` (default) back-to-back on the exact same `RVMAP1` v1.2.0 pack
 * - Coordinate round-trip accuracy between OpenLayers EPSG:25832 and RegionalProjection / TileGrid
 * - Dynamic synthetic operational overlay update cost (baseline & stressed unit counts)
 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import express from 'express';
import { createServer as createViteServer, type ViteDevServer } from 'vite';
import { computeSampleStatistics } from './stats';
import { resolveChromiumLaunchArgs } from './browserRunner';
import { parseChromiumGpuBackend } from './cliAndServer';
import type { ChromiumGpuBackend } from './types';
import { createRegionalVectorMapHttpHandler } from '../src/server/regionalMap/RegionalVectorMapHttpHandler';
import { writeSyntheticRegionalVectorMapPack } from '../src/server/regionalMap/RegionalVectorMapBuilder';
import { RegionalVectorMapSqliteStore } from '../src/server/regionalMap/RegionalVectorMapSqliteStore';
import { geoToUtm32N } from '../src/world/tiling/RegionalProjection';
import { isPointInOverijssel } from '../src/server/osm/overijsselBoundary';
import type { RegionalMosaicPresetId } from '../src/world/tiling/RegionalMosaicPlan';
import type {
  RegionalColdDetailZoomMetrics,
  RegionalContinuousPanMetrics,
  RegionalMemorySample,
  RegionalVectorMapDiagnostics,
} from '../src/components/regionalMap/RegionalVectorMapView';
import type {
  RegionalLayerChunkStats,
  RegionalLayerTimingBreakdown,
  RegionalMemoryPolicyMode,
} from '../src/world/regionalMap/RegionalLayerLifecycle';

export interface RegionalVectorMapBenchmarkCli {
  packPath: string | null;
  synthetic: boolean;
  allowSyntheticPack: boolean;
  allowCustomSnapshot: boolean;
  preset: RegionalMosaicPresetId;
  memoryPolicy: RegionalMemoryPolicyMode;
  compareBaseline: boolean;
  chunkGraceMsOverride: number | null;
  viewportWidth: number;
  viewportHeight: number;
  panStepsPerScale: number;
  continuousPanDurationMs: number;
  coldZoomDurationMs: number;
  overlaySteps: number;
  stressUnitCount: number;
  gpuBackend: ChromiumGpuBackend;
  outputPath: string;
  markdownPath: string;
}

export interface FrameIntervalSummary {
  sampleCount: number;
  avgMs: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
  framesOver16_7ms: number;
  framesOver33_3ms: number;
}

export interface CanvasRenderCostSummary {
  sampleCount: number;
  avgMs: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
}

export interface HeapMilestoneSample {
  settledMiB: number | null;
  postGcMiB: number | null;
}

export interface RegionalColdDetailZoomResult {
  startResolutionMetersPerPx: number;
  endResolutionMetersPerPx: number;
  totalWallMs: number;
  layersBefore: string[];
  layersAfter: string[];
  layersLoadedDuringRun: string[];
  loadedChunkCount: number;
  evictedChunkCount: number;
  chunkStatsByLayer: Record<string, RegionalLayerChunkStats>;
  failedLayers: Array<{ layerId: string; error: string; attempts: number }>;
  rafFramePacing: FrameIntervalSummary;
  asyncCanvasRenderCost: CanvasRenderCostSummary;
  layerTimings: Record<string, RegionalLayerTimingBreakdown>;
  peakJsHeapUsedMiB: number | null;
}

export interface RegionalPointerDragResult {
  scaleId: 'regional';
  resolutionMetersPerPx: number;
  dragPixelsX: number;
  dragPixelsY: number;
  pointerMoveSteps: number;
  rafFramePacing: FrameIntervalSummary;
  asyncCanvasRenderCost: CanvasRenderCostSummary;
  peakJsHeapUsedMiB: number | null;
}

export interface RegionalScalePanResult {
  scaleId: 'overview' | 'regional' | 'district' | 'local';
  resolutionMetersPerPx: number;
  loadedLayersAfterZoom: string[];
  loadedFeatureCount: number;
  loadedVertexCount: number;
  loadedChunkCount: number;
  evictedChunkCount: number;
  /** Interactive drag rAF frame intervals with OpenLayers `ViewHint.INTERACTING` active. */
  interactiveDragRafPacing: FrameIntervalSummary;
  /** Canvas2D render durations during interactive drag (cached offscreen bitmap blit). */
  interactiveDragCanvasRender: CanvasRenderCostSummary;
  /** Post-interaction settled full Canvas2D re-rasterization latency (ms) after drag ends. */
  settledRerenderMs: number | null;
  /** Uncached programmatic pan rAF frame intervals (forces full 2D re-rasterization every frame). */
  uncachedRerenderRafPacing: FrameIntervalSummary;
  /** Canvas2D render durations during uncached programmatic pan. */
  uncachedRerenderCanvasRender: CanvasRenderCostSummary;
  /** Backward-compatible alias equal to `interactiveDragRafPacing`. */
  continuousPanRafPacing: FrameIntervalSummary;
  /** Backward-compatible alias equal to `interactiveDragCanvasRender`. */
  continuousPanCanvasRender: CanvasRenderCostSummary;
  /** Isolated synchronous Canvas2D renderSync() step cost (CPU draw time, not frame pacing). */
  syncRenderStepCost: CanvasRenderCostSummary;
  peakJsHeapUsedMiB: number | null;
}

export interface RegionalMemoryLifecycleResult {
  policyMode: RegionalMemoryPolicyMode;
  totalAvailableBuildingChunks: number;
  urbanMultiHub: {
    hubsVisited: number;
    hubLabels: string[];
    distinctChunksObserved: number;
    residentChunksAfter: number;
    peakResidentChunks: number;
    residentBuildingFeaturesAfter: number;
    peakResidentBuildingFeatures: number;
    evictedChunkCount: number;
    peakJsHeapUsedMiB: number | null;
    heapAfter: HeapMilestoneSample;
  };
  evictedRevisit: {
    targetHubLabel: string;
    revisitWallMs: number;
    reloadedChunksDelta: number;
    loadedChunksAfterRevisit: number;
    failedLayersAfterRevisit: number;
    heapAfter: HeapMilestoneSample;
  };
  zoomOutRelease: {
    gracePeriodMs: number | null;
    preReleaseLoadedChunks: number;
    preReleaseBuildingFeatures: number;
    preReleaseHeap: HeapMilestoneSample;
    duringGraceLoadedChunks: number | null;
    postReleaseLoadedChunks: number;
    postReleaseBuildingFeatures: number;
    inactiveReleaseCount: number;
    postReleaseHeap: HeapMilestoneSample;
    postGcHeapReclaimedMiB: number | null;
  };
  rapidStaleChurn: {
    jumpsExecuted: number;
    dwellMsPerJump: number;
    staleChunksAbortedDelta: number;
    loadedChunksAfterChurn: number;
    evictedChunksAfterChurn: number;
    failedLayersAfterChurn: number;
    peakJsHeapUsedMiB: number | null;
    heapAfter: HeapMilestoneSample;
  };
}

export interface RegionalBaselineComparisonSummary {
  baselinePolicy: RegionalMemoryPolicyMode;
  optimizedPolicy: RegionalMemoryPolicyMode;
  baseline: {
    pageLoadToReadyMs: number;
    coldZoomWallMs: number;
    regionalDragP95Ms: number;
    localDragP95Ms: number;
    postOverviewPostGcMiB: number | null;
    postColdZoomPostGcMiB: number | null;
    postPanPostGcMiB: number | null;
    postUrbanChurnPostGcMiB: number | null;
    postZoomOutReleasePostGcMiB: number | null;
    peakJsHeapUsedMiB: number | null;
    peakResidentChunks: number;
    peakResidentBuildingFeatures: number;
    evictedChunkCount: number;
    inactiveReleaseCount: number;
    staleChunksAbortedCount: number;
    postZoomOutLoadedChunks: number;
    evictedRevisitWallMs: number;
  };
  optimized: {
    pageLoadToReadyMs: number;
    coldZoomWallMs: number;
    regionalDragP95Ms: number;
    localDragP95Ms: number;
    postOverviewPostGcMiB: number | null;
    postColdZoomPostGcMiB: number | null;
    postPanPostGcMiB: number | null;
    postUrbanChurnPostGcMiB: number | null;
    postZoomOutReleasePostGcMiB: number | null;
    peakJsHeapUsedMiB: number | null;
    peakResidentChunks: number;
    peakResidentBuildingFeatures: number;
    evictedChunkCount: number;
    inactiveReleaseCount: number;
    staleChunksAbortedCount: number;
    postZoomOutLoadedChunks: number;
    evictedRevisitWallMs: number;
  };
  deltas: {
    peakHeapReductionMiB: number | null;
    peakHeapReductionPct: number | null;
    postUrbanChurnPostGcReductionMiB: number | null;
    postZoomOutPostGcReductionMiB: number | null;
  };
}

export interface RegionalCoordinateRoundTripFixtureResult {
  name: string;
  inputLon: number;
  inputLat: number;
  expectedUtmEasting: number;
  expectedUtmNorthing: number;
  roundTripUtmEasting: number;
  roundTripUtmNorthing: number;
  utmErrorMeters: number;
  expectedWithinExtract: boolean;
  destinationTileId: string | null;
  withinRegionGrid: boolean;
  passed: boolean;
}

export interface RegionalVectorMapBenchmarkReport {
  ticket: 'TKT-043';
  generatedAtIso: string;
  environment: {
    platform: string;
    arch: string;
    nodeVersion: string;
    gpuBackend: ChromiumGpuBackend;
    viewport: { width: number; height: number };
    memoryPolicy: RegionalMemoryPolicyMode;
    executionContext: 'synthetic_harness' | 'real_osm_pack';
    offlineAirGappedVerified: boolean;
    externalRequestsAttempted: string[];
    externalMapRequestsAttempted: string[];
    externalFontOrOtherRequestsBlocked: string[];
    pageErrors: string[];
  };
  packageMetrics: {
    packPath: string;
    schemaVersion: string;
    regionId: string;
    snapshotId: string;
    snapshotMode: string;
    sourceSha256: string;
    fileSizeBytes: number;
    fileSizeKiB: number;
    totalFeatures: number;
    totalVertices: number;
    totalRawBytes: number;
    totalCompressedBytes: number;
    compressionRatio: number;
    verifiedChunkCount: number;
    omittedCounts: Record<string, number>;
    layers: Array<{
      layerId: string;
      tier: string;
      deliveryMode: 'monolithic' | 'chunked';
      chunkCount: number;
      featureCount: number;
      vertexCount: number;
      rawBytes: number;
      compressedBytes: number;
    }>;
  };
  startup: {
    pageLoadToReadyMs: number;
    manifestLoadMs: number;
    initialOverviewLoadMs: number;
    overlaysEnabledAtStartup: number;
    overviewLayerTimings: Record<string, RegionalLayerTimingBreakdown>;
    jsHeapUsedMiB: number | null;
    jsHeapPostGcMiB: number | null;
  };
  memory: {
    supported: boolean;
    diagnosticGcSupported: boolean;
    postOverviewLoadMiB: number | null;
    postOverviewPostGcMiB: number | null;
    postColdDetailZoomMiB: number | null;
    postColdDetailZoomPostGcMiB: number | null;
    postContinuousPanMiB: number | null;
    postContinuousPanPostGcMiB: number | null;
    postUrbanMultiHubMiB: number | null;
    postUrbanMultiHubPostGcMiB: number | null;
    postZoomOutReleaseMiB: number | null;
    postZoomOutReleasePostGcMiB: number | null;
    postOverlayStressMiB: number | null;
    postOverlayStressPostGcMiB: number | null;
    peakJsHeapUsedMiB: number | null;
  };
  coldDetailZoom: RegionalColdDetailZoomResult;
  realPointerDragRegional: RegionalPointerDragResult;
  panZoomScales: RegionalScalePanResult[];
  memoryLifecycle: RegionalMemoryLifecycleResult;
  coordinateRoundTrip: {
    maxUtmErrorMeters: number;
    toleranceMeters: number;
    allPassed: boolean;
    fixtures: RegionalCoordinateRoundTripFixtureResult[];
  };
  dynamicOverlays: {
    baselineUnits: {
      unitCount: number;
      steps: number;
      avgStepMs: number;
      maxStepMs: number;
    };
    stressedUnits: {
      unitCount: number;
      steps: number;
      avgStepMs: number;
      maxStepMs: number;
    };
  };
  baselineComparison?: RegionalBaselineComparisonSummary;
  validation: {
    status: 'passed' | 'failed';
    checks: {
      zeroExternalRequests: boolean;
      zeroExternalMapRequests: boolean;
      zeroPageErrors: boolean;
      packIntegrityValid: boolean;
      overlaysDisabledAtStartup: boolean;
      coldDetailLayersTriggered: boolean;
      allDetailTiersLoadedOnZoom: boolean;
      zeroFailedDetailLayers: boolean;
      coordinateRoundTripPassed: boolean;
      evictionExercised: boolean;
      inactiveZoomOutReleased: boolean;
      revisitReloadedCleanly: boolean;
      rapidChurnSettledCleanly: boolean;
    };
    reasons: string[];
  };
}

export function parseRegionalVectorMapBenchmarkCli(
  argv: readonly string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd()
): RegionalVectorMapBenchmarkCli {
  let packPath: string | null =
    env.OVERIJSSEL_REGIONAL_VECTOR_MAP_PATH?.trim() ||
    env.npm_config_pack?.trim() ||
    null;
  let synthetic = packPath === null;
  let allowSyntheticPack = false;
  let allowCustomSnapshot = env.OVERIJSSEL_ALLOW_CUSTOM_SNAPSHOT === '1';
  let preset: RegionalMosaicPresetId = 'twente-full';
  let memoryPolicy: RegionalMemoryPolicyMode = 'optimized';
  let compareBaseline = false;
  let chunkGraceMsOverride: number | null = null;
  let viewportWidth = 1280;
  let viewportHeight = 720;
  let panStepsPerScale = 16;
  let continuousPanDurationMs = 1_100;
  let coldZoomDurationMs = 1_000;
  let overlaySteps = 45;
  let stressUnitCount = 60;
  let gpuBackend: ChromiumGpuBackend = parseChromiumGpuBackend(
    env.BENCH_GPU_BACKEND ?? 'auto'
  );
  let outputPath = path.resolve(
    cwd,
    'benchmarks',
    'results',
    'tkt043-regional-vector-map.json'
  );
  let markdownPath = path.resolve(
    cwd,
    'benchmarks',
    'results',
    'tkt043-regional-vector-map.md'
  );

  const readVal = (idx: number, flag: string): { value: string; nextIdx: number } => {
    const arg = argv[idx];
    if (arg.startsWith(`${flag}=`)) {
      return { value: arg.slice(flag.length + 1).trim(), nextIdx: idx };
    }
    const next = argv[idx + 1];
    if (typeof next === 'string' && !next.startsWith('--')) {
      return { value: next.trim(), nextIdx: idx + 1 };
    }
    return { value: '', nextIdx: idx };
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--pack' || arg.startsWith('--pack=')) {
      const res = readVal(i, '--pack');
      if (res.value) {
        packPath = path.resolve(cwd, res.value);
        synthetic = false;
      }
      i = res.nextIdx;
    } else if (arg === '--synthetic') {
      synthetic = true;
      allowSyntheticPack = true;
      packPath = null;
    } else if (arg === '--allow-synthetic') {
      allowSyntheticPack = true;
    } else if (arg === '--allow-custom-snapshot') {
      allowCustomSnapshot = true;
    } else if (arg === '--preset' || arg.startsWith('--preset=')) {
      const res = readVal(i, '--preset');
      if (res.value === 'twente-pilot' || res.value === 'twente-full') {
        preset = res.value;
      } else if (res.value) {
        throw new Error(
          `Unsupported --preset "${res.value}" (supported: twente-pilot, twente-full).`
        );
      }
      i = res.nextIdx;
    } else if (arg === '--memory-policy' || arg.startsWith('--memory-policy=')) {
      const res = readVal(i, '--memory-policy');
      if (res.value === 'optimized' || res.value === 'baseline') {
        memoryPolicy = res.value;
      } else if (res.value) {
        throw new Error(
          `Unsupported --memory-policy "${res.value}" (supported: optimized, baseline).`
        );
      }
      i = res.nextIdx;
    } else if (arg === '--compare-baseline') {
      compareBaseline = true;
      memoryPolicy = 'optimized';
    } else if (arg === '--chunk-grace-ms' || arg.startsWith('--chunk-grace-ms=')) {
      const res = readVal(i, '--chunk-grace-ms');
      const n = Number(res.value);
      if (Number.isFinite(n) && n >= 0) chunkGraceMsOverride = Math.round(n);
      i = res.nextIdx;
    } else if (arg === '--viewport' || arg.startsWith('--viewport=')) {
      const res = readVal(i, '--viewport');
      const m = /^(\d+)x(\d+)$/i.exec(res.value);
      if (m) {
        viewportWidth = Math.max(640, Number(m[1]));
        viewportHeight = Math.max(480, Number(m[2]));
      }
      i = res.nextIdx;
    } else if (arg === '--pan-steps' || arg.startsWith('--pan-steps=')) {
      const res = readVal(i, '--pan-steps');
      const n = Number(res.value);
      if (Number.isFinite(n) && n >= 4) panStepsPerScale = Math.round(n);
      i = res.nextIdx;
    } else if (arg === '--pan-duration-ms' || arg.startsWith('--pan-duration-ms=')) {
      const res = readVal(i, '--pan-duration-ms');
      const n = Number(res.value);
      if (Number.isFinite(n) && n >= 300) continuousPanDurationMs = Math.round(n);
      i = res.nextIdx;
    } else if (arg === '--stress-units' || arg.startsWith('--stress-units=')) {
      const res = readVal(i, '--stress-units');
      const n = Number(res.value);
      if (Number.isFinite(n) && n >= 10) stressUnitCount = Math.round(n);
      i = res.nextIdx;
    } else if (arg === '--gpu-backend' || arg.startsWith('--gpu-backend=')) {
      const res = readVal(i, '--gpu-backend');
      if (res.value) gpuBackend = parseChromiumGpuBackend(res.value);
      i = res.nextIdx;
    } else if (arg === '--output' || arg.startsWith('--output=')) {
      const res = readVal(i, '--output');
      if (res.value) outputPath = path.resolve(cwd, res.value);
      i = res.nextIdx;
    } else if (arg === '--markdown' || arg.startsWith('--markdown=')) {
      const res = readVal(i, '--markdown');
      if (res.value) markdownPath = path.resolve(cwd, res.value);
      i = res.nextIdx;
    } else if (arg === '--quick') {
      panStepsPerScale = 8;
      continuousPanDurationMs = 550;
      coldZoomDurationMs = 500;
      overlaySteps = 20;
      if (chunkGraceMsOverride === null) chunkGraceMsOverride = 600;
    }
  }

  return {
    packPath,
    synthetic,
    allowSyntheticPack: synthetic || allowSyntheticPack,
    allowCustomSnapshot,
    preset,
    memoryPolicy,
    compareBaseline,
    chunkGraceMsOverride,
    viewportWidth,
    viewportHeight,
    panStepsPerScale,
    continuousPanDurationMs,
    coldZoomDurationMs,
    overlaySteps,
    stressUnitCount,
    gpuBackend,
    outputPath,
    markdownPath,
  };
}

function summarizeFrameIntervals(samples: readonly number[]): FrameIntervalSummary {
  if (samples.length === 0) {
    return {
      sampleCount: 0,
      avgMs: 0,
      p50Ms: 0,
      p95Ms: 0,
      p99Ms: 0,
      maxMs: 0,
      framesOver16_7ms: 0,
      framesOver33_3ms: 0,
    };
  }
  const stats = computeSampleStatistics(samples);
  return {
    sampleCount: samples.length,
    avgMs: Number(stats.mean.toFixed(2)),
    p50Ms: Number(stats.median.toFixed(2)),
    p95Ms: Number(stats.p95.toFixed(2)),
    p99Ms: Number(stats.p99.toFixed(2)),
    maxMs: Number(stats.max.toFixed(2)),
    framesOver16_7ms: samples.filter((ms) => ms > 16.7).length,
    framesOver33_3ms: samples.filter((ms) => ms > 33.3).length,
  };
}

function summarizeCanvasRenderCost(samples: readonly number[]): CanvasRenderCostSummary {
  if (samples.length === 0) {
    return { sampleCount: 0, avgMs: 0, p50Ms: 0, p95Ms: 0, p99Ms: 0, maxMs: 0 };
  }
  const stats = computeSampleStatistics(samples);
  return {
    sampleCount: samples.length,
    avgMs: Number(stats.mean.toFixed(2)),
    p50Ms: Number(stats.median.toFixed(2)),
    p95Ms: Number(stats.p95.toFixed(2)),
    p99Ms: Number(stats.p99.toFixed(2)),
    maxMs: Number(stats.max.toFixed(2)),
  };
}

function fmtMiB(v: number | null | undefined): string {
  return typeof v === 'number' && Number.isFinite(v) ? `${v.toFixed(1)} MiB` : 'n/a';
}

function fmtSignedHeapDelta(
  reductionMiB: number | null | undefined,
  reductionPct?: number | null
): string {
  if (typeof reductionMiB !== 'number' || !Number.isFinite(reductionMiB)) return 'n/a';
  // reductionMiB = baseline - optimized; positive means optimized saved memory (rendered as "-X.X MiB")
  const signedChange = -reductionMiB;
  const sign = signedChange > 0 ? '+' : '';
  const mibPart = `${sign}${signedChange.toFixed(1)} MiB`;
  if (typeof reductionPct === 'number' && Number.isFinite(reductionPct)) {
    const signedPct = -reductionPct;
    const pctSign = signedPct > 0 ? '+' : '';
    return `${mibPart} (${pctSign}${signedPct.toFixed(1)}%)`;
  }
  return mibPart;
}

export function renderRegionalVectorMapMarkdown(
  report: RegionalVectorMapBenchmarkReport
): string {
  const lines: string[] = [];
  lines.push('# TKT-043 Regional Vector Map Benchmark Report');
  lines.push('');
  lines.push(`- **Generated:** ${report.generatedAtIso}`);
  lines.push(
    `- **Context:** \`${report.environment.executionContext}\` · policy \`${report.environment.memoryPolicy}\` (${report.environment.platform} / ${report.environment.arch}, Node ${report.environment.nodeVersion})`
  );
  lines.push(`- **Viewport:** ${report.environment.viewport.width}×${report.environment.viewport.height}`);
  lines.push(`- **Validation:** **${report.validation.status.toUpperCase()}**`);
  lines.push(
    `- **Strict Offline Air-Gapped Check:** ${report.environment.offlineAirGappedVerified ? 'PASSED (0 external requests of any kind, including fonts)' : `FAILED (${report.environment.externalRequestsAttempted.length} external requests attempted)`}`
  );
  lines.push('');
  lines.push('## Package Metrics');
  lines.push('');
  lines.push(
    `- **Schema / Region:** \`RVMAP1 v${report.packageMetrics.schemaVersion}\` · \`${report.packageMetrics.regionId}\` (\`${report.packageMetrics.snapshotId}\`, mode \`${report.packageMetrics.snapshotMode}\`)`
  );
  lines.push(
    `- **SQLite Pack Size:** ${report.packageMetrics.fileSizeKiB.toFixed(1)} KiB (${report.packageMetrics.fileSizeBytes.toLocaleString()} bytes)`
  );
  lines.push(
    `- **Totals:** ${report.packageMetrics.totalFeatures.toLocaleString()} features, ${report.packageMetrics.totalVertices.toLocaleString()} vertices, ${(report.packageMetrics.totalRawBytes / 1024).toFixed(1)} KiB raw → ${(report.packageMetrics.totalCompressedBytes / 1024).toFixed(1)} KiB deflated (${report.packageMetrics.compressionRatio.toFixed(2)}×), ${report.packageMetrics.verifiedChunkCount} verified spatial chunks`
  );
  lines.push('');
  lines.push('| Layer | Tier | Delivery | Features | Vertices | Raw (KiB) | Compressed (KiB) |');
  lines.push('| --- | --- | --- | ---: | ---: | ---: | ---: |');
  for (const l of report.packageMetrics.layers) {
    const deliveryLabel =
      l.deliveryMode === 'chunked' ? `chunked (${l.chunkCount} chunks)` : 'monolithic';
    lines.push(
      `| \`${l.layerId}\` | ${l.tier} | ${deliveryLabel} | ${l.featureCount.toLocaleString()} | ${l.vertexCount.toLocaleString()} | ${(l.rawBytes / 1024).toFixed(1)} | ${(l.compressedBytes / 1024).toFixed(1)} |`
    );
  }
  lines.push('');
  lines.push('## Startup & Memory Milestones (Settled vs. Diagnostic Post-GC Retained Heap)');
  lines.push('');
  lines.push(
    `- **Page Load → Overview Ready:** ${report.startup.pageLoadToReadyMs.toFixed(1)} ms (manifest ${report.startup.manifestLoadMs.toFixed(1)} ms, overview layers ${report.startup.initialOverviewLoadMs.toFixed(1)} ms, demo overlays enabled at startup: ${report.startup.overlaysEnabledAtStartup})`
  );
  if (report.memory.supported) {
    lines.push(
      `- **Peak Observed JS Heap (Transient + Retained):** **${fmtMiB(report.memory.peakJsHeapUsedMiB)}**`
    );
    lines.push('');
    lines.push('| Milestone | Settled JS Heap | Diagnostic Post-GC Retained Heap |');
    lines.push('| --- | ---: | ---: |');
    lines.push(
      `| Post-Overview Load | ${fmtMiB(report.memory.postOverviewLoadMiB)} | ${fmtMiB(report.memory.postOverviewPostGcMiB)} |`
    );
    lines.push(
      `| Post-Cold-Detail-Zoom | ${fmtMiB(report.memory.postColdDetailZoomMiB)} | ${fmtMiB(report.memory.postColdDetailZoomPostGcMiB)} |`
    );
    lines.push(
      `| Post-Continuous-Pan | ${fmtMiB(report.memory.postContinuousPanMiB)} | ${fmtMiB(report.memory.postContinuousPanPostGcMiB)} |`
    );
    lines.push(
      `| Post-Urban-Multi-Hub Churn | ${fmtMiB(report.memory.postUrbanMultiHubMiB)} | ${fmtMiB(report.memory.postUrbanMultiHubPostGcMiB)} |`
    );
    lines.push(
      `| Post-Zoom-Out Inactive Release | ${fmtMiB(report.memory.postZoomOutReleaseMiB)} | ${fmtMiB(report.memory.postZoomOutReleasePostGcMiB)} |`
    );
    lines.push(
      `| Post-Overlay-Stress | ${fmtMiB(report.memory.postOverlayStressMiB)} | ${fmtMiB(report.memory.postOverlayStressPostGcMiB)} |`
    );
  } else {
    lines.push('- **JS Heap Memory:** `performance.memory` not exposed by browser engine.');
  }
  lines.push('');

  if (report.baselineComparison) {
    const cmp = report.baselineComparison;
    lines.push('## Baseline (`v1.2.0`) vs. Optimized Memory Policy Comparison');
    lines.push('');
    lines.push('| Metric | v1.2.0 Baseline | Optimized (Default) | Delta / Notes |');
    lines.push('| --- | ---: | ---: | --- |');
    lines.push(
      `| Peak Observed JS Heap | ${fmtMiB(cmp.baseline.peakJsHeapUsedMiB)} | ${fmtMiB(cmp.optimized.peakJsHeapUsedMiB)} | ${fmtSignedHeapDelta(cmp.deltas.peakHeapReductionMiB, cmp.deltas.peakHeapReductionPct)} |`
    );
    lines.push(
      `| Post-Overview Retained (Post-GC) | ${fmtMiB(cmp.baseline.postOverviewPostGcMiB)} | ${fmtMiB(cmp.optimized.postOverviewPostGcMiB)} | Direct flat OL decode + lean props |`
    );
    lines.push(
      `| Post-Cold-Zoom Retained (Post-GC) | ${fmtMiB(cmp.baseline.postColdZoomPostGcMiB)} | ${fmtMiB(cmp.optimized.postColdZoomPostGcMiB)} | Concurrency cap=2 + lean buildings |`
    );
    lines.push(
      `| Post-Urban-Churn Retained (Post-GC) | ${fmtMiB(cmp.baseline.postUrbanChurnPostGcMiB)} | ${fmtMiB(cmp.optimized.postUrbanChurnPostGcMiB)} | ${fmtSignedHeapDelta(cmp.deltas.postUrbanChurnPostGcReductionMiB)} |`
    );
    lines.push(
      `| Post-Zoom-Out Retained (Post-GC) | ${fmtMiB(cmp.baseline.postZoomOutReleasePostGcMiB)} | ${fmtMiB(cmp.optimized.postZoomOutReleasePostGcMiB)} | ${fmtSignedHeapDelta(cmp.deltas.postZoomOutPostGcReductionMiB)} |`
    );
    lines.push(
      `| Peak Resident Building Chunks | ${cmp.baseline.peakResidentChunks} | ${cmp.optimized.peakResidentChunks} | Adaptive chunk + feature + byte budget |`
    );
    lines.push(
      `| Peak Resident Building Features | ${cmp.baseline.peakResidentBuildingFeatures.toLocaleString()} | ${cmp.optimized.peakResidentBuildingFeatures.toLocaleString()} | Visible viewport strictly protected |`
    );
    lines.push(
      `| Evicted Chunks (LRU) | ${cmp.baseline.evictedChunkCount} | ${cmp.optimized.evictedChunkCount} | Adaptive LRU eviction |`
    );
    lines.push(
      `| Zoom-Out Chunks Remaining / Released | ${cmp.baseline.postZoomOutLoadedChunks} / ${cmp.baseline.inactiveReleaseCount} | ${cmp.optimized.postZoomOutLoadedChunks} / ${cmp.optimized.inactiveReleaseCount} | Released via \`VectorSource.clear(true)\` |`
    );
    lines.push(
      `| Stale Chunks Aborted / Skipped | ${cmp.baseline.staleChunksAbortedCount} | ${cmp.optimized.staleChunksAbortedCount} | Rapid navigation churn |`
    );
    lines.push(
      `| Evicted Hub Revisit Reload Wall | ${cmp.baseline.evictedRevisitWallMs.toFixed(1)} ms | ${cmp.optimized.evictedRevisitWallMs.toFixed(1)} ms | Reload trade-off after eviction |`
    );
    lines.push(
      `| Regional Interactive Drag P95 | ${cmp.baseline.regionalDragP95Ms.toFixed(2)} ms | ${cmp.optimized.regionalDragP95Ms.toFixed(2)} ms | Interactivity preserved |`
    );
    lines.push(
      `| Local Interactive Drag P95 | ${cmp.baseline.localDragP95Ms.toFixed(2)} ms | ${cmp.optimized.localDragP95Ms.toFixed(2)} ms | Interactivity preserved |`
    );
    lines.push('');
  }

  const ml = report.memoryLifecycle;
  lines.push('## Memory & Spatial Chunk Lifecycle Stress Suite');
  lines.push('');
  lines.push(
    `- **1. Urban Multi-Hub Navigation (${ml.urbanMultiHub.hubsVisited} stops across ${ml.totalAvailableBuildingChunks} available building chunks):** Observed ${ml.urbanMultiHub.distinctChunksObserved} distinct chunks; resident after churn = ${ml.urbanMultiHub.residentChunksAfter} chunks (${ml.urbanMultiHub.residentBuildingFeaturesAfter.toLocaleString()} detail buildings); peak resident = ${ml.urbanMultiHub.peakResidentChunks} chunks (${ml.urbanMultiHub.peakResidentBuildingFeatures.toLocaleString()} detail buildings); **evictions = ${ml.urbanMultiHub.evictedChunkCount}**; Settled ${fmtMiB(ml.urbanMultiHub.heapAfter.settledMiB)} / Post-GC ${fmtMiB(ml.urbanMultiHub.heapAfter.postGcMiB)} (Peak ${fmtMiB(ml.urbanMultiHub.peakJsHeapUsedMiB)})`
  );
  lines.push(
    `- **2. Evicted Area Revisit (${ml.evictedRevisit.targetHubLabel}):** Wall reload = **${ml.evictedRevisit.revisitWallMs.toFixed(1)} ms**, reloaded chunks = ${ml.evictedRevisit.reloadedChunksDelta}, resident chunks after = ${ml.evictedRevisit.loadedChunksAfterRevisit}, failed layers = ${ml.evictedRevisit.failedLayersAfterRevisit}; Settled ${fmtMiB(ml.evictedRevisit.heapAfter.settledMiB)} / Post-GC ${fmtMiB(ml.evictedRevisit.heapAfter.postGcMiB)}`
  );
  lines.push(
    `- **3. Zoom-Out Inactive Release (3 → 24 m/px, grace ${ml.zoomOutRelease.gracePeriodMs !== null ? `${ml.zoomOutRelease.gracePeriodMs} ms` : 'disabled'}):** Pre-release = ${ml.zoomOutRelease.preReleaseLoadedChunks} chunks (${ml.zoomOutRelease.preReleaseBuildingFeatures.toLocaleString()} detail buildings, Post-GC ${fmtMiB(ml.zoomOutRelease.preReleaseHeap.postGcMiB)}) → During grace = ${ml.zoomOutRelease.duringGraceLoadedChunks ?? 'n/a'} chunks → Post-release = **${ml.zoomOutRelease.postReleaseLoadedChunks} chunks** (${ml.zoomOutRelease.inactiveReleaseCount} released, Post-GC ${fmtMiB(ml.zoomOutRelease.postReleaseHeap.postGcMiB)}, reclaimed **${fmtMiB(ml.zoomOutRelease.postGcHeapReclaimedMiB)}**)`
  );
  lines.push(
    `- **4. Rapid Navigation Stale-Request Churn (${ml.rapidStaleChurn.jumpsExecuted} rapid jumps @ ${ml.rapidStaleChurn.dwellMsPerJump} ms dwell):** Stale chunks aborted/skipped = **${ml.rapidStaleChurn.staleChunksAbortedDelta}**, settled resident chunks = ${ml.rapidStaleChurn.loadedChunksAfterChurn}, total evictions = ${ml.rapidStaleChurn.evictedChunksAfterChurn}, failed layers = ${ml.rapidStaleChurn.failedLayersAfterChurn}; Settled ${fmtMiB(ml.rapidStaleChurn.heapAfter.settledMiB)} / Post-GC ${fmtMiB(ml.rapidStaleChurn.heapAfter.postGcMiB)} (Peak ${fmtMiB(ml.rapidStaleChurn.peakJsHeapUsedMiB)})`
  );
  lines.push('');

  lines.push('## Cold Zoom-In & First-Time Detail Layer / Chunk Loading');
  lines.push('');
  const cz = report.coldDetailZoom;
  lines.push(
    `- **Transition:** ${cz.startResolutionMetersPerPx} → ${cz.endResolutionMetersPerPx} m/px over ${cz.totalWallMs.toFixed(1)} ms wall (${cz.rafFramePacing.sampleCount} rAF frames)`
  );
  lines.push(
    `- **Actual rAF Frame Pacing:** Avg ${cz.rafFramePacing.avgMs.toFixed(2)} ms · P50 ${cz.rafFramePacing.p50Ms.toFixed(2)} ms · P95 ${cz.rafFramePacing.p95Ms.toFixed(2)} ms · Max ${cz.rafFramePacing.maxMs.toFixed(2)} ms (frames > 16.7 ms: ${cz.rafFramePacing.framesOver16_7ms}, > 33.3 ms: ${cz.rafFramePacing.framesOver33_3ms})`
  );
  lines.push(
    `- **Async Canvas2D Render Duration:** Avg ${cz.asyncCanvasRenderCost.avgMs.toFixed(2)} ms · P95 ${cz.asyncCanvasRenderCost.p95Ms.toFixed(2)} ms · Max ${cz.asyncCanvasRenderCost.maxMs.toFixed(2)} ms`
  );
  lines.push(
    `- **Detail Layers Loaded Cold During Zoom:** ${cz.layersLoadedDuringRun.length > 0 ? cz.layersLoadedDuringRun.map((l) => `\`${l}\``).join(', ') : 'none'} (${cz.loadedChunkCount} spatial chunks resident, ${cz.evictedChunkCount} evicted)`
  );
  lines.push('');
  lines.push('| Layer | Fetch (ms) | Decode (ms) | OL Convert (ms) | Commit (ms) | Total (ms) | Features |');
  lines.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const [layerId, timing] of Object.entries(cz.layerTimings)) {
    lines.push(
      `| \`${layerId}\` | ${timing.fetchMs.toFixed(2)} | ${timing.decodeMs.toFixed(2)} | ${timing.convertMs.toFixed(2)} | ${timing.commitMs.toFixed(2)} | ${timing.totalMs.toFixed(2)} | ${timing.featureCount.toLocaleString()} |`
    );
  }
  lines.push('');
  lines.push('## Real Pointer Drag (`DragPan` Input at Regional Scale 16 m/px)');
  lines.push('');
  const pd = report.realPointerDragRegional;
  lines.push(
    `- **Mouse Drag:** (${pd.dragPixelsX} px, ${pd.dragPixelsY} px) in ${pd.pointerMoveSteps} pointer steps → **rAF Avg ${pd.rafFramePacing.avgMs.toFixed(2)} ms · P95 ${pd.rafFramePacing.p95Ms.toFixed(2)} ms · Max ${pd.rafFramePacing.maxMs.toFixed(2)} ms** (${pd.rafFramePacing.sampleCount} frames, >16.7 ms: ${pd.rafFramePacing.framesOver16_7ms}, >33.3 ms: ${pd.rafFramePacing.framesOver33_3ms}); Async Canvas2D P95 ${pd.asyncCanvasRenderCost.p95Ms.toFixed(2)} ms`
  );
  lines.push('');
  lines.push('## Interactive Drag Pan (`ViewHint.INTERACTING`) + Settled Re-Rasterization');
  lines.push('');
  lines.push('| Scale | Res (m/px) | Layers | Chunks | Features | rAF Frames | rAF Avg (ms) | rAF P95 (ms) | >16.7 ms | >33.3 ms | Drag Canvas2D P95 (ms) | Settled Re-Render (ms) |');
  lines.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const s of report.panZoomScales) {
    lines.push(
      `| ${s.scaleId} | ${s.resolutionMetersPerPx} | ${s.loadedLayersAfterZoom.length} | ${s.loadedChunkCount} | ${s.loadedFeatureCount.toLocaleString()} | ${s.interactiveDragRafPacing.sampleCount} | ${s.interactiveDragRafPacing.avgMs.toFixed(2)} | ${s.interactiveDragRafPacing.p95Ms.toFixed(2)} | ${s.interactiveDragRafPacing.framesOver16_7ms} | ${s.interactiveDragRafPacing.framesOver33_3ms} | ${s.interactiveDragCanvasRender.p95Ms.toFixed(2)} | ${s.settledRerenderMs !== null ? s.settledRerenderMs.toFixed(2) : 'n/a'} |`
    );
  }
  lines.push('');
  lines.push('## Uncached Per-Frame Full Re-Rasterization (Programmatic Pan without Interaction Hint)');
  lines.push('');
  lines.push('| Scale | Res (m/px) | rAF Frames | rAF Avg (ms) | rAF P95 (ms) | rAF Max (ms) | >16.7 ms | >33.3 ms | Async Canvas2D P95 (ms) |');
  lines.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const s of report.panZoomScales) {
    lines.push(
      `| ${s.scaleId} | ${s.resolutionMetersPerPx} | ${s.uncachedRerenderRafPacing.sampleCount} | ${s.uncachedRerenderRafPacing.avgMs.toFixed(2)} | ${s.uncachedRerenderRafPacing.p95Ms.toFixed(2)} | ${s.uncachedRerenderRafPacing.maxMs.toFixed(2)} | ${s.uncachedRerenderRafPacing.framesOver16_7ms} | ${s.uncachedRerenderRafPacing.framesOver33_3ms} | ${s.uncachedRerenderCanvasRender.p95Ms.toFixed(2)} |`
    );
  }
  lines.push('');
  lines.push('## Synchronous Canvas2D `renderSync()` Cost (Isolated CPU Draw Time)');
  lines.push('');
  lines.push('| Scale | Res (m/px) | Steps | Sync Avg (ms) | Sync P50 (ms) | Sync P95 (ms) | Sync Max (ms) |');
  lines.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const s of report.panZoomScales) {
    lines.push(
      `| ${s.scaleId} | ${s.resolutionMetersPerPx} | ${s.syncRenderStepCost.sampleCount} | ${s.syncRenderStepCost.avgMs.toFixed(2)} | ${s.syncRenderStepCost.p50Ms.toFixed(2)} | ${s.syncRenderStepCost.p95Ms.toFixed(2)} | ${s.syncRenderStepCost.maxMs.toFixed(2)} |`
    );
  }
  lines.push('');
  lines.push('## Dynamic Synthetic Operational Overlays (Explicitly Enabled for Benchmark)');
  lines.push('');
  lines.push('| Profile | Units | Steps | Avg Tick + Render (ms) | Max Tick + Render (ms) |');
  lines.push('| --- | ---: | ---: | ---: | ---: |');
  lines.push(
    `| Baseline Demo | ${report.dynamicOverlays.baselineUnits.unitCount} | ${report.dynamicOverlays.baselineUnits.steps} | ${report.dynamicOverlays.baselineUnits.avgStepMs.toFixed(2)} | ${report.dynamicOverlays.baselineUnits.maxStepMs.toFixed(2)} |`
  );
  lines.push(
    `| Stressed Demo | ${report.dynamicOverlays.stressedUnits.unitCount} | ${report.dynamicOverlays.stressedUnits.steps} | ${report.dynamicOverlays.stressedUnits.avgStepMs.toFixed(2)} | ${report.dynamicOverlays.stressedUnits.maxStepMs.toFixed(2)} |`
  );
  lines.push('');
  lines.push('## Coordinate Round-Trip Interoperability (`EPSG:25832`)');
  lines.push('');
  lines.push(
    `- **Max UTM Error:** ${report.coordinateRoundTrip.maxUtmErrorMeters.toFixed(4)} m (tolerance <= ${report.coordinateRoundTrip.toleranceMeters} m)`
  );
  lines.push('');
  lines.push('| Fixture | Expected UTM (E, N) | Error (m) | Tile ID | In Grid | In Overijssel | Status |');
  lines.push('| --- | --- | ---: | --- | --- | --- | --- |');
  for (const f of report.coordinateRoundTrip.fixtures) {
    lines.push(
      `| ${f.name} | ${f.expectedUtmEasting.toFixed(1)}, ${f.expectedUtmNorthing.toFixed(1)} | ${f.utmErrorMeters.toFixed(4)} | \`${f.destinationTileId ?? 'n/a'}\` | ${f.withinRegionGrid ? 'yes' : 'no'} | ${f.expectedWithinExtract ? 'yes' : 'no'} | ${f.passed ? 'PASS' : 'FAIL'} |`
    );
  }
  lines.push('');
  return lines.join('\n');
}

function summarizeReportForComparison(
  report: RegionalVectorMapBenchmarkReport
): RegionalBaselineComparisonSummary['optimized'] {
  const reg = report.panZoomScales.find((s) => s.scaleId === 'regional');
  const loc = report.panZoomScales.find((s) => s.scaleId === 'local');
  return {
    pageLoadToReadyMs: report.startup.pageLoadToReadyMs,
    coldZoomWallMs: report.coldDetailZoom.totalWallMs,
    regionalDragP95Ms: reg?.interactiveDragRafPacing.p95Ms ?? 0,
    localDragP95Ms: loc?.interactiveDragRafPacing.p95Ms ?? 0,
    postOverviewPostGcMiB: report.memory.postOverviewPostGcMiB,
    postColdZoomPostGcMiB: report.memory.postColdDetailZoomPostGcMiB,
    postPanPostGcMiB: report.memory.postContinuousPanPostGcMiB,
    postUrbanChurnPostGcMiB: report.memory.postUrbanMultiHubPostGcMiB,
    postZoomOutReleasePostGcMiB: report.memory.postZoomOutReleasePostGcMiB,
    peakJsHeapUsedMiB: report.memory.peakJsHeapUsedMiB,
    peakResidentChunks: report.memoryLifecycle.urbanMultiHub.peakResidentChunks,
    peakResidentBuildingFeatures: report.memoryLifecycle.urbanMultiHub.peakResidentBuildingFeatures,
    evictedChunkCount: report.memoryLifecycle.rapidStaleChurn.evictedChunksAfterChurn,
    inactiveReleaseCount: report.memoryLifecycle.zoomOutRelease.inactiveReleaseCount,
    staleChunksAbortedCount: report.memoryLifecycle.rapidStaleChurn.staleChunksAbortedDelta,
    postZoomOutLoadedChunks: report.memoryLifecycle.zoomOutRelease.postReleaseLoadedChunks,
    evictedRevisitWallMs: report.memoryLifecycle.evictedRevisit.revisitWallMs,
  };
}

async function runSinglePolicyPass(params: {
  cli: RegionalVectorMapBenchmarkCli;
  activePackPath: string;
  policyMode: RegionalMemoryPolicyMode;
  writeFiles: boolean;
}): Promise<RegionalVectorMapBenchmarkReport> {
  const { cli, activePackPath, policyMode } = params;
  const { chromium } = await import('playwright');

  const verifyStore = new RegionalVectorMapSqliteStore(activePackPath, {
    allowSynthetic: cli.allowSyntheticPack,
    allowCustomSnapshot: cli.allowCustomSnapshot,
  });
  const packIntegrity = verifyStore.verifyAllLayersIntegrity();
  const packMeta = verifyStore.getMetadata();
  const packLayers = verifyStore.listManifestLayers('/api/regional-map');
  const packFileSizeBytes = verifyStore.getFileSizeBytes();
  verifyStore.close();

  const app = express();
  const regionalController = createRegionalVectorMapHttpHandler({
    packPath: activePackPath,
    allowSyntheticFallback: false,
    allowSyntheticPack: packMeta.snapshotMode === 'synthetic',
    allowCustomSnapshot: packMeta.snapshotMode === 'custom',
  });
  app.get('/api/regional-map/manifest', regionalController.manifestHandler);
  app.get('/api/regional-map/layers/:layerId', regionalController.layerHandler);
  app.get('/api/regional-map/layers/:layerId/chunks/:cx/:cy', regionalController.chunkHandler);

  const vite: ViteDevServer = await createViteServer({
    server: { middlewareMode: true, hmr: false, ws: false },
    appType: 'spa',
    logLevel: 'error',
  });
  app.use(vite.middlewares);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 3000;
  const baseUrl = `http://127.0.0.1:${port}`;

  const externalRequestsAttempted: string[] = [];
  const externalMapRequestsAttempted: string[] = [];
  const externalFontOrOtherRequestsBlocked: string[] = [];
  const pageErrors: string[] = [];

  let browser: Awaited<ReturnType<typeof chromium.launch>> | null = null;
  try {
    // Diagnostic-only `--js-flags=--expose-gc` enables post-GC retained heap measurement in the
    // benchmark runner without ever invoking forced GC in application runtime code.
    const launchArgs = [
      ...resolveChromiumLaunchArgs({ gpuBackend: cli.gpuBackend }),
      '--js-flags=--expose-gc',
    ];
    let executablePath: string | undefined =
      process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH?.trim() || undefined;
    if (!executablePath) {
      const defaultPath = chromium.executablePath();
      if (!fs.existsSync(defaultPath)) {
        const fallbackCandidates = [
          '/ms-playwright/chrome-headless-shell-linux64/chrome-headless-shell',
        ];
        for (const cand of fallbackCandidates) {
          if (fs.existsSync(cand)) {
            executablePath = cand;
            break;
          }
        }
      }
    }
    browser = await chromium.launch({
      headless: true,
      ...(executablePath ? { executablePath } : {}),
      args: launchArgs,
    });
    const context = await browser.newContext({
      viewport: { width: cli.viewportWidth, height: cli.viewportHeight },
    });
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);

    page.on('pageerror', (err) => {
      pageErrors.push(err.message || String(err));
    });

    // Strict air-gapped offline enforcement: abort ALL non-localhost requests (zero exemptions)
    await page.route('**/*', (route) => {
      const url = route.request().url();
      if (
        url.startsWith(baseUrl) ||
        url.startsWith('data:') ||
        url.startsWith('blob:')
      ) {
        return route.continue();
      }
      externalRequestsAttempted.push(url);
      if (url.includes('fonts.googleapis.com') || url.includes('fonts.gstatic.com')) {
        externalFontOrOtherRequestsBlocked.push(url);
      } else {
        externalMapRequestsAttempted.push(url);
      }
      return route.abort('internetdisconnected');
    });

    const queryParams = new URLSearchParams({ view: 'regional-map' });
    if (policyMode === 'baseline') {
      queryParams.set('memoryPolicy', 'baseline');
    } else if (cli.chunkGraceMsOverride !== null) {
      queryParams.set('chunkGraceMs', String(cli.chunkGraceMsOverride));
    }
    const targetUrl = `${baseUrl}/?${queryParams.toString()}`;

    const tNav0 = performance.now();
    await page.goto(targetUrl, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => Boolean((window as any).__REGIONAL_VECTOR_MAP_HARNESS__), {
      timeout: 20_000,
    });
    const readyDiag = (await page.evaluate(async () => {
      return await (window as any).__REGIONAL_VECTOR_MAP_HARNESS__.waitUntilReady(15000);
    })) as RegionalVectorMapDiagnostics;
    const pageLoadToReadyMs = Number((performance.now() - tNav0).toFixed(2));

    let peakJsHeapUsedMiB: number | null = null;
    let memoryApiSupported = false;
    let diagnosticGcSupported = false;
    const recordMemory = (val: number | null, supported: boolean) => {
      if (supported) memoryApiSupported = true;
      if (val !== null) {
        peakJsHeapUsedMiB = peakJsHeapUsedMiB === null ? val : Math.max(peakJsHeapUsedMiB, val);
      }
    };
    const readPageMemory = async (): Promise<RegionalMemorySample> => {
      const m = (await page.evaluate(() =>
        (window as any).__REGIONAL_VECTOR_MAP_HARNESS__.getMemorySample()
      )) as RegionalMemorySample;
      recordMemory(m.usedJsHeapMiB, m.supported);
      return m;
    };
    const measureSettledAndPostGc = async (): Promise<HeapMilestoneSample> => {
      const settled = await readPageMemory();
      let gcRan = false;
      try {
        await cdp.send('HeapProfiler.collectGarbage');
        gcRan = true;
      } catch {
        // fallback below
      }
      const jsGcRan = (await page.evaluate(() => {
        if (typeof (window as any).gc === 'function') {
          (window as any).gc();
          return true;
        }
        return false;
      })) as boolean;
      if (gcRan || jsGcRan) {
        diagnosticGcSupported = true;
        await page.waitForTimeout(30);
      }
      const postGc = await readPageMemory();
      return {
        settledMiB: settled.usedJsHeapMiB,
        postGcMiB: diagnosticGcSupported ? postGc.usedJsHeapMiB : null,
      };
    };

    const heapPostOverview = await measureSettledAndPostGc();
    const overviewLayerTimings = { ...(readyDiag.layerTimings ?? {}) };

    // Focus on Hengelo urban center when inside pack bounds so local detail chunks are densely populated
    const [hengeloE, hengeloN] = geoToUtm32N(6.7935, 52.2625);
    const hengeloInBounds =
      hengeloE >= packMeta.utmBounds.minEasting &&
      hengeloE <= packMeta.utmBounds.maxEasting &&
      hengeloN >= packMeta.utmBounds.minNorthing &&
      hengeloN <= packMeta.utmBounds.maxNorthing;
    const focusE = hengeloInBounds
      ? hengeloE
      : (packMeta.utmBounds.minEasting + packMeta.utmBounds.maxEasting) * 0.5;
    const focusN = hengeloInBounds
      ? hengeloN
      : (packMeta.utmBounds.minNorthing + packMeta.utmBounds.maxNorthing) * 0.5;

    // 1. Cold continuous rAF zoom from overview (42 m/px) to local (3 m/px)
    const coldZoomRaw = (await page.evaluate(
      async ({ cx, cy, durationMs }) =>
        await (window as any).__REGIONAL_VECTOR_MAP_HARNESS__.runContinuousZoomToDetail({
          centerUtm: [cx, cy],
          startResolutionMetersPerPx: 42,
          endResolutionMetersPerPx: 3,
          durationMs,
        }),
      { cx: focusE, cy: focusN, durationMs: cli.coldZoomDurationMs }
    )) as RegionalColdDetailZoomMetrics;
    recordMemory(coldZoomRaw.peakJsHeapUsedMiB, coldZoomRaw.memoryApiSupported);
    const heapPostColdZoom = await measureSettledAndPostGc();

    const coldDetailZoom: RegionalColdDetailZoomResult = {
      startResolutionMetersPerPx: coldZoomRaw.startResolutionMetersPerPx,
      endResolutionMetersPerPx: coldZoomRaw.endResolutionMetersPerPx,
      totalWallMs: coldZoomRaw.totalWallMs,
      layersBefore: coldZoomRaw.layersBefore,
      layersAfter: coldZoomRaw.layersAfter,
      layersLoadedDuringRun: coldZoomRaw.layersLoadedDuringRun,
      loadedChunkCount: coldZoomRaw.loadedChunkCount,
      evictedChunkCount: coldZoomRaw.evictedChunkCount,
      chunkStatsByLayer: coldZoomRaw.chunkStatsByLayer as Record<string, RegionalLayerChunkStats>,
      failedLayers: coldZoomRaw.failedLayers,
      rafFramePacing: summarizeFrameIntervals(coldZoomRaw.frameIntervalsMs),
      asyncCanvasRenderCost: summarizeCanvasRenderCost(coldZoomRaw.canvasRenderSamplesMs),
      layerTimings: coldZoomRaw.layerTimings as Record<string, RegionalLayerTimingBreakdown>,
      peakJsHeapUsedMiB: coldZoomRaw.peakJsHeapUsedMiB,
    };

    // 2. Real Playwright pointer drag at regional scale (16 m/px)
    await page.evaluate(
      async ({ cx, cy }) => {
        await (window as any).__REGIONAL_VECTOR_MAP_HARNESS__.setView([cx, cy], 16, {
          waitForDetailLayers: true,
        });
      },
      { cx: focusE, cy: focusN }
    );
    await page.waitForTimeout(80);
    const dragStartX = Math.round(cli.viewportWidth * 0.55);
    const dragStartY = Math.round(cli.viewportHeight * 0.52);
    const dragPixelsX = -220;
    const dragPixelsY = 120;
    const pointerMoveSteps = 28;

    await page.evaluate(() => {
      (window as any).__REGIONAL_VECTOR_MAP_HARNESS__.startPassiveRenderCapture();
    });
    await page.mouse.move(dragStartX, dragStartY);
    await page.mouse.down();
    await page.mouse.move(dragStartX + dragPixelsX, dragStartY + dragPixelsY, {
      steps: pointerMoveSteps,
    });
    await page.mouse.up();
    await page.waitForTimeout(180);
    const pointerDragRaw = (await page.evaluate(() =>
      (window as any).__REGIONAL_VECTOR_MAP_HARNESS__.stopPassiveRenderCapture()
    )) as {
      frameIntervalsMs: number[];
      canvasRenderSamplesMs: number[];
      peakJsHeapUsedMiB: number | null;
      memoryApiSupported: boolean;
    };
    recordMemory(pointerDragRaw.peakJsHeapUsedMiB, pointerDragRaw.memoryApiSupported);

    const realPointerDragRegional: RegionalPointerDragResult = {
      scaleId: 'regional',
      resolutionMetersPerPx: 16,
      dragPixelsX,
      dragPixelsY,
      pointerMoveSteps,
      rafFramePacing: summarizeFrameIntervals(pointerDragRaw.frameIntervalsMs),
      asyncCanvasRenderCost: summarizeCanvasRenderCost(pointerDragRaw.canvasRenderSamplesMs),
      peakJsHeapUsedMiB: pointerDragRaw.peakJsHeapUsedMiB,
    };

    // 3. Steady-state per-scale pan across overview (42), regional (16), district (5), and local (2.5 m/px)
    const scaleDefs: Array<{
      scaleId: 'overview' | 'regional' | 'district' | 'local';
      resolutionMetersPerPx: number;
      stepMeters: number;
      orbitRadiusMeters: number;
    }> = [
      { scaleId: 'overview', resolutionMetersPerPx: 42, stepMeters: 1_800, orbitRadiusMeters: 3_200 },
      { scaleId: 'regional', resolutionMetersPerPx: 16, stepMeters: 750, orbitRadiusMeters: 1_400 },
      { scaleId: 'district', resolutionMetersPerPx: 5, stepMeters: 280, orbitRadiusMeters: 550 },
      { scaleId: 'local', resolutionMetersPerPx: 2.5, stepMeters: 140, orbitRadiusMeters: 320 },
    ];

    const panZoomScales: RegionalScalePanResult[] = [];
    for (const s of scaleDefs) {
      const interactiveRaw = (await page.evaluate(
        async ({ cx, cy, res, durationMs, radiusMeters }) =>
          await (window as any).__REGIONAL_VECTOR_MAP_HARNESS__.runContinuousPan({
            centerUtm: [cx, cy],
            resolutionMetersPerPx: res,
            durationMs,
            radiusMeters,
            waitForLayersFirst: true,
            mode: 'interactive_drag',
          }),
        {
          cx: focusE,
          cy: focusN,
          res: s.resolutionMetersPerPx,
          durationMs: cli.continuousPanDurationMs,
          radiusMeters: s.orbitRadiusMeters,
        }
      )) as RegionalContinuousPanMetrics;
      recordMemory(interactiveRaw.peakJsHeapUsedMiB, interactiveRaw.memoryApiSupported);

      const uncachedRaw = (await page.evaluate(
        async ({ cx, cy, res, durationMs, radiusMeters }) =>
          await (window as any).__REGIONAL_VECTOR_MAP_HARNESS__.runContinuousPan({
            centerUtm: [cx, cy],
            resolutionMetersPerPx: res,
            durationMs,
            radiusMeters,
            waitForLayersFirst: true,
            mode: 'uncached_rerender',
          }),
        {
          cx: focusE,
          cy: focusN,
          res: s.resolutionMetersPerPx,
          durationMs: cli.continuousPanDurationMs,
          radiusMeters: s.orbitRadiusMeters,
        }
      )) as RegionalContinuousPanMetrics;
      recordMemory(uncachedRaw.peakJsHeapUsedMiB, uncachedRaw.memoryApiSupported);

      await page.evaluate(
        async ({ cx, cy, res }) => {
          await (window as any).__REGIONAL_VECTOR_MAP_HARNESS__.setView([cx, cy], res);
        },
        { cx: focusE, cy: focusN, res: s.resolutionMetersPerPx }
      );
      const syncSamples: number[] = [];
      for (let i = 0; i < cli.panStepsPerScale; i++) {
        const angle = (i / cli.panStepsPerScale) * Math.PI * 2;
        const dx = Math.cos(angle) * s.stepMeters;
        const dy = Math.sin(angle) * s.stepMeters;
        const ms = (await page.evaluate(
          async ({ dxm, dym }) => {
            return await (window as any).__REGIONAL_VECTOR_MAP_HARNESS__.panStep(dxm, dym);
          },
          { dxm: dx, dym: dy }
        )) as number;
        syncSamples.push(ms);
      }

      const diagAfter = (await page.evaluate(() =>
        (window as any).__REGIONAL_VECTOR_MAP_HARNESS__.getDiagnostics()
      )) as RegionalVectorMapDiagnostics;
      recordMemory(diagAfter.memory.usedJsHeapMiB, diagAfter.memory.supported);

      const interactiveRaf = summarizeFrameIntervals(interactiveRaw.frameIntervalsMs);
      const interactiveCanvas = summarizeCanvasRenderCost(interactiveRaw.canvasRenderSamplesMs);
      const uncachedRaf = summarizeFrameIntervals(uncachedRaw.frameIntervalsMs);
      const uncachedCanvas = summarizeCanvasRenderCost(uncachedRaw.canvasRenderSamplesMs);

      const scalePeakHeap =
        interactiveRaw.peakJsHeapUsedMiB !== null && uncachedRaw.peakJsHeapUsedMiB !== null
          ? Math.max(interactiveRaw.peakJsHeapUsedMiB, uncachedRaw.peakJsHeapUsedMiB)
          : interactiveRaw.peakJsHeapUsedMiB ?? uncachedRaw.peakJsHeapUsedMiB;

      panZoomScales.push({
        scaleId: s.scaleId,
        resolutionMetersPerPx: s.resolutionMetersPerPx,
        loadedLayersAfterZoom: diagAfter.loadedLayers,
        loadedFeatureCount: diagAfter.loadedFeatureCount,
        loadedVertexCount: diagAfter.loadedVertexCount,
        loadedChunkCount: diagAfter.loadedChunkCount,
        evictedChunkCount: diagAfter.evictedChunkCount,
        interactiveDragRafPacing: interactiveRaf,
        interactiveDragCanvasRender: interactiveCanvas,
        settledRerenderMs: interactiveRaw.settledRerenderMs,
        uncachedRerenderRafPacing: uncachedRaf,
        uncachedRerenderCanvasRender: uncachedCanvas,
        continuousPanRafPacing: interactiveRaf,
        continuousPanCanvasRender: interactiveCanvas,
        syncRenderStepCost: summarizeCanvasRenderCost(syncSamples),
        peakJsHeapUsedMiB: scalePeakHeap,
      });
    }
    const heapPostPan = await measureSettledAndPostGc();

    // 4. Memory & Spatial Chunk Lifecycle Stress Suite
    const buildingDetailManifest = packLayers.find((l) => l.layerId === 'buildings_detail');
    const availableBuildingChunks = buildingDetailManifest?.availableChunks ?? [];
    const chunkSizeMeters = buildingDetailManifest?.chunkSizeMeters ?? 4_096;

    const namedTwenteHubs: Array<{ label: string; lon: number; lat: number }> = [
      { label: 'Hengelo', lon: 6.7935, lat: 52.2625 },
      { label: 'Enschede', lon: 6.8937, lat: 52.2215 },
      { label: 'Almelo', lon: 6.6625, lat: 52.3567 },
      { label: 'Oldenzaal', lon: 6.9293, lat: 52.3132 },
      { label: 'Borne', lon: 6.7536, lat: 52.3016 },
      { label: 'Haaksbergen', lon: 6.7422, lat: 52.1563 },
      { label: 'Rijssen', lon: 6.5194, lat: 52.3072 },
      { label: 'Wierden', lon: 6.5931, lat: 52.3596 },
      { label: 'Losser', lon: 7.0044, lat: 52.2622 },
      { label: 'Goor', lon: 6.5861, lat: 52.2356 },
    ];

    const hubStops: Array<{ label: string; utm: [number, number] }> = [];
    const seenChunkBucket = new Set<string>();
    for (const h of namedTwenteHubs) {
      const [e, n] = geoToUtm32N(h.lon, h.lat);
      if (
        e >= packMeta.utmBounds.minEasting &&
        e <= packMeta.utmBounds.maxEasting &&
        n >= packMeta.utmBounds.minNorthing &&
        n <= packMeta.utmBounds.maxNorthing
      ) {
        const cx = Math.floor(e / chunkSizeMeters);
        const cy = Math.floor(n / chunkSizeMeters);
        const k = `${cx}:${cy}`;
        if (!seenChunkBucket.has(k)) {
          seenChunkBucket.add(k);
          hubStops.push({ label: h.label, utm: [e, n] });
        }
      }
    }

    // Supplement with the densest remaining populated chunks so eviction is guaranteed to trigger
    // across both real Twente and smaller synthetic presets whenever >10 chunks exist.
    const sortedDenseChunks = [...availableBuildingChunks].sort((a, b) => b[2] - a[2]);
    for (const tuple of sortedDenseChunks) {
      if (hubStops.length >= 14) break;
      const [cx, cy] = tuple;
      const k = `${cx}:${cy}`;
      if (seenChunkBucket.has(k)) continue;
      seenChunkBucket.add(k);
      hubStops.push({
        label: `Chunk(${cx},${cy})`,
        utm: [(cx + 0.5) * chunkSizeMeters, (cy + 0.5) * chunkSizeMeters],
      });
    }
    if (hubStops.length === 0) {
      hubStops.push({ label: 'RegionCenter', utm: [focusE, focusN] });
    }

    // Phase A: Repeated urban multi-hub navigation & eviction
    const observedChunkKeys = new Set<string>();
    let urbanPeakHeap: number | null = null;
    for (const stop of hubStops) {
      await page.evaluate(
        async ({ utm }) => {
          await (window as any).__REGIONAL_VECTOR_MAP_HARNESS__.setView(utm, 3, {
            waitForDetailLayers: true,
          });
        },
        { utm: stop.utm }
      );
      const keys = (await page.evaluate(() =>
        (window as any).__REGIONAL_VECTOR_MAP_HARNESS__.getLoadedChunkKeys('buildings_detail')
      )) as string[];
      for (const k of keys) observedChunkKeys.add(k);
      const sample = await readPageMemory();
      if (sample.usedJsHeapMiB !== null) {
        urbanPeakHeap =
          urbanPeakHeap === null
            ? sample.usedJsHeapMiB
            : Math.max(urbanPeakHeap, sample.usedJsHeapMiB);
      }
    }
    const diagAfterUrban = (await page.evaluate(() =>
      (window as any).__REGIONAL_VECTOR_MAP_HARNESS__.getDiagnostics()
    )) as RegionalVectorMapDiagnostics;
    const heapAfterUrban = await measureSettledAndPostGc();
    const bStatsUrban = diagAfterUrban.chunkStatsByLayer.buildings_detail;

    // Phase B: Revisit the first hub (previously evicted under adaptive budgets) to measure reload cost
    const revisitHub = hubStops[0];
    const reloadsBeforeRevisit = diagAfterUrban.reloadedChunkCount;
    const tRevisit0 = performance.now();
    await page.evaluate(
      async ({ utm }) => {
        await (window as any).__REGIONAL_VECTOR_MAP_HARNESS__.setView(utm, 3, {
          waitForDetailLayers: true,
        });
      },
      { utm: revisitHub.utm }
    );
    const revisitWallMs = Number((performance.now() - tRevisit0).toFixed(2));
    const diagAfterRevisit = (await page.evaluate(() =>
      (window as any).__REGIONAL_VECTOR_MAP_HARNESS__.getDiagnostics()
    )) as RegionalVectorMapDiagnostics;
    const heapAfterRevisit = await measureSettledAndPostGc();

    // Phase C: Zoom out beyond `buildings_detail`'s visibility threshold (3 -> 24 m/px) & verify grace/release
    const preReleaseLoadedChunks = diagAfterRevisit.loadedChunkCount;
    const preReleaseBuildingFeatures =
      diagAfterRevisit.chunkStatsByLayer.buildings_detail?.activeFeatureCount ?? 0;
    const effectiveGraceMs =
      policyMode === 'baseline' ? null : (cli.chunkGraceMsOverride ?? 4_000);

    await page.evaluate(
      async ({ utm }) => {
        await (window as any).__REGIONAL_VECTOR_MAP_HARNESS__.setView(utm, 24, {
          waitForDetailLayers: true,
        });
      },
      { utm: revisitHub.utm }
    );

    let duringGraceLoadedChunks: number | null = null;
    if (effectiveGraceMs !== null && effectiveGraceMs >= 300) {
      await page.waitForTimeout(120);
      const midDiag = (await page.evaluate(() =>
        (window as any).__REGIONAL_VECTOR_MAP_HARNESS__.getDiagnostics()
      )) as RegionalVectorMapDiagnostics;
      duringGraceLoadedChunks = midDiag.loadedChunkCount;
      await page.waitForTimeout(effectiveGraceMs + 250);
    } else if (effectiveGraceMs !== null) {
      await page.waitForTimeout(effectiveGraceMs + 150);
    } else {
      // Baseline mode: wait briefly to confirm chunks remain retained indefinitely
      await page.waitForTimeout(350);
    }

    const diagAfterZoomOut = (await page.evaluate(() =>
      (window as any).__REGIONAL_VECTOR_MAP_HARNESS__.getDiagnostics()
    )) as RegionalVectorMapDiagnostics;
    const heapAfterZoomOut = await measureSettledAndPostGc();
    const postGcReclaimedMiB =
      heapAfterRevisit.postGcMiB !== null && heapAfterZoomOut.postGcMiB !== null
        ? Number((heapAfterRevisit.postGcMiB - heapAfterZoomOut.postGcMiB).toFixed(2))
        : null;

    // Phase D: Rapid navigation while chunk requests are pending (stale cancellation & zero obsolete retention)
    const churnStops = hubStops.slice(0, Math.min(6, hubStops.length));
    const dwellMsPerJump = 25;
    const abortedBeforeChurn = diagAfterZoomOut.staleChunksAbortedCount;
    let churnPeakHeap: number | null = null;

    for (let i = 0; i < churnStops.length; i++) {
      await page.evaluate(
        ({ utm }) => {
          (window as any).__REGIONAL_VECTOR_MAP_HARNESS__.jumpViewNoWait(utm, 3);
        },
        { utm: churnStops[i].utm }
      );
      if (i < churnStops.length - 1) {
        await page.waitForTimeout(dwellMsPerJump);
      }
      const s = await readPageMemory();
      if (s.usedJsHeapMiB !== null) {
        churnPeakHeap =
          churnPeakHeap === null ? s.usedJsHeapMiB : Math.max(churnPeakHeap, s.usedJsHeapMiB);
      }
    }
    await page.evaluate(async () => {
      await (window as any).__REGIONAL_VECTOR_MAP_HARNESS__.waitForInflight();
    });
    const diagAfterChurn = (await page.evaluate(() =>
      (window as any).__REGIONAL_VECTOR_MAP_HARNESS__.getDiagnostics()
    )) as RegionalVectorMapDiagnostics;
    const heapAfterChurn = await measureSettledAndPostGc();

    const memoryLifecycle: RegionalMemoryLifecycleResult = {
      policyMode,
      totalAvailableBuildingChunks: availableBuildingChunks.length,
      urbanMultiHub: {
        hubsVisited: hubStops.length,
        hubLabels: hubStops.map((h) => h.label),
        distinctChunksObserved: observedChunkKeys.size,
        residentChunksAfter: diagAfterUrban.loadedChunkCount,
        peakResidentChunks: diagAfterUrban.peakLoadedChunkCount,
        residentBuildingFeaturesAfter: bStatsUrban?.activeFeatureCount ?? 0,
        peakResidentBuildingFeatures: diagAfterUrban.peakActiveFeatureCount,
        evictedChunkCount: diagAfterUrban.evictedChunkCount,
        peakJsHeapUsedMiB: urbanPeakHeap,
        heapAfter: heapAfterUrban,
      },
      evictedRevisit: {
        targetHubLabel: revisitHub.label,
        revisitWallMs,
        reloadedChunksDelta: Math.max(
          0,
          diagAfterRevisit.reloadedChunkCount - reloadsBeforeRevisit
        ),
        loadedChunksAfterRevisit: diagAfterRevisit.loadedChunkCount,
        failedLayersAfterRevisit: diagAfterRevisit.failedLayers.length,
        heapAfter: heapAfterRevisit,
      },
      zoomOutRelease: {
        gracePeriodMs: effectiveGraceMs,
        preReleaseLoadedChunks,
        preReleaseBuildingFeatures,
        preReleaseHeap: heapAfterRevisit,
        duringGraceLoadedChunks,
        postReleaseLoadedChunks: diagAfterZoomOut.loadedChunkCount,
        postReleaseBuildingFeatures:
          diagAfterZoomOut.chunkStatsByLayer.buildings_detail?.activeFeatureCount ?? 0,
        inactiveReleaseCount: diagAfterZoomOut.inactiveReleaseCount,
        postReleaseHeap: heapAfterZoomOut,
        postGcHeapReclaimedMiB: postGcReclaimedMiB,
      },
      rapidStaleChurn: {
        jumpsExecuted: churnStops.length,
        dwellMsPerJump,
        staleChunksAbortedDelta: Math.max(
          0,
          diagAfterChurn.staleChunksAbortedCount - abortedBeforeChurn
        ),
        loadedChunksAfterChurn: diagAfterChurn.loadedChunkCount,
        evictedChunksAfterChurn: diagAfterChurn.evictedChunkCount,
        failedLayersAfterChurn: diagAfterChurn.failedLayers.length,
        peakJsHeapUsedMiB: churnPeakHeap,
        heapAfter: heapAfterChurn,
      },
    };

    // 5. Coordinate round-trip verification at regional scale
    await page.evaluate(
      async ({ cx, cy }) => {
        await (window as any).__REGIONAL_VECTOR_MAP_HARNESS__.setView([cx, cy], 32);
      },
      { cx: focusE, cy: focusN }
    );

    const coordFixtures: Array<{ name: string; lon: number; lat: number }> = [
      { name: 'Hengelo Center', lon: 6.7935, lat: 52.2625 },
      { name: 'Enschede Center', lon: 6.8937, lat: 52.2215 },
      { name: 'Almelo Center', lon: 6.6625, lat: 52.3567 },
      { name: 'Oldenzaal Center', lon: 6.9293, lat: 52.3132 },
      { name: 'East Extract Border (DE)', lon: 7.065, lat: 52.295 },
    ];

    const coordToleranceMeters = 0.25;
    const fixtureResults: RegionalCoordinateRoundTripFixtureResult[] = [];
    let maxUtmErrorMeters = 0;

    for (const fx of coordFixtures) {
      const [expE, expN] = geoToUtm32N(fx.lon, fx.lat);
      const res = (await page.evaluate(
        ({ e, n }) => (window as any).__REGIONAL_VECTOR_MAP_HARNESS__.pickAtUtm(e, n),
        { e: expE, n: expN }
      )) as {
        roundTripUtm: [number, number];
        utmErrorMeters: number;
        destination: { tileId: string; withinRegionGrid: boolean } | null;
      };
      if (res.utmErrorMeters > maxUtmErrorMeters) {
        maxUtmErrorMeters = res.utmErrorMeters;
      }
      fixtureResults.push({
        name: fx.name,
        inputLon: fx.lon,
        inputLat: fx.lat,
        expectedUtmEasting: expE,
        expectedUtmNorthing: expN,
        roundTripUtmEasting: res.roundTripUtm[0],
        roundTripUtmNorthing: res.roundTripUtm[1],
        utmErrorMeters: Number(res.utmErrorMeters.toFixed(5)),
        expectedWithinExtract: isPointInOverijssel(fx.lat, fx.lon),
        destinationTileId: res.destination?.tileId ?? null,
        withinRegionGrid: Boolean(res.destination?.withinRegionGrid),
        passed: res.utmErrorMeters <= coordToleranceMeters,
      });
    }

    // 6. Dynamic synthetic operational overlay benchmark (explicitly enable overlays before measuring)
    await page.evaluate(async () => {
      await (window as any).__REGIONAL_VECTOR_MAP_HARNESS__.setOverlayVisibility(
        { showUnits: true, showRoutes: true, showZones: true, showIntel: true },
        false
      );
    });

    const baselineOverlay = (await page.evaluate(
      (steps) => (window as any).__REGIONAL_VECTOR_MAP_HARNESS__.stepSyntheticOverlays(1.0, steps),
      cli.overlaySteps
    )) as { avgStepMs: number; maxStepMs: number; unitCount: number };

    const stressedCount = (await page.evaluate(
      (n) => (window as any).__REGIONAL_VECTOR_MAP_HARNESS__.setStressUnitCount(n),
      cli.stressUnitCount
    )) as number;

    const stressedOverlay = (await page.evaluate(
      (steps) => (window as any).__REGIONAL_VECTOR_MAP_HARNESS__.stepSyntheticOverlays(1.0, steps),
      cli.overlaySteps
    )) as { avgStepMs: number; maxStepMs: number; unitCount: number };

    const heapPostOverlays = await measureSettledAndPostGc();

    const finalDiag = (await page.evaluate(() =>
      (window as any).__REGIONAL_VECTOR_MAP_HARNESS__.getDiagnostics()
    )) as RegionalVectorMapDiagnostics;

    const detailLayerIds = [
      'transport_secondary',
      'settlements_minor',
      'buildings_major',
      'buildings_detail',
    ] as const;
    const expectedColdLayers = detailLayerIds.filter(
      (id) => !coldDetailZoom.layersBefore.includes(id)
    );
    const coldDetailLayersTriggered =
      expectedColdLayers.length > 0 &&
      expectedColdLayers.every((id) => coldDetailZoom.layersLoadedDuringRun.includes(id)) &&
      coldDetailZoom.loadedChunkCount > 0;
    const localScaleResult = panZoomScales[panZoomScales.length - 1];
    const allDetailTiersLoadedOnZoom =
      (localScaleResult?.loadedLayersAfterZoom.length ?? 0) === 8 &&
      (localScaleResult?.loadedChunkCount ?? 0) > 0;
    const overlaysDisabledAtStartup = readyDiag.overlaysEnabledCount === 0;
    const zeroFailedDetailLayers =
      coldDetailZoom.failedLayers.length === 0 && finalDiag.failedLayers.length === 0;
    const coordinateRoundTripPassed = fixtureResults.every((f) => f.passed);
    const zeroExternalRequests = externalRequestsAttempted.length === 0;
    const zeroExternalMapRequests = externalMapRequestsAttempted.length === 0;
    const zeroPageErrors = pageErrors.length === 0;

    const evictionExercised =
      policyMode === 'baseline' ||
      availableBuildingChunks.length <= 10 ||
      memoryLifecycle.urbanMultiHub.evictedChunkCount > 0;
    const inactiveZoomOutReleased =
      policyMode === 'baseline' ||
      (memoryLifecycle.zoomOutRelease.postReleaseLoadedChunks === 0 &&
        memoryLifecycle.zoomOutRelease.inactiveReleaseCount > 0);
    const revisitReloadedCleanly =
      memoryLifecycle.evictedRevisit.loadedChunksAfterRevisit > 0 &&
      memoryLifecycle.evictedRevisit.failedLayersAfterRevisit === 0;
    const rapidChurnSettledCleanly =
      memoryLifecycle.rapidStaleChurn.failedLayersAfterChurn === 0 &&
      memoryLifecycle.rapidStaleChurn.loadedChunksAfterChurn > 0;

    const reasons: string[] = [];
    if (!zeroExternalRequests) {
      reasons.push(
        `Strict offline check failed — external requests attempted: ${externalRequestsAttempted.join(', ')}`
      );
    }
    if (!zeroPageErrors) reasons.push(`Page errors observed: ${pageErrors.join(' | ')}`);
    if (!packIntegrity.valid) {
      reasons.push(`Pack integrity failed: ${packIntegrity.errors.join('; ')}`);
    }
    if (!overlaysDisabledAtStartup) {
      reasons.push(
        `Expected synthetic overlays to start disabled (got ${readyDiag.overlaysEnabledCount} enabled)`
      );
    }
    if (!coldDetailLayersTriggered) {
      reasons.push(
        `Cold zoom did not trigger all 4 detail layers + chunks on demand (loaded: ${coldDetailZoom.layersLoadedDuringRun.join(', ')}, chunks: ${coldDetailZoom.loadedChunkCount})`
      );
    }
    if (!allDetailTiersLoadedOnZoom) {
      reasons.push(
        `Not all 8 regional layers + spatial chunks loaded at local scale (layers: ${localScaleResult?.loadedLayersAfterZoom.length ?? 0}, chunks: ${localScaleResult?.loadedChunkCount ?? 0})`
      );
    }
    if (!zeroFailedDetailLayers) reasons.push('One or more regional layers reported load failures');
    if (!coordinateRoundTripPassed) {
      reasons.push(`Coordinate round-trip exceeded ${coordToleranceMeters} m tolerance`);
    }
    if (!evictionExercised) {
      reasons.push(
        `Expected adaptive chunk eviction across ${memoryLifecycle.urbanMultiHub.hubsVisited} hubs (${memoryLifecycle.urbanMultiHub.distinctChunksObserved} distinct chunks observed, 0 evicted)`
      );
    }
    if (!inactiveZoomOutReleased) {
      reasons.push(
        `Expected inactive zoom-out release to drop loaded building chunks to 0 (remaining: ${memoryLifecycle.zoomOutRelease.postReleaseLoadedChunks}, released: ${memoryLifecycle.zoomOutRelease.inactiveReleaseCount})`
      );
    }
    if (!revisitReloadedCleanly) {
      reasons.push('Evicted hub revisit did not reload detail chunks cleanly');
    }
    if (!rapidChurnSettledCleanly) {
      reasons.push('Rapid navigation stale-request churn did not settle cleanly');
    }

    const report: RegionalVectorMapBenchmarkReport = {
      ticket: 'TKT-043',
      generatedAtIso: new Date().toISOString(),
      environment: {
        platform: process.platform,
        arch: process.arch,
        nodeVersion: process.version,
        gpuBackend: cli.gpuBackend,
        viewport: { width: cli.viewportWidth, height: cli.viewportHeight },
        memoryPolicy: policyMode,
        executionContext:
          packMeta.snapshotMode === 'synthetic' ? 'synthetic_harness' : 'real_osm_pack',
        offlineAirGappedVerified: zeroExternalRequests,
        externalRequestsAttempted,
        externalMapRequestsAttempted,
        externalFontOrOtherRequestsBlocked,
        pageErrors,
      },
      packageMetrics: {
        packPath: activePackPath,
        schemaVersion: packMeta.schemaVersion,
        regionId: packMeta.regionId,
        snapshotId: packMeta.snapshotId,
        snapshotMode: packMeta.snapshotMode,
        sourceSha256: packMeta.sourceSha256,
        fileSizeBytes: packFileSizeBytes,
        fileSizeKiB: Number((packFileSizeBytes / 1024).toFixed(2)),
        totalFeatures: packMeta.totalFeatures,
        totalVertices: packMeta.totalVertices,
        totalRawBytes: packMeta.totalRawBytes,
        totalCompressedBytes: packMeta.totalCompressedBytes,
        compressionRatio:
          packMeta.totalCompressedBytes > 0
            ? Number((packMeta.totalRawBytes / packMeta.totalCompressedBytes).toFixed(2))
            : 1,
        verifiedChunkCount: packIntegrity.verifiedChunks,
        omittedCounts: { ...packMeta.omittedCounts },
        layers: packLayers.map((l) => ({
          layerId: l.layerId,
          tier: l.tier,
          deliveryMode: l.deliveryMode,
          chunkCount: l.chunkCount,
          featureCount: l.featureCount,
          vertexCount: l.vertexCount,
          rawBytes: l.rawBytes,
          compressedBytes: l.compressedBytes,
        })),
      },
      startup: {
        pageLoadToReadyMs,
        manifestLoadMs: readyDiag.manifestLoadMs,
        initialOverviewLoadMs: readyDiag.initialOverviewLoadMs,
        overlaysEnabledAtStartup: readyDiag.overlaysEnabledCount,
        overviewLayerTimings: overviewLayerTimings as Record<string, RegionalLayerTimingBreakdown>,
        jsHeapUsedMiB: heapPostOverview.settledMiB,
        jsHeapPostGcMiB: heapPostOverview.postGcMiB,
      },
      memory: {
        supported: memoryApiSupported,
        diagnosticGcSupported,
        postOverviewLoadMiB: heapPostOverview.settledMiB,
        postOverviewPostGcMiB: heapPostOverview.postGcMiB,
        postColdDetailZoomMiB: heapPostColdZoom.settledMiB,
        postColdDetailZoomPostGcMiB: heapPostColdZoom.postGcMiB,
        postContinuousPanMiB: heapPostPan.settledMiB,
        postContinuousPanPostGcMiB: heapPostPan.postGcMiB,
        postUrbanMultiHubMiB: heapAfterUrban.settledMiB,
        postUrbanMultiHubPostGcMiB: heapAfterUrban.postGcMiB,
        postZoomOutReleaseMiB: heapAfterZoomOut.settledMiB,
        postZoomOutReleasePostGcMiB: heapAfterZoomOut.postGcMiB,
        postOverlayStressMiB: heapPostOverlays.settledMiB,
        postOverlayStressPostGcMiB: heapPostOverlays.postGcMiB,
        peakJsHeapUsedMiB,
      },
      coldDetailZoom,
      realPointerDragRegional,
      panZoomScales,
      memoryLifecycle,
      coordinateRoundTrip: {
        maxUtmErrorMeters: Number(maxUtmErrorMeters.toFixed(5)),
        toleranceMeters: coordToleranceMeters,
        allPassed: coordinateRoundTripPassed,
        fixtures: fixtureResults,
      },
      dynamicOverlays: {
        baselineUnits: {
          unitCount: baselineOverlay.unitCount,
          steps: cli.overlaySteps,
          avgStepMs: baselineOverlay.avgStepMs,
          maxStepMs: baselineOverlay.maxStepMs,
        },
        stressedUnits: {
          unitCount: stressedCount,
          steps: cli.overlaySteps,
          avgStepMs: stressedOverlay.avgStepMs,
          maxStepMs: stressedOverlay.maxStepMs,
        },
      },
      validation: {
        status: reasons.length === 0 ? 'passed' : 'failed',
        checks: {
          zeroExternalRequests,
          zeroExternalMapRequests,
          zeroPageErrors,
          packIntegrityValid: packIntegrity.valid,
          overlaysDisabledAtStartup,
          coldDetailLayersTriggered,
          allDetailTiersLoadedOnZoom,
          zeroFailedDetailLayers,
          coordinateRoundTripPassed,
          evictionExercised,
          inactiveZoomOutReleased,
          revisitReloadedCleanly,
          rapidChurnSettledCleanly,
        },
        reasons,
      },
    };

    if (params.writeFiles) {
      fs.mkdirSync(path.dirname(cli.outputPath), { recursive: true });
      fs.writeFileSync(cli.outputPath, JSON.stringify(report, null, 2), 'utf-8');
      fs.mkdirSync(path.dirname(cli.markdownPath), { recursive: true });
      fs.writeFileSync(cli.markdownPath, renderRegionalVectorMapMarkdown(report), 'utf-8');
    }

    return report;
  } finally {
    if (browser) await browser.close();
    regionalController.close();
    await vite.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

export async function runRegionalVectorMapBenchmark(
  cli: RegionalVectorMapBenchmarkCli
): Promise<RegionalVectorMapBenchmarkReport> {
  let tempDir: string | null = null;
  let activePackPath = cli.packPath;
  if (cli.synthetic || !activePackPath) {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tkt043-rvmap-bench-'));
    activePackPath = path.join(tempDir, `${cli.preset}-synthetic.rvmap.sqlite`);
    writeSyntheticRegionalVectorMapPack({
      outPath: activePackPath,
      preset: cli.preset,
      force: true,
    });
  }

  try {
    if (!cli.compareBaseline) {
      return await runSinglePolicyPass({
        cli,
        activePackPath,
        policyMode: cli.memoryPolicy,
        writeFiles: true,
      });
    }

    const baselineReport = await runSinglePolicyPass({
      cli,
      activePackPath,
      policyMode: 'baseline',
      writeFiles: false,
    });
    const optimizedReport = await runSinglePolicyPass({
      cli,
      activePackPath,
      policyMode: 'optimized',
      writeFiles: false,
    });

    const bSum = summarizeReportForComparison(baselineReport);
    const oSum = summarizeReportForComparison(optimizedReport);
    const peakReductionMiB =
      bSum.peakJsHeapUsedMiB !== null && oSum.peakJsHeapUsedMiB !== null
        ? Number((bSum.peakJsHeapUsedMiB - oSum.peakJsHeapUsedMiB).toFixed(2))
        : null;
    const peakReductionPct =
      peakReductionMiB !== null && bSum.peakJsHeapUsedMiB && bSum.peakJsHeapUsedMiB > 0
        ? Number(((peakReductionMiB / bSum.peakJsHeapUsedMiB) * 100).toFixed(1))
        : null;
    const urbanReductionMiB =
      bSum.postUrbanChurnPostGcMiB !== null && oSum.postUrbanChurnPostGcMiB !== null
        ? Number((bSum.postUrbanChurnPostGcMiB - oSum.postUrbanChurnPostGcMiB).toFixed(2))
        : null;
    const zoomOutReductionMiB =
      bSum.postZoomOutReleasePostGcMiB !== null && oSum.postZoomOutReleasePostGcMiB !== null
        ? Number((bSum.postZoomOutReleasePostGcMiB - oSum.postZoomOutReleasePostGcMiB).toFixed(2))
        : null;

    optimizedReport.baselineComparison = {
      baselinePolicy: 'baseline',
      optimizedPolicy: 'optimized',
      baseline: bSum,
      optimized: oSum,
      deltas: {
        peakHeapReductionMiB: peakReductionMiB,
        peakHeapReductionPct: peakReductionPct,
        postUrbanChurnPostGcReductionMiB: urbanReductionMiB,
        postZoomOutPostGcReductionMiB: zoomOutReductionMiB,
      },
    };

    fs.mkdirSync(path.dirname(cli.outputPath), { recursive: true });
    fs.writeFileSync(cli.outputPath, JSON.stringify(optimizedReport, null, 2), 'utf-8');
    fs.mkdirSync(path.dirname(cli.markdownPath), { recursive: true });
    fs.writeFileSync(cli.markdownPath, renderRegionalVectorMapMarkdown(optimizedReport), 'utf-8');
    return optimizedReport;
  } finally {
    if (tempDir) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  }
}

const isMain =
  typeof process.argv[1] === 'string' &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMain) {
  const cli = parseRegionalVectorMapBenchmarkCli();
  runRegionalVectorMapBenchmark(cli)
    .then((report) => {
      const reg = report.panZoomScales.find((s) => s.scaleId === 'regional');
      const loc = report.panZoomScales.find((s) => s.scaleId === 'local');
      const ml = report.memoryLifecycle;
      console.log(
        `[bench:regional-map] Status=${report.validation.status.toUpperCase()} (${report.environment.memoryPolicy}) | ` +
          `Pack=${report.packageMetrics.fileSizeKiB} KiB (${report.packageMetrics.verifiedChunkCount} chunks) | ` +
          `Ready=${report.startup.pageLoadToReadyMs} ms | ` +
          `RegDragP95=${reg?.interactiveDragRafPacing.p95Ms.toFixed(2) ?? 'n/a'} ms | ` +
          `LocalDragP95=${loc?.interactiveDragRafPacing.p95Ms.toFixed(2) ?? 'n/a'} ms | ` +
          `PeakHeap=${fmtMiB(report.memory.peakJsHeapUsedMiB)} | ` +
          `PostUrbanGC=${fmtMiB(report.memory.postUrbanMultiHubPostGcMiB)} | ` +
          `PostZoomOutGC=${fmtMiB(report.memory.postZoomOutReleasePostGcMiB)} | ` +
          `Evictions=${ml.urbanMultiHub.evictedChunkCount} | Released=${ml.zoomOutRelease.inactiveReleaseCount} | ` +
          `StaleAborted=${ml.rapidStaleChurn.staleChunksAbortedDelta}`
      );
      if (report.baselineComparison) {
        const d = report.baselineComparison.deltas;
        console.log(
          `[bench:regional-map] vs v1.2.0 Baseline: ` +
            `PeakHeap ${fmtMiB(report.baselineComparison.baseline.peakJsHeapUsedMiB)} -> ${fmtMiB(report.baselineComparison.optimized.peakJsHeapUsedMiB)} (${fmtSignedHeapDelta(d.peakHeapReductionMiB, d.peakHeapReductionPct)}) | ` +
            `PostUrbanGC ${fmtMiB(report.baselineComparison.baseline.postUrbanChurnPostGcMiB)} -> ${fmtMiB(report.baselineComparison.optimized.postUrbanChurnPostGcMiB)} | ` +
            `PostZoomOutGC ${fmtMiB(report.baselineComparison.baseline.postZoomOutReleasePostGcMiB)} -> ${fmtMiB(report.baselineComparison.optimized.postZoomOutReleasePostGcMiB)}`
        );
      }
      console.log(`[bench:regional-map] JSON: ${cli.outputPath}`);
      console.log(`[bench:regional-map] Markdown: ${cli.markdownPath}`);
      if (report.validation.status !== 'passed') {
        console.error('[bench:regional-map] Validation failures:', report.validation.reasons);
        process.exit(1);
      }
    })
    .catch((err) => {
      console.error('[bench:regional-map] Fatal error:', err);
      process.exit(1);
    });
}
