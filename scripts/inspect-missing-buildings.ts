import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import * as THREE from 'three';
import { resolveOverijsselIndexPath } from '../src/server/osm/overijsselConfig';
import { OverijsselOsmStore } from '../src/server/osm/OverijsselOsmStore';
import { TilePackSqliteStore } from '../src/server/tiles/TilePackSqliteStore';
import { inflateTilePayload } from '../src/server/tiles/TileCompression';
import { LocalGeoJsonProvider } from '../src/world/LocalGeoJsonProvider';
import { GeometryBuilder, resolveInspectedFeature } from '../src/world/GeometryBuilder';
import type { GroupReview } from '../src/world/BuildingVolumes';
import { MAP_THEMES } from '../src/styles/mapThemes';
import {
  geoToUtm32N,
  utm32NToGeo,
  RegionalProjection,
} from '../src/world/tiling/RegionalProjection';
import {
  composeRegionalMosaicManifest,
  createRegionalMosaicPlan,
  type RegionalMosaicIndex,
} from '../src/world/tiling/RegionalMosaicPlan';
import { decodeTileBinary } from '../src/world/tiling/TileBinaryCodec';
import {
  decodeTileBinaryCompact,
  LazyTileFeatureTable,
} from '../src/world/tiling/CompactTileTransport';
import { reconstructTileSceneFromDecoded } from '../src/world/tiling/TileSceneReconstructor';
import { ThemeMaterialRegistry } from '../src/world/tiling/ThemeMaterialRegistry';
import {
  TILE_MESH_FLAG_FRUSTUM_CULLED,
  TILE_MESH_FLAG_VISIBLE,
  type TileManifestEntry,
  type TilePackMetadata,
} from '../src/world/tiling/TilePackContract';
import type { InspectableFeatureInfo } from '../src/types/MapFeature';

export interface InspectMissingBuildingsArgs {
  indexPath?: string;
  mosaicPath?: string;
  lon: number;
  lat: number;
  radiusMeters: number;
  tileId?: string;
  targetIds: string[];
  jsonOut?: string;
}

const DEFAULT_LON = 6.8895;
const DEFAULT_LAT = 52.2225;
const DEFAULT_RADIUS_METERS = 300;
const DEFAULT_TARGET_IDS = [
  'way/371743831',
  'way/371743832',
  'way/1556412220',
  'way/371744962',
];

export function parseInspectMissingBuildingsArgs(
  argv: readonly string[] = process.argv.slice(2),
): InspectMissingBuildingsArgs {
  let indexPath: string | undefined;
  let mosaicPath: string | undefined;
  let lon = DEFAULT_LON;
  let lat = DEFAULT_LAT;
  let radiusMeters = DEFAULT_RADIUS_METERS;
  let tileId: string | undefined;
  let targetIds = [...DEFAULT_TARGET_IDS];
  let jsonOut: string | undefined;

  for (const arg of argv) {
    const eq = arg.indexOf('=');
    if (!arg.startsWith('--') || eq < 0) {
      throw new Error(`Expected --key=value argument, got: ${arg}`);
    }
    const key = arg.slice(2, eq);
    const val = arg.slice(eq + 1);
    switch (key) {
      case 'index-path':
        indexPath = path.resolve(val);
        break;
      case 'mosaic':
        mosaicPath = path.resolve(val);
        break;
      case 'lon':
        lon = Number(val);
        break;
      case 'lat':
        lat = Number(val);
        break;
      case 'radius':
        radiusMeters = Number(val);
        break;
      case 'tile':
        tileId = val.trim();
        break;
      case 'ids':
        targetIds = val
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        break;
      case 'json-out':
        jsonOut = path.resolve(val);
        break;
      default:
        throw new Error(`Unknown option: --${key}`);
    }
  }

  if (!Number.isFinite(lon) || !Number.isFinite(lat) || !Number.isFinite(radiusMeters) || radiusMeters <= 0) {
    throw new Error(`Invalid geographic query parameters: lon=${lon}, lat=${lat}, radius=${radiusMeters}`);
  }

  if (!indexPath && !mosaicPath) {
    indexPath = resolveOverijsselIndexPath();
  }

  return {
    indexPath,
    mosaicPath,
    lon,
    lat,
    radiusMeters,
    tileId,
    targetIds,
    jsonOut,
  };
}

function parseTileId(tileId: string): { tx: number; ty: number } {
  const m = /^tx_(-?\d+)_ty_(-?\d+)$/.exec(tileId.trim());
  if (!m) {
    throw new Error(`Invalid --tile value "${tileId}" (expected tx_<int>_ty_<int>)`);
  }
  return { tx: Number(m[1]), ty: Number(m[2]) };
}

function matchesTargetId(
  candidate: { id?: string; sourceFeatureId?: string } | null | undefined,
  targets: readonly string[],
): boolean {
  if (!candidate) return false;
  const id = candidate.id ?? '';
  const src = candidate.sourceFeatureId ?? '';
  return targets.some(
    (t) =>
      src === t ||
      id === t ||
      id.startsWith(`${t}-`),
  );
}

interface TriangleAuditResult {
  referencedTriangles: number;
  drawableGroupCoveredTriangles: number;
  uncoveredTriangles: number;
  invalidMaterialIndexTriangles: number;
  nonFiniteVertices: number;
  horizontalTriangles: number;
  nonHorizontalTriangles: number;
  topCapUpwardNormals: number;
  bottomCapDownwardNormals: number;
  alignedStoredNormals: number;
  flippedStoredNormals: number;
  localBounds: { min: [number, number, number]; max: [number, number, number] } | null;
  worldBounds: { min: [number, number, number]; max: [number, number, number] } | null;
  utmBounds: { minEasting: number; maxEasting: number; minNorthing: number; maxNorthing: number } | null;
  wgs84Bounds: { minLon: number; maxLon: number; minLat: number; maxLat: number } | null;
  groupBreakdown: Array<{ materialIndex: number; slotKey: string | null; triangles: number }>;
}

function auditFaceRangesOnMesh(
  mesh: THREE.Mesh,
  ranges: ReadonlyArray<{ startFace: number; endFace: number }>,
  materialSlotKeys: readonly string[],
  regionOrigin: { easting: number; northing: number } | null,
): TriangleAuditResult {
  const geo = mesh.geometry;
  const posAttr = geo.getAttribute('position') as THREE.BufferAttribute | undefined;
  const normAttr = geo.getAttribute('normal') as THREE.BufferAttribute | undefined;
  const indexAttr = geo.getIndex();
  mesh.updateMatrixWorld(true);

  const isMultiMaterial = Array.isArray(mesh.material);
  const groups = geo.groups;
  const matCount = Array.isArray(mesh.material) ? mesh.material.length : 1;

  const findGroupForFace = (faceIdx: number): { covered: boolean; materialIndex: number } => {
    if (!isMultiMaterial) {
      return { covered: true, materialIndex: 0 };
    }
    const vertStart = faceIdx * 3;
    for (let g = 0; g < groups.length; g++) {
      const grp = groups[g];
      if (vertStart >= grp.start && vertStart + 3 <= grp.start + grp.count) {
        return { covered: true, materialIndex: grp.materialIndex ?? 0 };
      }
    }
    return { covered: false, materialIndex: -1 };
  };

  let referencedTriangles = 0;
  let drawableGroupCoveredTriangles = 0;
  let uncoveredTriangles = 0;
  let invalidMaterialIndexTriangles = 0;
  let nonFiniteVertices = 0;
  let horizontalTriangles = 0;
  let nonHorizontalTriangles = 0;
  let topCapUpwardNormals = 0;
  let bottomCapDownwardNormals = 0;
  let alignedStoredNormals = 0;
  let flippedStoredNormals = 0;

  const localBox = new THREE.Box3();
  const worldBox = new THREE.Box3();
  const a = new THREE.Vector3();
  const b = new THREE.Vector3();
  const c = new THREE.Vector3();
  const ab = new THREE.Vector3();
  const ac = new THREE.Vector3();
  const geomNormal = new THREE.Vector3();
  const storedNormal = new THREE.Vector3();
  const triCountByMat = new Map<number, number>();

  if (posAttr) {
    const totalTris = indexAttr ? Math.floor(indexAttr.count / 3) : Math.floor(posAttr.count / 3);
    for (const r of ranges) {
      const end = Math.min(totalTris, r.endFace);
      for (let f = Math.max(0, r.startFace); f < end; f++) {
        referencedTriangles += 1;
        const grp = findGroupForFace(f);
        if (!grp.covered) {
          uncoveredTriangles += 1;
        } else if (grp.materialIndex < 0 || grp.materialIndex >= matCount) {
          invalidMaterialIndexTriangles += 1;
        } else {
          drawableGroupCoveredTriangles += 1;
          triCountByMat.set(grp.materialIndex, (triCountByMat.get(grp.materialIndex) ?? 0) + 1);
        }

        const i0 = indexAttr ? indexAttr.getX(f * 3) : f * 3;
        const i1 = indexAttr ? indexAttr.getX(f * 3 + 1) : f * 3 + 1;
        const i2 = indexAttr ? indexAttr.getX(f * 3 + 2) : f * 3 + 2;
        a.fromBufferAttribute(posAttr, i0);
        b.fromBufferAttribute(posAttr, i1);
        c.fromBufferAttribute(posAttr, i2);

        for (const v of [a, b, c]) {
          if (!Number.isFinite(v.x) || !Number.isFinite(v.y) || !Number.isFinite(v.z)) {
            nonFiniteVertices += 1;
          } else {
            localBox.expandByPoint(v);
            worldBox.expandByPoint(v.clone().applyMatrix4(mesh.matrixWorld));
          }
        }

        ab.subVectors(b, a);
        ac.subVectors(c, a);
        geomNormal.crossVectors(ab, ac);
        const len = geomNormal.length();
        if (len > 1e-12) {
          geomNormal.divideScalar(len);
          if (Math.abs(geomNormal.y) > 0.99) {
            horizontalTriangles += 1;
            if (geomNormal.y > 0) topCapUpwardNormals += 1;
            else bottomCapDownwardNormals += 1;
          } else {
            nonHorizontalTriangles += 1;
          }
          if (normAttr) {
            storedNormal.fromBufferAttribute(normAttr, i0);
            if (storedNormal.lengthSq() > 1e-12) {
              if (geomNormal.dot(storedNormal) >= 0) alignedStoredNormals += 1;
              else flippedStoredNormals += 1;
            }
          }
        }
      }
    }
  }

  let utmBounds: TriangleAuditResult['utmBounds'] = null;
  let wgs84Bounds: TriangleAuditResult['wgs84Bounds'] = null;
  if (!worldBox.isEmpty() && regionOrigin) {
    const minEasting = regionOrigin.easting + worldBox.min.x;
    const maxEasting = regionOrigin.easting + worldBox.max.x;
    const minNorthing = regionOrigin.northing - worldBox.max.z;
    const maxNorthing = regionOrigin.northing - worldBox.min.z;
    utmBounds = { minEasting, maxEasting, minNorthing, maxNorthing };
    const [minLon, minLat] = utm32NToGeo(minEasting, minNorthing);
    const [maxLon, maxLat] = utm32NToGeo(maxEasting, maxNorthing);
    wgs84Bounds = { minLon, maxLon, minLat, maxLat };
  }

  return {
    referencedTriangles,
    drawableGroupCoveredTriangles,
    uncoveredTriangles,
    invalidMaterialIndexTriangles,
    nonFiniteVertices,
    horizontalTriangles,
    nonHorizontalTriangles,
    topCapUpwardNormals,
    bottomCapDownwardNormals,
    alignedStoredNormals,
    flippedStoredNormals,
    localBounds: localBox.isEmpty()
      ? null
      : {
          min: [localBox.min.x, localBox.min.y, localBox.min.z],
          max: [localBox.max.x, localBox.max.y, localBox.max.z],
        },
    worldBounds: worldBox.isEmpty()
      ? null
      : {
          min: [worldBox.min.x, worldBox.min.y, worldBox.min.z],
          max: [worldBox.max.x, worldBox.max.y, worldBox.max.z],
        },
    utmBounds,
    wgs84Bounds,
    groupBreakdown: Array.from(triCountByMat.entries())
      .sort((x, y) => x[0] - y[0])
      .map(([materialIndex, triangles]) => ({
        materialIndex,
        slotKey: materialSlotKeys[materialIndex] ?? null,
        triangles,
      })),
  };
}

function inspectSqliteStages(args: InspectMissingBuildingsArgs) {
  const indexPath = args.indexPath!;
  if (!fs.existsSync(indexPath)) {
    throw new Error(`OSM SQLite index not found: ${indexPath}`);
  }

  // Stage 1: Direct read-only raw SQLite table inspection for target IDs
  const rawDb = new DatabaseSync(indexPath, { readOnly: true });
  const rawTargets: Array<Record<string, unknown>> = [];
  try {
    for (const target of args.targetIds) {
      const m = /^(node|way|relation)\/(\d+)$/.exec(target);
      if (!m) {
        rawTargets.push({ id: target, status: 'unrecognized_id_format' });
        continue;
      }
      const kind = m[1];
      const numId = Number(m[2]);
      if (kind === 'way') {
        const row = rawDb
          .prepare(
            'SELECT w.id, w.tags_json, r.min_lon, r.max_lon, r.min_lat, r.max_lat FROM ways w LEFT JOIN way_rtree r ON w.id = r.id WHERE w.id = ?',
          )
          .get(numId) as Record<string, unknown> | undefined;
        rawTargets.push({
          id: target,
          found: Boolean(row),
          bbox: row
            ? [row.min_lon, row.min_lat, row.max_lon, row.max_lat]
            : null,
          tags: row?.tags_json ? JSON.parse(String(row.tags_json)) : null,
        });
      } else if (kind === 'relation') {
        const row = rawDb
          .prepare(
            'SELECT rel.id, rel.tags_json, rel.members_json, r.min_lon, r.max_lon, r.min_lat, r.max_lat FROM relations rel LEFT JOIN relation_rtree r ON rel.id = r.id WHERE rel.id = ?',
          )
          .get(numId) as Record<string, unknown> | undefined;
        rawTargets.push({
          id: target,
          found: Boolean(row),
          bbox: row
            ? [row.min_lon, row.min_lat, row.max_lon, row.max_lat]
            : null,
          tags: row?.tags_json ? JSON.parse(String(row.tags_json)) : null,
          memberCount: row?.members_json ? JSON.parse(String(row.members_json)).length : 0,
        });
      } else {
        const row = rawDb
          .prepare('SELECT id, lon, lat, tags_json FROM nodes WHERE id = ?')
          .get(numId) as Record<string, unknown> | undefined;
        rawTargets.push({
          id: target,
          found: Boolean(row),
          lonLat: row ? [row.lon, row.lat] : null,
          tags: row?.tags_json ? JSON.parse(String(row.tags_json)) : null,
        });
      }
    }
  } finally {
    rawDb.close();
  }

  // Stages 2-7: Query via OverijsselOsmStore -> parseGeoJson -> GeometryBuilder
  const [centerE, centerN] = geoToUtm32N(args.lon, args.lat);
  const proj = new RegionalProjection(centerE, centerN);
  const [minLon, minLat] = utm32NToGeo(centerE - args.radiusMeters, centerN - args.radiusMeters);
  const [maxLon, maxLat] = utm32NToGeo(centerE + args.radiusMeters, centerN + args.radiusMeters);

  const store = new OverijsselOsmStore(indexPath, { allowCustomSnapshot: true });
  let queryRes: ReturnType<OverijsselOsmStore['queryBBox']>;
  try {
    queryRes = store.queryBBox({ minLon, minLat, maxLon, maxLat, locationName: 'inspect-missing-buildings' });
  } finally {
    store.close();
  }

  const geojsonTargets = (queryRes.geojson.features as Array<Record<string, any>>)
    .filter((f) => args.targetIds.includes(String(f.id ?? '')))
    .map((f) => ({
      id: f.id,
      geometryType: f.geometry?.type,
      properties: f.properties,
    }));

  const groupReviews: GroupReview[] = [];
  const provider = new LocalGeoJsonProvider();
  const parsed = provider.parseGeoJson(
    queryRes.geojson,
    'inspect-missing-buildings',
    [args.lon, args.lat],
    undefined,
    {
      coordinateTransformer: proj,
      onBuildingGroup: (g) => groupReviews.push(g),
    },
  );

  const parsedTargetBuildings = parsed.buildings
    .filter((b) => matchesTargetId(b, args.targetIds))
    .map((b) => ({
      id: b.id,
      sourceFeatureId: b.sourceFeatureId,
      buildingType: b.buildingType,
      archetype: b.buildingArchetype ?? null,
      height: b.height,
      minHeight: b.minHeight,
      levels: b.levels ?? null,
      isRoofOnly: Boolean(b.isRoofOnly),
      association: b.association ?? null,
      parentId: b.parentId ?? null,
      incomplete: Boolean(b.incomplete),
      isRemainder: Boolean(b.osmTags?.['_3d:remainder']),
      ringCount: b.footprint.length,
      roofPlan: b.roofPlan ?? null,
    }));

  const incompleteGroups = groupReviews.filter(
    (g) => g.uncovered === null || g.uncovered > 0.05,
  );
  const elevatedGroups = groupReviews.filter(
    (g) => g.elevated > 0 || (g.elevatedDisjoint ?? 0) > 0 || (g.externalDisjointSkipped ?? 0) > 0,
  );
  const elevatedGroupSummary = {
    totalGroupsWithElevatedOrDisjoint: elevatedGroups.length,
    completeGroupsCoveredOnlyByElevatedParts: elevatedGroups.filter(
      (g) => g.uncovered !== null && g.uncovered <= 0.05 && Boolean(g.elevatedPartsOnly),
    ).length,
    groupsWithDisjointElevatedMembers: elevatedGroups.filter((g) => (g.elevatedDisjoint ?? 0) > 0).length,
    groupsWithOverlappingElevatedMembers: elevatedGroups.filter((g) => (g.elevatedOverlapping ?? 0) > 0).length,
    groupsWithExternalDisjointSkipped: elevatedGroups.filter((g) => (g.externalDisjointSkipped ?? 0) > 0).length,
  };

  const builder = new GeometryBuilder({ initialCameraZoom: 1.5 });
  const scene = builder.buildScene(parsed, MAP_THEMES.tactical);
  const builtTargetAudit: Array<Record<string, unknown>> = [];
  try {
    scene.buildingsGroup.traverse((obj) => {
      if (!(obj instanceof THREE.Mesh)) return;
      const ranges = (obj.userData?.faceRanges as Array<{ startFace: number; endFace: number; info: InspectableFeatureInfo }> | undefined) ?? [];
      const matchingById = new Map<string, { info: InspectableFeatureInfo; ranges: Array<{ startFace: number; endFace: number }> }>();
      for (const r of ranges) {
        if (!matchesTargetId(r.info, args.targetIds)) continue;
        const key = `${r.info.id}|${r.info.sourceFeatureId ?? ''}`;
        const entry = matchingById.get(key) ?? { info: r.info, ranges: [] };
        entry.ranges.push({ startFace: r.startFace, endFace: r.endFace });
        matchingById.set(key, entry);
      }
      for (const { info, ranges: featRanges } of matchingById.values()) {
        const matSlots = Array.isArray(obj.material)
          ? obj.material.map((_, idx) => `slot_${idx}`)
          : ['slot_0'];
        builtTargetAudit.push({
          meshName: obj.name,
          featureId: info.id,
          sourceFeatureId: info.sourceFeatureId,
          meshVisible: obj.visible,
          meshGroups: obj.geometry.groups,
          audit: auditFaceRangesOnMesh(
            obj,
            featRanges,
            matSlots,
            { easting: centerE, northing: centerN },
          ),
        });
      }
    });
  } finally {
    scene.dispose();
  }

  return {
    stage: 'sqlite_stages_1_to_7',
    indexPath,
    queryCenterLonLat: [args.lon, args.lat],
    queryCenterUtm32N: [centerE, centerN],
    queryRadiusMeters: args.radiusMeters,
    rawTargets,
    geojsonTargets,
    totalBuildingGroups: groupReviews.length,
    incompleteGroupCount: incompleteGroups.length,
    incompleteGroups,
    elevatedGroupSummary,
    elevatedGroups,
    parsedTargetBuildings,
    builtTargetAudit,
  };
}

function inspectMosaicStages(args: InspectMissingBuildingsArgs) {
  const mosaicPath = args.mosaicPath!;
  if (!fs.existsSync(mosaicPath)) {
    throw new Error(`Mosaic index not found: ${mosaicPath}`);
  }
  const index = JSON.parse(fs.readFileSync(mosaicPath, 'utf-8')) as RegionalMosaicIndex;
  const plan = createRegionalMosaicPlan(index.config);
  const indexDir = path.dirname(mosaicPath);

  const inputs: Array<{ id: string; metadata: TilePackMetadata; tiles: TileManifestEntry[] }> = [];
  const shardPathById = new Map<string, string>();
  for (const shard of index.shards) {
    const shardPath = path.resolve(indexDir, shard.file);
    shardPathById.set(shard.id, shardPath);
    const store = new TilePackSqliteStore(shardPath, { allowCustomSnapshot: true });
    try {
      inputs.push({
        id: shard.id,
        metadata: store.getMetadata(),
        tiles: store.listManifestEntries(0),
      });
    } finally {
      store.close();
    }
  }
  const composed = composeRegionalMosaicManifest(plan, inputs);

  const [queryE, queryN] = geoToUtm32N(args.lon, args.lat);
  const tileSize = index.config.tileSizeMeters;
  const { tx, ty } = args.tileId
    ? parseTileId(args.tileId)
    : { tx: Math.floor(queryE / tileSize), ty: Math.floor(queryN / tileSize) };
  const tileKey = `0:${tx}:${ty}`;
  const tileLabel = `tx_${tx}_ty_${ty}`;

  const ownerShardId = composed.ownerByTileKey.get(tileKey);
  if (!ownerShardId) {
    throw new Error(`Tile ${tileLabel} (${tileKey}) is outside mosaic ${mosaicPath}`);
  }
  const manifestEntry = composed.tiles.find((t) => t.lod === 0 && t.tx === tx && t.ty === ty);
  if (!manifestEntry) {
    throw new Error(`Manifest entry missing for ${tileLabel}`);
  }

  const shardPath = shardPathById.get(ownerShardId)!;
  const shardStore = new TilePackSqliteStore(shardPath, { allowCustomSnapshot: true });
  let compressedPayload: Uint8Array;
  let shardManifest: TileManifestEntry;
  try {
    const entry = shardStore.getTileCompressed(0, tx, ty);
    if (!entry) {
      throw new Error(`Tile blob missing in shard ${ownerShardId} for ${tileLabel}`);
    }
    compressedPayload = entry.compressedPayload;
    shardManifest = entry.manifest;
  } finally {
    shardStore.close();
  }

  const rawBytes = inflateTilePayload(compressedPayload, tileKey);
  const decodedLegacy = decodeTileBinary(rawBytes, tileKey);
  const decodedCompact = decodeTileBinaryCompact(rawBytes, tileKey);

  // Rebase tileCenterX/Z identically to TileStreamManager (Stage 11 -> 12)
  const positionedLegacy = {
    ...decodedLegacy,
    tileCenterX: manifestEntry.tileCenterX,
    tileCenterZ: manifestEntry.tileCenterZ,
  };
  const positionedCompact = {
    ...decodedCompact,
    tileCenterX: manifestEntry.tileCenterX,
    tileCenterZ: manifestEntry.tileCenterZ,
  };

  const regionOrigin = {
    easting: composed.metadata.studyOriginEasting,
    northing: composed.metadata.studyOriginNorthing,
  };

  const inspectReconstructedPath = (
    pathLabel: 'compact' | 'legacy',
    decodedPayload: typeof positionedCompact | typeof positionedLegacy,
  ) => {
    const materialRegistry = new ThemeMaterialRegistry(MAP_THEMES.tactical, 1.5);
    const reconstructed = reconstructTileSceneFromDecoded(decodedPayload, {
      materialRegistry,
      placementMode: 'study-world-mesh-offset',
      initialCameraZoom: 1.5,
    });

    const themeColorsBySlot = (slotKeys: readonly string[]) => {
      const out: Record<string, Array<{ slotKey: string; colorHex: string; visible: boolean; opacity: number; side: number }>> = {};
      for (const themeKey of ['tactical', 'natural_daylight', 'daylight'] as const) {
        const reg = new ThemeMaterialRegistry(MAP_THEMES[themeKey], 1.5);
        try {
          out[themeKey] = slotKeys.map((k) => {
            const m = reg.getMaterial(k);
            return {
              slotKey: k,
              colorHex: `#${m.color.getHexString()}`,
              visible: m.visible,
              opacity: m.opacity,
              side: m.side,
            };
          });
        } finally {
          reg.dispose();
        }
      }
      return out;
    };

    const buildingMeshHealth: Array<Record<string, unknown>> = [];
    const targetAudits: Array<Record<string, unknown>> = [];

    try {
      reconstructed.scene.buildingsGroup.updateMatrixWorld(true);
      const buildingMeshes: THREE.Mesh[] = [];
      reconstructed.scene.buildingsGroup.traverse((obj) => {
        if (obj instanceof THREE.Mesh) buildingMeshes.push(obj);
      });

      for (let i = 0; i < buildingMeshes.length; i++) {
        const mesh = buildingMeshes[i];
        const decodedMeshRecord = decodedPayload.meshes.find(
          (m) => m.layer === 'buildings' && m.name === mesh.name,
        );
        const slotKeys = decodedMeshRecord?.materialSlotKeys ?? [];
        const posCount = mesh.geometry.getAttribute('position')?.count ?? 0;
        const idxCount = mesh.geometry.getIndex()?.count ?? 0;
        const totalTris = idxCount > 0 ? Math.floor(idxCount / 3) : Math.floor(posCount / 3);
        const groupCoveredTris = mesh.geometry.groups.reduce(
          (acc, g) => acc + Math.floor(g.count / 3),
          0,
        );
        const isMultiMat = Array.isArray(mesh.material);
        const hasZeroGroupMultiMatDefect = isMultiMat && mesh.geometry.groups.length === 0 && totalTris > 0;

        buildingMeshHealth.push({
          meshName: mesh.name,
          visible: mesh.visible,
          frustumCulled: mesh.frustumCulled,
          flagsVisible: decodedMeshRecord ? (decodedMeshRecord.flags & TILE_MESH_FLAG_VISIBLE) !== 0 : null,
          flagsFrustumCulled: decodedMeshRecord ? (decodedMeshRecord.flags & TILE_MESH_FLAG_FRUSTUM_CULLED) !== 0 : null,
          position: [mesh.position.x, mesh.position.y, mesh.position.z],
          totalTris,
          groupCount: mesh.geometry.groups.length,
          groupCoveredTris,
          isMultiMat,
          hasZeroGroupMultiMatDefect,
          materialSlotKeys: slotKeys,
        });

        const ranges = (mesh.userData?.faceRanges as Array<{ startFace: number; endFace: number; info: InspectableFeatureInfo }> | undefined) ?? [];
        const matchingById = new Map<string, { info: InspectableFeatureInfo; ranges: Array<{ startFace: number; endFace: number }> }>();
        for (const r of ranges) {
          if (!matchesTargetId(r.info, args.targetIds)) continue;
          const key = `${r.info.id}|${r.info.sourceFeatureId ?? ''}`;
          const entry = matchingById.get(key) ?? { info: r.info, ranges: [] };
          entry.ranges.push({ startFace: r.startFace, endFace: r.endFace });
          matchingById.set(key, entry);
        }

        for (const { info, ranges: featRanges } of matchingById.values()) {
          const audit = auditFaceRangesOnMesh(mesh, featRanges, slotKeys, regionOrigin);

          // Stage 13: Frustum & Raycast verification centered on the feature's world bounds
          let frustumIntersectsMesh: boolean | null = null;
          let frustumIntersectsFeatureBox: boolean | null = null;
          let topDownRaycastHit: Record<string, unknown> | null = null;
          let isoRaycastHit: Record<string, unknown> | null = null;

          if (audit.worldBounds) {
            const box = new THREE.Box3(
              new THREE.Vector3(...audit.worldBounds.min),
              new THREE.Vector3(...audit.worldBounds.max),
            );
            const center = box.getCenter(new THREE.Vector3());

            const cam = new THREE.OrthographicCamera(-200, 200, 200, -200, 0.1, 4000);
            cam.position.set(center.x + 250, center.y + 300, center.z + 250);
            cam.lookAt(center);
            cam.updateMatrixWorld(true);
            cam.updateProjectionMatrix();
            const frustum = new THREE.Frustum().setFromProjectionMatrix(
              new THREE.Matrix4().multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse),
            );
            frustumIntersectsMesh = frustum.intersectsObject(mesh);
            frustumIntersectsFeatureBox = frustum.intersectsBox(box);

            const rcTop = new THREE.Raycaster(
              new THREE.Vector3(center.x, box.max.y + 200, center.z),
              new THREE.Vector3(0, -1, 0),
            );
            const topHits = rcTop.intersectObject(mesh, false);
            if (topHits.length > 0) {
              const hit = topHits[0];
              const resolved = resolveInspectedFeature(hit);
              topDownRaycastHit = {
                hitPoint: [hit.point.x, hit.point.y, hit.point.z],
                faceIndex: hit.faceIndex ?? null,
                resolvedId: resolved?.id ?? null,
                resolvedSourceFeatureId: resolved?.sourceFeatureId ?? null,
              };
            }

            const isoDir = center.clone().sub(cam.position).normalize();
            const rcIso = new THREE.Raycaster(cam.position.clone(), isoDir);
            const isoHits = rcIso.intersectObject(mesh, false);
            if (isoHits.length > 0) {
              const hit = isoHits[0];
              const resolved = resolveInspectedFeature(hit);
              isoRaycastHit = {
                hitPoint: [hit.point.x, hit.point.y, hit.point.z],
                faceIndex: hit.faceIndex ?? null,
                resolvedId: resolved?.id ?? null,
                resolvedSourceFeatureId: resolved?.sourceFeatureId ?? null,
              };
            }
          }

          targetAudits.push({
            path: pathLabel,
            meshName: mesh.name,
            meshVisible: mesh.visible,
            meshFrustumCulled: mesh.frustumCulled,
            meshWorldPosition: [mesh.position.x, mesh.position.y, mesh.position.z],
            meshGroups: mesh.geometry.groups,
            featureId: info.id,
            sourceFeatureId: info.sourceFeatureId,
            category: info.category,
            subtype: info.subtype,
            height: info.height,
            materialSlotKeys: slotKeys,
            themeMaterials: themeColorsBySlot(slotKeys),
            audit,
            frustumIntersectsMesh,
            frustumIntersectsFeatureBox,
            topDownRaycastHit,
            isoRaycastHit,
          });
        }
      }
    } finally {
      reconstructed.dispose();
      materialRegistry.dispose();
    }

    return {
      path: pathLabel,
      buildingMeshCount: buildingMeshHealth.length,
      zeroGroupMultiMatDefects: buildingMeshHealth.filter((m) => m.hasZeroGroupMultiMatDefect).length,
      buildingMeshHealth,
      targetAudits,
    };
  };

  // Also check decoded feature table directly for any target IDs present without geometry
  const compactFeatureTable = new LazyTileFeatureTable(decodedCompact.featureTable);
  const compactMatchingFeatureInfos: Array<{ infoIdx: number; id: string; sourceFeatureId?: string }> = [];
  for (let i = 0; i < compactFeatureTable.count; i++) {
    const info = compactFeatureTable.getFeatureInfo(i);
    if (matchesTargetId(info, args.targetIds)) {
      compactMatchingFeatureInfos.push({
        infoIdx: i,
        id: info!.id,
        sourceFeatureId: info!.sourceFeatureId,
      });
    }
  }

  return {
    stage: 'mosaic_stages_9_to_13',
    mosaicPath,
    tileLabel,
    tileKey,
    ownerShardId,
    shardPath,
    mosaicMetadata: {
      snapshotId: composed.metadata.snapshotId,
      bakeSchemaVersion: composed.metadata.bakeSchemaVersion,
      tileSizeMeters: composed.metadata.tileSizeMeters,
      studyOriginEasting: composed.metadata.studyOriginEasting,
      studyOriginNorthing: composed.metadata.studyOriginNorthing,
    },
    manifestEntry: {
      tx: manifestEntry.tx,
      ty: manifestEntry.ty,
      tileCenterX: manifestEntry.tileCenterX,
      tileCenterZ: manifestEntry.tileCenterZ,
      shardTileCenterX: shardManifest.tileCenterX,
      shardTileCenterZ: shardManifest.tileCenterZ,
      minEasting: manifestEntry.minEasting,
      maxEasting: manifestEntry.maxEasting,
      minNorthing: manifestEntry.minNorthing,
      maxNorthing: manifestEntry.maxNorthing,
      triCount: manifestEntry.triCount,
      rawBytes: manifestEntry.rawBytes,
      compressedBytes: manifestEntry.compressedBytes,
      contentHash: manifestEntry.contentHash,
    },
    decodedFeatureInfosMatchingTargets: compactMatchingFeatureInfos,
    compactPath: inspectReconstructedPath('compact', positionedCompact),
    legacyPath: inspectReconstructedPath('legacy', positionedLegacy),
  };
}

export function runInspectMissingBuildings(args: InspectMissingBuildingsArgs) {
  const report: Record<string, unknown> = {
    generatedAtIso: new Date().toISOString(),
    targetIds: args.targetIds,
    queryLonLat: [args.lon, args.lat],
  };

  if (args.indexPath) {
    report.sqlite = inspectSqliteStages(args);
  }
  if (args.mosaicPath) {
    report.mosaic = inspectMosaicStages(args);
  }

  if (args.jsonOut) {
    fs.mkdirSync(path.dirname(args.jsonOut), { recursive: true });
    fs.writeFileSync(args.jsonOut, JSON.stringify(report, null, 2) + '\n', 'utf-8');
  }

  return report;
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isEntrypoint) {
  try {
    const args = parseInspectMissingBuildingsArgs();
    const report = runInspectMissingBuildings(args);
    console.log(JSON.stringify(report, null, 2));
  } catch (err) {
    console.error(
      `[inspect-missing-buildings] Failed: ${err instanceof Error ? err.stack : String(err)}`,
    );
    process.exitCode = 1;
  }
}
