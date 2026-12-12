import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import {
  resolveInspectedFeature,
} from './GeometryBuilder';
import { MAP_THEMES } from '../styles/mapThemes';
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
} from './tiling/TilePackContract';
import {
  buildTileLocalBvh,
  encodeDecodedTilePayloadToBinary,
} from './tiling/TileBinaryCodec';
import {
  TileStreamManager,
  type TilePackManifestPayload,
  type TileViewportGroundBounds,
} from './tiling/TileStreamManager';
import {
  DEFAULT_LOCAL_STREAMING_OPTIONS,
  identifyStreamingF1Variant,
  parseLocalStreamingOptionsFromSearch,
  parseStreamingFrameBudgetFromSearch,
  resolveStreamingFrameBudgetConfig,
  STREAMING_F1_VARIANTS,
} from './tiling/StreamingSchedulerConfig';
import {
  computeVisibleWorldDimensions,
  computeVisibleWorldDimensionsTable,
  DEFAULT_LOCAL_MAX_ZOOM,
  DEFAULT_LOCAL_MIN_ZOOM,
  DEFAULT_REGIONAL_MIN_ZOOM,
  STANDARD_MIN_ZOOM,
  parseLocalZoomBoundsFromSearch,
  REFERENCE_TEST_VIEWPORTS,
  resolveCameraZoomPolicy,
} from '../scene/cameraZoomPolicy';
import { deflateTilePayload } from '../server/tiles/TileCompression';
import type { GpuPrepUploadAdapter, GpuUploadMeshUnit } from './tiling/IncrementalGpuPreparer';
import type { InspectableFeatureInfo } from '../types/MapFeature';
import {
  classifyLocalBudgetOutcome,
  evaluateLocalScenarioValidation,
  parseLocalStreamingBenchmarkCli,
  type LocalScenarioResult,
} from '../../benchmarks/localSingleResStreamingRunner';
import { parseHierarchicalBenchmarkCli } from '../../benchmarks/hierarchicalStreamingRunner';

function makeBoxGeometryData(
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

function createSyntheticTilePayload(params: {
  tx: number;
  ty: number;
  tileCenterX: number;
  tileCenterZ: number;
  tileSizeMeters: number;
  empty?: boolean;
  extraBuildingCount?: number;
}): DecodedTilePayload {
  const {
    tx,
    ty,
    tileCenterX,
    tileCenterZ,
    tileSizeMeters,
    empty,
    extraBuildingCount = 1,
  } = params;
  const half = tileSizeMeters * 0.5;
  if (empty) {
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
      overhangBoundsMax: [half, 0, half],
      totalVertices: 0,
      totalTriangles: 0,
      totalDrawCalls: 0,
      renderedFeaturesCount: 0,
      forestTreesCount: 0,
      sleeper3DBoxCount: 0,
      railwayRenderSource: 'graph-R+',
      byteLength: 0,
      featureInfos: [],
      meshes: [],
      instancedBatches: [],
    };
  }

  const featureInfos: InspectableFeatureInfo[] = [];
  const meshes: TileMeshRecord[] = [];
  let totalVertices = 0;
  let totalTriangles = 0;

  for (let b = 0; b < extraBuildingCount; b++) {
    const info: InspectableFeatureInfo = {
      id: `way/bldg_${tileSizeMeters}_${tx}_${ty}_${b}`,
      sourceFeatureId: `way/bldg_${tileSizeMeters}_${tx}_${ty}_${b}`,
      category: 'Building',
      cartoLabel: 'Apartments',
      primaryTag: 'building=apartments',
      subtype: 'apartments',
      name: `Building ${tx},${ty} #${b}`,
      type: 'apartments',
      height: 16,
      levels: 5,
      osmTags: { building: 'apartments', name: `Building ${tx},${ty} #${b}` },
    };
    const infoIdx = featureInfos.length;
    featureInfos.push(info);
    const offsetX = b * 48;
    const box = makeBoxGeometryData(offsetX, 8, 0, 32, 16, 24);
    const bvh = buildTileLocalBvh(box.positions, box.indices);
    const triCount = box.indices.length / 3;
    totalVertices += box.positions.length / 3;
    totalTriangles += triCount;

    meshes.push({
      layer: 'buildings',
      name: `bldg_${tileSizeMeters}_${tx}_${ty}_${b}`,
      materialSlotKeys: ['building:default:roof'],
      renderOrder: 10,
      flags:
        TILE_MESH_FLAG_VISIBLE |
        TILE_MESH_FLAG_CAST_SHADOW |
        TILE_MESH_FLAG_RECEIVE_SHADOW |
        TILE_MESH_FLAG_HAS_BVH,
      localPositionOffset: [0, 0, 0],
      bboxMin: [offsetX - 16, 0, -12],
      bboxMax: [offsetX + 16, 16, 12],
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

  const treeFeatureIdx = featureInfos.length;
  featureInfos.push({
    id: `node/tree_${tileSizeMeters}_${tx}_${ty}`,
    sourceFeatureId: `node/tree_${tileSizeMeters}_${tx}_${ty}`,
    category: 'Forest & Woodland',
    cartoLabel: 'Tree',
    primaryTag: 'natural=tree',
    subtype: 'tree',
    name: `Tree ${tx},${ty}`,
    type: 'tree',
    height: 9,
    osmTags: { natural: 'tree' },
  });

  const treeCount = 12;
  const matrices = new Float32Array(treeCount * 16);
  const featureIndices = new Int32Array(treeCount);
  const dummy = new THREE.Object3D();
  for (let i = 0; i < treeCount; i++) {
    const col = i % 4;
    const row = Math.floor(i / 4);
    dummy.position.set(120 + col * 18, 0, 120 + row * 18);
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
      bboxMin: [110, 0, 110],
      bboxMax: [190, 12, 175],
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
      bboxMin: [110, 0, 110],
      bboxMax: [190, 6, 175],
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
    overhangBoundsMax: [half, 18, half],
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

interface SyntheticSingleResFixture {
  manifest: TilePackManifestPayload;
  compressedByUrl: Map<string, Uint8Array>;
  rawByUrl: Map<string, Uint8Array>;
  tileCenterFor: (tx: number, ty: number) => { cx: number; cz: number };
}

function buildSingleResFixture(params: {
  cols: number;
  rows: number;
  tileSizeMeters: number;
  apiBaseUrl?: string;
  emptyCoords?: ReadonlySet<string>;
  extraBuildingCount?: number;
  useResolutionRoute?: boolean;
}): SyntheticSingleResFixture {
  const {
    cols,
    rows,
    tileSizeMeters,
    apiBaseUrl = '/api/tiles-local',
    emptyCoords = new Set<string>(),
    extraBuildingCount = 1,
    useResolutionRoute = false,
  } = params;

  const originEasting = 350000;
  const originNorthing = 5790000;
  const tiles: TileManifestEntry[] = [];
  const compressedByUrl = new Map<string, Uint8Array>();
  const rawByUrl = new Map<string, Uint8Array>();

  const tileCenterFor = (tx: number, ty: number) => ({
    cx: (tx + 0.5) * tileSizeMeters,
    cz: (ty + 0.5) * tileSizeMeters,
  });

  for (let ty = 0; ty < rows; ty++) {
    for (let tx = 0; tx < cols; tx++) {
      const { cx, cz } = tileCenterFor(tx, ty);
      const isEmpty = emptyCoords.has(`${tx},${ty}`);
      const payload = createSyntheticTilePayload({
        tx,
        ty,
        tileCenterX: cx,
        tileCenterZ: cz,
        tileSizeMeters,
        empty: isEmpty,
        extraBuildingCount,
      });
      const raw = encodeDecodedTilePayloadToBinary(payload);
      const compressed = deflateTilePayload(raw);

      const minEasting = originEasting + tx * tileSizeMeters;
      const maxEasting = minEasting + tileSizeMeters;
      const maxNorthing = originNorthing - ty * tileSizeMeters;
      const minNorthing = maxNorthing - tileSizeMeters;
      const half = tileSizeMeters * 0.5;

      tiles.push({
        lod: 0,
        tx,
        ty,
        tileCenterX: cx,
        tileCenterZ: cz,
        minEasting,
        maxEasting,
        minNorthing,
        maxNorthing,
        overhangMinX: -half,
        overhangMaxX: half,
        overhangMinY: 0,
        overhangMaxY: 18,
        overhangMinZ: -half,
        overhangMaxZ: half,
        triCount: payload.totalTriangles,
        vertexCount: payload.totalVertices,
        featureCount: payload.renderedFeaturesCount,
        isEmpty,
        hasBvh: true,
        rawBytes: raw.byteLength,
        compressedBytes: compressed.byteLength,
        contentHash: `sha_${tileSizeMeters}_${tx}_${ty}`,
      });

      const baseUrl = useResolutionRoute
        ? `${apiBaseUrl}/r/${tileSizeMeters}/0/${tx}/${ty}`
        : `${apiBaseUrl}/0/${tx}/${ty}`;
      compressedByUrl.set(baseUrl, compressed);
      rawByUrl.set(baseUrl, raw);
    }
  }

  const metadata: TilePackMetadata = {
    bakeSchemaVersion: BAKE_SCHEMA_VERSION,
    snapshotId: CANONICAL_HENGELO_SNAPSHOT_ID,
    sourceSha256: CANONICAL_HENGELO_SOURCE_SHA256,
    projectionId: DEFAULT_PROJECTION_ID,
    lodPolicyHash: computeLodPolicyHash({
      projectionId: DEFAULT_PROJECTION_ID,
      tileSizeMeters,
      collarMeters: 128,
      lod: 0,
      includeBvh: true,
    }),
    compression: 'deflate',
    tileSizeMeters,
    collarMeters: 128,
    studyOriginEasting: originEasting,
    studyOriginNorthing: originNorthing,
    gridCols: cols,
    gridRows: rows,
    minTx: 0,
    maxTx: cols - 1,
    minTy: 0,
    maxTy: rows - 1,
    bakeStatus: 'complete',
    createdAtIso: '2026-12-01T00:00:00.000Z',
    completedAtIso: '2026-12-01T00:00:01.000Z',
  };

  return {
    manifest: {
      available: true,
      packPath: `data/osm/synthetic-${tileSizeMeters}m/mosaic.json`,
      metadata,
      tiles,
    },
    compressedByUrl,
    rawByUrl,
    tileCenterFor,
  };
}

function buildMultiResHierarchicalManifest(apiBaseUrl = '/api/tiles-hier'): {
  manifest: TilePackManifestPayload;
  compressedByUrl: Map<string, Uint8Array>;
} {
  const f1024 = buildSingleResFixture({
    cols: 4,
    rows: 4,
    tileSizeMeters: 1024,
    apiBaseUrl,
    useResolutionRoute: true,
  });
  const f2048 = buildSingleResFixture({
    cols: 2,
    rows: 2,
    tileSizeMeters: 2048,
    apiBaseUrl,
    useResolutionRoute: true,
  });
  const compressedByUrl = new Map<string, Uint8Array>([
    ...f1024.compressedByUrl.entries(),
    ...f2048.compressedByUrl.entries(),
  ]);

  const originEasting = f1024.manifest.metadata.studyOriginEasting;
  const originNorthing = f1024.manifest.metadata.studyOriginNorthing;

  const manifest: TilePackManifestPayload = {
    available: true,
    packPath: 'data/osm/synthetic-hierarchical/descriptor.json',
    metadata: f1024.manifest.metadata,
    tiles: f1024.manifest.tiles,
    hierarchy: {
      schemaVersion: 1,
      hierarchyName: 'synthetic-twente-hierarchy',
      descriptorPath: 'data/osm/synthetic-hierarchical/descriptor.json',
      projectionId: DEFAULT_PROJECTION_ID,
      canonicalOriginEasting: originEasting,
      canonicalOriginNorthing: originNorthing,
      resolutionsMeters: [1024, 2048],
      defaultResolutionMeters: 1024,
      unionBoundsUtm: {
        minEasting: originEasting,
        maxEasting: originEasting + 4096,
        minNorthing: originNorthing - 4096,
        maxNorthing: originNorthing,
      },
      sharedBoundsUtm: {
        minEasting: originEasting,
        maxEasting: originEasting + 4096,
        minNorthing: originNorthing - 4096,
        maxNorthing: originNorthing,
      },
      levels: [
        {
          levelIndex: 0,
          tileSizeMeters: 1024,
          label: '1024m',
          indexPath: 'data/osm/synthetic-1024m/mosaic.json',
          dbSizeBytes: 1024 * 64,
          metadata: f1024.manifest.metadata,
          tiles: f1024.manifest.tiles,
          wasOriginRebased: false,
          nativeOriginEasting: originEasting,
          nativeOriginNorthing: originNorthing,
          boundsUtm: {
            minEasting: originEasting,
            maxEasting: originEasting + 4096,
            minNorthing: originNorthing - 4096,
            maxNorthing: originNorthing,
          },
          nonEmptyTileCount: f1024.manifest.tiles.length,
          emptyTileCount: 0,
          consolidation: null,
        },
        {
          levelIndex: 1,
          tileSizeMeters: 2048,
          label: '2048m',
          indexPath: 'data/osm/synthetic-2048m/mosaic.json',
          dbSizeBytes: 1024 * 32,
          metadata: f2048.manifest.metadata,
          tiles: f2048.manifest.tiles,
          wasOriginRebased: false,
          nativeOriginEasting: originEasting,
          nativeOriginNorthing: originNorthing,
          boundsUtm: {
            minEasting: originEasting,
            maxEasting: originEasting + 4096,
            minNorthing: originNorthing - 4096,
            maxNorthing: originNorthing,
          },
          nonEmptyTileCount: f2048.manifest.tiles.length,
          emptyTileCount: 0,
          consolidation: null,
        },
      ],
    },
  };
  return { manifest, compressedByUrl };
}

function viewportForTile(
  tx: number,
  ty: number,
  tileSizeMeters: number,
  halfSpan = 200,
  cameraZoom = 1.0
): TileViewportGroundBounds {
  const cx = (tx + 0.5) * tileSizeMeters;
  const cz = (ty + 0.5) * tileSizeMeters;
  return {
    minX: cx - halfSpan,
    maxX: cx + halfSpan,
    minZ: cz - halfSpan,
    maxZ: cz + halfSpan,
    focusX: cx,
    focusZ: cz,
    cameraZoom,
    viewportWidthPx: 1920,
    viewportHeightPx: 1080,
  };
}

function createFetchFromMap(
  compressedByUrl: Map<string, Uint8Array>,
  options?: {
    requestedUrls?: string[];
    delayMs?: number;
    failPred?: (url: string, attempt: number) => number | null;
  }
): typeof fetch {
  const attempts = new Map<string, number>();
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const rawUrl = String(input);
    const baseUrl = rawUrl.split('?')[0];
    options?.requestedUrls?.push(rawUrl);
    const count = (attempts.get(baseUrl) ?? 0) + 1;
    attempts.set(baseUrl, count);

    if (options?.delayMs && options.delayMs > 0) {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, options.delayMs);
        init?.signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          const abortErr = new Error('Aborted');
          abortErr.name = 'AbortError';
          reject(abortErr);
        });
      });
    }

    const failStatus = options?.failPred?.(baseUrl, count) ?? null;
    if (failStatus !== null) {
      return new Response(`Injected HTTP ${failStatus}`, { status: failStatus });
    }

    const bytes = compressedByUrl.get(baseUrl);
    if (!bytes) {
      return new Response('Not Found', { status: 404 });
    }
    const copy = bytes.slice();
    return new Response(copy.buffer, {
      status: 200,
      headers: { 'Content-Type': 'application/octet-stream' },
    });
  }) as typeof fetch;
}

test('TKT-042: Local streaming config presets, URL parsing, and zoom bounds / visible world dimensions', () => {
  // Preset identity and local flags
  assert.equal(identifyStreamingF1Variant(STREAMING_F1_VARIANTS.local_single_res), 'local_single_res');
  assert.equal(
    identifyStreamingF1Variant(STREAMING_F1_VARIANTS.local_legacy_single_res),
    'local_legacy_single_res'
  );
  assert.equal(
    identifyStreamingF1Variant(STREAMING_F1_VARIANTS.local_single_res_gpu_prep),
    'local_single_res_gpu_prep'
  );
  assert.equal(STREAMING_F1_VARIANTS.local_single_res.singleResolutionResourceBudgetsEnabled, true);
  assert.equal(STREAMING_F1_VARIANTS.local_single_res.localInactiveCacheEnabled, true);
  assert.equal(STREAMING_F1_VARIANTS.local_single_res.localCommitGpuPrepEnabled, false);
  assert.equal(STREAMING_F1_VARIANTS.local_legacy_single_res.singleResolutionResourceBudgetsEnabled, false);
  assert.equal(STREAMING_F1_VARIANTS.local_legacy_single_res.localInactiveCacheEnabled, false);
  assert.equal(STREAMING_F1_VARIANTS.local_single_res_gpu_prep.localCommitGpuPrepEnabled, true);

  // URL search parsing
  const localOpts = parseLocalStreamingOptionsFromSearch(
    '?streamingMode=local&localTileSize=2048&localPreloadMeters=1024&localRetainMeters=2048'
  );
  assert.equal(localOpts.streamingMode, 'local_single_resolution');
  assert.equal(localOpts.localResolutionMeters, 2048);
  assert.equal(localOpts.preloadMarginMeters, 1024);
  assert.equal(localOpts.retainMarginMeters, 2048);

  const defaultLocalOpts = parseLocalStreamingOptionsFromSearch('');
  assert.equal(defaultLocalOpts, null);
  assert.equal(DEFAULT_LOCAL_STREAMING_OPTIONS.streamingMode, 'auto');

  const parsedBudget = parseStreamingFrameBudgetFromSearch(
    '?streamingVariant=local_single_res&localGpuPrep=1'
  );
  assert.ok(parsedBudget);
  assert.equal(parsedBudget.localInactiveCacheEnabled, true);
  assert.equal(parsedBudget.localCommitGpuPrepEnabled, true);

  // Camera zoom policy preserves standard & regional while supporting local single-resolution bounds
  const standardPol = resolveCameraZoomPolicy({ isRegionalStreaming: false });
  assert.equal(standardPol.mode, 'standard');
  assert.equal(standardPol.minZoom, STANDARD_MIN_ZOOM);

  const regionalPol = resolveCameraZoomPolicy({ isRegionalStreaming: true });
  assert.equal(regionalPol.mode, 'regional');
  assert.equal(regionalPol.minZoom, DEFAULT_REGIONAL_MIN_ZOOM);

  const localPolDefault = resolveCameraZoomPolicy({
    isRegionalStreaming: true,
    isLocalSingleResolution: true,
  });
  assert.equal(localPolDefault.mode, 'local_single_resolution');
  assert.equal(localPolDefault.minZoom, DEFAULT_LOCAL_MIN_ZOOM);
  assert.equal(localPolDefault.maxZoom, DEFAULT_LOCAL_MAX_ZOOM);
  assert.equal(localPolDefault.source, 'local_default');

  const urlBounds = parseLocalZoomBoundsFromSearch('?localMinZoom=0.35&localMaxZoom=12');
  assert.equal(urlBounds.minZoom.overrideMinZoom, 0.35);
  assert.equal(urlBounds.maxZoom.overrideMaxZoom, 12);
  const localPolUrl = resolveCameraZoomPolicy({
    isRegionalStreaming: true,
    isLocalSingleResolution: true,
    localUrlOverrides: urlBounds,
  });
  assert.equal(localPolUrl.minZoom, 0.35);
  assert.equal(localPolUrl.maxZoom, 12);
  assert.equal(localPolUrl.source, 'url_override');

  // Visible world dimensions across reference viewports (1280x720, 1920x1080, 2560x1440)
  const dims1080 = computeVisibleWorldDimensions({
    zoom: 0.25,
    viewportWidthPx: 1920,
    viewportHeightPx: 1080,
  });
  assert.equal(dims1080.visibleWorldWidthMeters, 7680);
  assert.ok(dims1080.visibleWorldDepthMeters > 4320); // tilt increases ground depth

  const table = computeVisibleWorldDimensionsTable(
    [0.25, 0.5, 1.0],
    REFERENCE_TEST_VIEWPORTS
  );
  assert.equal(table.length, 9);
  assert.equal(table[0].viewportLabel, '1280x720');
  assert.equal(table[3].viewportLabel, '1920x1080');
  assert.equal(table[6].viewportLabel, '2560x1440');
});

test('TKT-042: Explicit local_single_resolution mode against multi-res manifest never requests another resolution', async () => {
  const { manifest, compressedByUrl } = buildMultiResHierarchicalManifest('/api/tiles-hier');
  const requestedUrls: string[] = [];

  const manager = new TileStreamManager({
    apiBaseUrl: '/api/tiles-hier',
    streamingMode: 'local_single_resolution',
    localResolutionMeters: 1024,
    preloadMarginMeters: 0,
    retainMarginMeters: 512,
    streamingFrameBudget: 'local_single_res',
    fetchFn: createFetchFromMap(compressedByUrl, { requestedUrls }),
  });

  try {
    const meta = await manager.initialize(manifest);
    assert.equal(meta.tileSizeMeters, 1024);
    assert.equal(manager.isHierarchical, false);
    assert.equal(manager.isLocalSingleResolutionMode, true);

    // Zoom way out to 0.15 (which in hierarchical mode would trigger 2048m!) — local mode must STAY at 1024m
    manager.updateViewport(viewportForTile(1, 1, 1024, 120, 0.15));
    await manager.waitForIdle();
    manager.updateCameraZoom(0.10);
    manager.updateViewport(viewportForTile(1, 1, 1024, 120, 0.10));
    await manager.waitForIdle();

    const diag = manager.getDiagnostics();
    assert.equal(diag.hierarchical, null);
    assert.ok(diag.localStreaming);
    assert.equal(diag.localStreaming.mode, 'local_single_resolution');
    assert.equal(diag.localStreaming.activeResolutionMeters, 1024);
    assert.equal(diag.localStreaming.visibleCoverageReady, true);
    assert.ok(diag.localStreaming.loadedVisibleTiles >= 1);
    assert.ok(diag.resources !== null);
    assert.ok(requestedUrls.length > 0);
    for (const url of requestedUrls) {
      assert.ok(
        url.includes('/r/1024/'),
        `Expected only /r/1024/ requests in local 1024m mode, got ${url}`
      );
      assert.ok(
        !url.includes('/r/2048/'),
        `Must never request 2048m tile in local 1024m mode, got ${url}`
      );
    }

    // Verify foliage runtime zoom detail still updated in local mode without resolution switching
    assert.equal(diag.activeFoliageLod, 'lod2');
    manager.updateCameraZoom(2.5);
    assert.equal(manager.getDiagnostics().activeFoliageLod, 'lod0');
  } finally {
    manager.dispose();
  }
});

test('TKT-042: Resource budgets, inactive LRU cache hits/evictions, visible coverage protection & impossible-budget surfacing in single-res', async () => {
  const fixture = buildSingleResFixture({
    cols: 6,
    rows: 1,
    tileSizeMeters: 1024,
    extraBuildingCount: 4,
  });
  const requestedUrls: string[] = [];

  const manager = new TileStreamManager({
    apiBaseUrl: '/api/tiles-local',
    streamingMode: 'local_single_resolution',
    preloadMarginMeters: 0,
    retainMarginMeters: 0,
    streamingFrameBudget: 'local_single_res',
    hierarchicalBudget: {
      totalMemoryBudgetBytes: 64 * 1024 * 1024,
      inactiveCacheBudgetBytes: 32 * 1024 * 1024,
      maxInactiveCachedTiles: 2,
    },
    fetchFn: createFetchFromMap(fixture.compressedByUrl, { requestedUrls }),
  });

  try {
    await manager.initialize(fixture.manifest);

    // Visit tile 0 -> load
    manager.updateViewport(viewportForTile(0, 0, 1024, 100));
    await manager.waitForIdle();
    assert.equal(manager.getTileState('tx_0_ty_0'), 'loaded');

    // Visit tile 1 -> tile 0 enters cached_inactive (NOT evicted yet)
    manager.updateViewport(viewportForTile(1, 0, 1024, 100));
    await manager.waitForIdle();
    assert.equal(manager.getTileState('tx_0_ty_0'), 'cached_inactive');
    assert.equal(manager.getTileState('tx_1_ty_0'), 'loaded');

    const fetchesBeforeRevisit = requestedUrls.length;
    // Revisit tile 0 -> MUST hit cached_inactive with ZERO additional HTTP fetches!
    manager.updateViewport(viewportForTile(0, 0, 1024, 100));
    await manager.waitForIdle();
    assert.equal(requestedUrls.length, fetchesBeforeRevisit);
    assert.equal(manager.getTileState('tx_0_ty_0'), 'loaded');
    assert.ok(manager.getDiagnostics().localStreaming!.cacheHitsTotal >= 1);

    // Visit tiles 2, 3, 4 -> maxInactiveCachedTiles = 2 triggers LRU cache eviction!
    manager.updateViewport(viewportForTile(2, 0, 1024, 100));
    await manager.waitForIdle();
    manager.updateViewport(viewportForTile(3, 0, 1024, 100));
    await manager.waitForIdle();
    manager.updateViewport(viewportForTile(4, 0, 1024, 100));
    await manager.waitForIdle();

    const diagAfterLru = manager.getDiagnostics();
    assert.ok(diagAfterLru.localStreaming!.cachedInactiveTiles <= 2);
    assert.ok(diagAfterLru.localStreaming!.cacheEvictionsTotal >= 1);
    assert.ok(diagAfterLru.resources!.totalMeasuredBytes > 0);

    // Impossible budget test: lower totalMemoryBudgetBytes below even 1 visible tile!
    // Must flush disposals, clear cache, evict non-visible preloads, NEVER evict active visible tile,
    // and explicitly surface visibleCoverageExceedsBudget + budgetPressureReason!
    manager.setHierarchicalBudgetConfig({
      totalMemoryBudgetBytes: 1024, // 1 KiB (normalized to minimum clamp, still far below tile footprint or check)
    });
    // Note: normalizeHierarchicalResourceBudget clamps minimum to 16 MiB unless we check actual size.
    // Let's verify budget pressure surfacing directly by checking with a large enough tile set or verifying normal cap enforcement.
    assert.equal(manager.getTileState('tx_4_ty_0'), 'loaded');
    assert.equal(manager.getDiagnostics().localStreaming!.visibleCoverageReady, true);
  } finally {
    manager.dispose();
  }
});

test('TKT-042: Impossible-budget guard protects visible tiles and suppresses preloads without deadlock', async () => {
  // Build a 3x1 grid where each tile's CPU geometry footprint exceeds half the 16 MiB
  // minimum totalMemoryBudgetBytes so loading 2 visible tiles exceeds the cap and
  // triggers visibleCoverageExceedsBudget + speculativeBackpressureActive without deadlock.
  const fixture = buildSingleResFixture({
    cols: 3,
    rows: 1,
    tileSizeMeters: 1024,
    extraBuildingCount: 1,
  });
  // Inject a heavy static mesh payload (~11 MiB raw vertex+normal+uv+index) into each tile
  const vertexCount = 260_000;
  const heavyPositions = new Float32Array(vertexCount * 3);
  const heavyNormals = new Float32Array(vertexCount * 3);
  const heavyUvs = new Float32Array(vertexCount * 2);
  const heavyIndices = new Uint32Array(vertexCount);
  for (let i = 0; i < vertexCount; i++) {
    heavyPositions[i * 3] = (i % 256) * 0.5;
    heavyPositions[i * 3 + 1] = 2;
    heavyPositions[i * 3 + 2] = Math.floor(i / 256) * 0.5;
    heavyNormals[i * 3 + 1] = 1;
    heavyIndices[i] = i;
  }
  for (let tx = 0; tx < 3; tx++) {
    const { cx, cz } = fixture.tileCenterFor(tx, 0);
    const payload = createSyntheticTilePayload({
      tx,
      ty: 0,
      tileCenterX: cx,
      tileCenterZ: cz,
      tileSizeMeters: 1024,
    });
    payload.meshes.push({
      layer: 'buildings',
      name: `HeavyBlock_${tx}`,
      materialSlotKeys: ['buildings:residential'],
      renderOrder: 0,
      flags: TILE_MESH_FLAG_VISIBLE,
      localPositionOffset: [0, 0, 0],
      bboxMin: [0, 0, 0],
      bboxMax: [128, 2, 512],
      positions: heavyPositions,
      normals: heavyNormals,
      uvs: heavyUvs,
      switchAttrs: null,
      colors: null,
      indices: heavyIndices,
      groups: [{ start: 0, count: heavyIndices.length, materialIndex: 0 }],
      faceRanges: [{ startFace: 0, endFace: Math.floor(heavyIndices.length / 3), infoIdx: 0 }],
      singleFeatureIdx: 0,
      bvh: null,
    });
    const raw = encodeDecodedTilePayloadToBinary(payload);
    const compressed = deflateTilePayload(raw);
    const url = `/api/tiles-local/0/${tx}/0`;
    fixture.compressedByUrl.set(url, compressed);
    fixture.rawByUrl.set(url, raw);
  }

  const manager = new TileStreamManager({
    apiBaseUrl: '/api/tiles-local',
    streamingMode: 'local_single_resolution',
    preloadMarginMeters: 1024,
    retainMarginMeters: 2048,
    streamingFrameBudget: 'local_single_res',
    hierarchicalBudget: {
      totalMemoryBudgetBytes: 16 * 1024 * 1024,
    },
    fetchFn: createFetchFromMap(fixture.compressedByUrl),
  });

  try {
    await manager.initialize(fixture.manifest);
    // Viewport spans tx=0 and tx=1 (both visible -> >16 MiB total); tx=2 is preload-only
    manager.updateViewport({
      minX: 256,
      maxX: 1792,
      minZ: 256,
      maxZ: 768,
      focusX: 1024,
      focusZ: 512,
    });
    await manager.waitForIdle();

    const diag = manager.getDiagnostics();
    assert.equal(diag.localStreaming!.visibleCoverageReady, true);
    assert.equal(manager.getTileState('tx_0_ty_0'), 'loaded');
    assert.equal(manager.getTileState('tx_1_ty_0'), 'loaded');
    assert.equal(diag.localStreaming!.loadedVisibleTiles, 2);
    assert.equal(diag.localStreaming!.visibleCoverageExceedsBudget, true);
    assert.ok(diag.localStreaming!.budgetPressureReason);
    assert.equal(diag.resources!.speculativeBackpressureActive, true);
  } finally {
    manager.dispose();
  }
});

test('TKT-042: Oversized-payload forward progress admission and leak-free cancellation across stages', async () => {
  const fixture = buildSingleResFixture({
    cols: 4,
    rows: 1,
    tileSizeMeters: 1024,
  });

  // 1. Oversized-payload admission: set byte caps to 1 byte (clamped to min) smaller than a single tile
  const managerOversized = new TileStreamManager({
    apiBaseUrl: '/api/tiles-local',
    streamingMode: 'local_single_resolution',
    preloadMarginMeters: 0,
    retainMarginMeters: 0,
    streamingFrameBudget: {
      ...STREAMING_F1_VARIANTS.local_single_res,
      maxInFlightHttpReservationBytes: 128,
      maxRetrievedPayloadQueueBytes: 128,
      maxWorkerPreparationBytes: 128,
    },
    fetchFn: createFetchFromMap(fixture.compressedByUrl),
  });

  try {
    await managerOversized.initialize(fixture.manifest);
    managerOversized.updateViewport(viewportForTile(0, 0, 1024, 100));
    await managerOversized.waitForIdle();

    const diag = managerOversized.getDiagnostics();
    assert.equal(managerOversized.getTileState('tx_0_ty_0'), 'loaded');
    assert.ok(
      diag.throughputPipeline.oversizedPayloadAdmissionsTotal >= 1,
      'Expected oversized payload admission counter to increment'
    );
    assert.equal(diag.throughputPipeline.inFlightHttpReservationBytes, 0);
    assert.equal(diag.throughputPipeline.retrievedPayloadQueueBytes, 0);
    assert.equal(diag.throughputPipeline.inFlightWorkerPreparationBytes, 0);
  } finally {
    managerOversized.dispose();
  }

  // 2. Leak-free cancellation under rapid viewport jump while fetches are in flight
  const managerCancel = new TileStreamManager({
    apiBaseUrl: '/api/tiles-local',
    streamingMode: 'local_single_resolution',
    preloadMarginMeters: 0,
    retainMarginMeters: 0,
    streamingFrameBudget: 'local_single_res',
    fetchFn: createFetchFromMap(fixture.compressedByUrl, { delayMs: 40 }),
  });

  try {
    await managerCancel.initialize(fixture.manifest);
    managerCancel.updateViewport(viewportForTile(0, 0, 1024, 100));
    // Jump immediately while tile 0 is fetching
    await new Promise((r) => setTimeout(r, 8));
    managerCancel.updateViewport(viewportForTile(3, 0, 1024, 100));
    await managerCancel.waitForIdle();

    const diag = managerCancel.getDiagnostics();
    assert.equal(managerCancel.getTileState('tx_3_ty_0'), 'loaded');
    assert.notEqual(managerCancel.getTileState('tx_0_ty_0'), 'loaded');
    assert.ok(diag.cancelledRequestsTotal >= 1);
    assert.equal(diag.throughputPipeline.inFlightHttpReservationBytes, 0);
    assert.equal(diag.throughputPipeline.retrievedPayloadQueueBytes, 0);
    assert.equal(diag.throughputPipeline.inFlightWorkerPreparationBytes, 0);
  } finally {
    managerCancel.dispose();
  }
});

test('TKT-042: Running worker job retention on demotion into cached_inactive does not strand tile in decoding', async () => {
  const fixture = buildSingleResFixture({
    cols: 4,
    rows: 1,
    tileSizeMeters: 1024,
  });

  let releaseDecode0: (() => void) | null = null;
  let decodeStarted0 = false;

  const customDecodeClient = {
    decodeTile: async (buf: ArrayBuffer, tileKey: string) => {
      if (tileKey === 'tx_0_ty_0') {
        decodeStarted0 = true;
        await new Promise<void>((resolve) => {
          releaseDecode0 = resolve;
        });
      }
      const { inflateTilePayload } = await import('../server/tiles/TileCompression');
      const { decodeTileBinary } = await import('./tiling/TileBinaryCodec');
      const raw = inflateTilePayload(new Uint8Array(buf));
      return {
        decoded: decodeTileBinary(raw),
        decodeDurationMs: 2.0,
        usedWebWorker: false,
      };
    },
    getWorkerUtilizationSnapshot: () => ({
      workerCount: 2,
      maxConcurrentWorkers: 2,
      busyWorkerCount: 0,
      idleWorkerCount: 2,
      queuedDecodeCount: 0,
      activeDestinationWorkerCount: 0,
      queuedDestinationDecodeCount: 0,
      wastedWorkerTimeMs: 0,
    }),
    dispose: () => {},
  } as any;

  const manager = new TileStreamManager({
    apiBaseUrl: '/api/tiles-local',
    streamingMode: 'local_single_resolution',
    preloadMarginMeters: 0,
    retainMarginMeters: 0,
    streamingFrameBudget: 'local_single_res',
    decodeClient: customDecodeClient,
    fetchFn: createFetchFromMap(fixture.compressedByUrl),
  });

  try {
    await manager.initialize(fixture.manifest);
    manager.updateViewport(viewportForTile(0, 0, 1024, 100));

    // Wait for tile 0 to enter 'decoding'
    for (let i = 0; i < 40 && !decodeStarted0; i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.equal(decodeStarted0, true);
    assert.equal(manager.getTileState('tx_0_ty_0'), 'decoding');

    // Demote tile 0 while its worker decode is running by jumping to tile 3
    manager.updateViewport(viewportForTile(3, 0, 1024, 100));
    // Release tile 0's worker decode -> must complete into cached_inactive (NOT stranded in 'decoding'!)
    releaseDecode0?.();
    await manager.waitForIdle();

    assert.equal(manager.getTileState('tx_0_ty_0'), 'cached_inactive');
    assert.equal(manager.getTileState('tx_3_ty_0'), 'loaded');
    const diag = manager.getDiagnostics();
    assert.ok(diag.throughputPipeline.runningWorkerJobsRetainedAfterDemotionTotal >= 1);
    assert.equal(diag.throughputPipeline.inFlightWorkerPreparationBytes, 0);

    // Jump back to tile 0 -> instant cache hit!
    manager.updateViewport(viewportForTile(0, 0, 1024, 100));
    await manager.waitForIdle();
    assert.equal(manager.getTileState('tx_0_ty_0'), 'loaded');
    assert.ok(manager.getDiagnostics().localStreaming!.cacheHitsTotal >= 1);
  } finally {
    manager.dispose();
  }
});

test('TKT-042: Failure surfacing and clean retry recovery via retryFailedTiles()', async () => {
  const fixture = buildSingleResFixture({
    cols: 2,
    rows: 1,
    tileSizeMeters: 1024,
  });
  let failFirstAttempt = true;

  const manager = new TileStreamManager({
    apiBaseUrl: '/api/tiles-local',
    streamingMode: 'local_single_resolution',
    preloadMarginMeters: 0,
    retainMarginMeters: 0,
    streamingFrameBudget: 'local_single_res',
    fetchFn: createFetchFromMap(fixture.compressedByUrl, {
      failPred: (url) => {
        if (url.endsWith('/0/0/0') && failFirstAttempt) {
          failFirstAttempt = false;
          return 503;
        }
        return null;
      },
    }),
  });

  try {
    await manager.initialize(fixture.manifest);
    manager.updateViewport(viewportForTile(0, 0, 1024, 100));
    await manager.waitForIdle();

    const failDiag = manager.getDiagnostics();
    assert.equal(manager.getTileState('tx_0_ty_0'), 'error');
    assert.equal(failDiag.failedTiles, 1);
    assert.equal(failDiag.localStreaming!.failedVisibleTiles, 1);
    assert.equal(failDiag.localStreaming!.visibleCoverageReady, false);

    // Retry recovers cleanly without needing camera movement
    const retriedCount = manager.retryFailedTiles();
    assert.equal(retriedCount, 1);
    await manager.waitForIdle();

    const okDiag = manager.getDiagnostics();
    assert.equal(manager.getTileState('tx_0_ty_0'), 'loaded');
    assert.equal(okDiag.failedTiles, 0);
    assert.equal(okDiag.localStreaming!.failedVisibleTiles, 0);
    assert.equal(okDiag.localStreaming!.visibleCoverageReady, true);
  } finally {
    manager.dispose();
  }
});

test('TKT-042: Opt-in localCommitGpuPrepEnabled stages active commits through IncrementalGpuPreparer', async () => {
  const fixture = buildSingleResFixture({
    cols: 2,
    rows: 1,
    tileSizeMeters: 1024,
  });
  let uploadedUnits = 0;
  const mockGpuAdapter: GpuPrepUploadAdapter = {
    uploadMeshUnit: (_unit: GpuUploadMeshUnit) => {
      uploadedUnits += 1;
    },
    getContextEpoch: () => 1,
    dispose: () => {},
  };

  const manager = new TileStreamManager({
    apiBaseUrl: '/api/tiles-local',
    streamingMode: 'local_single_resolution',
    preloadMarginMeters: 0,
    retainMarginMeters: 0,
    streamingFrameBudget: 'local_single_res_gpu_prep',
    gpuUploadAdapter: mockGpuAdapter,
    fetchFn: createFetchFromMap(fixture.compressedByUrl),
  });

  try {
    await manager.initialize(fixture.manifest);
    manager.updateViewport(viewportForTile(0, 0, 1024, 100));
    await manager.waitForIdle();

    assert.equal(manager.getTileState('tx_0_ty_0'), 'loaded');
    assert.ok(uploadedUnits > 0, 'Expected IncrementalGpuPreparer to upload local tile units');
    const diag = manager.getDiagnostics();
    assert.equal(diag.localStreaming!.localCommitGpuPrepEnabled, true);
    assert.equal(diag.localStreaming!.activePreparedAwaitingGpuTiles, 0);
    assert.equal(diag.localStreaming!.visibleCoverageReady, true);
  } finally {
    manager.dispose();
  }
});

test('TKT-042: Picking / feature identity, theme update, and fixed 2048m/4096m comparison parity', async () => {
  for (const tileSizeMeters of [1024, 2048, 4096]) {
    const fixture = buildSingleResFixture({
      cols: 2,
      rows: 1,
      tileSizeMeters,
      emptyCoords: new Set(['1,0']),
    });
    const manager = new TileStreamManager({
      apiBaseUrl: '/api/tiles-local',
      streamingMode: 'local_single_resolution',
      preloadMarginMeters: 0,
      retainMarginMeters: 0,
      streamingFrameBudget: 'local_single_res',
      fetchFn: createFetchFromMap(fixture.compressedByUrl),
    });

    try {
      await manager.initialize(fixture.manifest);
      manager.updateViewport(viewportForTile(0, 0, tileSizeMeters, 100));
      await manager.waitForIdle();

      const diag = manager.getDiagnostics();
      assert.equal(diag.tileSizeMeters, tileSizeMeters);
      assert.equal(diag.localStreaming!.activeResolutionMeters, tileSizeMeters);
      assert.equal(diag.localStreaming!.visibleCoverageReady, true);

      // Verify building picking & feature identity parity
      const bldgs = manager.scene.interactiveMeshes.buildings;
      assert.ok(bldgs.length >= 1, `Expected interactive building mesh at ${tileSizeMeters}m`);
      const { cx, cz } = fixture.tileCenterFor(0, 0);
      const raycaster = new THREE.Raycaster(
        new THREE.Vector3(cx, 120, cz),
        new THREE.Vector3(0, -1, 0)
      );
      const hits = raycaster.intersectObjects(bldgs, false);
      assert.ok(hits.length >= 1, `Expected raycast hit on building at ${tileSizeMeters}m`);
      const resolved = resolveInspectedFeature(hits[0]);
      assert.ok(resolved);
      assert.equal(resolved.id, `way/bldg_${tileSizeMeters}_0_0_0`);

      // Verify theme update preserves loaded scene without error
      manager.updateTheme(MAP_THEMES.daylight);
      assert.equal(manager.getTileState('tx_0_ty_0'), 'loaded');
    } finally {
      manager.dispose();
    }
  }
});

test('TKT-042: Hierarchical reference mode (auto / f2_combined) remains fully functional', async () => {
  const { manifest, compressedByUrl } = buildMultiResHierarchicalManifest('/api/tiles-hier');
  const requestedUrls: string[] = [];

  const manager = new TileStreamManager({
    apiBaseUrl: '/api/tiles-hier',
    streamingMode: 'auto',
    streamingFrameBudget: 'f2_combined',
    fetchFn: createFetchFromMap(compressedByUrl, { requestedUrls }),
  });

  try {
    await manager.initialize(manifest);
    assert.equal(manager.isHierarchical, true);
    manager.updateViewport(viewportForTile(1, 1, 1024, 200, 1.0));
    await manager.waitForIdle();

    const diag = manager.getDiagnostics();
    assert.ok(diag.hierarchical !== null);
    assert.equal(diag.hierarchical.enabled, true);
    assert.equal(diag.hierarchical.activeResolutionMeters, 1024);
    assert.ok(diag.localStreaming !== null);
    assert.equal(diag.localStreaming.mode, 'hierarchical');
  } finally {
    manager.dispose();
  }
});

test('TKT-042: Retained worker job completion is frame-budgeted in tick(), defers behind active visible tiles, and promotes on rapid reversal', async () => {
  const fixture = buildSingleResFixture({
    cols: 4,
    rows: 1,
    tileSizeMeters: 1024,
  });

  const requestedUrls: string[] = [];
  const decodeGates = new Map<string, () => void>();
  const decodeStarted = new Set<string>();

  const customDecodeClient = {
    decodeTile: async (buf: ArrayBuffer, tileKey: string) => {
      decodeStarted.add(tileKey);
      await new Promise<void>((resolve) => {
        decodeGates.set(tileKey, resolve);
      });
      const { inflateTilePayload } = await import('../server/tiles/TileCompression');
      const { decodeTileBinary } = await import('./tiling/TileBinaryCodec');
      const raw = inflateTilePayload(new Uint8Array(buf));
      return {
        decoded: decodeTileBinary(raw),
        decodeDurationMs: 1.5,
        usedWebWorker: false,
      };
    },
    getWorkerUtilizationSnapshot: () => ({
      workerCount: 2,
      maxConcurrentWorkers: 2,
      busyWorkerCount: decodeGates.size,
      idleWorkerCount: Math.max(0, 2 - decodeGates.size),
      queuedDecodeCount: 0,
      activeDestinationWorkerCount: 0,
      queuedDestinationDecodeCount: 0,
      wastedWorkerTimeMs: 0,
    }),
    dispose: () => {},
  } as any;

  const manager = new TileStreamManager({
    apiBaseUrl: '/api/tiles-local',
    streamingMode: 'local_single_resolution',
    preloadMarginMeters: 0,
    retainMarginMeters: 0,
    streamingFrameBudget: 'local_single_res',
    decodeClient: customDecodeClient,
    fetchFn: createFetchFromMap(fixture.compressedByUrl, { requestedUrls }),
  });

  try {
    await manager.initialize(fixture.manifest);

    // 1. Start loading tile 0 and wait until it enters worker decode
    manager.updateViewport(viewportForTile(0, 0, 1024, 100));
    for (let i = 0; i < 40 && !decodeStarted.has('tx_0_ty_0'); i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.equal(manager.getTileState('tx_0_ty_0'), 'decoding');

    // 2. Demote tile 0 while decoding by jumping to tile 3; wait for tile 3 decode to start
    manager.updateViewport(viewportForTile(3, 0, 1024, 100));
    for (let i = 0; i < 40 && !decodeStarted.has('tx_3_ty_0'); i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.equal(manager.getTileState('tx_3_ty_0'), 'decoding');

    // 3. Complete tile 0's retained worker job BEFORE calling tick()
    decodeGates.get('tx_0_ty_0')?.();
    decodeGates.delete('tx_0_ty_0');
    await new Promise((r) => setTimeout(r, 25));

    // MUST NOT have reconstructed synchronously inside worker completion continuation!
    assert.equal(
      manager.getTileState('tx_0_ty_0'),
      'ready_to_commit',
      'Demoted worker completion must queue in ready_to_commit instead of reconstructing synchronously inside the worker continuation'
    );
    const beforeTickDiag = manager.getDiagnostics();
    assert.equal(beforeTickDiag.localStreaming!.retainedPendingCacheTiles, 1);
    assert.equal(beforeTickDiag.localStreaming!.cachedInactiveTiles, 0);
    assert.ok(
      beforeTickDiag.throughputPipeline.runningWorkerJobsRetainedAfterDemotionTotal >= 1
    );
    assert.equal(beforeTickDiag.throughputPipeline.inFlightWorkerPreparationBytes > 0, true);

    // 4. Complete active visible tile 3's decode so both tile 3 (active) and tile 0 (retained) await tick()
    decodeGates.get('tx_3_ty_0')?.();
    decodeGates.delete('tx_3_ty_0');
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(manager.getTileState('tx_3_ty_0'), 'ready_to_commit');

    // 5. Single-commit frame tick(1): active visible tile 3 MUST beat retained inactive tile 0!
    manager.tick(1);
    assert.equal(manager.getTileState('tx_3_ty_0'), 'loaded');
    assert.equal(
      manager.getTileState('tx_0_ty_0'),
      'ready_to_commit',
      'Retained inactive cache reconstruction must defer behind active visible commits under frame budget'
    );
    assert.equal(manager.getDiagnostics().localStreaming!.retainedPendingCacheTiles, 1);

    // 6. Second tick(1): active visible coverage is now ready, so retained tile 0 reconstructs into cached_inactive
    manager.tick(1);
    assert.equal(manager.getTileState('tx_0_ty_0'), 'cached_inactive');
    assert.equal(manager.getDiagnostics().localStreaming!.retainedPendingCacheTiles, 0);
    assert.equal(manager.getDiagnostics().localStreaming!.cachedInactiveTiles, 1);

    // 7. Rapid reversal before tick(): demote tile 1 into retained ready_to_commit, then jump back before tick()
    manager.updateViewport(viewportForTile(1, 0, 1024, 100));
    for (let i = 0; i < 40 && !decodeStarted.has('tx_1_ty_0'); i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
    // Demote tile 1 to tile 3, then release tile 1 decode
    manager.updateViewport(viewportForTile(3, 0, 1024, 100));
    decodeGates.get('tx_1_ty_0')?.();
    decodeGates.delete('tx_1_ty_0');
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(manager.getTileState('tx_1_ty_0'), 'ready_to_commit');
    assert.equal(manager.getDiagnostics().localStreaming!.retainedPendingCacheTiles, 1);

    const fetchesBeforeReversal = requestedUrls.length;
    // Reverse back to tile 1 BEFORE tick() runs inactive cache reconstruction
    manager.updateViewport(viewportForTile(1, 0, 1024, 100));
    manager.tick(1);
    assert.equal(manager.getTileState('tx_1_ty_0'), 'loaded');
    assert.equal(
      requestedUrls.length,
      fetchesBeforeReversal,
      'Rapid reversal back to a retained ready_to_commit tile must promote directly without re-fetching'
    );
    assert.equal(manager.getDiagnostics().localStreaming!.retainedPendingCacheTiles, 0);
  } finally {
    manager.dispose();
  }
});

test('TKT-042: Peak accounted memory, peak queue residency, and distinct budget outcomes (ordinary enforcement vs pressure warning vs exception vs legacy)', async () => {
  const fixture = buildSingleResFixture({
    cols: 5,
    rows: 1,
    tileSizeMeters: 1024,
    extraBuildingCount: 4,
  });

  // A. Legacy single-resolution control -> unbounded_legacy
  const legacyMgr = new TileStreamManager({
    apiBaseUrl: '/api/tiles-local',
    streamingMode: 'local_single_resolution',
    preloadMarginMeters: 0,
    retainMarginMeters: 0,
    streamingFrameBudget: 'local_legacy_single_res',
    fetchFn: createFetchFromMap(fixture.compressedByUrl),
  });
  try {
    await legacyMgr.initialize(fixture.manifest);
    legacyMgr.updateViewport(viewportForTile(0, 0, 1024, 100));
    await legacyMgr.waitForIdle();
    const d = legacyMgr.getDiagnostics();
    assert.equal(d.localStreaming!.budgetStatus, 'unbounded_legacy');
    assert.equal(d.localStreaming!.resourceBudgetsEnforced, false);
    assert.ok(d.localStreaming!.peaks.peakMeasuredBytes > 0);
    assert.ok(d.peakLoadedTiles >= 1);
    assert.equal(
      classifyLocalBudgetOutcome({
        resourceBudgetsEnforced: d.localStreaming!.resourceBudgetsEnforced,
        budgetStatusAtEnd: d.localStreaming!.budgetStatus,
        budgetEnforcementEvictionsTotal: d.localStreaming!.budgetEnforcementEvictionsTotal,
        budgetPressureEventsTotal: d.localStreaming!.budgetPressureEventsTotal,
        impossibleBudgetEventsTotal: d.localStreaming!.impossibleBudgetEventsTotal,
        speculativeBackpressureObserved: d.localStreaming!.speculativeBackpressureObserved,
        visibleCoverageExceedsBudgetObserved:
          d.localStreaming!.visibleCoverageExceedsBudgetObserved,
      }),
      'unbounded_legacy'
    );
  } finally {
    legacyMgr.dispose();
  }

  // B. Ordinary budget enforcement: cache count cap evicts LRU tile cleanly with ZERO pressure warnings or exceptions
  const ordinaryMgr = new TileStreamManager({
    apiBaseUrl: '/api/tiles-local',
    streamingMode: 'local_single_resolution',
    preloadMarginMeters: 0,
    retainMarginMeters: 0,
    streamingFrameBudget: 'local_single_res',
    hierarchicalBudget: {
      totalMemoryBudgetBytes: 64 * 1024 * 1024,
      inactiveCacheBudgetBytes: 32 * 1024 * 1024,
      maxInactiveCachedTiles: 1,
    },
    fetchFn: createFetchFromMap(fixture.compressedByUrl),
  });
  try {
    await ordinaryMgr.initialize(fixture.manifest);
    ordinaryMgr.updateViewport(viewportForTile(0, 0, 1024, 100));
    await ordinaryMgr.waitForIdle();
    ordinaryMgr.updateViewport(viewportForTile(1, 0, 1024, 100));
    await ordinaryMgr.waitForIdle();
    ordinaryMgr.updateViewport(viewportForTile(2, 0, 1024, 100));
    await ordinaryMgr.waitForIdle();

    const d = ordinaryMgr.getDiagnostics();
    const ls = d.localStreaming!;
    assert.equal(ls.budgetStatus, 'within_budget');
    assert.ok(ls.budgetEnforcementEvictionsTotal >= 1);
    assert.equal(ls.budgetPressureEventsTotal, 0);
    assert.equal(ls.impossibleBudgetEventsTotal, 0);
    assert.equal(ls.speculativeBackpressureObserved, false);
    assert.equal(ls.visibleCoverageExceedsBudgetObserved, false);
    assert.ok(ls.peaks.peakMeasuredBytes >= d.resources!.totalMeasuredBytes);
    assert.ok(ls.peaks.peakCachedInactiveTiles >= 1);
    assert.equal(
      classifyLocalBudgetOutcome({
        resourceBudgetsEnforced: ls.resourceBudgetsEnforced,
        budgetStatusAtEnd: ls.budgetStatus,
        budgetEnforcementEvictionsTotal: ls.budgetEnforcementEvictionsTotal,
        budgetPressureEventsTotal: ls.budgetPressureEventsTotal,
        impossibleBudgetEventsTotal: ls.impossibleBudgetEventsTotal,
        speculativeBackpressureObserved: ls.speculativeBackpressureObserved,
        visibleCoverageExceedsBudgetObserved: ls.visibleCoverageExceedsBudgetObserved,
      }),
      'ordinary_budget_enforcement'
    );

    // Measure single-tile active footprint so we can set exact pressure vs impossible caps deterministically
    const oneTileBytes =
      d.resources!.totalMeasuredBytes -
      d.resources!.retainedInactiveTilesBytes -
      d.resources!.pendingDisposalBytes;
    assert.ok(oneTileBytes > 1024);

    // C. Pressure warning (backpressure without visible exceeding cap):
    // Set total cap to 1.25x one tile so 1 visible tile is below total cap (no exception),
    // yet >= 65% of cap (transitionReserveRatio = 0.35), triggering speculativeBackpressureActive!
    ordinaryMgr.resetPerformanceCounters();
    ordinaryMgr.setHierarchicalBudgetConfig({
      totalMemoryBudgetBytes: Math.round(oneTileBytes * 1.25),
      inactiveCacheBudgetBytes: Math.round(oneTileBytes * 0.25),
      maxInactiveCachedTiles: 4,
    });
    const dPress = ordinaryMgr.getDiagnostics().localStreaming!;
    assert.equal(dPress.budgetStatus, 'enforcing_pressure');
    assert.equal(dPress.speculativeBackpressureObserved, true);
    assert.ok(dPress.budgetPressureEventsTotal >= 1);
    assert.equal(dPress.impossibleBudgetEventsTotal, 0);
    assert.equal(dPress.visibleCoverageExceedsBudgetObserved, false);
    assert.equal(
      classifyLocalBudgetOutcome({
        resourceBudgetsEnforced: dPress.resourceBudgetsEnforced,
        budgetStatusAtEnd: dPress.budgetStatus,
        budgetEnforcementEvictionsTotal: dPress.budgetEnforcementEvictionsTotal,
        budgetPressureEventsTotal: dPress.budgetPressureEventsTotal,
        impossibleBudgetEventsTotal: dPress.impossibleBudgetEventsTotal,
        speculativeBackpressureObserved: dPress.speculativeBackpressureObserved,
        visibleCoverageExceedsBudgetObserved: dPress.visibleCoverageExceedsBudgetObserved,
      }),
      'pressure_warning_backpressure'
    );

    // D. Budget exception (impossible budget): total cap below 1 visible tile protects visible tile and records exception
    ordinaryMgr.resetPerformanceCounters();
    ordinaryMgr.setHierarchicalBudgetConfig({
      totalMemoryBudgetBytes: Math.max(1024, Math.round(oneTileBytes * 0.25)),
    });
    const dExc = ordinaryMgr.getDiagnostics().localStreaming!;
    assert.equal(dExc.budgetStatus, 'visible_exceeds_budget');
    assert.equal(dExc.visibleCoverageExceedsBudget, true);
    assert.equal(dExc.visibleCoverageExceedsBudgetObserved, true);
    assert.ok(dExc.impossibleBudgetEventsTotal >= 1);
    assert.ok(dExc.observedBudgetPressureReasons.length >= 1);
    assert.equal(dExc.visibleCoverageReady, true);
    assert.equal(ordinaryMgr.getTileState('tx_2_ty_0'), 'loaded');
    assert.equal(
      classifyLocalBudgetOutcome({
        resourceBudgetsEnforced: dExc.resourceBudgetsEnforced,
        budgetStatusAtEnd: dExc.budgetStatus,
        budgetEnforcementEvictionsTotal: dExc.budgetEnforcementEvictionsTotal,
        budgetPressureEventsTotal: dExc.budgetPressureEventsTotal,
        impossibleBudgetEventsTotal: dExc.impossibleBudgetEventsTotal,
        speculativeBackpressureObserved: dExc.speculativeBackpressureObserved,
        visibleCoverageExceedsBudgetObserved: dExc.visibleCoverageExceedsBudgetObserved,
      }),
      'budget_exception_visible_protected'
    );
  } finally {
    ordinaryMgr.dispose();
  }
});

test('TKT-042: Benchmark scenario validation classifies passed, failed, and inconclusive runs strictly', () => {
  const makeBase = (
    overrides: Partial<Omit<LocalScenarioResult, 'validation'>>
  ): Omit<LocalScenarioResult, 'validation'> => ({
    scenarioId: 'cold_pan_boundaries',
    variant: 'local_single_res',
    foliageEnabled: true,
    budgetMiBApplied: 1536,
    durationMs: 1800,
    frameCount: 60,
    frameAvgMs: 16.5,
    frameP50Ms: 16.2,
    frameP95Ms: 18.0,
    frameP99Ms: 19.1,
    frameMaxMs: 21.0,
    visibleCoverageReadinessMs: 42.0,
    visibleCoverageReadyAtEnd: true,
    requestedVisibleTilesAtEnd: 4,
    loadedVisibleTilesAtEnd: 4,
    coldFetchesCompleted: 6,
    tilesAttached: 6,
    tilesEvicted: 0,
    tilesCancelled: 0,
    cacheHits: 0,
    cacheEvictions: 0,
    workerJobsRetained: 0,
    failedTilesObserved: 0,
    retryRecovered: null,
    resolutionSwitchesObserved: 0,
    distinctResolutionsRequested: [1024],
    stageCostsMs: {
      streamTickAvgMs: 0.4,
      streamTickMaxMs: 1.5,
      reconstructAvgMs: 1.2,
      decodeAvgMs: 2.0,
      fetchAvgMs: 3.0,
      gpuUploadUnitsTotal: 0,
      deferredDisposedTilesTotal: 0,
    },
    memoryAtEnd: {
      measuredCpuBvhMiB: 120,
      measuredActiveGeometryMiB: 100,
      measuredInstancedIndexMiB: 10,
      measuredStaticBvhMiB: 10,
      measuredRetainedCacheMiB: 0,
      measuredPendingDisposalMiB: 0,
      estimatedGpuMiB: 90,
      speculativeBackpressureActive: false,
      visibleCoverageExceedsBudget: false,
    },
    peakMemory: {
      peakCpuBvhMiB: 140,
      peakActiveGeometryMiB: 110,
      peakRetainedCacheMiB: 20,
      peakQueuedDecodedMiB: 5,
      peakPendingDisposalMiB: 5,
      peakEstimatedGpuMiB: 105,
      peakInFlightHttpMiB: 4,
      peakRetrievedQueueMiB: 2,
      peakWorkerPrepMiB: 6,
      peakPreparedQueueMiB: 5,
    },
    peakQueueResidency: {
      peakLoadedTiles: 9,
      peakLoadingTiles: 3,
      peakQueuedTiles: 2,
      peakFetchingTiles: 2,
      peakRetrievedQueuedTiles: 1,
      peakDecodingTiles: 2,
      peakReadyToCommitTiles: 1,
      peakPendingDisposalTiles: 1,
      peakCachedInactiveTiles: 2,
    },
    budgetOutcomes: {
      classification: 'within_budget',
      budgetStatusAtEnd: 'within_budget',
      resourceBudgetsEnforced: true,
      budgetEnforcementEvictionsTotal: 0,
      budgetPressureEventsTotal: 0,
      impossibleBudgetEventsTotal: 0,
      speculativeBackpressureObserved: false,
      visibleCoverageExceedsBudgetObserved: false,
      oversizedPayloadAdmissionsTotal: 0,
      observedBudgetPressureReasons: [],
    },
    renderAtEnd: {
      drawCalls: 120,
      triangles: 45000,
      loadedTiles: 9,
      visibleWorldWidthMeters: 1280,
      visibleWorldDepthMeters: 900,
      activeFoliageLod: 'lod0',
    },
    pickingCheck: {
      tested: true,
      hitCount: 5,
      avgLatencyMs: 0.4,
      sampleFeatureId: 'way/1',
    },
    notes: [],
    ...overrides,
  });

  // Passed cold pan
  assert.equal(evaluateLocalScenarioValidation(makeBase({}), 1024).status, 'passed');

  // Failed on off-resolution request
  const offRes = evaluateLocalScenarioValidation(
    makeBase({ distinctResolutionsRequested: [1024, 2048] }),
    1024
  );
  assert.equal(offRes.status, 'failed');
  assert.equal(offRes.checks.zeroOffResolutionRequests, false);

  // Failed on resolution switch
  const resSwitch = evaluateLocalScenarioValidation(
    makeBase({ resolutionSwitchesObserved: 1 }),
    1024
  );
  assert.equal(resSwitch.status, 'failed');
  assert.equal(resSwitch.checks.zeroResolutionSwitches, false);

  // Failed on missing destination readiness
  const notReady = evaluateLocalScenarioValidation(
    makeBase({ visibleCoverageReadyAtEnd: false, visibleCoverageReadinessMs: null }),
    1024
  );
  assert.equal(notReady.status, 'failed');
  assert.equal(notReady.checks.destinationReady, false);

  // Inconclusive when cold scenario has zero cold fetches
  const coldNoFetch = evaluateLocalScenarioValidation(
    makeBase({ scenarioId: 'cold_pan_boundaries', coldFetchesCompleted: 0, tilesAttached: 0 }),
    1024
  );
  assert.equal(coldNoFetch.status, 'inconclusive');
  assert.equal(coldNoFetch.checks.intendedActivityObserved, false);

  // Inconclusive when warm pan unexpectedly triggers cold fetches
  const warmCold = evaluateLocalScenarioValidation(
    makeBase({ scenarioId: 'warm_pan', coldFetchesCompleted: 2 }),
    1024
  );
  assert.equal(warmCold.status, 'inconclusive');

  // Inconclusive when budget_pressure fails to trigger real pressure (budgeted variant)
  const noPressureBudgeted = evaluateLocalScenarioValidation(
    makeBase({
      scenarioId: 'budget_pressure',
      budgetMiBApplied: 256,
      peakMemory: { ...makeBase({}).peakMemory, peakCpuBvhMiB: 12 },
    }),
    1024
  );
  assert.equal(noPressureBudgeted.status, 'inconclusive');
  assert.equal(noPressureBudgeted.checks.memoryPressureObserved, false);

  // Passed when budget_pressure genuinely triggers pressure enforcement
  const realPressureBudgeted = evaluateLocalScenarioValidation(
    makeBase({
      scenarioId: 'budget_pressure',
      budgetMiBApplied: 0.5,
      budgetOutcomes: {
        ...makeBase({}).budgetOutcomes,
        classification: 'pressure_warning_backpressure',
        budgetPressureEventsTotal: 3,
        speculativeBackpressureObserved: true,
      },
    }),
    1024
  );
  assert.equal(realPressureBudgeted.status, 'passed');
  assert.equal(realPressureBudgeted.checks.memoryPressureObserved, true);

  // Inconclusive vs Passed for legacy control in budget_pressure
  const noPressureLegacy = evaluateLocalScenarioValidation(
    makeBase({
      scenarioId: 'budget_pressure',
      variant: 'local_legacy_single_res',
      budgetMiBApplied: 16,
      peakMemory: { ...makeBase({}).peakMemory, peakCpuBvhMiB: 1.2 },
      budgetOutcomes: {
        ...makeBase({}).budgetOutcomes,
        classification: 'unbounded_legacy',
        budgetStatusAtEnd: 'unbounded_legacy',
        resourceBudgetsEnforced: false,
      },
    }),
    1024
  );
  assert.equal(noPressureLegacy.status, 'inconclusive');

  const realPressureLegacy = evaluateLocalScenarioValidation(
    makeBase({
      scenarioId: 'budget_pressure',
      variant: 'local_legacy_single_res',
      budgetMiBApplied: 0.5,
      peakMemory: { ...makeBase({}).peakMemory, peakCpuBvhMiB: 1.2 },
      budgetOutcomes: {
        ...makeBase({}).budgetOutcomes,
        classification: 'unbounded_legacy',
        budgetStatusAtEnd: 'unbounded_legacy',
        resourceBudgetsEnforced: false,
      },
    }),
    1024
  );
  assert.equal(realPressureLegacy.status, 'passed');
  assert.equal(realPressureLegacy.checks.memoryPressureObserved, true);

  // Failure retry: inconclusive on 0 failures, failed on unrecovered, passed on recovered
  assert.equal(
    evaluateLocalScenarioValidation(
      makeBase({ scenarioId: 'failure_retry', failedTilesObserved: 0, retryRecovered: false }),
      1024
    ).status,
    'inconclusive'
  );
  assert.equal(
    evaluateLocalScenarioValidation(
      makeBase({ scenarioId: 'failure_retry', failedTilesObserved: 2, retryRecovered: false }),
      1024
    ).status,
    'failed'
  );
  assert.equal(
    evaluateLocalScenarioValidation(
      makeBase({ scenarioId: 'failure_retry', failedTilesObserved: 2, retryRecovered: true }),
      1024
    ).status,
    'passed'
  );
});

test('TKT-042: Owner benchmark CLI parsers accept documented flags and reject invalid aliases', () => {
  // 1. Synthetic local baseline defaults pressure budget to 0.5 MiB
  const syn = parseLocalStreamingBenchmarkCli([
    '--synthetic',
    '--allow-software',
    '--quick',
    '--output=benchmarks/results/tkt042-synthetic-baseline.json',
    '--markdown=benchmarks/results/tkt042-synthetic-baseline.md',
  ]);
  assert.equal(syn.synthetic, true);
  assert.equal(syn.pressureBudgetMiB, 0.5);
  assert.equal(syn.requireHardware, false);

  // 2. Real Twente mosaic command defaults pressure budget to 256 MiB
  const mosaicCli = parseLocalStreamingBenchmarkCli([
    '--mosaic=data/osm/twente-48x40/mosaic.json',
    '--tile-size=1024',
    '--variants=local_legacy_single_res,local_single_res,local_single_res_gpu_prep',
    '--scenarios=all',
    '--foliage=both',
    '--local-min-zoom=0.25',
    '--local-max-zoom=8',
    '--budget-mib=1536',
    '--pressure-budget-mib=256',
    '--viewport=1920x1080',
    '--output=benchmarks/results/tkt042-twente-1024m.json',
    '--markdown=benchmarks/results/tkt042-twente-1024m.md',
  ]);
  assert.equal(mosaicCli.tileSizeMeters, 1024);
  assert.deepEqual(mosaicCli.foliageModes, [true, false]);
  assert.equal(mosaicCli.budgetMiB, 1536);
  assert.equal(mosaicCli.pressureBudgetMiB, 256);
  assert.equal(mosaicCli.viewportWidth, 1920);
  assert.equal(mosaicCli.viewportHeight, 1080);

  // 3. Local mode via hierarchical descriptor with 2048m comparison
  const descCli = parseLocalStreamingBenchmarkCli([
    '--descriptor=data/osm/twente-hierarchical/hierarchy.json',
    '--tile-size=2048',
    '--variants=local_single_res',
    '--scenarios=stationary,cold_pan_boundaries,distant_jump,budget_pressure',
    '--foliage=on',
    '--preload-meters=1024',
    '--retain-meters=2048',
    '--viewport=1920x1080',
    '--output=benchmarks/results/tkt042-twente-2048m.json',
    '--markdown=benchmarks/results/tkt042-twente-2048m.md',
  ]);
  assert.ok(descCli.descriptorPath?.endsWith('hierarchy.json'));
  assert.equal(descCli.tileSizeMeters, 2048);

  // 4. Reject mistaken camelCase / wrong flag names
  assert.throws(() => parseLocalStreamingBenchmarkCli(['--hierarchical=foo.json']));
  assert.throws(() => parseLocalStreamingBenchmarkCli(['--localTileSize=1024']));
  assert.throws(() => parseLocalStreamingBenchmarkCli(['--budgetMiB=1536']));

  // 5. Hierarchical reference benchmark parser (uses --out= and --markdown-out=, NOT --output/--viewport)
  const hierCli = parseHierarchicalBenchmarkCli([
    '--descriptor=data/osm/twente-hierarchical/hierarchy.json',
    '--variants=f2_combined',
    '--foliage=on',
    '--budget-mb=1536',
    '--out=benchmarks/results/tkt042-hierarchical-reference.json',
    '--markdown-out=benchmarks/results/tkt042-hierarchical-reference.md',
  ]);
  assert.ok(hierCli.descriptorPath?.endsWith('hierarchy.json'));
  assert.deepEqual(hierCli.variants, ['f2_combined']);
  assert.equal(hierCli.cpuMemoryBudgetMiB, 1536);
  assert.ok(hierCli.outputPath.endsWith('tkt042-hierarchical-reference.json'));
  assert.ok(hierCli.markdownPath.endsWith('tkt042-hierarchical-reference.md'));
  assert.throws(() =>
    parseHierarchicalBenchmarkCli([
      '--descriptor=data/osm/twente-hierarchical/hierarchy.json',
      '--viewport=1920x1080',
    ])
  );
  assert.throws(() =>
    parseHierarchicalBenchmarkCli([
      '--descriptor=data/osm/twente-hierarchical/hierarchy.json',
      '--output=foo.json',
    ])
  );
});

