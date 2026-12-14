---
id: TKT-048
title: "Regional Building Correctness"
type: bugfix
status: closed
priority: high
created: 2026-12-14
updated: 2026-12-14
---

# TKT-048 — Regional Building Correctness

## Summary

Ensure that the Regional 2D renderer (`RVMAP1` + OpenLayers Canvas2D) accurately represents physical building footprints, preserves valid outer/inner footprint topology, and reliably discovers and loads every eligible building intersecting the visible viewport regardless of `4,096 m` chunk ownership. Remediate findings `F-01` through `F-04` from [`TKT-047`](./TKT-047-geographic-coverage-and-correctness-audit.md), add reproducible source-to-output building identity completeness verification, and preserve accepted `TKT-043`/`TKT-044` performance, memory residency, and zoom visibility (`F-05`) characteristics.

## Context

`TKT-047` was closed following owner execution and review of the full-Overijssel and Twente geographic coverage audit (`2026-12-14T18:58:09Z`). The audit established:

- `841,857` estimated logical physical buildings in canonical Overijssel (`overijssel-261114-8ae28196`).
- `1` duplicate-tagged building multipolygon outer (`way/272583002`, Enschede) and `0` outer-only building multipolygons (`F-01`).
- `0` highway+building overlap ways and `1` barrier+architectural overlap way (`way/1491168737`, Enschede) (`F-02`).
- `5,029` Overijssel building ways straddling `4,096 m` chunk boundaries and `1,954` boundary-straddling `buildings_detail` footprints in `twente-full-v12.rvmap.sqlite` (`17,062` major + `437,830` detail buildings across `111` chunks) (`F-03`).
- Simplification & hole-topology risks across `252` holed Twente buildings (`364` holes) (`F-04`).

Visual verification of Regional 2D building defects was transferred from `TKT-047` to `TKT-048`.

## Scope boundaries (explicit exclusions)

This ticket **must not**:

- Implement `building:part` or `type=building` relation rendering (`F-06`).
- Modify Local 3D building lifecycle filtering (`F-07`) or any Local 3D geometry/rebaking.
- Add new OSM feature renderers, semantic world models, navigation/routing, or gameplay.
- Change Regional 2D zoom visibility thresholds (`buildings_major <= 14 m/px`, `buildings_detail <= 6 m/px`, `F-05`).
- Run a full-Overijssel bake or overwrite the accepted baseline pack `data/osm/regional-vector-map/twente-full-v12.rvmap.sqlite`.
- Close `TKT-048` prior to owner build, completeness audit, and visual acceptance on real Twente data.

## Acceptance criteria

- [x] `TKT-047` closed with real-dataset empirical results reconciled in [`docs/reports/tkt047-geographic-coverage-audit.md`](../docs/reports/tkt047-geographic-coverage-audit.md) (including verified PBF SHA-256 `8ae281964831675c89f45db6aaa3566168a224767d3313c7068ad255c5f221c0` and `114,506,422` bytes) and visual verification transferred explicitly to `TKT-048`.
- [x] **F-01 (Building multipolygon correctness):** Valid outer/inner rings preserved; duplicate standalone rendering of building outer ways owned by a building multipolygon prevented; outer-only-tagged building multipolygons inherit building classification; disconnected outer components preserved; inner holes matched strictly to enclosing outer rings; multi-way fragmented/reversed member rings stitched using OSM node IDs first; independently meaningful features not suppressed merely by unrelated relation membership; incomplete/invalid building relations explicitly accounted rather than silently emitting misleading solid footprints.
- [x] **F-02 (Multi-tag feature classification):** Closed physical building footprints are not swallowed by `highway=*` or `barrier=*` classification branches; multi-role elements contribute appropriately while respecting geometry type and OSM semantics; no duplicate building geometry introduced.
- [x] **F-03 (Extent-aware chunk-boundary correctness):** Every eligible building whose display geometry intersects the viewport is discoverable and loadable regardless of owning chunk (`RVMAP1` v1.3.0 per-chunk exact geometry bounds `[minE, minN, maxE, maxN]` with full `v1.2.0` read backward-compatibility); handles edges, corners, and unusually elongated buildings without arbitrary fixed halos or geometry duplication; protects all extent-required chunks from LRU eviction while preserving cancellation, stale-response rejection, bounded concurrency, and zoom-out release.
- [x] **F-04 (Footprint simplification & topology):** Net-area tolerance selection (`1.5 m` major vs `0.6 m` detail computed after subtracting holes); full-ring hole containment test; post-simplification self-intersection, outer-inner intersection, hole-escape, and hole-hole overlap validation with progressive fallback to valid less-simplified/unsimplified geometry rather than discarding valid buildings; explicit fallback/omission accounting.
- [x] **Completeness verification:** Reproducible source-to-output building identity reconciliation integrated into `GeographicCoverageAudit.ts` accounting for all eligible buildings, suppressed multipolygon outers, non-physical/invalid/degenerate/out-of-region exclusions, and verifying `0` unexplained missing or extra building identities.
- [x] **Regression tests & build gates:** Deterministic tests covering all required scenarios pass alongside `npm test` (0 new regressions), `npm run docs:api`, `npm run lint`, and `npm run build`.
- [x] **Owner acceptance (closed 2026-12-14):** Owner built `twente-full-v13-tkt048.rvmap.sqlite` (preserving `twente-full-v12.rvmap.sqlite`), executed the real Twente completeness audit (`tkt048-twente-v13-audit.json` / `.md`), completed visual QA, explicitly waived further hardware benchmark execution for `TKT-048`, and authorized closing `TKT-048` and proceeding to [`TKT-049`](./TKT-049-regional-road-and-path-coverage.md) to address observed missing smaller roads and paths.

## Related files and documentation

- [`src/world/regionalMap/RegionalVectorMapContract.ts`](../src/world/regionalMap/RegionalVectorMapContract.ts)
- [`src/server/regionalMap/RegionalVectorMapBuilder.ts`](../src/server/regionalMap/RegionalVectorMapBuilder.ts)
- [`src/server/regionalMap/RegionalVectorMapSqliteStore.ts`](../src/server/regionalMap/RegionalVectorMapSqliteStore.ts)
- [`src/server/regionalMap/RegionalVectorMapHttpHandler.ts`](../src/server/regionalMap/RegionalVectorMapHttpHandler.ts)
- [`src/world/regionalMap/RegionalLayerLifecycle.ts`](../src/world/regionalMap/RegionalLayerLifecycle.ts)
- [`src/world/regionalMap/RegionalMapProjectionOl.ts`](../src/world/regionalMap/RegionalMapProjectionOl.ts)
- [`src/server/osm/GeographicCoverageAudit.ts`](../src/server/osm/GeographicCoverageAudit.ts)
- [`src/world/RegionalVectorMap.test.ts`](../src/world/RegionalVectorMap.test.ts)
- [`src/world/GeographicCoverageAudit.test.ts`](../src/world/GeographicCoverageAudit.test.ts)
- [`docs/reports/tkt048-regional-building-correctness.md`](../docs/reports/tkt048-regional-building-correctness.md)
- [`docs/reports/tkt047-geographic-coverage-audit.md`](../docs/reports/tkt047-geographic-coverage-audit.md)
- [`docs/STATUS.md`](../docs/STATUS.md)

## Verification

- **Sandbox automated verification (2026-12-14):**
  - `npx tsx --test src/world/RegionalVectorMap.test.ts src/world/GeographicCoverageAudit.test.ts src/world/DualMapNavigationAndLifecycle.test.ts src/world/OverijsselOfflineStore.test.ts`: `53` passed, `0` failed, `1` skipped (optional local canonical PBF test).
  - `npm test`: `575` passed (`+5` over TKT-047 baseline), `9` pre-existing unrelated geometry failures, `3` skipped (`587` total).
  - `npm run docs:api`: `0` errors, `5` pre-existing warnings.
  - `npm run lint` & `npm run build`: `0` errors.
- **Owner real-dataset verification & closure (2026-12-14, `tkt048-twente-v13-audit.json` / `.md`):**
  - `454,890` expected and emitted building features in `twente-full-v13-tkt048.rvmap.sqlite` (`reconciledCleanly: true`).
  - `0` unexplained missing buildings; `0` unexplained extra buildings.
  - `0` duplicate multipolygon outer emissions.
  - `0` chunk extent violations.
  - `76` building simplification fallbacks; `0` building topology rejections.
  - Unchanged regional pack file size relative to `twente-full-v12.rvmap.sqlite`.
  - **Hardware benchmark waiver:** The owner explicitly waived further hardware benchmark execution for `TKT-048` (recorded as an explicit waiver, not measured performance parity).
  - **Visual QA observation (out of scope for TKT-048):** During visual testing, the owner observed missing smaller roads and paths; this is outside building correctness scope and is addressed by [`TKT-049`](./TKT-049-regional-road-and-path-coverage.md).
