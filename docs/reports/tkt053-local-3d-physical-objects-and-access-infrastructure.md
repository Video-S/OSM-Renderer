# TKT-053 — Local 3D Physical Objects and Access Infrastructure (Implementation Report)

> **Status:** `in_progress` (sandbox implementation, automated verification, and Hengelo fixture evidence completed `2026-12-16`; canonical 9-shard Overijssel bake, full audit reconciliation, cost comparison against `data/osm/tkt052-candidate/mosaic.json`, and owner visual QA remain pending).
> **Ticket:** [`tickets/TKT-053-local-3d-physical-objects-and-access-infrastructure.md`](../../tickets/TKT-053-local-3d-physical-objects-and-access-infrastructure.md)
> **Canonical source snapshot:** `overijssel-261114-8ae28196` (not present in this Linux sandbox; owner verification commands target the canonical local SQLite index).

---

## 1. Objective & Product Principle Alignment

`TKT-053` systematically extends Local 3D geographic completeness and correctness for physical objects and access infrastructure across six OSM domains:

1. Linear, closed-perimeter, and polygonal-footprint barriers and boundaries.
2. Point barriers and physical access-control objects.
3. Building entrances and exterior doors.
4. Public transport infrastructure (bus stops, platforms, tram stops, subway entrances, deduplicated shelters).
5. Traffic-control infrastructure and physical crossings (road signals, marked vs. unmarked crossings, physical signs, traffic calming, railway signals, level crossings, buffer stops).
6. Street furniture and small physical structures.

Implementation follows the enduring product principle recorded in [`docs/plans/colony-sim-design-discussion.md`](../plans/colony-sim-design-discussion.md) (Section 18) and [`docs/STATUS.md`](../STATUS.md): **every mapped, physically existing feature should have an appropriate representation in the world**, proportional to available data, physical characteristics, and computational cost, while explicitly distinguishing physical objects/structures/surfaces from semantic properties and abstract entities/metadata, preferring mapped facts over defaults, and keeping rendering decoupled from future semantic, navigation, and simulation layers.

---

## 2. Validation of Research Findings (Existing vs. New Functionality)

All nine research weaknesses from the ticket brief were verified against the pre-TKT-053 codebase before implementation:

| # | Weakness Identified | Codebase Validation Result | TKT-053 Resolution |
| --- | --- | --- | --- |
| 1 | Barrier classification predominantly limited to linear geometry | **Confirmed.** `FeatureCatalogue.ts` classified `barrier=*` only in the `isLine` branch; closed polygon barrier ways fell through to `unsupported` or were lost on multi-tagged polygons. | `classifyBarrierSemantics` now classifies open linear ways, closed perimeter loops (hollow), polygonal footprints (`area=yes` or explicit footprints with holes), linear bollard rows, and linear gates. |
| 2 | Barrier widths used catalogue defaults even when mapped `width=*` existed | **Confirmed.** `LocalGeoJsonProvider.ts` used `classification.defaultWidth` without consulting `props.width` on barriers. | `resolveOsmDimensionMeters` parses mapped `width`, `height`, `est_height`, `maxwidth:physical`, and `maxwidth` with explicit `widthSource`/`heightSource` provenance (`'mapped' \| 'default'`). |
| 3 | Height/width parsing used `parseFloat` (unit-unaware) | **Confirmed.** Values like `120 cm`, `350 mm`, `6 ft`, `2,5 m`, or `6'6"` were misparsed or dropped. | Added deterministic unit-aware `parseOsmLengthMeters` (`m`, `cm`, `mm`, `ft`, `in`, feet-inches, comma decimals) with rounded metric output. |
| 4 | Distinct barrier types collapsed into generic wall or fence boxes | **Confirmed.** `GeometryBuilder.ts` only extruded uniform rectangular boxes for barriers. | Added `PhysicalObjectGeometry.ts` (`generateDifferentiatedLinearBarrier`, `generatePolygonalBarrierExtrusion`) distinguishing `solid_wall`, `retaining_wall`, `post_and_rail`, `hedge`, `guardrail`, `chain`, `kerb`, `ditch`, `jersey_barrier`, `linear_bollard_row`, and `linear_gate` across 10 bounded barrier material buckets in all 7 themes. |
| 5 | Point-landmark pipeline lacked contextual placement of linear barriers | **Confirmed.** Point objects were placed at raw `(x, 0, z)` with random/zero rotation and no host association. | Added `PhysicalObjectContextResolver.ts` using exact shared OSM node IDs first (with bounded spatial-grid fallback) for host elevation (bridges/roads/railways), roadside/trackside orientation & lateral offset, barrier opening cutouts at gate nodes, building outer-wall entrance attachment, and stop/shelter deduplication. |
| 6 | Single-category classification discarded independent physical meanings of multi-tagged features | **Confirmed.** Features like `leisure=dog_park + barrier=fence` or `natural=shrubbery + barrier=hedge` emitted only the surface polygon. | Added `extractSecondaryBarrierSemantics` in `LocalGeoJsonProvider.ts` so primary landuse/park polygons keep their TKT-052 surface representation while also emitting their independent perimeter/footprint barrier. |
| 7 | Code paths registered `renderedSourceIds` without establishing visible geometry emission | **Confirmed.** `GeometryBuilder.ts` added barrier/landmark IDs to `renderedSourceIds` prior to checking whether hidden underground/empty geometry actually produced triangles or instances. | `GeometryBuilder.ts` now records `renderedSourceIds` **only after** verifying non-empty emitted triangles or instances. Underground, concealed indoor, metadata-only, deduplicated, and zero-triangle items are never falsely counted as rendered. |
| 8 | Point-based highway/railway features (`bus_stop`, `traffic_signals`, `crossing`, `signal`, `level_crossing`) explicitly rejected | **Confirmed.** `FeatureCatalogue.ts` rejected all `!isLine` highway and railway features into `unsupported`. | Point highway and railway objects now delegate to `classifyPhysicalPointObject` before the `!isLine` guard; road/rail topology-only nodes (`railway=switch`, `highway=turning_circle`, etc.) still fall through cleanly as `unsupported` topology points. |
| 9 | `transit_stop` landmarks explicitly excluded from physical geometry | **Confirmed.** `GeometryBuilder.ts` explicitly skipped `landmarkType === 'transit_stop'`. | Replaced generic skipped `transit_stop` handling with physical `bus_stop`, `tram_stop`, and `subway_entrance` meshes plus deduplicated stop-attached shelters, while keeping `public_transport=stop_position` and point `station`/`halt` nodes strictly `metadata_only`. |

**Preserved existing infrastructure reused without breaking contracts:**
- Extruded linear barriers and `StructuralContextResolver.ts` context-aware retaining wall profiles.
- `InfrastructurePlacementClassifier.ts` and `SurfaceVisibilityPolicy.ts` grade-separation and tunnel visibility rules.
- `OsmNodeIdEnricher.ts` verified per-vertex OSM node ID enrichment (extended non-destructively to also verify closed-way Polygon outer rings via `_ringNodeIds`).
- Deterministic half-open single-tile ownership (`pointInHalfOpenBox`) and `OSMTILE1` v1 (`BAKE_SCHEMA_VERSION = '1.1.0'`) binary codec, shared material registry, BVH raycasting, and picking metadata.

---

## 3. Source-to-Representation Matrix & Explicit Policies

### 3.1 Updated Source-to-Representation Matrix

| Domain | OSM Tags & Geometry Types | Representation Mode | Geometry & Material Bucket | Key Policy / Guardrail |
| --- | --- | --- | --- | --- |
| **Barriers — Open Linear** | `barrier=wall\|city_wall\|retaining_wall\|fence\|hedge\|guard_rail\|handrail\|chain\|cable_barrier\|kerb\|ditch\|jersey_barrier\|embankment\|earth_bank\|border_control`, `waterway=weir\|dam`, `man_made=dyke` (`LineString`) | `physical_mesh` | Differentiated cross-section/profile (`solid_wall`, `retaining_wall`, `post_and_rail`, `hedge`, `guardrail`, `chain`, `kerb`, `ditch`, `jersey_barrier`) across 10 bounded `barrier:*` slots | Unit-aware mapped `width`/`height` preferred over documented defaults; retaining wall structural context preserved; underground barriers hidden unless tunnel visibility enabled. |
| **Barriers — Linear Rows & Linear Gates** | `barrier=bollard\|block` (`LineString`), `barrier=gate\|swing_gate\|lift_gate\|cycle_barrier` (`LineString`) | `physical_mesh` | Spaced bollard posts (`linear_bollard_row`, `barrier:bollard`) or spanning gate frame (`linear_gate`, `barrier:gate`) | Never extruded as a solid wall; mapped span/height respected. |
| **Barriers — Closed Perimeter** | Closed `barrier=fence\|wall\|hedge\|retaining_wall\|kerb\|guard_rail` **without** `area=yes` (or co-tagged on garden/park/courtyard) | `physical_mesh` | Hollow perimeter ribbon (`closed_perimeter`) following outer/inner rings | A closed fence/hedge around a garden or dog park is **never** extruded as a solid filled block. |
| **Barriers — Polygonal Footprint** | `barrier=hedge + area=yes`, `barrier=hedge + natural=shrubbery\|scrub` (without enclosing non-barrier area tag), `barrier=wall\|retaining_wall\|embankment\|jersey_barrier\|block + area=yes`, `man_made=breakwater\|groyne` (`Polygon`/`MultiPolygon`) | `physical_mesh` | Solid footprint extrusion preserving multipolygon holes (`polygonal_footprint`) | Preserves holes and clips cleanly at tile boundaries (`sliceStudyInputsForTile`). |
| **Barriers — Non-Physical Lifecycle** | `barrier=no\|none\|demolished\|removed\|razed\|proposed\|planned\|disused\|abandoned` or lifecycle-prefixed `demolished:barrier=*`, etc. | `excluded_non_physical` | None | Explicitly excluded; never registered in `renderedSourceIds`. |
| **Access-Control Points** | `barrier=bollard\|gate\|swing_gate\|lift_gate\|cycle_barrier\|stile\|kissing_gate\|turnstile\|block\|jersey_barrier\|chain\|cattle_grid\|kerb\|height_restrictor\|sally_port\|toll_booth\|border_control` (`Point`) | `physical_mesh` | Object-specific low-poly mesh in `furniture:metal` / `furniture:wood` / `furniture:stone` | Shared OSM node ID (then spatial fallback) aligns gate/bollard to road/barrier tangent, elevates onto host bridge deck, and **carves a clean physical opening in intersecting linear/perimeter barriers** at gate/access nodes so gates never intersect uninterrupted solid walls. No invented open/closed state, permissions, or collision physics. |
| **Building Entrances & Doors** | `entrance=main\|yes\|home\|staircase\|service\|emergency\|exit\|shop\|garage\|secondary` and `door=hinged\|sliding\|revolving\|folding\|overhead\|yes` (`Point`) | `physical_mesh` | Flush exterior frame/threshold marker (`entrance_frame` / `physical_door`, `furniture:entrance`) | Distinguishes entrance location vs. explicit physical door (`door=*`); attaches via exact shared outer-ring OSM node ID (`outerRingOsmNodeIds`) or tight unambiguous edge proximity (`<= 1.6 m`); respects vertical `min_height`/`level` (never assumes ground level); **zero modification to TKT-051 building volume geometry**. |
| **Public Transport — Physical Stops & Platforms** | `highway=bus_stop`, `public_transport=platform` (`Point`, `LineString`, `Polygon`), `railway=tram_stop`, `railway=subway_entrance` | `physical_mesh` | Stop sign/pole (`furniture:transit`) + optional deduplicated shelter/bench/bin; linear `public_transport=platform` renders as `0.22 m` raised stone platform slab (`barrier:kerb`) without mutating E2+ roads; polygonal `public_transport=platform` renders as `landuse:platform_area` | Deduplicates overlapping PTv1 (`highway=bus_stop`) + PTv2 (`public_transport=platform`) point nodes within `3.5 m` when tags do not conflict; suppresses stop-attached `shelter=yes` when a mapped building/roof/`amenity=shelter` already exists nearby. |
| **Public Transport — Abstract Nodes** | `public_transport=stop_position`, `public_transport=station\|stop_area`, `railway=station\|halt`, `amenity=bus_station` (`Point`) | `metadata_only` | None | Never placed as physical obstacles on tracks or carriageways; preserved semantically and accounted for in `LocalPhysicalObjectsAudit`. |
| **Traffic Control — Signals & Marked Crossings** | `highway=traffic_signals`, `highway=crossing` with explicit markings (`crossing:markings=*` / `crossing=zebra\|marked\|uncontrolled\|traffic_signals\|controlled`), `traffic_sign=*`, `highway=speed_camera`, `traffic_calming=bump\|hump\|table\|cushion\|rumble_strip\|island\|choker\|chicane` (`Point`) | `physical_mesh` | Signal mast (`furniture:signal`), flush road-marking stripes (`furniture:marking` with `polygonOffset`), sign post (`furniture:signal`/`metal`), or low-profile calming hump (`furniture:stone`) | Oriented along host road tangent via shared node / proximity; offset to roadside for poles/signs. |
| **Traffic Control — Unmarked Crossings & Priority Rules** | `highway=crossing` (`unmarked` / `crossing:markings=no` / underspecified), `highway=give_way` and `highway=stop` **without** `traffic_sign=*` (`Point`) | `metadata_only` | None | **Never invents zebra markings** on unmarked/unspecified crossings; distinguishes abstract priority rules from physically signed poles. |
| **Railway Point Infrastructure** | `railway=signal` (`main`/`shunting`, `dwarf` vs. full mast, `left`/`right`/`overhead` position), `railway=level_crossing` / `railway=crossing` (with optional `crossing:barrier`), `railway=buffer_stop` (`Point`) | `physical_mesh` | Trackside mast or dwarf signal (`furniture:signal`), crossbuck/barrier posts (`furniture:signal`/`metal`), track-end steel buffer stop (`furniture:metal`) | Trackside signals offset cleanly beside track gauge; topology-only nodes (`railway=switch`, `railway=railway_crossing`, `railway=milestone`) remain `unsupported` topology points (not landmarks). |
| **Street Furniture & Small Structures** | `highway=street_lamp`, `amenity=bench\|waste_basket\|recycling\|waste_disposal\|bicycle_parking\|bicycle_rental\|fountain\|drinking_water\|shelter\|post_box\|vending_machine\|parcel_locker\|telephone\|clock\|charging_station\|toilets`, `leisure=picnic_table`, `tourism=information` (boards/guideposts/maps), `emergency=fire_hydrant` (above-ground), `man_made=flagpole`, `man_made=surveillance` (cameras) (`Point`) | `physical_mesh` | Differentiated compact procedural meshes in `furniture:wood`, `furniture:metal`, `furniture:stone`, `furniture:lamp` | `information=office` and `surveillance:type=guard` remain `metadata_only`; `fire_hydrant:type=underground` and explicit `indoor=yes` / `location=underground` non-entrance furniture are suppressed rather than placed on the surface. |

### 3.2 Bounded Material Slots & Binary Compatibility

- **Barriers (10 bounded slots):** `barrier:wall`, `barrier:retaining_wall`, `barrier:fence`, `barrier:hedge`, `barrier:cliff`, plus 5 new TKT-053 slots (`barrier:guardrail`, `barrier:kerb`, `barrier:ditch`, `barrier:bollard`, `barrier:gate`) defined across all 7 themes in `src/styles/mapThemes.ts` and registered in `ThemeMaterialRegistry.ts`.
- **Physical Point Objects & Furniture (8 bounded slots):** `furniture:metal`, `furniture:wood`, `furniture:stone`, `furniture:lamp`, plus 4 new TKT-053 slots (`furniture:signal`, `furniture:transit`, `furniture:entrance`, `furniture:marking` with `polygonOffset`).
- **Binary & schema compatibility:** `OSMTILE1_FORMAT_VERSION = 1` and `BAKE_SCHEMA_VERSION = '1.1.0'` are unchanged; existing TKT-051 and TKT-052 tile packs remain readable without schema migration.

---

## 4. Measured Sandbox & Real-Fixture Evidence

All measurements below were collected on `2026-12-16` in the Linux x64 sandbox (`Node v22.24.0`, canonical `data/osm/` packs absent). **They verify implementation invariants and real Hengelo OSM extracts, and do not substitute for the owner's canonical 9-shard Overijssel bake and visual QA.**

### 4.1 Automated Verification Summary

| Suite / Check | Command | Result | Notes |
| --- | --- | --- | --- |
| TKT-053 dedicated unit & integration suite | `node --import tsx --test --test-concurrency=1 --test-force-exit src/world/LocalPhysicalObjects.test.ts` | **10 pass, 0 fail** | Covers unit parsing, closed-perimeter vs. polygonal-footprint barriers with holes, lifecycle/underground Weakness-7 exclusion, shared-node gate cutouts, bridge bollard elevation, building entrances with exact TKT-051 building triangle invariance, bus-stop & shelter deduplication, unmarked crossings & semantic `give_way`, railway signals & furniture, 2-tile boundary single-tile ownership + `OSMTILE1` round-trip + `LocalPhysicalObjectsAudit`, and real Hengelo S3 1 km fixture (0 non-finite vertices). |
| Local 3D + Audit combined batch | `node --import tsx --test --test-concurrency=1 --test-force-exit src/world/LocalPhysicalObjects.test.ts src/world/LocalLandAndWater.test.ts src/world/GeographicCoverageAudit.test.ts` | **20 pass, 0 fail** | Includes TKT-052 land/water invariants and full PBF/SQLite/Regional/Local audit verification. |
| Core geometry, theme & tiling batches | `BuildingVolumes`, `BuildingReview`, `FeatureCoverage`, `GeometryBuilder`, `mapThemes`, `SurfaceVisibilityPolicy`, `TunnelClassificationAndRendering`, `TilingM1bCodecAndRegistry`, `TilingSeamContinuity`, `OverijsselOfflineStore`, `TilingM1bBakeAndVerify`, `TilingRegionalMosaic` | **100% pass** (0 new failures; 1 skipped without local SQLite) | Preserves TKT-051 buildings, TKT-052 land/water, theme registry, BVH picking, and mosaic contracts. |
| `ElevationAndZIndex.test.ts` | `node --import tsx --test --test-concurrency=1 --test-force-exit src/world/ElevationAndZIndex.test.ts` | **18 pass, 1 fail** | 1 pre-existing unrelated historical failure (`TKT-001 Regression: Railway_Rails 14 !== 6`), unchanged from TKT-051/TKT-052. |
| `PlanarAndRoadSpatialIndex.test.ts` | `node --import tsx --test --test-concurrency=1 --test-force-exit src/world/PlanarAndRoadSpatialIndex.test.ts` | **4 pass, 1 fail** | Phase 2 planar S1–S3 invariants pass 100%; 1 pre-existing unrelated historical failure in Phase 3 (`S3 overlappingBlockerCount`), unchanged from TKT-051/TKT-052. |
| API documentation | `npm run docs:api` | **PASS** (`0` errors, `14` warnings) | Regenerated `docs/api-reference`. |
| Typecheck & production build | `npm run lint` (`tsc --noEmit`) & `npm run build` (`vite build`) | **PASS** (`0` errors) | Co-executed on final verification pass. |

### 4.2 Real Hengelo OSM Fixtures (`S3` 1 km & `S4` 2 km)

Direct `LocalGeoJsonProvider` + `PhysicalObjectContextResolver` + `GeometryBuilder` evaluation on real repository Hengelo OSM extracts (`benchmarks/datasets/hengelo-scaling/`):

| Metric | Hengelo S3 (`1 km`) | Hengelo S4 (`2 km`, 36,669 raw features) |
| --- | ---: | ---: |
| Barriers parsed (`open_linear` / `closed_perimeter` / `polygonal_footprint`) | 331 (308 / 19 / 4) | **584** (`549` / `30` / `5`) |
| Barrier triangles (static batches) | 27,624 (8 meshes) | **50,954** (8 meshes) |
| `access_control` point objects | 134 (`50` bollard, `40` gate, `36` lift_gate, `3` cycle_barrier, `2` block, `2` kissing_gate, `1` swing_gate) | **257** (`108` bollard, `74` gate, `51` lift_gate, `16` cycle_barrier, `4` block, `2` kissing_gate, `2` swing_gate) |
| `building_entrance` nodes (`associated to buildings`) | 41 (`38` associated) | **65** (`60` associated) |
| `public_transport` point nodes (`bus_stop` / `stop_position` / `station`) | 38 (`18` / `19` / `1`) | **53** (`33` / `19` / `1`) |
| Stop shelters (`planned` / `deduplicated against mapped roofs`) | 2 / 8 | **3 / 18** |
| `traffic_control` point nodes (`signals` / `rail_signal` / `marked_crossing` / `unmarked_crossing` / `give_way+stop` / `calming` / `sign` / `buffer_stop` / `level_crossing`) | 261 (`77` / `62` / `54` / `23` / `6` / `16` / `11` / `9` / `3`) | **460** (`111` / `88` / `68` / `49` / `38` / `52` / `29` / `15` / `10`) |
| `street_furniture` point nodes | 275 (`88` bench, `64` waste_basket, `33` information, `29` post_box, `22` surveillance, `18` flagpole, `8` fountain, `7` bicycle_parking, `3` picnic_table, `2` fire_hydrant, `1` information_office) | **518** (`176` waste_basket, `158` bench, `48` post_box, `38` information, `26` surveillance, `22` flagpole, `20` picnic_table, `17` bicycle_parking, `10` fountain, `2` fire_hydrant, `1` information_office) |
| Context associations (`shared OSM node` / `spatial proximity`) | 348 / 170 | **589 / 291** |
| Barrier openings cut at gate/access nodes | 29 | **42** |
| Suppressed underground / concealed indoor point objects | 3 / 0 | **9 / 1** |
| Total `StreetFurniture_*` triangles (all 8 batches) | 30,172 | **66,952** |
| Non-finite geometry vertices across entire scene | **0** | **0** |

### 4.3 Real-Fixture `OSMTILE1` Tiled Round-Trip & `LocalPhysicalObjectsAudit` (`Hengelo S2`, 2×2 `512 m` Grid)

Baked with `createAlignedStudyGrid` (`[6.794, 52.263]`, `2×2`, `512 m`, `48 m` collar), encoded/decoded through `OSMTILE1` v1 (`TileBinaryCodec`), and audited via `LocalPhysicalObjectsAudit`:

- **Decoded physical object fragments:** `402` geometry-backed fragments across `400` unique rendered source IDs (`90` barriers, `39` access control, `13` building entrances, `15` public transport stops, `103` traffic control, `129` street furniture, `11` structural masts).
- **Truthfulness & tile ownership invariants:** `metadataOnlyFeatureInfos = 0`, `duplicatePointObjectTiles.count = 0`.
- **Geometry & payload footprint:**
  - `barriers`: `8,423` triangles across `9` static batches (`7` barrier material slots).
  - `physicalPointObjects`: `15,696` triangles across `11` static batches (`8` furniture material slots).
  - `foliageInstances`: `614` instances (exact match to TKT-052's `614` instances on the identical Hengelo S2 grid).
  - Compressed payload bytes: `1,606,580 B` (vs. `1,425,820 B` on TKT-052's identical Hengelo S2 grid).

---

## 5. Limitations, Qualifications & Open Gates

1. **Canonical Overijssel bake not executed in sandbox:** `data/osm/overijssel-261114-8ae28196.sqlite` and `data/osm/tkt052-candidate/mosaic.json` are absent from the Linux sandbox. Province-wide pre-GeoJSON reconciliation, matched 144-tile cost deltas against `TKT-052`, and canonical Enschede Centraal verification are **unverified locally** until the owner executes Section 6.
2. **Visual QA belongs to the owner:** No automated screenshot judgment or speculative visual acceptance is claimed.
3. **Scope boundaries preserved:** Dynamic gate opening states, access permissions/routing rules, collision geometry, architectural building façades/interiors, comprehensive power/telecom/utility networks, and full-Twente rebakes (`TKT-032`/`TKT-034`) remain out of scope.
4. **Pre-GeoJSON audit scope:** `OverijsselOsmStore.queryBBox` now exposes an optional `auditRawElement` hook used by `LocalPhysicalObjectsAudit.reconcileAgainstSqlite` to detect physical-object elements dropped before GeoJSON conversion (`rawSourceIdentitiesPreGeoJson` vs. `droppedBeforeGeoJson`). Full canonical numbers will be produced during the owner's 9-shard audit run.
5. **Independent semantic layer preserved:** All classification, dimension provenance, and metadata-only records (`unmarked_crossing`, `give_way`, `stop`, `stop_position`, `transit_station`) are structured cleanly in `LocalPhysicalObjectSemantics.ts` without binding future navigation/simulation logic to Three.js meshes.

---

## 6. Owner Verification Procedure (Windows PowerShell)

Run from the repository root with Node 24+ and dependencies installed. Preserves `data/osm/tkt052-candidate/mosaic.json`, `data/osm/tkt051-candidate-v2/mosaic.json`, `data/osm/twente-full-1024m-foliage-fix/mosaic.json`, and `data/osm/regional-vector-map/twente-full-v15-tkt050.rvmap.sqlite` untouched.

### 6.1 Update Repository & Run Local Sanity Checks

```powershell
git pull
npm run lint
npm run build
node --import tsx --test --test-concurrency=1 --test-force-exit src/world/LocalPhysicalObjects.test.ts
```

### 6.2 Bake, Verify, Audit, and Compare the Matched 9-Shard Candidate (`TKT-053` vs. `TKT-052`)

Uses the exact same 9-shard (`12×12` = `144` tiles, `1,024 m`, `--center-lon=6.845 --center-lat=52.24`) configuration as `data/osm/tkt052-candidate/mosaic.json` so tile coordinates and shard origins match 1:1.

```powershell
$idx = 'data/osm/overijssel-261114-8ae28196.sqlite'
$regional = 'data/osm/regional-vector-map/twente-full-v15-tkt050.rvmap.sqlite'
$baseline = 'data/osm/tkt052-candidate/mosaic.json'
$out = 'data/osm/tkt053-candidate'

if (Test-Path $out) { throw "Output directory already exists: $out. Choose a fresh directory." }

# 1. Dry-run and bake the matched 9-shard candidate (144 tiles, 1,024 m)
$plan = @(
  '--preset=twente-pilot',
  '--cols=12',
  '--rows=12',
  '--center-lon=6.845',
  '--center-lat=52.24',
  "--index-path=$idx",
  "--out-dir=$out",
  "--report-out=$out/bake-report.json",
  "--markdown-out=$out/bake-report.md"
)
npx tsx scripts/bake-regional-pilot.ts @plan --dry-run
if ($LASTEXITCODE) { throw 'Dry-run planning failed' }

npx tsx scripts/bake-regional-pilot.ts @plan
if ($LASTEXITCODE) { throw 'TKT-053 candidate bake failed' }

# 2. Verify structural integrity and decode identity across all 9 shards / 144 tiles
npx tsx scripts/verify-regional-mosaic.ts "--index=$out/mosaic.json"
if ($LASTEXITCODE) { throw 'Mosaic integrity verification failed' }

# 3. Run the extended Geographic Coverage Audit (including Local 3D physicalObjects + landAndWater reconciliation)
npx tsx scripts/audit-geographic-coverage.ts --no-pbf "--index=$idx" "--local-mosaic=$out/mosaic.json" "--regional-map=$regional" --sample-tiles=144 "--out-json=$out/audit.json" "--out-md=$out/audit.md"
if ($LASTEXITCODE) { throw 'Geographic coverage audit failed' }

# Inspect Local 3D physical objects audit summary (rendered counts, pre-GeoJSON drops, duplicates, exclusions, unexplained loss, samples)
(Get-Content "$out/audit.json" -Raw | ConvertFrom-Json).bakedLocalMosaic.physicalObjects | ConvertTo-Json -Depth 8

# 4. Compare decoded geometry, batches, instances, material slots, and payload sizes against accepted TKT-052 candidate
npx tsx scripts/compare-local-building-cost.ts "$out/mosaic.json" $baseline | Tee-Object "$out/cost-vs-tkt052.json"
if ($LASTEXITCODE) { throw 'Matched cost comparison failed' }
```

**What to verify in the outputs:**
- `verify-regional-mosaic.ts`: `9/9` shards, `144/144` tiles verified, snapshot `overijssel-261114-8ae28196`.
- `audit.json` → `bakedLocalMosaic.physicalObjects`: `reconciled: true`, `metadataOnlyFeatureInfos: 0`, `duplicatePointObjectTiles.count: 0`, inspect `reconciliation.droppedBeforeGeoJson`, `intentionallyExcluded`, `metadataOnly`, `deduplicatedObjects`, and any `unexplainedLoss` samples.
- `audit.json` → `bakedLocalMosaic.landAndWater` & Regional 2D reconciliations: remain clean (`0` unexplained losses).
- `cost-vs-tkt052.json`: `matchedTiles: 144`, `differentShardOrigins: 0`, `delta['triangles.buildings'] === 0`, `delta['triangles.roads'] === 0`, `delta['triangles.railways'] === 0`, `delta['instances.foliage'] === 0`, bounded material slot count, and proportional barrier / physical point object triangle & payload deltas.

### 6.3 Launch the Viewer for Owner Visual QA

```powershell
$env:OVERIJSSEL_REGIONAL_VECTOR_MAP_PATH = 'data/osm/regional-vector-map/twente-full-v15-tkt050.rvmap.sqlite'
$env:OVERIJSSEL_REGIONAL_MOSAIC_PATH = 'data/osm/tkt053-candidate/mosaic.json'
npm run dev
```

**Representative visual inspection locations (within the 9-shard verification region):**
- **Enschede Centraal (`52.2225°N, 6.8895°E`):** Bus station platforms, `highway=bus_stop` / `public_transport=platform` signs & deduplicated shelters (no duplicate shelter roofs inside mapped canopies), railway signals & buffer stops, station building entrances (verifying TKT-051 building volumes are unchanged), and absence of physical obstacle meshes on `stop_position` / station label nodes.
- **Hengelo Station & Centrum (`52.2618°N, 6.7938°E` to `52.2655°N, 6.7970°E`):** Bus platforms, deduplicated shelters, railway signals (left/right trackside offset), level crossings, traffic signals, marked vs. unmarked crossings (confirming unmarked crossings do **not** show invented zebra stripes), bollards/lift gates/cycle barriers, gate cutouts in fences/walls, building entrances, benches, waste baskets, street lamps, and picking inspector provenance.
- **Residential & park edges (e.g., around Hengelo/Enschede parks & gardens):** Confirm closed fences/walls/hedges without `area=yes` render as hollow perimeters (never solid garden blocks), while explicit `area=yes` polygonal hedge footprints extrude properly with holes preserved, and multi-tagged `dog_park`/`shrubbery` surfaces keep both ground cover and perimeter barriers.
- **To restore the accepted full-Twente mosaic afterward:** stop the dev server, set `$env:OVERIJSSEL_REGIONAL_MOSAIC_PATH = 'data/osm/twente-full-1024m-foliage-fix/mosaic.json'`, and restart `npm run dev`.

## Owner QA follow-up — incomplete building outlines (2026-12-16)

The owner accepted the general TKT-053 visual improvements and perceived performance, but reported the Enschede Centraal exterior missing while entrances and other objects were visible. The 144-tile matched TKT-052/TKT-053 comparison had identical building totals (3,568,815 triangles, 141,765 volumes, 144,446 fragments). A separate read-only diagnostic compared the building mesh buffers and source IDs in tiles `tx_347_ty_5651` and `tx_347_ty_5652`; both matched between candidates. The canonical source building `way/371743831` was represented only via its parts `way/371743832` (roof) and `way/1556412220` (23 m part). The building audit reported parent area 2,190.03 m², uncovered area 1,744.68 m², and retained area 0 m². The defect is therefore in the prior incomplete-group fallback, not a demonstrated new loss of building triangles in TKT-053.

The owner authorized a focused correction on main. `resolveBuildings` now retains non-conflicting uncovered components of mapped solid outlines as inferred remainders, preserving holes, excluding all part footprints (including overhead parts), and retaining the parent's dimensional and material interpretation. Roof-only/overhead parents, level collections and conflicting geometry remain conservative exclusions. No new tile format or runtime rendering change. See [ADR-0021](../decisions/ADR-0021-local-building-volumes.md). The previous hotel-only fallback is superseded. No location-specific exception.

New and revised regression tests cover the station-like group, complete groups, courtyard/roof openings, split components and ambiguous overlap. This follow-up was edited via GitHub rather than a runnable repository checkout: **tests, lint, build and canonical rebake have not been executed for this correction**. Earlier sandbox results apply only to the initial implementation. Keep TKT-053 in progress. First verify a fresh bounded candidate, then compare the matched nine-shard region; do not resume mixed pre/post-fix shards. Building geometry deltas are now expected and must be explained by inferred remainders and their dependent placement/surface effects. Do not treat the original zero-building-delta gate as appropriate for the corrected bake. Outstanding physical-object audit/accounting and full regression verification remain open.

### Follow-up: local intersection must not erase the remainder

The owner baked a fresh bounded 4×4 candidate after the initial correction. Visual QA still showed the station missing, and the audit reported `retained: 0`. A read-only trace against the canonical source and the actual resolver isolated one intersection: independent roof `way/371744962` overlaps the 1,744.6803486712743 m² uncovered station remainder by only 0.11597313662059605 m². The initial generalized fallback rejected the entire component for this intersection. The revised policy subtracts nearby independent outline and unassociated part footprints from the remainder instead of rejecting it wholesale; footprint bounding boxes limit candidate blockers. The expected retained area for this station is approximately 1,744.5644 m², subject to overlay validity and minimum component area. A focused canopy-overlap regression is included. This does not change the inferred-geometry status or prove exterior fidelity. The revised trace, tests, lint/build/docs validation and a fresh bake remain unverified; run the read-only trace before attempting another bake. No closure or full-region rebake is authorized by this correction.
