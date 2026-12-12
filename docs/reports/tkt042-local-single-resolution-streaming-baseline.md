# TKT-042 Local Single-Resolution Streaming Baseline Report

- **Date:** 2026-12-12
- **Ticket:** [TKT-042](../../tickets/TKT-042-local-single-resolution-streaming-baseline.md) (`closed` — owner hardware and interactive acceptance recorded in Section 8)
- **ADR:** [ADR-0018](../decisions/ADR-0018-local-single-resolution-streaming-baseline.md)
- **Synthetic Machine-Readable Artifacts:**
  - [`benchmarks/results/tkt042-synthetic-baseline.json`](../../benchmarks/results/tkt042-synthetic-baseline.json)
  - [`benchmarks/results/tkt042-synthetic-baseline.md`](../../benchmarks/results/tkt042-synthetic-baseline.md)

> **Evidence boundary notice:** Real Twente `OSMTILE1` mosaics and hardware GPUs are not present in the sandbox environment. The synthetic benchmark figures in Sections 2–3 were measured on a deterministic synthetic 8×8 multi-shard `1,024 m` SQLite mosaic under headless **SwiftShader** software WebGL. These numbers validate pipeline correctness, bounded memory, LRU reuse, failure recovery, and relative behavioral differences; **they are NOT hardware GPU performance evidence or owner visual acceptance.** See Section 8 for the separately obtained owner hardware evidence.

---

## 1. Streaming Mechanism Audit (`TKT-039` – `TKT-041-F2`) in Single-Resolution Mode

Each mechanism was audited directly against source code and runtime execution paths in genuine single-resolution manifest mode (`this.hierarchy === null`):

| Mechanism | Source Reference | Pre-TKT-042 Classification | TKT-042 Resolution |
| --- | --- | --- | --- |
| Compact zero-copy worker transport (`CompactTileTransport`) & worker-side `InstancedSpatialIndex` BVH (`TKT-040`) | `src/world/tiling/TileDecodeWorker.ts`, `CompactTileTransport.ts`, `TileSceneReconstructor.ts` | **Already shared** | Preserved; verified active in local mode |
| Compressed HTTP deflate transfer (`?compressed=1`) & concurrent worker `DecompressionStream('deflate')` (`TKT-041-F2`) | `src/server/tiles/tilePackHttpHandler.ts`, `TileDecodeWorker.ts`, `TileStreamManager.ts` | **Already shared** | Preserved; fixed 3 pre-existing test mocks incompatible with `?compressed=1` (`FoliageLodOptimization.test.ts`, `TilingFullTwenteScale.test.ts`) |
| Decoupled 8-stage retrieval/worker byte reservations & oversized-payload forward progress (`TKT-041-F2`) | `TileStreamManager.ts` (`pumpIndependentPipelineStages`, `pumpHttpFetchQueue`, `pumpWorkerPreparationQueue`) | **Already shared** | Preserved & explicitly tested in local mode (`LocalSingleResolutionStreaming.test.ts`) |
| Shared priority per-frame scheduler (`StreamingWorkloadScheduler`, `2.0 ms`) & `DeferredDisposalQueue` (`TKT-041-F1`) | `StreamingWorkloadScheduler.ts`, `DeferredDisposalQueue.ts`, `TileStreamManager.ts` | **Already shared** | Preserved; deferred disposal flush integrated into single-res memory-pressure enforcement |
| `ThemeMaterialRegistry`, `FoliageLodSystem`, `FoliagePrototypeRegistry`, `StreamingProfiler` (`TKT-036`, `TKT-039`) | `ThemeMaterialRegistry.ts`, `FoliageLodSystem.ts`, `StreamingProfiler.ts` | **Already shared** | Preserved; verified zero-overhead & picking/theme parity |
| Resident memory enforcement (`enforceResourceBudgets()`) | `TileStreamManager.ts` (formerly `if (!this.hierarchy) return;`) | **Useful — coupled to hierarchy** | **Adapted:** Enabled in single-res via `singleResolutionResourceBudgetsEnabled`; discards un-reconstructed retained cache payloads → evicts LRU cache → non-visible preloads → flushes deferred disposals; protects visible tiles & distinguishes `within_budget` / `ordinary_budget_enforcement` vs `enforcing_pressure` vs `visible_exceeds_budget` exception vs `unbounded_legacy` |
| Inactive LRU tile cache (`cached_inactive` demotion & reattach) | `TileStreamManager.ts` (`evaluateLevelForViewport`, `commitRetainedInactiveCacheTile`) | **Useful — coupled to hierarchy** | **Adapted:** Enabled in explicit `local_single_resolution` / `local_single_res` via `localInactiveCacheEnabled`; cuts revisit/reversal cold fetches by 50% in synthetic harness while preserving legacy `'auto'` eviction test contracts |
| Running-worker-job retention on demotion (`retainRunningWorkerJobOnDemotion`) | `TileStreamManager.ts` (`evaluateLevelForViewport`, `startWorkerDecodeForRetrievedTile`, `tick`) | **Useful — coupled + latent bug + sync bypass** | **Adapted & fixed:** Enabled when `isSingleResInactiveCacheActive()`; fixed pre-existing stranding bug (`record.state === 'decoding'`) and missing `placementMode`; routed retained completions through `ready_to_commit` (`retainedForInactiveCache = true`) so scene reconstruction runs strictly inside `tick()` at lowest priority (`speculative_destination`) under frame budget (never synchronously inside worker continuation) and promotes directly to `'loaded'` on rapid reversal |
| Speculative preload backpressure (`speculativeBackpressureActive`), `maxPendingDecodedBytes`, `maxCommitBudgetMsPerFrame` | `TileStreamManager.ts` (`evaluateLevelForViewport`, `pumpHttpFetchQueue`, `pumpWorkerPreparationQueue`, `tick`) | **Useful — coupled to hierarchy** | **Adapted:** Enforced in single-res when `singleResolutionResourceBudgetsEnabled` is true so tight budgets suppress speculative preloads while admitting visible tiles |
| Physical preload/retain margins in meters (`preloadMarginMeters` / `retainMarginMeters`) | `TileStreamManager.ts` (`getMarginMetersForLevel`) | **Useful — coupled to hierarchy** | **Adapted:** Supported natively in single-res (`1,024 m` preload / `2,048 m` retain baseline) |
| Unified resource accounting & peak telemetry (`computeHierarchicalResourceAccounting()`, `recordResourceHighWaterMarks()`) | `TileStreamManager.ts` (`getDiagnostics`) | **Useful — hidden under `diagnostics.hierarchical`** | **Adapted:** Always populated at top-level `diagnostics.resources` + `diagnostics.localStreaming` (`LocalStreamingDiagnosticsSnapshot` including `peaks: LocalStreamingPeakAccountingSnapshot`, `budgetStatus`, enforcement eviction / pressure / impossible-budget counters) |
| Camera zoom propagation inside `updateViewport()` | `TileStreamManager.ts` (`updateViewport`) | **Useful — coupled to hierarchy** | **Adapted:** Propagates `viewport.cameraZoom` into `applyCameraZoomWithoutResolutionEval()` even when `!this.hierarchy` so foliage LOD & railway zoom update cleanly during bounded local zoom |
| Failed-tile retention & explicit recovery (`retryFailedTiles()`) | `TileStreamManager.ts` (`evaluateLevelForViewport`) | **Latent single-res bug** | **Fixed:** In explicit `streamingMode: 'local_single_resolution'`, `'error'` tiles are no longer re-queued at 60 Hz on every `updateViewport()` call; they stay surfaced until `retryFailedTiles()` is called or the tile leaves `keepSet` (preserving both TKT-031 default `'auto'` single-res retry in `Tiling031RuntimeEfficiency.test.ts` and hierarchical retry in `HierarchicalTileStreaming.test.ts`) |
| Offscreen 1×1 `WebGLRenderTarget` incremental GPU upload (`IncrementalGpuPreparer`) | `IncrementalGpuPreparer.ts`, `TileStreamManager.ts` | **Reassessed** | **Opt-in (`localCommitGpuPrepEnabled: false` default in `local_single_res`; `true` in `local_single_res_gpu_prep`)** — see Section 3 |
| Scale/hysteresis band selection, transition debounce, atomic cross-resolution swap, predictive cross-resolution prewarming, reserved destination slots, transition critical-path blockers | `HierarchicalResolutionPolicy.ts`, `TileStreamManager.ts` | **Hierarchy-only** | **Retained for reference mode only;** completely inactive when `streamingMode: 'local_single_resolution'` (`this.hierarchy = null`) |

---

## 2. Synthetic Baseline Comparison (Headless SwiftShader — 8×8 Multi-Shard `1,024 m`)

**Test configuration:**
- **Dataset:** Ephemeral synthetic 8×8 (`64` tiles, `4` shards of 4×4, `1,024 m`, real SQLite + deflate + `OSMTILE1` v1 + BVH + 48 instanced trees/tile)
- **Physical margins:** `1,024 m` preload / `2,048 m` retain | **Local zoom bounds:** `0.25 – 16.0`
- **CPU/BVH budget:** `1,536 MiB` (`0.5 MiB` auto-default for `--synthetic` `budget_pressure` so pressure genuinely engages; `256 MiB` default for real Twente datasets) | **Viewport:** `1280×720` @ DPR `1` | **Theme:** `daylight` | **Foliage:** `on`
- **WebGL backend:** `ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)` — **software rasterizer**
- **HTTP cache policy in benchmark server:** `Cache-Control: no-store` forced per response so variants and sequential scenarios cannot inherit Blink immutable HTTP cache hits.
- **Validation summary:** **27 / 27 passed, 0 failed, 0 inconclusive** (explicitly verifying zero off-resolution requests, zero resolution switches, destination visible-coverage readiness, nonzero streaming activity in cold scenarios, fault-injection retry recovery, and actual memory pressure in `budget_pressure`).

| Variant | Scenario | Status | Frame p50 / p95 / p99 / max (ms) | Vis-Cov Ready (ms) | Cold Fetch / Attach | Evict / Cancel | Cache Hit / Evict | Peak / End CPU+BVH (MiB) | Peak / End Est. GPU (MiB) | Peak Loaded / Queue (Q/F/R/D/C/Disp/Cache) | Budget Outcome | Res Switches |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- | ---: |
| `local_legacy_single_res` | `stationary` | `passed` | 50.1 / 146.3 / 161.7 / 165.6 | 0.0 (ready) | 0 / 0 | 0 / 0 | 0 / 0 | 0.53 / 0.53 | 0.41 / 0.41 | 21 / (0/0/0/0/0/0/0) | `unbounded_legacy` | 0 |
| `local_legacy_single_res` | `warm_pan` | `passed` | 83.3 / 136.6 / 160.6 / 166.6 | 0.0 (ready) | 0 / 0 | 0 / 0 | 0 / 0 | 0.50 / 0.50 | 0.39 / 0.39 | 20 / (0/0/0/0/0/0/0) | `unbounded_legacy` | 0 |
| `local_legacy_single_res` | `cold_pan_boundaries` | `passed` | 91.6 / 179.2 / 209.2 / 216.7 | 0.2 (ready) | 12 / 12 | 12 / 0 | 0 / 0 | 0.65 / 0.58 | 0.49 / 0.45 | 24 / (0/4/1/4/4/4/0) | `unbounded_legacy` | 0 |
| `local_legacy_single_res` | `bounded_zoom` | `passed` | 83.4 / 155.1 / 177.7 / 183.3 | 216.4 (ready) | 46 / 29 | 7 / 27 | 0 / 0 | 1.05 / 1.05 | 0.82 / 0.82 | 42 / (36/8/3/8/31/5/0) | `unbounded_legacy` | 0 |
| `local_legacy_single_res` | `distant_jump` | `passed` | 83.3 / 98.2 / 99.6 / 99.9 | 264.2 (ready) | 6 / 6 | 14 / 0 | 0 / 0 | 0.60 / 0.58 | 0.45 / 0.45 | 20 / (8/8/1/6/6/14/0) | `unbounded_legacy` | 0 |
| `local_legacy_single_res` | `rapid_reversal` | `passed` | 66.8 / 133.3 / 146.6 / 149.9 | 0.1 (ready) | 24 / 24 | 20 / 0 | 0 / 0 | 0.70 / 0.68 | 0.53 / 0.53 | 24 / (0/4/1/4/4/8/0) | `unbounded_legacy` | 0 |
| `local_legacy_single_res` | `eviction_revisit` | `passed` | 83.4 / 135.7 / 158.3 / 164.0 | 305.4 (ready) | 28 / 22 | 24 / 0 | 0 / 0 | 0.90 / 0.90 | 0.58 / 0.58 | 20 / (10/8/1/7/10/15/0) | `unbounded_legacy` | 0 |
| `local_legacy_single_res` | `failure_retry` | `passed` | 83.3 / 140.0 / 148.0 / 150.0 | 182.8 (ready) | 6 / 6 | 14 / 0 | 0 / 0 | 0.55 / 0.53 | 0.41 / 0.41 | 20 / (8/8/1/6/6/14/0) | `unbounded_legacy` | 0 |
| `local_legacy_single_res` | `budget_pressure` | `passed` | 83.3 / 150.0 / 175.6 / 182.0 | 0.2 (ready) | 28 / 28 | 12 / 0 | 0 / 0 | **1.20** / 0.95 | 0.94 / 0.74 | **48** / (8/8/1/8/16/6/0) | `unbounded_legacy` | 0 |
| `local_single_res` | `stationary` | `passed` | 83.3 / 99.9 / 100.0 / 100.0 | 0.0 (ready) | 0 / 0 | 0 / 0 | 0 / 0 | 0.50 / 0.50 | 0.39 / 0.39 | 20 / (0/0/0/0/0/0/0) | `within_budget` | 0 |
| `local_single_res` | `warm_pan` | `passed` | 83.2 / 100.1 / 126.1 / 133.4 | 0.2 (ready) | 0 / 0 | 0 / 0 | 0 / 0 | 0.68 / 0.68 | 0.53 / 0.53 | 25 / (0/0/0/0/0/0/2) | `within_budget` | 0 |
| `local_single_res` | `cold_pan_boundaries` | `passed` | 83.4 / 115.9 / 169.8 / 183.3 | 0.1 (ready) | 12 / 12 | 0 / 0 | 0 / 0 | 0.80 / 0.80 | 0.62 / 0.62 | 24 / (4/4/1/4/4/0/12) | `within_budget` | 0 |
| `local_single_res` | `bounded_zoom` | `passed` | 83.3 / 148.3 / 149.7 / 150.0 | 140.4 (ready) | 32 / 16 | 0 / 22 | **12** / 0 | 1.25 / 1.25 | 0.97 / 0.97 | 48 / (30/8/1/8/24/0/12) | `within_budget` | 0 |
| `local_single_res` | `distant_jump` | `passed` | 100.1 / 112.6 / 113.7 / 114.0 | 318.1 (ready) | 6 / 6 | 0 / 0 | 0 / 0 | 0.65 / 0.65 | 0.51 / 0.51 | 20 / (14/8/1/6/6/0/14) | `within_budget` | 0 |
| `local_single_res` | `rapid_reversal` | `passed` | 83.3 / 120.0 / 143.9 / 149.9 | 0.1 (ready) | **12 / 12** | 0 / 0 | **12** / 0 | 0.80 / 0.80 | 0.62 / 0.62 | 24 / (4/4/1/4/6/0/12) | `within_budget` | 0 |
| `local_single_res` | `eviction_revisit` | `passed` | 83.3 / 131.7 / 146.4 / 150.1 | **245.4** (ready) | **14 / 14** | 0 / 0 | **14** / 0 | 0.85 / 0.85 | 0.66 / 0.66 | 24 / (14/8/1/8/8/0/14) | `within_budget` | 0 |
| `local_single_res` | `failure_retry` | `passed` | 69.3 / 83.3 / 83.3 / 83.3 | **95.8** (ready) | 6 / 6 | 0 / 0 | 0 / 0 | 0.65 / 0.65 | 0.51 / 0.51 | 20 / (14/8/1/6/6/0/14) | `within_budget` | 0 |
| `local_single_res` | `budget_pressure` | `passed` | 66.7 / 131.6 / 143.1 / 145.8 | 0.1 (ready) | 13 / 12 | 11 / 1 | 0 / 0 | **0.58** / 0.50 | 0.39 / 0.39 | **20** / (4/4/1/4/4/0/0) | `budget_exception_visible_protected` | 0 |
| `local_single_res_gpu_prep` | `stationary` | `passed` | 83.3 / 133.4 / 160.0 / 166.7 | 0.0 (ready) | 0 / 0 | 0 / 0 | 0 / 0 | 0.50 / 0.50 | 0.39 / 0.39 | 20 / (0/0/0/0/0/0/0) | `within_budget` | 0 |
| `local_single_res_gpu_prep` | `warm_pan` | `passed` | 83.3 / 100.0 / 153.4 / 166.7 | 0.1 (ready) | 0 / 0 | 0 / 0 | 0 / 0 | 0.50 / 0.50 | 0.39 / 0.39 | 20 / (0/0/0/0/0/0/0) | `within_budget` | 0 |
| `local_single_res_gpu_prep` | `cold_pan_boundaries` | `passed` | 83.3 / 121.7 / 157.7 / 166.7 | 0.1 (ready) | 12 / 9 | 0 / 0 | 0 / 0 | 0.80 / 0.80 | 0.62 / 0.62 | 22 / (4/4/1/4/4/0/8) | `within_budget` | 0 |
| `local_single_res_gpu_prep` | `bounded_zoom` | `passed` | 100.0 / 150.0 / 163.1 / 166.8 | 871.0 (ready) | 39 / 16 | 0 / 28 | 6 / 0 | 0.98 / 0.98 | 0.76 / 0.76 | 36 / (44/8/5/8/27/0/6) | `within_budget` | 0 |
| `local_single_res_gpu_prep` | `distant_jump` | `passed` | 111.2 / 125.8 / 131.8 / 133.3 | 1032.1 (ready) | 6 / 6 | 0 / 0 | 0 / 0 | 0.65 / 0.65 | 0.51 / 0.51 | 20 / (14/8/1/6/6/0/14) | `within_budget` | 0 |
| `local_single_res_gpu_prep` | `rapid_reversal` | `passed` | 83.2 / 133.4 / 146.6 / 149.9 | 0.2 (ready) | 12 / 10 | 0 / 0 | 12 / 0 | 0.80 / 0.80 | 0.62 / 0.62 | 24 / (4/4/1/4/6/0/12) | `within_budget` | 0 |
| `local_single_res_gpu_prep` | `eviction_revisit` | `passed` | 83.4 / 121.7 / 157.6 / 166.6 | 224.5 (ready) | 14 / 12 | 0 / 0 | 14 / 0 | 0.85 / 0.85 | 0.66 / 0.66 | 24 / (14/8/1/7/8/0/14) | `within_budget` | 0 |
| `local_single_res_gpu_prep` | `failure_retry` | `passed` | 83.3 / 115.0 / 129.6 / 133.3 | 745.1 (ready) | 6 / 6 | 0 / 0 | 0 / 0 | 0.65 / 0.65 | 0.51 / 0.51 | 20 / (14/8/1/6/6/0/14) | `within_budget` | 0 |
| `local_single_res_gpu_prep` | `budget_pressure` | `passed` | 66.8 / 130.1 / 171.3 / 183.2 | 107.0 (ready) | 13 / 12 | 13 / 0 | 0 / 0 | **0.58** / 0.48 | 0.39 / 0.37 | **19** / (4/4/1/4/4/0/0) | `budget_exception_visible_protected` | 0 |

### Key Synthetic Observations
1. **Strict scenario validation (`27/27 passed`, `0 failed`, `0 inconclusive`):** Every scenario verified zero off-resolution requests, zero resolution switches, destination visible-coverage readiness, nonzero streaming in cold scenarios, fault-injection retry recovery, and genuine memory pressure in `budget_pressure`.
2. **Real memory-pressure enforcement & distinct exception reporting (`budget_pressure`, `0.5 MiB` cap):** `local_legacy_single_res` ran unbounded past the cap (`1.20 MiB` peak CPU/BVH, `48` peak loaded tiles, `unbounded_legacy`). Under the exact same workload, `local_single_res` cut peak CPU/BVH by **51.7%** (`1.20 → 0.58 MiB`, end `0.50 MiB`, `20` peak loaded tiles) via `12` budget enforcement evictions, `26` pressure events, and `14` explicit impossible-budget exceptions (`budget_exception_visible_protected`) while keeping visible coverage ready (`0.1 ms`) with zero deadlocks. `local_single_res_gpu_prep` showed the same peak cap (`0.58 MiB`, end `0.48 MiB`, `19` peak loaded tiles, `13` budget enforcement evictions, `53` pressure events, `25` exceptions).
3. **LRU reuse halves redundant network/decode churn:** On `rapid_reversal`, `local_single_res` executed `12` cold fetches (`12` cache hits, `0` evictions) vs `24` cold fetches (`0` cache hits, `20` evictions) in `local_legacy_single_res`. On `eviction_revisit`, `local_single_res` executed `14` cold fetches (`14` cache hits) vs `28` cold fetches (`24` evictions) in `local_legacy_single_res`.
4. **Deterministic failure surfacing & recovery:** On `failure_retry`, all 3 variants cleanly surfaced failed tiles under injected HTTP 503 and recovered `100%` visible coverage via `retryM2aFailedTiles()` (`failedVisibleTiles === 0`).
5. **Accounting transparency:** `Peak / End CPU+BVH` and `Peak Queued / Disp` are directly measured from tracked `BufferGeometry` / `InstancedMesh` / BVH typed arrays (recorded both before and after budget eviction); `Peak / End Est. GPU` is an explicit estimate (`estimatedGpuBytes`) because WebGL2 does not expose driver VRAM allocations directly.

---

## 3. Reassessment of Offscreen GPU Pre-Upload (`localCommitGpuPrepEnabled`)

- **Default in `local_single_res`:** `false` (off).
- **Opt-in A/B variant:** `local_single_res_gpu_prep` (`localCommitGpuPrepEnabled: true`).
- **Evidence & engineering judgment:** Unlike atomic hierarchical swaps (where an entire new resolution set must upload offscreen before flipping visibility in one frame), incremental local single-resolution streaming attaches individual tiles as they arrive under the shared `2.0 ms` scheduler budget. Under synthetic SwiftShader, routing local active tiles through `IncrementalGpuPreparer` added `+714.0 ms` visible-coverage latency on `distant_jump` (`318.1 ms → 1,032.1 ms`) and `+649.3 ms` on `failure_retry` (`95.8 ms → 745.1 ms`). On real hardware GPUs with heavy dense Twente tiles (`1,024 m` urban cores or `2,048 m` / `4,096 m` comparison runs), offscreen upload slicing could still smooth main-thread `gl.bufferData` spikes — therefore both paths are benchmarked side-by-side by default in `npm run bench:local-streaming`.

---

## 4. Visible World Dimensions Across Reference Viewports

Computed by `computeVisibleWorldDimensionsTable()` at the default isometric camera tilt angle (`π / 3.25 ≈ 55.38°` from vertical, `cos(tilt) ≈ 0.568`):

| Viewport | `zoom = 0.25` (provisional min) | `zoom = 0.35` | `zoom = 0.50` | `zoom = 1.00` | `zoom = 2.00` | `zoom = 4.00` | `zoom = 16.00` (max) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **1280×720** | 5,120 × 5,070 m | 3,657 × 3,621 m | 2,560 × 2,535 m | 1,280 × 1,268 m | 640 × 634 m | 320 × 317 m | 80 × 79 m |
| **1920×1080** | 7,680 × 7,605 m | 5,486 × 5,432 m | 3,840 × 3,802 m | 1,920 × 1,901 m | 960 × 951 m | 480 × 475 m | 120 × 119 m |
| **2560×1440** | 10,240 × 10,140 m | 7,314 × 7,243 m | 5,120 × 5,070 m | 2,560 × 2,535 m | 1,280 × 1,268 m | 640 × 634 m | 160 × 158 m |

*Note: At `1920×1080` and provisional `localMinZoom = 0.25`, a viewport spans `~7.68 × 7.61 km` (`~64` tiles of `1,024 m` visible before preload margins). At `localMinZoom = 0.50`, it spans `~3.84 × 3.80 km` (`~16–20` tiles). Final game camera zoom limits are NOT chosen here and await owner interactive evaluation.*

---

## 5. Provisional Recommended Local Configuration

- **Mode:** `streamingMode: 'local_single_resolution'` (`?streamingMode=local`)
- **Initial baseline tile size:** `1,024 m` (existing Twente `OSMTILE1` v1 packs; do not rebake)
- **Preset:** `local_single_res` (`singleResolutionResourceBudgetsEnabled: true`, `localInactiveCacheEnabled: true`, `retainRunningWorkerJobOnDemotion: true`, `localCommitGpuPrepEnabled: false`)
- **Physical margins:** `1,024 m` preload / `2,048 m` retain
- **Provisional zoom bounds:** `localMinZoom = 0.25`, `localMaxZoom = 16.0` (test `0.25`, `0.35`, and `0.50` interactively)
- **CPU/BVH memory cap:** `1,536 MiB` desktop default (`512 MiB` / `48` tiles max inactive LRU cache)

---

## 6. Reproducible Owner Hardware Benchmark Commands

Every CLI flag below is validated by unit tests against `parseLocalStreamingBenchmarkCli()` (`benchmarks/localSingleResStreamingRunner.ts`) and `parseHierarchicalBenchmarkCli()` (`benchmarks/hierarchicalStreamingRunner.ts`). In **PowerShell**, wrap comma-separated `--key=value` arguments in single quotes (`'...'`) and use backticks (`` ` ``) for line continuation so PowerShell does not split comma lists into separate arguments.

### 6.1 Primary `1,024 m` Local Single-Resolution Baseline (Full Twente, Foliage On + Off)

**PowerShell (Windows):**
```powershell
npx tsx benchmarks/localSingleResStreamingRunner.ts `
  '--mosaic=data/osm/twente-full-1024m-foliage-fix/mosaic.json' `
  '--tile-size=1024' `
  '--variants=local_legacy_single_res,local_single_res,local_single_res_gpu_prep' `
  '--scenarios=all' `
  '--foliage=both' `
  '--viewport=1920x1080' `
  '--preload-meters=1024' `
  '--retain-meters=2048' `
  '--local-min-zoom=0.25' `
  '--local-max-zoom=16' `
  '--budget-mib=1536' `
  '--pressure-budget-mib=256' `
  '--output=benchmarks/results/tkt042-hw-twente-1024m.json' `
  '--markdown=benchmarks/results/tkt042-hw-twente-1024m.md'
```

**Bash (Linux/macOS):**
```bash
npm run bench:local-streaming -- \
  --mosaic=data/osm/twente-full-1024m-foliage-fix/mosaic.json \
  --tile-size=1024 \
  --variants=local_legacy_single_res,local_single_res,local_single_res_gpu_prep \
  --scenarios=all \
  --foliage=both \
  --viewport=1920x1080 \
  --preload-meters=1024 \
  --retain-meters=2048 \
  --local-min-zoom=0.25 \
  --local-max-zoom=16 \
  --budget-mib=1536 \
  --pressure-budget-mib=256 \
  --output=benchmarks/results/tkt042-hw-twente-1024m.json \
  --markdown=benchmarks/results/tkt042-hw-twente-1024m.md
```

### 6.2 Fixed `2,048 m` and `4,096 m` Local Comparison (Against Hierarchical Descriptor)

**PowerShell (Windows):**
```powershell
# Fixed 2,048 m via existing hierarchical descriptor (verifies zero resolution switching):
npx tsx benchmarks/localSingleResStreamingRunner.ts `
  '--descriptor=data/osm/twente-full-hierarchical.json' `
  '--tile-size=2048' `
  '--variants=local_legacy_single_res,local_single_res,local_single_res_gpu_prep' `
  '--foliage=on' `
  '--viewport=1920x1080' `
  '--preload-meters=1024' `
  '--retain-meters=2048' `
  '--local-min-zoom=0.25' `
  '--budget-mib=1536' `
  '--pressure-budget-mib=256' `
  '--output=benchmarks/results/tkt042-hw-twente-2048m.json' `
  '--markdown=benchmarks/results/tkt042-hw-twente-2048m.md'

# Fixed 4,096 m via existing hierarchical descriptor:
npx tsx benchmarks/localSingleResStreamingRunner.ts `
  '--descriptor=data/osm/twente-full-hierarchical.json' `
  '--tile-size=4096' `
  '--variants=local_legacy_single_res,local_single_res,local_single_res_gpu_prep' `
  '--foliage=on' `
  '--viewport=1920x1080' `
  '--preload-meters=1024' `
  '--retain-meters=2048' `
  '--local-min-zoom=0.25' `
  '--budget-mib=1536' `
  '--pressure-budget-mib=256' `
  '--output=benchmarks/results/tkt042-hw-twente-4096m.json' `
  '--markdown=benchmarks/results/tkt042-hw-twente-4096m.md'
```

**Bash (Linux/macOS):**
```bash
npm run bench:local-streaming -- \
  --descriptor=data/osm/twente-full-hierarchical.json \
  --tile-size=2048 \
  --variants=local_legacy_single_res,local_single_res,local_single_res_gpu_prep \
  --foliage=on \
  --viewport=1920x1080 \
  --preload-meters=1024 \
  --retain-meters=2048 \
  --local-min-zoom=0.25 \
  --budget-mib=1536 \
  --pressure-budget-mib=256 \
  --output=benchmarks/results/tkt042-hw-twente-2048m.json \
  --markdown=benchmarks/results/tkt042-hw-twente-2048m.md
```

### 6.3 Zoom-Out Floor Sensitivity Check (`localMinZoom = 0.35` at `2560×1440`)

**PowerShell (Windows):**
```powershell
npx tsx benchmarks/localSingleResStreamingRunner.ts `
  '--mosaic=data/osm/twente-full-1024m-foliage-fix/mosaic.json' `
  '--variants=local_single_res' `
  '--scenarios=bounded_zoom,cold_pan_boundaries,budget_pressure' `
  '--viewport=2560x1440' `
  '--local-min-zoom=0.35' `
  '--pressure-budget-mib=256' `
  '--output=benchmarks/results/tkt042-hw-twente-1024m-z035-1440p.json' `
  '--markdown=benchmarks/results/tkt042-hw-twente-1024m-z035-1440p.md'
```

**Bash (Linux/macOS):**
```bash
npm run bench:local-streaming -- \
  --mosaic=data/osm/twente-full-1024m-foliage-fix/mosaic.json \
  --variants=local_single_res \
  --scenarios=bounded_zoom,cold_pan_boundaries,budget_pressure \
  --viewport=2560x1440 \
  --local-min-zoom=0.35 \
  --pressure-budget-mib=256 \
  --output=benchmarks/results/tkt042-hw-twente-1024m-z035-1440p.json \
  --markdown=benchmarks/results/tkt042-hw-twente-1024m-z035-1440p.md
```

### 6.4 Reference Hierarchical Mode Regression Check (`bench:hierarchical-streaming`)

*Note: `benchmarks/hierarchicalStreamingRunner.ts` uses `--out=`, `--markdown-out=`, and `--budget-mb=` (no `--viewport=` flag; it runs its built-in reference viewport).*

**PowerShell (Windows):**
```powershell
npx tsx benchmarks/hierarchicalStreamingRunner.ts `
  '--descriptor=data/osm/twente-full-hierarchical.json' `
  '--variants=f2_combined' `
  '--foliage=on' `
  '--budget-mb=1536' `
  '--out=benchmarks/results/tkt042-hw-hierarchical-ref.json' `
  '--markdown-out=benchmarks/results/tkt042-hw-hierarchical-ref.md'
```

**Bash (Linux/macOS):**
```bash
npm run bench:hierarchical-streaming -- \
  --descriptor=data/osm/twente-full-hierarchical.json \
  --variants=f2_combined \
  --foliage=on \
  --budget-mb=1536 \
  --out=benchmarks/results/tkt042-hw-hierarchical-ref.json \
  --markdown-out=benchmarks/results/tkt042-hw-hierarchical-ref.md
```

### 6.5 Interactive Local Mode Browser QA URLs
With the server serving either `twente-full-1024m-foliage-fix/mosaic.json` or `twente-full-hierarchical.json`:
- `http://localhost:3000/?streamingMode=local&localTileSize=1024&streamingVariant=local_single_res&localMinZoom=0.25&localPreloadMeters=1024&localRetainMeters=2048`
- Compare against opt-in GPU prep: append `&localGpuPrep=1`
- Compare against hierarchical reference: `http://localhost:3000/?streamingMode=hierarchical&streamingVariant=f2_combined`

---

## 7. Sandbox Automated Verification Summary

| Command | Result | Notes |
| --- | --- | --- |
| `npx tsx --test src/world/LocalSingleResolutionStreaming.test.ts` | **14 / 14 pass** | Presets, URL parsing, zoom policy, zero other-res requests, LRU cache, impossible-budget protection, oversized payload & cancellation, frame-budgeted retained worker job completion + active priority + rapid reversal, peak memory/queue telemetry & distinct budget outcomes, strict scenario `passed`/`failed`/`inconclusive` validation, CLI parser validation for both runners, HTTP 503 failure & `retryFailedTiles()`, opt-in GPU prep, picking/theme parity at 1024/2048/4096 m, hierarchical regression |
| Targeted 13-file streaming/tiling/foliage/camera/workspace regression suite (`--test-concurrency=1`) | **88 / 88 pass (0 fail, 0 skip)** | `LocalSingleResolutionStreaming`, `HierarchicalTileStreaming`, `FrameBudgetedStreaming`, `StreamingThroughputAndLatency` (incl. Playwright Web Worker E2E), `StreamingFluidityProfiling`, `NonBlockingTilePreparation`, `TilingM2aStreaming`, `TilingM2bLifecycleValidation`, `Tiling031RuntimeEfficiency`, `FoliageLodOptimization`, `RegionalMosaicIdentityAndZoomPolicy`, `BenchmarkInfrastructure`, `WorkspaceUiAndSearch` (incl. Playwright E2E) |
| `npm test` (complete repository suite, post-fix) | **542 tests across 53 suites: 530 passed, 9 failed, 3 skipped** (`530 + 9 + 3 = 542`) | Zero streaming, tiling, foliage, camera, benchmark, or UI failures. All **9** failures are pre-existing unrelated road/railway geometry tests left unsuppressed (`ElevationAndZIndex.test.ts`: 1, `JunctionAndTopology.test.ts`: 4, `PlanarAndRoadSpatialIndex.test.ts`: 1, `RailwayNetworkTopology.test.ts`: 1, `RoadNetworkTopology.test.ts`: 2) |
| `npm run bench:local-streaming -- --synthetic --allow-software --quick --output=benchmarks/results/tkt042-synthetic-baseline.json --markdown=benchmarks/results/tkt042-synthetic-baseline.md` | **27 / 27 passed, 0 failed, 0 inconclusive** | Headless SwiftShader synthetic 8×8 multi-shard mosaic; `0/27` off-resolution requests / resolution switches; verified real memory pressure at `0.5 MiB` cap (`-51.7%` peak CPU/BVH in `local_single_res`), LRU reuse (`-50%` cold fetches on reversal/revisit), peak memory/queue residency, and HTTP 503 retry recovery |
| `npm run docs:api` | **Pass (0 errors, 5 pre-existing warnings)** | Regenerated TypeDoc API documentation |
| `npm run lint` & `npm run build` | **Pass (0 errors)** | Verified clean TypeScript + Vite production bundle |

---

## 8. Owner hardware validation and acceptance — 2026-12-12

**Decision: TKT-042 closed.** The owner reports that local navigation feels good and FPS is high, and explicitly accepts the baseline. This is owner interactive acceptance, not a separately recorded exhaustive visual checklist.

Owner-supplied hardware JSON and Markdown (`tkt042-hardware.json`, `tkt042-hardware.md`, generated 2026-12-12T15:35:27.372Z) were reviewed against the synthetic baseline and runner at implementation commit `2a681c8`. Real full-Twente foliage-fix mosaic, 48×40 = 1,920 tiles (1,609 non-empty), fixed 1,024 m, RTX 4060 Ti via ANGLE D3D11, 1920×1080 DPR 1, daylight, foliage on, 1,024/2,048 m physical preload/retain margins, provisional 0.25–16 zoom, 1,536 MiB accounted budget (256 MiB pressure case). **24/27 passed, 0 failed, 3 inconclusive**, all three inconclusive runs being warm pans with six completed tile fetches each. All runs reached visible coverage readiness and reported zero resolution switches/off-resolution requests. Raw owner files were supplied in the review conversation; the following is a summarized record, not a claim that those raw files were committed.

| Metric / scenario | Legacy | Local | Local + GPU prep |
| --- | ---: | ---: | ---: |
| Cold pan maximum frame (ms) | 83.4 | 16.8 | 16.8 |
| Bounded zoom maximum frame (ms) | 33.3 | 33.3 | 16.8 |
| Distant jump readiness (ms) | 370.1 | 275.9 | 1,220.3 |
| Bounded zoom final coverage readiness (ms) | 318.8 | 281.3 | 1,987.6 |
| Failure retry readiness (ms) | 285.5 | 338.3 | 1,185.0 |
| Rapid reversal completed fetches | 36 | 24 | 24 |
| Eviction/revisit completed fetches | 40 | 32 | 32 |
| Pressure peak accounted CPU/BVH (MiB) | 330.64 | 275.56 | 275.56 |
| Pressure end accounted CPU/BVH (MiB) | 322.95 | 255.90 | 255.90 |

Under the 256 MiB pressure scenario the new local variant recorded 22 budget-enforcement evictions, 154 pressure events and zero impossible-budget exceptions, ending below the cap with coverage ready. This is a soft policy with transient overshoot, not a hard process-memory cap. Normal cache reuse trades higher retained memory for fewer repeated fetches; GPU memory is estimated, not measured VRAM.

Retain `local_single_res` with `localCommitGpuPrepEnabled: false` as the accepted **provisional local preset**, not a change to the application's existing auto/hierarchical default. Offscreen GPU prep improved the sampled zoom maximum but materially increased destination and recovery latency; retain opt-in A/B capability for later larger-tile/dynamic-workload evaluation. Do not remove the hierarchy or change the bake.

Evidence limitations accepted for this milestone: ~60 Hz benchmark cadence, single runs with short frame samples, warm-pan design inconclusive, bounded zoom ends at nonidentical poses, nominal visible-world dimensions not proof of actual loaded geometry, worst-case dense urban and dynamic workloads not established. No 144 FPS guarantee. Foliage-off, fixed 2,048/4,096 m and hierarchical-lock/reference hardware comparisons not executed in this owner run; not required for this closure. Final tile granularity, local zoom limits (including a candidate 0.5 minimum), resource defaults and gameplay headroom remain TKT-045 decisions. Nine pre-existing road/rail test failures remain documented. No further TKT-042 optimization requested.

### Exact successful owner command (PowerShell)

The prior `npm run ... --` invocation swallowed flags in the owner's npm 11.4.2 / PowerShell environment. Invoke the runner directly instead; parser tests alone do not verify shell forwarding.

```powershell
npx tsx benchmarks/localSingleResStreamingRunner.ts `
  '--mosaic=data/osm/twente-full-1024m-foliage-fix/mosaic.json' `
  '--variants=local_legacy_single_res,local_single_res,local_single_res_gpu_prep' `
  '--foliage=on' `
  '--viewport=1920x1080' `
  '--local-min-zoom=0.25' `
  '--local-max-zoom=16' `
  '--budget-mib=1536' `
  '--pressure-budget-mib=256' `
  '--output=benchmarks/results/tkt042-hardware.json' `
  '--markdown=benchmarks/results/tkt042-hardware.md'
```

Next recommended work: [TKT-043](../../tickets/TKT-043-regional-vector-map.md), regional vector map. No successor implementation is authorized by this closure alone.
