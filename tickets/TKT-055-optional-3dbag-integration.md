---
id: TKT-055
title: Optional offline 3DBAG building geometry integration
type: feature
status: in_progress
priority: high
created: 2026-12-17
updated: 2026-12-19
---

# TKT-055 — Optional offline 3DBAG integration

## Summary

Integrate the owner-approved TKT-054 building shell approach into the existing offline Local 3D production pipeline without replacing OSM semantics, batching, clipping, picking or streaming. Preserve the OSM-only route and accepted assets.

## Acceptance criteria

- [ ] Pinned bounded acquisition, reproducible preparation, identifier/quality validation, LoD fallback, spatial vetoes and source compatibility verified on canonical data.
- [ ] Focused Python and TypeScript tests, relevant building/tiling/serialization suites, full suite, lint and build executed; historical failures distinguished from new failures.
- [ ] Imported drawable geometry, material groups, identity/picking, world bounds, serialization, HTTP, worker and reconstruction validated; OSM-only mode verified.
- [ ] Independent adjacent shards agree on eligible geometry and seams; provider/content change invalidates incompatible reuse.
- [ ] Matched nine-shard candidate results record coverage by LoD/fallback and OSM area, rejection reasons, geometry, storage, processing, streaming and runtime costs; no unexplained loss or unrelated geometry regression.
- [ ] Owner accepts visual appearance and target-hardware performance, or explicitly records any waiver.
- [ ] Distribution obligations and remaining limitations recorded; no claim of public distribution clearance.

## Implementation notes (2026-12-19)

The owner explicitly authorized code integration into `main` to support the main-only Gemini workspace. Reconcile TKT-055 from `f26da611` with the accepted TKT-053 closure (`26e5ea5`); keep the research branch at `d42c3d5a` and the feature branch as historical references. **Code integration is not owner acceptance of newly baked 3DBAG assets.** Existing accepted mosaics and the OSM-only path remain unchanged; an offline bake opts in via `--3dbag=<screened.sqlite>` only.

The cache URL reconciliation keeps TKT-053's `v=` parameter and cache identity while including the full `content=` SHA-256 accepted by the server's stale-manifest guard. Both fetch paths share one implementation. The SQLite screen handles are explicitly closed before publication, including on exceptions (addresses the owner's Windows file lock failure); the screening policy remains `plan-v2`.

Policy `3dbag-v4` refined neighbour conflict resolution (order-independent active-footprint fixed-point pruning across cross-shard connected components, 3D vertical separation via `effectiveVerticalInterval`, and a conservative shared-wall/rounding sliver discriminator restricted to adjoining OSM procedural neighbours) and added safe whole-group substitution with complete semantic/geometric guards. The owner reported positive visual and perceived performance evaluation for `3dbag-v4` and considers the integration architecture successful.

The second coverage pass (`prepare-v2` + `3dbag-v5`) remediated `unavailable` (`ref:bag` normalization, active-host ambiguity scan, read-only forensic taxonomy without proximity matching), `disagreement` (scale-consistent `boundary-congruence` Path 2 alongside unchanged `IoU >= 0.90` Path 1), and `quality` (`0.05 m²` overlap alignment with `screen.py` and guarded LoD `1.3`/`1.2` fallback), plus count/area-weighted `coverageSummary`/`ceilingBreakdown` in `compare-3dbag.ts` and `scripts/3dbag/diagnose_rejections.py`. Owner canonical nine-shard Twente runs progressed from `v3` (`93,822` / `66.28%` count / `68.13%` area / `90,671` LoD `2.2`) to `v4` (`118,318` / `83.59%` / `86.52%` / `114,344`) to `v5` (`120,437` / `85.08%` / `87.06%` / `114,579`), with `0` missing/extra logical buildings, `0` cross-shard decision discrepancies, `0` unpaired seam vertices, `63` whole-group substitutions (including Enschede Centraal at LoD `2.2`), `+3.85%` total decoded triangles, building batches `558 -> 551`, and unchanged non-building triangle counts.

The final coverage and diagnostic pass (`prepare-v3` + `3dbag-v6`) concludes coverage improvement work without architectural changes:
- **WP1 (`_LATEST` point-cloud selection):** Upstream 3DBAG / Roofer emits `b3_pw_selectie_reden = "_LATEST"` for sufficient-coverage, non-outdated latest point clouds (accepted by upstream `b3_kwaliteitsindicator` when overlap is zero and `b3_val3dity_lod22 == []`). `prepare-v3` adds `"_LATEST"` and `"LATEST"` to `HIGH_CONFIDENCE_PW_REASONS` (recovering the `2,298` `pw-selection:_LATEST` rejections from `v5`) while preserving the explicit allowlist, hard-rejects (`b3_pw_onvoldoende != false`, `overlap > 0.05 m²`, `*OUTDATED*`), and all downstream quality/geometry/infrastructure/footprint/neighbour checks.
- **WP2 (Disagreement audit & non-speculative taxonomy):** Code audit confirmed no geometric defect in `BagProvider.ts`; remaining `>=0.90` IoU rejections (`57`) protect against large-footprint `centroidOffsetM > 1.0 m` asymmetries, and `0.78–0.90` rejections (`3,101`) reflect real footprint divergence (`hausdorffM > 0.35 m` or hole mismatch). All validated geometric thresholds are **retained unchanged**. Replaced speculative `'extension-or-remodel'` / `'remodel-or-split-in-3dbag'` labels with purely geometric `'partial-footprint-mismatch'` / `'partial-overlap-in-3dbag'` (`3dbag-v6`) and expanded `diagnose_rejections.py` with Hausdorff/centroid/area-ratio/`IoU × detail` breakdowns and top examples.
- **WP3 (`diagnose_rejections.py` compact-mosaic fix):** Permanently reconstructs shard UTM bounds from each shard SQLite pack's `metadata` table (`tile_size_meters`, `min_tx`, `max_tx`, `min_ty`, `max_ty`) consistent with `TileGrid.ts` and `TilePackSqliteStore.ts`, reconciling identically with `compare-3dbag.ts`, backed by pure-stdlib `scripts/3dbag/test_diagnose.py`.
- **Regularization deferred:** Opt-in `--3dbag-regularize` (`BuildingShellRegularizer.ts`) remains unchanged, disabled by default, and formally deferred to a **future experimental research ticket**.

**Experimental 3DBAG-priority geometry selection (`--3dbag-priority` / `3dbag-v6-priority`, 2026-12-19):**
- Owner confirmed the `prepare-v3` / `3dbag-v6` canonical nine-shard conservative baseline: `122,639 / 141,554` imported buildings (`86.64%` count, `88.22%` footprint area, `116,755` LoD `2.2`, `7,956` footprint disagreement rejections).
- Following the owner's source-authority decision (preferring unambiguous, valid 3DBAG physical geometry while keeping OSM authoritative for identity, classification, entrances, POIs, and semantics), introduced opt-in `--3dbag-priority` (`BagSelectionPolicy = 'priority'`, distinct provider/cache identity `3dbag-v6-priority-<sha>-<context>`), preserving conservative `3dbag-v6` and OSM-only defaults unchanged.
- Replaced high-IoU footprint rejection under `--3dbag-priority` with three physically defensible minimum spatial correspondence guards (`overlapRatioMin >= 0.50`, `areaRatio >= 0.50`, `centroidOffsetM <= max(2.0 m, 0.15 × sqrt(minArea))`), retaining full footprint metrics (`newlyOccupiedAreaM2`, `unoccupiedOsmAreaM2`, etc.) and all existing protections (`screen.py` `plan-v2` verified 100% reusable without re-screening, `±2.0 m` envelope, quality/geometry checks, whole-group guards, active-footprint neighbour fixed-point resolution, and unmodified 3DBAG mesh vertices).
- Hardened tile slicing (`TiledStudyPipeline.ts`), scene bounds (`LocalGeoJsonProvider.ts`), and cross-shard BFS expansion (`4.5 m` in `BagProvider.ts`) via `BuildingShell.boundsXZ` so shells protruding beyond OSM footprints remain cleanly owned, clipped, and cross-shard consistent.
- Added `scripts/compare-3dbag-policies.ts` for direct `v6`-vs-`priority` evaluation (recovered by LoD, regressed, exact newly occupied / unoccupied OSM area, newly revealed conflicts, geometry/seam checks, and top inspection samples with WGS84 coordinates).

## Verification

- Merged code (`3dbag-v3` baseline): pinned Python 3.12 suite **6 passed**; focused TS suite **91 passed, 0 failed, 1 skipped**; full regression 625 passed / 19 failed / 3 skipped vs 618 / 19 / 3 pre-merge (0 new failures).
- Owner canonical nine-shard Twente runs: `v3` (`93,822` / `66.28%` count / `68.13%` area) -> `v4` (`118,318` / `83.59%` / `86.52%`, positive owner visual/performance evaluation) -> `v5` (`120,437` / `85.08%` / `87.06%`, `0` missing/extra logical, `0` decision differences, `0` unpaired seam vertices, `63` whole-group substitutions including Enschede Centraal at LoD `2.2`, `+3.85%` decoded tris, building batches `558 -> 551`) -> `v6` (`122,639` / `86.64%` count / `88.22%` area / `116,755` LoD `2.2` / `7,956` footprint disagreement rejections).
- `--3dbag-priority` (`3dbag-v6-priority`) sandbox verification (2026-12-19, Linux x64, canonical SQLite and Python geospatial libs absent): `python3 -m py_compile scripts/3dbag/*.py` passed; `test_diagnose.py` **2 passed, 0 failed**; `BagProvider.test.ts` **20 passed, 0 failed** (including CLI/identity, harmless discrepancy acceptance vs implausible/conflict vetoes, zero-collar tile slicing & seam clipping, `4.5 m` cross-shard BFS parity, and end-to-end 2-shard `compare-3dbag-policies.ts` execution); 10-suite focused TS batch **94 passed, 0 failed, 0 skipped**; `npm run docs:api`, `npm run lint`, and `npm run build` verified clean.
- Remaining for formal closure (`status` kept `in_progress` until complete): run canonical nine-shard `--3dbag-priority` bake reusing `screened-v3-plan-v2.sqlite`; execute `compare-3dbag-policies.ts` (`v6` vs `priority`), `compare-3dbag.ts` (`osm-only` vs `priority`), and `diagnose_rejections.py`; inspect representative changes visually on target hardware; decide whether to promote `--3dbag-priority` to the default for `--3dbag`; obtain owner visual/hardware acceptance (or explicit waiver). No production asset acceptance or public distribution clearance claimed.

## Related files and documentation

- [Implementation report and owner procedure](../docs/reports/tkt055-3dbag-integration.md)
- [ADR-0022](../docs/decisions/ADR-0022-optional-offline-3dbag-shells.md)
- [ADR-0021](../docs/decisions/ADR-0021-local-building-volumes.md)
- [Provider](../src/server/tiles/BagProvider.ts)
- [Provider tests](../src/world/BagProvider.test.ts)
- [Research report, immutable research revision](https://github.com/Video-S/OSM-Renderer/blob/d42c3d5ab7826d94c4bbf7907848cd896ffb9ec9/docs/reports/tkt054-3dbag-feasibility.md)
