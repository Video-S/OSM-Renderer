import pc from 'polygon-clipping';
import type { BuildingFeature as B, RawGeoJsonProperties as Tags } from '../types/MapFeature';
import { ShapeUtils, Vector2, Color } from 'three';

import { absentBuildings } from './BuildingLifecycle';
export function isPart(t: Tags) {
  return !!t['building:part'] && t['building:part'] !== 'no';
}
export function exclusion(t: Tags) {
  const kind = String(isPart(t) ? t['building:part'] : t.building)
    .trim()
    .toLowerCase();
  if (
    absentBuildings.has(kind) ||
    absentBuildings.has(String(t.building)) ||
    [...absentBuildings].some((k) => k !== 'no' && t[k] === 'yes')
  )
    return 'absent';
  if (kind === 'construction' || t.building === 'construction' || t.construction === 'building')
    return 'construction';
  if (
    (t.location === 'underground' || (Number(t.layer) < 0 && Number(t['building:levels']) === 0)) &&
    !(Number(t['building:levels']) > 0)
  )
    return 'underground';
}
export function metres(v: unknown) {
  const s = String(v).trim().toLowerCase();
  const m = /^(\d+(?:\.\d+)?|\.\d+)\s*(m|metres?|meters?|ft|feet|'|cm)?(?:\s*(\d+(?:\.\d+)?)")?$/.exec(
    s,
  );
  if (!m || (m[3] && m[2] !== "'")) return;
  const n =
    +m[1] * (m[2] === 'cm' ? 0.01 : ["'", 'ft', 'feet'].includes(m[2]) ? 0.3048 : 1) +
    Number(m[3] || 0) * 0.0254;
  if (Number.isFinite(n) && n <= 10000) return n;
}
function count(v: unknown) {
  if (/^\d+$/.test(String(v)) && Number(v) <= 1000) return Number(v);
}
type Point = [number, number];
export const roofTypes = ['flat', 'gabled', 'skillion', 'hipped', 'pyramidal'];
export function dimensions(t: Tags, points: Point[], fallback: number, storey = 3.2) {
  const levels = count(t['building:levels']) || undefined;
  const min = metres(t.min_height),
    skip = count(t['building:min_level']);
  const base = min ?? (skip ?? 0) * storey;
  const mapped = metres(t.height) || undefined;
  const requested = String(t['roof:shape'] || 'flat').toLowerCase();
  let shape = roofTypes.includes(requested) ? requested : 'flat';
  let angle = 0,
    longest = 0;
  for (let i = 0; i < points.length; i++) {
    const [x, z] = points[i],
      [u, v] = points[(i + 1) % points.length];
    const len = Math.hypot(u - x, v - z);
    const a = (Math.atan2(v - z, u - x) + Math.PI) % Math.PI;
    if (len > longest + 1e-6 || (Math.abs(len - longest) < 1e-6 && a < angle)) {
      angle = a;
      longest = len;
    }
  }
  if (t['roof:orientation'] === 'across') angle += Math.PI / 2;
  const dir = String(t['roof:direction'] ?? '')
    .trim()
    .toUpperCase();
  const compass = 'N NNE NE ENE E ESE SE SSE S SSW SW WSW W WNW NW NNW'.split(' ').indexOf(dir);
  const degrees = compass >= 0 ? compass * 22.5 : Number(dir);
  if (dir && degrees >= 0 && degrees <= 360) angle = (degrees * Math.PI) / 180 - Math.PI;
  // local +z points south. v is the downslope axis.
  const c = Math.cos(angle),
    s = Math.sin(angle);
  let left = Infinity,
    right = -Infinity,
    near = Infinity,
    far = -Infinity;
  for (const [x, z] of points) {
    const u = x * c + z * s,
      v = z * c - x * s;
    left = Math.min(left, u);
    right = Math.max(right, u);
    near = Math.min(near, v);
    far = Math.max(far, v);
  }
  const width = far - near,
    length = right - left;
  const pitch = Number(t['roof:angle']);
  const run = shape === 'skillion' ? width : width / 2;
  const rise = metres(t['roof:height']),
    attic = count(t['roof:levels']);
  const slope = pitch > 0 && pitch < 90 ? Math.tan((pitch * Math.PI) / 180) * run : undefined;
  let roof =
    shape === 'flat'
      ? 0
      : (rise ?? (attic !== undefined ? attic * storey : (slope ?? Math.min(3, run * 0.5))));
  if (roof > 10000 || !Number.isFinite(roof)) roof = 0;
  const derived = levels
    ? levels * storey + (rise ?? (attic !== undefined ? attic * storey : roof))
    : undefined;
  const top = mapped ?? (derived && derived > base ? derived : base + fallback);
  if (top <= base) return;
  if (roof <= 0 || roof >= top - base || width < 0.001 || length < 0.001) {
    shape = 'flat';
    roof = 0;
  }
  return {
    height: top,
    minHeight: base,
    levels,
    roofPlan: {
      shape,
      requested,
      roof,
      c,
      s,
      left,
      right,
      near,
      far,
      heightSource: mapped ? 'mapped' : derived === top ? 'derived' : 'default',
      baseSource: min !== undefined ? 'mapped' : skip !== undefined ? 'derived' : 'default',
      roofSource: !roof
        ? 'none'
        : rise !== undefined
          ? 'mapped'
          : attic !== undefined || slope !== undefined
            ? 'derived'
            : 'default',
    },
  };
}

function area(poly: Point[][]) {
  return poly.reduce(
    (sum, r, i) => sum + (i ? -1 : 1) * Math.abs(ShapeUtils.area(r.map((p) => new Vector2(...p)))),
    0,
  );
}
export type GroupReview = {
  parent: string;
  component: string;
  partIds: string[];
  elevated: number;
  area: number;
  uncovered: number | null;
  retained: number;
};
export function resolveBuildings(all: B[], review?: (group: GroupReview) => void) {
  const parts = all.filter((b) => isPart(b.osmTags ?? {}));
  if (!parts.length) return all;
  const bounds = (b: B) => {
    const xs = b.footprint[0].map((p) => p[0]),
      zs = b.footprint[0].map((p) => p[1]);
    return { b, x: Math.min(...xs), z: Math.min(...zs), X: Math.max(...xs), Z: Math.max(...zs) };
  };
  const parents = all.filter((b) => !isPart(b.osmTags ?? {})).map(bounds);
  const partBounds = parts.map(bounds);
  const groups = new Map<B, B[]>();
  for (const p of parts) {
    delete p.parentId;
    delete p.incomplete;
    const rel = p.osmTags?._partRelations;
    const ids = String(rel || '').split(',');
    const [x, z] = p.footprint[0][0];
    const candidates = parents.filter((o) => {
      if (rel)
        return String(o.b.osmTags?._outlineRelations || '')
          .split(',')
          .some((id) => ids.includes(id));
      if (o.x > x || o.z > z || o.X < x || o.Z < z) return false;
      try {
        return (
          pc.intersection(o.b.footprint, p.footprint).reduce((a, r) => a + area(r), 0) >=
          0.999 * area(p.footprint)
        );
      } catch {
        return false;
      }
    });
    const identities = new Set(candidates.map((o) => o.b.sourceFeatureId));
    if (identities.size !== 1) {
      p.association = identities.size ? 'ambiguous' : 'orphan';
      continue;
    }
    p.association = rel ? 'relation' : 'contained';
    p.parentId = candidates[0].b.sourceFeatureId;
    for (const { b } of candidates) {
      const group = groups.get(b) ?? [];
      group.push(p);
      groups.set(b, group);
    }
  }
  const remnants: B[] = [];
  for (const [b, members] of groups) {
    const total = area(b.footprint);
    let uncovered: number | null = null;
    let retained = 0;
    for (const p of members) {
      for (const key of ['_outerWays', '_outerPartTags', '_levelRelations']) {
        const value = b.osmTags?.[key];
        if (!value) continue;
        const own = p.osmTags?.[key];
        if (key === '_outerPartTags' && own) {
          p.osmTags = { ...p.osmTags, _parentOuterPartTags: value };
          continue;
        }
        const merged = own ? [...new Set([own, value].join(',').split(','))].sort().join(',') : value;
        p.osmTags = { ...p.osmTags, [key]: merged };
      }
    }
    try {
      const remaining = pc.difference(b.footprint, ...members.map((p) => p.footprint));
      uncovered = remaining.reduce((a, r) => a + area(r), 0);
      // Parts describe mapped volumes, but their presence alone is not proof
      // that the outline is fully decomposed. Retain the uncovered portion of
      // a mapped solid outline as inferred geometry. Subtract every part in
      // plan view, including elevated and roof-only parts, so we never invent
      // solid mass underneath an explicitly open/elevated structure.
      const tags = b.osmTags ?? {};
      const solidOutline =
        Boolean(tags.building) &&
        !exclusion(tags) &&
        !b.isRoofOnly &&
        !['roof', 'carport', 'canopy', 'grandstand', 'shelter'].includes(b.buildingType) &&
        tags.location !== 'overhead' &&
        !tags._levelRelations;
      if (solidOutline) {
        const host = parents.find((o) => o.b === b)!;
        const overlapsHost = (o: ReturnType<typeof bounds>) =>
          o.x < host.X && o.X > host.x && o.z < host.Z && o.Z > host.z;
        const otherOutlines = parents.filter(
          (o) => o.b !== b && o.b.sourceFeatureId !== b.sourceFeatureId && overlapsHost(o),
        );
        const otherParts = partBounds.filter((o) => !members.includes(o.b) && overlapsHost(o));
        // A mapped neighbouring structure wins only where its footprint
        // overlaps the inferred remainder. Do not lose a whole building
        // because a canopy or unassociated part intersects a small edge.
        const blockers = [...otherOutlines, ...otherParts].map((o) => o.b.footprint);
        const available =
          remaining.length && blockers.length ? pc.difference(remaining, ...blockers) : remaining;
        const viable = available.filter((poly) => area(poly) >= 0.05);
        // Polygon-clipping outputs ordered rings; use the first outer vertex
        // to give split remainders stable component identities before clipping.
        viable.sort((a, d) => a[0][0][0] - d[0][0][0] || a[0][0][1] - d[0][0][1]);
        for (let i = 0; i < viable.length; i++) {
          const footprint = viable[i];
          retained += area(footprint);
          remnants.push({
            ...b,
            footprint,
            // Difference rings contain new vertices; original per-vertex
            // node identities cannot be reused for entrance associations.
            outerRingOsmNodeIds: undefined,
            fullFootprint: undefined,
            id: b.id + '-remainder' + (i ? '-' + i : ''),
            incomplete: true,
            osmTags: { ...tags, '_3d:remainder': true },
          });
        }
      }
    } catch {
      /* No inferred solid on a failed overlay. */
    }
    if (uncovered === null || uncovered > 0.05) for (const p of members) p.incomplete = true;
    review?.({
      parent: b.sourceFeatureId ?? b.id,
      component: b.id,
      partIds: members.map((p) => p.id),
      elevated: members.filter(
        (p) => p.minHeight > 0 || p.isRoofOnly || p.osmTags?.location === 'overhead',
      ).length,
      area: total,
      uncovered,
      retained,
    });
  }
  return all.filter((b) => !groups.has(b)).concat(remnants);
}
const palette: Record<string, string> = {
  brick: '#a26149',
  concrete: '#aaa9a2',
  glass: '#90b0bd',
  wood: '#977250',
  timber: '#977250',
  stone: '#aaa193',
  metal: '#879199',
  steel: '#879199',
  tiles: '#ae5c43',
  roof_tiles: '#ae5c43',
  slate: '#505964',
  thatch: '#bda477',
  copper: '#669787',
  tar_paper: '#494847',
};
export function buildingColor(tags: Tags, kind: 'roof' | 'building') {
  const color = String(tags[kind + ':colour'] ?? '')
    .trim()
    .toLowerCase();
  if (/^#([0-9a-f]{3}|[0-9a-f]{6})$/.test(color) || Object.hasOwn(Color.NAMES, color)) return color;
  const mat = String(tags[kind + ':material'] || '').toLowerCase();
  return Object.hasOwn(palette, mat) ? palette[mat] : undefined;
}
