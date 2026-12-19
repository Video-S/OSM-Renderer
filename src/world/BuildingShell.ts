import * as T from 'three';

/** Complete offline shell in shard coordinates. Never required by a streaming client. */
export interface BuildingShell {
  lod: '2.2' | '1.3' | '1.2';
  height: number;
  groundNAP: number;
  roof: number[];
  wall: number[];
  ground: number[];
  /** Member building:part source IDs replaced when substituting an entire OSM building group. */
  replacedPartIds?: string[];
  /** True when conservative geometric regularization adjusted this shell. */
  regularized?: boolean;
  /** Exact XZ bounding box of the imported shell vertices in shard-local coordinates. */
  boundsXZ?: { minX: number; maxX: number; minZ: number; maxZ: number };
}

export function buildImportedShell(s: BuildingShell) {
  const g = new T.BufferGeometry();
  const caps = s.roof.length + s.ground.length;
  // Do not quantize before intersecting steep roof triangles with shard boundaries.
  // Opposite shard origins otherwise produce different interpolated heights.
  const p = new T.BufferAttribute(new Float64Array(s.roof.concat(s.ground, s.wall)), 3);
  g.setAttribute('position', p);
  g.setAttribute('uv', new T.BufferAttribute(new Float32Array(p.count * 2), 2));
  g.addGroup(0, caps / 3, 0);
  g.addGroup(caps / 3, s.wall.length / 3, 1);
  g.computeVertexNormals();
  return g;
}
