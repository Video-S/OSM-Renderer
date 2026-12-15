import type { DatabaseSync } from 'node:sqlite';
import { roofTypes } from '../../world/BuildingVolumes';

type Point = [number, number];
/** Separate strict crossings from the existing near-reversal guard. */
export function ringEvidence(points: Point[]) {
  const r = points.filter(
    ([x, y], i) => !i || Math.hypot(x - points[i - 1][0], y - points[i - 1][1]) > 1e-4,
  );
  if (r.length > 1 && Math.hypot(r[0][0] - r.at(-1)![0], r[0][1] - r.at(-1)![1]) <= 1e-4) r.pop();
  const cross = ([x, y]: Point, [a, b]: Point, [u, v]: Point) => (a - x) * (v - y) - (b - y) * (u - x);
  let reversal = false;
  for (let i = 0; i < r.length; i++) {
    const a = r[i],
      b = r[(i + 1) % r.length],
      prev = r[(i + r.length - 1) % r.length];
    const x = a[0] - prev[0],
      y = a[1] - prev[1],
      u = b[0] - a[0],
      v = b[1] - a[1];
    if (x * u + y * v < -0.995 * Math.hypot(x, y) * Math.hypot(u, v)) reversal = true;
    for (let j = i + 2; j < r.length; j++) {
      if (i === 0 && j === r.length - 1) continue;
      const c = r[j],
        d = r[(j + 1) % r.length];
      if (cross(a, b, c) * cross(a, b, d) < 0 && cross(c, d, a) * cross(c, d, b) < 0)
        return 'properCrossing';
    }
  }
  return reversal ? 'nearReversal' : 'other';
}

/** Only re-read flagged source ways. Local metre scaling preserves raw segment crossings. */
export function sourceRings(db: DatabaseSync, id: string) {
  const [kind, num] = id.split('/');
  const row =
    kind === 'relation'
      ? db.prepare('SELECT members_json FROM relations WHERE id=?').get(Number(num))
      : undefined;
  const ids: number[] =
    kind === 'way'
      ? [Number(num)]
      : JSON.parse(String(row?.members_json ?? '[]'))
          .filter((m: any) => m.type === 'way' && (!m.role || m.role === 'outer'))
          .map((m: any) => m.ref);
  const nodes = db.prepare(
    'SELECT n.lon,n.lat FROM ways w, json_each(w.refs_json) r LEFT JOIN nodes n ON n.id=r.value WHERE w.id=? ORDER BY r.key',
  );
  return ids.map((way) => {
    const coords = nodes.all(way);
    if (!coords.length || coords.some((p) => p.lon == null || p.lat == null))
      return { way, status: 'missingNodes' };
    const { lon, lat } = coords[0];
    if (lon !== coords.at(-1)?.lon || lat !== coords.at(-1)?.lat) return { way, status: 'openMember' };
    const scale = Math.cos((Number(lat) * Math.PI) / 180);
    const status = ringEvidence(
      coords.map((p) => [
        (Number(p.lon) - Number(lon)) * 111320 * scale,
        (Number(p.lat) - Number(lat)) * 111320,
      ]),
    );
    return { way, status };
  });
}

export function roofOutcome(request: string, actual: string, plan?: string) {
  if (!actual) return 'unknown';
  if (request === actual) return 'emitted';
  if (!roofTypes.includes(request)) return 'unsupportedShape';
  if (!plan) return 'unverified';
  if (plan === 'flat' && request !== 'flat') return 'invalidDimensions';
  return plan === request && actual === 'flat' ? 'geometryFallback' : 'unexpected';
}
