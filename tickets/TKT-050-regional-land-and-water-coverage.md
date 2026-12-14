---
id: TKT-050
title: "Regional Land and Water Coverage"
type: feature
status: in_progress
priority: high
created: 2026-12-14
updated: 2026-12-14
---

# TKT-050 — Regional Land and Water Coverage

## Summary

Extend Regional 2D (`RVMAP1` v1.5.0 + OpenLayers Canvas2D) coverage to include eligible land surfaces, land-use polygons, water bodies, and linear surface waterways across progressive zoom tiers—applying the established principle that **display scale determines visibility, never permanent exclusion from the baked geographic pack**. Preserve `RVMAP1` v1.2.0 / v1.3.0 / v1.4.0 read/serve/verify compatibility, keep existing Regional 2D building (`<= 14 m/px`, `<= 6 m/px`) and transport (`null`, `<= 28 m/px`, `<= 14 m/px`, `<= 6 m/px`) visibility thresholds unchanged, enforce deterministic drawing order from broad land-use backgrounds through specific ground cover, paved areas, and water beneath transport and buildings, suppress buried culverts from exposed surface water, add source-to-output land/water completeness verification (`Section 6d`), and deliver owner verification commands targeting `data/osm/regional-vector-map/twente-full-v15-tkt050.rvmap.sqlite`.

## Context

`TKT-049` is formally **closed** (`2026-12-14`) after owner acceptance of `twente-full-v14-tkt049.rvmap.sqlite` (`589,916` total features, `127,466` eligible highway features, `454,890` buildings = `17,061` major + `437,829` detail, `0` unexplained deltas, `0` duplicates, `0` chunk extent violations, `24,403,968` bytes / `23.27 MiB`, visual and perceived performance acceptance). With physical buildings and road/path networks complete in Regional 2D, land and water representation remained restricted to a single `land_water_overview` layer using coarse `25,000 m²` (land) / `8,000 m²` (water) cutoffs (`45,754`–`45,799` small-area omissions in Twente) and a narrow classifier missing grassland (`113,023` in Overijssel), farmland (`17,106`), meadows (`11,659`), shrubbery/scrub (`18,367`), parks/gardens/pitches/playgrounds, parking areas (`15,607`), small ponds, unnamed streams, ditches (`8,642`), and drains (`2,296`).

## Scope boundaries (explicit exclusions)

This ticket **must not**:

- Modify Local 3D rendering, `OSMTILE1` baking, `building:part` (`F-06`), or Local 3D lifecycle filtering (`F-07`).
- Alter Regional 2D building (`14 m/px`, `6 m/px`) or transport (`null`, `28 m/px`, `14 m/px`, `6 m/px`) visibility thresholds.
- Implement full-Overijssel baking, navigation graphs, traversability inference, semantic world models, dynamic obstacles, hydrological/ecological simulation, gameplay, or a general visual/architectural redesign.
- Overwrite accepted packs (`twente-full-v12.rvmap.sqlite`, `twente-full-v13-tkt048.rvmap.sqlite`, `twente-full-v14-tkt049.rvmap.sqlite`, or `data/osm/twente-full-1024m-foliage-fix/mosaic.json`).
- Close `TKT-050` prior to owner build, completeness audit, and visual acceptance on real Twente data.

## Acceptance criteria

- [x] `TKT-049` formally closed with empirical v1.4.0 results, full regression suite report, corrected building tier counts (`17,061` major / `437,829` detail), and updated `GeographicCoverageAudit.ts` semantic readiness wording.
- [x] **Progressive land & water coverage (`RVMAP1` v1.5.0, backward-compatible with `v1.2.0`/`v1.3.0`/`v1.4.0`):**
  - Broad land-use backgrounds, specific ground-cover surfaces, paved civic/parking areas, water bodies, and surface linear waterways classified by a single authoritative `classifyPhysicalLandOrWater` function shared by builder and audit.
  - Zero arbitrary area-based permanent omission of eligible physical land/water polygons (`>= 1.0 m²`) or surface waterways (`> 0.5 m`), with explicit auditable counters for deliberate exclusions (non-physical lifecycle, buried culverts, non-surface multi-storey/underground parking, individual micro parking stalls, administrative/non-surface tags, degenerate geometry).
  - Buried culverts (`tunnel=culvert`, `tunnel=yes`, `covered=yes`, `location=underground` waterways via `InfrastructurePlacementClassifier.ts`) excluded from exposed surface water.
  - `intermittent=yes` / `seasonal=*` water features preserved and styled distinctly.
  - Progressive visibility aligned to existing zoom tiers (`overview` always visible, `regional <= 28 m/px`, `district <= 14 m/px`, `local <= 6 m/px`), zero cross-tier duplication, building & transport visibility thresholds preserved unchanged.
- [x] **Deterministic drawing order & coherent dark cartographic palette:**
  - Broad functional land-use backgrounds < specific ground-cover surfaces < paved/parking areas < water bodies & surface waterways < transport infrastructure (grade-separated bridges above water/roads) < building footprints < map labels/overlays.
- [x] **Multipolygon, hole/island & large-relation correctness:**
  - OSM node-ID ring stitching, disconnected outers, proper inner-hole owner matching, outer-way deduplication (including outer-only-tagged multipolygons), topology-safe validation & progressive simplification fallback, preservation of meaningful islands/holes (`>= 4.0 m²`), raised `50,000`-member relation ceiling with explicit `largeRelationsMemberLimitOmitted`, and non-suppression of independently meaningful multi-tag features (fenced parks/playgrounds/pitches/parking, buildings, highways).
- [x] **Extent-aware chunking & combined residency lifecycle:**
  - Reuse `4,096 m` extent-aware spatial chunking (`layer_chunks` + 8-tuple `availableChunks`) for neighbourhood/close-neighbourhood land & water layers; keep very large regional/overview polygons in monolithic overview/regional layers to prevent chunk-extent inflation.
  - Combined cross-layer residency budgets in `RegionalLayerLifecycleController` (`42` chunks / `110,000` features / `96 MiB`) protecting all active viewport chunks across buildings, transport, land, and water with zoom-out release and stale-request cancellation.
- [x] **Source-to-output land & water completeness audit (`GeographicCoverageAudit.ts`, Section `6d`):**
  - Verifies `0` unexplained missing/extra land/water features, `0` duplicate land/water IDs, `0` chunk extent violations, explicit omission accounting, simplification fallback / topology rejection counts, and representative WGS84 inspection samples while preserving clean building (`6b`) and transport (`6c`) reconciliation.
- [x] **Automated verification:** Deterministic regression tests covering all 14 TKT-050 scenarios plus legacy `v1.2.0`/`v1.3.0`/`v1.4.0` compatibility, full 65-file regression suite (`0` new regressions), `npm run docs:api`, `npm run lint`, and `npm run build`.
- [ ] **Open owner acceptance gates:** Owner builds `data/osm/regional-vector-map/twente-full-v15-tkt050.rvmap.sqlite` via direct `npx tsx`, runs completeness audit (`tkt050-twente-v15-audit.json` / `.md`), and visually verifies representative Twente urban parks, agricultural areas, forests, water bodies, canals/streams/ditches/culverts, and smooth navigation on hardware.

## Related files and documentation

- [`src/world/regionalMap/RegionalVectorMapContract.ts`](../src/world/regionalMap/RegionalVectorMapContract.ts)
- [`src/server/regionalMap/RegionalVectorMapBuilder.ts`](../src/server/regionalMap/RegionalVectorMapBuilder.ts)
- [`src/server/regionalMap/RegionalVectorMapSqliteStore.ts`](../src/server/regionalMap/RegionalVectorMapSqliteStore.ts)
- [`src/world/regionalMap/RegionalLayerLifecycle.ts`](../src/world/regionalMap/RegionalLayerLifecycle.ts)
- [`src/world/regionalMap/RegionalMapProjectionOl.ts`](../src/world/regionalMap/RegionalMapProjectionOl.ts)
- [`src/world/regionalMap/RegionalMapStyles.ts`](../src/world/regionalMap/RegionalMapStyles.ts)
- [`src/components/regionalMap/RegionalVectorMapView.tsx`](../src/components/regionalMap/RegionalVectorMapView.tsx)
- [`src/server/osm/GeographicCoverageAudit.ts`](../src/server/osm/GeographicCoverageAudit.ts)
- [`docs/reports/tkt050-regional-land-and-water-coverage.md`](../docs/reports/tkt050-regional-land-and-water-coverage.md)
- [`docs/STATUS.md`](../docs/STATUS.md)

## Verification

- **Verified in Linux x64 sandbox (`2026-12-14`):**
  - Targeted 5-file regression & Playwright E2E suite (`RegionalVectorMap.test.ts`, `GeographicCoverageAudit.test.ts`, `DualMapNavigationAndLifecycle.test.ts`, `OverijsselOfflineStore.test.ts`, `WorkspaceUiAndSearch.test.ts`): **`66` passed, `0` failed, `1` skipped**.
  - Full 65-file `src/world/*.test.ts` regression suite (3 serial-concurrency batches): **`585` passed, `9` pre-existing unrelated Local 3D geometry failures, `3` skipped (`597` total)** — **`0` new regressions**.
  - `npm run docs:api`: **`0` errors**, `5` pre-existing unrelated TypeDoc warnings.
  - `npm run lint`: **`0` errors**.
  - `npm run build`: succeeded.
- **Unverified in sandbox / open owner acceptance gates:**
  - Real-dataset Twente v1.5.0 pack build (`twente-full-v15-tkt050.rvmap.sqlite`), empirical `tkt050-twente-v15-audit.json` / `.md` run, and interactive hardware visual QA. Ticket remains **`in_progress`**.
