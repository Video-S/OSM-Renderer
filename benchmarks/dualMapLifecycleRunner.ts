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
import type { RegionalDestinationHandoff } from '../src/world/regionalMap/RegionalVectorMapContract';
import type { InspectableFeatureInfo } from '../src/types/MapFeature';

export type DualMapBenchmarkPolicySelection = DualMapTransitionPolicy | 'both';

export interface DualMapBenchmarkCli {
  mosaicPath: string | null;
  vectorPackPath: string | null;
  synthetic: boolean;
  policySelection: DualMapBenchmarkPolicySelection;
  cycles: number;
  viewportWidth: number;
  viewportHeight: number;
  gpuBackend: ChromiumGpuBackend;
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

export interface DualMapCycleSample {
  cycleIndex: number;
  localToRegionalMs: number;
  regionalToLocalMs: number;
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
  localLoadedTiles: number;
  localPendingTiles: number;
  mountedCanvasCountRegional: number;
  mountedCanvasCountLocal: number;
  postLocalFramePacing: DualMapFramePacingMeasurement;
}

export interface DualMapPolicyRunResult {
  policy: DualMapTransitionPolicy;
  initialLocalStartupMs: number;
  initialLocalHeap: DualMapHeapMeasurement;
  initialLocalWebGlGeometries: number | null;
  initialLocalWebGlTextures: number | null;
  initialSwitchToRegionalMs: number;
  initialRegionalHeap: DualMapHeapMeasurement;
  distantHandoff: {
    originUtm: [number, number];
    destinationUtm: [number, number];
    destinationTileId: string;
    distanceMeters: number;
    transitionMs: number;
    arrivalErrorMeters: number;
    readinessStatus: string;
    requestedTileIds: string[];
    interveningTileIds: string[];
    interveningTileCount: number;
    transferBytes: number;
    postArrivalFramePacing: DualMapFramePacingMeasurement;
    heapAfter: DualMapHeapMeasurement;
    webGlGeometries: number | null;
    webGlTextures: number | null;
  };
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
      zeroExternalNetworkRequests: boolean;
      zeroPageOrConsoleErrors: boolean;
      distantDestinationAccurate: boolean;
      zeroInterveningTilesOnDistantHandoff: boolean;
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

async function readLocalWebGlAndStreamingCounters(page: any): Promise<{
  geometries: number | null;
  textures: number | null;
  loadedTiles: number;
  pendingTiles: number;
}> {
  return page.evaluate(() => {
    const m21 = (window as any).__M21_LAB__;
    const glMem = m21?.getWebGlMemoryInfo?.() ?? null;
    const diag = m21?.getDiagnostics?.() ?? null;
    return {
      geometries: typeof glMem?.geometries === 'number' ? glMem.geometries : null,
      textures: typeof glMem?.textures === 'number' ? glMem.textures : null,
      loadedTiles: typeof diag?.loadedTiles === 'number' ? diag.loadedTiles : 0,
      pendingTiles:
        (typeof diag?.queuedTiles === 'number' ? diag.queuedTiles : 0) +
        (typeof diag?.fetchingTiles === 'number' ? diag.fetchingTiles : 0) +
        (typeof diag?.decodingTiles === 'number' ? diag.decodingTiles : 0),
    };
  });
}

async function runSinglePolicyBenchmark(params: {
  browser: any;
  server: DualMapBenchmarkServerHandle;
  policy: DualMapTransitionPolicy;
  cycles: number;
  viewportWidth: number;
  viewportHeight: number;
  manifest: { metadata: TilePackMetadata; tiles: TileManifestEntry[] };
}): Promise<{ run: DualMapPolicyRunResult; gpuRenderer: string | null }> {
  const { browser, server, policy, cycles, viewportWidth, viewportHeight, manifest } = params;
  const destinations = selectBenchmarkDestinations(manifest);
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
    await page.evaluate(() => window.__DUAL_MAP_HARNESS__!.waitUntilSettled(30_000));
    const initialLocalStartupMs = Number((performance.now() - startT0).toFixed(2));
    await checkSingleRenderer('local');

    const gpuRenderer: string | null = await page.evaluate(() => {
      const canvas = document.querySelector('canvas');
      if (!canvas) return null;
      const gl = (canvas.getContext('webgl2') || canvas.getContext('webgl')) as WebGLRenderingContext | null;
      if (!gl) return null;
      const dbg = gl.getExtension('WEBGL_debug_renderer_info');
      return dbg ? String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL)) : String(gl.getParameter(gl.RENDERER));
    });

    const initialLocalCounters = await readLocalWebGlAndStreamingCounters(page);
    const initialLocalHeap = await sampleHeapMiB(page, cdp);
    const initialLocalCamera = await page.evaluate(() =>
      window.__DUAL_MAP_HARNESS__!.getLocalCamera()
    );

    // 2. Local 3D -> Regional 2D switch
    server.resetRequestLog();
    const regT0 = performance.now();
    await page.evaluate(async () => {
      window.__DUAL_MAP_HARNESS__!.switchMode('regional');
      await window.__DUAL_MAP_HARNESS__!.waitUntilSettled(30_000);
    });
    const initialSwitchToRegionalMs = Number((performance.now() - regT0).toFixed(2));
    await checkSingleRenderer('regional');
    const initialRegionalHeap = await sampleHeapMiB(page, cdp);

    // 2b. Verify ordinary switch back to Local restores saved local camera coordinates
    await page.evaluate(async () => {
      window.__DUAL_MAP_HARNESS__!.switchMode('local');
      await window.__DUAL_MAP_HARNESS__!.waitUntilSettled(30_000);
    });
    await checkSingleRenderer('local');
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
    await page.evaluate(async () => {
      window.__DUAL_MAP_HARNESS__!.switchMode('regional');
      await window.__DUAL_MAP_HARNESS__!.waitUntilSettled(30_000);
    });
    await checkSingleRenderer('regional');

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

    const postArrivalFramePacing = await measureFramePacing(page, 45);
    const handoffCounters = await readLocalWebGlAndStreamingCounters(page);
    const handoffHeap = await sampleHeapMiB(page, cdp);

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
      await page.evaluate(async () => {
        window.__DUAL_MAP_HARNESS__!.switchMode('regional');
        await window.__DUAL_MAP_HARNESS__!.waitUntilSettled(30_000);
      });
      const localToRegionalMs = Number((performance.now() - tReg0).toFixed(2));
      const regState = await checkSingleRenderer('regional');
      const regionalHeap = await sampleHeapMiB(page, cdp);

      const tLoc0 = performance.now();
      await page.evaluate(async (handoff: RegionalDestinationHandoff) => {
        window.__DUAL_MAP_HARNESS__!.enterLocalDestination(handoff);
        await window.__DUAL_MAP_HARNESS__!.waitUntilSettled(30_000);
      }, targetHandoff);
      const regionalToLocalMs = Number((performance.now() - tLoc0).toFixed(2));
      const locState = await checkSingleRenderer('local');
      const reqSnap = server.getRequestSnapshot();
      const locCounters = await readLocalWebGlAndStreamingCounters(page);
      if (locCounters.pendingTiles > 0) {
        zeroPendingTilesAfterSettledCycles = false;
      }
      const postLocalFramePacing = await measureFramePacing(page, 30);
      const localHeap = await sampleHeapMiB(page, cdp);
      const cam = await page.evaluate(() => window.__DUAL_MAP_HARNESS__!.getLocalCamera());
      const errM = cam
        ? Number(Math.hypot(cam.utmEasting - target.utm[0], cam.utmNorthing - target.utm[1]).toFixed(3))
        : Number.POSITIVE_INFINITY;

      cycleSamples.push({
        cycleIndex: c + 1,
        localToRegionalMs,
        regionalToLocalMs,
        destinationTileId: target.tileId,
        destinationUtm: target.utm,
        arrivalErrorMeters: errM,
        localTileRequests: reqSnap.tileUrls.length,
        regionalRequests: reqSnap.regionalUrls.length,
        transferBytes: reqSnap.totalBytes,
        regionalHeap,
        localHeap,
        localWebGlGeometries: locCounters.geometries,
        localWebGlTextures: locCounters.textures,
        localLoadedTiles: locCounters.loadedTiles,
        localPendingTiles: locCounters.pendingTiles,
        mountedCanvasCountRegional: regState?.mountedCanvasCount ?? -1,
        mountedCanvasCountLocal: locState?.mountedCanvasCount ?? -1,
        postLocalFramePacing,
      });
    }

    const finalHarnessState = await page.evaluate(() => window.__DUAL_MAP_HARNESS__!.getState());
    const l2rStats = computeSampleStatistics(cycleSamples.map((s) => s.localToRegionalMs));
    const r2lStats = computeSampleStatistics(cycleSamples.map((s) => s.regionalToLocalMs));

    const allSettledHeaps = [
      initialLocalHeap.settledJsHeapMiB,
      initialRegionalHeap.settledJsHeapMiB,
      handoffHeap.settledJsHeapMiB,
      ...cycleSamples.flatMap((s) => [s.regionalHeap.settledJsHeapMiB, s.localHeap.settledJsHeapMiB]),
    ].filter((v): v is number => typeof v === 'number');

    const allPostGcHeaps = [
      initialLocalHeap.diagnosticPostGcJsHeapMiB,
      initialRegionalHeap.diagnosticPostGcJsHeapMiB,
      handoffHeap.diagnosticPostGcJsHeapMiB,
      ...cycleSamples.flatMap((s) => [
        s.regionalHeap.diagnosticPostGcJsHeapMiB,
        s.localHeap.diagnosticPostGcJsHeapMiB,
      ]),
    ].filter((v): v is number => typeof v === 'number');

    const firstLocalGc = cycleSamples[0]?.localHeap.diagnosticPostGcJsHeapMiB ?? null;
    const lastLocalGc = cycleSamples[cycleSamples.length - 1]?.localHeap.diagnosticPostGcJsHeapMiB ?? null;
    const firstRegGc = cycleSamples[0]?.regionalHeap.diagnosticPostGcJsHeapMiB ?? null;
    const lastRegGc = cycleSamples[cycleSamples.length - 1]?.regionalHeap.diagnosticPostGcJsHeapMiB ?? null;

    const checks = {
      singleRendererMountedEveryStep,
      zeroExternalNetworkRequests: externalRequestsAttempted.length === 0,
      zeroPageOrConsoleErrors: consoleErrors.length === 0 && pageErrors.length === 0,
      distantDestinationAccurate:
        arrivalErrorMeters < 1.0 &&
        cycleSamples.every((s) => s.arrivalErrorMeters < 1.0),
      zeroInterveningTilesOnDistantHandoff: interveningTileIds.length === 0,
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
      initialLocalHeap,
      initialLocalWebGlGeometries: initialLocalCounters.geometries,
      initialLocalWebGlTextures: initialLocalCounters.textures,
      initialSwitchToRegionalMs,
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
        requestedTileIds,
        interveningTileIds,
        interveningTileCount: interveningTileIds.length,
        transferBytes: handoffRequests.totalBytes,
        postArrivalFramePacing,
        heapAfter: handoffHeap,
        webGlGeometries: handoffCounters.geometries,
        webGlTextures: handoffCounters.textures,
      },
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
  lines.push('');
  lines.push(`> **Measurement boundary:** ${report.measurementDisclaimer}`);
  lines.push('');

  lines.push('## Summary by Transition Policy');
  lines.push('');
  lines.push(
    '| Policy | Valid | Init Local (ms) | Median L→R (ms) | Median R→L (ms) | Distant Handoff (ms) | Intervening Tiles | Peak Post-GC JS Heap (MiB) | Steady-State Local Post-GC Drift (MiB) | Avg Cycle Transfer (KiB) |'
  );
  lines.push('|---|---|---:|---:|---:|---:|---:|---:|---:|---:|');
  for (const r of report.runs) {
    lines.push(
      `| \`${r.policy}\` | ${r.validation.passed ? 'PASS' : 'FAIL'} | ${r.initialLocalStartupMs} | ${r.summary.medianLocalToRegionalMs} | ${r.summary.medianRegionalToLocalMs} | ${r.distantHandoff.transitionMs} | ${r.distantHandoff.interveningTileCount} | ${formatMdNullable(r.summary.peakPostGcJsHeapMiB)} | ${formatMdNullable(r.summary.steadyStateLocalPostGcDriftMiB)} | ${(r.summary.avgTransferBytesPerCycle / 1024).toFixed(1)} |`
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
      `- **Distant destination handoff:** \`${r.distantHandoff.destinationTileId}\` (${r.distantHandoff.distanceMeters} m from origin), error ${r.distantHandoff.arrivalErrorMeters} m, requested ${r.distantHandoff.requestedTileIds.length} tiles, intervening tiles: ${r.distantHandoff.interveningTileCount}, post-arrival frame P95: ${r.distantHandoff.postArrivalFramePacing.p95Ms} ms.`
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
      '| Cycle | Dest Tile | L→R (ms) | R→L (ms) | Err (m) | Local Tiles Req | Transfer (KiB) | Reg Post-GC (MiB) | Local Post-GC (MiB) | WebGL Geom/Tex | Post-Local P95 (ms) |'
    );
    lines.push('|---:|---|---:|---:|---:|---:|---:|---:|---:|---|---:|');
    for (const c of r.cycles) {
      lines.push(
        `| ${c.cycleIndex} | \`${c.destinationTileId}\` | ${c.localToRegionalMs} | ${c.regionalToLocalMs} | ${c.arrivalErrorMeters} | ${c.localTileRequests} | ${(c.transferBytes / 1024).toFixed(1)} | ${formatMdNullable(c.regionalHeap.diagnosticPostGcJsHeapMiB)} | ${formatMdNullable(c.localHeap.diagnosticPostGcJsHeapMiB)} | ${formatMdNullable(c.localWebGlGeometries)}/${formatMdNullable(c.localWebGlTextures)} | ${c.postLocalFramePacing.p95Ms} |`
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
        manifest,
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
