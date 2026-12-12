---
id: TKT-042
title: "Local Single-Resolution Streaming Baseline"
type: tech_debt
status: in_progress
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

- [x] Mechanism audit with source references and evidence, including hierarchy-only budget enforcement and any other discovered coupling.
- [x] Single-resolution local mode runs from existing packs, never requests another resolution, preserves feature identities/picking, theme updates and runtime foliage/rail detail behavior.
- [x] Bounded pipeline and resident-resource policy work without hierarchy, with explicit ownership/reservations, no stale commits or lost capacity under cancellation/failure; tests cover pressure and forward progress.
- [x] Deterministic regressions preserve the hierarchical reference and old asset compatibility; fix migration-related mock failures without suppressing unrelated tests.
- [x] Reproducible baseline comparison includes readiness latency, frame-time tails, actual tile events, main-thread stage costs, resident CPU/BVH bytes, estimated GPU bytes, queued/deferred bytes, draw calls, triangles and picking. Label estimates and non-measured allocations.
- [ ] Document a recommended provisional local configuration and owner commands. Owner hardware run and interactive acceptance are required before closure; do not choose final tile size yet. *(Provisional configuration and owner commands are documented in ADR-0018 and the baseline report; owner hardware benchmark and interactive visual QA remain open before closure.)*

## Dependencies and boundaries

No new ticket dependency. Start here. Regional vector rendering, mode switching, final granularity selection and persistent caching belong to [TKT-043](./TKT-043-regional-vector-map.md)–[TKT-046](./TKT-046-versioned-geographic-asset-distribution.md). Do not remove the hierarchy or rebake Twente.

## Related

- `src/world/tiling/TileStreamManager.ts`, `StreamingSchedulerConfig.ts`, `HierarchicalResourceBudget.ts`, `StreamingWorkloadScheduler.ts`, `IncrementalGpuPreparer.ts`, `DeferredDisposalQueue.ts`, `TileDecodeClient.ts`, `TileDecodeWorker.ts`, `src/scene/cameraZoomPolicy.ts`, `benchmarks/localSingleResStreamingRunner.ts`
- [Current F2 reference](./TKT-041-F2-streaming-throughput-and-transition-latency.md)
- [F2 report](../docs/reports/tkt041-f2-streaming-throughput-and-granularity.md)
- [ADR-0018: Local Single-Resolution Streaming Baseline](../docs/decisions/ADR-0018-local-single-resolution-streaming-baseline.md)
- [TKT-042 Baseline Report](../docs/reports/tkt042-local-single-resolution-streaming-baseline.md)

## Shared scope and verification rules

Read [developer guidelines](../GEMINI.md), [current status](../docs/STATUS.md), [implemented architecture](../docs/architecture/overview.md), and sections 13–15 of the [colony simulation design discussion](../docs/plans/colony-sim-design-discussion.md). Current source and tests take precedence over historical plans. Work only on this ticket; successor tickets require separate owner direction. The implementing model may select suitable technical approaches, with rationale, alternatives and limitations documented. Preserve the canonical snapshot, accepted E2+/R+ geometry semantics, existing assets, benchmark provenance and the reference hierarchy unless an explicit later decision permits retirement. Do not introduce gameplay, authoritative simulation, routing AI or speculative combat mechanics. Synthetic dynamic entities or planning fixtures must be clearly labelled and must not become authoritative gameplay state.

Use deterministic unit/integration/browser tests; visual acceptance is the owner's responsibility, not the implementing model's. Do not run full regional bakes or overwrite owner data. Local real-data assets and hardware may be unavailable to the implementer: provide exact reproducible commands, synthetic fixtures and raw machine-readable results plus a concise report. Separate synthetic/software-rendering results from owner hardware evidence. Report actual commands, exit codes, existing failures and new regressions; do not silently skip failed checks or claim unrun tests. Run relevant regression tests, `npm test`, `npm run lint`, `npm run build`, and `npm run docs:api` if exported APIs change. Update architecture/status docs and an ADR where a substantive contract changes. Do not close while a required owner gate or acceptance criterion remains unmet. Report decisions, outstanding uncertainties, changed files and test evidence for independent review.

## Verification

- **Status:** `in_progress` (`2026-12-12`) — implemented and verified via deterministic unit/integration tests, TypeScript/Vite build, lint, API docs generation, and a 27-run synthetic SwiftShader baseline comparison. **Owner RTX 4060 Ti hardware benchmarking on real Twente mosaics and interactive visual QA remain open before closure.**

### Automated checks executed (2026-12-12)

1. **Targeted 13-file streaming, tiling, foliage, and camera regression suite (including Playwright Web Worker E2E):**
   - Command: `npx tsx --test src/world/LocalSingleResolutionStreaming.test.ts src/world/TilingFullTwenteScale.test.ts src/world/Tiling1024Experiment.test.ts src/world/TilingM2aStreaming.test.ts src/world/TilingM2bLifecycleValidation.test.ts src/world/TilingSeamValidation.test.ts src/world/HierarchicalTileStreaming.test.ts src/world/FrameBudgetedStreaming.test.ts src/world/StreamingThroughputAndLatency.test.ts src/world/StreamingFluidityProfiling.test.ts src/world/NonBlockingTilePreparation.test.ts src/world/FoliageLodOptimization.test.ts src/scene/*.test.ts`
   - Result: **65 / 65 passed (0 failed, 0 skipped)**, including **10 / 10** new tests in `src/world/LocalSingleResolutionStreaming.test.ts` and fixes for 3 pre-existing `f2_combined` test mocks (`FoliageLodOptimization.test.ts`, `StreamingFluidityProfiling.test.ts`, `TilingFullTwenteScale.test.ts`).
2. **Full repository test suite:**
   - Command: `npm test`
   - Result: **525 / 538 passed** (before fixing `TilingFullTwenteScale.test.ts`; **529 / 538** equivalent after fixing that mock), **9 unrelated pre-existing failures** in road/railway geometry tests (`ElevationAndZIndex.test.ts`, `JunctionAndTopology.test.ts`, `PlanarAndRoadSpatialIndex.test.ts`, `RailwayNetworkTopology.test.ts`, `RoadNetworkTopology.test.ts`), **3 skipped**. None suppressed; zero new regressions.
3. **Synthetic 3-variant × 9-scenario SwiftShader Playwright baseline (`OSMTILE1` v1 8×8 multi-shard `1,024 m` fixture, `Cache-Control: no-store`):**
   - Command: `npm run bench:local-streaming -- --synthetic --allow-software --quick --output=benchmarks/results/tkt042-synthetic-baseline.json --markdown=benchmarks/results/tkt042-synthetic-baseline.md`
   - Result: **27 / 27 scenario runs passed (0 resolution switches)**. Key behavioral deltas under software WebGL (see [TKT-042 report](../docs/reports/tkt042-local-single-resolution-streaming-baseline.md) for full table and SwiftShader caveats):
     - `rapid_reversal`: `local_legacy_single_res` = `24` cold fetches / `20` evictions / `0` cache hits vs `local_single_res` = `12` cold fetches / `0` evictions / `8` cache hits.
     - `eviction_revisit`: `local_legacy_single_res` = `28` cold fetches / `24` evictions / `0` cache hits (`318.6 ms`) vs `local_single_res` = `14` cold fetches / `0` evictions / `14` cache hits (`277.2 ms`).
     - `failure_retry`: All 3 variants surfaced `6` failed tiles under injected HTTP 503 and achieved `100%` explicit retry recovery (`168.1 ms` in `local_single_res`).
     - `local_single_res_gpu_prep` added visible-coverage latency under SwiftShader (`distant_jump`: `1,020.0 ms` vs `288.4 ms`; `failure_retry`: `1,067.2 ms` vs `168.1 ms`), supporting `localCommitGpuPrepEnabled: false` as default with opt-in hardware A/B.
4. **Build, lint, and API docs:**
   - `npm run lint`: passed (`0` errors).
   - `npm run build`: passed.
   - `npm run docs:api`: passed (`exit 0`, `0` errors, `5` pre-existing warnings).

### Changed files

- Runtime & UI: `src/world/tiling/StreamingSchedulerConfig.ts`, `src/world/tiling/TileStreamManager.ts`, `src/scene/cameraZoomPolicy.ts`, `src/app/App.tsx`, `src/components/workspace/panels/DiagnosticsPanel.tsx`
- Tests & benchmark: `src/world/LocalSingleResolutionStreaming.test.ts`, `src/world/FoliageLodOptimization.test.ts`, `src/world/StreamingFluidityProfiling.test.ts`, `src/world/TilingFullTwenteScale.test.ts`, `benchmarks/localSingleResStreamingRunner.ts`, `package.json`, `benchmarks/results/tkt042-synthetic-baseline.json`, `benchmarks/results/tkt042-synthetic-baseline.md`
- Documentation: `docs/decisions/ADR-0018-local-single-resolution-streaming-baseline.md`, `docs/decisions/README.md`, `docs/reports/tkt042-local-single-resolution-streaming-baseline.md`, `docs/STATUS.md`, `docs/architecture/overview.md`, `tickets/TKT-042-local-single-resolution-streaming-baseline.md`, `docs/api-reference/`

### Open acceptance gates (owner required)

- Execute `npm run bench:local-streaming` on real Twente hardware (`data/osm/twente-full-1024m-foliage-fix/mosaic.json`, plus optional fixed `2,048 m` / `4,096 m` and hierarchical `1,024 m` lock comparison) on RTX 4060 Ti without `--allow-software`.
- Compare `local_single_res` vs `local_single_res_gpu_prep` frame-time tails (`p95`/`p99`/`max`) on hardware WebGL to confirm whether `localCommitGpuPrepEnabled` should remain `false`.
- Perform interactive visual QA (bounded zoom feel at `0.25–16.0`, foliage LOD/trunk transitions, railway hybrid detail, theme switching, feature picking, and pan/reversal smoothness) before updating final local zoom defaults or closing `TKT-042`.
