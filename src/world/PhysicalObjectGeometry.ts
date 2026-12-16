import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { PointLandmarkFeature, PointLandmarkResolvedContext } from '../types/MapFeature';
import { ELEVATION_POLICY } from './ElevationPolicy';
import type { BarrierProfileKind, FurnitureStyleGroup } from './LocalPhysicalObjectSemantics';

export interface PhysicalObjectGeometryPart {
  geom: THREE.BufferGeometry;
  styleGroup: FurnitureStyleGroup;
}

function finalizePart(g: THREE.BufferGeometry): THREE.BufferGeometry {
  const nonIdx = g.index ? g.toNonIndexed() : g.clone();
  g.dispose();
  if (nonIdx.hasAttribute('uv')) nonIdx.deleteAttribute('uv');
  if (!nonIdx.hasAttribute('normal')) nonIdx.computeVertexNormals();
  return nonIdx;
}

function mergeAndDispose(parts: THREE.BufferGeometry[]): THREE.BufferGeometry | null {
  if (parts.length === 0) return null;
  if (parts.length === 1) return parts[0];
  const merged = mergeGeometries(parts, false);
  for (const p of parts) p.dispose();
  return merged ?? null;
}

/**
 * Extrudes a polygonal footprint barrier (e.g. `barrier=hedge + area=yes`,
 * `barrier=hedge + natural=shrubbery`, `barrier=wall + area=yes`) with inner holes preserved.
 */
export function generatePolygonalBarrierExtrusion(
  rings: readonly [number, number][][],
  height: number,
  baseY: number = ELEVATION_POLICY.PARKS
): THREE.BufferGeometry | null {
  if (!rings || rings.length === 0 || rings[0].length < 3 || height <= 0.01) return null;
  const outer = rings[0];
  const shape = new THREE.Shape();
  shape.moveTo(outer[0][0], -outer[0][1]);
  for (let i = 1; i < outer.length; i++) {
    shape.lineTo(outer[i][0], -outer[i][1]);
  }
  shape.closePath();

  for (let hIdx = 1; hIdx < rings.length; hIdx++) {
    const hole = rings[hIdx];
    if (!hole || hole.length < 3) continue;
    const holePath = new THREE.Path();
    holePath.moveTo(hole[0][0], -hole[0][1]);
    for (let i = 1; i < hole.length; i++) {
      holePath.lineTo(hole[i][0], -hole[i][1]);
    }
    holePath.closePath();
    shape.holes.push(holePath);
  }

  const extrude = new THREE.ExtrudeGeometry(shape, {
    depth: height,
    bevelEnabled: false,
    curveSegments: 1,
    steps: 1,
  });
  extrude.rotateX(-Math.PI / 2);
  extrude.translate(0, baseY, 0);
  return finalizePart(extrude);
}

/**
 * Generates a trapezoidal / chamfered extruded ribbon (used for jersey barriers and kerbs).
 */
function generateTrapezoidalRibbon(
  points: readonly [number, number][],
  bottomWidth: number,
  topWidth: number,
  height: number,
  baseY: number
): THREE.BufferGeometry | null {
  if (points.length < 2) return null;
  const positions: number[] = [];
  const halfB = bottomWidth * 0.5;
  const halfT = topWidth * 0.5;
  const y0 = baseY;
  const y1 = baseY + height;

  const pushQuad = (
    ax: number, ay: number, az: number,
    bx: number, by: number, bz: number,
    cx: number, cy: number, cz: number,
    dx: number, dy: number, dz: number
  ) => {
    positions.push(ax, ay, az, bx, by, bz, cx, cy, cz);
    positions.push(ax, ay, az, cx, cy, cz, dx, dy, dz);
  };

  for (let i = 0; i < points.length - 1; i++) {
    const [x0, z0] = points[i];
    const [x1, z1] = points[i + 1];
    const dx = x1 - x0;
    const dz = z1 - z0;
    const len = Math.hypot(dx, dz);
    if (len < 1e-4) continue;
    const nx = -dz / len;
    const nz = dx / len;

    // 4 vertices at start (LB, RB, RT, LT) and 4 at end
    const lb0x = x0 + nx * halfB, lb0z = z0 + nz * halfB;
    const rb0x = x0 - nx * halfB, rb0z = z0 - nz * halfB;
    const rt0x = x0 - nx * halfT, rt0z = z0 - nz * halfT;
    const lt0x = x0 + nx * halfT, lt0z = z0 + nz * halfT;

    const lb1x = x1 + nx * halfB, lb1z = z1 + nz * halfB;
    const rb1x = x1 - nx * halfB, rb1z = z1 - nz * halfB;
    const rt1x = x1 - nx * halfT, rt1z = z1 - nz * halfT;
    const lt1x = x1 + nx * halfT, lt1z = z1 + nz * halfT;

    // Left slope
    pushQuad(lb0x, y0, lb0z, lb1x, y0, lb1z, lt1x, y1, lt1z, lt0x, y1, lt0z);
    // Right slope
    pushQuad(rb1x, y0, rb1z, rb0x, y0, rb0z, rt0x, y1, rt0z, rt1x, y1, rt1z);
    // Top face
    pushQuad(lt0x, y1, lt0z, lt1x, y1, lt1z, rt1x, y1, rt1z, rt0x, y1, rt0z);

    // End caps on first & last segment
    if (i === 0) {
      pushQuad(rb0x, y0, rb0z, lb0x, y0, lb0z, lt0x, y1, lt0z, rt0x, y1, rt0z);
    }
    if (i === points.length - 2) {
      pushQuad(lb1x, y0, lb1z, rb1x, y0, rb1z, rt1x, y1, rt1z, lt1x, y1, lt1z);
    }
  }

  if (positions.length === 0) return null;
  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geom.computeVertexNormals();
  return geom;
}

function addBoxAlignedToSegment(
  parts: THREE.BufferGeometry[],
  x0: number,
  z0: number,
  x1: number,
  z1: number,
  yCenter: number,
  barThickness: number,
  barHeight: number
): void {
  const dx = x1 - x0;
  const dz = z1 - z0;
  const len = Math.hypot(dx, dz);
  if (len < 0.04) return;
  const yaw = Math.atan2(-dz, dx);
  const g = new THREE.BoxGeometry(len, barHeight, barThickness);
  g.rotateY(yaw);
  g.translate((x0 + x1) * 0.5, yCenter, (z0 + z1) * 0.5);
  parts.push(finalizePart(g));
}

function addPostAt(
  parts: THREE.BufferGeometry[],
  x: number,
  z: number,
  baseY: number,
  height: number,
  width: number
): void {
  const g = new THREE.BoxGeometry(width, height, width);
  g.translate(x, baseY + height * 0.5, z);
  parts.push(finalizePart(g));
}

/**
 * Generates visually differentiated lightweight 3D geometry for non-wall linear barriers:
 *  - `fence_open`: spaced slender posts + horizontal top/mid rails (distinct from solid walls!)
 *  - `guard_rail`: roadside posts + elevated W-beam rail
 *  - `handrail`: slim posts + top rail
 *  - `chain`: spaced bollard posts + horizontal chain rail
 *  - `kerb`: low chamfered kerb profile
 *  - `ditch`: low flat ditch berm/trough strip
 *  - `jersey_barrier`: trapezoidal concrete barrier profile
 *  - `bollard_row`: spaced cylindrical bollards along a `barrier=bollard` way
 *  - `linear_gate`: two gate posts + horizontal gate leaf/boom spanning the mapped segment
 *
 * Returns `null` for `solid_wall`, `retaining_wall`, `hedge`, and `tree_row` so callers keep
 * using the existing structural-context profiled ribbon and tree-row paths.
 */
export function generateDifferentiatedLinearBarrier(
  points: readonly [number, number][],
  width: number,
  height: number,
  baseY: number,
  profileKind: BarrierProfileKind | undefined
): THREE.BufferGeometry | null {
  if (!profileKind || points.length < 2) return null;

  if (profileKind === 'kerb') {
    const w = Math.max(0.10, Math.min(width, 0.5));
    const h = Math.max(0.02, Math.min(height, 0.4));
    return generateTrapezoidalRibbon(points, w, w * 0.78, h, baseY);
  }

  if (profileKind === 'ditch') {
    const w = Math.max(0.35, Math.min(width, 6.0));
    const h = Math.max(0.04, Math.min(height, 0.25));
    return generateTrapezoidalRibbon(points, w, w * 0.65, h, baseY);
  }

  if (profileKind === 'jersey_barrier') {
    const w = Math.max(0.30, Math.min(width, 1.5));
    const h = Math.max(0.45, Math.min(height, 2.0));
    return generateTrapezoidalRibbon(points, w, w * 0.34, h, baseY);
  }

  if (profileKind === 'bollard_row') {
    const parts: THREE.BufferGeometry[] = [];
    const h = Math.max(0.4, Math.min(height, 1.6));
    const r = Math.max(0.07, Math.min(width * 0.45, 0.18));
    const spacing = 1.45;
    let totalCount = 0;
    const MAX_BOLLARDS = 120;

    for (let i = 0; i < points.length - 1 && totalCount < MAX_BOLLARDS; i++) {
      const [x0, z0] = points[i];
      const [x1, z1] = points[i + 1];
      const segLen = Math.hypot(x1 - x0, z1 - z0);
      const count = Math.max(1, Math.round(segLen / spacing));
      for (let s = 0; s <= count && totalCount < MAX_BOLLARDS; s++) {
        if (i > 0 && s === 0) continue;
        const t = count === 0 ? 0 : s / count;
        const bx = x0 + (x1 - x0) * t;
        const bz = z0 + (z1 - z0) * t;
        const cyl = new THREE.CylinderGeometry(r * 0.9, r, h, 6);
        cyl.translate(bx, baseY + h * 0.5, bz);
        parts.push(finalizePart(cyl));
        totalCount++;
      }
    }
    return mergeAndDispose(parts);
  }

  if (profileKind === 'linear_gate') {
    const parts: THREE.BufferGeometry[] = [];
    const h = Math.max(0.65, Math.min(height, 3.2));
    const postW = Math.max(0.12, Math.min(width, 0.24));
    const [sx, sz] = points[0];
    const [ex, ez] = points[points.length - 1];
    addPostAt(parts, sx, sz, baseY, h * 1.06, postW);
    addPostAt(parts, ex, ez, baseY, h * 1.06, postW);
    for (let i = 0; i < points.length - 1; i++) {
      const [x0, z0] = points[i];
      const [x1, z1] = points[i + 1];
      addBoxAlignedToSegment(parts, x0, z0, x1, z1, baseY + h * 0.85, 0.08, 0.12);
      addBoxAlignedToSegment(parts, x0, z0, x1, z1, baseY + h * 0.45, 0.07, 0.10);
      if (h > 1.2) {
        addBoxAlignedToSegment(parts, x0, z0, x1, z1, baseY + h * 0.2, 0.06, 0.08);
      }
    }
    return mergeAndDispose(parts);
  }

  if (
    profileKind === 'fence_open' ||
    profileKind === 'guard_rail' ||
    profileKind === 'handrail' ||
    profileKind === 'chain'
  ) {
    const parts: THREE.BufferGeometry[] = [];
    const h = Math.max(0.4, Math.min(height, 5.0));
    const postSpacing =
      profileKind === 'guard_rail'
        ? 3.2
        : profileKind === 'chain'
          ? 2.8
          : profileKind === 'handrail'
            ? 2.4
            : 4.0;
    const postSize =
      profileKind === 'handrail' ? 0.06 : profileKind === 'chain' ? 0.11 : 0.09;
    const railThick =
      profileKind === 'guard_rail' ? 0.14 : profileKind === 'handrail' ? 0.06 : 0.06;
    const railHeight =
      profileKind === 'guard_rail' ? 0.26 : profileKind === 'chain' ? 0.06 : 0.09;

    // Guard triangle budget on very long rural fences by raising post spacing if polyline is huge
    let totalLen = 0;
    for (let i = 0; i < points.length - 1; i++) {
      totalLen += Math.hypot(points[i + 1][0] - points[i][0], points[i + 1][1] - points[i][1]);
    }
    const maxPosts = 90;
    const effectiveSpacing = Math.max(postSpacing, totalLen / maxPosts);

    let postCount = 0;
    let distSinceLastPost = effectiveSpacing;
    for (let i = 0; i < points.length - 1; i++) {
      const [x0, z0] = points[i];
      const [x1, z1] = points[i + 1];
      const segLen = Math.hypot(x1 - x0, z1 - z0);
      if (segLen < 0.04) continue;

      // Rails along segment
      if (profileKind === 'guard_rail') {
        addBoxAlignedToSegment(parts, x0, z0, x1, z1, baseY + h * 0.72, railThick, railHeight);
      } else if (profileKind === 'handrail') {
        addBoxAlignedToSegment(parts, x0, z0, x1, z1, baseY + h * 0.94, railThick, railHeight);
        addBoxAlignedToSegment(parts, x0, z0, x1, z1, baseY + h * 0.5, railThick * 0.7, railHeight * 0.7);
      } else if (profileKind === 'chain') {
        addBoxAlignedToSegment(parts, x0, z0, x1, z1, baseY + h * 0.68, railThick, railHeight);
      } else {
        // fence_open: top rail + mid rail + thin translucent-looking slat band
        addBoxAlignedToSegment(parts, x0, z0, x1, z1, baseY + h * 0.90, railThick, 0.09);
        addBoxAlignedToSegment(parts, x0, z0, x1, z1, baseY + h * 0.45, railThick, 0.08);
        if (h >= 1.5) {
          addBoxAlignedToSegment(parts, x0, z0, x1, z1, baseY + h * 0.16, railThick, 0.08);
        }
      }

      // Posts along segment
      if (i === 0 && postCount < maxPosts) {
        addPostAt(parts, x0, z0, baseY, h, postSize);
        postCount++;
        distSinceLastPost = 0;
      }
      let walked = 0;
      while (distSinceLastPost + (segLen - walked) >= effectiveSpacing && postCount < maxPosts) {
        const step = effectiveSpacing - distSinceLastPost;
        walked += step;
        const frac = walked / segLen;
        addPostAt(parts, x0 + (x1 - x0) * frac, z0 + (z1 - z0) * frac, baseY, h, postSize);
        postCount++;
        distSinceLastPost = 0;
      }
      distSinceLastPost += segLen - walked;
      if (i === points.length - 2 && distSinceLastPost > 0.35 && postCount < maxPosts + 1) {
        addPostAt(parts, x1, z1, baseY, h, postSize);
        postCount++;
      }
    }
    return mergeAndDispose(parts);
  }

  return null;
}

/**
 * Builds proportional, lightweight, multi-part 3D geometry for all TKT-053 physical point objects:
 *  - Access control & point barriers (`bollard`, `gate`, `swing_gate`, `lift_gate`, `cycle_barrier`,
 *    `stile`, `kissing_gate`, `turnstile`, `block`, `jersey_barrier_point`, `cattle_grid`, `kerb_point`,
 *    `height_restrictor`, `barrier_chain_point`)
 *  - Building entrances & exterior doors (`entrance`, `door`)
 *  - Public transport infrastructure (`bus_stop`, `tram_stop`, `subway_entrance`, plus optional
 *    deduplicated shelter canopy, bench, and bin)
 *  - Traffic-control infrastructure & physical crossings (`traffic_signals`, `crossing_markings`,
 *    `traffic_sign`, `railway_signal`, `railway_level_crossing`, `traffic_calming`, `buffer_stop`)
 *  - Street furniture & small physical structures (`bench`, `picnic_table`, `waste_basket`,
 *    `street_lamp`, `bicycle_parking`, `fountain`, `shelter`, `post_box`, `information`,
 *    `fire_hydrant`, `flagpole`, `surveillance`)
 */
export function buildPhysicalPointObjectGeometry(
  lm: PointLandmarkFeature,
  ctx?: PointLandmarkResolvedContext
): PhysicalObjectGeometryPart[] {
  const x = lm.position[0] + (ctx?.offsetX ?? 0);
  const z = lm.position[1] + (ctx?.offsetZ ?? 0);
  const yBase = ctx?.baseY ?? ELEVATION_POLICY.PARKS;
  const rotY = ctx?.yaw ?? 0;

  const transformPart = (
    g: THREE.BufferGeometry,
    lx: number,
    ly: number,
    lz: number,
    localRotX = 0,
    localRotZ = 0
  ): THREE.BufferGeometry => {
    if (localRotX !== 0) g.rotateX(localRotX);
    if (localRotZ !== 0) g.rotateZ(localRotZ);
    g.translate(lx, ly, lz);
    g.rotateY(rotY);
    g.translate(x, yBase, z);
    return finalizePart(g);
  };

  const emitSingle = (
    parts: THREE.BufferGeometry[],
    styleGroup: FurnitureStyleGroup
  ): PhysicalObjectGeometryPart[] => {
    const merged = mergeAndDispose(parts);
    return merged ? [{ geom: merged, styleGroup }] : [];
  };

  const materialTag = String(lm.osmTags?.material ?? '').trim().toLowerCase();
  const isWoodMaterial = materialTag === 'wood' || materialTag === 'timber';
  const isStoneMaterial = materialTag === 'stone' || materialTag === 'concrete' || materialTag === 'brick';
  const spanW = ctx?.resolvedSpanWidth ?? lm.width ?? 2.2;
  const t = lm.landmarkType;

  // =========================================================================
  // 1. POINT BARRIERS & PHYSICAL ACCESS-CONTROL OBJECTS
  // =========================================================================
  if (t === 'bollard') {
    const h = Math.max(0.4, Math.min(lm.height || 0.85, 1.6));
    const r = Math.max(0.07, Math.min((lm.width ?? 0.22) * 0.5, 0.2));
    const post = transformPart(new THREE.CylinderGeometry(r * 0.9, r, h * 0.9, 8), 0, h * 0.45, 0);
    const cap = transformPart(new THREE.CylinderGeometry(r * 0.55, r * 0.9, h * 0.12, 8), 0, h * 0.95, 0);
    return emitSingle([post, cap], isStoneMaterial ? 'stone' : isWoodMaterial ? 'wood' : 'metal');
  }

  if (t === 'block' || t === 'jersey_barrier_point') {
    const h = Math.max(0.35, Math.min(lm.height || 0.8, 1.6));
    const w = Math.max(0.5, Math.min(lm.width ?? (t === 'block' ? 0.85 : 1.6), 3.0));
    const d = t === 'block' ? 0.75 : 0.55;
    const base = transformPart(new THREE.BoxGeometry(w, h * 0.55, d), 0, h * 0.275, 0);
    const top = transformPart(new THREE.BoxGeometry(w * 0.92, h * 0.45, d * 0.52), 0, h * 0.775, 0);
    return emitSingle([base, top], 'stone');
  }

  if (t === 'gate' || t === 'swing_gate') {
    const h = Math.max(0.8, Math.min(lm.height || (t === 'swing_gate' ? 1.1 : 1.45), 3.2));
    const w = Math.max(1.0, Math.min(spanW, 7.0));
    const half = w * 0.5;
    const parts: THREE.BufferGeometry[] = [
      transformPart(new THREE.BoxGeometry(0.14, h * 1.08, 0.14), -half, h * 0.54, 0),
      transformPart(new THREE.BoxGeometry(0.14, h * 1.08, 0.14), half, h * 0.54, 0),
      transformPart(new THREE.BoxGeometry(w, 0.10, 0.08), 0, h * 0.86, 0),
      transformPart(new THREE.BoxGeometry(w, 0.09, 0.07), 0, h * 0.48, 0),
    ];
    if (t === 'gate') {
      parts.push(transformPart(new THREE.BoxGeometry(w, 0.08, 0.07), 0, h * 0.18, 0));
      // Center meeting stile
      parts.push(transformPart(new THREE.BoxGeometry(0.08, h * 0.78, 0.08), 0, h * 0.52, 0));
    }
    return emitSingle(parts, isWoodMaterial ? 'wood' : 'metal');
  }

  if (t === 'lift_gate') {
    const h = Math.max(0.85, Math.min(lm.height || 1.05, 2.0));
    const w = Math.max(1.8, Math.min(spanW, 8.0));
    const half = w * 0.5;
    const housing = transformPart(new THREE.BoxGeometry(0.36, h, 0.36), -half, h * 0.5, 0);
    const restPost = transformPart(new THREE.BoxGeometry(0.12, h * 0.92, 0.12), half, h * 0.46, 0);
    const boom = transformPart(new THREE.BoxGeometry(w, 0.10, 0.08), 0, h * 0.85, 0);
    return emitSingle([housing, restPost, boom], 'signal');
  }

  if (t === 'cycle_barrier') {
    const h = Math.max(0.8, Math.min(lm.height || 1.05, 1.5));
    const w = Math.max(1.4, Math.min(spanW, 3.6));
    const barW = w * 0.62;
    const parts = [
      // Front offset rail
      transformPart(new THREE.BoxGeometry(0.08, h, 0.08), -w * 0.45, h * 0.5, -0.35),
      transformPart(new THREE.BoxGeometry(0.08, h, 0.08), -w * 0.45 + barW, h * 0.5, -0.35),
      transformPart(new THREE.BoxGeometry(barW, 0.09, 0.07), -w * 0.45 + barW * 0.5, h * 0.92, -0.35),
      // Rear offset rail
      transformPart(new THREE.BoxGeometry(0.08, h, 0.08), w * 0.45 - barW, h * 0.5, 0.35),
      transformPart(new THREE.BoxGeometry(0.08, h, 0.08), w * 0.45, h * 0.5, 0.35),
      transformPart(new THREE.BoxGeometry(barW, 0.09, 0.07), w * 0.45 - barW * 0.5, h * 0.92, 0.35),
    ];
    return emitSingle(parts, 'metal');
  }

  if (t === 'stile' || t === 'kissing_gate') {
    const h = Math.max(0.9, Math.min(lm.height || 1.15, 1.6));
    const w = Math.max(0.9, Math.min(spanW, 2.0));
    const parts = [
      transformPart(new THREE.BoxGeometry(0.12, h, 0.12), -w * 0.45, h * 0.5, 0),
      transformPart(new THREE.BoxGeometry(0.12, h, 0.12), w * 0.45, h * 0.5, 0),
      transformPart(new THREE.BoxGeometry(w, 0.10, 0.10), 0, h * 0.85, 0),
      transformPart(new THREE.BoxGeometry(0.32, 0.10, 0.95), 0, h * 0.42, 0),
    ];
    return emitSingle(parts, 'wood');
  }

  if (t === 'turnstile') {
    const h = Math.max(0.95, Math.min(lm.height || 1.1, 2.2));
    const body = transformPart(new THREE.BoxGeometry(0.32, h, 0.65), -0.35, h * 0.5, 0);
    const arm1 = transformPart(new THREE.BoxGeometry(0.65, 0.06, 0.06), 0.1, h * 0.78, 0);
    const arm2 = transformPart(new THREE.BoxGeometry(0.06, 0.06, 0.65), 0.1, h * 0.78, 0);
    return emitSingle([body, arm1, arm2], 'metal');
  }

  if (t === 'cattle_grid') {
    const w = Math.max(1.6, Math.min(spanW, 6.0));
    const frame = transformPart(new THREE.BoxGeometry(w, 0.05, 1.8), 0, 0.025, 0);
    return emitSingle([frame], 'metal');
  }

  if (t === 'kerb_point') {
    const h = Math.max(0.02, Math.min(lm.height || 0.08, 0.22));
    const w = Math.max(0.8, Math.min(spanW, 3.2));
    const strip = transformPart(new THREE.BoxGeometry(w, h, 0.24), 0, h * 0.5, 0);
    return emitSingle([strip], 'stone');
  }

  if (t === 'height_restrictor') {
    const h = Math.max(2.0, Math.min(lm.height || 2.5, 5.0));
    const w = Math.max(2.4, Math.min(spanW, 7.5));
    const postL = transformPart(new THREE.BoxGeometry(0.18, h, 0.18), -w * 0.5, h * 0.5, 0);
    const postR = transformPart(new THREE.BoxGeometry(0.18, h, 0.18), w * 0.5, h * 0.5, 0);
    const beam = transformPart(new THREE.BoxGeometry(w + 0.3, 0.20, 0.18), 0, h - 0.1, 0);
    return emitSingle([postL, postR, beam], 'signal');
  }

  if (t === 'barrier_chain_point') {
    const h = Math.max(0.6, Math.min(lm.height || 0.85, 1.3));
    const w = Math.max(1.2, Math.min(spanW, 4.5));
    const postL = transformPart(new THREE.CylinderGeometry(0.07, 0.08, h, 6), -w * 0.5, h * 0.5, 0);
    const postR = transformPart(new THREE.CylinderGeometry(0.07, 0.08, h, 6), w * 0.5, h * 0.5, 0);
    const chain = transformPart(new THREE.BoxGeometry(w, 0.05, 0.05), 0, h * 0.68, 0);
    return emitSingle([postL, postR, chain], 'metal');
  }

  // =========================================================================
  // 2. BUILDING ENTRANCES & EXTERIOR DOORS
  // =========================================================================
  if (t === 'entrance' || t === 'door') {
    const h = Math.max(1.8, Math.min(lm.height || 2.15, 4.5));
    const w = Math.max(0.85, Math.min(spanW || 1.15, 5.0));
    const frameThick = 0.10;
    const depth = ctx?.isExplicitDoor ? 0.16 : 0.12;
    const parts: THREE.BufferGeometry[] = [
      // Left & right jambs + lintel + threshold sill
      transformPart(new THREE.BoxGeometry(frameThick, h, depth), -w * 0.5, h * 0.5, 0),
      transformPart(new THREE.BoxGeometry(frameThick, h, depth), w * 0.5, h * 0.5, 0),
      transformPart(new THREE.BoxGeometry(w + frameThick, frameThick, depth), 0, h - frameThick * 0.5, 0),
      transformPart(new THREE.BoxGeometry(w + frameThick * 2, 0.07, depth + 0.18), 0, 0.035, 0.06),
    ];
    if (ctx?.isExplicitDoor) {
      // Explicit door leaf panel flush inside jambs
      parts.push(
        transformPart(new THREE.BoxGeometry(w - frameThick, h - frameThick, 0.05), 0, (h - frameThick) * 0.5, -0.02)
      );
    }
    return emitSingle(parts, 'entrance');
  }

  // =========================================================================
  // 3. PUBLIC TRANSPORT INFRASTRUCTURE
  // =========================================================================
  if (t === 'bus_stop' || t === 'tram_stop') {
    const result: PhysicalObjectGeometryPart[] = [];
    const poleH = Math.max(2.3, Math.min(lm.height || 2.9, 4.2));
    // Transit pole + bus/tram sign flag + timetable box
    const pole = transformPart(new THREE.CylinderGeometry(0.05, 0.06, poleH, 6), 0, poleH * 0.5, 0);
    const sign = transformPart(new THREE.BoxGeometry(0.55, 0.62, 0.07), 0.22, poleH - 0.35, 0);
    const timetable = transformPart(new THREE.BoxGeometry(0.28, 0.42, 0.09), 0, 1.35, 0.06);
    const poleMerged = mergeAndDispose([pole, sign, timetable]);
    if (poleMerged) result.push({ geom: poleMerged, styleGroup: 'transit' });

    // Optional deduplicated shelter canopy (ONLY when shelter=yes is mapped AND no overlapping mapped shelter exists!)
    if (ctx?.emitAttachedShelter) {
      const shParts = [
        transformPart(new THREE.BoxGeometry(0.12, 2.35, 0.12), -1.35, 1.175, -0.9),
        transformPart(new THREE.BoxGeometry(0.12, 2.35, 0.12), 1.35, 1.175, -0.9),
        transformPart(new THREE.BoxGeometry(2.6, 1.85, 0.07), 0, 1.15, -0.92),
        transformPart(new THREE.BoxGeometry(3.0, 0.14, 1.5), 0, 2.38, -0.45),
        transformPart(new THREE.BoxGeometry(1.9, 0.10, 0.40), 0, 0.46, -0.62),
      ];
      const shMerged = mergeAndDispose(shParts);
      if (shMerged) result.push({ geom: shMerged, styleGroup: 'metal' });
    } else if (ctx?.emitAttachedBench) {
      const benchParts = [
        transformPart(new THREE.BoxGeometry(1.7, 0.10, 0.50), 0, 0.46, -0.75),
        transformPart(new THREE.BoxGeometry(1.7, 0.38, 0.08), 0, 0.70, -0.98),
        transformPart(new THREE.BoxGeometry(0.12, 0.46, 0.48), -0.68, 0.23, -0.75),
        transformPart(new THREE.BoxGeometry(0.12, 0.46, 0.48), 0.68, 0.23, -0.75),
      ];
      const bMerged = mergeAndDispose(benchParts);
      if (bMerged) result.push({ geom: bMerged, styleGroup: 'wood' });
    }

    if (ctx?.emitAttachedBin) {
      const bin = transformPart(new THREE.CylinderGeometry(0.24, 0.22, 0.85, 6), -0.65, 0.425, 0.1);
      result.push({ geom: bin, styleGroup: 'metal' });
    }
    return result;
  }

  if (t === 'subway_entrance') {
    const wallL = transformPart(new THREE.BoxGeometry(0.18, 1.05, 3.2), -1.2, 0.525, 0);
    const wallR = transformPart(new THREE.BoxGeometry(0.18, 1.05, 3.2), 1.2, 0.525, 0);
    const wallBack = transformPart(new THREE.BoxGeometry(2.55, 1.05, 0.18), 0, 0.525, -1.55);
    const canopy = transformPart(new THREE.BoxGeometry(2.7, 0.16, 3.4), 0, 2.55, 0);
    const postL = transformPart(new THREE.BoxGeometry(0.14, 1.5, 0.14), -1.2, 1.8, 1.45);
    const postR = transformPart(new THREE.BoxGeometry(0.14, 1.5, 0.14), 1.2, 1.8, 1.45);
    return emitSingle([wallL, wallR, wallBack, canopy, postL, postR], 'transit');
  }

  // =========================================================================
  // 4. TRAFFIC-CONTROL INFRASTRUCTURE & PHYSICAL CROSSINGS
  // =========================================================================
  if (t === 'traffic_signals') {
    const h = Math.max(3.0, Math.min(lm.height || 4.2, 6.5));
    const pole = transformPart(new THREE.CylinderGeometry(0.06, 0.08, h, 6), 0, h * 0.5, 0);
    const head = transformPart(new THREE.BoxGeometry(0.32, 0.92, 0.28), 0, h - 0.52, 0.16);
    const visor = transformPart(new THREE.BoxGeometry(0.34, 0.14, 0.18), 0, h - 0.12, 0.28);
    return emitSingle([pole, head, visor], 'signal');
  }

  if (t === 'crossing_markings') {
    const result: PhysicalObjectGeometryPart[] = [];
    const roadW = Math.max(2.0, Math.min(spanW || 4.5, 12.0));

    if (ctx?.hasCrossingMarkings !== false) {
      const style = ctx?.crossingMarkingStyle ?? 'zebra';
      const stripeParts: THREE.BufferGeometry[] = [];
      if (style === 'zebra') {
        const stripeWidth = 0.5;
        const pitch = 1.0;
        const count = Math.max(2, Math.min(12, Math.floor(roadW / pitch)));
        const totalSpan = (count - 1) * pitch;
        for (let i = 0; i < count; i++) {
          const lx = -totalSpan * 0.5 + i * pitch;
          stripeParts.push(transformPart(new THREE.BoxGeometry(stripeWidth, 0.025, 2.6), lx, 0.0125, 0));
        }
      } else if (style === 'dots' || style === 'dashes') {
        const dashW = style === 'dots' ? 0.32 : 0.65;
        const pitch = style === 'dots' ? 0.8 : 1.25;
        const count = Math.max(2, Math.min(10, Math.floor(roadW / pitch)));
        const totalSpan = (count - 1) * pitch;
        for (let i = 0; i < count; i++) {
          const lx = -totalSpan * 0.5 + i * pitch;
          stripeParts.push(transformPart(new THREE.BoxGeometry(dashW, 0.022, 0.22), lx, 0.011, -1.1));
          stripeParts.push(transformPart(new THREE.BoxGeometry(dashW, 0.022, 0.22), lx, 0.011, 1.1));
        }
      } else {
        // lines / surface: twin parallel transverse stop/crossing bars
        stripeParts.push(transformPart(new THREE.BoxGeometry(roadW, 0.022, 0.26), 0, 0.011, -1.1));
        stripeParts.push(transformPart(new THREE.BoxGeometry(roadW, 0.022, 0.26), 0, 0.011, 1.1));
      }
      const mergedStripes = mergeAndDispose(stripeParts);
      if (mergedStripes) result.push({ geom: mergedStripes, styleGroup: 'marking' });
    }

    if (ctx?.hasCrossingSignals) {
      const sideX = roadW * 0.5 + 0.65;
      const pole = transformPart(new THREE.CylinderGeometry(0.05, 0.07, 3.6, 6), sideX, 1.8, 0);
      const head = transformPart(new THREE.BoxGeometry(0.28, 0.72, 0.24), sideX, 3.15, 0.14);
      const mergedSig = mergeAndDispose([pole, head]);
      if (mergedSig) result.push({ geom: mergedSig, styleGroup: 'signal' });
    }
    return result;
  }

  if (t === 'traffic_sign') {
    const h = Math.max(1.6, Math.min(lm.height || 2.3, 4.0));
    const pole = transformPart(new THREE.CylinderGeometry(0.035, 0.045, h, 6), 0, h * 0.5, 0);
    const plate = transformPart(new THREE.BoxGeometry(0.58, 0.58, 0.05), 0, h - 0.30, 0.04);
    return emitSingle([pole, plate], 'signal');
  }

  if (t === 'traffic_calming') {
    const w = Math.max(1.8, Math.min(spanW || 3.8, 10.0));
    const h = Math.max(0.06, Math.min(lm.height || 0.10, 0.18));
    const tcType = String(lm.osmTags?.traffic_calming ?? '').trim().toLowerCase();
    const len = tcType === 'table' ? 3.2 : tcType === 'cushion' ? 1.8 : 1.1;
    const base = transformPart(new THREE.BoxGeometry(w, h * 0.55, len), 0, h * 0.275, 0);
    const top = transformPart(new THREE.BoxGeometry(w * 0.94, h * 0.45, len * 0.68), 0, h * 0.775, 0);
    return emitSingle([base, top], 'stone');
  }

  if (t === 'railway_signal') {
    if (ctx?.isDwarfSignal) {
      const base = transformPart(new THREE.BoxGeometry(0.36, 0.22, 0.34), 0, 0.11, 0);
      const hood = transformPart(new THREE.BoxGeometry(0.32, 0.62, 0.28), 0, 0.52, 0);
      return emitSingle([base, hood], 'signal');
    }
    const h = Math.max(2.6, Math.min(lm.height || 4.2, 6.5));
    const mast = transformPart(new THREE.BoxGeometry(0.14, h, 0.14), 0, h * 0.5, 0);
    const head = transformPart(new THREE.BoxGeometry(0.36, 1.05, 0.26), 0, h - 0.55, 0.14);
    return emitSingle([mast, head], 'signal');
  }

  if (t === 'railway_level_crossing') {
    const roadW = Math.max(2.4, Math.min(spanW || 4.4, 10.0));
    const sideX = roadW * 0.5 + 0.65;
    const parts: THREE.BufferGeometry[] = [
      // Flanking crossbuck posts on opposite sides of the crossing
      transformPart(new THREE.CylinderGeometry(0.06, 0.07, 2.6, 6), -sideX, 1.3, -2.0),
      transformPart(new THREE.BoxGeometry(0.85, 0.12, 0.06), -sideX, 2.25, -2.0, 0, Math.PI / 4),
      transformPart(new THREE.BoxGeometry(0.85, 0.12, 0.06), -sideX, 2.25, -2.0, 0, -Math.PI / 4),
      transformPart(new THREE.CylinderGeometry(0.06, 0.07, 2.6, 6), sideX, 1.3, 2.0),
      transformPart(new THREE.BoxGeometry(0.85, 0.12, 0.06), sideX, 2.25, 2.0, 0, Math.PI / 4),
      transformPart(new THREE.BoxGeometry(0.85, 0.12, 0.06), sideX, 2.25, 2.0, 0, -Math.PI / 4),
    ];
    if (ctx?.hasLevelCrossingBarrier) {
      const armLen = Math.min(roadW * 0.58, 3.6);
      parts.push(
        transformPart(new THREE.BoxGeometry(0.28, 0.95, 0.28), -sideX, 0.475, -2.0),
        transformPart(new THREE.BoxGeometry(armLen, 0.09, 0.07), -sideX + armLen * 0.5, 0.95, -2.0),
        transformPart(new THREE.BoxGeometry(0.28, 0.95, 0.28), sideX, 0.475, 2.0),
        transformPart(new THREE.BoxGeometry(armLen, 0.09, 0.07), sideX - armLen * 0.5, 0.95, 2.0)
      );
    }
    return emitSingle(parts, 'signal');
  }

  if (t === 'buffer_stop') {
    const beam = transformPart(new THREE.BoxGeometry(1.85, 0.34, 0.24), 0, 0.95, 0);
    const legL = transformPart(new THREE.BoxGeometry(0.14, 1.05, 1.1), -0.72, 0.525, -0.35);
    const legR = transformPart(new THREE.BoxGeometry(0.14, 1.05, 1.1), 0.72, 0.525, -0.35);
    return emitSingle([beam, legL, legR], 'signal');
  }

  // =========================================================================
  // 5. STREET FURNITURE & SMALL PHYSICAL STRUCTURES
  // =========================================================================
  if (t === 'bench') {
    const seat = transformPart(new THREE.BoxGeometry(1.9, 0.12, 0.62), 0, 0.48, 0);
    const back = transformPart(new THREE.BoxGeometry(1.9, 0.44, 0.10), 0, 0.76, -0.26);
    const legL = transformPart(new THREE.BoxGeometry(0.14, 0.48, 0.60), -0.78, 0.24, 0);
    const legR = transformPart(new THREE.BoxGeometry(0.14, 0.48, 0.60), 0.78, 0.24, 0);
    return emitSingle([seat, back, legL, legR], 'wood');
  }

  if (t === 'picnic_table') {
    const top = transformPart(new THREE.BoxGeometry(1.9, 0.10, 0.80), 0, 0.76, 0);
    const bench1 = transformPart(new THREE.BoxGeometry(1.9, 0.09, 0.32), 0, 0.45, -0.68);
    const bench2 = transformPart(new THREE.BoxGeometry(1.9, 0.09, 0.32), 0, 0.45, 0.68);
    const frameL = transformPart(new THREE.BoxGeometry(0.12, 0.72, 1.45), -0.72, 0.36, 0);
    const frameR = transformPart(new THREE.BoxGeometry(0.12, 0.72, 1.45), 0.72, 0.36, 0);
    return emitSingle([top, bench1, bench2, frameL, frameR], 'wood');
  }

  if (t === 'waste_basket') {
    const base = transformPart(new THREE.CylinderGeometry(0.26, 0.30, 0.18, 6), 0, 0.09, 0);
    const body = transformPart(new THREE.CylinderGeometry(0.32, 0.28, 0.72, 8), 0, 0.54, 0);
    const dome = transformPart(new THREE.CylinderGeometry(0.18, 0.34, 0.22, 8), 0, 1.01, 0);
    return emitSingle([base, body, dome], 'metal');
  }

  if (t === 'street_lamp') {
    const h = Math.max(lm.height || 5.2, 4.4);
    const plinth = transformPart(new THREE.CylinderGeometry(0.14, 0.20, 0.9, 6), 0, 0.45, 0);
    const pole = transformPart(new THREE.CylinderGeometry(0.07, 0.12, h - 0.9, 6), 0, 0.9 + (h - 0.9) * 0.5, 0);
    const arm = transformPart(new THREE.BoxGeometry(0.10, 0.10, 1.05), 0, h - 0.12, 0.48);
    const head = transformPart(new THREE.BoxGeometry(0.28, 0.14, 0.48), 0, h - 0.18, 0.92);
    return emitSingle([plinth, pole, arm, head], 'lamp');
  }

  if (t === 'bicycle_parking') {
    const rail = transformPart(new THREE.BoxGeometry(2.3, 0.07, 1.25), 0, 0.035, 0);
    const hoop1 = transformPart(new THREE.BoxGeometry(0.09, 0.86, 1.10), -0.8, 0.46, 0);
    const hoop2 = transformPart(new THREE.BoxGeometry(0.09, 0.86, 1.10), 0, 0.46, 0);
    const hoop3 = transformPart(new THREE.BoxGeometry(0.09, 0.86, 1.10), 0.8, 0.46, 0);
    return emitSingle([rail, hoop1, hoop2, hoop3], 'metal');
  }

  if (t === 'fountain') {
    const basin = transformPart(new THREE.CylinderGeometry(1.4, 1.3, 0.46, 10), 0, 0.23, 0);
    const bowl = transformPart(new THREE.CylinderGeometry(0.75, 0.56, 0.34, 8), 0, 0.88, 0);
    const spout = transformPart(new THREE.CylinderGeometry(0.18, 0.30, 1.6, 8), 0, 0.92, 0);
    return emitSingle([basin, bowl, spout], 'stone');
  }

  if (t === 'shelter') {
    const postL = transformPart(new THREE.BoxGeometry(0.14, 2.35, 0.14), -1.3, 1.175, -0.55);
    const postR = transformPart(new THREE.BoxGeometry(0.14, 2.35, 0.14), 1.3, 1.175, -0.55);
    const backWall = transformPart(new THREE.BoxGeometry(2.5, 1.85, 0.08), 0, 1.15, -0.55);
    const roof = transformPart(new THREE.BoxGeometry(3.0, 0.16, 1.6), 0, 2.40, 0);
    const bench = transformPart(new THREE.BoxGeometry(1.9, 0.10, 0.42), 0, 0.48, -0.28);
    return emitSingle([postL, postR, backWall, roof, bench], 'metal');
  }

  if (t === 'information') {
    const infoType = String(lm.osmTags?.information ?? '').trim().toLowerCase();
    if (infoType === 'guidepost') {
      const post = transformPart(new THREE.CylinderGeometry(0.05, 0.06, 2.3, 6), 0, 1.15, 0);
      const arm1 = transformPart(new THREE.BoxGeometry(0.62, 0.16, 0.05), 0.28, 2.05, 0);
      const arm2 = transformPart(new THREE.BoxGeometry(0.58, 0.16, 0.05), -0.26, 1.82, 0);
      return emitSingle([post, arm1, arm2], 'wood');
    }
    const postL = transformPart(new THREE.BoxGeometry(0.09, 2.0, 0.09), -0.62, 1.0, 0);
    const postR = transformPart(new THREE.BoxGeometry(0.09, 2.0, 0.09), 0.62, 1.0, 0);
    const board = transformPart(new THREE.BoxGeometry(1.25, 0.95, 0.10), 0, 1.42, 0);
    return emitSingle([postL, postR, board], 'wood');
  }

  if (t === 'fire_hydrant') {
    const body = transformPart(new THREE.CylinderGeometry(0.14, 0.17, 0.72, 6), 0, 0.36, 0);
    const cap = transformPart(new THREE.CylinderGeometry(0.08, 0.16, 0.14, 6), 0, 0.79, 0);
    const nozzles = transformPart(new THREE.BoxGeometry(0.40, 0.12, 0.12), 0, 0.56, 0);
    return emitSingle([body, cap, nozzles], 'signal');
  }

  if (t === 'flagpole') {
    const h = Math.max(3.5, Math.min(lm.height || 7.5, 22.0));
    const pole = transformPart(new THREE.CylinderGeometry(0.04, 0.08, h, 6), 0, h * 0.5, 0);
    const flag = transformPart(new THREE.BoxGeometry(1.25, 0.75, 0.03), 0.65, h - 0.55, 0);
    return emitSingle([pole, flag], 'metal');
  }

  if (t === 'surveillance') {
    const h = Math.max(2.4, Math.min(lm.height || 3.4, 6.0));
    const pole = transformPart(new THREE.CylinderGeometry(0.04, 0.06, h, 6), 0, h * 0.5, 0);
    const cam = transformPart(new THREE.BoxGeometry(0.18, 0.18, 0.32), 0, h - 0.10, 0.16);
    return emitSingle([pole, cam], 'metal');
  }

  // Default: post_box / vending_machine / parcel_locker / telephone / clock / charging_station
  const h = Math.max(1.1, Math.min(lm.height || 1.45, 3.6));
  const body = transformPart(new THREE.BoxGeometry(0.74, h * 0.88, 0.62), 0, h * 0.44, 0);
  const cap = transformPart(new THREE.CylinderGeometry(0.38, 0.42, h * 0.14, 6), 0, h * 0.95, 0);
  return emitSingle([body, cap], 'lamp');
}
