/**
 * Reproducible Local Single-Resolution Streaming Baseline Benchmark Runner (TKT-042)
 *
 * Compares existing single-resolution behavior (`local_legacy_single_res`) against
 * the TKT-042 bounded local single-resolution path (`local_single_res`) and opt-in
 * local GPU pre-upload (`local_single_res_gpu_prep`) under identical conditions:
 * stable geographic target, identical physical margins (meters), identical viewport,
 * fixed resolution (1,024 m baseline or 2,048 m / 4,096 m comparison), memory budgets,
 * and renderer backend.
 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import express from 'express';
import * as THREE from 'three';
import { createServer as createViteServer, type ViteDevServer } from 'vite';
import { computeSampleStatistics } from './stats';
import { resolveChromiumLaunchArgs } from './browserRunner';
import { parseChromiumGpuBackend } from './cliAndServer';
import { isSoftwareWebGLRenderer } from './environment';
import type { ChromiumGpuBackend } from './types';
import { createRegionalMosaicHttpHandler } from '../src/server/tiles/RegionalMosaicHttpHandler';
import { TilePackSqliteWriter } from '../src/server/tiles/TilePackSqliteStore';
import { deflateTilePayload, sha256Hex } from '../src/server/tiles/TileCompression';
import {
  BAKE_SCHEMA_VERSION,
  CANONICAL_HENGELO_SNAPSHOT_ID,
  CANONICAL_HENGELO_SOURCE_SHA256,
  DEFAULT_PROJECTION_ID,
  OSMTILE1_FORMAT_VERSION,
  TILE_MESH_FLAG_CAST_SHADOW,
  TILE_MESH_FLAG_HAS_BVH,
  TILE_MESH_FLAG_RECEIVE_SHADOW,
  TILE_MESH_FLAG_VISIBLE,
  TILE_PAYLOAD_FLAG_HAS_BVH,
  computeLodPolicyHash,
  type DecodedTilePayload,
  type TileInstancedBatchRecord,
  type TileManifestEntry,
  type TileMeshRecord,
  type TilePackMetadata,
} from '../src/world/tiling/TilePackContract';
import {
  buildTileLocalBvh,
  encodeDecodedTilePayloadToBinary,
} from '../src/world/tiling/TileBinaryCodec';
import {
  createRegionalMosaicPlan,
  type RegionalMosaicConfig,
  type RegionalMosaicIndex,
} from '../src/world/tiling/RegionalMosaicPlan';
import {
  STREAMING_LOCAL_COMPARISON_VARIANTS,
  type StreamingLocalVariantId,
} from '../src/world/tiling/StreamingSchedulerConfig';
import type { LocalStreamingBudgetStatus } from '../src/world/tiling/TileStreamManager';
import {
  computeVisibleWorldDimensionsTable,
  DEFAULT_LOCAL_MAX_ZOOM,
  DEFAULT_LOCAL_MIN_ZOOM,
  REFERENCE_TEST_VIEWPORTS,
  type VisibleWorldDimensionsSnapshot,
} from '../src/scene/cameraZoomPolicy';
import type { InspectableFeatureInfo } from '../src/types/MapFeature';

export type LocalStreamingScenarioId =
  | 'stationary'
  | 'warm_pan'
  | 'cold_pan_boundaries'
  | 'bounded_zoom'
  | 'distant_jump'
  | 'rapid_reversal'
  | 'eviction_revisit'
  | 'failure_retry'
  | 'budget_pressure';

const ALL_LOCAL_SCENARIOS: readonly LocalStreamingScenarioId[] = [
  'stationary',
  'warm_pan',
  'cold_pan_boundaries',
  'bounded_zoom',
  'distant_jump',
  'rapid_reversal',
  'eviction_revisit',
  'failure_retry',
  'budget_pressure',
];

export interface LocalStreamingBenchmarkCli {
  mosaicPath: string | null;
  descriptorPath: string | null;
  synthetic: boolean;
  tileSizeMeters: number;
  variants: StreamingLocalVariantId[];
  scenarios: LocalStreamingScenarioId[];
  foliageModes: boolean[];
  preloadMarginMeters: number;
  retainMarginMeters: number;
  localMinZoom: number;
  localMaxZoom: number;
  viewportWidth: number;
  viewportHeight: number;
  budgetMiB: number;
  pressureBudgetMiB: number;
  themeId: string;
  requireHardware: boolean;
  gpuBackend: ChromiumGpuBackend;
  quick: boolean;
  outputPath: string;
  markdownPath: string;
}

export type LocalScenarioValidationStatus = 'passed' | 'failed' | 'inconclusive';

export type LocalScenarioBudgetClassification =
  | 'within_budget'
  | 'ordinary_budget_enforcement'
  | 'pressure_warning_backpressure'
  | 'budget_exception_visible_protected'
  | 'unbounded_legacy';

export interface LocalScenarioValidation {
  status: LocalScenarioValidationStatus;
  reasons: string[];
  checks: {
    zeroOffResolutionRequests: boolean;
    zeroResolutionSwitches: boolean;
    destinationReady: boolean;
    intendedActivityObserved: boolean;
    memoryPressureObserved: boolean | null;
    retryRecovered: boolean | null;
  };
}

export interface LocalScenarioResult {
  scenarioId: LocalStreamingScenarioId;
  variant: StreamingLocalVariantId;
  foliageEnabled: boolean;
  budgetMiBApplied: number;
  durationMs: number;
  frameCount: number;
  frameAvgMs: number;
  frameP50Ms: number;
  frameP95Ms: number;
  frameP99Ms: number;
  frameMaxMs: number;
  visibleCoverageReadinessMs: number | null;
  visibleCoverageReadyAtEnd: boolean;
  requestedVisibleTilesAtEnd: number;
  loadedVisibleTilesAtEnd: number;
  coldFetchesCompleted: number;
  tilesAttached: number;
  tilesEvicted: number;
  tilesCancelled: number;
  cacheHits: number;
  cacheEvictions: number;
  workerJobsRetained: number;
  failedTilesObserved: number;
  retryRecovered: boolean | null;
  resolutionSwitchesObserved: number;
  distinctResolutionsRequested: number[];
  stageCostsMs: {
    streamTickAvgMs: number;
    streamTickMaxMs: number;
    reconstructAvgMs: number;
    decodeAvgMs: number;
    fetchAvgMs: number;
    gpuUploadUnitsTotal: number;
    deferredDisposedTilesTotal: number;
  };
  memoryAtEnd: {
    measuredCpuBvhMiB: number;
    measuredActiveGeometryMiB: number;
    measuredInstancedIndexMiB: number;
    measuredStaticBvhMiB: number;
    measuredRetainedCacheMiB: number;
    measuredPendingDisposalMiB: number;
    estimatedGpuMiB: number;
    speculativeBackpressureActive: boolean;
    visibleCoverageExceedsBudget: boolean;
  };
  peakMemory: {
    peakCpuBvhMiB: number;
    peakActiveGeometryMiB: number;
    peakRetainedCacheMiB: number;
    peakQueuedDecodedMiB: number;
    peakPendingDisposalMiB: number;
    peakEstimatedGpuMiB: number;
    peakInFlightHttpMiB: number;
    peakRetrievedQueueMiB: number;
    peakWorkerPrepMiB: number;
    peakPreparedQueueMiB: number;
  };
  peakQueueResidency: {
    peakLoadedTiles: number;
    peakLoadingTiles: number;
    peakQueuedTiles: number;
    peakFetchingTiles: number;
    peakRetrievedQueuedTiles: number;
    peakDecodingTiles: number;
    peakReadyToCommitTiles: number;
    peakPendingDisposalTiles: number;
    peakCachedInactiveTiles: number;
  };
  budgetOutcomes: {
    classification: LocalScenarioBudgetClassification;
    budgetStatusAtEnd: LocalStreamingBudgetStatus;
    resourceBudgetsEnforced: boolean;
    budgetEnforcementEvictionsTotal: number;
    budgetPressureEventsTotal: number;
    impossibleBudgetEventsTotal: number;
    speculativeBackpressureObserved: boolean;
    visibleCoverageExceedsBudgetObserved: boolean;
    oversizedPayloadAdmissionsTotal: number;
    observedBudgetPressureReasons: string[];
  };
  renderAtEnd: {
    drawCalls: number;
    triangles: number;
    loadedTiles: number;
    visibleWorldWidthMeters: number | null;
    visibleWorldDepthMeters: number | null;
    activeFoliageLod: string;
  };
  pickingCheck: {
    tested: boolean;
    hitCount: number;
    avgLatencyMs: number | null;
    sampleFeatureId: string | null;
  };
  validation: LocalScenarioValidation;
  notes: string[];
}

export interface LocalStreamingBaselineReport {
  schemaVersion: 'tkt042-local-streaming-baseline-v2';
  generatedAtIso: string;
  datasetSource: 'synthetic' | 'mosaic' | 'hierarchical_descriptor_local_mode';
  datasetPath: string;
  tileSizeMeters: number;
  gridCols: number;
  gridRows: number;
  totalTiles: number;
  nonEmptyTiles: number;
  preloadMarginMeters: number;
  retainMarginMeters: number;
  localMinZoom: number;
  localMaxZoom: number;
  budgetMiB: number;
  pressureBudgetMiB: number;
  viewport: { width: number; height: number; deviceScaleFactor: number };
  themeId: string;
  gpuVendor: string;
  gpuRenderer: string;
  isSoftwareRenderer: boolean;
  softwareRendererWarning: string | null;
  variantsEvaluated: StreamingLocalVariantId[];
  scenariosEvaluated: LocalStreamingScenarioId[];
  validationSummary: {
    total: number;
    passed: number;
    failed: number;
    inconclusive: number;
  };
  visibleWorldDimensionsTable: Array<
    VisibleWorldDimensionsSnapshot & { viewportLabel: string }
  >;
  results: LocalScenarioResult[];
}

export function classifyLocalBudgetOutcome(params: {
  resourceBudgetsEnforced: boolean;
  budgetStatusAtEnd: LocalStreamingBudgetStatus;
  budgetEnforcementEvictionsTotal: number;
  budgetPressureEventsTotal: number;
  impossibleBudgetEventsTotal: number;
  speculativeBackpressureObserved: boolean;
  visibleCoverageExceedsBudgetObserved: boolean;
}): LocalScenarioBudgetClassification {
  if (!params.resourceBudgetsEnforced || params.budgetStatusAtEnd === 'unbounded_legacy') {
    return 'unbounded_legacy';
  }
  if (
    params.visibleCoverageExceedsBudgetObserved ||
    params.impossibleBudgetEventsTotal > 0 ||
    params.budgetStatusAtEnd === 'visible_exceeds_budget'
  ) {
    return 'budget_exception_visible_protected';
  }
  if (
    params.speculativeBackpressureObserved ||
    params.budgetPressureEventsTotal > 0 ||
    params.budgetStatusAtEnd === 'enforcing_pressure'
  ) {
    return 'pressure_warning_backpressure';
  }
  if (params.budgetEnforcementEvictionsTotal > 0) {
    return 'ordinary_budget_enforcement';
  }
  return 'within_budget';
}

export function evaluateLocalScenarioValidation(
  result: Omit<LocalScenarioResult, 'validation'>,
  expectedTileSizeMeters: number
): LocalScenarioValidation {
  const failureReasons: string[] = [];
  const inconclusiveReasons: string[] = [];

  const zeroOffResolutionRequests = result.distinctResolutionsRequested.every(
    (r) => r === expectedTileSizeMeters
  );
  if (!zeroOffResolutionRequests) {
    failureReasons.push(
      `Off-resolution tile requests observed: [${result.distinctResolutionsRequested.join(', ')}] (expected only ${expectedTileSizeMeters} m)`
    );
  }

  const zeroResolutionSwitches = result.resolutionSwitchesObserved === 0;
  if (!zeroResolutionSwitches) {
    failureReasons.push(
      `Resolution switches observed (${result.resolutionSwitchesObserved}) in fixed single-resolution local mode`
    );
  }

  const destinationReady =
    result.visibleCoverageReadyAtEnd &&
    result.requestedVisibleTilesAtEnd > 0 &&
    result.loadedVisibleTilesAtEnd >= result.requestedVisibleTilesAtEnd &&
    result.visibleCoverageReadinessMs !== null;
  if (!destinationReady) {
    failureReasons.push(
      `Destination visible coverage not ready at scenario end (ready=${result.visibleCoverageReadyAtEnd}, loaded=${result.loadedVisibleTilesAtEnd}/${result.requestedVisibleTilesAtEnd}, readinessMs=${result.visibleCoverageReadinessMs})`
    );
  }

  let intendedActivityObserved = result.frameCount > 0;
  let memoryPressureObserved: boolean | null = null;
  let retryRecoveredCheck: boolean | null = null;

  if (result.frameCount <= 0) {
    inconclusiveReasons.push('No animation frames recorded during scenario');
  }

  if (result.scenarioId === 'stationary') {
    if (result.coldFetchesCompleted > 0) {
      intendedActivityObserved = false;
      inconclusiveReasons.push(
        `Stationary scenario triggered ${result.coldFetchesCompleted} unexpected cold fetch(es)`
      );
    }
  } else if (result.scenarioId === 'warm_pan') {
    if (result.coldFetchesCompleted > 0) {
      intendedActivityObserved = false;
      inconclusiveReasons.push(
        `Warm pan crossed preloaded neighborhood and triggered ${result.coldFetchesCompleted} cold fetch(es)`
      );
    }
  } else if (
    result.scenarioId === 'cold_pan_boundaries' ||
    result.scenarioId === 'distant_jump'
  ) {
    if (result.coldFetchesCompleted <= 0 || result.tilesAttached <= 0) {
      intendedActivityObserved = false;
      inconclusiveReasons.push(
        `Cold scenario "${result.scenarioId}" observed insufficient streaming activity (coldFetches=${result.coldFetchesCompleted}, attached=${result.tilesAttached})`
      );
    }
  } else if (result.scenarioId === 'rapid_reversal') {
    if (
      result.coldFetchesCompleted <= 0 &&
      result.tilesAttached <= 0 &&
      result.cacheHits <= 0 &&
      result.tilesCancelled <= 0
    ) {
      intendedActivityObserved = false;
      inconclusiveReasons.push(
        'Rapid reversal observed zero streaming, cancellation, or cache reuse activity'
      );
    }
  } else if (result.scenarioId === 'eviction_revisit') {
    if (result.coldFetchesCompleted <= 0) {
      intendedActivityObserved = false;
      inconclusiveReasons.push(
        'Eviction/revisit scenario observed zero cold fetches on far jump'
      );
    } else if (result.tilesEvicted <= 0 && result.cacheHits <= 0) {
      intendedActivityObserved = false;
      inconclusiveReasons.push(
        'Eviction/revisit scenario observed neither tile eviction nor inactive-cache reuse'
      );
    }
  } else if (result.scenarioId === 'failure_retry') {
    retryRecoveredCheck = result.retryRecovered;
    if (result.failedTilesObserved <= 0) {
      intendedActivityObserved = false;
      inconclusiveReasons.push(
        'Failure/retry scenario did not observe any injected HTTP 503 failed tiles'
      );
    } else if (result.retryRecovered !== true) {
      failureReasons.push(
        `Observed ${result.failedTilesObserved} failed tile(s) but retryM2aFailedTiles() did not recover visible coverage`
      );
    }
  } else if (result.scenarioId === 'budget_pressure') {
    if (result.coldFetchesCompleted <= 0 && result.tilesAttached <= 0) {
      intendedActivityObserved = false;
      inconclusiveReasons.push(
        'Budget pressure scenario observed zero streaming activity'
      );
    }
    const bo = result.budgetOutcomes;
    if (bo.resourceBudgetsEnforced) {
      memoryPressureObserved =
        bo.budgetEnforcementEvictionsTotal > 0 ||
        bo.budgetPressureEventsTotal > 0 ||
        bo.impossibleBudgetEventsTotal > 0 ||
        bo.speculativeBackpressureObserved ||
        bo.visibleCoverageExceedsBudgetObserved;
      if (!memoryPressureObserved) {
        inconclusiveReasons.push(
          `Budget pressure did not engage under ${result.budgetMiBApplied} MiB cap (peak CPU/BVH ${result.peakMemory.peakCpuBvhMiB.toFixed(2)} MiB, enforcementEvictions=0, pressureEvents=0); lower --pressure-budget-mib or use a denser dataset`
        );
      }
    } else {
      // Unbounded legacy control variant: verify workload actually exceeded the pressure budget cap
      memoryPressureObserved = result.peakMemory.peakCpuBvhMiB > result.budgetMiBApplied;
      if (!memoryPressureObserved) {
        inconclusiveReasons.push(
          `Legacy control peak CPU/BVH (${result.peakMemory.peakCpuBvhMiB.toFixed(2)} MiB) never exceeded configured pressure budget (${result.budgetMiBApplied} MiB); lower --pressure-budget-mib or use a denser dataset`
        );
      }
    }
  }

  let status: LocalScenarioValidationStatus;
  if (failureReasons.length > 0) {
    status = 'failed';
  } else if (inconclusiveReasons.length > 0) {
    status = 'inconclusive';
  } else {
    status = 'passed';
  }

  return {
    status,
    reasons: [...failureReasons, ...inconclusiveReasons],
    checks: {
      zeroOffResolutionRequests,
      zeroResolutionSwitches,
      destinationReady,
      intendedActivityObserved,
      memoryPressureObserved,
      retryRecovered: retryRecoveredCheck,
    },
  };
}

function resolveChromiumExecutablePath(): string | undefined {
  const candidates = [
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
  ].filter((p): p is string => Boolean(p));
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  const msPlaywrightRoot = '/ms-playwright';
  if (fs.existsSync(msPlaywrightRoot)) {
    for (const entry of fs.readdirSync(msPlaywrightRoot)) {
      if (!entry.startsWith('chromium')) continue;
      for (const rel of [
        'chrome-linux/chrome',
        'chrome-linux64/chrome',
        'chrome-headless-shell-linux64/chrome-headless-shell',
      ]) {
        const candidate = path.join(msPlaywrightRoot, entry, rel);
        if (fs.existsSync(candidate)) return candidate;
      }
    }
  }
  return undefined;
}

export function parseLocalStreamingBenchmarkCli(
  argv: readonly string[] = process.argv.slice(2)
): LocalStreamingBenchmarkCli {
  let pressureBudgetExplicit = false;
  const opts: LocalStreamingBenchmarkCli = {
    mosaicPath: null,
    descriptorPath: null,
    synthetic: false,
    tileSizeMeters: 1024,
    variants: [...STREAMING_LOCAL_COMPARISON_VARIANTS],
    scenarios: [...ALL_LOCAL_SCENARIOS],
    foliageModes: [true],
    preloadMarginMeters: 1024,
    retainMarginMeters: 2048,
    localMinZoom: DEFAULT_LOCAL_MIN_ZOOM,
    localMaxZoom: DEFAULT_LOCAL_MAX_ZOOM,
    viewportWidth: 1280,
    viewportHeight: 720,
    budgetMiB: 1536,
    pressureBudgetMiB: 256,
    themeId: 'daylight',
    requireHardware: true,
    gpuBackend: 'auto',
    quick: false,
    outputPath: path.resolve('benchmarks/results/tkt042-local-streaming-baseline.json'),
    markdownPath: path.resolve('benchmarks/results/tkt042-local-streaming-baseline.md'),
  };

  for (const arg of argv) {
    if (arg === '--synthetic') {
      opts.synthetic = true;
      continue;
    }
    if (arg === '--allow-software') {
      opts.requireHardware = false;
      continue;
    }
    if (arg === '--quick') {
      opts.quick = true;
      continue;
    }
    const eq = arg.indexOf('=');
    if (!arg.startsWith('--') || eq <= 2) {
      throw new Error(`Expected --key=value or --flag, got "${arg}"`);
    }
    const key = arg.slice(2, eq);
    const val = arg.slice(eq + 1);
    if (!val) throw new Error(`Empty value for --${key}`);

    if (key === 'mosaic') opts.mosaicPath = path.resolve(val);
    else if (key === 'descriptor') opts.descriptorPath = path.resolve(val);
    else if (key === 'tile-size') opts.tileSizeMeters = Math.max(256, Math.round(Number(val)));
    else if (key === 'variants') {
      const list = val
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean) as StreamingLocalVariantId[];
      for (const v of list) {
        if (!STREAMING_LOCAL_COMPARISON_VARIANTS.includes(v)) {
          throw new Error(
            `Unknown local variant "${v}". Expected one of: ${STREAMING_LOCAL_COMPARISON_VARIANTS.join(', ')}`
          );
        }
      }
      opts.variants = Array.from(new Set(list));
    } else if (key === 'scenarios') {
      if (val.toLowerCase() === 'all') {
        opts.scenarios = [...ALL_LOCAL_SCENARIOS];
      } else {
        const list = val
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean) as LocalStreamingScenarioId[];
        for (const sc of list) {
          if (!ALL_LOCAL_SCENARIOS.includes(sc)) {
            throw new Error(`Unknown scenario "${sc}"`);
          }
        }
        opts.scenarios = Array.from(new Set(list));
      }
    } else if (key === 'foliage') {
      if (val === 'on') opts.foliageModes = [true];
      else if (val === 'off') opts.foliageModes = [false];
      else if (val === 'both') opts.foliageModes = [true, false];
      else throw new Error(`Invalid --foliage value "${val}" (expected on|off|both)`);
    } else if (key === 'preload-meters') opts.preloadMarginMeters = Math.max(0, Number(val));
    else if (key === 'retain-meters') opts.retainMarginMeters = Math.max(0, Number(val));
    else if (key === 'local-min-zoom') opts.localMinZoom = Math.max(0.05, Number(val));
    else if (key === 'local-max-zoom') opts.localMaxZoom = Math.max(1.0, Number(val));
    else if (key === 'viewport') {
      const parts = val.toLowerCase().split('x').map(Number);
      if (parts.length !== 2 || !Number.isFinite(parts[0]) || !Number.isFinite(parts[1])) {
        throw new Error(`Invalid --viewport "${val}" (expected WxH e.g. 1920x1080)`);
      }
      opts.viewportWidth = Math.round(parts[0]);
      opts.viewportHeight = Math.round(parts[1]);
    } else if (key === 'budget-mib') {
      const parsed = Number(val);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        throw new Error(`Invalid --budget-mib "${val}" (expected positive number)`);
      }
      opts.budgetMiB = Math.max(0.25, parsed);
    } else if (key === 'pressure-budget-mib') {
      const parsed = Number(val);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        throw new Error(`Invalid --pressure-budget-mib "${val}" (expected positive number)`);
      }
      opts.pressureBudgetMiB = Math.max(0.25, parsed);
      pressureBudgetExplicit = true;
    } else if (key === 'theme') opts.themeId = val;
    else if (key === 'gpu-backend') opts.gpuBackend = parseChromiumGpuBackend(val);
    else if (key === 'output') opts.outputPath = path.resolve(val);
    else if (key === 'markdown') opts.markdownPath = path.resolve(val);
    else throw new Error(`Unknown CLI flag "--${key}"`);
  }

  // Synthetic 8x8 tiles are ~0.06–0.08 MiB each (~1 MiB resident at zoom 0.5),
  // so default synthetic pressure runs to 0.5 MiB unless explicitly overridden.
  if (opts.synthetic && !pressureBudgetExplicit) {
    opts.pressureBudgetMiB = 0.5;
  }

  return opts;
}

function makeBoxGeometry(cx: number, cy: number, cz: number, sx: number, sy: number, sz: number) {
  const g = new THREE.BoxGeometry(sx, sy, sz);
  g.translate(cx, cy, cz);
  const positions = new Float32Array(g.attributes.position.array as Float32Array);
  const normals = new Float32Array(g.attributes.normal.array as Float32Array);
  const uvs = new Float32Array(g.attributes.uv.array as Float32Array);
  const indices = new Uint16Array(g.index!.array as Uint16Array);
  g.dispose();
  return { positions, normals, uvs, indices };
}

function buildSyntheticTilePayload(
  tx: number,
  ty: number,
  tileCenterX: number,
  tileCenterZ: number,
  tileSizeMeters: number
): DecodedTilePayload {
  const half = tileSizeMeters * 0.5;
  const featureInfos: InspectableFeatureInfo[] = [];
  const meshes: TileMeshRecord[] = [];
  let totalVertices = 0;
  let totalTriangles = 0;

  // 16 distinct buildings per tile so geometry, BVHs, picking, and CPU/GPU memory are non-trivial
  const buildingsPerSide = 4;
  const spacing = tileSizeMeters / (buildingsPerSide + 1);
  for (let gy = 0; gy < buildingsPerSide; gy++) {
    for (let gx = 0; gx < buildingsPerSide; gx++) {
      const idx = gy * buildingsPerSide + gx;
      const lx = -half + spacing * (gx + 1);
      const lz = -half + spacing * (gy + 1);
      const height = 10 + ((tx * 7 + ty * 13 + idx * 5) % 18);
      const info: InspectableFeatureInfo = {
        id: `way/syn_bldg_${tx}_${ty}_${idx}`,
        sourceFeatureId: `way/syn_bldg_${tx}_${ty}_${idx}`,
        category: 'Building',
        cartoLabel: 'Residential',
        primaryTag: 'building=residential',
        subtype: 'residential',
        name: `Synth Block ${tx},${ty} #${idx}`,
        type: 'residential',
        height,
        levels: Math.max(2, Math.round(height / 3.2)),
        osmTags: { building: 'residential', name: `Synth Block ${tx},${ty} #${idx}` },
      };
      const infoIdx = featureInfos.length;
      featureInfos.push(info);
      const box = makeBoxGeometry(lx, height * 0.5, lz, 44, height, 34);
      const bvh = buildTileLocalBvh(box.positions, box.indices);
      const triCount = box.indices.length / 3;
      totalVertices += box.positions.length / 3;
      totalTriangles += triCount;

      meshes.push({
        layer: 'buildings',
        name: `syn_bldg_${tx}_${ty}_${idx}`,
        materialSlotKeys: ['building:default:roof'],
        renderOrder: 10,
        flags:
          TILE_MESH_FLAG_VISIBLE |
          TILE_MESH_FLAG_CAST_SHADOW |
          TILE_MESH_FLAG_RECEIVE_SHADOW |
          TILE_MESH_FLAG_HAS_BVH,
        localPositionOffset: [0, 0, 0],
        bboxMin: [lx - 22, 0, lz - 17],
        bboxMax: [lx + 22, height, lz + 17],
        positions: box.positions,
        normals: box.normals,
        uvs: box.uvs,
        switchAttrs: null,
        colors: null,
        indices: box.indices,
        groups: [{ start: 0, count: box.indices.length, materialIndex: 0 }],
        faceRanges: [{ startFace: 0, endFace: triCount, infoIdx }],
        singleFeatureIdx: infoIdx,
        bvh,
      });
    }
  }

  // Road strip across center of tile
  const roadIdx = featureInfos.length;
  featureInfos.push({
    id: `way/syn_road_${tx}_${ty}`,
    sourceFeatureId: `way/syn_road_${tx}_${ty}`,
    category: 'Road',
    cartoLabel: 'Primary Road',
    primaryTag: 'highway=primary',
    subtype: 'primary',
    name: `Avenue ${tx}-${ty}`,
    type: 'primary',
    osmTags: { highway: 'primary' },
  });
  const roadBox = makeBoxGeometry(0, 0.15, 0, tileSizeMeters - 16, 0.3, 14);
  const roadBvh = buildTileLocalBvh(roadBox.positions, roadBox.indices);
  const roadTriCount = roadBox.indices.length / 3;
  totalVertices += roadBox.positions.length / 3;
  totalTriangles += roadTriCount;
  meshes.push({
    layer: 'roads',
    name: `syn_road_${tx}_${ty}`,
    materialSlotKeys: ['road:primary:asphalt'],
    renderOrder: 5,
    flags: TILE_MESH_FLAG_VISIBLE | TILE_MESH_FLAG_RECEIVE_SHADOW | TILE_MESH_FLAG_HAS_BVH,
    localPositionOffset: [0, 0, 0],
    bboxMin: [-half + 8, 0, -7],
    bboxMax: [half - 8, 0.3, 7],
    positions: roadBox.positions,
    normals: roadBox.normals,
    uvs: roadBox.uvs,
    switchAttrs: null,
    colors: null,
    indices: roadBox.indices,
    groups: [{ start: 0, count: roadBox.indices.length, materialIndex: 0 }],
    faceRanges: [{ startFace: 0, endFace: roadTriCount, infoIdx: roadIdx }],
    singleFeatureIdx: roadIdx,
    bvh: roadBvh,
  });

  // 48 instanced foliage trees per tile
  const treeFeatureIdx = featureInfos.length;
  featureInfos.push({
    id: `node/syn_tree_${tx}_${ty}`,
    sourceFeatureId: `node/syn_tree_${tx}_${ty}`,
    category: 'Forest & Woodland',
    cartoLabel: 'Tree',
    primaryTag: 'natural=tree',
    subtype: 'tree',
    name: `Tree Cluster ${tx},${ty}`,
    type: 'tree',
    height: 10,
    osmTags: { natural: 'tree' },
  });
  const treeCount = 48;
  const matrices = new Float32Array(treeCount * 16);
  const featureIndices = new Int32Array(treeCount);
  const dummy = new THREE.Object3D();
  for (let i = 0; i < treeCount; i++) {
    const c = i % 8;
    const r = Math.floor(i / 8);
    dummy.position.set(-half + 70 + c * ((tileSizeMeters - 140) / 7), 0, -half + 90 + r * ((tileSizeMeters - 180) / 5));
    dummy.rotation.set(0, 0, 0);
    dummy.scale.set(1, 1, 1);
    dummy.updateMatrix();
    matrices.set(dummy.matrix.elements, i * 16);
    featureIndices[i] = treeFeatureIdx;
  }

  const instancedBatches: TileInstancedBatchRecord[] = [
    {
      layer: 'foliage',
      name: 'ProceduralForest_BroadleavedCanopy',
      materialSlotKey: 'foliage:broadleaved',
      prototypeKind: 'tree_broadleaved',
      renderOrder: 0,
      flags: TILE_MESH_FLAG_VISIBLE | TILE_MESH_FLAG_CAST_SHADOW,
      bboxMin: [-half + 50, 0, -half + 50],
      bboxMax: [half - 50, 14, half - 50],
      instanceCount: treeCount,
      matrices,
      instanceColors: null,
      instanceFeatureIdxs: featureIndices,
      sleeperBoxes: null,
    },
    {
      layer: 'foliage',
      name: 'ProceduralForest_Trunks',
      materialSlotKey: 'foliage:trunk',
      prototypeKind: 'tree_trunk',
      renderOrder: 0,
      flags: TILE_MESH_FLAG_VISIBLE | TILE_MESH_FLAG_CAST_SHADOW,
      bboxMin: [-half + 50, 0, -half + 50],
      bboxMax: [half - 50, 6, half - 50],
      instanceCount: treeCount,
      matrices: new Float32Array(matrices),
      instanceColors: null,
      instanceFeatureIdxs: new Int32Array(featureIndices),
      sleeperBoxes: null,
    },
  ];

  return {
    formatVersion: OSMTILE1_FORMAT_VERSION,
    flags: TILE_PAYLOAD_FLAG_HAS_BVH,
    lod: 0,
    tx,
    ty,
    tileSizeMeters,
    tileCenterX,
    tileCenterZ,
    overhangBoundsMin: [-half, 0, -half],
    overhangBoundsMax: [half, 32, half],
    totalVertices,
    totalTriangles,
    totalDrawCalls: meshes.length + 2,
    renderedFeaturesCount: featureInfos.length,
    forestTreesCount: treeCount,
    sleeper3DBoxCount: 0,
    railwayRenderSource: 'graph-R+',
    byteLength: 0,
    featureInfos,
    meshes,
    instancedBatches,
  };
}

/**
 * Creates a realistic 8x8 multi-shard regional SQLite mosaic in a temporary directory
 * so deterministic synthetic benchmarks exercise real SQLite lookup, deflate transfer,
 * Web Worker decode + BVH construction, and cold pan/jump/eviction/revisit boundaries.
 */
function createSyntheticRegionalMosaic(
  tileSizeMeters: number
): { tmpDir: string; mosaicIndexPath: string } {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tkt042-local-bench-'));
  const shardsDir = path.join(tmpDir, 'shards');
  fs.mkdirSync(shardsDir, { recursive: true });

  const cfg: RegionalMosaicConfig = {
    name: `synthetic-tkt042-${tileSizeMeters}m`,
    centerLonLat: [6.845, 52.25],
    cols: 8,
    rows: 8,
    tileSizeMeters,
    shardDimension: 4,
    collarMeters: 64,
    contextMarginMeters: 1024,
  };
  const plan = createRegionalMosaicPlan(cfg);

  const shardEntries: RegionalMosaicIndex['shards'] = [];
  for (const shard of plan.shards) {
    const relPath = `shards/${shard.id}.sqlite`;
    const absPath = path.join(tmpDir, relPath);
    const grid = shard.grid;
    const initialMeta: Omit<TilePackMetadata, 'bakeStatus' | 'completedAtIso'> = {
      bakeSchemaVersion: BAKE_SCHEMA_VERSION,
      snapshotId: CANONICAL_HENGELO_SNAPSHOT_ID,
      sourceSha256: CANONICAL_HENGELO_SOURCE_SHA256,
      projectionId: DEFAULT_PROJECTION_ID,
      lodPolicyHash: computeLodPolicyHash({
        projectionId: DEFAULT_PROJECTION_ID,
        tileSizeMeters,
        collarMeters: cfg.collarMeters,
        lod: 0,
        includeBvh: true,
      }),
      compression: 'deflate',
      tileSizeMeters,
      collarMeters: cfg.collarMeters,
      studyOriginEasting: grid.projection.originEasting,
      studyOriginNorthing: grid.projection.originNorthing,
      gridCols: grid.cols,
      gridRows: grid.rows,
      minTx: grid.minTx,
      maxTx: grid.maxTx,
      minTy: grid.minTy,
      maxTy: grid.maxTy,
      createdAtIso: '2026-12-01T00:00:00.000Z',
    };

    const writer = new TilePackSqliteWriter(absPath, initialMeta);
    const batchItems: Array<{ manifest: TileManifestEntry; compressedPayload: Uint8Array }> = [];
    for (const tile of grid.tiles) {
      const tileCenterX = (tile.localBounds.minX + tile.localBounds.maxX) * 0.5;
      const tileCenterZ = (tile.localBounds.minZ + tile.localBounds.maxZ) * 0.5;
      const payload = buildSyntheticTilePayload(
        tile.tx,
        tile.ty,
        tileCenterX,
        tileCenterZ,
        tileSizeMeters
      );
      const raw = encodeDecodedTilePayloadToBinary(payload);
      const compressed = deflateTilePayload(raw);
      const half = tileSizeMeters * 0.5;
      const manifest: TileManifestEntry = {
        lod: 0,
        tx: tile.tx,
        ty: tile.ty,
        minEasting: tile.utmBounds.minEasting,
        maxEasting: tile.utmBounds.maxEasting,
        minNorthing: tile.utmBounds.minNorthing,
        maxNorthing: tile.utmBounds.maxNorthing,
        tileCenterX,
        tileCenterZ,
        overhangMinX: -half,
        overhangMaxX: half,
        overhangMinY: 0,
        overhangMaxY: 32,
        overhangMinZ: -half,
        overhangMaxZ: half,
        triCount: payload.totalTriangles,
        vertexCount: payload.totalVertices,
        featureCount: payload.renderedFeaturesCount,
        isEmpty: false,
        hasBvh: true,
        rawBytes: raw.byteLength,
        compressedBytes: compressed.byteLength,
        contentHash: sha256Hex(compressed),
      };
      batchItems.push({ manifest, compressedPayload: compressed });
    }
    writer.writeTileBatch(batchItems);
    writer.finalize('2026-12-01T00:00:01.000Z');

    shardEntries.push({
      id: shard.id,
      file: relPath,
    });
  }

  const mosaicIndex: RegionalMosaicIndex = {
    schemaVersion: 1,
    config: plan.config,
    snapshotId: CANONICAL_HENGELO_SNAPSHOT_ID,
    sourceSha256: CANONICAL_HENGELO_SOURCE_SHA256,
    shards: shardEntries,
  };
  const mosaicIndexPath = path.join(tmpDir, 'mosaic.json');
  fs.writeFileSync(mosaicIndexPath, JSON.stringify(mosaicIndex, null, 2));
  return { tmpDir, mosaicIndexPath };
}

interface EphemeralServerHandle {
  baseUrl: string;
  getRequestedTileUrls: () => string[];
  clearRequestedTileUrls: () => void;
  setFaultConfig: (cfg: { remaining503Count?: number; failAll?: boolean }) => void;
  close: () => Promise<void>;
}

async function startLocalBenchmarkServer(
  indexPath: string
): Promise<EphemeralServerHandle> {
  const app = express();
  app.use(express.json());

  const requestedTileUrls: string[] = [];
  let faultRemaining503 = 0;
  let faultFailAll = false;

  const handler = createRegionalMosaicHttpHandler({
    indexPath,
    allowCustomSnapshot: false,
  });

  app.post('/__bench/fault', (req, res) => {
    if (typeof req.body?.failAll === 'boolean') {
      faultFailAll = req.body.failAll;
    }
    if (req.body?.remaining503Count !== undefined) {
      faultRemaining503 = Math.max(0, Number(req.body.remaining503Count));
    }
    res.json({ ok: true, remaining503Count: faultRemaining503, failAll: faultFailAll });
  });

  app.get('/api/tiles-region/manifest', (req, res) => {
    void handler.manifestHandler(req, res);
  });

  const wrapTileHandler = (req: express.Request, res: express.Response) => {
    requestedTileUrls.push(req.originalUrl);
    const origSetHeader = res.setHeader.bind(res);
    res.setHeader = ((name: string, value: number | string | readonly string[]) => {
      if (name.toLowerCase() === 'cache-control') {
        return origSetHeader(name, 'no-store');
      }
      return origSetHeader(name, value);
    }) as typeof res.setHeader;
    origSetHeader('Cache-Control', 'no-store');
    if (faultFailAll) {
      res.status(503).json({ error: 'Injected TKT-042 persistent 503 failure' });
      return;
    }
    if (faultRemaining503 > 0) {
      faultRemaining503 -= 1;
      res.status(503).json({ error: 'Injected TKT-042 transient 503 failure' });
      return;
    }
    void handler.tilePayloadHandler(req, res);
  };

  app.get('/api/tiles-region/r/:resolutionMeters/:lod/:tx/:ty', wrapTileHandler);
  app.get(
    '/api/tiles-region/:snapshotId/:schemaVersion/:lod/:tx/:ty',
    wrapTileHandler
  );
  app.get('/api/tiles-region/:lod/:tx/:ty', wrapTileHandler);

  const vite: ViteDevServer = await createViteServer({
    server: { middlewareMode: true, hmr: false },
    appType: 'spa',
    logLevel: 'error',
  });
  app.use(vite.middlewares);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind ephemeral port for local streaming benchmark');
  }

  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    getRequestedTileUrls: () => [...requestedTileUrls],
    clearRequestedTileUrls: () => {
      requestedTileUrls.length = 0;
    },
    setFaultConfig: (cfg) => {
      if (typeof cfg.failAll === 'boolean') {
        faultFailAll = cfg.failAll;
      }
      if (cfg.remaining503Count !== undefined) {
        faultRemaining503 = Math.max(0, cfg.remaining503Count);
      }
    },
    close: async () => {
      try {
        handler.close();
      } catch {
        // ignore
      }
      await vite.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function extractResolutionsFromUrls(urls: string[], defaultTileSize: number): number[] {
  const set = new Set<number>();
  for (const u of urls) {
    const m = u.match(/\/r\/(\d+)\//);
    if (m) {
      set.add(Number(m[1]));
    } else {
      set.add(defaultTileSize);
    }
  }
  return [...set].sort((a, b) => a - b);
}

export function formatLocalStreamingMarkdown(
  report: LocalStreamingBaselineReport
): string {
  const lines: string[] = [
    '# TKT-042 Local Single-Resolution Streaming Baseline Report',
    '',
    `- **Generated:** ${report.generatedAtIso}`,
    `- **Dataset Source:** \`${report.datasetSource}\` (\`${report.datasetPath}\`)`,
    `- **Fixed Tile Size:** ${report.tileSizeMeters} m (${report.gridCols}×${report.gridRows} = ${report.totalTiles} tiles, ${report.nonEmptyTiles} non-empty)`,
    `- **Physical Margins:** preload ${report.preloadMarginMeters} m / retain ${report.retainMarginMeters} m`,
    `- **Local Zoom Bounds:** min ${report.localMinZoom} / max ${report.localMaxZoom}`,
    `- **CPU/BVH Budget:** ${report.budgetMiB} MiB (pressure test: ${report.pressureBudgetMiB} MiB)`,
    `- **Viewport:** ${report.viewport.width}×${report.viewport.height} @ DPR ${report.viewport.deviceScaleFactor} | **Theme:** \`${report.themeId}\``,
    `- **WebGL Renderer:** \`${report.gpuRenderer}\` (${report.gpuVendor})`,
    `- **Renderer Classification:** ${
      report.isSoftwareRenderer
        ? '**SOFTWARE RASTERIZER (SwiftShader synthetic harness — validates functional correctness, bounded memory, LRU reuse, failure recovery, and relative pipeline behavior; frame timings DO NOT represent hardware GPU performance)**'
        : 'Hardware WebGL2 GPU'
    }`,
    `- **Validation Summary:** **${report.validationSummary.passed}/${report.validationSummary.total} passed**, **${report.validationSummary.failed} failed**, **${report.validationSummary.inconclusive} inconclusive**`,
    '',
  ];

  if (report.softwareRendererWarning) {
    lines.push(`> **Warning:** ${report.softwareRendererWarning}`, '');
  }

  lines.push(
    '## 1. Variant & Scenario Comparison',
    '',
    '| Variant | Foliage | Scenario | Status | Frame p50 / p95 / p99 / max (ms) | Vis-Cov Ready (ms) | Cold Fetch / Attach | Evict / Cancel | Cache Hit / Evict | Peak / End CPU+BVH (MiB) | Peak / End Est. GPU (MiB) | Budget Outcome | Res Switches |',
    '|---|---|---|---|---:|---:|---:|---:|---:|---:|---:|---|---:|'
  );

  for (const r of report.results) {
    lines.push(
      `| \`${r.variant}\` | ${r.foliageEnabled ? 'on' : 'off'} | \`${r.scenarioId}\` | \`${r.validation.status}\` | ${r.frameP50Ms.toFixed(1)} / ${r.frameP95Ms.toFixed(1)} / ${r.frameP99Ms.toFixed(1)} / ${r.frameMaxMs.toFixed(1)} | ${
        r.visibleCoverageReadinessMs !== null
          ? `${r.visibleCoverageReadinessMs.toFixed(1)}`
          : '—'
      } (${r.visibleCoverageReadyAtEnd ? 'ready' : 'incomplete'}) | ${r.coldFetchesCompleted} / ${r.tilesAttached} | ${r.tilesEvicted} / ${r.tilesCancelled} | ${r.cacheHits} / ${r.cacheEvictions} | ${r.peakMemory.peakCpuBvhMiB.toFixed(2)} / ${r.memoryAtEnd.measuredCpuBvhMiB.toFixed(2)} | ${r.peakMemory.peakEstimatedGpuMiB.toFixed(2)} / ${r.memoryAtEnd.estimatedGpuMiB.toFixed(2)} | \`${r.budgetOutcomes.classification}\` | ${r.resolutionSwitchesObserved} |`
    );
  }

  lines.push(
    '',
    '## 2. Peak Queue Residency & Budget Enforcement Telemetry',
    '',
    '| Variant | Scenario | Cap (MiB) | Peak Loaded / Loading | Peak Q / F / R / D / C / Disp / Cache | Peak Queued / Disp (MiB) | Budg Evict / Press / Exc | Oversized Adm | Notes |',
    '|---|---|---:|---:|---:|---:|---:|---:|---|'
  );

  for (const r of report.results) {
    const pq = r.peakQueueResidency;
    const bo = r.budgetOutcomes;
    const noteParts = [...r.validation.reasons, ...bo.observedBudgetPressureReasons, ...r.notes];
    const noteText = noteParts.length > 0 ? noteParts.join('; ').replace(/\|/g, '/') : '—';
    lines.push(
      `| \`${r.variant}\` | \`${r.scenarioId}\` | ${r.budgetMiBApplied} | ${pq.peakLoadedTiles} / ${pq.peakLoadingTiles} | ${pq.peakQueuedTiles} / ${pq.peakFetchingTiles} / ${pq.peakRetrievedQueuedTiles} / ${pq.peakDecodingTiles} / ${pq.peakReadyToCommitTiles} / ${pq.peakPendingDisposalTiles} / ${pq.peakCachedInactiveTiles} | ${r.peakMemory.peakQueuedDecodedMiB.toFixed(2)} / ${r.peakMemory.peakPendingDisposalMiB.toFixed(2)} | ${bo.budgetEnforcementEvictionsTotal} / ${bo.budgetPressureEventsTotal} / ${bo.impossibleBudgetEventsTotal} | ${bo.oversizedPayloadAdmissionsTotal} | ${noteText} |`
    );
  }

  lines.push(
    '',
    '## 3. Visible World Dimensions at Reference Viewports',
    '',
    '| Viewport | Zoom (px/m) | Visible Width (m) | Visible Depth (m, tilted) |',
    '|---|---:|---:|---:|'
  );
  for (const row of report.visibleWorldDimensionsTable) {
    lines.push(
      `| ${row.viewportLabel} | ${row.zoom.toFixed(2)} | ${row.visibleWorldWidthMeters.toFixed(0)} | ${row.visibleWorldDepthMeters.toFixed(0)} |`
    );
  }
  lines.push('');

  return lines.join('\n');
}

export async function runLocalSingleResBenchmark(
  opts: LocalStreamingBenchmarkCli
): Promise<LocalStreamingBaselineReport> {
  let tmpDir: string | null = null;
  let indexPath: string;
  let datasetSource: LocalStreamingBaselineReport['datasetSource'];

  if (opts.synthetic) {
    const created = createSyntheticRegionalMosaic(opts.tileSizeMeters);
    tmpDir = created.tmpDir;
    indexPath = created.mosaicIndexPath;
    datasetSource = 'synthetic';
  } else if (opts.descriptorPath) {
    indexPath = opts.descriptorPath;
    datasetSource = 'hierarchical_descriptor_local_mode';
  } else if (opts.mosaicPath) {
    indexPath = opts.mosaicPath;
    datasetSource = 'mosaic';
  } else {
    throw new Error(
      'Provide --mosaic=<mosaic.json>, --descriptor=<hierarchical.json>, or --synthetic.'
    );
  }

  const server = await startLocalBenchmarkServer(indexPath);
  try {
    const manifestResp = await fetch(`${server.baseUrl}/api/tiles-region/manifest`);
    if (!manifestResp.ok) {
      throw new Error(`Manifest check failed: HTTP ${manifestResp.status}`);
    }
    const manifestJson = (await manifestResp.json()) as any;
    const activeMeta = manifestJson.hierarchy
      ? (manifestJson.hierarchy.levels.find(
          (l: any) => l.tileSizeMeters === opts.tileSizeMeters
        )?.metadata ?? manifestJson.metadata)
      : manifestJson.metadata;
    const activeTiles: TileManifestEntry[] = manifestJson.hierarchy
      ? (manifestJson.hierarchy.levels.find(
          (l: any) => l.tileSizeMeters === opts.tileSizeMeters
        )?.tiles ?? manifestJson.tiles)
      : manifestJson.tiles;
    const tileSizeMeters = activeMeta.tileSizeMeters as number;
    const nonEmptyTilesList = activeTiles.filter((t) => !t.isEmpty);

    // Choose deterministic origin & far target within real non-empty tile coverage
    const xs = nonEmptyTilesList.map((t) => t.tileCenterX);
    const zs = nonEmptyTilesList.map((t) => t.tileCenterZ);
    const minX = Math.min(...xs);
    const maxX = Math.max(...xs);
    const minZ = Math.min(...zs);
    const maxZ = Math.max(...zs);
    const centerX = (minX + maxX) * 0.5;
    const centerZ = (minZ + maxZ) * 0.5;
    const originX = Math.max(minX + tileSizeMeters, centerX - tileSizeMeters * 1.5);
    const originZ = centerZ;
    const farX = Math.min(maxX - tileSizeMeters * 0.5, originX + tileSizeMeters * 4.2);
    const farZ = Math.min(maxZ - tileSizeMeters * 0.5, originZ + tileSizeMeters * 2.0);
    const spanX = Math.max(tileSizeMeters * 2.5, Math.min(maxX - originX - tileSizeMeters * 0.5, tileSizeMeters * 3.5));

    const playwright = await import('playwright');
    const executablePath = resolveChromiumExecutablePath();
    const browser = await playwright.chromium.launch({
      headless: true,
      ...(executablePath ? { executablePath } : {}),
      args: resolveChromiumLaunchArgs({
        useSwiftShader:
          opts.gpuBackend === 'swiftshader' ||
          (!opts.requireHardware && opts.gpuBackend === 'auto' && process.platform === 'linux'),
        gpuBackend: opts.gpuBackend,
      }),
    });

    try {
      const context = await browser.newContext({
        viewport: { width: opts.viewportWidth, height: opts.viewportHeight },
        deviceScaleFactor: 1,
      });
      const page = await context.newPage();
      await page.addInitScript('window.__name = (fn) => fn;');

      const pageUrl = `${server.baseUrl}/?benchmark=1&dock=collapsed&streamingMode=local&localTileSize=${tileSizeMeters}&localMinZoom=${opts.localMinZoom}&localMaxZoom=${opts.localMaxZoom}`;
      await page.goto(pageUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await page.waitForFunction(
        () =>
          Boolean(
            (window as any).__BENCHMARK_HARNESS__?.loadM2aStreaming &&
              (window as any).__BENCHMARK_HARNESS__?.getLocalStreamingDiagnostics &&
              (window as any).__BENCHMARK_HARNESS__?.retryM2aFailedTiles &&
              document.querySelector('canvas')
          ),
        { timeout: 60000 }
      );

      const gpuInfo = await page.evaluate(() => {
        const canvas = document.querySelector('canvas');
        const gl = canvas?.getContext('webgl2') as WebGL2RenderingContext | null;
        if (!gl) throw new Error('Local streaming benchmark requires WebGL2 canvas');
        const debug = gl.getExtension('WEBGL_debug_renderer_info');
        const vendor = String(
          gl.getParameter(debug ? debug.UNMASKED_VENDOR_WEBGL : gl.VENDOR) ?? 'Unknown'
        );
        const renderer = String(
          gl.getParameter(debug ? debug.UNMASKED_RENDERER_WEBGL : gl.RENDERER) ?? 'Unknown'
        );
        return { gpuVendor: vendor, gpuRenderer: renderer };
      });

      const isSoftware =
        isSoftwareWebGLRenderer(gpuInfo.gpuRenderer) || gpuInfo.gpuRenderer === 'Unknown';
      if (isSoftware && opts.requireHardware) {
        throw new Error(
          `Detected software WebGL renderer "${gpuInfo.gpuRenderer}". Re-run on hardware GPU or pass --allow-software for synthetic validation.`
        );
      }

      const results: LocalScenarioResult[] = [];
      const panDurationMs = opts.quick ? 1600 : 3200;
      const stationaryMs = opts.quick ? 900 : 2000;
      const zoomDurationMs = opts.quick ? 1400 : 2800;

      for (const foliageEnabled of opts.foliageModes) {
        for (const variant of opts.variants) {
          for (const scenarioId of opts.scenarios) {
            server.clearRequestedTileUrls();
            server.setFaultConfig({ remaining503Count: 0, failAll: false });

            const budgetBytes =
              (scenarioId === 'budget_pressure' ? opts.pressureBudgetMiB : opts.budgetMiB) *
              1024 *
              1024;

            // Load fresh TileStreamManager instance for clean per-scenario isolation
            await page.evaluate(
              async (cfg) => {
                const h = (window as any).__BENCHMARK_HARNESS__;
                h.setShowFoliage?.(cfg.foliageEnabled);
                await h.loadM2aStreaming({
                  apiBaseUrl: '/api/tiles-region',
                  streamingMode: 'local_single_resolution',
                  localResolutionMeters: cfg.tileSizeMeters,
                  preloadMarginMeters: cfg.preloadMarginMeters,
                  retainMarginMeters: cfg.retainMarginMeters,
                  localMinZoom: cfg.localMinZoom,
                  localMaxZoom: cfg.localMaxZoom,
                  streamingFrameBudget: cfg.variant,
                  hierarchicalBudget: {
                    totalMemoryBudgetBytes: cfg.budgetBytes,
                    inactiveCacheBudgetBytes: Math.min(
                      Math.round(cfg.budgetBytes * 0.4),
                      512 * 1024 * 1024
                    ),
                    maxInactiveCachedTiles: 48,
                  },
                  themeId: cfg.themeId,
                  target: [cfg.originX, 0, cfg.originZ],
                  zoom: 1.0,
                  azimuthDeg: 45,
                  waitForIdle: true,
                });
                h.resetM2aPerfCounters?.();
                h.setStreamingProfilerEnabled?.(true, `${cfg.variant}:${cfg.tileSizeMeters}m`);
                h.resetStreamingProfiler?.(`${cfg.variant}:${cfg.tileSizeMeters}m`);
              },
              {
                foliageEnabled,
                tileSizeMeters,
                preloadMarginMeters: opts.preloadMarginMeters,
                retainMarginMeters: opts.retainMarginMeters,
                localMinZoom: opts.localMinZoom,
                localMaxZoom: opts.localMaxZoom,
                variant,
                budgetBytes,
                themeId: opts.themeId,
                originX,
                originZ,
              }
            );

            // Clear initial warmup requests so scenario metrics measure the scenario itself
            server.clearRequestedTileUrls();

            const scenarioEval = await page.evaluate(
              async (params) => {
                const h = (window as any).__BENCHMARK_HARNESS__;
                const frameDurations: number[] = [];
                let rafRunning = true;
                let lastTs = performance.now();
                const rafLoop = (ts: number) => {
                  const dt = ts - lastTs;
                  if (dt > 0 && dt < 2000) frameDurations.push(dt);
                  lastTs = ts;
                  if (rafRunning) requestAnimationFrame(rafLoop);
                };
                requestAnimationFrame(rafLoop);

                const waitRafCount = async (frames: number) => {
                  for (let i = 0; i < frames; i++) {
                    await new Promise<void>((r) => requestAnimationFrame(() => r()));
                  }
                };

                const waitFrames = async (ms: number) => {
                  const end = performance.now() + ms;
                  while (performance.now() < end) {
                    await new Promise<void>((r) => requestAnimationFrame(() => r()));
                  }
                };

                const waitForVisibleCoverageReady = async (timeoutMs = 15000) => {
                  const t0 = performance.now();
                  while (performance.now() - t0 < timeoutMs) {
                    const ls = h.getLocalStreamingDiagnostics?.();
                    if (
                      ls &&
                      ls.visibleCoverageReady &&
                      ls.requestedVisibleTiles > 0 &&
                      ls.loadedVisibleTiles >= ls.requestedVisibleTiles
                    ) {
                      return performance.now() - t0;
                    }
                    await new Promise<void>((r) => requestAnimationFrame(() => r()));
                  }
                  return null;
                };

                const tStart = performance.now();
                let visibleCoverageReadinessMs: number | null = null;
                let failedTilesObserved = 0;
                let retryRecovered: boolean | null = null;
                let resolutionSwitchesObserved = 0;
                const initialRes = h.getLocalStreamingDiagnostics?.()?.activeResolutionMeters ?? null;
                const notes: string[] = [];

                const checkResSwitch = () => {
                  const cur = h.getLocalStreamingDiagnostics?.()?.activeResolutionMeters ?? null;
                  if (initialRes !== null && cur !== null && cur !== initialRes) {
                    resolutionSwitchesObserved += 1;
                  }
                };

                if (params.scenarioId === 'stationary') {
                  await waitFrames(params.stationaryMs);
                  visibleCoverageReadinessMs = 0;
                } else if (params.scenarioId === 'warm_pan') {
                  const t0 = performance.now();
                  while (performance.now() - t0 < params.panDurationMs) {
                    const frac = Math.min(1, (performance.now() - t0) / params.panDurationMs);
                    h.setCameraPose?.([params.originX + frac * 140, 0, params.originZ], 1.0, 45);
                    checkResSwitch();
                    await new Promise<void>((r) => requestAnimationFrame(() => r()));
                  }
                  visibleCoverageReadinessMs = await waitForVisibleCoverageReady(8000);
                } else if (params.scenarioId === 'cold_pan_boundaries') {
                  const t0 = performance.now();
                  while (performance.now() - t0 < params.panDurationMs) {
                    const frac = Math.min(1, (performance.now() - t0) / params.panDurationMs);
                    h.setCameraPose?.(
                      [params.originX + frac * params.spanX, 0, params.originZ],
                      1.0,
                      45
                    );
                    checkResSwitch();
                    await new Promise<void>((r) => requestAnimationFrame(() => r()));
                  }
                  visibleCoverageReadinessMs = await waitForVisibleCoverageReady(15000);
                } else if (params.scenarioId === 'bounded_zoom') {
                  const t0 = performance.now();
                  while (performance.now() - t0 < params.zoomDurationMs) {
                    const frac = Math.min(1, (performance.now() - t0) / params.zoomDurationMs);
                    const tri = frac < 0.5 ? frac * 2 : (1 - frac) * 2;
                    const z = params.localMinZoom + tri * (3.2 - params.localMinZoom);
                    h.setCameraPose?.([params.originX, 0, params.originZ], z, 45);
                    checkResSwitch();
                    await new Promise<void>((r) => requestAnimationFrame(() => r()));
                  }
                  visibleCoverageReadinessMs = await waitForVisibleCoverageReady(10000);
                } else if (params.scenarioId === 'distant_jump') {
                  const tJump0 = performance.now();
                  h.setCameraPose?.([params.farX, 0, params.farZ], 1.0, 45);
                  await waitRafCount(3);
                  const readyAfterSettled = await waitForVisibleCoverageReady(15000);
                  visibleCoverageReadinessMs =
                    readyAfterSettled !== null ? performance.now() - tJump0 : null;
                  checkResSwitch();
                } else if (params.scenarioId === 'rapid_reversal') {
                  // Pan fast outward for 45% of duration, then immediately reverse back
                  const halfMs = Math.max(400, params.panDurationMs * 0.45);
                  const t0 = performance.now();
                  while (performance.now() - t0 < halfMs) {
                    const frac = Math.min(1, (performance.now() - t0) / halfMs);
                    h.setCameraPose?.(
                      [params.originX + frac * params.spanX, 0, params.originZ],
                      1.0,
                      45
                    );
                    await new Promise<void>((r) => requestAnimationFrame(() => r()));
                  }
                  const t1 = performance.now();
                  while (performance.now() - t1 < halfMs) {
                    const frac = Math.min(1, (performance.now() - t1) / halfMs);
                    h.setCameraPose?.(
                      [params.originX + (1 - frac) * params.spanX, 0, params.originZ],
                      1.0,
                      45
                    );
                    await new Promise<void>((r) => requestAnimationFrame(() => r()));
                  }
                  await waitRafCount(2);
                  visibleCoverageReadinessMs = await waitForVisibleCoverageReady(15000);
                  checkResSwitch();
                } else if (params.scenarioId === 'eviction_revisit') {
                  // Jump far away to demote/evict origin tiles, wait until ready, then return to origin
                  h.setCameraPose?.([params.farX, 0, params.farZ], 1.0, 45);
                  await waitRafCount(3);
                  await waitForVisibleCoverageReady(15000);
                  await waitFrames(450);
                  const tReturn0 = performance.now();
                  h.setCameraPose?.([params.originX, 0, params.originZ], 1.0, 45);
                  await waitRafCount(3);
                  const returnReady = await waitForVisibleCoverageReady(15000);
                  visibleCoverageReadinessMs =
                    returnReady !== null ? performance.now() - tReturn0 : null;
                  checkResSwitch();
                } else if (params.scenarioId === 'failure_retry') {
                  // Inject deterministic HTTP 503 failure until failedTiles > 0, then clear fault and call retryM2aFailedTiles()
                  await fetch('/__bench/fault', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ failAll: true, remaining503Count: 0 }),
                  });
                  h.setCameraPose?.([params.farX, 0, params.farZ], 1.0, 45);
                  await waitRafCount(3);
                  const tWaitErr0 = performance.now();
                  while (performance.now() - tWaitErr0 < 10000) {
                    const d = h.getTileStreamDiagnostics?.();
                    if (d && d.failedTiles > 0) {
                      failedTilesObserved = d.failedTiles;
                      break;
                    }
                    await new Promise<void>((r) => requestAnimationFrame(() => r()));
                  }
                  await fetch('/__bench/fault', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ failAll: false, remaining503Count: 0 }),
                  });
                  if (failedTilesObserved > 0) {
                    const tRetry0 = performance.now();
                    h.retryM2aFailedTiles?.();
                    await waitRafCount(2);
                    const retryReady = await waitForVisibleCoverageReady(15000);
                    visibleCoverageReadinessMs =
                      retryReady !== null ? performance.now() - tRetry0 : null;
                    const lsEnd = h.getLocalStreamingDiagnostics?.();
                    retryRecovered = Boolean(
                      lsEnd?.visibleCoverageReady && lsEnd.failedVisibleTiles === 0
                    );
                  } else {
                    notes.push('No failed tiles observed before timeout');
                    retryRecovered = false;
                  }
                } else if (params.scenarioId === 'budget_pressure') {
                  // Pan across boundaries under tight memory budget
                  const t0 = performance.now();
                  while (performance.now() - t0 < params.panDurationMs) {
                    const frac = Math.min(1, (performance.now() - t0) / params.panDurationMs);
                    h.setCameraPose?.(
                      [params.originX + frac * params.spanX, 0, params.originZ],
                      0.5,
                      45
                    );
                    checkResSwitch();
                    await new Promise<void>((r) => requestAnimationFrame(() => r()));
                  }
                  await waitRafCount(2);
                  visibleCoverageReadinessMs = await waitForVisibleCoverageReady(15000);
                }

                // Picking latency & hit parity check on center canvas at end of scenario
                let pickingTested = false;
                let pickingHitCount = 0;
                let pickingAvgLatencyMs: number | null = null;
                let sampleFeatureId: string | null = null;
                if (typeof h.measureFeaturePickRaycast === 'function') {
                  try {
                    const ndcPoints: Array<[number, number]> = [];
                    for (let r = -2; r <= 2; r++) {
                      for (let c = -2; c <= 2; c++) {
                        ndcPoints.push([c * 0.25, r * 0.25]);
                      }
                    }
                    const pickRes = h.measureFeaturePickRaycast(ndcPoints, {
                      passes: 1,
                    });
                    if (pickRes) {
                      pickingTested = true;
                      pickingHitCount = Number(pickRes.hitCount ?? 0);
                      pickingAvgLatencyMs =
                        typeof pickRes.meanMs === 'number'
                          ? Number(pickRes.meanMs.toFixed(3))
                          : null;
                      sampleFeatureId =
                        Array.isArray(pickRes.sampleFeatureIds) &&
                        pickRes.sampleFeatureIds.length > 0
                          ? pickRes.sampleFeatureIds[0]
                          : null;
                    }
                  } catch {
                    // optional harness helper
                  }
                }

                rafRunning = false;
                const durationMs = performance.now() - tStart;
                const diag = h.getTileStreamDiagnostics?.();
                const localDiag = h.getLocalStreamingDiagnostics?.();
                const resAcc = h.getResourceAccounting?.();
                const profSnap = h.getStreamingProfilerSnapshot?.();
                const snap = h.getSnapshot?.();

                return {
                  durationMs,
                  frameDurations,
                  visibleCoverageReadinessMs,
                  failedTilesObserved,
                  retryRecovered,
                  resolutionSwitchesObserved,
                  notes,
                  diag,
                  localDiag,
                  resAcc,
                  profSnap,
                  snap,
                  pickingCheck: {
                    tested: pickingTested,
                    hitCount: pickingHitCount,
                    avgLatencyMs: pickingAvgLatencyMs,
                    sampleFeatureId,
                  },
                };
              },
              {
                scenarioId,
                originX,
                originZ,
                farX,
                farZ,
                spanX,
                panDurationMs,
                stationaryMs,
                zoomDurationMs,
                localMinZoom: opts.localMinZoom,
              }
            );

            const reqUrls = server.getRequestedTileUrls();
            const distinctResolutions = extractResolutionsFromUrls(reqUrls, tileSizeMeters);
            const fStats = computeSampleStatistics(scenarioEval.frameDurations);
            const diag = scenarioEval.diag;
            const localDiag = scenarioEval.localDiag;
            const resAcc = scenarioEval.resAcc;
            const events = (scenarioEval.profSnap?.events ?? []) as Array<{
              eventType: string;
              durationMs?: number;
            }>;
            const fetchEvents = events.filter((e) => e.eventType === 'fetch_complete');
            const attachEvents = events.filter((e) => e.eventType === 'attach');
            const framesProf = (scenarioEval.profSnap?.frames ?? []) as Array<{
              streamTickMs?: number;
            }>;
            const tickSamples = framesProf
              .map((f) => f.streamTickMs ?? 0)
              .filter((v) => Number.isFinite(v));
            const tickStats = computeSampleStatistics(tickSamples);
            const toMiB = (bytes: number | undefined) =>
              Number(((bytes ?? 0) / (1024 * 1024)).toFixed(3));
            const budgetMiBApplied =
              scenarioId === 'budget_pressure' ? opts.pressureBudgetMiB : opts.budgetMiB;
            const peaks = localDiag?.peaks;
            const endCpuBvhMiB = toMiB(resAcc?.totalMeasuredBytes);
            const endActiveGeoMiB = toMiB(resAcc?.activeGeometryBytes);
            const endRetainedMiB = toMiB(resAcc?.retainedInactiveTilesBytes);
            const endPendingDispMiB = toMiB(resAcc?.pendingDisposalBytes);
            const endEstGpuMiB = toMiB(resAcc?.totalEstimatedGpuBytes);

            const resourceBudgetsEnforced = Boolean(localDiag?.resourceBudgetsEnforced);
            const budgetStatusAtEnd = (localDiag?.budgetStatus ??
              (resourceBudgetsEnforced ? 'within_budget' : 'unbounded_legacy')) as LocalStreamingBudgetStatus;
            const budgetEnforcementEvictionsTotal = Number(
              localDiag?.budgetEnforcementEvictionsTotal ?? 0
            );
            const budgetPressureEventsTotal = Number(
              localDiag?.budgetPressureEventsTotal ?? 0
            );
            const impossibleBudgetEventsTotal = Number(
              localDiag?.impossibleBudgetEventsTotal ?? 0
            );
            const speculativeBackpressureObserved = Boolean(
              localDiag?.speculativeBackpressureObserved ?? resAcc?.speculativeBackpressureActive
            );
            const visibleCoverageExceedsBudgetObserved = Boolean(
              localDiag?.visibleCoverageExceedsBudgetObserved ??
                localDiag?.visibleCoverageExceedsBudget
            );

            const budgetOutcomes: LocalScenarioResult['budgetOutcomes'] = {
              classification: classifyLocalBudgetOutcome({
                resourceBudgetsEnforced,
                budgetStatusAtEnd,
                budgetEnforcementEvictionsTotal,
                budgetPressureEventsTotal,
                impossibleBudgetEventsTotal,
                speculativeBackpressureObserved,
                visibleCoverageExceedsBudgetObserved,
              }),
              budgetStatusAtEnd,
              resourceBudgetsEnforced,
              budgetEnforcementEvictionsTotal,
              budgetPressureEventsTotal,
              impossibleBudgetEventsTotal,
              speculativeBackpressureObserved,
              visibleCoverageExceedsBudgetObserved,
              oversizedPayloadAdmissionsTotal: Number(
                diag?.throughputPipeline?.oversizedPayloadAdmissionsTotal ?? 0
              ),
              observedBudgetPressureReasons: Array.isArray(
                localDiag?.observedBudgetPressureReasons
              )
                ? localDiag.observedBudgetPressureReasons.map(String)
                : localDiag?.budgetPressureReason
                  ? [String(localDiag.budgetPressureReason)]
                  : [],
            };

            const baseResult: Omit<LocalScenarioResult, 'validation'> = {
              scenarioId,
              variant,
              foliageEnabled,
              budgetMiBApplied,
              durationMs: Number(scenarioEval.durationMs.toFixed(1)),
              frameCount: scenarioEval.frameDurations.length,
              frameAvgMs: Number(fStats.mean.toFixed(2)),
              frameP50Ms: Number(fStats.median.toFixed(2)),
              frameP95Ms: Number(fStats.p95.toFixed(2)),
              frameP99Ms: Number(fStats.p99.toFixed(2)),
              frameMaxMs: Number(fStats.max.toFixed(2)),
              visibleCoverageReadinessMs:
                scenarioEval.visibleCoverageReadinessMs !== null
                  ? Number(scenarioEval.visibleCoverageReadinessMs.toFixed(1))
                  : null,
              visibleCoverageReadyAtEnd: Boolean(localDiag?.visibleCoverageReady),
              requestedVisibleTilesAtEnd: Number(localDiag?.requestedVisibleTiles ?? 0),
              loadedVisibleTilesAtEnd: Number(localDiag?.loadedVisibleTiles ?? 0),
              coldFetchesCompleted: fetchEvents.length,
              tilesAttached: attachEvents.length,
              tilesEvicted: Number(diag?.evictedTilesTotal ?? 0),
              tilesCancelled: Number(diag?.cancelledRequestsTotal ?? 0),
              cacheHits: Number(localDiag?.cacheHitsTotal ?? 0),
              cacheEvictions: Number(localDiag?.cacheEvictionsTotal ?? 0),
              workerJobsRetained: Number(
                diag?.throughputPipeline?.runningWorkerJobsRetainedAfterDemotionTotal ?? 0
              ),
              failedTilesObserved: scenarioEval.failedTilesObserved,
              retryRecovered: scenarioEval.retryRecovered,
              resolutionSwitchesObserved:
                scenarioEval.resolutionSwitchesObserved +
                (distinctResolutions.some((r) => r !== tileSizeMeters) ? 1 : 0),
              distinctResolutionsRequested: distinctResolutions,
              stageCostsMs: {
                streamTickAvgMs: Number(tickStats.mean.toFixed(3)),
                streamTickMaxMs: Number(tickStats.max.toFixed(3)),
                reconstructAvgMs: Number((diag?.avgReconstructMs ?? 0).toFixed(3)),
                decodeAvgMs: Number((diag?.avgDecodeMs ?? 0).toFixed(3)),
                fetchAvgMs: Number((diag?.avgFetchMs ?? 0).toFixed(3)),
                gpuUploadUnitsTotal: Number(
                  diag?.frameBudget?.gpuPreparer?.totalUnitsUploaded ?? 0
                ),
                deferredDisposedTilesTotal: Number(
                  diag?.frameBudget?.deferredDisposal?.totalDisposedTiles ?? 0
                ),
              },
              memoryAtEnd: {
                measuredCpuBvhMiB: endCpuBvhMiB,
                measuredActiveGeometryMiB: endActiveGeoMiB,
                measuredInstancedIndexMiB: toMiB(resAcc?.instancedSpatialIndexBytes),
                measuredStaticBvhMiB: toMiB(resAcc?.staticBvhBytes),
                measuredRetainedCacheMiB: endRetainedMiB,
                measuredPendingDisposalMiB: endPendingDispMiB,
                estimatedGpuMiB: endEstGpuMiB,
                speculativeBackpressureActive: Boolean(resAcc?.speculativeBackpressureActive),
                visibleCoverageExceedsBudget: Boolean(localDiag?.visibleCoverageExceedsBudget),
              },
              peakMemory: {
                peakCpuBvhMiB: Math.max(endCpuBvhMiB, toMiB(peaks?.peakMeasuredBytes)),
                peakActiveGeometryMiB: Math.max(
                  endActiveGeoMiB,
                  toMiB(peaks?.peakActiveGeometryBytes)
                ),
                peakRetainedCacheMiB: Math.max(
                  endRetainedMiB,
                  toMiB(peaks?.peakRetainedInactiveBytes)
                ),
                peakQueuedDecodedMiB: toMiB(peaks?.peakQueuedDecodedBytes),
                peakPendingDisposalMiB: Math.max(
                  endPendingDispMiB,
                  toMiB(peaks?.peakPendingDisposalBytes)
                ),
                peakEstimatedGpuMiB: Math.max(
                  endEstGpuMiB,
                  toMiB(peaks?.peakEstimatedGpuBytes)
                ),
                peakInFlightHttpMiB: toMiB(peaks?.peakInFlightHttpReservationBytes),
                peakRetrievedQueueMiB: toMiB(peaks?.peakRetrievedPayloadQueueBytes),
                peakWorkerPrepMiB: toMiB(peaks?.peakInFlightWorkerPreparationBytes),
                peakPreparedQueueMiB: toMiB(peaks?.peakPreparedPayloadQueueBytes),
              },
              peakQueueResidency: {
                peakLoadedTiles: Number(diag?.peakLoadedTiles ?? diag?.loadedTiles ?? 0),
                peakLoadingTiles: Number(diag?.peakLoadingTiles ?? diag?.loadingTiles ?? 0),
                peakQueuedTiles: Number(peaks?.peakQueuedTiles ?? 0),
                peakFetchingTiles: Number(peaks?.peakFetchingTiles ?? 0),
                peakRetrievedQueuedTiles: Number(peaks?.peakRetrievedQueuedTiles ?? 0),
                peakDecodingTiles: Number(peaks?.peakDecodingTiles ?? 0),
                peakReadyToCommitTiles: Number(peaks?.peakReadyToCommitTiles ?? 0),
                peakPendingDisposalTiles: Number(peaks?.peakPendingDisposalTiles ?? 0),
                peakCachedInactiveTiles: Number(peaks?.peakCachedInactiveTiles ?? 0),
              },
              budgetOutcomes,
              renderAtEnd: {
                drawCalls: Number(
                  scenarioEval.snap?.renderTelemetry?.calls ??
                    diag?.loadedDrawCallsEstimate ??
                    0
                ),
                triangles: Number(
                  scenarioEval.snap?.renderTelemetry?.triangles ??
                    diag?.loadedTriangles ??
                    0
                ),
                loadedTiles: Number(diag?.loadedTiles ?? 0),
                visibleWorldWidthMeters: localDiag?.visibleWorldWidthMeters ?? null,
                visibleWorldDepthMeters: localDiag?.visibleWorldDepthMeters ?? null,
                activeFoliageLod: String(diag?.activeFoliageLod ?? 'unknown'),
              },
              pickingCheck: scenarioEval.pickingCheck,
              notes: scenarioEval.notes,
            };

            results.push({
              ...baseResult,
              validation: evaluateLocalScenarioValidation(baseResult, tileSizeMeters),
            });
          }
        }
      }

      const validationSummary = {
        total: results.length,
        passed: results.filter((r) => r.validation.status === 'passed').length,
        failed: results.filter((r) => r.validation.status === 'failed').length,
        inconclusive: results.filter((r) => r.validation.status === 'inconclusive').length,
      };

      const report: LocalStreamingBaselineReport = {
        schemaVersion: 'tkt042-local-streaming-baseline-v2',
        generatedAtIso: new Date().toISOString(),
        datasetSource,
        datasetPath: opts.synthetic ? `synthetic-${tileSizeMeters}m-8x8` : indexPath,
        tileSizeMeters,
        gridCols: activeMeta.gridCols,
        gridRows: activeMeta.gridRows,
        totalTiles: activeTiles.length,
        nonEmptyTiles: nonEmptyTilesList.length,
        preloadMarginMeters: opts.preloadMarginMeters,
        retainMarginMeters: opts.retainMarginMeters,
        localMinZoom: opts.localMinZoom,
        localMaxZoom: opts.localMaxZoom,
        budgetMiB: opts.budgetMiB,
        pressureBudgetMiB: opts.pressureBudgetMiB,
        viewport: {
          width: opts.viewportWidth,
          height: opts.viewportHeight,
          deviceScaleFactor: 1,
        },
        themeId: opts.themeId,
        gpuVendor: gpuInfo.gpuVendor,
        gpuRenderer: gpuInfo.gpuRenderer,
        isSoftwareRenderer: isSoftware,
        softwareRendererWarning: isSoftware
          ? 'Headless software WebGL (SwiftShader) detected. Results validate deterministic pipeline behavior and relative variant characteristics; do not use SwiftShader frame times for hardware GPU acceptance.'
          : null,
        variantsEvaluated: opts.variants,
        scenariosEvaluated: opts.scenarios,
        validationSummary,
        visibleWorldDimensionsTable: computeVisibleWorldDimensionsTable(
          [opts.localMinZoom, 0.35, 0.5, 1.0, 2.0, 4.0, opts.localMaxZoom],
          REFERENCE_TEST_VIEWPORTS
        ),
        results,
      };

      fs.mkdirSync(path.dirname(opts.outputPath), { recursive: true });
      fs.writeFileSync(opts.outputPath, JSON.stringify(report, null, 2));
      fs.mkdirSync(path.dirname(opts.markdownPath), { recursive: true });
      fs.writeFileSync(opts.markdownPath, formatLocalStreamingMarkdown(report));
      return report;
    } finally {
      await browser.close();
    }
  } finally {
    await server.close();
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
}

const isMainModule =
  process.argv[1] &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isMainModule) {
  (async () => {
    const cli = parseLocalStreamingBenchmarkCli();
    const report = await runLocalSingleResBenchmark(cli);
    console.log(
      `[TKT-042] Local single-resolution baseline complete (${report.validationSummary.passed}/${report.validationSummary.total} passed, ${report.validationSummary.failed} failed, ${report.validationSummary.inconclusive} inconclusive).`
    );
    console.log(`JSON: ${cli.outputPath}`);
    console.log(`Markdown: ${cli.markdownPath}`);
    if (report.validationSummary.failed > 0) {
      console.error(
        `[TKT-042] ${report.validationSummary.failed} scenario run(s) failed validation.`
      );
      process.exit(1);
    }
  })().catch((err) => {
    console.error('[TKT-042] Benchmark failed:', err);
    process.exit(1);
  });
}
