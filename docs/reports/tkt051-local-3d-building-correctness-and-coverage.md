# TKT-051 — Local 3D building correctness and coverage

**Closed 2026-12-15 by owner acceptance.** The [ticket](../../tickets/TKT-051-local-3d-building-correctness-and-coverage.md) covers the Local 3D implementation. The owner explicitly deferred the full Twente rebake and its empirical verification. The existing foliage-fix mosaic remains the accepted full-region asset. The base was `324b17e`, candidate v1 was `4b36bf4` and v2 was `a67911f`.

## Canonical candidate v2 verification

The owner supplied the JSON and Markdown geographic audit generated on 2026-12-15 at 18:50:21 UTC. The index, Local 3D mosaic and Regional 2D pack matched snapshot `overijssel-261114-8ae28196`. The PBF was omitted. The audit decoded all 144 non-empty tiles in nine shards of the 12×12 candidate at 1,024 m per tile. The owner previously reported improved v1 architecture including FC Twente stadium. Closure records no separate v2 visual test or hardware performance measurement.

| Measure | v1 | v2 | Change |
|---|---:|---:|---:|
| Generated building volumes | 141,764 | 141,765 | +1 |
| Tile fragments | 144,445 | 144,446 | +1 |
| Missing expected fragments reported | 0 | 0 | 0 |
| Building triangles | 3,568,599 | 3,568,815 | +216 |
| Building vertices | 10,705,797 | 10,706,445 | +648 |
| Manifest triangles | 55,356,501 | 55,356,717 | +216 |
| Manifest vertices | 160,155,003 | 160,155,651 | +648 |
| Compressed payload bytes | 173,424,110 | 173,432,667 | +8,557 |

V2 reconciled 141,631 outline identities, with 557 building batches and 29 material slots. All 297,715 decoded feature records had tags and explicit source IDs. Heights came from 101 mapped values, 5,542 derived values and 136,122 defaults. The unchanged Regional 2D v1.5.0 pack reconciled cleanly for 454,890 buildings, 127,466 roads and paths and 147,949 land and water features.

### Restored geometry and provenance

- **Hotel way/273468923.** The only retained remainder restored 2,800.74 m² of the 2,827.47 m² host outside elevated way/800345715. The subtraction preserves the opening underneath. Two sub-threshold islands explain the difference from 2,800.79 m² uncovered. The extra volume and fragment match the building-only increase.
- **All four original identities** now have `represented=true` and `pickProvenance=true`. The audit accounts for office outer way/272583002 through relation/5417247 and the two Klanderij level collections 3635456 and 3635465 through relation/3635466 and outline way/272582959. Cube way/1258273461 follows relation/19190329 and remains `accounted=false`. Its independent building-part volume is unresolved despite preserved provenance.

### Why the historical triangle counts differed

The TKT-047 full-region manifest recorded 49,481,703 triangles over 1,920 tiles. The v2 manifest alone reports 55,356,717 over 144. [TKT-037 §2.1](tkt037-spatial-batching-feasibility.md) documented 13 counting sites that assigned zero triangles to non-indexed geometry. For example, each broadleaf LOD0 canopy omitted 240 triangles. The older stored counts therefore understate geometry that is present in the decoded buffers. Counting static triangles from indices or positions and expanding prototype counts by instance count puts both generations on the same basis.

The **owner’s matched comparison** found approximately **0.25% more decoded LOD0 triangles** over the accepted baseline on the same 144 tile coordinates. The v1-to-v2 comparison found **zero change in non-building triangles**. The audits independently show that all 216 additional manifest triangles match the increase in decoded building triangles. The matched percentage comes from the owner’s comparison summary. The audit files alone lack the matched baseline buffers and per-prototype deltas. This comparison measures geometry only. It establishes neither a full-region cost projection nor a frame-time change.

### Accepted limitations

- Of 223 parts, 111 were spatially associated, 84 explicitly associated and 28 orphaned. Of 90 resolved groups, **40 incomplete parents affected 81 components**. The retained hotel remains incomplete in the input. Gaps can reflect openings, unmapped volumes, overlap or numerical boundaries. The renderer avoids blanket infill.
- V2 emitted 139,004 flat and 2,761 pitched roofs (2,199 gabled, 449 hipped, 84 skillion and 29 pyramidal). The component transitions reconcile all **513 flat fallbacks**. Unsupported shapes account for 479, invalid dimensions for 28 (24 gabled, 3 hipped, 1 skillion) and generation failures for 6 (3 hipped, 3 pyramidal). There were no inconsistent roof IDs. The 138,491 requests emitted directly as flat include defaults.
- The corrected 1,024 m query context produced 77 query-level feature rejections and 78 rejected ring observations across 45 identities. Relation/6147223 has two rejected outer ways (252700837 and 411052859). All 45 projected cases and 46 source outer ways were classified as near-reversals. No proper crossing was reported. Conservative validation still rejects these polygons. Wider context and repeated queries prevent comparison with v1’s 31 observations as a count of lost buildings.
- Fragment reconciliation starts after conversion and grouping. It cannot certify Cube’s independent volume or recover excluded geometry. The audit covers the candidate extent only.

## Candidate v1 investigation and remediation history

### Original v1 measurements

Both supplied files, `audit.json` and `audit.md`, describe the 07:22 UTC run on `overijssel-261114-8ae28196`. The SQLite index and both packs matched the snapshot. The audit omitted the PBF. No canonical packs or index were available in this checkout.

| Measure | Nine-shard v1 |
|---|---:|
| Tiles decoded | 144/144 |
| Outline identities / generated volumes / tile fragments | 141,631 / 141,764 / 144,445 |
| Missing expected part or outline fragments reported | 0 |
| Part identities / resolved parent identities | 223 / 90 |
| Spatial / explicit / orphan associations | 111 / 84 / 28 |
| Incomplete components / incomplete parents | 81 / unknown |
| Mapped / derived / default heights | 101 / 5,541 / 136,122 |
| Flat / gabled / hipped / skillion / pyramidal | 139,003 / 2,199 / 449 / 84 / 29 |
| Building triangles / vertices | 3,568,599 / 10,705,797 |
| Building batches / material slots | 557 / 29 |
| Manifest triangles / vertices | 55,356,501 / 160,155,003 |
| SQLite / compressed payload bytes | 174,043,136 / 173,424,110 |

All three Regional 2D v1.5.0 reconciliations were clean. Buildings matched at 454,890, roads and paths at 127,466 and land and water at 147,949. No Regional rendering or streaming changes in this review.

Zero missing fragments tests what survived selection. Conversion, suppression and validation happen earlier. **Resolved implementation defect** in the audit — the replay now uses the bake's configured 1,024 m query margin instead of just the 64 m collar. Wider context can change query-level counts independently of geometry.

### Four conversions

Supplemental evidence from public OSM API full records, parent membership and surrounding map extracts, replayed through conversion, projected grouping and scene face metadata. [© OpenStreetMap contributors, ODbL](https://www.openstreetmap.org/copyright). Versions below identify the evidence. These extracts cannot establish byte equality with the canonical SQLite snapshot. No visual evaluation by the agent.

| Absent raw identity | Disposition and evidence |
|---|---|
| [way/272583002](https://www.openstreetmap.org/way/272583002) v9 | **Correct existing behavior** for geometry. The office outer belongs to six-level government [relation/5417247](https://www.openstreetmap.org/relation/5417247) v7. Its pickable polygon retained inner way/364359766. A separate solid would close the courtyard. **Resolved implementation defect** for the missing outer pick ID. |
| [way/1258273461](https://www.openstreetmap.org/way/1258273461) v5 | **Resolved implementation defect** for discarded part provenance. Cube carries a university part, name and architect. [relation/19190329](https://www.openstreetmap.org/relation/19190329) v1 assembles its outer with inner way/1390738433. Five inferred parts replace that parent in the scene. The revised picks retain the outer ID and serialized part tags. **Documented representation limitation** — the distinct Cube volume is unverified. Only the assembled outline is known to match the outer boundary. Re-extruding the outer would ignore the hole and intersect other parts. Keep this case flagged for review. |
| [relation/3635456](https://www.openstreetmap.org/relation/3635456) v10 | **Correct existing behavior** for a ground-floor shop collection, type=level, role level_0 on [Klanderij relation/3635466](https://www.openstreetmap.org/relation/3635466) v4. No independent polygon. |
| [relation/3635465](https://www.openstreetmap.org/relation/3635465) v4 | **Correct existing behavior** for the first-floor collection, type=level, role level_1 on the same building. Its members do not define a separate shell. |

Klanderij outline way/272582959 resolved to four picked components from relation/3635460 and ways 272583089, 272584267 and 450463800. The two level IDs now follow the outline into these picks. They describe the building context, without asserting that each part belongs to both floors. No independent floor model is inferred. The new `conversions` entries distinguish assembly, level membership, independent part semantics and unexplained absence. Inspect `represented` and `pickProvenance` separately. Parent membership alone cannot prove footprint coverage. The canonical v2 results above confirm all four pick identities and distinguish the three accounted suppressions from Cube.

### Incomplete groups

**Resolved implementation defect** for a lone elevated accessory. In the [hotel](https://www.openstreetmap.org/way/273468923) replay the mapped two-storey host occupied 2,827.47 m². Its only inferred [part](https://www.openstreetmap.org/way/800345715) occupied 26.68 m² at 3.2–6.4 m. Suppression erased 2,800.79 m². The revised scene retained a pickable 2,800.74 m² outside the accessory. Two overlay islands of 0.032 and 0.019 m² fell below the polygon threshold. The underside stays open.

The exception requires one spatially contained part with positive base, a flat-plan, non-roof-only host with at least two mapped levels, no explicit outline membership, one viable residual polygon covering at least 90% of the host and no other part overlapping it above 0.05 m². The 90% cutoff is a conservative heuristic. Polygon difference preserves holes. Ambiguous overlays and failed subtraction create no new solid. The part stays marked incomplete to describe the input coverage.

**Documented representation limitation** for other partial groups. For way/1412971257, 1,073 m² appeared uncovered by its associated part but only about 95 m² remained after considering nearby overlapping parts. The Cube group alone left 13,552 of 22,841 m² uncovered. The Klanderij group left 9,306 of 17,490 m². These differences do not establish missing solids. Way/440604033 is tagged overhead without a measured clearance. That is a **source-data limitation**. Horizontal gaps cannot establish the mapper's intent, a passage or a missing storey. Keep conservative suppression in such cases.

The v1 sample lacks the parent mapping for all 81 affected components. The new `unique.incompleteParents` counts decoded parent identities separately from `unique['incomplete:true']`. The `incompleteGroups` rows list parent component, member IDs, elevated count and net, uncovered and retained areas in m². A null uncovered area means overlay failure. Multiple components can share a parent.

### Roofs and rejected rings

**Documented representation limitation** for unsupported roofs. Keep the existing flat fallback. Among 2,761 non-flat emissions the four supported pitched forms are listed above. The 513 fallback components cannot be compared directly to source identities by requested shape (gambrel 215, saltbox 59, quadruple saltbox 50, double saltbox 47, half-hipped 46, mansard 37, many 15, other 10). No rate or supported-failure count follows by subtraction.

V1 lacked the component-level breakdown now recorded for v2. The new `roofTransitions` counts each component once across all referenced fragments. It compares mapped request (default flat), dimension plan and emitted pick metadata. Unsupported shape, unusable rise or span, and a valid pitched plan emitted flat follow separate paths. Missing plans stay unverified. Conflicting requests, plans or emissions go to `inconsistentRoofIds` and a separate count. Use `fallbackSamples` for investigation. No roof generator changes.

**Resolved implementation defect** in diagnostic attribution. The 31 query rejections include repeats. The bounded samples identify at least 21 distinct sources, with 20 ways and relation/6147223 (two outer ways). In the public replay all 21 hit the near-reversal rule. For way/274504252 the pre-snapshot way version was v3. An independent integer-coordinate segment test on the 22 source rings found closed rings without nonadjacent intersections or repeated interior nodes. The projected sharp angles ranged from about 0.05° to 5.65°, inside the existing cosine guard below −0.995. No evidence of conversion-induced crossings in these samples. Rejecting narrow spikes remains a **documented representation limitation**. Validation is unchanged.

V2 provides the full candidate query count above. Compare `rejectedRingIdentities` and `rejectedRings` with the query totals. Ring observations can include multiple components per source. The raw check reads ordered SQLite node references for closed outer ways. Open relation members can be legitimate segments. An assembled crossing with no matching source crossing needs inspection. The strict crossing test alone does not certify validity.

### Triangle accounting and cost

**Correct existing behavior** for counting expanded LOD0 instances. GeometryBuilder collects scene statistics. OfflineHengeloTileBaker writes manifest counts before codec pruning. TileBinaryCodec can adjust header counts after pruning. GeographicCoverageAudit sums manifests. The new [read-only comparison](../../scripts/compare-local-building-cost.ts) independently counts decoded index triples or non-indexed position triples, plus prototype triangles times instances. It reports both deltas, bytes, layers, prototypes and tile-level non-building differences. These totals describe bake geometry, independent of runtime culling and foliage LOD.

Buildings amount to about 6.45% of the candidate manifest triangle total using decoded building counts. The 2,681 extra fragments (1.89% of volumes) measure splitting. They cannot isolate the extra triangles from clipping. Even the arithmetic remainder of 51,787,902 exceeds the historical 49,481,703 across 1,920 tiles. That remainder mixes two counting stages. [TKT-037](tkt037-spatial-batching-feasibility.md) documented non-indexed meshes previously contributing zero, including 240 triangles per broadleaf canopy. The matched decoded comparison above resolves the apparent discrepancy for the candidate extent. Density alone cannot explain a subset exceeding a consistently counted superset.

A controlled comparison used identical public OSM input around the hotel (6.7737235–6.7755113 E, 52.2857574–52.2870054 N), identical GeoJSON conversion and one aligned 4×4 shard centred at 6.7746 E, 52.2864 N, 1,024 m tiles, 64 m collar, BVH enabled. The extract covers only a small portion of the grid. This isolates geometry generation from source retrieval.

| LOD0 | Base 324b17e | Revised candidate |
|---|---:|---:|
| Manifest / header / decoded triangles | 15,850 each | 15,830 each |
| Building triangles / fragments | 644 / 3 | 624 / 4 |
| Non-building triangles | 15,206 | 15,206 |
| Expanded instance triangles | 11,352 | 11,352 |
| Compressed bytes | 97,494 | 97,142 |

Every matched tile had zero non-building triangle delta. The reconstructed vertex estimates were 516 below each header, consistent with the approximate foliage vertex table. No non-building algorithm change was identified. This small result cannot establish canonical performance parity or exclude source-context effects. No optimization was attempted.

### Remediation verification

Added BuildingReview.ts, BuildingReview.test.ts and the comparison script. Extended the local audit, converter, provider callbacks, grouping, picking and geographic audit tests. Node 24, Linux. Targeted suites passed 79 with 2 dataset skips. Lint and Vite build passed. API regeneration passed with six reference warnings, including GroupReview. Generated source locations retain the existing unlinked style. The full Node suite passed 599, failed 15 and skipped 3 of 617. The same nine existing and six environment failures are listed below. The npm test launcher hit an IPC permission error, so both suites used Node directly.



```sh
node --import tsx --test --test-concurrency=1 src/world/{BuildingReview,BuildingVolumes,BuildingBatching,OverijsselOfflineStore,GeographicCoverageAudit,TilingM1bBakeAndVerify,TilingSeamContinuity,RegionalVectorMap}.test.ts
node --import tsx --test --test-concurrency=1 --test-force-exit src/world/*.test.ts
```

## Implementation and discrepancies

The checkout has a newer dual-map and Twente baseline than GEMINI.md describes. The historical TKT-047 audit correctly identified F-06 and F-07. The store already expanded type=building relations, but conversion discarded their grouping. LocalGeoJsonProvider already parsed numeric heights, levels, minimum heights, multiple components, holes and type defaults. GeometryBuilder already supported roof-only pillars, themes, material batching and face picking. It also clamped heights to 2.5 m and extrusion depths to 1.5 m. The bake used half-open bounding-box centroid ownership for whole buildings rather than clipping building triangles.

[ADR-0021](../decisions/ADR-0021-local-building-volumes.md) defines physical eligibility, units, dimension precedence, association, fallback, provenance and compatibility. The candidate transfers member roles, resolves volumes in complete projected coordinates, partitions triangulated roofs into slope planes, and clips the final shell. The live path retains clipped 2D footprints for existing consumers. Production tiles retain pickable fragments. Standalone study diagnostics keep the original ownership mode. No LOD, renderer switch, road, rail, navigation, pack format or Regional 2D styling change was required.

## Changed files

Relative to the base, grouped by directory.

- `src/world/` — BuildingLifecycle.ts, BuildingVolumes.ts, BuildingRoof.ts, FeatureCatalogue.ts, LocalGeoJsonProvider.ts, GeometryBuilder.ts, BuildingVolumes.test.ts, GeographicCoverageAudit.test.ts and TilingM1bBakeAndVerify.test.ts.
- `src/world/tiling/` — TiledStudyPipeline.ts, SeamValidator.ts, TilePackContract.ts and ThemeMaterialRegistry.ts. Additional type fields in `src/types/MapFeature.ts`.
- `src/server/osm/` — OverijsselOsmStore.ts, osmDataHandler.ts, GeographicCoverageAudit.ts and LocalBuildingAudit.ts. RegionalVectorMapBuilder.ts under `src/server/regionalMap/` imports the identical absence set. OfflineHengeloTileBaker.ts and TilePackVerifier.ts under `src/server/tiles/` opt into clipped surfaces.
- `scripts/inspect-local-buildings.ts`, tickets 050 and 051, docs/STATUS.md, architecture overview and data pipeline, decision index and ADR-0021, reports index and reports 047, 050 and 051. Generated API files cover MapFeature, FeatureCatalogue, LocalGeoJsonProvider and GeometryBuilder. Generated source locations retain the existing unlinked style to avoid links to the old commit.

## Original implementation verification, 2026-12-14

Node 24.24.0, Linux. The canonical PBF, index, accepted packs and owner audit files were absent. The original verification used synthetic fixtures. No screenshots or visual judgments were used.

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

These commands preserve the verification procedure for future use. The owner accepted the implementation on the evidence above. Keep existing assets intact and choose fresh output paths for any repeat bake.

### 1. Compare existing assets first

Run at repository root on `tkt-051-local-buildings` with Node 24 and dependencies installed. These commands read the existing packs without rewriting them. The second audit runs today's eligibility policy against v1 to recover the original component-level roof transitions and parent counts. New remainder IDs will be missing from v1 by design. Keep the supplied v1 audit as the historical record.

```powershell
$idx = 'data/osm/overijssel-261114-8ae28196.sqlite'
$regional = 'data/osm/regional-vector-map/twente-full-v15-tkt050.rvmap.sqlite'
$accepted = 'data/osm/twente-full-1024m-foliage-fix/mosaic.json'
$v1 = 'data/osm/tkt051-candidate/mosaic.json'
$out = 'data/osm/tkt051-candidate-v2'
$review = Join-Path $env:TEMP ("tkt051-" + [guid]::NewGuid().ToString())
New-Item -ItemType Directory -Path $review | Out-Null
Write-Host $review
npx tsx scripts/compare-local-building-cost.ts $v1 $accepted | Tee-Object "$review/v1-vs-accepted.json"
if ($LASTEXITCODE) { throw 'Check snapshot, configuration and coverage before comparing costs' }
npx tsx scripts/audit-geographic-coverage.ts --no-pbf "--index=$idx" "--local-mosaic=$v1" "--regional-map=$regional" --sample-tiles=144 "--out-json=$review/v1-review.json" "--out-md=$review/v1-review.md"
if ($LASTEXITCODE) { throw 'Read-only v1 review failed' }
$r = (Get-Content "$review/v1-review.json" -Raw | ConvertFrom-Json).bakedLocalMosaic.buildingVolumes
$r | Select-Object unique,conversions,roofTransitions,inconsistentRoofIds,fallbackSamples,incompleteGroups,rejectedRingIdentities,rejectedRings | ConvertTo-Json -Depth 10
```

Expect 144 matched tile coordinates (339–350, 5648–5659), identical bounds per tile, snapshot, source hash, projection, bake schema, LOD policy, tile size, collar, context and shard dimensions. The accepted full grid starts at 313,5639. Shard origins therefore differ even at identical tile bounds. Use this comparison for accounting. Avoid attributing layer deltas to the ticket when context differs. Compare baseline decoded minus header with prototype counts, then header minus manifest with pruning. Check layer totals even when deltas cancel.

### 2. Verify the corrected geometry separately

Use a fresh output directory for the nine-shard candidate. Do not copy, resume or mix v1 shards. The same canonical index is sufficient.

```powershell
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
npx tsx scripts/compare-local-building-cost.ts "$out/mosaic.json" $v1 | Tee-Object "$review/v2-vs-v1.json"
if ($LASTEXITCODE) { throw 'Matched candidate comparison failed' }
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

### 3. Optional diagnostic checks

Review the two cost comparisons, both audit JSON files and owner inspection together. Expect zero missing eligible fragments on v2, no unexplained roof inconsistencies, no unexpected Regional deltas and no unexplained non-building inflation on identical v1/v2 shard origins. Look for the hotel remainder and open clearance, an unobstructed office courtyard, Cube and Klanderij provenance, stadium detail and continuity across boundaries. For future asset reviews, investigate any unexpected non-building change using matched shard origins.

If differing shard origins prevent attribution, compare only the centre shard with a pre-ticket checkout. The command puts the smaller pre-ticket grid first to select its exact 16 coordinates. For this optional comparison the delta direction is **base minus v2**. Require zero different shard origins. No full baseline rebake is needed.

```powershell
$base = Join-Path $review 'base'
$one = Join-Path $review 'base-centre'
$indexPath = (Resolve-Path $idx).Path
git worktree add --detach $base 324b17eb9d6aed0d60e43e94fc499443451c25de
if ($LASTEXITCODE) { throw 'Pre-ticket checkout failed' }
Push-Location $base
try {
  npm ci --no-audit --no-fund
  if ($LASTEXITCODE) { throw 'Dependency installation failed' }
  npx tsx scripts/bake-regional-pilot.ts --preset=twente-pilot --cols=4 --rows=4 --center-lon=6.845 --center-lat=52.24 "--index-path=$indexPath" "--out-dir=$one"
  if ($LASTEXITCODE) { throw 'Bounded baseline failed' }
} finally { Pop-Location }
npx tsx scripts/compare-local-building-cost.ts "$one/mosaic.json" "$out/mosaic.json" | Tee-Object "$review/base-vs-v2-centre.json"
if ($LASTEXITCODE) { throw 'Centre comparison failed' }
git worktree remove $base
```

## Deferred full Twente reproduction

**Deferred and unperformed for TKT-051.** The owner removed this work from the closure criteria. Only run the following after separate asset authorization. Use a fresh directory, verify all 120 shards and audit all 1,920 tiles before considering any change to the accepted full-region asset. Record full-region empirical findings and any future owner inspection separately.

```powershell
$idx = 'data/osm/overijssel-261114-8ae28196.sqlite'
$regional = 'data/osm/regional-vector-map/twente-full-v15-tkt050.rvmap.sqlite'
$full = 'data/osm/twente-full-1024m-tkt051'
if (Test-Path $full) { throw 'Choose a fresh full output directory' }
npx tsx scripts/bake-regional-pilot.ts --preset=twente-full "--index-path=$idx" "--out-dir=$full"
if ($LASTEXITCODE) { throw 'Full bake failed' }
npx tsx scripts/verify-regional-mosaic.ts "--index=$full/mosaic.json"
if ($LASTEXITCODE) { throw 'Full verification failed' }
npx tsx scripts/audit-geographic-coverage.ts --no-pbf "--index=$idx" "--local-mosaic=$full/mosaic.json" "--regional-map=$regional" --sample-tiles=1920 "--out-json=$full/audit.json" "--out-md=$full/audit.md"
if ($LASTEXITCODE) { throw 'Full audit failed' }
```
