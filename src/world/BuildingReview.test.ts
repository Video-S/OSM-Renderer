import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { convertBuildingMembers } from '../server/osm/OverijsselOsmStore';
import { LocalBuildingAudit } from '../server/osm/LocalBuildingAudit';
import { ringEvidence, roofOutcome, sourceRings } from '../server/osm/BuildingReview';
import { geometryCost } from '../../scripts/compare-local-building-cost';
import { resolveBuildings, dimensions } from './BuildingVolumes';
import { computeRingArea2D, hasPolygonRingSelfIntersection } from './LocalGeoJsonProvider';
import type { BuildingFeature as B } from '../types/MapFeature';
import type { DecodedTilePayload, TileManifestEntry } from './tiling/TilePackContract';

const box = (x: number, y: number, d: number): [number, number][] => [
  [x, y],
  [x + d, y],
  [x + d, y + d],
  [x, y + d],
  [x, y],
];
function host(): B {
  const ring = box(0, 0, 20);
  return {
    id: 'way/1-0',
    sourceFeatureId: 'way/1',
    type: 'building',
    buildingType: 'hotel',
    footprint: [ring, box(3, 3, 2)],
    osmTags: { building: 'hotel', 'building:levels': 2 },
    ...dimensions({ 'building:levels': 2 }, ring, 12),
  };
}
function accessory(): B {
  return {
    ...host(),
    id: 'way/2-0',
    sourceFeatureId: 'way/2',
    minHeight: 3.2,
    footprint: [box(10, 10, 3)],
    osmTags: { 'building:part': 'yes', 'building:min_level': 1 },
  };
}
test('An isolated elevated accessory leaves the mapped host, original hole and open underside', () => {
  const [part, remainder] = resolveBuildings([host(), accessory()]);
  assert.equal(part.parentId, 'way/1');
  assert.equal(remainder.sourceFeatureId, 'way/1');
  assert.equal(remainder.footprint.length, 3);
  assert.equal(
    remainder.footprint.reduce((n, r, i) => n + (i ? -1 : 1) * computeRingArea2D(r), 0),
    387,
  );
  assert.equal(remainder.height, 6.4);
});
test('Sub-threshold islands from a diagonal accessory do not discard the large remainder', () => {
  const part = accessory();
  part.footprint = [
    [
      [0, 0.2],
      [0.2, 0],
      [1, 0],
      [0, 1],
      [0, 0.2],
    ],
  ];
  const result = resolveBuildings([host(), part]);
  assert.equal(result.length, 2);
  assert.equal(computeRingArea2D(result[1].footprint[0]), 399.5);
  assert.equal(resolveBuildings([{ ...host(), levels: undefined }, accessory()]).length, 2);
});
test('Incomplete groups retain their non-overlapping remainder, including explicit groups', () => {
  const b = host(),
    p = accessory();
  assert.equal(resolveBuildings([b, { ...p, minHeight: 0 }]).length, 2);
  assert.equal(resolveBuildings([b, { ...p, footprint: [box(10, 10, 9)] }]).length, 2);
  const clipped = resolveBuildings([
    b,
    p,
    { ...accessory(), id: 'other', sourceFeatureId: 'way/3', footprint: [box(-1, 1, 3)] },
  ]);
  assert.equal(clipped.length, 3);
  assert.equal(
    clipped[2].footprint.reduce((n, r, i) => n + (i ? -1 : 1) * computeRingArea2D(r), 0),
    381,
  );
  b.osmTags._outlineRelations = 'relation/8';
  p.osmTags._partRelations = 'relation/8';
  assert.equal(resolveBuildings([b, p]).length, 2);
});

test('Station-like partial roof and tower retain the remaining mapped exterior', () => {
  const b: B = {
    ...host(),
    footprint: [box(0, 0, 20)],
    buildingType: 'train_station',
    levels: undefined,
    height: 13,
    osmTags: { building: 'train_station', min_level: '-1', max_level: '0' },
    outerRingOsmNodeIds: ['1', '2', '3', '4', '1'],
  };
  const roof: B = {
    ...accessory(),
    footprint: [box(2, 2, 8)],
    isRoofOnly: true,
    buildingType: 'roof',
    minHeight: 0,
    height: 4,
    osmTags: { 'building:part': 'roof' },
  };
  const tower: B = {
    ...accessory(),
    id: 'way/3-0',
    sourceFeatureId: 'way/3',
    footprint: [box(14, 14, 4)],
    minHeight: 0,
    height: 23,
    osmTags: { 'building:part': 'yes', height: '23' },
  };
  const groups: Parameters<NonNullable<Parameters<typeof resolveBuildings>[1]>>[0][] = [];
  const result = resolveBuildings([b, roof, tower], (g) => groups.push(g));
  assert.equal(result.length, 3);
  assert.equal(result[0].isRoofOnly, true);
  assert.equal(result[1].height, 23);
  const remainder = result[2];
  assert.equal(remainder.id, 'way/1-0-remainder');
  assert.equal(remainder.sourceFeatureId, b.sourceFeatureId);
  assert.equal(remainder.height, 13);
  assert.equal(remainder.footprint.length, 3);
  assert.equal(remainder.osmTags['_3d:remainder'], true);
  assert.equal(remainder.outerRingOsmNodeIds, undefined);
  assert.equal(groups[0].uncovered, 320);
  assert.equal(groups[0].retained, 320);
});


test('A 0.116 m² neighbouring canopy overlap clips only that area, not the entire remainder', () => {
  const b = host();
  const part = accessory();
  const canopy: B = {
    ...host(),
    id: 'way/3-0',
    sourceFeatureId: 'way/3',
    buildingType: 'roof',
    isRoofOnly: true,
    height: 4,
    minHeight: 0,
    osmTags: { building: 'roof', layer: '1' },
    footprint: [[[-1, 7], [0.058, 7], [0.058, 9], [-1, 9], [-1, 7]]],
  };
  const groups: Parameters<NonNullable<Parameters<typeof resolveBuildings>[1]>>[0][] = [];
  const result = resolveBuildings([b, part, canopy], (g) => groups.push(g));
  assert.equal(result.length, 3);
  assert.ok(result.includes(canopy));
  assert.ok(result.includes(part));
  const remainder = result.find((p) => p.osmTags?.['_3d:remainder'])!;
  assert.ok(remainder);
  assert.equal(remainder.sourceFeatureId, b.sourceFeatureId);
  const retainedArea = remainder.footprint.reduce(
    (n, ring, i) => n + (i ? -1 : 1) * computeRingArea2D(ring),
    0,
  );
  assert.ok(Math.abs(retainedArea - 386.884) < 1e-8);
  assert.ok(Math.abs(groups[0].retained - retainedArea) < 1e-8);
  assert.equal(groups[0].uncovered, 387);
});

test('Complete groups need no remainder; open outlines and level collections are not infilled', () => {
  const b = host();
  const complete = { ...accessory(), footprint: b.footprint, minHeight: 0 };
  assert.equal(resolveBuildings([b, complete]).length, 1);
  assert.equal(resolveBuildings([{ ...host(), isRoofOnly: true }, accessory()]).length, 1);
  assert.equal(
    resolveBuildings([{ ...host(), osmTags: { building: 'yes', _levelRelations: 'relation/9' } }, accessory()]).length,
    1,
  );
});

test('Disconnected remainder components receive stable identities and preserve source holes', () => {
  const b = host();
  const stripe: B = {
    ...accessory(),
    minHeight: 0,
    footprint: [[[8, 0], [12, 0], [12, 20], [8, 20], [8, 0]]],
  };
  const result = resolveBuildings([b, stripe]);
  const remainders = result.slice(1);
  assert.deepEqual(remainders.map((r) => r.id), ['way/1-0-remainder', 'way/1-0-remainder-1']);
  assert.equal(remainders[0].footprint.length, 2);
  assert.equal(remainders[1].footprint.length, 1);
  assert.equal(
    remainders.reduce((total, r) =>
      total + r.footprint.reduce((n, ring, i) => n + (i ? -1 : 1) * computeRingArea2D(ring), 0), 0),
    316,
  );
  assert.ok(remainders.every((r) => r.sourceFeatureId === 'way/1' && r.osmTags['_3d:remainder']));
});

test('Duplicate outer and level collections retain provenance without separately extruding collections', () => {
  const elements: any[] = box(0, 0, 10)
    .slice(0, 4)
    .map(([lon, lat], i) => ({ type: 'node', id: i + 1, lat, lon }));
  elements.push(
    {
      type: 'way',
      id: 10,
      nodes: [1, 2, 3, 4, 1],
      tags: { 'building:part': 'university', name: 'Cube' },
    },
    {
      type: 'relation',
      id: 20,
      tags: { type: 'multipolygon', building: 'university' },
      members: [{ type: 'way', ref: 10, role: 'outer' }],
    },
    { type: 'relation', id: 21, tags: { type: 'level', 'building:part': 'yes' }, members: [] },
    {
      type: 'relation',
      id: 22,
      tags: { type: 'building' },
      members: [
        { type: 'relation', ref: 20, role: 'outline' },
        { type: 'relation', ref: 21, role: 'level_0' },
      ],
    },
  );
  const features = convertBuildingMembers({ elements }).features;
  const tags = features.find((f) => f.id === 'relation/20').properties;
  assert.equal(tags._outerWays, 'way/10');
  assert.equal(JSON.parse(tags._outerPartTags)['way/10'].name, 'Cube');
  assert.equal(tags._levelRelations, 'relation/21');
  assert.ok(!features.some((f) => f.id === 'relation/21' || f.properties['building:part']));
});
test('Thin simple polygons retain conservative rejection but are distinguished from crossings', () => {
  const ring: [number, number][] = [
    [0, 0],
    [10, 0],
    [0, 0.1],
    [0, 0],
  ];
  assert.equal(hasPolygonRingSelfIntersection(ring), true);
  assert.equal(ringEvidence(ring), 'nearReversal');
  assert.equal(
    ringEvidence([
      [0, 0],
      [5, 4],
      [0, 4],
      [4, 0],
      [0, 0],
    ]),
    'properCrossing',
  );
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(
      "CREATE TABLE ways(id,refs_json); CREATE TABLE nodes(id,lon,lat); INSERT INTO ways VALUES(1,'[1,2,3,1]'); INSERT INTO nodes VALUES(1,0,0),(2,0.001,0),(3,0,0.00001)",
    );
    assert.equal(sourceRings(db, 'way/1')[0].status, 'nearReversal');
  } finally {
    db.close();
  }
});
test('Roof fallback reasons require component-level evidence', () => {
  assert.equal(roofOutcome('gambrel', 'flat', 'flat'), 'unsupportedShape');
  assert.equal(roofOutcome('hipped', 'flat', 'flat'), 'invalidDimensions');
  assert.equal(roofOutcome('hipped', 'flat', 'hipped'), 'geometryFallback');
  assert.equal(roofOutcome('hipped', 'flat'), 'unverified');
});
test('One incomplete parent and two parts with one conflicting emission across tiles', () => {
  const a = new LocalBuildingAudit();
  for (const tx of [1, 2]) {
    const featureInfos = [0, 1].map((i) => ({
      id: 'way/3-' + i,
      sourceFeatureId: 'way/3',
      category: 'Building',
      osmTags: {
        'building:part': 'yes',
        '_3d:parent': 'way/1',
        '_3d:incomplete': true,
        'roof:shape': 'gabled',
        '_3d:roof': tx === 2 && i ? 'flat' : 'gabled',
      },
    }));
    a.observe({
      tx,
      ty: 0,
      featureInfos,
      meshes: [
        {
          layer: 'buildings',
          singleFeatureIdx: -1,
          positions: new Float32Array(18),
          materialSlotKeys: [],
          faceRanges: [0, 1].map((i) => ({ startFace: i, endFace: i + 1, infoIdx: i })),
        },
      ],
    } as unknown as DecodedTilePayload);
  }
  const v = a.report(false);
  assert.equal(v.unique.incompleteParents, 1);
  assert.equal(v.unique['incomplete:true'], 2);
  assert.equal(v.fragments, 4);
  assert.deepEqual(v.inconsistentRoofIds, ['way/3-1']);
  assert.equal(v.roofTransitions['gabled -> gabled (emitted)'], 1);
});
test('Geometry cost distinguishes stored counts, non-indexed triangles and expanded instances', () => {
  const t = {
    totalTriangles: 0,
    totalVertices: 0,
    meshes: [
      { layer: 'buildings', groups: [], materialSlotKeys: ['test'], positions: new Float32Array(18) },
    ],
    instancedBatches: [{ layer: 'foliage', prototypeKind: 'tree_broadleaved', instanceCount: 2 }],
  } as unknown as DecodedTilePayload;
  const r = geometryCost(t, { triCount: 1 } as TileManifestEntry);
  assert.equal(r.static, 2);
  assert.equal(r.instanced, 480);
  assert.equal(r.decodedMinusHeader, 482);
  assert.equal(r.headerMinusManifest, -1);
});
