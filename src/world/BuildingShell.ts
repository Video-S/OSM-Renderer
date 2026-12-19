import * as T from 'three';

export interface BoundsXZ {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
}

/** Complete offline shell in shard coordinates. Never required by a streaming client. */
export interface BuildingShell {
  lod: '2.2' | '1.3' | '1.2';
  height: number;
  groundNAP: number;
  roof: number[];
  wall: number[];
  ground: number[];
  /** Unmodified reconstructed physical footprint rings (outer + optional holes) in shard-local meters. */
  outline?: [number, number][][];
  /** Member building:part source IDs replaced when substituting an entire OSM building group. */
  replacedPartIds?: string[];
  /** Verified OSM node IDs from replaced member building:part outer rings for entrance association. */
  replacedPartOsmNodeIds?: string[];
  /** True when conservative geometric regularization adjusted this shell. */
  regularized?: boolean;
  /** Exact XZ bounding box of the imported shell vertices in shard-local coordinates. */
  boundsXZ?: BoundsXZ;
}

/**
 * Authoritative resolved physical geometry contract for a building (ADR-0023 / TKT-056).
 *
 * Downstream consumers (tile slicing, bounds, entrance attachment, and future collision or
 * navigation obstacle extraction) consume this representation without coupling to OSM
 * procedural assumptions or 3DBAG mesh internals.
 */
export interface ResolvedBuildingPhysics {
  provider: '3dbag' | 'osm';
  providerLod?: BuildingShell['lod'];
  /** Resolved physical footprint (outer ring + optional courtyard holes) in local meters [x, z]. */
  footprint: [number, number][][];
  minHeight: number;
  height: number;
  /** Exact XZ bounding box of the resolved physical solid in local meters. */
  boundsXZ: BoundsXZ;
  /** Logical OSM source feature ID (e.g. `way/123` or `relation/456`). */
  sourceFeatureId: string;
  /** Constituent OSM part source feature IDs absorbed into this physical solid, if any. */
  constituentSourceIds?: string[];
  /** Provider-specific identity (e.g. normalized 16-digit BAG Pand ID) when externally reconstructed. */
  providerIdentity?: string;
}

export function computeFootprintBoundsXZ(rings: [number, number][][]): BoundsXZ | null {
  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (const ring of rings) {
    for (const [x, z] of ring) {
      if (!Number.isFinite(x) || !Number.isFinite(z)) continue;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (z < minZ) minZ = z;
      if (z > maxZ) maxZ = z;
    }
  }
  if (!Number.isFinite(minX)) return null;
  return { minX, maxX, minZ, maxZ };
}

export function createResolvedBuildingPhysics(params: {
  provider: '3dbag' | 'osm';
  providerLod?: BuildingShell['lod'];
  footprint: [number, number][][];
  minHeight: number;
  height: number;
  boundsXZ?: BoundsXZ;
  sourceFeatureId: string;
  constituentSourceIds?: string[];
  providerIdentity?: string;
}): ResolvedBuildingPhysics | undefined {
  const bounds = params.boundsXZ ?? computeFootprintBoundsXZ(params.footprint);
  if (!bounds) return undefined;
  return {
    provider: params.provider,
    ...(params.providerLod ? { providerLod: params.providerLod } : {}),
    footprint: params.footprint,
    minHeight: params.minHeight,
    height: params.height,
    boundsXZ: bounds,
    sourceFeatureId: params.sourceFeatureId,
    ...(params.constituentSourceIds && params.constituentSourceIds.length > 0
      ? { constituentSourceIds: params.constituentSourceIds }
      : {}),
    ...(params.providerIdentity ? { providerIdentity: params.providerIdentity } : {}),
  };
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
