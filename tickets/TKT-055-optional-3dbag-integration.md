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

The second coverage pass (`prepare-v2` + `3dbag-v5`) targets the three remaining dominant rejection categories individually without relaxing safety gates or introducing proximity matching:
- **`unavailable`:** shared `ref:bag` normalization (whitespace trim, `NL.IMBAG.Pand.` prefix strip, 15-digit Pand zero-pad), exclusion of lifecycle-absent buildings and own-host `building:part`s from `ambiguous` scans, refined `no-single-id` details, and lazy read-only shard-local forensic classification (`non-pand-bag-id`, `outside-manifest-bounds`, `spatial-reid-match`, `remodel-or-split-in-3dbag`, `post-release-osm`, `absent-in-3dbag`).
- **`disagreement`:** scale-consistent `boundary-congruence` acceptance path (`hausdorffM <= 0.35 m`, `centroidOffsetM <= 0.35 m`, `iou >= 0.78`, `areaRatio >= 0.80`, matching hole count) alongside unchanged `IoU >= 0.90` Path 1, eliminating small-building IoU scale bias while keeping `0.50 m` shifts, `1.00 m` extensions, and hole mismatches rejected; full per-rejection metrics and detail taxonomy.
- **`quality`:** `prepare-v2` aligns the `0.05 m²` `b3_bag_bag_overlap` threshold with `screen.py` and recovers valid LoD `1.3`/`1.2` shells under strict guards (`val3dity == []`, non-glass, `rmse <= 1.5 m`, `height >= 1.5 m`) for non-outdated quality-indicator and partial-coverage records (`b3_pw_onvoldoende == false`), backed by `BagProvider.ts` height-consistency and whole-group defense-in-depth checks.
- **Reporting & regularization:** `compare-3dbag.ts` adds count-based + area-weighted `coverageSummary` and `ceilingBreakdown`; `scripts/3dbag/diagnose_rejections.py` provides read-only forensic breakdowns. Opt-in `--3dbag-regularize` (`BuildingShellRegularizer.ts`) remains unchanged, disabled by default, and documented as a **future experimental research topic**.

## Verification

- Merged code (`3dbag-v3` baseline): pinned Python 3.12 suite **6 passed**; focused TS suite **91 passed, 0 failed, 1 skipped**; full regression 625 passed / 19 failed / 3 skipped vs 618 / 19 / 3 pre-merge (0 new failures).
- `3dbag-v4` owner evaluation (2026-12-19): owner reported positive visual quality and perceived performance (qualitative evaluation; numeric `v4` comparison artifact not committed).
- `prepare-v2` / `3dbag-v5` sandbox verification (2026-12-19, Linux x64, canonical SQLite and Python geospatial libs absent): `BagProvider.test.ts` **16 passed, 0 failed**; 10-suite focused TS batch **71 passed, 0 failed, 1 skipped**; Hengelo empirical check (`8,996` real single-ring hosts in `hengelo-s5-4km.geojson.gz`) confirmed `boundary-congruence` small-building recovery (`0.15 m` `<25 m²`: `39.89% -> 99.70%`; `0.20 m` `<25 m²`: `11.68% -> 97.64%`) with `0.00%` false-positive increase on `0.50 m` shifts and `1.00 m` extensions; `python3 -m py_compile` passed on all 5 `scripts/3dbag/*.py` files; stdlib smoke test of `diagnose_rejections.py` passed; `npm run lint`, `npm run build`, and `npm run docs:api` verified clean. Python geospatial `unittest` suite (`test_download.py`, `test_prepare.py`, `test_screen.py`) was not executed in this sandbox.
- Remaining: execute Python `unittest` suite in pinned Python 3.12 venv; re-run `prepare.py` (`prepare-v2`) and `screen.py` (`plan-v2`) from existing bulk CityJSON cache; execute matched nine-shard `OSM-only` vs `3dbag-v5` bake, `compare-3dbag.ts` (`coverageSummary` + `ceilingBreakdown`), and `diagnose_rejections.py`; obtain owner visual and target-hardware acceptance. No production asset acceptance or distribution clearance claimed.

## Related files and documentation

- [Implementation report and owner procedure](../docs/reports/tkt055-3dbag-integration.md)
- [ADR-0022](../docs/decisions/ADR-0022-optional-offline-3dbag-shells.md)
- [ADR-0021](../docs/decisions/ADR-0021-local-building-volumes.md)
- [Provider](../src/server/tiles/BagProvider.ts)
- [Provider tests](../src/world/BagProvider.test.ts)
- [Research report, immutable research revision](https://github.com/Video-S/OSM-Renderer/blob/d42c3d5ab7826d94c4bbf7907848cd896ffb9ec9/docs/reports/tkt054-3dbag-feasibility.md)
