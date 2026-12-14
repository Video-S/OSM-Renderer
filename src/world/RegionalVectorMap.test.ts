import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { transform } from 'ol/proj.js';
import {
  EPSG_25832_CODE,
  RegionalProjection,
  geoToUtm32N,
  utm32NToGeo,
} from './tiling/RegionalProjection';
import { createRegionalMosaicPlan, TWENTE_FULL_CONFIG, TWENTE_PILOT_CONFIG } from './tiling/RegionalMosaicPlan';
import {
  REGIONAL_VECTOR_LAYER_IDS,
  REGIONAL_VECTOR_LAYER_SPEC_BY_ID,
  RVMAP_MAJOR_BUILDING_MIN_AREA_SQM,
  RVMAP_DEFAULT_CHUNK_SIZE_METERS,
  RVMAP_DESTINATION_ROUNDTRIP_TOLERANCE_METERS,
  RVMAP_LAND_LOCAL_MIN_AREA_SQM,
  RVMAP_LAND_OVERVIEW_MIN_AREA_SQM,
  RVMAP_LAND_REGIONAL_MIN_AREA_SQM,
  RVMAP_MIN_PHYSICAL_HOLE_AREA_SQM,
  RVMAP_QUANTIZED_ANCHOR_TOLERANCE_METERS,
  RVMAP_SCHEMA_VERSION,
  RVMAP_WATER_LOCAL_STYLE_MIN_AREA_SQM,
  RVMAP_WATER_OVERVIEW_MIN_AREA_SQM,
  RVMAP_WATER_REGIONAL_MIN_AREA_SQM,
  computeGeneralizationPolicyHash,
  computePolygonAreaSqMeters,
  computeRingSignedAreaSqMeters,
  decodeRegionalLayerPayload,
  encodeRegionalLayerPayload,
  formatRegionalChunkKey,
  parseRegionalChunkIndexTuple,
  simplifyBuildingPolygonSafelyUtm,
  simplifyBuildingRingSafelyUtm,
  simplifyClosedRingUtm,
  simplifyLandWaterPolygonSafelyUtm,
  simplifyPolylineUtm,
  simplifyTransportLineSafelyUtm,
  studyLocalToRegionalDestination,
  utmToRegionalChunkCoord,
  utmToRegionalDestination,
  validateBuildingPolygonTopologyUtm,
  validateRegionalVectorMapMetadata,
  wgs84ToRegionalDestination,
  type RegionalVectorFeature,
  type RegionalVectorLayerId,
  type RegionalVectorMapManifest,
} from './regionalMap/RegionalVectorMapContract';
import {
  decodeEncodedPayloadToOlFeatures,
  ensureUtm32NOlProjection,
  parseOsmIdentityFromFeatureId,
  regionalFeatureToOlFeature,
} from './regionalMap/RegionalMapProjectionOl';
import {
  REGIONAL_DEFAULT_MEMORY_POLICY,
  RegionalLayerLifecycleController,
  estimateRegionalChunkMemoryBytes,
} from './regionalMap/RegionalLayerLifecycle';
import {
  DEFAULT_OVERLAY_VISIBILITY,
  addOperationalRoute,
  addOperationalZone,
  advanceSyntheticOverlays,
  appendRouteWaypoint,
  buildOperationalRouteOverlay,
  buildOperationalZoneOverlay,
  createSyntheticOperationalOverlays,
  updateRouteWaypoints,
  updateZoneRing,
} from './regionalMap/RegionalOperationalOverlays';
import {
  styleBuildingFootprintFeature,
  styleLandWaterFeature,
  styleMovingUnitFeature,
  styleSettlementFeature,
  styleTransportFeature,
  styleWaterFeature,
} from './regionalMap/RegionalMapStyles';
import Feature from 'ol/Feature.js';
import LineString from 'ol/geom/LineString.js';
import Point from 'ol/geom/Point.js';
import Polygon from 'ol/geom/Polygon.js';
import {
  buildRegionalVectorMapFromOsmStore,
  buildSyntheticRegionalVectorMapDataset,
  classifyPhysicalHighway,
  classifyPhysicalLandOrWater,
  selectLandWaterPolygonLayerId,
  writeSyntheticRegionalVectorMapPack,
} from '../server/regionalMap/RegionalVectorMapBuilder';
import {
  RegionalVectorMapPackError,
  RegionalVectorMapSqliteStore,
} from '../server/regionalMap/RegionalVectorMapSqliteStore';
import { createRegionalVectorMapHttpHandler } from '../server/regionalMap/RegionalVectorMapHttpHandler';
import {
  OVERIJSSEL_ATTRIBUTION,
  OVERIJSSEL_INDEX_SCHEMA_VERSION,
  OVERIJSSEL_OSM_TIMESTAMP_ISO,
  OVERIJSSEL_PBF_EXPECTED_SHA256,
  OVERIJSSEL_SNAPSHOT_ID,
} from '../server/osm/overijsselConfig';
import { isPointInOverijssel } from '../server/osm/overijsselBoundary';
import { parseBuildRegionalVectorMapCli } from '../../scripts/build-regional-vector-map';
import { parseRegionalVectorMapBenchmarkCli } from '../../benchmarks/regionalVectorMapRunner';
import {
  auditRegionalBuildingCompleteness,
  auditRegionalLandWaterCompleteness,
  auditRegionalTransportCompleteness,
} from '../server/osm/GeographicCoverageAudit';
import { deflateSync } from 'node:zlib';
import crypto from 'node:crypto';

/**
 * Helper: creates a minimal canonical-schema Overijssel SQLite spatial store containing
 * both strategic regional features AND incidental detail clutter (trees, bins, benches,
 * minor residential roads, sheds, barriers, non-physical route relations) to test
 * preparation directly from OSM SQLite with ZERO dependency on OSMTILE1 3D meshes.
 */
function createMinimalCanonicalOsmStore(dbPath: string): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE nodes (id INTEGER PRIMARY KEY, lon REAL NOT NULL, lat REAL NOT NULL, tags_json TEXT);
      CREATE VIRTUAL TABLE tagged_node_rtree USING rtree(id, min_lon, max_lon, min_lat, max_lat);
      CREATE TABLE ways (id INTEGER PRIMARY KEY, refs_json TEXT NOT NULL, tags_json TEXT);
      CREATE VIRTUAL TABLE way_rtree USING rtree(id, min_lon, max_lon, min_lat, max_lat);
      CREATE TABLE relations (id INTEGER PRIMARY KEY, members_json TEXT NOT NULL, tags_json TEXT);
      CREATE VIRTUAL TABLE relation_rtree USING rtree(id, min_lon, max_lon, min_lat, max_lat);
    `);

    const insertMeta = db.prepare('INSERT INTO metadata (key, value) VALUES (?, ?)');
    const metaPairs: Array<[string, string]> = [
      ['schema_version', OVERIJSSEL_INDEX_SCHEMA_VERSION],
      ['snapshot_id', OVERIJSSEL_SNAPSHOT_ID],
      ['snapshot_mode', 'canonical'],
      ['source_file', 'overijssel-261114.osm.pbf'],
      ['source_sha256', OVERIJSSEL_PBF_EXPECTED_SHA256],
      ['osm_timestamp_iso', OVERIJSSEL_OSM_TIMESTAMP_ISO],
      ['attribution', OVERIJSSEL_ATTRIBUTION],
      ['node_count', '40'],
      ['tagged_node_count', '8'],
      ['way_count', '12'],
      ['relation_count', '2'],
      ['bbox_min_lon', '6.65'],
      ['bbox_max_lon', '7.05'],
      ['bbox_min_lat', '52.15'],
      ['bbox_max_lat', '52.38'],
    ];
    for (const [k, v] of metaPairs) insertMeta.run(k, v);

    const insNode = db.prepare('INSERT INTO nodes (id, lon, lat, tags_json) VALUES (?, ?, ?, ?)');
    const insNodeRt = db.prepare(
      'INSERT INTO tagged_node_rtree (id, min_lon, max_lon, min_lat, max_lat) VALUES (?, ?, ?, ?, ?)'
    );
    const addNode = (id: number, lon: number, lat: number, tags?: Record<string, string>) => {
      insNode.run(id, lon, lat, tags ? JSON.stringify(tags) : null);
      if (tags) {
        insNodeRt.run(id, lon, lon, lat, lat);
      }
    };

    // Strategic settlement & station nodes inside Twente Pilot
    addNode(101, 6.7935, 52.2625, { place: 'town', name: 'Hengelo' });
    addNode(102, 6.8937, 52.2215, { place: 'city', name: 'Enschede' });
    addNode(103, 6.7939, 52.2618, { railway: 'station', name: 'Hengelo' });
    addNode(104, 6.854, 52.24, { place: 'suburb', name: 'Drienerlo' });
    // Incidental detail nodes that MUST be omitted
    addNode(105, 6.794, 52.263, { natural: 'tree' });
    addNode(106, 6.7942, 52.2631, { amenity: 'waste_basket' });
    addNode(107, 6.7944, 52.2632, { amenity: 'bench' });
    addNode(108, 6.7946, 52.2633, { highway: 'street_lamp' });

    const insWay = db.prepare('INSERT INTO ways (id, refs_json, tags_json) VALUES (?, ?, ?)');
    const insWayRt = db.prepare(
      'INSERT INTO way_rtree (id, min_lon, max_lon, min_lat, max_lat) VALUES (?, ?, ?, ?, ?)'
    );
    let nextNodeId = 200;
    const addWay = (
      wayId: number,
      coords: [number, number][],
      tags: Record<string, string>
    ) => {
      const refs: number[] = [];
      let minLon = Infinity;
      let maxLon = -Infinity;
      let minLat = Infinity;
      let maxLat = -Infinity;
      const coordToId = new Map<string, number>();
      for (const [lon, lat] of coords) {
        const key = `${lon},${lat}`;
        let nid = coordToId.get(key);
        if (nid === undefined) {
          nid = nextNodeId++;
          coordToId.set(key, nid);
          addNode(nid, lon, lat);
        }
        refs.push(nid);
        if (lon < minLon) minLon = lon;
        if (lon > maxLon) maxLon = lon;
        if (lat < minLat) minLat = lat;
        if (lat > maxLat) maxLat = lat;
      }
      insWay.run(wayId, JSON.stringify(refs), JSON.stringify(tags));
      insWayRt.run(wayId, minLon, maxLon, minLat, maxLat);
    };

    // Strategic motorway (A35) with intermediate vertices to test generalization
    addWay(
      1001,
      [
        [6.76, 52.27],
        [6.78, 52.257],
        [6.80, 52.245],
        [6.83, 52.23],
        [6.87, 52.212],
      ],
      { highway: 'motorway', ref: 'A35', name: 'Rijksweg A35' }
    );
    // Strategic main rail line
    addWay(
      1002,
      [
        [6.78, 52.268],
        [6.794, 52.262],
        [6.845, 52.241],
        [6.89, 52.222],
      ],
      { railway: 'rail', name: 'Spoorlijn Hengelo-Enschede' }
    );
    // Strategic canal
    addWay(
      1003,
      [
        [6.76, 52.246],
        [6.79, 52.24],
        [6.85, 52.218],
      ],
      { waterway: 'canal', name: 'Twentekanaal' }
    );
    // Secondary / tertiary connector
    addWay(
      1004,
      [
        [6.793, 52.262],
        [6.81, 52.265],
        [6.83, 52.27],
      ],
      { highway: 'tertiary', name: 'Oldenzaalsestraat' }
    );
    // Large industrial zone polygon (> 25,000 m²)
    addWay(
      1005,
      [
        [6.775, 52.242],
        [6.785, 52.242],
        [6.785, 52.248],
        [6.775, 52.248],
        [6.775, 52.242],
      ],
      { landuse: 'industrial', name: 'Twentekanaal Zuid' }
    );
    // Large strategic industrial building footprint (~5,000 m²)
    addWay(
      1006,
      [
        [6.78, 52.244],
        [6.7815, 52.244],
        [6.7815, 52.2445],
        [6.78, 52.2445],
        [6.78, 52.244],
      ],
      { building: 'industrial', name: 'Logistics Hall 1' }
    );

    // Incidental ways that MUST be omitted
    addWay(
      2001,
      [
        [6.793, 52.262],
        [6.794, 52.2625],
      ],
      { highway: 'footway' }
    );
    addWay(
      2002,
      [
        [6.795, 52.262],
        [6.797, 52.2625],
      ],
      { highway: 'residential', name: 'Small Side Street' }
    );
    addWay(
      2003,
      [
        [6.793, 52.263],
        [6.7935, 52.263],
      ],
      { barrier: 'wall' }
    );
    // Valid small physical buildings MUST ALL be preserved in `buildings_detail`
    // regardless of semantic type (shed, house, generic yes, detached, garage)
    addWay(
      2004,
      [
        [6.793, 52.264],
        [6.7931, 52.264],
        [6.7931, 52.26405],
        [6.793, 52.26405],
        [6.793, 52.264],
      ],
      { building: 'shed' }
    );
    addWay(
      2005,
      [
        [6.794, 52.264],
        [6.7941, 52.264],
        [6.7941, 52.26408],
        [6.794, 52.26408],
        [6.794, 52.264],
      ],
      { building: 'house', name: 'Ordinary Row House' }
    );
    addWay(
      2006,
      [
        [6.795, 52.264],
        [6.79512, 52.264],
        [6.79512, 52.26409],
        [6.795, 52.26409],
        [6.795, 52.264],
      ],
      { building: 'yes' }
    );
    addWay(
      2007,
      [
        [6.796, 52.264],
        [6.79614, 52.264],
        [6.79614, 52.2641],
        [6.796, 52.2641],
        [6.796, 52.264],
      ],
      { building: 'detached' }
    );
    addWay(
      2008,
      [
        [6.797, 52.264],
        [6.79707, 52.264],
        [6.79707, 52.26404],
        [6.797, 52.26404],
        [6.797, 52.264],
      ],
      { building: 'garage' }
    );
    // Non-physical & degenerate building entries MUST be excluded cleanly
    addWay(
      2009,
      [
        [6.798, 52.264],
        [6.7982, 52.264],
        [6.7982, 52.26415],
        [6.798, 52.26415],
        [6.798, 52.264],
      ],
      { building: 'demolished' }
    );
    addWay(
      2010,
      [
        [6.799, 52.264],
        [6.7992, 52.264],
        [6.7992, 52.26415],
        [6.799, 52.26415],
        [6.799, 52.264],
      ],
      { building: 'proposed' }
    );
    addWay(
      2011,
      [
        [6.800, 52.264],
        [6.800005, 52.264],
        [6.800005, 52.264004],
        [6.800, 52.264004],
        [6.800, 52.264],
      ],
      { building: 'yes' } // ~0.15 m² degenerate sliver (< 1.0 m²)
    );

    // Multipolygon forest relation (kept) & route relation (omitted)
    addWay(
      3001,
      [
        [6.82, 52.275],
        [6.832, 52.275],
        [6.832, 52.283],
        [6.82, 52.283],
        [6.82, 52.275],
      ],
      {}
    );
    db.prepare('INSERT INTO relations (id, members_json, tags_json) VALUES (?, ?, ?)').run(
      5001,
      JSON.stringify([{ type: 'way', ref: 3001, role: 'outer' }]),
      JSON.stringify({ type: 'multipolygon', landuse: 'forest', name: 'Drienerlo Woods' })
    );
    db.prepare(
      'INSERT INTO relation_rtree (id, min_lon, max_lon, min_lat, max_lat) VALUES (?, ?, ?, ?, ?)'
    ).run(5001, 6.82, 6.832, 52.275, 52.283);

    db.prepare('INSERT INTO relations (id, members_json, tags_json) VALUES (?, ?, ?)').run(
      5002,
      JSON.stringify([{ type: 'way', ref: 1001, role: '' }]),
      JSON.stringify({ type: 'route', route: 'road', name: 'A35 Route Collection' })
    );
    db.prepare(
      'INSERT INTO relation_rtree (id, min_lon, max_lon, min_lat, max_lat) VALUES (?, ?, ?, ?, ?)'
    ).run(5002, 6.76, 6.87, 52.212, 52.27);
  } finally {
    db.close();
  }
}

describe('TKT-043 Lightweight Regional Vector Map', () => {
  it('simplifies UTM polylines/rings while preserving endpoints and round-trips delta-quantized payloads within 0.15 m', () => {
    const polyline: [number, number][] = [
      [345_000, 5_794_000],
      [345_250, 5_794_003],
      [345_500, 5_794_001],
      [345_750, 5_794_004],
      [346_000, 5_794_000],
    ];
    const simplified = simplifyPolylineUtm(polyline, 10);
    assert.equal(simplified.length, 2);
    assert.deepEqual(simplified[0], polyline[0]);
    assert.deepEqual(simplified[1], polyline[polyline.length - 1]);

    const ring: [number, number][] = [
      [345_000, 5_794_000],
      [345_500, 5_794_002],
      [346_000, 5_794_000],
      [346_000, 5_795_000],
      [345_000, 5_795_000],
      [345_000, 5_794_000],
    ];
    const simplifiedRing = simplifyClosedRingUtm(ring, 15);
    assert.ok(simplifiedRing && simplifiedRing.length >= 4);
    assert.deepEqual(simplifiedRing[0], simplifiedRing[simplifiedRing.length - 1]);
    assert.ok(computePolygonAreaSqMeters(simplifiedRing) > 900_000);

    const feat: RegionalVectorFeature = {
      id: 'osm:way:1234',
      osmType: 'way',
      osmId: 1234,
      layerId: 'transport_primary',
      kind: 'motorway',
      geomType: 'LineString',
      coords: [
        [345_123.45, 5_794_567.89],
        [346_987.65, 5_795_432.12],
      ],
      anchorUtm: [346_055.55, 5_795_000.01],
      name: 'Rijksweg A35',
      ref: 'A35',
      rank: 95,
    };
    const { payload } = encodeRegionalLayerPayload({
      layerId: 'transport_primary',
      originEasting: 345_088,
      originNorthing: 5_794_816,
      features: [feat],
    });
    assert.equal(payload.nonAuthoritativeDisplayGeometry, true);
    const decoded = decodeRegionalLayerPayload(payload);
    assert.equal(decoded.length, 1);
    const d0 = (decoded[0].coords as [number, number][])[0];
    const orig0 = (feat.coords as [number, number][])[0];
    const errMeters = Math.hypot(d0[0] - orig0[0], d0[1] - orig0[1]);
    assert.ok(
      errMeters <= RVMAP_QUANTIZED_ANCHOR_TOLERANCE_METERS,
      `Expected quantized error <= ${RVMAP_QUANTIZED_ANCHOR_TOLERANCE_METERS} m, got ${errMeters}`
    );
    assert.equal(computeGeneralizationPolicyHash(), computeGeneralizationPolicyHash());
  });

  it('prepares RVMAP1 pack directly from canonical Overijssel SQLite without OSMTILE1, omitting incidental clutter', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tkt043-osm-prep-'));
    try {
      const osmDbPath = path.join(tmpDir, 'overijssel-test.sqlite');
      const outPackPath = path.join(tmpDir, 'twente-pilot.rvmap.sqlite');
      createMinimalCanonicalOsmStore(osmDbPath);

      const built = buildRegionalVectorMapFromOsmStore({
        spatialIndexPath: osmDbPath,
        outPath: outPackPath,
        preset: 'twente-pilot',
      });

      assert.equal(built.metadata.snapshotId, OVERIJSSEL_SNAPSHOT_ID);
      assert.equal(built.metadata.sourceSha256, OVERIJSSEL_PBF_EXPECTED_SHA256);
      assert.equal(built.metadata.projectionId, EPSG_25832_CODE);
      assert.equal(built.metadata.nonAuthoritativeDisplayGeometry, true);
      assert.equal(validateRegionalVectorMapMetadata(built.metadata).valid, true);

      // Verify incidental non-building clutter and non-physical/degenerate buildings were omitted
      // while physical residential streets and footways are now preserved in chunked detail transport tiers (TKT-049)
      assert.equal(built.metadata.omittedCounts.incidentalNodes, 4); // tree, waste_basket, bench, street_lamp
      assert.equal(built.metadata.omittedCounts.minorRoadsOmitted, 0);
      assert.equal(built.metadata.omittedCounts.nonPhysicalBuildingsOmitted, 2); // demolished, proposed
      assert.equal(built.metadata.omittedCounts.degenerateBuildingsOmitted, 1); // < 1.0 m² sliver
      assert.equal(built.metadata.omittedCounts.nonPhysicalRelationsOmitted, 1); // route relation

      // Refusal to overwrite without --force
      assert.throws(
        () =>
          buildRegionalVectorMapFromOsmStore({
            spatialIndexPath: osmDbPath,
            outPath: outPackPath,
            preset: 'twente-pilot',
            force: false,
          }),
        /Refusing to overwrite/
      );

      // Read-only integrity & content verification
      const store = new RegionalVectorMapSqliteStore(outPackPath, {
        expectedSnapshotId: OVERIJSSEL_SNAPSHOT_ID,
        expectedSourceSha256: OVERIJSSEL_PBF_EXPECTED_SHA256,
      });
      try {
        const integrity = store.verifyAllLayersIntegrity();
        assert.equal(integrity.valid, true);
        assert.equal(integrity.verifiedLayers, REGIONAL_VECTOR_LAYER_IDS.length);
        assert.ok(integrity.verifiedChunks >= 1, 'Expected at least 1 verified spatial chunk');

        const settlements = store.readDecodedLayerFeatures('settlements_major');
        assert.ok(settlements.some((f) => f.id === 'osm:node:101' && f.name === 'Hengelo'));
        assert.ok(settlements.some((f) => f.id === 'osm:node:102' && f.name === 'Enschede'));
        assert.ok(settlements.some((f) => f.id === 'osm:node:103' && f.kind === 'rail_station'));
        assert.ok(!settlements.some((f) => f.osmId === 105 || f.osmId === 106));

        const primary = store.readDecodedLayerFeatures('transport_primary');
        assert.ok(primary.some((f) => f.id === 'osm:way:1001' && f.kind === 'motorway'));
        assert.ok(primary.some((f) => f.id === 'osm:way:1002' && f.kind === 'rail_main'));
        assert.ok(!primary.some((f) => f.osmId === 2001 || f.osmId === 2002));

        // TKT-050: Linear surface waterways belong to the dedicated water layer stack (below roads/bridges)
        const waterOverview = store.readDecodedLayerFeatures('water_overview');
        assert.ok(waterOverview.some((f) => f.id === 'osm:way:1003' && f.kind === 'waterway_canal'));

        const localRoads = store.readDecodedLayerFeatures('transport_local');
        assert.ok(localRoads.some((f) => f.id === 'osm:way:2002' && f.kind === 'residential'));
        const detailPaths = store.readDecodedLayerFeatures('transport_paths');
        assert.ok(detailPaths.some((f) => f.id === 'osm:way:2001' && f.kind === 'footway'));

        const landWater = store.readDecodedLayerFeatures('land_water_overview');
        assert.ok(landWater.some((f) => f.id === 'osm:way:1005' && f.kind === 'industrial_zone'));
        assert.ok(landWater.some((f) => f.id === 'osm:relation:5001' && f.kind === 'forest'));

        // Complete building representation: partitioned purely by geometric area (400 m²), NOT semantic importance
        const majorBuildings = store.readDecodedLayerFeatures('buildings_major');
        assert.ok(
          majorBuildings.some(
            (f) =>
              f.id === 'osm:way:1006' &&
              f.kind === 'building_industrial' &&
              (f.areaSqMeters ?? 0) >= RVMAP_MAJOR_BUILDING_MIN_AREA_SQM
          ),
          'Large industrial building (>= 400 m²) belongs in buildings_major'
        );

        const detailBuildings = store.readDecodedLayerFeatures('buildings_detail');
        assert.ok(detailBuildings.some((f) => f.id === 'osm:way:2004' && f.kind === 'building_outbuilding'), 'Shed MUST be preserved');
        assert.ok(detailBuildings.some((f) => f.id === 'osm:way:2005' && f.kind === 'building_residential'), 'House MUST be preserved');
        assert.ok(detailBuildings.some((f) => f.id === 'osm:way:2006' && f.kind === 'building_general'), 'Generic building=yes MUST be preserved');
        assert.ok(detailBuildings.some((f) => f.id === 'osm:way:2007' && f.kind === 'building_residential'), 'Detached house MUST be preserved');
        assert.ok(detailBuildings.some((f) => f.id === 'osm:way:2008' && f.kind === 'building_outbuilding'), 'Garage MUST be preserved');
        assert.ok(
          !detailBuildings.some((f) => f.osmId === 2009 || f.osmId === 2010 || f.osmId === 2011),
          'Demolished, proposed, and degenerate < 1 m² sliver MUST NOT appear in buildings_detail'
        );
      } finally {
        store.close();
      }

      // Snapshot mismatch enforcement
      assert.throws(
        () =>
          new RegionalVectorMapSqliteStore(outPackPath, {
            expectedSnapshotId: 'wrong-snapshot-id',
          }),
        (err: unknown) =>
          err instanceof RegionalVectorMapPackError && err.code === 'RVMAP_SNAPSHOT_MISMATCH'
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('round-trips known Twente coordinates, tile boundaries, and extract boundaries with existing RegionalProjection & OpenLayers EPSG:25832', () => {
    const { metadata } = buildSyntheticRegionalVectorMapDataset('twente-full');
    const plan = createRegionalMosaicPlan(TWENTE_FULL_CONFIG);
    assert.equal(metadata.originEasting, plan.grid.projection.originEasting);
    assert.equal(metadata.originNorthing, plan.grid.projection.originNorthing);
    assert.equal(metadata.tileGrid.minTx, plan.grid.minTx);
    assert.equal(metadata.tileGrid.maxTx, plan.grid.maxTx);

    ensureUtm32NOlProjection();
    const projection = new RegionalProjection(metadata.originEasting, metadata.originNorthing);

    const fixtures: Array<{
      name: string;
      lon: number;
      lat: number;
      expectedInExtract: boolean;
      expectedInGrid: boolean;
    }> = [
      { name: 'Hengelo Center', lon: 6.7935, lat: 52.2625, expectedInExtract: true, expectedInGrid: true },
      { name: 'Enschede Center', lon: 6.8937, lat: 52.2215, expectedInExtract: true, expectedInGrid: true },
      { name: 'Almelo Center', lon: 6.6625, lat: 52.3567, expectedInExtract: true, expectedInGrid: true },
      { name: 'Oldenzaal Center', lon: 6.9293, lat: 52.3132, expectedInExtract: true, expectedInGrid: true },
      { name: 'Germany East Outside Extract', lon: 7.065, lat: 52.295, expectedInExtract: false, expectedInGrid: true },
    ];

    for (const fx of fixtures) {
      assert.equal(isPointInOverijssel(fx.lat, fx.lon), fx.expectedInExtract, fx.name);

      // WGS84 -> OpenLayers EPSG:25832 -> RegionalDestinationHandoff -> 3D study local -> back to UTM & WGS84
      const olUtm = transform([fx.lon, fx.lat], 'EPSG:4326', EPSG_25832_CODE) as [number, number];
      const [directE, directN] = geoToUtm32N(fx.lon, fx.lat);
      assert.ok(Math.hypot(olUtm[0] - directE, olUtm[1] - directN) < 1e-6);

      const destFromGeo = wgs84ToRegionalDestination({
        lon: fx.lon,
        lat: fx.lat,
        metadata,
        withinOverijsselExtract: isPointInOverijssel(fx.lat, fx.lon),
      });
      assert.equal(destFromGeo.withinRegionGrid, fx.expectedInGrid);
      assert.equal(destFromGeo.withinOverijsselExtract, fx.expectedInExtract);

      const destFromLocal = studyLocalToRegionalDestination({
        worldX: destFromGeo.worldX,
        worldZ: destFromGeo.worldZ,
        metadata,
      });
      const utmErr = Math.hypot(
        destFromLocal.utmEasting - directE,
        destFromLocal.utmNorthing - directN
      );
      assert.ok(
        utmErr <= RVMAP_DESTINATION_ROUNDTRIP_TOLERANCE_METERS,
        `${fx.name} round-trip error ${utmErr} m exceeded ${RVMAP_DESTINATION_ROUNDTRIP_TOLERANCE_METERS} m`
      );
      const [backLon, backLat] = utm32NToGeo(destFromLocal.utmEasting, destFromLocal.utmNorthing);
      assert.ok(Math.abs(backLon - fx.lon) < 1e-6 && Math.abs(backLat - fx.lat) < 1e-6);
    }

    // Exact 1,024 m tile boundary seam test (tx=340, ty=5660)
    const boundaryE = 340 * 1024;
    const boundaryN = 5660 * 1024;
    const seamDest = utmToRegionalDestination({
      utmEasting: boundaryE,
      utmNorthing: boundaryN,
      metadata,
    });
    assert.equal(seamDest.tx, 340);
    assert.equal(seamDest.ty, 5660);
    assert.equal(seamDest.tileId, 'tx_340_ty_5660');
    const [reE, reN] = projection.localToUtm(seamDest.worldX, seamDest.worldZ);
    assert.ok(Math.hypot(reE - boundaryE, reN - boundaryN) < 1e-9);
  });

  it('enforces offline HTTP security, strict layer allowlist, and explicit missing-pack 503 behavior', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tkt043-http-'));
    try {
      const packPath = path.join(tmpDir, 'twente-pilot-synthetic.rvmap.sqlite');
      writeSyntheticRegionalVectorMapPack({ outPath: packPath, preset: 'twente-pilot', force: true });

      const controller = createRegionalVectorMapHttpHandler({
        packPath,
        allowSyntheticFallback: false,
        allowSyntheticPack: true,
      });

      const invoke = async (
        handler: (req: any, res: any) => Promise<void>,
        req: any
      ): Promise<{ status: number; headers: Record<string, string>; body: any }> => {
        const headers: Record<string, string> = {};
        let status = 200;
        let body: any = null;
        const res = {
          setHeader: (k: string, v: string) => {
            headers[k.toLowerCase()] = String(v);
          },
          status: (s: number) => {
            status = s;
            return res;
          },
          json: (j: any) => {
            body = j;
            return res;
          },
          send: (b: any) => {
            body = b;
            return res;
          },
        };
        await handler(req, res);
        return { status, headers, body };
      };

      try {
        const manifestRes = await invoke(controller.manifestHandler, { headers: {}, query: {} });
        assert.equal(manifestRes.status, 200);
        assert.equal(manifestRes.body.available, true);
        assert.equal(manifestRes.body.sourceKind, 'sqlite_pack');
        assert.equal(manifestRes.headers['x-rvmap-format'], 'RVMAP1');
        // Zero external URLs anywhere in manifest
        const manifestJson = JSON.stringify(manifestRes.body);
        assert.equal(/https?:\/\//i.test(manifestJson), false);

        // Reject path traversal & unknown layer IDs with 400
        const badLayer = await invoke(controller.layerHandler, {
          params: { layerId: '../secret' },
          headers: {},
          query: {},
        });
        assert.equal(badLayer.status, 400);
        assert.equal(badLayer.body.code, 'RVMAP_INVALID_LAYER_ID');

        // Serve compressed deflate passthrough & uncompressed JSON cleanly
        const deflateRes = await invoke(controller.layerHandler, {
          params: { layerId: 'transport_primary' },
          headers: { 'accept-encoding': 'deflate' },
          query: {},
        });
        assert.equal(deflateRes.status, 200);
        assert.equal(deflateRes.headers['content-encoding'], 'deflate');
        assert.ok(Buffer.isBuffer(deflateRes.body) && deflateRes.body.byteLength > 20);

        const rawRes = await invoke(controller.layerHandler, {
          params: { layerId: 'transport_primary' },
          headers: {},
          query: {},
        });
        assert.equal(rawRes.status, 200);
        const parsedLayer = JSON.parse(rawRes.body.toString('utf-8'));
        assert.equal(parsedLayer.format, 'RVMAP1');
        assert.equal(parsedLayer.nonAuthoritativeDisplayGeometry, true);
      } finally {
        controller.close();
      }

      // Missing explicit pack MUST return 503 rather than silently falling back
      const missingCtrl = createRegionalVectorMapHttpHandler({
        packPath: path.join(tmpDir, 'does-not-exist.rvmap.sqlite'),
        allowSyntheticFallback: false,
      });
      try {
        const missingRes = await invoke(missingCtrl.manifestHandler, { headers: {}, query: {} });
        assert.equal(missingRes.status, 503);
        assert.equal(missingRes.body.available, false);
        assert.equal(missingRes.body.code, 'RVMAP_NOT_FOUND');
      } finally {
        missingCtrl.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('advances synthetic operational overlays deterministically and supports route/zone editing independently of static geography', () => {
    const { metadata } = buildSyntheticRegionalVectorMapDataset('twente-pilot');
    assert.equal(metadata.tileGrid.cols, TWENTE_PILOT_CONFIG.cols);

    const s0 = createSyntheticOperationalOverlays(metadata);
    assert.equal(s0.isSyntheticDemo, true);
    assert.equal(s0.nonAuthoritative, true);
    assert.ok(s0.units.length >= 6);
    assert.ok(s0.routes.length >= 3);
    assert.ok(s0.zones.length >= 3);
    assert.ok(s0.intelSectors.length >= 4);

    // Identical time steps produce identical unit coordinates
    const s1a = advanceSyntheticOverlays(s0, 120);
    const s1b = advanceSyntheticOverlays(s0, 120);
    assert.deepEqual(s1a.units.map((u) => u.positionUtm), s1b.units.map((u) => u.positionUtm));
    assert.notDeepEqual(s0.units[0].positionUtm, s1a.units[0].positionUtm);

    // Waypoint editing & new route/zone creation
    const extended = appendRouteWaypoint(s1a, s1a.routes[0].id, [355_000, 5_795_000]);
    assert.equal(extended.routes[0].waypointsUtm.length, s1a.routes[0].waypointsUtm.length + 1);
    assert.ok(extended.routes[0].lengthMeters > s1a.routes[0].lengthMeters);

    const updatedRoute = updateRouteWaypoints(extended, extended.routes[0].id, [
      [345_000, 5_794_000],
      [348_000, 5_794_000],
    ]);
    assert.equal(updatedRoute.routes[0].lengthMeters, 3000);

    const updatedZone = updateZoneRing(updatedRoute, updatedRoute.zones[0].id, [
      [345_000, 5_794_000],
      [347_000, 5_794_000],
      [347_000, 5_796_000],
      [345_000, 5_796_000],
      [345_000, 5_794_000],
    ]);
    assert.equal(updatedZone.zones[0].areaSqKm, 4);

    const withNewRoute = addOperationalRoute(
      updatedZone,
      buildOperationalRouteOverlay({
        id: 'custom-r1',
        name: 'Custom Supply Run',
        purpose: 'logistics',
        waypointsUtm: [
          [345_000, 5_794_000],
          [349_000, 5_794_000],
        ],
        assumedSpeedKmh: 40,
        notes: 'test',
      })
    );
    assert.equal(withNewRoute.routes.length, updatedZone.routes.length + 1);

    const withNewZone = addOperationalZone(
      withNewRoute,
      buildOperationalZoneOverlay({
        id: 'custom-z1',
        name: 'Custom Security Sector',
        kind: 'security',
        ringUtm: [
          [345_000, 5_794_000],
          [346_000, 5_794_000],
          [346_000, 5_795_000],
          [345_000, 5_795_000],
        ],
        notes: 'test',
      })
    );
    assert.equal(withNewZone.zones.length, withNewRoute.zones.length + 1);
    assert.equal(withNewZone.zones[withNewZone.zones.length - 1].areaSqKm, 1);
  });

  it('parses documented Bash and PowerShell CLI invocations for build and benchmark scripts accurately', () => {
    const buildCli1 = parseBuildRegionalVectorMapCli(
      ['--preset=twente-full', '--index', 'data/osm/overijssel-261114-8ae28196.sqlite', '--out=data/osm/regional-vector-map/twente-full.rvmap.sqlite', '--force'],
      {},
      '/workspace'
    );
    assert.equal(buildCli1.preset, 'twente-full');
    assert.equal(buildCli1.synthetic, false);
    assert.equal(buildCli1.force, true);
    assert.equal(buildCli1.outPath, path.resolve('/workspace', 'data/osm/regional-vector-map/twente-full.rvmap.sqlite'));

    const buildCliEnv = parseBuildRegionalVectorMapCli(
      [],
      {
        OVERIJSSEL_RVMAP_PRESET: 'twente-pilot',
        OVERIJSSEL_RVMAP_SYNTHETIC: '1',
      },
      '/workspace'
    );
    assert.equal(buildCliEnv.preset, 'twente-pilot');
    assert.equal(buildCliEnv.synthetic, true);

    const benchCli = parseRegionalVectorMapBenchmarkCli(
      [
        '--pack=data/osm/regional-vector-map/twente-full.rvmap.sqlite',
        '--viewport=1920x1080',
        '--stress-units=80',
        '--output=benchmarks/results/owner-twente-regional-map.json',
        '--markdown=benchmarks/results/owner-twente-regional-map.md',
      ],
      {},
      '/workspace'
    );
    assert.equal(benchCli.synthetic, false);
    assert.equal(benchCli.packPath, path.resolve('/workspace', 'data/osm/regional-vector-map/twente-full.rvmap.sqlite'));
    assert.equal(benchCli.viewportWidth, 1920);
    assert.equal(benchCli.viewportHeight, 1080);
    assert.equal(benchCli.stressUnitCount, 80);
  });

  it('preserves multipolygon multiple outers, inner holes with proper winding, strategic courtyard holes, and incomplete relations', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tkt043-multipolygon-'));
    try {
      const osmDbPath = path.join(tmpDir, 'overijssel-mp.sqlite');
      const outPackPath = path.join(tmpDir, 'twente-pilot-mp.rvmap.sqlite');
      const db = new DatabaseSync(osmDbPath);
      try {
        db.exec(`
          CREATE TABLE metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
          CREATE TABLE nodes (id INTEGER PRIMARY KEY, lon REAL NOT NULL, lat REAL NOT NULL, tags_json TEXT);
          CREATE VIRTUAL TABLE tagged_node_rtree USING rtree(id, min_lon, max_lon, min_lat, max_lat);
          CREATE TABLE ways (id INTEGER PRIMARY KEY, refs_json TEXT NOT NULL, tags_json TEXT);
          CREATE VIRTUAL TABLE way_rtree USING rtree(id, min_lon, max_lon, min_lat, max_lat);
          CREATE TABLE relations (id INTEGER PRIMARY KEY, members_json TEXT NOT NULL, tags_json TEXT);
          CREATE VIRTUAL TABLE relation_rtree USING rtree(id, min_lon, max_lon, min_lat, max_lat);
        `);
        const insMeta = db.prepare('INSERT INTO metadata (key, value) VALUES (?, ?)');
        for (const [k, v] of [
          ['schema_version', OVERIJSSEL_INDEX_SCHEMA_VERSION],
          ['snapshot_id', OVERIJSSEL_SNAPSHOT_ID],
          ['snapshot_mode', 'canonical'],
          ['source_file', 'overijssel-261114.osm.pbf'],
          ['source_sha256', OVERIJSSEL_PBF_EXPECTED_SHA256],
          ['osm_timestamp_iso', OVERIJSSEL_OSM_TIMESTAMP_ISO],
          ['attribution', OVERIJSSEL_ATTRIBUTION],
          ['node_count', '100'],
          ['tagged_node_count', '0'],
          ['way_count', '10'],
          ['relation_count', '3'],
          ['bbox_min_lon', '6.65'],
          ['bbox_max_lon', '7.05'],
          ['bbox_min_lat', '52.15'],
          ['bbox_max_lat', '52.38'],
        ] as const) {
          insMeta.run(k, v);
        }

        const insNode = db.prepare('INSERT INTO nodes (id, lon, lat, tags_json) VALUES (?, ?, ?, ?)');
        const insWay = db.prepare('INSERT INTO ways (id, refs_json, tags_json) VALUES (?, ?, ?)');
        const insWayRt = db.prepare(
          'INSERT INTO way_rtree (id, min_lon, max_lon, min_lat, max_lat) VALUES (?, ?, ?, ?, ?)'
        );
        const insRel = db.prepare('INSERT INTO relations (id, members_json, tags_json) VALUES (?, ?, ?)');
        const insRelRt = db.prepare(
          'INSERT INTO relation_rtree (id, min_lon, max_lon, min_lat, max_lat) VALUES (?, ?, ?, ?, ?)'
        );

        let nextNodeId = 1000;
        const coordIds = new Map<string, number>();
        const utmToGeo = (e: number, n: number): [number, number] => utm32NToGeo(e, n);
        const addWayFromUtm = (
          wayId: number,
          utmCoords: [number, number][],
          tags: Record<string, string> = {}
        ) => {
          const refs: number[] = [];
          let minLon = Infinity;
          let maxLon = -Infinity;
          let minLat = Infinity;
          let maxLat = -Infinity;
          for (const [e, n] of utmCoords) {
            const key = `${e.toFixed(2)},${n.toFixed(2)}`;
            let nid = coordIds.get(key);
            const [lon, lat] = utmToGeo(e, n);
            if (nid === undefined) {
              nid = nextNodeId++;
              coordIds.set(key, nid);
              insNode.run(nid, lon, lat, null);
            }
            refs.push(nid);
            if (lon < minLon) minLon = lon;
            if (lon > maxLon) maxLon = lon;
            if (lat < minLat) minLat = lat;
            if (lat > maxLat) maxLat = lat;
          }
          insWay.run(wayId, JSON.stringify(refs), JSON.stringify(tags));
          insWayRt.run(wayId, minLon, maxLon, minLat, maxLat);
          return { minLon, maxLon, minLat, maxLat };
        };

        const baseE = 349_000;
        const baseN = 5_792_000;
        const rect = (x0: number, y0: number, w: number, h: number): [number, number][] => [
          [baseE + x0, baseN + y0],
          [baseE + x0 + w, baseN + y0],
          [baseE + x0 + w, baseN + y0 + h],
          [baseE + x0, baseN + y0 + h],
          [baseE + x0, baseN + y0],
        ];

        // Relation 6001: MultiPolygon water body with 2 significant outers, 1 significant island hole,
        // 1 tiny hole (< 2,500 m²), and 1 tiny disconnected outer (< 10,000 m²).
        // Outer #1 (200m x 200m = 40,000 m²) split across TWO open ways to test segment stitching!
        addWayFromUtm(6101, [
          [baseE, baseN],
          [baseE + 200, baseN],
          [baseE + 200, baseN + 200],
        ]);
        addWayFromUtm(6102, [
          [baseE + 200, baseN + 200],
          [baseE, baseN + 200],
          [baseE, baseN],
        ]);
        // Outer #2 (180m x 180m = 32,400 m²), disconnected to the east
        addWayFromUtm(6103, rect(350, 0, 180, 180));
        // Significant island hole inside Outer #1 (70m x 70m = 4,900 m² >= 4 m²)
        addWayFromUtm(6104, rect(30, 30, 70, 70));
        // Smaller meaningful island hole inside Outer #1 (12m x 12m = 144 m² >= 4 m² — now retained under TKT-050!)
        addWayFromUtm(6105, rect(140, 140, 12, 12));
        // Disconnected outer pond (20m x 20m = 400 m² >= 1 m² — now retained under TKT-050!)
        addWayFromUtm(6106, rect(700, 0, 20, 20));
        // Degenerate sub-4 m² rock/sliver hole inside Outer #1 (1.5m x 1.5m = 2.25 m² < 4 m² -> omitted)
        addWayFromUtm(6107, rect(170, 170, 1.5, 1.5));

        const b6001Min = utmToGeo(baseE - 10, baseN - 10);
        const b6001Max = utmToGeo(baseE + 750, baseN + 250);
        insRel.run(
          6001,
          JSON.stringify([
            { type: 'way', ref: 6101, role: 'outer' },
            { type: 'way', ref: 6102, role: 'outer' },
            { type: 'way', ref: 6103, role: 'outer' },
            { type: 'way', ref: 6104, role: 'inner' },
            { type: 'way', ref: 6105, role: 'inner' },
            { type: 'way', ref: 6106, role: 'outer' },
            { type: 'way', ref: 6107, role: 'inner' },
          ]),
          JSON.stringify({ type: 'multipolygon', natural: 'water', name: 'Twente Twin Reservoir' })
        );
        insRelRt.run(6001, b6001Min[0], b6001Max[0], b6001Min[1], b6001Max[1]);

        // Relation 6002: Incomplete forest multipolygon (1 valid outer + 1 missing way + 1 unclosed outer segment)
        addWayFromUtm(6201, rect(0, 400, 250, 200));
        addWayFromUtm(6202, [
          [baseE + 300, baseN + 400],
          [baseE + 420, baseN + 450],
        ]);
        const b6002Min = utmToGeo(baseE - 10, baseN + 390);
        const b6002Max = utmToGeo(baseE + 450, baseN + 620);
        insRel.run(
          6002,
          JSON.stringify([
            { type: 'way', ref: 6201, role: 'outer' },
            { type: 'way', ref: 999999, role: 'outer' },
            { type: 'way', ref: 6202, role: 'outer' },
          ]),
          JSON.stringify({ type: 'multipolygon', landuse: 'forest', name: 'Partial Border Forest' })
        );
        insRelRt.run(6002, b6002Min[0], b6002Max[0], b6002Min[1], b6002Max[1]);

        // Relation 6003: Large industrial building multipolygon with courtyard hole (120x100 = 12,000 m² outer, 40x30 = 1,200 m² hole -> buildings_major)
        addWayFromUtm(6301, rect(0, 800, 120, 100));
        addWayFromUtm(6302, rect(40, 835, 40, 30));
        const b6003Min = utmToGeo(baseE - 10, baseN + 790);
        const b6003Max = utmToGeo(baseE + 130, baseN + 910);
        insRel.run(
          6003,
          JSON.stringify([
            { type: 'way', ref: 6301, role: 'outer' },
            { type: 'way', ref: 6302, role: 'inner' },
          ]),
          JSON.stringify({ type: 'multipolygon', building: 'industrial', name: 'Courtyard Factory Hall' })
        );
        insRelRt.run(6003, b6003Min[0], b6003Max[0], b6003Min[1], b6003Max[1]);

        // Relation 6004: Ordinary small courtyard residential house multipolygon (18x16 = 288 m² outer, 6x5 = 30 m² courtyard hole -> buildings_detail)
        addWayFromUtm(6401, rect(200, 800, 18, 16));
        addWayFromUtm(6402, rect(206, 805, 6, 5));
        const b6004Min = utmToGeo(baseE + 195, baseN + 795);
        const b6004Max = utmToGeo(baseE + 225, baseN + 820);
        insRel.run(
          6004,
          JSON.stringify([
            { type: 'way', ref: 6401, role: 'outer' },
            { type: 'way', ref: 6402, role: 'inner' },
          ]),
          JSON.stringify({ type: 'multipolygon', building: 'house', name: 'Atrium Townhouse' })
        );
        insRelRt.run(6004, b6004Min[0], b6004Max[0], b6004Min[1], b6004Max[1]);
      } finally {
        db.close();
      }

      const built = buildRegionalVectorMapFromOsmStore({
        spatialIndexPath: osmDbPath,
        outPath: outPackPath,
        preset: 'twente-pilot',
      });

      assert.ok(built.metadata.omittedCounts.smallHolesOmitted >= 1, 'Degenerate sub-4 m² inner hole should be accounted');
      assert.ok(
        built.metadata.omittedCounts.incompleteRelationPartsOmitted >= 2,
        'Missing way and unclosed segment should be accounted'
      );

      const store = new RegionalVectorMapSqliteStore(outPackPath);
      try {
        const waterOverview = store.readDecodedLayerFeatures('water_overview');
        const reservoir = waterOverview.find((f) => f.id === 'osm:relation:6001');
        assert.ok(reservoir, 'Expected MultiPolygon reservoir osm:relation:6001 in water_overview');
        assert.equal(reservoir.geomType, 'MultiPolygon');
        const mpCoords = reservoir.coords as [number, number][][][];
        assert.equal(mpCoords.length, 3, 'Expected all 3 valid disconnected outer polygons (including 400 m² pond)');
        // Outer #1 (largest) has outer ring + BOTH meaningful island holes (4,900 m² & 144 m²; sub-4 m² hole omitted)
        assert.equal(mpCoords[0].length, 3, 'Outer #1 should contain both meaningful island holes');
        assert.equal(mpCoords[1].length, 1, 'Outer #2 should have no holes');
        assert.equal(mpCoords[2].length, 1, 'Outer #3 (400 m² pond) should be preserved');
        // Winding order: outer CCW (>0), holes CW (<0)
        assert.ok(computeRingSignedAreaSqMeters(mpCoords[0][0]) > 0, 'Outer #1 must be CCW');
        assert.ok(computeRingSignedAreaSqMeters(mpCoords[0][1]) < 0, 'Inner hole #1 must be CW');
        assert.ok(computeRingSignedAreaSqMeters(mpCoords[0][2]) < 0, 'Inner hole #2 must be CW');
        assert.ok(computeRingSignedAreaSqMeters(mpCoords[1][0]) > 0, 'Outer #2 must be CCW');
        assert.ok(computeRingSignedAreaSqMeters(mpCoords[2][0]) > 0, 'Outer #3 must be CCW');
        // Net area ~ (40,000 - 4,900 - 144) + 32,400 + 400 = 67,756 m²
        assert.ok(
          reservoir.areaSqMeters !== undefined && Math.abs(reservoir.areaSqMeters - 67_756) < 500,
          `Expected net area ~67,756 m², got ${reservoir.areaSqMeters}`
        );

        // Verify OpenLayers conversion produces a valid MultiPolygon
        ensureUtm32NOlProjection();
        const olFeat = regionalFeatureToOlFeature(reservoir);
        assert.equal(olFeat.getGeometry()?.getType(), 'MultiPolygon');

        // Incomplete forest relation preserves valid outer & records incomplete tag
        const landWater = store.readDecodedLayerFeatures('land_water_overview');
        const forest = landWater.find((f) => f.id === 'osm:relation:6002');
        assert.ok(forest, 'Expected valid outer of incomplete relation osm:relation:6002');
        assert.equal(forest.geomType, 'Polygon');
        assert.equal(forest.tags?.incomplete, 'true');

        // Large building multipolygon preserves courtyard hole in buildings_major
        const majorBuildings = store.readDecodedLayerFeatures('buildings_major');
        const hall = majorBuildings.find((f) => f.id === 'osm:relation:6003');
        assert.ok(hall, 'Expected large courtyard building osm:relation:6003 in buildings_major');
        assert.equal(hall.geomType, 'Polygon');
        const hallRings = hall.coords as [number, number][][];
        assert.equal(hallRings.length, 2, 'Large building should retain courtyard hole');
        assert.ok(computeRingSignedAreaSqMeters(hallRings[0]) > 0);
        assert.ok(computeRingSignedAreaSqMeters(hallRings[1]) < 0);
        assert.ok(
          hall.areaSqMeters !== undefined && Math.abs(hall.areaSqMeters - 10_800) < 300,
          `Expected net hall area ~10,800 m², got ${hall.areaSqMeters}`
        );

        // Small ordinary house multipolygon preserves courtyard hole in buildings_detail
        const detailBuildings = store.readDecodedLayerFeatures('buildings_detail');
        const atriumHouse = detailBuildings.find((f) => f.id === 'osm:relation:6004');
        assert.ok(atriumHouse, 'Expected small residential courtyard building osm:relation:6004 in buildings_detail');
        assert.equal(atriumHouse.geomType, 'Polygon');
        const houseRings = atriumHouse.coords as [number, number][][];
        assert.equal(houseRings.length, 2, 'Small residential multipolygon should retain its 30 m² courtyard hole');
        assert.ok(computeRingSignedAreaSqMeters(houseRings[0]) > 0);
        assert.ok(computeRingSignedAreaSqMeters(houseRings[1]) < 0);
        assert.ok(
          atriumHouse.areaSqMeters !== undefined && Math.abs(atriumHouse.areaSqMeters - 258) < 25,
          `Expected net atrium house area ~258 m², got ${atriumHouse.areaSqMeters}`
        );
      } finally {
        store.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('preserves short connecting transport segments (bridges, rail switches, connectors) and pins shared T-junctions while omitting isolated stubs', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tkt043-transport-cont-'));
    try {
      const osmDbPath = path.join(tmpDir, 'overijssel-cont.sqlite');
      const outPackPath = path.join(tmpDir, 'twente-pilot-cont.rvmap.sqlite');
      const db = new DatabaseSync(osmDbPath);
      try {
        db.exec(`
          CREATE TABLE metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
          CREATE TABLE nodes (id INTEGER PRIMARY KEY, lon REAL NOT NULL, lat REAL NOT NULL, tags_json TEXT);
          CREATE VIRTUAL TABLE tagged_node_rtree USING rtree(id, min_lon, max_lon, min_lat, max_lat);
          CREATE TABLE ways (id INTEGER PRIMARY KEY, refs_json TEXT NOT NULL, tags_json TEXT);
          CREATE VIRTUAL TABLE way_rtree USING rtree(id, min_lon, max_lon, min_lat, max_lat);
          CREATE TABLE relations (id INTEGER PRIMARY KEY, members_json TEXT NOT NULL, tags_json TEXT);
          CREATE VIRTUAL TABLE relation_rtree USING rtree(id, min_lon, max_lon, min_lat, max_lat);
        `);
        const insMeta = db.prepare('INSERT INTO metadata (key, value) VALUES (?, ?)');
        for (const [k, v] of [
          ['schema_version', OVERIJSSEL_INDEX_SCHEMA_VERSION],
          ['snapshot_id', OVERIJSSEL_SNAPSHOT_ID],
          ['snapshot_mode', 'canonical'],
          ['source_file', 'overijssel-261114.osm.pbf'],
          ['source_sha256', OVERIJSSEL_PBF_EXPECTED_SHA256],
          ['osm_timestamp_iso', OVERIJSSEL_OSM_TIMESTAMP_ISO],
          ['attribution', OVERIJSSEL_ATTRIBUTION],
          ['node_count', '40'],
          ['tagged_node_count', '0'],
          ['way_count', '10'],
          ['relation_count', '0'],
          ['bbox_min_lon', '6.65'],
          ['bbox_max_lon', '7.05'],
          ['bbox_min_lat', '52.15'],
          ['bbox_max_lat', '52.38'],
        ] as const) {
          insMeta.run(k, v);
        }

        const insNode = db.prepare('INSERT INTO nodes (id, lon, lat, tags_json) VALUES (?, ?, ?, ?)');
        const insWay = db.prepare('INSERT INTO ways (id, refs_json, tags_json) VALUES (?, ?, ?)');
        const insWayRt = db.prepare(
          'INSERT INTO way_rtree (id, min_lon, max_lon, min_lat, max_lat) VALUES (?, ?, ?, ?, ?)'
        );

        const baseE = 348_000;
        const baseN = 5_793_000;
        const nodesUtm = new Map<number, [number, number]>();
        const defineNode = (id: number, dx: number, dy: number) => {
          const e = baseE + dx;
          const n = baseN + dy;
          nodesUtm.set(id, [e, n]);
          const [lon, lat] = utm32NToGeo(e, n);
          insNode.run(id, lon, lat, null);
        };
        const defineWay = (id: number, refs: number[], tags: Record<string, string>) => {
          let minLon = Infinity;
          let maxLon = -Infinity;
          let minLat = Infinity;
          let maxLat = -Infinity;
          for (const nid of refs) {
            const [e, n] = nodesUtm.get(nid)!;
            const [lon, lat] = utm32NToGeo(e, n);
            if (lon < minLon) minLon = lon;
            if (lon > maxLon) maxLon = lon;
            if (lat < minLat) minLat = lat;
            if (lat > maxLat) maxLat = lat;
          }
          insWay.run(id, JSON.stringify(refs), JSON.stringify(tags));
          insWayRt.run(id, minLon, maxLon, minLat, maxLat);
        };

        // 1) Primary road: 450m + 18m bridge + 450m sharing exact nodes 2 & 3
        defineNode(1, 0, 0);
        defineNode(2, 450, 0);
        defineNode(3, 468, 0);
        defineNode(4, 918, 0);
        defineWay(7001, [1, 2], { highway: 'primary', ref: 'N35' });
        defineWay(7002, [2, 3], { highway: 'primary', ref: 'N35', bridge: 'yes' }); // 18m bridge!
        defineWay(7003, [3, 4], { highway: 'primary', ref: 'N35' });

        // 2) Main rail: 500m + 12m switch + 500m sharing exact nodes 12 & 13
        defineNode(11, 0, 300);
        defineNode(12, 500, 300);
        defineNode(13, 512, 300);
        defineNode(14, 1012, 300);
        defineWay(7011, [11, 12], { railway: 'rail', name: 'Mainline West' });
        defineWay(7012, [12, 13], { railway: 'rail' }); // 12m switch!
        defineWay(7013, [13, 14], { railway: 'rail', name: 'Mainline East' });

        // 3) Short 25m tertiary connector attached to primary node 2
        defineNode(21, 450, -25);
        defineWay(7021, [2, 21], { highway: 'tertiary', name: 'Short Ramp Connector' });

        // 4) Straight-ish primary road with intermediate T-junction node 32 (only 2m off straight line,
        //    which Douglas-Peucker 10m WOULD drop unless pinned by shared junction!)
        defineNode(31, 0, 600);
        defineNode(32, 300, 602);
        defineNode(33, 600, 600);
        defineNode(34, 300, 820);
        defineWay(7031, [31, 32, 33], { highway: 'primary', name: 'Junction Corridor' });
        defineWay(7032, [32, 34], { highway: 'tertiary', name: 'T-Junction Branch' });

        // 5) Isolated disconnected 20m unclassified stub (MUST be omitted!)
        defineNode(41, 1200, 1200);
        defineNode(42, 1220, 1200);
        defineWay(7041, [41, 42], { highway: 'unclassified', name: 'Disconnected Stub' });
      } finally {
        db.close();
      }

      const built = buildRegionalVectorMapFromOsmStore({
        spatialIndexPath: osmDbPath,
        outPath: outPackPath,
        preset: 'twente-pilot',
      });

      assert.equal(
        built.metadata.omittedCounts.isolatedShortTransportOmitted,
        0,
        'TKT-049: valid physical transport segments must never be omitted solely for short length or isolation'
      );

      const store = new RegionalVectorMapSqliteStore(outPackPath);
      try {
        const primary = store.readDecodedLayerFeatures('transport_primary');
        const secondary = store.readDecodedLayerFeatures('transport_secondary');

        assert.ok(primary.some((f) => f.id === 'osm:way:7002'), '18m primary bridge MUST be kept');
        assert.ok(primary.some((f) => f.id === 'osm:way:7012'), '12m main rail switch MUST be kept');
        assert.ok(
          secondary.some((f) => f.id === 'osm:way:7021'),
          '25m tertiary connector meeting primary road MUST be kept'
        );
        assert.ok(
          secondary.some((f) => f.id === 'osm:way:7041'),
          'TKT-049: short 20m unclassified physical road MUST be preserved without arbitrary length/isolation omission'
        );

        // Verify pinned T-junction intermediate node 32 survived simplification on primary road 7031
        const corridor = primary.find((f) => f.id === 'osm:way:7031');
        assert.ok(corridor, 'Expected primary junction corridor 7031');
        const corridorCoords = corridor.coords as [number, number][];
        assert.equal(
          corridorCoords.length,
          3,
          'Intermediate T-junction vertex must be pinned and survive Douglas-Peucker simplification'
        );
      } finally {
        store.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('handles async detail-layer failures cleanly, recovers on explicit retry, and ignores stale responses after dispose()', async () => {
    const { metadata, featuresByLayer } = buildSyntheticRegionalVectorMapDataset('twente-pilot');
    const payloadById = new Map(
      REGIONAL_VECTOR_LAYER_IDS.map((layerId) => {
        const { payload, vertexCount } = encodeRegionalLayerPayload({
          layerId,
          originEasting: metadata.originEasting,
          originNorthing: metadata.originNorthing,
          features: featuresByLayer[layerId],
        });
        return [layerId, { payload, vertexCount, featureCount: featuresByLayer[layerId].length }] as const;
      })
    );
    const manifest: RegionalVectorMapManifest = {
      available: true,
      sourceKind: 'sqlite_pack',
      packPath: null,
      fileSizeBytes: 12345,
      metadata,
      layers: REGIONAL_VECTOR_LAYER_IDS.map((layerId) => {
        const spec = REGIONAL_VECTOR_LAYER_SPEC_BY_ID[layerId];
        const info = payloadById.get(layerId)!;
        return {
          layerId,
          label: spec.label,
          tier: spec.tier,
          deliveryMode: 'monolithic' as const,
          chunkSizeMeters: null,
          chunkCount: 0,
          minResolutionMetersPerPx: spec.minResolutionMetersPerPx,
          maxResolutionMetersPerPx: spec.maxResolutionMetersPerPx,
          featureCount: info.featureCount,
          vertexCount: info.vertexCount,
          rawBytes: 1024,
          compressedBytes: 512,
          sha256: '0'.repeat(64),
          url: `/api/regional-map/layers/${layerId}`,
          chunkUrlTemplate: null,
        };
      }),
    };

    let secondaryCalls = 0;
    let shouldFailSecondary = true;
    let committedIds: string[] = [];
    let staleResolve: (() => void) | null = null;
    let footprintsSignalAborted = false;

    const controller = new RegionalLayerLifecycleController<RegionalVectorFeature[]>({
      manifest,
      fetchLayerPayload: async (_url, layerId, signal) => {
        if (layerId === 'transport_secondary') {
          secondaryCalls += 1;
          if (shouldFailSecondary) {
            throw new Error('Simulated 500 detail layer outage');
          }
          return payloadById.get(layerId)!.payload;
        }
        if (layerId === 'buildings_major') {
          signal.addEventListener('abort', () => {
            footprintsSignalAborted = true;
          });
          await new Promise<void>((resolve) => {
            staleResolve = resolve;
          });
          return payloadById.get(layerId)!.payload;
        }
        return payloadById.get(layerId)!.payload;
      },
      convertFeatures: (decoded) => decoded,
      commitLayer: (layerId) => {
        committedIds.push(layerId);
      },
    });

    // 1. Coalesce concurrent requests + capture failure without unhandled rejection
    const [o1, o2] = await Promise.all([
      controller.loadLayer('transport_secondary'),
      controller.loadLayer('transport_secondary'),
    ]);
    assert.equal(secondaryCalls, 1, 'Concurrent callers must coalesce onto a single fetch');
    assert.equal(o1.status, 'error');
    assert.equal(o2.status, 'error');
    assert.equal(controller.getSnapshot().failedLayers.length, 1);

    // 2. Passive zoom triggers MUST NOT retry-storm failed layers
    await controller.ensureForResolution(20);
    assert.equal(secondaryCalls, 1, 'Passive zoom must not spam retries on failed layer');

    // 3. Explicit retry recovers cleanly and records timing breakdown
    shouldFailSecondary = false;
    const retryOutcomes = await controller.retryFailedLayers();
    assert.equal(retryOutcomes.length, 1);
    assert.equal(retryOutcomes[0].status, 'loaded');
    assert.equal(secondaryCalls, 2);
    assert.equal(controller.getSnapshot().failedLayers.length, 0);
    assert.ok(controller.getSnapshot().byLayer.transport_secondary.timing !== null);
    assert.ok(committedIds.includes('transport_secondary'));

    // 4. Stale async response resolving after dispose() must never mutate active map or state
    let stateChangesAfterDispose = 0;
    const controller2 = new RegionalLayerLifecycleController<RegionalVectorFeature[]>({
      manifest,
      fetchLayerPayload: async (_url, layerId, signal) => {
        if (layerId === 'buildings_major') {
          signal.addEventListener('abort', () => {
            footprintsSignalAborted = true;
          });
          await new Promise<void>((resolve) => {
            staleResolve = resolve;
          });
          return payloadById.get(layerId)!.payload;
        }
        return payloadById.get(layerId)!.payload;
      },
      convertFeatures: (decoded) => decoded,
      commitLayer: (layerId) => {
        committedIds.push(`c2:${layerId}`);
      },
      onStateChange: () => {
        if (controller2.isDisposed()) {
          stateChangesAfterDispose += 1;
        }
      },
    });

    const pendingTask = controller2.loadLayer('buildings_major');
    controller2.dispose();
    assert.equal(footprintsSignalAborted, true, 'dispose() must abort in-flight fetch AbortSignal');
    staleResolve?.();
    const staleOutcome = await pendingTask;
    assert.equal(staleOutcome.status, 'aborted');
    assert.equal(committedIds.includes('c2:buildings_major'), false);
    assert.equal(stateChangesAfterDispose, 0);
    controller.dispose();
  });

  it('enforces canonical provenance validation by default and disables automatic synthetic fallback in production', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tkt043-provenance-'));
    try {
      // 1. Synthetic SQLite pack is rejected by default without allowSynthetic: true
      const synthPath = path.join(tmpDir, 'synthetic.rvmap.sqlite');
      writeSyntheticRegionalVectorMapPack({ outPath: synthPath, preset: 'twente-pilot', force: true });
      assert.throws(
        () => new RegionalVectorMapSqliteStore(synthPath),
        (err: unknown) =>
          err instanceof RegionalVectorMapPackError &&
          err.code === 'RVMAP_SNAPSHOT_MISMATCH' &&
          /Synthetic regional vector map pack rejected/.test(err.message)
      );
      const synthOk = new RegionalVectorMapSqliteStore(synthPath, { allowSynthetic: true });
      assert.equal(synthOk.getMetadata().snapshotMode, 'synthetic');
      synthOk.close();

      // 2. Canonical pack passes default strict check, and tampering source_sha256 is rejected
      const osmDbPath = path.join(tmpDir, 'overijssel.sqlite');
      const canonPackPath = path.join(tmpDir, 'canonical.rvmap.sqlite');
      createMinimalCanonicalOsmStore(osmDbPath);
      buildRegionalVectorMapFromOsmStore({
        spatialIndexPath: osmDbPath,
        outPath: canonPackPath,
        preset: 'twente-pilot',
      });
      const canonOk = new RegionalVectorMapSqliteStore(canonPackPath);
      assert.equal(canonOk.getMetadata().snapshotId, OVERIJSSEL_SNAPSHOT_ID);
      assert.equal(canonOk.getMetadata().sourceSha256, OVERIJSSEL_PBF_EXPECTED_SHA256);
      canonOk.close();

      // Tamper indexed source_sha256 column in SQLite -> column/JSON provenance disagreement rejected
      const tamperPath = path.join(tmpDir, 'tampered.rvmap.sqlite');
      fs.copyFileSync(canonPackPath, tamperPath);
      const rawDb = new DatabaseSync(tamperPath);
      rawDb.prepare("UPDATE metadata SET value = 'deadbeef' WHERE key = 'source_sha256'").run();
      rawDb.close();
      assert.throws(
        () => new RegionalVectorMapSqliteStore(tamperPath),
        (err: unknown) =>
          err instanceof RegionalVectorMapPackError && err.code === 'RVMAP_INVALID_SCHEMA'
      );

      // Tamper both column + metadata_json with wrong canonical hash -> rejected by canonical default check
      const wrongHashPath = path.join(tmpDir, 'wrong-hash.rvmap.sqlite');
      fs.copyFileSync(canonPackPath, wrongHashPath);
      const rawDb2 = new DatabaseSync(wrongHashPath);
      const metaRow = rawDb2
        .prepare("SELECT value FROM metadata WHERE key = 'metadata_json'")
        .get() as { value: string };
      const parsed = JSON.parse(metaRow.value);
      parsed.sourceSha256 = '0000000000000000000000000000000000000000000000000000000000000000';
      rawDb2
        .prepare("UPDATE metadata SET value = ? WHERE key = 'source_sha256'")
        .run(parsed.sourceSha256);
      rawDb2
        .prepare("UPDATE metadata SET value = ? WHERE key = 'metadata_json'")
        .run(JSON.stringify(parsed));
      rawDb2.close();
      assert.throws(
        () => new RegionalVectorMapSqliteStore(wrongHashPath),
        (err: unknown) =>
          err instanceof RegionalVectorMapPackError && err.code === 'RVMAP_SNAPSHOT_MISMATCH'
      );

      // Custom non-canonical OSM snapshot pack is rejected by default and accepted with allowCustomSnapshot: true
      const customPath = path.join(tmpDir, 'custom.rvmap.sqlite');
      fs.copyFileSync(canonPackPath, customPath);
      const rawDb3 = new DatabaseSync(customPath);
      const customMeta = JSON.parse(
        (rawDb3.prepare("SELECT value FROM metadata WHERE key = 'metadata_json'").get() as { value: string }).value
      );
      customMeta.snapshotMode = 'custom';
      customMeta.snapshotId = 'custom-overijssel-extract';
      rawDb3.prepare("UPDATE metadata SET value = ? WHERE key = 'snapshot_id'").run(customMeta.snapshotId);
      rawDb3.prepare("UPDATE metadata SET value = ? WHERE key = 'metadata_json'").run(JSON.stringify(customMeta));
      rawDb3.close();
      assert.throws(
        () => new RegionalVectorMapSqliteStore(customPath),
        (err: unknown) =>
          err instanceof RegionalVectorMapPackError &&
          err.code === 'RVMAP_SNAPSHOT_MISMATCH' &&
          /Custom non-canonical snapshot/.test(err.message)
      );
      const customOk = new RegionalVectorMapSqliteStore(customPath, { allowCustomSnapshot: true });
      assert.equal(customOk.getMetadata().snapshotMode, 'custom');
      customOk.close();

      // 3. HTTP fallback policy: disabled automatically in production, opt-in / dev-only in development
      const invoke = async (handler: (req: any, res: any) => Promise<void>) => {
        const headers: Record<string, string> = {};
        let status = 200;
        let body: any = null;
        const res = {
          setHeader: (k: string, v: string) => {
            headers[k.toLowerCase()] = String(v);
          },
          status: (s: number) => {
            status = s;
            return res;
          },
          json: (j: any) => {
            body = j;
            return res;
          },
          send: (b: any) => {
            body = b;
            return res;
          },
        };
        await handler({ headers: {}, query: {} }, res);
        return { status, headers, body };
      };

      const prodCtrl = createRegionalVectorMapHttpHandler({
        packPath: null,
        env: { NODE_ENV: 'production' },
      });
      try {
        const res = await invoke(prodCtrl.manifestHandler);
        assert.equal(res.status, 503, 'Production mode must NOT silently fall back to synthetic map');
        assert.equal(res.body.code, 'RVMAP_NOT_FOUND');
      } finally {
        prodCtrl.close();
      }

      const devCtrl = createRegionalVectorMapHttpHandler({
        packPath: null,
        env: { NODE_ENV: 'development' },
      });
      try {
        const res = await invoke(devCtrl.manifestHandler);
        assert.equal(res.status, 200, 'Development mode allows clearly labelled synthetic fallback');
        assert.equal(res.body.sourceKind, 'synthetic_fallback');
        assert.equal(res.headers['x-rvmap-snapshot-mode'], 'synthetic');
      } finally {
        devCtrl.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('partitions buildings_detail into 4,096 m spatial chunks with SQLite integrity, tamper detection, and strict HTTP chunk validation', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tkt043-chunks-'));
    try {
      const packPath = path.join(tmpDir, 'twente-full-synthetic.rvmap.sqlite');
      writeSyntheticRegionalVectorMapPack({
        outPath: packPath,
        preset: 'twente-full',
        force: true,
      });

      const store = new RegionalVectorMapSqliteStore(packPath, { allowSynthetic: true });
      let firstChunk: [number, number] | null = null;
      try {
        const integrity = store.verifyAllLayersIntegrity();
        assert.equal(integrity.valid, true);
        assert.equal(integrity.verifiedLayers, REGIONAL_VECTOR_LAYER_IDS.length);
        assert.ok(integrity.verifiedChunks >= 4, `Expected >= 4 Twente spatial chunks, got ${integrity.verifiedChunks}`);

        const layers = store.listManifestLayers('/api/regional-map');
        const detailMeta = layers.find((l) => l.layerId === 'buildings_detail');
        assert.ok(detailMeta, 'Expected buildings_detail in manifest');
        assert.equal(detailMeta.deliveryMode, 'chunked');
        assert.equal(detailMeta.chunkSizeMeters, RVMAP_DEFAULT_CHUNK_SIZE_METERS);
        assert.equal(detailMeta.url, null);
        assert.equal(detailMeta.chunkUrlTemplate, '/api/regional-map/layers/buildings_detail/chunks/{cx}/{cy}');
        assert.ok(detailMeta.availableChunks && detailMeta.availableChunks.length >= 4);
        firstChunk = [detailMeta.availableChunks[0][0], detailMeta.availableChunks[0][1]];

        const decodedChunk = store.readDecodedLayerChunkFeatures('buildings_detail', firstChunk[0], firstChunk[1]);
        assert.ok(decodedChunk && decodedChunk.length > 0);
        for (const f of decodedChunk) {
          const { cx, cy } = utmToRegionalChunkCoord(f.anchorUtm[0], f.anchorUtm[1]);
          assert.equal(cx, firstChunk[0]);
          assert.equal(cy, firstChunk[1]);
        }
      } finally {
        store.close();
      }

      // HTTP chunk handler security & payload validation
      const controller = createRegionalVectorMapHttpHandler({
        packPath,
        allowSyntheticFallback: false,
        allowSyntheticPack: true,
      });
      const invoke = async (handler: (req: any, res: any) => Promise<void>, req: any) => {
        const headers: Record<string, string> = {};
        let status = 200;
        let body: any = null;
        const res = {
          setHeader: (k: string, v: string) => {
            headers[k.toLowerCase()] = String(v);
          },
          status: (s: number) => {
            status = s;
            return res;
          },
          json: (j: any) => {
            body = j;
            return res;
          },
          send: (b: any) => {
            body = b;
            return res;
          },
        };
        await handler(req, res);
        return { status, headers, body };
      };
      try {
        // Calling monolithic layer endpoint on chunked layer returns 400
        const monoOnChunked = await invoke(controller.layerHandler, {
          params: { layerId: 'buildings_detail' },
          headers: {},
          query: {},
        });
        assert.equal(monoOnChunked.status, 400);
        assert.equal(monoOnChunked.body.code, 'RVMAP_LAYER_IS_CHUNKED');

        // Calling chunk endpoint on monolithic layer returns 400
        const chunkOnMono = await invoke(controller.chunkHandler, {
          params: { layerId: 'buildings_major', cx: '0', cy: '0' },
          headers: {},
          query: {},
        });
        assert.equal(chunkOnMono.status, 400);
        assert.equal(chunkOnMono.body.code, 'RVMAP_LAYER_NOT_CHUNKED');

        // Invalid / path-traversal chunk coordinates rejected with 400
        for (const bad of [
          { cx: '../1', cy: '0' },
          { cx: '1.5', cy: '0' },
          { cx: 'abc', cy: '0' },
          { cx: '0', cy: '99999999' },
        ]) {
          const badRes = await invoke(controller.chunkHandler, {
            params: { layerId: 'buildings_detail', ...bad },
            headers: {},
            query: {},
          });
          assert.equal(badRes.status, 400, `Expected 400 for bad chunk coords ${JSON.stringify(bad)}`);
          assert.equal(badRes.body.code, 'RVMAP_INVALID_CHUNK_COORDS');
        }

        // Valid chunk fetch succeeds (both deflate & raw JSON)
        assert.ok(firstChunk !== null);
        const deflateChunk = await invoke(controller.chunkHandler, {
          params: { layerId: 'buildings_detail', cx: String(firstChunk[0]), cy: String(firstChunk[1]) },
          headers: { 'accept-encoding': 'deflate' },
          query: {},
        });
        assert.equal(deflateChunk.status, 200);
        assert.equal(deflateChunk.headers['content-encoding'], 'deflate');
        assert.equal(deflateChunk.headers['x-rvmap-format'], 'RVMAP1');
        assert.ok(deflateChunk.headers['etag']?.length > 10);

        const jsonChunk = await invoke(controller.chunkHandler, {
          params: { layerId: 'buildings_detail', cx: String(firstChunk[0]), cy: String(firstChunk[1]) },
          headers: {},
          query: {},
        });
        assert.equal(jsonChunk.status, 200);
        const parsedChunk = JSON.parse(jsonChunk.body.toString('utf-8'));
        assert.equal(parsedChunk.layerId, 'buildings_detail');
        assert.ok(parsedChunk.features.length > 0);

        // Nonexistent empty chunk returns 404
        const emptyChunk = await invoke(controller.chunkHandler, {
          params: { layerId: 'buildings_detail', cx: '-999', cy: '-999' },
          headers: {},
          query: {},
        });
        assert.equal(emptyChunk.status, 404);
        assert.equal(emptyChunk.body.code, 'RVMAP_CHUNK_NOT_FOUND');
      } finally {
        controller.close();
      }

      // Tampering a chunk blob in SQLite MUST fail integrity check
      const tamperedPath = path.join(tmpDir, 'tampered-chunk.rvmap.sqlite');
      fs.copyFileSync(packPath, tamperedPath);
      const rawDb = new DatabaseSync(tamperedPath);
      rawDb
        .prepare("UPDATE layer_chunks SET payload = X'DEADBEEF' WHERE layer_id = 'buildings_detail' AND cx = ? AND cy = ?")
        .run(firstChunk![0], firstChunk![1]);
      rawDb.close();

      const tamperedStore = new RegionalVectorMapSqliteStore(tamperedPath, { allowSynthetic: true });
      try {
        const res = tamperedStore.verifyAllLayersIntegrity();
        assert.equal(res.valid, false);
        assert.ok(res.errors.some((e) => e.includes('buildings_detail')));
      } finally {
        tamperedStore.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('streams viewport-scoped spatial chunks with bounded LRU eviction, error recovery, and dispose abort safety', async () => {
    const { metadata, featuresByLayer } = buildSyntheticRegionalVectorMapDataset('twente-pilot');
    const chunkCoords: Array<[number, number]> = [
      [85, 1414],
      [86, 1414],
      [87, 1414],
      [88, 1414],
      [89, 1414],
      [90, 1414],
    ];
    const sampleFeature = featuresByLayer.buildings_detail[0];
    const chunkPayloadByKey = new Map<string, ReturnType<typeof encodeRegionalLayerPayload>['payload']>();
    for (const [cx, cy] of chunkCoords) {
      const key = formatRegionalChunkKey(cx, cy);
      const { payload } = encodeRegionalLayerPayload({
        layerId: 'buildings_detail',
        originEasting: metadata.originEasting,
        originNorthing: metadata.originNorthing,
        features: [
          {
            ...sampleFeature,
            id: `osm:way:chunk_${cx}_${cy}`,
            anchorUtm: [
              cx * RVMAP_DEFAULT_CHUNK_SIZE_METERS + 500,
              cy * RVMAP_DEFAULT_CHUNK_SIZE_METERS + 500,
            ],
          },
        ],
      });
      chunkPayloadByKey.set(key, payload);
    }

    const manifest: RegionalVectorMapManifest = {
      available: true,
      sourceKind: 'sqlite_pack',
      packPath: null,
      fileSizeBytes: 8192,
      metadata,
      layers: REGIONAL_VECTOR_LAYER_IDS.map((layerId) => {
        const spec = REGIONAL_VECTOR_LAYER_SPEC_BY_ID[layerId];
        if (layerId === 'buildings_detail') {
          return {
            layerId,
            label: spec.label,
            tier: spec.tier,
            deliveryMode: 'chunked' as const,
            chunkSizeMeters: RVMAP_DEFAULT_CHUNK_SIZE_METERS,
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

    const residentChunks = new Set<string>();
    const evictedChunks: string[] = [];
    let failKey90 = true;
    let fetch90Calls = 0;

    const controller = new RegionalLayerLifecycleController<RegionalVectorFeature[]>({
      manifest,
      maxLoadedChunksPerLayer: 4,
      fetchLayerPayload: async (url, layerId) => {
        if (layerId === 'buildings_detail') {
          const m = /chunks\/(-?\d+)\/(-?\d+)$/.exec(url);
          assert.ok(m, `Unexpected chunk URL ${url}`);
          const key = formatRegionalChunkKey(Number(m[1]), Number(m[2]));
          if (key === '90:1414') {
            fetch90Calls += 1;
            if (failKey90) throw new Error('Simulated chunk 90:1414 outage');
          }
          return chunkPayloadByKey.get(key)!;
        }
        return encodeRegionalLayerPayload({
          layerId,
          originEasting: metadata.originEasting,
          originNorthing: metadata.originNorthing,
          features: [],
        }).payload;
      },
      convertFeatures: (decoded) => decoded,
      commitLayer: () => {},
      commitLayerChunk: (_layerId, chunkKey) => {
        residentChunks.add(chunkKey);
      },
      evictLayerChunk: (_layerId, chunkKey) => {
        residentChunks.delete(chunkKey);
        evictedChunks.push(chunkKey);
      },
    });

    // 1. Viewport spanning chunks 85..88 loads all 4 chunks (fills budget=4)
    await controller.ensureForViewport(3, {
      minEasting: 85 * RVMAP_DEFAULT_CHUNK_SIZE_METERS + 100,
      maxEasting: 88 * RVMAP_DEFAULT_CHUNK_SIZE_METERS + 200,
      minNorthing: 1414 * RVMAP_DEFAULT_CHUNK_SIZE_METERS + 100,
      maxNorthing: 1414 * RVMAP_DEFAULT_CHUNK_SIZE_METERS + 200,
    });
    assert.deepEqual([...residentChunks].sort(), ['85:1414', '86:1414', '87:1414', '88:1414']);
    assert.equal(evictedChunks.length, 0);

    // 2. Panning east to chunks 89..90 evicts oldest chunk to stay within budget=4,
    //    and records failure for 90:1414 without retry-storming on repeated passive viewport updates
    const eastViewport = {
      minEasting: 89 * RVMAP_DEFAULT_CHUNK_SIZE_METERS + 100,
      maxEasting: 90 * RVMAP_DEFAULT_CHUNK_SIZE_METERS + 200,
      minNorthing: 1414 * RVMAP_DEFAULT_CHUNK_SIZE_METERS + 100,
      maxNorthing: 1414 * RVMAP_DEFAULT_CHUNK_SIZE_METERS + 200,
    };
    await controller.ensureForViewport(3, eastViewport);
    assert.equal(residentChunks.size, 4, 'Resident chunk count must remain bounded at maxLoadedChunksPerLayer=4');
    assert.ok(residentChunks.has('89:1414'));
    assert.equal(evictedChunks.length, 1);
    assert.equal(fetch90Calls, 1);
    assert.equal(controller.getSnapshot().failedLayers.length, 1);

    // Passive repeat MUST NOT retry-storm failed chunk 90:1414
    await controller.ensureForViewport(3, eastViewport);
    assert.equal(fetch90Calls, 1, 'Passive viewport update must not retry-storm failed chunks');

    // Explicit retry recovers 90:1414 and evicts one more old chunk to maintain budget=4
    failKey90 = false;
    await controller.retryFailedLayers();
    assert.equal(fetch90Calls, 2);
    assert.ok(residentChunks.has('90:1414'));
    assert.equal(residentChunks.size, 4);
    assert.equal(evictedChunks.length, 2);
    assert.equal(controller.getSnapshot().failedLayers.length, 0);
    assert.equal(controller.getSnapshot().loadedChunkCount, 4);
    assert.equal(controller.getSnapshot().evictedChunkCount, 2);
    controller.dispose();
  });

  it('defaults synthetic operational overlays OFF and memoizes OpenLayers styles with zoom-aware building strokes', () => {
    assert.deepEqual(DEFAULT_OVERLAY_VISIBILITY, {
      showUnits: false,
      showRoutes: false,
      showZones: false,
      showIntel: false,
    });

    const settlement = new Feature({
      geometry: new Point([349_000, 5_792_000]),
      kind: 'town',
      name: 'Hengelo',
    });
    const s1 = styleSettlementFeature(settlement, 20);
    const s2 = styleSettlementFeature(settlement, 20);
    assert.ok(s1 !== undefined);
    assert.equal(s1, s2, 'Settlement style must be memoized across frames');

    const building = new Feature({
      geometry: new Polygon([
        [
          [349_000, 5_792_000],
          [349_020, 5_792_000],
          [349_020, 5_792_015],
          [349_000, 5_792_015],
          [349_000, 5_792_000],
        ],
      ]),
      kind: 'building_residential',
    });
    const bDistrict1 = styleBuildingFootprintFeature(building, 8);
    const bDistrict2 = styleBuildingFootprintFeature(building, 8);
    assert.ok(bDistrict1 !== undefined && !Array.isArray(bDistrict1));
    assert.equal(bDistrict1, bDistrict2, 'Building style must be memoized');
    assert.equal(
      bDistrict1.getStroke(),
      null,
      'Building footprint style above 4.5 m/px should be fill-only to avoid Canvas2D stroke overhead'
    );

    const bLocal = styleBuildingFootprintFeature(building, 3);
    assert.ok(bLocal !== undefined && !Array.isArray(bLocal));
    assert.ok(bLocal.getStroke() !== null, 'Building footprint style at <= 4.5 m/px should include crisp outline stroke');

    const unit = new Feature({
      geometry: new Point([349_000, 5_792_000]),
      role: 'convoy',
      callsign: 'CONVOY-A',
      headingRad: 0.42,
    });
    const u1 = styleMovingUnitFeature(unit);
    const u2 = styleMovingUnitFeature(unit);
    assert.equal(u1, u2, 'Moving unit style must be memoized by quantized heading bucket');
  });

  it('decodes RVMAP1 payloads directly into flat OpenLayers geometries with exact coordinate parity and lean compact properties', () => {
    const originE = 340_000;
    const originN = 5_790_000;
    const fixtures: RegionalVectorFeature[] = [
      {
        id: 'osm:node:101',
        osmType: 'node',
        osmId: 101,
        layerId: 'settlements_major',
        kind: 'place_town',
        geomType: 'Point',
        coords: [345_123.5, 5_792_456.25],
        anchorUtm: [345_123.5, 5_792_456.25],
        name: 'Hengelo',
        rank: 90,
      },
      {
        id: 'osm:way:202',
        osmType: 'way',
        osmId: 202,
        layerId: 'transport_primary',
        kind: 'motorway',
        geomType: 'LineString',
        coords: [
          [344_000, 5_791_000],
          [345_000, 5_791_500],
          [346_200, 5_792_100],
        ],
        anchorUtm: [345_000, 5_791_500],
        ref: 'A1',
        lengthMeters: 2450,
        rank: 100,
      },
      {
        id: 'osm:way:303',
        osmType: 'way',
        osmId: 303,
        layerId: 'buildings_detail',
        kind: 'building_residential',
        geomType: 'Polygon',
        coords: [
          [
            [345_000, 5_792_000],
            [345_030, 5_792_000],
            [345_030, 5_792_030],
            [345_000, 5_792_030],
            [345_000, 5_792_000],
          ],
          [
            [345_008, 5_792_008],
            [345_008, 5_792_020],
            [345_020, 5_792_020],
            [345_020, 5_792_008],
            [345_008, 5_792_008],
          ],
        ],
        anchorUtm: [345_015, 5_792_015],
        areaSqMeters: 756,
        rank: 10,
      },
      {
        id: 'osm:relation:404:outer:0',
        osmType: 'relation',
        osmId: 404,
        layerId: 'buildings_detail',
        kind: 'building_industrial',
        geomType: 'MultiPolygon',
        coords: [
          [
            [
              [345_100, 5_792_000],
              [345_120, 5_792_000],
              [345_120, 5_792_015],
              [345_100, 5_792_015],
              [345_100, 5_792_000],
            ],
          ],
          [
            [
              [345_140, 5_792_000],
              [345_155, 5_792_000],
              [345_155, 5_792_010],
              [345_140, 5_792_010],
              [345_140, 5_792_000],
            ],
          ],
        ],
        anchorUtm: [345_125, 5_792_007],
        areaSqMeters: 450,
        rank: 20,
      },
    ];

    const encoded = encodeRegionalLayerPayload({
      layerId: 'buildings_detail',
      originEasting: originE,
      originNorthing: originN,
      features: fixtures,
    });

    const referenceOl = decodeRegionalLayerPayload(encoded.payload).map(regionalFeatureToOlFeature);
    const compactResult = decodeEncodedPayloadToOlFeatures(encoded.payload, { compact: true });

    assert.equal(compactResult.featureCount, fixtures.length);
    assert.equal(compactResult.vertexCount, encoded.vertexCount);
    assert.equal(compactResult.features.length, referenceOl.length);

    for (let i = 0; i < fixtures.length; i++) {
      const refFeat = referenceOl[i];
      const cmpFeat = compactResult.features[i];
      assert.equal(cmpFeat.getId(), refFeat.getId());
      assert.equal(cmpFeat.get('kind'), refFeat.get('kind'));
      assert.equal(cmpFeat.getGeometry()?.getType(), refFeat.getGeometry()?.getType());
      assert.deepEqual(
        (cmpFeat.getGeometry() as any).getCoordinates(),
        (refFeat.getGeometry() as any).getCoordinates(),
        `Flat-decoded coordinates must match nested decode for ${fixtures[i].id}`
      );
    }

    // Compact building omits redundant/null keys while preserving click-derivable OSM identity
    const compactBuilding = compactResult.features[2];
    assert.equal(compactBuilding.get('featureDomain'), undefined);
    assert.equal(compactBuilding.get('anchorUtm'), undefined);
    assert.equal(compactBuilding.get('tags'), undefined);
    assert.equal(compactBuilding.get('areaSqMeters'), 756);
    assert.deepEqual(parseOsmIdentityFromFeatureId(String(compactBuilding.getId())), {
      osmType: 'way',
      osmId: 303,
    });
    assert.deepEqual(parseOsmIdentityFromFeatureId('osm:relation:404:outer:0'), {
      osmType: 'relation',
      osmId: 404,
    });
  });

  it('enforces adaptive feature-count and estimated-byte budgets while strictly protecting visible viewport chunks', async () => {
    const { metadata } = buildSyntheticRegionalVectorMapDataset('twente-pilot');
    const chunkCoords: Array<[number, number]> = [
      [85, 1414],
      [86, 1414],
      [87, 1414],
      [88, 1414],
    ];
    const featuresPerChunk = 200;
    const chunkPayloads = new Map<string, ReturnType<typeof encodeRegionalLayerPayload>['payload']>();

    for (const [cx, cy] of chunkCoords) {
      const key = formatRegionalChunkKey(cx, cy);
      const baseE = cx * RVMAP_DEFAULT_CHUNK_SIZE_METERS + 200;
      const baseN = cy * RVMAP_DEFAULT_CHUNK_SIZE_METERS + 200;
      const feats: RegionalVectorFeature[] = [];
      for (let i = 0; i < featuresPerChunk; i++) {
        const ox = baseE + (i % 20) * 15;
        const oy = baseN + Math.floor(i / 20) * 15;
        feats.push({
          id: `osm:way:${cx * 10000 + i}`,
          osmType: 'way',
          osmId: cx * 10000 + i,
          layerId: 'buildings_detail',
          kind: 'building_residential',
          geomType: 'Polygon',
          coords: [
            [
              [ox, oy],
              [ox + 10, oy],
              [ox + 10, oy + 10],
              [ox, oy + 10],
              [ox, oy],
            ],
          ],
          anchorUtm: [ox + 5, oy + 5],
          areaSqMeters: 100,
          rank: 10,
        });
      }
      chunkPayloads.set(
        key,
        encodeRegionalLayerPayload({
          layerId: 'buildings_detail',
          originEasting: metadata.originEasting,
          originNorthing: metadata.originNorthing,
          features: feats,
          chunk: { cx, cy, chunkSizeMeters: RVMAP_DEFAULT_CHUNK_SIZE_METERS },
        }).payload
      );
    }

    const manifest: RegionalVectorMapManifest = {
      available: true,
      sourceKind: 'sqlite_pack',
      packPath: null,
      fileSizeBytes: 8192,
      metadata,
      layers: REGIONAL_VECTOR_LAYER_IDS.map((layerId) => {
        const spec = REGIONAL_VECTOR_LAYER_SPEC_BY_ID[layerId];
        if (layerId === 'buildings_detail') {
          return {
            layerId,
            label: spec.label,
            tier: spec.tier,
            deliveryMode: 'chunked' as const,
            chunkSizeMeters: RVMAP_DEFAULT_CHUNK_SIZE_METERS,
            chunkCount: chunkCoords.length,
            minResolutionMetersPerPx: spec.minResolutionMetersPerPx,
            maxResolutionMetersPerPx: spec.maxResolutionMetersPerPx,
            featureCount: chunkCoords.length * featuresPerChunk,
            vertexCount: chunkCoords.length * featuresPerChunk * 5,
            rawBytes: 8192,
            compressedBytes: 2048,
            sha256: '0'.repeat(64),
            url: null,
            chunkUrlTemplate: '/api/regional-map/layers/buildings_detail/chunks/{cx}/{cy}',
            availableChunks: chunkCoords.map(([cx, cy]) => [cx, cy, featuresPerChunk, 512] as const),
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

    const resident = new Set<string>();
    const evicted: string[] = [];
    // Chunk count cap is generous (10), but feature cap (350) & byte cap are tight (< 2 dense chunks)
    const oneChunkEstBytes = estimateRegionalChunkMemoryBytes(featuresPerChunk, featuresPerChunk * 5);
    const controller = new RegionalLayerLifecycleController<RegionalVectorFeature[]>({
      manifest,
      maxLoadedChunksPerLayer: 10,
      maxLoadedFeaturesPerLayer: 350,
      maxEstimatedBytesPerLayer: Math.round(oneChunkEstBytes * 1.8),
      inactiveChunkReleaseGraceMs: null,
      fetchLayerPayload: async (url, layerId) => {
        if (layerId === 'buildings_detail') {
          const m = /chunks\/(-?\d+)\/(-?\d+)$/.exec(url)!;
          return chunkPayloads.get(formatRegionalChunkKey(Number(m[1]), Number(m[2])))!;
        }
        return encodeRegionalLayerPayload({
          layerId,
          originEasting: metadata.originEasting,
          originNorthing: metadata.originNorthing,
          features: [],
        }).payload;
      },
      convertFeatures: (decoded) => decoded,
      commitLayer: () => {},
      commitLayerChunk: (_id, key) => {
        resident.add(key);
      },
      evictLayerChunk: (_id, key) => {
        resident.delete(key);
        evicted.push(key);
      },
    });

    // 1. Viewport showing 3 dense chunks (600 features > 350 cap): ALL 3 visible chunks MUST be protected!
    await controller.ensureForViewport(3, {
      minEasting: 85 * RVMAP_DEFAULT_CHUNK_SIZE_METERS + 100,
      maxEasting: 87 * RVMAP_DEFAULT_CHUNK_SIZE_METERS + 200,
      minNorthing: 1414 * RVMAP_DEFAULT_CHUNK_SIZE_METERS + 100,
      maxNorthing: 1414 * RVMAP_DEFAULT_CHUNK_SIZE_METERS + 200,
    });
    assert.deepEqual([...resident].sort(), ['85:1414', '86:1414', '87:1414']);
    assert.equal(evicted.length, 0, 'Visible viewport chunks must never be evicted even above soft budget');

    // 2. Panning to single chunk 88:1414 allows adaptive feature/byte budget to evict ALL 3 non-visible dense chunks!
    await controller.ensureForViewport(3, {
      minEasting: 88 * RVMAP_DEFAULT_CHUNK_SIZE_METERS + 100,
      maxEasting: 88 * RVMAP_DEFAULT_CHUNK_SIZE_METERS + 200,
      minNorthing: 1414 * RVMAP_DEFAULT_CHUNK_SIZE_METERS + 100,
      maxNorthing: 1414 * RVMAP_DEFAULT_CHUNK_SIZE_METERS + 200,
    });
    assert.deepEqual([...resident], ['88:1414']);
    assert.equal(evicted.length, 3, 'All 3 out-of-viewport dense chunks must be evicted to satisfy feature/byte budget');
    assert.ok(controller.getSnapshot().activeEstimatedBytes <= oneChunkEstBytes * 1.1);
    controller.dispose();
  });

  it('releases inactive building chunks after zoom-out grace period and cancels release on rapid zoom reversal', async () => {
    const { metadata } = buildSyntheticRegionalVectorMapDataset('twente-pilot');
    const chunkKey = formatRegionalChunkKey(85, 1414);
    const payload = encodeRegionalLayerPayload({
      layerId: 'buildings_detail',
      originEasting: metadata.originEasting,
      originNorthing: metadata.originNorthing,
      features: [
        {
          id: 'osm:way:7701',
          osmType: 'way',
          osmId: 7701,
          layerId: 'buildings_detail',
          kind: 'building_residential',
          geomType: 'Polygon',
          coords: [
            [
              [85 * RVMAP_DEFAULT_CHUNK_SIZE_METERS + 50, 1414 * RVMAP_DEFAULT_CHUNK_SIZE_METERS + 50],
              [85 * RVMAP_DEFAULT_CHUNK_SIZE_METERS + 65, 1414 * RVMAP_DEFAULT_CHUNK_SIZE_METERS + 50],
              [85 * RVMAP_DEFAULT_CHUNK_SIZE_METERS + 65, 1414 * RVMAP_DEFAULT_CHUNK_SIZE_METERS + 65],
              [85 * RVMAP_DEFAULT_CHUNK_SIZE_METERS + 50, 1414 * RVMAP_DEFAULT_CHUNK_SIZE_METERS + 65],
              [85 * RVMAP_DEFAULT_CHUNK_SIZE_METERS + 50, 1414 * RVMAP_DEFAULT_CHUNK_SIZE_METERS + 50],
            ],
          ],
          anchorUtm: [85 * RVMAP_DEFAULT_CHUNK_SIZE_METERS + 57, 1414 * RVMAP_DEFAULT_CHUNK_SIZE_METERS + 57],
          areaSqMeters: 225,
          rank: 10,
        },
      ],
      chunk: { cx: 85, cy: 1414, chunkSizeMeters: RVMAP_DEFAULT_CHUNK_SIZE_METERS },
    }).payload;

    const manifest: RegionalVectorMapManifest = {
      available: true,
      sourceKind: 'sqlite_pack',
      packPath: null,
      fileSizeBytes: 2048,
      metadata,
      layers: REGIONAL_VECTOR_LAYER_IDS.map((layerId) => {
        const spec = REGIONAL_VECTOR_LAYER_SPEC_BY_ID[layerId];
        if (layerId === 'buildings_detail') {
          return {
            layerId,
            label: spec.label,
            tier: spec.tier,
            deliveryMode: 'chunked' as const,
            chunkSizeMeters: RVMAP_DEFAULT_CHUNK_SIZE_METERS,
            chunkCount: 1,
            minResolutionMetersPerPx: spec.minResolutionMetersPerPx,
            maxResolutionMetersPerPx: spec.maxResolutionMetersPerPx,
            featureCount: 1,
            vertexCount: 5,
            rawBytes: 256,
            compressedBytes: 128,
            sha256: '0'.repeat(64),
            url: null,
            chunkUrlTemplate: '/api/regional-map/layers/buildings_detail/chunks/{cx}/{cy}',
            availableChunks: [[85, 1414, 1, 128] as const],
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

    let fetchCount = 0;
    let clearLayerCalls = 0;
    const resident = new Set<string>();
    const controller = new RegionalLayerLifecycleController<RegionalVectorFeature[]>({
      manifest,
      inactiveChunkReleaseGraceMs: 120,
      fetchLayerPayload: async (_url, layerId) => {
        if (layerId === 'buildings_detail') {
          fetchCount += 1;
          return payload;
        }
        return encodeRegionalLayerPayload({
          layerId,
          originEasting: metadata.originEasting,
          originNorthing: metadata.originNorthing,
          features: [],
        }).payload;
      },
      convertFeatures: (decoded) => decoded,
      commitLayer: () => {},
      commitLayerChunk: (_id, key) => {
        resident.add(key);
      },
      clearLayerChunks: () => {
        clearLayerCalls += 1;
        resident.clear();
      },
    });

    const localBox = {
      minEasting: 85 * RVMAP_DEFAULT_CHUNK_SIZE_METERS + 10,
      maxEasting: 85 * RVMAP_DEFAULT_CHUNK_SIZE_METERS + 200,
      minNorthing: 1414 * RVMAP_DEFAULT_CHUNK_SIZE_METERS + 10,
      maxNorthing: 1414 * RVMAP_DEFAULT_CHUNK_SIZE_METERS + 200,
    };

    // 1. Load at 3 m/px
    await controller.ensureForViewport(3, localBox);
    assert.deepEqual([...resident], [chunkKey]);
    assert.equal(fetchCount, 1);

    // 2. Zoom out to 24 m/px, then rapidly zoom back in after 40 ms (before 120 ms grace expires)
    await controller.ensureForViewport(24, localBox);
    assert.equal(controller.getSnapshot().byLayer.buildings_detail.chunkStats?.inactiveReleasePending, true);
    await new Promise((r) => setTimeout(r, 40));
    await controller.ensureForViewport(3, localBox);
    await new Promise((r) => setTimeout(r, 140));
    assert.equal(clearLayerCalls, 0, 'Rapid zoom reversal before grace expiry must cancel release');
    assert.equal(fetchCount, 1, 'Cancelled release must avoid unnecessary chunk reload');
    assert.deepEqual([...resident], [chunkKey]);

    // 3. Zoom out to 24 m/px and wait past 120 ms grace period -> must release via clearLayerChunks
    await controller.ensureForViewport(24, localBox);
    await new Promise((r) => setTimeout(r, 180));
    assert.equal(clearLayerCalls, 1, 'Inactive chunked layer must release via clearLayerChunks after grace period');
    assert.equal(resident.size, 0);
    assert.equal(controller.getSnapshot().loadedChunkCount, 0);
    assert.equal(controller.getSnapshot().inactiveReleaseCount, 1);

    // 4. Revisit local zoom -> reloads cleanly and records reloadedChunkCount
    await controller.ensureForViewport(3, localBox);
    assert.equal(fetchCount, 2);
    assert.deepEqual([...resident], [chunkKey]);
    assert.equal(controller.getSnapshot().reloadedChunkCount, 1);
    controller.dispose();
  });

  it('caps concurrent chunk loads, aborts out-of-viewport inflight requests, and drops late stale responses without evicting active chunks', async () => {
    const { metadata } = buildSyntheticRegionalVectorMapDataset('twente-pilot');
    const chunkCoords: Array<[number, number]> = [
      [85, 1414],
      [86, 1414],
      [87, 1414],
      [88, 1414],
      [89, 1414],
      [90, 1414],
    ];
    const emptyChunkPayload = (cx: number, cy: number) =>
      encodeRegionalLayerPayload({
        layerId: 'buildings_detail',
        originEasting: metadata.originEasting,
        originNorthing: metadata.originNorthing,
        features: [
          {
            id: `osm:way:${cx * 100 + cy}`,
            osmType: 'way',
            osmId: cx * 100 + cy,
            layerId: 'buildings_detail',
            kind: 'building_residential',
            geomType: 'Polygon',
            coords: [
              [
                [cx * RVMAP_DEFAULT_CHUNK_SIZE_METERS + 50, cy * RVMAP_DEFAULT_CHUNK_SIZE_METERS + 50],
                [cx * RVMAP_DEFAULT_CHUNK_SIZE_METERS + 60, cy * RVMAP_DEFAULT_CHUNK_SIZE_METERS + 50],
                [cx * RVMAP_DEFAULT_CHUNK_SIZE_METERS + 60, cy * RVMAP_DEFAULT_CHUNK_SIZE_METERS + 60],
                [cx * RVMAP_DEFAULT_CHUNK_SIZE_METERS + 50, cy * RVMAP_DEFAULT_CHUNK_SIZE_METERS + 60],
                [cx * RVMAP_DEFAULT_CHUNK_SIZE_METERS + 50, cy * RVMAP_DEFAULT_CHUNK_SIZE_METERS + 50],
              ],
            ],
            anchorUtm: [cx * RVMAP_DEFAULT_CHUNK_SIZE_METERS + 55, cy * RVMAP_DEFAULT_CHUNK_SIZE_METERS + 55],
            areaSqMeters: 100,
            rank: 10,
          },
        ],
        chunk: { cx, cy, chunkSizeMeters: RVMAP_DEFAULT_CHUNK_SIZE_METERS },
      }).payload;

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
            chunkSizeMeters: RVMAP_DEFAULT_CHUNK_SIZE_METERS,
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

    let activeFetches = 0;
    let maxObservedConcurrency = 0;
    const abortedSignals: string[] = [];
    let releaseLateStaleChunk!: () => void;
    const committedKeys: string[] = [];
    const resident = new Set<string>();

    const controller = new RegionalLayerLifecycleController<RegionalVectorFeature[]>({
      manifest,
      maxLoadedChunksPerLayer: 2,
      maxConcurrentChunkLoads: 2,
      cancelStaleChunkRequests: true,
      fetchLayerPayload: async (url, layerId, signal) => {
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
        const key = formatRegionalChunkKey(cx, cy);

        activeFetches += 1;
        maxObservedConcurrency = Math.max(maxObservedConcurrency, activeFetches);
        signal.addEventListener('abort', () => {
          abortedSignals.push(key);
        });

        try {
          if (key === '85:1414') {
            // Simulate a late response that resolves EVEN IF abort fired, verifying post-fetch staleness guard
            await new Promise<void>((resolve) => {
              releaseLateStaleChunk = resolve;
            });
            return emptyChunkPayload(cx, cy);
          }
          await new Promise((r) => setTimeout(r, 15));
          return emptyChunkPayload(cx, cy);
        } finally {
          activeFetches -= 1;
        }
      },
      convertFeatures: (decoded) => decoded,
      commitLayer: () => {},
      commitLayerChunk: (_id, key) => {
        committedKeys.push(key);
        resident.add(key);
      },
      evictLayerChunk: (_id, key) => {
        resident.delete(key);
      },
    });

    // 1. Request chunks 85..88 concurrently -> max concurrency must stay <= 2
    const p1 = controller.ensureForViewport(3, {
      minEasting: 85 * RVMAP_DEFAULT_CHUNK_SIZE_METERS + 100,
      maxEasting: 88 * RVMAP_DEFAULT_CHUNK_SIZE_METERS + 200,
      minNorthing: 1414 * RVMAP_DEFAULT_CHUNK_SIZE_METERS + 100,
      maxNorthing: 1414 * RVMAP_DEFAULT_CHUNK_SIZE_METERS + 200,
    });
    await new Promise((r) => setTimeout(r, 5));

    // 2. Immediately pan far east to chunks 89..90 while 85:1414 is still pending!
    const p2 = controller.ensureForViewport(3, {
      minEasting: 89 * RVMAP_DEFAULT_CHUNK_SIZE_METERS + 100,
      maxEasting: 90 * RVMAP_DEFAULT_CHUNK_SIZE_METERS + 200,
      minNorthing: 1414 * RVMAP_DEFAULT_CHUNK_SIZE_METERS + 100,
      maxNorthing: 1414 * RVMAP_DEFAULT_CHUNK_SIZE_METERS + 200,
    });

    await p2;
    assert.deepEqual([...resident].sort(), ['89:1414', '90:1414']);

    // 3. Now let late stale chunk 85:1414 resolve AFTER viewport moved to 89..90
    if (releaseLateStaleChunk) releaseLateStaleChunk();
    await p1;

    assert.ok(maxObservedConcurrency <= 2, `Expected max concurrency <= 2, got ${maxObservedConcurrency}`);
    assert.equal(
      committedKeys.includes('85:1414'),
      false,
      'Late stale chunk 85:1414 must NEVER commit obsolete geometry after viewport moved away'
    );
    assert.deepEqual(
      [...resident].sort(),
      ['89:1414', '90:1414'],
      'Late stale completion must NEVER evict currently visible chunks 89:1414 or 90:1414'
    );
    assert.ok(
      controller.getSnapshot().staleChunksAbortedCount > 0,
      'Controller must account for aborted/skipped stale chunks'
    );
    controller.dispose();
  });

  it('keeps index.html strictly free of external font/CDN URLs and parses benchmark memory policy flags', () => {
    const htmlPath = path.resolve(process.cwd(), 'index.html');
    const html = fs.readFileSync(htmlPath, 'utf-8');
    assert.equal(/fonts\.googleapis\.com|fonts\.gstatic\.com/i.test(html), false, 'index.html must not load external Google Fonts');
    assert.equal(/<link[^>]+href=["']https?:\/\//i.test(html), false, 'index.html must not contain external <link href="http(s)://..."> requests');
    assert.equal(/<script[^>]+src=["']https?:\/\//i.test(html), false, 'index.html must not contain external <script src="http(s)://..."> requests');

    const cmpCli = parseRegionalVectorMapBenchmarkCli(
      ['--pack=data/osm/regional-vector-map/twente-full-v12.rvmap.sqlite', '--compare-baseline', '--chunk-grace-ms=4000'],
      {},
      '/workspace'
    );
    assert.equal(cmpCli.compareBaseline, true);
    assert.equal(cmpCli.memoryPolicy, 'optimized');
    assert.equal(cmpCli.chunkGraceMsOverride, 4000);

    const baseCli = parseRegionalVectorMapBenchmarkCli(
      ['--synthetic', '--memory-policy=baseline'],
      {},
      '/workspace'
    );
    assert.equal(baseCli.memoryPolicy, 'baseline');
    assert.equal(baseCli.compareBaseline, false);
  });
});

describe('TKT-048 Regional Building Correctness', () => {
  function createUtmFixtureStore(dbPath: string) {
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE nodes (id INTEGER PRIMARY KEY, lon REAL NOT NULL, lat REAL NOT NULL, tags_json TEXT);
      CREATE VIRTUAL TABLE tagged_node_rtree USING rtree(id, min_lon, max_lon, min_lat, max_lat);
      CREATE TABLE ways (id INTEGER PRIMARY KEY, refs_json TEXT NOT NULL, tags_json TEXT);
      CREATE VIRTUAL TABLE way_rtree USING rtree(id, min_lon, max_lon, min_lat, max_lat);
      CREATE TABLE relations (id INTEGER PRIMARY KEY, members_json TEXT NOT NULL, tags_json TEXT);
      CREATE VIRTUAL TABLE relation_rtree USING rtree(id, min_lon, max_lon, min_lat, max_lat);
    `);

    const insMeta = db.prepare('INSERT INTO metadata (key, value) VALUES (?, ?)');
    for (const [k, v] of [
      ['schema_version', OVERIJSSEL_INDEX_SCHEMA_VERSION],
      ['snapshot_id', OVERIJSSEL_SNAPSHOT_ID],
      ['snapshot_mode', 'canonical'],
      ['source_file', 'overijssel-261114.osm.pbf'],
      ['source_sha256', OVERIJSSEL_PBF_EXPECTED_SHA256],
      ['osm_timestamp_iso', OVERIJSSEL_OSM_TIMESTAMP_ISO],
      ['attribution', OVERIJSSEL_ATTRIBUTION],
      ['node_count', '0'],
      ['tagged_node_count', '0'],
      ['way_count', '0'],
      ['relation_count', '0'],
      ['bbox_min_lon', '6.65'],
      ['bbox_max_lon', '7.05'],
      ['bbox_min_lat', '52.15'],
      ['bbox_max_lat', '52.38'],
    ] as const) {
      insMeta.run(k, v);
    }

    const insNode = db.prepare('INSERT INTO nodes (id, lon, lat, tags_json) VALUES (?, ?, ?, ?)');
    const insWay = db.prepare('INSERT INTO ways (id, refs_json, tags_json) VALUES (?, ?, ?)');
    const insWayRt = db.prepare(
      'INSERT INTO way_rtree (id, min_lon, max_lon, min_lat, max_lat) VALUES (?, ?, ?, ?, ?)'
    );
    const insRel = db.prepare('INSERT INTO relations (id, members_json, tags_json) VALUES (?, ?, ?)');
    const insRelRt = db.prepare(
      'INSERT INTO relation_rtree (id, min_lon, max_lon, min_lat, max_lat) VALUES (?, ?, ?, ?, ?)'
    );

    let nextNodeId = 10_000;
    const nodeByCoordKey = new Map<string, number>();

    const getOrCreateNode = (e: number, n: number): { id: number; lon: number; lat: number } => {
      const key = `${e.toFixed(3)},${n.toFixed(3)}`;
      const [lon, lat] = utm32NToGeo(e, n);
      let id = nodeByCoordKey.get(key);
      if (id === undefined) {
        id = nextNodeId++;
        nodeByCoordKey.set(key, id);
        insNode.run(id, lon, lat, null);
      }
      return { id, lon, lat };
    };

    const addWayUtm = (
      wayId: number,
      pts: [number, number][],
      tags: Record<string, string> = {}
    ) => {
      const refs: number[] = [];
      let minLon = Infinity;
      let maxLon = -Infinity;
      let minLat = Infinity;
      let maxLat = -Infinity;
      for (const [e, n] of pts) {
        const node = getOrCreateNode(e, n);
        refs.push(node.id);
        if (node.lon < minLon) minLon = node.lon;
        if (node.lon > maxLon) maxLon = node.lon;
        if (node.lat < minLat) minLat = node.lat;
        if (node.lat > maxLat) maxLat = node.lat;
      }
      insWay.run(wayId, JSON.stringify(refs), JSON.stringify(tags));
      insWayRt.run(wayId, minLon, maxLon, minLat, maxLat);
      return { minLon, maxLon, minLat, maxLat };
    };

    const addRelation = (
      relId: number,
      members: Array<{ type: 'way' | 'node' | 'relation'; ref: number; role: string }>,
      tags: Record<string, string>,
      utmBbox: [number, number, number, number]
    ) => {
      const [minLon, minLat] = utm32NToGeo(utmBbox[0], utmBbox[1]);
      const [maxLon, maxLat] = utm32NToGeo(utmBbox[2], utmBbox[3]);
      insRel.run(relId, JSON.stringify(members), JSON.stringify(tags));
      insRelRt.run(relId, minLon, maxLon, minLat, maxLat);
    };

    const finalize = () => {
      const nc = (db.prepare('SELECT COUNT(*) AS c FROM nodes').get() as { c: number }).c;
      const wc = (db.prepare('SELECT COUNT(*) AS c FROM ways').get() as { c: number }).c;
      const rc = (db.prepare('SELECT COUNT(*) AS c FROM relations').get() as { c: number }).c;
      const upd = db.prepare('UPDATE metadata SET value = ? WHERE key = ?');
      upd.run(String(nc), 'node_count');
      upd.run(String(wc), 'way_count');
      upd.run(String(rc), 'relation_count');
      db.close();
    };

    return { addWayUtm, addRelation, finalize };
  }

  const rectRing = (e0: number, n0: number, w: number, h: number): [number, number][] => [
    [e0, n0],
    [e0 + w, n0],
    [e0 + w, n0 + h],
    [e0, n0 + h],
    [e0, n0],
  ];

  it('handles F-01 building multipolygons: deduplication, outer-only inheritance, disconnected outers, reversed node-ID stitching, incomplete reporting, and non-suppression of unrelated features', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tkt048-f01-'));
    try {
      const osmPath = path.join(tmpDir, 'osm.sqlite');
      const packPath = path.join(tmpDir, 'pack.rvmap.sqlite');
      const fx = createUtmFixtureStore(osmPath);

      const baseE = 349_200;
      const baseN = 5_792_200;

      // 1. Dual-tagged multipolygon building (outer way + relation both tagged building=office)
      fx.addWayUtm(101, rectRing(baseE, baseN, 40, 30), { building: 'office', name: 'Office Outer' });
      fx.addWayUtm(102, rectRing(baseE + 12, baseN + 8, 16, 14), {});
      fx.addRelation(
        9001,
        [
          { type: 'way', ref: 101, role: 'outer' },
          { type: 'way', ref: 102, role: 'inner' },
        ],
        { type: 'multipolygon', building: 'office', name: 'Dual Tagged HQ' },
        [baseE - 5, baseN - 5, baseE + 45, baseN + 35]
      );

      // 2. Outer-only-tagged building multipolygon (relation only has type=multipolygon; outer carries building=commercial)
      fx.addWayUtm(103, rectRing(baseE + 80, baseN, 36, 28), { building: 'commercial', name: 'Legacy Courtyard Shop' });
      fx.addWayUtm(104, rectRing(baseE + 90, baseN + 8, 12, 10), {});
      fx.addRelation(
        9002,
        [
          { type: 'way', ref: 103, role: 'outer' },
          { type: 'way', ref: 104, role: 'inner' },
        ],
        { type: 'multipolygon' },
        [baseE + 75, baseN - 5, baseE + 120, baseN + 35]
      );

      // 3. Disconnected outer components + fragmented reversed outer way stitched by OSM node IDs + holes matched strictly to enclosing outer
      // Outer A (at x+160): split across 3 open ways, middle way REVERSED!
      fx.addWayUtm(105, [
        [baseE + 160, baseN],
        [baseE + 200, baseN],
      ]);
      fx.addWayUtm(106, [
        // Reversed segment: (200, 30) -> (200, 0) instead of (200, 0) -> (200, 30)
        [baseE + 200, baseN + 30],
        [baseE + 200, baseN],
      ]);
      fx.addWayUtm(107, [
        [baseE + 200, baseN + 30],
        [baseE + 160, baseN + 30],
        [baseE + 160, baseN],
      ]);
      // Hole inside Outer A
      fx.addWayUtm(108, rectRing(baseE + 170, baseN + 8, 14, 12));
      // Outer B (disconnected at x+230) with its own hole
      fx.addWayUtm(109, rectRing(baseE + 230, baseN, 30, 30));
      fx.addWayUtm(110, rectRing(baseE + 238, baseN + 8, 10, 10));
      fx.addRelation(
        9003,
        [
          { type: 'way', ref: 105, role: 'outer' },
          { type: 'way', ref: 106, role: 'outer' },
          { type: 'way', ref: 107, role: 'outer' },
          { type: 'way', ref: 108, role: 'inner' },
          { type: 'way', ref: 109, role: 'outer' },
          { type: 'way', ref: 110, role: 'inner' },
        ],
        { type: 'multipolygon', building: 'industrial', name: 'Twin Wing Plant' },
        [baseE + 155, baseN - 5, baseE + 265, baseN + 35]
      );

      // 4. Incomplete building multipolygon (missing outer way 999888) — MUST NOT silently emit misleading solid outer way 111
      fx.addWayUtm(111, rectRing(baseE, baseN + 80, 30, 25), { building: 'yes' });
      fx.addRelation(
        9004,
        [
          { type: 'way', ref: 111, role: 'outer' },
          { type: 'way', ref: 999_888, role: 'inner' },
        ],
        { type: 'multipolygon', building: 'yes', name: 'Broken Incomplete Building' },
        [baseE - 5, baseN + 75, baseE + 35, baseN + 110]
      );

      // 5. Non-suppression of independent features:
      //    (a) Standalone building way 113 inside forest multipolygon 9005 inner hole MUST still be emitted as a building
      //    (b) Strategic highway=tertiary on outer way 114 of building multipolygon 9006 MUST still emit its road while building is emitted once via relation 9006
      fx.addWayUtm(112, rectRing(baseE + 300, baseN, 200, 200), {});
      fx.addWayUtm(113, rectRing(baseE + 360, baseN + 60, 25, 20), { building: 'house', name: 'Forest Lodge' });
      fx.addRelation(
        9005,
        [
          { type: 'way', ref: 112, role: 'outer' },
          { type: 'way', ref: 113, role: 'inner' },
        ],
        { type: 'multipolygon', landuse: 'forest', name: 'Lodge Woods' },
        [baseE + 295, baseN - 5, baseE + 505, baseN + 205]
      );

      fx.addWayUtm(114, rectRing(baseE + 100, baseN + 100, 40, 25), {
        building: 'roof',
        highway: 'tertiary',
        name: 'Covered Ring Passage',
      });
      fx.addWayUtm(115, rectRing(baseE + 112, baseN + 106, 12, 10), {});
      fx.addRelation(
        9006,
        [
          { type: 'way', ref: 114, role: 'outer' },
          { type: 'way', ref: 115, role: 'inner' },
        ],
        { type: 'multipolygon', building: 'roof', name: 'Covered Ring Passage' },
        [baseE + 95, baseN + 95, baseE + 145, baseN + 130]
      );

      fx.finalize();

      const built = buildRegionalVectorMapFromOsmStore({
        spatialIndexPath: osmPath,
        outPath: packPath,
        preset: 'twente-pilot',
      });

      assert.equal(built.metadata.schemaVersion, RVMAP_SCHEMA_VERSION);
      assert.equal(built.metadata.omittedCounts.incompleteBuildingRelationsOmitted, 1);

      const store = new RegionalVectorMapSqliteStore(packPath);
      try {
        const allBldgs = [
          ...store.readDecodedLayerFeatures('buildings_major'),
          ...store.readDecodedLayerFeatures('buildings_detail'),
        ];
        const byId = new Map(allBldgs.map((f) => [f.id, f]));

        // 1. Dual-tagged deduplicated
        assert.ok(byId.has('osm:relation:9001'), 'Dual-tagged relation 9001 must be emitted');
        assert.equal(byId.has('osm:way:101'), false, 'Dual-tagged outer way 101 must be suppressed');
        assert.equal((byId.get('osm:relation:9001')!.coords as unknown[][]).length, 2, 'Courtyard hole preserved');

        // 2. Outer-only inherited
        assert.ok(byId.has('osm:relation:9002'), 'Outer-only relation 9002 must inherit building classification');
        assert.equal(byId.has('osm:way:103'), false, 'Outer-only way 103 must be suppressed');
        assert.equal(byId.get('osm:relation:9002')!.kind, 'building_commercial');
        assert.equal((byId.get('osm:relation:9002')!.coords as unknown[][]).length, 2, 'Inherited multipolygon preserves hole');

        // 3. Disconnected outers + reversed fragmented ring stitched by node ID
        const twin = byId.get('osm:relation:9003');
        assert.ok(twin, 'Disconnected twin-wing relation 9003 must be emitted');
        assert.equal(twin!.geomType, 'MultiPolygon');
        const parts = twin!.coords as [number, number][][][];
        assert.equal(parts.length, 2, 'Both disconnected outers must be preserved');
        assert.equal(parts[0].length, 2, 'First outer component must have its matched hole');
        assert.equal(parts[1].length, 2, 'Second outer component must have its matched hole');

        // 4. Incomplete building relation NOT silently turned into solid outer
        assert.equal(byId.has('osm:relation:9004'), false, 'Incomplete building relation 9004 omitted');
        assert.equal(byId.has('osm:way:111'), false, 'Outer way 111 of incomplete building relation must not silently emit a misleading solid footprint');

        // 5. Non-suppression of unrelated features
        assert.ok(byId.has('osm:way:113'), 'Building way 113 inside forest multipolygon hole must NOT be suppressed');
        assert.ok(byId.has('osm:relation:9006'), 'Building multipolygon 9006 emitted once');
        assert.equal(byId.has('osm:way:114'), false, 'Outer way 114 not duplicated as building');
        const secondaryRoads = store.readDecodedLayerFeatures('transport_secondary');
        assert.ok(
          secondaryRoads.some((f) => f.id === 'osm:way:114'),
          'Independent highway=tertiary role on way 114 must NOT be suppressed'
        );
      } finally {
        store.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('handles F-02 multi-tag ways cleanly without swallowing physical buildings or emitting invalid/duplicate footprints', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tkt048-f02-'));
    try {
      const osmPath = path.join(tmpDir, 'osm.sqlite');
      const packPath = path.join(tmpDir, 'pack.rvmap.sqlite');
      const fx = createUtmFixtureStore(osmPath);

      const baseE = 349_200;
      const baseN = 5_792_400;

      // Valid closed highway=footway + building=roof
      fx.addWayUtm(201, rectRing(baseE, baseN, 18, 12), { highway: 'footway', building: 'roof' });
      // Valid closed highway=tertiary + building=roof -> BOTH transport_secondary AND building!
      fx.addWayUtm(202, rectRing(baseE + 40, baseN, 26, 20), { highway: 'tertiary', building: 'roof', name: 'Gatehouse Arch' });
      // Valid closed barrier=wall + man_made=tower (architectural structure)
      fx.addWayUtm(203, rectRing(baseE + 90, baseN, 10, 10), { barrier: 'wall', man_made: 'tower', name: 'Watchtower' });
      // Valid closed barrier=wall + amenity=shelter
      fx.addWayUtm(204, rectRing(baseE + 120, baseN, 8, 6), { barrier: 'wall', amenity: 'shelter' });
      // Invalid open way with highway=footway + building=yes -> MUST NOT emit building
      fx.addWayUtm(
        205,
        [
          [baseE + 150, baseN],
          [baseE + 165, baseN],
          [baseE + 165, baseN + 12],
        ],
        { highway: 'footway', building: 'yes' }
      );
      // Explicit area=no on closed highway=footway + building=yes -> MUST NOT emit building
      fx.addWayUtm(206, rectRing(baseE + 190, baseN, 14, 14), {
        highway: 'footway',
        building: 'yes',
        area: 'no',
      });
      // Closed barrier=wall WITHOUT any physical building/architectural tag -> MUST NOT emit building
      fx.addWayUtm(207, rectRing(baseE + 220, baseN, 20, 20), { barrier: 'wall' });

      fx.finalize();

      buildRegionalVectorMapFromOsmStore({
        spatialIndexPath: osmPath,
        outPath: packPath,
        preset: 'twente-pilot',
      });

      const store = new RegionalVectorMapSqliteStore(packPath);
      try {
        const allBldgs = [
          ...store.readDecodedLayerFeatures('buildings_major'),
          ...store.readDecodedLayerFeatures('buildings_detail'),
        ];
        const ids = allBldgs.map((f) => f.id);
        assert.equal(ids.length, new Set(ids).size, 'No duplicate building IDs allowed');
        const idSet = new Set(ids);

        assert.equal(idSet.has('osm:way:201'), true, 'Closed highway=footway + building=roof preserved');
        assert.equal(idSet.has('osm:way:202'), true, 'Closed highway=tertiary + building=roof preserved as building');
        assert.equal(idSet.has('osm:way:203'), true, 'Closed barrier=wall + man_made=tower preserved as building');
        assert.equal(idSet.has('osm:way:204'), true, 'Closed barrier=wall + amenity=shelter preserved as building');
        assert.equal(idSet.has('osm:way:205'), false, 'Open building way must not emit building polygon');
        assert.equal(idSet.has('osm:way:206'), false, 'area=no multi-tag way must not emit building polygon');
        assert.equal(idSet.has('osm:way:207'), false, 'Plain barrier=wall without building role must not emit building');

        const secondary = store.readDecodedLayerFeatures('transport_secondary');
        assert.ok(
          secondary.some((f) => f.id === 'osm:way:202'),
          'highway=tertiary + building=roof must still emit its transport_secondary road'
        );
      } finally {
        store.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('handles F-04 net-area tiering and progressive topology-safe building simplification without losing valid source buildings', () => {
    // 1. Direct topology & progressive simplification fallback unit checks
    // Curved narrow alley concavity where right wall bows 1.1 m (dropped at tol=1.5 m -> chord at x=12.5)
    // while left wall bows 2.7 m (kept at tol=1.5 m -> peak at x=13.2), guaranteeing DP self-intersection at 1.5 m
    // and clean topology recovery at 0.75 m fallback!
    const pinchOuter: [number, number][] = [
      [0, 0],
      [25, 0],
      [25, 25],
      [12.5, 25],
      [13.6, 12.5],
      [12.5, 2],
      [10.5, 2],
      [13.2, 12.5],
      [10.5, 25],
      [0, 25],
      [0, 0],
    ];
    assert.equal(
      validateBuildingPolygonTopologyUtm(pinchOuter, []).valid,
      true,
      'Source curved-alley building polygon must be topologically valid'
    );
    const naiveDp = simplifyClosedRingUtm(pinchOuter, 1.5);
    assert.ok(naiveDp !== null);
    assert.equal(
      validateBuildingPolygonTopologyUtm(naiveDp!, []).valid,
      false,
      'Unvalidated 1.5 m DP simplification must reproduce self-intersection on curved alley'
    );
    const safePinch = simplifyBuildingRingSafelyUtm(pinchOuter, 1.5, 1.0);
    assert.ok(safePinch !== null, 'Safe simplification must never discard a valid source building ring');
    assert.equal(
      validateBuildingPolygonTopologyUtm(safePinch!.ring, []).valid,
      true,
      'Simplified curved-alley ring must remain strictly non-self-intersecting'
    );
    assert.equal(safePinch!.fallbackUsed, true, 'Aggressive 1.5 m DP should trigger progressive fallback on curved alley');

    // Outward bump around a courtyard tucked right up to y=24.2 (1.5 m DP flattens the outward bump straight through the hole!)
    const bumpOuter: [number, number][] = [
      [0, 0],
      [25, 0],
      [25, 23.0],
      [18, 23.0],
      [12.5, 24.4],
      [7, 23.0],
      [0, 23.0],
      [0, 0],
    ];
    const closeHole: [number, number][] = [
      [10.0, 20.0],
      [10.0, 23.7],
      [15.0, 23.7],
      [15.0, 20.0],
      [10.0, 20.0],
    ];
    assert.equal(validateBuildingPolygonTopologyUtm(bumpOuter, [closeHole]).valid, true);
    const safeCourtyard = simplifyBuildingPolygonSafelyUtm(bumpOuter, [closeHole], 1.5, 1.0);
    assert.ok(safeCourtyard !== null, 'Valid thin-walled courtyard building must never be dropped');
    assert.equal(safeCourtyard!.holes.length, 1, 'Courtyard hole must be preserved');
    assert.equal(
      validateBuildingPolygonTopologyUtm(safeCourtyard!.outer, safeCourtyard!.holes).valid,
      true,
      'Courtyard topology must remain valid after progressive fallback'
    );
    assert.equal(safeCourtyard!.fallbackUsed, true, 'Hole-crossing simplification must trigger progressive fallback');

    // 2. End-to-end builder check: net area < 400 m² (gross 484 m² - hole 144 m² = 340 m²) -> buildings_detail!
    //    Plus end-to-end pinch-neck building verifies buildingSimplificationFallbacks >= 1 and valid output polygon
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tkt048-f04-'));
    try {
      const osmPath = path.join(tmpDir, 'osm.sqlite');
      const packPath = path.join(tmpDir, 'pack.rvmap.sqlite');
      const fx = createUtmFixtureStore(osmPath);
      const baseE = 349_400;
      const baseN = 5_792_400;

      // Courtyard building: gross 22x22 = 484 m² (>= 400), hole 12x12 = 144 m² -> NET = 340 m² (< 400 => buildings_detail!)
      fx.addWayUtm(301, rectRing(baseE, baseN, 22, 22), {});
      fx.addWayUtm(302, rectRing(baseE + 5, baseN + 5, 12, 12), {});
      fx.addRelation(
        9301,
        [
          { type: 'way', ref: 301, role: 'outer' },
          { type: 'way', ref: 302, role: 'inner' },
        ],
        { type: 'multipolygon', building: 'house', name: 'Net-Area Courtyard' },
        [baseE - 2, baseN - 2, baseE + 24, baseN + 24]
      );

      // Large pinch-neck building (~585 m² >= 400 m² -> buildings_major with 1.5 m tolerance -> triggers fallback!)
      const shiftedPinch: [number, number][] = pinchOuter.map(([x, y]) => [baseE + 60 + x, baseN + y]);
      fx.addWayUtm(303, shiftedPinch, { building: 'industrial', name: 'Pinch Hall' });

      fx.finalize();

      const built = buildRegionalVectorMapFromOsmStore({
        spatialIndexPath: osmPath,
        outPath: packPath,
        preset: 'twente-pilot',
      });

      assert.ok(
        (built.metadata.omittedCounts.buildingSimplificationFallbacks ?? 0) >= 1,
        'Builder must record progressive simplification fallbacks'
      );

      const store = new RegionalVectorMapSqliteStore(packPath);
      try {
        const major = store.readDecodedLayerFeatures('buildings_major');
        const detail = store.readDecodedLayerFeatures('buildings_detail');

        assert.equal(
          major.some((f) => f.id === 'osm:relation:9301'),
          false,
          'Building with gross 484 m² but net 340 m² (< 400 m²) must NOT be placed in buildings_major'
        );
        const courtyard = detail.find((f) => f.id === 'osm:relation:9301');
        assert.ok(courtyard, 'Building with net area 340 m² must be placed in buildings_detail');
        assert.equal((courtyard!.coords as unknown[][]).length, 2, 'Courtyard hole preserved');

        const pinch = major.find((f) => f.id === 'osm:way:303');
        assert.ok(pinch, 'Large valid pinch-neck building must be preserved in buildings_major');
        const pinchRings = pinch!.coords as [number, number][][];
        assert.equal(
          validateBuildingPolygonTopologyUtm(pinchRings[0], pinchRings.slice(1)).valid,
          true,
          'Decoded pinch-neck building geometry must be topologically valid'
        );
      } finally {
        store.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('handles F-03 extent-aware chunk discovery across edges, corners, elongated buildings, eviction protection, stale cancellation, and completeness audit', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tkt048-f03-'));
    try {
      const osmPath = path.join(tmpDir, 'osm.sqlite');
      const packPath = path.join(tmpDir, 'pack.rvmap.sqlite');
      const fx = createUtmFixtureStore(osmPath);

      // Pick exact 4,096 m chunk seam inside Twente Pilot:
      // cx = 85 => East seam at 86 * 4096 = 352,256; cy = 1414 => North seam at 1415 * 4096 = 5,795,840
      const seamE = 86 * RVMAP_DEFAULT_CHUNK_SIZE_METERS; // 352,256
      const seamN = 1415 * RVMAP_DEFAULT_CHUNK_SIZE_METERS; // 5,795,840

      // 1. Corner-straddling building (18x18 = 324 m² < 400 m² -> buildings_detail):
      //    Centroid at (seamE - 1, seamN - 1) -> owned by (85, 1414),
      //    geometry spans [seamE - 10, seamE + 8] × [seamN - 10, seamN + 8] -> crosses East edge, North edge, AND NE corner into (86, 1415)!
      fx.addWayUtm(401, rectRing(seamE - 10, seamN - 10, 18, 18), {
        building: 'house',
        name: 'Corner Seam House',
      });

      // 2. Unusually elongated narrow building (2 m × 190 m = 380 m² < 400 m² -> buildings_detail):
      //    Centered at (seamE - 5, seamN - 500) -> owned by (85, 1414),
      //    extends from seamE - 100 to seamE + 90 (90 m deep into neighbor chunk (86, 1414)!)
      fx.addWayUtm(402, rectRing(seamE - 100, seamN - 501, 190, 2), {
        building: 'roof',
        name: 'Elongated Platform Canopy',
      });

      // 3. Normal buildings inside adjacent chunks so (86, 1414), (85, 1415), (86, 1415), and distant (87, 1414) exist
      fx.addWayUtm(403, rectRing(seamE + 200, seamN - 500, 14, 12), { building: 'house' });
      fx.addWayUtm(404, rectRing(seamE - 200, seamN + 200, 14, 12), { building: 'house' });
      fx.addWayUtm(405, rectRing(seamE + 200, seamN + 200, 14, 12), { building: 'house' });
      fx.addWayUtm(406, rectRing(seamE + RVMAP_DEFAULT_CHUNK_SIZE_METERS + 500, seamN - 500, 14, 12), {
        building: 'house',
      });

      fx.finalize();

      buildRegionalVectorMapFromOsmStore({
        spatialIndexPath: osmPath,
        outPath: packPath,
        preset: 'twente-pilot',
      });

      const store = new RegionalVectorMapSqliteStore(packPath);
      try {
        const manifest: RegionalVectorMapManifest = {
          available: true,
          sourceKind: 'sqlite_pack',
          packPath,
          fileSizeBytes: store.getFileSizeBytes(),
          metadata: store.getMetadata(),
          layers: store.listManifestLayers(),
        };
        const detailLayer = manifest.layers.find((l) => l.layerId === 'buildings_detail')!;
        assert.ok(detailLayer.availableChunks && detailLayer.availableChunks.length >= 4);

        // Verify zero feature duplication across chunks
        const allDetail = store.readDecodedLayerFeatures('buildings_detail');
        assert.equal(allDetail.length, 6, 'All 6 detail buildings emitted once with zero duplication');
        assert.equal(new Set(allDetail.map((f) => f.id)).size, 6);

        // Verify 8-tuple extent metadata on chunk (85, 1414) extends past seamE + 90 and seamN + 8
        const ownerTuple = detailLayer.availableChunks.find((t) => t[0] === 85 && t[1] === 1414);
        assert.ok(ownerTuple && ownerTuple.length === 8, 'v1.3.0 chunk descriptor must be an 8-tuple');
        const parsedOwner = parseRegionalChunkIndexTuple(ownerTuple!, RVMAP_DEFAULT_CHUNK_SIZE_METERS);
        assert.equal(parsedOwner.hasActualBounds, true);
        assert.ok(
          parsedOwner.bounds.maxEasting >= seamE + 90,
          `Expected chunk (85,1414) maxEasting >= ${seamE + 90}, got ${parsedOwner.bounds.maxEasting}`
        );
        assert.ok(
          parsedOwner.bounds.maxNorthing >= seamN + 8,
          `Expected chunk (85,1414) maxNorthing >= ${seamN + 8}, got ${parsedOwner.bounds.maxNorthing}`
        );

        // Run reproducible source-to-output completeness audit
        const completeness = auditRegionalBuildingCompleteness(osmPath, packPath);
        assert.equal(completeness.reconciliation.reconciledCleanly, true);
        assert.equal(completeness.reconciliation.unexplainedMissingBuildings.count, 0);
        assert.equal(completeness.reconciliation.unexplainedExtraBuildings.count, 0);
        assert.equal(completeness.reconciliation.duplicateMultipolygonOuterEmissions.count, 0);
        assert.equal(completeness.reconciliation.chunkExtentViolations.count, 0);

        // Lifecycle test: discover across NE corner, elongated far tip, eviction protection, & stale cancellation
        const resident = new Set<string>();
        const evicted: string[] = [];
        let slowOwnerFetch = false;
        let releaseSlowOwner!: () => void;
        const committed: string[] = [];

        const controller = new RegionalLayerLifecycleController<RegionalVectorFeature[]>({
          manifest,
          maxLoadedChunksPerLayer: 2,
          inactiveChunkReleaseGraceMs: null,
          cancelStaleChunkRequests: true,
          fetchLayerPayload: async (url, layerId) => {
            if (layerId === 'buildings_detail') {
              const m = /chunks\/(-?\d+)\/(-?\d+)$/.exec(url)!;
              const cx = Number(m[1]);
              const cy = Number(m[2]);
              if (slowOwnerFetch && cx === 85 && cy === 1414) {
                await new Promise<void>((resolve) => {
                  releaseSlowOwner = resolve;
                });
              }
              return store.readEncodedLayerChunkPayload(layerId, cx, cy);
            }
            return store.readEncodedLayerPayload(layerId);
          },
          convertFeatures: (decoded) => decoded,
          commitLayer: () => {},
          commitLayerChunk: (_layerId, key) => {
            resident.add(key);
            committed.push(key);
          },
          evictLayerChunk: (_layerId, key) => {
            resident.delete(key);
            evicted.push(key);
          },
        });

        // A. Viewport STRICTLY inside NE neighbor chunk (86, 1415) touching ONLY the corner overhang of way 401
        await controller.ensureForViewport(3, {
          minEasting: seamE + 2,
          maxEasting: seamE + 50,
          minNorthing: seamN + 2,
          maxNorthing: seamN + 50,
        });
        assert.deepEqual(
          [...resident].sort(),
          ['85:1414'],
          'Viewport strictly inside NE corner chunk (86,1415) touching only way 401 overhang MUST discover & load owning chunk (85,1414)'
        );

        // A2. Expand viewport inside (86, 1415) to also intersect way 405 -> BOTH (85, 1414) and (86, 1415) loaded
        await controller.ensureForViewport(3, {
          minEasting: seamE + 2,
          maxEasting: seamE + 220,
          minNorthing: seamN + 2,
          maxNorthing: seamN + 220,
        });
        assert.deepEqual([...resident].sort(), ['85:1414', '86:1415']);

        // B. Viewport strictly inside (86, 1414) touching ONLY the far eastern tip (+82..+92 m) of elongated way 402 AND way 403 at +200 m
        //    With maxLoadedChunksPerLayer = 2, owning chunk (85, 1414) AND (86, 1414) MUST BOTH stay protected (86:1415 evicted)
        await controller.ensureForViewport(3, {
          minEasting: seamE + 82,
          maxEasting: seamE + 220,
          minNorthing: seamN - 510,
          maxNorthing: seamN - 485,
        });
        assert.deepEqual(
          [...resident].sort(),
          ['85:1414', '86:1414'],
          'Extent-required owning chunk (85,1414) must be discovered at +82 m overhang and strictly protected from eviction'
        );
        assert.ok(evicted.includes('86:1415'), 'Out-of-viewport chunk (86,1415) evicted normally');

        // C. Pan far away from (85, 1414)'s extended bounds into (86, 1414) + (87, 1414) -> (85, 1414) is now evicted cleanly
        await controller.ensureForViewport(3, {
          minEasting: seamE + 190,
          maxEasting: seamE + RVMAP_DEFAULT_CHUNK_SIZE_METERS + 600,
          minNorthing: seamN - 510,
          maxNorthing: seamN - 485,
        });
        assert.deepEqual([...resident].sort(), ['86:1414', '87:1414']);
        assert.ok(evicted.includes('85:1414'), 'Once viewport leaves extended bounds, owning chunk (85,1414) evicts normally');

        // D. Rapid viewport pan away while slow async fetch of straddling chunk (85, 1414) is in flight -> stale response dropped
        slowOwnerFetch = true;
        committed.length = 0;
        const pSlow = controller.ensureForViewport(3, {
          minEasting: seamE + 82,
          maxEasting: seamE + 95,
          minNorthing: seamN - 505,
          maxNorthing: seamN - 495,
        });
        await new Promise((r) => setTimeout(r, 10));
        // Pan away before slow (85, 1414) completes
        await controller.ensureForViewport(3, {
          minEasting: seamE + 190,
          maxEasting: seamE + RVMAP_DEFAULT_CHUNK_SIZE_METERS + 600,
          minNorthing: seamN - 510,
          maxNorthing: seamN - 485,
        });
        if (releaseSlowOwner) releaseSlowOwner();
        await pSlow;
        assert.equal(
          committed.includes('85:1414'),
          false,
          'Stale async fetch for straddling chunk (85,1414) must not commit after viewport panned away'
        );
        assert.deepEqual([...resident].sort(), ['86:1414', '87:1414']);

        controller.dispose();
      } finally {
        store.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('maintains full read and runtime compatibility with legacy RVMAP1 v1.2.0 SQLite packs (4-column layer_chunks)', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tkt048-v12-compat-'));
    try {
      const legacyPackPath = path.join(tmpDir, 'legacy-v12.rvmap.sqlite');
      const { metadata, featuresByLayer } = buildSyntheticRegionalVectorMapDataset('twente-pilot');
      const legacyMeta = {
        ...metadata,
        schemaVersion: '1.2.0',
        builderVersion: '1.2.0-tkt043-legacy',
      };

      const db = new DatabaseSync(legacyPackPath);
      try {
        db.exec(`
          CREATE TABLE metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
          CREATE TABLE layers (
            layer_id TEXT PRIMARY KEY,
            tier TEXT NOT NULL,
            encoding TEXT NOT NULL,
            feature_count INTEGER NOT NULL,
            vertex_count INTEGER NOT NULL,
            raw_bytes INTEGER NOT NULL,
            compressed_bytes INTEGER NOT NULL,
            sha256 TEXT NOT NULL,
            payload BLOB NOT NULL
          );
          CREATE TABLE layer_chunks (
            layer_id TEXT NOT NULL,
            cx INTEGER NOT NULL,
            cy INTEGER NOT NULL,
            encoding TEXT NOT NULL,
            feature_count INTEGER NOT NULL,
            vertex_count INTEGER NOT NULL,
            raw_bytes INTEGER NOT NULL,
            compressed_bytes INTEGER NOT NULL,
            sha256 TEXT NOT NULL,
            payload BLOB NOT NULL,
            PRIMARY KEY (layer_id, cx, cy)
          );
        `);

        const insLayer = db.prepare(
          `INSERT INTO layers (layer_id, tier, encoding, feature_count, vertex_count, raw_bytes, compressed_bytes, sha256, payload)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        );
        const insChunk = db.prepare(
          `INSERT INTO layer_chunks (layer_id, cx, cy, encoding, feature_count, vertex_count, raw_bytes, compressed_bytes, sha256, payload)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        );

        const legacyV12LayerIds: RegionalVectorLayerId[] = [
          'extract_boundary',
          'land_water_overview',
          'transport_primary',
          'settlements_major',
          'transport_secondary',
          'settlements_minor',
          'buildings_major',
          'buildings_detail',
        ];
        const layerStats: Array<Record<string, unknown>> = [];
        for (const layerId of legacyV12LayerIds) {
          const spec = REGIONAL_VECTOR_LAYER_SPEC_BY_ID[layerId];
          const feats = featuresByLayer[layerId] ?? [];
          if (spec.deliveryMode === 'chunked') {
            const chunkSize = spec.chunkSizeMeters ?? RVMAP_DEFAULT_CHUNK_SIZE_METERS;
            const byChunk = new Map<string, { cx: number; cy: number; feats: RegionalVectorFeature[] }>();
            for (const f of feats) {
              const { cx, cy } = utmToRegionalChunkCoord(f.anchorUtm[0], f.anchorUtm[1], chunkSize);
              const k = `${cx}:${cy}`;
              let bucket = byChunk.get(k);
              if (!bucket) {
                bucket = { cx, cy, feats: [] };
                byChunk.set(k, bucket);
              }
              bucket.feats.push(f);
            }
            let totalRaw = 0;
            let totalComp = 0;
            let totalVerts = 0;
            const hash = crypto.createHash('sha256');
            for (const bucket of byChunk.values()) {
              const enc = encodeRegionalLayerPayload({
                layerId,
                originEasting: legacyMeta.originEasting,
                originNorthing: legacyMeta.originNorthing,
                features: bucket.feats,
                chunk: { cx: bucket.cx, cy: bucket.cy, chunkSizeMeters: chunkSize },
              });
              const v12Payload = { ...enc.payload, schemaVersion: '1.2.0' };
              const rawBuf = Buffer.from(JSON.stringify(v12Payload), 'utf-8');
              const compBuf = deflateSync(rawBuf);
              const sha = crypto.createHash('sha256').update(rawBuf).digest('hex');
              insChunk.run(
                layerId,
                bucket.cx,
                bucket.cy,
                'json+deflate',
                bucket.feats.length,
                enc.vertexCount,
                rawBuf.byteLength,
                compBuf.byteLength,
                sha,
                compBuf
              );
              totalRaw += rawBuf.byteLength;
              totalComp += compBuf.byteLength;
              totalVerts += enc.vertexCount;
              hash.update(sha);
            }
            layerStats.push({
              layerId,
              tier: spec.tier,
              deliveryMode: 'chunked',
              chunkSizeMeters: chunkSize,
              chunkCount: byChunk.size,
              featureCount: feats.length,
              vertexCount: totalVerts,
              rawBytes: totalRaw,
              compressedBytes: totalComp,
              sha256: hash.digest('hex'),
            });
          } else {
            const enc = encodeRegionalLayerPayload({
              layerId,
              originEasting: legacyMeta.originEasting,
              originNorthing: legacyMeta.originNorthing,
              features: feats,
            });
            const v12Payload = { ...enc.payload, schemaVersion: '1.2.0' };
            const rawBuf = Buffer.from(JSON.stringify(v12Payload), 'utf-8');
            const compBuf = deflateSync(rawBuf);
            const sha = crypto.createHash('sha256').update(rawBuf).digest('hex');
            insLayer.run(
              layerId,
              spec.tier,
              'json+deflate',
              feats.length,
              enc.vertexCount,
              rawBuf.byteLength,
              compBuf.byteLength,
              sha,
              compBuf
            );
            layerStats.push({
              layerId,
              tier: spec.tier,
              deliveryMode: 'monolithic',
              chunkSizeMeters: null,
              chunkCount: 0,
              featureCount: feats.length,
              vertexCount: enc.vertexCount,
              rawBytes: rawBuf.byteLength,
              compressedBytes: compBuf.byteLength,
              sha256: sha,
            });
          }
        }

        const insMeta = db.prepare('INSERT INTO metadata (key, value) VALUES (?, ?)');
        for (const [k, v] of [
          ['format', legacyMeta.format],
          ['schema_version', '1.2.0'],
          ['region_id', legacyMeta.regionId],
          ['snapshot_id', legacyMeta.snapshotId],
          ['source_sha256', legacyMeta.sourceSha256],
          ['metadata_json', JSON.stringify(legacyMeta)],
          ['layer_stats_json', JSON.stringify(layerStats)],
        ] as const) {
          insMeta.run(k, v);
        }
      } finally {
        db.close();
      }

      // Open v1.2.0 pack with RegionalVectorMapSqliteStore
      const store = new RegionalVectorMapSqliteStore(legacyPackPath, { allowSynthetic: true });
      try {
        assert.equal(store.getMetadata().schemaVersion, '1.2.0');
        assert.equal(store.verifyAllLayersIntegrity().valid, true);
        const manifest: RegionalVectorMapManifest = {
          available: true,
          sourceKind: 'sqlite_pack',
          packPath: legacyPackPath,
          fileSizeBytes: store.getFileSizeBytes(),
          metadata: store.getMetadata(),
          layers: store.listManifestLayers(),
        };
        const detailLayer = manifest.layers.find((l) => l.layerId === 'buildings_detail')!;
        assert.ok(detailLayer.availableChunks && detailLayer.availableChunks.length > 0);
        assert.equal(detailLayer.availableChunks[0].length, 4, 'Legacy v1.2.0 pack exposes 4-tuple chunk descriptors');

        // Decode v1.2.0 chunk via both decodeRegionalLayerPayload and decodeEncodedPayloadToOlFeatures
        const [cx0, cy0] = detailLayer.availableChunks[0];
        const parsedPayload = store.readEncodedLayerChunkPayload('buildings_detail', cx0, cy0);
        assert.equal(parsedPayload.schemaVersion, '1.2.0');
        assert.ok(decodeRegionalLayerPayload(parsedPayload).length > 0);
        ensureUtm32NOlProjection();
        assert.ok(decodeEncodedPayloadToOlFeatures(parsedPayload, { compact: true }).features.length > 0);

        // Lifecycle controller loads legacy 4-tuple chunk via nominal chunk bounds fallback
        const resident = new Set<string>();
        const ctrl = new RegionalLayerLifecycleController<RegionalVectorFeature[]>({
          manifest,
          fetchLayerPayload: async (url, layerId) => {
            if (layerId === 'buildings_detail') {
              const m = /chunks\/(-?\d+)\/(-?\d+)$/.exec(url)!;
              return store.readEncodedLayerChunkPayload(layerId, Number(m[1]), Number(m[2]));
            }
            return store.readEncodedLayerPayload(layerId);
          },
          convertFeatures: (decoded) => decoded,
          commitLayer: () => {},
          commitLayerChunk: (_id, key) => resident.add(key),
        });
        await ctrl.ensureForViewport(3, {
          minEasting: cx0 * RVMAP_DEFAULT_CHUNK_SIZE_METERS + 100,
          maxEasting: cx0 * RVMAP_DEFAULT_CHUNK_SIZE_METERS + 200,
          minNorthing: cy0 * RVMAP_DEFAULT_CHUNK_SIZE_METERS + 100,
          maxNorthing: cy0 * RVMAP_DEFAULT_CHUNK_SIZE_METERS + 200,
        });
        assert.ok(resident.has(formatRegionalChunkKey(cx0, cy0)), 'Legacy v1.2.0 chunk loads cleanly via nominal chunk bounds');
        ctrl.dispose();
      } finally {
        store.close();
      }

      // HTTP handler serves v1.2.0 pack cleanly with matching X-RVMAP-Schema-Version header
      const httpCtrl = createRegionalVectorMapHttpHandler({
        packPath: legacyPackPath,
        allowSyntheticFallback: false,
        allowSyntheticPack: true,
      });
      try {
        const headers: Record<string, string> = {};
        let status = 200;
        let body: any = null;
        const mockRes: any = {
          setHeader: (k: string, v: string) => {
            headers[k.toLowerCase()] = String(v);
          },
          status: (s: number) => {
            status = s;
            return mockRes;
          },
          json: (j: any) => {
            body = j;
            return mockRes;
          },
        };
        await httpCtrl.manifestHandler({ headers: {}, query: {} } as any, mockRes);
        assert.equal(status, 200);
        assert.equal(headers['x-rvmap-schema-version'], '1.2.0');
        assert.equal(body.metadata.schemaVersion, '1.2.0');
      } finally {
        httpCtrl.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('TKT-049 Regional Road and Path Coverage', () => {
  function createTransportFixtureOsmStore(
    dbPath: string,
    populate: (ctx: {
      baseE: number;
      baseN: number;
      seamE: number;
      seamN: number;
      defineNode: (id: number, e: number, n: number, tags?: Record<string, string>) => number;
      defineWay: (id: number, refs: number[], tags: Record<string, string>) => void;
      defineRelation: (
        id: number,
        members: Array<{ type: 'way' | 'node' | 'relation'; ref: number; role: string }>,
        tags: Record<string, string>,
        bboxUtm: [number, number, number, number]
      ) => void;
    }) => void
  ): void {
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`
        CREATE TABLE metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE nodes (id INTEGER PRIMARY KEY, lon REAL NOT NULL, lat REAL NOT NULL, tags_json TEXT);
        CREATE VIRTUAL TABLE tagged_node_rtree USING rtree(id, min_lon, max_lon, min_lat, max_lat);
        CREATE TABLE ways (id INTEGER PRIMARY KEY, refs_json TEXT NOT NULL, tags_json TEXT);
        CREATE VIRTUAL TABLE way_rtree USING rtree(id, min_lon, max_lon, min_lat, max_lat);
        CREATE TABLE relations (id INTEGER PRIMARY KEY, members_json TEXT NOT NULL, tags_json TEXT);
        CREATE VIRTUAL TABLE relation_rtree USING rtree(id, min_lon, max_lon, min_lat, max_lat);
      `);
      const insMeta = db.prepare('INSERT INTO metadata (key, value) VALUES (?, ?)');
      for (const [k, v] of [
        ['schema_version', OVERIJSSEL_INDEX_SCHEMA_VERSION],
        ['snapshot_id', OVERIJSSEL_SNAPSHOT_ID],
        ['snapshot_mode', 'canonical'],
        ['source_file', 'overijssel-261114.osm.pbf'],
        ['source_sha256', OVERIJSSEL_PBF_EXPECTED_SHA256],
        ['osm_timestamp_iso', OVERIJSSEL_OSM_TIMESTAMP_ISO],
        ['attribution', OVERIJSSEL_ATTRIBUTION],
        ['node_count', '250'],
        ['tagged_node_count', '4'],
        ['way_count', '50'],
        ['relation_count', '4'],
        ['bbox_min_lon', '6.65'],
        ['bbox_max_lon', '7.05'],
        ['bbox_min_lat', '52.15'],
        ['bbox_max_lat', '52.38'],
      ] as const) {
        insMeta.run(k, v);
      }

      const insNode = db.prepare('INSERT INTO nodes (id, lon, lat, tags_json) VALUES (?, ?, ?, ?)');
      const insNodeRt = db.prepare(
        'INSERT INTO tagged_node_rtree (id, min_lon, max_lon, min_lat, max_lat) VALUES (?, ?, ?, ?, ?)'
      );
      const insWay = db.prepare('INSERT INTO ways (id, refs_json, tags_json) VALUES (?, ?, ?)');
      const insWayRt = db.prepare(
        'INSERT INTO way_rtree (id, min_lon, max_lon, min_lat, max_lat) VALUES (?, ?, ?, ?, ?)'
      );
      const insRel = db.prepare('INSERT INTO relations (id, members_json, tags_json) VALUES (?, ?, ?)');
      const insRelRt = db.prepare(
        'INSERT INTO relation_rtree (id, min_lon, max_lon, min_lat, max_lat) VALUES (?, ?, ?, ?, ?)'
      );

      const cs = RVMAP_DEFAULT_CHUNK_SIZE_METERS;
      const [hengeloE, hengeloN] = geoToUtm32N(6.7935, 52.2625);
      const seamE = Math.round(hengeloE / cs) * cs;
      const seamN = Math.round(hengeloN / cs) * cs;
      const baseE = seamE + 400;
      const baseN = seamN + 400;

      const nodeGeo = new Map<number, [number, number]>();
      const defineNode = (id: number, e: number, n: number, tags?: Record<string, string>) => {
        const [lon, lat] = utm32NToGeo(e, n);
        nodeGeo.set(id, [lon, lat]);
        insNode.run(id, lon, lat, tags ? JSON.stringify(tags) : null);
        if (tags) insNodeRt.run(id, lon, lon, lat, lat);
        return id;
      };
      const defineWay = (id: number, refs: number[], tags: Record<string, string>) => {
        let minLon = Infinity;
        let maxLon = -Infinity;
        let minLat = Infinity;
        let maxLat = -Infinity;
        for (const nid of refs) {
          const [lon, lat] = nodeGeo.get(nid)!;
          if (lon < minLon) minLon = lon;
          if (lon > maxLon) maxLon = lon;
          if (lat < minLat) minLat = lat;
          if (lat > maxLat) maxLat = lat;
        }
        insWay.run(id, JSON.stringify(refs), JSON.stringify(tags));
        insWayRt.run(id, minLon, maxLon, minLat, maxLat);
      };
      const defineRelation = (
        id: number,
        members: Array<{ type: 'way' | 'node' | 'relation'; ref: number; role: string }>,
        tags: Record<string, string>,
        bboxUtm: [number, number, number, number]
      ) => {
        const [minLon, minLat] = utm32NToGeo(bboxUtm[0], bboxUtm[1]);
        const [maxLon, maxLat] = utm32NToGeo(bboxUtm[2], bboxUtm[3]);
        insRel.run(id, JSON.stringify(members), JSON.stringify(tags));
        insRelRt.run(id, minLon, maxLon, minLat, maxLat);
      };

      populate({ baseE, baseN, seamE, seamN, defineNode, defineWay, defineRelation });
    } finally {
      db.close();
    }
  }

  it('covers Scenarios 1-4 & 7: classifies all physical road/path types into progressive tiers, never omits short/isolated paths, and explicitly counts non-physical exclusions', () => {
    // Authoritative classifier spot checks
    assert.deepEqual(classifyPhysicalHighway({ highway: 'residential' }), {
      status: 'valid',
      layerId: 'transport_local',
      kind: 'residential',
      rank: 38,
      geometryRole: 'line',
      highwayTag: 'residential',
    });
    const drv = classifyPhysicalHighway({ highway: 'service', service: 'driveway' });
    assert.equal(drv?.status, 'valid');
    if (drv?.status === 'valid') assert.equal(drv.layerId, 'transport_paths');
    const pa = classifyPhysicalHighway({ highway: 'service', service: 'parking_aisle' });
    assert.equal(pa?.status, 'valid');
    if (pa?.status === 'valid') assert.equal(pa.kind, 'service_parking_aisle');
    const alley = classifyPhysicalHighway({ highway: 'service', service: 'alley' });
    assert.equal(alley?.status, 'valid');
    if (alley?.status === 'valid') assert.equal(alley.layerId, 'transport_local');
    assert.equal(classifyPhysicalHighway({ highway: 'proposed' })?.status, 'excluded');
    assert.equal(classifyPhysicalHighway({ highway: 'construction' })?.status, 'excluded');
    assert.equal(classifyPhysicalHighway({ highway: 'corridor' })?.status, 'excluded');
    assert.equal(classifyPhysicalHighway({ highway: 'footway', indoor: 'yes' })?.status, 'excluded');
    assert.equal(classifyPhysicalHighway({ highway: 'bus_stop' })?.status, 'excluded');

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tkt049-class-'));
    try {
      const osmDbPath = path.join(tmpDir, 'osm.sqlite');
      const packPath = path.join(tmpDir, 'tkt049-class.rvmap.sqlite');
      createTransportFixtureOsmStore(osmDbPath, ({ baseE, baseN, defineNode, defineWay }) => {
        let nid = 100;
        const addSeg = (wayId: number, x0: number, y0: number, x1: number, y1: number, tags: Record<string, string>) => {
          const n0 = defineNode(nid++, baseE + x0, baseN + y0);
          const n1 = defineNode(nid++, baseE + x1, baseN + y1);
          defineWay(wayId, [n0, n1], tags);
        };

        // Scenario 1: Residential, living street, generic road, pedestrian street, busway -> transport_local
        addSeg(1001, 0, 0, 120, 0, { highway: 'residential', name: 'Parkstraat' });
        addSeg(1002, 0, 20, 90, 20, { highway: 'living_street', name: 'Woonerf 1' });
        addSeg(1003, 0, 40, 80, 40, { highway: 'road' });
        addSeg(1004, 0, 60, 70, 60, { highway: 'pedestrian', name: 'Langestraat' });
        addSeg(1005, 0, 80, 110, 80, { highway: 'busway' });

        // Scenario 2: Service roads -> local (service, alley) vs paths (driveway, parking_aisle)
        addSeg(1010, 200, 0, 290, 0, { highway: 'service', name: 'Depot Access' });
        addSeg(1011, 200, 20, 260, 20, { highway: 'service', service: 'alley' });
        addSeg(1012, 200, 40, 225, 40, { highway: 'service', service: 'driveway' });
        addSeg(1013, 200, 60, 245, 60, { highway: 'service', service: 'parking_aisle' });

        // Scenario 3: Short isolated physical paths & cul-de-sacs (NEVER omitted)
        addSeg(1020, 400, 0, 412, 0, { highway: 'footway' }); // 12m isolated footpath
        addSeg(1021, 400, 30, 425, 30, { highway: 'residential', name: 'Short Cul-de-Sac' }); // 25m isolated
        addSeg(1022, 400, 60, 430, 60, { highway: 'tertiary', name: 'Short Tertiary Spur' }); // 30m isolated

        // Scenario 4: Footway, sidewalk, cycleway, track, path, bridleway, steps -> transport_paths
        addSeg(1030, 600, 0, 680, 0, { highway: 'footway', footway: 'sidewalk' });
        addSeg(1031, 600, 20, 710, 20, { highway: 'cycleway', name: 'F35 Fietssnelweg' });
        addSeg(1032, 600, 40, 760, 40, { highway: 'track', tracktype: 'grade3' });
        addSeg(1033, 600, 60, 690, 60, { highway: 'path' });
        addSeg(1034, 600, 80, 700, 80, { highway: 'bridleway' });
        addSeg(1035, 600, 100, 614, 100, { highway: 'steps' });

        // Scenario 7: Explicit non-physical / construction / indoor / non-linear exclusions
        addSeg(1040, 800, 0, 900, 0, { highway: 'proposed' });
        addSeg(1041, 800, 20, 900, 20, { highway: 'abandoned' });
        addSeg(1042, 800, 40, 900, 40, { highway: 'demolished' });
        addSeg(1043, 800, 60, 900, 60, { highway: 'construction' });
        addSeg(1044, 800, 80, 850, 80, { highway: 'corridor' });
        addSeg(1045, 800, 100, 850, 100, { highway: 'footway', indoor: 'yes' });
        addSeg(1046, 800, 120, 830, 120, { highway: 'platform' });
      });

      const built = buildRegionalVectorMapFromOsmStore({
        spatialIndexPath: osmDbPath,
        outPath: packPath,
        preset: 'twente-pilot',
      });

      assert.equal(built.metadata.schemaVersion, RVMAP_SCHEMA_VERSION);
      assert.equal(built.metadata.omittedCounts.minorRoadsOmitted, 0);
      assert.equal(built.metadata.omittedCounts.isolatedShortTransportOmitted, 0);
      assert.equal(built.metadata.omittedCounts.nonPhysicalHighwaysOmitted, 3); // proposed, abandoned, demolished
      assert.equal(built.metadata.omittedCounts.constructionHighwaysOmitted, 1); // construction
      assert.equal(built.metadata.omittedCounts.indoorCorridorsOmitted, 2); // corridor, indoor=yes
      assert.equal(built.metadata.omittedCounts.nonLinearHighwayTagsOmitted, 1); // platform

      const store = new RegionalVectorMapSqliteStore(packPath);
      try {
        const secondary = store.readDecodedLayerFeatures('transport_secondary');
        const local = store.readDecodedLayerFeatures('transport_local');
        const paths = store.readDecodedLayerFeatures('transport_paths');

        assert.ok(secondary.some((f) => f.id === 'osm:way:1022' && f.kind === 'tertiary'));
        assert.ok(secondary.some((f) => f.id === 'osm:way:1005' && f.kind === 'busway'));

        assert.ok(local.some((f) => f.id === 'osm:way:1001' && f.kind === 'residential'));
        assert.ok(local.some((f) => f.id === 'osm:way:1002' && f.kind === 'living_street'));
        assert.ok(local.some((f) => f.id === 'osm:way:1003' && f.kind === 'road'));
        assert.ok(local.some((f) => f.id === 'osm:way:1004' && f.kind === 'pedestrian'));
        assert.ok(local.some((f) => f.id === 'osm:way:1010' && f.kind === 'service'));
        assert.ok(local.some((f) => f.id === 'osm:way:1011' && f.kind === 'service_alley'));
        assert.ok(local.some((f) => f.id === 'osm:way:1021' && f.kind === 'residential'));

        assert.ok(paths.some((f) => f.id === 'osm:way:1012' && f.kind === 'service_driveway'));
        assert.ok(paths.some((f) => f.id === 'osm:way:1013' && f.kind === 'service_parking_aisle'));
        assert.ok(paths.some((f) => f.id === 'osm:way:1020' && f.kind === 'footway'));
        assert.ok(paths.some((f) => f.id === 'osm:way:1030' && f.kind === 'footway'));
        assert.ok(paths.some((f) => f.id === 'osm:way:1031' && f.kind === 'cycleway'));
        assert.ok(paths.some((f) => f.id === 'osm:way:1032' && f.kind === 'track'));
        assert.ok(paths.some((f) => f.id === 'osm:way:1033' && f.kind === 'path'));
        assert.ok(paths.some((f) => f.id === 'osm:way:1034' && f.kind === 'bridleway'));
        assert.ok(paths.some((f) => f.id === 'osm:way:1035' && f.kind === 'steps'));

        const allIds = new Set([...secondary, ...local, ...paths].map((f) => f.id));
        for (const excludedWayId of [1040, 1041, 1042, 1043, 1044, 1045, 1046]) {
          assert.equal(allIds.has(`osm:way:${excludedWayId}`), false, `Excluded highway way ${excludedWayId} must not be emitted`);
        }
      } finally {
        store.close();
      }

      // Source-to-output transport completeness audit must reconcile with 0 unexplained deltas
      const transportAudit = auditRegionalTransportCompleteness(osmDbPath, packPath);
      assert.equal(transportAudit.reconciliation.reconciledCleanly, true);
      assert.equal(transportAudit.reconciliation.unexplainedMissingTransport.count, 0);
      assert.equal(transportAudit.reconciliation.unexplainedExtraTransport.count, 0);
      assert.equal(transportAudit.reconciliation.duplicateTransportFeatureIds.count, 0);
      assert.equal(transportAudit.reconciliation.chunkExtentViolations.count, 0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('covers Scenarios 5 & 6: preserves closed highway loops as LineStrings, emits pedestrian/service area=yes and multipolygon plazas with holes, and never suppresses adjacent linear roads', () => {
    // Unit check on loop-safe simplification: small closed roundabout ring must NEVER collapse to < 4 vertices
    const smallRoundabout: [number, number][] = [];
    for (let i = 0; i < 12; i += 1) {
      const a = (i / 12) * Math.PI * 2;
      smallRoundabout.push([350_000 + Math.cos(a) * 14, 5_792_000 + Math.sin(a) * 14]);
    }
    smallRoundabout.push([...smallRoundabout[0]]);
    const simplifiedLoop = simplifyTransportLineSafelyUtm(smallRoundabout, 3.0).points;
    assert.ok(simplifiedLoop.length >= 4, `Closed loop must keep >= 4 vertices, got ${simplifiedLoop.length}`);
    assert.deepEqual(simplifiedLoop[0], simplifiedLoop[simplifiedLoop.length - 1], 'Closed loop must remain closed');

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tkt049-loops-areas-'));
    try {
      const osmDbPath = path.join(tmpDir, 'osm.sqlite');
      const packPath = path.join(tmpDir, 'tkt049-loops-areas.rvmap.sqlite');
      createTransportFixtureOsmStore(osmDbPath, ({ baseE, baseN, defineNode, defineWay, defineRelation }) => {
        let nid = 200;
        const makeLoopNodes = (cx: number, cy: number, radius: number, count = 10): number[] => {
          const ids: number[] = [];
          for (let i = 0; i < count; i += 1) {
            const a = (i / count) * Math.PI * 2;
            ids.push(defineNode(nid++, baseE + cx + Math.cos(a) * radius, baseN + cy + Math.sin(a) * radius));
          }
          ids.push(ids[0]);
          return ids;
        };

        // Scenario 5a: Roundabout (closed loop -> LineString in transport_secondary)
        defineWay(2001, makeLoopNodes(100, 100, 15, 12), {
          highway: 'secondary',
          junction: 'roundabout',
          name: 'Centrumrotonde',
        });
        // Scenario 5b: Unmarked closed residential turning loop (NO area=yes -> LineString in transport_local)
        defineWay(2002, makeLoopNodes(200, 100, 18, 10), {
          highway: 'residential',
          name: 'Hofje Loop',
        });
        // Scenario 5c: Closed pedestrian loop explicitly tagged area=no -> LineString
        defineWay(2003, makeLoopNodes(300, 100, 16, 8), {
          highway: 'pedestrian',
          area: 'no',
          name: 'Walkway Ring',
        });

        // Scenario 6a: Standalone pedestrian square (area=yes -> Polygon kind pedestrian_area)
        const sqA = [
          defineNode(nid++, baseE + 50, baseN + 250),
          defineNode(nid++, baseE + 110, baseN + 250),
          defineNode(nid++, baseE + 110, baseN + 310),
          defineNode(nid++, baseE + 50, baseN + 310),
        ];
        defineWay(2010, [...sqA, sqA[0]], {
          highway: 'pedestrian',
          area: 'yes',
          name: 'Oude Markt',
        });

        // Scenario 6b: Standalone service yard (area=yes -> Polygon kind service_area)
        const yard = [
          defineNode(nid++, baseE + 160, baseN + 250),
          defineNode(nid++, baseE + 210, baseN + 250),
          defineNode(nid++, baseE + 210, baseN + 290),
          defineNode(nid++, baseE + 160, baseN + 290),
        ];
        defineWay(2011, [...yard, yard[0]], {
          highway: 'service',
          area: 'yes',
          name: 'Loading Apron',
        });

        // Scenario 6c: Multipolygon pedestrian plaza with inner planter hole, duplicate-tagged outer way,
        // AND an adjacent linear residential road sharing two corner nodes of the outer way!
        const p0 = defineNode(nid++, baseE + 300, baseN + 250);
        const p1 = defineNode(nid++, baseE + 380, baseN + 250);
        const p2 = defineNode(nid++, baseE + 380, baseN + 330);
        const p3 = defineNode(nid++, baseE + 300, baseN + 330);
        const h0 = defineNode(nid++, baseE + 330, baseN + 280);
        const h1 = defineNode(nid++, baseE + 350, baseN + 280);
        const h2 = defineNode(nid++, baseE + 350, baseN + 300);
        const h3 = defineNode(nid++, baseE + 330, baseN + 300);
        const adjEnd = defineNode(nid++, baseE + 440, baseN + 250);

        defineWay(2012, [p0, p1, p2, p3, p0], { highway: 'pedestrian', area: 'yes', name: 'Stationsplein' });
        defineWay(2013, [h0, h1, h2, h3, h0], {});
        // Adjacent linear road sharing p1
        defineWay(2014, [p1, adjEnd], { highway: 'residential', name: 'Stationsstraat' });

        defineRelation(
          7001,
          [
            { type: 'way', ref: 2012, role: 'outer' },
            { type: 'way', ref: 2013, role: 'inner' },
          ],
          { type: 'multipolygon', highway: 'pedestrian', name: 'Stationsplein' },
          [baseE + 295, baseN + 245, baseE + 385, baseN + 335]
        );
      });

      buildRegionalVectorMapFromOsmStore({
        spatialIndexPath: osmDbPath,
        outPath: packPath,
        preset: 'twente-pilot',
      });

      const store = new RegionalVectorMapSqliteStore(packPath);
      try {
        const primary = store.readDecodedLayerFeatures('transport_primary');
        const local = store.readDecodedLayerFeatures('transport_local');

        const roundabout = primary.find((f) => f.id === 'osm:way:2001');
        assert.ok(roundabout, 'Roundabout must be emitted in transport_primary');
        assert.equal(roundabout.geomType, 'LineString');
        assert.ok((roundabout.coords as [number, number][]).length >= 4);

        const turningLoop = local.find((f) => f.id === 'osm:way:2002');
        assert.ok(turningLoop, 'Unmarked closed turning loop must be emitted');
        assert.equal(turningLoop.geomType, 'LineString');
        assert.ok((turningLoop.coords as [number, number][]).length >= 4);

        const areaNoLoop = local.find((f) => f.id === 'osm:way:2003');
        assert.ok(areaNoLoop, 'Closed pedestrian way with area=no must be emitted');
        assert.equal(areaNoLoop.geomType, 'LineString');

        const plazaA = local.find((f) => f.id === 'osm:way:2010');
        assert.ok(plazaA && plazaA.geomType === 'Polygon' && plazaA.kind === 'pedestrian_area');

        const yardFeat = local.find((f) => f.id === 'osm:way:2011');
        assert.ok(yardFeat && yardFeat.geomType === 'Polygon' && yardFeat.kind === 'service_area');

        const mpPlaza = local.find((f) => f.id === 'osm:relation:7001');
        assert.ok(mpPlaza && mpPlaza.geomType === 'Polygon' && mpPlaza.kind === 'pedestrian_area');
        const mpRings = mpPlaza.coords as [number, number][][];
        assert.equal(mpRings.length, 2, 'Multipolygon pedestrian plaza must preserve its inner planter hole');
        assert.ok(computeRingSignedAreaSqMeters(mpRings[0]) > 0);
        assert.ok(computeRingSignedAreaSqMeters(mpRings[1]) < 0);

        assert.equal(
          local.some((f) => f.id === 'osm:way:2012'),
          false,
          'Duplicate outer way 2012 of highway_area multipolygon must be deduplicated'
        );
        assert.ok(
          local.some((f) => f.id === 'osm:way:2014' && f.geomType === 'LineString'),
          'Adjacent linear road 2014 sharing boundary node with plaza must NOT be suppressed'
        );
      } finally {
        store.close();
      }

      const transportAudit = auditRegionalTransportCompleteness(osmDbPath, packPath);
      assert.equal(transportAudit.reconciliation.reconciledCleanly, true);
      assert.equal(transportAudit.reconciliation.unexplainedMissingTransport.count, 0);
      assert.equal(transportAudit.reconciliation.unexplainedExtraTransport.count, 0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('covers Scenarios 8 & 9: pins cross-tier shared OSM junction nodes across road/rail/path and preserves grade separation through pack, OL decode, and styling', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tkt049-junction-grade-'));
    try {
      const osmDbPath = path.join(tmpDir, 'osm.sqlite');
      const packPath = path.join(tmpDir, 'tkt049-junction-grade.rvmap.sqlite');
      let junctionUtm: [number, number] = [0, 0];
      let railCrossUtm: [number, number] = [0, 0];

      createTransportFixtureOsmStore(osmDbPath, ({ baseE, baseN, defineNode, defineWay }) => {
        // Primary road with nearly collinear intermediate junction node (0.4m offset, smaller than 3m tolerance)
        // shared with a residential road AND a footway, plus a rail crossing shared with a cycleway!
        const pStart = defineNode(301, baseE, baseN);
        const pJunc = defineNode(302, baseE + 250, baseN + 0.4);
        const pEnd = defineNode(303, baseE + 500, baseN);
        junctionUtm = [baseE + 250, baseN + 0.4];

        const resEnd = defineNode(304, baseE + 250, baseN + 160);
        const fwEnd = defineNode(305, baseE + 250, baseN - 90);

        defineWay(3001, [pStart, pJunc, pEnd], { highway: 'primary', name: 'N35 Main' });
        defineWay(3002, [pJunc, resEnd], { highway: 'residential', name: 'Junction Street' });
        defineWay(3003, [pJunc, fwEnd], { highway: 'footway' });

        // Rail line with nearly collinear level crossing node shared with a cycleway
        const railA = defineNode(311, baseE, baseN + 300);
        const railCross = defineNode(312, baseE + 300, baseN + 300.5);
        const railB = defineNode(313, baseE + 600, baseN + 300);
        railCrossUtm = [baseE + 300, baseN + 300.5];
        const cycA = defineNode(314, baseE + 300, baseN + 220);
        const cycB = defineNode(315, baseE + 300, baseN + 380);
        defineWay(3004, [railA, railCross, railB], { railway: 'rail', name: 'Spoorlijn' });
        defineWay(3005, [cycA, railCross, cycB], { highway: 'cycleway', name: 'Overweg Pad' });

        // Grade-separated infrastructure: bridge, tunnel, covered passage, open cutting
        const g0 = defineNode(320, baseE, baseN + 450);
        const g1 = defineNode(321, baseE + 120, baseN + 450);
        defineWay(3010, [g0, g1], { highway: 'residential', bridge: 'yes', layer: '1', name: 'Kanaalbrug' });

        const g2 = defineNode(322, baseE + 200, baseN + 450);
        const g3 = defineNode(323, baseE + 310, baseN + 450);
        defineWay(3011, [g2, g3], { highway: 'cycleway', tunnel: 'yes', layer: '-1', name: 'Fietstunnel' });

        const g4 = defineNode(324, baseE + 360, baseN + 450);
        const g5 = defineNode(325, baseE + 420, baseN + 450);
        defineWay(3012, [g4, g5], { highway: 'footway', covered: 'yes', name: 'Arcade Passage' });

        const g6 = defineNode(326, baseE + 460, baseN + 450);
        const g7 = defineNode(327, baseE + 560, baseN + 450);
        defineWay(3013, [g6, g7], { highway: 'service', cutting: 'yes', name: 'Sunken Access' });
      });

      buildRegionalVectorMapFromOsmStore({
        spatialIndexPath: osmDbPath,
        outPath: packPath,
        preset: 'twente-pilot',
      });

      const store = new RegionalVectorMapSqliteStore(packPath);
      try {
        const primary = store.readDecodedLayerFeatures('transport_primary');
        const local = store.readDecodedLayerFeatures('transport_local');
        const paths = store.readDecodedLayerFeatures('transport_paths');

        // Scenario 8: Pinned junction vertices survive simplification on all intersecting tiers
        const pRoad = primary.find((f) => f.id === 'osm:way:3001')!;
        const pCoords = pRoad.coords as [number, number][];
        assert.equal(pCoords.length, 3, 'Primary road must keep pinned intermediate junction node');
        assert.ok(
          Math.hypot(pCoords[1][0] - junctionUtm[0], pCoords[1][1] - junctionUtm[1]) <=
            RVMAP_QUANTIZED_ANCHOR_TOLERANCE_METERS
        );

        const railLine = primary.find((f) => f.id === 'osm:way:3004')!;
        const rCoords = railLine.coords as [number, number][];
        assert.equal(rCoords.length, 3, 'Rail line must keep pinned crossing node shared with cycleway');
        assert.ok(
          Math.hypot(rCoords[1][0] - railCrossUtm[0], rCoords[1][1] - railCrossUtm[1]) <=
            RVMAP_QUANTIZED_ANCHOR_TOLERANCE_METERS
        );

        // Scenario 9: Grade separation metadata preserved in decoded pack AND compact OL features
        const bridge = local.find((f) => f.id === 'osm:way:3010')!;
        assert.equal(bridge.tags?.placement, 'elevated');
        assert.equal(bridge.tags?.layer, '1');

        const tunnel = paths.find((f) => f.id === 'osm:way:3011')!;
        assert.equal(tunnel.tags?.placement, 'underground_tunnel');
        assert.equal(tunnel.tags?.layer, '-1');

        const covered = paths.find((f) => f.id === 'osm:way:3012')!;
        assert.equal(covered.tags?.placement, 'covered_passage');

        const cutting = local.find((f) => f.id === 'osm:way:3013')!;
        assert.equal(cutting.tags?.placement, 'open_cutting');

        // Verify compact OL decode exposes placement & numeric layer
        ensureUtm32NOlProjection();
        const localChunks = store.listLayerChunks('transport_local');
        const olLocalFeats = localChunks.flatMap((c) => {
          const enc = store.readEncodedLayerChunkPayload('transport_local', c[0], c[1]);
          return decodeEncodedPayloadToOlFeatures(enc, { compact: true }).features;
        });
        const olBridge = olLocalFeats.find((f) => f.getId() === 'osm:way:3010');
        assert.ok(olBridge, 'Bridge OL feature decoded');
        assert.equal(olBridge.get('placement'), 'elevated');
        assert.equal(olBridge.get('layer'), 1);

        const pathChunks = store.listLayerChunks('transport_paths');
        const olPathFeats = pathChunks.flatMap((c) => {
          const enc = store.readEncodedLayerChunkPayload('transport_paths', c[0], c[1]);
          return decodeEncodedPayloadToOlFeatures(enc, { compact: true }).features;
        });
        const olTunnel = olPathFeats.find((f) => f.getId() === 'osm:way:3011');
        assert.ok(olTunnel, 'Tunnel OL feature decoded');
        assert.equal(olTunnel.get('placement'), 'underground_tunnel');
        assert.equal(olTunnel.get('layer'), -1);

        // Verify OL styling differentiates bridge > surface > tunnel in zIndex & stroke casing/dashing
        const surfaceRes = new Feature({
          geometry: new LineString([[0, 0], [100, 0]]),
          kind: 'residential',
        });
        const bridgeStyle = styleTransportFeature(olBridge, 3);
        const surfaceStyle = styleTransportFeature(surfaceRes, 3);
        const tunnelStyle = styleTransportFeature(olTunnel, 3);

        assert.ok(Array.isArray(bridgeStyle) && bridgeStyle.length === 2, 'Bridge must render with abutment casing + deck');
        const bridgeDeckZ = bridgeStyle[1].getZIndex() ?? 0;
        const surfaceZ = (Array.isArray(surfaceStyle) ? surfaceStyle[0] : surfaceStyle)!.getZIndex() ?? 0;
        const tunnelZ = (Array.isArray(tunnelStyle) ? tunnelStyle[0] : tunnelStyle)!.getZIndex() ?? 0;
        assert.ok(bridgeDeckZ > surfaceZ, `Bridge zIndex (${bridgeDeckZ}) must exceed surface (${surfaceZ})`);
        assert.ok(tunnelZ < surfaceZ, `Tunnel zIndex (${tunnelZ}) must be lower than surface (${surfaceZ})`);
        const tunnelLineDash = (Array.isArray(tunnelStyle) ? tunnelStyle[0] : tunnelStyle)!.getStroke()?.getLineDash();
        assert.ok(Array.isArray(tunnelLineDash) && tunnelLineDash.length > 0, 'Tunnel must use dashed stroke');

        // Verify style memoization
        assert.strictEqual(styleTransportFeature(olBridge, 3), bridgeStyle);
      } finally {
        store.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('covers Scenarios 10, 11 & 12: extent-aware chunked transport seams, progressive 4-tier zoom thresholds (buildings unchanged), combined cross-layer residency eviction, and zoom-out release', async () => {
    // Scenario 11: verify layer resolution thresholds & unchanged building thresholds
    assert.equal(REGIONAL_VECTOR_LAYER_SPEC_BY_ID.transport_primary.maxResolutionMetersPerPx, null);
    assert.equal(REGIONAL_VECTOR_LAYER_SPEC_BY_ID.transport_secondary.maxResolutionMetersPerPx, 28);
    assert.equal(REGIONAL_VECTOR_LAYER_SPEC_BY_ID.transport_local.maxResolutionMetersPerPx, 14);
    assert.equal(REGIONAL_VECTOR_LAYER_SPEC_BY_ID.transport_paths.maxResolutionMetersPerPx, 6);
    assert.equal(REGIONAL_VECTOR_LAYER_SPEC_BY_ID.buildings_major.maxResolutionMetersPerPx, 14);
    assert.equal(REGIONAL_VECTOR_LAYER_SPEC_BY_ID.buildings_detail.maxResolutionMetersPerPx, 6);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tkt049-chunk-lifecycle-'));
    try {
      const osmDbPath = path.join(tmpDir, 'osm.sqlite');
      const packPath = path.join(tmpDir, 'tkt049-chunk-lifecycle.rvmap.sqlite');
      let seamEVal = 0;
      let seamNVal = 0;

      createTransportFixtureOsmStore(osmDbPath, ({ seamE, seamN, defineNode, defineWay }) => {
        seamEVal = seamE;
        seamNVal = seamN;
        // Scenario 10: Long residential road & cycleway straddling the exact 4,096 m chunk seam
        // Anchor is east of seam (seamE + 150), while tail extends 350 m west into the neighbor chunk!
        const r0 = defineNode(401, seamE - 350, seamN + 500);
        const r1 = defineNode(402, seamE + 150, seamN + 500);
        const r2 = defineNode(403, seamE + 650, seamN + 500);
        defineWay(4001, [r0, r1, r2], { highway: 'residential', name: 'Boundary Boulevard' });

        const c0 = defineNode(404, seamE - 320, seamN + 540);
        const c1 = defineNode(405, seamE + 140, seamN + 540);
        const c2 = defineNode(406, seamE + 620, seamN + 540);
        defineWay(4002, [c0, c1, c2], { highway: 'cycleway', name: 'Boundary Bikeway' });

        // Additional distinct chunks (east + north) across all 3 chunked layers to test combined cross-layer eviction!
        let nid = 500;
        let wid = 4100;
        const offsets: Array<[number, number]> = [
          [500, 500],
          [4600, 500],
          [500, 4600],
          [4600, 4600],
        ];
        for (const [dx, dy] of offsets) {
          const b0 = defineNode(nid++, seamE + dx, seamN + dy);
          const b1 = defineNode(nid++, seamE + dx + 14, seamN + dy);
          const b2 = defineNode(nid++, seamE + dx + 14, seamN + dy + 10);
          const b3 = defineNode(nid++, seamE + dx, seamN + dy + 10);
          defineWay(wid++, [b0, b1, b2, b3, b0], { building: 'house' });

          const s0 = defineNode(nid++, seamE + dx + 30, seamN + dy);
          const s1 = defineNode(nid++, seamE + dx + 110, seamN + dy);
          defineWay(wid++, [s0, s1], { highway: 'residential' });

          const p0 = defineNode(nid++, seamE + dx + 30, seamN + dy + 25);
          const p1 = defineNode(nid++, seamE + dx + 90, seamN + dy + 25);
          defineWay(wid++, [p0, p1], { highway: 'footway' });
        }
      });

      buildRegionalVectorMapFromOsmStore({
        spatialIndexPath: osmDbPath,
        outPath: packPath,
        preset: 'twente-pilot',
      });

      const store = new RegionalVectorMapSqliteStore(packPath);
      try {
        const localFeats = store.readDecodedLayerFeatures('transport_local');
        const pathFeats = store.readDecodedLayerFeatures('transport_paths');
        // Single chunk ownership -> zero duplication
        assert.equal(localFeats.filter((f) => f.id === 'osm:way:4001').length, 1);
        assert.equal(pathFeats.filter((f) => f.id === 'osm:way:4002').length, 1);

        const manifest: RegionalVectorMapManifest = {
          available: true,
          sourceKind: 'sqlite_pack',
          packPath,
          fileSizeBytes: store.getFileSizeBytes(),
          metadata: store.getMetadata(),
          layers: store.listManifestLayers('/api/regional-map'),
        };

        // Verify 8-tuple extent bounds cover the straddling west tail
        const localManifest = manifest.layers.find((l) => l.layerId === 'transport_local')!;
        const ownerChunk = utmToRegionalChunkCoord(seamEVal + 150, seamNVal + 500);
        const ownerTuple = localManifest.availableChunks?.find(
          (t) => t[0] === ownerChunk.cx && t[1] === ownerChunk.cy
        );
        assert.ok(ownerTuple && ownerTuple.length === 8, 'transport_local chunk descriptor must be an 8-tuple');
        const parsedOwner = parseRegionalChunkIndexTuple(ownerTuple, RVMAP_DEFAULT_CHUNK_SIZE_METERS);
        assert.equal(parsedOwner.hasActualBounds, true);
        assert.ok(parsedOwner.bounds.minEasting <= seamEVal - 349, 'Extent-aware chunk minEasting must cover west tail');

        // Lifecycle test: viewport touching ONLY the straddling tail west of seamE discovers ownerChunk!
        const residentByLayer = new Map<RegionalVectorLayerId, Set<string>>([
          ['buildings_detail', new Set()],
          ['transport_local', new Set()],
          ['transport_paths', new Set()],
        ]);
        const ctrl = new RegionalLayerLifecycleController<RegionalVectorFeature[]>({
          manifest,
          maxLoadedChunksPerLayer: 12,
          maxTotalLoadedChunks: 5,
          maxTotalLoadedFeatures: 5000,
          maxTotalEstimatedBytes: 10 * 1024 * 1024,
          inactiveChunkReleaseGraceMs: 25,
          fetchLayerPayload: async (url, layerId) => {
            const m = /chunks\/(-?\d+)\/(-?\d+)$/.exec(url);
            if (m) {
              return store.readEncodedLayerChunkPayload(layerId, Number(m[1]), Number(m[2]));
            }
            return store.readEncodedLayerPayload(layerId);
          },
          convertFeatures: (decoded) => decoded,
          commitLayer: () => {},
          commitLayerChunk: (layerId, key) => {
            residentByLayer.get(layerId)?.add(key);
          },
          evictLayerChunk: (layerId, key) => {
            residentByLayer.get(layerId)?.delete(key);
          },
        });

        try {
          const tailBox = {
            minEasting: seamEVal - 340,
            maxEasting: seamEVal - 200,
            minNorthing: seamNVal + 480,
            maxNorthing: seamNVal + 560,
          };

          // Resolution 20 m/px (municipality): transport_local & transport_paths stay unloaded!
          await ctrl.ensureForViewport(20, tailBox);
          assert.equal(residentByLayer.get('transport_local')!.size, 0);
          assert.equal(residentByLayer.get('transport_paths')!.size, 0);
          assert.equal(residentByLayer.get('buildings_detail')!.size, 0);

          // Resolution 10 m/px (neighbourhood): transport_local loads ownerChunk via extent bounds; transport_paths & buildings_detail stay unloaded!
          await ctrl.ensureForViewport(10, tailBox);
          const ownerKey = formatRegionalChunkKey(ownerChunk.cx, ownerChunk.cy);
          assert.ok(residentByLayer.get('transport_local')!.has(ownerKey), 'Straddling residential street chunk discovered at <= 14 m/px');
          assert.equal(residentByLayer.get('transport_paths')!.size, 0, 'transport_paths stays unloaded at 10 m/px');
          assert.equal(residentByLayer.get('buildings_detail')!.size, 0, 'buildings_detail stays unloaded at 10 m/px');

          // Resolution 3 m/px (close neighbourhood): transport_paths ALSO discovers straddling ownerChunk!
          await ctrl.ensureForViewport(3, tailBox);
          assert.ok(residentByLayer.get('transport_paths')!.has(ownerKey), 'Straddling cycleway chunk discovered at <= 6 m/px');

          // Scenario 12: Visit 4 separate chunks at 3 m/px (3 layers × 4 chunks = 12 chunks total if unbounded),
          // verifying combined budget `maxTotalLoadedChunks: 5` evicts LRU chunks while strictly protecting all 3 active chunks!
          const visitCenters: Array<[number, number]> = [
            [seamEVal + 500, seamNVal + 500],
            [seamEVal + 4600, seamNVal + 500],
            [seamEVal + 500, seamNVal + 4600],
            [seamEVal + 4600, seamNVal + 4600],
          ];
          for (const [cxE, cyN] of visitCenters) {
            await ctrl.ensureForViewport(3, {
              minEasting: cxE - 80,
              maxEasting: cxE + 80,
              minNorthing: cyN - 80,
              maxNorthing: cyN + 80,
            });
            const totalLoaded =
              residentByLayer.get('buildings_detail')!.size +
              residentByLayer.get('transport_local')!.size +
              residentByLayer.get('transport_paths')!.size;
            assert.ok(totalLoaded <= 5, `Combined loaded chunks (${totalLoaded}) must respect maxTotalLoadedChunks=5`);
            const activeCoord = utmToRegionalChunkCoord(cxE, cyN);
            const activeKey = formatRegionalChunkKey(activeCoord.cx, activeCoord.cy);
            assert.ok(residentByLayer.get('buildings_detail')!.has(activeKey), 'Active buildings_detail chunk protected');
            assert.ok(residentByLayer.get('transport_local')!.has(activeKey), 'Active transport_local chunk protected');
            assert.ok(residentByLayer.get('transport_paths')!.has(activeKey), 'Active transport_paths chunk protected');
          }

          // Zoom out to overview (> 14 m/px) and wait past release grace period -> ALL 3 chunked layers release to 0!
          await ctrl.ensureForViewport(35, {
            minEasting: seamEVal - 1000,
            maxEasting: seamEVal + 6000,
            minNorthing: seamNVal - 1000,
            maxNorthing: seamNVal + 6000,
          });
          await new Promise((r) => setTimeout(r, 60));
          assert.equal(residentByLayer.get('buildings_detail')!.size, 0, 'buildings_detail released on zoom-out');
          assert.equal(residentByLayer.get('transport_local')!.size, 0, 'transport_local released on zoom-out');
          assert.equal(residentByLayer.get('transport_paths')!.size, 0, 'transport_paths released on zoom-out');
        } finally {
          ctrl.dispose();
        }
      } finally {
        store.close();
      }

      // Completeness check confirms 0 chunk extent violations on both buildings and transport
      const transportAudit = auditRegionalTransportCompleteness(osmDbPath, packPath);
      assert.equal(transportAudit.reconciliation.reconciledCleanly, true);
      assert.equal(transportAudit.reconciliation.chunkExtentViolations.count, 0);
      const bldgAudit = auditRegionalBuildingCompleteness(osmDbPath, packPath);
      assert.equal(bldgAudit.reconciliation.reconciledCleanly, true);
      assert.equal(bldgAudit.reconciliation.chunkExtentViolations.count, 0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('covers Scenario 14: maintains full read, integrity, HTTP, and lifecycle compatibility with authentic 8-layer RVMAP1 v1.3.0 packs', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tkt049-v13-compat-'));
    try {
      const legacyPackPath = path.join(tmpDir, 'legacy-v13.rvmap.sqlite');
      const { metadata, featuresByLayer } = buildSyntheticRegionalVectorMapDataset('twente-pilot');
      const v13Meta = {
        ...metadata,
        schemaVersion: '1.3.0',
        builderVersion: '1.3.0-tkt048',
      };
      const v13LayerIds: RegionalVectorLayerId[] = [
        'extract_boundary',
        'land_water_overview',
        'transport_primary',
        'settlements_major',
        'transport_secondary',
        'settlements_minor',
        'buildings_major',
        'buildings_detail',
      ];

      const db = new DatabaseSync(legacyPackPath);
      try {
        db.exec(`
          CREATE TABLE metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
          CREATE TABLE layers (
            layer_id TEXT PRIMARY KEY,
            tier TEXT NOT NULL,
            encoding TEXT NOT NULL,
            feature_count INTEGER NOT NULL,
            vertex_count INTEGER NOT NULL,
            raw_bytes INTEGER NOT NULL,
            compressed_bytes INTEGER NOT NULL,
            sha256 TEXT NOT NULL,
            payload BLOB NOT NULL
          );
          CREATE TABLE layer_chunks (
            layer_id TEXT NOT NULL,
            cx INTEGER NOT NULL,
            cy INTEGER NOT NULL,
            encoding TEXT NOT NULL,
            feature_count INTEGER NOT NULL,
            vertex_count INTEGER NOT NULL,
            raw_bytes INTEGER NOT NULL,
            compressed_bytes INTEGER NOT NULL,
            sha256 TEXT NOT NULL,
            min_easting REAL,
            min_northing REAL,
            max_easting REAL,
            max_northing REAL,
            payload BLOB NOT NULL,
            PRIMARY KEY (layer_id, cx, cy)
          );
        `);

        const insLayer = db.prepare(
          `INSERT INTO layers (layer_id, tier, encoding, feature_count, vertex_count, raw_bytes, compressed_bytes, sha256, payload)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        );
        const insChunk = db.prepare(
          `INSERT INTO layer_chunks (layer_id, cx, cy, encoding, feature_count, vertex_count, raw_bytes, compressed_bytes, sha256, min_easting, min_northing, max_easting, max_northing, payload)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        );

        const layerStats: Array<Record<string, unknown>> = [];
        for (const layerId of v13LayerIds) {
          const spec = REGIONAL_VECTOR_LAYER_SPEC_BY_ID[layerId];
          const feats = featuresByLayer[layerId] ?? [];
          if (spec.deliveryMode === 'chunked') {
            const chunkSize = spec.chunkSizeMeters ?? RVMAP_DEFAULT_CHUNK_SIZE_METERS;
            const byChunk = new Map<string, { cx: number; cy: number; feats: RegionalVectorFeature[] }>();
            for (const f of feats) {
              const { cx, cy } = utmToRegionalChunkCoord(f.anchorUtm[0], f.anchorUtm[1], chunkSize);
              const k = `${cx}:${cy}`;
              let bucket = byChunk.get(k);
              if (!bucket) {
                bucket = { cx, cy, feats: [] };
                byChunk.set(k, bucket);
              }
              bucket.feats.push(f);
            }
            let totalRaw = 0;
            let totalComp = 0;
            let totalVerts = 0;
            const hash = crypto.createHash('sha256');
            for (const bucket of byChunk.values()) {
              const enc = encodeRegionalLayerPayload({
                layerId,
                originEasting: v13Meta.originEasting,
                originNorthing: v13Meta.originNorthing,
                features: bucket.feats,
                chunk: { cx: bucket.cx, cy: bucket.cy, chunkSizeMeters: chunkSize },
              });
              const v13Payload = { ...enc.payload, schemaVersion: '1.3.0' };
              const rawBuf = Buffer.from(JSON.stringify(v13Payload), 'utf-8');
              const compBuf = deflateSync(rawBuf);
              const sha = crypto.createHash('sha256').update(rawBuf).digest('hex');
              insChunk.run(
                layerId,
                bucket.cx,
                bucket.cy,
                'json+deflate',
                bucket.feats.length,
                enc.vertexCount,
                rawBuf.byteLength,
                compBuf.byteLength,
                sha,
                bucket.cx * chunkSize,
                bucket.cy * chunkSize,
                (bucket.cx + 1) * chunkSize,
                (bucket.cy + 1) * chunkSize,
                compBuf
              );
              totalRaw += rawBuf.byteLength;
              totalComp += compBuf.byteLength;
              totalVerts += enc.vertexCount;
              hash.update(sha);
            }
            layerStats.push({
              layerId,
              tier: spec.tier,
              deliveryMode: 'chunked',
              chunkSizeMeters: chunkSize,
              chunkCount: byChunk.size,
              featureCount: feats.length,
              vertexCount: totalVerts,
              rawBytes: totalRaw,
              compressedBytes: totalComp,
              sha256: hash.digest('hex'),
            });
          } else {
            const enc = encodeRegionalLayerPayload({
              layerId,
              originEasting: v13Meta.originEasting,
              originNorthing: v13Meta.originNorthing,
              features: feats,
            });
            const v13Payload = { ...enc.payload, schemaVersion: '1.3.0' };
            const rawBuf = Buffer.from(JSON.stringify(v13Payload), 'utf-8');
            const compBuf = deflateSync(rawBuf);
            const sha = crypto.createHash('sha256').update(rawBuf).digest('hex');
            insLayer.run(
              layerId,
              spec.tier,
              'json+deflate',
              feats.length,
              enc.vertexCount,
              rawBuf.byteLength,
              compBuf.byteLength,
              sha,
              compBuf
            );
            layerStats.push({
              layerId,
              tier: spec.tier,
              deliveryMode: 'monolithic',
              chunkSizeMeters: null,
              chunkCount: 0,
              featureCount: feats.length,
              vertexCount: enc.vertexCount,
              rawBytes: rawBuf.byteLength,
              compressedBytes: compBuf.byteLength,
              sha256: sha,
            });
          }
        }

        const insMeta = db.prepare('INSERT INTO metadata (key, value) VALUES (?, ?)');
        for (const [k, v] of [
          ['format', v13Meta.format],
          ['schema_version', '1.3.0'],
          ['region_id', v13Meta.regionId],
          ['snapshot_id', v13Meta.snapshotId],
          ['source_sha256', v13Meta.sourceSha256],
          ['metadata_json', JSON.stringify(v13Meta)],
          ['layer_stats_json', JSON.stringify(layerStats)],
        ] as const) {
          insMeta.run(k, v);
        }
      } finally {
        db.close();
      }

      const store = new RegionalVectorMapSqliteStore(legacyPackPath, { allowSynthetic: true });
      try {
        assert.equal(store.getMetadata().schemaVersion, '1.3.0');
        const integrity = store.verifyAllLayersIntegrity();
        assert.equal(integrity.valid, true, `8-layer v1.3.0 pack must verify cleanly: ${integrity.errors.join('; ')}`);
        assert.equal(integrity.verifiedLayers, 8);

        const manifest: RegionalVectorMapManifest = {
          available: true,
          sourceKind: 'sqlite_pack',
          packPath: legacyPackPath,
          fileSizeBytes: store.getFileSizeBytes(),
          metadata: store.getMetadata(),
          layers: store.listManifestLayers('/api/regional-map'),
        };
        assert.equal(manifest.layers.length, 8);
        const detailLayer = manifest.layers.find((l) => l.layerId === 'buildings_detail')!;
        assert.equal(detailLayer.availableChunks![0].length, 8, 'v1.3.0 chunk descriptor must be 8-tuple');

        // Lifecycle controller never fetches missing transport_local / transport_paths on 8-layer v1.3.0 pack
        const fetchedLayers: RegionalVectorLayerId[] = [];
        const ctrl = new RegionalLayerLifecycleController<RegionalVectorFeature[]>({
          manifest,
          fetchLayerPayload: async (url, layerId) => {
            fetchedLayers.push(layerId);
            const m = /chunks\/(-?\d+)\/(-?\d+)$/.exec(url);
            if (m) return store.readEncodedLayerChunkPayload(layerId, Number(m[1]), Number(m[2]));
            return store.readEncodedLayerPayload(layerId);
          },
          convertFeatures: (decoded) => decoded,
          commitLayer: () => {},
          commitLayerChunk: () => {},
        });
        const [cx0, cy0] = detailLayer.availableChunks![0];
        await ctrl.ensureForViewport(3, {
          minEasting: cx0 * RVMAP_DEFAULT_CHUNK_SIZE_METERS + 50,
          maxEasting: cx0 * RVMAP_DEFAULT_CHUNK_SIZE_METERS + 250,
          minNorthing: cy0 * RVMAP_DEFAULT_CHUNK_SIZE_METERS + 50,
          maxNorthing: cy0 * RVMAP_DEFAULT_CHUNK_SIZE_METERS + 250,
        });
        assert.equal(fetchedLayers.includes('transport_local'), false);
        assert.equal(fetchedLayers.includes('transport_paths'), false);
        assert.equal(fetchedLayers.includes('buildings_detail'), true);
        ctrl.dispose();
      } finally {
        store.close();
      }

      // HTTP handler serves v1.3.0 cleanly with matching header
      const httpCtrl = createRegionalVectorMapHttpHandler({
        packPath: legacyPackPath,
        allowSyntheticFallback: false,
        allowSyntheticPack: true,
      });
      try {
        const headers: Record<string, string> = {};
        let status = 200;
        let body: any = null;
        const mockRes: any = {
          setHeader: (k: string, v: string) => {
            headers[k.toLowerCase()] = String(v);
          },
          status: (s: number) => {
            status = s;
            return mockRes;
          },
          json: (j: any) => {
            body = j;
            return mockRes;
          },
        };
        await httpCtrl.manifestHandler({ headers: {}, query: {} } as any, mockRes);
        assert.equal(status, 200);
        assert.equal(headers['x-rvmap-schema-version'], '1.3.0');
        assert.equal(body.metadata.schemaVersion, '1.3.0');
      } finally {
        httpCtrl.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

// ============================================================================
// TKT-050 — Regional Land and Water Coverage (RVMAP1 v1.5.0)
// ============================================================================

describe('TKT-050 Regional Land and Water Coverage', () => {
  function createEmptyCanonicalOsmStore(dbPath: string): DatabaseSync {
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE nodes (id INTEGER PRIMARY KEY, lon REAL NOT NULL, lat REAL NOT NULL, tags_json TEXT);
      CREATE VIRTUAL TABLE tagged_node_rtree USING rtree(id, min_lon, max_lon, min_lat, max_lat);
      CREATE TABLE ways (id INTEGER PRIMARY KEY, refs_json TEXT NOT NULL, tags_json TEXT);
      CREATE VIRTUAL TABLE way_rtree USING rtree(id, min_lon, max_lon, min_lat, max_lat);
      CREATE TABLE relations (id INTEGER PRIMARY KEY, members_json TEXT NOT NULL, tags_json TEXT);
      CREATE VIRTUAL TABLE relation_rtree USING rtree(id, min_lon, max_lon, min_lat, max_lat);
    `);
    const insMeta = db.prepare('INSERT INTO metadata (key, value) VALUES (?, ?)');
    insMeta.run('schema_version', OVERIJSSEL_INDEX_SCHEMA_VERSION);
    insMeta.run('snapshot_id', OVERIJSSEL_SNAPSHOT_ID);
    insMeta.run('source_sha256', OVERIJSSEL_PBF_EXPECTED_SHA256);
    insMeta.run('osm_timestamp', OVERIJSSEL_OSM_TIMESTAMP_ISO);
    insMeta.run('attribution', OVERIJSSEL_ATTRIBUTION);
    return db;
  }

  function makeUtmStoreHelpers(db: DatabaseSync) {
    const insNode = db.prepare('INSERT INTO nodes (id, lon, lat, tags_json) VALUES (?, ?, ?, ?)');
    const insWay = db.prepare('INSERT INTO ways (id, refs_json, tags_json) VALUES (?, ?, ?)');
    const insWayRt = db.prepare(
      'INSERT INTO way_rtree (id, min_lon, max_lon, min_lat, max_lat) VALUES (?, ?, ?, ?, ?)'
    );
    const insRel = db.prepare('INSERT INTO relations (id, members_json, tags_json) VALUES (?, ?, ?)');
    const insRelRt = db.prepare(
      'INSERT INTO relation_rtree (id, min_lon, max_lon, min_lat, max_lat) VALUES (?, ?, ?, ?, ?)'
    );

    let nextNodeId = 500_000;
    const nodeCache = new Map<string, number>();

    const getOrAddNode = (e: number, n: number): { id: number; lon: number; lat: number } => {
      const key = `${e.toFixed(2)},${n.toFixed(2)}`;
      const [lon, lat] = utm32NToGeo(e, n);
      let id = nodeCache.get(key);
      if (id === undefined) {
        id = nextNodeId++;
        nodeCache.set(key, id);
        insNode.run(id, lon, lat, null);
      }
      return { id, lon, lat };
    };

    const addWay = (wayId: number, utmCoords: [number, number][], tags: Record<string, string>) => {
      const refs: number[] = [];
      let minLon = Infinity;
      let maxLon = -Infinity;
      let minLat = Infinity;
      let maxLat = -Infinity;
      for (const [e, n] of utmCoords) {
        const pt = getOrAddNode(e, n);
        refs.push(pt.id);
        if (pt.lon < minLon) minLon = pt.lon;
        if (pt.lon > maxLon) maxLon = pt.lon;
        if (pt.lat < minLat) minLat = pt.lat;
        if (pt.lat > maxLat) maxLat = pt.lat;
      }
      insWay.run(wayId, JSON.stringify(refs), JSON.stringify(tags));
      insWayRt.run(wayId, minLon, maxLon, minLat, maxLat);
      return { minLon, maxLon, minLat, maxLat };
    };

    const addRelation = (
      relId: number,
      members: Array<{ type: 'way'; ref: number; role: string }>,
      tags: Record<string, string>,
      bboxUtm: [number, number, number, number]
    ) => {
      const [minLon, minLat] = utm32NToGeo(bboxUtm[0], bboxUtm[1]);
      const [maxLon, maxLat] = utm32NToGeo(bboxUtm[2], bboxUtm[3]);
      insRel.run(relId, JSON.stringify(members), JSON.stringify(tags));
      insRelRt.run(relId, minLon, maxLon, minLat, maxLat);
    };

    const rect = (e0: number, n0: number, w: number, h: number): [number, number][] => [
      [e0, n0],
      [e0 + w, n0],
      [e0 + w, n0 + h],
      [e0, n0 + h],
      [e0, n0],
    ];

    return { addWay, addRelation, rect };
  }

  it('covers Scenarios 1-4: classifies physical land, water, linear waterways, intermittent hydrology, buried culverts, and parking vs stalls', () => {
    const validKind = (tags: Record<string, string>, isClosedWay = true) => {
      const r = classifyPhysicalLandOrWater(tags, { isClosedWay });
      assert.ok(r && r.status === 'valid', `Expected valid classification for ${JSON.stringify(tags)}`);
      return r.kind;
    };
    const excludedReason = (tags: Record<string, string>, isClosedWay = true) => {
      const r = classifyPhysicalLandOrWater(tags, { isClosedWay });
      assert.ok(r && r.status === 'excluded', `Expected excluded classification for ${JSON.stringify(tags)}`);
      return r.reason;
    };

    assert.equal(validKind({ natural: 'water' }), 'water_body');
    assert.equal(validKind({ landuse: 'forest' }), 'forest');
    assert.equal(validKind({ landuse: 'farmland' }), 'farmland');
    assert.equal(validKind({ landuse: 'orchard' }), 'orchard');
    assert.equal(validKind({ landuse: 'meadow' }), 'meadow');
    assert.equal(validKind({ landuse: 'grass' }), 'grass');
    assert.equal(validKind({ natural: 'heath' }), 'heath');
    assert.equal(validKind({ natural: 'wetland' }), 'wetland');
    assert.equal(validKind({ landuse: 'quarry' }), 'quarry');
    assert.equal(validKind({ leisure: 'park' }), 'park');
    assert.equal(validKind({ leisure: 'pitch' }), 'pitch');
    assert.equal(validKind({ leisure: 'playground' }), 'playground');
    assert.equal(validKind({ leisure: 'garden' }), 'garden');
    assert.equal(validKind({ landuse: 'cemetery' }), 'cemetery');
    assert.equal(validKind({ landuse: 'allotments' }), 'allotments');
    assert.equal(validKind({ amenity: 'parking' }), 'parking');
    assert.equal(excludedReason({ amenity: 'parking', parking: 'multi-storey' }), 'non_surface_or_stall_parking');
    assert.equal(excludedReason({ amenity: 'parking_space' }), 'non_surface_or_stall_parking');
    assert.equal(excludedReason({ waterway: 'ditch', tunnel: 'culvert' }, false), 'buried_culvert');
    assert.equal(excludedReason({ waterway: 'stream', covered: 'yes' }, false), 'buried_culvert');
    assert.equal(excludedReason({ waterway: 'drain', location: 'underground' }, false), 'buried_culvert');

    const streamRes = classifyPhysicalLandOrWater({ waterway: 'stream', intermittent: 'yes' }, { isClosedWay: false });
    assert.ok(streamRes && streamRes.status === 'valid');
    assert.equal(streamRes.kind, 'waterway_stream');
    assert.equal(streamRes.fixedLayerId, 'water_regional');
    assert.equal(streamRes.intermittent, true);

    const ditchRes = classifyPhysicalLandOrWater({ waterway: 'ditch', seasonal: 'winter' }, { isClosedWay: false });
    assert.ok(ditchRes && ditchRes.status === 'valid');
    assert.equal(ditchRes.kind, 'waterway_ditch');
    assert.equal(ditchRes.fixedLayerId, 'water_detail');
    assert.equal(ditchRes.intermittent, true);

    assert.equal(selectLandWaterPolygonLayerId('land', RVMAP_LAND_OVERVIEW_MIN_AREA_SQM), 'land_water_overview');
    assert.equal(selectLandWaterPolygonLayerId('land', RVMAP_LAND_REGIONAL_MIN_AREA_SQM), 'land_regional');
    assert.equal(selectLandWaterPolygonLayerId('land', RVMAP_LAND_LOCAL_MIN_AREA_SQM), 'land_local');
    assert.equal(selectLandWaterPolygonLayerId('land', 80), 'land_detail');
    assert.equal(selectLandWaterPolygonLayerId('water_body', RVMAP_WATER_OVERVIEW_MIN_AREA_SQM), 'water_overview');
    assert.equal(selectLandWaterPolygonLayerId('water_body', RVMAP_WATER_REGIONAL_MIN_AREA_SQM), 'water_regional');
    assert.equal(selectLandWaterPolygonLayerId('water_body', 250), 'water_detail');
    assert.equal(selectLandWaterPolygonLayerId('water_body', 50), 'water_detail');

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tkt050-s1-4-'));
    try {
      const osmDbPath = path.join(tmpDir, 'osm.sqlite');
      const packPath = path.join(tmpDir, 'pack.rvmap.sqlite');
      const db = createEmptyCanonicalOsmStore(osmDbPath);
      const baseE = 349_500;
      const baseN = 5_792_500;
      try {
        const { addWay, rect } = makeUtmStoreHelpers(db);
        addWay(8101, rect(baseE, baseN, 120, 100), { natural: 'water', name: 'Large Lake' });
        addWay(8102, rect(baseE + 200, baseN, 50, 40), { natural: 'water', name: 'Park Pond' });
        addWay(8103, rect(baseE + 300, baseN, 20, 20), { natural: 'water', water: 'pond' });
        addWay(8104, rect(baseE + 350, baseN, 8, 8), { natural: 'water', water: 'pond' });

        addWay(
          8110,
          [
            [baseE, baseN + 200],
            [baseE + 180, baseN + 205],
          ],
          { waterway: 'stream' }
        );
        addWay(
          8111,
          [
            [baseE, baseN + 240],
            [baseE + 120, baseN + 240],
          ],
          { waterway: 'ditch', intermittent: 'yes' }
        );
        addWay(
          8112,
          [
            [baseE + 120, baseN + 240],
            [baseE + 220, baseN + 240],
          ],
          { waterway: 'drain', seasonal: 'spring' }
        );
        addWay(
          8113,
          [
            [baseE + 220, baseN + 240],
            [baseE + 240, baseN + 240],
          ],
          { waterway: 'ditch', tunnel: 'culvert' }
        );
        addWay(
          8114,
          [
            [baseE + 250, baseN + 240],
            [baseE + 270, baseN + 240],
          ],
          { waterway: 'stream', covered: 'yes' }
        );

        addWay(8120, rect(baseE, baseN + 400, 200, 150), { landuse: 'forest', name: 'Twickel Woods' });
        addWay(8121, rect(baseE + 250, baseN + 400, 200, 150), { landuse: 'farmland' });
        addWay(8122, rect(baseE, baseN + 600, 80, 60), { landuse: 'orchard' });
        addWay(8123, rect(baseE + 100, baseN + 600, 80, 50), { landuse: 'meadow' });
        addWay(8124, rect(baseE + 200, baseN + 600, 70, 50), { natural: 'heath' });
        addWay(8125, rect(baseE + 300, baseN + 600, 70, 50), { natural: 'wetland' });
        addWay(8126, rect(baseE + 400, baseN + 600, 60, 50), { landuse: 'quarry' });
        addWay(8127, rect(baseE, baseN + 720, 30, 25), { leisure: 'park', name: 'Pocket Park' });
        addWay(8128, rect(baseE + 50, baseN + 720, 30, 20), { leisure: 'pitch', sport: 'soccer' });
        addWay(8129, rect(baseE + 100, baseN + 720, 20, 15), { landuse: 'cemetery' });
        addWay(8130, rect(baseE + 140, baseN + 720, 20, 15), { landuse: 'allotments' });
        addWay(8131, rect(baseE + 180, baseN + 720, 25, 20), { amenity: 'parking', surface: 'asphalt' });
        addWay(8132, rect(baseE, baseN + 780, 12, 10), { leisure: 'playground' });
        addWay(8133, rect(baseE + 20, baseN + 780, 10, 10), { leisure: 'garden' });
        addWay(8134, rect(baseE + 40, baseN + 780, 10, 8), { landuse: 'grass' });

        addWay(8140, rect(baseE + 80, baseN + 780, 30, 20), { amenity: 'parking', parking: 'multi-storey' });
        addWay(8141, rect(baseE + 120, baseN + 780, 5, 2.5), { amenity: 'parking_space' });
        addWay(8142, rect(baseE + 140, baseN + 780, 40, 40), { landuse: 'proposed' });
      } finally {
        db.close();
      }

      const built = buildRegionalVectorMapFromOsmStore({
        spatialIndexPath: osmDbPath,
        outPath: packPath,
        preset: 'twente-pilot',
      });

      assert.equal(built.metadata.schemaVersion, RVMAP_SCHEMA_VERSION);
      assert.equal(built.metadata.omittedCounts.buriedCulvertsOmitted, 2);
      assert.equal(built.metadata.omittedCounts.nonSurfaceOrStallParkingOmitted, 2);
      assert.equal(built.metadata.omittedCounts.nonPhysicalLandWaterOmitted, 1);

      const store = new RegionalVectorMapSqliteStore(packPath);
      try {
        const wOverview = store.readDecodedLayerFeatures('water_overview');
        const wRegional = store.readDecodedLayerFeatures('water_regional');
        const wDetail = store.readDecodedLayerFeatures('water_detail');
        const lOverview = store.readDecodedLayerFeatures('land_water_overview');
        const lRegional = store.readDecodedLayerFeatures('land_regional');
        const lLocal = store.readDecodedLayerFeatures('land_local');
        const lDetail = store.readDecodedLayerFeatures('land_detail');

        assert.ok(wOverview.some((f) => f.id === 'osm:way:8101' && f.kind === 'water_body'));
        assert.ok(wRegional.some((f) => f.id === 'osm:way:8102' && f.kind === 'water_body'));
        assert.ok(wRegional.some((f) => f.id === 'osm:way:8110' && f.kind === 'waterway_stream'), 'Unnamed stream MUST be preserved');
        assert.ok(wDetail.some((f) => f.id === 'osm:way:8103' && f.kind === 'water_pond'));
        const microPond = wDetail.find((f) => f.id === 'osm:way:8104');
        assert.ok(microPond && (microPond.areaSqMeters ?? 0) < RVMAP_WATER_LOCAL_STYLE_MIN_AREA_SQM);

        const intermittentDitch = wDetail.find((f) => f.id === 'osm:way:8111');
        assert.ok(intermittentDitch && intermittentDitch.tags?.intermittent === 'yes');
        const seasonalDrain = wDetail.find((f) => f.id === 'osm:way:8112');
        assert.ok(seasonalDrain && seasonalDrain.tags?.intermittent === 'yes');
        assert.ok(!wDetail.some((f) => f.osmId === 8113 || f.osmId === 8114), 'Buried culverts MUST NOT be emitted');

        ensureUtm32NOlProjection();
        const olMicroPond = regionalFeatureToOlFeature(microPond);
        assert.equal(
          styleWaterFeature(olMicroPond, 10),
          undefined,
          'Micro-pond (< 100 m²) must be hidden above 6 m/px'
        );
        const microStyleClose = styleWaterFeature(olMicroPond, 4);
        assert.ok(
          microStyleClose && microStyleClose.getFill() !== null,
          'Micro-pond (< 100 m²) must render at <= 6 m/px'
        );

        const olNormalPond = regionalFeatureToOlFeature(wDetail.find((f) => f.id === 'osm:way:8103')!);
        const normalPondStyle = styleWaterFeature(olNormalPond, 10);
        assert.ok(
          normalPondStyle && normalPondStyle.getFill() !== null,
          'Medium pond (400 m²) must render at <= 14 m/px'
        );

        const olDitch = regionalFeatureToOlFeature(intermittentDitch);
        assert.equal(olDitch.get('intermittent'), 'yes');
        const ditchStroke = styleWaterFeature(olDitch, 4)?.getStroke();
        assert.ok(
          Array.isArray(ditchStroke?.getLineDash()) && (ditchStroke!.getLineDash()!.length ?? 0) > 0,
          'Intermittent waterway must use dashed stroke styling'
        );

        assert.ok(lOverview.some((f) => f.id === 'osm:way:8120' && f.kind === 'forest'));
        assert.ok(lOverview.some((f) => f.id === 'osm:way:8121' && f.kind === 'farmland'));
        assert.ok(lRegional.some((f) => f.id === 'osm:way:8122' && f.kind === 'orchard'));
        assert.ok(lRegional.some((f) => f.id === 'osm:way:8123' && f.kind === 'meadow'));
        assert.ok(lRegional.some((f) => f.id === 'osm:way:8124' && f.kind === 'heath'));
        assert.ok(lRegional.some((f) => f.id === 'osm:way:8125' && f.kind === 'wetland'));
        assert.ok(lRegional.some((f) => f.id === 'osm:way:8126' && f.kind === 'quarry'));
        assert.ok(lLocal.some((f) => f.id === 'osm:way:8127' && f.kind === 'park'));
        assert.ok(lLocal.some((f) => f.id === 'osm:way:8128' && f.kind === 'pitch'));
        assert.ok(lLocal.some((f) => f.id === 'osm:way:8129' && f.kind === 'cemetery'));
        assert.ok(lLocal.some((f) => f.id === 'osm:way:8130' && f.kind === 'allotments'));
        assert.ok(lLocal.some((f) => f.id === 'osm:way:8131' && f.kind === 'parking'));
        assert.ok(lDetail.some((f) => f.id === 'osm:way:8132' && f.kind === 'playground'));
        assert.ok(lDetail.some((f) => f.id === 'osm:way:8133' && f.kind === 'garden'));
        assert.ok(lDetail.some((f) => f.id === 'osm:way:8134' && f.kind === 'grass'));

        const allLandIds = new Set([...lOverview, ...lRegional, ...lLocal, ...lDetail].map((f) => f.osmId));
        assert.equal(allLandIds.has(8140), false, 'Multi-storey parking must not emit surface parking');
        assert.equal(allLandIds.has(8141), false, 'Parking space stall must not emit surface parking');
        assert.equal(allLandIds.has(8142), false, 'Proposed landuse must not emit physical land');
      } finally {
        store.close();
      }

      const audit = auditRegionalLandWaterCompleteness(osmDbPath, packPath);
      assert.equal(audit.reconciliation.reconciledCleanly, true);
      assert.equal(audit.reconciliation.unexplainedMissingLandWater.count, 0);
      assert.equal(audit.reconciliation.unexplainedExtraLandWater.count, 0);
      assert.equal(audit.reconciliation.duplicateLandWaterFeatureIds.count, 0);
      assert.equal(audit.reconciliation.chunkExtentViolations.count, 0);
      assert.equal(audit.accountedExclusions.buriedCulvertsOmitted, 2);
      assert.equal(audit.accountedExclusions.nonSurfaceOrStallParkingOmitted, 2);
      assert.equal(audit.accountedExclusions.nonPhysicalLifecycleOmitted, 1);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('covers Scenario 5: enforces deterministic intra-layer and cross-layer drawing order (broad landuse < ground cover < paved civic < water < transport < buildings)', () => {
    const mkPolyFeat = (kind: string, layerId: string) =>
      new Feature({
        geometry: new Polygon([
          [
            [0, 0],
            [20, 0],
            [20, 20],
            [0, 20],
            [0, 0],
          ],
        ]),
        kind,
        layerId,
        areaSqMeters: 400,
      });

    const builtUpZ = styleLandWaterFeature(mkPolyFeat('built_up', 'land_local'), 5).getZIndex() ?? 0;
    const farmlandZ = styleLandWaterFeature(mkPolyFeat('farmland', 'land_local'), 5).getZIndex() ?? 0;
    const parkZ = styleLandWaterFeature(mkPolyFeat('park', 'land_local'), 5).getZIndex() ?? 0;
    const forestZ = styleLandWaterFeature(mkPolyFeat('forest', 'land_local'), 5).getZIndex() ?? 0;
    const pitchZ = styleLandWaterFeature(mkPolyFeat('pitch', 'land_local'), 5).getZIndex() ?? 0;
    const parkingZ = styleLandWaterFeature(mkPolyFeat('parking', 'land_local'), 5).getZIndex() ?? 0;
    const waterBodyZ = styleWaterFeature(mkPolyFeat('water_body', 'water_overview'), 5).getZIndex() ?? 0;
    const waterwayZ =
      styleWaterFeature(
        new Feature({
          geometry: new LineString([
            [0, 0],
            [20, 0],
          ]),
          kind: 'waterway_stream',
          layerId: 'water_regional',
        }),
        5
      ).getZIndex() ?? 0;

    assert.ok(builtUpZ < parkZ, `Broad built_up (${builtUpZ}) must draw beneath park (${parkZ})`);
    assert.ok(farmlandZ < forestZ, `Broad farmland (${farmlandZ}) must draw beneath forest (${forestZ})`);
    assert.ok(parkZ < pitchZ, `Park (${parkZ}) must draw beneath sports pitch (${pitchZ})`);
    assert.ok(pitchZ < parkingZ, `Ground cover pitch (${pitchZ}) must draw beneath paved surface parking (${parkingZ})`);
    assert.ok(parkingZ < waterBodyZ, `Land/paved (${parkingZ}) must have lower intra-layer zIndex than water body (${waterBodyZ})`);
    assert.ok(waterBodyZ < waterwayZ, `Water body (${waterBodyZ}) must draw beneath linear waterways (${waterwayZ})`);

    const idx = (id: RegionalVectorLayerId) => REGIONAL_VECTOR_LAYER_IDS.indexOf(id);
    assert.ok(idx('land_water_overview') < idx('land_regional'));
    assert.ok(idx('land_regional') < idx('land_local'));
    assert.ok(idx('land_local') < idx('land_detail'));
    assert.ok(idx('land_detail') < idx('water_overview'));
    assert.ok(idx('water_overview') < idx('water_regional'));
    assert.ok(idx('water_regional') < idx('water_detail'));
    assert.ok(idx('water_detail') < idx('transport_paths'));
    assert.ok(idx('transport_primary') < idx('buildings_major'));
    assert.ok(idx('buildings_major') < idx('buildings_detail'));
  });

  it('covers Scenarios 6-9: multipolygon islands (>= 4 m²), disconnected outers, outer-way deduplication, outer-only inheritance, fenced parks, and topology-safe simplification', () => {
    const bowtie: [number, number][] = [
      [0, 0],
      [20, 20],
      [20, 0],
      [0, 20],
      [0, 0],
    ];
    const invalidRes = simplifyLandWaterPolygonSafelyUtm(bowtie, [], 1.0);
    assert.equal(invalidRes, null, 'Self-intersecting bowtie outer must return null');

    const narrowOuter: [number, number][] = [
      [0, 0],
      [20, 0],
      [20, 10],
      [15, 10],
      [14, 1.5],
      [6, 1.5],
      [5, 10],
      [0, 10],
      [0, 0],
    ];
    const safeRes = simplifyLandWaterPolygonSafelyUtm(narrowOuter, [], 8.0);
    assert.ok(safeRes !== null && safeRes.outer.length >= 4);

    const goodOuter: [number, number][] = [
      [0, 0],
      [100, 0],
      [100, 100],
      [0, 100],
      [0, 0],
    ];
    const badInner: [number, number][] = [
      [20, 20],
      [60, 60],
      [60, 20],
      [20, 60],
      [20, 20],
    ];
    const rescued = simplifyLandWaterPolygonSafelyUtm(goodOuter, [badInner], 1.0);
    assert.ok(rescued !== null);
    assert.equal(rescued.holes.length, 0, 'Malformed inner ring must be discarded while preserving valid outer');
    assert.equal(rescued.droppedMalformedHoles, 1);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tkt050-s6-9-'));
    try {
      const osmDbPath = path.join(tmpDir, 'osm.sqlite');
      const packPath = path.join(tmpDir, 'pack.rvmap.sqlite');
      const db = createEmptyCanonicalOsmStore(osmDbPath);
      const baseE = 350_000;
      const baseN = 5_793_000;
      try {
        const { addWay, addRelation, rect } = makeUtmStoreHelpers(db);

        addWay(82011, rect(baseE, baseN, 60, 60), { natural: 'water', name: 'Dup Outer Pond' });
        addWay(82012, rect(baseE + 10, baseN + 10, 5, 5), {});
        addWay(82013, rect(baseE + 40, baseN + 40, 1.5, 1.5), {});
        addWay(82014, rect(baseE + 80, baseN, 20, 20), {});
        addRelation(
          8201,
          [
            { type: 'way', ref: 82011, role: 'outer' },
            { type: 'way', ref: 82012, role: 'inner' },
            { type: 'way', ref: 82013, role: 'inner' },
            { type: 'way', ref: 82014, role: 'outer' },
          ],
          { type: 'multipolygon', natural: 'water', name: 'Twin Island Pond' },
          [baseE - 5, baseN - 5, baseE + 110, baseN + 70]
        );

        addWay(82021, rect(baseE, baseN + 120, 80, 60), { landuse: 'forest', name: 'Outer-Tagged Woods' });
        addWay(82022, rect(baseE + 20, baseN + 135, 10, 10), {});
        addRelation(
          8202,
          [
            { type: 'way', ref: 82021, role: 'outer' },
            { type: 'way', ref: 82022, role: 'inner' },
          ],
          { type: 'multipolygon' },
          [baseE - 5, baseN + 115, baseE + 85, baseN + 185]
        );

        addWay(8203, rect(baseE + 150, baseN + 120, 40, 30), {
          barrier: 'fence',
          leisure: 'park',
          name: 'Fenced Dog Park',
        });

        addWay(8204, rect(baseE + 210, baseN + 120, 30, 20), { barrier: 'fence' });

        // Asymmetric self-intersecting figure-8 polygon (net area > 1 m² so it reaches topology validation)
        addWay(
          8205,
          [
            [baseE + 260, baseN + 120],
            [baseE + 310, baseN + 120],
            [baseE + 270, baseN + 160],
            [baseE + 290, baseN + 160],
            [baseE + 260, baseN + 120],
          ],
          { landuse: 'grass' }
        );
      } finally {
        db.close();
      }

      const built = buildRegionalVectorMapFromOsmStore({
        spatialIndexPath: osmDbPath,
        outPath: packPath,
        preset: 'twente-pilot',
      });

      assert.equal(built.metadata.omittedCounts.smallHolesOmitted, 1, 'Only < 4 m² sliver hole should be omitted');
      assert.equal(built.metadata.omittedCounts.landWaterTopologyRejected, 1, 'Self-intersecting bowtie must be rejected');

      const store = new RegionalVectorMapSqliteStore(packPath);
      try {
        const wRegional = store.readDecodedLayerFeatures('water_regional');
        const wAll = [
          ...store.readDecodedLayerFeatures('water_overview'),
          ...wRegional,
          ...store.readDecodedLayerFeatures('water_detail'),
        ];
        const rel8201 = wRegional.find((f) => f.id === 'osm:relation:8201');
        assert.ok(rel8201, 'Relation 8201 (~3,975 m²) must be in water_regional');
        assert.equal(rel8201.geomType, 'MultiPolygon');
        const coords8201 = rel8201.coords as [number, number][][][];
        assert.equal(coords8201.length, 2, 'Both disconnected outers must be preserved');
        assert.equal(coords8201[0].length, 2, '25 m² island hole must be retained; 2.25 m² hole omitted');
        assert.equal(
          wAll.some((f) => f.id === 'osm:way:82011'),
          false,
          'Duplicate outer way 82011 MUST NOT emit standalone'
        );

        const lRegional = store.readDecodedLayerFeatures('land_regional');
        const lLocal = store.readDecodedLayerFeatures('land_local');
        const allLand = [
          ...store.readDecodedLayerFeatures('land_water_overview'),
          ...lRegional,
          ...lLocal,
          ...store.readDecodedLayerFeatures('land_detail'),
        ];
        const rel8202 = lRegional.find((f) => f.id === 'osm:relation:8202');
        assert.ok(rel8202 && rel8202.kind === 'forest', 'Outer-only-tagged forest multipolygon must inherit forest');
        assert.equal((rel8202.coords as [number, number][][]).length, 2, '100 m² clearing hole retained');
        assert.equal(allLand.some((f) => f.id === 'osm:way:82021'), false, 'Outer way 82021 must not duplicate');

        assert.ok(lLocal.some((f) => f.id === 'osm:way:8203' && f.kind === 'park'), 'Fenced park MUST be preserved');
        assert.equal(allLand.some((f) => f.id === 'osm:way:8204'), false, 'Bare fence must not emit');
        assert.equal(allLand.some((f) => f.id === 'osm:way:8205'), false, 'Self-intersecting bowtie must not emit');
      } finally {
        store.close();
      }

      const audit = auditRegionalLandWaterCompleteness(osmDbPath, packPath);
      assert.equal(audit.reconciliation.reconciledCleanly, true);
      assert.equal(audit.reconciliation.duplicateLandWaterFeatureIds.count, 0);
      assert.equal(audit.accountedExclusions.suppressedLandWaterOuterWays, 2);
      assert.equal(audit.accountedExclusions.invalidSourceTopologyOmitted, 1);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('covers Scenarios 10-12: progressive visibility thresholds (buildings & transport unchanged), extent-aware 4,096 m land/water chunk seams, combined 6-layer residency budgets, and zoom-out release', async () => {
    assert.equal(REGIONAL_VECTOR_LAYER_SPEC_BY_ID.land_water_overview.maxResolutionMetersPerPx, null);
    assert.equal(REGIONAL_VECTOR_LAYER_SPEC_BY_ID.land_regional.maxResolutionMetersPerPx, 28);
    assert.equal(REGIONAL_VECTOR_LAYER_SPEC_BY_ID.land_local.maxResolutionMetersPerPx, 14);
    assert.equal(REGIONAL_VECTOR_LAYER_SPEC_BY_ID.land_detail.maxResolutionMetersPerPx, 6);
    assert.equal(REGIONAL_VECTOR_LAYER_SPEC_BY_ID.water_overview.maxResolutionMetersPerPx, null);
    assert.equal(REGIONAL_VECTOR_LAYER_SPEC_BY_ID.water_regional.maxResolutionMetersPerPx, 28);
    assert.equal(REGIONAL_VECTOR_LAYER_SPEC_BY_ID.water_detail.maxResolutionMetersPerPx, 14);

    assert.equal(REGIONAL_VECTOR_LAYER_SPEC_BY_ID.buildings_major.maxResolutionMetersPerPx, 14);
    assert.equal(REGIONAL_VECTOR_LAYER_SPEC_BY_ID.buildings_detail.maxResolutionMetersPerPx, 6);
    assert.equal(REGIONAL_VECTOR_LAYER_SPEC_BY_ID.transport_primary.maxResolutionMetersPerPx, null);
    assert.equal(REGIONAL_VECTOR_LAYER_SPEC_BY_ID.transport_secondary.maxResolutionMetersPerPx, 28);
    assert.equal(REGIONAL_VECTOR_LAYER_SPEC_BY_ID.transport_local.maxResolutionMetersPerPx, 14);
    assert.equal(REGIONAL_VECTOR_LAYER_SPEC_BY_ID.transport_paths.maxResolutionMetersPerPx, 6);

    assert.equal(REGIONAL_DEFAULT_MEMORY_POLICY.maxTotalLoadedChunks, 42);
    assert.equal(REGIONAL_DEFAULT_MEMORY_POLICY.maxTotalLoadedFeatures, 110_000);
    assert.equal(REGIONAL_DEFAULT_MEMORY_POLICY.maxTotalEstimatedBytes, 96 * 1024 * 1024);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tkt050-s10-12-'));
    try {
      const osmDbPath = path.join(tmpDir, 'osm.sqlite');
      const packPath = path.join(tmpDir, 'pack.rvmap.sqlite');
      const db = createEmptyCanonicalOsmStore(osmDbPath);
      const seamE = 85 * RVMAP_DEFAULT_CHUNK_SIZE_METERS;
      const seamN = 1414 * RVMAP_DEFAULT_CHUNK_SIZE_METERS;
      try {
        const { addWay, rect } = makeUtmStoreHelpers(db);
        addWay(8301, rect(seamE - 120, seamN + 50, 240, 150), { landuse: 'forest' });
        addWay(8302, rect(seamE - 90, seamN + 300, 150, 12), { leisure: 'park', name: 'Seam Park' });
        addWay(8303, rect(seamE - 40, seamN + 350, 60, 3), { landuse: 'grass' });
        addWay(
          8304,
          [
            [seamE - 600, seamN + 400],
            [seamE - 200, seamN + 410],
            [seamE + 400, seamN + 400],
          ],
          { waterway: 'ditch' }
        );
        for (let i = 0; i < 3; i++) {
          const ce = seamE + (i + 1) * RVMAP_DEFAULT_CHUNK_SIZE_METERS + 200;
          addWay(8310 + i, rect(ce, seamN + 200, 30, 20), { leisure: 'park' });
          addWay(8320 + i, rect(ce, seamN + 260, 10, 10), { leisure: 'garden' });
          addWay(
            8330 + i,
            [
              [ce, seamN + 300],
              [ce + 80, seamN + 300],
            ],
            { waterway: 'ditch' }
          );
        }
      } finally {
        db.close();
      }

      buildRegionalVectorMapFromOsmStore({
        spatialIndexPath: osmDbPath,
        outPath: packPath,
        preset: 'twente-pilot',
      });

      const store = new RegionalVectorMapSqliteStore(packPath);
      try {
        const manifest: RegionalVectorMapManifest = {
          available: true,
          sourceKind: 'sqlite_pack',
          packPath,
          fileSizeBytes: store.getFileSizeBytes(),
          metadata: store.getMetadata(),
          layers: store.listManifestLayers('/api/regional-map'),
        };

        const residentByLayer = new Map<RegionalVectorLayerId, Set<string>>();
        for (const id of REGIONAL_VECTOR_LAYER_IDS) residentByLayer.set(id, new Set());
        const ctrl = new RegionalLayerLifecycleController<RegionalVectorFeature[]>({
          manifest,
          maxTotalLoadedChunks: 6,
          maxLoadedChunksPerLayer: 4,
          inactiveChunkReleaseGraceMs: 25,
          fetchLayerPayload: async (url, layerId) => {
            const m = /chunks\/(-?\d+)\/(-?\d+)$/.exec(url);
            if (m) return store.readEncodedLayerChunkPayload(layerId, Number(m[1]), Number(m[2]));
            return store.readEncodedLayerPayload(layerId);
          },
          convertFeatures: (decoded) => decoded,
          commitLayer: () => {},
          commitLayerChunk: (layerId, chunkKey) => {
            residentByLayer.get(layerId)!.add(chunkKey);
          },
          evictLayerChunk: (layerId, chunkKey) => {
            residentByLayer.get(layerId)!.delete(chunkKey);
          },
          clearLayerChunks: (layerId) => {
            residentByLayer.get(layerId)!.clear();
          },
        });

        try {
          await ctrl.ensureForViewport(35, {
            minEasting: seamE + 5,
            maxEasting: seamE + 150,
            minNorthing: seamN + 250,
            maxNorthing: seamN + 450,
          });
          assert.equal(ctrl.getSnapshot().byLayer.land_water_overview.status, 'loaded');
          assert.equal(ctrl.getSnapshot().byLayer.water_overview.status, 'loaded');
          assert.equal(ctrl.getSnapshot().byLayer.land_regional.status, 'idle');
          assert.equal(ctrl.getSnapshot().byLayer.water_regional.status, 'idle');
          assert.equal(residentByLayer.get('land_local')!.size, 0);
          assert.equal(residentByLayer.get('water_detail')!.size, 0);

          await ctrl.ensureForViewport(20, {
            minEasting: seamE + 5,
            maxEasting: seamE + 150,
            minNorthing: seamN + 250,
            maxNorthing: seamN + 450,
          });
          assert.equal(ctrl.getSnapshot().byLayer.land_regional.status, 'loaded');
          assert.equal(ctrl.getSnapshot().byLayer.water_regional.status, 'loaded');
          assert.equal(residentByLayer.get('land_local')!.size, 0);

          await ctrl.ensureForViewport(10, {
            minEasting: seamE + 5,
            maxEasting: seamE + 150,
            minNorthing: seamN + 250,
            maxNorthing: seamN + 450,
          });
          assert.ok(residentByLayer.get('land_local')!.has('84:1414'), 'land_local must discover seam-straddling west chunk');
          assert.ok(residentByLayer.get('water_detail')!.has('84:1414'), 'water_detail must discover seam-straddling west chunk');
          assert.equal(residentByLayer.get('land_detail')!.size, 0, 'land_detail stays unloaded above 6 m/px');

          await ctrl.ensureForViewport(4, {
            minEasting: seamE + 5,
            maxEasting: seamE + 150,
            minNorthing: seamN + 250,
            maxNorthing: seamN + 450,
          });
          assert.ok(residentByLayer.get('land_detail')!.has('84:1414'), 'land_detail must discover seam-straddling west chunk');

          for (let i = 0; i < 3; i++) {
            const ce = seamE + (i + 1) * RVMAP_DEFAULT_CHUNK_SIZE_METERS + 200;
            await ctrl.ensureForViewport(4, {
              minEasting: ce - 20,
              maxEasting: ce + 100,
              minNorthing: seamN + 180,
              maxNorthing: seamN + 340,
            });
          }
          const totalLoaded =
            residentByLayer.get('land_local')!.size +
            residentByLayer.get('land_detail')!.size +
            residentByLayer.get('water_detail')!.size;
          assert.ok(totalLoaded <= 6, `Combined residency budget (6) must be enforced, got ${totalLoaded}`);
          const activeKey = `${85 + 3}:1414`;
          assert.ok(residentByLayer.get('land_local')!.has(activeKey), 'Active viewport land_local chunk protected');
          assert.ok(residentByLayer.get('land_detail')!.has(activeKey), 'Active viewport land_detail chunk protected');
          assert.ok(residentByLayer.get('water_detail')!.has(activeKey), 'Active viewport water_detail chunk protected');

          await ctrl.ensureForViewport(35, {
            minEasting: seamE - 500,
            maxEasting: seamE + 15_000,
            minNorthing: seamN - 500,
            maxNorthing: seamN + 2_000,
          });
          await new Promise((r) => setTimeout(r, 60));
          assert.equal(residentByLayer.get('land_local')!.size, 0, 'land_local released on zoom-out');
          assert.equal(residentByLayer.get('land_detail')!.size, 0, 'land_detail released on zoom-out');
          assert.equal(residentByLayer.get('water_detail')!.size, 0, 'water_detail released on zoom-out');
        } finally {
          ctrl.dispose();
        }
      } finally {
        store.close();
      }

      const audit = auditRegionalLandWaterCompleteness(osmDbPath, packPath);
      assert.equal(audit.reconciliation.reconciledCleanly, true);
      assert.equal(audit.reconciliation.chunkExtentViolations.count, 0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('covers Scenario 14: maintains full read, integrity, HTTP, and lifecycle compatibility with authentic 10-layer RVMAP1 v1.4.0 packs', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tkt050-v14-compat-'));
    try {
      const legacyPackPath = path.join(tmpDir, 'legacy-v14.rvmap.sqlite');
      const { metadata, featuresByLayer } = buildSyntheticRegionalVectorMapDataset('twente-pilot');
      const v14Meta = {
        ...metadata,
        schemaVersion: '1.4.0',
        builderVersion: '1.4.0-tkt049',
      };
      const v14LayerIds: RegionalVectorLayerId[] = [
        'extract_boundary',
        'land_water_overview',
        'transport_primary',
        'settlements_major',
        'transport_secondary',
        'settlements_minor',
        'buildings_major',
        'buildings_detail',
        'transport_local',
        'transport_paths',
      ];

      const db = new DatabaseSync(legacyPackPath);
      try {
        db.exec(`
          CREATE TABLE metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
          CREATE TABLE layers (
            layer_id TEXT PRIMARY KEY,
            tier TEXT NOT NULL,
            encoding TEXT NOT NULL,
            feature_count INTEGER NOT NULL,
            vertex_count INTEGER NOT NULL,
            raw_bytes INTEGER NOT NULL,
            compressed_bytes INTEGER NOT NULL,
            sha256 TEXT NOT NULL,
            payload BLOB NOT NULL
          );
          CREATE TABLE layer_chunks (
            layer_id TEXT NOT NULL,
            cx INTEGER NOT NULL,
            cy INTEGER NOT NULL,
            encoding TEXT NOT NULL,
            feature_count INTEGER NOT NULL,
            vertex_count INTEGER NOT NULL,
            raw_bytes INTEGER NOT NULL,
            compressed_bytes INTEGER NOT NULL,
            sha256 TEXT NOT NULL,
            min_easting REAL,
            min_northing REAL,
            max_easting REAL,
            max_northing REAL,
            payload BLOB NOT NULL,
            PRIMARY KEY (layer_id, cx, cy)
          );
        `);

        const insLayer = db.prepare(
          `INSERT INTO layers (layer_id, tier, encoding, feature_count, vertex_count, raw_bytes, compressed_bytes, sha256, payload)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        );
        const insChunk = db.prepare(
          `INSERT INTO layer_chunks (layer_id, cx, cy, encoding, feature_count, vertex_count, raw_bytes, compressed_bytes, sha256, min_easting, min_northing, max_easting, max_northing, payload)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        );

        const layerStats: Array<Record<string, unknown>> = [];
        for (const layerId of v14LayerIds) {
          const spec = REGIONAL_VECTOR_LAYER_SPEC_BY_ID[layerId];
          const feats = featuresByLayer[layerId] ?? [];
          if (spec.deliveryMode === 'chunked') {
            const chunkSize = spec.chunkSizeMeters ?? RVMAP_DEFAULT_CHUNK_SIZE_METERS;
            const byChunk = new Map<string, { cx: number; cy: number; feats: RegionalVectorFeature[] }>();
            for (const f of feats) {
              const { cx, cy } = utmToRegionalChunkCoord(f.anchorUtm[0], f.anchorUtm[1], chunkSize);
              const k = `${cx}:${cy}`;
              let bucket = byChunk.get(k);
              if (!bucket) {
                bucket = { cx, cy, feats: [] };
                byChunk.set(k, bucket);
              }
              bucket.feats.push(f);
            }
            let totalRaw = 0;
            let totalComp = 0;
            let totalVerts = 0;
            const hash = crypto.createHash('sha256');
            for (const bucket of byChunk.values()) {
              const enc = encodeRegionalLayerPayload({
                layerId,
                originEasting: v14Meta.originEasting,
                originNorthing: v14Meta.originNorthing,
                features: bucket.feats,
                chunk: { cx: bucket.cx, cy: bucket.cy, chunkSizeMeters: chunkSize },
              });
              const v14Payload = { ...enc.payload, schemaVersion: '1.4.0' };
              const rawBuf = Buffer.from(JSON.stringify(v14Payload), 'utf-8');
              const compBuf = deflateSync(rawBuf);
              const sha = crypto.createHash('sha256').update(rawBuf).digest('hex');
              insChunk.run(
                layerId,
                bucket.cx,
                bucket.cy,
                'json+deflate',
                bucket.feats.length,
                enc.vertexCount,
                rawBuf.byteLength,
                compBuf.byteLength,
                sha,
                bucket.cx * chunkSize,
                bucket.cy * chunkSize,
                (bucket.cx + 1) * chunkSize,
                (bucket.cy + 1) * chunkSize,
                compBuf
              );
              totalRaw += rawBuf.byteLength;
              totalComp += compBuf.byteLength;
              totalVerts += enc.vertexCount;
              hash.update(sha);
            }
            layerStats.push({
              layerId,
              tier: spec.tier,
              deliveryMode: 'chunked',
              chunkSizeMeters: chunkSize,
              chunkCount: byChunk.size,
              featureCount: feats.length,
              vertexCount: totalVerts,
              rawBytes: totalRaw,
              compressedBytes: totalComp,
              sha256: hash.digest('hex'),
            });
          } else {
            const enc = encodeRegionalLayerPayload({
              layerId,
              originEasting: v14Meta.originEasting,
              originNorthing: v14Meta.originNorthing,
              features: feats,
            });
            const v14Payload = { ...enc.payload, schemaVersion: '1.4.0' };
            const rawBuf = Buffer.from(JSON.stringify(v14Payload), 'utf-8');
            const compBuf = deflateSync(rawBuf);
            const sha = crypto.createHash('sha256').update(rawBuf).digest('hex');
            insLayer.run(
              layerId,
              spec.tier,
              'json+deflate',
              feats.length,
              enc.vertexCount,
              rawBuf.byteLength,
              compBuf.byteLength,
              sha,
              compBuf
            );
            layerStats.push({
              layerId,
              tier: spec.tier,
              deliveryMode: 'monolithic',
              chunkSizeMeters: null,
              chunkCount: 0,
              featureCount: feats.length,
              vertexCount: enc.vertexCount,
              rawBytes: rawBuf.byteLength,
              compressedBytes: compBuf.byteLength,
              sha256: sha,
            });
          }
        }

        const insMeta = db.prepare('INSERT INTO metadata (key, value) VALUES (?, ?)');
        for (const [k, v] of [
          ['format', v14Meta.format],
          ['schema_version', '1.4.0'],
          ['region_id', v14Meta.regionId],
          ['snapshot_id', v14Meta.snapshotId],
          ['source_sha256', v14Meta.sourceSha256],
          ['metadata_json', JSON.stringify(v14Meta)],
          ['layer_stats_json', JSON.stringify(layerStats)],
        ] as const) {
          insMeta.run(k, v);
        }
      } finally {
        db.close();
      }

      const store = new RegionalVectorMapSqliteStore(legacyPackPath, { allowSynthetic: true });
      try {
        assert.equal(store.getMetadata().schemaVersion, '1.4.0');
        const integrity = store.verifyAllLayersIntegrity();
        assert.equal(integrity.valid, true, `10-layer v1.4.0 pack must verify cleanly: ${integrity.errors.join('; ')}`);
        assert.equal(integrity.verifiedLayers, 10);

        const manifest: RegionalVectorMapManifest = {
          available: true,
          sourceKind: 'sqlite_pack',
          packPath: legacyPackPath,
          fileSizeBytes: store.getFileSizeBytes(),
          metadata: store.getMetadata(),
          layers: store.listManifestLayers('/api/regional-map'),
        };
        assert.equal(manifest.layers.length, 10);

        const fetchedLayers: RegionalVectorLayerId[] = [];
        const ctrl = new RegionalLayerLifecycleController<RegionalVectorFeature[]>({
          manifest,
          fetchLayerPayload: async (url, layerId) => {
            fetchedLayers.push(layerId);
            const m = /chunks\/(-?\d+)\/(-?\d+)$/.exec(url);
            if (m) return store.readEncodedLayerChunkPayload(layerId, Number(m[1]), Number(m[2]));
            return store.readEncodedLayerPayload(layerId);
          },
          convertFeatures: (decoded) => decoded,
          commitLayer: () => {},
          commitLayerChunk: () => {},
        });
        const detailLayer = manifest.layers.find((l) => l.layerId === 'buildings_detail')!;
        const localLayer = manifest.layers.find((l) => l.layerId === 'transport_local')!;
        const pathsLayer = manifest.layers.find((l) => l.layerId === 'transport_paths')!;
        for (const layer of [detailLayer, localLayer, pathsLayer]) {
          if (layer.availableChunks && layer.availableChunks.length > 0) {
            const [cx0, cy0] = layer.availableChunks[0];
            await ctrl.ensureForViewport(3, {
              minEasting: cx0 * RVMAP_DEFAULT_CHUNK_SIZE_METERS + 50,
              maxEasting: cx0 * RVMAP_DEFAULT_CHUNK_SIZE_METERS + 250,
              minNorthing: cy0 * RVMAP_DEFAULT_CHUNK_SIZE_METERS + 50,
              maxNorthing: cy0 * RVMAP_DEFAULT_CHUNK_SIZE_METERS + 250,
            });
          }
        }
        for (const v15Only of [
          'land_regional',
          'land_local',
          'land_detail',
          'water_overview',
          'water_regional',
          'water_detail',
        ] as RegionalVectorLayerId[]) {
          assert.equal(fetchedLayers.includes(v15Only), false, `v1.4.0 lifecycle must not fetch ${v15Only}`);
        }
        assert.equal(fetchedLayers.includes('transport_local'), true);
        assert.equal(fetchedLayers.includes('transport_paths'), true);
        assert.equal(fetchedLayers.includes('buildings_detail'), true);
        ctrl.dispose();
      } finally {
        store.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});



