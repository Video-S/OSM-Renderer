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
import type { RegionalVectorFeature } from './RegionalVectorMapContract';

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
 * Converts a decoded `RVMAP1` `RegionalVectorFeature` (already in EPSG:25832 UTM meters)
 * into an OpenLayers `Feature` while preserving stable OSM identity and provenance metadata.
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
    tags: feat.tags ?? null,
    nonAuthoritativeDisplayGeometry: true,
  });
  return olFeature;
}
