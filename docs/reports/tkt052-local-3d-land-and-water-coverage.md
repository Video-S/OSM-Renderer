# TKT-052 — Local 3D Land, Ground Cover and Water Coverage

> **Status: `closed` (2026-12-16).** Owner accepted the visual quality and perceived performance of the canonical 9-shard TKT-052 candidate (`data/osm/tkt052-candidate/mosaic.json`, 144/144 tiles). Empirical artifacts: [`audit.json`](../../public/assets/aistudio/audit_694c06df.json) · [`audit.md`](../../public/assets/aistudio/audit_3e927069.md) · [`cost-vs-tkt051-v2.json`](../../public/assets/aistudio/cost-vs-tkt051-v2_e5ad72cd.json). Full-region asset preparation and broader seam verification (`TKT-032`/`TKT-034`) remain explicitly deferred.

---

## 1. Executive Summary & Verification Boundary

TKT-052 improves the correctness and completeness of Local 3D land surfaces, natural ground cover, functional areas, and surface hydrology by inspecting and extending the existing Local 3D pipeline rather than replacing it. All TKT-051 building improvements (`ADR-0021`), E2+/R+ road and railway renderers (`ADR-0010`), existing foliage LOD/instancing/picking (`TKT-036`, `ADR-0014`), and `OSMTILE1` v1 / `BAKE_SCHEMA_VERSION = '1.1.0'` binary compatibility are preserved.

| Evidence category | Status in this report |
| --- | --- |
| Code implementation (`src/world/`, `src/styles/`, `src/types/`, `src/server/`, `scripts/`) | **Implemented & accepted** |
| Deterministic unit, integration, cross-shard, audit, and cost-comparison tests | **Tested in synthetic harness + real Hengelo S1–S3 fixtures** |
| `npm run lint`, `npm run build`, `npm run docs:api`, full 624-test regression suite | **Verified locally (0 new failures)** |
| Canonical 9-shard Overijssel bake (`data/osm/tkt052-candidate`), integrity check, coverage audit & comparison vs. `data/osm/tkt051-candidate-v2/mosaic.json` | **Owner-verified (`2026-12-16`)** — 144 matched tiles, 0 shard origin differences, 0 non-land/water triangle deltas, 0 metadata-only land/water `featureInfos`, 0 unexplained losses reported by existing audit |
| Visual QA, perceived performance & final ticket acceptance | **Owner-accepted (`2026-12-16`)** (qualitative hardware acceptance; not a new formal hardware benchmark; covers 9-shard verification region only) |

### 1.1 Owner-Accepted Empirical Results (9-Shard Matched Comparison, 144 Tiles)

Comparison uses identical geographic bounds, bake settings, and shard origins across all 144 tiles (`data/osm/tkt051-candidate-v2/mosaic.json` vs. `data/osm/tkt052-candidate/mosaic.json`):

| Metric | TKT-051 v2 | TKT-052 | Delta |
| --- | ---: | ---: | ---: |
| Decoded triangles | 56,530,391 | 57,514,934 | +984,543 (+1.74%) |
| Static triangles | 7,184,717 | 7,210,940 | +26,223 (+0.36%) |
| Compressed payload bytes | 173,432,667 | 174,148,913 | +716,246 (+0.41%) |
| Land/water features | 37,188 | 39,646 | +2,458 |
| Static batches | 6,015 | 6,343 | +328 |
| Foliage instances | 366,458 | 373,778 | +7,320 |
| Unique material slots | 141 | 162 | +21 |

Additional empirical evidence (`audit_694c06df.json`, `audit_3e927069.md`, `cost-vs-tkt051-v2_e5ad72cd.json`):

- `2,458` additional land/water features in the matched comparison.
- `2,372` rendered shrubbery source identities.
- `1,352` rendered explicit surface override identities.
- `133` rendered intermittent/seasonal water identities.
- `43,908` geometry-backed land/water fragments and `0` metadata-only land/water `featureInfos`.
- `0` unexplained feature losses reported by the existing audit (`1,235` intentionally excluded identities and `163` superseded surfaces accounted for explicitly).
- `15,600` fewer unsupported elements in the province-wide catalogue simulation.
- `0` triangle changes in buildings, roads, railways, and barriers.
- All three Regional 2D completeness reconciliations remain clean (`454,890` buildings, `127,466` highways, `147,949` land/water).
- The additional foliage instances (`+7,320`) account for `958,320` of the `984,543` additional decoded triangles. This is accepted and does not warrant speculative optimization.

### 1.2 Documented Qualifications

1. The Local 3D land/water audit does not independently establish completeness before GeoJSON conversion.
2. The accepted candidate covers only the nine-shard verification region (`12×12` = 144 tiles).
3. Hardware performance was accepted qualitatively, not measured through a new formal benchmark.
4. Full-region asset preparation and broader seam verification (`TKT-032`/`TKT-034`) remain outstanding.

---

## 2. Pipeline Audit & Source-Tag-to-Representation Matrix

Tracing the full Local 3D pipeline (`OverijsselOsmStore` → GeoJSON conversion → `FeatureCatalogue` → `LocalGeoJsonProvider` → `PlanarLayerValidator` → `GeometryBuilder` → `TiledStudyPipeline` / `OfflineHengeloTileBaker` clipping & `TileBinaryCodec` → `TileSceneReconstructor` / `ThemeMaterialRegistry`) confirmed that Local 3D already possessed substantial surface-ownership, vegetation, water, and theme-batching machinery prior to TKT-052, while exhibiting specific classification, material, hydrology, exclusion, and diagnostic gaps.

### 2.1 Canonical Overijssel Inventory Coverage Matrix

The table below covers all 16 primary canonical Overijssel inventory categories (`overijssel-261114-8ae28196`) alongside newly added categories and explicit exclusions, distinguishing **pre-existing Local 3D behavior** from **TKT-052 additions/fixes**.

| OSM tag / category | Overijssel raw count | Pre-existing Local 3D status | TKT-052 status & representation | Semantic role & surface ownership |
| --- | ---: | --- | --- | --- |
| `landuse=grass` | 113,023 | Classified as `park`/`grass` (missing explicit `terrainColors.grass` in themes → fell back to `parkColor`) | **Improved:** explicit `terrainColors.grass` across all 7 themes; respects explicit `surface=*` | Physical ground cover (`FINE_LANDSCAPE` / `natural_cover`); carves broad functional areas |
| `landuse=forest` / `natural=wood` | 62,585 | Classified as `park`/`forest`/`wood` with `has3DFoliage: true`, instanced trees + ground mesh | **Improved:** specificity raised above broad functional containers (`park`, `nature_reserve`, `recreation_ground`); existing tree instancing/LOD/culling preserved | Physical ground cover + instanced 3D canopy (`has3DFoliage: true`) |
| `natural=water` (`water=*`, `landuse=reservoir`/`basin`) | 23,525 | Rendered as `water` polygons with multipolygon holes; all water shared one material | **Improved:** intermittent/seasonal water routed to dedicated `water:intermittent` slot across all 7 themes; underground/covered water excluded; Stage 3B clips overlapping linear waterways out of water bodies | Physical hydrology (`WATER_TIER`); carves all landuse and parks |
| `landuse=farmland` | 17,106 | Rendered as `landuse`/`farmland` (`MACRO_LANDUSE`) | **Preserved + Improved:** explicit `surface=*` override supported; non-physical lifecycle tags excluded | Functional / agricultural surface (`MACRO_LANDUSE`) |
| `amenity=parking` | 15,607 | All polygons (including underground/multi-storey garages) rendered as paved `landuse`/`parking` with stall markings | **Fixed:** non-surface parking (`parking=underground`, `multi-storey`, `rooftop`, `sheds`, `carports`, `lane`, `street_side`) intentionally excluded from planar surface lots; surface lots respect `surface=*` and suppress paved stall markings on unpaved surfaces (`gravel`, `grass`, `dirt`, `sand`) | Functional/paved civic lot (`PAVED_LOT` when paved; explicit physical surface controls markings) |
| `landuse=meadow` | 11,659 | Rendered as `park`/`meadow` | **Improved:** physical ground-cover specificity raised above broad functional containers; explicit `surface=*` supported | Physical ground cover (`natural_cover`) |
| `natural=shrubbery` | 11,205 (9,358 unsupported in TKT-047) | **Lost / unsupported** (fell through `FeatureCatalogue` as `unsupported`) | **Added:** classified as `park`/`shrubbery` (`has3DFoliage: false`) with dedicated `terrainColors.shrubbery` across all 7 themes; rendered as lightweight ground-cover polygon (zero unnecessary 3D tree/bush object explosion) | Physical ground cover (`FINE_LANDSCAPE`); carves parent parks/landuse without z-fighting |
| `waterway=ditch` | 8,642 | Rendered as linear waterway ribbon with hardcoded width; buried culverts and `layer=-1` handling inconsistent | **Improved:** deterministic mapped `width=*` parsing (`parseWaterwayWidthMeters`, default `2.0 m`), buried culvert/underground filtering (`tunnel=culvert`/`yes`/`building_passage`, `covered=yes`, `location=underground`), open-air `layer=-1` preserved under bridges, intermittent styling (`water:intermittent`), Stage 3B water-body subtraction | Physical surface hydrology (`WATER_TIER`) |
| `natural=scrub` | 7,162 | Rendered as `park`/`scrub` (`has3DFoliage: false`) | **Improved:** physical specificity raised above broad functional containers; explicit `surface=*` supported | Physical ground cover (`natural_cover`) |
| `waterway=stream` | 5,434 | Rendered as linear waterway ribbon | **Improved:** mapped `width=*` parsing (default `3.0 m`), buried culvert exclusion, open-air `layer=-1` retention, intermittent styling, Stage 3B water-body subtraction, pre-clipped global waterway geometry for cross-tile/shard continuity | Physical surface hydrology (`WATER_TIER`) |
| `leisure=garden` | 4,190 | Rendered as `park`/`garden` | **Improved:** explicit `surface=*` respected; physical specificity retained | Fine landscape / physical ground cover (`FINE_LANDSCAPE`) |
| `landuse=residential` | 3,514 | Rendered as `landuse`/`residential` (`MACRO_LANDUSE`) | **Preserved + Clarified:** treated explicitly as `functional_area` (macro container); never overrides nested physical ground cover (`grass`, `shrubbery`, `forest`, `wetland`, paved lots) unless explicit `surface=*` is mapped | Broad functional area (`MACRO_LANDUSE`) |
| `leisure=pitch` | 3,215 | Rendered as `park`/`pitch` with sport markings; ignored `surface=*` (e.g., clay/concrete/asphalt/artificial turf) | **Improved:** explicit `surface=*` drives physical material (`park:surface_clay`, `park:surface_concrete`, `park:surface_artificial_turf`, etc.) while preserving `leisure=pitch + sport=*` picking provenance and court markings | Fine landscape / sport surface (`FINE_LANDSCAPE`) |
| `natural=wetland` (`marsh`, `reedbed`, `bog`, `fen`, `swamp`) | 2,997 | `natural=wetland` rendered as `park`/`wetland`; standalone `natural=marsh`/`fen`/`reedbed`/`bog` gaps; missing `terrainColors.fen` | **Improved:** standalone `marsh`, `reedbed`, `bog`, `fen`, `fell`, `moor` classified cleanly with explicit theme colors and physical specificity above broad containers | Physical ground cover (`natural_cover`) |
| `leisure=playground` | 2,786 | Rendered as `park`/`playground` | **Improved:** explicit `surface=*` (e.g., `sand`, `wood`, `grass`, `rubber`/`asphalt`) respected while preserving playground provenance | Fine landscape (`FINE_LANDSCAPE`) |
| `waterway=drain` | 2,296 | Rendered as linear waterway ribbon | **Improved:** mapped `width=*` parsing (default `2.5 m`), buried culvert/underground filtering, open-air `layer=-1` retention, intermittent styling, Stage 3B water-body subtraction | Physical surface hydrology (`WATER_TIER`) |

### 2.2 Additional Newly Supported Tags, Explicit Surfaces & Intentional Exclusions

| Domain | Tags | Representation / Disposition |
| --- | --- | --- |
| **Newly added ground cover & civic/functional polygons** | `natural=fell`, `natural=moor`, `natural=fen`, `natural=marsh`, `natural=reedbed`, `natural=bog`, `landuse=recreation_ground`, `leisure=horse_riding`, `tourism=resort`, `landuse=static_caravan`, `landuse=animal_keeping`, `landuse=winter_sports`, `place=square` (`plaza`), `landuse=greenhouse_horticulture`, `landuse=port`, `landuse=depot`, `landuse=aquaculture` | Classified in `FeatureCatalogue.ts`, styled across all 7 themes in `mapThemes.ts`, resolved through `PlanarLayerValidator.ts` |
| **Newly added linear waterways** | `waterway=brook`, `waterway=fairway`, `waterway=tidal_channel`, `waterway=fish_pass`, `waterway=wadi` (always intermittent) | Classified as `water_line` with documented default widths (`brook: 2.0 m`, `fairway: 24.0 m`, `tidal_channel: 8.0 m`, `fish_pass: 2.0 m`, `wadi: 4.0 m`), parsed `width=*` precedence, buried filtering, and Stage 3B water-body subtraction |
| **Explicit `surface=*` normalization** | 11 bounded canonical surface keys: `asphalt`, `concrete`, `paving_stones`, `gravel`, `sand`, `dirt`, `clay`, `grass`, `artificial_turf`, `wood`, `rock` (mapping common OSM synonyms such as `sett`/`cobblestone`/`bricks` → `paving_stones`, `unpaved`/`compacted`/`fine_gravel` → `gravel`, `tartan`/`astro_turf` → `artificial_turf`, `soil`/`earth`/`mud` → `dirt`) | Bounded material slots (`landuse:surface_<key>`, `park:surface_<key>`) registered in `ThemeMaterialRegistry.ts` across all 7 themes; prevents material/batch explosion while honoring mapped physical surfaces |
| **Intentionally excluded (audited explicitly)** | Non-surface parking (`parking=underground`, `multi-storey`, `rooftop`, `sheds`, `carports`, `lane`, `street_side`); buried/underground waterways (`tunnel=culvert`/`yes`/`building_passage`, `covered=yes`, `location=underground`/`indoor`); non-physical lifecycle prefixes/values (`proposed`, `planned`, `demolished`, `razed`, `removed`, `abandoned`, `disused`, `ruins`, `historic`, plus prefixed keys like `demolished:landuse=*`) | Filtered deterministically via `LocalLandWaterSemantics.ts` (`resolveLandWaterExclusion`, `isBuriedOrNonSurfaceWaterway`) and reported separately under `intentionallyExcluded` in `LocalLandWaterAudit` (never counted as unexplained loss) |
| **Preserved as metadata / unchanged scope** | `sport=*`, `water=*`, `leaf_type=*`, `name`, `surface=*` raw tags, `widthSource` (`mapped`/`default`), `placementClassification` (`surface`/`open_air_lower_layer`/`buried`), `surfaceRole` (`physical_ground_cover`/`functional_area`/`hydrology`) | Preserved on `InspectableFeatureInfo` for picking/inspection without altering building, road, or railway geometry |

---

## 3. Architecture & Implementation Changes

All changes preserve the accepted separation between **semantic 2D surface ownership** (`PlanarLayerValidator.ts`) and **physical elevation** (`ElevationPolicy.ts`), avoiding artificial vertical stacking or coplanar z-fighting:

1. **Shared Semantics (`src/world/LocalLandWaterSemantics.ts`):** Centralizes physical-surface normalization (`CANONICAL_PHYSICAL_SURFACES`), visual bucket keys (`getVisualSurfaceBucketKey`), functional-vs-physical role classification (`resolveSurfaceSemanticRole`), intermittent/seasonal detection (`resolveIntermittentWater`), numeric width parsing (`parseWaterwayWidthMeters`), buried-vs-surface hydrology placement (`classifyWaterwayPlacement`, `isBuriedOrNonSurfaceWaterway`, `isSurfaceExposedLinearWaterway`, `isSurfaceExposedWaterBody`), and intentional exclusions (`resolveLandWaterExclusion`).
2. **Types, Themes & Material Registry (`src/types/MapFeature.ts`, `src/styles/mapThemes.ts`, `src/world/tiling/TilePackContract.ts`, `src/world/tiling/ThemeMaterialRegistry.ts`):**
   - Added missing `terrainColors` (`shrubbery`, `grass`, `village_green`, `recreation_ground`, `orchard`, `vineyard`, `plant_nursery`, `fell`, `moor`, `fen`, `common`, `water_park`, `horse_riding`, `resort`, `plaza`), missing `landuseColors`, `intermittentWaterColor`, and all 11 `surfaceColors` across all 7 themes (`natural_daylight`, `architectural_paper`, `cartographic_clean`, `warm_atlas`, `midnight_blueprint`, `dusk_slate`, `monochrome_ink`).
   - Added `'water:intermittent'` and `landuse:surface_<key>` / `park:surface_<key>` slots to `ThemeMaterialRegistry.ts` and mapped `WaterSurfaces_intermittent` in `TilePackContract.ts` while keeping `OSMTILE1_FORMAT_VERSION = 1` and `BAKE_SCHEMA_VERSION = '1.1.0'` backward compatible.
3. **Classification & Parsing (`src/world/FeatureCatalogue.ts`, `src/world/LocalGeoJsonProvider.ts`):**
   - Added `natural=shrubbery` and secondary natural/landuse/waterway tags, wired `resolveLandWaterExclusion` and hydrology/surface metadata extraction, and added `sanitizePlanarPolygonRings` to drop malformed/sliver holes while preserving valid outer rings and islands/holes.
4. **Planar Ownership & Hydrology Solver (`src/world/PlanarLayerValidator.ts`, `src/world/GeometryBuilder.ts`, `src/world/tiling/TiledStudyPipeline.ts`, `src/server/tiles/OfflineHengeloTileBaker.ts`):**
   - Raised physical ground-cover specificity (`wood`, `forest`, `wetland`, `scrub`, `heath`, `meadow`, `shrubbery`) above broad functional containers (`park`, `recreation_ground`, `nature_reserve`).
   - Separated Stage 1 union/deduplication buckets by explicit `physicalSurface` so adjacent features with different mapped surfaces are not merged into one material.
   - Promoted explicit `physicalSurface` areas cleanly and suppressed paved parking stall markings when an explicit unpaved `surface=*` is present.
   - Added Stage 3B linear-waterway-vs-water-body coplanar Boolean subtraction (`resolvedLinearWaterwaysById`) and precomputed unclipped waterway geometries (`unclippedWaterwayGeometriesById`) before per-tile clipping in `TiledStudyPipeline.ts` and `OfflineHengeloTileBaker.ts`, with explicit disposal in `disposeIngestedStudyRegionPlans`.
5. **Coverage Diagnostics & Cost Comparison (`src/server/osm/LocalLandWaterAudit.ts`, `src/server/osm/GeographicCoverageAudit.ts`, `scripts/compare-local-building-cost.ts`):**
   - Extended `GeographicCoverageAudit.ts` (`bakedLocalMosaic.landAndWater`, Markdown report, and Coverage Matrix) with `LocalLandWaterAudit`, tracking geometry-backed fragments vs. metadata-only `featureInfos`, per-layer decoded triangles/vertices/batches/instances/material slots, unique rendered source IDs (`shrubbery`, `explicitSurfaceOverrides`, `intermittentWater`, `waterBodies`, `linearWaterways`), and full SQLite reconciliation (`rawSourceIdentities`, `logicalAssembledFeatures`, `eligiblePhysicalSurfaces`, `intentionallyExcluded`, `invalidSourceGeometry`, `supersededBySpecificSurface`, and `unexplainedLoss` with representative WGS84 `[lon, lat]` samples).
   - Extended `scripts/compare-local-building-cost.ts` (backward-compatibly preserving all TKT-051 building metrics) with per-layer `staticBatches.*`, `instancedBatches.*`, `instances.*`, `uniqueMaterialSlots`, `landAndWaterStatic`, `landAndWater`, `nonLandAndWater`, `landAndWaterFragments`, `landAndWaterFeatures`, `nonLandAndWaterChanges`, and optional sibling bake-report duration/peak memory telemetry.

---

## 4. Measured Sandbox Evidence

### 4.1 Regression Test Suite (Zero New Failures)

Environment: Linux, Node `v22.24.0`, canonical `data/osm/` packs absent.

| Run | Command | Passed | Failed | Skipped | Total | Notes |
| --- | --- | ---: | ---: | ---: | ---: | --- |
| Astra TKT-051 reference | `node --import tsx --test --test-concurrency=1 --test-force-exit src/world/*.test.ts` | 599 | 15 | 3 | 617 | 9 historical application failures + 6 environment failures (blocked tsx IPC / missing Chromium) |
| **This sandbox pre-change baseline** | `node --import tsx --test --test-concurrency=1 --test-force-exit src/world/*.test.ts` | **605** | **9** | **3** | **617** | Exact same 9 historical application failures; 0 environment failures |
| **This sandbox post-change (TKT-052)** | `node --import tsx --test --test-concurrency=1 --test-force-exit src/world/*.test.ts` | **612** | **9** | **3** | **624** | **+7 new passing tests, exact same 9 historical application failures, 0 new regressions** |
| Targeted TKT-052 + audit tests | `node --import tsx --test --test-concurrency=1 --test-force-exit src/world/LocalLandAndWater.test.ts src/world/GeographicCoverageAudit.test.ts` | **10** | **0** | **0** | **10** | Covers ground cover, `surface=*`, overlap/holes, hydrology/culverts, exclusions, 2-shard clipping, audit, cost comparison |
| Typecheck, build & API docs | `npm run lint`, `npm run build`, `npm run docs:api` | PASS | 0 | — | — | `tsc --noEmit` 0 errors, `vite build` 2.99s, TypeDoc regenerated cleanly |

The 9 unchanged historical application failures match TKT-051's recorded list verbatim (road/rail UV/topology/blocker golden tests in `ElevationAndZIndex.test.ts`, `CyclewayOwnershipDiagnosis.test.ts`, `MissingRoadDiagnosis.test.ts`, `PlanarAndRoadSpatialIndex.test.ts` Phase 3, `RailwayNetworkTopology.test.ts`, and `RoadNetworkTopology.test.ts`).

### 4.2 Real Hengelo OSM Benchmark Fixtures (`S1`, `S2`, `S3`)

Inspecting `benchmarks/scalingDatasets` (real Hengelo OSM extracts in the repository) produced concrete source-ID evidence and improved planar resolution:

| Fixture | Pre-TKT-052 polygons | TKT-052 polygons | Key real Hengelo OSM changes | Residual overlap violations (`maxResidualFillOverlapSqMeters`) |
| --- | ---: | ---: | --- | --- |
| **Hengelo S1** | 60 | 59 | Excluded 1 underground parking garage (`way/440413738` at `[6.792849, 52.262959]`); separated 6 explicit `surface=*` features | `0 -> 0` (`0.000088 -> 0.000088 m²`) |
| **Hengelo S2** | 271 | 285 | Recovered **15 `natural=shrubbery` polygons** (e.g. `way/949207083` at `[6.795966, 52.264586]`, `way/1153470180` at `[6.796948, 52.263947]`); excluded **4 non-surface parking structures** (`way/440413738` underground, `way/274402271`, `way/274408625`, `way/274413213` multi-storey); preserved **11 explicit `surface=*` overrides** (e.g. `way/825981966` concrete skateboard pitch, `way/532064934` paving-stones parking) | **`3 -> 1`** (**`0.000343 -> 0.000156 m²`**, 54.5% lower residual overlap) |
| **Hengelo S3** | 857 | 911 | Recovered **55 `natural=shrubbery` polygons**; excluded **4 non-surface parking structures**; preserved **32 explicit `surface=*` overrides** | `13 -> 13` (`0.001259 -> 0.001259 m²`, unchanged) |

`PlanarAndRoadSpatialIndex.test.ts` Phase 2 golden expectations were updated to these verified TKT-052 Hengelo S1–S3 metrics.

### 4.3 Matched Real-Fixture Cost Comparison (`Hengelo S2`, 2×2 `512 m` Mosaic)

Using `scripts/compare-local-building-cost.ts` (`compareMosaics`) and `LocalLandWaterAudit` on a matched 4-tile (`2×2`, `512 m`, `48 m` collar) bake of real Hengelo S2 (`[6.794, 52.263]`) with `natural=shrubbery` stripped (baseline) vs. full Hengelo S2 (candidate):

| Decoded LOD0 Metric | Hengelo S2 (without shrubbery) | Hengelo S2 (TKT-052 full) | Delta |
| --- | ---: | ---: | ---: |
| Total decoded triangles | 232,015 | 232,153 | **+138 (+0.06%)** |
| Static triangles (`parks` / `landuse` / `water`) | 3,093 / 4,249 / 289 | 3,141 / 4,339 / 289 | +48 / +90 / 0 |
| Buildings / Roads / Railways / Barriers / Ground triangles | 12,640 / 17,907 / 104,096 / 2,533 / 8 | 12,640 / 17,907 / 104,096 / 2,533 / 8 | **0 across all non-land/water layers** |
| Instanced foliage triangles / instances | 87,200 / 614 | 87,200 / 614 | **0 / 0** |
| Static batches / Instanced batches | 123 / 17 | 124 / 17 | +1 (`park:shrubbery`) / 0 |
| Unique material slots | 63 | 64 | +1 (`park:shrubbery`) |
| Compressed / Raw payload bytes | 1,423,314 / 7,519,509 | 1,425,820 / 7,533,073 | +2,506 (+0.18%) / +13,564 (+0.18%) |
| Bake duration (single sandbox run, ms) | 3,572 | 2,773 | Comparable (warm JIT) |
| `LocalLandWaterAudit` geometry fragments / metadata-only | — | 304 / **0** | 288 unique rendered source IDs (14 shrubbery, 9 explicit `surface=*`) |

This fixture comparison isolates geometry overhead on real urban Hengelo data; it does not substitute for the owner's matched 9-shard Overijssel comparison against `data/osm/tkt051-candidate-v2/mosaic.json`.

---

## 5. Remaining Limitations & Qualifications

1. **Pre-GeoJSON audit boundary:** The Local 3D land/water audit reconciles baked tile outputs against SQLite expectations for eligible land/water records, but does not independently establish completeness before GeoJSON conversion (`OverijsselOsmStore` / `osmtogeojson`).
2. **9-shard verification scope:** The owner-accepted empirical candidate (`data/osm/tkt052-candidate/mosaic.json`) covers only the 9-shard (`12×12` = 144 tiles) verification region. Full-region asset preparation remains deferred.
3. **Qualitative performance acceptance:** Hardware performance was accepted qualitatively during owner visual inspection rather than measured through a new formal hardware benchmark. The `+958,320` decoded foliage triangles (`+7,320` foliage instances) are accepted and do not warrant speculative optimization.
4. **Broader regional gates unchanged:** `TKT-032` (full cross-shard semantic continuity) and `TKT-034` (full-Twente rebake/acceptance) remain open and explicitly outside TKT-052's closure criteria.
5. **Terrain & bathymetry:** Ground cover and surface water remain planar on the existing flat/layered elevation policy; terrain excavation, slopes, and water depths are not invented from missing OSM data.

---

## 6. Owner Verification Procedure (Windows PowerShell)

Run from the repository root with Node 24+ and dependencies installed. Preserves `data/osm/tkt051-candidate-v2/mosaic.json`, `data/osm/twente-full-1024m-foliage-fix/mosaic.json`, and `data/osm/regional-vector-map/twente-full-v15-tkt050.rvmap.sqlite` untouched.

### 6.1 Bake, Verify, Audit, and Compare the Matched 9-Shard Candidate

Uses the exact same 9-shard (`12×12`, `1,024 m`, `--center-lon=6.845 --center-lat=52.24`) configuration as `data/osm/tkt051-candidate-v2/mosaic.json` so tile coordinates and shard origins match 1:1.

```powershell
$idx = 'data/osm/overijssel-261114-8ae28196.sqlite'
$regional = 'data/osm/regional-vector-map/twente-full-v15-tkt050.rvmap.sqlite'
$baseline = 'data/osm/tkt051-candidate-v2/mosaic.json'
$out = 'data/osm/tkt052-candidate'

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
if ($LASTEXITCODE) { throw 'TKT-052 candidate bake failed' }

# 2. Verify structural integrity and decode identity across all 9 shards / 144 tiles
npx tsx scripts/verify-regional-mosaic.ts "--index=$out/mosaic.json"
if ($LASTEXITCODE) { throw 'Mosaic integrity verification failed' }

# 3. Run the extended Geographic Coverage Audit (including Local 3D landAndWater reconciliation)
npx tsx scripts/audit-geographic-coverage.ts --no-pbf "--index=$idx" "--local-mosaic=$out/mosaic.json" "--regional-map=$regional" --sample-tiles=144 "--out-json=$out/audit.json" "--out-md=$out/audit.md"
if ($LASTEXITCODE) { throw 'Geographic coverage audit failed' }

# Inspect Local 3D land & water audit summary (rendered counts, exclusions, superseded surfaces, unexplained loss, samples)
(Get-Content "$out/audit.json" -Raw | ConvertFrom-Json).bakedLocalMosaic.landAndWater | ConvertTo-Json -Depth 8

# 4. Compare decoded geometry, batches, instances, material slots, and payload sizes against TKT-051 candidate v2
npx tsx scripts/compare-local-building-cost.ts "$out/mosaic.json" $baseline | Tee-Object "$out/cost-vs-tkt051-v2.json"
if ($LASTEXITCODE) { throw 'Matched cost comparison failed' }
```

**What to verify in the outputs:**
- `verify-regional-mosaic.ts`: `9/9` shards, `144/144` tiles verified, matching snapshot `overijssel-261114-8ae28196`.
- `audit.json` → `bakedLocalMosaic.landAndWater`: `reconciled: true`, `metadataOnlyFeatureInfos: 0`, recovered `shrubbery` / `explicitSurfaceOverrides` / `intermittentWater` counts and representative `[lon, lat]` inspection samples, explicit `intentionallyExcluded` and `supersededBySpecificSurface` accounting, and inspect any `unexplainedLoss` samples.
- `cost-vs-tkt051-v2.json`: `matchedTiles: 144`, `differentShardOrigins: 0`, `delta['triangles.buildings'] === 0`, `delta['triangles.roads'] === 0`, `delta['triangles.railways'] === 0`, `nonLandAndWaterChanges: []`, plus bounded deltas for `landAndWaterStatic`, `uniqueMaterialSlots`, and `compressedBytes`.

### 6.2 Launch the Viewer for Owner Visual QA

```powershell
$env:OVERIJSSEL_REGIONAL_VECTOR_MAP_PATH = 'data/osm/regional-vector-map/twente-full-v15-tkt050.rvmap.sqlite'
$env:OVERIJSSEL_REGIONAL_MOSAIC_PATH = 'data/osm/tkt052-candidate/mosaic.json'
npm run dev
```

Recommended visual check spots (including representative Hengelo locations verified in S1–S3 fixtures plus samples from `$out/audit.json`):
- **Hengelo `natural=shrubbery` polygons** around `6.7960°E, 52.2646°N` (`way/949207083`) and `6.7969°E, 52.2640°N` (`way/1153470180`–`1153470191`) across multiple themes.
- **Non-surface parking exclusions** (no surface stall markings painted over underground/multi-storey structures) around `6.7928°E, 52.2630°N` (`way/440413738` underground) and `6.7925°E, 52.2605°N` (`way/274402271` multi-storey).
- **Explicit `surface=*` overrides & picking provenance** (e.g., `way/825981966` concrete skateboard pitch, `way/532064934` paving-stones parking, clay/turf sports pitches).
- **Surface hydrology** (streams/ditches/drains with mapped widths, intermittent ditches/wadis, water polygons with islands/holes, waterways passing under bridges without buried culverts appearing on the surface, and absence of coplanar linear ribbons inside rivers/lakes).
- **To restore the accepted full-Twente mosaic afterward:** stop the dev server, set `$env:OVERIJSSEL_REGIONAL_MOSAIC_PATH = 'data/osm/twente-full-1024m-foliage-fix/mosaic.json'`, and restart `npm run dev`.
