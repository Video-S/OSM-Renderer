import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import * as THREE from 'three';
import {
  classifyBarrierSemantics,
  classifyPhysicalPointObject,
  parseOsmLengthMeters,
  resolveOsmDimensionMeters,
} from './LocalPhysicalObjectSemantics';
import { LocalGeoJsonProvider } from './LocalGeoJsonProvider';
import { GeometryBuilder } from './GeometryBuilder';
import { resolvePhysicalObjectContexts } from './PhysicalObjectContextResolver';
import { enrichGeoJsonWithOverpassNodeIds } from './infrastructure/topology/OsmNodeIdEnricher';
import { MAP_THEMES } from '../styles/mapThemes';
import { ELEVATION_POLICY } from './ElevationPolicy';
import { createAlignedStudyGrid } from './tiling/TileGrid';
import { buildTiledStudyScenes, ingestCanonicalStudyGeoJson } from './tiling/TiledStudyPipeline';
import { decodeTileBinary, encodeBuiltTileToBinary } from './tiling/TileBinaryCodec';
import { LocalPhysicalObjectsAudit } from '../server/osm/LocalPhysicalObjectsAudit';
import type { CoordinateTransformer } from './WorldCoordinates';

/**
 * Simple local metric CoordinateTransformer where 1 deg lon/lat ~ 111,320 m
 * around (0, 0) for crisp deterministic geometry tests.
 */
function createMetricTransformer(): CoordinateTransformer {
  const METERS_PER_DEG = 100000; // exact round factor: 0.00001 deg = 1.0 m
  return {
    originLat: 0,
    originLon: 0,
    toLocal: (lon: number, lat: number): [number, number] => [
      lon * METERS_PER_DEG,
      -lat * METERS_PER_DEG,
    ],
    toGeo: (x: number, z: number): [number, number] => [
      x / METERS_PER_DEG,
      -z / METERS_PER_DEG,
    ],
  };
}

function mToGeo(x: number, z: number): [number, number] {
  return [x / 100000, -z / 100000];
}

function collectGroupMeshes(group: THREE.Group): THREE.Mesh[] {
  const meshes: THREE.Mesh[] = [];
  group.traverse((obj) => {
    if ((obj as THREE.Mesh).isMesh) {
      meshes.push(obj as THREE.Mesh);
    }
  });
  return meshes;
}

function countGroupTriangles(group: THREE.Group): number {
  let tris = 0;
  for (const mesh of collectGroupMeshes(group)) {
    const geom = mesh.geometry as THREE.BufferGeometry;
    const count = geom.index ? geom.index.count : geom.attributes.position?.count ?? 0;
    tris += Math.floor(count / 3);
  }
  return tris;
}

function assertAllPositionsFinite(group: THREE.Group): void {
  for (const mesh of collectGroupMeshes(group)) {
    const pos = mesh.geometry.attributes.position;
    if (!pos) continue;
    for (let i = 0; i < pos.count; i++) {
      assert.ok(
        Number.isFinite(pos.getX(i)) &&
          Number.isFinite(pos.getY(i)) &&
          Number.isFinite(pos.getZ(i)),
        `Non-finite vertex in mesh ${mesh.name}`
      );
    }
  }
}

describe('TKT-053 Local 3D Physical Objects and Access Infrastructure', () => {
  const theme = MAP_THEMES.natural_daylight;

  describe('1. Unit-aware OSM measurement parsing', () => {
    it('parses metric, comma-decimal, cm, mm, and imperial measurements accurately', () => {
      assert.equal(parseOsmLengthMeters('2.4'), 2.4);
      assert.equal(parseOsmLengthMeters('2.4 m'), 2.4);
      assert.equal(parseOsmLengthMeters('1,8m'), 1.8);
      assert.equal(parseOsmLengthMeters('180 cm'), 1.8);
      assert.equal(parseOsmLengthMeters('350 mm'), 0.35);
      assert.ok(Math.abs((parseOsmLengthMeters("6'") ?? 0) - 1.8288) < 1e-3);
      assert.ok(Math.abs((parseOsmLengthMeters(`6'4"`) ?? 0) - 1.9304) < 1e-3);
      assert.ok(Math.abs((parseOsmLengthMeters('24 in') ?? 0) - 0.6096) < 1e-3);
      assert.equal(parseOsmLengthMeters('invalid'), null);
      assert.equal(parseOsmLengthMeters('-2 m'), null);
      assert.equal(parseOsmLengthMeters('0'), null);
    });

    it('prefers mapped dimensions over defaults and records provenance', () => {
      const mapped = resolveOsmDimensionMeters(['240 cm'], 1.5, { min: 0.2, max: 10 });
      assert.equal(mapped.meters, 2.4);
      assert.equal(mapped.source, 'mapped');

      const fallback = resolveOsmDimensionMeters(['tall'], 1.5, { min: 0.2, max: 10 });
      assert.equal(fallback.meters, 1.5);
      assert.equal(fallback.source, 'default');
    });
  });

  describe('2. Linear, closed-perimeter, polygonal-footprint, and multi-tagged barriers', () => {
    it('keeps closed fence/wall loops without area=yes hollow (closed_perimeter) while extruding area=yes hedge footprints with holes', () => {
      const transformer = createMetricTransformer();
      const geojson = {
        type: 'FeatureCollection',
        features: [
          // Closed wall polygon WITHOUT area=yes (how osmtogeojson emits closed barrier=wall)
          {
            type: 'Feature',
            id: 'way/1001',
            properties: { id: 'way/1001', barrier: 'wall', height: '220 cm', width: '40 cm' },
            geometry: {
              type: 'Polygon',
              coordinates: [[
                mToGeo(0, 0),
                mToGeo(20, 0),
                mToGeo(20, 20),
                mToGeo(0, 20),
                mToGeo(0, 0),
              ]],
            },
          },
          // Closed hedge polygon WITH area=yes and inner hole -> polygonal_footprint
          {
            type: 'Feature',
            id: 'relation/2001',
            properties: { id: 'relation/2001', barrier: 'hedge', area: 'yes', height: '1.6 m' },
            geometry: {
              type: 'Polygon',
              coordinates: [
                [
                  mToGeo(30, 0),
                  mToGeo(44, 0),
                  mToGeo(44, 14),
                  mToGeo(30, 14),
                  mToGeo(30, 0),
                ],
                [
                  mToGeo(34, 4),
                  mToGeo(40, 4),
                  mToGeo(40, 10),
                  mToGeo(34, 10),
                  mToGeo(34, 4),
                ],
              ],
            },
          },
          // Multi-tagged dog_park + barrier=fence -> emits BOTH park polygon and perimeter fence
          {
            type: 'Feature',
            id: 'way/3001',
            properties: {
              id: 'way/3001',
              leisure: 'dog_park',
              barrier: 'fence',
              fence_type: 'wood',
            },
            geometry: {
              type: 'Polygon',
              coordinates: [[
                mToGeo(60, 0),
                mToGeo(75, 0),
                mToGeo(75, 15),
                mToGeo(60, 15),
                mToGeo(60, 0),
              ]],
            },
          },
          // Differentiated linear barriers: kerb, ditch, guard_rail, bollard row, linear gate
          {
            type: 'Feature',
            id: 'way/4001',
            properties: { id: 'way/4001', barrier: 'kerb', kerb: 'raised' },
            geometry: { type: 'LineString', coordinates: [mToGeo(0, 30), mToGeo(15, 30)] },
          },
          {
            type: 'Feature',
            id: 'way/4002',
            properties: { id: 'way/4002', barrier: 'ditch' },
            geometry: { type: 'LineString', coordinates: [mToGeo(0, 35), mToGeo(15, 35)] },
          },
          {
            type: 'Feature',
            id: 'way/4003',
            properties: { id: 'way/4003', barrier: 'guard_rail' },
            geometry: { type: 'LineString', coordinates: [mToGeo(0, 40), mToGeo(15, 40)] },
          },
          {
            type: 'Feature',
            id: 'way/4004',
            properties: { id: 'way/4004', barrier: 'bollard' },
            geometry: { type: 'LineString', coordinates: [mToGeo(20, 30), mToGeo(30, 30)] },
          },
          {
            type: 'Feature',
            id: 'way/4005',
            properties: { id: 'way/4005', barrier: 'gate', height: '1.8m' },
            geometry: { type: 'LineString', coordinates: [mToGeo(20, 35), mToGeo(25, 35)] },
          },
        ],
      };

      const parsed = new LocalGeoJsonProvider().parseGeoJson(geojson, 'barriers-test', undefined, undefined, {
        coordinateTransformer: transformer,
        disableRegionClipping: true,
      });

      const closedWall = parsed.barriers.find((b) => b.sourceFeatureId === 'way/1001');
      assert.ok(closedWall, 'closed wall should be parsed');
      assert.equal(closedWall.geometryMode, 'closed_perimeter');
      assert.equal(closedWall.height, 2.2);
      assert.equal(closedWall.width, 0.4);
      assert.equal(closedWall.heightSource, 'mapped');
      assert.equal(closedWall.widthSource, 'mapped');

      const hedgePoly = parsed.barriers.find((b) => b.sourceFeatureId === 'relation/2001');
      assert.ok(hedgePoly, 'polygonal hedge with hole should be parsed');
      assert.equal(hedgePoly.geometryMode, 'polygonal_footprint');
      assert.equal(hedgePoly.polygon?.length, 2, 'inner hole ring preserved');

      const dogPark = parsed.parks.find((p) => p.sourceFeatureId === 'way/3001');
      const dogParkFence = parsed.barriers.find((b) => b.sourceFeatureId === 'way/3001');
      assert.ok(dogPark, 'multi-tagged dog_park keeps primary park surface');
      assert.ok(dogParkFence, 'multi-tagged dog_park also emits secondary barrier fence');
      assert.equal(dogParkFence.geometryMode, 'closed_perimeter');
      assert.equal(dogParkFence.materialBucket, 'wood_fence');

      const scene = new GeometryBuilder().buildScene(parsed, theme);
      try {
        assertAllPositionsFinite(scene.barriersGroup);
        const barrierMeshNames = collectGroupMeshes(scene.barriersGroup).map((m) => m.name);
        assert.ok(barrierMeshNames.includes('Barriers_wall'));
        assert.ok(barrierMeshNames.includes('Barriers_hedge'));
        assert.ok(barrierMeshNames.includes('Barriers_wood_fence'));
        assert.ok(barrierMeshNames.includes('Barriers_kerb'));
        assert.ok(barrierMeshNames.includes('Barriers_ditch'));
        assert.ok(barrierMeshNames.includes('Barriers_guard_rail'));

        // Verify closed wall interior (10, 10) has NO wall vertices (not solid area extrusion!)
        const wallMesh = collectGroupMeshes(scene.barriersGroup).find((m) => m.name === 'Barriers_wall')!;
        const pos = wallMesh.geometry.attributes.position;
        for (let i = 0; i < pos.count; i++) {
          const x = pos.getX(i);
          const z = pos.getZ(i);
          if (x > 2 && x < 18 && z > 2 && z < 18) {
            assert.fail(`Closed perimeter wall emitted interior vertex at (${x}, ${z})`);
          }
        }
      } finally {
        scene.dispose();
      }
    });

    it('rejects non-physical lifecycle barriers and excludes underground barriers from renderedSourceIds when hidden', () => {
      const removed = classifyBarrierSemantics({ barrier: 'wall', 'demolished:barrier': 'wall' }, 'LineString');
      assert.equal(removed, null);

      const transformer = createMetricTransformer();
      const geojson = {
        type: 'FeatureCollection',
        features: [
          {
            type: 'Feature',
            id: 'way/5001',
            properties: { id: 'way/5001', barrier: 'wall', location: 'underground', layer: '-1' },
            geometry: { type: 'LineString', coordinates: [mToGeo(0, 0), mToGeo(15, 0)] },
          },
        ],
      };
      const parsed = new LocalGeoJsonProvider().parseGeoJson(geojson, 'ug-bar', undefined, undefined, {
        coordinateTransformer: transformer,
        disableRegionClipping: true,
      });
      const scene = new GeometryBuilder().buildScene(parsed, theme);
      try {
        assert.equal(countGroupTriangles(scene.barriersGroup), 0);
        assert.equal(
          scene.stats.renderedFeaturesCount,
          0,
          'Hidden underground barrier must NOT be counted as rendered'
        );
        assert.equal(parsed.diagnostics?.sourceFeaturesRendered, 0);
      } finally {
        scene.dispose();
      }
    });
  });

  describe('3. Point access objects, shared-node gate cutouts, and bridge deck elevation', () => {
    it('carves a clean opening in a barrier wall at a shared gate node and elevates bollards on bridges', () => {
      const transformer = createMetricTransformer();
      const geojson: any = {
        type: 'FeatureCollection',
        features: [
          {
            type: 'Feature',
            id: 'way/6001',
            properties: { id: 'way/6001', barrier: 'wall', height: '2.0 m', width: '0.3 m' },
            geometry: {
              type: 'LineString',
              coordinates: [mToGeo(0, 0), mToGeo(10, 0), mToGeo(20, 0)],
            },
          },
          {
            type: 'Feature',
            id: 'node/6102',
            properties: { id: 'node/6102', barrier: 'gate', width: '3.0 m', height: '1.8 m' },
            geometry: { type: 'Point', coordinates: mToGeo(10, 0) },
          },
          // Bridge road + bollard on bridge
          {
            type: 'Feature',
            id: 'way/6002',
            properties: { id: 'way/6002', highway: 'service', bridge: 'yes', layer: '1' },
            geometry: {
              type: 'LineString',
              coordinates: [mToGeo(0, 20), mToGeo(10, 20), mToGeo(20, 20)],
            },
          },
          {
            type: 'Feature',
            id: 'node/6202',
            properties: { id: 'node/6202', barrier: 'bollard', height: '0.9 m' },
            geometry: { type: 'Point', coordinates: mToGeo(10, 20) },
          },
          // Additional access types
          {
            type: 'Feature',
            id: 'node/6301',
            properties: { id: 'node/6301', barrier: 'cycle_barrier' },
            geometry: { type: 'Point', coordinates: mToGeo(30, 0) },
          },
          {
            type: 'Feature',
            id: 'node/6302',
            properties: { id: 'node/6302', barrier: 'lift_gate', width: '4.0 m' },
            geometry: { type: 'Point', coordinates: mToGeo(35, 0) },
          },
          {
            type: 'Feature',
            id: 'node/6303',
            properties: { id: 'node/6303', barrier: 'stile' },
            geometry: { type: 'Point', coordinates: mToGeo(40, 0) },
          },
        ],
      };

      // Enrich with verified OSM node IDs via standard Overpass payload
      const overpassPayload = {
        elements: [
          { type: 'node', id: 6101, lon: mToGeo(0, 0)[0], lat: mToGeo(0, 0)[1] },
          { type: 'node', id: 6102, lon: mToGeo(10, 0)[0], lat: mToGeo(10, 0)[1] },
          { type: 'node', id: 6103, lon: mToGeo(20, 0)[0], lat: mToGeo(20, 0)[1] },
          { type: 'node', id: 6201, lon: mToGeo(0, 20)[0], lat: mToGeo(0, 20)[1] },
          { type: 'node', id: 6202, lon: mToGeo(10, 20)[0], lat: mToGeo(10, 20)[1] },
          { type: 'node', id: 6203, lon: mToGeo(20, 20)[0], lat: mToGeo(20, 20)[1] },
          { type: 'way', id: 6001, nodes: [6101, 6102, 6103] },
          { type: 'way', id: 6002, nodes: [6201, 6202, 6203] },
        ],
      };
      enrichGeoJsonWithOverpassNodeIds(geojson, overpassPayload);

      const parsed = new LocalGeoJsonProvider().parseGeoJson(geojson, 'access-test', undefined, undefined, {
        coordinateTransformer: transformer,
        disableRegionClipping: true,
      });

      const plan = resolvePhysicalObjectContexts({
        barriers: parsed.barriers,
        landmarks: parsed.landmarks,
        roads: parsed.roads,
        railways: parsed.railways,
        buildings: parsed.buildings,
        landuse: parsed.landuse,
      });

      assert.equal(plan.diagnostics.barrierOpeningsCut, 1, 'gate carved 1 opening in wall');
      assert.ok(plan.diagnostics.sharedNodeAssociations >= 2, 'shared OSM node associations used');

      const wall = parsed.barriers.find((b) => b.sourceFeatureId === 'way/6001')!;
      const cutSegs = plan.cutBarrierPolylinesById.get(wall.id);
      assert.ok(cutSegs && cutSegs.length === 2, 'wall split into 2 segments around gate');

      const bollard = parsed.landmarks.find((l) => l.sourceFeatureId === 'node/6202')!;
      const bollardCtx = plan.contextsByLandmarkId.get(bollard.id)!;
      assert.ok(
        bollardCtx.baseY >= ELEVATION_POLICY.BRIDGE_BASE_CLEARANCE - 0.05,
        `Bollard on bridge should inherit bridge deck elevation, got ${bollardCtx.baseY}`
      );

      const scene = new GeometryBuilder().buildScene(parsed, theme);
      try {
        assertAllPositionsFinite(scene.barriersGroup);
        assertAllPositionsFinite(scene.foliageGroup);
        // Verify wall mesh has ZERO vertices inside the gate opening [9.0, 11.0]
        const wallMesh = collectGroupMeshes(scene.barriersGroup).find((m) => m.name === 'Barriers_wall')!;
        const pos = wallMesh.geometry.attributes.position;
        for (let i = 0; i < pos.count; i++) {
          const x = pos.getX(i);
          if (x > 8.8 && x < 11.2) {
            assert.fail(`Wall mesh leaked vertex inside gate opening at x=${x}`);
          }
        }
      } finally {
        scene.dispose();
      }
    });
  });

  describe('4. Building entrances & doors preserve TKT-051 building volumes verbatim', () => {
    it('attaches entrances to exact building outer wall edges, respects elevated min_height/level, and leaves building triangle counts unchanged', () => {
      const transformer = createMetricTransformer();
      const buildingFeature = {
        type: 'Feature',
        id: 'way/7001',
        properties: { id: 'way/7001', building: 'apartments', height: '12 m' },
        geometry: {
          type: 'Polygon',
          coordinates: [[
            mToGeo(0, 0),
            mToGeo(10, 0),
            mToGeo(20, 0),
            mToGeo(20, 12),
            mToGeo(0, 12),
            mToGeo(0, 0),
          ]],
        },
      };

      const baseGeojson: any = { type: 'FeatureCollection', features: [buildingFeature] };
      const withEntrancesGeojson: any = {
        type: 'FeatureCollection',
        features: [
          JSON.parse(JSON.stringify(buildingFeature)),
          {
            type: 'Feature',
            id: 'node/7102',
            properties: { id: 'node/7102', entrance: 'main', width: '1.4 m' },
            geometry: { type: 'Point', coordinates: mToGeo(10, 0) },
          },
          {
            type: 'Feature',
            id: 'node/7103',
            properties: { id: 'node/7103', entrance: 'yes', door: 'hinged', level: '1' },
            geometry: { type: 'Point', coordinates: mToGeo(20, 6) },
          },
        ],
      };

      const overpassPayload = {
        elements: [
          { type: 'node', id: 7101, lon: mToGeo(0, 0)[0], lat: mToGeo(0, 0)[1] },
          { type: 'node', id: 7102, lon: mToGeo(10, 0)[0], lat: mToGeo(10, 0)[1] },
          { type: 'node', id: 7104, lon: mToGeo(20, 0)[0], lat: mToGeo(20, 0)[1] },
          { type: 'node', id: 7105, lon: mToGeo(20, 12)[0], lat: mToGeo(20, 12)[1] },
          { type: 'node', id: 7106, lon: mToGeo(0, 12)[0], lat: mToGeo(0, 12)[1] },
          { type: 'way', id: 7001, nodes: [7101, 7102, 7104, 7105, 7106, 7101] },
        ],
      };
      enrichGeoJsonWithOverpassNodeIds(withEntrancesGeojson, overpassPayload);

      const provider = new LocalGeoJsonProvider();
      const baseParsed = provider.parseGeoJson(baseGeojson, 'bldg-base', undefined, undefined, {
        coordinateTransformer: transformer,
        disableRegionClipping: true,
      });
      const withParsed = provider.parseGeoJson(withEntrancesGeojson, 'bldg-ent', undefined, undefined, {
        coordinateTransformer: transformer,
        disableRegionClipping: true,
      });

      const bldg = withParsed.buildings.find((b) => b.sourceFeatureId === 'way/7001')!;
      assert.ok(bldg.outerRingOsmNodeIds?.includes('7102'), 'building retains verified outerRingOsmNodeIds');

      const plan = resolvePhysicalObjectContexts({
        barriers: withParsed.barriers,
        landmarks: withParsed.landmarks,
        roads: withParsed.roads,
        railways: withParsed.railways,
        buildings: withParsed.buildings,
        landuse: withParsed.landuse,
      });
      assert.equal(plan.diagnostics.entrancesAssociatedToBuildings, 2);

      const mainEnt = withParsed.landmarks.find((l) => l.sourceFeatureId === 'node/7102')!;
      const upperEnt = withParsed.landmarks.find((l) => l.sourceFeatureId === 'node/7103')!;
      const mainCtx = plan.contextsByLandmarkId.get(mainEnt.id)!;
      const upperCtx = plan.contextsByLandmarkId.get(upperEnt.id)!;

      assert.equal(mainCtx.hostId, bldg.id);
      assert.equal(mainCtx.associationMethod, 'shared_osm_node');
      assert.ok(upperCtx.baseY > mainCtx.baseY + 2.5, 'level=1 entrance sits elevated above ground');

      const baseScene = new GeometryBuilder().buildScene(baseParsed, theme);
      const withScene = new GeometryBuilder().buildScene(withParsed, theme);
      try {
        assert.equal(
          countGroupTriangles(withScene.buildingsGroup),
          countGroupTriangles(baseScene.buildingsGroup),
          'TKT-051 building mesh triangle count must be 100% invariant when entrances are added'
        );
        const entMesh = collectGroupMeshes(withScene.foliageGroup).find(
          (m) => m.name === 'StreetFurniture_entrance'
        );
        assert.ok(entMesh, 'Entrance geometry emitted in StreetFurniture_entrance batch');
      } finally {
        baseScene.dispose();
        withScene.dispose();
      }
    });
  });

  describe('5. Public transport infrastructure, deduplication, and non-obstacle stop positions', () => {
    it('renders bus stops, deduplicates overlapping stops and mapped shelter buildings, and excludes stop_position/station nodes', () => {
      const transformer = createMetricTransformer();
      const geojson = {
        type: 'FeatureCollection',
        features: [
          // Bus stop with shelter=yes and NO mapped shelter building -> emits pole + shelter
          {
            type: 'Feature',
            id: 'node/8001',
            properties: {
              id: 'node/8001',
              highway: 'bus_stop',
              public_transport: 'platform',
              name: 'Enschede Centraal Perron A',
              shelter: 'yes',
              bench: 'yes',
            },
            geometry: { type: 'Point', coordinates: mToGeo(0, 0) },
          },
          // Duplicate platform node 2 m away from bus_stop -> deduplicated_stop!
          {
            type: 'Feature',
            id: 'node/8002',
            properties: { id: 'node/8002', public_transport: 'platform', bus: 'yes' },
            geometry: { type: 'Point', coordinates: mToGeo(2, 0) },
          },
          // Bus stop with shelter=yes NEXT TO a mapped building=roof shelter -> attached shelter deduplicated!
          {
            type: 'Feature',
            id: 'node/8003',
            properties: { id: 'node/8003', highway: 'bus_stop', shelter: 'yes' },
            geometry: { type: 'Point', coordinates: mToGeo(30, 0) },
          },
          {
            type: 'Feature',
            id: 'way/8004',
            properties: { id: 'way/8004', building: 'roof', amenity: 'shelter', height: '3 m' },
            geometry: {
              type: 'Polygon',
              coordinates: [[
                mToGeo(29, -1),
                mToGeo(33, -1),
                mToGeo(33, 2),
                mToGeo(29, 2),
                mToGeo(29, -1),
              ]],
            },
          },
          // Abstract stop_position & station node -> metadata_only, zero physical geometry!
          {
            type: 'Feature',
            id: 'node/8005',
            properties: { id: 'node/8005', public_transport: 'stop_position', bus: 'yes' },
            geometry: { type: 'Point', coordinates: mToGeo(0, 4) },
          },
          {
            type: 'Feature',
            id: 'node/8006',
            properties: { id: 'node/8006', railway: 'station', name: 'Enschede' },
            geometry: { type: 'Point', coordinates: mToGeo(50, 0) },
          },
          // Polygonal public_transport=platform area
          {
            type: 'Feature',
            id: 'way/8007',
            properties: { id: 'way/8007', public_transport: 'platform', area: 'yes' },
            geometry: {
              type: 'Polygon',
              coordinates: [[
                mToGeo(-5, -3),
                mToGeo(10, -3),
                mToGeo(10, 1),
                mToGeo(-5, 1),
                mToGeo(-5, -3),
              ]],
            },
          },
        ],
      };

      const parsed = new LocalGeoJsonProvider().parseGeoJson(geojson, 'transit-test', undefined, undefined, {
        coordinateTransformer: transformer,
        disableRegionClipping: true,
      });

      const plan = resolvePhysicalObjectContexts({
        barriers: parsed.barriers,
        landmarks: parsed.landmarks,
        roads: parsed.roads,
        railways: parsed.railways,
        buildings: parsed.buildings,
        landuse: parsed.landuse,
      });

      const stopA = parsed.landmarks.find((l) => l.sourceFeatureId === 'node/8001')!;
      const dupPlat = parsed.landmarks.find((l) => l.sourceFeatureId === 'node/8002')!;
      const stopB = parsed.landmarks.find((l) => l.sourceFeatureId === 'node/8003')!;
      const stopPos = parsed.landmarks.find((l) => l.sourceFeatureId === 'node/8005')!;
      const stationNode = parsed.landmarks.find((l) => l.sourceFeatureId === 'node/8006')!;

      assert.equal(plan.contextsByLandmarkId.get(stopA.id)?.emitAttachedShelter, true);
      assert.equal(plan.contextsByLandmarkId.get(dupPlat.id)?.suppressedReason, 'deduplicated_stop');
      assert.equal(plan.contextsByLandmarkId.get(stopB.id)?.emitAttachedShelter, false, 'shelter deduplicated against mapped roof');
      assert.equal(plan.contextsByLandmarkId.get(stopPos.id)?.suppressedReason, 'metadata_only');
      assert.equal(plan.contextsByLandmarkId.get(stationNode.id)?.suppressedReason, 'metadata_only');

      const platformPoly = parsed.landuse.find((l) => l.sourceFeatureId === 'way/8007');
      assert.ok(platformPoly, 'polygonal public_transport=platform parsed into landuse platform_area');

      const scene = new GeometryBuilder().buildScene(parsed, theme);
      try {
        assertAllPositionsFinite(scene.foliageGroup);
        const transitMesh = collectGroupMeshes(scene.foliageGroup).find(
          (m) => m.name === 'StreetFurniture_transit'
        );
        assert.ok(transitMesh, 'Bus stop transit mesh emitted');
      } finally {
        scene.dispose();
      }
    });
  });

  describe('6. Traffic control, crossings, and street furniture policies', () => {
    it('never invents zebra markings on unmarked crossings, keeps give_way semantic unless traffic_sign exists, and handles railway signals & furniture', () => {
      assert.equal(
        classifyPhysicalPointObject({ highway: 'crossing', crossing: 'unmarked' })?.representationMode,
        'metadata_only'
      );
      assert.equal(
        classifyPhysicalPointObject({ highway: 'crossing', 'crossing:markings': 'no' })?.representationMode,
        'metadata_only'
      );
      assert.equal(
        classifyPhysicalPointObject({ highway: 'crossing', crossing: 'zebra' })?.representationMode,
        'physical_mesh'
      );
      assert.equal(
        classifyPhysicalPointObject({ highway: 'give_way' })?.representationMode,
        'metadata_only'
      );
      assert.equal(
        classifyPhysicalPointObject({ highway: 'give_way', traffic_sign: 'NL:B6' })?.representationMode,
        'physical_mesh'
      );
      assert.equal(
        classifyPhysicalPointObject({ tourism: 'information', information: 'office' })?.representationMode,
        'metadata_only'
      );
      assert.equal(
        classifyPhysicalPointObject({ tourism: 'information', information: 'board' })?.representationMode,
        'physical_mesh'
      );
      assert.equal(
        classifyPhysicalPointObject({ emergency: 'fire_hydrant', 'fire_hydrant:type': 'underground' })?.representationMode,
        'metadata_only'
      );
      assert.equal(
        classifyPhysicalPointObject({ man_made: 'surveillance', 'surveillance:type': 'guard' })?.representationMode,
        'metadata_only'
      );

      const transformer = createMetricTransformer();
      const geojson = {
        type: 'FeatureCollection',
        features: [
          {
            type: 'Feature',
            id: 'way/9001',
            properties: { id: 'way/9001', highway: 'residential' },
            geometry: { type: 'LineString', coordinates: [mToGeo(0, 0), mToGeo(60, 0)] },
          },
          {
            type: 'Feature',
            id: 'way/9002',
            properties: { id: 'way/9002', railway: 'rail' },
            geometry: { type: 'LineString', coordinates: [mToGeo(0, 20), mToGeo(60, 20)] },
          },
          {
            type: 'Feature',
            id: 'node/9101',
            properties: { id: 'node/9101', highway: 'crossing', crossing: 'zebra' },
            geometry: { type: 'Point', coordinates: mToGeo(10, 0) },
          },
          {
            type: 'Feature',
            id: 'node/9102',
            properties: { id: 'node/9102', highway: 'crossing', crossing: 'unmarked' },
            geometry: { type: 'Point', coordinates: mToGeo(20, 0) },
          },
          {
            type: 'Feature',
            id: 'node/9103',
            properties: { id: 'node/9103', highway: 'traffic_signals' },
            geometry: { type: 'Point', coordinates: mToGeo(30, 0) },
          },
          {
            type: 'Feature',
            id: 'node/9104',
            properties: { id: 'node/9104', traffic_calming: 'table' },
            geometry: { type: 'Point', coordinates: mToGeo(40, 0) },
          },
          {
            type: 'Feature',
            id: 'node/9105',
            properties: { id: 'node/9105', traffic_sign: 'NL:A1' },
            geometry: { type: 'Point', coordinates: mToGeo(50, 2) },
          },
          {
            type: 'Feature',
            id: 'node/9201',
            properties: {
              id: 'node/9201',
              railway: 'signal',
              'railway:signal:main:height': 'dwarf',
              'railway:signal:position': 'left',
            },
            geometry: { type: 'Point', coordinates: mToGeo(15, 20) },
          },
          {
            type: 'Feature',
            id: 'node/9202',
            properties: {
              id: 'node/9202',
              railway: 'level_crossing',
              'crossing:barrier': 'half',
            },
            geometry: { type: 'Point', coordinates: mToGeo(35, 20) },
          },
          {
            type: 'Feature',
            id: 'node/9203',
            properties: { id: 'node/9203', railway: 'buffer_stop' },
            geometry: { type: 'Point', coordinates: mToGeo(58, 20) },
          },
          {
            type: 'Feature',
            id: 'node/9301',
            properties: { id: 'node/9301', emergency: 'fire_hydrant', 'fire_hydrant:type': 'pillar' },
            geometry: { type: 'Point', coordinates: mToGeo(5, 5) },
          },
          {
            type: 'Feature',
            id: 'node/9302',
            properties: { id: 'node/9302', man_made: 'flagpole', height: '8 m' },
            geometry: { type: 'Point', coordinates: mToGeo(12, 5) },
          },
          // Concealed indoor bench -> suppressed
          {
            type: 'Feature',
            id: 'node/9303',
            properties: { id: 'node/9303', amenity: 'bench', indoor: 'yes' },
            geometry: { type: 'Point', coordinates: mToGeo(15, 5) },
          },
        ],
      };

      const parsed = new LocalGeoJsonProvider().parseGeoJson(geojson, 'traffic-test', undefined, undefined, {
        coordinateTransformer: transformer,
        disableRegionClipping: true,
      });

      const scene = new GeometryBuilder().buildScene(parsed, theme);
      try {
        assertAllPositionsFinite(scene.foliageGroup);
        const meshNames = collectGroupMeshes(scene.foliageGroup).map((m) => m.name);
        assert.ok(meshNames.includes('StreetFurniture_marking'), 'Zebra crossing markings emitted');
        assert.ok(meshNames.includes('StreetFurniture_signal'), 'Traffic/railway signal emitted');

        // Confirm unmarked crossing and indoor bench are NOT present in any faceRange!
        const emittedIds = new Set<string>();
        for (const m of collectGroupMeshes(scene.foliageGroup)) {
          for (const fr of (m.userData?.faceRanges ?? []) as Array<{ info: { sourceFeatureId?: string } }>) {
            if (fr.info?.sourceFeatureId) emittedIds.add(fr.info.sourceFeatureId);
          }
        }
        assert.ok(emittedIds.has('node/9101'), 'zebra crossing emitted');
        assert.ok(!emittedIds.has('node/9102'), 'unmarked crossing NOT emitted');
        assert.ok(!emittedIds.has('node/9303'), 'indoor bench NOT emitted');
        assert.ok(emittedIds.has('node/9201'), 'dwarf railway signal emitted');
        assert.ok(emittedIds.has('node/9202'), 'level crossing emitted');
        assert.ok(emittedIds.has('node/9203'), 'buffer stop emitted');
        assert.ok(emittedIds.has('node/9301'), 'pillar fire hydrant emitted');
        assert.ok(emittedIds.has('node/9302'), 'flagpole emitted');
      } finally {
        scene.dispose();
      }
    });
  });

  describe('7. Deterministic 2-tile boundary ownership, OSMTILE1 round-trip, and LocalPhysicalObjectsAudit', () => {
    it('emits boundary-straddling point objects in exactly 1 tile, clips barriers cleanly, and passes OSMTILE1 round-trip + audit', () => {
      // Create a 2x1 tile grid (2 tiles of 256m each) centered at (6.89, 52.22)
      const grid = createAlignedStudyGrid({
        name: 'tkt053-boundary-grid',
        centerLonLat: [6.89, 52.22],
        tileSizeMeters: 256,
        cols: 2,
        rows: 1,
        collarMeters: 32,
      });

      const proj = grid.projection;
      const borderX = grid.tiles[0].localBounds.maxX; // exact seam between tile 0 and tile 1
      const midZ = (grid.tiles[0].localBounds.minZ + grid.tiles[0].localBounds.maxZ) * 0.5;
      const toG = (x: number, z: number) => proj.toGeo(x, z);

      const geojson = {
        type: 'FeatureCollection',
        features: [
          // Point bollard on EXACT tile seam borderX
          {
            type: 'Feature',
            id: 'node/99001',
            properties: { id: 'node/99001', barrier: 'bollard' },
            geometry: { type: 'Point', coordinates: toG(borderX, midZ) },
          },
          // Bus stop inside tile 0
          {
            type: 'Feature',
            id: 'node/99002',
            properties: { id: 'node/99002', highway: 'bus_stop', shelter: 'yes' },
            geometry: { type: 'Point', coordinates: toG(borderX - 40, midZ) },
          },
          // Fence crossing the exact tile seam
          {
            type: 'Feature',
            id: 'way/99010',
            properties: { id: 'way/99010', barrier: 'fence', fence_type: 'wood' },
            geometry: {
              type: 'LineString',
              coordinates: [toG(borderX - 50, midZ + 10), toG(borderX + 50, midZ + 10)],
            },
          },
          // Polygonal hedge crossing the exact tile seam
          {
            type: 'Feature',
            id: 'way/99011',
            properties: { id: 'way/99011', barrier: 'hedge', area: 'yes', height: '1.8 m' },
            geometry: {
              type: 'Polygon',
              coordinates: [[
                toG(borderX - 10, midZ - 20),
                toG(borderX + 10, midZ - 20),
                toG(borderX + 10, midZ - 10),
                toG(borderX - 10, midZ - 10),
                toG(borderX - 10, midZ - 20),
              ]],
            },
          },
        ],
      };

      const ingested = ingestCanonicalStudyGeoJson(geojson, grid);
      const tiled = buildTiledStudyScenes(ingested, theme);
      const audit = new LocalPhysicalObjectsAudit();

      try {
        let boundaryBollardTileCount = 0;
        let seamFenceTiles = 0;

        for (const entry of tiled.tiles) {
          const encoded = encodeBuiltTileToBinary({ tile: entry.tile, scene: entry.scene });
          const decoded = decodeTileBinary(encoded);
          audit.observe(decoded);

          const emittedIds = new Set<string>();
          for (const mesh of decoded.meshes) {
            for (const fr of mesh.faceRanges) {
              const info = decoded.featureInfos[fr.infoIdx];
              if (info?.sourceFeatureId) emittedIds.add(info.sourceFeatureId);
            }
          }
          if (emittedIds.has('node/99001')) boundaryBollardTileCount += 1;
          if (emittedIds.has('way/99010')) seamFenceTiles += 1;
        }

        assert.equal(
          boundaryBollardTileCount,
          1,
          'Point object on exact tile border must be owned by exactly 1 tile'
        );
        assert.equal(
          seamFenceTiles,
          2,
          'Linear fence crossing tile border must clip and emit into both tiles'
        );

        const report = audit.report(false);
        assert.equal(report.metadataOnlyFeatureInfos, 0, 'zero metadata-only physical featureInfos');
        assert.equal(report.duplicatePointObjectTiles.count, 0, 'zero duplicate cross-tile point nodes');
        assert.equal(report.renderedUniqueSourceIds.barriers, 2);
        assert.equal(report.renderedUniqueSourceIds.accessControl, 1);
        assert.equal(report.renderedUniqueSourceIds.publicTransport, 1);
      } finally {
        tiled.dispose();
      }
    });
  });

  describe('8. Real Hengelo OSM fixture integration check', () => {
    it('parses and builds Hengelo S3 1km fixture with real barriers, access objects, bus stops, crossings, entrances, and valid finite geometry', () => {
      const fixturePath = path.resolve(
        process.cwd(),
        'benchmarks/datasets/hengelo-scaling/hengelo-s3-1km.geojson.gz'
      );
      if (!fs.existsSync(fixturePath)) {
        return; // Skip gracefully if benchmark fixture absent
      }

      const rawGeoJson = JSON.parse(zlib.gunzipSync(fs.readFileSync(fixturePath)).toString('utf8'));
      const parsed = new LocalGeoJsonProvider().parseGeoJson(rawGeoJson, 'Hengelo S3');
      const scene = new GeometryBuilder().buildScene(parsed, theme);

      try {
        assertAllPositionsFinite(scene.barriersGroup);
        assertAllPositionsFinite(scene.foliageGroup);

        const barrierMeshes = collectGroupMeshes(scene.barriersGroup);
        const furnitureMeshes = collectGroupMeshes(scene.foliageGroup).filter((m) =>
          m.name.startsWith('StreetFurniture_')
        );

        assert.ok(barrierMeshes.length > 0, 'Hengelo S3 emits barrier meshes');
        assert.ok(furnitureMeshes.length > 0, 'Hengelo S3 emits physical point object meshes');

        const diag = scene.barriersGroup.userData.physicalObjectDiagnostics;
        assert.ok(diag && diag.physicalMeshesPlanned > 0, 'Hengelo S3 plans real physical point objects');
      } finally {
        scene.dispose();
      }
    });
  });
});
