import { DatabaseSync } from 'node:sqlite';
import { inflateSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { openSync, readSync, closeSync } from 'node:fs';
import pc from 'polygon-clipping';
import type { BuildingFeature as B } from '../../types/MapFeature';
import { boxesOverlap2D, computeRingBBox, type StudyGridSpec } from '../../world/tiling/TileGrid';
import {
  createResolvedBuildingPhysics,
  type BuildingShell,
} from '../../world/BuildingShell';
import { regularizeBuildingShell } from '../../world/BuildingShellRegularizer';
import {
  analyzeBuildingRelationships,
  effectiveVerticalInterval,
  isPart,
} from '../../world/BuildingVolumes';

type Polygon = B['footprint'];
type Point = [number, number];
type Box2D = { minX: number; maxX: number; minZ: number; maxZ: number };

const POLICY_BASE = '3dbag-v6';
const POLICY_AUTHORITATIVE = '3dbag-v7-auth';
const OPEN_BUILDING_TYPES = new Set(['roof', 'carport', 'canopy', 'grandstand', 'shelter']);

// Conservative shared-wall / RD-to-WGS84 rounding sliver thresholds.
// Applies to adjoining OSM procedural neighbours in all policies.
const SLIVER_MAX_OSM_BOUNDARY_DIST_M = 0.05;
const SLIVER_MAX_THICKNESS_M = 0.08;
const SLIVER_MAX_DEPTH_M = 0.12;
const SLIVER_MAX_AREA_M2 = 1.5;
const SLIVER_MAX_AREA_RATIO = 0.015;

// Tighter shared-wall cadastral sliver thresholds for two actually-emitted adjoining 3DBAG
// buildings under authoritative mode (replaces premature screen-time erasure of both buildings).
const BAG_SLIVER_MAX_AREA_M2 = 0.5;
const BAG_SLIVER_MAX_AREA_RATIO = 0.01;

// Pre-existing OSM edge-touch tolerance for external building:parts (e.g. neighbouring canopy touching a wall).
const PREEXISTING_PART_TOUCH_MAX_AREA_M2 = 0.5;
const PREEXISTING_PART_TOUCH_MAX_RATIO = 0.01;

// Scale-consistent boundary-congruence thresholds for small/narrow footprints where fixed IoU >= 0.90
// penalizes sub-35 cm municipal resurvey/registration offsets while strictly rejecting extensions,
// remodels, shifts, and courtyard hole mismatches.
const CONGRUENCE_MIN_IOU = 0.78;
const CONGRUENCE_MAX_CENTROID_M = 0.35;
const CONGRUENCE_MAX_HAUSDORFF_M = 0.35;
const CONGRUENCE_MIN_AREA_RATIO = 0.80;

// Diagnostic classification bounds for remaining disagreement rejections (conservative mode).
const MODERATE_SHIFT_MAX_HAUSDORFF_M = 0.75;
const MODERATE_SHIFT_MAX_CENTROID_M = 0.75;

// Experimental 3DBAG-priority minimum spatial correspondence guards (replaces high-IoU rejection
// with physically defensible correspondence invariants rather than an arbitrary lower IoU cutoff):
// 1. At least 50% of the smaller footprint must physically overlap the larger footprint.
// 2. Neither footprint may be less than 50% of the area of the other (blocks split/merge/wrong-ID scale collapse).
// 3. Centroid displacement must stay within max(2.0 m, 15% of sqrt(minArea)) alongside the preserved ±2.0 m envelope.
const PRIORITY_MIN_OVERLAP_RATIO_MIN = 0.50;
const PRIORITY_MIN_AREA_RATIO = 0.50;
const PRIORITY_MAX_CENTROID_BASE_M = 2.0;
const PRIORITY_MAX_CENTROID_SCALE_FRACTION = 0.15;

// Authoritative 3DBAG physical geometry correspondence guards (ADR-0023 / TKT-056):
// Footprint disagreement, centroid displacement, courtyard hole differences, and extensions beyond
// the former ±2 m envelope are NOT rejection grounds. Only genuine wrong-ID / scale-collapse
// mismatches (disjoint footprints, grazing <20% overlap, or extreme >6.6x scale mismatch) reject.
const AUTH_MIN_OVERLAP_RATIO_MIN = 0.20;
const AUTH_MIN_AREA_RATIO = 0.15;
const AUTH_MAX_ENVELOPE_PAD_CAP_M = 64;

// Whole-group substitution and quality-fallback height safety thresholds.
const GROUP_MEMBER_MIN_CONTAINMENT = 0.95;
const GROUP_MAPPED_HEIGHT_MIN_RATIO = 0.65;
const QUALITY_FALLBACK_MIN_HEIGHT_RATIO = 0.65;
const QUALITY_FALLBACK_MAX_HEIGHT_RATIO = 1.75;

const VERTICAL_EPS = 1e-3;
const CELL_SIZE = 40;

export type BagSelectionPolicy = 'conservative' | 'priority' | 'authoritative';

export interface BagProviderOptions {
  /**
   * Building geometry selection policy:
   * - `'conservative'` (default): high-IoU / boundary-congruence footprint agreement (`3dbag-v6`).
   * - `'priority'`: experimental 3DBAG-priority geometry selection (`3dbag-v6-priority`), accepting
   *   unambiguous valid 3DBAG geometry under defensible minimum spatial correspondence while
   *   preserving quality, 2 m envelope, group, infrastructure, and neighbour protections.
   * - `'authoritative'`: TKT-056 / ADR-0023 authoritative physical building resolution
   *   (`3dbag-v7-auth`), selecting 3DBAG physical geometry ahead of procedural OSM assembly with
   *   physical-extent shard discovery, group/part/tower absorption, and emitted-representation
   *   conflict resolution (requires `plan-v3` screened index).
   */
  selectionPolicy?: BagSelectionPolicy;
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

export interface BagAuditMetrics {
  iou?: number;
  centroidOffsetM?: number;
  hausdorffM?: number;
  areaRatio?: number;
  overlapRatioMin?: number;
  bagAreaM2?: number;
  newlyOccupiedAreaM2?: number;
  unoccupiedOsmAreaM2?: number;
  candidateRef?: string;
}

export interface BagAuditEntry {
  id: string;
  component: string;
  ref: string;
  area: number;
  /** Resolved physical footprint area in m² (3DBAG outline area when imported, OSM area when fallback). */
  physicalArea?: number;
  e: number;
  n: number;
  source: BuildingShell['lod'] | 'osm';
  reason: string;
  detail?: string;
  attempts: Record<string, string>;
  groupReplaced?: boolean;
  replacedPartCount?: number;
  /** True when this entry represents a child building:part resolved independently via its own ref:bag. */
  isIndependentPart?: boolean;
  waivedChecks?: string[];
  regularized?: boolean;
  metrics?: BagAuditMetrics;
  conflict?: BagNeighbourConflictInfo;
}

type Row = {
  outline: Polygon;
  reason?: string;
  qualityDetail?: string;
  qualityFallback?: string;
  providerOverlaps?: Array<{ id: string; areaM2: number }>;
  screenCrossings?: Array<{
    kind: string;
    lengthM: number;
    existingLengthM: number;
    newlyIntroduced: boolean;
  }>;
  attempts: Record<string, string>;
  mesh?: Record<string, number[]>;
  height: number;
  lod: BuildingShell['lod'];
  quality: {
    b3_h_maaiveld: number;
    b3_pw_onvoldoende?: boolean | null;
    b3_bag_bag_overlap?: number | null;
    b3_pw_selectie_reden?: string | null;
    b3_kwaliteitsindicator?: boolean | null;
    b3_is_glas_dak?: boolean | null;
    b3_val3dity_lod22?: unknown;
    b3_val3dity_lod13?: unknown;
    b3_val3dity_lod12?: unknown;
    [k: string]: unknown;
  };
};

class ShellSelectionError extends Error {
  readonly metrics?: BagAuditMetrics;
  readonly detail?: string;
  constructor(message: string, metrics?: BagAuditMetrics, detail?: string) {
    super(message);
    this.metrics = metrics;
    this.detail = detail;
  }
}

export function normalizeBagRef(raw: unknown): {
  ref: string;
  valid: boolean;
  normalized: boolean;
  invalidDetail?: string;
} {
  if (raw === undefined || raw === null) {
    return { ref: '', valid: false, normalized: false, invalidDetail: 'missing-ref-bag' };
  }
  const trimmed = String(raw).trim();
  if (!trimmed) {
    return { ref: '', valid: false, normalized: false, invalidDetail: 'missing-ref-bag' };
  }
  if (/[;,]/.test(trimmed)) {
    return { ref: trimmed, valid: false, normalized: false, invalidDetail: 'multi-ref-bag' };
  }
  let s = trimmed;
  let normalized = s !== String(raw);
  if (s.startsWith('NL.IMBAG.Pand.')) {
    s = s.slice('NL.IMBAG.Pand.'.length);
    normalized = true;
  }
  if (/^[0-9]{16}$/.test(s)) {
    return { ref: s, valid: true, normalized };
  }
  // Dutch municipality codes < 1000 (including all of Overijssel) start with '0'; editors
  // occasionally strip the leading zero from a 16-digit Pand ID (positions 5-6 == '10').
  if (/^[1-9][0-9]{2}10[0-9]{10}$/.test(s)) {
    return { ref: '0' + s, valid: true, normalized: true };
  }
  return { ref: trimmed, valid: false, normalized: false, invalidDetail: 'malformed-ref-bag' };
}

function classifyQualityDetail(quality?: Row['quality'], explicitDetail?: string): string {
  if (explicitDetail) return explicitDetail;
  if (!quality) return 'unknown';
  if (quality.b3_pw_onvoldoende !== false) return 'insufficient-pointcloud';
  const ov = quality.b3_bag_bag_overlap;
  if (typeof ov === 'number' && Number.isFinite(ov) && ov > 0.05) return 'bag-overlap';
  if (typeof ov === 'number' && Number.isFinite(ov) && ov > 0) return 'tiny-bag-overlap-legacy';
  const pw = String(quality.b3_pw_selectie_reden ?? '');
  if (pw.toUpperCase().includes('OUTDATED')) return 'outdated-pointcloud';
  if (pw.includes('HIGHEST_YET_INSUFFICIENT_COVERAGE')) return 'partial-coverage-legacy';
  if (quality.b3_kwaliteitsindicator !== true) return 'quality-indicator-legacy';
  return pw ? `pw-selection:${pw}` : 'unknown';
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
  return o1 * o2 <= 0 && o3 * o4 <= 0;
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

function directedBoundaryHausdorff(from: Polygon, to: Polygon, sampleStepM = 1.0): number {
  let maxDist = 0;
  for (const ring of from) {
    for (let i = 0; i < ring.length; i++) {
      const [ax, az] = ring[i];
      const [bx, bz] = ring[(i + 1) % ring.length];
      const len = Math.hypot(bx - ax, bz - az);
      const steps = len > sampleStepM ? Math.ceil(len / sampleStepM) : 1;
      for (let s = 0; s < steps; s++) {
        const t = s / steps;
        const d = distPointToPolygonBoundary([ax + (bx - ax) * t, az + (bz - az) * t], to);
        if (d > maxDist) maxDist = d;
      }
    }
  }
  return maxDist;
}

/**
 * Symmetric Hausdorff distance between two polygon boundaries (including outer rings and holes),
 * sampled at all vertices and <=1 m edge intervals.
 */
export function symmetricBoundaryHausdorff(a: Polygon, b: Polygon): number {
  return Math.max(directedBoundaryHausdorff(a, b), directedBoundaryHausdorff(b, a));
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

export function selectShell(
  row: Row,
  footprint: Polygon,
  E: number,
  N: number,
  selectionPolicy: BagSelectionPolicy = 'conservative',
  maxEnvelopePadM?: number,
) {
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
  const minArea = Math.min(a.area, b.area);
  const maxArea = Math.max(a.area, b.area);
  const areaRatio = maxArea > 0 ? minArea / maxArea : 0;
  const overlapRatioMin = minArea > 0 ? intersection / minArea : 0;
  const bagAreaM2 = Number(b.area.toFixed(3));
  const newlyOccupiedAreaM2 = Number(Math.max(0, b.area - intersection).toFixed(3));
  const unoccupiedOsmAreaM2 = Number(Math.max(0, a.area - intersection).toFixed(3));

  let boundaryCongruence = false;
  let priorityAccepted = false;
  let authoritativeAccepted = false;
  let hausdorffM: number | undefined;

  if (!(iou >= 0.9 && centroidOffsetM <= 1)) {
    hausdorffM = symmetricBoundaryHausdorff(footprint, outline);
    const holesMatch = footprint.length === outline.length;
    if (
      holesMatch &&
      iou >= CONGRUENCE_MIN_IOU &&
      centroidOffsetM <= CONGRUENCE_MAX_CENTROID_M &&
      hausdorffM <= CONGRUENCE_MAX_HAUSDORFF_M &&
      areaRatio >= CONGRUENCE_MIN_AREA_RATIO
    ) {
      boundaryCongruence = true;
    } else if (selectionPolicy === 'authoritative') {
      const authMetrics: BagAuditMetrics = {
        iou,
        centroidOffsetM,
        hausdorffM,
        areaRatio,
        overlapRatioMin,
        bagAreaM2,
        newlyOccupiedAreaM2,
        unoccupiedOsmAreaM2,
      };
      if (!(intersection > 0.05)) {
        throw new ShellSelectionError('disagreement', authMetrics, 'disjoint-ref-bag');
      }
      if (!(overlapRatioMin >= AUTH_MIN_OVERLAP_RATIO_MIN)) {
        throw new ShellSelectionError('disagreement', authMetrics, 'implausible-overlap');
      }
      if (!(areaRatio >= AUTH_MIN_AREA_RATIO)) {
        throw new ShellSelectionError('disagreement', authMetrics, 'implausible-scale');
      }
      authoritativeAccepted = true;
    } else if (selectionPolicy === 'priority') {
      const maxCentroidM = Math.max(
        PRIORITY_MAX_CENTROID_BASE_M,
        PRIORITY_MAX_CENTROID_SCALE_FRACTION * Math.sqrt(Math.max(0, minArea)),
      );
      const priorityMetrics: BagAuditMetrics = {
        iou,
        centroidOffsetM,
        hausdorffM,
        areaRatio,
        overlapRatioMin,
        bagAreaM2,
        newlyOccupiedAreaM2,
        unoccupiedOsmAreaM2,
      };
      if (!(overlapRatioMin >= PRIORITY_MIN_OVERLAP_RATIO_MIN)) {
        throw new ShellSelectionError('disagreement', priorityMetrics, 'implausible-overlap');
      }
      if (!(areaRatio >= PRIORITY_MIN_AREA_RATIO)) {
        throw new ShellSelectionError('disagreement', priorityMetrics, 'implausible-scale');
      }
      if (!(centroidOffsetM <= maxCentroidM)) {
        throw new ShellSelectionError('disagreement', priorityMetrics, 'implausible-centroid');
      }
      priorityAccepted = true;
    } else {
      // Purely geometric disagreement taxonomy (avoids speculating whether divergence stems from
      // a historical extension/remodel, footprint representation difference, or digitization offset).
      const detail = !holesMatch
        ? 'hole-mismatch'
        : iou >= 0.9 && centroidOffsetM > 1
          ? 'centroid-only'
          : iou >= CONGRUENCE_MIN_IOU &&
              hausdorffM <= MODERATE_SHIFT_MAX_HAUSDORFF_M &&
              centroidOffsetM <= MODERATE_SHIFT_MAX_CENTROID_M
            ? 'moderate-edge-shift'
            : iou >= 0.5
              ? 'partial-footprint-mismatch'
              : 'severe-mismatch';
      throw new ShellSelectionError(
        'disagreement',
        {
          iou,
          centroidOffsetM,
          hausdorffM,
          areaRatio,
          overlapRatioMin,
          bagAreaM2,
          newlyOccupiedAreaM2,
          unoccupiedOsmAreaM2,
        },
        detail,
      );
    }
  }
  const metricsPayload: BagAuditMetrics = {
    iou,
    centroidOffsetM,
    ...(hausdorffM !== undefined ? { hausdorffM } : {}),
    areaRatio,
    overlapRatioMin,
    bagAreaM2,
    newlyOccupiedAreaM2,
    unoccupiedOsmAreaM2,
  };
  const envelopePad =
    maxEnvelopePadM ??
    (selectionPolicy === 'authoritative' ? AUTH_MAX_ENVELOPE_PAD_CAP_M : 2);
  const xs = footprint[0].map((p) => p[0]),
    zs = footprint[0].map((p) => p[1]);
  const x0 = Math.min(...xs) - envelopePad,
    x1 = Math.max(...xs) + envelopePad,
    z0 = Math.min(...zs) - envelopePad,
    z1 = Math.max(...zs) + envelopePad;
  let sMinX = Infinity,
    sMaxX = -Infinity,
    sMinZ = Infinity,
    sMaxZ = -Infinity;
  function local(pos: number[]) {
    if (!pos.length || pos.length % 9) throw new ShellSelectionError('invalid-faces');
    const p = pos.map((n, i) => n + (i % 3 === 0 ? -E : i % 3 === 2 ? N : 0));
    for (let i = 0; i < p.length; i += 3) {
      const x = p[i],
        y = p[i + 1],
        z = p[i + 2];
      if (!(x >= x0 && x <= x1 && z >= z0 && z <= z1 && y >= -0.05 && y <= row.height))
        throw new ShellSelectionError('outside-envelope', metricsPayload);
      if (x < sMinX) sMinX = x;
      if (x > sMaxX) sMaxX = x;
      if (z < sMinZ) sMinZ = z;
      if (z > sMaxZ) sMaxZ = z;
    }
    return p;
  }
  const roof = local(row.mesh.RoofSurface);
  const wall = local(row.mesh.WallSurface);
  const ground = local(row.mesh.GroundSurface);
  const shell: BuildingShell = {
    lod: row.lod,
    height: row.height,
    groundNAP,
    roof,
    wall,
    ground,
    outline,
    boundsXZ: { minX: sMinX, maxX: sMaxX, minZ: sMinZ, maxZ: sMaxZ },
  };
  return {
    shell,
    outline,
    iou,
    centroidOffsetM,
    hausdorffM,
    areaRatio,
    overlapRatioMin,
    bagAreaM2,
    newlyOccupiedAreaM2,
    unoccupiedOsmAreaM2,
    boundaryCongruence,
    priorityAccepted,
    authoritativeAccepted,
  };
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
  metrics: BagAuditMetrics;
  replacedVolumes: Set<B>;
  replacedPartIds: string[];
  active: boolean;
  rejectReason?: string;
  rejectDetail?: string;
  conflict?: BagNeighbourConflictInfo;
  initialWaivers: string[];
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
  metrics?: BagAuditMetrics;
}

interface ConflictEval {
  conflict: boolean;
  detail?: string;
  waived?: string;
  info?: BagNeighbourConflictInfo;
}

interface ShardExtentEntry {
  id: string;
  box: Box2D;
  status: string;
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
  allowBagSliverWaiver = false,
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

  // Two 3DBAG shells share the RD New source coordinate system. In conservative/priority modes,
  // never waive a 3DBAG-vs-3DBAG overlap > 0.05 m². In authoritative mode, waive strictly tiny
  // shared-wall cadastral slivers (<=0.08 m thick, <=0.12 m deep, <=0.5 m² and <=1% of smaller)
  // while rejecting genuine physical 3DBAG-vs-3DBAG overlaps.
  if (otherIsCandidate) {
    if (allowBagSliverWaiver) {
      const sliver = computeSliverMetrics(interPolys, cand.outline, otherOutline);
      const minBuildingArea = Math.min(cand.outlineArea, otherArea);
      if (
        sliver.totalArea <= BAG_SLIVER_MAX_AREA_M2 &&
        sliver.totalArea <= BAG_SLIVER_MAX_AREA_RATIO * minBuildingArea &&
        sliver.maxThickness <= SLIVER_MAX_THICKNESS_M &&
        sliver.maxDepth <= SLIVER_MAX_DEPTH_M
      ) {
        return { conflict: false, waived: 'bag-shared-wall-sliver' };
      }
      return {
        conflict: true,
        detail: 'vs-bag-overlap',
        info: {
          otherId,
          overlapM2: overlap,
          origOverlapM2: 0,
          deltaM2: sliver.totalArea,
          maxThicknessM: sliver.maxThickness,
          maxDepthM: sliver.maxDepth,
        },
      };
    }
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
  private readonly hasExtentColumns: boolean;
  readonly selectionPolicy: BagSelectionPolicy;
  readonly regularize: boolean;
  readonly identity: string;
  readonly provenance;

  constructor(file: string, osmSha: string, context: number, options?: BagProviderOptions) {
    this.db = new DatabaseSync(file, { readOnly: true });
    this.context = context;
    this.selectionPolicy = options?.selectionPolicy ?? 'conservative';
    this.regularize = Boolean(options?.regularize);
    try {
      const info = JSON.parse(String(this.db.prepare('select info from metadata').get()?.info));
      const screenPolicy = info.screen?.policy;
      const validScreenPolicy =
        this.selectionPolicy === 'authoritative'
          ? screenPolicy === 'plan-v3'
          : screenPolicy === 'plan-v2' || screenPolicy === 'plan-v3';
      if (
        info.format !== 1 ||
        info.osm !== osmSha ||
        !validScreenPolicy ||
        !info.manifest?.release ||
        info.manifest.bounds?.length !== 4 ||
        !info.manifest.bounds.every(Number.isFinite) ||
        !Number.isFinite(context) ||
        context < 128
      ) {
        throw Error(
          this.selectionPolicy === 'authoritative'
            ? 'Expected plan-v3 screened 3DBAG index, matching snapshot and context >=128m'
            : 'Expected plan-v2 or plan-v3 screened 3DBAG index, matching snapshot and context >=128m',
        );
      }
      const cols = new Set(
        (this.db.prepare('pragma table_info(buildings)').all() as Array<{ name: string }>).map(
          (r) => r.name,
        ),
      );
      this.hasExtentColumns =
        cols.has('x') && cols.has('Xmax') && cols.has('z') && cols.has('Zmax');
      const basePolicy =
        this.selectionPolicy === 'authoritative'
          ? POLICY_AUTHORITATIVE
          : this.selectionPolicy === 'priority'
            ? `${POLICY_BASE}-priority`
            : POLICY_BASE;
      const policy = this.regularize ? `${basePolicy}-reg` : basePolicy;
      this.identity = policy + '-' + sha(file) + '-' + context;
      this.provenance = {
        identity: this.identity,
        info,
        selectionPolicy: this.selectionPolicy,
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

    // Lazy shard-local spatial grid of 3DBAG building extents for O(1) forensic classification of
    // `unavailable` buildings (read-only diagnostic; never imports or proximity-matches).
    let shardExtentBins: Map<string, ShardExtentEntry[]> | null = null;
    const outlineCache = new Map<string, { outline: Polygon; measured: ReturnType<typeof measure> } | null>();
    const loadShardExtentBins = (): Map<string, ShardExtentEntry[]> | null => {
      if (!this.hasExtentColumns) return null;
      if (shardExtentBins) return shardExtentBins;
      shardExtentBins = new Map();
      const pad = 20;
      const rows = this.db
        .prepare(
          'select id,x,Xmax,z,Zmax,status from buildings where Xmax>=? and x<=? and Zmax>=? and z<=?',
        )
        .all(
          minEasting - pad,
          maxEasting + pad,
          -maxNorthing - pad,
          -minNorthing + pad,
        ) as Array<{ id: string; x: number; Xmax: number; z: number; Zmax: number; status: string }>;
      for (const r of rows) {
        const box: Box2D = {
          minX: r.x - E,
          maxX: r.Xmax - E,
          minZ: r.z + N,
          maxZ: r.Zmax + N,
        };
        const entry: ShardExtentEntry = { id: r.id, box, status: r.status };
        for (const k of cellKeysForBox(box, 2)) {
          let list = shardExtentBins.get(k);
          if (!list) {
            list = [];
            shardExtentBins.set(k, list);
          }
          list.push(entry);
        }
      }
      return shardExtentBins;
    };

    const getCachedOutline = (bagId: string) => {
      if (outlineCache.has(bagId)) return outlineCache.get(bagId)!;
      const rec = q.get(bagId);
      if (!rec?.payload) {
        outlineCache.set(bagId, null);
        return null;
      }
      try {
        const parsed = JSON.parse(inflateSync(rec.payload as Uint8Array).toString()) as {
          outline?: Polygon;
        };
        if (!parsed.outline?.length) {
          outlineCache.set(bagId, null);
          return null;
        }
        const outline: Polygon = parsed.outline.map((ring) => ring.map(([x, z]) => [x - E, z + N]));
        const val = { outline, measured: measure(outline) };
        outlineCache.set(bagId, val);
        return val;
      } catch {
        outlineCache.set(bagId, null);
        return null;
      }
    };

    const classifyUnavailable = (
      host: B,
      ref: string,
      hostBox: Box2D,
      m: ReturnType<typeof measure>,
    ): { detail: string; metrics?: BagAuditMetrics } => {
      if (ref.slice(4, 6) !== '10') {
        return { detail: 'non-pand-bag-id' };
      }
      const ce = E + m.x;
      const cn = N - m.z;
      if (ce < west || ce > east || cn < south || cn > north) {
        return { detail: 'outside-manifest-bounds' };
      }
      const bins = loadShardExtentBins();
      if (bins) {
        const seenIds = new Set<string>();
        let bestIou = 0;
        let bestCentroid = Infinity;
        let bestId: string | undefined;
        for (const k of cellKeysForBox(hostBox, 2)) {
          const list = bins.get(k);
          if (!list) continue;
          for (const entry of list) {
            if (seenIds.has(entry.id) || !boxesOverlap2D(hostBox, entry.box, 0.5)) continue;
            seenIds.add(entry.id);
            const other = getCachedOutline(entry.id);
            if (!other || other.measured.area <= 0) continue;
            try {
              const inter = common(host.footprint, other.outline);
              const union = m.area + other.measured.area - inter;
              const iou = union > 0 ? inter / union : 0;
              if (iou > bestIou) {
                bestIou = iou;
                bestCentroid = Math.hypot(m.x - other.measured.x, m.z - other.measured.z);
                bestId = entry.id;
              }
            } catch {
              /* ignore overlay failure in read-only diagnostic */
            }
          }
        }
        if (bestId && bestIou >= 0.9 && bestCentroid <= 1.0) {
          return {
            detail: 'spatial-reid-match',
            metrics: { iou: bestIou, centroidOffsetM: bestCentroid, candidateRef: bestId },
          };
        }
        if (bestId && bestIou >= 0.2) {
          return {
            detail: 'partial-overlap-in-3dbag',
            metrics: { iou: bestIou, centroidOffsetM: bestCentroid, candidateRef: bestId },
          };
        }
      }
      const tags = host.osmTags ?? {};
      const srcDate = String(tags['source:date'] ?? '');
      const startDate = String(tags.start_date ?? '');
      if (srcDate >= '2025-09' || startDate >= '2025') {
        return { detail: 'post-release-osm' };
      }
      return { detail: 'absent-in-3dbag' };
    };

    // 1. Index ownership metadata across all raw buildings and resolved volumes.
    const claims = new Map<string, number>();
    const components = new Map<string, number>();
    const parents = new Set<string>();
    const hostsByOutlineRel = new Map<string, Set<string>>();
    const hostByLogicalId = new Map<string, B>();
    const hostRefByLogicalId = new Map<string, string>();

    // First pass: capture host logical IDs and normalized ref:bag so member parts sharing their
    // own parent host's ref:bag do not self-collide as `ambiguous`.
    for (const b of all) {
      const tags = b.osmTags ?? {};
      const id = b.sourceFeatureId ?? b.id;
      components.set(id, (components.get(id) ?? 0) + 1);
      if (b.parentId) parents.add(b.parentId);
      if (!isPart(tags) && !b.parentId) {
        if (!hostByLogicalId.has(id)) hostByLogicalId.set(id, b);
        const norm = normalizeBagRef(tags['ref:bag']);
        if (norm.valid && !hostRefByLogicalId.has(id)) hostRefByLogicalId.set(id, norm.ref);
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

    for (const b of all) {
      const tags = b.osmTags ?? {};
      const norm = normalizeBagRef(tags['ref:bag']);
      if (!norm.valid) continue;
      if (isPart(tags) && b.parentId && hostRefByLogicalId.get(b.parentId) === norm.ref) {
        continue;
      }
      claims.set(norm.ref, (claims.get(norm.ref) ?? 0) + 1);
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
    const hostBoxMap = new Map<B, Box2D>();

    for (const b of all) {
      if (b.parentId) continue;
      const box = computeRingBBox(b.footprint);
      if (!box) continue;
      hostBoxMap.set(b, box);
      if (boxesOverlap2D(box, grid.studyLocalBounds, 2)) {
        studySeeds.push(b);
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

    // Two adjacent candidates can each extend up to ±2.0 m beyond their OSM footprints, so
    // connected-component BFS expands across a 4.5 m OSM gap to guarantee identical cross-shard
    // candidate sets and fixed-point decisions.
    const evaluatedHosts = new Set<B>(studySeeds);
    const bfsQueue: B[] = [...studySeeds];
    while (bfsQueue.length > 0) {
      const cur = bfsQueue.pop()!;
      const curBox = hostBoxMap.get(cur);
      if (!curBox) continue;
      for (const k of cellKeysForBox(curBox, 5)) {
        const list = resolvedBins.get(k);
        if (!list) continue;
        for (const rv of list) {
          const rm = resolvedMeta.get(rv);
          if (!rm || !boxesOverlap2D(curBox, rm.box, 4.5)) continue;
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
      const normRef = normalizeBagRef(tags['ref:bag']);
      const ref = normRef.ref;
      const id = b.sourceFeatureId ?? b.id;
      const m = measure(b.footprint);
      const hostBox = hostBoxMap.get(b)!;

      let reason = '';
      let detail: string | undefined;
      let attempts: Record<string, string> = {};
      let metrics: BagAuditMetrics | undefined;
      const initialWaivers: string[] = [];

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
        } else if (!reason && !normRef.valid) {
          reason = 'no-single-id';
          detail = normRef.invalidDetail;
        } else if (!reason && isGroupedHost) {
          // Verify member parts never carry a conflicting BAG ID or represent elevated/passage undersides.
          let memberDistinctRef = false;
          let memberElevatedOrPassage = false;
          for (const part of groupMembers) {
            const pTags = part.osmTags ?? {};
            const pRawRef = String(pTags['ref:bag'] ?? '').trim();
            if (pRawRef) {
              const pNorm = normalizeBagRef(pRawRef);
              if (!pNorm.valid || pNorm.ref !== ref) {
                memberDistinctRef = true;
                break;
              }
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
          if (normRef.normalized) initialWaivers.push('normalized-bag-ref');
          const record = q.get(ref);
          if (!record) {
            reason = 'unavailable';
            const diag = classifyUnavailable(b, ref, hostBox, m);
            detail = diag.detail;
            metrics = diag.metrics;
          } else if (record.status === 'duplicate') {
            reason = 'duplicate';
          } else {
            try {
              const row: Row = JSON.parse(inflateSync(record.payload as Uint8Array).toString());
              attempts = row.attempts;
              const statusStr = String(record.status ?? '');
              const rowReason =
                row.reason ||
                (statusStr && !['2.2', '1.3', '1.2'].includes(statusStr) ? statusStr : '');
              if (rowReason) {
                reason = rowReason;
                if (rowReason === 'quality') {
                  detail = classifyQualityDetail(row.quality, row.qualityDetail);
                }
              } else if (row.providerOverlaps && row.providerOverlaps.length > 0) {
                // Legacy conservative/priority modes preserve conservative screen-time overlap veto on plan-v3.
                reason = 'provider-overlap';
              } else {
                const selected = selectShell(row, b.footprint, E, N, this.selectionPolicy);
                metrics = {
                  iou: selected.iou,
                  centroidOffsetM: selected.centroidOffsetM,
                  ...(selected.hausdorffM !== undefined ? { hausdorffM: selected.hausdorffM } : {}),
                  areaRatio: selected.areaRatio,
                  overlapRatioMin: selected.overlapRatioMin,
                  bagAreaM2: selected.bagAreaM2,
                  newlyOccupiedAreaM2: selected.newlyOccupiedAreaM2,
                  unoccupiedOsmAreaM2: selected.unoccupiedOsmAreaM2,
                };
                if (selected.boundaryCongruence) {
                  initialWaivers.push('boundary-congruence');
                }
                if (selected.priorityAccepted) {
                  initialWaivers.push('3dbag-priority');
                }
                if (row.qualityFallback) {
                  const isLowerQualityFallback =
                    row.qualityFallback === 'partial-coverage-lower-lod' ||
                    row.qualityFallback === 'quality-indicator-lower-lod';
                  if (isGroupedHost && row.qualityFallback === 'partial-coverage-lower-lod') {
                    reason = 'group';
                    detail = 'partial-coverage-quality';
                  } else if (
                    isLowerQualityFallback &&
                    (b.roofPlan?.heightSource === 'mapped' || b.roofPlan?.heightSource === 'derived') &&
                    (selected.shell.height < b.height * QUALITY_FALLBACK_MIN_HEIGHT_RATIO ||
                      selected.shell.height > b.height * QUALITY_FALLBACK_MAX_HEIGHT_RATIO)
                  ) {
                    reason = 'quality';
                    detail = 'mapped-height-mismatch';
                  } else {
                    initialWaivers.push(
                      isLowerQualityFallback ? 'quality-lower-lod' : row.qualityFallback,
                    );
                  }
                }

                if (!reason && isGroupedHost) {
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
                      metrics,
                      replacedVolumes,
                      replacedPartIds,
                      active: true,
                      initialWaivers,
                      waivedChecks: new Set(initialWaivers),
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
                detail = err.detail;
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
          for (const w of cand.initialWaivers) cand.waivedChecks.add(w);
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
          physicalArea: cand.active ? cand.outlineArea : cand.area,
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
          physicalArea: nc.area,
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

  /**
   * Authoritative physical building geometry resolution ahead of procedural OSM assembly
   * (ADR-0023 / TKT-056 WP2–WP5).
   *
   * Execution order:
   *  1. Non-destructive OSM logical host-to-part relationship analysis (`analyzeBuildingRelationships`).
   *  2. Physical-extent candidate discovery (`union(osmBox, bagBox)`) and connected-component BFS
   *     without ±2 m spatial envelope coupling.
   *  3. Independent 3DBAG selection for logical hosts, complex multi-part/towered/courtyard
   *     buildings, and independent-`ref:bag` parts — without running procedural assembly first.
   *  4. Procedural OSM fallback assembly ONLY for buildings/parts not selected from 3DBAG.
   *  5. Order-independent synchronous fixed-point conflict resolution strictly on emitted
   *     representations (with on-demand procedural materialization for any pruned candidate).
   *  6. Uniform `ResolvedBuildingPhysics` attachment for downstream bounds, slicing, and
   *     entrance wall attachment.
   */
  resolveAuthoritative(
    all: B[],
    grid: StudyGridSpec,
    runProcedural: (subset: B[]) => B[],
  ): { resolved: B[]; audit: BagAuditEntry[] } {
    const { originEasting: E, originNorthing: N } = grid.projection;
    const [west, south, east, north] = this.provenance.info.manifest.bounds;
    const { minEasting, minNorthing, maxEasting, maxNorthing } = grid.studyUtmBounds;
    if (minEasting < west || minNorthing < south || maxEasting > east || maxNorthing > north)
      throw Error('Shard extends beyond the screened 3DBAG study bounds');

    const q = this.db.prepare('select status,payload from buildings where id=?');
    const qExtent = this.hasExtentColumns
      ? this.db.prepare('select status,x,Xmax,z,Zmax from buildings where id=?')
      : null;
    const duplicate = this.db.prepare('select 1 from ambiguous where id=?');

    // Lazy shard-local spatial grid for read-only forensic classification of `unavailable` buildings.
    let shardExtentBins: Map<string, ShardExtentEntry[]> | null = null;
    const outlineCache = new Map<string, { outline: Polygon; measured: ReturnType<typeof measure> } | null>();
    const loadShardExtentBins = (): Map<string, ShardExtentEntry[]> | null => {
      if (!this.hasExtentColumns) return null;
      if (shardExtentBins) return shardExtentBins;
      shardExtentBins = new Map();
      const pad = 20;
      const rows = this.db
        .prepare(
          'select id,x,Xmax,z,Zmax,status from buildings where Xmax>=? and x<=? and Zmax>=? and z<=?',
        )
        .all(
          minEasting - pad,
          maxEasting + pad,
          -maxNorthing - pad,
          -minNorthing + pad,
        ) as Array<{ id: string; x: number; Xmax: number; z: number; Zmax: number; status: string }>;
      for (const r of rows) {
        const box: Box2D = {
          minX: r.x - E,
          maxX: r.Xmax - E,
          minZ: r.z + N,
          maxZ: r.Zmax + N,
        };
        const entry: ShardExtentEntry = { id: r.id, box, status: r.status };
        for (const k of cellKeysForBox(box, 2)) {
          let list = shardExtentBins.get(k);
          if (!list) {
            list = [];
            shardExtentBins.set(k, list);
          }
          list.push(entry);
        }
      }
      return shardExtentBins;
    };

    const getCachedOutline = (bagId: string) => {
      if (outlineCache.has(bagId)) return outlineCache.get(bagId)!;
      const rec = q.get(bagId);
      if (!rec?.payload) {
        outlineCache.set(bagId, null);
        return null;
      }
      try {
        const parsed = JSON.parse(inflateSync(rec.payload as Uint8Array).toString()) as {
          outline?: Polygon;
        };
        if (!parsed.outline?.length) {
          outlineCache.set(bagId, null);
          return null;
        }
        const outline: Polygon = parsed.outline.map((ring) => ring.map(([x, z]) => [x - E, z + N]));
        const val = { outline, measured: measure(outline) };
        outlineCache.set(bagId, val);
        return val;
      } catch {
        outlineCache.set(bagId, null);
        return null;
      }
    };

    const classifyUnavailable = (
      host: B,
      ref: string,
      hostBox: Box2D,
      m: ReturnType<typeof measure>,
    ): { detail: string; metrics?: BagAuditMetrics } => {
      if (ref.slice(4, 6) !== '10') {
        return { detail: 'non-pand-bag-id' };
      }
      const ce = E + m.x;
      const cn = N - m.z;
      if (ce < west || ce > east || cn < south || cn > north) {
        return { detail: 'outside-manifest-bounds' };
      }
      const bins = loadShardExtentBins();
      if (bins) {
        const seenIds = new Set<string>();
        let bestIou = 0;
        let bestCentroid = Infinity;
        let bestId: string | undefined;
        for (const k of cellKeysForBox(hostBox, 2)) {
          const list = bins.get(k);
          if (!list) continue;
          for (const entry of list) {
            if (seenIds.has(entry.id) || !boxesOverlap2D(hostBox, entry.box, 0.5)) continue;
            seenIds.add(entry.id);
            const other = getCachedOutline(entry.id);
            if (!other || other.measured.area <= 0) continue;
            try {
              const inter = common(host.footprint, other.outline);
              const union = m.area + other.measured.area - inter;
              const iou = union > 0 ? inter / union : 0;
              if (iou > bestIou) {
                bestIou = iou;
                bestCentroid = Math.hypot(m.x - other.measured.x, m.z - other.measured.z);
                bestId = entry.id;
              }
            } catch {
              /* ignore overlay failure in read-only diagnostic */
            }
          }
        }
        if (bestId && bestIou >= 0.9 && bestCentroid <= 1.0) {
          return {
            detail: 'spatial-reid-match',
            metrics: { iou: bestIou, centroidOffsetM: bestCentroid, candidateRef: bestId },
          };
        }
        if (bestId && bestIou >= 0.2) {
          return {
            detail: 'partial-overlap-in-3dbag',
            metrics: { iou: bestIou, centroidOffsetM: bestCentroid, candidateRef: bestId },
          };
        }
      }
      const tags = host.osmTags ?? {};
      const srcDate = String(tags['source:date'] ?? '');
      const startDate = String(tags.start_date ?? '');
      if (srcDate >= '2025-09' || startDate >= '2025') {
        return { detail: 'post-release-osm' };
      }
      return { detail: 'absent-in-3dbag' };
    };

    // 1. Non-destructive OSM logical relationship analysis (no procedural subtraction yet).
    const rel = analyzeBuildingRelationships(all);
    const hostComponents = new Map<string, number>();
    const hostsByOutlineRel = new Map<string, Set<string>>();
    const hostRefByLogicalId = new Map<string, string>();
    const logicalRefClaimants = new Map<string, Set<string>>();

    for (const h of rel.hosts) {
      const tags = h.osmTags ?? {};
      const id = h.sourceFeatureId ?? h.id;
      hostComponents.set(id, (hostComponents.get(id) ?? 0) + 1);
      const norm = normalizeBagRef(tags['ref:bag']);
      if (norm.valid) {
        if (!hostRefByLogicalId.has(id)) hostRefByLogicalId.set(id, norm.ref);
        let set = logicalRefClaimants.get(norm.ref);
        if (!set) {
          set = new Set();
          logicalRefClaimants.set(norm.ref, set);
        }
        set.add(id);
      }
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

    // Identify parts carrying their own independent valid ref:bag (distinct from parent host ref:bag).
    const independentBagParts = new Set<B>();
    const independentChildParts = new Set<B>();
    for (const p of rel.parts) {
      const pTags = p.osmTags ?? {};
      const pNorm = normalizeBagRef(pTags['ref:bag']);
      if (!pNorm.valid) continue;
      const assoc = rel.partAssociation.get(p);
      const parentRef = assoc?.parentId ? hostRefByLogicalId.get(assoc.parentId) : undefined;
      if (assoc?.parentId && parentRef === pNorm.ref) {
        // Same BAG ID as parent host: belongs to parent host, does NOT self-collide.
        continue;
      }
      independentBagParts.add(p);
      if (assoc?.parentId) independentChildParts.add(p);
      const pid = p.sourceFeatureId ?? p.id;
      let set = logicalRefClaimants.get(pNorm.ref);
      if (!set) {
        set = new Set();
        logicalRefClaimants.set(pNorm.ref, set);
      }
      set.add(pid);
    }

    // 2. Physical-extent candidate discovery (WP4 — decoupled from ±2 m envelope).
    const bagExtentCache = new Map<string, Box2D | null>();
    const lookupBagBox = (ref: string): Box2D | null => {
      if (bagExtentCache.has(ref)) return bagExtentCache.get(ref)!;
      if (qExtent) {
        const rec = qExtent.get(ref) as
          | { status: string; x: number; Xmax: number; z: number; Zmax: number }
          | undefined;
        if (
          rec &&
          ['2.2', '1.3', '1.2'].includes(rec.status) &&
          Number.isFinite(rec.x) &&
          Number.isFinite(rec.Xmax) &&
          Number.isFinite(rec.z) &&
          Number.isFinite(rec.Zmax)
        ) {
          const box: Box2D = {
            minX: rec.x - E,
            maxX: rec.Xmax - E,
            minZ: rec.z + N,
            maxZ: rec.Zmax + N,
          };
          bagExtentCache.set(ref, box);
          return box;
        }
      } else {
        const rec = q.get(ref) as { status: string; payload: Uint8Array } | undefined;
        if (rec && ['2.2', '1.3', '1.2'].includes(rec.status) && rec.payload) {
          try {
            const row: Row = JSON.parse(inflateSync(rec.payload).toString());
            if (!row.reason && row.outline) {
              const localOutline = row.outline.map((ring) =>
                ring.map(([ux, uz]) => [ux - E, uz + N] as [number, number]),
              );
              const box = computeRingBBox(localOutline);
              if (box) {
                bagExtentCache.set(ref, box);
                return box;
              }
            }
          } catch {
            // fall through to null
          }
        }
      }
      bagExtentCache.set(ref, null);
      return null;
    };

    const unionBox = (a: Box2D, b: Box2D): Box2D => ({
      minX: Math.min(a.minX, b.minX),
      maxX: Math.max(a.maxX, b.maxX),
      minZ: Math.min(a.minZ, b.minZ),
      maxZ: Math.max(a.maxZ, b.maxZ),
    });

    const osmBoxByRaw = new Map<B, Box2D>();
    const bagBoxByRaw = new Map<B, Box2D | null>();
    const physBoxByRaw = new Map<B, Box2D>();
    const rawPhysBins = new Map<string, B[]>();

    for (const b of all) {
      const osmBox = computeRingBBox(b.footprint);
      if (!osmBox) continue;
      osmBoxByRaw.set(b, osmBox);
      const norm = normalizeBagRef((b.osmTags ?? {})['ref:bag']);
      const bagBox = norm.valid ? lookupBagBox(norm.ref) : null;
      bagBoxByRaw.set(b, bagBox);
      const physBox = bagBox ? unionBox(osmBox, bagBox) : osmBox;
      physBoxByRaw.set(b, physBox);
      for (const k of cellKeysForBox(physBox, 2)) {
        let arr = rawPhysBins.get(k);
        if (!arr) {
          arr = [];
          rawPhysBins.set(k, arr);
        }
        arr.push(b);
      }
    }

    // Study roots: exact same logical root set as v6 (hosts + orphan/ambiguous parts), discovered
    // by EITHER OSM footprint OR resolved 3DBAG physical extent overlapping studyLocalBounds.
    const studySeeds: B[] = [];
    const studySeedSet = new Set<B>();
    const rootCandidates = [...rel.hosts, ...rel.orphanParts, ...rel.ambiguousParts];
    for (const b of rootCandidates) {
      const osmBox = osmBoxByRaw.get(b);
      if (!osmBox) continue;
      const bagBox = bagBoxByRaw.get(b);
      if (
        boxesOverlap2D(osmBox, grid.studyLocalBounds, 2) ||
        (bagBox !== null && bagBox !== undefined && boxesOverlap2D(bagBox, grid.studyLocalBounds, 0))
      ) {
        studySeeds.push(b);
        studySeedSet.add(b);
      }
    }
    const studyIndependentChildParts: B[] = [];
    for (const p of independentChildParts) {
      const physBox = physBoxByRaw.get(p);
      if (physBox && boxesOverlap2D(physBox, grid.studyLocalBounds, 2)) {
        studyIndependentChildParts.push(p);
      }
    }

    // Clamp expansion collar strictly inside both query context margin and screen.py's ±128 m window.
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

    // Expand connected components using actual physical bounding boxes (`union(osmBox, bagBox)`).
    const evaluatedRoots = new Set<B>([...studySeeds, ...studyIndependentChildParts]);
    const bfsQueue: B[] = [...studySeeds, ...studyIndependentChildParts];
    while (bfsQueue.length > 0) {
      const cur = bfsQueue.pop()!;
      const curBoxes: Box2D[] = [];
      const pb = physBoxByRaw.get(cur);
      if (pb) curBoxes.push(pb);
      const members = rel.membersByHost.get(cur);
      if (members) {
        for (const mem of members) {
          const mpb = physBoxByRaw.get(mem);
          if (mpb) curBoxes.push(mpb);
        }
      }
      for (const curBox of curBoxes) {
        for (const k of cellKeysForBox(curBox, 2)) {
          const list = rawPhysBins.get(k);
          if (!list) continue;
          for (const nb of list) {
            const nbBox = physBoxByRaw.get(nb);
            if (!nbBox || !boxesOverlap2D(curBox, nbBox, 1.5)) continue;
            const targets: B[] = [];
            if (isPart(nb.osmTags ?? {})) {
              if (independentBagParts.has(nb)) {
                targets.push(nb);
              }
              const assoc = rel.partAssociation.get(nb);
              if (assoc && assoc.hosts.length > 0) {
                for (const h of assoc.hosts) targets.push(h);
              } else if (!independentBagParts.has(nb)) {
                targets.push(nb);
              }
            } else {
              targets.push(nb);
            }
            for (const t of targets) {
              if (evaluatedRoots.has(t)) continue;
              const tBox = physBoxByRaw.get(t);
              if (!tBox || !boxesOverlap2D(tBox, expandBounds, 0)) continue;
              evaluatedRoots.add(t);
              bfsQueue.push(t);
            }
          }
        }
      }
    }

    // 3. Phase 1: Authoritative self-eligibility (NO procedural assembly prerequisite).
    interface AuthCandidateState extends CandidateState {
      isIndependentPart: boolean;
      absorbedParts: B[];
      preservedDisjointParts: B[];
      replacedPartOsmNodeIds: string[];
    }

    const candidates = new Map<B, AuthCandidateState>();
    const nonCandidates = new Map<B, NonCandidateState>();
    const candidateBins = new Map<string, AuthCandidateState[]>();
    const authEnvelopePadM = Math.min(Math.max(this.context - 32, 8), AUTH_MAX_ENVELOPE_PAD_CAP_M);

    for (const b of evaluatedRoots) {
      const tags = b.osmTags ?? {};
      const normRef = normalizeBagRef(tags['ref:bag']);
      const ref = normRef.ref;
      const id = b.sourceFeatureId ?? b.id;
      const m = measure(b.footprint);
      const hostBox = osmBoxByRaw.get(b)!;
      const partFlag = isPart(tags);
      const isIndepPart = partFlag && independentBagParts.has(b);

      let reason = '';
      let detail: string | undefined;
      let attempts: Record<string, string> = {};
      let metrics: BagAuditMetrics | undefined;
      const initialWaivers: string[] = [];

      const rawMembers = partFlag
        ? []
        : (rel.membersByHost.get(b) ?? []).filter((p) => !independentBagParts.has(p));
      const isGroupedHost = !partFlag && rawMembers.length > 0;

      if (partFlag && !isIndepPart) {
        reason = 'group';
        const assoc = rel.partAssociation.get(b);
        detail = assoc?.association === 'ambiguous' ? 'ambiguous-part' : 'orphan-part';
      } else if (!partFlag && hostComponents.get(id) !== 1) {
        reason = 'group';
        detail = 'multi-component';
      } else if (
        !partFlag &&
        isGroupedHost &&
        tags._outlineRelations &&
        String(tags._outlineRelations)
          .split(',')
          .filter(Boolean)
          .some((relId) => (hostsByOutlineRel.get(relId)?.size ?? 0) !== 1)
      ) {
        reason = 'group';
        detail = 'multi-outline-relation';
      } else if (
        b.isRoofOnly ||
        b.minHeight ||
        OPEN_BUILDING_TYPES.has(b.buildingType) ||
        tags.covered === 'yes' ||
        tags.tunnel === 'building_passage'
      ) {
        reason = 'open-or-elevated';
      } else if (!normRef.valid) {
        reason = 'no-single-id';
        detail = normRef.invalidDetail;
      } else if ((logicalRefClaimants.get(ref)?.size ?? 0) !== 1 || duplicate.get(ref)) {
        reason = 'ambiguous';
      }

      if (!reason) {
        if (normRef.normalized) initialWaivers.push('normalized-bag-ref');
        const record = q.get(ref);
        if (!record) {
          reason = 'unavailable';
          const diag = classifyUnavailable(b, ref, hostBox, m);
          detail = diag.detail;
          metrics = diag.metrics;
        } else if (record.status === 'duplicate') {
          reason = 'duplicate';
        } else {
          try {
            const row: Row = JSON.parse(inflateSync(record.payload as Uint8Array).toString());
            attempts = row.attempts;
            const statusStr = String(record.status ?? '');
            const rowReason =
              row.reason ||
              (statusStr && !['2.2', '1.3', '1.2'].includes(statusStr) ? statusStr : '');
            if (rowReason) {
              reason = rowReason;
              if (rowReason === 'quality') {
                detail = classifyQualityDetail(row.quality, row.qualityDetail);
              }
            } else {
              let selected: ReturnType<typeof selectShell>;
              try {
                selected = selectShell(row, b.footprint, E, N, 'authoritative', authEnvelopePadM);
              } catch (firstErr) {
                // If an incomplete OSM parent outline failed correspondence, check against the
                // union of parent outline + ground-level member parts before rejecting.
                if (
                  firstErr instanceof ShellSelectionError &&
                  firstErr.message === 'disagreement' &&
                  rawMembers.length > 0
                ) {
                  const unionPolys = pc.union(
                    b.footprint,
                    ...rawMembers.map((mem) => mem.footprint),
                  );
                  if (unionPolys.length === 1) {
                    selected = selectShell(
                      row,
                      unionPolys[0],
                      E,
                      N,
                      'authoritative',
                      authEnvelopePadM,
                    );
                    initialWaivers.push('group-union-correspondence');
                  } else {
                    throw firstErr;
                  }
                } else {
                  throw firstErr;
                }
              }

              metrics = {
                iou: selected.iou,
                centroidOffsetM: selected.centroidOffsetM,
                ...(selected.hausdorffM !== undefined ? { hausdorffM: selected.hausdorffM } : {}),
                areaRatio: selected.areaRatio,
                overlapRatioMin: selected.overlapRatioMin,
                bagAreaM2: selected.bagAreaM2,
                newlyOccupiedAreaM2: selected.newlyOccupiedAreaM2,
                unoccupiedOsmAreaM2: selected.unoccupiedOsmAreaM2,
              };
              if (selected.boundaryCongruence) initialWaivers.push('boundary-congruence');
              if (selected.authoritativeAccepted) initialWaivers.push('3dbag-authoritative');
              if (row.qualityFallback) {
                const isLowerQualityFallback =
                  row.qualityFallback === 'partial-coverage-lower-lod' ||
                  row.qualityFallback === 'quality-indicator-lower-lod';
                if (
                  isLowerQualityFallback &&
                  (b.roofPlan?.heightSource === 'mapped' || b.roofPlan?.heightSource === 'derived') &&
                  (selected.shell.height < b.height * QUALITY_FALLBACK_MIN_HEIGHT_RATIO ||
                    selected.shell.height > b.height * QUALITY_FALLBACK_MAX_HEIGHT_RATIO)
                ) {
                  reason = 'quality';
                  detail = 'mapped-height-mismatch';
                } else {
                  initialWaivers.push(
                    isLowerQualityFallback ? 'quality-lower-lod' : row.qualityFallback,
                  );
                }
              }

              const absorbedParts: B[] = [];
              const preservedDisjointParts: B[] = [];

              if (!reason && isGroupedHost) {
                // Partition building:parts physically against the authoritative 3DBAG solid:
                //  - Explicit ground-level passages (`tunnel=building_passage`) overlapping the
                //    3DBAG solid preserve traversable access by falling back to procedural OSM.
                //  - Open canopies / roof-only structures strictly above or outside the 3DBAG
                //    solid are preserved as procedural siblings.
                //  - Ground-level parts AND elevated towers/spires/upper tiers (`min_height > 0`)
                //    within the 3DBAG footprint are absorbed into the single authoritative solid.
                for (const part of rawMembers) {
                  const pTags = part.osmTags ?? {};
                  const pArea = measure(part.footprint).area;
                  const overlapArea =
                    pArea > 0.05 ? common(part.footprint, selected.outline) : 0;

                  const isGroundPassage =
                    pTags.tunnel === 'building_passage' ||
                    String(pTags['building:part'] ?? '').toLowerCase() === 'passage';
                  if (isGroundPassage && overlapArea > 0.5) {
                    reason = 'group';
                    detail = 'passage-preservation';
                    break;
                  }

                  const isOpenCanopy =
                    Boolean(part.isRoofOnly) ||
                    OPEN_BUILDING_TYPES.has(part.buildingType) ||
                    pTags['building:part'] === 'roof';
                  const verticallyAboveShell = part.minHeight >= selected.shell.height - 0.1;
                  const mostlyOutsideShell = pArea > 0.05 && overlapArea < 0.25 * pArea;

                  if (isOpenCanopy && (verticallyAboveShell || mostlyOutsideShell)) {
                    preservedDisjointParts.push(part);
                  } else if (part.minHeight > 0 && verticallyAboveShell && mostlyOutsideShell) {
                    preservedDisjointParts.push(part);
                  } else {
                    absorbedParts.push(part);
                  }
                }

                // Guard against flattening a multi-tier/towered landmark (e.g. church + spire)
                // into a single flat LoD 1.2 box when no LoD 2.2 or LoD 1.3 solid exists.
                if (!reason && absorbedParts.length >= 2 && selected.shell.lod === '1.2') {
                  let minTop = Infinity;
                  let maxTop = -Infinity;
                  let hasElevatedPart = false;
                  for (const p of absorbedParts) {
                    if (p.height < minTop) minTop = p.height;
                    if (p.height > maxTop) maxTop = p.height;
                    if (p.minHeight > 0) hasElevatedPart = true;
                  }
                  if (hasElevatedPart || maxTop - minTop >= 3.0) {
                    reason = 'group';
                    detail = 'lod-too-coarse';
                  }
                }
              }

              if (!reason) {
                const outlineBox = computeRingBBox(selected.outline);
                if (!outlineBox) {
                  reason = 'invalid-shell';
                } else {
                  const replacedPartIds = [
                    ...new Set(absorbedParts.map((p) => p.sourceFeatureId ?? p.id)),
                  ];
                  const replacedPartOsmNodeIds = [
                    ...new Set(
                      absorbedParts.flatMap((p) =>
                        (p.outerRingOsmNodeIds ?? []).filter((n): n is string => Boolean(n)),
                      ),
                    ),
                  ];
                  const cand: AuthCandidateState = {
                    host: b,
                    id,
                    ref,
                    isGroup: absorbedParts.length > 0,
                    isIndependentPart: isIndepPart,
                    area: m.area,
                    centroid: { x: m.x, z: m.z },
                    hostBox,
                    outline: selected.outline,
                    outlineBox,
                    outlineArea: measure(selected.outline).area,
                    shell: selected.shell,
                    attempts,
                    metrics,
                    replacedVolumes: new Set<B>([b, ...absorbedParts]),
                    replacedPartIds,
                    replacedPartOsmNodeIds,
                    absorbedParts,
                    preservedDisjointParts,
                    active: true,
                    initialWaivers,
                    waivedChecks: new Set(initialWaivers),
                  };
                  candidates.set(b, cand);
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
              detail = err.detail;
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

    // 4. Phase 2: Run procedural OSM assembly ONLY on raw features not represented by active
    // 3DBAG candidates (eliminates procedural assembly as a prerequisite for 3DBAG buildings).
    const absorbedRaw = new Set<B>();
    for (const cand of candidates.values()) {
      absorbedRaw.add(cand.host);
      for (const ap of cand.absorbedParts) absorbedRaw.add(ap);
    }
    const fallbackRawSubset = all.filter((f) => !absorbedRaw.has(f));
    const proceduralVolumes = new Set<B>(runProcedural(fallbackRawSubset));

    const procMeta = new Map<
      B,
      { box: Box2D; area: number; interval: { base: number; top: number }; isPart: boolean; id: string }
    >();
    const procBins = new Map<string, B[]>();
    const indexProceduralVolume = (v: B) => {
      const box = computeRingBBox(v.footprint);
      if (!box) return;
      const area = measure(v.footprint).area;
      const interval = effectiveVerticalInterval(v);
      const partFlag = isPart(v.osmTags ?? {});
      const vid = v.sourceFeatureId ?? v.id;
      procMeta.set(v, { box, area, interval, isPart: partFlag, id: vid });
      for (const k of cellKeysForBox(box, 3)) {
        let list = procBins.get(k);
        if (!list) {
          list = [];
          procBins.set(k, list);
        }
        list.push(v);
      }
    };
    for (const v of proceduralVolumes) indexProceduralVolume(v);

    // 5. Phase 3: Synchronous, order-independent convergent fixed-point conflict resolution on
    // ACTUALLY EMITTED representations (emitted 3DBAG vs emitted 3DBAG and vs emitted procedural).
    let activeCandidates: AuthCandidateState[] = [...candidates.values()];
    let round = 0;

    while (activeCandidates.length > 0) {
      const toReject: Array<{
        cand: AuthCandidateState;
        detail: string;
        info?: BagNeighbourConflictInfo;
      }> = [];

      for (const cand of activeCandidates) {
        const cellKeys = cellKeysForBox(cand.outlineBox, 3);
        const nearCandidates = new Set<AuthCandidateState>();
        const nearProc = new Set<B>();

        for (const k of cellKeys) {
          const cList = candidateBins.get(k);
          if (cList) for (const oc of cList) nearCandidates.add(oc);
          const pList = procBins.get(k);
          if (pList) for (const pv of pList) nearProc.add(pv);
        }

        let failed: { detail: string; info?: BagNeighbourConflictInfo } | null = null;
        const roundWaived: string[] = [];

        // 5a. Check against other currently-active 3DBAG candidates (emitted-only overlap resolution).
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
            true, // allow strict shared-wall cadastral sliver waiver
          );
          if (res.conflict) {
            failed = { detail: res.detail ?? 'vs-bag-overlap', info: res.info };
            break;
          }
          if (res.waived) roundWaived.push(res.waived);
        }

        // 5b. Check against currently-active procedural OSM volumes.
        if (!failed) {
          const ownDisjointSet = new Set(cand.preservedDisjointParts);
          for (const pv of nearProc) {
            if (!proceduralVolumes.has(pv)) continue;
            if (ownDisjointSet.has(pv)) continue;
            const pm = procMeta.get(pv);
            if (!pm) continue;
            const res = evaluateNeighbourPair(
              cand,
              pv.footprint,
              pv.footprint,
              pm.box,
              pm.area,
              pm.interval,
              pm.id,
              pm.isPart,
              false,
              false,
            );
            if (res.conflict) {
              const baseDetail = res.detail ?? (pm.isPart ? 'vs-osm-part' : 'vs-osm-overlap');
              failed = {
                detail: round > 0 ? `${baseDetail}-cascade` : baseDetail,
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
          for (const w of cand.initialWaivers) cand.waivedChecks.add(w);
          for (const w of roundWaived) cand.waivedChecks.add(w);
        }
      }

      if (toReject.length === 0) break;

      const affectedNext = new Set<AuthCandidateState>();
      for (const { cand, detail, info } of toReject) {
        cand.active = false;
        cand.rejectReason = 'neighbour';
        cand.rejectDetail = detail;
        cand.conflict = info;
      }

      // Materialize procedural fallback volumes on demand for newly deactivated candidates.
      for (const { cand } of toReject) {
        const boxesToCheck: Box2D[] = [cand.outlineBox, cand.hostBox];
        // Remove any previously standalone preservedDisjointParts so they re-enter normal
        // procedural assembly with their parent host without duplication.
        for (const dp of cand.preservedDisjointParts) {
          proceduralVolumes.delete(dp);
        }
        const restored = runProcedural([
          cand.host,
          ...cand.absorbedParts,
          ...cand.preservedDisjointParts,
        ]);
        for (const rv of restored) {
          proceduralVolumes.add(rv);
          indexProceduralVolume(rv);
          const rm = procMeta.get(rv);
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

    // 6. Commit surviving authoritative 3DBAG buildings + procedural fallback buildings,
    // populating uniform `ResolvedBuildingPhysics` on every emitted building.
    const finalResolved: B[] = [];
    for (const pv of proceduralVolumes) {
      pv.physicalGeometry = createResolvedBuildingPhysics({
        provider: 'osm',
        footprint: pv.footprint,
        minHeight: pv.minHeight || 0,
        height: pv.height,
        sourceFeatureId: pv.sourceFeatureId || pv.id,
      });
      finalResolved.push(pv);
    }

    for (const cand of candidates.values()) {
      if (!cand.active) continue;
      let finalShell: BuildingShell = cand.shell;
      if (this.regularize) {
        const reg = regularizeBuildingShell(finalShell);
        finalShell = reg.shell;
        cand.shell = finalShell;
      }
      finalShell = {
        ...finalShell,
        outline: cand.outline,
        ...(cand.replacedPartIds.length > 0 ? { replacedPartIds: cand.replacedPartIds } : {}),
        ...(cand.replacedPartOsmNodeIds.length > 0
          ? { replacedPartOsmNodeIds: cand.replacedPartOsmNodeIds }
          : {}),
      };
      cand.shell = finalShell;
      const phys = createResolvedBuildingPhysics({
        provider: '3dbag',
        providerLod: finalShell.lod,
        footprint: cand.outline,
        minHeight: 0,
        height: finalShell.height,
        boundsXZ: finalShell.boundsXZ,
        sourceFeatureId: cand.id,
        constituentSourceIds: cand.replacedPartIds,
        providerIdentity: cand.ref,
      });
      finalResolved.push({
        ...cand.host,
        importedShell: finalShell,
        physicalGeometry: phys,
      });
    }

    // 7. Emit deterministic audit records for all study seeds + independent child parts.
    const audit: BagAuditEntry[] = [];
    const emitAudit = (b: B, isIndependentPart: boolean) => {
      const cand = candidates.get(b);
      if (cand) {
        const entry: BagAuditEntry = {
          id: cand.id,
          component: b.id,
          ref: cand.ref,
          area: cand.area,
          physicalArea: cand.active ? cand.outlineArea : cand.area,
          e: E + cand.centroid.x,
          n: N - cand.centroid.z,
          source: cand.active ? cand.shell.lod : 'osm',
          reason: cand.active ? '' : (cand.rejectReason ?? 'neighbour'),
          attempts: cand.attempts,
          metrics: cand.metrics,
        };
        if (isIndependentPart) entry.isIndependentPart = true;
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
        const nc = nonCandidates.get(b);
        if (!nc) return;
        const entry: BagAuditEntry = {
          id: nc.id,
          component: b.id,
          ref: nc.ref,
          area: nc.area,
          physicalArea: nc.area,
          e: E + nc.centroid.x,
          n: N - nc.centroid.z,
          source: 'osm',
          reason: nc.reason,
          attempts: nc.attempts,
        };
        if (isIndependentPart) entry.isIndependentPart = true;
        if (nc.detail) entry.detail = nc.detail;
        if (nc.metrics) entry.metrics = nc.metrics;
        audit.push(entry);
      }
    };

    for (const b of studySeeds) emitAudit(b, false);
    for (const p of studyIndependentChildParts) {
      if (!studySeedSet.has(p)) emitAudit(p, true);
    }

    return { resolved: finalResolved, audit };
  }
}
