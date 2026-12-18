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
  const noLevels = resolveBuildings([{ ...host(), levels: undefined }, accessory()]);
  assert.equal(noLevels.length, 2);
  assert.equal(noLevels[1].osmTags?.['_3d:remainder'], true);
});
test('Incomplete groups emit non-overlapping remainders while complete and roof-only hosts do not', () => {
  const b = host(),
    p = accessory();
  // Ground-level part covering part of host leaves uncovered host remainder (396 - 9 = 387 m²).
  const groundPartRes = resolveBuildings([b, { ...p, minHeight: 0 }]);
  assert.equal(groundPartRes.length, 2);
  assert.equal(groundPartRes[1].id, 'way/1-0-remainder');
  // Larger part covering 81 m² leaves 315 m² uncovered remainder.
  const majorPartRes = resolveBuildings([b, { ...p, footprint: [box(10, 10, 9)] }]);
  assert.equal(majorPartRes.length, 2);
  assert.equal(
    majorPartRes[1].footprint.reduce((n, r, i) => n + (i ? -1 : 1) * computeRingArea2D(r), 0),
    315,
  );
  // Overlapping non-member part is subtracted rather than discarding the entire host remainder.
  const overlapPart = { ...accessory(), id: 'other', sourceFeatureId: 'way/99', footprint: [box(-1, 1, 3)] };
  const overlapRes = resolveBuildings([b, p, overlapPart]);
  assert.equal(overlapRes.length, 3);
  const overlapRem = overlapRes.find((x) => x.id === 'way/1-0-remainder');
  assert.ok(overlapRem);
  // 400 outer - 4 hole - 9 member part - 6 overlap from box(-1,1,3) intersecting [0,20]x[0,20] = 381 m²
  assert.equal(
    overlapRem.footprint.reduce((n, r, i) => n + (i ? -1 : 1) * computeRingArea2D(r), 0),
    381,
  );
  // Relation-linked incomplete group also preserves uncovered host footprint.
  const relHost = host();
  const relPart = accessory();
  relHost.osmTags._outlineRelations = 'relation/8';
  relPart.osmTags._partRelations = 'relation/8';
  const relRes = resolveBuildings([relHost, relPart]);
  assert.equal(relRes.length, 2);
  assert.equal(relRes[1].id, 'way/1-0-remainder');
  // Complete breakdown emits zero remainders.
  const completePart: B = { ...accessory(), footprint: host().footprint, minHeight: 0 };
  assert.equal(resolveBuildings([host(), completePart]).length, 1);
  // Open roof-only host emits zero solid remainders.
  assert.equal(resolveBuildings([{ ...host(), isRoofOnly: true }, accessory()]).length, 1);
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
