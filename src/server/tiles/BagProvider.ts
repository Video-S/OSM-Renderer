import { DatabaseSync } from 'node:sqlite';
import { inflateSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { openSync, readSync, closeSync } from 'node:fs';
import pc from 'polygon-clipping';
import type { BuildingFeature as B } from '../../types/MapFeature';
import { boxesOverlap2D, computeRingBBox, type StudyGridSpec } from '../../world/tiling/TileGrid';
import type { BuildingShell } from '../../world/BuildingShell';
import { isPart } from '../../world/BuildingVolumes';

type Polygon = B['footprint'];
const policy = '3dbag-v3';
type Row = {
  outline: Polygon;
  reason?: string;
  attempts: Record<string, string>;
  mesh?: Record<string, number[]>;
  height: number;
  lod: BuildingShell['lod'];
  quality: { b3_h_maaiveld: number };
};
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

export function selectShell(row: Row, footprint: Polygon, E: number, N: number) {
  const groundNAP = row.quality.b3_h_maaiveld;
  if (
    !row.mesh ||
    !['2.2', '1.3', '1.2'].includes(row.lod) ||
    !Number.isFinite(groundNAP) ||
    !(row.height > 0 && row.height < 1000)
  )
    throw Error('invalid-shell');
  const outline: Polygon = row.outline.map((r) => r.map(([x, z]) => [x - E, z + N]));
  const a = measure(footprint),
    b = measure(outline),
    intersection = common(footprint, outline);
  if (!(
    intersection / (a.area + b.area - intersection) >= 0.9 && Math.hypot(a.x - b.x, a.z - b.z) <= 1
  ))
    throw Error('disagreement');
  // Keep the entire replacement inside the OSM query collar, including roof overhangs.
  const xs = footprint[0].map((p) => p[0]),
    zs = footprint[0].map((p) => p[1]);
  const x0 = Math.min(...xs) - 2,
    x1 = Math.max(...xs) + 2,
    z0 = Math.min(...zs) - 2,
    z1 = Math.max(...zs) + 2;
  function local(pos: number[]) {
    if (!pos.length || pos.length % 9) throw Error('invalid-faces');
    const p = pos.map((n, i) => n + (i % 3 === 0 ? -E : i % 3 === 2 ? N : 0));
    for (let i = 0; i < p.length; i += 3) {
      const x = p[i],
        y = p[i + 1],
        z = p[i + 2];
      if (!(x >= x0 && x <= x1 && z >= z0 && z <= z1 && y >= -0.05 && y <= row.height))
        throw Error('outside-envelope');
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
  return { shell, outline };
}

export class BagProvider {
  private db: DatabaseSync;
  readonly identity: string;
  readonly provenance;
  constructor(file: string, osmSha: string, context: number) {
    this.db = new DatabaseSync(file, { readOnly: true });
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
      this.identity = policy + '-' + sha(file) + '-' + context;
      this.provenance = {
        identity: this.identity,
        info,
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
  apply(all: B[], resolved: B[], grid: StudyGridSpec) {
    const { originEasting: E, originNorthing: N } = grid.projection;
    const [west, south, east, north] = this.provenance.info.manifest.bounds;
    const { minEasting, minNorthing, maxEasting, maxNorthing } = grid.studyUtmBounds;
    if (minEasting < west || minNorthing < south || maxEasting > east || maxNorthing > north)
      throw Error('Shard extends beyond the screened 3DBAG study bounds');
    const q = this.db.prepare('select status,payload from buildings where id=?');
    const duplicate = this.db.prepare('select 1 from ambiguous where id=?');
    const active = new Set(resolved);
    const claims = new Map<string, number>();
    const components = new Map<string, number>();
    const parents = new Set<string>();
    const bins = new Map<string, B[]>();
    function cells(p: Polygon) {
      const xs = p[0].map((t) => t[0]),
        zs = p[0].map((t) => t[1]),
        keys: string[] = [];
      for (
        let x = Math.floor((Math.min(...xs) - 3) / 40);
        x <= Math.floor((Math.max(...xs) + 3) / 40);
        x++
      )
        for (
          let z = Math.floor((Math.min(...zs) - 3) / 40);
          z <= Math.floor((Math.max(...zs) + 3) / 40);
          z++
        )
          keys.push(x + ',' + z);
      return keys;
    }
    for (const b of all) {
      const ref = String(b.osmTags?.['ref:bag']);
      claims.set(ref, (claims.get(ref) ?? 0) + 1);
      const id = b.sourceFeatureId ?? b.id;
      components.set(id, (components.get(id) ?? 0) + 1);
      if (b.parentId) parents.add(b.parentId);
      for (const k of cells(b.footprint)) {
        if (!bins.has(k)) bins.set(k, []);
        bins.get(k)!.push(b);
      }
    }
    const audit = [];
    for (const b of all) {
      if (b.parentId) continue;
      // The untrimmed context participates in ownership and neighbour tests only.
      // selectShell refuses geometry extending more than 2 m beyond this box.
      const bounds = computeRingBBox(b.footprint);
      if (!bounds || !boxesOverlap2D(bounds, grid.studyLocalBounds, 2)) continue;
      const tags = b.osmTags ?? {},
        ref = String(tags['ref:bag'] ?? ''),
        id = b.sourceFeatureId ?? b.id;
      const m = measure(b.footprint);
      let reason = '',
        attempts: Record<string, string> = {};
      if (
        !active.has(b) ||
        parents.has(id) ||
        isPart(tags) ||
        tags._outlineRelations ||
        components.get(id) !== 1
      )
        reason = 'group';
      else if (
        b.isRoofOnly ||
        b.minHeight ||
        ['roof', 'carport', 'canopy', 'grandstand', 'shelter'].includes(b.buildingType)
      )
        reason = 'open-or-elevated';
      else if (!/^[0-9]{16}$/.test(ref)) reason = 'no-single-id';
      else if (claims.get(ref) !== 1 || duplicate.get(ref)) reason = 'ambiguous';
      else {
        const record = q.get(ref);
        if (!record) reason = 'unavailable';
        else if (record.status === 'duplicate') reason = 'duplicate';
        else
          try {
            const row: Row = JSON.parse(inflateSync(record.payload as Uint8Array).toString());
            attempts = row.attempts;
            if (row.reason) reason = row.reason;
            else {
              const { shell, outline } = selectShell(row, b.footprint, E, N);
              const near = new Set(cells(outline).flatMap((k) => bins.get(k) ?? []));
              for (const other of near) {
                if (other === b) continue;
                const overlap = common(outline, other.footprint);
                if (
                  overlap > 0.05 &&
                  (isPart(other.osmTags ?? {}) ||
                    overlap > common(b.footprint, other.footprint) + 0.05)
                ) {
                  reason = 'neighbour';
                  break;
                }
              }
              if (!reason) b.importedShell = shell;
            }
          } catch (err) {
            reason =
              err instanceof Error && ['disagreement', 'outside-envelope'].includes(err.message)
                ? err.message
                : 'invalid-shell';
          }
      }
      audit.push({
        id,
        component: b.id,
        ref,
        area: m.area,
        e: E + m.x,
        n: N - m.z,
        source: b.importedShell?.lod ?? 'osm',
        reason,
        attempts,
      });
    }
    return audit;
  }
}
