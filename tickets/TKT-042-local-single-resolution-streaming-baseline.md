---
id: TKT-042
title: "Local Single-Resolution Streaming Baseline"
type: tech_debt
status: open
priority: high
created: 2026-12-12
updated: 2026-12-12
---

# TKT-042 — Local Single-Resolution Streaming Baseline

## Summary

Establish a reliable detailed local renderer using one existing baked resolution at a time, retaining the useful TKT-036 through TKT-041-F2 improvements without requiring a hierarchical descriptor or automatic resolution changes. This is the first dual-map migration milestone, not a rollback to pre-F2 streaming.

## Context and observed behavior

The local map must pan freely across available geography and permit close agent observation. It will have a bounded zoom-out range; the numerical limit is still an experiment. A separate regional map will handle broad overview and planning. Current single-resolution support is a promising starting point but not proof that all later optimizations apply: `TileStreamManager.enforceResourceBudgets()` returns immediately without `this.hierarchy`. Inspect the actual current code for other such couplings (GPU preparation, disposal, prefetch, prioritization, queue ownership and diagnostics).

## Work

1. Audit each streaming mechanism from TKT-039/040/041/F1/F2 in genuine single-resolution manifest mode. Classify as already shared, hierarchy-only, useful but needs adaptation, or unnecessary. Verify runtime behavior, not just flags.
2. Establish an explicit local mode using existing 1,024 m OSMTILE1 assets as the initial baseline. A fixed 2,048 or 4,096 m comparison is acceptable; do not choose a final size or create another bake here. Keep the existing hierarchical mode runnable as reference.
3. Generalize useful shared mechanisms as needed: byte-bounded retrieval/preparation, compact transfer and worker BVHs, visible-first scheduling, cancellation, bounded memory and eviction, frame-budgeted scene attachment/disposal. Reassess GPU pre-upload for ordinary local commits; if not adopted, justify with evidence. Protect visible coverage, expose impossible-budget or oversized-unit cases, avoid starvation or indefinite waits.
4. Expose configurable local zoom bounds and diagnostics; zooming may change coverage and runtime mesh detail but must not switch datasets. Report visible world dimensions at test viewport sizes. Do not finalize game camera limits without owner testing.
5. Produce a baseline benchmark runner and report with stable geographic target, physical coverage/margins, resolution, device/render backend, budgets and actual tile activity. Compare existing single-resolution behavior against the improved path under identical conditions. Include stationary, warm pan, cold pan crossing tile boundaries, bounded zoom, distant jump, rapid reversal, repeated eviction/revisit, failure/retry and pressure cases. Use actual nonzero fetch/attach events for cold tests, readiness based on requested visible coverage rather than queue idle alone.

## Acceptance criteria

- [ ] Mechanism audit with source references and evidence, including hierarchy-only budget enforcement and any other discovered coupling.
- [ ] Single-resolution local mode runs from existing packs, never requests another resolution, preserves feature identities/picking, theme updates and runtime foliage/rail detail behavior.
- [ ] Bounded pipeline and resident-resource policy work without hierarchy, with explicit ownership/reservations, no stale commits or lost capacity under cancellation/failure; tests cover pressure and forward progress.
- [ ] Deterministic regressions preserve the hierarchical reference and old asset compatibility; fix migration-related mock failures without suppressing unrelated tests.
- [ ] Reproducible baseline comparison includes readiness latency, frame-time tails, actual tile events, main-thread stage costs, resident CPU/BVH bytes, estimated GPU bytes, queued/deferred bytes, draw calls, triangles and picking. Label estimates and non-measured allocations.
- [ ] Document a recommended provisional local configuration and owner commands. Owner hardware run and interactive acceptance are required before closure; do not choose final tile size yet.

## Dependencies and boundaries

No new ticket dependency. Start here. Regional vector rendering, mode switching, final granularity selection and persistent caching belong to [TKT-043](./TKT-043-regional-vector-map.md)–[TKT-046](./TKT-046-versioned-geographic-asset-distribution.md). Do not remove the hierarchy or rebake Twente.

## Related

- `src/world/tiling/TileStreamManager.ts`, `StreamingSchedulerConfig.ts`, `HierarchicalResourceBudget.ts`, `StreamingWorkloadScheduler.ts`, `IncrementalGpuPreparer.ts`, `DeferredDisposalQueue.ts`, `TileDecodeClient.ts`, `TileDecodeWorker.ts`
- [Current F2 reference](./TKT-041-F2-streaming-throughput-and-transition-latency.md)
- [F2 report](../docs/reports/tkt041-f2-streaming-throughput-and-granularity.md)

## Shared scope and verification rules

Read [developer guidelines](../GEMINI.md), [current status](../docs/STATUS.md), [implemented architecture](../docs/architecture/overview.md), and sections 13–15 of the [colony simulation design discussion](../docs/plans/colony-sim-design-discussion.md). Current source and tests take precedence over historical plans. Work only on this ticket; successor tickets require separate owner direction. The implementing model may select suitable technical approaches, with rationale, alternatives and limitations documented. Preserve the canonical snapshot, accepted E2+/R+ geometry semantics, existing assets, benchmark provenance and the reference hierarchy unless an explicit later decision permits retirement. Do not introduce gameplay, authoritative simulation, routing AI or speculative combat mechanics. Synthetic dynamic entities or planning fixtures must be clearly labelled and must not become authoritative gameplay state.

Use deterministic unit/integration/browser tests; visual acceptance is the owner's responsibility, not the implementing model's. Do not run full regional bakes or overwrite owner data. Local real-data assets and hardware may be unavailable to the implementer: provide exact reproducible commands, synthetic fixtures and raw machine-readable results plus a concise report. Separate synthetic/software-rendering results from owner hardware evidence. Report actual commands, exit codes, existing failures and new regressions; do not silently skip failed checks or claim unrun tests. Run relevant regression tests, `npm test`, `npm run lint`, `npm run build`, and `npm run docs:api` if exported APIs change. Update architecture/status docs and an ADR where a substantive contract changes. Do not close while a required owner gate or acceptance criterion remains unmet. Report decisions, outstanding uncertainties, changed files and test evidence for independent review.

## Verification

- Status: Unverified — ticket created; no implementation or benchmark run yet.
