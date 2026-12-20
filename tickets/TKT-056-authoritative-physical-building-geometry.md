---
id: TKT-056
title: Authoritative physical building geometry resolution
type: architecture
status: in_progress
priority: high
created: 2026-12-19
updated: 2026-12-20
---

# TKT-056 — Authoritative Physical Building Geometry Resolution

## Summary

Refactor the optional offline 3DBAG pipeline so that where an unambiguous, valid 3DBAG reconstruction exists, **3DBAG determines the physical representation of the building** ahead of procedural OSM assembly for **every building class**, while **OSM retains identity, meaning, semantics, and relationships to the surrounding world**.

Following the owner decision on `2026-12-20` (revising `273661d` / `3dbag-v7-auth` into `3dbag-v8-auth` / `plan-v4`), `--3dbag-authoritative` now:
1. Preserves and resolves normalized `ref:bag` identity across ways, `type=building` relations, outline members, multipolygons, and outer ways **before** conversion suppresses outer tags or rejects invalid OSM procedural geometry/intervals, collapsing repeated claims per logical owner and surfacing conflicting claims explicitly.
2. Selects the best usable 3DBAG mesh (`LoD 2.2 -> 1.3 -> 1.2`) without letting OSM footprint similarity, centroid offset, bounding box, height disagreement, multi-component outlines, or elevated part arrangement veto a resolved model (keeping genuine mesh/source integrity checks and recording OSM disagreement metrics for diagnostics).
3. Reserves matched 3DBAG models ahead of procedural fallback generation, suppresses duplicate procedural hosts/absorbed parts/remainders, trims overlapping vertically-intersecting procedural OSM fallbacks against reserved 3DBAG solids while preserving their usable remainders, and surfaces irreconcilable 3DBAG-vs-3DBAG conflicts explicitly with both source IDs.
4. Preserves open passages (`tunnel=building_passage`), infrastructure safety (`crossing-*`), `ResolvedBuildingPhysics` wall/entrance attachment, picking provenance across all contributing OSM IDs, deterministic cross-shard decisions, and the `OSMTILE1` v1 format.

## Acceptance criteria

- [x] ADR-0023 created and updated with the unconditional `3dbag-v8-auth` / `plan-v4` owner decision, indexed in `docs/decisions/README.md`.
- [x] Existing architecture assessment and `3dbag-v8-auth` / `plan-v4` implementation correction documented in `docs/reports/tkt056-authoritative-building-geometry.md`.
- [x] Reusable read-only landmark diagnostic tool (`scripts/3dbag/diagnose_landmarks.py` + `test_diagnose_landmarks.py`) implemented and unit-tested.
- [x] Identity-before-validation `ref:bag` preservation across ways, `type=building` relations, outline members, multipolygons, and outer ways (`OverijsselOsmStore.ts`, `LocalGeoJsonProvider.ts`, `BagProvider.ts`, `scripts/3dbag/logical_refs.py`).
- [x] Unconditional authoritative selection (`--3dbag-authoritative` / `3dbag-v8-auth`) trying `LoD 2.2 -> 1.3 -> 1.2`, removing OSM footprint/envelope/height/multi-component/coarse-LoD vetoes, trimming overlapping procedural fallbacks, and surfacing both source IDs on genuine 3DBAG-vs-3DBAG conflicts while preserving OSM-only default, `3dbag-v6`, and `3dbag-v6-priority`.
- [x] `plan-v4` screening (`scripts/3dbag/screen.py` + `test_screen.py` + `logical_refs.py`) reusing existing `prepared-v3.sqlite` while recomputing logical-owner `ambiguous` refs, indexing relation/outer-way `ref:bag`s, expanding nested multipolygons, and retaining non-destructive `providerOverlaps` & open-air infrastructure checks.
- [x] `ResolvedBuildingPhysics` contract, picking provenance across all contributing OSM IDs, and physical-wall entrance attachment (outer walls, courtyard hole walls, absorbed part nodes, `4.0 m` snap guard, `unresolved_distance` / `ambiguous_host` reporting, shifted tile ownership).
- [x] Corrected and extended `scripts/compare-3dbag-policies.ts` and `scripts/compare-3dbag.ts`.
- [x] Automated synthetic regression tests covering all 7 authoritative resolution cases (`Authoritative3dbagResolution.test.ts`), all 12 authoritative building geometry suites (`AuthoritativeBuildingGeometry.test.ts`), broader building/store/tiling/seam suites, `py_compile` + pure-stdlib Python tests (`test_logical_refs.py`, `test_diagnose_landmarks.py`), `npm run docs:api`, `lint`, and `build`.
- [ ] **Owner canonical verification (Windows Python 3.12 venv + canonical SQLite):** run `test_logical_refs.py`, `test_prepare.py`, `test_screen.py`, and `test_diagnose_landmarks.py`; run `screen.py` (`plan-v4`) on existing `prepared-v3.sqlite` into a fresh `screened-v4-plan-v4.sqlite`; bake `3dbag-v8-auth` on the canonical 9-shard Twente grid (`--preset=twente-pilot --cols=12 --rows=12 --center-lon=6.845 --center-lat=52.24`) into a fresh output directory; verify with `verify-regional-mosaic.ts`.
- [ ] **Owner comparison & landmark review:** execute `compare-3dbag-policies.ts`, `compare-3dbag.ts`, `diagnose_rejections.py`, and `diagnose_landmarks.py --compare`.
- [ ] **Owner visual QA & acceptance:** inspect recovered landmarks, trimmed procedural neighbours, passages, courtyards, shifted entrances, and shard seams on target hardware and decide whether to close `TKT-056`.

## Scope guardrails respected

- No 3DBAG-exclusive buildings populated; no proximity-based identity matching.
- No stretching, translation, or deformation of 3DBAG meshes.
- No hardcoded landmark or building-class exceptions.
- `--3dbag-regularize` remains disabled and unchanged.
- No new external datasets, no dynamic LOD, no gameplay/collision/pathfinding/simulation.
- Existing `OSMTILE1` v1 format, CityJSON cache, `prepare-v3` SQLite schema, accepted baked assets, OSM-only default, `3dbag-v6`, and `3dbag-v6-priority` preserved.

## Verification status (2026-12-20, Linux x64 sandbox)

- **Passed (sandbox, synthetic & fixture tests):**
  - `Authoritative3dbagResolution.test.ts` + `AuthoritativeBuildingGeometry.test.ts` + `BagProvider.test.ts`: **39/39 passed** (`7/7` new TDD end-to-end authoritative resolution cases, `12/12` authoritative building geometry tests, `20/20` BagProvider tests).
  - 12-suite building/store/tiling/seam regression run (`Authoritative3dbagResolution`, `AuthoritativeBuildingGeometry`, `BagProvider`, `BuildingVolumes`, `BuildingBatching`, `BuildingReview`, `MissingBuildingRemediation`, `LocalPhysicalObjects`, `GeometryBuilder`, `OverijsselOfflineStore`, `TilingM1bBakeAndVerify`, `TilingRegionalSeams`): **116 passed, 0 failed, 2 skipped** (offline canonical Hengelo SQLite tests skipped when canonical DB is absent).
  - `python3 -m unittest` (`test_logical_refs.py`: **2/2 passed**, `test_diagnose_landmarks.py`: **3/3 passed**) and `python3 -m py_compile` on `logical_refs.py`, `prepare.py`, `screen.py`, `test_logical_refs.py`, `test_prepare.py`, `test_screen.py`.
- **Unverified locally (requires owner Windows environment):**
  - `test_prepare.py` / `test_screen.py` (sandbox Python lacks `shapely`/`pyproj`/`numpy`).
  - Canonical nine-shard Twente `plan-v4` re-screen, `--3dbag-authoritative` (`3dbag-v8-auth`) bake, `verify-regional-mosaic.ts`, `compare-3dbag-policies.ts` / `compare-3dbag.ts`, `diagnose_landmarks.py` real-data report, and interactive visual QA.

## Related documents

- [ADR-0023](../docs/decisions/ADR-0023-authoritative-physical-building-geometry.md)
- [Implementation report & Windows verification procedure](../docs/reports/tkt056-authoritative-building-geometry.md)
- [TKT-055](TKT-055-optional-3dbag-integration.md)
- [ADR-0022](../docs/decisions/ADR-0022-optional-offline-3dbag-shells.md)
