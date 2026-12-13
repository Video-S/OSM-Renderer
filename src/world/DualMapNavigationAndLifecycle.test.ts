import assert from 'node:assert/strict';
import path from 'node:path';
import test, { describe } from 'node:test';
import * as THREE from 'three';
import { verifyLockfileIntegrity } from '../../scripts/verify-lockfile-integrity';
import {
  DualMapBoundedWarmCache,
  DualMapWorkspaceCoordinator,
  createLocalMosaicCoverageDescriptor,
  localWorldToUtmForOrigin,
  utmToLocalWorldForOrigin,
  validateDestinationCompatibility,
} from './dualMap/DualMapNavigationContract';
import {
  TileStreamManager,
  type TilePackManifestPayload,
  type TileViewportGroundBounds,
} from './tiling/TileStreamManager';
import {
  BAKE_SCHEMA_VERSION,
  CANONICAL_HENGELO_SNAPSHOT_ID,
  CANONICAL_HENGELO_SOURCE_SHA256,
  DEFAULT_PROJECTION_ID,
  OSMTILE1_FORMAT_VERSION,
  TILE_MESH_FLAG_HAS_BVH,
  TILE_MESH_FLAG_VISIBLE,
  TILE_PAYLOAD_FLAG_HAS_BVH,
  computeLodPolicyHash,
  type DecodedTilePayload,
  type TileManifestEntry,
  type TileMeshRecord,
  type TilePackMetadata,
} from './tiling/TilePackContract';
import {
  buildTileLocalBvh,
  encodeDecodedTilePayloadToBinary,
} from './tiling/TileBinaryCodec';
import { deflateTilePayload } from '../server/tiles/TileCompression';
import { EPSG_25832_CODE, utm32NToGeo } from './tiling/RegionalProjection';
import { formatTileId } from './tiling/TileGrid';
import {
  REGIONAL_VECTOR_LAYER_IDS,
  REGIONAL_VECTOR_LAYER_SPEC_BY_ID,
  RVMAP_DEFAULT_CHUNK_SIZE_METERS,
  encodeRegionalLayerPayload,
  formatRegionalChunkKey,
  type RegionalDestinationHandoff,
  type RegionalVectorFeature,
  type RegionalVectorMapManifest,
} from './regionalMap/RegionalVectorMapContract';
import { buildSyntheticRegionalVectorMapDataset } from '../server/regionalMap/RegionalVectorMapBuilder';
import { RegionalLayerLifecycleController } from './regionalMap/RegionalLayerLifecycle';
import { parseDualMapBenchmarkCli } from '../../benchmarks/dualMapLifecycleRunner';

function makeBoxGeometryData(
  cx: number,
  cy: number,
  cz: number,
  sx: number,
  sy: number,
  sz: number
) {
  const g = new THREE.BoxGeometry(sx, sy, sz);
  g.translate(cx, cy, cz);
  const positions = new Float32Array(g.attributes.position.array as Float32Array);
  const normals = new Float32Array(g.attributes.normal.array as Float32Array);
  const uvs = new Float32Array(g.attributes.uv.array as Float32Array);
  const indices = new Uint16Array(g.index!.array as Uint16Array);
  g.dispose();
  return { positions, normals, uvs, indices };
}

function makeTestHandoff(overrides: {
  utmEasting: number;
  utmNorthing: number;
  tileId: string;
  selectedFeatureId?: string | null;
  selectedFeatureName?: string | null;
  selectedFeatureKind?: string | null;
  osmType?: 'node' | 'way' | 'relation' | null;
  osmId?: number | null;
  snapshotId?: string;
  sourceSha256?: string;
}): RegionalDestinationHandoff {
  const [lon, lat] = utm32NToGeo(overrides.utmEasting, overrides.utmNorthing);
  const tx = Math.floor(overrides.utmEasting / 1024);
  const ty = Math.floor(overrides.utmNorthing / 1024);
  return {
    source: 'regional_vector_map',
    regionId: 'twente-full',
    snapshotId: overrides.snapshotId ?? CANONICAL_HENGELO_SNAPSHOT_ID,
    sourceSha256: overrides.sourceSha256 ?? CANONICAL_HENGELO_SOURCE_SHA256,
    projectionId: EPSG_25832_CODE,
    utmEasting: overrides.utmEasting,
    utmNorthing: overrides.utmNorthing,
    lon,
    lat,
    worldX: 0,
    worldZ: 0,
    tileSizeMeters: 1024,
    tx,
    ty,
    tileId: overrides.tileId,
    withinRegionGrid: true,
    withinOverijsselExtract: true,
    selectedFeatureId: overrides.selectedFeatureId ?? null,
    selectedFeatureName: overrides.selectedFeatureName ?? null,
    selectedFeatureKind: overrides.selectedFeatureKind ?? null,
    osmType: overrides.osmType ?? null,
    osmId: overrides.osmId ?? null,
  };
}

function buildTestTileBinary(
  tx: number,
  ty: number,
  tileCenterX: number,
  tileCenterZ: number,
  tileSizeMeters: number
): { raw: Uint8Array; compressed: Uint8Array; payload: DecodedTilePayload } {
  const half = tileSizeMeters * 0.5;
  const box = makeBoxGeometryData(0, 6, 0, 24, 12, 24);
  const bvh = buildTileLocalBvh(box.positions, box.indices);
  const triCount = box.indices.length / 3;
  const mesh: TileMeshRecord = {
    layer: 'buildings',
    name: `test_bldg_${tx}_${ty}`,
    materialSlotKeys: ['building:default:roof'],
    renderOrder: 10,
    flags: TILE_MESH_FLAG_VISIBLE | TILE_MESH_FLAG_HAS_BVH,
    localPositionOffset: [0, 0, 0],
    bboxMin: [-12, 0, -12],
    bboxMax: [12, 12, 12],
    positions: box.positions,
    normals: box.normals,
    uvs: box.uvs,
    switchAttrs: null,
    colors: null,
    indices: box.indices,
    groups: [{ start: 0, count: box.indices.length, materialIndex: 0 }],
    faceRanges: [{ startFace: 0, endFace: triCount, infoIdx: 0 }],
    singleFeatureIdx: 0,
    bvh,
  };
  const payload: DecodedTilePayload = {
    formatVersion: OSMTILE1_FORMAT_VERSION,
    flags: TILE_PAYLOAD_FLAG_HAS_BVH,
    lod: 0,
    tx,
    ty,
    tileSizeMeters,
    tileCenterX,
    tileCenterZ,
    overhangBoundsMin: [-half, 0, -half],
    overhangBoundsMax: [half, 20, half],
    totalVertices: box.positions.length / 3,
    totalTriangles: triCount,
    totalDrawCalls: 1,
    renderedFeaturesCount: 1,
    forestTreesCount: 0,
    sleeper3DBoxCount: 0,
    railwayRenderSource: 'graph-R+',
    byteLength: 0,
    featureInfos: [
      {
        id: `way/test_bldg_${tx}_${ty}`,
        sourceFeatureId: `way/test_bldg_${tx}_${ty}`,
        category: 'Building',
        cartoLabel: 'Building',
        primaryTag: 'building=yes',
        subtype: 'yes',
        name: `Test Building ${tx},${ty}`,
        type: 'yes',
        height: 12,
        osmTags: { building: 'yes' },
      },
    ],
    meshes: [mesh],
    instancedBatches: [],
  };
  const raw = encodeDecodedTilePayloadToBinary(payload);
  const compressed = deflateTilePayload(raw);
  return { raw, compressed, payload };
}

function createSyntheticLocalManifest(options?: {
  minTx?: number;
  maxTx?: number;
  minTy?: number;
  maxTy?: number;
  originEasting?: number;
  originNorthing?: number;
  emptyTileKeys?: ReadonlySet<string>;
  snapshotId?: string;
}): {
  manifest: TilePackManifestPayload;
  compressedBinaries: Map<string, Uint8Array>;
  rawBinaries: Map<string, Uint8Array>;
} {
  const tileSizeMeters = 1024;
  const minTx = options?.minTx ?? 340;
  const maxTx = options?.maxTx ?? 347;
  const minTy = options?.minTy ?? 5650;
  const maxTy = options?.maxTy ?? 5657;
  const originEasting = options?.originEasting ?? (minTx + 1.5) * tileSizeMeters;
  const originNorthing = options?.originNorthing ?? (minTy + 1.5) * tileSizeMeters;
  const emptySet = options?.emptyTileKeys ?? new Set<string>();
  const snapshotId = options?.snapshotId ?? CANONICAL_HENGELO_SNAPSHOT_ID;

  const metadata: TilePackMetadata = {
    snapshotId,
    sourceSha256: CANONICAL_HENGELO_SOURCE_SHA256,
    projectionId: DEFAULT_PROJECTION_ID,
    bakeSchemaVersion: BAKE_SCHEMA_VERSION,
    lodPolicyHash: computeLodPolicyHash({
      projectionId: DEFAULT_PROJECTION_ID,
      tileSizeMeters,
      collarMeters: 64,
      lod: 0,
      includeBvh: true,
    }),
    compression: 'deflate',
    tileSizeMeters,
    collarMeters: 64,
    studyOriginEasting: originEasting,
    studyOriginNorthing: originNorthing,
    gridCols: maxTx - minTx + 1,
    gridRows: maxTy - minTy + 1,
    minTx,
    maxTx,
    minTy,
    maxTy,
    bakeStatus: 'complete',
    createdAtIso: '2026-12-13T00:00:00.000Z',
    completedAtIso: '2026-12-13T00:00:01.000Z',
  };

  const tiles: TileManifestEntry[] = [];
  const compressedBinaries = new Map<string, Uint8Array>();
  const rawBinaries = new Map<string, Uint8Array>();
  const half = tileSizeMeters * 0.5;

  for (let ty = minTy; ty <= maxTy; ty += 1) {
    for (let tx = minTx; tx <= maxTx; tx += 1) {
      const tileId = formatTileId(tx, ty);
      const minE = tx * tileSizeMeters;
      const maxE = (tx + 1) * tileSizeMeters;
      const minN = ty * tileSizeMeters;
      const maxN = (ty + 1) * tileSizeMeters;
      const centerE = (minE + maxE) * 0.5;
      const centerN = (minN + maxN) * 0.5;
      const [tileCenterX, tileCenterZ] = utmToLocalWorldForOrigin(
        centerE,
        centerN,
        originEasting,
        originNorthing
      );
      const isEmpty = emptySet.has(tileId);
      if (isEmpty) {
        tiles.push({
          lod: 0,
          tx,
          ty,
          minEasting: minE,
          maxEasting: maxE,
          minNorthing: minN,
          maxNorthing: maxN,
          tileCenterX,
          tileCenterZ,
          overhangMinX: -half,
          overhangMaxX: half,
          overhangMinY: 0,
          overhangMaxY: 0,
          overhangMinZ: -half,
          overhangMaxZ: half,
          triCount: 0,
          vertexCount: 0,
          featureCount: 0,
          isEmpty: true,
          hasBvh: false,
          rawBytes: 0,
          compressedBytes: 0,
          contentHash: 'empty',
        });
      } else {
        const built = buildTestTileBinary(tx, ty, tileCenterX, tileCenterZ, tileSizeMeters);
        compressedBinaries.set(tileId, built.compressed);
        rawBinaries.set(tileId, built.raw);
        tiles.push({
          lod: 0,
          tx,
          ty,
          minEasting: minE,
          maxEasting: maxE,
          minNorthing: minN,
          maxNorthing: maxN,
          tileCenterX,
          tileCenterZ,
          overhangMinX: -half,
          overhangMaxX: half,
          overhangMinY: 0,
          overhangMaxY: 20,
          overhangMinZ: -half,
          overhangMaxZ: half,
          triCount: built.payload.totalTriangles,
          vertexCount: built.payload.totalVertices,
          featureCount: built.payload.renderedFeaturesCount,
          isEmpty: false,
          hasBvh: true,
          rawBytes: built.raw.byteLength,
          compressedBytes: built.compressed.byteLength,
          contentHash: `hash-${tx}-${ty}`,
        });
      }
    }
  }

  return {
    manifest: {
      available: true,
      packPath: '<synthetic-tkt044-manifest>',
      metadata,
      tiles,
    },
    compressedBinaries,
    rawBinaries,
  };
}

function makeTileResponse(bytes: Uint8Array): Response {
  const copy = bytes.slice();
  return new Response(copy.buffer, {
    status: 200,
    headers: { 'Content-Type': 'application/octet-stream' },
  });
}

describe('TKT-044 — Dual-Map Navigation and Resource Lifecycle', () => {
  test('1. Lockfile integrity passes for both Linux x64 and Windows x64 optional native bindings', () => {
    const result = verifyLockfileIntegrity(process.cwd());
    assert.equal(
      result.ok,
      true,
      `Lockfile integrity failed:\n${result.errors.join('\n')}`
    );
    assert.ok(result.requiredNativeChecks.length >= 8);
  });

  test('2. Coordinate and axis conversion (+X East, +Z South) is exact and invariant across nonzero local origins', () => {
    const targetE = 357_420.75;
    const targetN = 5_792_815.25;

    const originA: [number, number] = [349_184, 5_788_672];
    const originB: [number, number] = [362_496, 5_798_912];

    const [wxA, wzA] = utmToLocalWorldForOrigin(targetE, targetN, originA[0], originA[1]);
    assert.equal(wxA, targetE - originA[0]);
    assert.equal(wzA, originA[1] - targetN);
    assert.ok(wxA > 0, 'Target east of origin A must have +X');
    assert.ok(wzA < 0, 'Target north of origin A must have -Z');

    const [backEA, backNA] = localWorldToUtmForOrigin(wxA, wzA, originA[0], originA[1]);
    assert.ok(Math.abs(backEA - targetE) < 1e-6);
    assert.ok(Math.abs(backNA - targetN) < 1e-6);

    const [wxB, wzB] = utmToLocalWorldForOrigin(targetE, targetN, originB[0], originB[1]);
    assert.ok(wxB < 0, 'Target west of origin B must have -X');
    assert.ok(wzB > 0, 'Target south of origin B must have +Z');
    const [backEB, backNB] = localWorldToUtmForOrigin(wxB, wzB, originB[0], originB[1]);
    assert.ok(Math.abs(backEB - targetE) < 1e-6);
    assert.ok(Math.abs(backNB - targetN) < 1e-6);
  });

  test('3. Mode switching preserves independent cameras while explicit destination entry overrides only local coordinates', () => {
    let now = 1000;
    const coord = new DualMapWorkspaceCoordinator({
      initialMode: 'local',
      nowFn: () => (now += 10),
    });

    const toReg = coord.requestModeSwitch('regional', {
      outgoingLocalCamera: {
        projectionId: EPSG_25832_CODE,
        utmEasting: 350_000,
        utmNorthing: 5_790_000,
        zoom: 2.35,
        azimuthDeg: 135,
        tiltRad: 0.92,
      },
    });
    assert.equal(toReg.changed, true);
    assert.equal(coord.getState().activeMode, 'regional');
    assert.equal(coord.reportReadiness(toReg.transitionId, 'ready'), true);

    const backLocal = coord.requestModeSwitch('local', {
      outgoingRegionalCamera: {
        projectionId: EPSG_25832_CODE,
        centerUtm: [365_000, 5_799_000],
        resolutionMetersPerPx: 14,
      },
    });
    assert.equal(backLocal.changed, true);
    const sBackLocal = coord.getState();
    assert.equal(sBackLocal.savedLocalCamera?.utmEasting, 350_000);
    assert.equal(sBackLocal.savedLocalCamera?.utmNorthing, 5_790_000);
    assert.equal(sBackLocal.savedLocalCamera?.zoom, 2.35);
    assert.equal(sBackLocal.savedLocalCamera?.azimuthDeg, 135);
    assert.equal(sBackLocal.savedLocalCamera?.tiltRad, 0.92);
    assert.deepEqual(sBackLocal.savedRegionalCamera?.centerUtm, [365_000, 5_799_000]);
    assert.equal(sBackLocal.savedRegionalCamera?.resolutionMetersPerPx, 14);
    coord.reportReadiness(backLocal.transitionId, 'ready');

    const toReg2 = coord.requestModeSwitch('regional');
    coord.reportReadiness(toReg2.transitionId, 'ready');

    const handoff = makeTestHandoff({
      utmEasting: 361_200,
      utmNorthing: 5_795_400,
      tileId: '352_5659',
      selectedFeatureId: 'way:1234',
      selectedFeatureName: 'Enschede Station',
      selectedFeatureKind: 'railway_station',
      osmType: 'way',
      osmId: 1234,
    });
    const enterRes = coord.requestEnterLocalDestination(handoff, {
      outgoingRegionalCamera: {
        projectionId: EPSG_25832_CODE,
        centerUtm: [361_200, 5_795_400],
        resolutionMetersPerPx: 4,
      },
    });
    const sEnter = coord.getState();
    assert.equal(sEnter.activeMode, 'local');
    assert.equal(sEnter.transitionId, enterRes.transitionId);
    assert.equal(sEnter.savedLocalCamera?.utmEasting, 361_200);
    assert.equal(sEnter.savedLocalCamera?.utmNorthing, 5_795_400);
    assert.equal(sEnter.savedLocalCamera?.zoom, 2.35);
    assert.equal(sEnter.savedLocalCamera?.azimuthDeg, 135);
    assert.equal(sEnter.savedLocalCamera?.tiltRad, 0.92);
    assert.deepEqual(sEnter.savedRegionalCamera?.centerUtm, [361_200, 5_795_400]);
    assert.equal(sEnter.savedRegionalCamera?.resolutionMetersPerPx, 4);
  });

  test('4. Distant destination handoff fetches ONLY destination tiles with zero intervening origin tiles', async () => {
    const { manifest, compressedBinaries } = createSyntheticLocalManifest({
      minTx: 340,
      maxTx: 347,
      minTy: 5650,
      maxTy: 5657,
      originEasting: 341.5 * 1024,
      originNorthing: 5651.5 * 1024,
    });

    const requestedUrls: string[] = [];
    const fetchMock: typeof fetch = async (input) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.endsWith('/manifest')) {
        return new Response(JSON.stringify(manifest), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      const m = /\/(-?\d+)\/(-?\d+)(?:\?.*)?$/.exec(url);
      assert.ok(m, `Unexpected tile URL: ${url}`);
      const tileId = formatTileId(Number(m[1]), Number(m[2]));
      const bytes = compressedBinaries.get(tileId);
      assert.ok(bytes, `Missing tile binary for ${tileId}`);
      return makeTileResponse(bytes);
    };

    const manager = new TileStreamManager({
      apiBaseUrl: '/api/tiles-region',
      streamingMode: 'local_single_resolution',
      streamingFrameBudget: 'local_single_res',
      preloadMarginMeters: 256,
      retainMarginMeters: 512,
      fetchFn: fetchMock,
    });

    try {
      await manager.initialize();
      const destE = 346.5 * 1024;
      const destN = 5656.5 * 1024;
      const [wx, wz] = utmToLocalWorldForOrigin(
        destE,
        destN,
        manifest.metadata.studyOriginEasting,
        manifest.metadata.studyOriginNorthing
      );
      const vp: TileViewportGroundBounds = {
        minX: wx - 300,
        maxX: wx + 300,
        minZ: wz - 300,
        maxZ: wz + 300,
        focusX: wx,
        focusZ: wz,
        cameraZoom: 1.2,
      };
      manager.updateViewport(vp);
      await manager.waitForIdle();

      const tileUrls = requestedUrls.filter((u) => !u.endsWith('/manifest'));
      assert.ok(tileUrls.length >= 1, 'Expected at least destination tile fetched');
      for (const u of tileUrls) {
        const m = /\/(-?\d+)\/(-?\d+)(?:\?.*)?$/.exec(u)!;
        const tx = Number(m[1]);
        const ty = Number(m[2]);
        const chebyshev = Math.max(Math.abs(tx - 346), Math.abs(ty - 5656));
        assert.ok(
          chebyshev <= 1,
          `Unexpected intervening tile (${tx}, ${ty}) fetched during direct distant jump to (346, 5656)`
        );
      }
      assert.equal(manager.evaluateViewportReadiness().status, 'ready');
    } finally {
      manager.dispose();
    }
  });

  test('5. Coverage compatibility & readiness explicitly distinguish snapshot mismatch, outside coverage, and valid empty tiles', async () => {
    const emptyKey = formatTileId(343, 5653);
    const { manifest, compressedBinaries } = createSyntheticLocalManifest({
      minTx: 340,
      maxTx: 345,
      minTy: 5650,
      maxTy: 5655,
      emptyTileKeys: new Set([emptyKey]),
    });

    const tileEmptyMap = new Map<string, boolean>(
      manifest.tiles.map((t) => [formatTileId(t.tx, t.ty), Boolean(t.isEmpty)])
    );
    const coverage = createLocalMosaicCoverageDescriptor(manifest.metadata, tileEmptyMap);

    // 5a. Snapshot ID mismatch
    const badSnap = validateDestinationCompatibility(
      {
        utmEasting: 341.5 * 1024,
        utmNorthing: 5651.5 * 1024,
        projectionId: EPSG_25832_CODE,
        snapshotId: 'other-snapshot-000',
      },
      coverage
    );
    assert.equal(badSnap.compatible, false);
    assert.equal(badSnap.status, 'snapshot_mismatch');

    // 5b. Source SHA-256 mismatch
    const badHash = validateDestinationCompatibility(
      {
        utmEasting: 341.5 * 1024,
        utmNorthing: 5651.5 * 1024,
        projectionId: EPSG_25832_CODE,
        snapshotId: CANONICAL_HENGELO_SNAPSHOT_ID,
        sourceSha256: '0000000000000000000000000000000000000000000000000000000000000000',
      },
      coverage
    );
    assert.equal(badHash.compatible, false);
    assert.equal(badHash.status, 'snapshot_mismatch');

    // 5c. Outside mosaic grid
    const outside = validateDestinationCompatibility(
      {
        utmEasting: 390.5 * 1024,
        utmNorthing: 5690.5 * 1024,
        projectionId: EPSG_25832_CODE,
        snapshotId: CANONICAL_HENGELO_SNAPSHOT_ID,
      },
      coverage
    );
    assert.equal(outside.compatible, false);
    assert.equal(outside.status, 'outside_coverage');

    // 5d. Valid baked empty tile
    const validEmpty = validateDestinationCompatibility(
      {
        utmEasting: 343.5 * 1024,
        utmNorthing: 5653.5 * 1024,
        projectionId: EPSG_25832_CODE,
        snapshotId: CANONICAL_HENGELO_SNAPSHOT_ID,
      },
      coverage
    );
    assert.equal(validEmpty.compatible, true);
    assert.equal(validEmpty.status, 'valid_empty');
    assert.equal(validEmpty.destinationTileIsEmpty, true);

    // 5e. TileStreamManager.evaluateViewportReadiness matches valid_empty and outside_coverage
    const manager = new TileStreamManager({
      apiBaseUrl: '/api/tiles-region',
      streamingMode: 'local_single_resolution',
      streamingFrameBudget: 'local_single_res',
      preloadMarginMeters: 0,
      retainMarginMeters: 0,
      fetchFn: async (input) => {
        const url = String(input);
        if (url.endsWith('/manifest')) {
          return new Response(JSON.stringify(manifest), { status: 200 });
        }
        const m = /\/(-?\d+)\/(-?\d+)(?:\?.*)?$/.exec(url)!;
        return makeTileResponse(compressedBinaries.get(formatTileId(Number(m[1]), Number(m[2])))!);
      },
    });
    try {
      await manager.initialize();

      const [emptyX, emptyZ] = utmToLocalWorldForOrigin(
        343.5 * 1024,
        5653.5 * 1024,
        manifest.metadata.studyOriginEasting,
        manifest.metadata.studyOriginNorthing
      );
      manager.updateViewport({
        minX: emptyX - 100,
        maxX: emptyX + 100,
        minZ: emptyZ - 100,
        maxZ: emptyZ + 100,
        focusX: emptyX,
        focusZ: emptyZ,
      });
      const rEmpty = manager.evaluateViewportReadiness();
      assert.equal(rEmpty.status, 'valid_empty');
      assert.equal(rEmpty.visibleEmptyTileCount, 1);
      assert.equal(rEmpty.visibleNonEmptyTileCount, 0);

      const [outX, outZ] = utmToLocalWorldForOrigin(
        390.5 * 1024,
        5690.5 * 1024,
        manifest.metadata.studyOriginEasting,
        manifest.metadata.studyOriginNorthing
      );
      manager.updateViewport({
        minX: outX - 100,
        maxX: outX + 100,
        minZ: outZ - 100,
        maxZ: outZ + 100,
        focusX: outX,
        focusZ: outZ,
      });
      const rOut = manager.evaluateViewportReadiness();
      assert.equal(rOut.status, 'outside_coverage');
      assert.equal(rOut.requiredTileCount, 0);
    } finally {
      manager.dispose();
    }
  });

  test('6. Cold (full_release) vs warm (bounded_warm_cache) returns respect LRU bounds and eliminate redundant HTTP tile fetches when opt-in', async () => {
    const cache = new DualMapBoundedWarmCache({
      enabled: true,
      maxTileCount: 2,
      maxTileBytes: 512 * 1024,
    });

    cache.putTilePayload('k1', new Uint8Array([1, 2, 3, 4]));
    cache.putTilePayload('k2', new Uint8Array([5, 6, 7, 8]));
    const hit1 = cache.getTilePayload('k1');
    assert.ok(hit1);
    assert.deepEqual([...new Uint8Array(hit1)], [1, 2, 3, 4]);
    new Uint8Array(hit1)[0] = 99;
    const hit1Again = cache.getTilePayload('k1');
    assert.equal(new Uint8Array(hit1Again!)[0], 1);

    cache.putTilePayload('k3', new Uint8Array([9, 10, 11, 12]));
    assert.equal(cache.getTilePayload('k2'), null);
    assert.equal(cache.getStats().evictions, 1);

    cache.setEnabled(false);
    assert.equal(cache.getStats().cachedTileCount, 0);
    assert.equal(cache.getStats().cachedTileBytes, 0);

    // End-to-end warm return across full TileStreamManager disposal + recreation
    cache.setEnabled(true);
    const { manifest, compressedBinaries } = createSyntheticLocalManifest({
      minTx: 340,
      maxTx: 342,
      minTy: 5650,
      maxTy: 5652,
    });
    let httpTileFetches = 0;
    const fetchMock: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith('/manifest')) {
        return new Response(JSON.stringify(manifest), { status: 200 });
      }
      httpTileFetches += 1;
      const m = /\/(-?\d+)\/(-?\d+)(?:\?.*)?$/.exec(url)!;
      return makeTileResponse(compressedBinaries.get(formatTileId(Number(m[1]), Number(m[2])))!);
    };

    const [cx, cz] = utmToLocalWorldForOrigin(
      341.5 * 1024,
      5651.5 * 1024,
      manifest.metadata.studyOriginEasting,
      manifest.metadata.studyOriginNorthing
    );
    const vp: TileViewportGroundBounds = {
      minX: cx - 100,
      maxX: cx + 100,
      minZ: cz - 100,
      maxZ: cz + 100,
      focusX: cx,
      focusZ: cz,
    };

    const mgr1 = new TileStreamManager({
      apiBaseUrl: '/api/tiles-region',
      streamingMode: 'local_single_resolution',
      streamingFrameBudget: 'local_single_res',
      preloadMarginMeters: 0,
      retainMarginMeters: 0,
      fetchFn: fetchMock,
      warmPayloadCache: cache,
    });
    await mgr1.initialize();
    mgr1.updateViewport(vp);
    await mgr1.waitForIdle();
    assert.ok(httpTileFetches >= 1);
    mgr1.dispose();

    httpTileFetches = 0;
    const mgr2 = new TileStreamManager({
      apiBaseUrl: '/api/tiles-region',
      streamingMode: 'local_single_resolution',
      streamingFrameBudget: 'local_single_res',
      preloadMarginMeters: 0,
      retainMarginMeters: 0,
      fetchFn: fetchMock,
      warmPayloadCache: cache,
    });
    await mgr2.initialize(manifest);
    mgr2.updateViewport(vp);
    await mgr2.waitForIdle();
    assert.equal(httpTileFetches, 0, 'Warm cache return should avoid redundant HTTP tile fetches');
    assert.equal(mgr2.evaluateViewportReadiness().status, 'ready');
    assert.ok(cache.getStats().hits >= 1);
    mgr2.dispose();
  });

  test('7. Rapid repeated toggles and mid-load destination replacement cancel obsolete transitions deterministically', () => {
    let now = 5000;
    const coord = new DualMapWorkspaceCoordinator({
      initialMode: 'local',
      nowFn: () => (now += 5),
    });

    const tReg = coord.requestModeSwitch('regional');
    const tDestA = coord.requestEnterLocalDestination(
      makeTestHandoff({
        utmEasting: 350_000,
        utmNorthing: 5_790_000,
        tileId: '341_5654',
      })
    );
    const tDestB = coord.requestEnterLocalDestination(
      makeTestHandoff({
        utmEasting: 360_000,
        utmNorthing: 5_795_000,
        tileId: '351_5659',
      })
    );

    assert.ok(tDestB.transitionId > tDestA.transitionId);
    assert.ok(tDestA.transitionId > tReg.transitionId);

    assert.equal(coord.reportReadiness(tReg.transitionId, 'ready'), false);
    assert.equal(
      coord.reportReadiness(tDestA.transitionId, 'failed', { message: 'stale err' }),
      false
    );
    assert.equal(coord.getState().readinessStatus, 'loading');

    assert.equal(coord.reportReadiness(tDestB.transitionId, 'ready'), true);
    const finalState = coord.getState();
    assert.equal(finalState.readinessStatus, 'ready');
    assert.equal(finalState.savedLocalCamera?.utmEasting, 360_000);
    const cancelled = finalState.transitionHistory.filter((h) => h.finalStatus === 'cancelled');
    assert.equal(cancelled.length, 2);

    const cancelRes = coord.cancelActiveTransition({ returnToRegional: true });
    assert.equal(coord.getState().activeMode, 'regional');
    assert.equal(coord.getState().transitionId, cancelRes.transitionId);
  });

  test('8. Disposing TileStreamManager during manifest initialization aborts HTTP request and ignores late resolution', async () => {
    let manifestAborted = false;
    let resolveManifestFetch!: (resp: Response) => void;

    const manager = new TileStreamManager({
      apiBaseUrl: '/api/tiles-region',
      streamingMode: 'local_single_resolution',
      fetchFn: (_input, init) =>
        new Promise<Response>((resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            manifestAborted = true;
            reject(new DOMException('Aborted', 'AbortError'));
          });
          resolveManifestFetch = resolve;
        }),
    });

    const initPromise = manager.initialize().catch((err) => err);
    await new Promise((r) => setTimeout(r, 5));
    manager.dispose();

    assert.equal(manifestAborted, true, 'Manifest fetch AbortSignal must fire on dispose()');
    const initErr = await initPromise;
    assert.ok(initErr instanceof Error);
    assert.equal(manager.getLoadedManifestPayload(), null);
    assert.equal(manager.getDiagnostics().loadedTiles, 0);
    assert.equal(typeof resolveManifestFetch, 'function');
  });

  test('9. Regional chunk abort-and-immediate-revisit race: revisiting an aborted chunk before old fetch settles commits fresh chunk cleanly', async () => {
    const chunkSize = RVMAP_DEFAULT_CHUNK_SIZE_METERS;
    const chunkCoords: Array<[number, number]> = [
      [85, 1414],
      [90, 1414],
    ];
    const { metadata } = buildSyntheticRegionalVectorMapDataset('twente-pilot');
    const manifest: RegionalVectorMapManifest = {
      available: true,
      sourceKind: 'sqlite_pack',
      packPath: null,
      fileSizeBytes: 4096,
      metadata,
      layers: REGIONAL_VECTOR_LAYER_IDS.map((layerId) => {
        const spec = REGIONAL_VECTOR_LAYER_SPEC_BY_ID[layerId];
        if (layerId === 'buildings_detail') {
          return {
            layerId,
            label: spec.label,
            tier: spec.tier,
            deliveryMode: 'chunked' as const,
            chunkSizeMeters: chunkSize,
            chunkCount: chunkCoords.length,
            minResolutionMetersPerPx: spec.minResolutionMetersPerPx,
            maxResolutionMetersPerPx: spec.maxResolutionMetersPerPx,
            featureCount: chunkCoords.length,
            vertexCount: chunkCoords.length * 5,
            rawBytes: 1024,
            compressedBytes: 512,
            sha256: '0'.repeat(64),
            url: null,
            chunkUrlTemplate: '/api/regional-map/layers/buildings_detail/chunks/{cx}/{cy}',
            availableChunks: chunkCoords.map(([cx, cy]) => [cx, cy, 1, 128] as const),
          };
        }
        return {
          layerId,
          label: spec.label,
          tier: spec.tier,
          deliveryMode: 'monolithic' as const,
          chunkSizeMeters: null,
          chunkCount: 0,
          minResolutionMetersPerPx: spec.minResolutionMetersPerPx,
          maxResolutionMetersPerPx: spec.maxResolutionMetersPerPx,
          featureCount: 0,
          vertexCount: 0,
          rawBytes: 64,
          compressedBytes: 32,
          sha256: '0'.repeat(64),
          url: `/api/regional-map/layers/${layerId}`,
          chunkUrlTemplate: null,
        };
      }),
    };

    const makeChunkPayload = (cx: number, cy: number, tag: string) =>
      encodeRegionalLayerPayload({
        layerId: 'buildings_detail',
        originEasting: metadata.originEasting,
        originNorthing: metadata.originNorthing,
        features: [
          {
            id: `osm:way:${cx * 10000 + cy}`,
            osmType: 'way',
            osmId: cx * 10000 + cy,
            layerId: 'buildings_detail',
            kind: 'building_residential',
            name: tag,
            geomType: 'Polygon',
            coords: [
              [
                [cx * chunkSize + 10, cy * chunkSize + 10],
                [cx * chunkSize + 30, cy * chunkSize + 10],
                [cx * chunkSize + 30, cy * chunkSize + 30],
                [cx * chunkSize + 10, cy * chunkSize + 30],
                [cx * chunkSize + 10, cy * chunkSize + 10],
              ],
            ],
            anchorUtm: [cx * chunkSize + 20, cy * chunkSize + 20],
            areaSqMeters: 400,
            rank: 10,
          },
        ],
        chunk: { cx, cy, chunkSizeMeters: chunkSize },
      }).payload;

    let attemptFor85 = 0;
    let releaseOldAbortedAttempt!: () => void;
    const residentByTag = new Map<string, string>();

    const controller = new RegionalLayerLifecycleController<RegionalVectorFeature[]>({
      manifest,
      maxLoadedChunksPerLayer: 4,
      maxConcurrentChunkLoads: 2,
      cancelStaleChunkRequests: true,
      fetchLayerPayload: async (url, layerId) => {
        if (layerId !== 'buildings_detail') {
          return encodeRegionalLayerPayload({
            layerId,
            originEasting: metadata.originEasting,
            originNorthing: metadata.originNorthing,
            features: [],
          }).payload;
        }
        const m = /chunks\/(-?\d+)\/(-?\d+)$/.exec(url)!;
        const cx = Number(m[1]);
        const cy = Number(m[2]);
        if (cx === 85) {
          attemptFor85 += 1;
          if (attemptFor85 === 1) {
            await new Promise<void>((resolve) => {
              releaseOldAbortedAttempt = resolve;
            });
            return makeChunkPayload(cx, cy, 'stale-attempt-1');
          }
          await new Promise((r) => setTimeout(r, 5));
          return makeChunkPayload(cx, cy, 'fresh-attempt-2');
        }
        await new Promise((r) => setTimeout(r, 5));
        return makeChunkPayload(cx, cy, 'other-chunk');
      },
      convertFeatures: (decoded) => decoded,
      commitLayer: () => {},
      commitLayerChunk: (_id, key, features) => {
        residentByTag.set(key, features[0]?.name ?? 'unknown');
      },
      evictLayerChunk: (_id, key) => {
        residentByTag.delete(key);
      },
    });

    const box85 = {
      minEasting: 85 * chunkSize + 10,
      maxEasting: 85 * chunkSize + 200,
      minNorthing: 1414 * chunkSize + 10,
      maxNorthing: 1414 * chunkSize + 200,
    };
    const box90 = {
      minEasting: 90 * chunkSize + 10,
      maxEasting: 90 * chunkSize + 200,
      minNorthing: 1414 * chunkSize + 10,
      maxNorthing: 1414 * chunkSize + 200,
    };

    // 1. Start slow fetch for 85:1414
    const pFirst = controller.ensureForViewport(3, box85);
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(attemptFor85, 1);

    // 2. Pan away to 90:1414 (aborts attempt 1 for 85:1414)
    const pAway = controller.ensureForViewport(3, box90);
    // 3. Immediately pan back to 85:1414 BEFORE attempt 1 settles!
    const pRevisit = controller.ensureForViewport(3, box85);
    await pRevisit;

    assert.equal(attemptFor85, 2, 'Immediate revisit must launch a fresh second fetch for 85:1414');
    assert.equal(
      residentByTag.get(formatRegionalChunkKey(85, 1414)),
      'fresh-attempt-2',
      'Fresh revisited chunk must be committed'
    );

    // 4. Settle the old aborted attempt 1 -> must NEVER clobber fresh attempt 2
    releaseOldAbortedAttempt();
    await Promise.all([pFirst, pAway]);

    assert.equal(
      residentByTag.get(formatRegionalChunkKey(85, 1414)),
      'fresh-attempt-2',
      'Late aborted attempt must never overwrite or evict the revisited fresh chunk'
    );
    controller.dispose();
  });

  test('10. Injected tile failure reports failed readiness and recovers cleanly via retryFailedTiles()', async () => {
    const { manifest, compressedBinaries } = createSyntheticLocalManifest({
      minTx: 340,
      maxTx: 342,
      minTy: 5650,
      maxTy: 5652,
    });

    let failTiles = true;
    const manager = new TileStreamManager({
      apiBaseUrl: '/api/tiles-region',
      streamingMode: 'local_single_resolution',
      streamingFrameBudget: 'local_single_res',
      preloadMarginMeters: 0,
      retainMarginMeters: 0,
      fetchFn: async (input) => {
        const url = String(input);
        if (url.endsWith('/manifest')) {
          return new Response(JSON.stringify(manifest), { status: 200 });
        }
        if (failTiles) {
          return new Response('Injected 503', { status: 503 });
        }
        const m = /\/(-?\d+)\/(-?\d+)(?:\?.*)?$/.exec(url)!;
        return makeTileResponse(compressedBinaries.get(formatTileId(Number(m[1]), Number(m[2])))!);
      },
    });

    try {
      await manager.initialize();
      const [cx, cz] = utmToLocalWorldForOrigin(
        341.5 * 1024,
        5651.5 * 1024,
        manifest.metadata.studyOriginEasting,
        manifest.metadata.studyOriginNorthing
      );
      manager.updateViewport({
        minX: cx - 100,
        maxX: cx + 100,
        minZ: cz - 100,
        maxZ: cz + 100,
        focusX: cx,
        focusZ: cz,
      });
      await manager.waitForIdle();

      const failedSummary = manager.evaluateViewportReadiness();
      assert.equal(failedSummary.status, 'failed');
      assert.ok(failedSummary.failedVisibleTileCount >= 1);

      failTiles = false;
      const retried = manager.retryFailedTiles();
      assert.ok(retried >= 1);
      await manager.waitForIdle();

      const recovered = manager.evaluateViewportReadiness();
      assert.equal(recovered.status, 'ready');
      assert.equal(recovered.failedVisibleTileCount, 0);
      assert.ok(recovered.loadedVisibleTileCount >= 1);
    } finally {
      manager.dispose();
    }
  });

  test('11. Repeated transition loop under constrained memory leaves zero leaked tiles, pending requests, or retained geometry bytes', async () => {
    const { manifest, compressedBinaries } = createSyntheticLocalManifest({
      minTx: 340,
      maxTx: 344,
      minTy: 5650,
      maxTy: 5654,
    });
    const fetchMock: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith('/manifest')) {
        return new Response(JSON.stringify(manifest), { status: 200 });
      }
      const m = /\/(-?\d+)\/(-?\d+)(?:\?.*)?$/.exec(url)!;
      return makeTileResponse(compressedBinaries.get(formatTileId(Number(m[1]), Number(m[2])))!);
    };

    const cycles = 8;
    for (let i = 0; i < cycles; i += 1) {
      const targetTx = 341 + (i % 3);
      const targetTy = 5651 + (i % 3);
      const [wx, wz] = utmToLocalWorldForOrigin(
        (targetTx + 0.5) * 1024,
        (targetTy + 0.5) * 1024,
        manifest.metadata.studyOriginEasting,
        manifest.metadata.studyOriginNorthing
      );

      const mgr = new TileStreamManager({
        apiBaseUrl: '/api/tiles-region',
        streamingMode: 'local_single_resolution',
        streamingFrameBudget: 'local_single_res',
        preloadMarginMeters: 256,
        retainMarginMeters: 512,
        hierarchicalBudget: {
          totalMemoryBudgetBytes: 32 * 1024 * 1024,
          inactiveCacheBudgetBytes: 16 * 1024 * 1024,
          maxInactiveCachedTiles: 2,
        },
        fetchFn: fetchMock,
      });
      await mgr.initialize();
      mgr.updateViewport({
        minX: wx - 200,
        maxX: wx + 200,
        minZ: wz - 200,
        maxZ: wz + 200,
        focusX: wx,
        focusZ: wz,
      });
      await mgr.waitForIdle();
      assert.equal(mgr.evaluateViewportReadiness().status, 'ready');

      mgr.dispose();
      const postDiag = mgr.getDiagnostics();
      assert.equal(postDiag.loadedTiles, 0, `Cycle ${i}: loadedTiles must be 0 after dispose`);
      assert.equal(postDiag.queuedTiles, 0, `Cycle ${i}: queuedTiles must be 0 after dispose`);
      assert.equal(postDiag.fetchingTiles, 0, `Cycle ${i}: fetchingTiles must be 0 after dispose`);
      assert.equal(postDiag.decodingTiles, 0, `Cycle ${i}: decodingTiles must be 0 after dispose`);
      assert.equal(
        postDiag.tileCpuGeometryBytes,
        0,
        `Cycle ${i}: CPU geometry bytes must be 0 after dispose`
      );
      assert.equal(
        postDiag.frameBudget.deferredDisposal.pendingTiles,
        0,
        `Cycle ${i}: deferredDisposal queue must be drained after dispose`
      );
    }
  });

  test('12. Mock simulation readiness boundary remains decoupled across mode switches and geographic readiness transitions', () => {
    const coord = new DualMapWorkspaceCoordinator({ initialMode: 'local' });

    coord.setExternalSimulationBoundaryState({
      authoritativeSimulationReady: false,
      simulationTickCount: 42,
      simulationReadinessReason: 'Mock simulation awaiting authoritative tick sync',
    });

    coord.reportReadiness(coord.getState().transitionId, 'ready');
    let sim = coord.getState().simulationBoundary;
    assert.equal(sim.geographyReady, true);
    assert.equal(sim.authoritativeSimulationReady, false);
    assert.equal(sim.simulationTickCount, 42);

    const r1 = coord.requestModeSwitch('regional');
    coord.reportReadiness(r1.transitionId, 'ready');
    const r2 = coord.requestEnterLocalDestination(
      makeTestHandoff({
        utmEasting: 355_000,
        utmNorthing: 5_792_000,
        tileId: '346_5656',
      })
    );
    coord.reportReadiness(r2.transitionId, 'ready');
    sim = coord.getState().simulationBoundary;
    assert.equal(sim.geographyReady, true);
    assert.equal(sim.authoritativeSimulationReady, false);
    assert.equal(sim.simulationTickCount, 42);
  });

  test('13. Dual-map lifecycle benchmark CLI parses documented PowerShell and Bash invocations accurately', () => {
    const cli = parseDualMapBenchmarkCli(
      [
        '--mosaic',
        'data/osm/twente-full-1024m-foliage-fix/mosaic.json',
        '--vector-pack',
        'data/osm/regional-vector-map/twente-full-v12.rvmap.sqlite',
        '--policy=both',
        '--cycles',
        '6',
        '--viewport=1920x1080',
        '--output-json',
        'benchmarks/results/owner-tkt044-dual-map.json',
        '--output-md',
        'benchmarks/results/owner-tkt044-dual-map.md',
      ],
      {},
      '/workspace'
    );
    assert.equal(cli.synthetic, false);
    assert.equal(
      cli.mosaicPath,
      path.resolve('/workspace', 'data/osm/twente-full-1024m-foliage-fix/mosaic.json')
    );
    assert.equal(
      cli.vectorPackPath,
      path.resolve('/workspace', 'data/osm/regional-vector-map/twente-full-v12.rvmap.sqlite')
    );
    assert.equal(cli.policySelection, 'both');
    assert.equal(cli.cycles, 6);
    assert.equal(cli.viewportWidth, 1920);
    assert.equal(cli.viewportHeight, 1080);

    const synCli = parseDualMapBenchmarkCli(
      ['--synthetic', '--policy', 'full_release'],
      {},
      '/workspace'
    );
    assert.equal(synCli.synthetic, true);
    assert.equal(synCli.policySelection, 'full_release');
  });
});
