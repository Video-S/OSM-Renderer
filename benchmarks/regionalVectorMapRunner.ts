/**
 * Reproducible Regional Vector Map Benchmark Runner (TKT-043)
 *
 * Evaluates the standalone offline Regional Vector Map (`?view=regional-map`) under
 * air-gapped network conditions (all non-localhost requests aborted and audited):
 * - Package disk size, raw/compressed layer payload sizes, feature/vertex counts, spatial chunks
 * - Manifest & initial overview startup latency (with clean default geography / demo overlays off)
 * - Cold continuous zoom from overview (42 m/px) to local (3 m/px), loading all 4 detail layers
 *   including spatially chunked `buildings_detail`
 * - Genuine Playwright pointer drag (`DragPan` / `ViewHint.INTERACTING`) at regional scale (16 m/px)
 * - Steady-state pan across overview (42), regional (16), district (5), and local (2.5 m/px),
 *   explicitly distinguishing:
 *     (a) interactive drag (`ViewHint.INTERACTING` offscreen blit) + settled post-drag re-rasterization
 *     (b) uncached per-frame full Canvas2D re-rasterization (programmatic pan without interaction hint)
 *     (c) isolated synchronous `renderSync()` CPU draw cost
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
} from '../src/world/regionalMap/RegionalLayerLifecycle';

export interface RegionalVectorMapBenchmarkCli {
  packPath: string | null;
  synthetic: boolean;
  allowSyntheticPack: boolean;
  allowCustomSnapshot: boolean;
  preset: RegionalMosaicPresetId;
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
    executionContext: 'synthetic_harness' | 'real_osm_pack';
    offlineAirGappedVerified: boolean;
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
  };
  memory: {
    supported: boolean;
    postOverviewLoadMiB: number | null;
    postColdDetailZoomMiB: number | null;
    postContinuousPanMiB: number | null;
    postOverlayStressMiB: number | null;
    peakJsHeapUsedMiB: number | null;
  };
  coldDetailZoom: RegionalColdDetailZoomResult;
  realPointerDragRegional: RegionalPointerDragResult;
  panZoomScales: RegionalScalePanResult[];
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
  validation: {
    status: 'passed' | 'failed';
    checks: {
      zeroExternalMapRequests: boolean;
      zeroPageErrors: boolean;
      packIntegrityValid: boolean;
      overlaysDisabledAtStartup: boolean;
      coldDetailLayersTriggered: boolean;
      allDetailTiersLoadedOnZoom: boolean;
      zeroFailedDetailLayers: boolean;
      coordinateRoundTripPassed: boolean;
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
    }
  }

  return {
    packPath,
    synthetic,
    allowSyntheticPack: synthetic || allowSyntheticPack,
    allowCustomSnapshot,
    preset,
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

export function renderRegionalVectorMapMarkdown(
  report: RegionalVectorMapBenchmarkReport
): string {
  const lines: string[] = [];
  lines.push('# TKT-043 Regional Vector Map Benchmark Report');
  lines.push('');
  lines.push(`- **Generated:** ${report.generatedAtIso}`);
  lines.push(`- **Context:** \`${report.environment.executionContext}\` (${report.environment.platform} / ${report.environment.arch}, Node ${report.environment.nodeVersion})`);
  lines.push(`- **Viewport:** ${report.environment.viewport.width}×${report.environment.viewport.height}`);
  lines.push(`- **Validation:** **${report.validation.status.toUpperCase()}**`);
  lines.push(`- **Offline Air-Gapped Check:** ${report.environment.offlineAirGappedVerified ? 'PASSED (0 external map requests)' : 'FAILED'}`);
  lines.push('');
  lines.push('## Package Metrics');
  lines.push('');
  lines.push(`- **Schema / Region:** \`RVMAP1 v${report.packageMetrics.schemaVersion}\` · \`${report.packageMetrics.regionId}\` (\`${report.packageMetrics.snapshotId}\`, mode \`${report.packageMetrics.snapshotMode}\`)`);
  lines.push(`- **SQLite Pack Size:** ${report.packageMetrics.fileSizeKiB.toFixed(1)} KiB (${report.packageMetrics.fileSizeBytes.toLocaleString()} bytes)`);
  lines.push(`- **Totals:** ${report.packageMetrics.totalFeatures.toLocaleString()} features, ${report.packageMetrics.totalVertices.toLocaleString()} vertices, ${(report.packageMetrics.totalRawBytes / 1024).toFixed(1)} KiB raw → ${(report.packageMetrics.totalCompressedBytes / 1024).toFixed(1)} KiB deflated (${report.packageMetrics.compressionRatio.toFixed(2)}×), ${report.packageMetrics.verifiedChunkCount} verified spatial chunks`);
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
  lines.push('## Startup & Memory Milestones');
  lines.push('');
  lines.push(`- **Page Load → Overview Ready:** ${report.startup.pageLoadToReadyMs.toFixed(1)} ms (manifest ${report.startup.manifestLoadMs.toFixed(1)} ms, overview layers ${report.startup.initialOverviewLoadMs.toFixed(1)} ms, demo overlays enabled at startup: ${report.startup.overlaysEnabledAtStartup})`);
  if (report.memory.supported) {
    lines.push(
      `- **JS Heap Memory (Chromium \`performance.memory\`):** Post-Overview ${report.memory.postOverviewLoadMiB?.toFixed(1) ?? 'n/a'} MiB · Post-Cold-Zoom ${report.memory.postColdDetailZoomMiB?.toFixed(1) ?? 'n/a'} MiB · Post-Pan ${report.memory.postContinuousPanMiB?.toFixed(1) ?? 'n/a'} MiB · Post-Overlay-Stress ${report.memory.postOverlayStressMiB?.toFixed(1) ?? 'n/a'} MiB · **Peak Observed: ${report.memory.peakJsHeapUsedMiB?.toFixed(1) ?? 'n/a'} MiB**`
    );
  } else {
    lines.push('- **JS Heap Memory:** `performance.memory` not exposed by browser engine.');
  }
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
  lines.push(`- **Max UTM Error:** ${report.coordinateRoundTrip.maxUtmErrorMeters.toFixed(4)} m (tolerance <= ${report.coordinateRoundTrip.toleranceMeters} m)`);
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

export async function runRegionalVectorMapBenchmark(
  cli: RegionalVectorMapBenchmarkCli
): Promise<RegionalVectorMapBenchmarkReport> {
  const { chromium } = await import('playwright');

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

  const externalMapRequestsAttempted: string[] = [];
  const externalFontOrOtherRequestsBlocked: string[] = [];
  const pageErrors: string[] = [];

  let browser: Awaited<ReturnType<typeof chromium.launch>> | null = null;
  try {
    const launchArgs = resolveChromiumLaunchArgs({ gpuBackend: cli.gpuBackend });
    let executablePath: string | undefined = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH?.trim() || undefined;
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

    page.on('pageerror', (err) => {
      pageErrors.push(err.message || String(err));
    });

    // Strict air-gapped offline enforcement: abort all non-localhost requests and classify them
    await page.route('**/*', (route) => {
      const url = route.request().url();
      if (
        url.startsWith(baseUrl) ||
        url.startsWith('data:') ||
        url.startsWith('blob:')
      ) {
        return route.continue();
      }
      if (url.includes('fonts.googleapis.com') || url.includes('fonts.gstatic.com')) {
        externalFontOrOtherRequestsBlocked.push(url);
      } else {
        externalMapRequestsAttempted.push(url);
      }
      return route.abort('internetdisconnected');
    });

    const tNav0 = performance.now();
    await page.goto(`${baseUrl}/?view=regional-map`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => Boolean((window as any).__REGIONAL_VECTOR_MAP_HARNESS__), {
      timeout: 20_000,
    });
    const readyDiag = (await page.evaluate(async () => {
      return await (window as any).__REGIONAL_VECTOR_MAP_HARNESS__.waitUntilReady(15000);
    })) as RegionalVectorMapDiagnostics;
    const pageLoadToReadyMs = Number((performance.now() - tNav0).toFixed(2));

    let peakJsHeapUsedMiB: number | null = null;
    let memoryApiSupported = false;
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

    const memPostOverview = await readPageMemory();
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

    // 1. Cold continuous rAF zoom from overview (42 m/px) to local (3 m/px):
    //    Triggers all 4 detail layers (`transport_secondary`, `settlements_minor`,
    //    `buildings_major`, and spatially chunked `buildings_detail`) on demand.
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
    const memPostColdZoom = await readPageMemory();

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

    // 2. Real Playwright pointer drag at regional scale (16 m/px) to validate actual DragPan feel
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

    // 3. Steady-state per-scale pan across overview (42), regional (16), district (5), and local (2.5 m/px):
    //    Measures interactive drag (+ settled re-render), uncached full re-rasterization, and renderSync()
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

      // Isolated synchronous Canvas2D renderSync() step measurement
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
    const memPostPan = await readPageMemory();

    // 4. Coordinate round-trip verification at regional scale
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

    // 5. Dynamic synthetic operational overlay benchmark (explicitly enable overlays before measuring!)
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

    const memPostOverlays = await readPageMemory();

    const finalDiag = (await page.evaluate(() =>
      (window as any).__REGIONAL_VECTOR_MAP_HARNESS__.getDiagnostics()
    )) as RegionalVectorMapDiagnostics;

    const detailLayerIds = [
      'transport_secondary',
      'settlements_minor',
      'buildings_major',
      'buildings_detail',
    ] as const;
    const expectedColdLayers = detailLayerIds.filter((id) => !coldDetailZoom.layersBefore.includes(id));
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
    const zeroExternalMapRequests = externalMapRequestsAttempted.length === 0;
    const zeroPageErrors = pageErrors.length === 0;

    const reasons: string[] = [];
    if (!zeroExternalMapRequests) {
      reasons.push(`External map requests attempted: ${externalMapRequestsAttempted.join(', ')}`);
    }
    if (!zeroPageErrors) reasons.push(`Page errors observed: ${pageErrors.join(' | ')}`);
    if (!packIntegrity.valid) reasons.push(`Pack integrity failed: ${packIntegrity.errors.join('; ')}`);
    if (!overlaysDisabledAtStartup) {
      reasons.push(`Expected synthetic overlays to start disabled (got ${readyDiag.overlaysEnabledCount} enabled)`);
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
    if (!coordinateRoundTripPassed) reasons.push(`Coordinate round-trip exceeded ${coordToleranceMeters} m tolerance`);

    const report: RegionalVectorMapBenchmarkReport = {
      ticket: 'TKT-043',
      generatedAtIso: new Date().toISOString(),
      environment: {
        platform: process.platform,
        arch: process.arch,
        nodeVersion: process.version,
        gpuBackend: cli.gpuBackend,
        viewport: { width: cli.viewportWidth, height: cli.viewportHeight },
        executionContext: packMeta.snapshotMode === 'synthetic' ? 'synthetic_harness' : 'real_osm_pack',
        offlineAirGappedVerified: zeroExternalMapRequests,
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
        jsHeapUsedMiB: memPostOverview.usedJsHeapMiB,
      },
      memory: {
        supported: memoryApiSupported,
        postOverviewLoadMiB: memPostOverview.usedJsHeapMiB,
        postColdDetailZoomMiB: memPostColdZoom.usedJsHeapMiB,
        postContinuousPanMiB: memPostPan.usedJsHeapMiB,
        postOverlayStressMiB: memPostOverlays.usedJsHeapMiB,
        peakJsHeapUsedMiB,
      },
      coldDetailZoom,
      realPointerDragRegional,
      panZoomScales,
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
          zeroExternalMapRequests,
          zeroPageErrors,
          packIntegrityValid: packIntegrity.valid,
          overlaysDisabledAtStartup,
          coldDetailLayersTriggered,
          allDetailTiersLoadedOnZoom,
          zeroFailedDetailLayers,
          coordinateRoundTripPassed,
        },
        reasons,
      },
    };

    fs.mkdirSync(path.dirname(cli.outputPath), { recursive: true });
    fs.writeFileSync(cli.outputPath, JSON.stringify(report, null, 2), 'utf-8');
    fs.mkdirSync(path.dirname(cli.markdownPath), { recursive: true });
    fs.writeFileSync(cli.markdownPath, renderRegionalVectorMapMarkdown(report), 'utf-8');

    return report;
  } finally {
    if (browser) await browser.close();
    regionalController.close();
    await vite.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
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
      console.log(
        `[bench:regional-map] Status=${report.validation.status.toUpperCase()} | ` +
          `Pack=${report.packageMetrics.fileSizeKiB} KiB (${report.packageMetrics.verifiedChunkCount} chunks) | ` +
          `Ready=${report.startup.pageLoadToReadyMs} ms | ` +
          `PointerDragRegP95=${report.realPointerDragRegional.rafFramePacing.p95Ms.toFixed(2)} ms | ` +
          `RegDragP95=${reg?.interactiveDragRafPacing.p95Ms.toFixed(2) ?? 'n/a'} ms (settled ${reg?.settledRerenderMs?.toFixed(2) ?? 'n/a'} ms) | ` +
          `RegUncachedP95=${reg?.uncachedRerenderRafPacing.p95Ms.toFixed(2) ?? 'n/a'} ms | ` +
          `LocalDragP95=${loc?.interactiveDragRafPacing.p95Ms.toFixed(2) ?? 'n/a'} ms | ` +
          `PeakHeap=${report.memory.peakJsHeapUsedMiB !== null ? `${report.memory.peakJsHeapUsedMiB.toFixed(1)} MiB` : 'n/a'}`
      );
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
