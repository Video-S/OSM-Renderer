import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { deflateSync } from 'node:zlib';
import * as T from 'three';
import { BagProvider, type BagSelectionPolicy, type BagAuditEntry } from '../server/tiles/BagProvider';
import {
  bakeStudyRegionTilesToSqlite,
  disposeIngestedStudyRegionPlans,
} from '../server/tiles/OfflineHengeloTileBaker';
import { TilePackSqliteStore } from '../server/tiles/TilePackSqliteStore';
import { createAlignedStudyGrid } from './tiling/TileGrid';
import { ingestCanonicalStudyGeoJson } from './tiling/TiledStudyPipeline';
import { reconstructTileSceneFromDecoded } from './tiling/TileSceneReconstructor';
import { ThemeMaterialRegistry } from './tiling/ThemeMaterialRegistry';
import { resolveInspectedFeature } from './GeometryBuilder';
import { resolvePhysicalObjectContexts } from './PhysicalObjectContextResolver';
import { parseRegionalPilotBakeArgs } from '../../scripts/bake-regional-pilot';
import {
  buildGeometryDeltaSummary,
  summarizeAudits,
} from '../../scripts/compare-3dbag-policies';
import type { BuildingFeature } from '../types/MapFeature';

const anchor = createAlignedStudyGrid({
  name: 'tkt056',
  centerLonLat: [6.89, 52.22],
  cols: 2,
  rows: 2,
  tileSizeMeters: 1024,
});
const { originEasting: E, originNorthing: N } = anchor.projection;
const SHA = 'b'.repeat(64);

function rectRing(x0: number, z0: number, x1: number, z1: number): [number, number][] {
  return [
    [x0, z0],
    [x1, z0],
    [x1, z1],
    [x0, z1],
    [x0, z0],
  ];
}

function lShapeRing(
  x0: number,
  z0: number,
  x1: number,
  z1: number,
  wingX1: number,
  wingZ1: number,
): [number, number][] {
  return [
    [x0, z0],
    [wingX1, z0],
    [wingX1, wingZ1],
    [x1, wingZ1],
    [x1, z1],
    [x0, z1],
    [x0, z0],
  ];
}

function toGeoPolygon(rings: [number, number][][], id: string, properties: Record<string, unknown>) {
  return {
    type: 'Feature' as const,
    id,
    properties,
    geometry: {
      type: 'Polygon' as const,
      coordinates: rings.map((r) => r.map(([x, z]) => anchor.projection.toGeo(x, z))),
    },
  };
}

function toGeoPoint(x: number, z: number, id: string, properties: Record<string, unknown>) {
  return {
    type: 'Feature' as const,
    id,
    properties,
    geometry: {
      type: 'Point' as const,
      coordinates: anchor.projection.toGeo(x, z),
    },
  };
}

/**
 * Builds a closed extruded 3DBAG mesh in UTM-world coordinates (E + x, h, z - N)
 * from one or more local rings (outer ring + optional courtyard hole rings).
 */
function buildBoxMeshFromRings(ringsLocal: [number, number][][], height: number) {
  const utmRings = ringsLocal.map((ring) => ring.map(([x, z]) => [E + x, z - N] as [number, number]));
  const walls: number[] = [];
  for (const r of utmRings) {
    for (let i = 0; i < r.length - 1; i++) {
      const a = r[i];
      const b = r[i + 1];
      walls.push(
        a[0], 0, a[1],
        a[0], height, a[1],
        b[0], 0, b[1],
        b[0], 0, b[1],
        a[0], height, a[1],
        b[0], height, b[1],
      );
    }
  }
  const outer = utmRings[0];
  // Triangulate simple convex/L-shape roof/ground using fan or ShapeUtils
  const shape = new T.Shape(outer.slice(0, -1).map(([x, z]) => new T.Vector2(x, z)));
  for (let hIdx = 1; hIdx < utmRings.length; hIdx++) {
    shape.holes.push(new T.Path(utmRings[hIdx].slice(0, -1).map(([x, z]) => new T.Vector2(x, z))));
  }
  const pts: T.Vector2[] = [
    ...outer.slice(0, -1).map(([x, z]) => new T.Vector2(x, z)),
    ...utmRings.slice(1).flatMap((h) => h.slice(0, -1).map(([x, z]) => new T.Vector2(x, z))),
  ];
  const faces = T.ShapeUtils.triangulateShape(
    outer.slice(0, -1).map(([x, z]) => new T.Vector2(x, z)),
    utmRings.slice(1).map((h) => h.slice(0, -1).map(([x, z]) => new T.Vector2(x, z))),
  );
  const roof: number[] = [];
  const ground: number[] = [];
  for (const [ia, ib, ic] of faces) {
    const pa = pts[ia];
    const pb = pts[ib];
    const pc = pts[ic];
    roof.push(pa.x, height, pa.y, pc.x, height, pc.y, pb.x, height, pb.y);
    ground.push(pa.x, 0, pa.y, pb.x, 0, pb.y, pc.x, 0, pc.y);
  }
  return {
    outline: utmRings,
    mesh: {
      RoofSurface: roof,
      GroundSurface: ground,
      WallSurface: walls,
    },
  };
}

interface BagRowSpec {
  id: string;
  status: string;
  lod?: string;
  height?: number;
  ringsLocal?: [number, number][][];
  providerOverlaps?: Array<{ other: string; areaM2: number }>;
  screenCrossings?: Array<{ kind: string; id: string; areaM2: number }>;
  quality?: Record<string, unknown>;
}

function createScreenedBagDb(
  dir: string,
  rows: BagRowSpec[],
  screenPolicy: 'plan-v2' | 'plan-v3' | 'plan-v4' = 'plan-v4',
  ambiguousIds: string[] = [],
): string {
  const file = path.join(dir, `bag-${screenPolicy}.sqlite`);
  const db = new DatabaseSync(file);
  db.exec(
    'create table metadata(info); create table buildings(id text primary key, x real, Xmax real, z real, Zmax real, status text, payload blob); create table ambiguous(id text primary key)',
  );
  db.prepare('insert into metadata values(?)').run(
    JSON.stringify({
      format: 1,
      osm: SHA,
      preparePolicy: 'prepare-v3',
      screen: { policy: screenPolicy },
      manifest: { release: 'tkt056-fixture', bounds: [E - 8192, N - 8192, E + 8192, N + 8192] },
    }),
  );
  const ins = db.prepare('insert into buildings values(?,?,?,?,?,?,?)');
  for (const row of rows) {
    const payloadObj: Record<string, unknown> = {
      lod: row.lod ?? (['2.2', '1.3', '1.2'].includes(row.status) ? row.status : '2.2'),
      height: row.height ?? 12,
      quality: { b3_h_maaiveld: 20, ...(row.quality ?? {}) },
      attempts: {},
    };
    let minX = NaN;
    let maxX = NaN;
    let minZ = NaN;
    let maxZ = NaN;
    if (row.ringsLocal) {
      const built = buildBoxMeshFromRings(row.ringsLocal, row.height ?? 12);
      payloadObj.outline = built.outline;
      payloadObj.mesh = built.mesh;
      minX = Infinity;
      maxX = -Infinity;
      minZ = Infinity;
      maxZ = -Infinity;
      for (const ring of built.outline) {
        for (const [ux, uz] of ring) {
          if (ux < minX) minX = ux;
          if (ux > maxX) maxX = ux;
          if (uz < minZ) minZ = uz;
          if (uz > maxZ) maxZ = uz;
        }
      }
    }
    if (row.providerOverlaps) payloadObj.providerOverlaps = row.providerOverlaps;
    if (row.screenCrossings) payloadObj.screenCrossings = row.screenCrossings;
    ins.run(
      row.id,
      Number.isFinite(minX) ? minX : null,
      Number.isFinite(maxX) ? maxX : null,
      Number.isFinite(minZ) ? minZ : null,
      Number.isFinite(maxZ) ? maxZ : null,
      row.status,
      deflateSync(JSON.stringify(payloadObj)),
    );
  }
  const insAmb = db.prepare('insert into ambiguous values(?)');
  for (const id of ambiguousIds) insAmb.run(id);
  db.close();
  return file;
}

function runIngestWithPolicy(
  features: unknown[],
  dbFile: string,
  policy: BagSelectionPolicy,
  grid = anchor,
) {
  const bag = new BagProvider(dbFile, SHA, 1024, { selectionPolicy: policy });
  let runProceduralCalls = 0;
  const proceduralInputIds: string[] = [];
  let audit: BagAuditEntry[] = [];
  const ingested = ingestCanonicalStudyGeoJson(
    { type: 'FeatureCollection', features: features as any[] },
    grid,
    policy === 'authoritative'
      ? {
          resolveBuildingPhysics: (all, runProcedural) => {
            const out = bag.resolveAuthoritative(all, grid, (subset) => {
              runProceduralCalls++;
              proceduralInputIds.push(...subset.map((b) => b.id));
              return runProcedural(subset);
            });
            audit = out.audit;
            return out.resolved;
          },
        }
      : {
          onBuildingVolumes: (all, res) => {
            audit = bag.apply(all, res, grid);
          },
        },
  );
  const identity = bag.identity;
  bag.close();
  return { ingested, audit, runProceduralCalls, proceduralInputIds, identity };
}

test('1 & 2. Authoritative accepts substantial footprint & asymmetric centroid differences while still rejecting wrong-ID disjoint matches', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tkt056-fp-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // Building A: OSM is a rough 20x20 square, 3DBAG is an asymmetric L-shape with shifted centroid
  // (overlapRatioMin ~ 0.65, areaRatio ~ 0.45, centroid offset ~ 5.5 m -> exceeds priority cap, valid in authoritative)
  const refA = '0153100000000001';
  const osmA = rectRing(0, 0, 20, 20);
  const bagA = lShapeRing(2, 2, 20, 34, 42, 16);

  // Building B: Wrong ref:bag pointing to a completely disjoint building 40 m away -> must be rejected!
  const refB = '0153100000000002';
  const osmB = rectRing(100, 0, 110, 10);
  const bagB = rectRing(145, 0, 155, 10);

  const dbFile = createScreenedBagDb(dir, [
    { id: refA, status: '2.2', height: 14, ringsLocal: [bagA] },
    { id: refB, status: '2.2', height: 10, ringsLocal: [bagB] },
  ]);

  const features = [
    toGeoPolygon([osmA], 'way/101', { building: 'commercial', 'ref:bag': refA, name: 'Asymmetric Hall' }),
    toGeoPolygon([osmB], 'way/102', { building: 'house', 'ref:bag': refB }),
  ];

  // Conservative rejects A (footprint disagreement) and B (disjoint)
  const cons = runIngestWithPolicy(features, dbFile, 'conservative');
  t.after(() => disposeIngestedStudyRegionPlans(cons.ingested));
  assert.equal(cons.ingested.data.buildings.filter((b) => b.importedShell).length, 0);

  // Priority rejects A (outside-envelope / centroid offset) and B (disjoint)
  const prio = runIngestWithPolicy(features, dbFile, 'priority');
  t.after(() => disposeIngestedStudyRegionPlans(prio.ingested));
  assert.equal(prio.ingested.data.buildings.filter((b) => b.importedShell).length, 0);

  // Authoritative accepts both A and B (OSM footprint similarity / offset cannot veto an unambiguously linked valid 3DBAG model)
  const auth = runIngestWithPolicy(features, dbFile, 'authoritative');
  t.after(() => disposeIngestedStudyRegionPlans(auth.ingested));
  const byId = new Map(auth.ingested.data.buildings.map((b) => [b.sourceFeatureId ?? b.id, b]));
  const builtA = byId.get('way/101')!;
  const builtB = byId.get('way/102')!;
  assert.ok(builtA.importedShell, 'Asymmetric building A should be imported under authoritative');
  assert.equal(builtA.physicalGeometry?.provider, '3dbag');
  assert.ok(builtA.physicalGeometry!.boundsXZ.maxX >= 41.9, 'Physical bounds must reflect 3DBAG wing');
  assert.ok(builtB.importedShell, 'Unambiguously linked valid 3DBAG building B must not be vetoed by OSM footprint disagreement');
  assert.equal(builtB.physicalGeometry?.provider, '3dbag');
  const auditB = auth.audit.find((a) => a.id === 'way/102');
  assert.equal(auditB?.source, '2.2');
  assert.equal(auditB?.metrics?.iou, 0, 'OSM disagreement metrics remain recorded for diagnostics');
});

test('3. Building extending well beyond former ±2 m envelope (+8 m wing) is accepted in authoritative and rejected in priority', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tkt056-env-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const ref = '0153100000000003';
  const osmRing = rectRing(0, 0, 20, 20);
  // Symmetric +4 m extension on both west & east: centroidOffset = 0 m, areaRatio = 400/560 = 0.714,
  // overlapRatioMin = 1.0 -> passes priority spatial correspondence, fails ONLY ±2 m outside-envelope!
  const bagRing = rectRing(-4, 0, 24, 20);

  const dbFile = createScreenedBagDb(dir, [
    { id: ref, status: '2.2', height: 11, ringsLocal: [bagRing] },
  ]);
  const features = [toGeoPolygon([osmRing], 'way/201', { building: 'yes', 'ref:bag': ref })];

  const prio = runIngestWithPolicy(features, dbFile, 'priority');
  t.after(() => disposeIngestedStudyRegionPlans(prio.ingested));
  assert.equal(prio.ingested.data.buildings[0].importedShell, undefined);
  assert.equal(prio.audit[0].reason, 'outside-envelope');

  const auth = runIngestWithPolicy(features, dbFile, 'authoritative');
  t.after(() => disposeIngestedStudyRegionPlans(auth.ingested));
  assert.ok(auth.ingested.data.buildings[0].importedShell);
  assert.equal(auth.audit[0].source, '2.2');
  assert.ok((auth.audit[0].physicalArea ?? 0) > auth.audit[0].area + 100);
});

test('4. Imported geometry extending +6 m across tile & shard boundary is discovered consistently on both sides with zero seam defects', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tkt056-seam-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // Anchor x = 0 is the exact boundary between left shard (x in [-1024, 0]) and right shard (x in [0, 1024]).
  // OSM footprint sits completely inside the left shard (x in [-22, -2]),
  // while its authoritative 3DBAG wing extends +6 m into the right shard (x in [-22, +6])!
  const ref = '0153100000000004';
  const osmRing = rectRing(-22, 100, -2, 120);
  const bagRing = rectRing(-22, 100, 6, 120);

  const dbFile = createScreenedBagDb(dir, [
    { id: ref, status: '2.2', height: 12, ringsLocal: [bagRing] },
  ]);
  const features = [
    toGeoPolygon([osmRing], 'way/301', { building: 'industrial', 'ref:bag': ref, name: 'Seam Straddler' }),
  ];

  const shardSpecs = [
    { name: 'left', centerX: -512 },
    { name: 'right', centerX: 512 },
  ];

  const sidecarSources: string[] = [];
  const bakedTris: number[] = [];
  const seamPointSets: Set<string>[] = [];

  for (const s of shardSpecs) {
    const grid = createAlignedStudyGrid({
      name: s.name,
      centerLonLat: anchor.projection.toGeo(s.centerX, 512),
      cols: 1,
      rows: 1,
      tileSizeMeters: 1024,
    });
    const outPath = path.join(dir, `${s.name}.sqlite`);
    const { ingested, audit, identity } = runIngestWithPolicy(features, dbFile, 'authoritative', grid);
    bakeStudyRegionTilesToSqlite({
      ingested,
      outPath,
      providerIdentity: identity,
      snapshotId: 'synthetic',
      sourceSha256: SHA,
    });
    disposeIngestedStudyRegionPlans(ingested);

    const rec = audit.find((r) => r.id === 'way/301');
    assert.ok(rec, `Shard ${s.name} must record decision for way/301`);
    sidecarSources.push(rec.source);

    const store = new TilePackSqliteStore(outPath, {
      allowCustomSnapshot: true,
      expectedSnapshotId: 'synthetic',
      expectedSourceSha256: SHA,
    });
    const decoded = store.getTileDecoded(0, grid.minTx, grid.minTy);
    store.close();
    assert.ok(decoded, `Shard ${s.name} must emit non-empty tile containing the clipped 3DBAG geometry`);
    const registry = new ThemeMaterialRegistry();
    const recon = reconstructTileSceneFromDecoded(decoded, { materialRegistry: registry });
    const bGroup = recon.scene.buildingsGroup;
    bGroup.position.set(
      grid.projection.originEasting - E,
      0,
      N - grid.projection.originNorthing,
    );
    bGroup.updateMatrixWorld(true);
    let bTris = 0;
    const seamPts: Array<[number, number]> = [];
    bGroup.traverse((obj) => {
      const m = obj as T.Mesh;
      if (m.isMesh && m.geometry?.attributes?.position) {
        const pos = m.geometry.attributes.position;
        const idx = m.geometry.index;
        bTris += idx ? idx.count / 3 : pos.count / 3;
        const v = new T.Vector3();
        for (let i = 0; i < pos.count; i++) {
          v.fromBufferAttribute(pos, i).applyMatrix4(m.matrixWorld);
          if (Math.abs(v.x) < 1e-3) {
            seamPts.push([Math.round(v.y * 100), Math.round(v.z * 100)]);
          }
        }
      }
    });
    bakedTris.push(bTris);
    seamPointSets.push(new Set(seamPts.map(([y, z]) => `${y}:${z}`)));
    recon.dispose();
    registry.dispose();
  }

  assert.deepEqual(sidecarSources, ['2.2', '2.2'], 'Both shards must choose 2.2 identically');
  assert.ok(bakedTris[0] > 0, 'Left shard must render clipped portion of 3DBAG building');
  assert.ok(bakedTris[1] > 0, 'Right shard must render the +6 m wing that crossed the shard seam');
  assert.ok(seamPointSets[0].size > 0, 'Left shard must have clipped seam vertices on x=0');
  assert.deepEqual(
    [...seamPointSets[0]].sort(),
    [...seamPointSets[1]].sort(),
    'Zero unpaired seam vertices across shard boundary x=0',
  );
});

test('5. Complex church fixture (nave + transepts + elevated bell tower min_height=15) resolves from 3DBAG WITHOUT procedural assembly and preserves picking provenance', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tkt056-church-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const refChurch = '0153100000000005';
  const churchOuter = rectRing(0, 0, 36, 20);
  const navePart = rectRing(8, 2, 34, 18);
  const towerPart = rectRing(0, 4, 8, 16); // elevated bell tower/spire min_height=15, height=48
  const bagChurch = rectRing(-1, -1, 37, 21);

  const dbFile = createScreenedBagDb(dir, [
    { id: refChurch, status: '2.2', height: 48, ringsLocal: [bagChurch] },
  ]);

  const features = [
    toGeoPolygon([churchOuter], 'way/400', {
      building: 'church',
      amenity: 'place_of_worship',
      name: 'Grote Kerk Test',
      'ref:bag': refChurch,
    }),
    toGeoPolygon([navePart], 'way/401', {
      'building:part': 'yes',
      height: '18',
      _partRelations: ['rel/900'],
    }),
    toGeoPolygon([towerPart], 'way/402', {
      'building:part': 'tower',
      min_height: '15',
      height: '48',
      _partRelations: ['rel/900'],
    }),
  ];
  // Attach _outlineRelations to host
  (features[0].properties as any)._outlineRelations = ['rel/900'];

  // Under priority, elevated min_height=15 bell tower caused whole-group rejection!
  const prio = runIngestWithPolicy(features, dbFile, 'priority');
  t.after(() => disposeIngestedStudyRegionPlans(prio.ingested));
  assert.equal(prio.ingested.data.buildings.filter((b) => b.importedShell).length, 0);

  // Under authoritative, the church is resolved directly from 3DBAG WITHOUT running procedural assembly on it!
  const auth = runIngestWithPolicy(features, dbFile, 'authoritative');
  t.after(() => disposeIngestedStudyRegionPlans(auth.ingested));
  assert.equal(auth.ingested.data.buildings.length, 1);
  const church = auth.ingested.data.buildings[0];
  assert.ok(church.importedShell, 'Church must be imported from 3DBAG');
  assert.equal(church.sourceFeatureId, 'way/400');
  assert.ok(!auth.proceduralInputIds.some((id) => id.startsWith('way/400')), 'Host must NOT pass through procedural assembly');
  assert.ok(!auth.proceduralInputIds.some((id) => id.startsWith('way/401')), 'Absorbed nave part must NOT pass through procedural assembly');
  assert.ok(!auth.proceduralInputIds.some((id) => id.startsWith('way/402')), 'Absorbed tower part must NOT pass through procedural assembly');
  assert.deepEqual(
    [...(church.importedShell.replacedPartIds ?? [])].sort(),
    ['way/401', 'way/402'],
    'All absorbed part IDs must be preserved for picking provenance',
  );

  // Verify baked picking includes both host and absorbed part IDs
  const outPath = path.join(dir, 'church.sqlite');
  bakeStudyRegionTilesToSqlite({
    ingested: auth.ingested,
    outPath,
    providerIdentity: auth.identity,
    snapshotId: 'synthetic',
    sourceSha256: SHA,
  });

  const store = new TilePackSqliteStore(outPath, {
    allowCustomSnapshot: true,
    expectedSnapshotId: 'synthetic',
    expectedSourceSha256: SHA,
  });
  const entries = store.listManifestEntries(0);
  let inspectedIds: string[] = [];
  const registry = new ThemeMaterialRegistry();
  for (const e of entries) {
    const decoded = store.getTileDecoded(0, e.tx, e.ty);
    if (!decoded) continue;
    const recon = reconstructTileSceneFromDecoded(decoded, { materialRegistry: registry });
    recon.scene.buildingsGroup.traverse((obj) => {
      const m = obj as T.Mesh;
      if (m.isMesh) {
        const info = resolveInspectedFeature({ object: m, faceIndex: 0 });
        if (info) {
          inspectedIds.push(
            info.id,
            ...(info.sourceFeatureId ? [info.sourceFeatureId] : []),
            ...(info.sourceFeatureIds ?? []),
          );
        }
      }
    });
    recon.dispose();
  }
  registry.dispose();
  store.close();
  assert.ok(inspectedIds.includes('way/400'));
  assert.ok(inspectedIds.includes('way/401'));
  assert.ok(inspectedIds.includes('way/402'));
});

test('6. Building part carrying its own independent valid ref:bag resolves independently without rejecting host', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tkt056-indpart-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const refHost = '0153100000000006';
  const refPart = '0153100000000007';

  // Complex outline spans both; main wing has refHost, annex part inside outline has its own refPart
  const hostOsm = rectRing(0, 0, 40, 20);
  const annexPartOsm = rectRing(25, 0, 40, 20);
  const bagHost = rectRing(0, 0, 24.5, 20);
  const bagPart = rectRing(25.0, 0, 40, 20);

  const dbFile = createScreenedBagDb(dir, [
    { id: refHost, status: '2.2', height: 14, ringsLocal: [bagHost] },
    { id: refPart, status: '2.2', height: 9, ringsLocal: [bagPart] },
  ]);

  const features = [
    toGeoPolygon([hostOsm], 'way/500', { building: 'office', 'ref:bag': refHost, name: 'Campus Main' }),
    toGeoPolygon([annexPartOsm], 'way/501', { 'building:part': 'yes', 'ref:bag': refPart, height: '9' }),
  ];

  const auth = runIngestWithPolicy(features, dbFile, 'authoritative');
  t.after(() => disposeIngestedStudyRegionPlans(auth.ingested));
  const imported = auth.ingested.data.buildings.filter((b) => b.importedShell);
  assert.equal(imported.length, 2, 'Both host and independent-ref:bag part must resolve from 3DBAG');
  const partAudit = auth.audit.find((a) => a.id === 'way/501');
  assert.equal(partAudit?.isIndependentPart, true);
  assert.equal(partAudit?.source, '2.2');
});

test('7 & 11b. Courtyard / holed multipolygon preserves hole in physicalGeometry and attaches courtyard entrance to hole wall', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tkt056-courtyard-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const ref = '0153100000000008';
  const outerOsm = rectRing(0, 0, 40, 40);
  const holeOsm = rectRing(12, 12, 28, 28);
  // Shifted 3DBAG courtyard inner wall: east courtyard wall shifted from x=28 to x=27 (+1 m shift inward)
  const outerBag = rectRing(0, 0, 40, 40);
  const holeBag = rectRing(12, 12, 27, 28);

  const dbFile = createScreenedBagDb(dir, [
    { id: ref, status: '2.2', height: 12, ringsLocal: [outerBag, holeBag] },
  ]);

  const features = [
    toGeoPolygon([outerOsm, holeOsm], 'relation/600', {
      building: 'apartments',
      'ref:bag': ref,
    }),
    // Entrance placed on the east courtyard hole wall at (28, 20)
    toGeoPoint(28, 20, 'node/601', {
      entrance: 'staircase',
    }),
  ];

  const auth = runIngestWithPolicy(features, dbFile, 'authoritative');
  t.after(() => disposeIngestedStudyRegionPlans(auth.ingested));
  const bldg = auth.ingested.data.buildings[0];
  assert.ok(bldg.importedShell);
  assert.equal(bldg.physicalGeometry?.footprint.length, 2, 'Outer ring + courtyard hole must be preserved');

  const entrance = auth.ingested.data.landmarks.find((l) => l.sourceFeatureId === 'node/601')!;
  const ctx = auth.ingested.precomputedGlobalPlans.physicalObjectPlan?.contextsByLandmarkId.get(entrance.id);
  assert.ok(ctx, 'Courtyard entrance must have resolved physical context');
  assert.equal(ctx.attachmentStatus, 'attached_physical_wall');
  assert.equal(ctx.attachedProvider, '3dbag');
  // Entrance should snap left from x=28 to x=27 (offsetX ≈ -1.0 m)
  assert.ok(Math.abs((ctx.offsetX ?? 0) - (-1.0)) < 0.15,
    `Expected offsetX ≈ -1.0, got ${ctx.offsetX}`);
  assert.ok((ctx.attachmentShiftM ?? 0) > 0.85 && (ctx.attachmentShiftM ?? 0) < 1.15);
  // Normal should face INTO the courtyard (towards -X: sin(yaw) ≈ -1, cos(yaw) ≈ 0)
  const yaw = ctx.yaw!;
  assert.ok(Math.sin(yaw) < -0.9, `Courtyard entrance normal must point into courtyard (-X), sin(yaw)=${Math.sin(yaw)}`);
});

test('8. Traversable building_passage triggers fallback while disjoint overhead canopy survives as procedural sibling', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tkt056-pass-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // Case A: Host with a traversable tunnel=building_passage part intersecting 3DBAG outline -> falls back
  const refPass = '0153100000000009';
  const passHost = rectRing(0, 0, 24, 16);
  const passPart = rectRing(10, 0, 14, 16);

  // Case B: Host with a disjoint external open canopy (building:part=roof, outside 3DBAG outline) -> host gets 3DBAG AND canopy survives
  const refCanopy = '0153100000000010';
  const canopyHost = rectRing(60, 0, 80, 16);
  const canopyPart = rectRing(82, 2, 92, 14); // external canopy linked via relation

  const dbFile = createScreenedBagDb(dir, [
    { id: refPass, status: '2.2', height: 12, ringsLocal: [passHost] },
    { id: refCanopy, status: '2.2', height: 12, ringsLocal: [canopyHost] },
  ]);

  const features = [
    toGeoPolygon([passHost], 'way/700', { building: 'apartments', 'ref:bag': refPass }),
    toGeoPolygon([passPart], 'way/701', { 'building:part': 'yes', tunnel: 'building_passage', min_height: '4', height: '12' }),
    toGeoPolygon([canopyHost], 'way/710', { building: 'station', 'ref:bag': refCanopy, _outlineRelations: ['rel/710'] }),
    toGeoPolygon([canopyPart], 'way/711', { 'building:part': 'roof', min_height: '4', height: '5', _partRelations: ['rel/710'] }),
  ];

  const auth = runIngestWithPolicy(features, dbFile, 'authoritative');
  t.after(() => disposeIngestedStudyRegionPlans(auth.ingested));
  const auditPass = auth.audit.find((a) => a.id === 'way/700');
  assert.equal(auditPass?.source, 'osm');
  assert.equal(auditPass?.detail, 'passage-preservation');

  const builtHostB = auth.ingested.data.buildings.find((b) => (b.sourceFeatureId ?? b.id) === 'way/710');
  const builtCanopyB = auth.ingested.data.buildings.find((b) => (b.sourceFeatureId ?? b.id) === 'way/711');
  assert.ok(builtHostB?.importedShell, 'Station host should receive 3DBAG shell');
  assert.ok(builtCanopyB && !builtCanopyB.importedShell, 'External canopy part must survive as procedural sibling');
});

test('9. WP5 emitted-representation conflict resolution: unlinked raw overlap allowed, tiny shared-wall sliver waived, genuine bag-vs-bag and bag-vs-osm overlaps rejected', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tkt056-wp5-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // 9a: Building with raw providerOverlaps in plan-v3 against an UNLINKED 3DBAG row -> still ACCEPTED!
  const refUnlinkedActive = '0153100000000011';
  const refUnlinkedGhost = '0153100000000099';
  // 9b: Two adjoining emitted 3DBAG buildings with a tiny 0.04 m × 10 m = 0.4 m² shared-wall sliver -> BOTH ACCEPTED!
  const refSliverA = '0153100000000012';
  const refSliverB = '0153100000000013';
  // 9c: Two emitted 3DBAG buildings with a genuine 3 m × 8 m = 24 m² overlap -> BOTH REJECTED!
  const refClashA = '0153100000000014';
  const refClashB = '0153100000000015';
  // 9d: Emitted 3DBAG building intruding 3 m × 8 m into an independent procedural OSM neighbour -> REJECTED!
  const refIntruder = '0153100000000016';

  const dbFile = createScreenedBagDb(dir, [
    {
      id: refUnlinkedActive,
      status: '2.2',
      height: 10,
      ringsLocal: [rectRing(0, 0, 12, 12)],
      providerOverlaps: [{ other: refUnlinkedGhost, areaM2: 14.0 }],
    },
    { id: refUnlinkedGhost, status: '2.2', height: 10, ringsLocal: [rectRing(6, 0, 18, 12)] },
    { id: refSliverA, status: '2.2', height: 10, ringsLocal: [rectRing(40, 0, 50.04, 10)] },
    { id: refSliverB, status: '2.2', height: 10, ringsLocal: [rectRing(50.0, 0, 60, 10)] },
    { id: refClashA, status: '2.2', height: 10, ringsLocal: [rectRing(90, 0, 103, 10)] },
    { id: refClashB, status: '2.2', height: 10, ringsLocal: [rectRing(100, 0, 112, 10)] },
    { id: refIntruder, status: '2.2', height: 10, ringsLocal: [rectRing(140, 0, 154, 10)] },
  ]);

  const features = [
    toGeoPolygon([rectRing(0, 0, 12, 12)], 'way/801', { building: 'house', 'ref:bag': refUnlinkedActive }),
    toGeoPolygon([rectRing(40, 0, 50, 10)], 'way/802', { building: 'house', 'ref:bag': refSliverA }),
    toGeoPolygon([rectRing(50, 0, 60, 10)], 'way/803', { building: 'house', 'ref:bag': refSliverB }),
    toGeoPolygon([rectRing(90, 0, 100, 10)], 'way/804', { building: 'house', 'ref:bag': refClashA }),
    toGeoPolygon([rectRing(100, 0, 112, 10)], 'way/805', { building: 'house', 'ref:bag': refClashB }),
    toGeoPolygon([rectRing(140, 0, 150, 10)], 'way/806', { building: 'house', 'ref:bag': refIntruder }),
    toGeoPolygon([rectRing(151, 0, 161, 10)], 'way/807', { building: 'shed' }), // independent OSM-only neighbour
  ];

  const auth = runIngestWithPolicy(features, dbFile, 'authoritative');
  t.after(() => disposeIngestedStudyRegionPlans(auth.ingested));
  const auditById = new Map(auth.audit.map((a) => [a.id, a]));
  const builtById = new Map(auth.ingested.data.buildings.map((b) => [b.sourceFeatureId ?? b.id, b]));

  assert.equal(auditById.get('way/801')?.source, '2.2', 'Unlinked raw DB overlap must not block active building');
  assert.equal(auditById.get('way/802')?.source, '2.2', 'Tiny shared-wall sliver building A must be accepted');
  assert.equal(auditById.get('way/803')?.source, '2.2', 'Tiny shared-wall sliver building B must be accepted');
  assert.equal(auditById.get('way/804')?.source, 'osm', 'Genuine bag-vs-bag overlap A must fall back');
  assert.equal(auditById.get('way/804')?.reason, 'conflict');
  assert.equal(auditById.get('way/804')?.detail, 'vs-bag-overlap');
  assert.equal(auditById.get('way/804')?.conflict?.otherId, 'way/805');
  assert.equal(auditById.get('way/805')?.source, 'osm', 'Genuine bag-vs-bag overlap B must fall back');
  assert.equal(auditById.get('way/805')?.reason, 'conflict');
  assert.equal(auditById.get('way/805')?.detail, 'vs-bag-overlap');
  assert.equal(auditById.get('way/805')?.conflict?.otherId, 'way/804');
  // Authoritative 3DBAG building stays intact; overlapping procedural OSM neighbour is trimmed!
  assert.equal(auditById.get('way/806')?.source, '2.2', 'Reserved 3DBAG building must NOT be displaced by procedural OSM neighbour');
  assert.equal(builtById.get('way/806')?.physicalGeometry?.provider, '3dbag');
  const trimmedShed = builtById.get('way/807');
  assert.ok(trimmedShed && !trimmedShed.importedShell, 'Independent OSM neighbour remainder must survive');
  assert.ok(
    trimmedShed.physicalGeometry!.boundsXZ.minX >= 153.99 &&
      trimmedShed.physicalGeometry!.boundsXZ.maxX <= 161.01,
    `Expected trimmed shed X in [154, 161], got [${trimmedShed.physicalGeometry!.boundsXZ.minX}, ${trimmedShed.physicalGeometry!.boundsXZ.maxX}]`,
  );
  assert.ok(Math.abs((auditById.get('way/807')?.trimmedAreaM2 ?? 0) - 30) < 0.1);

  // Verify conservative mode on plan-v4 DB STILL honours raw providerOverlaps conservatively!
  const cons = runIngestWithPolicy(features, dbFile, 'conservative');
  t.after(() => disposeIngestedStudyRegionPlans(cons.ingested));
  const consAudit801 = cons.audit.find((a) => a.id === 'way/801');
  assert.equal(consAudit801?.reason, 'provider-overlap');
});

test('10. Infrastructure conflict check still rejects crossing-road and crossing-railway under authoritative', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tkt056-infra-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const refRoad = '0153100000000017';
  const refRail = '0153100000000018';
  const dbFile = createScreenedBagDb(dir, [
    { id: refRoad, status: 'crossing-road', height: 10, ringsLocal: [rectRing(0, 0, 12, 12)] },
    { id: refRail, status: 'crossing-railway', height: 10, ringsLocal: [rectRing(30, 0, 42, 12)] },
  ]);

  const features = [
    toGeoPolygon([rectRing(0, 0, 12, 12)], 'way/901', { building: 'house', 'ref:bag': refRoad }),
    toGeoPolygon([rectRing(30, 0, 42, 12)], 'way/902', { building: 'house', 'ref:bag': refRail }),
  ];

  const auth = runIngestWithPolicy(features, dbFile, 'authoritative');
  t.after(() => disposeIngestedStudyRegionPlans(auth.ingested));
  assert.equal(auth.audit.find((a) => a.id === 'way/901')?.reason, 'crossing-road');
  assert.equal(auth.audit.find((a) => a.id === 'way/902')?.reason, 'crossing-railway');
  assert.equal(auth.ingested.data.buildings.filter((b) => b.importedShell).length, 0);
});

test('11. Entrance attachment snaps onto shifted 3DBAG wall (including absorbed part nodes), flags >4 m as unresolved_distance, and leaves OSM-only unchanged', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tkt056-ent-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // Building 1: OSM south wall at z=20; 3DBAG south wall shifted +1.8 m to z=21.8 (within 4.0 m snap threshold)
  const refSnap = '0153100000000019';
  // Building 2: OSM south wall at z=20; 3DBAG south wall shifted +6.5 m to z=26.5 (exceeds 4.0 m -> unresolved_distance!)
  const refFar = '0153100000000020';

  const dbFile = createScreenedBagDb(dir, [
    { id: refSnap, status: '2.2', height: 12, ringsLocal: [rectRing(0, 0, 20, 21.8)] },
    { id: refFar, status: '2.2', height: 12, ringsLocal: [rectRing(50, 0, 70, 26.5)] },
  ]);

  const features = [
    toGeoPolygon([rectRing(0, 0, 20, 20)], 'way/1001', {
      building: 'church',
      'ref:bag': refSnap,
      _ringNodeIds: ['9001', '9002', '9003', '9004', '9001'],
    }),
    // Absorbed building:part whose node hosts the entrance!
    toGeoPolygon([rectRing(4, 16, 16, 20)], 'way/1002', {
      'building:part': 'yes',
      height: '12',
      _ringNodeIds: ['9101', '9102', '1003', '9104', '9101'],
    }),
    toGeoPoint(10, 20, 'node/1003', { entrance: 'main' }),
    toGeoPolygon([rectRing(50, 0, 70, 20)], 'way/1004', {
      building: 'office',
      'ref:bag': refFar,
      _ringNodeIds: ['9201', '9202', '1005', '9204', '9201'],
    }),
    toGeoPoint(60, 20, 'node/1005', { entrance: 'main' }),
    // Pure OSM building with entrance
    toGeoPolygon([rectRing(100, 0, 120, 20)], 'way/1006', {
      building: 'house',
      _ringNodeIds: ['9301', '9302', '1007', '9304', '9301'],
    }),
    toGeoPoint(110, 20, 'node/1007', { entrance: 'yes' }),
  ];

  const auth = runIngestWithPolicy(features, dbFile, 'authoritative');
  t.after(() => disposeIngestedStudyRegionPlans(auth.ingested));

  const plan = resolvePhysicalObjectContexts({
    landmarks: auth.ingested.data.landmarks,
    barriers: auth.ingested.data.barriers,
    buildings: auth.ingested.data.buildings,
    roads: auth.ingested.data.roads,
    railways: auth.ingested.data.railways,
  });

  const lmPart = auth.ingested.data.landmarks.find((l) => l.sourceFeatureId === 'node/1003')!;
  const lmFar = auth.ingested.data.landmarks.find((l) => l.sourceFeatureId === 'node/1005')!;
  const lmOsm = auth.ingested.data.landmarks.find((l) => l.sourceFeatureId === 'node/1007')!;

  const ctxPart = plan.contextsByLandmarkId.get(lmPart.id)!;
  const ctxFar = plan.contextsByLandmarkId.get(lmFar.id)!;
  const ctxOsm = plan.contextsByLandmarkId.get(lmOsm.id)!;

  assert.equal(ctxPart.attachmentStatus, 'attached_physical_wall');
  assert.equal(ctxPart.attachedProvider, '3dbag');
  assert.ok(Math.abs((ctxPart.offsetZ ?? 0) - 1.8) < 0.15,
    `Expected offsetZ ≈ 1.8, got ${ctxPart.offsetZ}`);
  assert.equal(ctxFar.attachmentStatus, 'unresolved_distance',
    'Entrance > 4.0 m from shifted physical wall must be flagged unresolved_distance, not teleported');
  assert.ok(
    Math.hypot(ctxFar.offsetX ?? 0, ctxFar.offsetZ ?? 0) < 0.15,
    'Unresolved entrance must remain at its OSM wall position (no 6.5 m teleport)',
  );
  assert.equal(ctxOsm.attachmentStatus, 'attached_osm_wall');
  assert.equal(ctxOsm.attachedProvider, 'osm');

  assert.equal(plan.diagnostics.entrancesAttachedTo3dbagWalls, 1);
  assert.equal(plan.diagnostics.entrancesShiftedToPhysicalWall, 1);
  assert.equal(plan.diagnostics.entrancesUnresolvedPhysicalWall, 1);
});

test('12. Deterministic selection across repeated runs, OSM-only invariance, and CLI argument parsing', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tkt056-det-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // CLI argument checks
  assert.equal(
    parseRegionalPilotBakeArgs(['--3dbag=screened.sqlite', '--3dbag-authoritative']).bagAuthoritative,
    true,
  );
  assert.equal(
    parseRegionalPilotBakeArgs(['--3dbag=screened.sqlite', '--3dbag-priority']).bagPriority,
    true,
  );
  const consArgs = parseRegionalPilotBakeArgs(['--3dbag=screened.sqlite']);
  assert.equal(Boolean(consArgs.bagPriority), false);
  assert.equal(Boolean(consArgs.bagAuthoritative), false);
  assert.throws(() => parseRegionalPilotBakeArgs(['--3dbag-authoritative']), /requires --3dbag/);
  assert.throws(
    () => parseRegionalPilotBakeArgs(['--3dbag=screened.sqlite', '--3dbag-priority', '--3dbag-authoritative']),
    /mutually exclusive/,
  );

  // Determinism check across two runs
  const ref = '0153100000000021';
  const dbFile = createScreenedBagDb(dir, [
    { id: ref, status: '2.2', height: 11, ringsLocal: [rectRing(0, 0, 26, 20)] },
  ]);
  const features = [
    toGeoPolygon([rectRing(0, 0, 20, 20)], 'way/1101', { building: 'house', 'ref:bag': ref }),
    toGeoPolygon([rectRing(40, 0, 50, 10)], 'way/1102', { building: 'shed' }),
  ];

  const r1 = runIngestWithPolicy(features, dbFile, 'authoritative');
  const r2 = runIngestWithPolicy(features, dbFile, 'authoritative');
  t.after(() => {
    disposeIngestedStudyRegionPlans(r1.ingested);
    disposeIngestedStudyRegionPlans(r2.ingested);
  });
  assert.deepEqual(r1.audit, r2.audit);

  // Authoritative requires plan-v4 (rejects plan-v2 and plan-v3 cleanly)
  const dbV2 = createScreenedBagDb(dir, [], 'plan-v2');
  const dbV3 = createScreenedBagDb(dir, [], 'plan-v3');
  assert.throws(
    () => new BagProvider(dbV2, SHA, 1024, { selectionPolicy: 'authoritative' }),
    /plan-v4/,
  );
  assert.throws(
    () => new BagProvider(dbV3, SHA, 1024, { selectionPolicy: 'authoritative' }),
    /plan-v4/,
  );

  // OSM-only run works with zero BagProvider and populates uniform osm physicalGeometry
  const osmOnly = ingestCanonicalStudyGeoJson(
    { type: 'FeatureCollection', features: features as any[] },
    anchor,
  );
  t.after(() => disposeIngestedStudyRegionPlans(osmOnly));
  assert.equal(osmOnly.data.buildings.length, 2);
  for (const b of osmOnly.data.buildings as BuildingFeature[]) {
    assert.equal(b.importedShell, undefined);
    assert.equal(b.physicalGeometry?.provider, 'osm');
  }
});

test('13. WP7 policy comparison reporting math reads real geometryCost keys (non-zero triangles, distinct batches vs draws, physical area)', () => {
  const leftSummary = {
    totals: {
      'triangles.buildings': 5_800_000,
      decoded: 60_500_000,
      'vertices.buildings': 11_600_000,
      decodedVertices: 121_000_000,
      buildingBatches: 551,
      buildingDraws: 412,
      compressedBytes: 230_000_000,
      rawBytes: 610_000_000,
      buildingIsolatedDeflate: 19_000_000,
      nonBuildingChangedTiles: 0,
      nonBuildingNonFoliageChangedTiles: 0,
    },
    decisionDifferences: 0,
    unpaired: 0,
    maxNearestMetres: 0.0001,
    discrepantCrossings: [],
  };
  const rightSummary = {
    totals: {
      'triangles.buildings': 6_100_000,
      decoded: 60_800_000,
      'vertices.buildings': 12_200_000,
      decodedVertices: 121_600_000,
      buildingBatches: 549,
      buildingDraws: 410,
      compressedBytes: 235_000_000,
      rawBytes: 620_000_000,
      buildingIsolatedDeflate: 20_500_000,
      nonBuildingChangedTiles: 2,
      nonBuildingNonFoliageChangedTiles: 0,
    },
    decisionDifferences: 0,
    unpaired: 0,
    maxNearestMetres: 0.0002,
    discrepantCrossings: [],
  };

  const delta = buildGeometryDeltaSummary(leftSummary, rightSummary, 0, 0);
  assert.equal(delta.buildingTriangles.v6, 5_800_000);
  assert.equal(delta.buildingTriangles.priority, 6_100_000);
  assert.equal(delta.buildingTriangles.delta, 300_000);
  assert.equal(delta.totalDecodedTriangles.v6, 60_500_000);
  assert.equal(delta.totalDecodedTriangles.priority, 60_800_000);
  assert.equal(delta.buildingVertices.delta, 600_000);
  assert.equal(delta.totalDecodedVertices.delta, 600_000);
  assert.equal(delta.buildingBatches.v6, 551);
  assert.equal(delta.buildingBatches.priority, 549);
  assert.equal(delta.buildingDraws.v6, 412);
  assert.equal(delta.buildingDraws.priority, 410);
  assert.equal(delta.nonBuildingChangedTiles, 2);
  assert.equal(delta.nonBuildingNonFoliageChangedTiles, 0);

  // Verify summarizeAudits computes both OSM area and resolved physical area
  const audits = new Map<string, BagAuditEntry>([
    [
      'way/1',
      {
        id: 'way/1',
        component: 'way/1',
        ref: 'NL.IMBAG.Pand.0153100000000001',
        source: '2.2',
        reason: '',
        attempts: {},
        area: 100,
        physicalArea: 140,
        e: E,
        n: N,
        groupReplaced: true,
        replacedPartCount: 3,
      },
    ],
    [
      'way/2',
      {
        id: 'way/2',
        component: 'way/2',
        ref: '',
        source: 'osm',
        reason: 'unavailable',
        attempts: {},
        area: 100,
        physicalArea: 100,
        e: E + 50,
        n: N,
      },
    ],
  ]);
  const summary = summarizeAudits(audits);
  assert.equal(summary.totalLogical, 2);
  assert.equal(summary.totalAreaM2, 200);
  assert.equal(summary.totalPhysicalAreaM2, 240);
  assert.equal(summary.imported.count, 1);
  assert.equal(summary.imported.areaM2, 100);
  assert.equal(summary.imported.physicalAreaM2, 140);
  assert.equal(summary.imported.pctArea, 50);
  assert.equal(summary.imported.pctPhysicalArea, 58.333);
  assert.equal(summary.groupReplacedCount, 1);
  assert.equal(summary.groupReplacedPartsTotal, 3);
});
