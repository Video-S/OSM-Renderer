---
id: TKT-044
title: "Dual-Map Navigation and Resource Lifecycle"
type: feature
status: closed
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

- [x] Both views accessible through explicit controls; no automatic full-detail resolution switches in the gameplay mode.
- [x] Known positions/features select the correct destination across both maps; switching restores or updates camera state as specified; no intervening detail downloads during direct jumps.
- [x] Deterministic readiness checks based on actual required coverage, tested cancellation, error recovery, empty/outside coverage and stale request rejection.
- [x] Lifecycle tests show bounded accounted allocations and no growth in retained tiles, geometries, workers/listeners or pending work across repeated switches; state/resource policies documented. Report actual available metrics, not claimed browser/GPU leak proof from estimates alone.
- [x] Owner runnable benchmark with switch and destination-ready latency, memory peaks, network bytes, frame-time tails and cold/warm behavior; owner tests the interaction and accepts the transition policy before closure. *(Owner confirmed clean Windows `npm ci`, interactive visual acceptance incl. non-blocking local panning, and 12/12 RTX 4060 Ti pass at `1920×1080` on 2026-12-13; `full_release` retained as default and `bounded_warm_cache` as experimental opt-in alternative.)*

## Related

- `src/App.tsx`, `src/app/App.tsx`, `src/world/dualMap/DualMapNavigationContract.ts`, `src/components/regionalMap/RegionalVectorMapView.tsx`, `src/world/regionalMap/RegionalLayerLifecycle.ts`, `src/scene/CameraController.tsx`, `src/world/tiling/TileStreamManager.ts`, `scripts/verify-lockfile-integrity.ts`, `benchmarks/dualMapLifecycleRunner.ts`, `src/world/DualMapNavigationAndLifecycle.test.ts`
- Outputs of [TKT-042](./TKT-042-local-single-resolution-streaming-baseline.md) (`closed`, 2026-12-12) and [TKT-043](./TKT-043-regional-vector-map.md) (`closed`, 2026-12-13)
- [ADR-0020](../docs/decisions/ADR-0020-dual-map-navigation-and-resource-lifecycle.md) and [TKT-044 Report](../docs/reports/tkt044-dual-map-navigation-and-lifecycle.md)

## Shared scope and verification rules

Read [developer guidelines](../GEMINI.md), [current status](../docs/STATUS.md), [implemented architecture](../docs/architecture/overview.md), and sections 13–15 of the [colony simulation design discussion](../docs/plans/colony-sim-design-discussion.md). Current source and tests take precedence over historical plans. Work only on this ticket; successor tickets require separate owner direction. The implementing model may select suitable technical approaches, with rationale, alternatives and limitations documented. Preserve the canonical snapshot, accepted E2+/R+ geometry semantics, existing assets, benchmark provenance and the reference hierarchy unless an explicit later decision permits retirement. Do not introduce gameplay, authoritative simulation, routing AI or speculative combat mechanics. Synthetic dynamic entities or planning fixtures must be clearly labelled and must not become authoritative gameplay state.

Use deterministic unit/integration/browser tests; visual acceptance is the owner's responsibility, not the implementing model's. Do not run full regional bakes or overwrite owner data. Local real-data assets and hardware may be unavailable to the implementer: provide exact reproducible commands, synthetic fixtures and raw machine-readable results plus a concise report. Separate synthetic/software-rendering results from owner hardware evidence. Report actual commands, exit codes, existing failures and new regressions; do not silently skip failed checks or claim unrun tests. Run relevant regression tests, `npm test`, `npm run lint`, `npm run build`, and `npm run docs:api` if exported APIs change. Update architecture/status docs and an ADR where a substantive contract changes. Do not close while a required owner gate or acceptance criterion remains unmet. Report decisions, outstanding uncertainties, changed files and test evidence for independent review.

## Verification

- **Status:** `closed` (`2026-12-13`) — accepted by project owner following clean Windows `npm ci`, interactive visual QA (including non-blocking ordinary local panning), and **12/12 passing real-Twente hardware benchmark** on **RTX 4060 Ti at `1920×1080`** (`full_release` retained as default transition policy; `bounded_warm_cache` retained as an experimental opt-in alternative).
- **Final owner hardware benchmark (2026-12-13T19:21:43.085Z, RTX 4060 Ti D3D11, `1920×1080`, `full_release`, `6` cycles):**
  - Supplied artifacts: `public/assets/aistudio/owner-tkt044-quiescence-full-release_762c969a.json` and `public/assets/aistudio/owner-tkt044-quiescence-full-release_03920033.md`.
  - **12/12 checks PASSED** (`0` failures, `0` external requests, `0` console/page errors, `isSoftwareWebGL: false`).
  - **Key measured metrics (`full_release`):** Init Local `2,388.55 ms` (`16/0` tiles); Initial L→R `434.72 ms`; Distant handoff (`29,828.1 m` -> `tx_314_ty_5677`) `328.31 ms` arrival (`0 m` err, `10/6` readiness tiles -> `58.49 ms` quiescence to `16/0`, `0` intervening tiles, P95 `16.7 ms`); Dense urban (`chunk 85:1414`, `2` chunks / `90,204` features -> `tx_341_ty_5658`) R→L `838.81 ms` (`12/13` -> `319.70 ms` quiescence to `25/0`, `0` intervening tiles, outgoing Regional disposed `true`), `1,086.1 m` ordinary pan (`overlayShown: false`, `ready`), L→R `101.06 ms` (outgoing Local disposed `true`), post-zoom-out `0` detail chunks remaining; Rapid cancellation settled in `272.53 ms` (`2` cancelled, `0 m` err); 6-cycle Median L→R `115.33 ms` (`p95 170.44 ms`), Median R→L `397.10 ms` (`p95 620.94 ms`), Median Quiescence `63.87 ms` (`max 123.11 ms`), Peak Post-GC JS Heap `340.37 MiB` (Settled `350.61 MiB`), Steady-State Local Post-GC Drift `-9.35 MiB` (`104.20 -> 94.85 MiB`), Regional Post-GC Drift `+2.09 MiB` (`114.06 -> 116.15 MiB`), Avg Cycle Transfer `2,808.1 KiB` (`2,875,486 B`), Post-Local P95 `16.7–16.8 ms`.
  - **Experimental warm-cache status & measurement limits:** `bounded_warm_cache` was retained as an experimental opt-in alternative (`?transitionPolicy=bounded_warm_cache`, synthetically verified at `12/12`), and was not re-run in the final `1920×1080` hardware artifact. Chromium JS heap and `gl.info` counters measure JavaScript retention and tracked Three.js allocations only, not total OS browser process or GPU driver memory release.
- **Historical owner hardware run preserved (2026-12-13, RTX 4060 Ti, `1280×720`, pre-quiescence-fix runner):**
  - Passed **11/12 checks** for both `full_release` and `bounded_warm_cache` (`npm run bench:dual-map --` stripped `--viewport 1920x1080` under PowerShell, falling back to `1280×720`), failing solely `zeroPendingTilesAfterSettledCycles` on Cycle 4 (`8 loaded / 1 pending / 0 failed` preload-margin tail). Direct `npx tsx` invocation + stationary quiescence polling resolved both benchmark-runner issues.
- **Sandbox checks preserved (2026-12-13, Linux x64, synthetic fixtures + SwiftShader WebGL):**
  - `npm run verify:lockfile`: PASS (`11/11` `win32-x64` & `linux-x64` native checks); clean Linux x64 `npm ci --no-audit --no-fund`: PASS (`324` packages); owner confirmed clean Windows `npm ci`: PASS; `npm audit`: same 6 baseline advisories (not an independent security audit).
  - `npx tsx --test --test-concurrency=1 src/world/DualMapNavigationAndLifecycle.test.ts src/world/WorkspaceUiAndSearch.test.ts src/world/RegionalVectorMap.test.ts`: PASS (`40/40`: `19/19` + `3/3` + `18/18`).
  - `npm test`: `579` total (`567` passed, `9` pre-existing unrelated road/railway topology/geometry failures, `3` skipped); `0` TKT-042/043/044/workspace/tiling/streaming regressions.
  - `npx tsx benchmarks/dualMapLifecycleRunner.ts --synthetic --cycles=4` (SwiftShader software WebGL, `1280×720`): BOTH `full_release` and `bounded_warm_cache` PASSED `12/12` checks.
  - `npm run lint` (`tsc --noEmit`), `npm run build`, and `npm run docs:api`: PASS (`0` errors, `5` pre-existing warnings).

