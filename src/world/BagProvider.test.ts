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

import { gunzipSync } from 'node:zlib';
import { regularizeBuildingShell } from './BuildingShellRegularizer';
import type { BuildingShell } from './BuildingShell';

function makeBoxRow(ringLocal: [number, number][], h: number, lod: '2.2' | '1.3' | '1.2' = '2.2') {
  const outline = ringLocal.map(([x, z]) => [E + x, z - N]);
  const at = (i: number, y: number) => [outline[i][0], y, outline[i][1]];
  // Ensure counter-clockwise/consistent winding matching fixture()
  const mesh = {
    RoofSurface: [0, 2, 1, 0, 3, 2].flatMap((i) => at(i, h)),
    GroundSurface: [0, 1, 2, 0, 2, 3].flatMap((i) => at(i, 0)),
    WallSurface: [0, 1, 2, 3].flatMap((i) =>
      [at(i, 0), at(i, h), at(i + 1, 0), at(i + 1, 0), at(i, h), at(i + 1, h)].flat(),
    ),
  };
  return {
    lod,
    height: h,
    mesh,
    outline: [outline],
    quality: { b3_h_maaiveld: 20 },
    attempts: {},
  };
}

function makeMultiBagDb(
  dir: string,
  entries: Array<{ ref: string; row: ReturnType<typeof makeBoxRow> }>,
  options?: { regularize?: boolean; name?: string },
) {
  const file = path.join(dir, options?.name ?? 'multi-bag.sqlite');
  const db = new DatabaseSync(file);
  db.exec(
    'create table metadata(info text); create table buildings(id text primary key,status text,payload blob); create table ambiguous(id text primary key)',
  );
  db.prepare('insert into metadata values(?)').run(
    JSON.stringify({
      format: 1,
      osm: sha,
      screen: { policy: 'plan-v2' },
      manifest: { release: 'fixture', bounds: [E - 8192, N - 8192, E + 8192, N + 8192] },
    }),
  );
  const ins = db.prepare('insert into buildings values(?,?,?)');
  for (const e of entries) {
    ins.run(e.ref, e.row.lod, deflateSync(JSON.stringify(e.row)));
  }
  db.close();
  return new BagProvider(file, sha, 1024, { regularize: options?.regularize });
}

function rectRing(x0: number, z0: number, x1: number, z1: number): [number, number][] {
  return [
    [x0, z0],
    [x1, z0],
    [x1, z1],
    [x0, z1],
    [x0, z0],
  ];
}

function polyFeature(id: string, ringLocal: [number, number][], tags: Record<string, string>) {
  return {
    type: 'Feature',
    id,
    properties: tags,
    geometry: {
      type: 'Polygon',
      coordinates: [ringLocal.map(([x, z]) => anchor.projection.toGeo(x, z))],
    },
  };
}

test('--3dbag-regularize requires --3dbag and changes provider identity cleanly', (t) => {
  assert.throws(() => parseRegionalPilotBakeArgs(['--3dbag-regularize']), /requires --3dbag/);
  const parsed = parseRegionalPilotBakeArgs(['--3dbag=screened.sqlite', '--3dbag-regularize']);
  assert.equal(parsed.bagRegularize, true);
  assert.ok(parsed.bagPath?.endsWith('screened.sqlite'));

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bag-reg-id-'));
  const pPlain = makeMultiBagDb(dir, [{ ref, row: makeBoxRow(rectRing(0, 0, 10, 10), 10) }], {
    name: 'same.sqlite',
    regularize: false,
  });
  const pReg = new BagProvider(path.join(dir, 'same.sqlite'), sha, 1024, { regularize: true });
  t.after(() => {
    pPlain.close();
    pReg.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  assert.ok(pPlain.identity.startsWith('3dbag-v6-'));
  assert.ok(pReg.identity.startsWith('3dbag-v6-reg-'));
  assert.notEqual(pPlain.identity, pReg.identity);
});

test('Neighbour resolution: active 3DBAG rowhouses, shared-wall slivers, genuine overlaps, vertical separation and cascades', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bag-nb-'));
  const refA = '0153100000000001';
  const refB = '0153100000000002';
  const refC = '0153100000000003';
  const refD = '0153100000000004';
  const refE = '0153100000000005';
  const refF = '0153100000000006';
  const refG = '0153100000000007';
  const refH = '0153100000000008';

  // Pair 1 (A & B): two adjoining 10x10 rowhouses BOTH shifted +2cm in 3DBAG (0.20 m² vs OSM, 0.00 m² vs each other).
  const ringA = rectRing(0, 0, 10, 10);
  const ringB = rectRing(10, 0, 20, 10);
  const bagA = rectRing(0.02, 0, 10.02, 10);
  const bagB = rectRing(10.02, 0, 20.02, 10);

  // Case 2 (C next to OSM-only C2): 3cm datum sliver along 10m party wall (0.30 m², thickness 3cm, ratio 0.3%).
  const ringC = rectRing(40, 0, 50, 10);
  const ringC2 = rectRing(50, 0, 60, 10);
  const bagC = rectRing(40.03, 0, 50.03, 10);

  // Case 3 (D next to OSM-only D2): genuine 0.35m protrusion along 10m wall -> MUST REJECT.
  const ringD = rectRing(80, 0, 90, 10);
  const ringD2 = rectRing(90, 0, 100, 10);
  const bagD = rectRing(80.35, 0, 90.35, 10);

  // Case 4 (E across 0.30m alley from OSM-only E2): shifts 0.36m into E2 -> NOT adjoining in OSM -> MUST REJECT.
  const ringE = rectRing(120, 0, 130, 10);
  const ringE2 = rectRing(130.3, 0, 140.3, 10);
  const bagE = rectRing(120.36, 0, 130.36, 10);

  // Case 5 (F & G): two 3DBAG candidates whose 3DBAG outlines overlap by 0.20 m² (2cm) -> NEVER waive bag-vs-bag!
  const ringF = rectRing(160, 0, 170, 10);
  const ringG = rectRing(170, 0, 180, 10);
  const bagF = rectRing(160.02, 0, 170.02, 10);
  const bagG = rectRing(170, 0, 180, 10);

  // Case 6 (H): 3m tall building under elevated min_height=5 canopy -> vertical separation -> ACCEPTED.
  const ringH = rectRing(200, 0, 210, 10);
  const ringCanopy = rectRing(202, 2, 208, 8);
  const bagH = rectRing(200.05, 0, 210.05, 10);

  const bag = makeMultiBagDb(dir, [
    { ref: refA, row: makeBoxRow(bagA, 9) },
    { ref: refB, row: makeBoxRow(bagB, 9) },
    { ref: refC, row: makeBoxRow(bagC, 9) },
    { ref: refD, row: makeBoxRow(bagD, 9) },
    { ref: refE, row: makeBoxRow(bagE, 9) },
    { ref: refF, row: makeBoxRow(bagF, 9) },
    { ref: refG, row: makeBoxRow(bagG, 9) },
    { ref: refH, row: makeBoxRow(bagH, 3) },
  ]);
  t.after(() => {
    bag.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  let audit: any[] = [];
  const features = [
    polyFeature('way/101', ringA, { building: 'house', 'ref:bag': refA }),
    polyFeature('way/102', ringB, { building: 'house', 'ref:bag': refB }),
    polyFeature('way/103', ringC, { building: 'house', 'ref:bag': refC }),
    polyFeature('way/104', ringC2, { building: 'house' }),
    polyFeature('way/105', ringD, { building: 'house', 'ref:bag': refD }),
    polyFeature('way/106', ringD2, { building: 'house' }),
    polyFeature('way/107', ringE, { building: 'house', 'ref:bag': refE }),
    polyFeature('way/108', ringE2, { building: 'house' }),
    polyFeature('way/109', ringF, { building: 'house', 'ref:bag': refF }),
    polyFeature('way/110', ringG, { building: 'house', 'ref:bag': refG }),
    polyFeature('way/111', ringH, { building: 'house', height: '3', 'ref:bag': refH }),
    polyFeature('way/112', ringCanopy, { building: 'roof', height: '8', min_height: '5' }),
  ];

  const ingested = ingestCanonicalStudyGeoJson(
    { type: 'FeatureCollection', features },
    anchor,
    {
      onBuildingVolumes: (all, res) => {
        audit = bag.apply(all, res, anchor);
      },
    },
  );
  const byId = new Map(audit.map((r) => [r.id, r]));

  assert.equal(byId.get('way/101').source, '2.2', 'active 3DBAG rowhouse A should import');
  assert.equal(byId.get('way/102').source, '2.2', 'active 3DBAG rowhouse B should import');
  assert.ok(byId.get('way/101').waivedChecks?.includes('active-bag-neighbour'));

  assert.equal(byId.get('way/103').source, '2.2', '3cm shared-wall sliver vs OSM should import');
  assert.ok(byId.get('way/103').waivedChecks?.includes('shared-wall-sliver'));

  assert.equal(byId.get('way/105').reason, 'neighbour', '35cm protrusion must be rejected');
  assert.equal(byId.get('way/105').detail, 'vs-osm-overlap');
  assert.ok(byId.get('way/105').conflict.maxDepthM > 0.12);

  assert.equal(byId.get('way/107').reason, 'neighbour', 'shift across 30cm alley must be rejected');
  assert.equal(byId.get('way/107').detail, 'vs-osm-overlap');
  assert.ok(byId.get('way/107').conflict.boundaryDistM >= 0.25);

  assert.equal(byId.get('way/109').reason, 'neighbour', '3DBAG-vs-3DBAG overlap F must be rejected');
  assert.equal(byId.get('way/109').detail, 'vs-bag-overlap');
  assert.equal(byId.get('way/110').reason, 'neighbour', '3DBAG-vs-3DBAG overlap G must be rejected');
  assert.equal(byId.get('way/110').detail, 'vs-bag-overlap');

  assert.equal(byId.get('way/111').source, '2.2', '3m building under 5m-8m canopy should import');
  assert.ok(byId.get('way/111').waivedChecks?.includes('vertical-separation'));

  disposeIngestedStudyRegionPlans(ingested);

  // Verify vertical OVERLAP (10m building intersecting 5m-8m canopy) IS rejected.
  const bagTall = makeMultiBagDb(
    dir,
    [{ ref: refH, row: makeBoxRow(bagH, 10) }],
    { name: 'tall.sqlite' },
  );
  t.after(() => bagTall.close());
  let tallAudit: any[] = [];
  const ingTall = ingestCanonicalStudyGeoJson(
    {
      type: 'FeatureCollection',
      features: [
        polyFeature('way/111', ringH, { building: 'house', height: '3', 'ref:bag': refH }),
        polyFeature('way/112', ringCanopy, { building: 'roof', height: '8', min_height: '5' }),
      ],
    },
    anchor,
    {
      onBuildingVolumes: (all, res) => {
        tallAudit = bagTall.apply(all, res, anchor);
      },
    },
  );
  assert.equal(tallAudit.find((r) => r.id === 'way/111').reason, 'neighbour');
  disposeIngestedStudyRegionPlans(ingTall);
});

test('Fixed-point neighbour cascade is order-independent and agrees across shard seams', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bag-cascade-'));
  // 4 terraced houses crossing x=0 seam: H0 (-15..-5), H1 (-5..5), H2 (5..15), H3 (15..25)
  // All 4 shifted +2cm -> BOTH adjacent shards must import all 4 identically.
  const refs = [0, 1, 2, 3].map((i) => `015310000000010${i}`);
  const bagRow = makeMultiBagDb(
    dir,
    refs.map((r, i) => ({
      ref: r,
      row: makeBoxRow(rectRing(-15 + i * 10 + 0.02, 20, -5 + i * 10 + 0.02, 30), 9),
    })),
    { name: 'seam-row.sqlite' },
  );
  t.after(() => {
    bagRow.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const rowFeatures = refs.map((r, i) =>
    polyFeature(`way/20${i}`, rectRing(-15 + i * 10, 20, -5 + i * 10, 30), {
      building: 'house',
      'ref:bag': r,
    }),
  );
  const shardDecisions = new Map<string, Set<string>>();
  for (const sx of [-512, 512]) {
    const grid = createAlignedStudyGrid({
      name: 'seam-shard',
      centerLonLat: anchor.projection.toGeo(sx, 512),
      cols: 1,
      rows: 1,
      tileSizeMeters: 1024,
    });
    const ing = ingestCanonicalStudyGeoJson(
      { type: 'FeatureCollection', features: rowFeatures },
      grid,
      {
        onBuildingVolumes: (all, res) => {
          for (const a of bagRow.apply(all, res, grid)) {
            if (!shardDecisions.has(a.id)) shardDecisions.set(a.id, new Set());
            shardDecisions.get(a.id)!.add(a.source);
          }
        },
      },
    );
    disposeIngestedStudyRegionPlans(ing);
  }
  for (const [id, sources] of shardDecisions) {
    assert.equal(sources.size, 1, `cross-shard decision mismatch on ${id}`);
    assert.equal([...sources][0], '2.2', `${id} should import cleanly on both shards`);
  }

  // Cascade order-independence: M0 (OSM), M1 (shifts -0.35m into M0), M2 (shifts -0.35m into M1_osm, clean vs M1_bag).
  const r1 = '0153100000000201';
  const r2 = '0153100000000202';
  const bagCas = makeMultiBagDb(
    dir,
    [
      { ref: r1, row: makeBoxRow(rectRing(9.65, 50, 19.65, 60), 9) },
      { ref: r2, row: makeBoxRow(rectRing(19.65, 50, 29.65, 60), 9) },
    ],
    { name: 'cascade.sqlite' },
  );
  t.after(() => bagCas.close());
  const f0 = polyFeature('way/300', rectRing(0, 50, 10, 60), { building: 'house' });
  const f1 = polyFeature('way/301', rectRing(10, 50, 20, 60), { building: 'house', 'ref:bag': r1 });
  const f2 = polyFeature('way/302', rectRing(20, 50, 30, 60), { building: 'house', 'ref:bag': r2 });

  const runOrder = (feats: any[]) => {
    let out: any[] = [];
    const ing = ingestCanonicalStudyGeoJson({ type: 'FeatureCollection', features: feats }, anchor, {
      onBuildingVolumes: (all, res) => {
        out = bagCas.apply(all, res, anchor);
      },
    });
    disposeIngestedStudyRegionPlans(ing);
    return new Map(out.map((r) => [r.id, { source: r.source, reason: r.reason, detail: r.detail }]));
  };
  const fwd = runOrder([f0, f1, f2]);
  const rev = runOrder([f2, f1, f0]);
  assert.deepEqual(fwd.get('way/301'), rev.get('way/301'));
  assert.deepEqual(fwd.get('way/302'), rev.get('way/302'));
  assert.equal(fwd.get('way/301')!.reason, 'neighbour');
  assert.equal(fwd.get('way/302')!.reason, 'neighbour');
  assert.equal(fwd.get('way/302')!.detail, 'vs-osm-overlap-cascade');
});

test('Safe whole-group substitution (Enschede Centraal pattern) and strict group rejection gates', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bag-group-'));
  const stationRef = '0153100000371743';
  const stationRing = rectRing(-20, 20, 30, 64); // 50 x 44 = 2200 m²
  const partRoofRing = rectRing(-20, 20, -10, 42);
  const partTowerRing = rectRing(15, 20, 30, 35);
  // Independent neighbouring roof canopy overlapping the outer wall by ~0.12 m² (0.04m x 3m)
  const neighbourRoofRing = rectRing(29.96, 40, 40, 43);

  const bag = makeMultiBagDb(dir, [
    { ref: stationRef, row: makeBoxRow(stationRing, 23, '2.2') },
  ]);
  t.after(() => {
    bag.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const entranceCoord = anchor.projection.toGeo(5, 20);
  const features: any[] = [
    polyFeature('way/371743831', stationRing, {
      building: 'train_station',
      name: 'Enschede',
      'ref:bag': stationRef,
    }),
    polyFeature('way/371743832', partRoofRing, { 'building:part': 'roof', height: '8' }),
    polyFeature('way/1556412220', partTowerRing, { 'building:part': 'yes', height: '23' }),
    polyFeature('way/371744962', neighbourRoofRing, { building: 'roof', height: '6' }),
    {
      type: 'Feature',
      id: 'node/9001',
      properties: { entrance: 'main' },
      geometry: { type: 'Point', coordinates: entranceCoord },
    },
  ];

  let audit: any[] = [];
  const ingested = ingestCanonicalStudyGeoJson(
    { type: 'FeatureCollection', features },
    anchor,
    {
      onBuildingVolumes: (all, res) => {
        audit = bag.apply(all, res, anchor);
      },
    },
  );

  const stationAudit = audit.find((r) => r.id === 'way/371743831');
  assert.equal(stationAudit.source, '2.2');
  assert.equal(stationAudit.groupReplaced, true);
  assert.equal(stationAudit.replacedPartCount, 2);

  // Resolved buildings should have 1 station host (imported) + 1 independent neighbour roof (procedural)
  const stationBldgs = ingested.data.buildings.filter((b) => b.sourceFeatureId === 'way/371743831');
  assert.equal(stationBldgs.length, 1);
  assert.ok(stationBldgs[0].importedShell);
  assert.deepEqual(stationBldgs[0].importedShell!.replacedPartIds?.sort(), [
    'way/1556412220',
    'way/371743832',
  ]);
  assert.equal(
    ingested.data.buildings.filter((b) => b.sourceFeatureId === 'way/371744962').length,
    1,
    'independent neighbouring roof must remain preserved',
  );
  assert.ok(
    ingested.precomputedGlobalPlans.physicalObjectPlan.diagnostics.entrancesAssociatedToBuildings >= 1,
    'entrance door must still attach to host station outer wall',
  );

  // Bake, decode, reconstruct and verify picking provenance preserves host AND replaced part IDs.
  const outPath = path.join(dir, 'station.sqlite');
  bakeStudyRegionTilesToSqlite({
    ingested,
    outPath,
    snapshotId,
    sourceSha256: sha,
    providerIdentity: bag.identity,
  });
  disposeIngestedStudyRegionPlans(ingested);

  const pack = new TilePackSqliteStore(outPath, {
    allowCustomSnapshot: true,
    expectedSnapshotId: snapshotId,
    expectedSourceSha256: sha,
  });
  const tileEntries = pack.listManifestEntries(0);
  const pickedIds = new Set<string>();
  const registry = new ThemeMaterialRegistry();
  for (const e of tileEntries) {
    const decoded = pack.getTileDecoded(0, e.tx, e.ty)!;
    const built = reconstructTileSceneFromDecoded(decoded, { materialRegistry: registry });
    for (const mesh of built.scene.interactiveMeshes.buildings) {
      const info = resolveInspectedFeature({ object: mesh, faceIndex: 0 });
      if (info?.sourceFeatureId === 'way/371743831') {
        assert.equal(info.osmTags['_3d:groupReplaced'], true);
        assert.equal(info.osmTags['_3d:lod'], '2.2');
        for (const sid of info.sourceFeatureIds ?? []) pickedIds.add(sid);
      }
    }
    built.dispose();
  }
  registry.dispose();
  pack.close();
  assert.ok(pickedIds.has('way/371743831'));
  assert.ok(pickedIds.has('way/371743832'));
  assert.ok(pickedIds.has('way/1556412220'));

  // Now verify ALL whole-group safety rejection gates!
  const checkRejected = (
    name: string,
    caseFeatures: any[],
    lod: '2.2' | '1.3' | '1.2' = '2.2',
    bagHeight = 23,
    expectedReason = 'group',
    expectedDetail?: string,
  ) => {
    const subBag = makeMultiBagDb(
      dir,
      [{ ref: stationRef, row: makeBoxRow(stationRing, bagHeight, lod) }],
      { name: `${name}.sqlite` },
    );
    t.after(() => subBag.close());
    let subAudit: any[] = [];
    const ing = ingestCanonicalStudyGeoJson(
      { type: 'FeatureCollection', features: caseFeatures },
      anchor,
      {
        onBuildingVolumes: (all, res) => {
          subAudit = subBag.apply(all, res, anchor);
        },
      },
    );
    const rec = subAudit.find((r) => r.id === 'way/371743831');
    assert.equal(rec.source, 'osm', `${name} must fall back to OSM`);
    assert.equal(rec.reason, expectedReason, `${name} expected reason ${expectedReason}`);
    if (expectedDetail) {
      assert.equal(rec.detail, expectedDetail, `${name} expected detail ${expectedDetail}`);
    }
    assert.equal(
      ing.data.buildings.filter((b) => b.importedShell).length,
      0,
      `${name} must not emit importedShell`,
    );
    disposeIngestedStudyRegionPlans(ing);
  };

  // 1. Elevated/passage member (min_height > 0)
  checkRejected(
    'elevated-member',
    [
      polyFeature('way/371743831', stationRing, { building: 'yes', 'ref:bag': stationRef }),
      polyFeature('way/1', partRoofRing, { 'building:part': 'yes', height: '12', min_height: '4' }),
    ],
    '2.2',
    12,
    'group',
    'elevated-or-passage-member',
  );
  // 2. Distinct member ref:bag
  checkRejected(
    'distinct-ref',
    [
      polyFeature('way/371743831', stationRing, { building: 'yes', 'ref:bag': stationRef }),
      polyFeature('way/2', partRoofRing, { 'building:part': 'yes', 'ref:bag': '0153100000999999' }),
    ],
    '2.2',
    12,
    'group',
    'distinct-member-ref',
  );
  // 3. LoD 1.2 too coarse for multi-part building
  checkRejected(
    'lod-12-coarse',
    [
      polyFeature('way/371743831', stationRing, { building: 'yes', 'ref:bag': stationRef }),
      polyFeature('way/3', partTowerRing, { 'building:part': 'yes', height: '23' }),
    ],
    '1.2',
    23,
    'group',
    'lod-too-coarse',
  );
  // 4. Mapped height mismatch (23m mapped tower missing in 6m 3DBAG shell)
  checkRejected(
    'height-mismatch',
    [
      polyFeature('way/371743831', stationRing, { building: 'yes', 'ref:bag': stationRef }),
      polyFeature('way/4', partTowerRing, { 'building:part': 'yes', height: '23' }),
    ],
    '2.2',
    6,
    'group',
    'height-mismatch',
  );
  // 5. Large external/orphan building:part overlapping host (way/1412971257 pattern)
  checkRejected(
    'external-part-overlap',
    [
      polyFeature('way/371743831', stationRing, { building: 'yes', 'ref:bag': stationRef }),
      polyFeature('way/5', partRoofRing, { 'building:part': 'yes', height: '10' }),
      // Protrudes outside host so it is an orphan/external part overlapping 500 m² of host!
      polyFeature('way/6', rectRing(0, 20, 40, 40), { 'building:part': 'yes', height: '14' }),
    ],
    '2.2',
    14,
    'neighbour',
    'vs-osm-part',
  );
});

test('BuildingShellRegularizer levels flat-roof wobble, smooths planar facets, protects curved roofs, and falls back safely', () => {
  // 1. Wobbly flat roof box (10x10m, roof corners at 10.00, 10.06, 9.96, 10.02 -> ~0.3 deg wobble)
  const pts = [
    [0, 10.0, 0],
    [10, 10.06, 0],
    [10, 9.96, 10],
    [0, 10.02, 10],
  ];
  const gnd = [
    [0, 0, 0],
    [10, 0, 0],
    [10, 0, 10],
    [0, 0, 10],
  ];
  const flatWobble: BuildingShell = {
    lod: '2.2',
    height: 10.06,
    groundNAP: 25,
    roof: [...pts[0], ...pts[2], ...pts[1], ...pts[0], ...pts[3], ...pts[2]],
    ground: [...gnd[0], ...gnd[1], ...gnd[2], ...gnd[0], ...gnd[2], ...gnd[3]],
    wall: [0, 1, 2, 3].flatMap((i) => {
      const n = (i + 1) % 4;
      return [...gnd[i], ...pts[i], ...gnd[n], ...gnd[n], ...pts[i], ...pts[n]];
    }),
  };
  const resFlat = regularizeBuildingShell(flatWobble);
  assert.equal(resFlat.diagnostics.applied, true);
  assert.equal(resFlat.diagnostics.fellBack, false);
  assert.equal(resFlat.diagnostics.flatComponentsLeveled, 1);
  assert.ok(resFlat.diagnostics.maxDisplacementM <= 0.07);
  assert.equal(resFlat.shell.regularized, true);
  // Every roof Y must now be identical, and top of walls must match roof Y (watertight!).
  const roofYs = new Set(resFlat.shell.roof.filter((_, i) => i % 3 === 1).map((y) => y.toFixed(6)));
  assert.equal(roofYs.size, 1, 'flat roof vertices must be leveled to one exact plane');
  const wallTopYs = new Set(
    resFlat.shell.wall.filter((v, i) => i % 3 === 1 && v > 1).map((y) => y.toFixed(6)),
  );
  assert.deepEqual(wallTopYs, roofYs, 'wall top vertices must remain welded and watertight');

  // 2. Planar pitched gable slope with 3cm interior vertex jitter -> smoothed onto fitted plane, ridge & XZ preserved!
  // Slope along X from (0,5) to (10,10): y = 5 + 0.5*x; interior point (5, 7.53, 5) has +3cm jitter.
  const gp = [
    [0, 5, 0],     // 0 eave
    [10, 10, 0],   // 1 ridge
    [10, 10, 10],  // 2 ridge
    [0, 5, 10],    // 3 eave
    [5, 7.53, 5],  // 4 interior vertex with +3cm LiDAR noise
    [20, 5, 0],    // 5 opposite eave
    [20, 5, 10],   // 6 opposite eave
  ];
  const pitchedJitter: BuildingShell = {
    lod: '2.2',
    height: 10,
    groundNAP: 25,
    roof: [
      // 4 triangles forming the left planar slope around interior vertex 4 (CCW upward normal)
      ...gp[0], ...gp[4], ...gp[1],
      ...gp[1], ...gp[4], ...gp[2],
      ...gp[2], ...gp[4], ...gp[3],
      ...gp[3], ...gp[4], ...gp[0],
      // Right gable slope (shares ridge 1-2 so ridge vertices belong to 2 clusters and remain fixed!)
      ...gp[1], ...gp[2], ...gp[6],
      ...gp[1], ...gp[6], ...gp[5],
    ],
    wall: [0, 0, 0, 0, 5, 0, 0, 0, 10],
    ground: [0, 0, 0, 20, 0, 0, 20, 0, 10],
  };
  const resPitched = regularizeBuildingShell(pitchedJitter);
  assert.equal(resPitched.diagnostics.applied, true);
  assert.equal(resPitched.diagnostics.planarClustersSmoothed, 1);
  assert.ok(resPitched.diagnostics.maxDisplacementM <= 0.04);
  // Check interior vertex (x=5, z=5) snapped to fitted plane (~7.50m) while ridge (x=10) stayed exact 10.0m!
  const movedInteriorYs: number[] = [];
  for (let i = 0; i < resPitched.shell.roof.length; i += 3) {
    if (resPitched.shell.roof[i] === 5 && resPitched.shell.roof[i + 2] === 5) {
      movedInteriorYs.push(resPitched.shell.roof[i + 1]);
    }
    if (resPitched.shell.roof[i] === 10) {
      assert.equal(resPitched.shell.roof[i + 1], 10, 'ridge vertices must remain untouched');
    }
  }
  assert.ok(movedInteriorYs.length === 4);
  assert.ok(Math.abs(movedInteriorYs[0] - 7.5) < 0.015, `expected smoothed interior Y near 7.5, got ${movedInteriorYs[0]}`);

  // 3. Curved / vaulted roof (adjacent segments pitch 15 deg, 30 deg, 45 deg) -> MUST remain untouched!
  const vaultPts = [
    [0, 5, 0],
    [3, 7.5, 0],
    [6, 8.8, 0],
    [9, 9.2, 0],
    [0, 5, 10],
    [3, 7.5, 10],
    [6, 8.8, 10],
    [9, 9.2, 10],
  ];
  const vaultRoof: number[] = [];
  for (let i = 0; i < 3; i++) {
    vaultRoof.push(
      ...vaultPts[i],
      ...vaultPts[i + 4],
      ...vaultPts[i + 1],
      ...vaultPts[i + 1],
      ...vaultPts[i + 4],
      ...vaultPts[i + 5],
    );
  }
  const vaultShell: BuildingShell = {
    lod: '2.2',
    height: 9.2,
    groundNAP: 25,
    roof: vaultRoof,
    wall: [0, 0, 0, 0, 5, 0, 0, 0, 10],
    ground: [0, 0, 0, 9, 0, 0, 9, 0, 10],
  };
  const resVault = regularizeBuildingShell(vaultShell);
  assert.equal(resVault.diagnostics.applied, false);
  assert.equal(resVault.diagnostics.verticesAdjusted, 0);
  assert.strictEqual(resVault.shell, vaultShell, 'curved/vaulted roofs must remain untouched');

  // 3. Invalid/malformed shell -> automatic fallback to original unmodified shell!
  const badShell: BuildingShell = { ...flatWobble, roof: flatWobble.roof.slice(0, -1) };
  const resBad = regularizeBuildingShell(badShell);
  assert.equal(resBad.diagnostics.fellBack, true);
  assert.strictEqual(resBad.shell, badShell);
});

test('Real Overijssel Hengelo GeoJSON empirical check: 2cm shift recovery & real complex group safety', (t) => {
  const gz = fs.readFileSync('benchmarks/datasets/hengelo-scaling/hengelo-s3-1km.geojson.gz');
  const geojson = JSON.parse(gunzipSync(gz).toString('utf8'));
  const grid = createAlignedStudyGrid({
    name: 'hengelo-real',
    centerLonLat: [6.793, 52.265],
    cols: 2,
    rows: 2,
    tileSizeMeters: 1024,
  });

  // First pass (OSM-only) to inspect real footprints and synthesize a realistic +2cm shifted 3DBAG DB.
  let rawBuildings: any[] = [];
  const osmIng = ingestCanonicalStudyGeoJson(geojson, grid, {
    onBuildingVolumes: (all) => {
      rawBuildings = all;
    },
  });
  disposeIngestedStudyRegionPlans(osmIng);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bag-hengelo-'));
  const file = path.join(dir, 'hengelo-shifted.sqlite');
  const db = new DatabaseSync(file);
  db.exec(
    'create table metadata(info text); create table buildings(id text primary key,status text,payload blob); create table ambiguous(id text primary key)',
  );
  const { originEasting: hE, originNorthing: hN } = grid.projection;
  db.prepare('insert into metadata values(?)').run(
    JSON.stringify({
      format: 1,
      osm: sha,
      screen: { policy: 'plan-v2' },
      manifest: {
        release: 'fixture',
        bounds: [hE - 8192, hN - 8192, hE + 8192, hN + 8192],
      },
    }),
  );
  const ins = db.prepare('insert into buildings values(?,?,?)');
  const seenRefs = new Set<string>();
  const shiftM = 0.02; // realistic 2cm RD-to-WGS84 offset
  for (const b of rawBuildings) {
    const r = String(b.osmTags?.['ref:bag'] ?? '');
    if (!/^[0-9]{16}$/.test(r) || seenRefs.has(r) || b.isRoofOnly || b.minHeight) continue;
    seenRefs.add(r);
    const shiftedOutline = b.footprint.map((ring: [number, number][]) =>
      ring.map(([x, z]) => [hE + x + shiftM, z + shiftM - hN]),
    );
    const o0 = shiftedOutline[0];
    if (o0.length < 4) continue;
    // Minimal valid triangulated box shell inside envelope for fast synthetic provider evaluation
    const h = Math.max(4, b.height);
    const p0 = o0[0], p1 = o0[1], p2 = o0[2];
    const row = {
      lod: '2.2',
      height: h,
      outline: shiftedOutline,
      mesh: {
        RoofSurface: [p0[0], h, p0[1], p2[0], h, p2[1], p1[0], h, p1[1]],
        GroundSurface: [p0[0], 0, p0[1], p1[0], 0, p1[1], p2[0], 0, p2[1]],
        WallSurface: [p0[0], 0, p0[1], p0[0], h, p0[1], p1[0], 0, p1[1]],
      },
      quality: { b3_h_maaiveld: 18 },
      attempts: {},
    };
    ins.run(r, '2.2', deflateSync(JSON.stringify(row)));
  }
  db.close();

  const bag = new BagProvider(file, sha, 1024);
  t.after(() => {
    bag.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  let audit: any[] = [];
  const bagIng = ingestCanonicalStudyGeoJson(geojson, grid, {
    onBuildingVolumes: (all, res) => {
      audit = bag.apply(all, res, grid);
    },
  });
  disposeIngestedStudyRegionPlans(bagIng);

  const imported = audit.filter((r) => r.source !== 'osm');
  const neighbourRej = audit.filter((r) => r.reason === 'neighbour');
  const groupReplaced = audit.filter((r) => r.groupReplaced);

  // Under a uniform 2cm shift, the old policy rejected ~42% of adjoining Hengelo buildings as `neighbour`.
  // With active-footprint fixed-point + sliver discrimination, neighbour rejections drop near zero!
  assert.ok(imported.length > 1400, `expected >1400 imported buildings, got ${imported.length}`);
  assert.ok(
    neighbourRej.length < audit.length * 0.02,
    `expected <2% neighbour rejections under 2cm shift, got ${neighbourRej.length}/${audit.length}`,
  );
  assert.ok(groupReplaced.length >= 1, 'real Hengelo complex group way/436990717 should safely substitute');
});

import { normalizeBagRef, symmetricBoundaryHausdorff } from '../server/tiles/BagProvider';

test('3dbag-v5: ref:bag normalization, same-ref building:part non-ambiguity, and no-single-id detail taxonomy', (t) => {
  assert.deepEqual(normalizeBagRef('0153100000261851'), {
    ref: '0153100000261851',
    valid: true,
    normalized: false,
  });
  assert.deepEqual(normalizeBagRef(' 153100000261851 '), {
    ref: '0153100000261851',
    valid: true,
    normalized: true,
  });
  assert.deepEqual(normalizeBagRef('NL.IMBAG.Pand.0153100000261851'), {
    ref: '0153100000261851',
    valid: true,
    normalized: true,
  });
  assert.equal(normalizeBagRef('').invalidDetail, 'missing-ref-bag');
  assert.equal(normalizeBagRef('0153100000261851;0153100000261852').invalidDetail, 'multi-ref-bag');
  assert.equal(normalizeBagRef('abc123').invalidDetail, 'malformed-ref-bag');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bag-v5-ref-'));
  const refPad = '0153100000400001';
  const refGroup = '0153100000400002';
  const r1 = rectRing(0, 0, 10, 10);
  const r2 = rectRing(30, 0, 50, 20);
  const r2Part = rectRing(30, 0, 40, 20);
  const bag = makeMultiBagDb(dir, [
    { ref: refPad, row: makeBoxRow(r1, 8, '2.2') },
    { ref: refGroup, row: makeBoxRow(r2, 12, '2.2') },
  ]);
  t.after(() => {
    bag.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  let audit: any[] = [];
  const ing = ingestCanonicalStudyGeoJson(
    {
      type: 'FeatureCollection',
      features: [
        // 15-digit missing leading zero -> normalized to 16-digit Pand ID
        polyFeature('way/501', r1, { building: 'house', 'ref:bag': '153100000400001' }),
        // Grouped host + member part carrying the SAME ref:bag -> NOT falsely flagged ambiguous!
        polyFeature('way/502', r2, { building: 'commercial', 'ref:bag': refGroup }),
        polyFeature('way/503', r2Part, { 'building:part': 'yes', height: '12', 'ref:bag': refGroup }),
        // Unmapped / multi / malformed ref:bag details
        polyFeature('way/504', rectRing(70, 0, 80, 10), { building: 'shed' }),
        polyFeature('way/505', rectRing(90, 0, 100, 10), {
          building: 'house',
          'ref:bag': '0153100000400010;0153100000400011',
        }),
        polyFeature('way/506', rectRing(110, 0, 120, 10), { building: 'house', 'ref:bag': 'BAD' }),
      ],
    },
    anchor,
    {
      onBuildingVolumes: (all, res) => {
        audit = bag.apply(all, res, anchor);
      },
    },
  );
  const byId = new Map(audit.map((r) => [r.id, r]));
  assert.equal(byId.get('way/501').source, '2.2');
  assert.ok(byId.get('way/501').waivedChecks?.includes('normalized-bag-ref'));
  assert.equal(byId.get('way/502').source, '2.2', 'host sharing ref:bag with own part should not be ambiguous');
  assert.equal(byId.get('way/502').groupReplaced, true);
  assert.equal(byId.get('way/504').reason, 'no-single-id');
  assert.equal(byId.get('way/504').detail, 'missing-ref-bag');
  assert.equal(byId.get('way/505').detail, 'multi-ref-bag');
  assert.equal(byId.get('way/506').detail, 'malformed-ref-bag');
  disposeIngestedStudyRegionPlans(ing);
});

test('3dbag-v5: scale-consistent boundary-congruence recovers small sheds while rejecting extensions, holes, and shifts', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bag-v5-disagree-'));
  const refShed = '0153100000500001';
  const refExt = '0153100000500002';
  const refModShift = '0153100000500003';
  const refHole = '0153100000500004';
  const refSevere = '0153100000500005';

  // 1. 2.5m x 3.0m shed (7.5 m²) shifted 0.20m -> IoU ~0.85 (<0.90), Hausdorff=0.20m, centroid=0.20m -> RECOVERED!
  const shedOsm = rectRing(0, 0, 2.5, 3.0);
  const shedBag = rectRing(0.2, 0, 2.7, 3.0);
  assert.ok(symmetricBoundaryHausdorff([shedOsm], [shedBag]) <= 0.201);

  // 2. 10m x 6m house (60 m²) with a real 3m x 3m extension in 3DBAG -> IoU ~0.87, Hausdorff=3.0m -> REJECTED!
  const houseOsm = rectRing(20, 0, 30, 6);
  const houseExtBag: [number, number][] = [
    [20, 0],
    [30, 0],
    [30, 6],
    [27, 6],
    [27, 9],
    [24, 9],
    [24, 6],
    [20, 6],
    [20, 0],
  ];

  // 3. 10m x 10m building shifted 0.60m -> IoU ~0.89, Hausdorff=0.60m -> REJECTED as moderate-edge-shift!
  const modOsm = rectRing(50, 0, 60, 10);
  const modBag = rectRing(50.6, 0, 60.6, 10);

  // 4. 10m x 10m building where 3DBAG has a 4m x 4m courtyard hole missing in OSM -> REJECTED as hole-mismatch!
  const holeOsm = rectRing(80, 0, 90, 10);
  const holeInner = rectRing(83, 3, 87, 7).reverse();
  const holeBagOutline = [
    holeOsm.map(([x, z]) => [E + x, z - N]),
    holeInner.map(([x, z]) => [E + x, z - N]),
  ];
  const holeRow = {
    ...makeBoxRow(holeOsm, 8, '2.2'),
    outline: holeBagOutline,
  };

  // 5. Severe mismatch (IoU < 0.50) -> REJECTED as severe-mismatch!
  const sevOsm = rectRing(110, 0, 120, 10);
  const sevBag = rectRing(116, 0, 126, 10);

  const extRow = makeBoxRow(rectRing(20, 0, 30, 6), 8, '2.2');
  extRow.outline = [houseExtBag.map(([x, z]) => [E + x, z - N])];

  const bag = makeMultiBagDb(dir, [
    { ref: refShed, row: makeBoxRow(shedBag, 3, '2.2') },
    { ref: refExt, row: extRow },
    { ref: refModShift, row: makeBoxRow(modBag, 8, '2.2') },
    { ref: refHole, row: holeRow as any },
    { ref: refSevere, row: makeBoxRow(sevBag, 8, '2.2') },
  ]);
  t.after(() => {
    bag.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  let audit: any[] = [];
  const ing = ingestCanonicalStudyGeoJson(
    {
      type: 'FeatureCollection',
      features: [
        polyFeature('way/601', shedOsm, { building: 'shed', 'ref:bag': refShed }),
        polyFeature('way/602', houseOsm, { building: 'house', 'ref:bag': refExt }),
        polyFeature('way/603', modOsm, { building: 'house', 'ref:bag': refModShift }),
        polyFeature('way/604', holeOsm, { building: 'house', 'ref:bag': refHole }),
        polyFeature('way/605', sevOsm, { building: 'house', 'ref:bag': refSevere }),
      ],
    },
    anchor,
    {
      onBuildingVolumes: (all, res) => {
        audit = bag.apply(all, res, anchor);
      },
    },
  );
  const byId = new Map(audit.map((r) => [r.id, r]));

  assert.equal(byId.get('way/601').source, '2.2', 'small shed with 20cm shift should recover via boundary-congruence');
  assert.ok(byId.get('way/601').waivedChecks?.includes('boundary-congruence'));
  assert.ok(byId.get('way/601').metrics.hausdorffM <= 0.21);

  assert.equal(byId.get('way/602').reason, 'disagreement');
  assert.equal(byId.get('way/602').detail, 'partial-footprint-mismatch', '3m protrusion must be rejected');
  assert.ok(byId.get('way/602').metrics.hausdorffM >= 2.9);

  assert.equal(byId.get('way/603').reason, 'disagreement');
  assert.equal(byId.get('way/603').detail, 'moderate-edge-shift', '60cm shift must be rejected');

  assert.equal(byId.get('way/604').reason, 'disagreement');
  assert.equal(byId.get('way/604').detail, 'hole-mismatch', 'missing courtyard hole must be rejected');

  assert.equal(byId.get('way/605').reason, 'disagreement');
  assert.equal(byId.get('way/605').detail, 'severe-mismatch', 'IoU < 0.50 must be rejected');

  disposeIngestedStudyRegionPlans(ing);
});

test('3dbag-v5: quality fallback defense-in-depth and unavailable forensic classification (no proximity matching)', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bag-v5-qual-unavail-'));
  const file = path.join(dir, 'full-extent.sqlite');
  const db = new DatabaseSync(file);
  db.exec(
    'create table metadata(info text); create table buildings(id text primary key,x real,Xmax real,z real,Zmax real,status text,payload blob); create table ambiguous(id text primary key)',
  );
  db.prepare('insert into metadata values(?)').run(
    JSON.stringify({
      format: 1,
      preparePolicy: 'prepare-v2',
      osm: sha,
      screen: { policy: 'plan-v2' },
      manifest: { release: 'fixture', bounds: [E - 8192, N - 8192, E + 8192, N + 8192] },
    }),
  );
  const ins = db.prepare('insert into buildings values(?,?,?,?,?,?,?)');
  const put = (id: string, ringLocal: [number, number][], row: any) => {
    const xs = ringLocal.map(([x]) => E + x);
    const zs = ringLocal.map(([, z]) => z - N);
    ins.run(
      id,
      Math.min(...xs),
      Math.max(...xs),
      Math.min(...zs),
      Math.max(...zs),
      row.lod ?? row.reason,
      deflateSync(JSON.stringify(row)),
    );
  };

  // Quality fallback 1: valid LoD 1.3 partial-coverage recovery matching OSM building -> ACCEPTED with quality-lower-lod
  const q1Ref = '0153100000600001';
  put(q1Ref, rectRing(0, 0, 10, 10), {
    ...makeBoxRow(rectRing(0, 0, 10, 10), 8, '1.3'),
    qualityFallback: 'partial-coverage-lower-lod',
  });
  // Quality fallback 2: lower-LoD shell (4m) contradicting mapped OSM height (20m) -> REJECTED!
  const q2Ref = '0153100000600002';
  put(q2Ref, rectRing(20, 0, 30, 10), {
    ...makeBoxRow(rectRing(20, 0, 30, 10), 4, '1.3'),
    qualityFallback: 'partial-coverage-lower-lod',
  });
  // Quality legacy rejection without explicit qualityDetail -> classified from row.quality!
  const q3Ref = '0153100000600003';
  put(q3Ref, rectRing(40, 0, 50, 10), {
    outline: [rectRing(40, 0, 50, 10).map(([x, z]) => [E + x, z - N])],
    reason: 'quality',
    attempts: {},
    quality: { b3_h_maaiveld: 20, b3_pw_onvoldoende: true },
  });
  // Spatial re-ID & remodel targets present in 3DBAG under DIFFERENT IDs:
  put('0153100000699901', rectRing(60, 0, 70, 10), makeBoxRow(rectRing(60, 0, 70, 10), 9, '2.2'));
  put('0153100000699902', rectRing(80, 0, 90, 10), makeBoxRow(rectRing(80, 0, 90, 10), 9, '2.2'));
  db.close();

  const bag = new BagProvider(file, sha, 1024);
  t.after(() => {
    bag.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  let audit: any[] = [];
  const ing = ingestCanonicalStudyGeoJson(
    {
      type: 'FeatureCollection',
      features: [
        polyFeature('way/701', rectRing(0, 0, 10, 10), { building: 'house', 'ref:bag': q1Ref }),
        polyFeature('way/702', rectRing(20, 0, 30, 10), {
          building: 'office',
          height: '20',
          'ref:bag': q2Ref,
        }),
        polyFeature('way/703', rectRing(40, 0, 50, 10), { building: 'house', 'ref:bag': q3Ref }),
        // Unavailable 1: spatial-reid-match (identical footprint, stale OSM ref:bag) -> MUST NOT IMPORT!
        polyFeature('way/704', rectRing(60, 0, 70, 10), {
          building: 'house',
          'ref:bag': '0153100000600004',
        }),
        // Unavailable 2: remodel-or-split-in-3dbag (50% overlapping different 3DBAG building)
        polyFeature('way/705', rectRing(85, 0, 95, 10), {
          building: 'house',
          'ref:bag': '0153100000600005',
        }),
        // Unavailable 3: non-Pand BAG Standplaats ID (digits 5-6 == '03')
        polyFeature('way/706', rectRing(110, 0, 118, 5), {
          building: 'static_caravan',
          'ref:bag': '0153030000600006',
        }),
        // Unavailable 4: post-release OSM building (source:date >= 2025-09)
        polyFeature('way/707', rectRing(130, 0, 140, 10), {
          building: 'house',
          'ref:bag': '0153100000600007',
          'source:date': '2026-02-10',
        }),
        // Unavailable 5: genuinely absent in 3DBAG
        polyFeature('way/708', rectRing(150, 0, 160, 10), {
          building: 'shed',
          'ref:bag': '0153100000600008',
          'source:date': '2014-05-01',
        }),
      ],
    },
    anchor,
    {
      onBuildingVolumes: (all, res) => {
        audit = bag.apply(all, res, anchor);
      },
    },
  );
  const byId = new Map(audit.map((r) => [r.id, r]));

  assert.equal(byId.get('way/701').source, '1.3');
  assert.ok(byId.get('way/701').waivedChecks?.includes('quality-lower-lod'));

  assert.equal(byId.get('way/702').source, 'osm');
  assert.equal(byId.get('way/702').reason, 'quality');
  assert.equal(byId.get('way/702').detail, 'mapped-height-mismatch');

  assert.equal(byId.get('way/703').reason, 'quality');
  assert.equal(byId.get('way/703').detail, 'insufficient-pointcloud');

  // All 5 unavailable cases MUST stay procedural OSM (no proximity matching!) with exact forensic detail:
  assert.equal(byId.get('way/704').source, 'osm');
  assert.equal(byId.get('way/704').reason, 'unavailable');
  assert.equal(byId.get('way/704').detail, 'spatial-reid-match');
  assert.equal(byId.get('way/704').metrics.candidateRef, '0153100000699901');

  assert.equal(byId.get('way/705').source, 'osm');
  assert.equal(byId.get('way/705').detail, 'partial-overlap-in-3dbag');

  assert.equal(byId.get('way/706').source, 'osm');
  assert.equal(byId.get('way/706').detail, 'non-pand-bag-id');

  assert.equal(byId.get('way/707').source, 'osm');
  assert.equal(byId.get('way/707').detail, 'post-release-osm');

  assert.equal(byId.get('way/708').source, 'osm');
  assert.equal(byId.get('way/708').detail, 'absent-in-3dbag');

  disposeIngestedStudyRegionPlans(ing);
});

test('3dbag-v6: policy identity versioning and high-IoU large-footprint centroid-only safety guard', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bag-v6-guard-'));
  const refLarge = '0153100000700001';
  // 100m x 40m hall (4,000 m²) vs 105m x 40m (4,200 m²) shifted at one end -> IoU = 4000/4200 ≈ 0.952
  // (>= 0.90), yet centroid shifts by 2.5 m (> 1.0 m) and end-wall Hausdorff = 5.0 m -> MUST stay rejected!
  const hallOsm = rectRing(0, 0, 100, 40);
  const hallBag = rectRing(0, 0, 105, 40);
  const bag = makeMultiBagDb(dir, [{ ref: refLarge, row: makeBoxRow(hallBag, 10, '2.2') }], {
    name: 'guard.sqlite',
  });
  const bagReg = new BagProvider(path.join(dir, 'guard.sqlite'), sha, 1024, { regularize: true });
  t.after(() => {
    bagReg.close();
    bag.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  assert.ok(bag.identity.startsWith('3dbag-v6-'), `expected 3dbag-v6 identity, got ${bag.identity}`);
  assert.ok(
    bagReg.identity.startsWith('3dbag-v6-reg-'),
    `expected 3dbag-v6-reg identity, got ${bagReg.identity}`,
  );

  let audit: any[] = [];
  const ing = ingestCanonicalStudyGeoJson(
    {
      type: 'FeatureCollection',
      features: [polyFeature('way/801', hallOsm, { building: 'warehouse', 'ref:bag': refLarge })],
    },
    anchor,
    {
      onBuildingVolumes: (all, res) => {
        audit = bag.apply(all, res, anchor);
      },
    },
  );
  const rec = audit.find((r) => r.id === 'way/801');
  assert.equal(rec.source, 'osm');
  assert.equal(rec.reason, 'disagreement');
  assert.equal(rec.detail, 'centroid-only');
  assert.ok(rec.metrics.iou >= 0.95);
  assert.ok(rec.metrics.centroidOffsetM >= 2.49);
  assert.ok(rec.metrics.hausdorffM >= 4.99);
  disposeIngestedStudyRegionPlans(ing);
});

import { execFileSync } from 'node:child_process';
import { sliceStudyInputsForTile } from './tiling/TiledStudyPipeline';
import { createRegionalMosaicPlan } from './tiling/RegionalMosaicPlan';

test('--3dbag-priority: CLI opt-in, distinct policy/cache identity, and conservative v6 preservation', (t) => {
  assert.throws(() => parseRegionalPilotBakeArgs(['--3dbag-priority']), /requires --3dbag/);
  const parsedDefault = parseRegionalPilotBakeArgs(['--3dbag=screened.sqlite']);
  assert.equal(Boolean(parsedDefault.bagPriority), false);
  const parsedPriority = parseRegionalPilotBakeArgs(['--3dbag=screened.sqlite', '--3dbag-priority']);
  assert.equal(parsedPriority.bagPriority, true);
  assert.ok(parsedPriority.bagPath?.endsWith('screened.sqlite'));

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bag-priority-id-'));
  const pConservative = makeMultiBagDb(
    dir,
    [{ ref, row: makeBoxRow(rectRing(0, 0, 10, 10), 10) }],
    { name: 'same.sqlite' },
  );
  const pPriority = new BagProvider(path.join(dir, 'same.sqlite'), sha, 1024, {
    selectionPolicy: 'priority',
  });
  const pPriorityReg = new BagProvider(path.join(dir, 'same.sqlite'), sha, 1024, {
    selectionPolicy: 'priority',
    regularize: true,
  });
  t.after(() => {
    pConservative.close();
    pPriority.close();
    pPriorityReg.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  assert.equal(pConservative.selectionPolicy, 'conservative');
  assert.equal(pPriority.selectionPolicy, 'priority');
  assert.ok(
    pConservative.identity.startsWith('3dbag-v6-') &&
      !pConservative.identity.startsWith('3dbag-v6-priority-'),
  );
  assert.ok(pPriority.identity.startsWith('3dbag-v6-priority-'));
  assert.ok(pPriorityReg.identity.startsWith('3dbag-v6-priority-reg-'));
  assert.notEqual(pConservative.identity, pPriority.identity);
  assert.notEqual(pPriority.identity, pPriorityReg.identity);
  assert.equal((pPriority.provenance as any).selectionPolicy, 'priority');
  assert.equal((pConservative.provenance as any).selectionPolicy, 'conservative');
});

test('--3dbag-priority: accepts harmless footprint discrepancies without distorting mesh vertices while rejecting implausible and conflicting matches', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bag-priority-rules-'));
  const file = path.join(dir, 'rules.sqlite');
  const db = new DatabaseSync(file);
  db.exec(
    'create table metadata(info text); create table buildings(id text primary key,status text,payload blob); create table ambiguous(id text primary key)',
  );
  db.prepare('insert into metadata values(?)').run(
    JSON.stringify({
      format: 1,
      preparePolicy: 'prepare-v3',
      osm: sha,
      screen: { policy: 'plan-v2' },
      manifest: { release: 'fixture', bounds: [E - 8192, N - 8192, E + 8192, N + 8192] },
    }),
  );
  const ins = db.prepare('insert into buildings values(?,?,?)');
  const put = (id: string, status: string, row: any) =>
    ins.run(id, status, deflateSync(JSON.stringify(row)));

  // --- A. Harmless footprint discrepancies (rejected in conservative v6, ACCEPTED in priority) ---
  // 1. Rear extension (+1.5 m within ±2.0 m envelope): 10x6 OSM vs 10x7.5 3DBAG (+15 m² newly occupied)
  const rExt = '0153100000900001';
  const extOsm = rectRing(0, 0, 10, 6);
  const extBag = rectRing(0, 0, 10, 7.5);
  put(rExt, '2.2', makeBoxRow(extBag, 8, '2.2'));

  // 2. Courtyard hole present in 3DBAG but missing in OSM (16 m² unoccupied OSM area)
  const rHole = '0153100000900002';
  const holeOsm = rectRing(30, 0, 40, 10);
  const holeInner = rectRing(33, 3, 37, 7).reverse();
  put(rHole, '2.2', {
    ...makeBoxRow(holeOsm, 9, '2.2'),
    outline: [
      holeOsm.map(([x, z]) => [E + x, z - N]),
      holeInner.map(([x, z]) => [E + x, z - N]),
    ],
  });

  // 3. Moderate digitization shift (+0.60 m east): 10x10 OSM vs shifted 10x10 3DBAG (6 m² new, 6 m² unoccupied)
  const rShift = '0153100000900003';
  const shiftOsm = rectRing(60, 0, 70, 10);
  const shiftBag = rectRing(60.6, 0, 70.6, 10);
  put(rShift, '1.3', makeBoxRow(shiftBag, 7, '1.3'));

  // 4. Large warehouse (100x40 OSM vs 93x40 3DBAG inside OSM bbox -> IoU=0.93, centroidOffset=3.5m <= 0.15*sqrt(3720)=9.15m)
  const rHall = '0153100000900004';
  const hallOsm = rectRing(90, 0, 190, 40);
  const hallBag = rectRing(90, 0, 183, 40);
  put(rHall, '2.2', makeBoxRow(hallBag, 11, '2.2'));

  // --- B. Implausible / conflicting replacements (MUST REMAIN REJECTED in priority) ---
  // 5. Swapped / barely touching ref:bag (overlapRatioMin = 0.20 < 0.50 -> implausible-overlap)
  const rBadOverlap = '0153100000900005';
  const badOvOsm = rectRing(0, 60, 10, 70);
  const badOvBag = rectRing(8, 60, 18, 70);
  put(rBadOverlap, '2.2', makeBoxRow(badOvBag, 8, '2.2'));

  // 6. Scale collapse: 20x20 OSM building replaced by 10x10 annex inside it (areaRatio = 0.25 < 0.50 -> implausible-scale)
  const rBadScale = '0153100000900006';
  const badScaleOsm = rectRing(30, 60, 50, 80);
  const badScaleBag = rectRing(35, 65, 45, 75);
  put(rBadScale, '2.2', makeBoxRow(badScaleBag, 8, '2.2'));

  // 7. Extreme asymmetric truncation: 100x20 OSM vs 55x20 inside (areaRatio=0.55, overlap=1.0, centroidOffset=22.5m > 4.97m -> implausible-centroid)
  const rBadCentroid = '0153100000900007';
  const badCentOsm = rectRing(70, 60, 170, 80);
  const badCentBag = rectRing(70, 60, 125, 80);
  put(rBadCentroid, '2.2', makeBoxRow(badCentBag, 8, '2.2'));

  // 8. Envelope breach: +2.5 m protrusion beyond OSM bbox (> ±2.0 m envelope -> outside-envelope with metrics!)
  const rEnv = '0153100000900008';
  const envOsm = rectRing(0, 100, 10, 110);
  const envBag = rectRing(0, 100, 12.5, 110);
  put(rEnv, '2.2', makeBoxRow(envBag, 8, '2.2'));

  // 9. Extension colliding with an adjacent OSM neighbour -> neighbour:vs-osm-overlap
  const rColl = '0153100000900009';
  const collOsm = rectRing(30, 100, 40, 110);
  const collBag = rectRing(30, 100, 41.5, 110);
  const collNeighbour = rectRing(40.5, 100, 50.5, 110);
  put(rColl, '2.2', makeBoxRow(collBag, 8, '2.2'));

  // 10. Grouped host with elevated passage/part -> STILL rejected as group:elevated-or-passage-member
  const rGroupElev = '0153100000900010';
  const grpOsm = rectRing(70, 100, 90, 120);
  const grpPart = rectRing(70, 100, 80, 110);
  put(rGroupElev, '2.2', makeBoxRow(grpOsm, 12, '2.2'));

  // 11. Infrastructure screen veto from screen.py (crossing-road) -> STILL rejected
  const rScreen = '0153100000900011';
  const scrOsm = rectRing(110, 100, 120, 110);
  put(rScreen, 'crossing-road', {
    outline: [scrOsm.map(([x, z]) => [E + x, z - N])],
    reason: 'crossing-road',
    attempts: {},
    quality: { b3_h_maaiveld: 20 },
  });

  db.close();

  const bagConservative = new BagProvider(file, sha, 1024, { selectionPolicy: 'conservative' });
  const bagPriority = new BagProvider(file, sha, 1024, { selectionPolicy: 'priority' });
  t.after(() => {
    bagConservative.close();
    bagPriority.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const features = [
    polyFeature('way/901', extOsm, { building: 'house', 'ref:bag': rExt }),
    polyFeature('way/902', holeOsm, { building: 'house', 'ref:bag': rHole }),
    polyFeature('way/903', shiftOsm, { building: 'house', 'ref:bag': rShift }),
    polyFeature('way/904', hallOsm, { building: 'warehouse', 'ref:bag': rHall }),
    polyFeature('way/905', badOvOsm, { building: 'house', 'ref:bag': rBadOverlap }),
    polyFeature('way/906', badScaleOsm, { building: 'house', 'ref:bag': rBadScale }),
    polyFeature('way/907', badCentOsm, { building: 'warehouse', 'ref:bag': rBadCentroid }),
    polyFeature('way/908', envOsm, { building: 'house', 'ref:bag': rEnv }),
    polyFeature('way/909', collOsm, { building: 'house', 'ref:bag': rColl }),
    polyFeature('way/9091', collNeighbour, { building: 'house' }),
    polyFeature('way/910', grpOsm, { building: 'commercial', 'ref:bag': rGroupElev }),
    polyFeature('way/9101', grpPart, { 'building:part': 'yes', min_height: '3', height: '12' }),
    polyFeature('way/911', scrOsm, { building: 'house', 'ref:bag': rScreen }),
  ];

  let auditV6: any[] = [];
  const ingV6 = ingestCanonicalStudyGeoJson({ type: 'FeatureCollection', features }, anchor, {
    onBuildingVolumes: (all, res) => {
      auditV6 = bagConservative.apply(all, res, anchor);
    },
  });
  disposeIngestedStudyRegionPlans(ingV6);

  let auditPrio: any[] = [];
  const ingPrio = ingestCanonicalStudyGeoJson({ type: 'FeatureCollection', features }, anchor, {
    onBuildingVolumes: (all, res) => {
      auditPrio = bagPriority.apply(all, res, anchor);
    },
  });

  const v6ById = new Map(auditV6.map((r) => [r.id, r]));
  const prioById = new Map(auditPrio.map((r) => [r.id, r]));

  // Verify conservative v6 rejects all 4 harmless discrepancies cleanly as before:
  assert.equal(v6ById.get('way/901').reason, 'disagreement');
  assert.equal(v6ById.get('way/902').detail, 'hole-mismatch');
  assert.equal(v6ById.get('way/903').detail, 'moderate-edge-shift');
  assert.equal(v6ById.get('way/904').detail, 'centroid-only');

  // Verify priority accepts all 4 with waiver '3dbag-priority' and exact footprint area deltas:
  assert.equal(prioById.get('way/901').source, '2.2');
  assert.ok(prioById.get('way/901').waivedChecks?.includes('3dbag-priority'));
  assert.ok(Math.abs(prioById.get('way/901').metrics.newlyOccupiedAreaM2 - 15) < 0.01);
  assert.ok(Math.abs(prioById.get('way/901').metrics.unoccupiedOsmAreaM2 - 0) < 0.01);

  // Confirm 3DBAG mesh vertices for way/901 are NEVER stretched or translated to fit OSM:
  const extBuilt = ingPrio.data.buildings.find((b) => b.sourceFeatureId === 'way/901')!;
  assert(extBuilt.importedShell?.boundsXZ);
  assert.ok(Math.abs(extBuilt.importedShell.boundsXZ.minX - 0) < 1e-6);
  assert.ok(Math.abs(extBuilt.importedShell.boundsXZ.maxX - 10) < 1e-6);
  assert.ok(Math.abs(extBuilt.importedShell.boundsXZ.minZ - 0) < 1e-6);
  assert.ok(Math.abs(extBuilt.importedShell.boundsXZ.maxZ - 7.5) < 1e-6);

  assert.equal(prioById.get('way/902').source, '2.2');
  assert.ok(prioById.get('way/902').waivedChecks?.includes('3dbag-priority'));
  assert.ok(Math.abs(prioById.get('way/902').metrics.newlyOccupiedAreaM2 - 0) < 0.01);
  assert.ok(Math.abs(prioById.get('way/902').metrics.unoccupiedOsmAreaM2 - 16) < 0.01);

  assert.equal(prioById.get('way/903').source, '1.3');
  assert.ok(Math.abs(prioById.get('way/903').metrics.newlyOccupiedAreaM2 - 6) < 0.01);
  assert.ok(Math.abs(prioById.get('way/903').metrics.unoccupiedOsmAreaM2 - 6) < 0.01);

  assert.equal(prioById.get('way/904').source, '2.2');
  assert.ok(Math.abs(prioById.get('way/904').metrics.unoccupiedOsmAreaM2 - 280) < 0.05);

  // Verify all 7 implausible / unsafe / conflicting cases remain REJECTED under priority:
  assert.equal(prioById.get('way/905').source, 'osm');
  assert.equal(prioById.get('way/905').reason, 'disagreement');
  assert.equal(prioById.get('way/905').detail, 'implausible-overlap');

  assert.equal(prioById.get('way/906').source, 'osm');
  assert.equal(prioById.get('way/906').reason, 'disagreement');
  assert.equal(prioById.get('way/906').detail, 'implausible-scale');

  assert.equal(prioById.get('way/907').source, 'osm');
  assert.equal(prioById.get('way/907').reason, 'disagreement');
  assert.equal(prioById.get('way/907').detail, 'implausible-centroid');

  assert.equal(prioById.get('way/908').source, 'osm');
  assert.equal(prioById.get('way/908').reason, 'outside-envelope');
  assert.ok(Math.abs(prioById.get('way/908').metrics.newlyOccupiedAreaM2 - 25) < 0.01);

  assert.equal(prioById.get('way/909').source, 'osm');
  assert.equal(prioById.get('way/909').reason, 'neighbour');
  assert.equal(prioById.get('way/909').detail, 'vs-osm-overlap');

  assert.equal(prioById.get('way/910').source, 'osm');
  assert.equal(prioById.get('way/910').reason, 'group');
  assert.equal(prioById.get('way/910').detail, 'elevated-or-passage-member');

  assert.equal(prioById.get('way/911').source, 'osm');
  assert.equal(prioById.get('way/911').reason, 'crossing-road');

  disposeIngestedStudyRegionPlans(ingPrio);
});

test('--3dbag-priority: tile ownership, zero-collar slicing, clipping, cross-shard seam & BFS parity, and compare-3dbag-policies end-to-end', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bag-priority-seam-'));
  const refSeamProtrude = '0153100000910001';
  const refCrossWest = '0153100000910002';
  const refCrossEast = '0153100000910003';
  const refMatched = '0153100000910004';

  // 1. Building way/950: OSM footprint ends 0.5 m WEST of shard seam x=0 ([-10.5, -0.5]),
  //    while its valid 3DBAG shell extends +1.5 m EAST across the seam ([-10.5, +1.0]).
  const seamOsm = rectRing(-10.5, 20, -0.5, 40);
  const seamBag = rectRing(-10.5, 20, 1.0, 40);

  // 2. Two buildings 3.5 m apart in OSM across x=0 seam whose priority shells extend +1.9 m
  //    toward each other (overlapping by 0.3 m across the seam). Both shards MUST agree to reject both!
  const cwOsm = rectRing(-11.75, 100, -1.75, 110);
  const cwBag = rectRing(-11.75, 100, 0.15, 110);
  const ceOsm = rectRing(1.75, 100, 11.75, 110);
  const ceBag = rectRing(-0.15, 100, 11.75, 110);

  // 3. Exact match building accepted in both v6 and priority
  const matchOsm = rectRing(40, 20, 50, 30);

  const dbPath = path.join(dir, 'seam.sqlite');
  const tmpBag = makeMultiBagDb(
    dir,
    [
      { ref: refSeamProtrude, row: makeBoxRow(seamBag, 14, '2.2') },
      { ref: refCrossWest, row: makeBoxRow(cwBag, 10, '2.2') },
      { ref: refCrossEast, row: makeBoxRow(ceBag, 10, '2.2') },
      { ref: refMatched, row: makeBoxRow(matchOsm, 9, '2.2') },
    ],
    { name: 'seam.sqlite' },
  );
  tmpBag.close();
  const bagV6 = new BagProvider(dbPath, sha, 1024, { selectionPolicy: 'conservative' });
  const bagPrio = new BagProvider(dbPath, sha, 1024, { selectionPolicy: 'priority' });
  t.after(() => {
    bagV6.close();
    bagPrio.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const features = [
    polyFeature('way/950', seamOsm, { building: 'house', 'ref:bag': refSeamProtrude }),
    polyFeature('way/951', cwOsm, { building: 'house', 'ref:bag': refCrossWest }),
    polyFeature('way/952', ceOsm, { building: 'house', 'ref:bag': refCrossEast }),
    polyFeature('way/953', matchOsm, { building: 'house', 'ref:bag': refMatched }),
  ];

  // A. Explicitly verify zero-collar tile slicing includes way/950 on BOTH west and east tiles!
  const ingTwoTile = ingestCanonicalStudyGeoJson({ type: 'FeatureCollection', features }, anchor, {
    onBuildingVolumes: (all, res) => bagPrio.apply(all, res, anchor),
  });
  const westTile = anchor.tiles.find((tile) => tile.localBounds.maxX === 0 && tile.localBounds.minZ === 0)!;
  const eastTile = anchor.tiles.find((tile) => tile.localBounds.minX === 0 && tile.localBounds.minZ === 0)!;
  const zeroCollarWest = { ...westTile, collarLocalBounds: westTile.localBounds };
  const zeroCollarEast = { ...eastTile, collarLocalBounds: eastTile.localBounds };
  const probeBeyondOsmPad = {
    ...eastTile,
    collarLocalBounds: { minX: 2.2, maxX: 1024, minZ: 0, maxZ: 1024 },
  };
  const slicedWest = sliceStudyInputsForTile(ingTwoTile, zeroCollarWest);
  const slicedEast = sliceStudyInputsForTile(ingTwoTile, zeroCollarEast);
  const slicedProbe = sliceStudyInputsForTile(ingTwoTile, probeBeyondOsmPad);
  assert.ok(
    slicedWest.tileData.buildings.some((b) => b.sourceFeatureId === 'way/950'),
    'west tile must receive way/950 with zero collar',
  );
  assert.ok(
    slicedEast.tileData.buildings.some((b) => b.sourceFeatureId === 'way/950'),
    'east tile must receive way/950 with zero collar because importedShell.boundsXZ crosses x=0',
  );
  assert.ok(
    slicedProbe.tileData.buildings.some((b) => b.sourceFeatureId === 'way/950'),
    'sliceStudyInputsForTile must include importedShell.boundsXZ beyond OSM footprint bbox',
  );
  disposeIngestedStudyRegionPlans(ingTwoTile);

  // B. Build a real 2-shard mosaic pair (v6 vs priority) and run scripts/compare-3dbag-policies.ts end-to-end!
  const mosaicConfig = {
    name: 'seam-pair',
    centerLonLat: anchor.projection.toGeo(0, 512) as [number, number],
    cols: 2,
    rows: 1,
    shardDimension: 1,
    tileSizeMeters: 1024,
    collarMeters: 64,
    contextMarginMeters: 1024,
  };
  const plan = createRegionalMosaicPlan(mosaicConfig);
  assert.equal(plan.shards.length, 2);

  const bakeMosaic = (subDir: string, provider: BagProvider) => {
    const outDir = path.join(dir, subDir);
    fs.mkdirSync(outDir, { recursive: true });
    for (const shard of plan.shards) {
      let audit: any[] = [];
      const ingested = ingestCanonicalStudyGeoJson({ type: 'FeatureCollection', features }, shard.grid, {
        onBuildingVolumes: (all, res) => {
          audit = provider.apply(all, res, shard.grid);
        },
      });
      const packPath = path.join(outDir, shard.id + '.sqlite');
      bakeStudyRegionTilesToSqlite({
        ingested,
        outPath: packPath,
        snapshotId,
        sourceSha256: sha,
        providerIdentity: provider.identity,
      });
      disposeIngestedStudyRegionPlans(ingested);
      fs.writeFileSync(packPath + '.buildings.json', JSON.stringify(audit, null, 2));
    }
    fs.writeFileSync(
      path.join(outDir, 'mosaic.json'),
      JSON.stringify(
        {
          version: 1,
          snapshotId,
          sourceSha256: sha,
          config: mosaicConfig,
          buildingProvider: provider.provenance,
          shards: plan.shards.map((s) => ({ id: s.id, file: s.id + '.sqlite' })),
        },
        null,
        2,
      ),
    );
    return outDir;
  };

  const v6Out = bakeMosaic('mosaic-v6', bagV6);
  const prioOut = bakeMosaic('mosaic-priority', bagPrio);
  const reportPath = path.join(dir, 'policy-diff.json');

  execFileSync(
    process.execPath,
    [
      '--import',
      'tsx',
      'scripts/compare-3dbag-policies.ts',
      v6Out,
      prioOut,
      reportPath,
      '--allow-custom-snapshot',
    ],
    { encoding: 'utf8' },
  );

  const diff = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
  assert.equal(diff.coverageComparison.totalLogical, 4);
  assert.equal(diff.coverageComparison.v6.imported.count, 1); // way/953 only
  assert.equal(diff.coverageComparison.priority.imported.count, 2); // way/953 + way/950
  assert.equal(diff.recovered.total.count, 1); // way/950 recovered!
  assert.equal(diff.recovered.byLod['2.2'].count, 1);
  assert.equal(diff.regressed.total.count, 0);
  // way/950 protrudes +1.5 m * 20 m = +30 m² newly occupied, 0 m² unoccupied
  assert.ok(Math.abs(diff.footprintAreaChanges.recoveredOnly.newlyOccupiedAreaM2 - 30) < 0.05);
  assert.ok(Math.abs(diff.footprintAreaChanges.recoveredOnly.unoccupiedOsmAreaM2 - 0) < 0.05);
  // way/951 & way/952 were disagreement in v6 -> newly revealed neighbour:vs-bag-overlap conflicts in priority!
  assert.equal(diff.rejectionChanges.newlyRevealedConflicts.count, 2);
  // Zero cross-shard decision discrepancies & zero unpaired seam vertices across the x=0 shard seam!
  assert.equal(diff.geometryAndSeamComparison.delta.priorityDecisionDifferences, 0);
  assert.equal(diff.geometryAndSeamComparison.delta.priorityUnpairedSeams, 0);
  assert.equal(diff.geometryAndSeamComparison.delta.logicalMissing, 0);
  assert.equal(diff.geometryAndSeamComparison.delta.logicalExtra, 0);
  assert.equal(diff.geometryAndSeamComparison.delta.nonBuildingChangedTiles, 0);
  assert.equal(diff.inspectionSamples.largestRecovered[0].id, 'way/950');
  assert.equal(diff.inspectionSamples.largestNewlyRevealedConflicts.length, 2);
});




