import { compareMosaics } from '../../scripts/compare-local-building-cost';
import { LocalGeoJsonProvider } from "./LocalGeoJsonProvider";
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { buildOverijsselSpatialIndex } from '../server/osm/OverijsselIndexBuilder';
import {
  formatGeographicCoverageAuditMarkdown,
  GEOGRAPHIC_AUDIT_SCHEMA_VERSION,
  runGeographicCoverageAudit,
} from '../server/osm/GeographicCoverageAudit';
import {
  parseGeographicCoverageAuditCliArgs,
  runGeographicCoverageAuditCli,
} from '../../scripts/audit-geographic-coverage';
import { buildRegionalVectorMapFromOsmStore } from '../server/regionalMap/RegionalVectorMapBuilder';
import { RegionalVectorMapSqliteStore } from '../server/regionalMap/RegionalVectorMapSqliteStore';
import { OverijsselOsmStore } from '../server/osm/OverijsselOsmStore';
import { bakeHengeloTilesFromStore } from '../server/tiles/OfflineHengeloTileBaker';
import { createAlignedStudyGrid } from './tiling/TileGrid';
import { utm32NToGeo, geoToUtm32N } from './tiling/RegionalProjection';
import { REGIONAL_VECTOR_LAYER_SPEC_BY_ID } from './regionalMap/RegionalVectorMapContract';

// ============================================================================
// Minimal deterministic OSM PBF encoder for TKT-047 audit fixtures
// ============================================================================

function encodeVarint(value: number | bigint): Buffer {
  let v = typeof value === 'bigint' ? value : BigInt(value);
  if (v < 0n) v = BigInt.asUintN(64, v);
  const bytes: number[] = [];
  while (v >= 0x80n) {
    bytes.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  bytes.push(Number(v));
  return Buffer.from(bytes);
}

function encodeZigZag(n: number): bigint {
  const b = BigInt(n);
  return (b << 1n) ^ (b >> 63n);
}

function pbTag(field: number, wire: number): Buffer {
  return encodeVarint((field << 3) | wire);
}

function pbBytes(field: number, payload: Buffer): Buffer {
  return Buffer.concat([pbTag(field, 2), encodeVarint(payload.length), payload]);
}

function pbVarint(field: number, value: number | bigint): Buffer {
  return Buffer.concat([pbTag(field, 0), encodeVarint(value)]);
}

interface SyntheticNode {
  id: number;
  lon: number;
  lat: number;
  tags: Record<string, string> | null;
}

interface SyntheticWay {
  id: number;
  refs: number[];
  tags: Record<string, string> | null;
}

interface SyntheticRelation {
  id: number;
  tags: Record<string, string> | null;
  members: Array<{ type: 'node' | 'way' | 'relation'; ref: number; role: string }>;
}

function writeSyntheticPbf(
  pbfPath: string,
  data: {
    nodes: SyntheticNode[];
    ways: SyntheticWay[];
    relations: SyntheticRelation[];
  }
): void {
  const strings: string[] = [''];
  const intern = (s: string): number => {
    const idx = strings.indexOf(s);
    if (idx !== -1) return idx;
    strings.push(s);
    return strings.length - 1;
  };

  // Encode DenseNodes
  const denseIds: Buffer[] = [];
  const denseLats: Buffer[] = [];
  const denseLons: Buffer[] = [];
  const denseKvs: Buffer[] = [];
  let pId = 0;
  let pLat = 0;
  let pLon = 0;
  for (const n of data.nodes) {
    const latRaw = Math.round((n.lat * 1e9) / 100);
    const lonRaw = Math.round((n.lon * 1e9) / 100);
    denseIds.push(encodeVarint(encodeZigZag(n.id - pId)));
    denseLats.push(encodeVarint(encodeZigZag(latRaw - pLat)));
    denseLons.push(encodeVarint(encodeZigZag(lonRaw - pLon)));
    pId = n.id;
    pLat = latRaw;
    pLon = lonRaw;
    if (n.tags) {
      for (const [k, v] of Object.entries(n.tags)) {
        denseKvs.push(encodeVarint(intern(k)), encodeVarint(intern(v)));
      }
    }
    denseKvs.push(encodeVarint(0));
  }
  const denseNodesMsg = Buffer.concat([
    pbBytes(1, Buffer.concat(denseIds)),
    pbBytes(8, Buffer.concat(denseLats)),
    pbBytes(9, Buffer.concat(denseLons)),
    pbBytes(10, Buffer.concat(denseKvs)),
  ]);
  const nodesGroup = pbBytes(2, denseNodesMsg);

  // Encode Ways
  const wayBufs: Buffer[] = [];
  for (const w of data.ways) {
    const keys: Buffer[] = [];
    const vals: Buffer[] = [];
    if (w.tags) {
      for (const [k, v] of Object.entries(w.tags)) {
        keys.push(encodeVarint(intern(k)));
        vals.push(encodeVarint(intern(v)));
      }
    }
    const refBufs: Buffer[] = [];
    let prevRef = 0;
    for (const r of w.refs) {
      refBufs.push(encodeVarint(encodeZigZag(r - prevRef)));
      prevRef = r;
    }
    const parts: Buffer[] = [pbVarint(1, w.id)];
    if (keys.length > 0) {
      parts.push(pbBytes(2, Buffer.concat(keys)), pbBytes(3, Buffer.concat(vals)));
    }
    if (refBufs.length > 0) {
      parts.push(pbBytes(8, Buffer.concat(refBufs)));
    }
    wayBufs.push(pbBytes(3, Buffer.concat(parts)));
  }

  // Encode Relations
  const relBufs: Buffer[] = [];
  for (const r of data.relations) {
    const keys: Buffer[] = [];
    const vals: Buffer[] = [];
    if (r.tags) {
      for (const [k, v] of Object.entries(r.tags)) {
        keys.push(encodeVarint(intern(k)));
        vals.push(encodeVarint(intern(v)));
      }
    }
    const roleBufs: Buffer[] = [];
    const memIdBufs: Buffer[] = [];
    const typeBufs: Buffer[] = [];
    let prevMem = 0;
    for (const m of r.members) {
      roleBufs.push(encodeVarint(intern(m.role)));
      memIdBufs.push(encodeVarint(encodeZigZag(m.ref - prevMem)));
      prevMem = m.ref;
      typeBufs.push(encodeVarint(m.type === 'node' ? 0 : m.type === 'way' ? 1 : 2));
    }
    const parts: Buffer[] = [pbVarint(1, r.id)];
    if (keys.length > 0) {
      parts.push(pbBytes(2, Buffer.concat(keys)), pbBytes(3, Buffer.concat(vals)));
    }
    if (r.members.length > 0) {
      parts.push(
        pbBytes(8, Buffer.concat(roleBufs)),
        pbBytes(9, Buffer.concat(memIdBufs)),
        pbBytes(10, Buffer.concat(typeBufs))
      );
    }
    relBufs.push(pbBytes(4, Buffer.concat(parts)));
  }

  const strTablePayload = Buffer.concat(strings.map((s) => pbBytes(1, Buffer.from(s, 'utf8'))));
  const primParts: Buffer[] = [pbBytes(1, strTablePayload), pbBytes(2, nodesGroup)];
  if (wayBufs.length > 0) primParts.push(pbBytes(2, Buffer.concat(wayBufs)));
  if (relBufs.length > 0) primParts.push(pbBytes(2, Buffer.concat(relBufs)));
  const primitiveBlock = Buffer.concat(primParts);

  const wrapBlob = (type: string, rawPayload: Buffer): Buffer => {
    const z = zlib.deflateSync(rawPayload);
    const blob = Buffer.concat([pbVarint(2, rawPayload.length), pbBytes(3, z)]);
    const hdr = Buffer.concat([pbBytes(1, Buffer.from(type, 'utf8')), pbVarint(3, blob.length)]);
    const len = Buffer.allocUnsafe(4);
    len.writeUInt32BE(hdr.length, 0);
    return Buffer.concat([len, hdr, blob]);
  };

  const hdrBlock = Buffer.concat([
    pbBytes(4, Buffer.from('OsmSchema-V0.6', 'utf8')),
    pbBytes(4, Buffer.from('DenseNodes', 'utf8')),
    pbVarint(32, 1794691241),
  ]);

  fs.writeFileSync(
    pbfPath,
    Buffer.concat([wrapBlob('OSMHeader', hdrBlock), wrapBlob('OSMData', primitiveBlock)])
  );
}

/**
 * Builds a comprehensive synthetic Overijssel/Hengelo-area OSM fixture exercising:
 * - Supported features (building, primary road, residential road, railway, park, water, linear fence)
 * - Unsupported features (power=line, custom unmapped seamark:type, advertising board)
 * - Partially supported tags (oneway, access, surface, sidewalk, maxspeed, roof:shape, addr:housenumber)
 * - Semantically preserved unrendered features (entrance=main, door=yes, barrier=gate node, type=restriction relation)
 * - Regional 2D building defect cases:
 *   1. Duplicate-tagged multipolygon building (building=* on BOTH relation AND outer way)
 *   2. Outer-only-tagged multipolygon building (building=* ONLY on outer way, inner courtyard on relation)
 *   3. Highway + building overlap way (building=roof + highway=footway)
 *   4. Standalone building:part=yes way + type=building relation
 *   5. Non-physical building=demolished way
 *   6. Building straddling an exact 4,096 m UTM chunk boundary
 * - Grade-separated infrastructure (bridge, tunnel, culvert, covered building_passage, conflicting bridge+tunnel)
 * - Missing / invalid source geometry (degenerate 1-node way, open building way, way with missing node ref,
 *   empty relation, multipolygon without outer, relation with unresolved member way)
 */
function buildComprehensiveSyntheticFixture(): {
  nodes: SyntheticNode[];
  ways: SyntheticWay[];
  relations: SyntheticRelation[];
  centerLonLat: [number, number];
} {
  // Center near Hengelo (inside Overijssel)
  const baseLon = 6.7935;
  const baseLat = 52.2625;
  const [baseE, baseN] = geoToUtm32N(baseLon, baseLat);
  const cs = REGIONAL_VECTOR_LAYER_SPEC_BY_ID.buildings_detail.chunkSizeMeters ?? 4096;
  // Exact 4,096 m chunk seam near Hengelo
  const seamE = Math.round(baseE / cs) * cs;
  const seamN = Math.round(baseN / cs) * cs + 500;

  let nextNodeId = 1000;
  const nodes: SyntheticNode[] = [];
  const addNodeUtm = (
    e: number,
    n: number,
    tags: Record<string, string> | null = null
  ): number => {
    const [lon, lat] = utm32NToGeo(e, n);
    const id = nextNodeId++;
    nodes.push({ id, lon, lat, tags });
    return id;
  };
  const addRect = (
    cx: number,
    cy: number,
    hw: number,
    hh: number,
    firstNodeTags: Record<string, string> | null = null
  ): number[] => {
    const n1 = addNodeUtm(cx - hw, cy - hh, firstNodeTags);
    const n2 = addNodeUtm(cx + hw, cy - hh);
    const n3 = addNodeUtm(cx + hw, cy + hh);
    const n4 = addNodeUtm(cx - hw, cy + hh);
    return [n1, n2, n3, n4, n1];
  };

  const ways: SyntheticWay[] = [];
  const relations: SyntheticRelation[] = [];

  // 1. Standard physical house building with entrance node on its perimeter + rich tags
  const houseRefs = addRect(baseE, baseN, 6, 5, {
    entrance: 'main',
    'addr:housenumber': '12A',
  });
  ways.push({
    id: 5001,
    refs: houseRefs,
    tags: {
      building: 'house',
      'building:levels': '2',
      height: '7.5',
      'roof:shape': 'gabled',
      'addr:housenumber': '12A',
    },
  });

  // 2. Duplicate-tagged multipolygon building (outer way ALSO has building=apartments + relation has building=apartments)
  const dupOuterRefs = addRect(baseE + 60, baseN, 20, 20);
  const dupInnerRefs = addRect(baseE + 60, baseN, 8, 8);
  ways.push({
    id: 5002,
    refs: dupOuterRefs,
    tags: { building: 'apartments', name: 'Duplicate Courtyard Block' },
  });
  ways.push({ id: 5003, refs: dupInnerRefs, tags: null });
  relations.push({
    id: 6001,
    tags: { type: 'multipolygon', building: 'apartments', name: 'Duplicate Courtyard Block' },
    members: [
      { type: 'way', ref: 5002, role: 'outer' },
      { type: 'way', ref: 5003, role: 'inner' },
    ],
  });

  // 3. Legacy outer-only-tagged multipolygon building (relation has type=multipolygon ONLY, building on outer way)
  const legacyOuterRefs = addRect(baseE + 130, baseN, 22, 18);
  const legacyInnerRefs = addRect(baseE + 130, baseN, 7, 7);
  ways.push({
    id: 5004,
    refs: legacyOuterRefs,
    tags: { building: 'commercial', name: 'Legacy Courtyard Building' },
  });
  ways.push({ id: 5005, refs: legacyInnerRefs, tags: null });
  relations.push({
    id: 6002,
    tags: { type: 'multipolygon' },
    members: [
      { type: 'way', ref: 5004, role: 'outer' },
      { type: 'way', ref: 5005, role: 'inner' },
    ],
  });

  // 4. Highway + building overlap closed way (swallowed by RegionalVectorMapBuilder!)
  const overlapRefs = addRect(baseE + 190, baseN, 10, 6);
  ways.push({
    id: 5006,
    refs: overlapRefs,
    tags: { highway: 'footway', building: 'roof', name: 'Covered Station Walkway' },
  });

  // 5. Standalone building:part=yes way & type=building relation
  const partRefs = addRect(baseE + 230, baseN, 8, 8);
  ways.push({
    id: 5007,
    refs: partRefs,
    tags: { 'building:part': 'yes', height: '18' },
  });
  relations.push({
    id: 6003,
    tags: { type: 'building', name: '3D Complex' },
    members: [
      { type: 'way', ref: 5001, role: 'outline' },
      { type: 'way', ref: 5007, role: 'part' },
    ],
  });

  // 6. Demolished building excluded from physical geometry.
  const demoRefs = addRect(baseE + 270, baseN, 12, 10);
  ways.push({
    id: 5008,
    refs: demoRefs,
    tags: { building: 'demolished', name: 'Old Factory' },
  });

  // 7. Building straddling the exact 4,096 m UTM chunk boundary (net area < 400 m² -> buildings_detail!)
  const straddleRefs = addRect(seamE + 1, seamN, 8, 6); // 16×12 = 192 m², spans seamE-7 .. seamE+9
  ways.push({
    id: 5009,
    refs: straddleRefs,
    tags: { building: 'house', name: 'Chunk Seam House' },
  });

  // 8. Vehicular roads, footways, turn restriction relation, and point barrier/gate/crossing nodes
  const r1 = addNodeUtm(baseE - 100, baseN + 50);
  const r2 = addNodeUtm(baseE, baseN + 50, { highway: 'crossing' });
  const r3 = addNodeUtm(baseE + 100, baseN + 50, { barrier: 'gate', access: 'private' });
  const r4 = addNodeUtm(baseE, baseN + 120);
  ways.push({
    id: 5010,
    refs: [r1, r2, r3],
    tags: {
      highway: 'residential',
      name: 'Hoofdstraat',
      oneway: 'yes',
      surface: 'asphalt',
      sidewalk: 'both',
      maxspeed: '30',
      access: 'yes',
      'turn:lanes': 'left|through',
    },
  });
  ways.push({
    id: 5011,
    refs: [r2, r4],
    tags: {
      highway: 'footway',
      surface: 'paving_stones',
      foot: 'designated',
      bicycle: 'no',
    },
  });
  relations.push({
    id: 6004,
    tags: { type: 'restriction', restriction: 'no_left_turn' },
    members: [
      { type: 'way', ref: 5010, role: 'from' },
      { type: 'node', ref: r2, role: 'via' },
      { type: 'way', ref: 5011, role: 'to' },
    ],
  });

  // 9. Grade-separated infrastructure: bridge, tunnel, culvert, covered passage, and conflicting tags
  const b1 = addNodeUtm(baseE - 80, baseN + 150);
  const b2 = addNodeUtm(baseE + 80, baseN + 150);
  ways.push({
    id: 5012,
    refs: [b1, b2],
    tags: { highway: 'primary', bridge: 'yes', layer: '1', maxheight: '4.2' },
  });
  const t1 = addNodeUtm(baseE - 80, baseN + 180);
  const t2 = addNodeUtm(baseE + 80, baseN + 180, { railway: 'switch' });
  ways.push({
    id: 5013,
    refs: [t1, t2],
    tags: { railway: 'rail', tunnel: 'yes', layer: '-1', gauge: '1435' },
  });
  const c1 = addNodeUtm(baseE - 40, baseN + 200);
  const c2 = addNodeUtm(baseE + 40, baseN + 200);
  ways.push({
    id: 5014,
    refs: [c1, c2],
    tags: { waterway: 'stream', tunnel: 'culvert', layer: '-1' },
  });
  const cp1 = addNodeUtm(baseE - 20, baseN + 220);
  const cp2 = addNodeUtm(baseE + 20, baseN + 220);
  ways.push({
    id: 5015,
    refs: [cp1, cp2],
    tags: { highway: 'footway', tunnel: 'building_passage' },
  });
  const cf1 = addNodeUtm(baseE - 20, baseN + 240);
  const cf2 = addNodeUtm(baseE + 20, baseN + 240);
  ways.push({
    id: 5016,
    refs: [cf1, cf2],
    tags: { highway: 'secondary', bridge: 'yes', tunnel: 'yes' },
  });

  // 10. Barriers (linear fence + closed hedge), parking lot, service road, unsupported features & custom unmapped domain
  const f1 = addNodeUtm(baseE - 50, baseN - 40);
  const f2 = addNodeUtm(baseE + 50, baseN - 40);
  ways.push({ id: 5017, refs: [f1, f2], tags: { barrier: 'fence', height: '1.8' } });

  const hedgeRefs = addRect(baseE - 70, baseN - 70, 5, 5);
  ways.push({ id: 5018, refs: hedgeRefs, tags: { barrier: 'hedge' } });

  const parkLotRefs = addRect(baseE + 50, baseN - 80, 15, 10);
  ways.push({
    id: 5019,
    refs: parkLotRefs,
    tags: { amenity: 'parking', parking: 'surface' },
  });

  const pwr1 = addNodeUtm(baseE - 120, baseN - 100);
  const pwr2 = addNodeUtm(baseE + 120, baseN - 100);
  ways.push({ id: 5020, refs: [pwr1, pwr2], tags: { power: 'line', voltage: '110000' } });

  // Unsupported/unmapped nodes (door, bollard, custom seamark:type, advertising, settlement)
  addNodeUtm(baseE + 10, baseN - 10, { door: 'hinged' });
  addNodeUtm(baseE + 15, baseN - 10, { barrier: 'bollard', bicycle: 'yes' });
  addNodeUtm(baseE + 20, baseN - 10, { 'seamark:type': 'buoy_lateral' });
  addNodeUtm(baseE + 25, baseN - 10, { advertising: 'billboard' });
  addNodeUtm(baseE, baseN - 20, { place: 'town', name: 'Hengelo Test' });

  // 11. Invalid / incomplete source elements
  // 11a. Degenerate way (<2 refs)
  ways.push({ id: 5021, refs: [r1], tags: { highway: 'service' } });
  // 11b. Open/unclosed building way
  ways.push({ id: 5022, refs: [r1, r2, r3, r4], tags: { building: 'yes' } });
  // 11c. Way referencing a missing node ID (999999 does not exist)
  ways.push({ id: 5023, refs: [r1, 999999, r2, r1], tags: { building: 'shed' } });
  // 11d. Empty relation (0 members)
  relations.push({ id: 6005, tags: { type: 'site', name: 'Empty Site' }, members: [] });
  // 11e. Multipolygon relation with NO outer member + unresolved member way 888888
  relations.push({
    id: 6006,
    tags: { type: 'multipolygon', landuse: 'forest' },
    members: [{ type: 'way', ref: 888888, role: 'inner' }],
  });

  return { nodes, ways, relations, centerLonLat: [baseLon, baseLat] };
}

test('TKT-047 audit performs full PBF + SQLite inventory, distinguishes raw vs logical counts, detects Regional 2D building defects, and preserves unsupported domains', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tkt047-audit-'));
  try {
    const pbfPath = path.join(tmpDir, 'synthetic-overijssel.osm.pbf');
    const sqlitePath = path.join(tmpDir, 'synthetic-overijssel.sqlite');
    const regionalPackPath = path.join(tmpDir, 'synthetic-regional.rvmap.sqlite');
    const tilePackPath = path.join(tmpDir, 'synthetic-shard.sqlite');
    const mosaicPath = path.join(tmpDir, 'mosaic.json');

    const fixture = buildComprehensiveSyntheticFixture();
    writeSyntheticPbf(pbfPath, fixture);

    await buildOverijsselSpatialIndex({
      pbfPath,
      outIndexPath: sqlitePath,
      allowCustomSnapshot: true,
      onProgress: () => {},
    });

    const source = new OverijsselOsmStore(sqlitePath);
    try {
      const small = source.queryRegion({centerLon:fixture.centerLonLat[0],centerLat:fixture.centerLonLat[1],radiusMeters:20});
      const volumes = new LocalGeoJsonProvider().parseGeoJson(small.geojson).buildings;
      const part = volumes.find(b=>b.sourceFeatureId==="way/5007");
      assert.equal(part?.parentId,"way/5001");
      assert.equal(part.osmTags._partRelations,"relation/6003");
      assert.equal(part.incomplete, true);
      assert.ok(!volumes.some(b=>b.id==="way/5001-0"));
      const remainder = volumes.find(b=>b.id==="way/5001-0-remainder");
      assert.ok(remainder && remainder.sourceFeatureId === "way/5001" && remainder.osmTags?.['_3d:remainder'] === true);
    } finally {source.close()}
    // Build a real Regional 2D RVMAP1 pack from our synthetic SQLite store to empirically confirm
    // the RegionalVectorMapBuilder behaviors documented in our audit!
    const customConfig = {
      name: 'tkt047-synthetic-region',
      centerLonLat: [fixture.centerLonLat[0], fixture.centerLonLat[1]] as [number, number],
      tileSizeMeters: 1024,
      cols: 8,
      rows: 8,
      shardDimension: 4,
      shardCols: 4,
      shardRows: 4,
      collarMeters: 128,
      contextMarginMeters: 256,
    };
    const regionalBuild = buildRegionalVectorMapFromOsmStore({
      spatialIndexPath: sqlitePath,
      outPath: regionalPackPath,
      customRegionConfig: customConfig,
      force: true,
      storeOptions: { allowCustomSnapshot: true },
    });

    // Empirically confirm in the real RVMAP1 v1.3.0 pack that TKT-048 fixed F-01..F-04:
    // (a) Duplicate-tagged multipolygon building emits ONLY osm:relation:6001 (NOT duplicate osm:way:5002)
    // (b) Outer-only-tagged multipolygon inherits building classification on osm:relation:6002 with its inner courtyard hole (NOT solid osm:way:5004)
    // (c) Multi-tag closed highway+building overlap way 5006 is preserved in Regional 2D buildings
    const rvStore = new RegionalVectorMapSqliteStore(regionalPackPath, {
      allowCustomSnapshot: true,
      allowSynthetic: true,
    });
    try {
      const allRegionalBldgs = [
        ...rvStore.readDecodedLayerFeatures('buildings_major'),
        ...rvStore.readDecodedLayerFeatures('buildings_detail'),
      ];
      const ids = new Set(allRegionalBldgs.map((f) => f.id));
      assert.equal(
        ids.has('osm:relation:6001'),
        true,
        'TKT-048 F-01: duplicate-tagged building multipolygon relation 6001 must be emitted'
      );
      assert.equal(
        ids.has('osm:way:5002'),
        false,
        'TKT-048 F-01: duplicate-tagged multipolygon outer way 5002 must not be duplicated standalone'
      );
      const inheritedRel = allRegionalBldgs.find((f) => f.id === 'osm:relation:6002');
      assert.ok(
        inheritedRel,
        'TKT-048 F-01: outer-only-tagged building multipolygon relation 6002 must inherit building classification'
      );
      assert.equal(
        (inheritedRel!.coords as unknown[][]).length,
        2,
        'TKT-048 F-01: outer-only-tagged building multipolygon relation 6002 must preserve its inner courtyard hole'
      );
      assert.equal(
        ids.has('osm:way:5004'),
        false,
        'TKT-048 F-01: outer-only multipolygon outer way 5004 must not be emitted standalone'
      );
      assert.equal(
        ids.has('osm:way:5006'),
        true,
        'TKT-048 F-02: closed physical highway+building overlap way 5006 must be preserved in Regional 2D buildings'
      );
      assert.equal(
        ids.has('osm:way:5008'),
        false,
        'Deliberate exclusion: non-physical building=demolished way 5008 omitted in Regional 2D'
      );
      assert.ok(
        regionalBuild.metadata.omittedCounts.nonPhysicalBuildingsOmitted >= 1,
        'nonPhysicalBuildingsOmitted counter incremented'
      );
    } finally {
      rvStore.close();
    }

    // Also bake a tiny 1×1 OSMTILE1 tile pack & mosaic.json to test empirical Local 3D mosaic inspection
    const syntheticGrid = createAlignedStudyGrid({
      name: 'tkt047-synthetic-mosaic',
      centerLonLat: fixture.centerLonLat,
      cols: 1,
      rows: 1,
      tileSizeMeters: 1024,
      collarMeters: 128,
    });
    const tileOsmStore = new OverijsselOsmStore(sqlitePath, { allowCustomSnapshot: true });
    let bakeReport;
    try {
      bakeReport = bakeHengeloTilesFromStore({
        store: tileOsmStore,
        outPath: tilePackPath,
        tileSizeMeters: 1024,
        collarMeters: 128,
        grid: syntheticGrid,
        queryContextMarginMeters: 256,
      }).report;
    } finally {
      tileOsmStore.close();
    }
    fs.writeFileSync(
      mosaicPath,
      JSON.stringify(
        {
          schemaVersion: 1,
          snapshotId: bakeReport.snapshotId,
          sourceSha256: bakeReport.sourceSha256,
          config: {
            name: 'tkt047-synthetic-mosaic',
            centerLonLat: [fixture.centerLonLat[0], fixture.centerLonLat[1]],
            tileSizeMeters: 1024,
            cols: 1,
            rows: 1,
            shardDimension: 1,
            shardCols: 1,
            shardRows: 1,
            collarMeters: 128,
            contextMarginMeters: 256,
          },
          shards: [
            {
              id: 'r00-c00',
              file: path.basename(tilePackPath),
            },
          ],
        },
        null,
        2
      )
    );

    const fixedIso = '2026-12-14T12:00:00.000Z';
    const report1 = await runGeographicCoverageAudit({
      pbfPath,
      indexPath: sqlitePath,
      localMosaicPath: mosaicPath,
      regionalMapPath: regionalPackPath,
      allowCustomSnapshot: true,
      generatedAtIso: fixedIso,
    });
    const report2 = await runGeographicCoverageAudit({
      pbfPath,
      indexPath: sqlitePath,
      localMosaicPath: mosaicPath,
      regionalMapPath: regionalPackPath,
      allowCustomSnapshot: true,
      generatedAtIso: fixedIso,
    });

    // Determinism check: identical JSON & Markdown across repeated runs
    assert.equal(report1.schemaVersion, GEOGRAPHIC_AUDIT_SCHEMA_VERSION);
    assert.deepEqual(report1, report2, 'Audit JSON report must be deterministic across repeated runs');
    assert.equal(
      formatGeographicCoverageAuditMarkdown(report1),
      formatGeographicCoverageAuditMarkdown(report2),
      'Audit Markdown report must be deterministic across repeated runs'
    );

    // 1. All 4 input assets available and non-canonical synthetic explicitly flagged
    assert.equal(report1.inputs.pbfSource.status, 'available');
    assert.equal(report1.inputs.sqliteIndex.status, 'available');
    assert.equal(report1.inputs.local3dMosaic.status, 'available');
    assert.equal(report1.inputs.regional2dPack.status, 'available');
    assert.equal(report1.evidenceSummary.empiricalFullOverijsselRenderingVerified, false);

    // 2. PBF inventory checks (raw counts, invalid elements, unmapped domains never dropped)
    assert.ok(report1.pbfInventory);
    assert.equal(report1.pbfInventory!.rawElementCounts.nodesTotal, fixture.nodes.length);
    assert.equal(report1.pbfInventory!.rawElementCounts.waysTotal, fixture.ways.length);
    assert.equal(report1.pbfInventory!.rawElementCounts.relationsTotal, fixture.relations.length);
    assert.equal(report1.pbfInventory!.invalidElements.degenerateWays.count, 1);
    assert.equal(report1.pbfInventory!.invalidElements.emptyRelations.count, 1);
    assert.equal(report1.pbfInventory!.invalidElements.multipolygonsWithoutOuter.count, 1);

    // 3. PBF vs SQLite clean parity (0 count deltas)
    assert.equal(report1.pbfVsIndexDiscrepancies.compared, true);
    assert.equal(report1.pbfVsIndexDiscrepancies.snapshotShaMatches, true);
    assert.equal(report1.pbfVsIndexDiscrepancies.nodeCountDelta, 0);
    assert.equal(report1.pbfVsIndexDiscrepancies.wayCountDelta, 0);
    assert.equal(report1.pbfVsIndexDiscrepancies.relationCountDelta, 0);

    // 4. SQLite inventory checks: Regional 2D building risks, raw vs logical, grade separation, semantic tags
    const idx = report1.sqliteInventory!;
    assert.ok(idx);
    assert.equal(idx.regionalBuildingDiagnostics.duplicateTaggedBuildingMultipolygonOuters.count, 1);
    assert.equal(idx.regionalBuildingDiagnostics.outerOnlyTaggedBuildingMultipolygons.count, 1);
    assert.equal(idx.regionalBuildingDiagnostics.highwayPlusBuildingOverlapWays.count, 1);
    assert.equal(idx.regionalBuildingDiagnostics.standaloneBuildingParts.count, 1);
    assert.equal(idx.regionalBuildingDiagnostics.typeBuildingRelations.count, 1);
    assert.equal(idx.regionalBuildingDiagnostics.nonPhysicalBuildingWays.count, 1);
    assert.equal(idx.regionalBuildingDiagnostics.openOrDegenerateBuildingWays.count, 1);
    assert.equal(idx.regionalBuildingDiagnostics.waysWithMissingNodeRefs.count, 1);
    assert.equal(idx.regionalBuildingDiagnostics.buildingsStraddling4096mChunkBoundary.count, 1);

    // Raw vs logical building count distinguishes duplicate-tagged multipolygon outer from standalone building
    assert.ok(
      idx.rawVsLogicalCounts.logicalBuildingsTotalEstimate <
        idx.regionalBuildingDiagnostics.physicalBuildingClosedWays +
          idx.regionalBuildingDiagnostics.physicalBuildingMultipolygonRelations,
      'Logical building count must deduplicate multipolygon outer ways from standalone closed ways'
    );

    // Grade separation placement diagnostics reused from real InfrastructurePlacementClassifier
    const pl = idx.local3dCatalogueSimulation.placementDiagnostics;
    assert.ok(pl.elevatedCount >= 1, 'Bridge counted via InfrastructurePlacementClassifier');
    assert.ok(pl.undergroundTunnelCount >= 1, 'Tunnel counted via InfrastructurePlacementClassifier');
    assert.ok(pl.culvertCount >= 1, 'Culvert counted via InfrastructurePlacementClassifier');
    assert.ok(pl.coveredPassageCount >= 1, 'Covered passage counted via InfrastructurePlacementClassifier');
    assert.ok(pl.unknownOrConflictingCount >= 1, 'Conflicting bridge+tunnel counted via InfrastructurePlacementClassifier');

    // FeatureCatalogue blind spot caught (seamark:type, advertising remain unmapped; entrance/door now classified under TKT-053)
    assert.ok(
      idx.local3dCatalogueSimulation.unsupportedCollapsedAsUntaggedCount >= 2,
      'Audit catches tagged features collapsed to primaryTag="untagged" by FeatureCatalogue'
    );
    assert.ok(
      report1.bakedLocalMosaic?.physicalObjects,
      'Audit includes TKT-053 Local 3D physicalObjects reconciliation for baked local mosaic'
    );

    // Semantic/navigation counts verified
    assert.equal(idx.semanticNavigationCounts.entranceNodes, 1);
    assert.equal(idx.semanticNavigationCounts.doorNodes, 1);
    assert.equal(idx.semanticNavigationCounts.barrierNodes, 2);
    assert.equal(idx.semanticNavigationCounts.barrierOpenWays, 1);
    assert.equal(idx.semanticNavigationCounts.barrierClosedWays, 1);
    assert.equal(idx.semanticNavigationCounts.turnRestrictionRelations, 1);
    assert.equal(idx.semanticNavigationCounts.onewayTaggedWays, 1);
    assert.equal(idx.semanticNavigationCounts.turnLanesTaggedWays, 1);

    // 5. Coverage matrix preserves unsupported/unmapped dataset domains (seamark:type, advertising)
    assert.ok(
      report1.coverageMatrix.some((r) => r.categoryId.includes('seamark_type')),
      'Unsupported dataset-derived key seamark:type must never be silently dropped from coverage matrix'
    );
    assert.ok(
      report1.coverageMatrix.some((r) => r.categoryId.includes('advertising')),
      'Unsupported dataset-derived key advertising must never be silently dropped from coverage matrix'
    );

    // 6. Empirical baked Regional 2D pack detected chunk-boundary straddler (way 5009)
    //    AND verified v1.5.0 extent-aware chunk bounds with zero chunk-extent violations
    assert.ok(report1.bakedRegionalMap);
    assert.equal(report1.bakedRegionalMap!.schemaVersion, '1.5.0');
    assert.equal(report1.bakedRegionalMap!.extentAwareChunks, true);
    assert.equal(
      report1.bakedRegionalMap!.buildingsEmpirical.buildingsDetailStraddlingChunkBounds.count,
      1,
      'Empirical RVMAP1 inspection must detect building 5009 straddling 4,096 m chunk bounds'
    );
    assert.ok(
      Array.isArray(report1.bakedRegionalMap!.buildingsEmpirical.buildingsDetailStraddlingChunkBounds.samples[0]?.lonLat),
      'Straddling building samples should include WGS84 lonLat coordinates for owner verification'
    );
    assert.equal(
      report1.bakedRegionalMap!.buildingsEmpirical.chunkExtentViolations.count,
      0,
      'v1.5.0 extent-aware chunk bounds must cover every feature geometry with zero violations'
    );

    // 6b. Source-to-output Regional 2D building completeness reconciliation
    assert.ok(report1.regionalBuildingCompleteness, 'Regional building completeness reconciliation must run when both index and RVMAP1 pack are present');
    assert.equal(
      report1.regionalBuildingCompleteness!.reconciliation.reconciledCleanly,
      true,
      `Expected clean source-to-output building reconciliation, got missing=${JSON.stringify(report1.regionalBuildingCompleteness!.reconciliation.unexplainedMissingBuildings.samples)}, extra=${JSON.stringify(report1.regionalBuildingCompleteness!.reconciliation.unexplainedExtraBuildings.samples)}`
    );
    assert.equal(report1.regionalBuildingCompleteness!.reconciliation.unexplainedMissingBuildings.count, 0);
    assert.equal(report1.regionalBuildingCompleteness!.reconciliation.unexplainedExtraBuildings.count, 0);
    assert.equal(report1.regionalBuildingCompleteness!.reconciliation.duplicateMultipolygonOuterEmissions.count, 0);
    assert.equal(report1.regionalBuildingCompleteness!.reconciliation.chunkExtentViolations.count, 0);

    // 6c. Source-to-output Regional 2D transport completeness reconciliation (TKT-049)
    assert.ok(report1.regionalTransportCompleteness, 'Regional transport completeness reconciliation must run when both index and RVMAP1 pack are present');
    assert.equal(
      report1.regionalTransportCompleteness!.reconciliation.reconciledCleanly,
      true,
      `Expected clean source-to-output transport reconciliation, got missing=${JSON.stringify(report1.regionalTransportCompleteness!.reconciliation.unexplainedMissingTransport.samples)}, extra=${JSON.stringify(report1.regionalTransportCompleteness!.reconciliation.unexplainedExtraTransport.samples)}`
    );
    assert.equal(report1.regionalTransportCompleteness!.reconciliation.unexplainedMissingTransport.count, 0);
    assert.equal(report1.regionalTransportCompleteness!.reconciliation.unexplainedExtraTransport.count, 0);
    assert.equal(report1.regionalTransportCompleteness!.reconciliation.duplicateTransportFeatureIds.count, 0);
    assert.equal(report1.regionalTransportCompleteness!.reconciliation.chunkExtentViolations.count, 0);

    // 6d. Source-to-output Regional 2D land & water completeness reconciliation (TKT-050)
    assert.ok(report1.regionalLandWaterCompleteness, 'Regional land & water completeness reconciliation must run when both index and RVMAP1 pack are present');
    assert.equal(
      report1.regionalLandWaterCompleteness!.reconciliation.reconciledCleanly,
      true,
      `Expected clean source-to-output land/water reconciliation, got missing=${JSON.stringify(report1.regionalLandWaterCompleteness!.reconciliation.unexplainedMissingLandWater.samples)}, extra=${JSON.stringify(report1.regionalLandWaterCompleteness!.reconciliation.unexplainedExtraLandWater.samples)}`
    );
    assert.equal(report1.regionalLandWaterCompleteness!.reconciliation.unexplainedMissingLandWater.count, 0);
    assert.equal(report1.regionalLandWaterCompleteness!.reconciliation.unexplainedExtraLandWater.count, 0);
    assert.equal(report1.regionalLandWaterCompleteness!.reconciliation.duplicateLandWaterFeatureIds.count, 0);
    assert.equal(report1.regionalLandWaterCompleteness!.reconciliation.chunkExtentViolations.count, 0);

    const md1 = formatGeographicCoverageAuditMarkdown(report1);
    assert.ok(
      md1.includes('### 6c. Source-to-Output Regional Road & Path Coverage Reconciliation'),
      'Markdown report must include Section 6c'
    );
    assert.ok(
      md1.includes('### 6d. Source-to-Output Regional Land & Water Coverage Reconciliation'),
      'Markdown report must include Section 6d'
    );

    // 6e. Stale F-01..F-04 findings must be reconciled as RESOLVED on clean v1.3.0+/v1.4.0+/v1.5.0 packs
    for (const fid of ['F-01', 'F-02', 'F-03', 'F-04']) {
      const finding = report1.findingsRegister.find((f) => f.id === fid);
      assert.ok(finding, `Expected finding ${fid} in register`);
      assert.equal(finding.severity, 'low', `${fid} must be downgraded to low when verified resolved on v1.5.0 pack`);
      assert.ok(finding.title.includes('[RESOLVED'), `${fid} title must explicitly mark resolved status on v1.5.0 pack`);
    }

    // 7. Empirical baked Local 3D mosaic decoded sample tiles and inspected featureInfos
    assert.ok(report1.bakedLocalMosaic);
    assert.equal(report1.bakedLocalMosaic!.totalTiles, 1);
    assert.ok(report1.bakedLocalMosaic!.sampledFeatureInfosTotal > 0);
    assert.ok(report1.bakedLocalMosaic!.sampledFeaturesWithOsmTags > 0);
    const comparison = compareMosaics(mosaicPath, mosaicPath);
    assert.equal(comparison.matchedTiles, 1);
    assert.equal(comparison.delta.decoded, 0);
    assert.ok(comparison.candidate.decoded > 0);
    assert.deepEqual(comparison.nonBuildingChanges, []);
    const volumesAudit = report1.bakedLocalMosaic!.buildingVolumes!;
    assert.equal(volumesAudit.reconciled,true);
    assert.ok(volumesAudit.fragments>0);
    assert.equal(volumesAudit.unique.rawBuildingRelations,1);
    assert.equal(volumesAudit.unique['excluded:absent'],1);
    assert.equal(volumesAudit.counts.missingPartFragments??0,0);
    assert.equal(volumesAudit.counts.missingOutlineFragments??0,0);
    assert.ok(volumesAudit.elevatedGroupSummary && typeof volumesAudit.elevatedGroupSummary.totalGroupsWithElevatedOrDisjoint === 'number');

    // 8. Semantic & navigation assessment covers all 10 required domains, updated for v1.5.0 (no stale v1.2 claims)
    assert.equal(report1.semanticNavigationAssessment.length, 10);
    const connectivityRow = report1.semanticNavigationAssessment.find(
      (r) => r.domainId === 'connectivity_and_junctions'
    );
    assert.ok(connectivityRow && connectivityRow.processingAssumptions.includes('v1.4.0+'));
    const buildingGeomRow = report1.semanticNavigationAssessment.find(
      (r) => r.domainId === 'building_footprints_and_entrances'
    );
    assert.ok(buildingGeomRow && buildingGeomRow.processingAssumptions.includes('v1.3.0+'));
    const openAreasRow = report1.semanticNavigationAssessment.find(
      (r) => r.domainId === 'traversable_open_areas'
    );
    assert.ok(openAreasRow && openAreasRow.processingAssumptions.includes('v1.5.0'));
    assert.ok(report1.findingsRegister.length >= 10);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('TKT-047 audit detects PBF vs SQLite index discrepancies when index rows or R*Tree entries are missing', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tkt047-diff-'));
  try {
    const pbfPath = path.join(tmpDir, 'source.osm.pbf');
    const sqlitePath = path.join(tmpDir, 'perturbed.sqlite');
    const fixture = buildComprehensiveSyntheticFixture();
    writeSyntheticPbf(pbfPath, fixture);

    await buildOverijsselSpatialIndex({
      pbfPath,
      outIndexPath: sqlitePath,
      allowCustomSnapshot: true,
      onProgress: () => {},
    });

    // Intentionally perturb the SQLite index to verify discrepancy detection
    const db = new DatabaseSync(sqlitePath);
    try {
      db.prepare('DELETE FROM ways WHERE id = 5017').run();
      db.prepare('DELETE FROM way_rtree WHERE id = 5001').run();
      const nodeRow = db.prepare('SELECT id FROM tagged_node_rtree LIMIT 1').get() as { id: number };
      db.prepare('DELETE FROM tagged_node_rtree WHERE id = ?').run(nodeRow.id);
    } finally {
      db.close();
    }

    const report = await runGeographicCoverageAudit({
      pbfPath,
      indexPath: sqlitePath,
      allowCustomSnapshot: true,
      generatedAtIso: '2026-12-14T12:00:00.000Z',
    });

    assert.equal(report.pbfVsIndexDiscrepancies.compared, true);
    assert.equal(report.pbfVsIndexDiscrepancies.wayCountDelta, -1);
    assert.ok(report.pbfVsIndexDiscrepancies.waysDroppedFromSpatialRtree >= 1);
    assert.equal(report.sqliteInventory!.unindexedElements.taggedNodesMissingFromRtree.count, 1);
    assert.equal(report.sqliteInventory!.regionalBuildingDiagnostics.unindexedBuildingWays.count, 1);
    assert.ok(
      report.pbfVsIndexDiscrepancies.discrepancies.some((d) => d.includes('Way count discrepancy')),
      'Discrepancy list must explicitly report missing way row'
    );
    assert.ok(
      report.pbfVsIndexDiscrepancies.discrepancies.some((d) => d.includes('way_rtree')),
      'Discrepancy list must explicitly report missing way_rtree entry'
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('TKT-047 audit handles missing inputs non-destructively, marks unverified areas explicitly, and honors CLI --strict mode', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tkt047-missing-'));
  try {
    const outJson = path.join(tmpDir, 'audit.json');
    const outMd = path.join(tmpDir, 'audit.md');
    const missingPbf = path.join(tmpDir, 'does-not-exist.osm.pbf');
    const missingIdx = path.join(tmpDir, 'does-not-exist.sqlite');

    // Non-strict run succeeds (exitCode=0) and writes valid JSON & Markdown reporting unavailable inputs
    const res = await runGeographicCoverageAuditCli(
      [
        '--no-defaults',
        `--pbf=${missingPbf}`,
        `--index=${missingIdx}`,
        `--out-json=${outJson}`,
        `--out-md=${outMd}`,
        '--quiet',
      ],
      tmpDir
    );

    assert.equal(res.exitCode, 0);
    assert.ok(res.report);
    assert.equal(res.report!.inputs.pbfSource.status, 'unavailable');
    assert.equal(res.report!.inputs.sqliteIndex.status, 'unavailable');
    assert.equal(res.report!.inputs.local3dMosaic.status, 'unavailable');
    assert.equal(res.report!.inputs.regional2dPack.status, 'unavailable');
    assert.equal(res.report!.evidenceSummary.hasFullOverijsselPbf, false);
    assert.equal(res.report!.evidenceSummary.empiricalFullOverijsselRenderingVerified, false);
    assert.ok(res.report!.evidenceSummary.unverifiedAreas.length >= 4);
    assert.ok(fs.existsSync(outJson), 'JSON report written atomically');
    assert.ok(fs.existsSync(outMd), 'Markdown report written atomically');

    const md = fs.readFileSync(outMd, 'utf-8');
    assert.ok(md.includes('Explicitly Unverified Areas'));
    assert.ok(md.includes('Geographic Coverage Matrix'));
    assert.ok(md.includes('Prioritized Findings Register'));

    // Strict mode returns exitCode 2 when a requested input is missing
    const strictRes = await runGeographicCoverageAuditCli(
      [
        '--no-defaults',
        `--pbf=${missingPbf}`,
        '--out-json=none',
        '--out-md=none',
        '--strict',
        '--quiet',
      ],
      tmpDir
    );
    assert.equal(strictRes.exitCode, 2);

    // Verify CLI flag parser defaults & overrides
    const parsed = parseGeographicCoverageAuditCliArgs(['--no-pbf', '--max-samples=10'], tmpDir);
    assert.equal(parsed.pbfPath, null);
    assert.equal(parsed.maxRepresentativeIds, 10);
    assert.ok(parsed.indexPath?.endsWith('overijssel-261114-8ae28196.sqlite'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
