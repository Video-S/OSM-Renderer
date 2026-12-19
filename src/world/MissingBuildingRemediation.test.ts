import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import * as THREE from 'three';
import pc from 'polygon-clipping';
import { convertBuildingMembers } from '../server/osm/OverijsselOsmStore';
import { LocalGeoJsonProvider } from './LocalGeoJsonProvider';
import { GeometryBuilder, resolveInspectedFeature } from './GeometryBuilder';
import {
  dimensions,
  effectiveVerticalInterval,
  resolveBuildings,
  verticallyOverlaps,
  type GroupReview,
} from './BuildingVolumes';
import { LocalBuildingAudit } from '../server/osm/LocalBuildingAudit';
import { MAP_THEMES } from '../styles/mapThemes';
import {
  geoToUtm32N,
  utm32NToGeo,
  RegionalProjection,
} from './tiling/RegionalProjection';
import { createAlignedStudyGrid } from './tiling/TileGrid';
import {
  encodeBuiltTileToBinary,
  decodeTileBinary,
} from './tiling/TileBinaryCodec';
import { decodeTileBinaryCompact } from './tiling/CompactTileTransport';
import { reconstructTileSceneFromDecoded } from './tiling/TileSceneReconstructor';
import { ThemeMaterialRegistry } from './tiling/ThemeMaterialRegistry';
import {
  TileStreamManager,
  type TileWarmPayloadCacheAdapter,
} from './tiling/TileStreamManager';
import {
  BAKE_SCHEMA_VERSION,
  CANONICAL_HENGELO_SNAPSHOT_ID,
  CANONICAL_HENGELO_SOURCE_SHA256,
  DEFAULT_PROJECTION_ID,
  computeLodPolicyHash,
  type TileManifestEntry,
  type TilePackMetadata,
} from './tiling/TilePackContract';
import { TilePackSqliteWriter, TilePackSqliteStore } from '../server/tiles/TilePackSqliteStore';
import { deflateTilePayload, inflateTilePayload, sha256Hex } from '../server/tiles/TileCompression';
import { createRegionalMosaicHttpHandler } from '../server/tiles/RegionalMosaicHttpHandler';
import { runInspectMissingBuildings } from '../../scripts/inspect-missing-buildings';
import type { BuildingFeature as B, InspectableFeatureInfo } from '../types/MapFeature';

type P = [number, number];

const rect = (x: number, z: number, X: number, Z: number): P[] => [
  [x, z],
  [X, z],
  [X, Z],
  [x, Z],
  [x, z],
];

function ringArea(ring: P[]): number {
  return Math.abs(THREE.ShapeUtils.area(ring.map((p) => new THREE.Vector2(p[0], p[1]))));
}

function polyArea(poly: P[][]): number {
  return poly.reduce((sum, r, i) => sum + (i ? -1 : 1) * ringArea(r), 0);
}

function overlapArea(a: P[][], b: P[][]): number {
  return pc.intersection(a, b).reduce((sum, r) => sum + polyArea(r), 0);
}

test('Generalized incomplete-building assembly reconstructs station remainder without overlapping parts or canopies', () => {
  // Enschede Centraal–shaped model:
  // - Main station building way/371743831: 73 m × 30 m = 2,190 m², building=train_station (default 13 m)
  // - Roof part way/371743832: elevated canopy part (20 m × 10 m = 200 m², minHeight 6 m)
  // - Tall tower/hall part way/1556412220: ground-level part (25 m × 9.8 m = 245 m², height 23 m)
  // - Neighbouring roof structure way/371744962: overlaps host edge by 0.2 m × 0.58 m = 0.116 m²
  const hostRing = rect(0, 0, 73, 30);
  const host: B = {
    id: 'way/371743831-0',
    sourceFeatureId: 'way/371743831',
    type: 'building',
    buildingType: 'train_station',
    buildingArchetype: 'transit',
    footprint: [hostRing],
    fullFootprint: [hostRing],
    osmTags: { building: 'train_station', name: 'Enschede Centraal' },
    ...dimensions({ building: 'train_station' }, hostRing, 13),
  };
  const roofPartRing = rect(5, 5, 25, 15);
  const roofPart: B = {
    id: 'way/371743832-0',
    sourceFeatureId: 'way/371743832',
    type: 'building',
    buildingType: 'roof',
    buildingArchetype: 'transit',
    isRoofOnly: true,
    footprint: [roofPartRing],
    osmTags: { 'building:part': 'roof', height: '10', min_height: '6' },
    ...dimensions({ 'building:part': 'roof', height: '10', min_height: '6' }, roofPartRing, 10),
  };
  const tallPartRing = rect(40, 2, 65, 11.8);
  const tallPart: B = {
    id: 'way/1556412220-0',
    sourceFeatureId: 'way/1556412220',
    type: 'building',
    buildingType: 'yes',
    buildingArchetype: 'transit',
    footprint: [tallPartRing],
    osmTags: { 'building:part': 'yes', height: '23' },
    ...dimensions({ 'building:part': 'yes', height: '23' }, tallPartRing, 13),
  };
  const neighbourCanopyRing = rect(-10, 10, 0.2, 10.58);
  const neighbourCanopy: B = {
    id: 'way/371744962-0',
    sourceFeatureId: 'way/371744962',
    type: 'building',
    buildingType: 'roof',
    buildingArchetype: 'transit',
    isRoofOnly: true,
    footprint: [neighbourCanopyRing],
    osmTags: { 'building:part': 'roof', height: '7', min_height: '5' },
    ...dimensions({ 'building:part': 'roof', height: '7', min_height: '5' }, neighbourCanopyRing, 7),
  };

  const reviews: GroupReview[] = [];
  const resolved = resolveBuildings([host, roofPart, tallPart, neighbourCanopy], (r) => reviews.push(r));

  assert.equal(reviews.length, 1);
  assert.equal(reviews[0].parent, 'way/371743831');
  assert.ok(Math.abs(reviews[0].area - 2190) < 1e-3);
  assert.ok(Math.abs((reviews[0].uncovered ?? 0) - (2190 - 200 - 245)) < 1e-3);
  assert.ok(Math.abs(reviews[0].retained - (2190 - 200 - 245 - 0.116)) < 1e-3);

  const remainder = resolved.find((b) => b.id === 'way/371743831-0-remainder');
  assert.ok(remainder, 'Expected reconstructed remainder for way/371743831');
  assert.equal(remainder.sourceFeatureId, 'way/371743831');
  assert.equal(remainder.fullFootprint, undefined, 'Remainder must clear fullFootprint');
  assert.equal(remainder.height, 13);
  assert.equal(remainder.minHeight, 0);
  assert.equal(remainder.buildingArchetype, 'transit');
  assert.equal(remainder.osmTags?.['_3d:remainder'], true);

  // Zero overlap between remainder and EVERY mapped building:part (both member and non-member)
  assert.equal(overlapArea(remainder.footprint, roofPart.footprint), 0);
  assert.equal(overlapArea(remainder.footprint, tallPart.footprint), 0);
  assert.equal(overlapArea(remainder.footprint, neighbourCanopy.footprint), 0);

  // All mapped parts remain intact
  assert.ok(resolved.some((b) => b.id === 'way/371743832-0'));
  assert.ok(resolved.some((b) => b.id === 'way/1556412220-0'));
  assert.ok(resolved.some((b) => b.id === 'way/371744962-0'));
});

test('Incomplete-building assembly handles multi-piece split remainders, courtyards, pitched roof plans, complete groups and roof-only hosts', () => {
  // Split host in two halves with a central ground-level part + pitched roof host
  const wideRing = rect(0, 0, 30, 10);
  const pitchedHost: B = {
    id: 'way/100-0',
    sourceFeatureId: 'way/100',
    type: 'building',
    buildingType: 'yes',
    footprint: [wideRing],
    osmTags: { building: 'yes', 'roof:shape': 'gabled', 'roof:height': '2', height: '10' },
    ...dimensions({ 'roof:shape': 'gabled', 'roof:height': '2', height: '10' }, wideRing, 10),
  };
  const middlePart: B = {
    id: 'way/101-0',
    sourceFeatureId: 'way/101',
    type: 'building',
    buildingType: 'yes',
    footprint: [rect(10, 0, 20, 10)],
    osmTags: { 'building:part': 'yes', height: '14' },
    ...dimensions({ 'building:part': 'yes', height: '14' }, rect(10, 0, 20, 10), 14),
  };

  const splitResolved = resolveBuildings([pitchedHost, middlePart]);
  const remainders = splitResolved.filter((b) => b.osmTags?.['_3d:remainder'] === true);
  assert.equal(remainders.length, 2, 'Splitting host into two pieces must emit two deterministic remainders');
  assert.deepEqual(
    remainders.map((r) => r.id),
    ['way/100-0-remainder', 'way/100-0-remainder-1'],
  );
  // Split pitched remainders flatten safely so ridge geometry does not clip/invert across pieces
  for (const rem of remainders) {
    assert.equal(rem.roofPlan?.shape, 'flat');
    assert.equal(rem.roofPlan?.roof, 0);
    assert.ok(Math.abs(polyArea(rem.footprint) - 100) < 1e-4);
  }

  // Single-piece hole-free remainder of a pitched host recomputes roofPlan cleanly
  const edgePart: B = {
    ...middlePart,
    id: 'way/102-0',
    sourceFeatureId: 'way/102',
    footprint: [rect(24, 0, 30, 10)],
  };
  const singlePitched = resolveBuildings([pitchedHost, edgePart]);
  const singleRem = singlePitched.find((b) => b.id === 'way/100-0-remainder');
  assert.ok(singleRem);
  assert.equal(singleRem.roofPlan?.shape, 'gabled');
  assert.equal(singleRem.roofPlan?.roof, 2);

  // Courtyard hole preserved on host remainder
  const courtyardHost: B = {
    ...pitchedHost,
    id: 'way/200-0',
    sourceFeatureId: 'way/200',
    footprint: [rect(0, 0, 30, 30), rect(4, 4, 8, 8)],
    roofPlan: { ...pitchedHost.roofPlan!, shape: 'flat', roof: 0, roofSource: 'none' },
    osmTags: { building: 'yes', height: '10' },
  };
  const cornerPart: B = {
    ...middlePart,
    id: 'way/201-0',
    sourceFeatureId: 'way/201',
    footprint: [rect(20, 20, 30, 30)],
  };
  const courtyardRes = resolveBuildings([courtyardHost, cornerPart]);
  const courtyardRem = courtyardRes.find((b) => b.id === 'way/200-0-remainder');
  assert.ok(courtyardRem);
  assert.equal(courtyardRem.footprint.length, 2, 'Original courtyard hole must be preserved');
  assert.ok(Math.abs(polyArea(courtyardRem.footprint) - (900 - 16 - 100)) < 1e-4);

  // Complete breakdown -> 0 remainders
  const fullPart: B = {
    ...middlePart,
    id: 'way/301-0',
    sourceFeatureId: 'way/301',
    footprint: [wideRing],
  };
  const completeRes = resolveBuildings([pitchedHost, fullPart]);
  assert.equal(completeRes.filter((b) => b.osmTags?.['_3d:remainder']).length, 0);

  // Open roof-only host -> 0 solid remainders
  const roofOnlyHost: B = {
    ...pitchedHost,
    id: 'way/400-0',
    sourceFeatureId: 'way/400',
    isRoofOnly: true,
    buildingType: 'roof',
    osmTags: { building: 'roof' },
  };
  const roofOnlyRes = resolveBuildings([roofOnlyHost, edgePart]);
  assert.equal(roofOnlyRes.filter((b) => b.osmTags?.['_3d:remainder']).length, 0);
});

test('End-to-end Stages 1-13 pipeline renders Enschede Centraal remainder with drawable groups, valid materials, outward winding, exact coordinates, frustum pass and picking', async () => {
  // Construct real WGS84 OSM elements positioned at Enschede Centraal (6.8895°E, 52.2225°N -> tx_347_ty_5652)
  const centerLon = 6.8895;
  const centerLat = 52.2225;
  const [centerE, centerN] = geoToUtm32N(centerLon, centerLat);
  const grid = createAlignedStudyGrid({
    name: 'tkt053-e2e-enschede',
    centerLonLat: [centerLon, centerLat],
    cols: 1,
    rows: 1,
    tileSizeMeters: 1024,
    collarMeters: 64,
  });
  const tile = grid.tiles[0];
  assert.equal(tile.tx, 347);
  assert.equal(tile.ty, 5652);

  // Convert local meter rectangles centered at Enschede Centraal into WGS84 OSM nodes/ways
  const nodes: Array<{ type: 'node'; id: number; lon: number; lat: number }> = [];
  let nextNodeId = 1;
  const makeWay = (
    wayId: number,
    ringMeters: P[],
    tags: Record<string, string>,
  ) => {
    const refs: number[] = [];
    for (let i = 0; i < ringMeters.length - 1; i++) {
      const [dx, dz] = ringMeters[i];
      const [lon, lat] = utm32NToGeo(centerE + dx, centerN - dz);
      const nid = nextNodeId++;
      nodes.push({ type: 'node', id: nid, lon, lat });
      refs.push(nid);
    }
    refs.push(refs[0]);
    return { type: 'way' as const, id: wayId, nodes: refs, tags };
  };

  const ways = [
    makeWay(371743831, rect(-36.5, -15, 36.5, 15), {
      building: 'train_station',
      name: 'Enschede Centraal',
    }),
    makeWay(371743832, rect(-30, -10, -10, 0), {
      'building:part': 'roof',
      height: '10',
      min_height: '6',
    }),
    makeWay(1556412220, rect(5, -13, 30, -3.2), {
      'building:part': 'yes',
      height: '23',
    }),
    makeWay(371744962, rect(-46.5, -5, -36.3, -4.42), {
      'building:part': 'roof',
      height: '7',
      min_height: '5',
    }),
  ];

  // Stage 2: OSM-to-GeoJSON conversion
  const geojson = convertBuildingMembers({ elements: [...nodes, ...ways] });

  // Stages 3-4: Classification + building reconciliation with regional projection
  const provider = new LocalGeoJsonProvider();
  const reviews: GroupReview[] = [];
  const parsed = provider.parseGeoJson(geojson, 'enschede-e2e', [centerLon, centerLat], undefined, {
    coordinateTransformer: grid.projection,
    onBuildingGroup: (g) => reviews.push(g),
  });
  assert.equal(reviews.length, 1);
  assert.ok(reviews[0].retained > 1700, `Expected >1700 m² retained, got ${reviews[0].retained}`);

  // Stages 5-8: Build tile scene
  const builder = new GeometryBuilder({
    initialCameraZoom: 1.5,
    tileClipBounds: tile.localBounds,
  });
  const builtScene = builder.buildScene(parsed, MAP_THEMES.tactical);

  // Stage 9: Encode binary + deflate + persist to SQLite shard + compose mosaic HTTP handler
  const encodedBytes = encodeBuiltTileToBinary({
    tile,
    scene: builtScene,
    lod: 0,
    includeBvh: true,
  });
  builtScene.dispose();

  const decodedForStats = decodeTileBinary(encodedBytes, '0:347:5652');
  const compressed = deflateTilePayload(encodedBytes);
  const contentHash = sha256Hex(compressed);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tkt053-e2e-'));
  try {
    const shardId = 'r00-c00';
    const shardPath = path.join(tmpDir, `${shardId}.sqlite`);
    const meta: TilePackMetadata = {
      snapshotId: CANONICAL_HENGELO_SNAPSHOT_ID,
      sourceSha256: CANONICAL_HENGELO_SOURCE_SHA256,
      projectionId: DEFAULT_PROJECTION_ID,
      bakeSchemaVersion: BAKE_SCHEMA_VERSION,
      lodPolicyHash: computeLodPolicyHash({
        projectionId: DEFAULT_PROJECTION_ID,
        tileSizeMeters: 1024,
        collarMeters: 64,
        lod: 0,
        includeBvh: true,
      }),
      compression: 'deflate',
      tileSizeMeters: 1024,
      collarMeters: 64,
      studyOriginEasting: grid.projection.originEasting,
      studyOriginNorthing: grid.projection.originNorthing,
      gridCols: 1,
      gridRows: 1,
      minTx: tile.tx,
      maxTx: tile.tx,
      minTy: tile.ty,
      maxTy: tile.ty,
      bakeStatus: 'complete',
      createdAtIso: new Date().toISOString(),
      completedAtIso: new Date().toISOString(),
    };
    const manifestEntry: TileManifestEntry = {
      lod: 0,
      tx: tile.tx,
      ty: tile.ty,
      minEasting: tile.utmBounds.minEasting,
      maxEasting: tile.utmBounds.maxEasting,
      minNorthing: tile.utmBounds.minNorthing,
      maxNorthing: tile.utmBounds.maxNorthing,
      tileCenterX: decodedForStats.tileCenterX,
      tileCenterZ: decodedForStats.tileCenterZ,
      overhangMinX: decodedForStats.overhangBoundsMin[0],
      overhangMaxX: decodedForStats.overhangBoundsMax[0],
      overhangMinY: decodedForStats.overhangBoundsMin[1],
      overhangMaxY: decodedForStats.overhangBoundsMax[1],
      overhangMinZ: decodedForStats.overhangBoundsMin[2],
      overhangMaxZ: decodedForStats.overhangBoundsMax[2],
      triCount: decodedForStats.totalTriangles,
      vertexCount: decodedForStats.totalVertices,
      featureCount: decodedForStats.featureInfos.length,
      isEmpty: false,
      hasBvh: true,
      rawBytes: encodedBytes.byteLength,
      compressedBytes: compressed.byteLength,
      contentHash,
    };

    const writer = new TilePackSqliteWriter(shardPath, meta);
    writer.writeTileBatch([{ manifest: manifestEntry, compressedPayload: compressed }]);
    writer.finalize();

    const mosaicPath = path.join(tmpDir, 'mosaic.json');
    fs.writeFileSync(
      mosaicPath,
      JSON.stringify({
        schemaVersion: 1,
        config: {
          name: 'tkt053-e2e-enschede',
          centerLonLat: [centerLon, centerLat],
          cols: 1,
          rows: 1,
          tileSizeMeters: 1024,
          shardDimension: 1,
          collarMeters: 64,
          contextMarginMeters: 128,
        },
        snapshotId: CANONICAL_HENGELO_SNAPSHOT_ID,
        sourceSha256: CANONICAL_HENGELO_SOURCE_SHA256,
        shards: [{ id: shardId, file: `${shardId}.sqlite` }],
      }),
      'utf-8',
    );

    // Stage 10: Verify RegionalMosaicHttpHandler serves manifest + payload
    const httpHandler = createRegionalMosaicHttpHandler({ indexPath: mosaicPath });
    try {
      const store = new TilePackSqliteStore(shardPath);
      const readBack = store.getTileCompressed(0, tile.tx, tile.ty);
      store.close();
      assert.ok(readBack);
      const inflated = inflateTilePayload(readBack.compressedPayload, '0:347:5652');

      // Stage 11-13: Verify BOTH compact (worker) and legacy decode + reconstruction
      for (const mode of ['compact', 'legacy'] as const) {
        const decoded =
          mode === 'compact'
            ? decodeTileBinaryCompact(inflated, '0:347:5652')
            : decodeTileBinary(inflated, '0:347:5652');
        const positioned = {
          ...decoded,
          tileCenterX: manifestEntry.tileCenterX,
          tileCenterZ: manifestEntry.tileCenterZ,
        };
        const registry = new ThemeMaterialRegistry(MAP_THEMES.tactical, 1.5);
        const reconstructed = reconstructTileSceneFromDecoded(positioned, {
          materialRegistry: registry,
          placementMode: 'study-world-mesh-offset',
          initialCameraZoom: 1.5,
        });

        try {
          reconstructed.scene.buildingsGroup.updateMatrixWorld(true);
          let transitMesh: THREE.Mesh | null = null;
          reconstructed.scene.buildingsGroup.traverse((obj) => {
            if (obj instanceof THREE.Mesh && obj.name === 'Buildings_arch_transit') {
              transitMesh = obj;
            }
          });
          assert.ok(transitMesh, `[${mode}] Expected Buildings_arch_transit mesh`);
          const mesh = transitMesh as THREE.Mesh;
          assert.equal(mesh.visible, true);
          assert.ok(Array.isArray(mesh.material) && mesh.material.length === 2);
          assert.equal(mesh.geometry.groups.length, 2, `[${mode}] Expected 2 material groups (roof + wall)`);

          const faceRanges = mesh.userData.faceRanges as Array<{
            startFace: number;
            endFace: number;
            info: InspectableFeatureInfo;
          }>;
          const remRanges = faceRanges.filter((r) => r.info.id === 'way/371743831-0-remainder');
          assert.ok(remRanges.length > 0, `[${mode}] Expected faceRanges for way/371743831-0-remainder`);

          const posAttr = mesh.geometry.getAttribute('position') as THREE.BufferAttribute;
          const normAttr = mesh.geometry.getAttribute('normal') as THREE.BufferAttribute;
          let totalRefTris = 0;
          let coveredTris = 0;
          let roofTris = 0;
          let wallTris = 0;
          let upwardTopTris = 0;
          const worldBox = new THREE.Box3();
          const v0 = new THREE.Vector3();
          const v1 = new THREE.Vector3();
          const v2 = new THREE.Vector3();
          const gn = new THREE.Vector3();
          const sn = new THREE.Vector3();

          for (const r of remRanges) {
            for (let f = r.startFace; f < r.endFace; f++) {
              totalRefTris++;
              const vStart = f * 3;
              const grp = mesh.geometry.groups.find(
                (g) => vStart >= g.start && vStart + 3 <= g.start + g.count,
              );
              assert.ok(grp, `[${mode}] Face ${f} not covered by any geometry.group`);
              assert.ok(grp.materialIndex === 0 || grp.materialIndex === 1);
              coveredTris++;
              if (grp.materialIndex === 0) roofTris++;
              else wallTris++;

              v0.fromBufferAttribute(posAttr, vStart);
              v1.fromBufferAttribute(posAttr, vStart + 1);
              v2.fromBufferAttribute(posAttr, vStart + 2);
              for (const v of [v0, v1, v2]) {
                assert.ok(Number.isFinite(v.x) && Number.isFinite(v.y) && Number.isFinite(v.z));
                worldBox.expandByPoint(v.clone().applyMatrix4(mesh.matrixWorld));
              }

              gn.subVectors(v1, v0).cross(v2.clone().sub(v0)).normalize();
              sn.fromBufferAttribute(normAttr, vStart);
              assert.ok(gn.dot(sn) > 0.5, `[${mode}] Outward normal mismatch on face ${f}`);
              if (gn.y > 0.99 && Math.abs(v0.y - 13) < 0.05) {
                upwardTopTris++;
              }
            }
          }

          assert.equal(coveredTris, totalRefTris);
          assert.ok(roofTris > 0 && wallTris > 0, `[${mode}] Expected both roof and wall triangles`);
          assert.ok(upwardTopTris > 0, `[${mode}] Expected upward top cap triangles at y=13 m`);
          assert.ok(Math.abs(worldBox.min.y - 0) < 0.05);
          assert.ok(Math.abs(worldBox.max.y - 13) < 0.05);

          // Verify exact geographic position matches Enschede Centraal
          const worldCenter = worldBox.getCenter(new THREE.Vector3());
          const [hitE, hitN] = grid.projection.localToUtm(worldCenter.x, worldCenter.z);
          const [hitLon, hitLat] = utm32NToGeo(hitE, hitN);
          assert.ok(Math.abs(hitLon - centerLon) < 0.001, `[${mode}] Longitude mismatch: ${hitLon}`);
          assert.ok(Math.abs(hitLat - centerLat) < 0.001, `[${mode}] Latitude mismatch: ${hitLat}`);

          // Verify isometric camera frustum intersection
          const cam = new THREE.OrthographicCamera(-200, 200, 200, -200, 0.1, 4000);
          cam.position.set(worldCenter.x + 250, worldCenter.y + 300, worldCenter.z + 250);
          cam.lookAt(worldCenter);
          cam.updateMatrixWorld(true);
          cam.updateProjectionMatrix();
          const frustum = new THREE.Frustum().setFromProjectionMatrix(
            new THREE.Matrix4().multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse),
          );
          assert.equal(frustum.intersectsObject(mesh), true, `[${mode}] Mesh must pass frustum culling`);

          // Verify top-down raycast + feature picking provenance
          const rc = new THREE.Raycaster(
            new THREE.Vector3(worldCenter.x, 200, worldCenter.z),
            new THREE.Vector3(0, -1, 0),
          );
          const hits = rc.intersectObject(mesh, false);
          assert.ok(hits.length > 0, `[${mode}] Top-down raycast must hit Enschede Centraal remainder`);
          const picked = resolveInspectedFeature(hits[0]);
          assert.equal(picked?.sourceFeatureId, 'way/371743831');

          // Verify transit material colors across all 3 themes
          for (const themeKey of ['tactical', 'natural_daylight', 'daylight'] as const) {
            const themeReg = new ThemeMaterialRegistry(MAP_THEMES[themeKey], 1.5);
            const roofMat = themeReg.getMaterial('building:roof:arch_transit');
            const wallMat = themeReg.getMaterial('building:wall:arch_transit');
            assert.equal(roofMat.visible, true);
            assert.equal(wallMat.visible, true);
            assert.equal(roofMat.opacity, 1);
            assert.equal(wallMat.opacity, 1);
            themeReg.dispose();
          }
        } finally {
          reconstructed.dispose();
          registry.dispose();
        }
      }

      // Also verify our read-only CLI diagnostic script inspects the mosaic cleanly across both paths
      const cliReport = runInspectMissingBuildings({
        mosaicPath,
        lon: centerLon,
        lat: centerLat,
        radiusMeters: 250,
        targetIds: ['way/371743831', 'way/371743832', 'way/1556412220', 'way/371744962'],
      }) as any;
      assert.equal(cliReport.mosaic.tileLabel, 'tx_347_ty_5652');
      assert.equal(cliReport.mosaic.compactPath.zeroGroupMultiMatDefects, 0);
      assert.equal(cliReport.mosaic.legacyPath.zeroGroupMultiMatDefects, 0);
      const cliRem = cliReport.mosaic.compactPath.targetAudits.find(
        (a: any) => a.featureId === 'way/371743831-0-remainder',
      );
      assert.ok(cliRem, 'CLI inspector must find way/371743831-0-remainder');
      assert.equal(cliRem.audit.uncoveredTriangles, 0);
      assert.equal(cliRem.audit.invalidMaterialIndexTriangles, 0);
      assert.equal(cliRem.audit.nonFiniteVertices, 0);
      assert.equal(cliRem.frustumIntersectsMesh, true);
      assert.equal(cliRem.topDownRaycastHit?.resolvedSourceFeatureId, 'way/371743831');
    } finally {
      httpHandler.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('decodeTileBinary and decodeTileBinaryCompact safely handle non-zero-offset Node Buffer slices', () => {
  const geo = new THREE.BoxGeometry(10, 13, 10);
  const nonIndexed = geo.toNonIndexed();
  geo.dispose();
  const mesh = new THREE.Mesh(nonIndexed, [
    new THREE.MeshStandardMaterial(),
    new THREE.MeshStandardMaterial(),
  ]);
  mesh.name = 'Buildings_arch_transit';
  const buildingsGroup = new THREE.Group();
  buildingsGroup.add(mesh);

  const groundMesh = new THREE.Mesh(new THREE.PlaneGeometry(1024, 1024), new THREE.MeshStandardMaterial());
  groundMesh.name = 'GroundPlane';

  const sceneStub = {
    groundMesh,
    buildingsGroup,
    roadsGroup: new THREE.Group(),
    railwaysGroup: new THREE.Group(),
    waterGroup: new THREE.Group(),
    parksGroup: new THREE.Group(),
    landuseGroup: new THREE.Group(),
    barriersGroup: new THREE.Group(),
    foliageGroup: new THREE.Group(),
    interactiveMeshes: { buildings: [mesh], roads: [], railways: [], water: [], parks: [], landuse: [], barriers: [], foliage: [] },
    stats: { totalVertices: 0, totalTriangles: 0, totalDrawCalls: 0, renderedFeaturesCount: 0, forestTreesCount: 0 },
    dispose: () => {},
  } as any;

  const stubGrid = createAlignedStudyGrid({
    name: 'stub-buf-test',
    centerLonLat: [6.8895, 52.2225],
    cols: 1,
    rows: 1,
    tileSizeMeters: 1024,
    collarMeters: 64,
  });
  const encodedBytes = encodeBuiltTileToBinary({
    tile: stubGrid.tiles[0],
    scene: sceneStub,
    lod: 0,
    includeBvh: false,
  });
  nonIndexed.dispose();
  groundMesh.geometry.dispose();

  // Embed encoded bytes inside a larger Node Buffer at a non-zero offset (simulating Node's shared pool slab)
  const slab = Buffer.alloc(encodedBytes.byteLength + 97, 0xab);
  Buffer.from(encodedBytes).copy(slab, 37);
  const pooledBufferSlice = slab.subarray(37, 37 + encodedBytes.byteLength);
  assert.equal(pooledBufferSlice.byteOffset, 37);

  // Also test direct zlib.inflateSync Buffer output
  const deflated = zlib.deflateSync(Buffer.from(encodedBytes));
  const inflatedBuffer = zlib.inflateSync(deflated);

  const refLegacy = decodeTileBinary(encodedBytes, '0:347:5652');
  const bufLegacy = decodeTileBinary(pooledBufferSlice, '0:347:5652');
  const infLegacy = decodeTileBinary(inflatedBuffer, '0:347:5652');

  const refCompact = decodeTileBinaryCompact(encodedBytes, '0:347:5652');
  const bufCompact = decodeTileBinaryCompact(pooledBufferSlice, '0:347:5652');
  const infCompact = decodeTileBinaryCompact(inflatedBuffer, '0:347:5652');

  assert.deepEqual(
    Array.from(bufLegacy.meshes[1].positions),
    Array.from(refLegacy.meshes[1].positions),
  );
  assert.deepEqual(
    Array.from(infLegacy.meshes[1].positions),
    Array.from(refLegacy.meshes[1].positions),
  );
  assert.deepEqual(
    Array.from(bufCompact.meshes[1].positions),
    Array.from(refCompact.meshes[1].positions),
  );
  assert.deepEqual(
    Array.from(infCompact.meshes[1].positions),
    Array.from(refCompact.meshes[1].positions),
  );
});

test('TileStreamManager includes contentHash query version (?v=) and invalidates warmPayloadCache across rebakes with same snapshotId', async () => {
  const groundMesh = new THREE.Mesh(new THREE.PlaneGeometry(1024, 1024), new THREE.MeshStandardMaterial());
  groundMesh.name = 'GroundPlane';
  const sceneStub = {
    groundMesh,
    buildingsGroup: new THREE.Group(),
    roadsGroup: new THREE.Group(),
    railwaysGroup: new THREE.Group(),
    waterGroup: new THREE.Group(),
    parksGroup: new THREE.Group(),
    landuseGroup: new THREE.Group(),
    barriersGroup: new THREE.Group(),
    foliageGroup: new THREE.Group(),
    interactiveMeshes: { buildings: [], roads: [], railways: [], water: [], parks: [], landuse: [], barriers: [], foliage: [] },
    stats: { totalVertices: 0, totalTriangles: 0, totalDrawCalls: 0, renderedFeaturesCount: 0, forestTreesCount: 0 },
    dispose: () => {},
  } as any;
  const stubGrid = createAlignedStudyGrid({
    name: 'stub-cache-test',
    centerLonLat: [6.8895, 52.2225],
    cols: 1,
    rows: 1,
    tileSizeMeters: 1024,
    collarMeters: 64,
  });
  const tile = stubGrid.tiles[0];
  const encodedBytes = encodeBuiltTileToBinary({
    tile,
    scene: sceneStub,
    lod: 0,
    includeBvh: false,
  });
  groundMesh.geometry.dispose();
  const decodedStats = decodeTileBinary(encodedBytes, '0:347:5652');
  const compressed = deflateTilePayload(encodedBytes);

  const warmMap = new Map<string, Uint8Array>();
  const warmCache: TileWarmPayloadCacheAdapter = {
    getTilePayload: (k) => {
      const hit = warmMap.get(k);
      return hit ? hit.slice().buffer : null;
    },
    putTilePayload: (k, bytes) => {
      warmMap.set(k, bytes.slice());
    },
  };

  const makeManifest = (contentHash: string) => ({
    available: true as const,
    packPath: 'data/osm/test-rebake/mosaic.json',
    dbSizeBytes: compressed.byteLength,
    metadata: {
      snapshotId: CANONICAL_HENGELO_SNAPSHOT_ID,
      sourceSha256: CANONICAL_HENGELO_SOURCE_SHA256,
      projectionId: DEFAULT_PROJECTION_ID,
      bakeSchemaVersion: BAKE_SCHEMA_VERSION,
      lodPolicyHash: computeLodPolicyHash({
        projectionId: DEFAULT_PROJECTION_ID,
        tileSizeMeters: 1024,
        collarMeters: 64,
        lod: 0,
        includeBvh: false,
      }),
      compression: 'deflate' as const,
      tileSizeMeters: 1024,
      collarMeters: 64,
      studyOriginEasting: stubGrid.projection.originEasting,
      studyOriginNorthing: stubGrid.projection.originNorthing,
      gridCols: 1,
      gridRows: 1,
      minTx: tile.tx,
      maxTx: tile.tx,
      minTy: tile.ty,
      maxTy: tile.ty,
      bakeStatus: 'complete' as const,
      createdAtIso: new Date().toISOString(),
      completedAtIso: new Date().toISOString(),
    },
    tiles: [
      {
        lod: 0,
        tx: tile.tx,
        ty: tile.ty,
        minEasting: tile.utmBounds.minEasting,
        maxEasting: tile.utmBounds.maxEasting,
        minNorthing: tile.utmBounds.minNorthing,
        maxNorthing: tile.utmBounds.maxNorthing,
        tileCenterX: decodedStats.tileCenterX,
        tileCenterZ: decodedStats.tileCenterZ,
        overhangMinX: -512,
        overhangMaxX: 512,
        overhangMinY: 0,
        overhangMaxY: 13,
        overhangMinZ: -512,
        overhangMaxZ: 512,
        triCount: decodedStats.totalTriangles,
        vertexCount: decodedStats.totalVertices,
        featureCount: decodedStats.featureInfos.length,
        isEmpty: false,
        hasBvh: false,
        rawBytes: encodedBytes.byteLength,
        compressedBytes: compressed.byteLength,
        contentHash,
      },
    ],
  });

  const fetchedUrls: string[] = [];
  const fetchFn: typeof fetch = async (input) => {
    const url = String(input);
    fetchedUrls.push(url);
    const body = url.includes('compressed=1') ? compressed : encodedBytes;
    return new Response(body.slice().buffer, {
      status: 200,
      headers: {
        'content-type': 'application/octet-stream',
        'x-tile-transfer-compressed': url.includes('compressed=1') ? '1' : '0',
      },
    });
  };

  const runSession = async (hash: string) => {
    const mgr = new TileStreamManager({
      apiBaseUrl: '/api/tiles-region',
      fetchFn,
      warmPayloadCache: warmCache,
      preloadMarginTiles: 0,
      retainMarginTiles: 0.1,
      streamingFrameBudget: {
        useCompressedHttpTransfer: true,
      },
    });
    try {
      await mgr.initialize(makeManifest(hash));
      mgr.updateViewport({
        minX: -200,
        maxX: 200,
        minZ: -200,
        maxZ: 200,
        focusX: 0,
        focusZ: 0,
      });
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline) {
        mgr.tick();
        if (mgr.getDiagnostics().loadedTiles === 1) break;
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.equal(mgr.getDiagnostics().loadedTiles, 1);
    } finally {
      mgr.dispose();
    }
  };

  const hashV1 = '1111111111111111aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const hashV2 = '2222222222222222bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

  await runSession(hashV1);
  assert.equal(fetchedUrls.length, 1);
  assert.ok(fetchedUrls[0].includes('compressed=1'));
  assert.ok(fetchedUrls[0].includes('v=1111111111111111'));

  // Same hash hits warmPayloadCache (no second network fetch)
  await runSession(hashV1);
  assert.equal(fetchedUrls.length, 1);

  // Rebaked tile with updated contentHash bypasses warmPayloadCache and fetches new version URL
  await runSession(hashV2);
  assert.equal(fetchedUrls.length, 2);
  assert.ok(fetchedUrls[1].includes('v=2222222222222222'));
});

test('Vertically disjoint elevated parts and canopies never suppress host geometry underneath while preserving accepted overlapping undersides', () => {
  const rectRing = (minX: number, minZ: number, maxX: number, maxZ: number): [number, number][] => [
    [minX, minZ],
    [maxX, minZ],
    [maxX, maxZ],
    [minX, maxZ],
    [minX, minZ],
  ];
  const makeB = (
    id: string,
    ring: [number, number][],
    minHeight: number,
    height: number,
    opts: Partial<B> = {},
  ): B => ({
    id: `${id}-0`,
    sourceFeatureId: id,
    type: 'building',
    buildingType: opts.buildingType ?? 'yes',
    footprint: [ring],
    minHeight,
    height,
    osmTags: opts.osmTags ?? { building: opts.buildingType ?? 'yes' },
    ...opts,
  });

  // 1. Unit checks on effectiveVerticalInterval & verticallyOverlaps
  const lowerHost = makeB('way/h0', rectRing(0, 0, 20, 20), 0, 10);
  const rooftopPenthouse = makeB('way/p0', rectRing(4, 4, 14, 14), 10, 16, {
    osmTags: { 'building:part': 'yes', min_height: '10', height: '16' },
  });
  const implicitHighCanopy = makeB('way/c0', rectRing(0, 0, 20, 20), 0, 14, {
    buildingType: 'roof',
    isRoofOnly: true,
    osmTags: { 'building:part': 'roof', height: '14' },
  });
  const implicitLowCanopy = makeB('way/c1', rectRing(0, 0, 10, 10), 0, 4, {
    buildingType: 'roof',
    isRoofOnly: true,
    osmTags: { 'building:part': 'roof' },
  });
  assert.deepEqual(effectiveVerticalInterval(lowerHost), { base: 0, top: 10 });
  assert.deepEqual(effectiveVerticalInterval(rooftopPenthouse), { base: 10, top: 16 });
  assert.ok(Math.abs(effectiveVerticalInterval(implicitHighCanopy).base - 13.15) < 1e-6);
  assert.ok(Math.abs(effectiveVerticalInterval(implicitLowCanopy).base - 3.4) < 1e-6);
  assert.equal(verticallyOverlaps(lowerHost, rooftopPenthouse), false);
  assert.equal(verticallyOverlaps(lowerHost, implicitHighCanopy), false);
  assert.equal(verticallyOverlaps(lowerHost, implicitLowCanopy), true);

  // 2. Partial rooftop penthouse strictly above host (10..16 m on top of 0..10 m host):
  // must preserve the ENTIRE 400 m² host underneath with zero hole punched through.
  const reviewsPartial: GroupReview[] = [];
  const resPartial = resolveBuildings([lowerHost, rooftopPenthouse], (g) => reviewsPartial.push(g));
  assert.equal(resPartial.length, 2);
  const remPartial = resPartial.find((b) => b.id === 'way/h0-0-remainder');
  assert.ok(remPartial, 'host remainder must be emitted beneath rooftop penthouse');
  assert.equal(remPartial.footprint.length, 1, 'must NOT punch a hole through host under disjoint rooftop part');
  assert.equal(reviewsPartial.length, 1);
  assert.equal(reviewsPartial[0].elevatedDisjoint, 1);
  assert.equal(reviewsPartial[0].elevatedOverlapping, 0);
  assert.equal(reviewsPartial[0].elevatedPartsOnly, true);
  assert.ok(Math.abs(reviewsPartial[0].retained - 400) < 1e-6);

  // 3. Full-coverage rooftop building:part=roof canopy strictly above host (implicit slab 13.15..14 m above 0..10 m host):
  // previously uncovered=0 and deleted the entire 0..10 m building! Now retains all 400 m².
  const reviewsFullRoof: GroupReview[] = [];
  const resFullRoof = resolveBuildings([lowerHost, implicitHighCanopy], (g) => reviewsFullRoof.push(g));
  assert.equal(resFullRoof.length, 2);
  const remFullRoof = resFullRoof.find((b) => b.id === 'way/h0-0-remainder');
  assert.ok(remFullRoof, 'full host building must be preserved beneath strictly higher roof canopy');
  assert.equal(reviewsFullRoof[0].elevatedDisjoint, 1);
  assert.ok(Math.abs(reviewsFullRoof[0].retained - 400) < 1e-6);

  // 4. Stacked complete breakdown (ground 0..10 covers 100% + rooftop penthouse 10..16):
  // must emit zero redundant remainders.
  const groundFull = makeB('way/g0', rectRing(0, 0, 20, 20), 0, 10, {
    osmTags: { 'building:part': 'yes', height: '10' },
  });
  const reviewsStacked: GroupReview[] = [];
  const resStacked = resolveBuildings([lowerHost, groundFull, rooftopPenthouse], (g) =>
    reviewsStacked.push(g),
  );
  assert.equal(resStacked.length, 2);
  assert.equal(resStacked.some((b) => b.osmTags?.['_3d:remainder']), false);
  assert.equal(reviewsStacked[0].uncovered, 0);
  assert.equal(reviewsStacked[0].elevatedDisjoint, 1);

  // 5. External skybridge / canopy strictly above lower host vs vertically overlapping external canopy:
  const host5 = makeB('way/h5', rectRing(0, 0, 20, 20), 0, 8);
  const member5 = makeB('way/m5', rectRing(0, 0, 4, 20), 0, 8, {
    osmTags: { 'building:part': 'yes' },
  });
  const externalHighBridge = makeB('way/extHigh', rectRing(6, -2, 12, 22), 10, 13, {
    osmTags: { 'building:part': 'yes', min_height: '10', height: '13' },
  });
  const externalLowCanopy = makeB('way/extLow', rectRing(18, 0, 24, 10), 0, 4, {
    buildingType: 'roof',
    isRoofOnly: true,
    osmTags: { 'building:part': 'roof' },
  });
  const reviewsExt: GroupReview[] = [];
  const resExt = resolveBuildings(
    [host5, member5, externalHighBridge, externalLowCanopy],
    (g) => reviewsExt.push(g),
  );
  const rem5 = resExt.find((b) => b.id === 'way/h5-0-remainder');
  assert.ok(rem5);
  // Host 400 - member (80) - overlapping externalLowCanopy (2*10 = 20) = 300 m²;
  // externalHighBridge (10..13 m strictly above 0..8 m) MUST NOT be subtracted!
  assert.ok(Math.abs(reviewsExt[0].retained - 300) < 1e-4, `expected 300 m², got ${reviewsExt[0].retained}`);
  assert.equal(reviewsExt[0].externalDisjointSkipped, 1);
  assert.equal(reviewsExt[0].externalSubtracted, 1);

  // 6. Accepted TKT-051 policy preserved: vertically overlapping elevated member (3.2..6.4 m inside 0..6.4 m)
  // still subtracts its footprint to preserve the open underside.
  const hotelHost = makeB('way/hotel', rectRing(0, 0, 20, 20), 0, 6.4);
  const hotelElevatedWing = makeB('way/wing', rectRing(10, 10, 14, 14), 3.2, 6.4, {
    osmTags: { 'building:part': 'yes', 'building:min_level': '1' },
  });
  const reviewsHotel: GroupReview[] = [];
  const resHotel = resolveBuildings([hotelHost, hotelElevatedWing], (g) => reviewsHotel.push(g));
  const remHotel = resHotel.find((b) => b.id === 'way/hotel-0-remainder');
  assert.ok(remHotel);
  assert.equal(remHotel.footprint.length, 2, 'overlapping elevated wing preserves open underside hole');
  assert.equal(reviewsHotel[0].elevatedOverlapping, 1);
  assert.equal(reviewsHotel[0].elevatedDisjoint, 0);
  assert.ok(Math.abs(reviewsHotel[0].retained - 384) < 1e-4);

  // 7. LocalBuildingAudit exposes elevatedGroupSummary on report() even without reconcile()
  const audit = new LocalBuildingAudit();
  const emptyReport = audit.report(false);
  assert.deepEqual(emptyReport.elevatedGroupSummary, {
    totalGroupsWithElevatedOrDisjoint: 0,
    completeGroupsCoveredOnlyByElevatedParts: 0,
    groupsWithDisjointElevatedMembers: 0,
    groupsWithOverlappingElevatedMembers: 0,
    groupsWithExternalDisjointSkipped: 0,
    totalRetainedAreaM2: 0,
  });
  assert.deepEqual(emptyReport.elevatedGroups, []);
});

