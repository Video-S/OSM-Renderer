import type {
  BarrierFeature,
  BuildingFeature,
  LanduseFeature,
  PointLandmarkFeature,
  PointLandmarkResolvedContext,
  RailwayFeature,
  RoadFeature,
} from '../types/MapFeature';
import { ELEVATION_POLICY } from './ElevationPolicy';
import { resolveSurfaceVisibility } from './SurfaceVisibilityPolicy';
import {
  BARRIER_OPENING_POINT_TYPES,
  classifyPhysicalPointObject,
  parseOsmLengthMeters,
} from './LocalPhysicalObjectSemantics';

export interface PhysicalObjectResolutionDiagnostics {
  totalLandmarksEvaluated: number;
  physicalMeshesPlanned: number;
  metadataOnlyCount: number;
  excludedNonPhysicalCount: number;
  suppressedUndergroundCount: number;
  suppressedConcealedIndoorCount: number;
  deduplicatedStopsCount: number;
  attachedSheltersPlanned: number;
  attachedSheltersDeduplicated: number;
  sharedNodeAssociations: number;
  spatialProximityAssociations: number;
  barrierOpeningsCut: number;
  entrancesAssociatedToBuildings: number;
  /** Entrances whose host building uses 3DBAG physical geometry and snapped cleanly onto a 3DBAG wall. */
  entrancesAttachedTo3dbagWalls?: number;
  /** Entrances shifted by >5 cm to attach cleanly onto a resolved 3DBAG physical wall. */
  entrancesShiftedToPhysicalWall?: number;
  /** Entrances associated to a 3DBAG host whose resolved physical wall exceeded max snap distance (>4.0 m). */
  entrancesUnresolvedPhysicalWall?: number;
  /** Entrances left unattached because two nearby building walls were spatially ambiguous. */
  entrancesAmbiguous?: number;
}

export interface PhysicalObjectResolutionResult {
  contextsByLandmarkId: Map<string, PointLandmarkResolvedContext>;
  /** For barriers that had physical gate/access openings cut, maps barrier.id -> split polyline segments */
  cutBarrierPolylinesById: Map<string, [number, number][][]>;
  diagnostics: PhysicalObjectResolutionDiagnostics;
}

const CELL_SIZE = 24;

function cellKey(cx: number, cz: number): string {
  return `${cx},${cz}`;
}

function hashIdToAngle(id: string): number {
  let h = 2166136261;
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (((h >>> 0) % 360) * Math.PI) / 180;
}

function computeRoadDeckY(road: RoadFeature): number {
  if (road.isBridge) {
    const layer = Math.max(1, road.layer || 1);
    return ELEVATION_POLICY.BRIDGE_BASE_CLEARANCE * layer;
  }
  return ELEVATION_POLICY.ROAD_SURFACE;
}

function computeRailwayDeckY(rail: RailwayFeature): number {
  if (rail.isBridge) {
    const layer = Math.max(1, rail.layer || 1);
    return ELEVATION_POLICY.BRIDGE_BASE_CLEARANCE * layer;
  }
  return ELEVATION_POLICY.RAILWAY_BALLAST;
}

interface ClosestSegmentResult {
  distSq: number;
  t: number;
  segIdx: number;
  tx: number;
  tz: number;
  projX: number;
  projZ: number;
}

function closestPointOnPolyline(
  px: number,
  pz: number,
  pts: readonly [number, number][]
): ClosestSegmentResult | null {
  if (pts.length < 2) return null;
  let best: ClosestSegmentResult | null = null;
  for (let i = 0; i < pts.length - 1; i++) {
    const ax = pts[i][0];
    const az = pts[i][1];
    const bx = pts[i + 1][0];
    const bz = pts[i + 1][1];
    const dx = bx - ax;
    const dz = bz - az;
    const lenSq = dx * dx + dz * dz;
    if (lenSq < 1e-8) continue;
    let t = ((px - ax) * dx + (pz - az) * dz) / lenSq;
    if (t < 0) t = 0;
    else if (t > 1) t = 1;
    const projX = ax + dx * t;
    const projZ = az + dz * t;
    const distSq = (px - projX) * (px - projX) + (pz - projZ) * (pz - projZ);
    if (!best || distSq < best.distSq) {
      const len = Math.sqrt(lenSq);
      best = {
        distSq,
        t,
        segIdx: i,
        tx: dx / len,
        tz: dz / len,
        projX,
        projZ,
      };
    }
  }
  return best;
}

function tangentAtVertex(pts: readonly [number, number][], idx: number): [number, number] | null {
  if (pts.length < 2) return null;
  const prev = idx > 0 ? pts[idx - 1] : pts[idx];
  const next = idx < pts.length - 1 ? pts[idx + 1] : pts[idx];
  const dx = next[0] - prev[0];
  const dz = next[1] - prev[1];
  const len = Math.hypot(dx, dz);
  if (len > 1e-5) return [dx / len, dz / len];
  if (idx > 0) {
    const dx0 = pts[idx][0] - pts[idx - 1][0];
    const dz0 = pts[idx][1] - pts[idx - 1][1];
    const l0 = Math.hypot(dx0, dz0);
    if (l0 > 1e-5) return [dx0 / l0, dz0 / l0];
  }
  if (idx < pts.length - 1) {
    const dx1 = pts[idx + 1][0] - pts[idx][0];
    const dz1 = pts[idx + 1][1] - pts[idx][1];
    const l1 = Math.hypot(dx1, dz1);
    if (l1 > 1e-5) return [dx1 / l1, dz1 / l1];
  }
  return null;
}

function pointInRing2D(px: number, pz: number, ring: readonly [number, number][]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0];
    const zi = ring[i][1];
    const xj = ring[j][0];
    const zj = ring[j][1];
    const intersect =
      zi > pz !== zj > pz && px < ((xj - xi) * (pz - zi)) / (zj - zi + 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function resolveOutwardNormalForEdge(
  ring: readonly [number, number][],
  ax: number,
  az: number,
  bx: number,
  bz: number
): [number, number] {
  const dx = bx - ax;
  const dz = bz - az;
  const len = Math.hypot(dx, dz);
  if (len < 1e-6) return [0, 1];
  // Two unit normals perpendicular to edge
  const n1x = -dz / len;
  const n1z = dx / len;
  const mx = (ax + bx) * 0.5;
  const mz = (az + bz) * 0.5;
  const probe = 0.25;
  const in1 = pointInRing2D(mx + n1x * probe, mz + n1z * probe, ring);
  const in2 = pointInRing2D(mx - n1x * probe, mz - n1z * probe, ring);
  if (!in1 && in2) return [n1x, n1z];
  if (in1 && !in2) return [-n1x, -n1z];
  return [n1x, n1z];
}

const MAX_ENTRANCE_PHYSICAL_SNAP_M = 4.0;

/**
 * Projects `(px, pz)` onto the closest exterior or courtyard wall edge of a building's resolved
 * physical footprint (`rings[0]` = outer wall, `rings[1..]` = courtyard hole walls), returning
 * the projected point, distance, and unit normal pointing OUT of the building solid.
 */
function projectPointOntoBuildingWall(
  px: number,
  pz: number,
  rings: readonly (readonly [number, number][])[],
): {
  dist: number;
  distSq: number;
  projX: number;
  projZ: number;
  normal: [number, number];
  ringIdx: number;
} | null {
  let best: {
    dist: number;
    distSq: number;
    projX: number;
    projZ: number;
    normal: [number, number];
    ringIdx: number;
  } | null = null;
  for (let rIdx = 0; rIdx < rings.length; rIdx++) {
    const ring = rings[rIdx];
    if (!ring || ring.length < 3) continue;
    const closed: [number, number][] =
      ring[0][0] === ring[ring.length - 1][0] && ring[0][1] === ring[ring.length - 1][1]
        ? (ring as [number, number][])
        : [...ring, ring[0]];
    const closest = closestPointOnPolyline(px, pz, closed);
    if (!closest) continue;
    if (!best || closest.distSq < best.distSq) {
      const a = closed[closest.segIdx];
      const b = closed[closest.segIdx + 1];
      let normal = resolveOutwardNormalForEdge(ring, a[0], a[1], b[0], b[1]);
      // For courtyard hole rings (rIdx > 0), "out of the building solid" points INTO the hole.
      if (rIdx > 0) {
        normal = [-normal[0], -normal[1]];
      }
      best = {
        dist: Math.sqrt(closest.distSq),
        distSq: closest.distSq,
        projX: closest.projX,
        projZ: closest.projZ,
        normal,
        ringIdx: rIdx,
      };
    }
  }
  return best;
}

/**
 * Splits a barrier polyline by removing intervals `[startDist, endDist]` along its
 * cumulative arc length (used to carve clean gate/stile/access openings through walls/fences/hedges).
 */
export function splitPolylineExcludingIntervals(
  pts: readonly [number, number][],
  cutIntervals: ReadonlyArray<[number, number]>
): [number, number][][] {
  if (pts.length < 2 || cutIntervals.length === 0) return [pts.map((p) => [p[0], p[1]])];

  const cumLen: number[] = [0];
  for (let i = 1; i < pts.length; i++) {
    cumLen.push(cumLen[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
  }
  const totalLen = cumLen[cumLen.length - 1];
  if (totalLen < 0.05) return [];

  // Merge overlapping/adjacent cut intervals
  const sorted = cutIntervals
    .map(([a, b]) => [Math.max(0, Math.min(totalLen, a)), Math.max(0, Math.min(totalLen, b))] as [number, number])
    .filter(([a, b]) => b - a > 0.02)
    .sort((a, b) => a[0] - b[0]);

  if (sorted.length === 0) return [pts.map((p) => [p[0], p[1]])];

  const merged: [number, number][] = [sorted[0]];
  for (let i = 1; i < sorted.length; i++) {
    const prev = merged[merged.length - 1];
    if (sorted[i][0] <= prev[1] + 0.05) {
      prev[1] = Math.max(prev[1], sorted[i][1]);
    } else {
      merged.push(sorted[i]);
    }
  }

  // Complementary kept intervals
  const kept: [number, number][] = [];
  let cursor = 0;
  for (const [cStart, cEnd] of merged) {
    if (cStart - cursor > 0.12) {
      kept.push([cursor, cStart]);
    }
    cursor = Math.max(cursor, cEnd);
  }
  if (totalLen - cursor > 0.12) {
    kept.push([cursor, totalLen]);
  }

  const sampleAt = (dist: number): [number, number] => {
    if (dist <= 0) return [pts[0][0], pts[0][1]];
    if (dist >= totalLen) return [pts[pts.length - 1][0], pts[pts.length - 1][1]];
    for (let i = 1; i < cumLen.length; i++) {
      if (cumLen[i] >= dist) {
        const segLen = cumLen[i] - cumLen[i - 1];
        const frac = segLen > 1e-6 ? (dist - cumLen[i - 1]) / segLen : 0;
        return [
          pts[i - 1][0] + (pts[i][0] - pts[i - 1][0]) * frac,
          pts[i - 1][1] + (pts[i][1] - pts[i - 1][1]) * frac,
        ];
      }
    }
    return [pts[pts.length - 1][0], pts[pts.length - 1][1]];
  };

  const result: [number, number][][] = [];
  for (const [kStart, kEnd] of kept) {
    const seg: [number, number][] = [sampleAt(kStart)];
    for (let i = 1; i < cumLen.length - 1; i++) {
      if (cumLen[i] > kStart + 1e-4 && cumLen[i] < kEnd - 1e-4) {
        seg.push([pts[i][0], pts[i][1]]);
      }
    }
    seg.push(sampleAt(kEnd));
    if (seg.length >= 2) {
      result.push(seg);
    }
  }
  return result;
}

function arcLengthAtProjection(
  pts: readonly [number, number][],
  segIdx: number,
  t: number
): number {
  let acc = 0;
  for (let i = 0; i < segIdx; i++) {
    acc += Math.hypot(pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1]);
  }
  const segLen = Math.hypot(pts[segIdx + 1][0] - pts[segIdx][0], pts[segIdx + 1][1] - pts[segIdx][1]);
  return acc + segLen * t;
}

function indexPolylineInGrid<T>(
  grid: Map<string, T[]>,
  pts: readonly [number, number][],
  item: T
): void {
  if (pts.length === 0) return;
  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (const [x, z] of pts) {
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  const cMinX = Math.floor(minX / CELL_SIZE);
  const cMaxX = Math.floor(maxX / CELL_SIZE);
  const cMinZ = Math.floor(minZ / CELL_SIZE);
  const cMaxZ = Math.floor(maxZ / CELL_SIZE);
  // Avoid huge grid floods for gigantic polygons
  if ((cMaxX - cMinX + 1) * (cMaxZ - cMinZ + 1) > 400) return;
  for (let cx = cMinX; cx <= cMaxX; cx++) {
    for (let cz = cMinZ; cz <= cMaxZ; cz++) {
      const k = cellKey(cx, cz);
      let arr = grid.get(k);
      if (!arr) {
        arr = [];
        grid.set(k, arr);
      }
      arr.push(item);
    }
  }
}

function queryGrid<T>(grid: Map<string, T[]>, px: number, pz: number, radius: number): T[] {
  const cMinX = Math.floor((px - radius) / CELL_SIZE);
  const cMaxX = Math.floor((px + radius) / CELL_SIZE);
  const cMinZ = Math.floor((pz - radius) / CELL_SIZE);
  const cMaxZ = Math.floor((pz + radius) / CELL_SIZE);
  const out: T[] = [];
  const seen = new Set<T>();
  for (let cx = cMinX; cx <= cMaxX; cx++) {
    for (let cz = cMinZ; cz <= cMaxZ; cz++) {
      const arr = grid.get(cellKey(cx, cz));
      if (!arr) continue;
      for (const item of arr) {
        if (!seen.has(item)) {
          seen.add(item);
          out.push(item);
        }
      }
    }
  }
  return out;
}

/**
 * Resolves contextual placement, orientation, host elevation, shelter/stop deduplication,
 * building entrance wall attachment, and gate-in-barrier opening cutouts globally for all
 * physical point objects and linear/perimeter barriers.
 */
export function resolvePhysicalObjectContexts(input: {
  barriers: readonly BarrierFeature[];
  landmarks: readonly PointLandmarkFeature[];
  roads: readonly RoadFeature[];
  railways: readonly RailwayFeature[];
  buildings: readonly BuildingFeature[];
  landuse?: readonly LanduseFeature[];
}): PhysicalObjectResolutionResult {
  const contextsByLandmarkId = new Map<string, PointLandmarkResolvedContext>();
  const cutBarrierPolylinesById = new Map<string, [number, number][][]>();
  const diagnostics: PhysicalObjectResolutionDiagnostics = {
    totalLandmarksEvaluated: input.landmarks.length,
    physicalMeshesPlanned: 0,
    metadataOnlyCount: 0,
    excludedNonPhysicalCount: 0,
    suppressedUndergroundCount: 0,
    suppressedConcealedIndoorCount: 0,
    deduplicatedStopsCount: 0,
    attachedSheltersPlanned: 0,
    attachedSheltersDeduplicated: 0,
    sharedNodeAssociations: 0,
    spatialProximityAssociations: 0,
    barrierOpeningsCut: 0,
    entrancesAssociatedToBuildings: 0,
    entrancesAttachedTo3dbagWalls: 0,
    entrancesShiftedToPhysicalWall: 0,
    entrancesUnresolvedPhysicalWall: 0,
    entrancesAmbiguous: 0,
  };

  if (input.landmarks.length === 0) {
    return { contextsByLandmarkId, cutBarrierPolylinesById, diagnostics };
  }

  // 1. Build shared OSM node ID lookup maps & spatial grids
  const roadsByOsmNode = new Map<string, Array<{ road: RoadFeature; vertexIdx: number }>>();
  const roadGrid = new Map<string, RoadFeature[]>();
  for (const road of input.roads) {
    if (road.points.length < 2) continue;
    indexPolylineInGrid(roadGrid, road.points, road);
    const idSource = road.rawOsmNodeIds ?? road.nodeIds;
    if (idSource) {
      for (let i = 0; i < idSource.length; i++) {
        const entry = idSource[i];
        if (entry === undefined || entry === null) continue;
        const raw = String(entry);
        const stripped = raw.startsWith('osm:') ? raw.slice(4) : raw;
        if (/^\d+$/.test(stripped)) {
          let arr = roadsByOsmNode.get(stripped);
          if (!arr) {
            arr = [];
            roadsByOsmNode.set(stripped, arr);
          }
          arr.push({ road, vertexIdx: i });
        }
      }
    }
  }

  const railwaysByOsmNode = new Map<string, Array<{ rail: RailwayFeature; vertexIdx: number }>>();
  const railwayGrid = new Map<string, RailwayFeature[]>();
  for (const rail of input.railways) {
    if (rail.points.length < 2) continue;
    indexPolylineInGrid(railwayGrid, rail.points, rail);
    const idSource = rail.rawOsmNodeIds ?? rail.nodeIds;
    if (idSource) {
      for (let i = 0; i < idSource.length; i++) {
        const entry = idSource[i];
        if (entry === undefined || entry === null) continue;
        const raw = String(entry);
        const stripped = raw.startsWith('osm:') ? raw.slice(4) : raw;
        if (/^\d+$/.test(stripped)) {
          let arr = railwaysByOsmNode.get(stripped);
          if (!arr) {
            arr = [];
            railwaysByOsmNode.set(stripped, arr);
          }
          arr.push({ rail, vertexIdx: i });
        }
      }
    }
  }

  const cuttableBarriers: BarrierFeature[] = [];
  const barriersByOsmNode = new Map<string, Array<{ barrier: BarrierFeature; vertexIdx: number }>>();
  const barrierGrid = new Map<string, BarrierFeature[]>();
  for (const bar of input.barriers) {
    if (
      bar.geometryMode === 'polygonal_footprint' ||
      bar.barrierType === 'tree_row' ||
      bar.barrierType === 'ditch' ||
      bar.geometryMode === 'linear_bollard_row' ||
      bar.geometryMode === 'linear_gate' ||
      bar.points.length < 2
    ) {
      continue;
    }
    cuttableBarriers.push(bar);
    indexPolylineInGrid(barrierGrid, bar.points, bar);
    if (bar.rawOsmNodeIds) {
      for (let i = 0; i < bar.rawOsmNodeIds.length; i++) {
        const nid = bar.rawOsmNodeIds[i];
        if (nid) {
          let arr = barriersByOsmNode.get(nid);
          if (!arr) {
            arr = [];
            barriersByOsmNode.set(nid, arr);
          }
          arr.push({ barrier: bar, vertexIdx: i });
        }
      }
    }
  }

  const buildingsByOsmNode = new Map<string, Array<{ building: BuildingFeature; vertexIdx: number }>>();
  const buildingGrid = new Map<string, BuildingFeature[]>();
  const shelterBuildingGrid = new Map<string, BuildingFeature[]>();
  for (const bldg of input.buildings) {
    const physRings = bldg.physicalGeometry?.footprint ?? bldg.importedShell?.outline ?? bldg.footprint;
    const outer = physRings?.[0] ?? bldg.footprint?.[0];
    if (!outer || outer.length < 3) continue;
    // Index resolved physical outer ring + courtyard holes so spatial lookups reach shifted 3DBAG walls.
    for (const ring of physRings ?? []) {
      if (ring && ring.length >= 3) indexPolylineInGrid(buildingGrid, ring, bldg);
    }
    if (bldg.footprint?.[0] && bldg.footprint[0] !== outer && bldg.footprint[0].length >= 3) {
      indexPolylineInGrid(buildingGrid, bldg.footprint[0], bldg);
    }
    const isShelterLike =
      bldg.amenity === 'shelter' ||
      bldg.buildingType === 'roof' ||
      bldg.isRoofOnly ||
      bldg.osmTags?.amenity === 'shelter';
    if (isShelterLike) {
      indexPolylineInGrid(shelterBuildingGrid, outer, bldg);
    }
    if (bldg.outerRingOsmNodeIds) {
      for (let i = 0; i < bldg.outerRingOsmNodeIds.length; i++) {
        const nid = bldg.outerRingOsmNodeIds[i];
        if (nid) {
          let arr = buildingsByOsmNode.get(nid);
          if (!arr) {
            arr = [];
            buildingsByOsmNode.set(nid, arr);
          }
          arr.push({ building: bldg, vertexIdx: i });
        }
      }
    }
    if (bldg.importedShell?.replacedPartOsmNodeIds) {
      for (const nid of bldg.importedShell.replacedPartOsmNodeIds) {
        if (!nid) continue;
        let arr = buildingsByOsmNode.get(nid);
        if (!arr) {
          arr = [];
          buildingsByOsmNode.set(nid, arr);
        }
        if (!arr.some((e) => e.building === bldg)) {
          arr.push({ building: bldg, vertexIdx: -1 });
        }
      }
    }
  }

  // Platform landuse areas for elevation checks
  const platformGrid = new Map<string, { lu: LanduseFeature; topY: number }[]>();
  for (const lu of input.landuse ?? []) {
    if (lu.landuseType !== 'platform_area' && lu.subtype !== 'platform_area') continue;
    const outer = lu.polygon?.[0];
    if (!outer || outer.length < 3) continue;
    const mappedH = parseOsmLengthMeters(lu.osmTags?.height);
    const topY = ELEVATION_POLICY.PARKS + (mappedH ? Math.min(mappedH, 1.2) : 0);
    indexPolylineInGrid(platformGrid, outer, { lu, topY });
  }

  // Standalone shelters, benches, waste bins for bus-stop amenity deduplication
  const standaloneShelters: PointLandmarkFeature[] = [];
  const standaloneBenches: PointLandmarkFeature[] = [];
  const standaloneBins: PointLandmarkFeature[] = [];
  const transitStopNodes: PointLandmarkFeature[] = [];
  for (const lm of input.landmarks) {
    if (lm.representationMode === 'metadata_only' || lm.representationMode === 'excluded_non_physical') continue;
    if (lm.landmarkType === 'shelter') standaloneShelters.push(lm);
    else if (lm.landmarkType === 'bench') standaloneBenches.push(lm);
    else if (lm.landmarkType === 'waste_basket') standaloneBins.push(lm);
    else if (lm.landmarkType === 'bus_stop' || lm.landmarkType === 'tram_stop') transitStopNodes.push(lm);
  }

  // 2. Deduplicate overlapping bus_stop / public_transport=platform point nodes
  const deduplicatedStopIds = new Set<string>();
  const stopRichnessScore = (lm: PointLandmarkFeature): number => {
    let score = 0;
    if (lm.osmTags?.highway === 'bus_stop') score += 100;
    if (lm.osmTags?.shelter === 'yes') score += 20;
    if (lm.osmTags?.name) score += 10;
    if (lm.osmTags?.['ref:IFOPT']) score += 5;
    score += Object.keys(lm.osmTags ?? {}).length;
    return score;
  };

  for (let i = 0; i < transitStopNodes.length; i++) {
    const a = transitStopNodes[i];
    if (deduplicatedStopIds.has(a.id)) continue;
    for (let j = i + 1; j < transitStopNodes.length; j++) {
      const b = transitStopNodes[j];
      if (deduplicatedStopIds.has(b.id)) continue;
      if (a.landmarkType !== b.landmarkType) continue;
      const dist = Math.hypot(a.position[0] - b.position[0], a.position[1] - b.position[1]);
      if (dist > 4.0) continue;

      const sameIfopt =
        Boolean(a.osmTags?.['ref:IFOPT']) && a.osmTags?.['ref:IFOPT'] === b.osmTags?.['ref:IFOPT'];
      const sameCoLocated = dist <= 1.2;
      const sameNamedBay =
        dist <= 3.5 &&
        Boolean(a.name) &&
        a.name === b.name &&
        Boolean(a.osmTags?.local_ref) &&
        a.osmTags?.local_ref === b.osmTags?.local_ref;
      const isPtvDualNode =
        dist <= 3.5 &&
        Boolean(a.osmTags?.highway === 'bus_stop') !== Boolean(b.osmTags?.highway === 'bus_stop') &&
        (!a.osmTags?.local_ref || !b.osmTags?.local_ref || a.osmTags.local_ref === b.osmTags.local_ref) &&
        (!a.name || !b.name || a.name === b.name);

      if (sameIfopt || sameCoLocated || sameNamedBay || isPtvDualNode) {
        const scoreA = stopRichnessScore(a);
        const scoreB = stopRichnessScore(b);
        const dropB =
          scoreA > scoreB || (scoreA === scoreB && (a.sourceFeatureId ?? a.id) <= (b.sourceFeatureId ?? b.id));
        if (dropB) {
          deduplicatedStopIds.add(b.id);
        } else {
          deduplicatedStopIds.add(a.id);
          break;
        }
      }
    }
  }

  // Track barrier cut intervals by barrier.id
  const barrierCutsById = new Map<string, Array<[number, number]>>();
  const recordBarrierCut = (bar: BarrierFeature, centerArcLen: number, openingWidth: number) => {
    const halfSpan = Math.min(Math.max(openingWidth * 0.5, 0.45), 4.5);
    let arr = barrierCutsById.get(bar.id);
    if (!arr) {
      arr = [];
      barrierCutsById.set(bar.id, arr);
    }
    arr.push([centerArcLen - halfSpan, centerArcLen + halfSpan]);
    diagnostics.barrierOpeningsCut += 1;
  };

  // Helper to resolve base platform Y at (x, z)
  const resolvePlatformBaseY = (px: number, pz: number): number | null => {
    const cands = queryGrid(platformGrid, px, pz, 2.0);
    for (const c of cands) {
      const outer = c.lu.polygon?.[0];
      if (outer && pointInRing2D(px, pz, outer)) {
        return c.topY;
      }
    }
    return null;
  };

  // 3. Resolve context for every landmark
  for (const lm of input.landmarks) {
    const [px, pz] = lm.position;
    const defaultYaw = hashIdToAngle(lm.sourceFeatureId || lm.id);

    // Explicit metadata-only / excluded policies
    if (lm.representationMode === 'excluded_non_physical') {
      diagnostics.excludedNonPhysicalCount += 1;
      contextsByLandmarkId.set(lm.id, {
        baseY: ELEVATION_POLICY.PARKS,
        yaw: defaultYaw,
        suppressedReason: 'excluded_non_physical',
      });
      continue;
    }

    if (lm.representationMode === 'metadata_only' || lm.landmarkType === 'poi') {
      diagnostics.metadataOnlyCount += 1;
      contextsByLandmarkId.set(lm.id, {
        baseY: ELEVATION_POLICY.PARKS,
        yaw: defaultYaw,
        suppressedReason: 'metadata_only',
      });
      continue;
    }

    if (deduplicatedStopIds.has(lm.id)) {
      diagnostics.deduplicatedStopsCount += 1;
      contextsByLandmarkId.set(lm.id, {
        baseY: ELEVATION_POLICY.PARKS,
        yaw: defaultYaw,
        suppressedReason: 'deduplicated_stop',
      });
      continue;
    }

    // Visibility policy: suppress underground / concealed_indoor point objects
    const vis = resolveSurfaceVisibility(lm);
    const indoorTag = String(lm.osmTags?.indoor ?? '').trim().toLowerCase();
    const locTag = String(lm.osmTags?.location ?? '').trim().toLowerCase();
    const isExplicitIndoorNonEntrance =
      lm.landmarkType !== 'entrance' &&
      lm.landmarkType !== 'door' &&
      (indoorTag === 'yes' || indoorTag === 'room' || indoorTag === 'corridor' || locTag === 'indoor');
    if (vis === 'concealed_indoor' || isExplicitIndoorNonEntrance) {
      diagnostics.suppressedConcealedIndoorCount += 1;
      contextsByLandmarkId.set(lm.id, {
        baseY: ELEVATION_POLICY.PARKS,
        yaw: defaultYaw,
        suppressedReason: 'concealed_indoor',
      });
      continue;
    }

    const isExplicitUnderground =
      Boolean(lm.placementClassification?.isSubterraneanTunnel) ||
      String(lm.osmTags?.location ?? '').trim().toLowerCase() === 'underground' ||
      (lm.isTunnel && !lm.isBridge);
    if (isExplicitUnderground) {
      diagnostics.suppressedUndergroundCount += 1;
      contextsByLandmarkId.set(lm.id, {
        baseY: ELEVATION_POLICY.PARKS,
        yaw: defaultYaw,
        suppressedReason: 'underground',
      });
      continue;
    }

    // Re-evaluate semantic flags from tags for crossing/transit/signal/door metadata
    const ptSpec = lm.osmTags ? classifyPhysicalPointObject(lm.osmTags) : null;

    // -----------------------------------------------------------------------
    // A. Building Entrances & Exterior Doors
    // -----------------------------------------------------------------------
    if (lm.landmarkType === 'entrance' || lm.landmarkType === 'door') {
      let matchedBldg: BuildingFeature | null = null;
      let matchedNormal: [number, number] | null = null;
      let associationMethod: 'shared_osm_node' | 'spatial_proximity' | 'none' = 'none';
      let wasAmbiguous = false;

      // A1. Shared OSM node ID lookup (preserves OSM semantic identity including absorbed parts)
      if (lm.rawOsmNodeId) {
        const hits = buildingsByOsmNode.get(lm.rawOsmNodeId);
        if (hits && hits.length > 0) {
          const hit = hits[0];
          matchedBldg = hit.building;
          const outer = hit.building.footprint[0];
          if (hit.vertexIdx >= 0 && outer && outer.length >= 3) {
            const vIdx = Math.min(hit.vertexIdx, outer.length - 1);
            const nextIdx = (vIdx + 1) % outer.length;
            const prevIdx = (vIdx - 1 + outer.length) % outer.length;
            const nNext = resolveOutwardNormalForEdge(
              outer,
              outer[vIdx][0],
              outer[vIdx][1],
              outer[nextIdx][0],
              outer[nextIdx][1]
            );
            const nPrev = resolveOutwardNormalForEdge(
              outer,
              outer[prevIdx][0],
              outer[prevIdx][1],
              outer[vIdx][0],
              outer[vIdx][1]
            );
            const avgX = nNext[0] + nPrev[0];
            const avgZ = nNext[1] + nPrev[1];
            const avgLen = Math.hypot(avgX, avgZ);
            matchedNormal = avgLen > 0.2 ? [avgX / avgLen, avgZ / avgLen] : nNext;
          } else {
            const fallbackProj = projectPointOntoBuildingWall(px, pz, hit.building.footprint);
            matchedNormal = fallbackProj?.normal ?? null;
          }
          associationMethod = 'shared_osm_node';
          diagnostics.sharedNodeAssociations += 1;
        }
      }

      // A2. Tight unambiguous spatial-edge fallback (<= 0.65m against resolved physical walls or OSM walls)
      if (!matchedBldg) {
        const nearBldgs = queryGrid(buildingGrid, px, pz, 2.0);
        let bestDistSq = 0.65 * 0.65;
        let secondDistSq = Infinity;
        let bestCand: { bldg: BuildingFeature; normal: [number, number] } | null = null;

        for (const bldg of nearBldgs) {
          const physRings =
            bldg.physicalGeometry?.footprint ?? bldg.importedShell?.outline ?? bldg.footprint;
          const physProj = physRings ? projectPointOntoBuildingWall(px, pz, physRings) : null;
          const osmProj =
            physRings !== bldg.footprint
              ? projectPointOntoBuildingWall(px, pz, bldg.footprint)
              : null;
          const closest =
            physProj && osmProj
              ? physProj.distSq <= osmProj.distSq
                ? physProj
                : osmProj
              : (physProj ?? osmProj);
          if (!closest) continue;
          if (closest.distSq < bestDistSq) {
            secondDistSq = bestDistSq;
            bestDistSq = closest.distSq;
            bestCand = { bldg, normal: closest.normal };
          } else if (closest.distSq < secondDistSq) {
            secondDistSq = closest.distSq;
          }
        }

        if (bestCand) {
          if (Math.sqrt(secondDistSq) - Math.sqrt(bestDistSq) > 0.12 || secondDistSq === Infinity) {
            matchedBldg = bestCand.bldg;
            matchedNormal = bestCand.normal;
            associationMethod = 'spatial_proximity';
            diagnostics.spatialProximityAssociations += 1;
          } else {
            wasAmbiguous = true;
            diagnostics.entrancesAmbiguous = (diagnostics.entrancesAmbiguous ?? 0) + 1;
          }
        }
      }

      // Also check if this entrance node sits on a barrier (barrier=entrance or entrance on wall/fence)
      if (!matchedBldg && !wasAmbiguous && lm.rawOsmNodeId) {
        const barHits = barriersByOsmNode.get(lm.rawOsmNodeId);
        if (barHits && barHits.length > 0) {
          const bh = barHits[0];
          const tan = tangentAtVertex(bh.barrier.points, bh.vertexIdx);
          const openingW = lm.width ?? 1.6;
          recordBarrierCut(bh.barrier, arcLengthAtProjection(bh.barrier.points, Math.min(bh.vertexIdx, bh.barrier.points.length - 2), 0), openingW);
          const yaw = tan ? Math.atan2(tan[0], tan[1]) : defaultYaw;
          diagnostics.sharedNodeAssociations += 1;
          diagnostics.physicalMeshesPlanned += 1;
          contextsByLandmarkId.set(lm.id, {
            baseY: ELEVATION_POLICY.PARKS,
            yaw,
            hostKind: 'barrier',
            hostId: bh.barrier.id,
            associationMethod: 'shared_osm_node',
            resolvedSpanWidth: openingW,
            isExplicitDoor: ptSpec?.isExplicitDoor,
          });
          continue;
        }
      }

      let baseY = ELEVATION_POLICY.PARKS;
      let yaw = defaultYaw;
      let offsetX = 0;
      let offsetZ = 0;
      let attachmentStatus: PointLandmarkResolvedContext['attachmentStatus'] = wasAmbiguous
        ? 'ambiguous_host'
        : 'unassociated';
      let attachmentShiftM: number | undefined;
      let attachedProvider: '3dbag' | 'osm' | undefined;

      if (matchedBldg) {
        diagnostics.entrancesAssociatedToBuildings += 1;
        const physProvider: '3dbag' | 'osm' =
          matchedBldg.physicalGeometry?.provider ?? (matchedBldg.importedShell ? '3dbag' : 'osm');
        attachedProvider = physProvider;

        const resolvedMinH = matchedBldg.physicalGeometry?.minHeight ?? matchedBldg.minHeight;
        const resolvedHeight =
          matchedBldg.physicalGeometry?.height ??
          matchedBldg.importedShell?.height ??
          matchedBldg.height;
        const hostMinY = resolvedMinH > 0 ? resolvedMinH : ELEVATION_POLICY.PARKS;
        const mappedMinH = parseOsmLengthMeters(lm.osmTags?.min_height);
        const rawLevel = lm.osmTags?.level !== undefined ? Number(String(lm.osmTags.level).split(';')[0]) : NaN;
        if (mappedMinH !== null) {
          baseY = Math.max(hostMinY, mappedMinH);
        } else if (Number.isFinite(rawLevel) && rawLevel > 0) {
          const levelY = rawLevel * 3.0;
          baseY = Math.min(Math.max(hostMinY, levelY), Math.max(hostMinY, resolvedHeight - 1.8));
        } else {
          baseY = hostMinY;
        }

        if (physProvider === '3dbag') {
          const physRings =
            matchedBldg.physicalGeometry?.footprint ??
            matchedBldg.importedShell?.outline ??
            matchedBldg.footprint;
          const proj = projectPointOntoBuildingWall(px, pz, physRings);
          if (proj && proj.dist <= MAX_ENTRANCE_PHYSICAL_SNAP_M) {
            yaw = Math.atan2(proj.normal[0], proj.normal[1]);
            offsetX = proj.projX - px + proj.normal[0] * 0.06;
            offsetZ = proj.projZ - pz + proj.normal[1] * 0.06;
            attachmentStatus = 'attached_physical_wall';
            attachmentShiftM = Number(proj.dist.toFixed(3));
            diagnostics.entrancesAttachedTo3dbagWalls =
              (diagnostics.entrancesAttachedTo3dbagWalls ?? 0) + 1;
            if (proj.dist > 0.05) {
              diagnostics.entrancesShiftedToPhysicalWall =
                (diagnostics.entrancesShiftedToPhysicalWall ?? 0) + 1;
            }
          } else {
            // Resolved physical wall is too far away (>4.0 m); record honestly instead of teleporting.
            if (matchedNormal) {
              yaw = Math.atan2(matchedNormal[0], matchedNormal[1]);
              offsetX = matchedNormal[0] * 0.06;
              offsetZ = matchedNormal[1] * 0.06;
            }
            attachmentStatus = 'unresolved_distance';
            attachmentShiftM = proj ? Number(proj.dist.toFixed(3)) : undefined;
            diagnostics.entrancesUnresolvedPhysicalWall =
              (diagnostics.entrancesUnresolvedPhysicalWall ?? 0) + 1;
          }
        } else if (matchedNormal) {
          // Procedural OSM host: preserve exact existing OSM wall attachment behavior.
          yaw = Math.atan2(matchedNormal[0], matchedNormal[1]);
          offsetX = matchedNormal[0] * 0.06;
          offsetZ = matchedNormal[1] * 0.06;
          attachmentStatus = 'attached_osm_wall';
          attachmentShiftM = 0;
        }
      }

      diagnostics.physicalMeshesPlanned += 1;
      contextsByLandmarkId.set(lm.id, {
        baseY,
        yaw,
        offsetX,
        offsetZ,
        hostKind: matchedBldg ? 'building' : 'ground',
        hostId: matchedBldg?.id,
        associationMethod,
        resolvedSpanWidth: lm.width ?? 1.15,
        isExplicitDoor: ptSpec?.isExplicitDoor,
        attachmentStatus,
        ...(attachmentShiftM !== undefined ? { attachmentShiftM } : {}),
        ...(attachedProvider ? { attachedProvider } : {}),
      });
      continue;
    }

    // -----------------------------------------------------------------------
    // B. Point Barriers & Physical Access Control
    // -----------------------------------------------------------------------
    if (lm.physicalDomain === 'access_control') {
      const canCutBarrier = BARRIER_OPENING_POINT_TYPES.has(lm.landmarkType);
      let matchedBarrier: { bar: BarrierFeature; tan: [number, number]; arcLen: number } | null = null;
      let matchedRoad: { road: RoadFeature; tan: [number, number] } | null = null;
      let associationMethod: 'shared_osm_node' | 'spatial_proximity' | 'none' = 'none';

      // B1. Shared OSM node on barrier
      if (lm.rawOsmNodeId) {
        const barHits = barriersByOsmNode.get(lm.rawOsmNodeId);
        if (barHits && barHits.length > 0) {
          const bh = barHits[0];
          const tan = tangentAtVertex(bh.barrier.points, bh.vertexIdx) ?? [1, 0];
          const segIdx = Math.min(bh.vertexIdx, bh.barrier.points.length - 2);
          const tVal = bh.vertexIdx >= bh.barrier.points.length - 1 ? 1 : 0;
          matchedBarrier = {
            bar: bh.barrier,
            tan,
            arcLen: arcLengthAtProjection(bh.barrier.points, segIdx, tVal),
          };
          associationMethod = 'shared_osm_node';
          diagnostics.sharedNodeAssociations += 1;
        }
        const roadHits = roadsByOsmNode.get(lm.rawOsmNodeId);
        if (roadHits && roadHits.length > 0) {
          const rh = roadHits[0];
          const tan = tangentAtVertex(rh.road.points, rh.vertexIdx) ?? [1, 0];
          matchedRoad = { road: rh.road, tan };
          if (associationMethod === 'none') {
            associationMethod = 'shared_osm_node';
            diagnostics.sharedNodeAssociations += 1;
          }
        }
      }

      // B2. Tight spatial-proximity fallback for barrier & road
      if (!matchedBarrier && canCutBarrier) {
        const nearBars = queryGrid(barrierGrid, px, pz, 1.0);
        let bestDistSq = 0.30 * 0.30;
        for (const bar of nearBars) {
          const cl = closestPointOnPolyline(px, pz, bar.points);
          if (cl && cl.distSq < bestDistSq) {
            bestDistSq = cl.distSq;
            matchedBarrier = {
              bar,
              tan: [cl.tx, cl.tz],
              arcLen: arcLengthAtProjection(bar.points, cl.segIdx, cl.t),
            };
          }
        }
        if (matchedBarrier && associationMethod === 'none') {
          associationMethod = 'spatial_proximity';
          diagnostics.spatialProximityAssociations += 1;
        }
      }

      if (!matchedRoad) {
        const nearRoads = queryGrid(roadGrid, px, pz, 2.0);
        let bestDistSq = 1.6 * 1.6;
        for (const road of nearRoads) {
          const cl = closestPointOnPolyline(px, pz, road.points);
          if (cl && cl.distSq < bestDistSq) {
            bestDistSq = cl.distSq;
            matchedRoad = { road, tan: [cl.tx, cl.tz] };
          }
        }
        if (matchedRoad && associationMethod === 'none') {
          associationMethod = 'spatial_proximity';
          diagnostics.spatialProximityAssociations += 1;
        }
      }

      // Compute span width (mapped width takes precedence; else road width or subtype default)
      const resolvedSpanWidth =
        lm.widthSource === 'mapped' && lm.width
          ? lm.width
          : matchedRoad && canCutBarrier
            ? Math.min(Math.max(matchedRoad.road.width * 0.9, 1.2), 6.0)
            : lm.width ?? 2.2;

      // Cut physical opening in intersected barrier so gates never intersect uninterrupted solid walls
      if (canCutBarrier && matchedBarrier) {
        recordBarrierCut(matchedBarrier.bar, matchedBarrier.arcLen, resolvedSpanWidth);
      }

      // Orientation: local mesh width spans along local X axis -> yaw aligns X along barrier tangent
      // (or perpendicular to road tangent, so local Z faces along the road!).
      let yaw = defaultYaw;
      if (matchedBarrier) {
        // Local X axis is (cos(yaw), -sin(yaw)) in Three.js rotateY(yaw); align X with barrier tangent (tx, tz)
        yaw = Math.atan2(-matchedBarrier.tan[1], matchedBarrier.tan[0]);
      } else if (matchedRoad) {
        // Align local Z with road tangent so gate spans perpendicular across the road
        yaw = Math.atan2(matchedRoad.tan[0], matchedRoad.tan[1]);
      }

      const baseY = matchedRoad
        ? computeRoadDeckY(matchedRoad.road)
        : resolvePlatformBaseY(px, pz) ?? ELEVATION_POLICY.PARKS;

      diagnostics.physicalMeshesPlanned += 1;
      contextsByLandmarkId.set(lm.id, {
        baseY,
        yaw,
        hostKind: matchedBarrier ? 'barrier' : matchedRoad ? 'road' : 'ground',
        hostId: matchedBarrier?.bar.id ?? matchedRoad?.road.id,
        associationMethod,
        resolvedSpanWidth,
      });
      continue;
    }

    // -----------------------------------------------------------------------
    // C. Public Transport Stops (`bus_stop`, `tram_stop`, `subway_entrance`)
    // -----------------------------------------------------------------------
    if (lm.physicalDomain === 'public_transport') {
      const nearRoads = queryGrid(roadGrid, px, pz, 14.0);
      let bestDistSq = 14.0 * 14.0;
      let bestRoad: { road: RoadFeature; projX: number; projZ: number } | null = null;
      for (const road of nearRoads) {
        const cl = closestPointOnPolyline(px, pz, road.points);
        if (cl && cl.distSq < bestDistSq) {
          bestDistSq = cl.distSq;
          bestRoad = { road, projX: cl.projX, projZ: cl.projZ };
        }
      }

      let yaw = defaultYaw;
      if (bestRoad) {
        const dx = bestRoad.projX - px;
        const dz = bestRoad.projZ - pz;
        if (Math.hypot(dx, dz) > 0.2) {
          yaw = Math.atan2(dx, dz);
        }
        diagnostics.spatialProximityAssociations += 1;
      }

      // Check shelter/bench/bin deduplication when bus stop explicitly requests them
      let emitAttachedShelter = false;
      if (ptSpec?.requestsShelter) {
        let hasOverlappingShelter = false;
        const nearShelterBldgs = queryGrid(shelterBuildingGrid, px, pz, 7.0);
        for (const sb of nearShelterBldgs) {
          const outer = sb.footprint[0];
          if (!outer || outer.length < 3) continue;
          const cl = closestPointOnPolyline(px, pz, outer);
          if (pointInRing2D(px, pz, outer) || (cl && cl.distSq <= 6.5 * 6.5)) {
            hasOverlappingShelter = true;
            break;
          }
        }
        if (!hasOverlappingShelter) {
          for (const sh of standaloneShelters) {
            if (Math.hypot(sh.position[0] - px, sh.position[1] - pz) <= 6.5) {
              hasOverlappingShelter = true;
              break;
            }
          }
        }
        if (hasOverlappingShelter) {
          diagnostics.attachedSheltersDeduplicated += 1;
        } else {
          emitAttachedShelter = true;
          diagnostics.attachedSheltersPlanned += 1;
        }
      }

      let emitAttachedBench = false;
      if (ptSpec?.requestsBench && !emitAttachedShelter) {
        const hasBench = standaloneBenches.some(
          (b) => Math.hypot(b.position[0] - px, b.position[1] - pz) <= 4.5
        );
        emitAttachedBench = !hasBench;
      }

      let emitAttachedBin = false;
      if (ptSpec?.requestsBin) {
        const hasBin = standaloneBins.some(
          (b) => Math.hypot(b.position[0] - px, b.position[1] - pz) <= 4.5
        );
        emitAttachedBin = !hasBin;
      }

      const platformY = resolvePlatformBaseY(px, pz);
      const baseY =
        platformY ??
        (lm.isBridge ? ELEVATION_POLICY.BRIDGE_BASE_CLEARANCE * Math.max(1, lm.layer || 1) : ELEVATION_POLICY.PARKS);

      diagnostics.physicalMeshesPlanned += 1;
      contextsByLandmarkId.set(lm.id, {
        baseY,
        yaw,
        hostKind: platformY !== null ? 'platform' : bestRoad ? 'road' : 'ground',
        hostId: bestRoad?.road.id,
        associationMethod: bestRoad ? 'spatial_proximity' : 'none',
        emitAttachedShelter,
        emitAttachedBench,
        emitAttachedBin,
      });
      continue;
    }

    // -----------------------------------------------------------------------
    // D. Traffic-Control Infrastructure, Crossings & Railway Signals
    // -----------------------------------------------------------------------
    if (lm.physicalDomain === 'traffic_control') {
      // D1. Railway signals, level crossings, buffer stops
      if (
        lm.landmarkType === 'railway_signal' ||
        lm.landmarkType === 'railway_level_crossing' ||
        lm.landmarkType === 'buffer_stop'
      ) {
        let matchedRail: { rail: RailwayFeature; tan: [number, number] } | null = null;
        let matchedRoad: { road: RoadFeature; tan: [number, number] } | null = null;
        let associationMethod: 'shared_osm_node' | 'spatial_proximity' | 'none' = 'none';

        if (lm.rawOsmNodeId) {
          const rHits = railwaysByOsmNode.get(lm.rawOsmNodeId);
          if (rHits && rHits.length > 0) {
            const rh = rHits[0];
            matchedRail = {
              rail: rh.rail,
              tan: tangentAtVertex(rh.rail.points, rh.vertexIdx) ?? [1, 0],
            };
            associationMethod = 'shared_osm_node';
            diagnostics.sharedNodeAssociations += 1;
          }
          const rdHits = roadsByOsmNode.get(lm.rawOsmNodeId);
          if (rdHits && rdHits.length > 0) {
            const rdh = rdHits[0];
            matchedRoad = {
              road: rdh.road,
              tan: tangentAtVertex(rdh.road.points, rdh.vertexIdx) ?? [0, 1],
            };
          }
        }

        if (!matchedRail) {
          const nearRails = queryGrid(railwayGrid, px, pz, 4.0);
          let bestDistSq = 3.5 * 3.5;
          for (const rail of nearRails) {
            const cl = closestPointOnPolyline(px, pz, rail.points);
            if (cl && cl.distSq < bestDistSq) {
              bestDistSq = cl.distSq;
              matchedRail = { rail, tan: [cl.tx, cl.tz] };
            }
          }
          if (matchedRail && associationMethod === 'none') {
            associationMethod = 'spatial_proximity';
            diagnostics.spatialProximityAssociations += 1;
          }
        }

        const tan = matchedRail?.tan ?? [1, 0];
        const yaw = Math.atan2(tan[0], tan[1]);
        const baseY = matchedRail ? computeRailwayDeckY(matchedRail.rail) : ELEVATION_POLICY.RAILWAY_BALLAST;
        let offsetX = 0;
        let offsetZ = 0;

        if (lm.landmarkType === 'railway_signal' && matchedRail) {
          // Offset cleanly trackside (never between rails!) respecting railway:signal:position
          const sideSign = ptSpec?.signalSide === 'left' ? -1 : 1;
          const lateral = (matchedRail.rail.width * 0.5 || 1.6) + 0.85;
          // Right normal of (tx, tz) in XZ plane
          const rx = -tan[1] * sideSign;
          const rz = tan[0] * sideSign;
          offsetX = rx * lateral;
          offsetZ = rz * lateral;
        }

        const spanWidth =
          lm.landmarkType === 'railway_level_crossing'
            ? matchedRoad
              ? Math.min(Math.max(matchedRoad.road.width, 2.8), 10.0)
              : lm.width ?? 4.4
            : lm.width ?? 1.8;

        diagnostics.physicalMeshesPlanned += 1;
        contextsByLandmarkId.set(lm.id, {
          baseY,
          yaw:
            lm.landmarkType === 'railway_level_crossing' && matchedRoad
              ? Math.atan2(matchedRoad.tan[0], matchedRoad.tan[1])
              : yaw,
          offsetX,
          offsetZ,
          hostKind: matchedRail ? 'railway' : 'ground',
          hostId: matchedRail?.rail.id,
          associationMethod,
          resolvedSpanWidth: spanWidth,
          isDwarfSignal: ptSpec?.isDwarfSignal,
          hasLevelCrossingBarrier: ptSpec?.hasLevelCrossingBarrier,
        });
        continue;
      }

      // D2. Road-side & road-surface traffic control (traffic_signals, crossing_markings, traffic_sign, traffic_calming)
      let matchedRoad: { road: RoadFeature; tan: [number, number]; onCenterline: boolean } | null = null;
      let associationMethod: 'shared_osm_node' | 'spatial_proximity' | 'none' = 'none';

      if (lm.rawOsmNodeId) {
        const rdHits = roadsByOsmNode.get(lm.rawOsmNodeId);
        if (rdHits && rdHits.length > 0) {
          // Prefer vehicular road over tiny footway if a crossing node joins both
          const sortedHits = [...rdHits].sort((a, b) => b.road.width - a.road.width);
          const rh = sortedHits[0];
          matchedRoad = {
            road: rh.road,
            tan: tangentAtVertex(rh.road.points, rh.vertexIdx) ?? [1, 0],
            onCenterline: true,
          };
          associationMethod = 'shared_osm_node';
          diagnostics.sharedNodeAssociations += 1;
        }
      }

      if (!matchedRoad) {
        const nearRoads = queryGrid(roadGrid, px, pz, 5.0);
        let bestDistSq = 4.0 * 4.0;
        for (const road of nearRoads) {
          const cl = closestPointOnPolyline(px, pz, road.points);
          if (cl && cl.distSq < bestDistSq) {
            bestDistSq = cl.distSq;
            matchedRoad = {
              road,
              tan: [cl.tx, cl.tz],
              onCenterline: cl.distSq <= 1.0 * 1.0,
            };
          }
        }
        if (matchedRoad && associationMethod === 'none') {
          associationMethod = 'spatial_proximity';
          diagnostics.spatialProximityAssociations += 1;
        }
      }

      const tan = matchedRoad?.tan ?? [Math.sin(defaultYaw), Math.cos(defaultYaw)];
      const yaw = Math.atan2(tan[0], tan[1]);
      const roadDeckY = matchedRoad ? computeRoadDeckY(matchedRoad.road) : ELEVATION_POLICY.ROAD_SURFACE;
      const roadW = matchedRoad ? matchedRoad.road.width : 5.0;

      let offsetX = 0;
      let offsetZ = 0;
      // Offset vertical poles (traffic_signals, traffic_sign) to the curb when mapped on road centerline
      if (
        (lm.landmarkType === 'traffic_signals' || lm.landmarkType === 'traffic_sign') &&
        matchedRoad &&
        matchedRoad.onCenterline
      ) {
        const lateral = roadW * 0.5 + 0.55;
        offsetX = -tan[1] * lateral;
        offsetZ = tan[0] * lateral;
      }

      const resolvedSpanWidth =
        lm.landmarkType === 'crossing_markings' || lm.landmarkType === 'traffic_calming'
          ? Math.min(Math.max(roadW * 0.92, 2.0), 12.0)
          : lm.width;

      diagnostics.physicalMeshesPlanned += 1;
      contextsByLandmarkId.set(lm.id, {
        baseY:
          lm.landmarkType === 'crossing_markings'
            ? roadDeckY + 0.035
            : lm.landmarkType === 'traffic_calming'
              ? roadDeckY + 0.015
              : matchedRoad?.road.isBridge
                ? roadDeckY
                : ELEVATION_POLICY.PARKS,
        yaw,
        offsetX,
        offsetZ,
        hostKind: matchedRoad ? 'road' : 'ground',
        hostId: matchedRoad?.road.id,
        associationMethod,
        resolvedSpanWidth,
        hasCrossingMarkings: ptSpec?.hasCrossingMarkings,
        crossingMarkingStyle: ptSpec?.crossingMarkingStyle,
        hasCrossingSignals: ptSpec?.hasCrossingSignals,
      });
      continue;
    }

    // -----------------------------------------------------------------------
    // E. Street Furniture, Structural Landmarks & Trees
    // -----------------------------------------------------------------------
    let yaw = defaultYaw;
    let hostKind: PointLandmarkResolvedContext['hostKind'] = 'ground';
    let hostId: string | undefined;
    let associationMethod: 'shared_osm_node' | 'spatial_proximity' | 'none' = 'none';

    if (
      lm.landmarkType === 'bench' ||
      lm.landmarkType === 'shelter' ||
      lm.landmarkType === 'street_lamp' ||
      lm.landmarkType === 'information'
    ) {
      const nearRoads = queryGrid(roadGrid, px, pz, 8.0);
      let bestDistSq = 8.0 * 8.0;
      let bestProj: { road: RoadFeature; projX: number; projZ: number } | null = null;
      for (const road of nearRoads) {
        const cl = closestPointOnPolyline(px, pz, road.points);
        if (cl && cl.distSq < bestDistSq) {
          bestDistSq = cl.distSq;
          bestProj = { road, projX: cl.projX, projZ: cl.projZ };
        }
      }
      if (bestProj) {
        const dx = bestProj.projX - px;
        const dz = bestProj.projZ - pz;
        if (Math.hypot(dx, dz) > 0.25) {
          yaw = Math.atan2(dx, dz);
          hostKind = 'road';
          hostId = bestProj.road.id;
          associationMethod = 'spatial_proximity';
          diagnostics.spatialProximityAssociations += 1;
        }
      }
    }

    const platformY = resolvePlatformBaseY(px, pz);
    const baseY =
      platformY ??
      (lm.isBridge ? ELEVATION_POLICY.BRIDGE_BASE_CLEARANCE * Math.max(1, lm.layer || 1) : ELEVATION_POLICY.PARKS);
    if (platformY !== null && hostKind === 'ground') {
      hostKind = 'platform';
    }

    diagnostics.physicalMeshesPlanned += 1;
    contextsByLandmarkId.set(lm.id, {
      baseY,
      yaw,
      hostKind,
      hostId,
      associationMethod,
    });
  }

  // 4. Materialize split polylines for all barriers that had openings carved
  for (const bar of cuttableBarriers) {
    const cuts = barrierCutsById.get(bar.id);
    if (!cuts || cuts.length === 0) continue;
    const split = splitPolylineExcludingIntervals(bar.points, cuts);
    cutBarrierPolylinesById.set(bar.id, split);
  }

  return {
    contextsByLandmarkId,
    cutBarrierPolylinesById,
    diagnostics,
  };
}
