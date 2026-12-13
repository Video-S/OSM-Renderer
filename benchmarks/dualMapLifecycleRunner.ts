/**
 * Reproducible Dual-Map Navigation & Resource Lifecycle Benchmark Runner (TKT-044)
 *
 * Evaluates integrated Local 3D <-> Regional 2D mode transitions under strict
 * air-gapped conditions (all non-localhost requests aborted and audited):
 * - Initial Local 3D startup & readiness (`local_single_resolution` default)
 * - Explicit Local 3D -> Regional 2D switch & outgoing renderer disposal verification
 * - Regional 2D -> Local 3D distant destination handoff:
 *     * Coordinate accuracy (`EPSG:25832` UTM <-> Local `+X East, +Z South`)
 *     * Zero intervening tile fetches around origin / previous location
 *     * Coverage-based readiness (`ready` / `valid_empty`)
 * - Rapid mid-load toggle & destination replacement cancellation stability
 * - Repeated transition loop (N cycles) measuring transition latency, network transfer,
 *   accounted tiles/chunks, WebGL `gl.info` counters, post-transition frame pacing,
 *   settled JS heap, and diagnostic post-GC JS heap (CDP `HeapProfiler.collectGarbage`)
 * - Optional apples-to-apples A/B comparison between `full_release` (default reference)
 *   and opt-in `bounded_warm_cache`.
 *
 * NOTE: Chromium JS heap and WebGL `gl.info` counters measure JavaScript object retention
 * and tracked Three.js allocations only; they do NOT prove total OS/browser/GPU driver
 * memory release.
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
import {
  createRegionalMosaicHttpHandler,
  resolveRegionalMosaicIndexPath,
} from '../src/server/tiles/RegionalMosaicHttpHandler';
import {
  createRegionalVectorMapHttpHandler,
  resolveRegionalVectorMapPath,
} from '../src/server/regionalMap/RegionalVectorMapHttpHandler';
import { writeSyntheticRegionalVectorMapPack } from '../src/server/regionalMap/RegionalVectorMapBuilder';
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
import { formatTileId } from '../src/world/tiling/TileGrid';
import { EPSG_25832_CODE, utm32NToGeo } from '../src/world/tiling/RegionalProjection';
import {
  utmToLocalWorldForOrigin,
  type DualMapTransitionPolicy,
} from '../src/world/dualMap/DualMapNavigationContract';
import {
  formatRegionalChunkKey,
  type RegionalDestinationHandoff,
  type RegionalVectorMapManifest,
} from '../src/world/regionalMap/RegionalVectorMapContract';
import type { InspectableFeatureInfo } from '../src/types/MapFeature';

export type DualMapBenchmarkPolicySelection = DualMapTransitionPolicy | 'both';

export const DEFAULT_STREAMING_QUIESCENCE_TIMEOUT_MS = 10_000;
export const DEFAULT_STREAMING_QUIESCENCE_POLL_INTERVAL_MS = 50;

export interface DualMapBenchmarkCli {
  mosaicPath: string | null;
  vectorPackPath: string | null;
  synthetic: boolean;
  policySelection: DualMapBenchmarkPolicySelection;
  cycles: number;
  viewportWidth: number;
  viewportHeight: number;
  gpuBackend: ChromiumGpuBackend;
  quiescenceTimeoutMs: number;
  outputJsonPath: string;
  outputMdPath: string;
}

export interface DualMapHeapMeasurement {
  settledJsHeapMiB: number | null;
  diagnosticPostGcJsHeapMiB: number | null;
}

export interface DualMapFramePacingMeasurement {
  sampleCount: number;
  avgMs: number;
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
}

export interface StreamingQuiescenceResult {
  quiesced: boolean;
  timedOut: boolean;
  diagnosticsAvailable: boolean;
  elapsedMs: number;
  pollCount: number;
  initialLoadedTiles: number | null;
  initialPendingTiles: number | null;
  initialFailedTiles: number | null;
  finalLoadedTiles: number | null;
  finalPendingTiles: number | null;
  finalFailedTiles: number | null;
  finalGeometries: number | null;
  finalTextures: number | null;
  failureReason: string | null;
}

export interface DualMapCycleSample {
  cycleIndex: number;
  localToRegionalMs: number;
  regionalToLocalMs: number;
  regionalReadinessStatus: string;
  localReadinessStatus: string;
  destinationTileId: string;
  destinationUtm: [number, number];
  arrivalErrorMeters: number;
  localTileRequests: number;
  regionalRequests: number;
  transferBytes: number;
  regionalHeap: DualMapHeapMeasurement;
  localHeap: DualMapHeapMeasurement;
  localWebGlGeometries: number | null;
  localWebGlTextures: number | null;
  localDiagnosticsAvailable: boolean;
  localLoadedTilesAtReadiness: number | null;
  localPendingTilesAtReadiness: number | null;
  localFailedTilesAtReadiness: number | null;
  streamingQuiescenceMs: number | null;
  streamingQuiesced: boolean;
  streamingQuiescenceTimedOut: boolean;
  streamingQuiescencePollCount: number;
  streamingQuiescenceFailureReason: string | null;
  localLoadedTiles: number | null;
  localPendingTiles: number | null;
  localFailedTiles: number | null;
  mountedCanvasCountRegional: number;
  mountedCanvasCountLocal: number;
  postLocalFramePacing: DualMapFramePacingMeasurement;
}

export interface DualMapDenseUrbanLifecycleResult {
  chunkKey: string;
  chunkFeatureCount: number;
  destinationTileId: string;
  destinationUtm: [number, number];
  urbanZoomResolutionMetersPerPx: number;
  urbanRegionalLoadedDetailChunks: number;
  urbanRegionalLoadedFeatures: number;
  urbanRegionalFailedLayers: string[];
  urbanRegionalHeap: DualMapHeapMeasurement;
  regionalToLocalMs: number;
  localReadinessStatus: string;
  localArrivalErrorMeters: number;
  localRequestedTileIds: string[];
  localInterveningTileIds: string[];
  localDiagnosticsAvailable: boolean;
  localLoadedTilesAtReadiness: number | null;
  localPendingTilesAtReadiness: number | null;
  localFailedTilesAtReadiness: number | null;
  streamingQuiescenceMs: number | null;
  streamingQuiesced: boolean;
  streamingQuiescenceTimedOut: boolean;
  localLoadedTiles: number | null;
  localPendingTiles: number | null;
  localFailedTiles: number | null;
  localWebGlGeometries: number | null;
  localWebGlTextures: number | null;
  localHeap: DualMapHeapMeasurement;
  outgoingRegionalDisposedInLocal: boolean;
  ordinaryPanOverlayShown: boolean;
  ordinaryPanReadinessAfter: string;
  ordinaryPanDistanceMeters: number;
  localToRegionalMs: number;
  returnRegionalReadinessStatus: string;
  outgoingLocalDisposedInRegional: boolean;
  postZoomOutOverviewResolutionMetersPerPx: number;
  postZoomOutDetailChunkCount: number;
  postZoomOutLoadedChunkCount: number;
  postZoomOutInactiveReleaseCount: number;
  postZoomOutRegionalHeap: DualMapHeapMeasurement;
}

export interface DualMapPolicyRunResult {
  policy: DualMapTransitionPolicy;
  initialLocalStartupMs: number;
  initialLocalReadinessStatus: string;
  initialLocalDiagnosticsAvailable: boolean;
  initialLocalLoadedTiles: number | null;
  initialLocalPendingTiles: number | null;
  initialLocalHeap: DualMapHeapMeasurement;
  initialLocalWebGlGeometries: number | null;
  initialLocalWebGlTextures: number | null;
  initialSwitchToRegionalMs: number;
  initialRegionalReadinessStatus: string;
  initialRegionalHeap: DualMapHeapMeasurement;
  distantHandoff: {
    originUtm: [number, number];
    destinationUtm: [number, number];
    destinationTileId: string;
    distanceMeters: number;
    transitionMs: number;
    arrivalErrorMeters: number;
    readinessStatus: string;
    diagnosticsAvailable: boolean;
    loadedTilesAtReadiness: number | null;
    pendingTilesAtReadiness: number | null;
    failedTilesAtReadiness: number | null;
    streamingQuiescenceMs: number | null;
    streamingQuiesced: boolean;
    streamingQuiescenceTimedOut: boolean;
    loadedTiles: number | null;
    pendingTiles: number | null;
    failedTiles: number | null;
    requestedTileIds: string[];
    interveningTileIds: string[];
    interveningTileCount: number;
    transferBytes: number;
    postArrivalFramePacing: DualMapFramePacingMeasurement;
    heapAfter: DualMapHeapMeasurement;
    webGlGeometries: number | null;
    webGlTextures: number | null;
  };
  denseUrbanLifecycle: DualMapDenseUrbanLifecycleResult;
  rapidToggleCancellation: {
    finalMode: string;
    finalStatus: string;
    finalDestinationUtm: [number, number] | null;
    expectedDestinationUtm: [number, number];
    arrivalErrorMeters: number;
    cancelledHistoryEntries: number;
    mountedCanvasCount: number;
    settleMs: number;
  };
  cycles: DualMapCycleSample[];
  summary: {
    medianLocalToRegionalMs: number;
    medianRegionalToLocalMs: number;
    p95LocalToRegionalMs: number;
    p95RegionalToLocalMs: number;
    medianStreamingQuiescenceMs: number;
    maxStreamingQuiescenceMs: number;
    maxPendingTilesAtCycleReadiness: number | null;
    peakSettledJsHeapMiB: number | null;
    peakPostGcJsHeapMiB: number | null;
    firstCycleLocalPostGcMiB: number | null;
    lastCycleLocalPostGcMiB: number | null;
    steadyStateLocalPostGcDriftMiB: number | null;
    firstCycleRegionalPostGcMiB: number | null;
    lastCycleRegionalPostGcMiB: number | null;
    steadyStateRegionalPostGcDriftMiB: number | null;
    avgTransferBytesPerCycle: number;
    warmCacheHits: number;
    warmCacheMisses: number;
    warmCacheEvictions: number;
    warmCacheRetainedTileCount: number;
    warmCacheRetainedBytes: number;
  };
  validation: {
    passed: boolean;
    checks: {
      singleRendererMountedEveryStep: boolean;
      localDiagnosticsAvailableEveryStep: boolean;
      allTransitionsGeographicallyReady: boolean;
      zeroExternalNetworkRequests: boolean;
      zeroPageOrConsoleErrors: boolean;
      distantDestinationAccurate: boolean;
      zeroInterveningTilesOnDistantHandoff: boolean;
      denseUrbanLifecycleAndInactiveCleanup: boolean;
      ordinaryLocalPanRemainsNonBlocking: boolean;
      rapidCancellationSettledCleanly: boolean;
      zeroPendingTilesAfterSettledCycles: boolean;
      localCameraRestoredOnOrdinaryReturn: boolean;
    };
    failures: string[];
  };
  externalRequestsAttempted: string[];
  consoleErrors: string[];
  pageErrors: string[];
}

export interface DualMapBenchmarkReport {
  schemaVersion: 'tkt044-dual-map-lifecycle-v1';
  generatedAtIso: string;
  datasetMode: 'synthetic' | 'local_files';
  mosaicPath: string;
  vectorPackPath: string;
  viewport: { width: number; height: number };
  gpuRenderer: string | null;
  isSoftwareWebGL: boolean;
  cyclesPerPolicy: number;
  streamingQuiescenceTimeoutMs: number;
  measurementDisclaimer: string;
  runs: DualMapPolicyRunResult[];
  comparison?: {
    fullReleaseMedianReturnMs: number;
    warmCacheMedianReturnMs: number;
    returnLatencyDeltaMs: number;
    returnLatencyDeltaPct: number | null;
    fullReleaseAvgCycleTransferBytes: number;
    warmCacheAvgCycleTransferBytes: number;
    fullReleaseLastLocalPostGcMiB: number | null;
    warmCacheLastLocalPostGcMiB: number | null;
  };
}

export function parseDualMapBenchmarkCli(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd()
): DualMapBenchmarkCli {
  let mosaicPath: string | null = env.OVERIJSSEL_REGIONAL_MOSAIC_PATH
    ? path.resolve(cwd, env.OVERIJSSEL_REGIONAL_MOSAIC_PATH)
    : null;
  let vectorPackPath: string | null = env.OVERIJSSEL_REGIONAL_VECTOR_MAP_PATH
    ? path.resolve(cwd, env.OVERIJSSEL_REGIONAL_VECTOR_MAP_PATH)
    : null;
  let synthetic = false;
  let policySelection: DualMapBenchmarkPolicySelection = 'both';
  let cycles = 6;
  let viewportWidth = 1280;
  let viewportHeight = 720;
  let gpuBackend: ChromiumGpuBackend = 'auto';
  let quiescenceTimeoutMs = DEFAULT_STREAMING_QUIESCENCE_TIMEOUT_MS;
  let outputJsonPath = path.resolve(cwd, 'benchmarks/results/tkt044-dual-map-lifecycle.json');
  let outputMdPath = path.resolve(cwd, 'benchmarks/results/tkt044-dual-map-lifecycle.md');

  const nextVal = (idx: number, flag: string): { value: string; nextIdx: number } => {
    const arg = argv[idx];
    const eq = arg.indexOf('=');
    if (eq >= 0) {
      return { value: arg.slice(eq + 1), nextIdx: idx };
    }
    const val = argv[idx + 1];
    if (val === undefined) {
      throw new Error(`Missing value for CLI flag ${flag}`);
    }
    return { value: val, nextIdx: idx + 1 };
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--synthetic') {
      synthetic = true;
    } else if (arg === '--mosaic' || arg.startsWith('--mosaic=')) {
      const { value, nextIdx } = nextVal(i, '--mosaic');
      i = nextIdx;
      mosaicPath = path.resolve(cwd, value);
    } else if (arg === '--vector-pack' || arg.startsWith('--vector-pack=')) {
      const { value, nextIdx } = nextVal(i, '--vector-pack');
      i = nextIdx;
      vectorPackPath = path.resolve(cwd, value);
    } else if (arg === '--policy' || arg.startsWith('--policy=')) {
      const { value, nextIdx } = nextVal(i, '--policy');
      i = nextIdx;
      const norm = value.trim().toLowerCase();
      if (norm === 'full_release' || norm === 'bounded_warm_cache' || norm === 'both') {
        policySelection = norm;
      } else {
        throw new Error(
          `Invalid --policy value "${value}". Expected full_release, bounded_warm_cache, or both.`
        );
      }
    } else if (arg === '--cycles' || arg.startsWith('--cycles=')) {
      const { value, nextIdx } = nextVal(i, '--cycles');
      i = nextIdx;
      const parsed = Number(value);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 50) {
        throw new Error(`Invalid --cycles value "${value}". Expected integer 1..50.`);
      }
      cycles = parsed;
    } else if (arg === '--viewport' || arg.startsWith('--viewport=')) {
      const { value, nextIdx } = nextVal(i, '--viewport');
      i = nextIdx;
      const m = /^(\d+)x(\d+)$/i.exec(value.trim());
      if (!m) {
        throw new Error(`Invalid --viewport value "${value}". Expected WxH (e.g. 1280x720).`);
      }
      viewportWidth = Number(m[1]);
      viewportHeight = Number(m[2]);
    } else if (arg === '--gpu-backend' || arg.startsWith('--gpu-backend=')) {
      const { value, nextIdx } = nextVal(i, '--gpu-backend');
      i = nextIdx;
      gpuBackend = parseChromiumGpuBackend(value);
    } else if (
      arg === '--quiescence-timeout-ms' ||
      arg.startsWith('--quiescence-timeout-ms=')
    ) {
      const { value, nextIdx } = nextVal(i, '--quiescence-timeout-ms');
      i = nextIdx;
      const parsed = Number(value);
      if (!Number.isFinite(parsed) || parsed < 0 || parsed > 120_000) {
        throw new Error(
          `Invalid --quiescence-timeout-ms value "${value}". Expected integer 0..120000.`
        );
      }
      quiescenceTimeoutMs = Math.round(parsed);
    } else if (
      arg === '--output-json' ||
      arg.startsWith('--output-json=') ||
      arg === '--output' ||
      arg.startsWith('--output=')
    ) {
      const { value, nextIdx } = nextVal(i, '--output-json');
      i = nextIdx;
      outputJsonPath = path.resolve(cwd, value);
    } else if (
      arg === '--output-md' ||
      arg.startsWith('--output-md=') ||
      arg === '--markdown' ||
      arg.startsWith('--markdown=')
    ) {
      const { value, nextIdx } = nextVal(i, '--output-md');
      i = nextIdx;
      outputMdPath = path.resolve(cwd, value);
    }
  }

  return {
    mosaicPath,
    vectorPackPath,
    synthetic,
    policySelection,
    cycles,
    viewportWidth,
    viewportHeight,
    gpuBackend,
    quiescenceTimeoutMs,
    outputJsonPath,
    outputMdPath,
  };
}

function makeBenchHandoff(params: {
  utm: [number, number];
  tx: number;
  ty: number;
  tileId: string;
  tileSizeMeters: number;
  originUtm: [number, number];
  snapshotId: string;
  sourceSha256: string;
  selectedFeatureId: string;
  selectedFeatureName: string;
  osmId: number;
}): RegionalDestinationHandoff {
  const [lon, lat] = utm32NToGeo(params.utm[0], params.utm[1]);
  const [worldX, worldZ] = utmToLocalWorldForOrigin(
    params.utm[0],
    params.utm[1],
    params.originUtm[0],
    params.originUtm[1]
  );
  return {
    source: 'regional_vector_map',
    regionId: 'benchmark',
    snapshotId: params.snapshotId,
    sourceSha256: params.sourceSha256,
    projectionId: EPSG_25832_CODE,
    utmEasting: params.utm[0],
    utmNorthing: params.utm[1],
    lon,
    lat,
    worldX,
    worldZ,
    tileSizeMeters: params.tileSizeMeters,
    tx: params.tx,
    ty: params.ty,
    tileId: params.tileId,
    withinRegionGrid: true,
    withinOverijsselExtract: true,
    selectedFeatureId: params.selectedFeatureId,
    selectedFeatureName: params.selectedFeatureName,
    selectedFeatureKind: 'landmark',
    osmType: 'node',
    osmId: params.osmId,
  };
}

function makeBoxGeometry(
  cx: number,
  cy: number,
  cz: number,
  sx: number,
  sy: number,
  sz: number
): {
  positions: Float32Array;
  normals: Float32Array;
  uvs: Float32Array;
  indices: Uint16Array;
} {
  const g = new THREE.BoxGeometry(sx, sy, sz);
  g.translate(cx, cy, cz);
  const positions = new Float32Array(g.attributes.position.array as Float32Array);
  const normals = new Float32Array(g.attributes.normal.array as Float32Array);
  const uvs = new Float32Array(g.attributes.uv.array as Float32Array);
  const indices = new Uint16Array(g.index!.array as Uint16Array);
  g.dispose();
  return { positions, normals, uvs, indices };
}

function buildSyntheticLocalTilePayload(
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

  const offsets: Array<[number, number]> = [
    [-180, -180],
    [180, -180],
    [-180, 180],
    [180, 180],
  ];

  for (let i = 0; i < offsets.length; i += 1) {
    const [ox, oz] = offsets[i];
    const h = 10 + (Math.abs(tx * 7 + ty * 13 + i * 5) % 4) * 4;
    const box = makeBoxGeometry(ox, h * 0.5, oz, 36, h, 28);
    const bvh = buildTileLocalBvh(box.positions, box.indices);
    const triCount = box.indices.length / 3;
    const infoIdx = featureInfos.length;
    featureInfos.push({
      id: `way/syn_bldg_${tx}_${ty}_${i}`,
      sourceFeatureId: `way/syn_bldg_${tx}_${ty}_${i}`,
      category: 'Building',
      cartoLabel: 'Building',
      primaryTag: 'building=yes',
      subtype: 'yes',
      name: `Synthetic Block ${tx},${ty} #${i + 1}`,
      type: 'yes',
      height: h,
      osmTags: { building: 'yes' },
    });
    totalVertices += box.positions.length / 3;
    totalTriangles += triCount;

    meshes.push({
      layer: 'buildings',
      name: `syn_bldg_${tx}_${ty}_${i}`,
      materialSlotKeys: ['building:default:roof'],
      renderOrder: 10,
      flags:
        TILE_MESH_FLAG_VISIBLE |
        TILE_MESH_FLAG_CAST_SHADOW |
        TILE_MESH_FLAG_RECEIVE_SHADOW |
        TILE_MESH_FLAG_HAS_BVH,
      localPositionOffset: [0, 0, 0],
      bboxMin: [ox - 18, 0, oz - 14],
      bboxMax: [ox + 18, h, oz + 14],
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
    totalDrawCalls: meshes.length,
    renderedFeaturesCount: featureInfos.length,
    forestTreesCount: 0,
    sleeper3DBoxCount: 0,
    railwayRenderSource: 'graph-R+',
    byteLength: 0,
    featureInfos,
    meshes,
    instancedBatches: [],
  };
}

function createSyntheticDualMapDatasets(): {
  tmpDir: string;
  mosaicIndexPath: string;
  vectorPackPath: string;
} {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tkt044-dual-map-bench-'));
  const shardsDir = path.join(tmpDir, 'shards');
  fs.mkdirSync(shardsDir, { recursive: true });

  const tileSizeMeters = 1024;
  const cfg: RegionalMosaicConfig = {
    name: 'synthetic-tkt044-1024m',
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
      createdAtIso: '2026-12-13T00:00:00.000Z',
    };

    const writer = new TilePackSqliteWriter(absPath, initialMeta);
    const batchItems: Array<{ manifest: TileManifestEntry; compressedPayload: Uint8Array }> = [];
    for (const tile of grid.tiles) {
      const tileCenterX = (tile.localBounds.minX + tile.localBounds.maxX) * 0.5;
      const tileCenterZ = (tile.localBounds.minZ + tile.localBounds.maxZ) * 0.5;
      const payload = buildSyntheticLocalTilePayload(
        tile.tx,
        tile.ty,
        tileCenterX,
        tileCenterZ,
        tileSizeMeters
      );
      const raw = encodeDecodedTilePayloadToBinary(payload);
      const compressed = deflateTilePayload(raw);
      const half = tileSizeMeters * 0.5;
      batchItems.push({
        manifest: {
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
        },
        compressedPayload: compressed,
      });
    }
    writer.writeTileBatch(batchItems);
    writer.finalize('2026-12-13T00:00:01.000Z');
    shardEntries.push({ id: shard.id, file: relPath });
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

  const vectorPackPath = path.join(tmpDir, 'synthetic-twente-pilot.rvmap.sqlite');
  writeSyntheticRegionalVectorMapPack({
    outPath: vectorPackPath,
    preset: 'twente-pilot',
    force: true,
  });

  return { tmpDir, mosaicIndexPath, vectorPackPath };
}

interface DualMapBenchmarkServerHandle {
  baseUrl: string;
  resetRequestLog: () => void;
  getRequestSnapshot: () => {
    tileUrls: string[];
    regionalUrls: string[];
    totalBytes: number;
  };
  close: () => Promise<void>;
}

async function startDualMapBenchmarkServer(params: {
  mosaicPath: string;
  vectorPackPath: string;
  allowSyntheticVectorPack: boolean;
}): Promise<DualMapBenchmarkServerHandle> {
  const app = express();
  app.use(express.json());

  const tileUrls: string[] = [];
  const regionalUrls: string[] = [];
  let totalBytes = 0;

  const regionalMosaicController = createRegionalMosaicHttpHandler({
    indexPath: params.mosaicPath,
    allowCustomSnapshot: false,
  });
  const regionalVectorMapController = createRegionalVectorMapHttpHandler({
    packPath: params.vectorPackPath,
    allowSyntheticFallback: params.allowSyntheticVectorPack,
    allowSyntheticPack: params.allowSyntheticVectorPack,
  });

  const trackResponseBytes = (
    res: express.Response,
    bucket: 'tile' | 'regional' | 'other',
    url: string
  ) => {
    if (bucket === 'tile') tileUrls.push(url);
    if (bucket === 'regional') regionalUrls.push(url);
    const origSetHeader = res.setHeader.bind(res);
    res.setHeader = ((name: string, value: number | string | readonly string[]) => {
      if (name.toLowerCase() === 'cache-control') {
        return origSetHeader(name, 'no-store');
      }
      return origSetHeader(name, value);
    }) as typeof res.setHeader;
    origSetHeader('Cache-Control', 'no-store');

    const origSend = res.send.bind(res);
    res.send = ((body?: unknown) => {
      if (Buffer.isBuffer(body)) {
        totalBytes += body.byteLength;
      } else if (body instanceof Uint8Array) {
        totalBytes += body.byteLength;
      } else if (typeof body === 'string') {
        totalBytes += Buffer.byteLength(body, 'utf-8');
      }
      return origSend(body as any);
    }) as typeof res.send;
  };

  app.get('/api/tiles-region/manifest', (req, res) => {
    trackResponseBytes(res, 'other', req.originalUrl);
    void regionalMosaicController.manifestHandler(req, res);
  });
  const handleTile = (req: express.Request, res: express.Response) => {
    trackResponseBytes(res, 'tile', req.originalUrl);
    void regionalMosaicController.tilePayloadHandler(req, res);
  };
  app.get('/api/tiles-region/r/:tileSizeMeters/:lod/:tx/:ty', handleTile);
  app.get('/api/tiles-region/r/:tileSizeMeters/:snapshotId/:schemaVersion/:lod/:tx/:ty', handleTile);
  app.get('/api/tiles-region/:lod/:tx/:ty', handleTile);
  app.get('/api/tiles-region/:snapshotId/:schemaVersion/:lod/:tx/:ty', handleTile);

  app.get('/api/regional-map/manifest', (req, res) => {
    trackResponseBytes(res, 'regional', req.originalUrl);
    void regionalVectorMapController.manifestHandler(req, res);
  });
  app.get('/api/regional-map/layers/:layerId', (req, res) => {
    trackResponseBytes(res, 'regional', req.originalUrl);
    void regionalVectorMapController.layerHandler(req, res);
  });
  app.get('/api/regional-map/layers/:layerId/chunks/:cx/:cy', (req, res) => {
    trackResponseBytes(res, 'regional', req.originalUrl);
    void regionalVectorMapController.chunkHandler(req, res);
  });

  const httpServer = http.createServer(app);
  const prevDisableHmr = process.env.DISABLE_HMR;
  process.env.DISABLE_HMR = 'true';
  const vite: ViteDevServer = await createViteServer({
    server: {
      middlewareMode: true,
      hmr: false,
      ws: false,
    },
    appType: 'spa',
    logLevel: 'error',
  });
  if (prevDisableHmr === undefined) {
    delete process.env.DISABLE_HMR;
  } else {
    process.env.DISABLE_HMR = prevDisableHmr;
  }
  app.use(vite.middlewares);

  await new Promise<void>((resolve) => {
    httpServer.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = httpServer.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind ephemeral benchmark server address.');
  }

  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    resetRequestLog: () => {
      tileUrls.length = 0;
      regionalUrls.length = 0;
      totalBytes = 0;
    },
    getRequestSnapshot: () => ({
      tileUrls: [...tileUrls],
      regionalUrls: [...regionalUrls],
      totalBytes,
    }),
    close: async () => {
      regionalMosaicController.close();
      regionalVectorMapController.close();
      await vite.close();
      await new Promise<void>((resolve, reject) =>
        httpServer.close((err) => (err ? reject(err) : resolve()))
      );
    },
  };
}

function parseTileCoordsFromUrl(url: string): { tx: number; ty: number; tileId: string } | null {
  const m = /\/(-?\d+)\/(-?\d+)(?:\?.*)?$/.exec(url);
  if (!m) return null;
  const tx = Number(m[1]);
  const ty = Number(m[2]);
  if (!Number.isInteger(tx) || !Number.isInteger(ty)) return null;
  return { tx, ty, tileId: formatTileId(tx, ty) };
}

function selectBenchmarkDestinations(manifest: {
  metadata: TilePackMetadata;
  tiles: TileManifestEntry[];
}): {
  originUtm: [number, number];
  distantA: { tx: number; ty: number; tileId: string; utm: [number, number] };
  distantB: { tx: number; ty: number; tileId: string; utm: [number, number] };
} {
  const originE = manifest.metadata.studyOriginEasting;
  const originN = manifest.metadata.studyOriginNorthing;
  const tileSize = manifest.metadata.tileSizeMeters;
  const nonEmpty = manifest.tiles.filter((t) => !t.isEmpty);
  if (nonEmpty.length === 0) {
    throw new Error('Local mosaic manifest contains zero non-empty tiles.');
  }

  const minTx = manifest.metadata.minTx;
  const maxTx = manifest.metadata.maxTx;
  const minTy = manifest.metadata.minTy;
  const maxTy = manifest.metadata.maxTy;

  const candidates = nonEmpty.map((t) => {
    const utmE = (t.minEasting + t.maxEasting) * 0.5;
    const utmN = (t.minNorthing + t.maxNorthing) * 0.5;
    const dist = Math.hypot(utmE - originE, utmN - originN);
    const isInterior = t.tx > minTx && t.tx < maxTx && t.ty > minTy && t.ty < maxTy;
    return { t, utmE, utmN, dist, isInterior };
  });

  const farInterior = candidates
    .filter((c) => c.isInterior && c.dist >= tileSize * 2.5)
    .sort((a, b) => b.dist - a.dist);
  const farAny = candidates
    .filter((c) => c.dist >= tileSize * 2.0)
    .sort((a, b) => b.dist - a.dist);
  const poolA = farInterior.length > 0 ? farInterior : farAny.length > 0 ? farAny : candidates;
  const pickA = poolA[0];

  const poolB = (farInterior.length > 1 ? farInterior : poolA)
    .filter((c) => !(c.t.tx === pickA.t.tx && c.t.ty === pickA.t.ty))
    .sort(
      (a, b) =>
        Math.hypot(b.utmE - pickA.utmE, b.utmN - pickA.utmN) -
        Math.hypot(a.utmE - pickA.utmE, a.utmN - pickA.utmN)
    );
  const pickB = poolB[0] ?? pickA;

  return {
    originUtm: [originE, originN],
    distantA: {
      tx: pickA.t.tx,
      ty: pickA.t.ty,
      tileId: formatTileId(pickA.t.tx, pickA.t.ty),
      utm: [pickA.utmE, pickA.utmN],
    },
    distantB: {
      tx: pickB.t.tx,
      ty: pickB.t.ty,
      tileId: formatTileId(pickB.t.tx, pickB.t.ty),
      utm: [pickB.utmE, pickB.utmN],
    },
  };
}

export interface DenseUrbanBenchmarkTarget {
  chunkKey: string;
  chunkFeatureCount: number;
  tx: number;
  ty: number;
  tileId: string;
  utm: [number, number];
}

export function selectDenseUrbanDestination(
  localManifest: { metadata: TilePackMetadata; tiles: TileManifestEntry[] },
  regionalManifest: RegionalVectorMapManifest
): DenseUrbanBenchmarkTarget {
  const detailLayer = regionalManifest.layers.find((l) => l.layerId === 'buildings_detail');
  if (!detailLayer || !detailLayer.chunkSizeMeters || !detailLayer.availableChunks?.length) {
    throw new Error(
      'Regional vector map manifest does not contain non-empty chunked buildings_detail metadata for the dense urban lifecycle scenario.'
    );
  }
  const chunkSize = detailLayer.chunkSizeMeters;
  const nonEmptyLocal = localManifest.tiles.filter((t) => !t.isEmpty);
  if (nonEmptyLocal.length === 0) {
    throw new Error('Local mosaic manifest contains zero non-empty tiles.');
  }

  // Sort chunks by descending building detail feature count and pick the densest chunk
  // that overlaps at least one non-empty local mosaic tile.
  const sortedChunks = [...detailLayer.availableChunks].sort((a, b) => b[2] - a[2]);
  for (const [cx, cy, featureCount] of sortedChunks) {
    if (featureCount <= 0) continue;
    const minE = cx * chunkSize;
    const maxE = (cx + 1) * chunkSize;
    const minN = cy * chunkSize;
    const maxN = (cy + 1) * chunkSize;
    const centerE = (minE + maxE) * 0.5;
    const centerN = (minN + maxN) * 0.5;

    const overlappingTiles = nonEmptyLocal
      .filter((t) => {
        const tE = (t.minEasting + t.maxEasting) * 0.5;
        const tN = (t.minNorthing + t.maxNorthing) * 0.5;
        return tE >= minE && tE <= maxE && tN >= minN && tN <= maxN;
      })
      .sort((a, b) => {
        const da = Math.hypot(
          (a.minEasting + a.maxEasting) * 0.5 - centerE,
          (a.minNorthing + a.maxNorthing) * 0.5 - centerN
        );
        const db = Math.hypot(
          (b.minEasting + b.maxEasting) * 0.5 - centerE,
          (b.minNorthing + b.maxNorthing) * 0.5 - centerN
        );
        return da - db;
      });

    if (overlappingTiles.length > 0) {
      const tile = overlappingTiles[0];
      return {
        chunkKey: formatRegionalChunkKey(cx, cy),
        chunkFeatureCount: featureCount,
        tx: tile.tx,
        ty: tile.ty,
        tileId: formatTileId(tile.tx, tile.ty),
        utm: [(tile.minEasting + tile.maxEasting) * 0.5, (tile.minNorthing + tile.maxNorthing) * 0.5],
      };
    }
  }

  throw new Error(
    'No buildings_detail chunk in the regional vector pack overlaps a non-empty tile in the local mosaic.'
  );
}

async function sampleHeapMiB(
  page: any,
  cdp: any
): Promise<DualMapHeapMeasurement> {
  const readMiB = async (): Promise<number | null> =>
    page.evaluate(() => {
      const mem = (performance as any).memory;
      if (!mem || typeof mem.usedJSHeapSize !== 'number') return null;
      return Number((mem.usedJSHeapSize / (1024 * 1024)).toFixed(2));
    });

  const settledJsHeapMiB = await readMiB();
  let diagnosticPostGcJsHeapMiB: number | null = null;
  if (cdp) {
    try {
      await cdp.send('HeapProfiler.collectGarbage');
      await new Promise((r) => setTimeout(r, 40));
      await cdp.send('HeapProfiler.collectGarbage');
      diagnosticPostGcJsHeapMiB = await readMiB();
    } catch {
      diagnosticPostGcJsHeapMiB = null;
    }
  }
  return { settledJsHeapMiB, diagnosticPostGcJsHeapMiB };
}

async function measureFramePacing(page: any, frameCount = 45): Promise<DualMapFramePacingMeasurement> {
  const deltas: number[] = await page.evaluate(
    (count: number) =>
      new Promise<number[]>((resolve) => {
        const samples: number[] = [];
        let last: number | null = null;
        const step = (ts: number) => {
          if (last !== null) {
            samples.push(ts - last);
          }
          last = ts;
          if (samples.length >= count) {
            resolve(samples);
            return;
          }
          requestAnimationFrame(step);
        };
        requestAnimationFrame(step);
      }),
    frameCount
  );
  const stats = computeSampleStatistics(deltas);
  return {
    sampleCount: deltas.length,
    avgMs: Number(stats.mean.toFixed(2)),
    p50Ms: Number(stats.median.toFixed(2)),
    p95Ms: Number(stats.p95.toFixed(2)),
    maxMs: Number(stats.max.toFixed(2)),
  };
}

export interface LocalWebGlAndStreamingCounters {
  diagnosticsAvailable: boolean;
  geometries: number | null;
  textures: number | null;
  loadedTiles: number | null;
  pendingTiles: number | null;
  failedTiles: number | null;
  activeTileGeometries: number | null;
  tileCpuGeometryBytes: number | null;
}

/**
 * Extracts validated local streaming diagnostics from a raw `getTileStreamDiagnostics()` snapshot.
 * Missing or incomplete diagnostics MUST remain `null` with `diagnosticsAvailable: false`
 * (never silently coerced to zero).
 */
export function parseLocalStreamingDiagnosticsSnapshot(
  diag: any,
  glMem: any
): LocalWebGlAndStreamingCounters {
  const geometries = typeof glMem?.geometries === 'number' && Number.isFinite(glMem.geometries)
    ? glMem.geometries
    : null;
  const textures = typeof glMem?.textures === 'number' && Number.isFinite(glMem.textures)
    ? glMem.textures
    : null;

  const hasValidDiag =
    diag !== null &&
    typeof diag === 'object' &&
    typeof diag.loadedTiles === 'number' &&
    Number.isFinite(diag.loadedTiles) &&
    typeof diag.loadingTiles === 'number' &&
    Number.isFinite(diag.loadingTiles) &&
    typeof diag.queuedTiles === 'number' &&
    Number.isFinite(diag.queuedTiles) &&
    typeof diag.fetchingTiles === 'number' &&
    Number.isFinite(diag.fetchingTiles) &&
    typeof diag.retrievedQueuedTiles === 'number' &&
    Number.isFinite(diag.retrievedQueuedTiles) &&
    typeof diag.decodingTiles === 'number' &&
    Number.isFinite(diag.decodingTiles) &&
    typeof diag.readyToCommitTiles === 'number' &&
    Number.isFinite(diag.readyToCommitTiles) &&
    typeof diag.failedTiles === 'number' &&
    Number.isFinite(diag.failedTiles);

  if (!hasValidDiag) {
    return {
      diagnosticsAvailable: false,
      geometries,
      textures,
      loadedTiles: null,
      pendingTiles: null,
      failedTiles: null,
      activeTileGeometries: null,
      tileCpuGeometryBytes: null,
    };
  }

  const pipelinePending =
    diag.queuedTiles +
    diag.fetchingTiles +
    diag.retrievedQueuedTiles +
    diag.decodingTiles +
    diag.readyToCommitTiles;

  return {
    diagnosticsAvailable: true,
    geometries,
    textures,
    loadedTiles: diag.loadedTiles,
    pendingTiles: Math.max(diag.loadingTiles, pipelinePending),
    failedTiles: diag.failedTiles,
    activeTileGeometries:
      typeof diag.activeTileGeometries === 'number' && Number.isFinite(diag.activeTileGeometries)
        ? diag.activeTileGeometries
        : null,
    tileCpuGeometryBytes:
      typeof diag.tileCpuGeometryBytes === 'number' && Number.isFinite(diag.tileCpuGeometryBytes)
        ? diag.tileCpuGeometryBytes
        : null,
  };
}

async function readLocalWebGlAndStreamingCounters(
  page: any
): Promise<LocalWebGlAndStreamingCounters> {
  const raw = await page.evaluate(() => {
    const m21 = (window as any).__M21_LAB__;
    const glMem = m21?.getWebGlMemoryInfo?.() ?? null;
    const diag =
      typeof m21?.getTileStreamDiagnostics === 'function'
        ? m21.getTileStreamDiagnostics()
        : null;
    return { diag, glMem };
  });
  return parseLocalStreamingDiagnosticsSnapshot(raw.diag, raw.glMem);
}

export function isTransitionGeographicallyReady(
  state: any,
  expectedMode: 'local' | 'regional'
): boolean {
  return Boolean(
    state &&
      state.activeMode === expectedMode &&
      state.readinessStatus === 'ready' &&
      state.simulationBoundary?.geographyReady === true
  );
}

/**
 * Polls stationary local streaming diagnostics until pending work drains (`pendingTiles === 0`)
 * or `timeoutMs` expires. Measured separately from destination readiness latency so background
 * preload-margin completion never inflates readiness numbers, while permanently stuck pending
 * work still fails deterministically.
 */
export async function waitForStreamingQuiescence(options: {
  readCounters: () => Promise<LocalWebGlAndStreamingCounters> | LocalWebGlAndStreamingCounters;
  initialCounters?: LocalWebGlAndStreamingCounters;
  timeoutMs?: number;
  pollIntervalMs?: number;
  nowFn?: () => number;
  sleepFn?: (ms: number) => Promise<void>;
}): Promise<StreamingQuiescenceResult> {
  const timeoutMs = Math.max(0, options.timeoutMs ?? DEFAULT_STREAMING_QUIESCENCE_TIMEOUT_MS);
  const pollIntervalMs = Math.max(
    1,
    options.pollIntervalMs ?? DEFAULT_STREAMING_QUIESCENCE_POLL_INTERVAL_MS
  );
  const nowFn = options.nowFn ?? (() => performance.now());
  const sleepFn =
    options.sleepFn ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  const startMs = nowFn();
  const initialCounters = options.initialCounters ?? (await options.readCounters());
  let latestCounters = initialCounters;
  let pollCount = 0;

  const validateCounters = (c: LocalWebGlAndStreamingCounters): string | null => {
    if (
      !c.diagnosticsAvailable ||
      c.loadedTiles === null ||
      c.pendingTiles === null ||
      c.failedTiles === null
    ) {
      return 'Local tile streaming diagnostics unavailable during streaming quiescence poll.';
    }
    if (c.failedTiles > 0) {
      return `Tile streaming reported ${c.failedTiles} failed tile(s) while waiting for quiescence.`;
    }
    if (c.loadedTiles <= 0) {
      return `Expected loadedTiles > 0 during stationary quiescence check (got ${c.loadedTiles}).`;
    }
    return null;
  };

  const buildResult = (params: {
    quiesced: boolean;
    timedOut: boolean;
    failureReason: string | null;
  }): StreamingQuiescenceResult => ({
    quiesced: params.quiesced,
    timedOut: params.timedOut,
    diagnosticsAvailable: latestCounters.diagnosticsAvailable,
    elapsedMs: Number(Math.max(0, nowFn() - startMs).toFixed(2)),
    pollCount,
    initialLoadedTiles: initialCounters.loadedTiles,
    initialPendingTiles: initialCounters.pendingTiles,
    initialFailedTiles: initialCounters.failedTiles,
    finalLoadedTiles: latestCounters.loadedTiles,
    finalPendingTiles: latestCounters.pendingTiles,
    finalFailedTiles: latestCounters.failedTiles,
    finalGeometries: latestCounters.geometries,
    finalTextures: latestCounters.textures,
    failureReason: params.failureReason,
  });

  const initialErr = validateCounters(initialCounters);
  if (initialErr) {
    return buildResult({ quiesced: false, timedOut: false, failureReason: initialErr });
  }

  if (initialCounters.pendingTiles === 0) {
    return buildResult({ quiesced: true, timedOut: false, failureReason: null });
  }

  while (nowFn() - startMs < timeoutMs) {
    const remainingMs = timeoutMs - (nowFn() - startMs);
    const stepMs = Math.min(pollIntervalMs, Math.max(1, remainingMs));
    await sleepFn(stepMs);
    pollCount += 1;
    latestCounters = await options.readCounters();

    const stepErr = validateCounters(latestCounters);
    if (stepErr) {
      return buildResult({ quiesced: false, timedOut: false, failureReason: stepErr });
    }
    if (latestCounters.pendingTiles === 0) {
      return buildResult({ quiesced: true, timedOut: false, failureReason: null });
    }
  }

  return buildResult({
    quiesced: false,
    timedOut: true,
    failureReason: `Timed out after ${timeoutMs} ms while waiting for ${latestCounters.pendingTiles} pending tile(s) to drain with stationary camera.`,
  });
}

async function runSinglePolicyBenchmark(params: {
  browser: any;
  server: DualMapBenchmarkServerHandle;
  policy: DualMapTransitionPolicy;
  cycles: number;
  viewportWidth: number;
  viewportHeight: number;
  quiescenceTimeoutMs: number;
  manifest: { metadata: TilePackMetadata; tiles: TileManifestEntry[] };
  regionalManifest: RegionalVectorMapManifest;
}): Promise<{ run: DualMapPolicyRunResult; gpuRenderer: string | null }> {
  const {
    browser,
    server,
    policy,
    cycles,
    viewportWidth,
    viewportHeight,
    quiescenceTimeoutMs,
    manifest,
    regionalManifest,
  } = params;
  const destinations = selectBenchmarkDestinations(manifest);
  const denseUrban = selectDenseUrbanDestination(manifest, regionalManifest);
  const snapshotId = manifest.metadata.snapshotId;
  const sourceSha256 = manifest.metadata.sourceSha256;
  const tileSizeMeters = manifest.metadata.tileSizeMeters;

  const context = await browser.newContext({
    viewport: { width: viewportWidth, height: viewportHeight },
  });
  const page = await context.newPage();
  await page.addInitScript('window.__name = (fn) => fn;');
  const cdp = await context.newCDPSession(page);
  await cdp.send('HeapProfiler.enable');

  const externalRequestsAttempted: string[] = [];
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  let singleRendererMountedEveryStep = true;
  let localDiagnosticsAvailableEveryStep = true;
  let allTransitionsGeographicallyReady = true;

  const verifyLocalCountersValid = (counters: LocalWebGlAndStreamingCounters): boolean => {
    const ok =
      counters.diagnosticsAvailable &&
      counters.loadedTiles !== null &&
      counters.loadedTiles > 0 &&
      counters.pendingTiles !== null &&
      counters.failedTiles === 0;
    if (!ok) {
      localDiagnosticsAvailableEveryStep = false;
    }
    return ok;
  };

  const verifyTransitionReady = (state: any, expectedMode: 'local' | 'regional'): boolean => {
    const ok = isTransitionGeographicallyReady(state, expectedMode);
    if (!ok) {
      allTransitionsGeographicallyReady = false;
    }
    return ok;
  };

  await page.route('**/*', (route: any) => {
    const url = route.request().url();
    if (
      url.startsWith(server.baseUrl) ||
      url.startsWith('data:') ||
      url.startsWith('blob:') ||
      url.startsWith('about:')
    ) {
      return route.continue();
    }
    externalRequestsAttempted.push(url);
    return route.abort();
  });

  page.on('console', (msg: any) => {
    if (msg.type() === 'error') {
      const text = msg.text();
      // Ignore Vite dev-middleware HMR WebSocket noise when another dev server holds port 24678
      if (
        /\[vite\] failed to connect to websocket/i.test(text) ||
        /WebSocket connection to 'ws:\/\/(?:127\.0\.0\.1|localhost):24678\//i.test(text)
      ) {
        return;
      }
      consoleErrors.push(text);
    }
  });
  page.on('pageerror', (err: Error) => {
    pageErrors.push(String(err?.message ?? err));
  });

  const checkSingleRenderer = async (expectedMode: 'local' | 'regional') => {
    const state = await page.evaluate(() => window.__DUAL_MAP_HARNESS__?.getState() ?? null);
    if (!state) {
      singleRendererMountedEveryStep = false;
      return state;
    }
    const okCanvas = state.mountedCanvasCount === 1;
    const okHarness =
      expectedMode === 'local'
        ? state.hasLocalHarness && !state.hasRegionalHarness
        : state.hasRegionalHarness && !state.hasLocalHarness;
    if (!okCanvas || !okHarness) {
      singleRendererMountedEveryStep = false;
    }
    return state;
  };

  try {
    // 1. Initial Local 3D startup
    server.resetRequestLog();
    const startT0 = performance.now();
    await page.goto(`${server.baseUrl}/?mode=local&transitionPolicy=${policy}`, {
      waitUntil: 'domcontentloaded',
    });
    await page.waitForFunction(() => Boolean(window.__DUAL_MAP_HARNESS__), null, {
      timeout: 30_000,
    });
    const initialLocalState = await page.evaluate(() =>
      window.__DUAL_MAP_HARNESS__!.waitUntilSettled(30_000)
    );
    const initialLocalStartupMs = Number((performance.now() - startT0).toFixed(2));
    await checkSingleRenderer('local');
    verifyTransitionReady(initialLocalState, 'local');

    const gpuRenderer: string | null = await page.evaluate(() => {
      const canvas = document.querySelector('canvas');
      if (!canvas) return null;
      const gl = (canvas.getContext('webgl2') || canvas.getContext('webgl')) as WebGLRenderingContext | null;
      if (!gl) return null;
      const dbg = gl.getExtension('WEBGL_debug_renderer_info');
      return dbg ? String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL)) : String(gl.getParameter(gl.RENDERER));
    });

    const initialLocalCounters = await readLocalWebGlAndStreamingCounters(page);
    verifyLocalCountersValid(initialLocalCounters);
    const initialLocalHeap = await sampleHeapMiB(page, cdp);
    const initialLocalCamera = await page.evaluate(() =>
      window.__DUAL_MAP_HARNESS__!.getLocalCamera()
    );

    // 2. Local 3D -> Regional 2D switch
    server.resetRequestLog();
    const regT0 = performance.now();
    const initialRegionalState = await page.evaluate(async () => {
      window.__DUAL_MAP_HARNESS__!.switchMode('regional');
      return window.__DUAL_MAP_HARNESS__!.waitUntilSettled(30_000);
    });
    const initialSwitchToRegionalMs = Number((performance.now() - regT0).toFixed(2));
    await checkSingleRenderer('regional');
    verifyTransitionReady(initialRegionalState, 'regional');
    const initialRegionalDiag = await page.evaluate(() =>
      window.__REGIONAL_VECTOR_MAP_HARNESS__?.getDiagnostics?.() ?? null
    );
    if (!initialRegionalDiag?.ready || (initialRegionalDiag.failedLayers?.length ?? 1) > 0) {
      allTransitionsGeographicallyReady = false;
    }
    const initialRegionalHeap = await sampleHeapMiB(page, cdp);

    // 2b. Verify ordinary switch back to Local restores saved local camera coordinates
    const ordinaryReturnState = await page.evaluate(async () => {
      window.__DUAL_MAP_HARNESS__!.switchMode('local');
      return window.__DUAL_MAP_HARNESS__!.waitUntilSettled(30_000);
    });
    await checkSingleRenderer('local');
    verifyTransitionReady(ordinaryReturnState, 'local');
    const ordinaryReturnCounters = await readLocalWebGlAndStreamingCounters(page);
    verifyLocalCountersValid(ordinaryReturnCounters);
    const restoredLocalCamera = await page.evaluate(() =>
      window.__DUAL_MAP_HARNESS__!.getLocalCamera()
    );
    const localCameraRestoredOnOrdinaryReturn = Boolean(
      initialLocalCamera &&
        restoredLocalCamera &&
        Math.hypot(
          restoredLocalCamera.utmEasting - initialLocalCamera.utmEasting,
          restoredLocalCamera.utmNorthing - initialLocalCamera.utmNorthing
        ) < 1.0
    );

    // Return to regional before distant handoff
    const preDistantRegState = await page.evaluate(async () => {
      window.__DUAL_MAP_HARNESS__!.switchMode('regional');
      return window.__DUAL_MAP_HARNESS__!.waitUntilSettled(30_000);
    });
    await checkSingleRenderer('regional');
    verifyTransitionReady(preDistantRegState, 'regional');

    // 3. Regional 2D -> Distant Local 3D destination handoff (verify zero intervening tiles)
    const distantHandoffPayload = makeBenchHandoff({
      utm: destinations.distantA.utm,
      tx: destinations.distantA.tx,
      ty: destinations.distantA.ty,
      tileId: destinations.distantA.tileId,
      tileSizeMeters,
      originUtm: destinations.originUtm,
      snapshotId,
      sourceSha256,
      selectedFeatureId: `bench-dest-${destinations.distantA.tileId}`,
      selectedFeatureName: `Benchmark Destination ${destinations.distantA.tileId}`,
      osmId: 1001,
    });

    server.resetRequestLog();
    const handoffT0 = performance.now();
    const handoffState = await page.evaluate(async (handoff: RegionalDestinationHandoff) => {
      window.__DUAL_MAP_HARNESS__!.enterLocalDestination(handoff);
      return window.__DUAL_MAP_HARNESS__!.waitUntilSettled(30_000);
    }, distantHandoffPayload);
    const handoffMs = Number((performance.now() - handoffT0).toFixed(2));
    await checkSingleRenderer('local');
    verifyTransitionReady(handoffState, 'local');

    const handoffRequests = server.getRequestSnapshot();
    const arrivedCamera = await page.evaluate(() => window.__DUAL_MAP_HARNESS__!.getLocalCamera());
    const arrivalErrorMeters = arrivedCamera
      ? Number(
          Math.hypot(
            arrivedCamera.utmEasting - destinations.distantA.utm[0],
            arrivedCamera.utmNorthing - destinations.distantA.utm[1]
          ).toFixed(3)
        )
      : Number.POSITIVE_INFINITY;

    const requestedTileIds: string[] = [];
    const interveningTileIds: string[] = [];
    for (const url of handoffRequests.tileUrls) {
      const parsed = parseTileCoordsFromUrl(url);
      if (!parsed) continue;
      requestedTileIds.push(parsed.tileId);
      const chebyshev = Math.max(
        Math.abs(parsed.tx - destinations.distantA.tx),
        Math.abs(parsed.ty - destinations.distantA.ty)
      );
      if (chebyshev > 2) {
        interveningTileIds.push(parsed.tileId);
      }
    }

    const handoffCountersAtReadiness = await readLocalWebGlAndStreamingCounters(page);
    verifyLocalCountersValid(handoffCountersAtReadiness);
    const handoffQuiescence = await waitForStreamingQuiescence({
      initialCounters: handoffCountersAtReadiness,
      readCounters: () => readLocalWebGlAndStreamingCounters(page),
      timeoutMs: quiescenceTimeoutMs,
      pollIntervalMs: DEFAULT_STREAMING_QUIESCENCE_POLL_INTERVAL_MS,
    });
    const postArrivalFramePacing = await measureFramePacing(page, 45);
    const handoffCounters = await readLocalWebGlAndStreamingCounters(page);
    verifyLocalCountersValid(handoffCounters);
    const handoffHeap = await sampleHeapMiB(page, cdp);

    // 3b. Dense Urban Regional-to-Local Lifecycle Scenario + Ordinary Non-Blocking Pan + Inactive Resource Cleanup
    const preUrbanRegState = await page.evaluate(async () => {
      window.__DUAL_MAP_HARNESS__!.switchMode('regional');
      return window.__DUAL_MAP_HARNESS__!.waitUntilSettled(30_000);
    });
    await checkSingleRenderer('regional');
    verifyTransitionReady(preUrbanRegState, 'regional');

    const urbanZoomResolution = 2.5;
    await page.evaluate(
      async ({ centerUtm, res }: { centerUtm: [number, number]; res: number }) => {
        const reg = window.__REGIONAL_VECTOR_MAP_HARNESS__;
        if (!reg) throw new Error('Missing regional harness in dense urban scenario');
        await reg.setView(centerUtm, res, { waitForDetailLayers: true });
      },
      { centerUtm: denseUrban.utm, res: urbanZoomResolution }
    );
    const urbanRegionalInfo = await page.evaluate(() => {
      const reg = window.__REGIONAL_VECTOR_MAP_HARNESS__!;
      const diag = reg.getDiagnostics();
      const detailKeys = reg.getLoadedChunkKeys('buildings_detail');
      return {
        detailChunkCount: detailKeys.length,
        loadedFeatureCount: diag.loadedFeatureCount,
        failedLayers: diag.failedLayers ?? [],
      };
    });
    const urbanRegionalHeap = await sampleHeapMiB(page, cdp);

    const denseUrbanHandoff = makeBenchHandoff({
      utm: denseUrban.utm,
      tx: denseUrban.tx,
      ty: denseUrban.ty,
      tileId: denseUrban.tileId,
      tileSizeMeters,
      originUtm: destinations.originUtm,
      snapshotId,
      sourceSha256,
      selectedFeatureId: `bench-urban-${denseUrban.tileId}`,
      selectedFeatureName: `Dense Urban ${denseUrban.tileId} (chunk ${denseUrban.chunkKey})`,
      osmId: 1500,
    });

    server.resetRequestLog();
    const urbanLocT0 = performance.now();
    const urbanLocalState = await page.evaluate(async (handoff: RegionalDestinationHandoff) => {
      window.__DUAL_MAP_HARNESS__!.enterLocalDestination(handoff);
      return window.__DUAL_MAP_HARNESS__!.waitUntilSettled(30_000);
    }, denseUrbanHandoff);
    const urbanRegionalToLocalMs = Number((performance.now() - urbanLocT0).toFixed(2));
    const urbanLocalHarnessState = await checkSingleRenderer('local');
    verifyTransitionReady(urbanLocalState, 'local');
    const outgoingRegionalDisposedInLocal = Boolean(
      urbanLocalHarnessState &&
        urbanLocalHarnessState.mountedCanvasCount === 1 &&
        urbanLocalHarnessState.hasLocalHarness &&
        !urbanLocalHarnessState.hasRegionalHarness
    );

    const urbanLocalRequests = server.getRequestSnapshot();
    const urbanRequestedTileIds: string[] = [];
    const urbanInterveningTileIds: string[] = [];
    for (const url of urbanLocalRequests.tileUrls) {
      const parsed = parseTileCoordsFromUrl(url);
      if (!parsed) continue;
      urbanRequestedTileIds.push(parsed.tileId);
      const chebyshev = Math.max(
        Math.abs(parsed.tx - denseUrban.tx),
        Math.abs(parsed.ty - denseUrban.ty)
      );
      if (chebyshev > 2) {
        urbanInterveningTileIds.push(parsed.tileId);
      }
    }
    const urbanArrivedCam = await page.evaluate(() => window.__DUAL_MAP_HARNESS__!.getLocalCamera());
    const urbanArrivalErr = urbanArrivedCam
      ? Number(
          Math.hypot(
            urbanArrivedCam.utmEasting - denseUrban.utm[0],
            urbanArrivedCam.utmNorthing - denseUrban.utm[1]
          ).toFixed(3)
        )
      : Number.POSITIVE_INFINITY;
    const urbanCountersAtReadiness = await readLocalWebGlAndStreamingCounters(page);
    verifyLocalCountersValid(urbanCountersAtReadiness);
    const urbanQuiescence = await waitForStreamingQuiescence({
      initialCounters: urbanCountersAtReadiness,
      readCounters: () => readLocalWebGlAndStreamingCounters(page),
      timeoutMs: quiescenceTimeoutMs,
      pollIntervalMs: DEFAULT_STREAMING_QUIESCENCE_POLL_INTERVAL_MS,
    });
    const urbanLocalCounters = await readLocalWebGlAndStreamingCounters(page);
    verifyLocalCountersValid(urbanLocalCounters);
    const urbanLocalHeap = await sampleHeapMiB(page, cdp);

    // Ordinary local pan inside dense urban view must remain non-blocking (never reopen transition overlay)
    const panStepDistMeters = Math.round(tileSizeMeters * 0.75);
    const panSignX = denseUrban.tx >= manifest.metadata.maxTx ? -1 : 1;
    const panSignZ = denseUrban.ty <= manifest.metadata.minTy ? -1 : 1;
    const ordinaryPanCheck = await page.evaluate(
      async ({
        dx,
        dz,
        originEasting,
        originNorthing,
      }: {
        dx: number;
        dz: number;
        originEasting: number;
        originNorthing: number;
      }) => {
        const m21 = (window as any).__M21_LAB__;
        const dual = window.__DUAL_MAP_HARNESS__!;
        const camBefore = dual.getLocalCamera();
        if (!camBefore || typeof m21?.setCameraPose !== 'function') {
          return {
            overlayShown: true,
            readinessAfter: 'missing_camera_api',
            distanceMeters: 0,
          };
        }
        let overlayShown = false;
        const observer = new MutationObserver(() => {
          if (document.querySelector('[data-testid="dual-map-transition-overlay"]')) {
            overlayShown = true;
          }
        });
        observer.observe(document.body, { childList: true, subtree: true });

        try {
          const wxBefore = camBefore.utmEasting - originEasting;
          const wzBefore = originNorthing - camBefore.utmNorthing;
          const nextTarget: [number, number, number] = [
            wxBefore + dx,
            0,
            wzBefore + dz,
          ];
          m21.setCameraPose(nextTarget, camBefore.zoom);
          if (document.querySelector('[data-testid="dual-map-transition-overlay"]')) {
            overlayShown = true;
          }
          await new Promise<void>((r) => requestAnimationFrame(() => r()));
          await new Promise<void>((r) => requestAnimationFrame(() => r()));
          if (document.querySelector('[data-testid="dual-map-transition-overlay"]')) {
            overlayShown = true;
          }
          if (typeof m21.waitForM2aIdle === 'function') {
            await m21.waitForM2aIdle();
          }
          if (document.querySelector('[data-testid="dual-map-transition-overlay"]')) {
            overlayShown = true;
          }
          const camAfter = dual.getLocalCamera();
          const dist = camAfter
            ? Number(
                Math.hypot(
                  camAfter.utmEasting - camBefore.utmEasting,
                  camAfter.utmNorthing - camBefore.utmNorthing
                ).toFixed(1)
              )
            : 0;
          return {
            overlayShown,
            readinessAfter: dual.getState().readinessStatus,
            distanceMeters: dist,
          };
        } finally {
          observer.disconnect();
        }
      },
      {
        dx: panStepDistMeters * panSignX,
        dz: panStepDistMeters * panSignZ,
        originEasting: manifest.metadata.studyOriginEasting,
        originNorthing: manifest.metadata.studyOriginNorthing,
      }
    );

    // Return Local 3D -> Regional 2D and verify Local 3D disposal + zoom-out detail chunk cleanup
    const urbanBackRegT0 = performance.now();
    const urbanReturnRegState = await page.evaluate(async () => {
      window.__DUAL_MAP_HARNESS__!.switchMode('regional');
      return window.__DUAL_MAP_HARNESS__!.waitUntilSettled(30_000);
    });
    const urbanLocalToRegionalMs = Number((performance.now() - urbanBackRegT0).toFixed(2));
    const urbanReturnRegHarness = await checkSingleRenderer('regional');
    verifyTransitionReady(urbanReturnRegState, 'regional');
    const localLabClearedInRegional = await page.evaluate(
      () => typeof (window as any).__M21_LAB__ === 'undefined'
    );
    const outgoingLocalDisposedInRegional = Boolean(
      urbanReturnRegHarness &&
        urbanReturnRegHarness.mountedCanvasCount === 1 &&
        !urbanReturnRegHarness.hasLocalHarness &&
        urbanReturnRegHarness.hasRegionalHarness &&
        localLabClearedInRegional
    );

    // Zoom Regional 2D back out to overview and flush inactive detail releases
    const overviewZoomOutResolution = 48;
    const postZoomOutInfo = await page.evaluate(
      async ({ centerUtm, res }: { centerUtm: [number, number]; res: number }) => {
        const reg = window.__REGIONAL_VECTOR_MAP_HARNESS__!;
        await reg.setView(centerUtm, res, { waitForDetailLayers: true });
        reg.flushInactiveReleases();
        await new Promise<void>((r) => requestAnimationFrame(() => r()));
        const diag = reg.getDiagnostics();
        return {
          detailChunkCount: reg.getLoadedChunkKeys('buildings_detail').length,
          loadedChunkCount: diag.loadedChunkCount,
          inactiveReleaseCount: diag.inactiveReleaseCount,
        };
      },
      { centerUtm: denseUrban.utm, res: overviewZoomOutResolution }
    );
    const postZoomOutRegionalHeap = await sampleHeapMiB(page, cdp);

    const denseUrbanLifecycle: DualMapDenseUrbanLifecycleResult = {
      chunkKey: denseUrban.chunkKey,
      chunkFeatureCount: denseUrban.chunkFeatureCount,
      destinationTileId: denseUrban.tileId,
      destinationUtm: denseUrban.utm,
      urbanZoomResolutionMetersPerPx: urbanZoomResolution,
      urbanRegionalLoadedDetailChunks: urbanRegionalInfo.detailChunkCount,
      urbanRegionalLoadedFeatures: urbanRegionalInfo.loadedFeatureCount,
      urbanRegionalFailedLayers: urbanRegionalInfo.failedLayers,
      urbanRegionalHeap,
      regionalToLocalMs: urbanRegionalToLocalMs,
      localReadinessStatus: urbanLocalState.readinessStatus,
      localArrivalErrorMeters: urbanArrivalErr,
      localRequestedTileIds: urbanRequestedTileIds,
      localInterveningTileIds: urbanInterveningTileIds,
      localDiagnosticsAvailable: urbanCountersAtReadiness.diagnosticsAvailable,
      localLoadedTilesAtReadiness: urbanCountersAtReadiness.loadedTiles,
      localPendingTilesAtReadiness: urbanCountersAtReadiness.pendingTiles,
      localFailedTilesAtReadiness: urbanCountersAtReadiness.failedTiles,
      streamingQuiescenceMs: urbanQuiescence.elapsedMs,
      streamingQuiesced: urbanQuiescence.quiesced,
      streamingQuiescenceTimedOut: urbanQuiescence.timedOut,
      localLoadedTiles: urbanQuiescence.finalLoadedTiles,
      localPendingTiles: urbanQuiescence.finalPendingTiles,
      localFailedTiles: urbanQuiescence.finalFailedTiles,
      localWebGlGeometries: urbanLocalCounters.geometries,
      localWebGlTextures: urbanLocalCounters.textures,
      localHeap: urbanLocalHeap,
      outgoingRegionalDisposedInLocal,
      ordinaryPanOverlayShown: ordinaryPanCheck.overlayShown,
      ordinaryPanReadinessAfter: ordinaryPanCheck.readinessAfter,
      ordinaryPanDistanceMeters: ordinaryPanCheck.distanceMeters,
      localToRegionalMs: urbanLocalToRegionalMs,
      returnRegionalReadinessStatus: urbanReturnRegState.readinessStatus,
      outgoingLocalDisposedInRegional,
      postZoomOutOverviewResolutionMetersPerPx: overviewZoomOutResolution,
      postZoomOutDetailChunkCount: postZoomOutInfo.detailChunkCount,
      postZoomOutLoadedChunkCount: postZoomOutInfo.loadedChunkCount,
      postZoomOutInactiveReleaseCount: postZoomOutInfo.inactiveReleaseCount,
      postZoomOutRegionalHeap,
    };

    // 4. Rapid toggle & destination replacement cancellation test
    const destBHandoff = makeBenchHandoff({
      utm: destinations.distantB.utm,
      tx: destinations.distantB.tx,
      ty: destinations.distantB.ty,
      tileId: destinations.distantB.tileId,
      tileSizeMeters,
      originUtm: destinations.originUtm,
      snapshotId,
      sourceSha256,
      selectedFeatureId: `bench-dest-${destinations.distantB.tileId}`,
      selectedFeatureName: `Benchmark Destination ${destinations.distantB.tileId}`,
      osmId: 1002,
    });

    const rapidT0 = performance.now();
    const rapidSettled = await page.evaluate(
      async ({
        hA,
        hB,
      }: {
        hA: RegionalDestinationHandoff;
        hB: RegionalDestinationHandoff;
      }) => {
        const harness = window.__DUAL_MAP_HARNESS__!;
        harness.switchMode('regional');
        harness.enterLocalDestination(hA);
        harness.switchMode('regional');
        harness.enterLocalDestination(hB);
        await harness.waitUntilSettled(30_000);
        return harness.getState();
      },
      { hA: distantHandoffPayload, hB: destBHandoff }
    );
    const rapidSettleMs = Number((performance.now() - rapidT0).toFixed(2));
    await checkSingleRenderer('local');
    verifyTransitionReady(rapidSettled, 'local');
    const rapidCounters = await readLocalWebGlAndStreamingCounters(page);
    verifyLocalCountersValid(rapidCounters);
    const rapidCam = await page.evaluate(() => window.__DUAL_MAP_HARNESS__!.getLocalCamera());
    const rapidArrivalErr = rapidCam
      ? Number(
          Math.hypot(
            rapidCam.utmEasting - destinations.distantB.utm[0],
            rapidCam.utmNorthing - destinations.distantB.utm[1]
          ).toFixed(3)
        )
      : Number.POSITIVE_INFINITY;
    const cancelledHistoryEntries = rapidSettled.transitionHistory.filter(
      (h: any) => h.finalStatus === 'cancelled'
    ).length;

    // 5. Repeated transition loop (N cycles)
    const cycleSamples: DualMapCycleSample[] = [];
    let zeroPendingTilesAfterSettledCycles = true;

    for (let c = 0; c < cycles; c += 1) {
      const target = c % 2 === 0 ? destinations.distantA : destinations.distantB;
      const targetHandoff = makeBenchHandoff({
        utm: target.utm,
        tx: target.tx,
        ty: target.ty,
        tileId: target.tileId,
        tileSizeMeters,
        originUtm: destinations.originUtm,
        snapshotId,
        sourceSha256,
        selectedFeatureId: `bench-cycle-${c}-${target.tileId}`,
        selectedFeatureName: `Cycle ${c + 1} (${target.tileId})`,
        osmId: 2000 + c,
      });

      server.resetRequestLog();
      const tReg0 = performance.now();
      const regSettled = await page.evaluate(async () => {
        window.__DUAL_MAP_HARNESS__!.switchMode('regional');
        return window.__DUAL_MAP_HARNESS__!.waitUntilSettled(30_000);
      });
      const localToRegionalMs = Number((performance.now() - tReg0).toFixed(2));
      const regState = await checkSingleRenderer('regional');
      verifyTransitionReady(regSettled, 'regional');
      const regCycleDiag = await page.evaluate(() =>
        window.__REGIONAL_VECTOR_MAP_HARNESS__?.getDiagnostics?.() ?? null
      );
      if (!regCycleDiag?.ready || (regCycleDiag.failedLayers?.length ?? 1) > 0) {
        allTransitionsGeographicallyReady = false;
      }
      const regionalHeap = await sampleHeapMiB(page, cdp);

      const tLoc0 = performance.now();
      const locSettled = await page.evaluate(async (handoff: RegionalDestinationHandoff) => {
        window.__DUAL_MAP_HARNESS__!.enterLocalDestination(handoff);
        return window.__DUAL_MAP_HARNESS__!.waitUntilSettled(30_000);
      }, targetHandoff);
      const regionalToLocalMs = Number((performance.now() - tLoc0).toFixed(2));
      const locState = await checkSingleRenderer('local');
      verifyTransitionReady(locSettled, 'local');
      const reqSnap = server.getRequestSnapshot();
      const locCountersAtReadiness = await readLocalWebGlAndStreamingCounters(page);
      verifyLocalCountersValid(locCountersAtReadiness);
      const cycleQuiescence = await waitForStreamingQuiescence({
        initialCounters: locCountersAtReadiness,
        readCounters: () => readLocalWebGlAndStreamingCounters(page),
        timeoutMs: quiescenceTimeoutMs,
        pollIntervalMs: DEFAULT_STREAMING_QUIESCENCE_POLL_INTERVAL_MS,
      });
      if (
        !cycleQuiescence.quiesced ||
        cycleQuiescence.timedOut ||
        !cycleQuiescence.diagnosticsAvailable ||
        cycleQuiescence.finalPendingTiles === null ||
        cycleQuiescence.finalPendingTiles > 0 ||
        cycleQuiescence.finalFailedTiles !== 0
      ) {
        zeroPendingTilesAfterSettledCycles = false;
      }
      const postLocalFramePacing = await measureFramePacing(page, 30);
      const locCountersAfter = await readLocalWebGlAndStreamingCounters(page);
      verifyLocalCountersValid(locCountersAfter);
      const localHeap = await sampleHeapMiB(page, cdp);
      const cam = await page.evaluate(() => window.__DUAL_MAP_HARNESS__!.getLocalCamera());
      const errM = cam
        ? Number(Math.hypot(cam.utmEasting - target.utm[0], cam.utmNorthing - target.utm[1]).toFixed(3))
        : Number.POSITIVE_INFINITY;

      cycleSamples.push({
        cycleIndex: c + 1,
        localToRegionalMs,
        regionalToLocalMs,
        regionalReadinessStatus: regSettled.readinessStatus,
        localReadinessStatus: locSettled.readinessStatus,
        destinationTileId: target.tileId,
        destinationUtm: target.utm,
        arrivalErrorMeters: errM,
        localTileRequests: reqSnap.tileUrls.length,
        regionalRequests: reqSnap.regionalUrls.length,
        transferBytes: reqSnap.totalBytes,
        regionalHeap,
        localHeap,
        localWebGlGeometries: locCountersAfter.geometries,
        localWebGlTextures: locCountersAfter.textures,
        localDiagnosticsAvailable: locCountersAtReadiness.diagnosticsAvailable,
        localLoadedTilesAtReadiness: locCountersAtReadiness.loadedTiles,
        localPendingTilesAtReadiness: locCountersAtReadiness.pendingTiles,
        localFailedTilesAtReadiness: locCountersAtReadiness.failedTiles,
        streamingQuiescenceMs: cycleQuiescence.elapsedMs,
        streamingQuiesced: cycleQuiescence.quiesced,
        streamingQuiescenceTimedOut: cycleQuiescence.timedOut,
        streamingQuiescencePollCount: cycleQuiescence.pollCount,
        streamingQuiescenceFailureReason: cycleQuiescence.failureReason,
        localLoadedTiles: cycleQuiescence.finalLoadedTiles,
        localPendingTiles: cycleQuiescence.finalPendingTiles,
        localFailedTiles: cycleQuiescence.finalFailedTiles,
        mountedCanvasCountRegional: regState?.mountedCanvasCount ?? -1,
        mountedCanvasCountLocal: locState?.mountedCanvasCount ?? -1,
        postLocalFramePacing,
      });
    }

    const finalHarnessState = await page.evaluate(() => window.__DUAL_MAP_HARNESS__!.getState());
    const l2rStats = computeSampleStatistics(cycleSamples.map((s) => s.localToRegionalMs));
    const r2lStats = computeSampleStatistics(cycleSamples.map((s) => s.regionalToLocalMs));
    const quiescenceStats = computeSampleStatistics(
      cycleSamples.map((s) => s.streamingQuiescenceMs ?? 0)
    );
    const pendingAtReadinessValues = cycleSamples
      .map((s) => s.localPendingTilesAtReadiness)
      .filter((v): v is number => typeof v === 'number');

    const allSettledHeaps = [
      initialLocalHeap.settledJsHeapMiB,
      initialRegionalHeap.settledJsHeapMiB,
      handoffHeap.settledJsHeapMiB,
      urbanRegionalHeap.settledJsHeapMiB,
      urbanLocalHeap.settledJsHeapMiB,
      postZoomOutRegionalHeap.settledJsHeapMiB,
      ...cycleSamples.flatMap((s) => [s.regionalHeap.settledJsHeapMiB, s.localHeap.settledJsHeapMiB]),
    ].filter((v): v is number => typeof v === 'number');

    const allPostGcHeaps = [
      initialLocalHeap.diagnosticPostGcJsHeapMiB,
      initialRegionalHeap.diagnosticPostGcJsHeapMiB,
      handoffHeap.diagnosticPostGcJsHeapMiB,
      urbanRegionalHeap.diagnosticPostGcJsHeapMiB,
      urbanLocalHeap.diagnosticPostGcJsHeapMiB,
      postZoomOutRegionalHeap.diagnosticPostGcJsHeapMiB,
      ...cycleSamples.flatMap((s) => [
        s.regionalHeap.diagnosticPostGcJsHeapMiB,
        s.localHeap.diagnosticPostGcJsHeapMiB,
      ]),
    ].filter((v): v is number => typeof v === 'number');

    const firstLocalGc = cycleSamples[0]?.localHeap.diagnosticPostGcJsHeapMiB ?? null;
    const lastLocalGc = cycleSamples[cycleSamples.length - 1]?.localHeap.diagnosticPostGcJsHeapMiB ?? null;
    const firstRegGc = cycleSamples[0]?.regionalHeap.diagnosticPostGcJsHeapMiB ?? null;
    const lastRegGc = cycleSamples[cycleSamples.length - 1]?.regionalHeap.diagnosticPostGcJsHeapMiB ?? null;

    const denseUrbanLifecycleAndInactiveCleanup =
      denseUrbanLifecycle.urbanRegionalLoadedDetailChunks > 0 &&
      denseUrbanLifecycle.urbanRegionalLoadedFeatures > 0 &&
      denseUrbanLifecycle.urbanRegionalFailedLayers.length === 0 &&
      denseUrbanLifecycle.localReadinessStatus === 'ready' &&
      denseUrbanLifecycle.localArrivalErrorMeters < 1.0 &&
      denseUrbanLifecycle.localInterveningTileIds.length === 0 &&
      denseUrbanLifecycle.localDiagnosticsAvailable &&
      denseUrbanLifecycle.streamingQuiesced &&
      !denseUrbanLifecycle.streamingQuiescenceTimedOut &&
      denseUrbanLifecycle.localLoadedTiles !== null &&
      denseUrbanLifecycle.localLoadedTiles > 0 &&
      denseUrbanLifecycle.localPendingTiles === 0 &&
      denseUrbanLifecycle.localFailedTiles === 0 &&
      denseUrbanLifecycle.outgoingRegionalDisposedInLocal &&
      denseUrbanLifecycle.returnRegionalReadinessStatus === 'ready' &&
      denseUrbanLifecycle.outgoingLocalDisposedInRegional &&
      denseUrbanLifecycle.postZoomOutDetailChunkCount === 0 &&
      denseUrbanLifecycle.postZoomOutLoadedChunkCount === 0;

    const ordinaryLocalPanRemainsNonBlocking =
      !denseUrbanLifecycle.ordinaryPanOverlayShown &&
      denseUrbanLifecycle.ordinaryPanReadinessAfter === 'ready' &&
      denseUrbanLifecycle.ordinaryPanDistanceMeters >= 100;

    const checks = {
      singleRendererMountedEveryStep,
      localDiagnosticsAvailableEveryStep,
      allTransitionsGeographicallyReady,
      zeroExternalNetworkRequests: externalRequestsAttempted.length === 0,
      zeroPageOrConsoleErrors: consoleErrors.length === 0 && pageErrors.length === 0,
      distantDestinationAccurate:
        arrivalErrorMeters < 1.0 &&
        cycleSamples.every((s) => s.arrivalErrorMeters < 1.0),
      zeroInterveningTilesOnDistantHandoff: interveningTileIds.length === 0,
      denseUrbanLifecycleAndInactiveCleanup,
      ordinaryLocalPanRemainsNonBlocking,
      rapidCancellationSettledCleanly:
        rapidSettled.activeMode === 'local' &&
        rapidSettled.readinessStatus === 'ready' &&
        rapidArrivalErr < 1.0 &&
        rapidSettled.mountedCanvasCount === 1 &&
        cancelledHistoryEntries >= 2,
      zeroPendingTilesAfterSettledCycles,
      localCameraRestoredOnOrdinaryReturn,
    };

    const failures: string[] = [];
    for (const [k, ok] of Object.entries(checks)) {
      if (!ok) failures.push(k);
    }

    const run: DualMapPolicyRunResult = {
      policy,
      initialLocalStartupMs,
      initialLocalReadinessStatus: initialLocalState.readinessStatus,
      initialLocalDiagnosticsAvailable: initialLocalCounters.diagnosticsAvailable,
      initialLocalLoadedTiles: initialLocalCounters.loadedTiles,
      initialLocalPendingTiles: initialLocalCounters.pendingTiles,
      initialLocalHeap,
      initialLocalWebGlGeometries: initialLocalCounters.geometries,
      initialLocalWebGlTextures: initialLocalCounters.textures,
      initialSwitchToRegionalMs,
      initialRegionalReadinessStatus: initialRegionalState.readinessStatus,
      initialRegionalHeap,
      distantHandoff: {
        originUtm: destinations.originUtm,
        destinationUtm: destinations.distantA.utm,
        destinationTileId: destinations.distantA.tileId,
        distanceMeters: Number(
          Math.hypot(
            destinations.distantA.utm[0] - destinations.originUtm[0],
            destinations.distantA.utm[1] - destinations.originUtm[1]
          ).toFixed(1)
        ),
        transitionMs: handoffMs,
        arrivalErrorMeters,
        readinessStatus: handoffState.readinessStatus,
        diagnosticsAvailable: handoffCountersAtReadiness.diagnosticsAvailable,
        loadedTilesAtReadiness: handoffCountersAtReadiness.loadedTiles,
        pendingTilesAtReadiness: handoffCountersAtReadiness.pendingTiles,
        failedTilesAtReadiness: handoffCountersAtReadiness.failedTiles,
        streamingQuiescenceMs: handoffQuiescence.elapsedMs,
        streamingQuiesced: handoffQuiescence.quiesced,
        streamingQuiescenceTimedOut: handoffQuiescence.timedOut,
        loadedTiles: handoffQuiescence.finalLoadedTiles,
        pendingTiles: handoffQuiescence.finalPendingTiles,
        failedTiles: handoffQuiescence.finalFailedTiles,
        requestedTileIds,
        interveningTileIds,
        interveningTileCount: interveningTileIds.length,
        transferBytes: handoffRequests.totalBytes,
        postArrivalFramePacing,
        heapAfter: handoffHeap,
        webGlGeometries: handoffCounters.geometries,
        webGlTextures: handoffCounters.textures,
      },
      denseUrbanLifecycle,
      rapidToggleCancellation: {
        finalMode: rapidSettled.activeMode,
        finalStatus: rapidSettled.readinessStatus,
        finalDestinationUtm: rapidCam ? [rapidCam.utmEasting, rapidCam.utmNorthing] : null,
        expectedDestinationUtm: destinations.distantB.utm,
        arrivalErrorMeters: rapidArrivalErr,
        cancelledHistoryEntries,
        mountedCanvasCount: rapidSettled.mountedCanvasCount,
        settleMs: rapidSettleMs,
      },
      cycles: cycleSamples,
      summary: {
        medianLocalToRegionalMs: Number(l2rStats.median.toFixed(2)),
        medianRegionalToLocalMs: Number(r2lStats.median.toFixed(2)),
        p95LocalToRegionalMs: Number(l2rStats.p95.toFixed(2)),
        p95RegionalToLocalMs: Number(r2lStats.p95.toFixed(2)),
        medianStreamingQuiescenceMs: Number(quiescenceStats.median.toFixed(2)),
        maxStreamingQuiescenceMs: Number(quiescenceStats.max.toFixed(2)),
        maxPendingTilesAtCycleReadiness:
          pendingAtReadinessValues.length > 0 ? Math.max(...pendingAtReadinessValues) : null,
        peakSettledJsHeapMiB: allSettledHeaps.length > 0 ? Math.max(...allSettledHeaps) : null,
        peakPostGcJsHeapMiB: allPostGcHeaps.length > 0 ? Math.max(...allPostGcHeaps) : null,
        firstCycleLocalPostGcMiB: firstLocalGc,
        lastCycleLocalPostGcMiB: lastLocalGc,
        steadyStateLocalPostGcDriftMiB:
          firstLocalGc !== null && lastLocalGc !== null
            ? Number((lastLocalGc - firstLocalGc).toFixed(2))
            : null,
        firstCycleRegionalPostGcMiB: firstRegGc,
        lastCycleRegionalPostGcMiB: lastRegGc,
        steadyStateRegionalPostGcDriftMiB:
          firstRegGc !== null && lastRegGc !== null
            ? Number((lastRegGc - firstRegGc).toFixed(2))
            : null,
        avgTransferBytesPerCycle: Math.round(
          cycleSamples.reduce((acc, s) => acc + s.transferBytes, 0) / Math.max(1, cycleSamples.length)
        ),
        warmCacheHits: finalHarnessState.warmCacheStats.hits,
        warmCacheMisses: finalHarnessState.warmCacheStats.misses,
        warmCacheEvictions: finalHarnessState.warmCacheStats.evictions,
        warmCacheRetainedTileCount: finalHarnessState.warmCacheStats.cachedTileCount,
        warmCacheRetainedBytes: finalHarnessState.warmCacheStats.cachedTileBytes,
      },
      validation: {
        passed: failures.length === 0,
        checks,
        failures,
      },
      externalRequestsAttempted,
      consoleErrors,
      pageErrors,
    };

    return { run, gpuRenderer };
  } finally {
    await cdp.detach().catch(() => {});
    await context.close();
  }
}

function formatMdNullable(v: number | null, suffix = ''): string {
  return v === null ? 'n/a' : `${v}${suffix}`;
}

export function renderDualMapBenchmarkMarkdown(report: DualMapBenchmarkReport): string {
  const lines: string[] = [];
  lines.push('# TKT-044 — Dual-Map Navigation & Resource Lifecycle Benchmark Report');
  lines.push('');
  lines.push(`- **Generated:** ${report.generatedAtIso}`);
  lines.push(`- **Dataset Mode:** \`${report.datasetMode}\``);
  lines.push(`- **Local Mosaic:** \`${report.mosaicPath}\``);
  lines.push(`- **Regional Vector Pack:** \`${report.vectorPackPath}\``);
  lines.push(`- **Viewport:** ${report.viewport.width} × ${report.viewport.height}`);
  lines.push(`- **WebGL Renderer:** ${report.gpuRenderer ?? 'unknown'} (${report.isSoftwareWebGL ? 'software WebGL' : 'hardware WebGL'})`);
  lines.push(`- **Cycles per Policy:** ${report.cyclesPerPolicy}`);
  lines.push(`- **Streaming Quiescence Timeout:** ${report.streamingQuiescenceTimeoutMs} ms`);
  lines.push('');
  lines.push(`> **Measurement boundary:** ${report.measurementDisclaimer}`);
  lines.push('');

  lines.push('## Summary by Transition Policy');
  lines.push('');
  lines.push(
    '| Policy | Valid | Init Local (ms) | Median L→R (ms) | Median R→L (ms) | Median Quiescence (ms) | Distant Handoff (ms) | Intervening Tiles | Peak Post-GC JS Heap (MiB) | Steady-State Local Post-GC Drift (MiB) | Avg Cycle Transfer (KiB) |'
  );
  lines.push('|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
  for (const r of report.runs) {
    lines.push(
      `| \`${r.policy}\` | ${r.validation.passed ? 'PASS' : 'FAIL'} | ${r.initialLocalStartupMs} | ${r.summary.medianLocalToRegionalMs} | ${r.summary.medianRegionalToLocalMs} | ${r.summary.medianStreamingQuiescenceMs} | ${r.distantHandoff.transitionMs} | ${r.distantHandoff.interveningTileCount} | ${formatMdNullable(r.summary.peakPostGcJsHeapMiB)} | ${formatMdNullable(r.summary.steadyStateLocalPostGcDriftMiB)} | ${(r.summary.avgTransferBytesPerCycle / 1024).toFixed(1)} |`
    );
  }
  lines.push('');

  if (report.comparison) {
    lines.push('## Policy Comparison (`full_release` vs. `bounded_warm_cache`)');
    lines.push('');
    lines.push(
      `- **Median R→L return latency:** \`full_release\` ${report.comparison.fullReleaseMedianReturnMs} ms vs. \`bounded_warm_cache\` ${report.comparison.warmCacheMedianReturnMs} ms (delta ${report.comparison.returnLatencyDeltaMs} ms${report.comparison.returnLatencyDeltaPct !== null ? `, ${report.comparison.returnLatencyDeltaPct}%` : ''}).`
    );
    lines.push(
      `- **Average per-cycle network transfer:** \`full_release\` ${(report.comparison.fullReleaseAvgCycleTransferBytes / 1024).toFixed(1)} KiB vs. \`bounded_warm_cache\` ${(report.comparison.warmCacheAvgCycleTransferBytes / 1024).toFixed(1)} KiB.`
    );
    lines.push(
      `- **Final cycle Local diagnostic post-GC JS heap:** \`full_release\` ${formatMdNullable(report.comparison.fullReleaseLastLocalPostGcMiB, ' MiB')} vs. \`bounded_warm_cache\` ${formatMdNullable(report.comparison.warmCacheLastLocalPostGcMiB, ' MiB')}.`
    );
    lines.push('');
  }

  for (const r of report.runs) {
    lines.push(`## Detailed Results — \`${r.policy}\``);
    lines.push('');
    lines.push(
      `- **Distant destination handoff:** \`${r.distantHandoff.destinationTileId}\` (${r.distantHandoff.distanceMeters} m from origin), status \`${r.distantHandoff.readinessStatus}\`, error ${r.distantHandoff.arrivalErrorMeters} m, tiles at readiness: ${formatMdNullable(r.distantHandoff.loadedTilesAtReadiness)}/${formatMdNullable(r.distantHandoff.pendingTilesAtReadiness)}, quiescence: ${formatMdNullable(r.distantHandoff.streamingQuiescenceMs, ' ms')} (final ${formatMdNullable(r.distantHandoff.loadedTiles)}/${formatMdNullable(r.distantHandoff.pendingTiles)}, quiesced=${r.distantHandoff.streamingQuiesced}), requested ${r.distantHandoff.requestedTileIds.length} tiles, intervening tiles: ${r.distantHandoff.interveningTileCount}, post-arrival frame P95: ${r.distantHandoff.postArrivalFramePacing.p95Ms} ms.`
    );
    lines.push(
      `- **Dense urban regional-to-local lifecycle:** chunk \`${r.denseUrbanLifecycle.chunkKey}\` (${r.denseUrbanLifecycle.chunkFeatureCount} detail features) -> \`${r.denseUrbanLifecycle.destinationTileId}\`; regional urban zoom loaded ${r.denseUrbanLifecycle.urbanRegionalLoadedDetailChunks} detail chunk(s) (${r.denseUrbanLifecycle.urbanRegionalLoadedFeatures} features, post-GC ${formatMdNullable(r.denseUrbanLifecycle.urbanRegionalHeap.diagnosticPostGcJsHeapMiB, ' MiB')}); R→L ${r.denseUrbanLifecycle.regionalToLocalMs} ms (status \`${r.denseUrbanLifecycle.localReadinessStatus}\`, err ${r.denseUrbanLifecycle.localArrivalErrorMeters} m, at readiness ${formatMdNullable(r.denseUrbanLifecycle.localLoadedTilesAtReadiness)}/${formatMdNullable(r.denseUrbanLifecycle.localPendingTilesAtReadiness)}, quiescence ${formatMdNullable(r.denseUrbanLifecycle.streamingQuiescenceMs, ' ms')} -> ${formatMdNullable(r.denseUrbanLifecycle.localLoadedTiles)}/${formatMdNullable(r.denseUrbanLifecycle.localPendingTiles)}, intervening ${r.denseUrbanLifecycle.localInterveningTileIds.length}, regional disposed: ${r.denseUrbanLifecycle.outgoingRegionalDisposedInLocal}); ordinary local pan ${r.denseUrbanLifecycle.ordinaryPanDistanceMeters} m (overlay shown: ${r.denseUrbanLifecycle.ordinaryPanOverlayShown}, status \`${r.denseUrbanLifecycle.ordinaryPanReadinessAfter}\`); L→R ${r.denseUrbanLifecycle.localToRegionalMs} ms (local disposed: ${r.denseUrbanLifecycle.outgoingLocalDisposedInRegional}); post-zoom-out detail chunks remaining: ${r.denseUrbanLifecycle.postZoomOutDetailChunkCount} (post-GC ${formatMdNullable(r.denseUrbanLifecycle.postZoomOutRegionalHeap.diagnosticPostGcJsHeapMiB, ' MiB')}).`
    );
    lines.push(
      `- **Rapid toggle / cancellation:** final mode \`${r.rapidToggleCancellation.finalMode}\`, status \`${r.rapidToggleCancellation.finalStatus}\`, error ${r.rapidToggleCancellation.arrivalErrorMeters} m, cancelled transitions recorded: ${r.rapidToggleCancellation.cancelledHistoryEntries}, settled in ${r.rapidToggleCancellation.settleMs} ms.`
    );
    lines.push(
      `- **Validation checks (${r.validation.passed ? 'ALL PASSED' : `FAILED: ${r.validation.failures.join(', ')}`}):**`
    );
    for (const [k, ok] of Object.entries(r.validation.checks)) {
      lines.push(`  - \`${k}\`: ${ok ? 'PASS' : 'FAIL'}`);
    }
    lines.push('');
    lines.push(
      '| Cycle | Dest Tile | Readiness (R/L) | L→R (ms) | R→L (ms) | Err (m) | Readiness Tiles (L/P) | Quiescence (ms) | Final Tiles (L/P) | Local Req | Transfer (KiB) | Reg Post-GC (MiB) | Local Post-GC (MiB) | WebGL Geom/Tex | Post-Local P95 (ms) |'
    );
    lines.push('|---:|---|---|---:|---:|---:|---|---:|---|---:|---:|---:|---:|---|---:|');
    for (const c of r.cycles) {
      lines.push(
        `| ${c.cycleIndex} | \`${c.destinationTileId}\` | ${c.regionalReadinessStatus}/${c.localReadinessStatus} | ${c.localToRegionalMs} | ${c.regionalToLocalMs} | ${c.arrivalErrorMeters} | ${formatMdNullable(c.localLoadedTilesAtReadiness)}/${formatMdNullable(c.localPendingTilesAtReadiness)} | ${formatMdNullable(c.streamingQuiescenceMs)}${c.streamingQuiescenceTimedOut ? ' (TIMEOUT)' : ''} | ${formatMdNullable(c.localLoadedTiles)}/${formatMdNullable(c.localPendingTiles)} | ${c.localTileRequests} | ${(c.transferBytes / 1024).toFixed(1)} | ${formatMdNullable(c.regionalHeap.diagnosticPostGcJsHeapMiB)} | ${formatMdNullable(c.localHeap.diagnosticPostGcJsHeapMiB)} | ${formatMdNullable(c.localWebGlGeometries)}/${formatMdNullable(c.localWebGlTextures)} | ${c.postLocalFramePacing.p95Ms} |`
      );
    }
    lines.push('');
  }

  return lines.join('\n');
}

export async function runDualMapLifecycleBenchmark(
  cli: DualMapBenchmarkCli
): Promise<DualMapBenchmarkReport> {
  let tmpDir: string | null = null;
  let mosaicPath: string = cli.mosaicPath ?? resolveRegionalMosaicIndexPath();
  let vectorPackPath: string = cli.vectorPackPath ?? resolveRegionalVectorMapPath().packPath;

  if (cli.synthetic) {
    const syn = createSyntheticDualMapDatasets();
    tmpDir = syn.tmpDir;
    mosaicPath = syn.mosaicIndexPath;
    vectorPackPath = syn.vectorPackPath;
  } else {
    if (!fs.existsSync(mosaicPath)) {
      throw new Error(`Local regional mosaic index not found at "${mosaicPath}".`);
    }
    if (!fs.existsSync(vectorPackPath)) {
      throw new Error(`Regional vector map pack not found at "${vectorPackPath}".`);
    }
  }

  const server = await startDualMapBenchmarkServer({
    mosaicPath,
    vectorPackPath,
    allowSyntheticVectorPack: cli.synthetic,
  });

  let browser: any = null;
  try {
    const manifestResp = await fetch(`${server.baseUrl}/api/tiles-region/manifest`);
    if (!manifestResp.ok) {
      throw new Error(
        `Failed to fetch local tile manifest from benchmark server: HTTP ${manifestResp.status}`
      );
    }
    const manifest = (await manifestResp.json()) as {
      metadata: TilePackMetadata;
      tiles: TileManifestEntry[];
    };

    const regionalManifestResp = await fetch(`${server.baseUrl}/api/regional-map/manifest`);
    if (!regionalManifestResp.ok) {
      throw new Error(
        `Failed to fetch regional vector map manifest from benchmark server: HTTP ${regionalManifestResp.status}`
      );
    }
    const regionalManifest = (await regionalManifestResp.json()) as RegionalVectorMapManifest;

    const playwright = await import('playwright');
    const launchArgs = [
      ...resolveChromiumLaunchArgs({
        gpuBackend: cli.gpuBackend,
        useSwiftShader:
          cli.gpuBackend === 'swiftshader' ||
          (cli.gpuBackend === 'auto' && process.platform === 'linux'),
      }),
      '--js-flags=--expose-gc',
    ];
    let executablePath: string | undefined =
      process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH?.trim() || undefined;
    if (!executablePath) {
      const defaultPath = playwright.chromium.executablePath();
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
    browser = await playwright.chromium.launch({
      headless: true,
      ...(executablePath ? { executablePath } : {}),
      args: launchArgs,
    });

    const policies: DualMapTransitionPolicy[] =
      cli.policySelection === 'both'
        ? ['full_release', 'bounded_warm_cache']
        : [cli.policySelection];

    const runs: DualMapPolicyRunResult[] = [];
    let detectedGpuRenderer: string | null = null;

    for (const policy of policies) {
      const { run, gpuRenderer } = await runSinglePolicyBenchmark({
        browser,
        server,
        policy,
        cycles: cli.cycles,
        viewportWidth: cli.viewportWidth,
        viewportHeight: cli.viewportHeight,
        quiescenceTimeoutMs: cli.quiescenceTimeoutMs,
        manifest,
        regionalManifest,
      });
      if (!detectedGpuRenderer && gpuRenderer) {
        detectedGpuRenderer = gpuRenderer;
      }
      runs.push(run);
    }

    const fullRun = runs.find((r) => r.policy === 'full_release');
    const warmRun = runs.find((r) => r.policy === 'bounded_warm_cache');
    const comparison =
      fullRun && warmRun
        ? {
            fullReleaseMedianReturnMs: fullRun.summary.medianRegionalToLocalMs,
            warmCacheMedianReturnMs: warmRun.summary.medianRegionalToLocalMs,
            returnLatencyDeltaMs: Number(
              (
                warmRun.summary.medianRegionalToLocalMs - fullRun.summary.medianRegionalToLocalMs
              ).toFixed(2)
            ),
            returnLatencyDeltaPct:
              fullRun.summary.medianRegionalToLocalMs > 0
                ? Number(
                    (
                      ((warmRun.summary.medianRegionalToLocalMs -
                        fullRun.summary.medianRegionalToLocalMs) /
                        fullRun.summary.medianRegionalToLocalMs) *
                      100
                    ).toFixed(1)
                  )
                : null,
            fullReleaseAvgCycleTransferBytes: fullRun.summary.avgTransferBytesPerCycle,
            warmCacheAvgCycleTransferBytes: warmRun.summary.avgTransferBytesPerCycle,
            fullReleaseLastLocalPostGcMiB: fullRun.summary.lastCycleLocalPostGcMiB,
            warmCacheLastLocalPostGcMiB: warmRun.summary.lastCycleLocalPostGcMiB,
          }
        : undefined;

    const report: DualMapBenchmarkReport = {
      schemaVersion: 'tkt044-dual-map-lifecycle-v1',
      generatedAtIso: new Date().toISOString(),
      datasetMode: cli.synthetic ? 'synthetic' : 'local_files',
      mosaicPath: cli.synthetic ? '<ephemeral-synthetic-mosaic>' : mosaicPath,
      vectorPackPath: cli.synthetic ? '<ephemeral-synthetic-rvmap>' : vectorPackPath,
      viewport: { width: cli.viewportWidth, height: cli.viewportHeight },
      gpuRenderer: detectedGpuRenderer,
      isSoftwareWebGL: isSoftwareWebGLRenderer(detectedGpuRenderer ?? ''),
      cyclesPerPolicy: cli.cycles,
      streamingQuiescenceTimeoutMs: cli.quiescenceTimeoutMs,
      measurementDisclaimer:
        'Chromium JS heap (settled and diagnostic post-GC via CDP HeapProfiler.collectGarbage) and WebGL gl.info counters measure JavaScript object retention and tracked Three.js allocations only. They do NOT establish total OS browser process or GPU driver memory release.',
      runs,
      ...(comparison ? { comparison } : {}),
    };

    fs.mkdirSync(path.dirname(cli.outputJsonPath), { recursive: true });
    fs.writeFileSync(cli.outputJsonPath, JSON.stringify(report, null, 2));
    fs.mkdirSync(path.dirname(cli.outputMdPath), { recursive: true });
    fs.writeFileSync(cli.outputMdPath, renderDualMapBenchmarkMarkdown(report));

    return report;
  } finally {
    if (browser) {
      await browser.close().catch(() => {});
    }
    await server.close().catch(() => {});
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
}

const isDirectEntry =
  typeof process.argv[1] === 'string' &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectEntry) {
  const cli = parseDualMapBenchmarkCli(process.argv.slice(2));
  runDualMapLifecycleBenchmark(cli)
    .then((report) => {
      const allPassed = report.runs.every((r) => r.validation.passed);
      console.log(
        `[TKT-044 dual-map benchmark] mode=${report.datasetMode}, policies=${report.runs
          .map((r) => `${r.policy}:${r.validation.passed ? 'PASS' : 'FAIL'}`)
          .join(',')}`
      );
      console.log(`JSON report: ${cli.outputJsonPath}`);
      console.log(`Markdown report: ${cli.outputMdPath}`);
      if (!allPassed) {
        for (const r of report.runs) {
          if (!r.validation.passed) {
            console.error(`Policy ${r.policy} failed checks: ${r.validation.failures.join(', ')}`);
            if (r.consoleErrors.length > 0) console.error('Console errors:', r.consoleErrors);
            if (r.pageErrors.length > 0) console.error('Page errors:', r.pageErrors);
          }
        }
        process.exitCode = 1;
      }
    })
    .catch((err) => {
      console.error('[TKT-044 dual-map benchmark] fatal error:', err);
      process.exitCode = 1;
    });
}
