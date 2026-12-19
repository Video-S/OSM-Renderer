---
id: TKT-056
title: Authoritative physical building geometry resolution
type: architecture
status: in_progress
priority: high
created: 2026-12-19
updated: 2026-12-19
---

# TKT-056 — Authoritative Physical Building Geometry Resolution

## Summary

Refactor the optional offline 3DBAG pipeline so that where an unambiguous, valid 3DBAG reconstruction exists, **3DBAG determines the physical representation of the building** ahead of procedural OSM assembly, while **OSM retains identity, meaning, semantics, and relationships to the surrounding world**. Formalizes the `ResolvedBuildingPhysics` contract, non-destructive `plan-v3` screening, physical-extent cross-shard discovery, complex landmark/group/tower handling, emitted-representation conflict resolution, physical-wall entrance attachment, read-only landmark diagnostics, and corrected policy comparison reporting.

## Acceptance criteria

- [x] ADR-0023 created and indexed in `docs/decisions/README.md`.
- [x] Existing architecture and dependency assessment documented in `docs/reports/tkt056-authoritative-building-geometry.md` (including `screen.py` `plan-v2` defects and `compare-3dbag-policies.ts` metric-key bugs).
- [x] Reusable read-only landmark diagnostic tool (`scripts/3dbag/diagnose_landmarks.py` + `test_diagnose_landmarks.py`) implemented and unit-tested.
- [x] Authoritative resolution (`--3dbag-authoritative` / `3dbag-v7-auth`) implemented ahead of procedural assembly while preserving OSM-only default, `3dbag-v6`, and `3dbag-v6-priority`.
- [x] Non-destructive `plan-v3` screening (`scripts/3dbag/screen.py` + `test_screen.py`) reusing `prepared-v3.sqlite` with multipolygon relation support, covered/indoor exclusions, and non-destructive `providerOverlaps` annotation.
- [x] Physical-extent cross-shard discovery (`union(osmBox, bagBox)`), emitted-representation fixed-point conflict resolution, shared-wall cadastral sliver waiver, independent-`ref:bag` child parts, and passage/canopy preservation.
- [x] `ResolvedBuildingPhysics` contract and physical-wall entrance attachment (outer walls, courtyard hole walls, absorbed part nodes, `4.0 m` snap guard, `unresolved_distance` / `ambiguous_host` reporting, shifted tile ownership).
- [x] Corrected and extended `scripts/compare-3dbag-policies.ts` and `scripts/compare-3dbag.ts` (exact `geometryCost` keys, `buildingBatches` vs `buildingDraws`, `physicalArea`, `independentParts`, `entranceAttachment`).
- [x] Automated synthetic regression tests covering all 13 categories (`AuthoritativeBuildingGeometry.test.ts`), existing building/3DBAG/physical-object suites, `py_compile` + pure-stdlib Python tests, `npm run docs:api`, `lint`, and `build`.
- [ ] **Owner canonical verification (Windows Python 3.12 venv + canonical SQLite):** run `test_screen.py` / `test_prepare.py`, run `screen.py` (`plan-v3`) on `prepared-v3.sqlite`, run `diagnose_landmarks.py` baseline on `3dbag-v6-priority`, bake `3dbag-v7-auth` on the canonical 9-shard Twente study area with `--3dbag-authoritative`.
- [ ] **Owner comparison & landmark review:** execute `compare-3dbag-policies.ts` (`v6` vs `v7-auth` and `v6-priority` vs `v7-auth`), `compare-3dbag.ts` (OSM-only vs `v7-auth`), `diagnose_rejections.py`, and `diagnose_landmarks.py --compare`.
- [ ] **Owner visual QA & acceptance:** inspect recovered landmarks (churches, historic buildings, stations, courtyards, shifted entrances, large complexes, seams) on target hardware and decide whether to promote `--3dbag-authoritative` or record follow-ups.

## Scope guardrails respected

- No 3DBAG-exclusive buildings populated; no proximity-based identity matching.
- No stretching, translation, or deformation of 3DBAG meshes.
- No hardcoded landmark or building-class exceptions.
- `--3dbag-regularize` remains disabled and unchanged.
- No new external datasets, no dynamic LOD, no gameplay/collision/pathfinding/simulation.
- Existing `OSMTILE1` v1 format, CityJSON cache, `prepare-v3` SQLite schema, accepted baked assets, OSM-only default, `3dbag-v6`, and `3dbag-v6-priority` preserved.

## Verification status (2026-12-19, Linux x64 sandbox)

- **Passed (sandbox, synthetic & fixture tests):**
  - `AuthoritativeBuildingGeometry.test.ts`: **12/12 passed** (covering all 13 Section 12 test categories).
  - `BagProvider.test.ts` + `LocalPhysicalObjects.test.ts` + `AuthoritativeBuildingGeometry.test.ts`: **42/42 passed**.
  - `BuildingVolumes.test.ts` + `MissingBuildingRemediation.test.ts` + `BuildingBatching.test.ts` + `BuildingReview.test.ts`: **28/28 passed**.
  - `python3 -m py_compile scripts/3dbag/screen.py scripts/3dbag/test_screen.py scripts/3dbag/diagnose_landmarks.py scripts/3dbag/test_diagnose_landmarks.py` and pure-stdlib `unittest` (`test_diagnose_landmarks.py` + `test_diagnose.py`): **5/5 passed**.
- **Unverified locally (requires owner Windows environment):**
  - `test_screen.py` / `test_prepare.py` (sandbox Python lacks `shapely`/`pyproj`/`numpy`).
  - Canonical nine-shard Twente `plan-v3` re-screen, `--3dbag-authoritative` bake, `compare-3dbag-policies.ts` / `compare-3dbag.ts` numerical runs, `diagnose_landmarks.py` real-data report, and interactive visual QA.

## Related documents

- [ADR-0023](../docs/decisions/ADR-0023-authoritative-physical-building-geometry.md)
- [Implementation report & Windows verification procedure](../docs/reports/tkt056-authoritative-building-geometry.md)
- [TKT-055](TKT-055-optional-3dbag-integration.md)
- [ADR-0022](../docs/decisions/ADR-0022-optional-offline-3dbag-shells.md)
