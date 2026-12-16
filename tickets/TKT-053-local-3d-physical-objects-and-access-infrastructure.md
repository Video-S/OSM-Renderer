---
id: TKT-053
title: Local 3D physical objects and access infrastructure
type: feature
status: in_progress
priority: high
created: 2026-12-16
updated: 2026-12-16
---

# TKT-053 — Local 3D Physical Objects and Access Infrastructure

## Summary

Systematically expand and correct Local 3D coverage for physical objects and access infrastructure across six OSM domains—barriers and boundaries, physical access-control objects, building entrances and exterior doors, public transport infrastructure, traffic-control infrastructure and physical crossings, and street furniture / small physical structures—while preserving TKT-051 building volumes, TKT-052 land/water geometry, foliage instances, E2+ roads, R+ railways, `OSMTILE1` v1 binary compatibility (`BAKE_SCHEMA_VERSION = '1.1.0'`), deterministic single-tile ownership, and picking provenance.

This work follows the enduring guiding product principle recorded in `docs/plans/colony-sim-design-discussion.md` (Section 18) and `docs/STATUS.md`: every mapped, physically existing feature should have an appropriate representation in the world, proportional to available information, physical characteristics, and computational cost, while explicitly distinguishing physical objects/structures/surfaces from semantic properties and abstract entities/metadata.

## Problem Context & Validated Weaknesses

Prior to TKT-053, inspection of the Overijssel audit (`overijssel-261114-8ae28196`) and existing Local 3D pipeline confirmed nine structural weaknesses:

1. **Barrier geometry limited to open linear ways:** Closed barrier ways (e.g., garden perimeter fences, explicitly mapped polygonal hedge footprints) and multipolygon barrier footprints lacked explicit distinction between hollow closed perimeters and solid footprints.
2. **Barrier widths ignored mapped dimensions:** `LocalGeoJsonProvider` defaulted barrier widths from `FeatureCatalogue` even when `width=*` existed.
3. **Unit-unaware dimension parsing:** `parseFloat` misparsed explicit units (`cm`, `mm`, `ft`, `in`, European comma decimals).
4. **Collapsed barrier geometry:** Distinct barrier types (`kerb`, `ditch`, `guard_rail`, `handrail`, `chain`, `jersey_barrier`, `fence`, `wall`, `hedge`, `bollard` rows, linear gates) collapsed into generic solid wall/fence boxes.
5. **No contextual placement for point objects:** Point landmarks lacked shared-node / spatial association to host roads, railways, barriers, and buildings, so gates could not open barrier walls, bridge bollards sat at ground level, and signs/signals lacked roadside/trackside orientation.
6. **Multi-tag loss:** Single-category classification discarded independent physical barriers co-tagged on landuse/park polygons (e.g., `leisure=dog_park + barrier=fence`, `natural=shrubbery + barrier=hedge`).
7. **Unverified `renderedSourceIds`:** Several code paths registered source IDs as rendered even when underground/concealed or zero-geometry conditions prevented visible mesh emission.
8. **Point highway/railway infrastructure explicitly rejected:** `highway=bus_stop`, `highway=traffic_signals`, `highway=crossing`, `railway=signal`, `railway=level_crossing`, and `railway=buffer_stop` points were rejected as `unsupported`.
9. **`transit_stop` excluded from geometry:** Point transit stops were classified without emitting physical stop signs/poles or deduplicated shelters.

## Implemented Scope (Sandbox Verified)

- **Shared semantic module (`src/world/LocalPhysicalObjectSemantics.ts`):** Unit-aware `parseOsmLengthMeters` / `resolveOsmDimensionMeters`, differentiated `classifyBarrierSemantics` (`open_linear`, `closed_perimeter`, `polygonal_footprint`, `linear_bollard_row`, `linear_gate`, profile kinds, 10 bounded barrier material buckets, lifecycle/non-physical exclusion), `extractSecondaryBarrierSemantics` for multi-tagged surfaces, and `classifyPhysicalPointObject` across all six domains with explicit `physical_mesh` vs. `metadata_only` vs. `excluded_non_physical` classification.
- **Provenance & shared-node enrichment (`src/types/MapFeature.ts`, `src/world/infrastructure/topology/OsmNodeIdEnricher.ts`, `src/world/LocalGeoJsonProvider.ts`):** Preserves verified outer-ring OSM node IDs (`outerRingOsmNodeIds`) on buildings, `rawOsmNodeIds` on roads/railways/barriers, and `rawOsmNodeId` on point landmarks; strips internal `_ringNodeIds` from cleaned OSM tags; preserves `heightSource`/`widthSource` provenance.
- **Contextual placement & conflict resolution (`src/world/PhysicalObjectContextResolver.ts`):** Uses exact shared OSM node IDs first with bounded spatial-grid fallback to (a) carve clean physical barrier wall openings at shared gate/access nodes so gates never intersect solid walls, (b) elevate objects on host bridge decks, (c) attach building entrances/doors flush to verified outer-ring wall edges with vertical `min_height`/`level` support without altering TKT-051 building volumes, (d) orient roadside/trackside signs and signals (including left/right/overhead railway signals), (e) deduplicate overlapping PTv1+PTv2 bus stops and suppress duplicate stop-attached shelters when mapped shelter buildings/roofs/`amenity=shelter` already exist, and (f) suppress underground/concealed indoor non-entrance objects.
- **Differentiated procedural geometry & bounded materials (`src/world/PhysicalObjectGeometry.ts`, `src/styles/mapThemes.ts`, `src/world/tiling/ThemeMaterialRegistry.ts`, `src/world/GeometryBuilder.ts`, `src/world/tiling/TiledStudyPipeline.ts`):**
  - Differentiated barrier meshes (`solid_wall`, `retaining_wall`, `post_and_rail`, `hedge`, `guardrail`, `chain`, `kerb`, `ditch`, `jersey_barrier`, `linear_bollard_row`, `linear_gate`, and `polygonal_footprint` extrusions with holes) across 10 bounded `barrier:*` slots in all 7 themes.
  - Physical point object meshes across 8 bounded `furniture:*` slots (`metal`, `wood`, `stone`, `lamp`, `signal`, `transit`, `entrance`, `marking` with `polygonOffset`), preserving `OSMTILE1` v1 / `BAKE_SCHEMA_VERSION = '1.1.0'`.
  - Precomputes study-wide `physicalObjectPlan` before per-tile slicing in `TiledStudyPipeline.ts`, keeping deterministic half-open single-tile ownership (`pointInHalfOpenBox`) and tile-clipped polygonal/cutout barriers.
  - Truthfully tracks `renderedSourceIds` only when visible geometry or instances are actually emitted (resolving Weakness 7).
- **Extended audit & cost comparison (`src/server/osm/OverijsselOsmStore.ts`, `src/server/osm/LocalPhysicalObjectsAudit.ts`, `src/server/osm/GeographicCoverageAudit.ts`, `scripts/compare-local-building-cost.ts`):**
  - Adds pre-GeoJSON raw-element auditing hook (`auditRawElement`) in `OverijsselOsmStore.ts` to reconcile SQLite raw inputs -> post-GeoJSON -> decoded `OSMTILE1` tiles.
  - Tracks geometry-backed fragments vs. metadata-only `featureInfos`, cross-tile point-node duplicate checks, per-domain/per-subtype rendered unique IDs, exclusions, metadata-only records, deduplicated objects, and unexplained losses.
  - Extends `scripts/compare-local-building-cost.ts` with `barriers`, `physicalPointObjects`, `structuralLandmarks`, `physicalObjectsAndBarriers`, `nonPhysicalObjects`, and per-tile deltas while keeping all TKT-051 and TKT-052 fields backward compatible.

## Non-Goals (Explicitly Out of Scope)

- Full-Twente or province-wide Overijssel rebake (`TKT-034` / `TKT-032`).
- Interactive gate opening states, collision physics, pathfinding/navigation agents, or gameplay simulation.
- Speculative architectural façades, interiors, or structural doorway wall cutouts in TKT-051 building meshes.
- Comprehensive power, telecom, or underground utility networks.
- Reopening TKT-051 or TKT-052 or modifying accepted E2+ road / R+ railway geometry.

## Acceptance Criteria

- [x] `TKT-052` formally closed and enduring guiding product principle documented in project design docs and `docs/STATUS.md`.
- [x] All 9 research weaknesses validated against the codebase and addressed in implementation.
- [x] Differentiated open-linear, closed-perimeter (hollow), polygonal-footprint (with holes), and multi-tagged secondary barriers implemented with unit-aware width/height parsing and documented defaults.
- [x] Physical access-control point objects implemented with shared-node/spatial host association, barrier opening cutouts at gate nodes, and bridge-deck elevation.
- [x] Building entrances and exterior doors distinguished, associated to building outer walls with vertical placement awareness, and rendered without altering TKT-051 building volume geometry.
- [x] Public transport infrastructure (`highway=bus_stop`, `public_transport=platform` point/line/polygon, `railway=tram_stop`, `railway=subway_entrance`) represented with PTv1+PTv2 & shelter deduplication and non-obstacle exclusion of `stop_position` / station label nodes.
- [x] Traffic-control infrastructure and crossings represented without inventing zebra markings on unmarked crossings and keeping `give_way`/`stop` semantic unless `traffic_sign=*` exists.
- [x] Street furniture and small physical structures represented with bounded materials and `OSMTILE1` v1 compatibility.
- [x] `renderedSourceIds` populated only when visible geometry/instances are emitted.
- [x] `LocalPhysicalObjectsAudit` (including pre-GeoJSON reconciliation), `GeographicCoverageAudit`, and `compare-local-building-cost.ts` extended.
- [x] Automated unit/integration tests (`src/world/LocalPhysicalObjects.test.ts`), regression suites, `npm run lint`, `npm run build`, and `npm run docs:api` pass in sandbox with zero new regressions.
- [ ] Owner bakes matched 9-shard Overijssel candidate (`data/osm/tkt053-candidate`, 144 tiles) against `overijssel-261114-8ae28196.sqlite`, verifies structural integrity (`verify-regional-mosaic.ts`), runs `audit-geographic-coverage.ts`, and runs `compare-local-building-cost.ts` against `data/osm/tkt052-candidate/mosaic.json`.
- [ ] Owner performs visual QA (including representative locations such as Enschede Centraal and Hengelo Centrum/Station) and accepts visual quality and perceived performance.

## Verification

### Sandbox Verification (2026-12-16, Linux x64, Node `v22.24.0`, canonical `data/osm/` absent)

- `node --import tsx --test --test-concurrency=1 --test-force-exit src/world/LocalPhysicalObjects.test.ts`: **10/10 pass, 0 fail** (synthetic invariants + 2-tile boundary `OSMTILE1` round-trip + `LocalPhysicalObjectsAudit` + real Hengelo S3 1 km OSM dataset with 0 non-finite vertices).
- `node --import tsx --test --test-concurrency=1 --test-force-exit src/world/LocalPhysicalObjects.test.ts src/world/LocalLandAndWater.test.ts src/world/GeographicCoverageAudit.test.ts`: **20/20 pass, 0 fail**.
- Core domain & tiling regression batches (`BuildingVolumes`, `BuildingReview`, `FeatureCoverage`, `GeometryBuilder`, `mapThemes`, `SurfaceVisibilityPolicy`, `TunnelClassificationAndRendering`, `TilingM1bCodecAndRegistry`, `TilingSeamContinuity`, `OverijsselOfflineStore`, `TilingM1bBakeAndVerify`, `TilingRegionalMosaic`): **100% pass** (0 new failures; 1 skipped canonical SQLite test when local `data/osm/` is absent).
- `ElevationAndZIndex.test.ts`: **18/19 pass** (1 pre-existing unrelated historical failure: `TKT-001 Regression: Railway_Rails 14 !== 6`).
- `PlanarAndRoadSpatialIndex.test.ts`: **4/5 pass** (Phase 2 planar S1–S3 invariants pass 100%; 1 pre-existing unrelated historical failure in Phase 3 `S3 overlappingBlockerCount`, unchanged from TKT-051/TKT-052).
- `npm run docs:api`: **PASS** (`0` errors, `14` warnings).
- `npm run lint` (`tsc --noEmit`) & `npm run build` (`vite build`): verified clean (see implementation report).

### Pending Owner Verification Gates

- Matched 9-shard Overijssel canonical bake (`data/osm/tkt053-candidate`), mosaic verification, full extended coverage audit (including pre-GeoJSON reconciliation), and matched cost comparison vs. `data/osm/tkt052-candidate/mosaic.json`.
- Owner visual inspection (including Enschede Centraal bus station, Hengelo Centrum/Station, barriers, gates, entrances, crossings, railway signals, and street furniture) and qualitative performance acceptance.

## Related References

- Implementation report & owner verification commands: [`docs/reports/tkt053-local-3d-physical-objects-and-access-infrastructure.md`](../docs/reports/tkt053-local-3d-physical-objects-and-access-infrastructure.md)
- Guiding product principle: [`docs/plans/colony-sim-design-discussion.md`](../docs/plans/colony-sim-design-discussion.md) (Section 18)
- Prior Local 3D reports: [`docs/reports/tkt051-local-3d-building-correctness-and-coverage.md`](../docs/reports/tkt051-local-3d-building-correctness-and-coverage.md), [`docs/reports/tkt052-local-3d-land-and-water-coverage.md`](../docs/reports/tkt052-local-3d-land-and-water-coverage.md)
- Geographic coverage audit baseline: [`docs/reports/tkt047-geographic-coverage-audit.md`](../docs/reports/tkt047-geographic-coverage-audit.md)

### Owner QA follow-up (2026-12-16)

- [x] Initial canonical 144-tile audit and matched comparison supplied; owner accepted overall visual quality and perceived performance, with a specific missing Enschede Centraal exterior defect.
- [x] Read-only mesh comparison established matching building mesh data across TKT-052/TKT-053 in the two inspected tiles; the prior parent suppression rule left 1,744.68 m² uncovered at `way/371743831`.
- [x] Owner-authorized generalized incomplete-outline fallback and regression test changes implemented; see the report and ADR-0021 qualification.
- [ ] Execute updated targeted tests, full regression suite, lint/build/docs:api; no execution claimed for the follow-up.
- [ ] Fresh bounded bake and owner visual verification, then matched candidate rebake/audit/cost comparison. Preserve initial candidate; expected building changes must be explained by inferred remainder policy. Outstanding physical-object accounting issues remain open.

TKT-053 stays `in_progress`.
