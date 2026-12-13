---
id: TKT-044
title: "Dual-Map Navigation and Resource Lifecycle"
type: feature
status: in_progress
priority: high
created: 2026-12-12
updated: 2026-12-13
---

# TKT-044 — Dual-Map Navigation and Resource Lifecycle

## Summary

Integrate the local 3D map and regional 2D vector map into one workspace with explicit mode switching, geographically correct destination handoff, and controlled resource lifetimes.

## Dependencies

Requires usable outputs of [TKT-042](./TKT-042-local-single-resolution-streaming-baseline.md) and [TKT-043](./TKT-043-regional-vector-map.md). If an owner validation gate is still open, document that dependency; do not imply acceptance.

## Work

1. Design a small mode/navigation contract independent of Three.js object identity and vector library objects. Shared snapshot, absolute geographic/projected position, optional feature identity and destination request must survive mode switches. Correctly handle different local origins, coordinate axes and projection transforms.
2. Implement explicit button/key switching, separate camera controls and sensible restoration of view position. Regional selection should allow entering a distant local destination directly, without traversing or loading intervening detailed tiles. A deliberate loading transition is acceptable. Keep regional view or explicit loading/error state available until required local coverage is ready; distinguish empty data, missing coverage, failure and cancellation.
3. Manage lifecycle explicitly. In regional mode, detailed rendering and speculative local streaming must stop unless an explicitly budgeted destination-preparation request requires them. Compare retaining a bounded warm cache versus releasing detail. Enforce limits across both renderers, pending worker/HTTP work, GPU resources and deferred disposal. Prevent duplicate scene/controller listeners, stale data attachment and stale picking on rapid switches or changing destinations.
4. Provide a clear separation for future authoritative simulation readiness and filtered entity updates; geometry readiness alone must not grant gameplay interaction readiness. Use only mock state for testing now. Map switches must not advance, reset or duplicate any future simulated activity.
5. Add diagnostic/benchmark scenarios: local↔regional at same location, regional→distant destination, cold/warm return, rapid toggles, destination replacement while loading, out-of-coverage selection, load failure and repeated switches under constrained memory.

## Acceptance criteria

- [ ] Both views accessible through explicit controls; no automatic full-detail resolution switches in the gameplay mode.
- [ ] Known positions/features select the correct destination across both maps; switching restores or updates camera state as specified; no intervening detail downloads during direct jumps.
- [ ] Deterministic readiness checks based on actual required coverage, tested cancellation, error recovery, empty/outside coverage and stale request rejection.
- [ ] Lifecycle tests show bounded accounted allocations and no growth in retained tiles, geometries, workers/listeners or pending work across repeated switches; state/resource policies documented. Report actual available metrics, not claimed browser/GPU leak proof from estimates alone.
- [ ] Owner runnable benchmark with switch and destination-ready latency, memory peaks, network bytes, frame-time tails and cold/warm behavior; owner tests the interaction and accepts the transition policy before closure.

## Related

- `src/App.tsx`, `src/app/App.tsx`, `src/world/dualMap/DualMapNavigationContract.ts`, `src/components/regionalMap/RegionalVectorMapView.tsx`, `src/world/regionalMap/RegionalLayerLifecycle.ts`, `src/scene/CameraController.tsx`, `src/world/tiling/TileStreamManager.ts`, `scripts/verify-lockfile-integrity.ts`, `benchmarks/dualMapLifecycleRunner.ts`, `src/world/DualMapNavigationAndLifecycle.test.ts`
- Outputs of [TKT-042](./TKT-042-local-single-resolution-streaming-baseline.md) (`closed`, 2026-12-12) and [TKT-043](./TKT-043-regional-vector-map.md) (`closed`, 2026-12-13)
- [ADR-0020](../docs/decisions/ADR-0020-dual-map-navigation-and-resource-lifecycle.md) and [TKT-044 Report](../docs/reports/tkt044-dual-map-navigation-and-lifecycle.md)

## Shared scope and verification rules

Read [developer guidelines](../GEMINI.md), [current status](../docs/STATUS.md), [implemented architecture](../docs/architecture/overview.md), and sections 13–15 of the [colony simulation design discussion](../docs/plans/colony-sim-design-discussion.md). Current source and tests take precedence over historical plans. Work only on this ticket; successor tickets require separate owner direction. The implementing model may select suitable technical approaches, with rationale, alternatives and limitations documented. Preserve the canonical snapshot, accepted E2+/R+ geometry semantics, existing assets, benchmark provenance and the reference hierarchy unless an explicit later decision permits retirement. Do not introduce gameplay, authoritative simulation, routing AI or speculative combat mechanics. Synthetic dynamic entities or planning fixtures must be clearly labelled and must not become authoritative gameplay state.

Use deterministic unit/integration/browser tests; visual acceptance is the owner's responsibility, not the implementing model's. Do not run full regional bakes or overwrite owner data. Local real-data assets and hardware may be unavailable to the implementer: provide exact reproducible commands, synthetic fixtures and raw machine-readable results plus a concise report. Separate synthetic/software-rendering results from owner hardware evidence. Report actual commands, exit codes, existing failures and new regressions; do not silently skip failed checks or claim unrun tests. Run relevant regression tests, `npm test`, `npm run lint`, `npm run build`, and `npm run docs:api` if exported APIs change. Update architecture/status docs and an ADR where a substantive contract changes. Do not close while a required owner gate or acceptance criterion remains unmet. Report decisions, outstanding uncertainties, changed files and test evidence for independent review.

## Verification

- **Status:** `in_progress` — WP0–WP6 and final correction pass implemented and verified in Linux x64 sandbox (synthetic data + SwiftShader WebGL); **open owner gates**: owner re-verification of non-blocking ordinary local panning, updated 12-check real-Twente hardware benchmark (`npm run bench:dual-map`, `full_release` retained as default), and final closure sign-off.
- **Sandbox checks (2026-12-13, post-correction pass):**
  - `npm run verify:lockfile`: PASS (`lockfileVersion=3`, `7` optional parents, `69` optional entries, `11/11` `win32-x64` & `linux-x64` native checks); clean Linux x64 `npm ci --no-audit --no-fund`: PASS (`324` packages); `npm audit`: same 6 baseline advisories (not an independent security audit).
  - `npx tsx --test src/world/DualMapNavigationAndLifecycle.test.ts`: PASS (`17/17`, covering destination-vs-streaming readiness separation, `'snapshot_mismatch'` rollback, non-zero-coercing benchmark diagnostics, geographic readiness gating, and dense urban target selection).
  - `npx tsx --test src/world/WorkspaceUiAndSearch.test.ts`: PASS (`3/3`).
  - `npx tsx --test src/world/RegionalVectorMap.test.ts`: PASS (`18/18`).
  - `npm test`: `577` total (`565` passed, `9` pre-existing unrelated road/railway topology/geometry failures, `3` skipped); `0` TKT-042/043/044/workspace/tiling/streaming regressions.
  - `npx tsx benchmarks/dualMapLifecycleRunner.ts --synthetic --cycles 4` (SwiftShader software WebGL, `1280×720`, ephemeral synthetic datasets): BOTH `full_release` and `bounded_warm_cache` PASSED `12/12` validation checks (`getTileStreamDiagnostics()` verified non-null `9/0` loaded/pending tiles on cycles and `4/0` on dense urban, `0 m` arrival error, `0` intervening tiles, ordinary `1,086.1 m` local pan kept transition overlay hidden, dense urban outgoing disposal & post-zoom-out `0` detail chunks verified, `0` external requests, `0` console/page errors; full metrics & caveats in [`docs/reports/tkt044-dual-map-navigation-and-lifecycle.md`](../docs/reports/tkt044-dual-map-navigation-and-lifecycle.md)).
  - `npm run lint` (`tsc --noEmit`), `npm run build`, and `npm run docs:api`: PASS (`0` errors).

