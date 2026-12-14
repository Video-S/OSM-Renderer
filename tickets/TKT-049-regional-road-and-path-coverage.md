---
id: TKT-049
title: "Regional Road and Path Coverage"
type: feature
status: closed
priority: high
created: 2026-12-14
updated: 2026-12-14
---

# TKT-049 — Regional Road and Path Coverage

## Summary

Extend the Regional 2D renderer (`RVMAP1` v1.4.0 + OpenLayers Canvas2D) to represent the complete eligible physical road and path network across progressive zoom tiers—so zoom level controls whether eligible roads and paths are displayed rather than whether they exist in the baked pack. Eliminate permanent omissions caused by `OMITTED_MINOR_HIGHWAYS` (`104,769` elements in Twente) and minimum-length/isolation pruning (`121` elements in Twente), reuse `InfrastructurePlacementClassifier.ts` for grade separation (bridges, tunnels, covered passages), reuse TKT-048 extent-aware `4,096 m` spatial chunking with combined chunk residency accounting, add reproducible source-to-output transport completeness verification, and reconcile stale `F-01`–`F-04` wording in generated audit reports.

## Context

`TKT-048` is closed (`2026-12-14`) following owner acceptance of the real Twente `v1.3.0` building completeness audit (`454,890` expected and emitted buildings, `0` unexplained missing/extra, `0` duplicate multipolygon outers, `0` chunk extent violations, `76` simplification fallbacks, `0` topology rejections, unchanged pack file size, explicit owner hardware benchmark waiver). During visual QA, the owner observed missing smaller roads and paths—consistent with the `104,769` omitted minor highways and `121` omitted isolated short transport features recorded in `tkt048-twente-v13-audit.json`.

## Scope boundaries (explicit exclusions)

This ticket **must not**:

- Modify Local 3D geometry, `OSMTILE1` baking, `building:part` (`F-06`), or Local 3D lifecycle filtering (`F-07`).
- Change Regional 2D building zoom visibility thresholds (`buildings_major <= 14 m/px`, `buildings_detail <= 6 m/px`).
- Implement navigation graphs, routing, turn restrictions, modal access rules, dynamic obstacles, semantic world models, or gameplay.
- Perform a general visual redesign of the Regional 2D renderer or speculative streaming optimization.
- Run a full-Overijssel bake or overwrite `twente-full-v12.rvmap.sqlite` or `twente-full-v13-tkt048.rvmap.sqlite`.
- Close `TKT-049` prior to owner build, completeness audit, and visual acceptance on real Twente data.

## Acceptance criteria

- [x] `TKT-048` closed with empirical results and explicit hardware benchmark waiver; stale `F-01`–`F-04` wording reconciled in `GeographicCoverageAudit.ts`.
- [x] **Progressive 4-tier transport presentation (`RVMAP1` v1.4.0, backward-compatible with v1.2.0 & v1.3.0):**
  - `transport_primary` (overview, monolithic, always visible): motorways, trunks, primary, secondary, mainline rail, rivers/canals (refined close-zoom simplification tolerance without duplicate tier rendering).
  - `transport_secondary` (municipality, monolithic, `<= 28 m/px`): tertiary, unclassified, busways, rail sidings, named streams.
  - `transport_local` (neighbourhood, extent-aware `4,096 m` chunked, `<= 14 m/px`): residential streets, living streets, general service roads & alleys, `highway=road`, pedestrian streets and pedestrian plazas (`Polygon`/`MultiPolygon`).
  - `transport_paths` (close neighbourhood, extent-aware `4,096 m` chunked, `<= 6 m/px`): driveways, parking aisles, agricultural/forest tracks, cycleways, footways/sidewalks, paths, bridleways, steps, and minor physical paths.
  - Existing building thresholds (`buildings_major <= 14 m/px`, `buildings_detail <= 6 m/px`) preserved unchanged.
- [x] **Complete physical highway classification & geometry correctness:**
  - Single shared `classifyPhysicalHighway` source of truth used by both builder and completeness audit.
  - Explicit documented exclusions for non-physical lifecycle tags (`proposed`, `abandoned`, `disused`, `demolished`, `razed`, `removed`, `destroyed`, `no`), `construction`, indoor corridors (`highway=corridor` / `indoor=yes`), non-linear point-only highway tags, and degenerate `< 2`-node / zero-length ways.
  - Zero permanent omission of valid physical highways based solely on length or isolation.
  - Shared OSM junction node coordinates pinned across all transport tiers during simplification, with loop-safe progressive simplification fallback (`highwaySimplificationFallbacks`).
  - Closed linear highway loops (roundabouts, turning loops) emitted as `LineString`; pedestrian areas (`area=yes` closed ways and `type=multipolygon` pedestrian relations) emitted as `Polygon`/`MultiPolygon`.
- [x] **Grade separation (`InfrastructurePlacementClassifier.ts` reuse):**
  - Compact `placement` (`elevated`, `underground_tunnel`, `covered_passage`, `open_cutting`) and non-zero `layer` preserved on transport features and styled cleanly (bridge casing + elevated z-order, dashed/muted tunnels below, covered passages distinct).
- [x] **Extent-aware chunking & combined residency lifecycle:**
  - Reuses `RVMAP1` extent-aware `4,096 m` spatial chunking and `RegionalLayerLifecycleController` with combined multi-layer chunk residency accounting across `buildings_detail`, `transport_local`, and `transport_paths`, protecting active viewport chunks while preserving cancellation, stale rejection, and zoom-out release.
- [x] **Transport completeness verification (`GeographicCoverageAudit.ts`):**
  - Source-to-output transport identity reconciliation (`auditRegionalTransportCompleteness`, Section `6c`) verifying `0` unexplained missing/extra transport features, `0` duplicate representations, and `0` chunk extent violations while preserving TKT-048 `0` unexplained building omissions.
- [x] **Regression tests & build gates:** Deterministic tests covering all 14 TKT-049 scenarios plus `v1.2.0`/`v1.3.0` backward compatibility pass alongside `npm run docs:api`, `npm run lint`, and `npm run build`.
- [x] **Owner acceptance (`2026-12-14`):** Owner built `data/osm/regional-vector-map/twente-full-v14-tkt049.rvmap.sqlite` (`24,403,968` bytes / `23.27 MiB`), verified clean building and transport reconciliation in `tkt049-twente-v14-audit.json` / `.md` (`589,916` total geographic features, `127,466` eligible highways, `454,890` buildings = `17,061` major + `437,829` detail, `0` unexplained missing/extra features, `0` duplicate transport IDs, `0` chunk extent violations, `0` minor-highway and isolated-short-transport policy omissions), and accepted visual quality and perceived performance. No additional hardware benchmark cycle was required (not claimed as measured hardware performance parity).

## Related files and documentation

- [`src/world/regionalMap/RegionalVectorMapContract.ts`](../src/world/regionalMap/RegionalVectorMapContract.ts)
- [`src/server/regionalMap/RegionalVectorMapBuilder.ts`](../src/server/regionalMap/RegionalVectorMapBuilder.ts)
- [`src/server/regionalMap/RegionalVectorMapSqliteStore.ts`](../src/server/regionalMap/RegionalVectorMapSqliteStore.ts)
- [`src/server/regionalMap/RegionalVectorMapHttpHandler.ts`](../src/server/regionalMap/RegionalVectorMapHttpHandler.ts)
- [`src/world/regionalMap/RegionalLayerLifecycle.ts`](../src/world/regionalMap/RegionalLayerLifecycle.ts)
- [`src/world/regionalMap/RegionalMapProjectionOl.ts`](../src/world/regionalMap/RegionalMapProjectionOl.ts)
- [`src/world/regionalMap/RegionalMapStyles.ts`](../src/world/regionalMap/RegionalMapStyles.ts)
- [`src/components/regionalMap/RegionalVectorMapView.tsx`](../src/components/regionalMap/RegionalVectorMapView.tsx)
- [`src/server/osm/GeographicCoverageAudit.ts`](../src/server/osm/GeographicCoverageAudit.ts)
- [`docs/reports/tkt049-regional-road-and-path-coverage.md`](../docs/reports/tkt049-regional-road-and-path-coverage.md)
- [`docs/STATUS.md`](../docs/STATUS.md)

## Verification

- **Sandbox (`2026-12-14`):**
  - Targeted 5-suite batch (`RegionalVectorMap.test.ts`, `GeographicCoverageAudit.test.ts`, `DualMapNavigationAndLifecycle.test.ts`, `OverijsselOfflineStore.test.ts`, `WorkspaceUiAndSearch.test.ts`): **61 passed, 0 failed, 1 skipped** (canonical local Overijssel SQLite/PBF absent in sandbox).
  - Full regression suite across all 65 `src/world/*.test.ts` files (`--test-concurrency=1`): **580 passed, 9 failed, 3 skipped** (`592` total) — **0 new regressions**; all `9` failures are the same pre-existing unrelated Local 3D geometry/road-network test failures documented in `TKT-042`–`TKT-044` (and `3` skips are canonical local-disk dataset guards).
  - `npm run docs:api` — **0 errors**, 5 pre-existing warnings.
  - `npm run lint` — **0 errors** (`tsc --noEmit`).
  - `npm run build` — **passed** (`vite build`).
- **Owner empirical verification (`2026-12-14`, accepted):**
  - Built `data/osm/regional-vector-map/twente-full-v14-tkt049.rvmap.sqlite` (`24,403,968` bytes / `23.27 MiB`) and audited via `tkt049-twente-v14-audit.json` / `.md`: `589,916` total geographic features, `127,466` eligible highway features, `454,890` building features (`17,061` major + `437,829` detail), `0` unexplained missing/extra building and highway features, `0` duplicate transport IDs, `0` chunk extent violations, `0` minor-highway and isolated-short-transport policy omissions.
  - Visual quality and perceived performance explicitly accepted by owner. No additional hardware benchmark cycle was required (recorded as no benchmark required, not measured hardware performance parity).
