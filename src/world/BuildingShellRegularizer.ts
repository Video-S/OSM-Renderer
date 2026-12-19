import type { BuildingShell } from './BuildingShell';

export interface RegularizationOptions {
  /** Max roof slope (degrees from horizontal) treated as a flat roof section. Default: 2.0. */
  flatMaxSlopeDeg?: number;
  /** Max vertical elevation spread (meters) within a flat roof component to level. Default: 0.15. */
  flatMaxSpreadM?: number;
  /** Max normal angle difference (degrees) between adjacent triangles in a planar pitched cluster. Default: 2.5. */
  planarMaxAngleDeg?: number;
  /** Max orthogonal vertex-to-plane distance (meters) allowed for planar pitched projection. Default: 0.08. */
  planarMaxDistM?: number;
  /** Hard safety cap on any single vertex displacement (meters). Default: 0.15. */
  maxDisplacementM?: number;
}

export interface RegularizationDiagnostics {
  applied: boolean;
  fellBack: boolean;
  fallbackReason?: string;
  flatComponentsLeveled: number;
  planarClustersSmoothed: number;
  verticesAdjusted: number;
  maxDisplacementM: number;
  roofTriangles: number;
  wallTriangles: number;
  groundTriangles: number;
}

export interface RegularizationResult {
  shell: BuildingShell;
  diagnostics: RegularizationDiagnostics;
}

type Vec3 = [number, number, number];

interface IndexedTri {
  a: number;
  b: number;
  c: number;
  nx: number;
  ny: number;
  nz: number;
  area: number;
}

const QUANT_SCALE = 1e4; // 0.1 mm weld tolerance (CityJSON prepared vertices are rounded to 1e-5 m)
const MIN_TRI_DOUBLE_AREA = 1e-8;
const MIN_PLANAR_NY = 0.25;

function weldKey(x: number, y: number, z: number): string {
  return `${Math.round(x * QUANT_SCALE)},${Math.round(y * QUANT_SCALE)},${Math.round(z * QUANT_SCALE)}`;
}

function edgeKey(u: number, v: number): string {
  return u < v ? `${u}:${v}` : `${v}:${u}`;
}

function triNormalAndArea(ax: number, ay: number, az: number, bx: number, by: number, bz: number, cx: number, cy: number, cz: number) {
  const ux = bx - ax;
  const uy = by - ay;
  const uz = bz - az;
  const vx = cx - ax;
  const vy = cy - ay;
  const vz = cz - az;
  const nx = uy * vz - uz * vy;
  const ny = uz * vx - ux * vz;
  const nz = ux * vy - uy * vx;
  const len = Math.hypot(nx, ny, nz);
  if (!(len > MIN_TRI_DOUBLE_AREA)) {
    return { nx: 0, ny: 0, nz: 0, len: 0, area: 0 };
  }
  return { nx: nx / len, ny: ny / len, nz: nz / len, len, area: len * 0.5 };
}

/**
 * Conservatively regularizes an imported 3DBAG BuildingShell in-place on a welded
 * vertex graph so roof/wall/ground boundaries remain strictly watertight:
 *  1. Levels genuinely near-horizontal flat roof components (slope <= 2 deg, spread <= 0.15 m).
 *  2. Smooths minor LiDAR jitter on strictly planar pitched roof clusters (adjacent angle <= 2.5 deg,
 *     max plane residual <= 0.08 m) by vertically projecting vertices that belong exclusively to one
 *     planar cluster—preserving XZ footprint, wall plumbness, ridges, valleys, domes and curved roofs.
 *  3. Verifies every output triangle's finiteness, non-degeneracy, winding orientation and bounded
 *     displacement; automatically falls back to the unmodified original shell if any invariant fails.
 */
export function regularizeBuildingShell(
  shell: BuildingShell,
  options?: RegularizationOptions,
): RegularizationResult {
  const flatMaxSlopeDeg = options?.flatMaxSlopeDeg ?? 2.0;
  const flatMaxSpreadM = options?.flatMaxSpreadM ?? 0.15;
  const planarMaxAngleDeg = options?.planarMaxAngleDeg ?? 2.5;
  const planarMaxDistM = options?.planarMaxDistM ?? 0.08;
  const maxDisplacementM = options?.maxDisplacementM ?? 0.15;

  const flatCosMin = Math.cos((flatMaxSlopeDeg * Math.PI) / 180);
  const planarCosMin = Math.cos((planarMaxAngleDeg * Math.PI) / 180);

  const roofTriCount = Math.floor(shell.roof.length / 9);
  const wallTriCount = Math.floor(shell.wall.length / 9);
  const groundTriCount = Math.floor(shell.ground.length / 9);

  const makeFallback = (reason?: string, fellBack = false): RegularizationResult => ({
    shell,
    diagnostics: {
      applied: false,
      fellBack,
      fallbackReason: reason,
      flatComponentsLeveled: 0,
      planarClustersSmoothed: 0,
      verticesAdjusted: 0,
      maxDisplacementM: 0,
      roofTriangles: roofTriCount,
      wallTriangles: wallTriCount,
      groundTriangles: groundTriCount,
    },
  });

  if (
    shell.roof.length % 9 !== 0 ||
    shell.wall.length % 9 !== 0 ||
    shell.ground.length % 9 !== 0 ||
    roofTriCount === 0
  ) {
    return makeFallback('invalid-input-arrays', true);
  }

  // 1. Build welded double-precision vertex pool shared across roof, wall, and ground.
  const vertices: Vec3[] = [];
  const origY: number[] = [];
  const vertexByKey = new Map<string, number>();

  const intern = (x: number, y: number, z: number): number => {
    const k = weldKey(x, y, z);
    const existing = vertexByKey.get(k);
    if (existing !== undefined) return existing;
    const idx = vertices.length;
    vertices.push([x, y, z]);
    origY.push(y);
    vertexByKey.set(k, idx);
    return idx;
  };

  const indexSurface = (pos: number[]): IndexedTri[] => {
    const tris: IndexedTri[] = [];
    for (let i = 0; i < pos.length; i += 9) {
      const a = intern(pos[i], pos[i + 1], pos[i + 2]);
      const b = intern(pos[i + 3], pos[i + 4], pos[i + 5]);
      const c = intern(pos[i + 6], pos[i + 7], pos[i + 8]);
      const va = vertices[a];
      const vb = vertices[b];
      const vc = vertices[c];
      const info = triNormalAndArea(va[0], va[1], va[2], vb[0], vb[1], vb[2], vc[0], vc[1], vc[2]);
      tris.push({ a, b, c, nx: info.nx, ny: info.ny, nz: info.nz, area: info.area });
    }
    return tris;
  };

  const roofTris = indexSurface(shell.roof);
  const wallTris = indexSurface(shell.wall);
  const groundTris = indexSurface(shell.ground);

  // Build vertex -> roof triangle incidence & shared-edge roof adjacency.
  const vertexRoofTris = new Map<number, number[]>();
  const edgeToRoofTris = new Map<string, number[]>();

  for (let ti = 0; ti < roofTris.length; ti++) {
    const t = roofTris[ti];
    for (const vi of [t.a, t.b, t.c]) {
      let arr = vertexRoofTris.get(vi);
      if (!arr) {
        arr = [];
        vertexRoofTris.set(vi, arr);
      }
      arr.push(ti);
    }
    for (const ek of [edgeKey(t.a, t.b), edgeKey(t.b, t.c), edgeKey(t.c, t.a)]) {
      let arr = edgeToRoofTris.get(ek);
      if (!arr) {
        arr = [];
        edgeToRoofTris.set(ek, arr);
      }
      arr.push(ti);
    }
  }

  // Track ground vertices so we NEVER move any vertex touching GroundSurface.
  const groundVertices = new Set<number>();
  for (const t of groundTris) {
    groundVertices.add(t.a);
    groundVertices.add(t.b);
    groundVertices.add(t.c);
  }

  const roofNeighbors = (ti: number): number[] => {
    const t = roofTris[ti];
    const out: number[] = [];
    for (const ek of [edgeKey(t.a, t.b), edgeKey(t.b, t.c), edgeKey(t.c, t.a)]) {
      const list = edgeToRoofTris.get(ek);
      if (!list) continue;
      for (const other of list) {
        if (other !== ti) out.push(other);
      }
    }
    return out;
  };

  const adjustedVertices = new Set<number>();
  const leveledRoofTris = new Set<number>();
  let flatComponentsLeveled = 0;

  // 2. Stage A: Level genuinely near-horizontal flat roof components.
  const flatVisited = new Uint8Array(roofTris.length);
  for (let i = 0; i < roofTris.length; i++) {
    if (flatVisited[i] || roofTris[i].ny < flatCosMin || roofTris[i].area <= 0) continue;
    const comp: number[] = [];
    const queue: number[] = [i];
    flatVisited[i] = 1;
    while (queue.length > 0) {
      const cur = queue.pop()!;
      comp.push(cur);
      for (const nb of roofNeighbors(cur)) {
        if (!flatVisited[nb] && roofTris[nb].ny >= flatCosMin && roofTris[nb].area > 0) {
          flatVisited[nb] = 1;
          queue.push(nb);
        }
      }
    }

    const compSet = new Set(comp);
    const compVerts = new Set<number>();
    let yMin = Infinity;
    let yMax = -Infinity;
    let weightedY = 0;
    let totalArea = 0;

    for (const ti of comp) {
      const t = roofTris[ti];
      const ya = vertices[t.a][1];
      const yb = vertices[t.b][1];
      const yc = vertices[t.c][1];
      compVerts.add(t.a);
      compVerts.add(t.b);
      compVerts.add(t.c);
      yMin = Math.min(yMin, ya, yb, yc);
      yMax = Math.max(yMax, ya, yb, yc);
      weightedY += ((ya + yb + yc) / 3) * t.area;
      totalArea += t.area;
    }

    if (!(totalArea > 0)) continue;
    const spread = yMax - yMin;
    if (spread > flatMaxSpreadM || spread <= 1e-4) continue;

    const meanY = weightedY / totalArea;
    let movedInComp = false;

    for (const vi of compVerts) {
      if (groundVertices.has(vi)) continue;
      // Only move vertices whose EVERY incident roof triangle belongs to this flat component.
      const inc = vertexRoofTris.get(vi);
      if (!inc || !inc.every((ti) => compSet.has(ti))) continue;
      const dy = Math.abs(meanY - origY[vi]);
      if (dy > maxDisplacementM) continue;
      if (dy > 1e-5) {
        vertices[vi][1] = meanY;
        adjustedVertices.add(vi);
        movedInComp = true;
      }
    }

    if (movedInComp) {
      flatComponentsLeveled++;
      for (const ti of comp) leveledRoofTris.add(ti);
    }
  }

  // 3. Stage B: Smooth minor jitter on strictly planar pitched roof clusters.
  let planarClustersSmoothed = 0;
  const planarVisited = new Uint8Array(roofTris.length);
  const triClusterId = new Int32Array(roofTris.length).fill(-1);
  const clusters: number[][] = [];

  for (let i = 0; i < roofTris.length; i++) {
    if (planarVisited[i] || leveledRoofTris.has(i)) continue;
    const seed = roofTris[i];
    if (seed.area <= 0 || seed.ny < MIN_PLANAR_NY) continue;

    const clusterId = clusters.length;
    const comp: number[] = [];
    const queue: number[] = [i];
    planarVisited[i] = 1;
    triClusterId[i] = clusterId;

    while (queue.length > 0) {
      const cur = queue.pop()!;
      const tc = roofTris[cur];
      comp.push(cur);
      for (const nb of roofNeighbors(cur)) {
        if (planarVisited[nb] || leveledRoofTris.has(nb)) continue;
        const tn = roofTris[nb];
        if (tn.area <= 0 || tn.ny < MIN_PLANAR_NY) continue;
        const dot = tc.nx * tn.nx + tc.ny * tn.ny + tc.nz * tn.nz;
        // Also require angle relative to cluster seed <= planarMaxAngleDeg to stop slow dome drift!
        const seedDot = seed.nx * tn.nx + seed.ny * tn.ny + seed.nz * tn.nz;
        if (dot >= planarCosMin && seedDot >= planarCosMin) {
          planarVisited[nb] = 1;
          triClusterId[nb] = clusterId;
          queue.push(nb);
        }
      }
    }
    clusters.push(comp);
  }

  for (let cid = 0; cid < clusters.length; cid++) {
    const comp = clusters[cid];
    if (comp.length < 2) continue;

    let sumNx = 0;
    let sumNy = 0;
    let sumNz = 0;
    let sumCx = 0;
    let sumCy = 0;
    let sumCz = 0;
    let totalArea = 0;
    const compVerts = new Set<number>();

    for (const ti of comp) {
      const t = roofTris[ti];
      const va = vertices[t.a];
      const vb = vertices[t.b];
      const vc = vertices[t.c];
      compVerts.add(t.a);
      compVerts.add(t.b);
      compVerts.add(t.c);
      sumNx += t.nx * t.area;
      sumNy += t.ny * t.area;
      sumNz += t.nz * t.area;
      sumCx += ((va[0] + vb[0] + vc[0]) / 3) * t.area;
      sumCy += ((va[1] + vb[1] + vc[1]) / 3) * t.area;
      sumCz += ((va[2] + vb[2] + vc[2]) / 3) * t.area;
      totalArea += t.area;
    }

    const nLen = Math.hypot(sumNx, sumNy, sumNz);
    if (!(nLen > 1e-8) || !(totalArea > 0)) continue;
    const nx = sumNx / nLen;
    const ny = sumNy / nLen;
    const nz = sumNz / nLen;
    if (ny < MIN_PLANAR_NY) continue;

    const cx = sumCx / totalArea;
    const cy = sumCy / totalArea;
    const cz = sumCz / totalArea;
    const d = nx * cx + ny * cy + nz * cz;

    // Verify ALL vertices in the cluster lie within planarMaxDistM of the fitted plane.
    // Curved domes, vaults and nonlinear roof transitions fail this gate and remain untouched.
    let maxOrthoDist = 0;
    for (const vi of compVerts) {
      const v = vertices[vi];
      const dist = Math.abs(nx * v[0] + ny * v[1] + nz * v[2] - d);
      if (dist > maxOrthoDist) maxOrthoDist = dist;
    }
    if (maxOrthoDist > planarMaxDistM || maxOrthoDist <= 1e-4) continue;

    let movedInCluster = false;
    for (const vi of compVerts) {
      if (groundVertices.has(vi) || adjustedVertices.has(vi)) continue;
      // Only project vertices incident solely to this single roof cluster (preserves ridges/valleys/hips).
      const inc = vertexRoofTris.get(vi);
      if (!inc || !inc.every((ti) => triClusterId[ti] === cid)) continue;
      const v = vertices[vi];
      const newY = (d - nx * v[0] - nz * v[2]) / ny;
      if (!Number.isFinite(newY)) continue;
      const dy = Math.abs(newY - origY[vi]);
      if (dy > planarMaxDistM || dy > maxDisplacementM) continue;
      if (dy > 1e-5) {
        v[1] = newY;
        adjustedVertices.add(vi);
        movedInCluster = true;
      }
    }

    if (movedInCluster) planarClustersSmoothed++;
  }

  if (adjustedVertices.size === 0) {
    return {
      shell,
      diagnostics: {
        applied: false,
        fellBack: false,
        flatComponentsLeveled: 0,
        planarClustersSmoothed: 0,
        verticesAdjusted: 0,
        maxDisplacementM: 0,
        roofTriangles: roofTriCount,
        wallTriangles: wallTriCount,
        groundTriangles: groundTriCount,
      },
    };
  }

  // 4. Stage C: Rebuild flat arrays and verify all geometric invariants before accepting.
  let maxDisp = 0;
  let minY = Infinity;
  let maxY = -Infinity;
  for (let vi = 0; vi < vertices.length; vi++) {
    const v = vertices[vi];
    if (!Number.isFinite(v[0]) || !Number.isFinite(v[1]) || !Number.isFinite(v[2])) {
      return makeFallback('non-finite-vertex', true);
    }
    const disp = Math.abs(v[1] - origY[vi]);
    if (disp > maxDisp) maxDisp = disp;
    if (v[1] < minY) minY = v[1];
    if (v[1] > maxY) maxY = v[1];
  }

  if (
    maxDisp > maxDisplacementM + 1e-9 ||
    minY < -0.05 ||
    !(maxY > 0 && maxY <= shell.height + maxDisplacementM + 1e-6 && maxY < 1000)
  ) {
    return makeFallback('bounds-exceeded', true);
  }

  const emitAndValidate = (tris: IndexedTri[], kind: 'roof' | 'wall' | 'ground'): number[] | null => {
    const out = new Array<number>(tris.length * 9);
    let ptr = 0;
    for (const t of tris) {
      const va = vertices[t.a];
      const vb = vertices[t.b];
      const vc = vertices[t.c];
      const info = triNormalAndArea(va[0], va[1], va[2], vb[0], vb[1], vb[2], vc[0], vc[1], vc[2]);
      if (!(info.len > MIN_TRI_DOUBLE_AREA)) return null;
      if (kind === 'roof' && !(info.ny > 0)) return null;
      if (kind === 'ground' && !(info.ny < 0)) return null;
      out[ptr++] = va[0];
      out[ptr++] = va[1];
      out[ptr++] = va[2];
      out[ptr++] = vb[0];
      out[ptr++] = vb[1];
      out[ptr++] = vb[2];
      out[ptr++] = vc[0];
      out[ptr++] = vc[1];
      out[ptr++] = vc[2];
    }
    return out;
  };

  const nextRoof = emitAndValidate(roofTris, 'roof');
  if (!nextRoof) return makeFallback('roof-invariant-failed', true);
  const nextWall = emitAndValidate(wallTris, 'wall');
  if (!nextWall) return makeFallback('wall-invariant-failed', true);
  const nextGround = emitAndValidate(groundTris, 'ground');
  if (!nextGround) return makeFallback('ground-invariant-failed', true);

  return {
    shell: {
      ...shell,
      height: maxY,
      roof: nextRoof,
      wall: nextWall,
      ground: nextGround,
      regularized: true,
    },
    diagnostics: {
      applied: true,
      fellBack: false,
      flatComponentsLeveled,
      planarClustersSmoothed,
      verticesAdjusted: adjustedVertices.size,
      maxDisplacementM: maxDisp,
      roofTriangles: roofTriCount,
      wallTriangles: wallTriCount,
      groundTriangles: groundTriCount,
    },
  };
}
