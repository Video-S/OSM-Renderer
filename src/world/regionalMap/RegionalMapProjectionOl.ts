import Feature from 'ol/Feature.js';
import Point from 'ol/geom/Point.js';
import LineString from 'ol/geom/LineString.js';
import Polygon from 'ol/geom/Polygon.js';
import MultiPolygon from 'ol/geom/MultiPolygon.js';
import type Geometry from 'ol/geom/Geometry.js';
import { addCoordinateTransforms, addProjection, get as getProjection } from 'ol/proj.js';
import Projection from 'ol/proj/Projection.js';
import {
  EPSG_25832_CODE,
  geoToUtm32N,
  utm32NToGeo,
} from '../tiling/RegionalProjection';
import {
  RVMAP_FORMAT_ID,
  isSupportedRvmapSchemaVersion,
  type EncodedRegionalVectorLayerPayload,
  type RegionalOsmElementType,
  type RegionalVectorFeature,
} from './RegionalVectorMapContract';

let registered = false;

/**
 * Registers ETRS89 / UTM Zone 32N (`EPSG:25832`) directly in OpenLayers using the
 * repository's existing 4th-order Krüger/Karney transforms (`RegionalProjection.ts`).
 *
 * Requires zero `proj4` dependency and preserves sub-millimeter coordinate parity
 * with the baked 3D renderer's UTM grid (`RegionalProjection` / `TileGrid`).
 */
export function ensureUtm32NOlProjection(): Projection {
  const existing = getProjection(EPSG_25832_CODE);
  if (existing && registered) {
    return existing;
  }

  const utmProj = new Projection({
    code: EPSG_25832_CODE,
    units: 'm',
    axisOrientation: 'enu',
    // Generous UTM Zone 32N extent covering Netherlands / Overijssel / Twente
    extent: [166_021.44, 0.0, 833_978.56, 9_329_005.18],
  });

  addProjection(utmProj);
  addCoordinateTransforms(
    'EPSG:4326',
    utmProj,
    (coord) => geoToUtm32N(coord[0], coord[1]),
    (coord) => utm32NToGeo(coord[0], coord[1])
  );
  registered = true;
  return utmProj;
}

/**
 * Parses stable OSM entity type and numeric ID from an `RVMAP1` feature ID
 * (e.g. `osm:way:12345`, `osm:relation:67890:outer:1`, `osm:node:42`).
 */
export function parseOsmIdentityFromFeatureId(featureId: string): {
  osmType: RegionalOsmElementType;
  osmId: number;
} {
  const match = /^osm:(node|way|relation|synthetic):(\d+)/.exec(featureId);
  if (match) {
    return {
      osmType: match[1] as RegionalOsmElementType,
      osmId: Number(match[2]),
    };
  }
  return { osmType: 'way', osmId: 0 };
}

/**
 * Converts a decoded `RVMAP1` `RegionalVectorFeature` (already in EPSG:25832 UTM meters)
 * into an OpenLayers `Feature` while preserving stable OSM identity and provenance metadata.
 *
 * Retained for deterministic tests and the `v12_baseline` comparison mode. Production runtime
 * decoding prefers `decodeEncodedPayloadToOlFeatures(..., { compact: true })` to avoid
 * intermediate nested coordinate arrays and redundant per-feature property objects.
 */
export function regionalFeatureToOlFeature(
  feat: RegionalVectorFeature
): Feature<Geometry> {
  let geometry: Geometry;
  if (feat.geomType === 'Point') {
    geometry = new Point(feat.coords as [number, number]);
  } else if (feat.geomType === 'LineString') {
    geometry = new LineString(feat.coords as [number, number][]);
  } else if (feat.geomType === 'Polygon') {
    geometry = new Polygon(feat.coords as [number, number][][]);
  } else {
    geometry = new MultiPolygon(feat.coords as [number, number][][][]);
  }

  const olFeature = new Feature<Geometry>({ geometry });
  olFeature.setId(feat.id);
  const rawLayer = feat.tags?.layer;
  const parsedLayer =
    rawLayer !== undefined && Number.isFinite(Number(rawLayer)) ? Number(rawLayer) : null;
  olFeature.setProperties({
    featureDomain: 'static_geography',
    featureId: feat.id,
    osmType: feat.osmType,
    osmId: feat.osmId,
    layerId: feat.layerId,
    kind: feat.kind,
    name: feat.name ?? null,
    ref: feat.ref ?? null,
    rank: feat.rank,
    anchorUtm: feat.anchorUtm,
    areaSqMeters: feat.areaSqMeters ?? null,
    lengthMeters: feat.lengthMeters ?? null,
    placement: feat.tags?.placement ?? null,
    layer: parsedLayer,
    intermittent: feat.tags?.intermittent ?? null,
    tags: feat.tags ?? null,
    nonAuthoritativeDisplayGeometry: true,
  });
  return olFeature;
}

export interface DecodedOlLayerPayload {
  features: Feature<Geometry>[];
  featureCount: number;
  vertexCount: number;
}

function decodeDeltaRingIntoFlat(
  delta: readonly number[],
  originEasting: number,
  originNorthing: number,
  invScale: number,
  target: number[],
  offset: number
): number {
  let px = 0;
  let py = 0;
  let writeIdx = offset;
  const len = delta.length - (delta.length & 1);
  for (let i = 0; i < len; i += 2) {
    px += delta[i];
    py += delta[i + 1];
    target[writeIdx++] = originEasting + px * invScale;
    target[writeIdx++] = originNorthing + py * invScale;
  }
  return writeIdx;
}

function decodeOsmTypeShort(code: 'n' | 'w' | 'r' | 's'): RegionalOsmElementType {
  if (code === 'n') return 'node';
  if (code === 'w') return 'way';
  if (code === 'r') return 'relation';
  return 'synthetic';
}

/**
 * Decodes an encoded `RVMAP1` v1.2.0 layer or spatial chunk payload directly into
 * OpenLayers `Feature<Geometry>` instances using flat coordinate arrays (`'XY'` layout +
 * `ends`/`endss`) without allocating intermediate `RegionalVectorFeature` objects or
 * nested `[easting, northing]` vertex tuples.
 *
 * When `compact` is `true` (default):
 * - Uses `setProperties(props, true)` (`silent = true`) to suppress hundreds of thousands
 *   of transient OpenLayers `ObjectEvent` allocations during chunk insertion.
 * - Omits null optional properties and derivable constants (`featureDomain`, `featureId`,
 *   `nonAuthoritativeDisplayGeometry`, `osmType`, `osmId`, `anchorUtm`, `layerId`),
 *   keeping only properties actively read by `RegionalMapStyles` and click inspection.
 *   `featureId` remains stored on `feature.getId()`, `osmType`/`osmId` are parsed on
 *   click via `parseOsmIdentityFromFeatureId()`, and `anchorUtm` falls back to the
 *   geometry extent center on click.
 */
export function decodeEncodedPayloadToOlFeatures(
  payload: EncodedRegionalVectorLayerPayload,
  options?: { compact?: boolean }
): DecodedOlLayerPayload {
  if (
    !payload ||
    payload.format !== RVMAP_FORMAT_ID ||
    !isSupportedRvmapSchemaVersion(payload.schemaVersion) ||
    !Array.isArray(payload.features)
  ) {
    throw new Error(
      `Invalid RVMAP1 layer payload (format=${String(payload?.format)}, schema=${String(payload?.schemaVersion)}).`
    );
  }
  const { originEasting, originNorthing, coordScale, layerId } = payload;
  if (!Number.isFinite(coordScale) || coordScale <= 0) {
    throw new Error(`Invalid RVMAP1 coordScale: ${String(coordScale)}`);
  }

  const compact = options?.compact !== false;
  const invScale = 1 / coordScale;
  const rawFeatures = payload.features;
  const count = rawFeatures.length;
  const olFeatures: Feature<Geometry>[] = new Array(count);
  let totalVertices = 0;

  for (let i = 0; i < count; i++) {
    const f = rawFeatures[i];
    let geometry: Geometry;

    if (f.gt === 'P') {
      const arr = f.c as number[];
      geometry = new Point([
        originEasting + (arr[0] ?? 0) * invScale,
        originNorthing + (arr[1] ?? 0) * invScale,
      ]);
      totalVertices += 1;
    } else if (f.gt === 'L') {
      const delta = f.c as number[];
      const flatLen = delta.length - (delta.length & 1);
      const flat = new Array<number>(flatLen);
      decodeDeltaRingIntoFlat(delta, originEasting, originNorthing, invScale, flat, 0);
      geometry = new LineString(flat, 'XY');
      totalVertices += flatLen >> 1;
    } else if (f.gt === 'A') {
      const rings = f.c as number[][];
      let totalFlatLen = 0;
      for (let r = 0; r < rings.length; r++) {
        totalFlatLen += rings[r].length - (rings[r].length & 1);
      }
      const flat = new Array<number>(totalFlatLen);
      const ends = new Array<number>(rings.length);
      let offset = 0;
      for (let r = 0; r < rings.length; r++) {
        offset = decodeDeltaRingIntoFlat(
          rings[r],
          originEasting,
          originNorthing,
          invScale,
          flat,
          offset
        );
        ends[r] = offset;
      }
      geometry = new Polygon(flat, 'XY', ends);
      totalVertices += totalFlatLen >> 1;
    } else {
      const polys = f.c as number[][][];
      let totalFlatLen = 0;
      for (let p = 0; p < polys.length; p++) {
        const rings = polys[p];
        for (let r = 0; r < rings.length; r++) {
          totalFlatLen += rings[r].length - (rings[r].length & 1);
        }
      }
      const flat = new Array<number>(totalFlatLen);
      const endss = new Array<number[]>(polys.length);
      let offset = 0;
      for (let p = 0; p < polys.length; p++) {
        const rings = polys[p];
        const ends = new Array<number>(rings.length);
        for (let r = 0; r < rings.length; r++) {
          offset = decodeDeltaRingIntoFlat(
            rings[r],
            originEasting,
            originNorthing,
            invScale,
            flat,
            offset
          );
          ends[r] = offset;
        }
        endss[p] = ends;
      }
      geometry = new MultiPolygon(flat, 'XY', endss);
      totalVertices += totalFlatLen >> 1;
    }

    const olFeature = new Feature<Geometry>(geometry);
    olFeature.setId(f.id);

    if (compact) {
      const props: Record<string, unknown> = { kind: f.k };
      if (f.n) props.name = f.n;
      if (f.ref) props.ref = f.ref;
      if (typeof f.ar === 'number') props.areaSqMeters = f.ar;
      if (typeof f.ln === 'number') props.lengthMeters = f.ln;
      if (f.t?.placement) props.placement = f.t.placement;
      if (f.t?.intermittent) props.intermittent = f.t.intermittent;
      if (f.t?.layer !== undefined) {
        const parsedLayer = Number(f.t.layer);
        if (Number.isFinite(parsedLayer) && parsedLayer !== 0) {
          props.layer = parsedLayer;
        }
      }
      olFeature.setProperties(props, true);
    } else {
      const rawLayer = f.t?.layer;
      const parsedLayer =
        rawLayer !== undefined && Number.isFinite(Number(rawLayer)) ? Number(rawLayer) : null;
      olFeature.setProperties(
        {
          featureDomain: 'static_geography',
          featureId: f.id,
          osmType: decodeOsmTypeShort(f.ot),
          osmId: f.oid,
          layerId,
          kind: f.k,
          name: f.n ?? null,
          ref: f.ref ?? null,
          rank: f.rk,
          anchorUtm: [
            originEasting + f.a[0] * invScale,
            originNorthing + f.a[1] * invScale,
          ],
          areaSqMeters: f.ar ?? null,
          lengthMeters: f.ln ?? null,
          placement: f.t?.placement ?? null,
          layer: parsedLayer,
          intermittent: f.t?.intermittent ?? null,
          tags: f.t ?? null,
          nonAuthoritativeDisplayGeometry: true,
        },
        true
      );
    }

    olFeatures[i] = olFeature;
  }

  return {
    features: olFeatures,
    featureCount: count,
    vertexCount: totalVertices,
  };
}
