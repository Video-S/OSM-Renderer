# ADR-0018: Local Single-Resolution Streaming Baseline (`TKT-042`)

- **Status:** Accepted (`TKT-042` closed 2026-12-12 after owner hardware and interactive acceptance)
- **Date:** 2026-12-12
- **Ticket:** [TKT-042](../../tickets/TKT-042-local-single-resolution-streaming-baseline.md)
- **Related ADRs:** [ADR-0011](ADR-0011-baked-tiles-and-runtime-streaming.md), [ADR-0012](ADR-0012-bounded-regional-mosaics.md), [ADR-0013](ADR-0013-regional-camera-zoom-policy.md), [ADR-0014](ADR-0014-spatially-accelerated-instanced-feature-picking.md), [ADR-0015](ADR-0015-hierarchical-tile-streaming.md), [ADR-0016](ADR-0016-frame-budgeted-streaming-and-incremental-gpu-prep.md), [ADR-0017](ADR-0017-decoupled-streaming-pipeline-and-adaptive-prewarm.md)
- **Baseline Report:** [TKT-042 Local Single-Resolution Streaming Baseline Report](../reports/tkt042-local-single-resolution-streaming-baseline.md)

---

## 1. Context

Following the owner-accepted hierarchical foundation (`TKT-041-F2`, `f2_combined` default, [ADR-0017](ADR-0017-decoupled-streaming-pipeline-and-adaptive-prewarm.md)), the architectural direction recorded in [`docs/plans/colony-sim-design-discussion.md`](../plans/colony-sim-design-discussion.md) (Sections 13–15) separates detailed 3D local navigation from a lightweight 2D regional vector map rather than continuing to optimize full-detail automatic resolution transitions (`1,024 m ↔ 2,048 m ↔ 4,096 m`).

`TKT-042` is the first milestone on that path: establish an explicit, reliable **local single-resolution streaming baseline** using existing `OSMTILE1` v1 packs (`1,024 m` initial baseline, with fixed `2,048 m` / `4,096 m` comparison support) while keeping the hierarchical `f2_combined` implementation intact as a runnable reference.

A direct source audit of `TileStreamManager.ts` and `StreamingSchedulerConfig.ts` confirmed that single-resolution manifests already inherited several F1/F2 pipeline improvements (worker pool, `?compressed=1`, `CompactTileTransport`, worker BVHs, `StreamingWorkloadScheduler`, `DeferredDisposalQueue`, decoupled 8-stage byte reservations), **but critical resident-resource, cache, and backpressure mechanisms remained gated on `this.hierarchy !== null`**:

1. `enforceResourceBudgets()` returned immediately when `!this.hierarchy`.
2. Inactive LRU tile caching (`cached_inactive` demotion and reattachment) was gated on `this.hierarchy !== null`.
3. Running-worker-job retention on demotion (`retainRunningWorkerJobOnDemotion`) was gated on `this.hierarchy !== null` **and contained a pre-existing state-stranding bug** (a tile kept running in `state === 'decoding'` failed the `record.state === 'unloaded'` retention guard on completion, stranding it in `'decoding'`, and omitted `placementMode: 'study-world-mesh-offset'` during retained reconstruction).
4. Unified resource accounting (`computeHierarchicalResourceAccounting()`) was only surfaced inside `diagnostics.hierarchical.resources`.
5. Physical preload/retain margins in meters (`preloadMarginMeters` / `retainMarginMeters`) were ignored without `this.hierarchy`.
6. Speculative preload backpressure (`speculativeBackpressureActive`), `maxPendingDecodedBytes`, and `maxCommitBudgetMsPerFrame` were bypassed without `this.hierarchy`.
7. `updateViewport()` camera zoom propagation (`applyCameraZoomWithoutResolutionEval`) was gated on `this.hierarchy`, risking stale foliage/railway zoom state during zoom sweeps.
8. Failed tiles (`record.state === 'error'`) were unconditionally re-queued inside `evaluateLevelForViewport()` on every viewport update, creating a 60 Hz HTTP retry loop and hiding failed-tile state before explicit retry.

---

## 2. Decision

### 2.1 Explicit `streamingMode` Contract Without Removing the Hierarchy

Introduce `TileStreamingMode = 'auto' | 'local_single_resolution' | 'hierarchical'` (`src/world/tiling/StreamingSchedulerConfig.ts` and `TileStreamManagerOptions`):

- **`'auto'` (preserved default):** Loads hierarchical manifests hierarchically (`f2_combined`) and single-resolution manifests as single-resolution, preserving backward compatibility with existing URLs, server defaults, benchmarks, and tests.
- **`'local_single_resolution'` (explicit TKT-042 baseline):**
  - Works identically against either a single-resolution `mosaic.json` or a multi-resolution `HierarchicalRegionalMosaicDescriptor` (selecting exactly one fixed level via `localResolutionMeters`, defaulting to `1,024 m` or the manifest's default resolution).
  - Sets `this.hierarchy = null` and registers **only** the selected fixed resolution level (`routeUsesResolutionPrefix = true` when sourced from a multi-resolution descriptor). No other resolution level can ever be scheduled, pre-warmed, or fetched regardless of camera zoom.
  - Parses explicit URL overrides (`?streamingMode=local`, `?localTileSize=1024|2048|4096`, `?localPreloadMeters=...`, `?localRetainMeters=...`) without changing server mosaic selection truth.
- **`'hierarchical'`:** Forces hierarchical mode and fails explicitly if the loaded manifest lacks a hierarchy extension.

### 2.2 Generalized Single-Resolution Resource Policy, LRU Reuse, and Safeguards

Add explicit single-resolution policy controls to `StreamingFrameBudgetConfig` and three comparison presets (`STREAMING_LOCAL_COMPARISON_VARIANTS`):

| Preset | Resource Budgets & Backpressure | Inactive LRU Cache | Worker Job Retention | Local Offscreen GPU Prep | Intended Role |
| --- | :---: | :---: | :---: | :---: | --- |
| `local_legacy_single_res` | Off | Off | Off | Off | Pre-TKT-042 single-res baseline (apples-to-apples benchmark control) |
| `local_single_res` | **On** | **On** | **On** | **Off** | **Recommended provisional TKT-042 local baseline** |
| `local_single_res_gpu_prep` | On | On | On | **On** | Opt-in A/B variant for hardware GPU upload smoothness evaluation |

Key behavioral guarantees when `singleResolutionResourceBudgetsEnabled` / `localInactiveCacheEnabled` are active without `this.hierarchy`:

- **Bounded resident memory (`enforceResourceBudgets()`):** Discards oldest un-reconstructed `retainedForInactiveCache` payloads first, then evicts `cached_inactive` tiles in LRU order, then non-visible loaded preloads, and finally flushes `DeferredDisposalQueue` synchronously if memory pressure persists.
- **Visible-coverage protection & distinct budget outcome accounting:** Active visible tiles (`isVisibleInViewport === true`) are never evicted to satisfy an impossibly small budget. Diagnostics and benchmark outputs explicitly separate ordinary routine budget enforcement (`budgetEnforcementEvictionsTotal > 0` with `budgetStatus === 'within_budget'`), pressure warnings / speculative backpressure (`budgetStatus === 'enforcing_pressure'`, `budgetPressureEventsTotal > 0`), impossible-budget exceptions (`budgetStatus === 'visible_exceeds_budget'`, `impossibleBudgetEventsTotal > 0`, `visibleCoverageExceedsBudgetObserved`), and legacy unbounded mode (`budgetStatus === 'unbounded_legacy'`).
- **Oversized-payload forward progress:** Preserves F2 empty-queue admission (`inFlightHttpReservationBytes === 0`, `retrievedPayloadQueueBytes === 0`, `inFlightWorkerPreparationBytes === 0`) so a single payload larger than a stage byte cap still makes forward progress without hanging.
- **Frame-budgeted running-worker retention:** Completion accepts both `record.state === 'unloaded'` and `(record.state === 'decoding' && record.requestGeneration === generation)`, stores the decoded payload in `state = 'ready_to_commit'` (`retainedForInactiveCache = true`) rather than reconstructing synchronously inside the async worker continuation, and reconstructs into `cached_inactive` (with `placementMode: 'study-world-mesh-offset'`) strictly inside `tick()` at lowest priority (`speculative_destination`, behind active visible commits and gated on `!coverageGap && !speculativeBackpressureActive`). If the viewport reverses back onto a retained tile before `tick()`, `evaluateLevelForViewport()` clears `retainedForInactiveCache` so `tick()` promotes it directly to `'loaded'` with zero re-fetches.
- **Explicit local failure surfacing & retry:** In explicit `streamingMode: 'local_single_resolution'`, failed tiles remain in `state === 'error'` (preventing 60 Hz HTTP retry storms) until either `retryFailedTiles()` is explicitly invoked or the tile leaves `keepSet` (resetting to `'unloaded'`). Default `'auto'` single-res mode (`Tiling031RuntimeEfficiency.test.ts`) and hierarchical mode (`HierarchicalTileStreaming.test.ts`) retain their existing `updateViewport()` retry contracts.
- **Top-level diagnostics & peak accounting:** `TileStreamDiagnosticsSnapshot` exposes top-level `resources` (`HierarchicalResourceAccountingSnapshot`) and `localStreaming` (`LocalStreamingDiagnosticsSnapshot` with visible coverage readiness, physical margins, zoom bounds, cache stats, distinct `budgetStatus` & enforcement/pressure/exception counters, and `peaks: LocalStreamingPeakAccountingSnapshot` capturing pre-eviction peak accounted memory and peak per-stage queue residency) independently of `diagnostics.hierarchical`.

### 2.3 Offscreen GPU Pre-Upload Reassessment (`localCommitGpuPrepEnabled`)

- **Decision:** Keep `localCommitGpuPrepEnabled: false` by default in `local_single_res`, while implementing and wiring opt-in `localCommitGpuPrepEnabled: true` via `local_single_res_gpu_prep` (`IncrementalGpuPreparer` + `attachReadyActiveTile()`).
- **Rationale:**
  1. In hierarchical transitions (`1,024 m → 4,096 m`), an entire destination tile set must upload offscreen before a single atomic swap frame; offscreen 1×1 `WebGLRenderTarget` staging directly eliminates multi-tile swap stalls.
  2. In local single-resolution streaming at `1,024 m`, tiles arrive incrementally one or two at a time with `maxCommitsPerFrame` / `frameStreamingBudgetMs` pacing, while offscreen staging adds extra frame hops before visible attachment (`distant_jump` readiness `318.1 ms` vs `1,032.1 ms` and `failure_retry` `95.8 ms` vs `745.1 ms` under synthetic SwiftShader).
  3. Making it an explicit A/B preset lets the project owner verify on real RTX 4060 Ti Twente tiles whether `1,024 m` / `2,048 m` / `4,096 m` commits benefit from offscreen upload pacing without imposing unverified latency by default.

### 2.4 Configurable Provisional Local Zoom Bounds

Extend `src/scene/cameraZoomPolicy.ts` with `mode: 'local_single_resolution'`:

- Provisional defaults: `DEFAULT_LOCAL_MIN_ZOOM = 0.25`, `DEFAULT_LOCAL_MAX_ZOOM = 16.0` (activated **only** when explicit local single-resolution mode is active, preserving ADR-0013's `0.15` regional default and `standard` mode untouched).
- Configurable via URL (`?localMinZoom=...&localMaxZoom=...`) and programmatic harness (`setLocalZoomBounds(...)`).
- Adds `computeVisibleWorldDimensions()` and `computeVisibleWorldDimensionsTable()` across `1280×720`, `1920×1080`, and `2560×1440` reference viewports (`cos(π / 3.25)` tilt projection) so zoom bounds are always evaluated in physical world meters rather than arbitrary zoom numbers.
- **Not finalized:** Final game camera limits require owner interactive evaluation on real Twente geometry.

---

## 3. Alternatives Considered

1. **Removing hierarchical streaming immediately:** Rejected. Violates TKT-042 boundaries and eliminates the `f2_combined` reference baseline before dual-map navigation (`TKT-043`–`TKT-045`) is validated.
2. **Enabling `localInactiveCacheEnabled: true` in legacy `'auto'` single-resolution mode:** Rejected. Existing single-resolution eviction tests (`TilingM2aStreaming.test.ts`, `TilingM2bLifecycleValidation.test.ts`, `Tiling1024Experiment.test.ts`, `TilingFullTwenteScale.test.ts`) assert immediate eviction counts when tiles leave `keepSet`. Enabling LRU caching explicitly in `streamingMode: 'local_single_resolution'` and `local_single_res` / `local_single_res_gpu_prep` preserves 100% backward compatibility while delivering full LRU reuse in local mode.
3. **Enabling `localCommitGpuPrepEnabled: true` by default:** Rejected for now. Adds visible-coverage latency for incremental `1,024 m` commits without hardware GPU evidence showing net frame-tail wins on single-tile commits. Retained as `local_single_res_gpu_prep` for owner A/B measurement.
4. **Selecting a final tile size (`1,024 m` vs `2,048 m` vs `4,096 m`) now:** Rejected. Explicitly out of scope for TKT-042; final granularity belongs to `TKT-045` after real Twente hardware benchmarking.

---

## 4. Consequences and Limitations

### Positive Consequences
- Local single-resolution streaming now enforces bounded CPU/BVH memory, speculative preload backpressure, inactive LRU cache reuse (cutting revisit/reversal cold fetches in half in synthetic benchmarks), leak-free cancellation, visible-coverage protection, and clean error surfacing + retry without requiring a hierarchical descriptor.
- Fixed bugs in running-worker-job demotion retention, single-res zoom propagation, and 60 Hz failed-tile retry loops.
- Repaired pre-existing F2-migration test mocks in `FoliageLodOptimization.test.ts`, `StreamingFluidityProfiling.test.ts`, and `TilingFullTwenteScale.test.ts` without suppressing any unrelated test failures.

### Known Limitations and Deferred Decisions
- **No real hardware GPU or real Twente dataset run in sandbox:** Sandbox verification used a synthetic 8×8 multi-shard `1,024 m` SQLite mosaic under headless SwiftShader. Frame-time distributions on SwiftShader do **not** represent RTX 4060 Ti performance.
- **GPU memory accounting is estimated:** CPU geometry + BVH + spatial index bytes are measured from typed arrays; WebGL GPU driver/VRAM allocations are reported as labeled estimates (`estimatedGpuBytes`).
- **Provisional camera limits & tile size:** `localMinZoom = 0.25` and `1,024 m` are accepted provisional baseline settings; final camera limits and tile granularity remain TKT-045 decisions.
- **Unrelated pre-existing test failures remain untouched:** 9 pre-existing tests in road/railway geometry modules (`ElevationAndZIndex.test.ts`, `JunctionAndTopology.test.ts`, `PlanarAndRoadSpatialIndex.test.ts`, `RailwayNetworkTopology.test.ts`, `RoadNetworkTopology.test.ts`) were not modified or hidden.

---

## 5. Provisional Recommended Local Configuration

| Parameter | Provisional Baseline Value | Override Mechanism |
| --- | --- | --- |
| Streaming mode | `local_single_resolution` | `?streamingMode=local` |
| Initial tile size | `1,024 m` (compare `2,048 m` / `4,096 m` via `--mosaic` or `--descriptor --tile-size`) | `?localTileSize=1024\|2048\|4096` |
| Streaming preset | `local_single_res` (`localCommitGpuPrepEnabled: false`; A/B via `local_single_res_gpu_prep`) | `?streamingVariant=local_single_res` |
| Physical preload / retain margins | `1,024 m` preload / `2,048 m` retain | `?localPreloadMeters=1024&localRetainMeters=2048` |
| Local zoom bounds (provisional) | `minZoom: 0.25`, `maxZoom: 16.0` | `?localMinZoom=0.25&localMaxZoom=16` |
| Desktop CPU/BVH memory budget | `1,536 MiB` total / `40%` (capped `512 MiB`, `48` tiles) inactive LRU cache | `hierarchicalBudget` / `DiagnosticsPanel` |
| Transfer & preparation | `?compressed=1`, `4` workers, `CompactTileTransport`, worker BVHs, `2.0 ms` scheduler budget, deferred disposal | `StreamingSchedulerConfig.ts` |

## 6. Owner validation and decision (2026-12-12)

The owner accepted the local baseline after real Twente RTX 4060 Ti benchmarking and interactive testing. Retain `local_single_res` with `localCommitGpuPrepEnabled: false`: measured distant-jump readiness 275.9 ms without versus 1,220.3 ms with GPU prep, while sampled cold-pan maxima were both 16.8 ms. The GPU prep variant reduced the sampled zoom maximum from 33.3 to 16.8 ms, but its coverage settling was substantially slower and end poses were not identical. Retain the opt-in variant for future investigation under TKT-045, rather than remove it. The application auto/hierarchical reference default remains unchanged. See [hardware report Section 8](../reports/tkt042-local-single-resolution-streaming-baseline.md#8-owner-hardware-validation-and-acceptance--2026-12-12) for measurement scope and accepted limitations. This is not a final local tile-size or camera-limit decision.
