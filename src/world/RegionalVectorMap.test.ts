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
  RVMAP_DESTINATION_ROUNDTRIP_TOLERANCE_METERS,
  RVMAP_QUANTIZED_ANCHOR_TOLERANCE_METERS,
  computeGeneralizationPolicyHash,
  computePolygonAreaSqMeters,
  decodeRegionalLayerPayload,
  encodeRegionalLayerPayload,
  simplifyClosedRingUtm,
  simplifyPolylineUtm,
  studyLocalToRegionalDestination,
  utmToRegionalDestination,
  validateRegionalVectorMapMetadata,
  wgs84ToRegionalDestination,
  type RegionalVectorFeature,
} from './regionalMap/RegionalVectorMapContract';
import { ensureUtm32NOlProjection } from './regionalMap/RegionalMapProjectionOl';
import {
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
  buildRegionalVectorMapFromOsmStore,
  buildSyntheticRegionalVectorMapDataset,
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
      { building: 'house' }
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

      // Verify incidental clutter was explicitly omitted & accounted
      assert.equal(built.metadata.omittedCounts.incidentalNodes, 4); // tree, waste_basket, bench, street_lamp
      assert.equal(built.metadata.omittedCounts.minorRoadsOmitted, 2); // footway, residential
      assert.ok(built.metadata.omittedCounts.smallFootprintsOmitted >= 2); // shed, small house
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
        assert.equal(integrity.verifiedLayers, 7);

        const settlements = store.readDecodedLayerFeatures('settlements_major');
        assert.ok(settlements.some((f) => f.id === 'osm:node:101' && f.name === 'Hengelo'));
        assert.ok(settlements.some((f) => f.id === 'osm:node:102' && f.name === 'Enschede'));
        assert.ok(settlements.some((f) => f.id === 'osm:node:103' && f.kind === 'rail_station'));
        assert.ok(!settlements.some((f) => f.osmId === 105 || f.osmId === 106));

        const primary = store.readDecodedLayerFeatures('transport_primary');
        assert.ok(primary.some((f) => f.id === 'osm:way:1001' && f.kind === 'motorway'));
        assert.ok(primary.some((f) => f.id === 'osm:way:1002' && f.kind === 'rail_main'));
        assert.ok(primary.some((f) => f.id === 'osm:way:1003' && f.kind === 'waterway_canal'));
        assert.ok(!primary.some((f) => f.osmId === 2001 || f.osmId === 2002));

        const landWater = store.readDecodedLayerFeatures('land_water_overview');
        assert.ok(landWater.some((f) => f.id === 'osm:way:1005' && f.kind === 'industrial_zone'));
        assert.ok(landWater.some((f) => f.id === 'osm:relation:5001' && f.kind === 'forest'));

        const footprints = store.readDecodedLayerFeatures('strategic_footprints');
        assert.ok(footprints.some((f) => f.id === 'osm:way:1006' && f.kind === 'building_industrial'));
        assert.ok(!footprints.some((f) => f.osmId === 2004 || f.osmId === 2005));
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
});
