import { DatabaseSync } from 'node:sqlite';
import { inflateSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { openSync, readSync, closeSync } from 'node:fs';
import pc from 'polygon-clipping';
import type { BuildingFeature as B } from '../../types/MapFeature';
import { boxesOverlap2D, computeRingBBox, type StudyGridSpec } from '../../world/tiling/TileGrid';
import type { BuildingShell } from '../../world/BuildingShell';
import { regularizeBuildingShell } from '../../world/BuildingShellRegularizer';
import { effectiveVerticalInterval, isPart } from '../../world/BuildingVolumes';

type Polygon = B['footprint'];
type Point = [number, number];
type Box2D = { minX: number; maxX: number; minZ: number; maxZ: number };

const POLICY_BASE = '3dbag-v4';
const OPEN_BUILDING_TYPES = new Set(['roof', 'carport', 'canopy', 'grandstand', 'shelter']);

// Conservative shared-wall / RD-to-WGS84 rounding sliver thresholds.
// Only applies when two buildings are ALREADY adjoining in OSM (boundary dist <= 5 cm)
// and the opposing volume is rendered procedurally from OSM (never waives 3DBAG-vs-3DBAG overlap).
const SLIVER_MAX_OSM_BOUNDARY_DIST_M = 0.05;
const SLIVER_MAX_THICKNESS_M = 0.08;
const SLIVER_MAX_DEPTH_M = 0.12;
const SLIVER_MAX_AREA_M2 = 1.5;
const SLIVER_MAX_AREA_RATIO = 0.015;

// Pre-existing OSM edge-touch tolerance for external building:parts (e.g. neighbouring canopy touching a wall).
const PREEXISTING_PART_TOUCH_MAX_AREA_M2 = 0.5;
const PREEXISTING_PART_TOUCH_MAX_RATIO = 0.01;

// Whole-group substitution safety thresholds.
const GROUP_MEMBER_MIN_CONTAINMENT = 0.95;
const GROUP_MAPPED_HEIGHT_MIN_RATIO = 0.65;

const VERTICAL_EPS = 1e-3;
const CELL_SIZE = 40;

export interface BagProviderOptions {
  /** Opt-in conservative geometric regularization for isolated before/after evaluation. Default: false. */
  regularize?: boolean;
}

export interface BagNeighbourConflictInfo {
  otherId: string;
  overlapM2: number;
  origOverlapM2: number;
  deltaM2: number;
  maxThicknessM?: number;
  maxDepthM?: number;
  boundaryDistM?: number;
}

export interface BagAuditEntry {
  id: string;
  component: string;
  ref: string;
  area: number;
  e: number;
  n: number;
  source: BuildingShell['lod'] | 'osm';
  reason: string;
  detail?: string;
  attempts: Record<string, string>;
  groupReplaced?: boolean;
  replacedPartCount?: number;
  waivedChecks?: string[];
  regularized?: boolean;
  metrics?: {
    iou?: number;
    centroidOffsetM?: number;
  };
  conflict?: BagNeighbourConflictInfo;
}

type Row = {
  outline: Polygon;
  reason?: string;
  attempts: Record<string, string>;
  mesh?: Record<string, number[]>;
  height: number;
  lod: BuildingShell['lod'];
  quality: { b3_h_maaiveld: number };
};

class ShellSelectionError extends Error {
  readonly metrics?: { iou?: number; centroidOffsetM?: number };
  constructor(message: string, metrics?: { iou?: number; centroidOffsetM?: number }) {
    super(message);
    this.metrics = metrics;
  }
}

function sha(file: string) {
  const fd = openSync(file, 'r'),
    block = Buffer.alloc(1024 * 1024),
    h = createHash('sha256');
  try {
    for (;;) {
      const n = readSync(fd, block);
      if (!n) return h.digest('hex');
      h.update(block.subarray(0, n));
    }
  } finally {
    closeSync(fd);
  }
}

export function measure(p: Polygon) {
  let a = 0,
    x = 0,
    z = 0;
  for (const [i, r] of p.entries()) {
    let area = 0,
      cx = 0,
      cz = 0;
    for (let j = 0; j < r.length; j++) {
      const [u, v] = r[j],
        [s, t] = r[(j + 1) % r.length],
        d = u * t - v * s;
      area += d;
      cx += (u + s) * d;
      cz += (v + t) * d;
    }
    const sign = (i ? -1 : 1) * Math.sign(area);
    a += area * sign;
    x += cx * sign;
    z += cz * sign;
  }
  return { area: a / 2, x: x / (3 * a), z: z / (3 * a) };
}

function common(a: Polygon, b: Polygon) {
  return pc.intersection(a, b).reduce((sum, p) => sum + measure(p).area, 0);
}

function ringPerimeter(r: Point[]): number {
  let sum = 0;
  for (let i = 0; i < r.length; i++) {
    const [ax, az] = r[i];
    const [bx, bz] = r[(i + 1) % r.length];
    sum += Math.hypot(bx - ax, bz - az);
  }
  return sum;
}

function polygonPerimeter(p: Polygon): number {
  let sum = 0;
  for (const r of p) sum += ringPerimeter(r);
  return sum;
}

function pointToSegmentDistSq(
  px: number,
  pz: number,
  ax: number,
  az: number,
  bx: number,
  bz: number,
): number {
  const dx = bx - ax;
  const dz = bz - az;
  const lenSq = dx * dx + dz * dz;
  if (lenSq <= 1e-12) {
    const ex = px - ax;
    const ez = pz - az;
    return ex * ex + ez * ez;
  }
  let t = ((px - ax) * dx + (pz - az) * dz) / lenSq;
  if (t < 0) t = 0;
  else if (t > 1) t = 1;
  const cx = ax + t * dx - px;
  const cz = az + t * dz - pz;
  return cx * cx + cz * cz;
}

function orient2D(ax: number, az: number, bx: number, bz: number, cx: number, cz: number): number {
  return (bx - ax) * (cz - az) - (bz - az) * (cx - ax);
}

function segmentsIntersect(
  ax: number,
  az: number,
  bx: number,
  bz: number,
  cx: number,
  cz: number,
  dx: number,
  dz: number,
): boolean {
  if (
    Math.max(ax, bx) < Math.min(cx, dx) ||
    Math.max(cx, dx) < Math.min(ax, bx) ||
    Math.max(az, bz) < Math.min(cz, dz) ||
    Math.max(cz, dz) < Math.min(az, bz)
  ) {
    return false;
  }
  const o1 = orient2D(ax, az, bx, bz, cx, cz);
  const o2 = orient2D(ax, az, bx, bz, dx, dz);
  const o3 = orient2D(cx, cz, dx, dz, ax, az);
  const o4 = orient2D(cx, cz, dx, dz, bx, bz);
  return (o1 * o2 <= 0 && o3 * o4 <= 0);
}

function segmentToSegmentDistSq(
  ax: number,
  az: number,
  bx: number,
  bz: number,
  cx: number,
  cz: number,
  dx: number,
  dz: number,
): number {
  if (segmentsIntersect(ax, az, bx, bz, cx, cz, dx, dz)) return 0;
  return Math.min(
    pointToSegmentDistSq(ax, az, cx, cz, dx, dz),
    pointToSegmentDistSq(bx, bz, cx, cz, dx, dz),
    pointToSegmentDistSq(cx, cz, ax, az, bx, bz),
    pointToSegmentDistSq(dx, dz, ax, az, bx, bz),
  );
}

function distPointToPolygonBoundary(pt: Point, poly: Polygon): number {
  let minSq = Infinity;
  const [px, pz] = pt;
  for (const r of poly) {
    for (let i = 0; i < r.length; i++) {
      const [ax, az] = r[i];
      const [bx, bz] = r[(i + 1) % r.length];
      const dSq = pointToSegmentDistSq(px, pz, ax, az, bx, bz);
      if (dSq < minSq) minSq = dSq;
    }
  }
  return Math.sqrt(minSq);
}

function minBoundaryDistance(a: Polygon, b: Polygon, stopUnder = 1e-6): number {
  let minSq = Infinity;
  const stopSq = stopUnder * stopUnder;
  for (const ra of a) {
    for (let i = 0; i < ra.length; i++) {
      const [ax, az] = ra[i];
      const [bx, bz] = ra[(i + 1) % ra.length];
      const aMinX = Math.min(ax, bx);
      const aMaxX = Math.max(ax, bx);
      const aMinZ = Math.min(az, bz);
      const aMaxZ = Math.max(az, bz);
      for (const rb of b) {
        for (let j = 0; j < rb.length; j++) {
          const [cx, cz] = rb[j];
          const [dx, dz] = rb[(j + 1) % rb.length];
          const gapX = Math.max(0, aMinX - Math.max(cx, dx), Math.min(cx, dx) - aMaxX);
          const gapZ = Math.max(0, aMinZ - Math.max(cz, dz), Math.min(cz, dz) - aMaxZ);
          if (gapX * gapX + gapZ * gapZ >= minSq) continue;
          const dSq = segmentToSegmentDistSq(ax, az, bx, bz, cx, cz, dx, dz);
          if (dSq < minSq) {
            minSq = dSq;
            if (minSq <= stopSq) return 0;
          }
        }
      }
    }
  }
  return Math.sqrt(minSq);
}

function verticalIntervalsOverlap(
  a: { base: number; top: number },
  b: { base: number; top: number },
): boolean {
  return a.base < b.top - VERTICAL_EPS && b.base < a.top - VERTICAL_EPS;
}

function computeSliverMetrics(deltaPolys: Polygon[], cand: Polygon, other: Polygon) {
  let totalArea = 0;
  let maxThickness = 0;
  let maxDepth = 0;
  for (const poly of deltaPolys) {
    const area = measure(poly).area;
    if (!(area > 1e-4)) continue;
    totalArea += area;
    const perim = polygonPerimeter(poly);
    const thickness = perim > 1e-9 ? (2 * area) / perim : Infinity;
    if (thickness > maxThickness) maxThickness = thickness;
    for (const ring of poly) {
      for (let i = 0; i < ring.length; i++) {
        const pt = ring[i];
        const next = ring[(i + 1) % ring.length];
        const vDepth = Math.max(
          distPointToPolygonBoundary(pt, cand),
          distPointToPolygonBoundary(pt, other),
        );
        if (vDepth > maxDepth) maxDepth = vDepth;
        const mid: Point = [(pt[0] + next[0]) * 0.5, (pt[1] + next[1]) * 0.5];
        const mDepth = Math.max(
          distPointToPolygonBoundary(mid, cand),
          distPointToPolygonBoundary(mid, other),
        );
        if (mDepth > maxDepth) maxDepth = mDepth;
      }
    }
  }
  return { totalArea, maxThickness, maxDepth };
}

export function selectShell(row: Row, footprint: Polygon, E: number, N: number) {
  const groundNAP = row.quality.b3_h_maaiveld;
  if (
    !row.mesh ||
    !['2.2', '1.3', '1.2'].includes(row.lod) ||
    !Number.isFinite(groundNAP) ||
    !(row.height > 0 && row.height < 1000)
  )
    throw new ShellSelectionError('invalid-shell');
  const outline: Polygon = row.outline.map((r) => r.map(([x, z]) => [x - E, z + N]));
  const a = measure(footprint),
    b = measure(outline),
    intersection = common(footprint, outline);
  const union = a.area + b.area - intersection;
  const iou = union > 0 ? intersection / union : 0;
  const centroidOffsetM = Math.hypot(a.x - b.x, a.z - b.z);
  if (!(iou >= 0.9 && centroidOffsetM <= 1)) {
    throw new ShellSelectionError('disagreement', { iou, centroidOffsetM });
  }
  // Keep the entire replacement inside the OSM query collar, including roof overhangs.
  const xs = footprint[0].map((p) => p[0]),
    zs = footprint[0].map((p) => p[1]);
  const x0 = Math.min(...xs) - 2,
    x1 = Math.max(...xs) + 2,
    z0 = Math.min(...zs) - 2,
    z1 = Math.max(...zs) + 2;
  function local(pos: number[]) {
    if (!pos.length || pos.length % 9) throw new ShellSelectionError('invalid-faces');
    const p = pos.map((n, i) => n + (i % 3 === 0 ? -E : i % 3 === 2 ? N : 0));
    for (let i = 0; i < p.length; i += 3) {
      const x = p[i],
        y = p[i + 1],
        z = p[i + 2];
      if (!(x >= x0 && x <= x1 && z >= z0 && z <= z1 && y >= -0.05 && y <= row.height))
        throw new ShellSelectionError('outside-envelope');
    }
    return p;
  }
  const shell: BuildingShell = {
    lod: row.lod,
    height: row.height,
    groundNAP,
    roof: local(row.mesh.RoofSurface),
    wall: local(row.mesh.WallSurface),
    ground: local(row.mesh.GroundSurface),
  };
  return { shell, outline, iou, centroidOffsetM };
}

function cellKeysForBox(box: Box2D, pad = 3): string[] {
  const keys: string[] = [];
  for (let x = Math.floor((box.minX - pad) / CELL_SIZE); x <= Math.floor((box.maxX + pad) / CELL_SIZE); x++) {
    for (let z = Math.floor((box.minZ - pad) / CELL_SIZE); z <= Math.floor((box.maxZ + pad) / CELL_SIZE); z++) {
      keys.push(x + ',' + z);
    }
  }
  return keys;
}

interface CandidateState {
  host: B;
  id: string;
  ref: string;
  isGroup: boolean;
  area: number;
  centroid: { x: number; z: number };
  hostBox: Box2D;
  outline: Polygon;
  outlineBox: Box2D;
  outlineArea: number;
  shell: BuildingShell;
  attempts: Record<string, string>;
  metrics: { iou: number; centroidOffsetM: number };
  replacedVolumes: Set<B>;
  replacedPartIds: string[];
  active: boolean;
  rejectReason?: string;
  rejectDetail?: string;
  conflict?: BagNeighbourConflictInfo;
  waivedChecks: Set<string>;
}

interface NonCandidateState {
  host: B;
  id: string;
  ref: string;
  area: number;
  centroid: { x: number; z: number };
  reason: string;
  detail?: string;
  attempts: Record<string, string>;
  metrics?: { iou?: number; centroidOffsetM?: number };
}

interface ConflictEval {
  conflict: boolean;
  detail?: string;
  waived?: string;
  info?: BagNeighbourConflictInfo;
}

function evaluateNeighbourPair(
  cand: CandidateState,
  otherOutline: Polygon,
  otherOrig: Polygon,
  otherBox: Box2D,
  otherArea: number,
  otherInterval: { base: number; top: number },
  otherId: string,
  otherIsPart: boolean,
  otherIsCandidate: boolean,
): ConflictEval {
  if (!boxesOverlap2D(cand.outlineBox, otherBox, 0)) return { conflict: false };
  const candInterval = { base: 0, top: cand.shell.height };
  if (!verticalIntervalsOverlap(candInterval, otherInterval)) {
    return { conflict: false, waived: 'vertical-separation' };
  }

  let interPolys: Polygon[];
  try {
    interPolys = pc.intersection(cand.outline, otherOutline);
  } catch {
    return {
      conflict: true,
      detail: otherIsCandidate ? 'vs-bag-overlap' : otherIsPart ? 'vs-osm-part' : 'vs-osm-overlap',
      info: { otherId, overlapM2: NaN, origOverlapM2: NaN, deltaM2: NaN },
    };
  }
  const overlap = interPolys.reduce((sum, p) => sum + measure(p).area, 0);
  if (overlap <= 0.05) {
    return otherIsCandidate ? { conflict: false, waived: 'active-bag-neighbour' } : { conflict: false };
  }

  // Two 3DBAG shells share the exact same RD New source coordinate system;
  // never waive a genuine 3DBAG-vs-3DBAG footprint overlap > 0.05 m².
  if (otherIsCandidate) {
    return {
      conflict: true,
      detail: 'vs-bag-overlap',
      info: { otherId, overlapM2: overlap, origOverlapM2: 0, deltaM2: overlap },
    };
  }

  const origVerticallyOverlapped = verticalIntervalsOverlap(
    effectiveVerticalInterval(cand.host),
    otherInterval,
  );
  const origOverlap = origVerticallyOverlapped ? common(cand.host.footprint, otherOrig) : 0;

  // Pre-existing 3D OSM overlap unchanged by 3DBAG replacement.
  if (!otherIsPart && overlap <= origOverlap + 0.05) {
    return { conflict: false };
  }

  // Tiny pre-existing OSM edge touch against an external building:part (e.g. a neighbouring canopy
  // touching an outer wall by <= 0.5 m² and <= 1% of the smaller footprint) that does not grow.
  if (
    otherIsPart &&
    overlap <= origOverlap + 0.05 &&
    overlap <= PREEXISTING_PART_TOUCH_MAX_AREA_M2 &&
    overlap <= PREEXISTING_PART_TOUCH_MAX_RATIO * Math.min(cand.outlineArea, otherArea)
  ) {
    return { conflict: false, waived: 'preexisting-part-touch' };
  }

  // Check whether a newly introduced overlap against an OSM procedural neighbour is strictly a
  // thin shared-wall / RD-to-WGS84 registration sliver rather than a physical protrusion.
  const canCheckSliver = !otherIsPart || origOverlap <= 0.05;
  if (canCheckSliver) {
    const boundaryDist = minBoundaryDistance(cand.host.footprint, otherOrig, SLIVER_MAX_OSM_BOUNDARY_DIST_M);
    if (boundaryDist <= SLIVER_MAX_OSM_BOUNDARY_DIST_M) {
      let deltaPolys: Polygon[];
      try {
        deltaPolys = origOverlap > 1e-6 ? pc.difference(interPolys, cand.host.footprint) : interPolys;
      } catch {
        deltaPolys = interPolys;
      }
      const sliver = computeSliverMetrics(deltaPolys, cand.outline, otherOutline);
      const minBuildingArea = Math.min(cand.outlineArea, otherArea);
      if (
        sliver.totalArea <= SLIVER_MAX_AREA_M2 &&
        sliver.totalArea <= SLIVER_MAX_AREA_RATIO * minBuildingArea &&
        sliver.maxThickness <= SLIVER_MAX_THICKNESS_M &&
        sliver.maxDepth <= SLIVER_MAX_DEPTH_M
      ) {
        return { conflict: false, waived: 'shared-wall-sliver' };
      }
      return {
        conflict: true,
        detail: otherIsPart ? 'vs-osm-part' : 'vs-osm-overlap',
        info: {
          otherId,
          overlapM2: overlap,
          origOverlapM2: origOverlap,
          deltaM2: sliver.totalArea,
          maxThicknessM: sliver.maxThickness,
          maxDepthM: sliver.maxDepth,
          boundaryDistM: boundaryDist,
        },
      };
    }
    return {
      conflict: true,
      detail: otherIsPart ? 'vs-osm-part' : 'vs-osm-overlap',
      info: {
        otherId,
        overlapM2: overlap,
        origOverlapM2: origOverlap,
        deltaM2: Math.max(0, overlap - origOverlap),
        boundaryDistM: boundaryDist,
      },
    };
  }

  return {
    conflict: true,
    detail: 'vs-osm-part',
    info: {
      otherId,
      overlapM2: overlap,
      origOverlapM2: origOverlap,
      deltaM2: Math.max(0, overlap - origOverlap),
    },
  };
}

export class BagProvider {
  private db: DatabaseSync;
  private readonly context: number;
  readonly regularize: boolean;
  readonly identity: string;
  readonly provenance;

  constructor(file: string, osmSha: string, context: number, options?: BagProviderOptions) {
    this.db = new DatabaseSync(file, { readOnly: true });
    this.context = context;
    this.regularize = Boolean(options?.regularize);
    try {
      const info = JSON.parse(String(this.db.prepare('select info from metadata').get()?.info));
      if (
        info.format !== 1 ||
        info.osm !== osmSha ||
        info.screen?.policy !== 'plan-v2' ||
        !info.manifest?.release ||
        info.manifest.bounds?.length !== 4 ||
        !info.manifest.bounds.every(Number.isFinite) ||
        !Number.isFinite(context) ||
        context < 128
      )
        throw Error('Expected plan-v2 screened 3DBAG index, matching snapshot and context >=128m');
      const policy = this.regularize ? `${POLICY_BASE}-reg` : POLICY_BASE;
      this.identity = policy + '-' + sha(file) + '-' + context;
      this.provenance = {
        identity: this.identity,
        info,
        regularize: this.regularize,
        credit:
          '© 3DBAG by tudelft3d and 3DGI https://docs.3dbag.nl/en/copyright/ CC BY 4.0 https://creativecommons.org/licenses/by/4.0/ Reprojected, rebased, triangulated and clipped.',
      };
    } catch (e) {
      this.db.close();
      throw e;
    }
  }

  close() {
    this.db.close();
  }

  apply(all: B[], resolved: B[], grid: StudyGridSpec): BagAuditEntry[] {
    const { originEasting: E, originNorthing: N } = grid.projection;
    const [west, south, east, north] = this.provenance.info.manifest.bounds;
    const { minEasting, minNorthing, maxEasting, maxNorthing } = grid.studyUtmBounds;
    if (minEasting < west || minNorthing < south || maxEasting > east || maxNorthing > north)
      throw Error('Shard extends beyond the screened 3DBAG study bounds');

    const q = this.db.prepare('select status,payload from buildings where id=?');
    const duplicate = this.db.prepare('select 1 from ambiguous where id=?');
    const active = new Set(resolved);

    // 1. Index ownership metadata across all raw buildings and resolved volumes.
    const claims = new Map<string, number>();
    const components = new Map<string, number>();
    const parents = new Set<string>();
    const hostsByOutlineRel = new Map<string, Set<string>>();
    const hostByLogicalId = new Map<string, B>();

    for (const b of all) {
      const tags = b.osmTags ?? {};
      const ref = String(tags['ref:bag'] ?? '');
      if (ref) claims.set(ref, (claims.get(ref) ?? 0) + 1);
      const id = b.sourceFeatureId ?? b.id;
      components.set(id, (components.get(id) ?? 0) + 1);
      if (b.parentId) parents.add(b.parentId);
      if (!isPart(tags) && !b.parentId) {
        if (!hostByLogicalId.has(id)) hostByLogicalId.set(id, b);
        if (tags._outlineRelations) {
          for (const relId of String(tags._outlineRelations).split(',').filter(Boolean)) {
            let set = hostsByOutlineRel.get(relId);
            if (!set) {
              set = new Set();
              hostsByOutlineRel.set(relId, set);
            }
            set.add(id);
          }
        }
      }
    }

    const membersByParentId = new Map<string, B[]>();
    const remaindersByParentId = new Map<string, B[]>();
    const resolvedMeta = new Map<
      B,
      { box: Box2D; area: number; interval: { base: number; top: number }; isPart: boolean; id: string }
    >();
    const resolvedBins = new Map<string, B[]>();

    for (const v of resolved) {
      const box = computeRingBBox(v.footprint);
      if (!box) continue;
      const area = measure(v.footprint).area;
      const interval = effectiveVerticalInterval(v);
      const partFlag = isPart(v.osmTags ?? {});
      const vid = v.sourceFeatureId ?? v.id;
      resolvedMeta.set(v, { box, area, interval, isPart: partFlag, id: vid });
      for (const k of cellKeysForBox(box, 3)) {
        let list = resolvedBins.get(k);
        if (!list) {
          list = [];
          resolvedBins.set(k, list);
        }
        list.push(v);
      }
      if (v.parentId) {
        let arr = membersByParentId.get(v.parentId);
        if (!arr) {
          arr = [];
          membersByParentId.set(v.parentId, arr);
        }
        arr.push(v);
      } else if (v.osmTags?.['_3d:remainder'] === true) {
        const pid = v.sourceFeatureId ?? v.id;
        let arr = remaindersByParentId.get(pid);
        if (!arr) {
          arr = [];
          remaindersByParentId.set(pid, arr);
        }
        arr.push(v);
      }
    }

    // Map every resolved volume back to its logical host building (if any) for BFS expansion.
    const hostOfResolvedVolume = (v: B): B | undefined => {
      if (v.parentId) return hostByLogicalId.get(v.parentId);
      if (v.osmTags?.['_3d:remainder'] === true) return hostByLogicalId.get(v.sourceFeatureId ?? v.id);
      return v;
    };

    // 2. Identify the study seed set (exact audited buildings) and expand connected neighbour
    // components up to a safe collar inside both the OSM context margin and screen.py's +-128 m window
    // so adjacent shards make 100% identical active-footprint fixed-point decisions.
    const studySeeds: B[] = [];
    const studySeedSet = new Set<B>();
    const hostBoxMap = new Map<B, Box2D>();

    for (const b of all) {
      if (b.parentId) continue;
      const box = computeRingBBox(b.footprint);
      if (!box) continue;
      hostBoxMap.set(b, box);
      if (boxesOverlap2D(box, grid.studyLocalBounds, 2)) {
        studySeeds.push(b);
        studySeedSet.add(b);
      }
    }

    // Clamp expansion collar strictly inside both query context margin and screen.py's +-128 m bounds.
    const expandMargin = Math.max(2, Math.min(this.context - 4, 124));
    const screenedLocalBounds: Box2D = {
      minX: west - 124 - E,
      maxX: east + 124 - E,
      minZ: N - (north + 124),
      maxZ: N - (south - 124),
    };
    const expandBounds: Box2D = {
      minX: Math.max(grid.studyLocalBounds.minX - expandMargin, screenedLocalBounds.minX),
      maxX: Math.min(grid.studyLocalBounds.maxX + expandMargin, screenedLocalBounds.maxX),
      minZ: Math.max(grid.studyLocalBounds.minZ - expandMargin, screenedLocalBounds.minZ),
      maxZ: Math.min(grid.studyLocalBounds.maxZ + expandMargin, screenedLocalBounds.maxZ),
    };

    const evaluatedHosts = new Set<B>(studySeeds);
    const bfsQueue: B[] = [...studySeeds];
    while (bfsQueue.length > 0) {
      const cur = bfsQueue.pop()!;
      const curBox = hostBoxMap.get(cur);
      if (!curBox) continue;
      for (const k of cellKeysForBox(curBox, 3)) {
        const list = resolvedBins.get(k);
        if (!list) continue;
        for (const rv of list) {
          const rm = resolvedMeta.get(rv);
          if (!rm || !boxesOverlap2D(curBox, rm.box, 2.5)) continue;
          const nbHost = hostOfResolvedVolume(rv);
          if (!nbHost || nbHost.parentId || evaluatedHosts.has(nbHost)) continue;
          const nbBox = hostBoxMap.get(nbHost);
          if (!nbBox || !boxesOverlap2D(nbBox, expandBounds, 0)) continue;
          evaluatedHosts.add(nbHost);
          bfsQueue.push(nbHost);
        }
      }
    }

    // 3. Phase 1: Independent self-eligibility for single buildings AND complex building groups.
    const candidates = new Map<B, CandidateState>();
    const nonCandidates = new Map<B, NonCandidateState>();
    const candidateByResolvedVolume = new Map<B, CandidateState>();
    const candidateBins = new Map<string, CandidateState[]>();

    for (const b of evaluatedHosts) {
      const tags = b.osmTags ?? {};
      const ref = String(tags['ref:bag'] ?? '');
      const id = b.sourceFeatureId ?? b.id;
      const m = measure(b.footprint);
      const hostBox = hostBoxMap.get(b)!;

      let reason = '';
      let detail: string | undefined;
      let attempts: Record<string, string> = {};
      let metrics: { iou?: number; centroidOffsetM?: number } | undefined;

      const isSingleActive =
        active.has(b) &&
        !parents.has(id) &&
        !isPart(tags) &&
        !tags._outlineRelations &&
        components.get(id) === 1;

      const isGroupedHost = !isSingleActive && !isPart(tags) && !active.has(b) && parents.has(id);

      let groupMembers: B[] = [];
      let groupRemainders: B[] = [];

      if (!isSingleActive && !isGroupedHost) {
        reason = 'group';
        detail = isPart(tags)
          ? 'orphan-part'
          : components.get(id) !== 1
            ? 'multi-component'
            : tags._outlineRelations
              ? 'outline-relation-without-parts'
              : 'inactive-host';
      } else {
        if (isGroupedHost) {
          groupMembers = membersByParentId.get(id) ?? [];
          groupRemainders = remaindersByParentId.get(id) ?? [];
          if (components.get(id) !== 1) {
            reason = 'group';
            detail = 'multi-component';
          } else if (
            tags._outlineRelations &&
            String(tags._outlineRelations)
              .split(',')
              .filter(Boolean)
              .some((relId) => (hostsByOutlineRel.get(relId)?.size ?? 0) !== 1)
          ) {
            reason = 'group';
            detail = 'multi-outline-relation';
          } else if (groupMembers.length === 0) {
            reason = 'group';
            detail = 'no-resolved-members';
          }
        }

        if (
          !reason &&
          (b.isRoofOnly ||
            b.minHeight ||
            OPEN_BUILDING_TYPES.has(b.buildingType) ||
            tags.covered === 'yes' ||
            tags.tunnel === 'building_passage')
        ) {
          reason = 'open-or-elevated';
        } else if (!reason && !/^[0-9]{16}$/.test(ref)) {
          reason = 'no-single-id';
        } else if (!reason && isGroupedHost) {
          // Verify member parts never carry a conflicting BAG ID or represent elevated/passage undersides.
          let memberDistinctRef = false;
          let memberElevatedOrPassage = false;
          for (const part of groupMembers) {
            const pTags = part.osmTags ?? {};
            const pRef = String(pTags['ref:bag'] ?? '');
            if (pRef && pRef !== ref) {
              memberDistinctRef = true;
              break;
            }
            if (
              part.minHeight > 0 ||
              pTags.tunnel === 'building_passage' ||
              pTags.covered === 'yes' ||
              pTags.location === 'overhead'
            ) {
              memberElevatedOrPassage = true;
              break;
            }
          }
          if (memberDistinctRef) {
            reason = 'group';
            detail = 'distinct-member-ref';
          } else if (memberElevatedOrPassage) {
            reason = 'group';
            detail = 'elevated-or-passage-member';
          }
        }

        if (!reason && (claims.get(ref) !== 1 || duplicate.get(ref))) {
          reason = 'ambiguous';
        }

        if (!reason) {
          const record = q.get(ref);
          if (!record) reason = 'unavailable';
          else if (record.status === 'duplicate') reason = 'duplicate';
          else {
            try {
              const row: Row = JSON.parse(inflateSync(record.payload as Uint8Array).toString());
              attempts = row.attempts;
              if (row.reason) {
                reason = row.reason;
              } else {
                const selected = selectShell(row, b.footprint, E, N);
                metrics = { iou: selected.iou, centroidOffsetM: selected.centroidOffsetM };

                if (isGroupedHost) {
                  // Never downgrade a multi-part building to a single-height flat LoD 1.2 box.
                  if (selected.shell.lod !== '2.2' && selected.shell.lod !== '1.3') {
                    reason = 'group';
                    detail = 'lod-too-coarse';
                  } else {
                    // Every member part must be contained inside the 3DBAG outline (protects protruding canopies/wings).
                    let protruding = false;
                    let maxMappedMemberHeight = 0;
                    for (const part of groupMembers) {
                      const pArea = measure(part.footprint).area;
                      if (pArea > 0.05) {
                        const covered = common(part.footprint, selected.outline);
                        if (covered < GROUP_MEMBER_MIN_CONTAINMENT * pArea) {
                          protruding = true;
                          break;
                        }
                      }
                      if (part.roofPlan?.heightSource === 'mapped' && part.height > maxMappedMemberHeight) {
                        maxMappedMemberHeight = part.height;
                      }
                    }
                    if (protruding) {
                      reason = 'group';
                      detail = 'protruding-member';
                    } else if (
                      maxMappedMemberHeight > 0 &&
                      selected.shell.height < maxMappedMemberHeight * GROUP_MAPPED_HEIGHT_MIN_RATIO
                    ) {
                      reason = 'group';
                      detail = 'height-mismatch';
                    }
                  }
                }

                if (!reason) {
                  const outlineBox = computeRingBBox(selected.outline);
                  if (!outlineBox) {
                    reason = 'invalid-shell';
                  } else {
                    const replacedVolumes = new Set<B>(
                      isGroupedHost ? [...groupMembers, ...groupRemainders] : [b],
                    );
                    const replacedPartIds = isGroupedHost
                      ? [...new Set(groupMembers.map((p) => p.sourceFeatureId ?? p.id))]
                      : [];
                    const cand: CandidateState = {
                      host: b,
                      id,
                      ref,
                      isGroup: isGroupedHost,
                      area: m.area,
                      centroid: { x: m.x, z: m.z },
                      hostBox,
                      outline: selected.outline,
                      outlineBox,
                      outlineArea: measure(selected.outline).area,
                      shell: selected.shell,
                      attempts,
                      metrics: { iou: selected.iou, centroidOffsetM: selected.centroidOffsetM },
                      replacedVolumes,
                      replacedPartIds,
                      active: true,
                      waivedChecks: new Set(),
                    };
                    candidates.set(b, cand);
                    for (const rv of replacedVolumes) candidateByResolvedVolume.set(rv, cand);
                    for (const k of cellKeysForBox(outlineBox, 3)) {
                      let arr = candidateBins.get(k);
                      if (!arr) {
                        arr = [];
                        candidateBins.set(k, arr);
                      }
                      arr.push(cand);
                    }
                  }
                }
              }
            } catch (err) {
              if (err instanceof ShellSelectionError) {
                metrics = err.metrics;
                reason = ['disagreement', 'outside-envelope'].includes(err.message)
                  ? err.message
                  : 'invalid-shell';
              } else {
                reason =
                  err instanceof Error && ['disagreement', 'outside-envelope'].includes(err.message)
                    ? err.message
                    : 'invalid-shell';
              }
            }
          }
        }
      }

      if (!candidates.has(b)) {
        nonCandidates.set(b, {
          host: b,
          id,
          ref,
          area: m.area,
          centroid: { x: m.x, z: m.z },
          reason,
          detail,
          attempts,
          metrics,
        });
      }
    }

    // 4. Phase 2: Synchronous, order-independent convergent fixed-point neighbour resolution.
    // Every active candidate is tested against the CURRENT active footprints of its neighbours
    // (3DBAG outline for active candidates; OSM footprint for procedural volumes). Any candidates
    // failing in round r are deactivated together so iteration order can never influence decisions.
    let activeCandidates: CandidateState[] = [...candidates.values()];
    let round = 0;

    while (activeCandidates.length > 0) {
      const toReject: Array<{ cand: CandidateState; detail: string; info?: BagNeighbourConflictInfo }> = [];

      for (const cand of activeCandidates) {
        const cellKeys = cellKeysForBox(cand.outlineBox, 3);
        const nearCandidates = new Set<CandidateState>();
        const nearResolved = new Set<B>();

        for (const k of cellKeys) {
          const cList = candidateBins.get(k);
          if (cList) for (const oc of cList) nearCandidates.add(oc);
          const rList = resolvedBins.get(k);
          if (rList) for (const rv of rList) nearResolved.add(rv);
        }

        let failed: { detail: string; info?: BagNeighbourConflictInfo } | null = null;
        const roundWaived: string[] = [];

        // 4a. Check against other currently-active 3DBAG candidates (using their 3DBAG outlines).
        for (const other of nearCandidates) {
          if (other === cand || !other.active) continue;
          const res = evaluateNeighbourPair(
            cand,
            other.outline,
            other.host.footprint,
            other.outlineBox,
            other.outlineArea,
            { base: 0, top: other.shell.height },
            other.id,
            false,
            true,
          );
          if (res.conflict) {
            failed = { detail: res.detail ?? 'vs-bag-overlap', info: res.info };
            break;
          }
          if (res.waived) roundWaived.push(res.waived);
        }

        // 4b. Check against currently-active procedural OSM volumes (skipping any volume currently
        // represented by an active candidate in this round, including cand's own replaced volumes).
        if (!failed) {
          for (const rv of nearResolved) {
            if (cand.replacedVolumes.has(rv)) continue;
            const ownerCand = candidateByResolvedVolume.get(rv);
            if (ownerCand && ownerCand.active) continue;
            const rm = resolvedMeta.get(rv);
            if (!rm) continue;
            const res = evaluateNeighbourPair(
              cand,
              rv.footprint,
              rv.footprint,
              rm.box,
              rm.area,
              rm.interval,
              rm.id,
              rm.isPart,
              false,
            );
            if (res.conflict) {
              const baseDetail = res.detail ?? (rm.isPart ? 'vs-osm-part' : 'vs-osm-overlap');
              failed = {
                detail: round > 0 && ownerCand ? `${baseDetail}-cascade` : baseDetail,
                info: res.info,
              };
              break;
            }
            if (res.waived) roundWaived.push(res.waived);
          }
        }

        if (failed) {
          toReject.push({ cand, detail: failed.detail, info: failed.info });
        } else {
          cand.waivedChecks.clear();
          for (const w of roundWaived) cand.waivedChecks.add(w);
        }
      }

      if (toReject.length === 0) break;

      // Deactivate all failing candidates synchronously and narrow next round to affected neighbours.
      const affectedNext = new Set<CandidateState>();
      for (const { cand, detail, info } of toReject) {
        cand.active = false;
        cand.rejectReason = 'neighbour';
        cand.rejectDetail = detail;
        cand.conflict = info;
      }
      for (const { cand } of toReject) {
        // Any remaining active candidate near either cand's outline OR cand's reverted OSM footprint
        // (and its group parts/remainders) must be re-verified in the next round.
        const boxesToCheck: Box2D[] = [cand.outlineBox, cand.hostBox];
        for (const rv of cand.replacedVolumes) {
          const rm = resolvedMeta.get(rv);
          if (rm) boxesToCheck.push(rm.box);
        }
        for (const box of boxesToCheck) {
          for (const k of cellKeysForBox(box, 3)) {
            const cList = candidateBins.get(k);
            if (!cList) continue;
            for (const other of cList) {
              if (other.active) affectedNext.add(other);
            }
          }
        }
      }
      activeCandidates = [...affectedNext];
      round++;
    }

    // 5. Commit surviving candidates to `resolved` (with optional opt-in geometric regularization).
    const removedVolumes = new Set<B>();
    const addedGroupHosts: B[] = [];

    for (const cand of candidates.values()) {
      if (!cand.active) continue;
      let finalShell: BuildingShell = cand.shell;
      if (this.regularize) {
        const reg = regularizeBuildingShell(finalShell);
        finalShell = reg.shell;
        cand.shell = finalShell;
      }
      if (cand.isGroup) {
        finalShell = {
          ...finalShell,
          replacedPartIds: cand.replacedPartIds,
        };
        cand.shell = finalShell;
        for (const rv of cand.replacedVolumes) removedVolumes.add(rv);
        addedGroupHosts.push({
          ...cand.host,
          importedShell: finalShell,
        });
      } else {
        cand.host.importedShell = finalShell;
      }
    }

    if (removedVolumes.size > 0 || addedGroupHosts.length > 0) {
      const nextResolved = resolved.filter((v) => !removedVolumes.has(v));
      for (const gh of addedGroupHosts) nextResolved.push(gh);
      resolved.splice(0, resolved.length, ...nextResolved);
    }

    // 6. Emit audit records strictly for the study seed set (preserving compare-3dbag contract).
    const audit: BagAuditEntry[] = [];
    for (const b of studySeeds) {
      const cand = candidates.get(b);
      if (cand) {
        const entry: BagAuditEntry = {
          id: cand.id,
          component: b.id,
          ref: cand.ref,
          area: cand.area,
          e: E + cand.centroid.x,
          n: N - cand.centroid.z,
          source: cand.active ? cand.shell.lod : 'osm',
          reason: cand.active ? '' : (cand.rejectReason ?? 'neighbour'),
          attempts: cand.attempts,
          metrics: cand.metrics,
        };
        if (cand.active) {
          if (cand.isGroup) {
            entry.groupReplaced = true;
            entry.replacedPartCount = cand.replacedPartIds.length;
          }
          if (cand.waivedChecks.size > 0) {
            entry.waivedChecks = [...cand.waivedChecks].sort();
          }
          if (cand.shell.regularized) {
            entry.regularized = true;
          }
        } else {
          if (cand.rejectDetail) entry.detail = cand.rejectDetail;
          if (cand.conflict) entry.conflict = cand.conflict;
        }
        audit.push(entry);
      } else {
        const nc = nonCandidates.get(b)!;
        const entry: BagAuditEntry = {
          id: nc.id,
          component: b.id,
          ref: nc.ref,
          area: nc.area,
          e: E + nc.centroid.x,
          n: N - nc.centroid.z,
          source: 'osm',
          reason: nc.reason,
          attempts: nc.attempts,
        };
        if (nc.detail) entry.detail = nc.detail;
        if (nc.metrics) entry.metrics = nc.metrics;
        audit.push(entry);
      }
    }
    return audit;
  }
}
