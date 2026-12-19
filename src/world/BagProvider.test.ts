import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { deflateSync } from 'node:zlib';
import * as T from 'three';
import { BagProvider } from '../server/tiles/BagProvider';
import {
  bakeStudyRegionTilesToSqlite,
  disposeIngestedStudyRegionPlans,
} from '../server/tiles/OfflineHengeloTileBaker';
import { TilePackSqliteStore } from '../server/tiles/TilePackSqliteStore';
import { createAlignedStudyGrid } from './tiling/TileGrid';
import { ingestCanonicalStudyGeoJson } from './tiling/TiledStudyPipeline';
import { reconstructTileSceneFromDecoded } from './tiling/TileSceneReconstructor';
import { ThemeMaterialRegistry } from './tiling/ThemeMaterialRegistry';
import { tileContentUrl } from './tiling/TileStreamManager';
import { resolveInspectedFeature } from './GeometryBuilder';
import {
  parseRegionalPilotBakeArgs,
  inspectExistingRegionalShard,
} from '../../scripts/bake-regional-pilot';
import type { RegionalMosaicShard } from './tiling/RegionalMosaicPlan';
const anchor = createAlignedStudyGrid({
  name: 'pair',
  centerLonLat: [6.89, 52.22],
  cols: 2,
  rows: 2,
  tileSizeMeters: 1024,
});
const { originEasting: E, originNorthing: N } = anchor.projection;
const ring = [
  [-10, 20],
  [10, 20],
  [10, 40],
  [-10, 40],
  [-10, 20],
];
const ref = '0153100000261851',
  sha = 'a'.repeat(64),
  snapshotId = 'synthetic';
const polygon = (id: string, tags: Record<string, string>) => ({
  type: 'Feature',
  id,
  properties: tags,
  geometry: { type: 'Polygon', coordinates: [ring.map(([x, z]) => anchor.projection.toGeo(x, z))] },
});
const host = polygon('way/1', {
  building: 'house',
  'ref:bag': ref,
  name: 'Test house',
  height: '8',
});
function fixture(dir: string, lod: string, broken = false) {
  const file = path.join(dir, 'bag.sqlite'),
    db = new DatabaseSync(file);
  db.exec(
    'create table metadata(info); create table buildings(id,status,payload);create table ambiguous(id)',
  );
  db.prepare('insert into metadata values(?)').run(
    JSON.stringify({
      format: 1,
      osm: sha,
      manifest: { release: 'fixture', bounds: [E - 4096, N - 4096, E + 4096, N + 4096] },
    }),
  );
  const outline = ring.map(([x, z]) => [E + x, z - N]);
  const at = (i: number, h: number) => [outline[i][0], h, outline[i][1]];
  const mesh = {
    RoofSurface: [0, 2, 1, 0, 3, 2].flatMap((i) => at(i, 15)),
    GroundSurface: [0, 1, 2, 0, 2, 3].flatMap((i) => at(i, 0)),
    WallSurface: [0, 1, 2, 3].flatMap((i) =>
      [at(i, 0), at(i, 15), at(i + 1, 0), at(i + 1, 0), at(i, 15), at(i + 1, 15)].flat(),
    ),
  };
  if (broken) mesh.RoofSurface.pop();
  db.prepare('insert into buildings values(?,?,?)').run(
    ref,
    lod,
    deflateSync(
      JSON.stringify({
        lod,
        height: 15,
        mesh,
        outline: [outline],
        quality: { b3_h_maaiveld: 20 },
        attempts: {},
      }),
    ),
  );
  assert.throws(() => new BagProvider(file, sha, 1024), /screened/);
  db.exec(`update metadata set info=json_set(info, '$.screen.policy', 'plan-v1')`);
  assert.throws(() => new BagProvider(file, sha, 1024), /plan-v2/);
  db.exec(`update metadata set info=json_set(info, '$.screen.policy', 'plan-v2')`);
  db.close();
  assert.throws(() => new BagProvider(file, 'bad', 1024));
  return new BagProvider(file, sha, 1024);
}
test('3DBAG configuration is optional and tile cache keys depend on payload', () => {
  assert.equal(parseRegionalPilotBakeArgs([]).bagPath, undefined);
  assert.throws(() => parseRegionalPilotBakeArgs(['--3dbag=']));
  assert.notEqual(
    tileContentUrl('/tile', sha, true),
    tileContentUrl('/tile', 'b'.repeat(64), true),
  );
  const hashWithSamePrefix = sha.slice(0, 16) + 'b'.repeat(48);
  assert.notEqual(sha, hashWithSamePrefix);
  assert.notEqual(tileContentUrl('/tile', sha, true), tileContentUrl('/tile', hashWithSamePrefix, true));
  const query = new URL(tileContentUrl('https://example.test/tile', sha, true)).searchParams;
  assert.equal(query.get('compressed'), '1');
  assert.equal(query.get('v'), sha.slice(0, 16));
  assert.equal(query.get('content'), sha);

});
test('Reject malformed shells, ambiguous claims and grouped hosts before emission', (t) => {
  for (const broken of [true, false]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bag-'));
    const bag = fixture(dir, '2.2', broken);
    t.after(() => {
      bag.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    for (const features of [
      [host],
      [host, { ...host, id: 'way/2' }],
      [host, polygon('way/3', { 'building:part': 'yes', min_height: '2' })],
      [polygon('way/4', { building: 'yes', 'ref:bag': '9999999999999999' })],
    ]) {
      const ingested = ingestCanonicalStudyGeoJson(
        { type: 'FeatureCollection', features },
        anchor,
        { onBuildingVolumes: (all, res) => bag.apply(all, res, anchor) },
      );
      assert.equal(
        ingested.data.buildings.filter((b) => b.importedShell).length,
        !broken && features.length === 1 && features[0] === host ? 1 : 0,
      );
      disposeIngestedStudyRegionPlans(ingested);
    }
  }
});
for (const lod of ['osm', '2.2', '1.3', '1.2'])
  test('Independent shard clip, material, ray hit, deterministic tile and policy ' + lod, (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bag-'));
    const bag = lod === 'osm' ? undefined : fixture(dir, lod);
    t.after(() => {
      bag?.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    let total = 0;
    for (const x of [-512, 512]) {
      const grid = createAlignedStudyGrid({
        name: 'shard',
        centerLonLat: anchor.projection.toGeo(x, 512),
        cols: 1,
        rows: 1,
        tileSizeMeters: 1024,
      });
      let previous = '';
      for (const iteration of [0, 1]) {
        const ingested = ingestCanonicalStudyGeoJson(
          { type: 'FeatureCollection', features: [host] },
          grid,
          { onBuildingVolumes: (all, res) => bag?.apply(all, res, grid) },
        );
        const outPath = path.join(dir, x + '-' + iteration + '.sqlite');
        bakeStudyRegionTilesToSqlite({
          ingested,
          outPath,
          snapshotId,
          sourceSha256: sha,
          providerIdentity: bag?.identity,
        });
        disposeIngestedStudyRegionPlans(ingested);
        const pack = new TilePackSqliteStore(outPath, {
          allowCustomSnapshot: true,
          expectedSnapshotId: snapshotId,
          expectedSourceSha256: sha,
        });
        const d = pack.getTileDecoded(0, grid.minTx, grid.minTy)!;
        const hash = pack.listManifestEntries(0)[0].contentHash;
        if (previous) assert.equal(hash, previous);
        previous = hash;
        pack.close();
        assert.equal(
          inspectExistingRegionalShard(
            outPath,
            { grid } as RegionalMosaicShard,
            sha,
            snapshotId,
            'other',
          ).status,
          'incompatible_grid_or_source',
        );
        const registry = new ThemeMaterialRegistry();
        const result = reconstructTileSceneFromDecoded(d, { materialRegistry: registry });
        const group = result.scene.buildingsGroup;
        group.position.set(
          grid.projection.originEasting - E,
          0,
          N - grid.projection.originNorthing,
        );
        group.updateMatrixWorld(true);
        const meshes = result.scene.interactiveMeshes.buildings;
        assert.equal(meshes.length, 1);
        const mesh = meshes[0];
        assert(mesh.visible && mesh.geometry.groups.length === 2);
        const hit = new T.Raycaster(
          new T.Vector3(Math.sign(x) * 5, 40, 30),
          new T.Vector3(0, -1, 0),
        ).intersectObject(group)[0];
        assert(hit && Math.abs(hit.point.y - (bag ? 15 : 8)) < 0.001);
        const info = resolveInspectedFeature(hit)!;
        assert.equal(info.sourceFeatureId, 'way/1');
        assert.equal(info.osmTags['ref:bag'], ref);
        assert.equal(info.osmTags['_3d:lod'] ?? 'osm', lod);
        assert.equal(info.height, bag ? 15 : 8);
        if (iteration === 0) {
          const bounds = new T.Box3().setFromObject(mesh);
          assert(Math.abs(bounds.min.x - (x < 0 ? -10 : 0)) < 0.001);
          assert(Math.abs(bounds.max.x - (x < 0 ? 0 : 10)) < 0.001);
          total += bounds.max.x - bounds.min.x;
        }
        result.dispose();
        registry.dispose();
      }
    }
    assert(Math.abs(total - 20) < 0.001);
  });

import { buildImportedShell } from './BuildingShell';
import { clipBufferGeometryToBoxXZ } from './tiling/MeshBoxClipper';

test('Steep roof intersection remains coincident across opposite 2048 m origins', () => {
  function edgeHeights(side: number) {
    const x = 2048 * side;
    const g = buildImportedShell({
      lod: '2.2',
      height: 12,
      groundNAP: 34,
      roof: [x - 0.01335, 3, 10, x + 0.0213, 12, 15, x - 0.012, 3, 20],
      ground: [],
      wall: [],
    });
    const clipped = clipBufferGeometryToBoxXZ(g, {
      minX: side < 0 ? x : x - 1024,
      maxX: side < 0 ? x + 1024 : x,
      minZ: 0,
      maxZ: 1024,
    })!;
    const p = clipped.getAttribute('position');
    const heights = new Set<number>();
    for (let i = 0; i < p.count; i++) if (p.getX(i) === x) heights.add(p.getY(i));
    clipped.dispose();
    g.dispose();
    return [...heights].sort();
  }
  const left = edgeHeights(1),
    right = edgeHeights(-1);
  assert.equal(left.length, 2);
  assert.deepEqual(left, right);
});
