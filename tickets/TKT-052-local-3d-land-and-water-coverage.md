---
id: TKT-052
title: Local 3D Land, Ground Cover and Water Coverage
type: feature
status: closed
priority: high
created: 2026-12-15
updated: 2026-12-16
---

# TKT-052 — Local 3D Land, Ground Cover and Water Coverage

## Summary

Improve correctness and completeness of Local 3D representation for mapped land surfaces, natural ground cover, functional areas, and surface hydrology across both live/local and offline baked tiled (`OSMTILE1` v1 / schema `1.1.0`) paths, driven by the canonical Overijssel OSM dataset (`overijssel-261114-8ae28196`) and the TKT-047 coverage audit. Preserves TKT-051 building geometry, E2+/R+ road and railway renderers, existing foliage LOD/instancing/picking contracts, and backward compatibility with accepted baked assets.

## Context

- Resumes from post-TKT-051 `main` (`TKT-051` closed and owner-accepted on `2026-12-15`; full-Twente rebake remains explicitly deferred).
- Empirical Local 3D comparison baseline: `data/osm/tkt051-candidate-v2/mosaic.json` (9-shard 12×12 candidate centered on `6.845°E, 52.24°N`).
- The canonical Overijssel inventory shows high-prevalence land, ground-cover, and surface-hydrology categories including `landuse=grass` (113,023), `landuse=forest` (62,585), `natural=water` (23,525), `landuse=farmland` (17,106), `amenity=parking` (15,607), `landuse=meadow` (11,659), `natural=shrubbery` (11,205 — including 9,358 previously unsupported polygons), `waterway=ditch` (8,642), `natural=scrub` (7,162), `waterway=stream` (5,434), `leisure=garden` (4,190), `landuse=residential` (3,514), `leisure=pitch` (3,215), `natural=wetland` (2,997), `leisure=playground` (2,786), and `waterway=drain` (2,296).
- Inspection of the existing Local 3D pipeline revealed substantial existing land/water infrastructure (semantic surface ownership in `PlanarLayerValidator.ts`, `FeatureCatalogue.ts`, `LocalGeoJsonProvider.ts`, `GeometryBuilder.ts`, `ThemeMaterialRegistry.ts`) alongside targeted gaps: dropped `natural=shrubbery` and secondary natural/landuse/waterway tags, missing `surface=*` physical-surface precedence over functional-area defaults, missing theme colors for 15+ subtypes, underground/multi-storey `amenity=parking` erroneously rendered as paved surface lots, missing buried-culvert/underground waterway filtering (`tunnel=culvert`/`covered=yes`/`location=underground`) vs. open-air `layer=-1` streams under bridges, missing intermittent/seasonal water representation, missing linear-waterway-vs-water-body coplanar subtraction, and missing Local 3D land/water coverage diagnostics in `GeographicCoverageAudit.ts`.

## Expected Behavior

1. **Physical surfaces vs. functional areas:** Preserve functional area tags and picking provenance while allowing explicit physical `surface=*` (normalized into 11 bounded physical surface slots across all 7 themes) to determine visual surface material without overwriting unrelated areas or suppressing paved parking semantics when surfaces are explicitly paved vs. unpaved.
2. **Ground cover & vegetation:** Recover `natural=shrubbery` and missing natural/landuse/leisure subtypes (`fell`, `moor`, `fen`, `marsh`, `reedbed`, `bog`, `recreation_ground`, `horse_riding`, `resort`, `static_caravan`, `animal_keeping`, `winter_sports`, `place=square`, `greenhouse_horticulture`, `port`, `depot`, `aquaculture`) as lightweight planar ground-cover surfaces without generating unnecessary 3D instanced foliage objects or regressing existing tree instancing, foliage LOD, picking, or culling.
3. **Surface hydrology:** Represent rivers, canals, streams, ditches, drains, brooks, fairways, wadis, and water polygons with mapped `width=*` parsing (or deterministic defaults), intermittent/seasonal styling (`water:intermittent`), preserved multipolygon holes/islands, buried culvert/underground waterway exclusion, open-air `layer=-1` retention under bridges, and Stage 3B linear-waterway subtraction against overlapping water-body polygons.
4. **Surface ownership & zero z-fighting:** Preserve separation between semantic surface ownership and physical elevation; ensure specific physical ground cover outranks broad functional containers (`park`, `recreation_ground`, `nature_reserve`), exclude non-surface parking structures (`underground`, `multi-storey`, `rooftop`, `sheds`, `carports`, `lane`, `street_side`) and non-physical lifecycle tags, and leave building/road/railway geometry unchanged.
5. **Tile/shard continuity & backward compatibility:** Precompute complete unclipped planar/waterway geometry before per-tile clipping; preserve `OSMTILE1` v1 / `BAKE_SCHEMA_VERSION = '1.1.0'` compatibility and legacy asset rendering.
6. **Audit & cost visibility:** Extend `GeographicCoverageAudit.ts` via `LocalLandWaterAudit.ts` and extend `scripts/compare-local-building-cost.ts` with per-layer static/instanced batch, instance, material-slot, and land/water geometry deltas.

## Acceptance Criteria

- [x] Astra's TKT-051 changes verified present in the working checkout; baseline test suite established without reopening TKT-051.
- [x] Full Local 3D pipeline traced from canonical SQLite/GeoJSON through `FeatureCatalogue`, `LocalGeoJsonProvider`, `PlanarLayerValidator`, `GeometryBuilder`, tiling/clipping, encoding, and runtime reconstruction; source-tag-to-representation matrix produced.
- [x] Physical surface vs. functional area distinction implemented with deterministic `surface=*` precedence across all 7 themes and zero material-slot explosion.
- [x] Ground-cover coverage extended (`natural=shrubbery`, moor/fell/fen/marsh/reedbed/bog, recreation/civic/plaza/agricultural subtypes) using lightweight ground-cover meshes without unnecessary 3D object inflation.
- [x] Surface hydrology hardened: mapped `width=*` parsing, intermittent/seasonal `water:intermittent` styling, buried culvert/underground exclusion, open-air `layer=-1` preservation, multipolygon hole preservation, and Stage 3B linear-waterway-vs-water-body coplanar subtraction.
- [x] Non-surface parking (`underground`, `multi-storey`, etc.) and non-physical lifecycle tags intentionally excluded; building, road, and railway geometry unchanged.
- [x] Tile and independent cross-shard clipping verified in deterministic fixtures (large spanning polygons, nested shrubbery, multipolygon holes, waterways, stable source IDs, zero metadata-only ghosts).
- [x] `GeographicCoverageAudit.ts` extended via `LocalLandWaterAudit.ts` distinguishing raw source identities, logical assembled features, eligible physical surfaces, intentional exclusions, invalid geometry, superseded surfaces, geometry-backed fragments, metadata-only records, and unexplained loss.
- [x] `scripts/compare-local-building-cost.ts` extended with per-layer static/instanced batch counts, instance counts, material slots, and land/water vs. non-land/water deltas.
- [x] Deterministic regression tests (`src/world/LocalLandAndWater.test.ts`), full regression suite (0 new failures), `npm run lint`, `npm run build`, and `npm run docs:api` pass.
- [x] Exact Windows PowerShell owner verification commands supplied for `data/osm/tkt052-candidate` vs. `data/osm/tkt051-candidate-v2/mosaic.json`.
- [x] **Owner Verified (`2026-12-16`):** Executed 9-shard canonical bake (`data/osm/tkt052-candidate`, 144/144 tiles), structural integrity verification, geographic coverage audit (`public/assets/aistudio/audit_694c06df.json`, `audit_3e927069.md`), and matched cost comparison against `data/osm/tkt051-candidate-v2/mosaic.json` (`public/assets/aistudio/cost-vs-tkt051-v2_e5ad72cd.json`).
- [x] **Owner Accepted (`2026-12-16`):** Visual quality and perceived performance accepted for the canonical 9-shard candidate.

## Scope Exclusions

- Full-Twente or whole-Overijssel rebake (deferred; not required to verify or accept TKT-052).
- Reopening TKT-051 or modifying building/road/railway geometry generation.
- Comprehensive individual-tree, street-furniture, or barrier/fence upgrades.
- Terrain elevation / bathymetry reconstruction, speculative streaming/LOD optimization, or gameplay/agents.
- Closing broader `TKT-032` or `TKT-034` cross-shard verification gates.

## Verification

- **Sandbox environment (2026-12-15, Linux, Node v22.24.0):** Canonical Overijssel SQLite/PBF/mosaic files are absent (`data/osm/` is empty in sandbox) and no `.git` metadata is present; verification used deterministic synthetic fixtures plus the repository's real Hengelo OSM S1–S3 benchmark fixtures (`benchmarks/scalingDatasets`).
- **Pre-change regression baseline (`node --import tsx --test --test-concurrency=1 --test-force-exit src/world/*.test.ts`):** `617` tests, `58` suites, `605` pass, `9` fail (same 9 historical application failures recorded in TKT-051; `0` environment failures), `3` skipped.
- **Post-change targeted tests:** `src/world/LocalLandAndWater.test.ts` (`7/7` pass), `src/world/GeographicCoverageAudit.test.ts` (`3/3` pass), `src/world/mapThemes.test.ts` (`15/15` pass), `src/world/WorkspaceUiAndSearch.test.ts` (`3/3` pass).
- **Post-change full regression suite (`node --import tsx --test --test-concurrency=1 --test-force-exit src/world/*.test.ts`):** `624` tests (`+7`), `58` suites, `612` pass (`+7`), `9` fail (exact same 9 historical application failures; **`0` new regressions**), `3` skipped.
- **Build, typecheck, and API docs:** `npm run lint` (`tsc --noEmit`), `npm run build` (`vite build`), and `npm run docs:api` passed (`0` errors).
- **Owner canonical 9-shard verification & acceptance (`2026-12-16`):** Matched 144-tile comparison (`data/osm/tkt051-candidate-v2/mosaic.json` → `data/osm/tkt052-candidate/mosaic.json`, identical bounds/bake settings/shard origins): decoded triangles `56,530,391 → 57,514,934` (`+984,543`, of which `+958,320` comes from `+7,320` foliage instances — accepted without speculative optimization), static triangles `7,184,717 → 7,210,940`, compressed payload bytes `173,432,667 → 174,148,913`, land/water features `37,188 → 39,646` (`+2,458`), static batches `6,015 → 6,343`, foliage instances `366,458 → 373,778`, unique material slots `141 → 162`. Audit evidence: `2,372` rendered shrubbery IDs, `1,352` explicit surface override IDs, `133` intermittent/seasonal water IDs, `43,908` geometry-backed fragments, `0` metadata-only land/water `featureInfos`, `0` unexplained feature losses reported by existing audit, `1,235` intentionally excluded IDs, `163` superseded surfaces, `15,600` fewer unsupported province-wide catalogue elements, `0` triangle changes in buildings/roads/railways/barriers, and all three Regional 2D reconciliations clean.
- **Qualifications:** (1) The Local 3D land/water audit does not independently establish completeness before GeoJSON conversion; (2) the candidate covers only the 9-shard verification region; (3) hardware performance was accepted qualitatively rather than through a new formal benchmark; (4) full-region asset preparation and broader seam verification (`TKT-032`/`TKT-034`) remain outstanding.

## Related Files and Documentation

- [TKT-052 Implementation Report](../docs/reports/tkt052-local-3d-land-and-water-coverage.md)
- [TKT-051 Implementation Report](../docs/reports/tkt051-local-3d-building-correctness-and-coverage.md) & [ADR-0021](../docs/decisions/ADR-0021-local-building-volumes.md)
- [Project Status](../docs/STATUS.md) & [Architecture Overview](../docs/architecture/overview.md)
- Core source: `src/world/LocalLandWaterSemantics.ts`, `src/types/MapFeature.ts`, `src/styles/mapThemes.ts`, `src/world/FeatureCatalogue.ts`, `src/world/LocalGeoJsonProvider.ts`, `src/world/PlanarLayerValidator.ts`, `src/world/GeometryBuilder.ts`, `src/world/tiling/TilePackContract.ts`, `src/world/tiling/ThemeMaterialRegistry.ts`, `src/world/tiling/TiledStudyPipeline.ts`, `src/server/tiles/OfflineHengeloTileBaker.ts`, `src/server/osm/LocalLandWaterAudit.ts`, `src/server/osm/GeographicCoverageAudit.ts`, `scripts/compare-local-building-cost.ts`
- Tests: `src/world/LocalLandAndWater.test.ts`, `src/world/GeographicCoverageAudit.test.ts`, `src/world/PlanarAndRoadSpatialIndex.test.ts`, `src/world/mapThemes.test.ts`
