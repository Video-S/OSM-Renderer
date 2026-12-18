import test from 'node:test';
import assert from 'node:assert/strict';
import * as T from 'three';
import { dimensions, metres, resolveBuildings, buildingColor } from './BuildingVolumes';
import { pitchRoof, sharedWalls, omitSharedWalls } from './BuildingRoof';
import { createShapeFromRings } from './GeometryBuilder';
import { classifyGeoJsonFeature } from './FeatureCatalogue';
import type { BuildingFeature as B } from '../types/MapFeature';
import { resolveMaterialSlotKeysFromMesh } from './tiling/TilePackContract';
type P = [number, number];
const rect = (x: number, z: number, X: number, Z: number): P[] => [
  [x, z],
  [X, z],
  [X, Z],
  [x, Z],
  [x, z],
];
const box = rect(-8, -4, 8, 4);
test('Local physical building exclusions and independent positive controls', () => {
  for (const building of [
    'no',
    'demolished',
    'razed',
    'planned',
    'removed',
    'proposed',
    'destroyed',
    'construction',
  ])
    assert.notEqual(classifyGeoJsonFeature({ building }, 'Polygon').category, 'building');
  for (const tags of [
    { building: 'abandoned' },
    { building: 'ruins' },
    { 'building:part': 'roof' },
    { amenity: 'shelter' },
    { man_made: 'tower' },
    { building: 'yes', location: 'underground', 'building:levels': 1 },
  ])
    assert.equal(classifyGeoJsonFeature(tags, 'Polygon').category, 'building');
  assert.notEqual(
    classifyGeoJsonFeature({ building: 'yes', location: 'underground' }, 'Polygon').category,
    'building',
  );
});
test('Units and non-additive roof, level and minimum height semantics', () => {
  assert.equal(metres('5\' 6"'), 1.6764000000000001);
  for (const x of ['Infinity', '-1', '1;2', '12x', NaN]) assert.equal(metres(x), undefined);
  const t = { 'roof:shape': 'gabled', 'roof:height': 2, 'building:levels': 3, 'building:min_level': 1 };
  const d = dimensions(t, box, 7);
  assert.ok(Math.abs(d.height - 11.6) < 1e-8);
  assert.equal(d.minHeight, 3.2);
  assert.equal(dimensions({ ...t, height: 12, min_height: 6 }, box, 7).height, 12);
  assert.equal(dimensions({ height: 1 }, box, 7).height, 1);
  assert.equal(dimensions({ height: 1, min_height: 2 }, box, 7), undefined);
  assert.equal(dimensions({ height: 'bogus' }, box, 7).height, 7);
  assert.equal(dimensions({ 'roof:shape': 'onion' }, box, 7).roofPlan.shape, 'flat');
  assert.equal(dimensions({ 'roof:shape': 'gabled', 'roof:levels': 1 }, box, 12).roofPlan.roof, 3.2);
  assert.ok(
    Math.abs(dimensions({ 'roof:shape': 'gabled', 'roof:angle': 45 }, box, 12).roofPlan.roof - 4) < 1e-8,
  );
});
test('Grouping respects holes, overlapping vertical intervals, explicit precedence and incomplete coverage', () => {
  const b = (id: string, part: boolean, r: P[], base = 0): B => ({
    sourceFeatureId: id,
    id,
    footprint: [r],
    type: 'building',
    buildingType: 'yes',
    minHeight: base,
    height: base + 4,
    osmTags: part ? { 'building:part': 'yes' } : { building: 'yes' },
  });
  const outer = b('a', false, box),
    lower = b('l', true, rect(3, 1, 6, 3)),
    upper = b('u', true, lower.footprint[0], 6);
  outer.footprint.push(rect(-1, -1, 1, 1));
  const orphan = b('o', true, rect(-0.5, -0.5, 0.5, 0.5));
  const resolved = resolveBuildings([outer, lower, upper, orphan]);
  assert.deepEqual(
    resolved.map((p) => p.association),
    ['contained', 'contained', 'orphan', undefined],
  );
  assert.equal(resolved[3].id, 'a-remainder');
  assert.equal(resolved[3].osmTags?.['_3d:remainder'], true);
  assert.equal(upper.incomplete, true);
  const other = b('b', false, box);
  resolveBuildings([outer, other, lower]);
  assert.equal(lower.association, 'ambiguous');
  other.osmTags._outlineRelations = 'relation/9';
  lower.osmTags._partRelations = 'relation/9';
  resolveBuildings([outer, other, lower]);
  assert.equal(lower.parentId, 'b');
});
for (const shape of ['flat', 'gabled', 'skillion', 'hipped', 'pyramidal']) {
  test(shape + ' roof conserves top area and outward normals above an elevated courtyard', () => {
    const rings = [box, rect(2, -1, 4, 1)];
    const plan = dimensions(
      { height: 12, min_height: 6, 'roof:shape': shape, 'roof:height': 2 },
      box,
      10,
    ).roofPlan;
    const shell = new T.ExtrudeGeometry(createShapeFromRings(rings), { depth: 6, bevelEnabled: false })
      .rotateX(-Math.PI / 2)
      .translate(0, 6, 0);
    const g = pitchRoof(shell, plan, 12, 1);
    const pos = g.getAttribute('position'),
      normal = g.getAttribute('normal');
    assert.ok(Array.from(normal.array).every(Number.isFinite));
    let area = 0,
      peak = -Infinity;
    for (let i = 0; i < pos.count; i += 3) {
      const [a, b, c] = [0, 1, 2].map((j) => new T.Vector3().fromBufferAttribute(pos, i + j));
      const f = new T.Triangle(a, b, c);
      assert.ok(f.getArea() > 1e-9);
      for (const v of [a, b, c]) {
        assert.ok(v.y >= 6 && v.y <= 12);
        peak = Math.max(peak, v.y);
      }
      const n = f.getNormal(new T.Vector3());
      if (n.y > 0.001) {
        area += n.y * f.getArea();
        assert.ok(a.y >= 10);
      }
      if (n.y < -0.001) assert.equal(a.y, 6);
    }
    assert.equal(peak, 12);
    assert.ok(Math.abs(area - 124) < 1e-4);
    if (shape !== 'flat') assert.notEqual(shell, g);
    g.dispose();
  });
}
test('Roof axes and mapped finishes survive slot encoding', () => {
  const plan = dimensions({ 'roof:shape': 'skillion', 'roof:direction': 'E' }, box, 10).roofPlan;
  assert.ok(Math.abs(plan.s + 1) < 1e-6);
  assert.ok(Math.abs(dimensions({ 'roof:orientation': 'across' }, box, 10).roofPlan.c) < 1e-6);
  assert.equal(
    buildingColor({ 'building:material': 'brick', 'building:colour': 'red' }, 'building'),
    'red',
  );
  assert.deepEqual(resolveMaterialSlotKeysFromMesh('buildings', 'Buildings_arch_industrial||red'), [
    'building:roof:arch_industrial',
    'building:colour:wall:red',
  ]);
});

test('Adjacent siblings remove only equal-height shared walls', () => {
  const siblings = [-4, 0].map((x, i): B => ({
    id: String(i),
    parentId: 'way/77',
    buildingType: 'yes',
    type: 'building',
    height: 4,
    minHeight: 0,
    footprint: [rect(x, 0, x + 4, 4)],
  }));
  const walls = sharedWalls(siblings);
  for (const b of siblings) {
    const g = new T.ExtrudeGeometry(createShapeFromRings(b.footprint), {
      depth: 4,
      bevelEnabled: false,
    }).rotateX(-Math.PI / 2);
    omitSharedWalls(g, walls.get(b.id)!);
    assert.equal(g.getAttribute('position').count, 30);
    g.dispose();
  }
  siblings[0].height = 5;
  assert.equal(sharedWalls(siblings).size, 0);
});
test('Rotated concave gable preserves footprint area without capping the notch', () => {
  const ring: P[] = [
    [0, 0],
    [8, 0],
    [8, 2],
    [4, 2],
    [4, 4],
    [0, 4],
    [0, 0],
  ].map(([x, z]) => [0.8 * x - 0.6 * z, 0.6 * x + 0.8 * z]);
  const plan = dimensions({ 'roof:shape': 'gabled', 'roof:height': 1, height: 7 }, ring, 10).roofPlan;
  const shell = new T.ExtrudeGeometry(createShapeFromRings([ring]), {
    depth: 7,
    bevelEnabled: false,
  }).rotateX(-Math.PI / 2);
  const g = pitchRoof(shell, plan, 7, 1);
  assert.notEqual(g, shell);
  const pos = g.getAttribute('position');
  let area = 0;
  for (let i = 0; i < pos.count; i += 3) {
    const [a, b, c] = [0, 1, 2].map((j) => new T.Vector3().fromBufferAttribute(pos, i + j));
    const f = new T.Triangle(a, b, c);
    area += Math.max(0, f.getArea() * f.getNormal(new T.Vector3()).y);
  }
  assert.ok(Math.abs(area - 24) < 0.0001);
  g.dispose();
});
