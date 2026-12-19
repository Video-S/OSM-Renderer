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

function ringAreaAbs(ring: Point[]): number {
  return Math.abs(ShapeUtils.area(ring.map((p) => new Vector2(...p))));
}
function area(poly: Point[][]) {
  return poly.reduce((sum, r, i) => sum + (i ? -1 : 1) * ringAreaAbs(r), 0);
}
function bboxOf(ring: Point[]) {
  let x = Infinity,
    z = Infinity,
    X = -Infinity,
    Z = -Infinity;
  for (const [px, pz] of ring) {
    if (px < x) x = px;
    if (px > X) X = px;
    if (pz < z) z = pz;
    if (pz > Z) Z = pz;
  }
  return { x, z, X, Z };
}
function cleanRing(ring: Point[], minArea: number): Point[] | null {
  const pts: Point[] = [];
  for (const [px, pz] of ring) {
    if (!Number.isFinite(px) || !Number.isFinite(pz)) return null;
    const prev = pts[pts.length - 1];
    if (!prev || Math.hypot(px - prev[0], pz - prev[1]) > 1e-6) {
      pts.push([px, pz]);
    }
  }
  if (pts.length > 1 && Math.hypot(pts[0][0] - pts[pts.length - 1][0], pts[0][1] - pts[pts.length - 1][1]) <= 1e-6) {
    pts.pop();
  }
  if (pts.length < 3) return null;
  if (ringAreaAbs(pts) < minArea) return null;
  pts.push([pts[0][0], pts[0][1]]);
  return pts;
}
function sanitizeRemainderPolygon(poly: Point[][]): Point[][] | null {
  if (!poly.length) return null;
  const outer = cleanRing(poly[0], 0.05);
  if (!outer) return null;
  const rings: Point[][] = [outer];
  for (let i = 1; i < poly.length; i++) {
    const hole = cleanRing(poly[i], 0.02);
    if (hole) rings.push(hole);
  }
  return area(rings) >= 0.05 ? rings : null;
}
/**
 * Computes the effective rendered vertical interval `[base, top]` for a building
 * or `building:part`, matching `GeometryBuilder`'s roof-structure slab base logic.
 */
export function effectiveVerticalInterval(
  b: Pick<B, 'minHeight' | 'height' | 'isRoofOnly' | 'buildingType' | 'roofPlan'>,
): { base: number; top: number } {
  const explicitMinH = b.minHeight || 0;
  const isRoofStructure = Boolean(
    b.isRoofOnly ||
      b.buildingType === 'roof' ||
      b.buildingType === 'carport' ||
      b.buildingType === 'canopy' ||
      b.buildingType === 'grandstand' ||
      b.buildingType === 'shelter',
  );
  const base =
    isRoofStructure && !explicitMinH
      ? Math.max(0, b.height - (b.roofPlan?.roof ?? 0) - Math.min(0.85, b.height * 0.15))
      : explicitMinH;
  return { base, top: b.height };
}

/**
 * Returns true when two buildings/parts overlap in vertical `[base, top]` extent.
 * Strictly vertically disjoint structures (e.g. a rooftop penthouse or canopy
 * starting at or above the host top, or an overhanging skybridge above a lower
 * building) return false and must not be subtracted from the footprint below.
 */
export function verticallyOverlaps(
  a: Pick<B, 'minHeight' | 'height' | 'isRoofOnly' | 'buildingType' | 'roofPlan'>,
  b: Pick<B, 'minHeight' | 'height' | 'isRoofOnly' | 'buildingType' | 'roofPlan'>,
  eps = 1e-3,
): boolean {
  const ivA = effectiveVerticalInterval(a);
  const ivB = effectiveVerticalInterval(b);
  return ivA.base < ivB.top - eps && ivB.base < ivA.top - eps;
}

export type GroupReview = {
  parent: string;
  component: string;
  partIds: string[];
  elevated: number;
  elevatedOverlapping?: number;
  elevatedDisjoint?: number;
  elevatedPartsOnly?: boolean;
  externalSubtracted?: number;
  externalDisjointSkipped?: number;
  hostMinHeight?: number;
  hostHeight?: number;
  hostIsRoofOnly?: boolean;
  area: number;
  uncovered: number | null;
  retained: number;
};
export interface BuildingRelationshipAnalysis {
  hosts: B[];
  parts: B[];
  /** Associated member parts keyed by parent host BuildingFeature instance. */
  membersByHost: Map<B, B[]>;
  /** Associated member parts keyed by logical parent sourceFeatureId. */
  membersByParentId: Map<string, B[]>;
  /** Association classification per building:part without mutating input features. */
  partAssociation: Map<B, { association: 'relation' | 'contained' | 'orphan' | 'ambiguous'; parentId?: string; hosts: B[] }>;
  orphanParts: B[];
  ambiguousParts: B[];
}

/**
 * Pure, non-destructive logical host-to-part relationship analysis (TKT-056 WP2/WP3).
 *
 * Establishes which `building:part`s belong to which logical building hosts (via explicit
 * `type=building` relations or >=99.9% footprint containment) WITHOUT running procedural
 * polygon subtraction, mutating tags, or generating remainder solids.
 */
export function analyzeBuildingRelationships(all: B[]): BuildingRelationshipAnalysis {
  const parts = all.filter((b) => isPart(b.osmTags ?? {}));
  const hosts = all.filter((b) => !isPart(b.osmTags ?? {}));
  const membersByHost = new Map<B, B[]>();
  const membersByParentId = new Map<string, B[]>();
  const partAssociation = new Map<
    B,
    { association: 'relation' | 'contained' | 'orphan' | 'ambiguous'; parentId?: string; hosts: B[] }
  >();
  const orphanParts: B[] = [];
  const ambiguousParts: B[] = [];

  if (!parts.length) {
    return { hosts, parts, membersByHost, membersByParentId, partAssociation, orphanParts, ambiguousParts };
  }

  const parentEntries = hosts.map((b) => ({ b, ...bboxOf(b.footprint[0]) }));
  for (const p of parts) {
    const rel = p.osmTags?._partRelations;
    const ids = String(rel || '').split(',');
    const [x, z] = p.footprint[0][0];
    const candidates = parentEntries.filter((o) => {
      if (rel) {
        return String(o.b.osmTags?._outlineRelations || '')
          .split(',')
          .some((id) => ids.includes(id));
      }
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
      const association = identities.size ? 'ambiguous' : 'orphan';
      partAssociation.set(p, { association, hosts: [] });
      if (association === 'ambiguous') ambiguousParts.push(p);
      else orphanParts.push(p);
      continue;
    }
    const parentId = candidates[0].b.sourceFeatureId;
    const hostList = candidates.map((c) => c.b);
    partAssociation.set(p, {
      association: rel ? 'relation' : 'contained',
      parentId,
      hosts: hostList,
    });
    if (parentId) {
      const arr = membersByParentId.get(parentId) ?? [];
      arr.push(p);
      membersByParentId.set(parentId, arr);
    }
    for (const h of hostList) {
      const group = membersByHost.get(h) ?? [];
      group.push(p);
      membersByHost.set(h, group);
    }
  }

  return { hosts, parts, membersByHost, membersByParentId, partAssociation, orphanParts, ambiguousParts };
}

export function resolveBuildings(all: B[], review?: (group: GroupReview) => void) {
  const parts = all.filter((b) => isPart(b.osmTags ?? {}));
  if (!parts.length) return all;
  const partBoxes = new Map(parts.map((p) => [p, bboxOf(p.footprint[0])]));
  const parents = all
    .filter((b) => !isPart(b.osmTags ?? {}))
    .map((b) => ({ b, ...bboxOf(b.footprint[0]) }));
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
  const parentBoxes = new Map(parents.map((o) => [o.b, o]));
  const remnants: B[] = [];
  for (const [b, members] of groups) {
    const total = area(b.footprint);
    let uncovered: number | null = null;
    let retained = 0;
    let externalSubtracted = 0;
    let externalDisjointSkipped = 0;
    const isElevatedPart = (p: B) =>
      p.minHeight > 0 || Boolean(p.isRoofOnly) || p.osmTags?.location === 'overhead';
    const verticallyIntersectingMembers = members.filter((p) => verticallyOverlaps(b, p));
    const elevatedMembers = members.filter(isElevatedPart);
    const elevatedDisjoint = members.filter((p) => !verticallyOverlaps(b, p)).length;
    const elevatedOverlapping = elevatedMembers.filter((p) => verticallyOverlaps(b, p)).length;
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
      const rawRemaining =
        verticallyIntersectingMembers.length > 0
          ? pc.difference(b.footprint, ...verticallyIntersectingMembers.map((p) => p.footprint))
          : [b.footprint];
      uncovered = rawRemaining.reduce((a, r) => a + area(r), 0);
      // Preserve genuinely uncovered mapped host footprint for incomplete building-part
      // breakdowns while subtracting only vertically overlapping member and external
      // building:part footprints so remainders never overlap mapped volumes or get
      // suppressed underneath strictly elevated structures/canopies.
      if (!b.isRoofOnly && uncovered > 0.05 && rawRemaining.length > 0) {
        const memberSet = new Set(members);
        const hostBox = parentBoxes.get(b) ?? bboxOf(b.footprint[0]);
        const bboxOverlappingExternalParts = parts.filter((p) => {
          if (memberSet.has(p)) return false;
          const pb = partBoxes.get(p);
          if (!pb) return false;
          return (
            pb.X >= hostBox.x - 1e-4 &&
            pb.x <= hostBox.X + 1e-4 &&
            pb.Z >= hostBox.z - 1e-4 &&
            pb.z <= hostBox.Z + 1e-4
          );
        });
        const overlappingExternalParts: B[] = [];
        for (const p of bboxOverlappingExternalParts) {
          if (verticallyOverlaps(b, p)) {
            overlappingExternalParts.push(p);
          } else {
            try {
              const overlapArea = pc
                .intersection(rawRemaining, p.footprint)
                .reduce((a, r) => a + area(r), 0);
              if (overlapArea > 0.01) externalDisjointSkipped++;
            } catch {
              /* ignore overlay failure on diagnostic check */
            }
          }
        }
        let disjointRemaining = rawRemaining;
        if (overlappingExternalParts.length > 0) {
          for (const p of overlappingExternalParts) {
            try {
              const overlapArea = pc
                .intersection(rawRemaining, p.footprint)
                .reduce((a, r) => a + area(r), 0);
              if (overlapArea > 0.01) externalSubtracted++;
            } catch {
              /* ignore overlay failure on diagnostic check */
            }
          }
          disjointRemaining = pc.difference(
            rawRemaining,
            ...overlappingExternalParts.map((p) => p.footprint),
          );
        }
        const viable = disjointRemaining
          .map((poly) => sanitizeRemainderPolygon(poly))
          .filter((poly): poly is Point[][] => poly !== null);
        for (let i = 0; i < viable.length; i++) {
          const footprint = viable[i];
          let nextRoofPlan = b.roofPlan;
          if (b.roofPlan && b.roofPlan.shape !== 'flat') {
            if (viable.length === 1 && footprint.length === 1) {
              const recomputed = dimensions(
                b.osmTags ?? {},
                footprint[0],
                Math.max(0.1, b.height - b.minHeight),
              );
              nextRoofPlan = recomputed?.roofPlan
                ? {
                    ...recomputed.roofPlan,
                    heightSource: b.roofPlan.heightSource,
                    baseSource: b.roofPlan.baseSource,
                  }
                : { ...b.roofPlan, shape: 'flat', roof: 0, roofSource: 'none' };
            } else {
              nextRoofPlan = { ...b.roofPlan, shape: 'flat', roof: 0, roofSource: 'none' };
            }
          }
          retained += area(footprint);
          remnants.push({
            ...b,
            footprint,
            fullFootprint: undefined,
            roofPlan: nextRoofPlan,
            id: i === 0 ? `${b.id}-remainder` : `${b.id}-remainder-${i}`,
            osmTags: { ...b.osmTags, '_3d:remainder': true },
          });
        }
      }
    } catch {
      /* No inferred solid on a failed overlay. */
    }
    if (uncovered === null || uncovered > 0.05) for (const p of members) p.incomplete = true;
    const hostInterval = effectiveVerticalInterval(b);
    review?.({
      parent: b.sourceFeatureId ?? b.id,
      component: b.id,
      partIds: members.map((p) => p.id),
      elevated: elevatedMembers.length,
      elevatedOverlapping,
      elevatedDisjoint,
      elevatedPartsOnly: members.length > 0 && elevatedMembers.length === members.length,
      externalSubtracted,
      externalDisjointSkipped,
      hostMinHeight: hostInterval.base,
      hostHeight: hostInterval.top,
      hostIsRoofOnly: Boolean(b.isRoofOnly),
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
