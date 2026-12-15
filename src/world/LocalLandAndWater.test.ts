import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as THREE from 'three';
import { MAP_THEMES } from '../styles/mapThemes';
import { classifyGeoJsonFeature } from './FeatureCatalogue';
import { LocalGeoJsonProvider } from './LocalGeoJsonProvider';
import {
  GeometryBuilder,
  resolveInspectedFeature,
  type FaceFeatureRange,
} from './GeometryBuilder';
import { ELEVATION_POLICY } from './ElevationPolicy';
import {
  CANONICAL_PHYSICAL_SURFACES,
  isBuriedOrNonSurfaceWaterway,
  isSurfaceExposedLinearWaterway,
  isSurfaceExposedWaterBody,
  parseWaterwayWidthMeters,
  resolveLandWaterExclusion,
  resolvePhysicalSurface,
} from './LocalLandWaterSemantics';
import { resolveAndValidatePlanarPolygons } from './PlanarLayerValidator';
import { createAlignedStudyGrid } from './tiling/TileGrid';
import {
  buildSingleSceneReference,
  buildTiledStudyScenes,
  ingestCanonicalStudyGeoJson,
} from './tiling/TiledStudyPipeline';
import { decodeTileBinary, encodeBuiltTileToBinary } from './tiling/TileBinaryCodec';
import {
  OSMTILE1_FORMAT_VERSION,
  type DecodedTilePayload,
  type TileManifestEntry,
} from './tiling/TilePackContract';
import { ThemeMaterialRegistry } from './tiling/ThemeMaterialRegistry';
import { reconstructTileSceneFromDecoded } from './tiling/TileSceneReconstructor';
import {
  bakeStudyRegionTilesToSqlite,
  disposeIngestedStudyRegionPlans,
} from '../server/tiles/OfflineHengeloTileBaker';
import { TilePackSqliteStore } from '../server/tiles/TilePackSqliteStore';
import { LocalLandWaterAudit } from '../server/osm/LocalLandWaterAudit';
import { compareMosaics, geometryCost } from '../../scripts/compare-local-building-cost';

const ORIGIN_LAT = 52.24;
const ORIGIN_LON = 6.845;

function rectLonLat(
  minX: number,
  minZ: number,
  maxX: number,
  maxZ: number,
  grid: ReturnType<typeof createAlignedStudyGrid>
): [number, number][] {
  const pts: Array<[number, number]> = [
    [minX, minZ],
    [maxX, minZ],
    [maxX, maxZ],
    [minX, maxZ],
    [minX, minZ],
  ];
  return pts.map(([x, z]) => grid.projection.toGeo(x, z));
}

function lineLonLat(
  pts: Array<[number, number]>,
  grid: ReturnType<typeof createAlignedStudyGrid>
): [number, number][] {
  return pts.map(([x, z]) => grid.projection.toGeo(x, z));
}

function collectMeshNames(group: THREE.Group): string[] {
  return group.children.map((c) => c.name).sort();
}

function countGroupTriangles(group: THREE.Group): number {
  let tris = 0;
  for (const child of group.children) {
    const mesh = child as THREE.Mesh;
    const geo = mesh.geometry;
    if (!geo) continue;
    tris += geo.index ? geo.index.count / 3 : (geo.attributes.position?.count ?? 0) / 3;
  }
  return tris;
}

test('TKT-052: previously unsupported ground cover and hydrology categories classify and render across all themes', () => {
  const grid = createAlignedStudyGrid({
    name: 'tkt052-categories',
    centerLonLat: [ORIGIN_LON, ORIGIN_LAT],
    tileSizeMeters: 512,
    cols: 2,
    rows: 2,
    collarMeters: 64,
  });

  const geojson = {
    type: 'FeatureCollection',
    features: [
      {
        type: 'Feature',
        id: 'way/101',
        properties: { id: 'way/101', natural: 'shrubbery', name: 'Park Shrubbery' },
        geometry: { type: 'Polygon', coordinates: [rectLonLat(-80, -80, -40, -40, grid)] },
      },
      {
        type: 'Feature',
        id: 'way/102',
        properties: { id: 'way/102', natural: 'fell' },
        geometry: { type: 'Polygon', coordinates: [rectLonLat(-30, -80, 10, -40, grid)] },
      },
      {
        type: 'Feature',
        id: 'way/103',
        properties: { id: 'way/103', natural: 'mud' },
        geometry: { type: 'Polygon', coordinates: [rectLonLat(20, -80, 60, -40, grid)] },
      },
      {
        type: 'Feature',
        id: 'way/104',
        properties: { id: 'way/104', leisure: 'common' },
        geometry: { type: 'Polygon', coordinates: [rectLonLat(-80, -30, -40, 10, grid)] },
      },
      {
        type: 'Feature',
        id: 'way/105',
        properties: { id: 'way/105', place: 'square', name: 'Marktplein' },
        geometry: { type: 'Polygon', coordinates: [rectLonLat(-30, -30, 10, 10, grid)] },
      },
      {
        type: 'Feature',
        id: 'way/106',
        properties: { id: 'way/106', landuse: 'static_caravan' },
        geometry: { type: 'Polygon', coordinates: [rectLonLat(20, -30, 60, 10, grid)] },
      },
      {
        type: 'Feature',
        id: 'way/107',
        properties: { id: 'way/107', landuse: 'greenhouse_horticulture' },
        geometry: { type: 'Polygon', coordinates: [rectLonLat(-80, 20, -40, 60, grid)] },
      },
      {
        type: 'Feature',
        id: 'way/108',
        properties: { id: 'way/108', waterway: 'brook', name: 'Small Brook' },
        geometry: { type: 'LineString', coordinates: lineLonLat([[-80, 80], [60, 80]], grid) },
      },
      {
        type: 'Feature',
        id: 'way/109',
        properties: { id: 'way/109', waterway: 'wadi' },
        geometry: { type: 'LineString', coordinates: lineLonLat([[-80, 95], [60, 95]], grid) },
      },
    ],
  };

  // Catalogue spot checks
  const shrubClass = classifyGeoJsonFeature({ natural: 'shrubbery' }, 'Polygon');
  assert.equal(shrubClass.category, 'park');
  assert.equal(shrubClass.subtype, 'shrubbery');
  assert.equal(shrubClass.has3DFoliage, false);

  const plazaClass = classifyGeoJsonFeature({ place: 'square' }, 'Polygon');
  assert.equal(plazaClass.category, 'landuse');
  assert.equal(plazaClass.subtype, 'plaza');

  const brookClass = classifyGeoJsonFeature({ waterway: 'brook' }, 'LineString');
  assert.equal(brookClass.category, 'water_line');
  assert.equal(brookClass.subtype, 'brook');

  const parsed = new LocalGeoJsonProvider().parseGeoJson(geojson, 'categories-test', undefined, undefined, {
    coordinateTransformer: grid.projection,
    disableRegionClipping: true,
  });

  assert.equal(parsed.parks.find((p) => p.sourceFeatureId === 'way/101')?.subtype, 'shrubbery');
  assert.equal(parsed.parks.find((p) => p.sourceFeatureId === 'way/101')?.has3DFoliage, false);
  assert.equal(parsed.parks.find((p) => p.sourceFeatureId === 'way/102')?.subtype, 'fell');
  assert.equal(parsed.landuse.find((l) => l.sourceFeatureId === 'way/105')?.landuseType, 'plaza');
  assert.equal(parsed.landuse.find((l) => l.sourceFeatureId === 'way/106')?.landuseType, 'static_caravan');
  assert.equal(parsed.landuse.find((l) => l.sourceFeatureId === 'way/107')?.landuseType, 'greenhouse_horticulture');
  assert.equal(parsed.linearWaterways.find((w) => w.sourceFeatureId === 'way/108')?.waterwayType, 'brook');
  const wadi = parsed.linearWaterways.find((w) => w.sourceFeatureId === 'way/109');
  assert.equal(wadi?.waterwayType, 'wadi');
  assert.equal(wadi?.intermittent, true);

  const builder = new GeometryBuilder();
  const built = builder.buildScene(parsed, MAP_THEMES.natural_daylight);
  try {
    const parkNames = collectMeshNames(built.parksGroup);
    assert.ok(parkNames.includes('ParkSurfaces_shrubbery'));
    assert.ok(parkNames.includes('ParkSurfaces_fell'));
    assert.ok(parkNames.includes('ParkSurfaces_mud'));
    assert.ok(parkNames.includes('ParkSurfaces_common'));
    // Shrubbery must use ground-cover representation, NOT 3D tree instances
    assert.equal(built.foliageGroup.children.length, 0);

    const landuseNames = collectMeshNames(built.landuseGroup);
    assert.ok(landuseNames.includes('Landuse_plaza'));
    assert.ok(landuseNames.includes('Landuse_static_caravan'));
    assert.ok(landuseNames.includes('Landuse_greenhouse_horticulture'));

    const waterNames = collectMeshNames(built.waterGroup);
    assert.ok(waterNames.includes('WaterSurfaces'));
    assert.ok(waterNames.includes('WaterSurfaces_intermittent'));

    // Theme switching updates all newly registered palettes cleanly across all 7 themes
    for (const theme of Object.values(MAP_THEMES)) {
      built.updateTheme(theme);
      for (const surfaceKey of CANONICAL_PHYSICAL_SURFACES) {
        assert.match(theme.surfaceColors?.[surfaceKey] ?? '', /^#[0-9a-f]{6}$/i);
      }
      assert.match(theme.intermittentWaterColor ?? '', /^#[0-9a-f]{6}$/i);
      assert.match(theme.terrainColors?.shrubbery ?? '', /^#[0-9a-f]{6}$/i);
      assert.match(theme.landuseColors.plaza ?? '', /^#[0-9a-f]{6}$/i);
    }
  } finally {
    built.dispose();
  }
});

test('TKT-052: explicit surface=* overrides visual materials, respects paved parking markings, and preserves functional provenance', () => {
  const grid = createAlignedStudyGrid({
    name: 'tkt052-surface-overrides',
    centerLonLat: [ORIGIN_LON, ORIGIN_LAT],
    tileSizeMeters: 512,
    cols: 2,
    rows: 2,
    collarMeters: 64,
  });

  // Verify canonical normalization
  assert.equal(resolvePhysicalSurface({ surface: 'paving_stones' }), 'paving_stones');
  assert.equal(resolvePhysicalSurface({ surface: 'cobblestone' }), 'paving_stones');
  assert.equal(resolvePhysicalSurface({ surface: 'tartan' }), 'clay');
  assert.equal(resolvePhysicalSurface({ surface: 'woodchips' }), 'wood');
  assert.equal(resolvePhysicalSurface({ surface: 'fine_gravel' }), 'gravel');
  assert.equal(resolvePhysicalSurface({ surface: 'artificial_turf' }), 'artificial_turf');
  assert.equal(resolvePhysicalSurface({ surface: 'unpaved' }), 'gravel');

  const geojson = {
    type: 'FeatureCollection',
    features: [
      // Clay tennis pitch
      {
        type: 'Feature',
        id: 'way/201',
        properties: { id: 'way/201', leisure: 'pitch', sport: 'tennis', surface: 'clay' },
        geometry: { type: 'Polygon', coordinates: [rectLonLat(-90, -40, -50, 0, grid)] },
      },
      // Sand playground
      {
        type: 'Feature',
        id: 'way/202',
        properties: { id: 'way/202', leisure: 'playground', surface: 'sand' },
        geometry: { type: 'Polygon', coordinates: [rectLonLat(-40, -40, 0, 0, grid)] },
      },
      // Gravel parking lot (unpaved => no painted stall stripes)
      {
        type: 'Feature',
        id: 'way/203',
        properties: { id: 'way/203', amenity: 'parking', parking: 'surface', surface: 'gravel' },
        geometry: { type: 'Polygon', coordinates: [rectLonLat(10, -40, 50, 0, grid)] },
      },
      // Adjacent unnamed asphalt parking lot overlapping slightly (must NOT union with gravel parking!)
      {
        type: 'Feature',
        id: 'way/204',
        properties: { id: 'way/204', amenity: 'parking', parking: 'surface', surface: 'asphalt' },
        geometry: { type: 'Polygon', coordinates: [rectLonLat(48, -40, 90, 0, grid)] },
      },
      // Industrial yard with explicit concrete surface inside larger residential landuse
      {
        type: 'Feature',
        id: 'way/205',
        properties: { id: 'way/205', landuse: 'residential' },
        geometry: { type: 'Polygon', coordinates: [rectLonLat(-120, 10, 120, 120, grid)] },
      },
      {
        type: 'Feature',
        id: 'way/206',
        properties: { id: 'way/206', landuse: 'industrial', surface: 'concrete' },
        geometry: { type: 'Polygon', coordinates: [rectLonLat(-30, 30, 30, 90, grid)] },
      },
    ],
  };

  const parsed = new LocalGeoJsonProvider().parseGeoJson(geojson, 'surface-test', undefined, undefined, {
    coordinateTransformer: grid.projection,
    disableRegionClipping: true,
  });

  const builder = new GeometryBuilder();
  const built = builder.buildScene(parsed, MAP_THEMES.natural_daylight);
  try {
    const parkNames = collectMeshNames(built.parksGroup);
    assert.ok(parkNames.includes('ParkSurfaces_surface_clay'));
    assert.ok(parkNames.includes('ParkSurfaces_surface_sand'));

    const landuseNames = collectMeshNames(built.landuseGroup);
    assert.ok(landuseNames.includes('Landuse_surface_gravel'));
    assert.ok(landuseNames.includes('Landuse_surface_asphalt'));
    assert.ok(landuseNames.includes('Landuse_surface_concrete'));
    assert.ok(landuseNames.includes('Landuse_residential'));

    // Parking markings must be emitted ONLY for the asphalt lot, never the gravel lot
    const parkingMarksMesh = built.landuseGroup.children.find(
      (c) => c.name === 'Parking_Markings'
    ) as THREE.Mesh | undefined;
    assert.ok(parkingMarksMesh, 'Asphalt parking lot should emit stall markings');
    const markRanges = (parkingMarksMesh.userData.faceRanges ?? []) as FaceFeatureRange[];
    const markedSourceIds = new Set(markRanges.map((r) => r.info.sourceFeatureId));
    assert.ok(markedSourceIds.has('way/204'), 'Asphalt parking lot must have stall markings');
    assert.ok(!markedSourceIds.has('way/203'), 'Gravel parking lot must not have painted stall markings');

    // Verify picking / provenance retains functional subtype under explicit surface bucket
    const clayMesh = built.parksGroup.children.find(
      (c) => c.name === 'ParkSurfaces_surface_clay'
    ) as THREE.Mesh;
    const clayInfo = resolveInspectedFeature({ object: clayMesh, faceIndex: 0 });
    assert.equal(clayInfo?.sourceFeatureId, 'way/201');
    assert.equal(clayInfo?.subtype, 'pitch');
    assert.equal(clayInfo?.primaryTag, 'leisure=pitch + sport=tennis');
    assert.equal(clayInfo?.osmTags.surface, 'clay');

    const concreteMesh = built.landuseGroup.children.find(
      (c) => c.name === 'Landuse_surface_concrete'
    ) as THREE.Mesh;
    const concreteInfo = resolveInspectedFeature({ object: concreteMesh, faceIndex: 0 });
    assert.equal(concreteInfo?.sourceFeatureId, 'way/206');
    assert.equal(concreteInfo?.subtype, 'industrial');
    assert.equal(concreteInfo?.osmTags.surface, 'concrete');

    // Planar validation report must be completely z-fighting free
    const report = built.landuseGroup.userData.planarValidationReport;
    assert.equal(report.isValid, true);
    assert.ok(report.maxResidualFillOverlapSqMeters <= 1e-4);
  } finally {
    built.dispose();
  }
});

test('TKT-052: physical ground cover outranks broad functional areas and preserves multipolygon holes without z-fighting', () => {
  const grid = createAlignedStudyGrid({
    name: 'tkt052-nesting-holes',
    centerLonLat: [ORIGIN_LON, ORIGIN_LAT],
    tileSizeMeters: 512,
    cols: 2,
    rows: 2,
    collarMeters: 64,
  });

  // Functional park partially overlapping physical forest + shrubbery + lake with island + forest with clearing
  const geojson = {
    type: 'FeatureCollection',
    features: [
      {
        type: 'Feature',
        id: 'way/301',
        properties: { id: 'way/301', landuse: 'residential' },
        geometry: { type: 'Polygon', coordinates: [rectLonLat(-160, -160, 160, 160, grid)] },
      },
      {
        type: 'Feature',
        id: 'way/302',
        properties: { id: 'way/302', leisure: 'park', name: 'City Park' },
        geometry: { type: 'Polygon', coordinates: [rectLonLat(-100, -100, 60, 100, grid)] },
      },
      // Forest partially overlaps park boundary (extends to x=110) AND has an interior clearing hole
      {
        type: 'Feature',
        id: 'relation/303',
        properties: { id: 'relation/303', landuse: 'forest', leaf_type: 'broadleaved' },
        geometry: {
          type: 'Polygon',
          coordinates: [
            rectLonLat(0, -80, 110, 80, grid),
            rectLonLat(30, -30, 80, 30, grid),
          ],
        },
      },
      // Shrubbery inside the park
      {
        type: 'Feature',
        id: 'way/304',
        properties: { id: 'way/304', natural: 'shrubbery' },
        geometry: { type: 'Polygon', coordinates: [rectLonLat(-80, -80, -30, -30, grid)] },
      },
      // Lake with island hole AND an extra malformed sliver hole that sanitizer must drop safely
      {
        type: 'Feature',
        id: 'relation/305',
        properties: { id: 'relation/305', natural: 'water', water: 'lake' },
        geometry: {
          type: 'Polygon',
          coordinates: [
            rectLonLat(-90, 10, -10, 90, grid),
            rectLonLat(-65, 35, -35, 65, grid), // valid island hole
            [
              grid.projection.toGeo(-20, 20),
              grid.projection.toGeo(-20, 20),
              grid.projection.toGeo(-20, 20),
            ], // degenerate sliver hole
          ],
        },
      },
      // Meadow on the island inside the lake hole
      {
        type: 'Feature',
        id: 'way/306',
        properties: { id: 'way/306', landuse: 'meadow' },
        geometry: { type: 'Polygon', coordinates: [rectLonLat(-65, 35, -35, 65, grid)] },
      },
    ],
  };

  const parsed = new LocalGeoJsonProvider().parseGeoJson(geojson, 'nesting-test', undefined, undefined, {
    coordinateTransformer: grid.projection,
    disableRegionClipping: true,
  });

  // Malformed sliver hole dropped, valid island hole kept (outer + 1 valid hole = 2 rings)
  const lake = parsed.waterBodies.find((w) => w.sourceFeatureId === 'relation/305');
  assert.ok(lake);
  assert.equal(lake.polygon.length, 2);

  const { resolvedById, report } = resolveAndValidatePlanarPolygons(
    parsed.landuse,
    parsed.parks,
    parsed.waterBodies,
    parsed.linearWaterways
  );

  assert.equal(report.isValid, true);
  assert.equal(report.violations.length, 0);
  assert.ok(report.maxResidualFillOverlapSqMeters <= 1e-4);

  const parkResolved = resolvedById.get(parsed.parks.find((p) => p.sourceFeatureId === 'way/302')!.id)!;
  const forestResolved = resolvedById.get(parsed.parks.find((p) => p.sourceFeatureId === 'relation/303')!.id)!;
  const shrubResolved = resolvedById.get(parsed.parks.find((p) => p.sourceFeatureId === 'way/304')!.id)!;
  const meadowIslandResolved = resolvedById.get(parsed.parks.find((p) => p.sourceFeatureId === 'way/306')!.id)!;

  // Physical forest must NOT be chopped by functional park
  assert.ok(
    parkResolved.higherOverlappingIds.includes(forestResolved.id),
    'Physical forest should outrank broad functional park in partial overlap'
  );
  assert.ok(
    parkResolved.higherOverlappingIds.includes(shrubResolved.id),
    'Physical shrubbery should carve out functional park'
  );
  // Uniform physical ground-cover elevation (+0.025m) — no artificial staircase
  assert.equal(parkResolved.elevationY, ELEVATION_POLICY.GROUND_COVER_SURFACE);
  assert.equal(forestResolved.elevationY, ELEVATION_POLICY.GROUND_COVER_SURFACE);
  assert.equal(shrubResolved.elevationY, ELEVATION_POLICY.GROUND_COVER_SURFACE);
  assert.ok(meadowIslandResolved.resolvedArea > 800, 'Island meadow inside lake hole must survive intact');

  // Verify forest clearing receives ZERO procedural 3D trees
  const builder = new GeometryBuilder();
  const built = builder.buildScene(parsed, MAP_THEMES.natural_daylight);
  try {
    const tmpMatrix = new THREE.Matrix4();
    const tmpPos = new THREE.Vector3();
    for (const child of built.foliageGroup.children) {
      const inst = child as THREE.InstancedMesh;
      if (!inst.isInstancedMesh) continue;
      for (let i = 0; i < inst.count; i++) {
        inst.getMatrixAt(i, tmpMatrix);
        tmpPos.setFromMatrixPosition(tmpMatrix);
        const inClearing =
          tmpPos.x > 30.1 && tmpPos.x < 79.9 && tmpPos.z > -29.9 && tmpPos.z < 29.9;
        assert.equal(inClearing, false, `Tree placed inside forest clearing hole at (${tmpPos.x}, ${tmpPos.z})`);
      }
    }
  } finally {
    built.dispose();
  }
});

test('TKT-052: surface hydrology filters buried culverts, keeps open-air layer=-1 streams, parses widths, and deduplicates river-in-waterbody coplanarity', () => {
  // Unit checks for width parsing & visibility semantics
  assert.deepEqual(parseWaterwayWidthMeters({ width: '12.5 m' }, 'river'), {
    width: 12.5,
    source: 'explicit_width',
  });
  assert.deepEqual(parseWaterwayWidthMeters({ width: '250 cm' }, 'ditch'), {
    width: 2.5,
    source: 'explicit_width',
  });
  assert.deepEqual(parseWaterwayWidthMeters({ est_width: '8' }, 'canal'), {
    width: 8,
    source: 'estimated_width',
  });
  assert.deepEqual(parseWaterwayWidthMeters({ width: 'not-a-number' }, 'ditch'), {
    width: 2.0,
    source: 'default',
  });
  assert.equal(isBuriedOrNonSurfaceWaterway({ waterway: 'ditch', tunnel: 'culvert' }), true);
  assert.equal(isBuriedOrNonSurfaceWaterway({ waterway: 'culvert' }), true);
  assert.equal(isBuriedOrNonSurfaceWaterway({ waterway: 'stream', covered: 'yes' }), true);
  assert.equal(isBuriedOrNonSurfaceWaterway({ waterway: 'stream', location: 'underground' }), true);
  assert.equal(isBuriedOrNonSurfaceWaterway({ waterway: 'stream', layer: '-1' }), false);

  const grid = createAlignedStudyGrid({
    name: 'tkt052-hydrology',
    centerLonLat: [ORIGIN_LON, ORIGIN_LAT],
    tileSizeMeters: 512,
    cols: 2,
    rows: 2,
    collarMeters: 64,
  });

  const geojson = {
    type: 'FeatureCollection',
    features: [
      // Buried culvert — MUST NOT render on surface
      {
        type: 'Feature',
        id: 'way/401',
        properties: { id: 'way/401', waterway: 'ditch', tunnel: 'culvert', layer: '-1' },
        geometry: { type: 'LineString', coordinates: lineLonLat([[-100, -80], [-20, -80]], grid) },
      },
      // Open-air stream under bridge (layer=-1, NO tunnel/covered) — MUST render on surface
      {
        type: 'Feature',
        id: 'way/402',
        properties: { id: 'way/402', waterway: 'stream', layer: '-1', width: '4 m' },
        geometry: { type: 'LineString', coordinates: lineLonLat([[-100, -40], [-20, -40]], grid) },
      },
      // Riverbank water polygon + centerline river running inside it (must be fully superseded — 0 coplanar overlap)
      {
        type: 'Feature',
        id: 'way/403',
        properties: { id: 'way/403', natural: 'water', water: 'river' },
        geometry: { type: 'Polygon', coordinates: [rectLonLat(-100, 0, 100, 40, grid)] },
      },
      {
        type: 'Feature',
        id: 'way/404',
        properties: { id: 'way/404', waterway: 'river', width: '10' },
        geometry: { type: 'LineString', coordinates: lineLonLat([[-90, 20], [90, 20]], grid) },
      },
      // Partially overlapping canal leaving the water body (clipped to exterior segment only)
      {
        type: 'Feature',
        id: 'way/405',
        properties: { id: 'way/405', waterway: 'canal', width: '8' },
        geometry: { type: 'LineString', coordinates: lineLonLat([[0, 20], [0, 90]], grid) },
      },
      // Intermittent pond
      {
        type: 'Feature',
        id: 'way/406',
        properties: { id: 'way/406', natural: 'water', water: 'pond', intermittent: 'yes' },
        geometry: { type: 'Polygon', coordinates: [rectLonLat(30, -90, 80, -40, grid)] },
      },
      // Underground cistern/reservoir (must NOT appear as exposed surface water)
      {
        type: 'Feature',
        id: 'way/407',
        properties: { id: 'way/407', natural: 'water', covered: 'yes', location: 'underground' },
        geometry: { type: 'Polygon', coordinates: [rectLonLat(40, 50, 90, 90, grid)] },
      },
    ],
  };

  const parsed = new LocalGeoJsonProvider().parseGeoJson(geojson, 'hydro-test', undefined, undefined, {
    coordinateTransformer: grid.projection,
    disableRegionClipping: true,
  });

  const culvert = parsed.linearWaterways.find((w) => w.sourceFeatureId === 'way/401');
  assert.ok(culvert);
  assert.equal(isSurfaceExposedLinearWaterway(culvert), false);

  const underBridgeStream = parsed.linearWaterways.find((w) => w.sourceFeatureId === 'way/402');
  assert.ok(underBridgeStream);
  assert.equal(isSurfaceExposedLinearWaterway(underBridgeStream), true);
  assert.equal(underBridgeStream.width, 4);
  assert.equal(underBridgeStream.widthSource, 'explicit_width');

  const cistern = parsed.waterBodies.find((w) => w.sourceFeatureId === 'way/407');
  if (cistern) {
    assert.equal(isSurfaceExposedWaterBody(cistern), false);
  }

  const { resolvedLinearWaterwaysById, report } = resolveAndValidatePlanarPolygons(
    parsed.landuse,
    parsed.parks,
    parsed.waterBodies,
    parsed.linearWaterways
  );
  assert.equal(report.isValid, true);

  const riverCenterline = parsed.linearWaterways.find((w) => w.sourceFeatureId === 'way/404')!;
  const resolvedRiver = resolvedLinearWaterwaysById.get(riverCenterline.id);
  assert.equal(resolvedRiver?.clippedAgainstWaterBodies, true);
  assert.equal(resolvedRiver?.fullySupersededByWaterBody, true);

  const canal = parsed.linearWaterways.find((w) => w.sourceFeatureId === 'way/405')!;
  const resolvedCanal = resolvedLinearWaterwaysById.get(canal.id);
  assert.equal(resolvedCanal?.clippedAgainstWaterBodies, true);
  assert.equal(resolvedCanal?.fullySupersededByWaterBody, false);
  assert.ok((resolvedCanal?.resolvedMultiPolygon.length ?? 0) > 0);

  const builder = new GeometryBuilder();
  const built = builder.buildScene(parsed, MAP_THEMES.natural_daylight);
  try {
    const waterMesh = built.waterGroup.children.find(
      (c) => c.name === 'WaterSurfaces'
    ) as THREE.Mesh;
    assert.ok(waterMesh);
    const waterRanges = (waterMesh.userData.faceRanges ?? []) as FaceFeatureRange[];
    const renderedIds = new Set(waterRanges.map((r) => r.info.sourceFeatureId));
    assert.ok(!renderedIds.has('way/401'), 'Buried culvert must not emit surface mesh');
    assert.ok(renderedIds.has('way/402'), 'Open-air layer=-1 stream under bridge must emit surface mesh');
    assert.ok(renderedIds.has('way/403'), 'River water polygon must emit surface mesh');
    assert.ok(!renderedIds.has('way/404'), 'Fully superseded river centerline must not emit duplicate coplanar mesh');
    assert.ok(renderedIds.has('way/405'), 'Partially exterior canal must emit clipped residual mesh');
    assert.ok(!renderedIds.has('way/407'), 'Underground water body must not emit surface mesh');

    const interMesh = built.waterGroup.children.find(
      (c) => c.name === 'WaterSurfaces_intermittent'
    ) as THREE.Mesh;
    assert.ok(interMesh, 'Intermittent pond must emit WaterSurfaces_intermittent');
    const interIds = new Set(
      ((interMesh.userData.faceRanges ?? []) as FaceFeatureRange[]).map((r) => r.info.sourceFeatureId)
    );
    assert.ok(interIds.has('way/406'));
  } finally {
    built.dispose();
  }
});

test('TKT-052: non-surface parking and non-physical lifecycle tags are intentionally excluded', () => {
  assert.equal(resolveLandWaterExclusion({ amenity: 'parking', parking: 'multi-storey' }, 'Polygon').excluded, true);
  assert.equal(resolveLandWaterExclusion({ amenity: 'parking', parking: 'underground' }, 'Polygon').excluded, true);
  assert.equal(resolveLandWaterExclusion({ amenity: 'parking', parking: 'rooftop' }, 'Polygon').excluded, true);
  assert.equal(resolveLandWaterExclusion({ amenity: 'parking', parking: 'carports' }, 'Polygon').excluded, true);
  assert.equal(resolveLandWaterExclusion({ leisure: 'pitch', indoor: 'yes' }, 'Polygon').excluded, true);
  assert.equal(resolveLandWaterExclusion({ landuse: 'proposed' }, 'Polygon').excluded, true);
  assert.equal(resolveLandWaterExclusion({ landuse: 'grass', 'proposed:landuse': 'residential' }, 'Polygon').excluded, false);
  assert.equal(resolveLandWaterExclusion({ 'demolished:landuse': 'industrial' }, 'Polygon').excluded, true);

  assert.equal(
    classifyGeoJsonFeature({ amenity: 'parking', parking: 'multi-storey' }, 'Polygon').category,
    'unsupported'
  );
  assert.equal(
    classifyGeoJsonFeature({ amenity: 'parking', parking: 'rooftop' }, 'Polygon').category,
    'unsupported'
  );
  assert.equal(
    classifyGeoJsonFeature({ leisure: 'pitch', indoor: 'yes' }, 'Polygon').category,
    'unsupported'
  );
  assert.equal(
    classifyGeoJsonFeature({ landuse: 'proposed' }, 'Polygon').category,
    'unsupported'
  );
});

test('TKT-052: cross-tile/cross-shard clipping, legacy asset compatibility, unchanged building/road/rail behavior, audit & cost comparison', () => {
  const grid = createAlignedStudyGrid({
    name: 'tkt052-tiled-fixture',
    centerLonLat: [ORIGIN_LON, ORIGIN_LAT],
    tileSizeMeters: 256,
    cols: 2,
    rows: 2,
    collarMeters: 48,
  });

  // Span features across all 4 tiles (crossing x=0 and z=0 tile boundaries)
  const makeGeoJson = (includeNewTkt052Features: boolean) => ({
    type: 'FeatureCollection',
    features: [
      // Large residential zone spanning all 4 tiles
      {
        type: 'Feature',
        id: 'way/501',
        properties: { id: 'way/501', landuse: 'residential', name: 'Cross-Tile District' },
        geometry: { type: 'Polygon', coordinates: [rectLonLat(-200, -200, 200, 200, grid)] },
      },
      // Lake with island spanning x=0 boundary
      {
        type: 'Feature',
        id: 'relation/502',
        properties: { id: 'relation/502', natural: 'water', water: 'lake' },
        geometry: {
          type: 'Polygon',
          coordinates: [
            rectLonLat(-80, -60, 80, 60, grid),
            rectLonLat(-20, -20, 20, 20, grid),
          ],
        },
      },
      // Linear stream spanning z=0 and x=0 boundaries
      {
        type: 'Feature',
        id: 'way/503',
        properties: { id: 'way/503', waterway: 'stream', width: '5' },
        geometry: { type: 'LineString', coordinates: lineLonLat([[-220, -120], [220, 120]], grid) },
      },
      // Building, road, and railway that must remain unchanged
      {
        type: 'Feature',
        id: 'way/504',
        properties: { id: 'way/504', building: 'yes', 'building:levels': '2' },
        geometry: { type: 'Polygon', coordinates: [rectLonLat(-160, 80, -120, 110, grid)] },
      },
      {
        type: 'Feature',
        id: 'way/505',
        properties: { id: 'way/505', highway: 'residential', name: 'Baseline Street' },
        geometry: { type: 'LineString', coordinates: lineLonLat([[-180, 140], [180, 140]], grid) },
      },
      {
        type: 'Feature',
        id: 'way/506',
        properties: { id: 'way/506', railway: 'rail', gauge: '1435' },
        geometry: { type: 'LineString', coordinates: lineLonLat([[-180, -150], [180, -150]], grid) },
      },
      ...(includeNewTkt052Features
        ? [
            // Shrubbery crossing tile boundary
            {
              type: 'Feature',
              id: 'way/507',
              properties: { id: 'way/507', natural: 'shrubbery' },
              geometry: { type: 'Polygon', coordinates: [rectLonLat(-40, 70, 40, 110, grid)] },
            },
            // Explicit surface=clay pitch crossing boundary
            {
              type: 'Feature',
              id: 'way/508',
              properties: { id: 'way/508', leisure: 'pitch', sport: 'tennis', surface: 'clay' },
              geometry: { type: 'Polygon', coordinates: [rectLonLat(-30, -110, 30, -75, grid)] },
            },
            // Intermittent drainage ditch
            {
              type: 'Feature',
              id: 'way/509',
              properties: { id: 'way/509', waterway: 'ditch', intermittent: 'yes' },
              geometry: { type: 'LineString', coordinates: lineLonLat([[60, -130], [180, -70]], grid) },
            },
          ]
        : []),
    ],
  });

  // 1. Verify building/road/railway triangle invariance when adding TKT-052 land/water features
  const ingBase = ingestCanonicalStudyGeoJson(makeGeoJson(false), grid);
  const ingCand = ingestCanonicalStudyGeoJson(makeGeoJson(true), grid);
  const refBase = buildSingleSceneReference(ingBase, MAP_THEMES.natural_daylight);
  const refCand = buildSingleSceneReference(ingCand, MAP_THEMES.natural_daylight);
  try {
    assert.equal(
      countGroupTriangles(refCand.scene.buildingsGroup),
      countGroupTriangles(refBase.scene.buildingsGroup),
      'Building triangle count must be unchanged by TKT-052 land/water features'
    );
    assert.equal(
      countGroupTriangles(refCand.scene.roadsGroup),
      countGroupTriangles(refBase.scene.roadsGroup),
      'Road triangle count must be unchanged by TKT-052 land/water features'
    );
    assert.equal(
      countGroupTriangles(refCand.scene.railwaysGroup),
      countGroupTriangles(refBase.scene.railwaysGroup),
      'Railway triangle count must be unchanged by TKT-052 land/water features'
    );
  } finally {
    refBase.scene.dispose();
    refCand.scene.dispose();
  }

  // 2. Bake both matched mosaics to SQLite in a temp directory, decode, reconstruct, audit, and compare
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tkt052-mosaic-'));
  try {
    const baseDir = path.join(tmpDir, 'baseline');
    const candDir = path.join(tmpDir, 'candidate');
    fs.mkdirSync(baseDir, { recursive: true });
    fs.mkdirSync(candDir, { recursive: true });

    const basePackPath = path.join(baseDir, 'shard_0_0.sqlite');
    const candPackPath = path.join(candDir, 'shard_0_0.sqlite');

    bakeStudyRegionTilesToSqlite({
      ingested: ingBase,
      outPath: basePackPath,
      snapshotId: 'synthetic-tkt052',
      sourceSha256: '0'.repeat(64),
    });
    bakeStudyRegionTilesToSqlite({
      ingested: ingCand,
      outPath: candPackPath,
      snapshotId: 'synthetic-tkt052',
      sourceSha256: '0'.repeat(64),
    });

    const mosaicConfig = {
      name: 'tkt052-synthetic',
      centerLonLat: [ORIGIN_LON, ORIGIN_LAT] as [number, number],
      tileSizeMeters: 256,
      cols: 2,
      rows: 2,
      shardDimension: 2,
      shardCols: 2,
      shardRows: 2,
      collarMeters: 48,
      contextMarginMeters: 48,
    };
    const writeMosaic = (dir: string) => {
      const p = path.join(dir, 'mosaic.json');
      fs.writeFileSync(
        p,
        JSON.stringify({
          schemaVersion: 1,
          snapshotId: 'synthetic-tkt052',
          sourceSha256: '0'.repeat(64),
          config: mosaicConfig,
          shards: [{ id: 'r00-c00', col: 0, row: 0, file: 'shard_0_0.sqlite' }],
        }),
        'utf8'
      );
      return p;
    };
    const baseMosaicPath = writeMosaic(baseDir);
    const candMosaicPath = writeMosaic(candDir);

    // Verify OSMTILE1 v1 backward compatibility & ThemeMaterialRegistry reconstruction across all 4 tiles
    const audit = new LocalLandWaterAudit();
    const registry = new ThemeMaterialRegistry(MAP_THEMES.natural_daylight);
    const candStore = new TilePackSqliteStore(candPackPath, {
      expectedSnapshotId: 'synthetic-tkt052',
      expectedSourceSha256: '0'.repeat(64),
    });
    try {
      for (const tile of grid.tiles) {
        const decoded = candStore.getTileDecoded(0, tile.tx, tile.ty);
        assert.ok(decoded, `Missing decoded tile ${tile.id}`);
        audit.observe(decoded);

        const reconstructed = reconstructTileSceneFromDecoded(decoded, {
          materialRegistry: registry,
        });
        try {
          const totalChildren =
            reconstructed.scene.landuseGroup.children.length +
            reconstructed.scene.parksGroup.children.length +
            reconstructed.scene.waterGroup.children.length;
          assert.ok(totalChildren > 0);
        } finally {
          reconstructed.scene.dispose();
        }
      }
      // Verify ThemeMaterialRegistry applies all 7 themes cleanly including new explicit surface + intermittent water slots
      for (const theme of Object.values(MAP_THEMES)) {
        registry.applyTheme(theme);
        const interMat = registry.getMaterial('water:intermittent') as THREE.MeshStandardMaterial;
        const clayMat = registry.getMaterial('park:surface_clay') as THREE.MeshStandardMaterial;
        const legacyWaterMat = registry.getMaterial('water') as THREE.MeshStandardMaterial;
        const legacyForestMat = registry.getMaterial('park:forest') as THREE.MeshStandardMaterial;
        assert.equal('#' + interMat.color.getHexString(), theme.intermittentWaterColor);
        assert.equal('#' + clayMat.color.getHexString(), theme.surfaceColors?.clay);
        assert.equal('#' + legacyWaterMat.color.getHexString(), theme.waterColor);
        assert.equal('#' + legacyForestMat.color.getHexString(), theme.terrainColors?.forest);
      }
    } finally {
      candStore.close();
      registry.dispose();
    }

    // Verify LocalLandWaterAudit counts geometry-backed fragments and tracks shrubbery, explicit surface, intermittent water
    const auditReport = audit.report(false);
    assert.ok(auditReport.generatedGeometryFragments > 0);
    assert.equal(auditReport.metadataOnlyFeatureInfos, 0);
    assert.equal(auditReport.renderedUniqueSourceIds.shrubbery, 1);
    assert.equal(auditReport.renderedUniqueSourceIds.explicitSurfaceOverrides, 1);
    assert.equal(auditReport.renderedUniqueSourceIds.intermittentWater, 1);
    assert.ok(auditReport.renderedUniqueSourceIds.waterBodies >= 1);
    assert.ok(auditReport.renderedUniqueSourceIds.linearWaterways >= 2);

    // Verify metadata-only featureInfo detection when a tile has unreferenced metadata
    const metaAudit = new LocalLandWaterAudit();
    metaAudit.observe({
      tx: 0,
      ty: 0,
      lod: 0,
      formatVersion: OSMTILE1_FORMAT_VERSION,
      meshes: [],
      instancedBatches: [],
      featureInfos: [
        {
          id: 'ghost-1',
          sourceFeatureId: 'way/999',
          name: 'Ghost Park',
          category: 'Terrain & Nature',
          cartoLabel: 'Park',
          primaryTag: 'leisure=park',
          subtype: 'park',
          osmTags: {},
        },
      ],
    } as unknown as DecodedTilePayload);
    const metaReport = metaAudit.report(false);
    assert.equal(metaReport.generatedGeometryFragments, 0);
    assert.equal(metaReport.metadataOnlyFeatureInfos, 1);

    // Verify matched mosaic comparison via compareMosaics
    const cmp = compareMosaics(candMosaicPath, baseMosaicPath);
    assert.equal(cmp.matchedTiles, 4);
    assert.equal(cmp.differentShardOrigins, 0);
    assert.equal(cmp.delta['triangles.buildings'], 0);
    assert.equal(cmp.delta['triangles.roads'], 0);
    assert.equal(cmp.delta['triangles.railways'], 0);
    assert.ok(cmp.delta.landAndWater > 0, 'TKT-052 features should add land/water triangles');
    assert.ok(cmp.candidate.uniqueMaterialSlots > cmp.baseline.uniqueMaterialSlots);
    assert.equal(cmp.nonLandAndWaterChanges.length, 0);

    // Verify legacy tile round-trip with binary codec
    const tiledBase = buildTiledStudyScenes(ingBase, MAP_THEMES.natural_daylight);
    try {
      const firstTile = tiledBase.tiles[0];
      const rawBytes = encodeBuiltTileToBinary({
        scene: firstTile.scene,
        tile: firstTile.tile,
        lod: 0,
        includeBvh: false,
      });
      const decoded = decodeTileBinary(rawBytes);
      assert.equal(decoded.formatVersion, OSMTILE1_FORMAT_VERSION);
      const cost = geometryCost(decoded, {
        triCount: decoded.totalTriangles,
        vertexCount: decoded.totalVertices,
        compressedBytes: rawBytes.byteLength,
        rawBytes: rawBytes.byteLength,
      } as TileManifestEntry);
      assert.equal(cost.decoded, cost.static + cost.instanced);
      assert.equal(cost.headerMinusManifest, 0);
      assert.ok(cost.landAndWaterStatic > 0);
    } finally {
      tiledBase.dispose();
    }
  } finally {
    disposeIngestedStudyRegionPlans(ingBase);
    disposeIngestedStudyRegionPlans(ingCand);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('TKT-052: independently baked adjacent shards preserve large polygons, nested shrubbery, multipolygon holes, and waterways across shard boundaries', () => {
  // Build a 2-col x 1-row mosaic where each 1x1 shard is baked independently from the same complete source geometry
  const fullGrid = createAlignedStudyGrid({
    name: 'tkt052-two-shards',
    centerLonLat: [ORIGIN_LON, ORIGIN_LAT],
    tileSizeMeters: 256,
    cols: 2,
    rows: 1,
    collarMeters: 64,
  });

  const leftTile = fullGrid.tiles[0];
  const rightTile = fullGrid.tiles[1];
  assert.equal(leftTile.tx + 1, rightTile.tx);
  assert.equal(leftTile.ty, rightTile.ty);

  // Build two independent 1x1 shard grids centered on each tile's UTM bounds
  const shardWest = createAlignedStudyGrid({
    name: 'tkt052-shard-west',
    centerLonLat: fullGrid.projection.toGeo(
      (leftTile.localBounds.minX + leftTile.localBounds.maxX) * 0.5,
      (leftTile.localBounds.minZ + leftTile.localBounds.maxZ) * 0.5
    ),
    tileSizeMeters: 256,
    cols: 1,
    rows: 1,
    collarMeters: 64,
  });
  const shardEast = createAlignedStudyGrid({
    name: 'tkt052-shard-east',
    centerLonLat: fullGrid.projection.toGeo(
      (rightTile.localBounds.minX + rightTile.localBounds.maxX) * 0.5,
      (rightTile.localBounds.minZ + rightTile.localBounds.maxZ) * 0.5
    ),
    tileSizeMeters: 256,
    cols: 1,
    rows: 1,
    collarMeters: 64,
  });

  // Features spanning the exact x=0 shared seam between West and East shards
  const sharedGeoJson = {
    type: 'FeatureCollection',
    features: [
      {
        type: 'Feature',
        id: 'way/601',
        properties: { id: 'way/601', landuse: 'farmland' },
        geometry: { type: 'Polygon', coordinates: [rectLonLat(-180, -100, 180, 100, fullGrid)] },
      },
      {
        type: 'Feature',
        id: 'way/602',
        properties: { id: 'way/602', natural: 'shrubbery' },
        geometry: { type: 'Polygon', coordinates: [rectLonLat(-60, -40, 60, 40, fullGrid)] },
      },
      {
        type: 'Feature',
        id: 'relation/603',
        properties: { id: 'relation/603', natural: 'water', water: 'pond' },
        geometry: {
          type: 'Polygon',
          coordinates: [
            rectLonLat(-80, 45, 80, 95, fullGrid),
            rectLonLat(-15, 60, 15, 80, fullGrid),
          ],
        },
      },
      {
        type: 'Feature',
        id: 'way/604',
        properties: { id: 'way/604', waterway: 'stream', width: '4 m' },
        geometry: { type: 'LineString', coordinates: lineLonLat([[-200, -75], [200, -75]], fullGrid) },
      },
    ],
  };

  const ingWest = ingestCanonicalStudyGeoJson(sharedGeoJson, shardWest);
  const ingEast = ingestCanonicalStudyGeoJson(sharedGeoJson, shardEast);
  const tiledWest = buildTiledStudyScenes(ingWest, MAP_THEMES.natural_daylight);
  const tiledEast = buildTiledStudyScenes(ingEast, MAP_THEMES.natural_daylight);
  try {
    const rawWest = encodeBuiltTileToBinary({
      scene: tiledWest.tiles[0].scene,
      tile: tiledWest.tiles[0].tile,
      lod: 0,
      includeBvh: false,
    });
    const rawEast = encodeBuiltTileToBinary({
      scene: tiledEast.tiles[0].scene,
      tile: tiledEast.tiles[0].tile,
      lod: 0,
      includeBvh: false,
    });
    const decWest = decodeTileBinary(rawWest);
    const decEast = decodeTileBinary(rawEast);

    const audit = new LocalLandWaterAudit();
    audit.observe(decWest);
    audit.observe(decEast);
    const rep = audit.report(false);

    // Every spanning source ID appears cleanly on both sides with stable IDs and 0 metadata-only ghosts
    assert.equal(rep.metadataOnlyFeatureInfos, 0);
    assert.equal(rep.renderedUniqueSourceIds.landuse, 1);
    assert.equal(rep.renderedUniqueSourceIds.shrubbery, 1);
    assert.equal(rep.renderedUniqueSourceIds.waterBodies, 1);
    assert.equal(rep.renderedUniqueSourceIds.linearWaterways, 1);

    // Verify both West and East tiles actually contain clipped fragments of all 4 source IDs
    const sourceIdsInTile = (dec: DecodedTilePayload) => {
      const s = new Set<string>();
      for (const m of dec.meshes) {
        if (m.singleFeatureIdx >= 0) s.add(dec.featureInfos[m.singleFeatureIdx].sourceFeatureId);
        for (const r of m.faceRanges) {
          if (r.endFace > r.startFace) s.add(dec.featureInfos[r.infoIdx].sourceFeatureId);
        }
      }
      return s;
    };
    const westIds = sourceIdsInTile(decWest);
    const eastIds = sourceIdsInTile(decEast);
    for (const id of ['way/601', 'way/602', 'relation/603', 'way/604']) {
      assert.ok(westIds.has(id), `West shard missing ${id}`);
      assert.ok(eastIds.has(id), `East shard missing ${id}`);
    }
  } finally {
    tiledWest.dispose();
    tiledEast.dispose();
    disposeIngestedStudyRegionPlans(ingWest);
    disposeIngestedStudyRegionPlans(ingEast);
  }
});
