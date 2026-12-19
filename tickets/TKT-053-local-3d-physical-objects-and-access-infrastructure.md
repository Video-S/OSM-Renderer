---
id: TKT-053
title: Local 3D physical objects and access infrastructure
type: feature
status: closed
priority: high
created: 2026-12-16
updated: 2026-12-19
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
- [x] Owner bakes matched 9-shard Overijssel candidate (`144` tiles) against `overijssel-261114-8ae28196.sqlite`, verifies structural integrity (`verify-regional-mosaic.ts`), runs `audit-geographic-coverage.ts`, and runs `compare-local-building-cost.ts` against `data/osm/tkt052-candidate/mosaic.json`.
- [x] Owner performs visual QA (including Enschede Centraal station building `way/371743831` and additional recovered incomplete-part buildings in Hengelo/Enschede) on the canonical candidate and accepts visual quality and perceived performance (with Enschede Centraal's remaining missing walls and partial roof geometry documented as an accepted known limitation).

## Missing Building Investigation & Remediation (2026-12-18)

Following owner reports that Enschede Centraal (`way/371743831`) disappeared while interior paths/doors remained visible—and the revert (`8a6d4fd`) of earlier partial attempts (`9502d8d`, `5c3e780`)—a full 13-stage pipeline audit identified and remediated three root causes while preserving `OSMTILE1` v1 / `BAKE_SCHEMA_VERSION = '1.1.0'`:

- **Generalized incomplete-building remainder reconstruction with vertical-overlap guard (`src/world/BuildingVolumes.ts`):** Replaced the narrow 10-condition remainder gate in `resolveBuildings()` so all incomplete non-roof-only building hosts (`uncoveredArea > 0.05 m²`) recover their uncovered footprint after subtracting only **vertically overlapping** member and external `building:part` footprints (`effectiveVerticalInterval` / `verticallyOverlaps`, matching `GeometryBuilder`'s roof-slab base). Strictly vertically disjoint elevated parts or canopies (e.g., rooftop penthouses/towers or canopies starting at or above `host.height`, or external skybridges above lower buildings) are never subtracted from geometry underneath, while accepted TKT-051 vertically overlapping open undersides (such as Hotel `way/273468923` + `way/800345715`) remain preserved.
- **Elevated/disjoint building-part audit diagnostics (`src/server/osm/LocalBuildingAudit.ts`, `src/server/osm/GeographicCoverageAudit.ts`, `scripts/inspect-missing-buildings.ts`):** Tracks `elevatedGroupSummary` and `elevatedGroups` across all building-part groups (including complete groups covered solely by elevated/roof-only parts, disjoint elevated members, overlapping elevated members, and skipped vertically-disjoint external parts).
- **Content-hashed tile URLs & warm-cache invalidation (`src/world/tiling/TileStreamManager.ts`):** Appends `?v=<contentHash.slice(0, 16)>` to tile fetch URLs and `warmPayloadCache` keys in both `startTileFetch` and `startTileFetchAndDecode`, preventing stale reuse under the server's `Cache-Control: public, max-age=31536000, immutable` header when rebaked tiles share `snapshotId`/`bakeSchemaVersion`.
- **Node `Buffer` slab-safe binary decode (`src/world/tiling/TileBinaryCodec.ts`, `src/world/tiling/CompactTileTransport.ts`):** Normalizes `ByteReader` and `CompactByteReader` inputs to plain `Uint8Array` views so `.slice().buffer` never aliases Node's shared `Buffer` pool slab.
- **Reusable read-only diagnostic CLI (`scripts/inspect-missing-buildings.ts`):** Audits Stages 1–7 from OSM SQLite (including `elevatedGroupSummary`/`elevatedGroups`) and Stages 9–13 from any baked mosaic (compact & legacy decode, `geo.groups`, normals, theme colors, UTM/WGS84 bounds, frustum intersection, and raycast picking).

## Verification

### Sandbox Verification (2026-12-16, 2026-12-18 & 2026-12-19, Linux x64, canonical `data/osm/` absent)

- **2026-12-16 (Physical Objects & Access Infrastructure):**
  - `node --import tsx --test --test-concurrency=1 --test-force-exit src/world/LocalPhysicalObjects.test.ts`: **10/10 pass, 0 fail**.
  - `node --import tsx --test --test-concurrency=1 --test-force-exit src/world/LocalPhysicalObjects.test.ts src/world/LocalLandAndWater.test.ts src/world/GeographicCoverageAudit.test.ts`: **20/20 pass, 0 fail**.
  - Core domain & tiling regression batches: **100% pass** (0 new failures; 1 skipped canonical SQLite test).
  - Pre-existing unrelated historical failures unchanged (`ElevationAndZIndex.test.ts` `18/19`, `PlanarAndRoadSpatialIndex.test.ts` `4/5`).
  - `npm run docs:api`: **PASS** (`0` errors, `14` warnings).
- **2026-12-18 & 2026-12-19 (Missing Building Remediation & Vertically-Disjoint Elevated/Canopy Guard):**
  - Targeted 12-suite building, audit & tiling batch (`BuildingVolumes`, `BuildingReview`, `BuildingBatching`, `MissingBuildingRemediation` [`6/6`], `LocalPhysicalObjects`, `GeographicCoverageAudit`, `TilingM1bCodecAndRegistry`, `TilingM1bBakeAndVerify`, `TilingRegionalMosaic`, `TilingM2aStreaming`, `NonBlockingTilePreparation`, `RegionalMosaicIdentityAndZoomPolicy`): **72 passed, 0 failed, 1 skipped** (canonical 8×8 Hengelo SQLite test skipped when offline SQLite is absent).
  - Real Hengelo scaling extracts (`hengelo-s1`–`hengelo-s5`) verified before/after (`hengelo-s5-4km`: `3/3` incomplete groups recovered, `+216` triangles / `+0.025%`).
  - `npm run lint` (`tsc --noEmit`) & `npm run build` (`vite build`): verified clean.

### Canonical Nine-Shard Owner Validation & Closure (2026-12-19, Accepted)

The owner validated the matched 9-shard Overijssel candidate (`overijssel-261114-8ae28196`, `144/144` tiles) against the accepted `TKT-052` baseline and accepted closure on `2026-12-19`:

| Metric | Result |
|---|---:|
| Tiles audited | `144/144` |
| Incomplete groups retaining geometry | `38/40` |
| Total retained remainder footprint | `68,764 m²` |
| Building volumes | `141,765 → 141,867` |
| Building triangle increase | `+0.15%` |
| Total decoded triangle increase | `+1.72%` |
| Compressed storage increase | `+7.11%` |
| Unexplained physical object losses | `0` |

**Owner visual QA & documented known limitation:**
- Enschede Centraal (`way/371743831`) has **substantially improved**, but still exhibits **missing walls and partial roof geometry** under procedural OSM reconstruction.
- The owner accepts this limitation for `TKT-053` closure; further station-specific procedural reconstruction is explicitly not a prerequisite for closure (and complex building-group replacement is evaluated separately under `TKT-055` 3DBAG integration).
- Qualifications preserved: canonical validation covers the matched 9-shard verification region (`144` tiles), performance acceptance is qualitative rather than a new formal hardware benchmark, and full-Twente asset preparation (`TKT-034`) plus broader cross-shard continuity (`TKT-032`) remain separate milestones.

## Related References

- Missing building investigation report & owner verification commands: [`docs/reports/tkt053-missing-building-investigation.md`](../docs/reports/tkt053-missing-building-investigation.md)
- Physical objects implementation report: [`docs/reports/tkt053-local-3d-physical-objects-and-access-infrastructure.md`](../docs/reports/tkt053-local-3d-physical-objects-and-access-infrastructure.md)
- Guiding product principle: [`docs/plans/colony-sim-design-discussion.md`](../docs/plans/colony-sim-design-discussion.md) (Section 18)
- Prior Local 3D reports: [`docs/reports/tkt051-local-3d-building-correctness-and-coverage.md`](../docs/reports/tkt051-local-3d-building-correctness-and-coverage.md), [`docs/reports/tkt052-local-3d-land-and-water-coverage.md`](../docs/reports/tkt052-local-3d-land-and-water-coverage.md)
- Geographic coverage audit baseline: [`docs/reports/tkt047-geographic-coverage-audit.md`](../docs/reports/tkt047-geographic-coverage-audit.md)
