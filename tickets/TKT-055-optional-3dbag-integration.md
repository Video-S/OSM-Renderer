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

Policy `3dbag-v4` refines neighbour conflict resolution (order-independent active-footprint fixed-point pruning across cross-shard connected components, 3D vertical separation via `effectiveVerticalInterval`, and a conservative shared-wall/rounding sliver discriminator restricted to adjoining OSM procedural neighbours) and adds safe whole-group substitution with complete semantic/geometric guards (preserving replaced member IDs in picking/`renderedSourceIds` and host entrance semantics). Opt-in `--3dbag-regularize` (`3dbag-v4-reg`, disabled by default) enables conservative watertight regularization (`BuildingShellRegularizer.ts`) for isolated before/after owner visual comparison. Existing `screened-plan-v2.sqlite` databases remain directly reusable.

## Verification

- Merged code (`3dbag-v3` baseline): pinned Python 3.12 suite **6 passed**; focused TS suite **91 passed, 0 failed, 1 skipped**; full regression 625 passed / 19 failed / 3 skipped vs 618 / 19 / 3 pre-merge (0 new failures).
- `3dbag-v4` / `3dbag-v4-reg` sandbox verification (2026-12-19, Linux x64, canonical SQLite and Python geospatial libs absent; no Python files modified): `BagProvider.test.ts` **13 passed, 0 failed**; 10-suite focused building/provider/audit/tiling/seams batch **68 passed, 0 failed, 1 skipped**; real `hengelo-s5-4km.geojson.gz` synthetic +2 cm shift check confirmed active-neighbour recovery (`33,850` imported, `2` `neighbour` vetoes) and safe group discrimination across all 6 real Hengelo groups; `npm run lint`, `npm run build`, and `npm run docs:api` verified clean.
- Owner prior-branch data: 139 source tiles (0 missing), pinned bulk release `v20250903`; matched nine-shard OSM/3DBAG comparison was performed on `3dbag-v3` before TKT-053 reconciliation. This evidence is historical and cannot substitute for the updated paired comparison.
- Remaining: repeat matched nine-shard canonical comparison (`OSM-only` vs `3dbag-v4`, reusing `screened-plan-v2.sqlite`); run isolated before/after `--3dbag-regularize` evaluation; inspect `coverageByDetail`, `waivedSummary`, `groupReplacements`, seams and runtime diagnostics; obtain owner visual and target-hardware acceptance. No production asset acceptance or distribution clearance claimed.

## Related files and documentation

- [Implementation report and owner procedure](../docs/reports/tkt055-3dbag-integration.md)
- [ADR-0022](../docs/decisions/ADR-0022-optional-offline-3dbag-shells.md)
- [ADR-0021](../docs/decisions/ADR-0021-local-building-volumes.md)
- [Provider](../src/server/tiles/BagProvider.ts)
- [Provider tests](../src/world/BagProvider.test.ts)
- [Research report, immutable research revision](https://github.com/Video-S/OSM-Renderer/blob/d42c3d5ab7826d94c4bbf7907848cd896ffb9ec9/docs/reports/tkt054-3dbag-feasibility.md)
