import * as T from 'three';
import type { BuildingFeature } from '../types/MapFeature';
type Plane = (p: T.Vector3) => number;

// Each roof is the lower envelope of affine planes. Partition the existing
// earcut triangles (including walls) where the winning plane changes. This
// preserves holes and winding even when the ridge crosses several wings.
function clip(poly: T.Vector3[], distance: Plane) {
  const out: T.Vector3[] = [];
  let a = poly.at(-1)!;
  for (const b of poly) {
    const da = distance(a),
      db = distance(b);
    if (da < 0 !== db < 0) out.push(a.clone().lerp(b, da / (da - db)));
    if (db >= 0) out.push(b);
    a = b;
  }
  return out;
}
export function pitchRoof(
  g: T.BufferGeometry,
  plan: BuildingFeature['roofPlan'],
  top: number,
  scale: number,
) {
  if (!plan?.roof) return g;
  const { left, right, near, far, c, s, shape } = plan;
  const width = far - near,
    length = right - left;
  const u = (p: T.Vector3) => c * p.x + s * p.z;
  const v = (p: T.Vector3) => c * p.z - s * p.x;
  const planes: Plane[] = [(p) => (far - v(p)) / (shape === 'skillion' ? width : width / 2)];
  if (shape !== 'skillion') planes.push((p) => ((v(p) - near) * 2) / width);
  if (shape === 'pyramidal' || shape === 'hipped') {
    const run = shape === 'pyramidal' ? length / 2 : Math.min(length / 3, width / 2);
    planes.push(
      (p) => (u(p) - left) / run,
      (p) => (right - u(p)) / run,
    );
  }
  const out = new T.BufferGeometry(),
    positions: number[] = [],
    attr = g.getAttribute('position');
  let peak = -Infinity;
  // ExtrudeGeometry stores the thickness as Float32 before applying the
  // base translation, so the resulting cap can differ by one ULP.
  g.computeBoundingBox();
  const cap = g.boundingBox!.max.y;
  for (const group of g.groups) {
    const start = positions.length / 3;
    for (let i = group.start; i < group.start + group.count; i += 3) {
      const tri = [0, 1, 2].map((j) => new T.Vector3().fromBufferAttribute(attr, i + j));
      const isUpper = (p: T.Vector3) => p.y === cap;
      if (!tri.some(isUpper)) {
        for (const p of tri) positions.push(...p.toArray());
        continue;
      }
      for (const plane of planes) {
        let poly = tri;
        for (const other of planes) {
          if (other === plane || !poly.length) continue;
          if (
            planes.indexOf(other) < planes.indexOf(plane) &&
            poly.every((p) => Math.abs(other(p) - plane(p)) < 1e-10)
          ) {
            poly = [];
            break;
          }
          poly = clip(poly, (p) => other(p) - plane(p));
        }
        // interpolate the top vertex weight when an edge in a wall is split
        const bottom = Math.min(...tri.map((p) => p.y));
        const raised = poly.map((p) => {
          const weight = isUpper(p) ? 1 : (p.y - bottom) / (cap - bottom);
          const y = Math.fround(
            p.y - weight * plan.roof * scale * (1 - T.MathUtils.clamp(plane(p), 0, 1)),
          );
          peak = Math.max(peak, y);
          return new T.Vector3(Math.fround(p.x), y, Math.fround(p.z));
        });
        for (let j = 2; j < raised.length; j++) {
          const face = new T.Triangle(raised[0], raised[j - 1], raised[j]);
          if (face.getArea() > 1e-9)
            positions.push(...face.a.toArray(), ...face.b.toArray(), ...face.c.toArray());
        }
      }
    }
    out.addGroup(start, positions.length / 3 - start, group.materialIndex);
  }
  if (!(Math.abs(peak - top) < 0.002)) {
    out.dispose();
    return g;
  }
  out.setAttribute('position', new T.Float32BufferAttribute(positions, 3));
  out.setAttribute('uv', new T.BufferAttribute(new Float32Array((positions.length / 3) * 2), 2));
  out.computeVertexNormals();
  g.dispose();
  return out;
}

// A narrow alternative to solid boolean operations. Only cancel a complete
// matching edge between flat siblings at identical vertical intervals.
export function sharedWalls(buildings: BuildingFeature[]) {
  const edges = new Map<string, { id: string; reverse: boolean }[]>();
  const walls = new Map<string, Set<string>>();
  for (const b of buildings) {
    if (!b.parentId || b.isRoofOnly || b.roofPlan?.roof || b.liveClip) continue;
    const ring = b.footprint[0];
    const clockwise = T.ShapeUtils.isClockWise(ring.map((p) => new T.Vector2(...p)));
    for (let i = 0; i < ring.length; i++) {
      const a = ring[i].map(Math.fround).join(','),
        d = ring[(i + 1) % ring.length].map(Math.fround).join(',');
      if (a === d) continue;
      const edge = [a, d].sort().join('|');
      const key = [b.parentId, b.minHeight, b.height, edge].join(':');
      const list = edges.get(key) ?? [];
      list.push({ id: b.id, reverse: a < d !== clockwise });
      edges.set(key, list);
    }
  }
  for (const [key, list] of edges) {
    if (list.length !== 2 || list[0].reverse === list[1].reverse || list[0].id === list[1].id) continue;
    for (const { id } of list) {
      const set = walls.get(id) ?? new Set();
      set.add(key.slice(key.lastIndexOf(':') + 1));
      walls.set(id, set);
    }
  }
  return walls;
}

export function omitSharedWalls(g: T.BufferGeometry, edges: Set<string>) {
  const pos = g.getAttribute('position');
  const retained: number[] = [];
  const groups = g.groups.slice();
  g.clearGroups();
  for (const group of groups) {
    const start = retained.length;
    for (let i = group.start; i < group.start + group.count; i += 3) {
      const keys = [i, i + 1, i + 2].map((j) =>
        [pos.getX(j), pos.getZ(j)].map((v) => (Math.abs(v) < 1e-9 ? 0 : v)).join(','),
      );
      if (group.materialIndex === 1 && edges.has([...new Set(keys)].sort().join('|'))) continue;
      retained.push(i, i + 1, i + 2);
    }
    if (retained.length > start) g.addGroup(start, retained.length - start, group.materialIndex);
  }
  for (const [name, attr] of Object.entries(g.attributes)) {
    const values = new Float32Array(retained.length * attr.itemSize);
    retained.forEach((v, i) => {
      for (let k = 0; k < attr.itemSize; k++) values[i * attr.itemSize + k] = attr.getComponent(v, k);
    });
    g.setAttribute(name, new T.BufferAttribute(values, attr.itemSize));
  }
}
