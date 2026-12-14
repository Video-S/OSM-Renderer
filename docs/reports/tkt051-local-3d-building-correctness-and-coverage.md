# TKT-051 — Local 3D building correctness and coverage

**In progress, 2026-12-14.** Base `324b17eb9d6aed0d60e43e94fc499443451c25de`. The [ticket](../../tickets/TKT-051-local-3d-building-correctness-and-coverage.md) still requires owner verification. [TKT-050](tkt050-regional-land-and-water-coverage.md) is closed.

## Implementation and discrepancies

The checkout has a newer dual-map and Twente baseline than GEMINI.md describes. The historical TKT-047 audit correctly identified F-06 and F-07. The store already expanded type=building relations, but conversion discarded their grouping. LocalGeoJsonProvider already parsed numeric heights, levels, minimum heights, multiple components, holes and type defaults. GeometryBuilder already supported roof-only pillars, themes, material batching and face picking. It also clamped heights to 2.5 m and extrusion depths to 1.5 m. The bake used half-open bounding-box centroid ownership for whole buildings rather than clipping building triangles.

[ADR-0021](../decisions/ADR-0021-local-building-volumes.md) defines physical eligibility, units, dimension precedence, association, fallback, provenance and compatibility. The candidate transfers member roles, resolves volumes in complete projected coordinates, partitions triangulated roofs into slope planes, and clips the final shell. The live path retains clipped 2D footprints for existing consumers. Production tiles retain pickable fragments. Standalone study diagnostics keep the original ownership mode. No LOD, renderer switch, road, rail, navigation, pack format or Regional 2D styling change was required.

## Changed files

Relative to the base, grouped by directory.

- `src/world/` — BuildingLifecycle.ts, BuildingVolumes.ts, BuildingRoof.ts, FeatureCatalogue.ts, LocalGeoJsonProvider.ts, GeometryBuilder.ts, BuildingVolumes.test.ts, GeographicCoverageAudit.test.ts and TilingM1bBakeAndVerify.test.ts.
- `src/world/tiling/` — TiledStudyPipeline.ts, SeamValidator.ts, TilePackContract.ts and ThemeMaterialRegistry.ts. Additional type fields in `src/types/MapFeature.ts`.
- `src/server/osm/` — OverijsselOsmStore.ts, osmDataHandler.ts, GeographicCoverageAudit.ts and LocalBuildingAudit.ts. RegionalVectorMapBuilder.ts under `src/server/regionalMap/` imports the identical absence set. OfflineHengeloTileBaker.ts and TilePackVerifier.ts under `src/server/tiles/` opt into clipped surfaces.
- `scripts/inspect-local-buildings.ts`, tickets 050 and 051, docs/STATUS.md, architecture overview and data pipeline, decision index and ADR-0021, reports index and reports 047, 050 and 051. Generated API files cover MapFeature, FeatureCatalogue, LocalGeoJsonProvider and GeometryBuilder. Generated source locations retain the existing unlinked style to avoid links to the old commit.

## Verification

Node 24.24.0, Linux. The canonical PBF, index, accepted packs and owner audit files were absent. All geometry evidence below is synthetic. No screenshots or visual judgments were used.

```sh
npm ci --no-audit --no-fund
npm test
npm run lint
npm run build
npm run docs:api
node --import tsx --test --test-concurrency=1 src/world/{BuildingVolumes,BuildingBatching,OverijsselOfflineStore,GeographicCoverageAudit,TilingM1bBakeAndVerify,TilingSeamContinuity,RegionalVectorMap}.test.ts
node --import tsx --test --test-concurrency=1 --test-skip-pattern='Browser Web Worker decodes' src/world/*.test.ts
node --import tsx --test-force-exit --test --test-name-pattern='Browser Web Worker decodes' src/world/StreamingThroughputAndLatency.test.ts
```

The standard npm test runner exited 1 before discovery because tsx could not listen on its Unix IPC socket (EPERM). The two final commands together cover all tests. The browser case ran separately because a failed launch left its HTTP server open. The untouched baseline was exported from HEAD with the same dependencies. Lint and production build exited 0. TypeDoc exited 0 with five warnings. The targeted suite passed 71, failed 0 and skipped 2.

| Run | Passed | Failed | Skipped | Total |
|---|---:|---:|---:|---:|
| Owner TKT-050 record | 585 | 9 | 3 | 597 |
| Untouched base in this environment | 579 | 15 | 3 | 597 |
| TKT-051 in this environment | 591 | 15 | 3 | 609 |

The failure names match across both checkouts. Twelve tests were added. None of the nine historical geometry/topology failures was fixed or edited.

### Nine existing failures

1. TKT-001 Regression: Cross-tie sleepers and continuous rails render across switches, overlapping tracks, and short split OSM segments without dropouts
2. Diagnostic provenance tracks retained, chained, and deduplicated features independently
3. Degenerate or self-intersecting path clipping failure records diagnostic and never falls back to overlapping ribbon
4. Issue 1 Regression: validateRoadNetworkGeometry detects same-feature self-overlaps, junction portal gaps, and missing connected roads
5. Issue 3 Regression: Explicit OSM node IDs (nodes, nodeIds, _nodeIds) drive road parsing, chaining, and junction creation end-to-end
6. cuts S3 surface-first candidateBlockerCheckCount by >= 98% while preserving exact blocker/polygon/hole/triangle metrics on S1-S3
7. preserves mapData.railways and rendered 3D railway geometry byte-for-byte before and after Stage C topology enrichment
8. M2.3-B enriches Overpass JSON and OSM 0.6 XML ways with verified per-vertex OSM node IDs and rejects misaligned geometries
9. M2.3-B Renderer Isolation: live server node enrichment does not alter legacy mapData.roads, mapData.railways, chaining, or GeometryBuilder scene meshes

### Additional failures on both checkouts

1. executes an isolated child scaling workload cleanly on Hengelo S1 with full completeness metrics and zero leaks
2. enforces RSS memory limit, wall-clock timeout, and halts larger-scale progression with skipped_due_to_threshold
3. forwards --expose-gc to worker and emits non-overlapping roadSubStagesMs for E2+
4. preserves completed iteration_partial timings and operations when a later iteration times out
5. Playwright E2E: workspace boots regional mosaic directly, preserves canvas on sidebar toggles, clamps camera toolbar, and navigates local search results without external geocoding
6. TKT-041-F2 regression: Browser Web Worker decodes compressed tiles end-to-end into scene and surfaces decode errors explicitly

The four worker benchmark tests depend on the blocked tsx subprocess launcher. Both Playwright cases lacked the requested Chromium headless shell. These results leave browser and subprocess behavior unverified here.

The tests cover raw synthetic PBF → SQLite → member recovery outside a 20 m query, polygon containment and ambiguous ownership, missing coverage, vertical precedence, material slots, shared edges, rotated concavity and courtyard roof area, finite normals, triangle area, picking, theme swaps, disposal, decoded mesh provenance and independent shard projections. The latter preserved one elevated part at 6–12 m with a combined projected roof area of 800 m². This does not close TKT-032.

### Synthetic cost comparison

A temporary measurement harness ran the same existing 4×4, 512 m M1b fixture on each checkout, with BVH enabled. Building metrics were summed from decoded building meshes and deduplicated by component ID and material slot. Database size, timing and peak process RSS cover the whole fixture. One observation per build, taken during concurrent work, cannot establish performance parity.

| Metric | Base | Candidate |
|---|---:|---:|
| Source volumes | 2 | 2 |
| Tile fragments | 2 | 3 |
| Vertices | 72 | 120 |
| Triangles | 24 | 40 |
| Material slots | 4 | 4 |
| Building batches | 2 | 3 |
| SQLite bytes | 122,880 | 122,880 |
| Total bake ms | 215.21 | 240.42 |
| Peak RSS MB as reported | 219.25 | 218.95 |

## Owner procedure in Windows PowerShell

From the repository root on the candidate branch, use the canonical snapshot `overijssel-261114-8ae28196`. The index inspector prints raw tags, member lists, bounding-box centres, province roof-shape frequencies and nearby examples. Review these first. The dry run here confirmed a 12×12 grid of 1,024 m tiles, nine 4×4 shards, tx 339–350 and ty 5648–5659. No real bake ran.

```powershell
$idx = 'data/osm/overijssel-261114-8ae28196.sqlite'
$pbf = 'data/osm/overijssel-261114.osm.pbf'
$regional = 'data/osm/regional-vector-map/twente-full-v15-tkt050.rvmap.sqlite'
$out = 'data/osm/tkt051-candidate'
if ((Get-FileHash $pbf -Algorithm SHA256).Hash -ne '8ae281964831675c89f45db6aaa3566168a224767d3313c7068ad255c5f221c0') { throw 'Wrong PBF' }
if (Test-Path $out) { throw 'Choose a fresh candidate output directory' }
npx tsx scripts/inspect-local-buildings.ts $idx
if ($LASTEXITCODE) { throw 'Source check failed' }
$plan = @('--preset=twente-pilot','--cols=12','--rows=12','--center-lon=6.845','--center-lat=52.24',"--index-path=$idx","--out-dir=$out")
npx tsx scripts/bake-regional-pilot.ts @plan --dry-run
if ($LASTEXITCODE) { throw 'Planning failed' }
npx tsx scripts/bake-regional-pilot.ts @plan
if ($LASTEXITCODE) { throw 'Candidate bake failed' }
npx tsx scripts/verify-regional-mosaic.ts "--index=$out/mosaic.json"
if ($LASTEXITCODE) { throw 'Mosaic verification failed' }
npx tsx scripts/audit-geographic-coverage.ts --no-pbf "--index=$idx" "--local-mosaic=$out/mosaic.json" "--regional-map=$regional" --sample-tiles=144 "--out-json=$out/audit.json" "--out-md=$out/audit.md"
if ($LASTEXITCODE) { throw 'Coverage audit failed' }
(Get-Content "$out/audit.json" -Raw | ConvertFrom-Json).bakedLocalMosaic.buildingVolumes | ConvertTo-Json -Depth 8
$env:OVERIJSSEL_REGIONAL_VECTOR_MAP_PATH = $regional
$env:OVERIJSSEL_REGIONAL_MOSAIC_PATH = "$out/mosaic.json"
npm run dev
```

Keep `data/osm/twente-full-1024m-foliage-fix/mosaic.json` and all its shards untouched. To restore it, stop the server, set `$env:OVERIJSSEL_REGIONAL_MOSAIC_PATH = 'data/osm/twente-full-1024m-foliage-fix/mosaic.json'` and restart with `npm run dev`.

### How to read the result

- Confirm `reconciled` is true. It means the comparison ran. Inspect missingPartFragments and missingOutlineFragments, keyed by tile and component. Zero-count categories may be absent. Investigate every unexpected missing ID. The comparison uses a positive footprint intersection against referenced decoded face ranges. The provider and audit share eligibility, with independently specified test cases for lifecycle and dimensions.
- Query counts include surrounding context. Inspect rawIdsAbsentAfterConversion against the index. Some are intentional multipolygon outer deduplications. Rejected geometry counts are per query and may repeat at shard edges. Query windows, raw source population, grouped outlines, generated component IDs, fragments and material batches have different denominators. Regional 454,890 is not a mesh target.
- Check orphan, ambiguous and incomplete samples, raw roof frequencies, unsupported shapes, fallback totals and mapped/derived/default counts. Absence of a missing ID does not guarantee surface fidelity. The report cannot infer original semantics from legacy tiles. Candidate-only annotations are absent on historical packs.
- Start at Klanderij in Enschede (`relation/3635466`), then Hengelo ways 46662188, 46662191 and 46662193 and relations 6376709, 6379169, 6379170 and 6379171. These are investigation candidates. Use the actual indexed roles, tags and positions before deciding expected geometry. Check ordinary streets, courtyards, mapped roofs and elevated clearances using the inspector output. Cross the grid boundaries in both directions. Inspect parent and part IDs, ridge continuity, roof/wall colours, interior voids and elevation. Record any overlap, popping or performance concern.
- No canonical frequency assessment, asset completeness comparison, visual acceptance or real-world resource measurement was possible here. Owner acceptance remains open. The 12 km specimen may omit rare forms. Deeply nested relations, malformed geometry, incomplete coverage and unresolved overlapping parts need manual review. See ADR-0021 for the fallback limits.

### Only after explicit authorization for the full Twente rebake

Use the same PowerShell variables for the index and regional pack. No authorization for a whole-province bake is implied.

```powershell
$full = 'data/osm/twente-full-1024m-tkt051'
if (Test-Path $full) { throw 'Choose a fresh full output directory' }
npx tsx scripts/bake-regional-pilot.ts --preset=twente-full "--index-path=$idx" "--out-dir=$full"
if ($LASTEXITCODE) { throw 'Full bake failed' }
npx tsx scripts/verify-regional-mosaic.ts "--index=$full/mosaic.json"
if ($LASTEXITCODE) { throw 'Full verification failed' }
npx tsx scripts/audit-geographic-coverage.ts --no-pbf "--index=$idx" "--local-mosaic=$full/mosaic.json" "--regional-map=$regional" --sample-tiles=1920 "--out-json=$full/audit.json" "--out-md=$full/audit.md"
if ($LASTEXITCODE) { throw 'Full audit failed' }
```

Review the full identity comparison, cost and owner visual results before switching any accepted default or closing TKT-051.
