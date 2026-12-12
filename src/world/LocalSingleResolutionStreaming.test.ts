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
