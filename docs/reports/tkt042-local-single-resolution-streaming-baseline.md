# TKT-042 Local Single-Resolution Streaming Baseline Report

- **Date:** 2026-12-12
- **Ticket:** [TKT-042](../../tickets/TKT-042-local-single-resolution-streaming-baseline.md) (`in_progress` — sandbox verification complete; owner hardware GPU run & visual acceptance pending)
- **ADR:** [ADR-0018](../decisions/ADR-0018-local-single-resolution-streaming-baseline.md)
- **Synthetic Machine-Readable Artifacts:**
  - [`benchmarks/results/tkt042-synthetic-baseline.json`](../../benchmarks/results/tkt042-synthetic-baseline.json)
  - [`benchmarks/results/tkt042-synthetic-baseline.md`](../../benchmarks/results/tkt042-synthetic-baseline.md)

> **Evidence boundary notice:** Real Twente `OSMTILE1` mosaics and hardware GPUs are not present in the sandbox environment. Every benchmark figure below was measured on a deterministic synthetic 8×8 multi-shard `1,024 m` SQLite mosaic under headless **SwiftShader** software WebGL. These numbers validate pipeline correctness, bounded memory, LRU reuse, failure recovery, and relative behavioral differences; **they are NOT hardware GPU performance evidence or owner visual acceptance.**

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
| Resident memory enforcement (`enforceResourceBudgets()`) | `TileStreamManager.ts` (formerly `if (!this.hierarchy) return;`) | **Useful — coupled to hierarchy** | **Adapted:** Enabled in single-res via `singleResolutionResourceBudgetsEnabled`; evicts LRU cache → non-visible preloads → flushes deferred disposals; protects visible tiles & surfaces impossible-budget state without deadlock |
| Inactive LRU tile cache (`cached_inactive` demotion & reattach) | `TileStreamManager.ts` (`evaluateLevelForViewport`, `startWorkerDecodeForRetrievedTile`) | **Useful — coupled to hierarchy** | **Adapted:** Enabled in explicit `local_single_resolution` / `local_single_res` via `localInactiveCacheEnabled`; cuts revisit/reversal cold fetches by 50% in synthetic harness while preserving legacy `'auto'` eviction test contracts |
| Running-worker-job retention on demotion (`retainRunningWorkerJobOnDemotion`) | `TileStreamManager.ts` (`evaluateLevelForViewport`, worker completion handler) | **Useful — coupled + latent bug** | **Adapted & fixed:** Enabled when `isSingleResInactiveCacheActive()`; fixed pre-existing stranding bug where retained `'decoding'` tiles failed `record.state === 'unloaded'` on completion and omitted `placementMode: 'study-world-mesh-offset'` |
| Speculative preload backpressure (`speculativeBackpressureActive`), `maxPendingDecodedBytes`, `maxCommitBudgetMsPerFrame` | `TileStreamManager.ts` (`evaluateLevelForViewport`, `pumpHttpFetchQueue`, `pumpWorkerPreparationQueue`, `tick`) | **Useful — coupled to hierarchy** | **Adapted:** Enforced in single-res when `singleResolutionResourceBudgetsEnabled` is true so tight budgets suppress speculative preloads while admitting visible tiles |
| Physical preload/retain margins in meters (`preloadMarginMeters` / `retainMarginMeters`) | `TileStreamManager.ts` (`getMarginMetersForLevel`) | **Useful — coupled to hierarchy** | **Adapted:** Supported natively in single-res (`1,024 m` preload / `2,048 m` retain baseline) |
| Unified resource accounting (`computeHierarchicalResourceAccounting()`) | `TileStreamManager.ts` (`getDiagnostics`) | **Useful — hidden under `diagnostics.hierarchical`** | **Adapted:** Always populated at top-level `diagnostics.resources` + new `diagnostics.localStreaming` (`LocalStreamingDiagnosticsSnapshot`) |
| Camera zoom propagation inside `updateViewport()` | `TileStreamManager.ts` (`updateViewport`) | **Useful — coupled to hierarchy** | **Adapted:** Propagates `viewport.cameraZoom` into `applyCameraZoomWithoutResolutionEval()` even when `!this.hierarchy` so foliage LOD & railway zoom update cleanly during bounded local zoom |
| Failed-tile retention & explicit recovery (`retryFailedTiles()`) | `TileStreamManager.ts` (`evaluateLevelForViewport`) | **Latent single-res bug** | **Fixed:** In single-res (`!this.hierarchy`), `'error'` tiles are no longer re-queued at 60 Hz on every `updateViewport()` call; they stay surfaced until `retryFailedTiles()` is called or the tile leaves `keepSet` (preserving hierarchical retry contract in `HierarchicalTileStreaming.test.ts`) |
| Offscreen 1×1 `WebGLRenderTarget` incremental GPU upload (`IncrementalGpuPreparer`) | `IncrementalGpuPreparer.ts`, `TileStreamManager.ts` | **Reassessed** | **Opt-in (`localCommitGpuPrepEnabled: false` default in `local_single_res`; `true` in `local_single_res_gpu_prep`)** — see Section 3 |
| Scale/hysteresis band selection, transition debounce, atomic cross-resolution swap, predictive cross-resolution prewarming, reserved destination slots, transition critical-path blockers | `HierarchicalResolutionPolicy.ts`, `TileStreamManager.ts` | **Hierarchy-only** | **Retained for reference mode only;** completely inactive when `streamingMode: 'local_single_resolution'` (`this.hierarchy = null`) |

---

## 2. Synthetic Baseline Comparison (Headless SwiftShader — 8×8 Multi-Shard `1,024 m`)

**Test configuration:**
- **Dataset:** Ephemeral synthetic 8×8 (`64` tiles, `4` shards of 4×4, `1,024 m`, real SQLite + deflate + `OSMTILE1` v1 + BVH + 48 instanced trees/tile)
- **Physical margins:** `1,024 m` preload / `2,048 m` retain | **Local zoom bounds:** `0.25 – 16.0`
- **CPU/BVH budget:** `1,536 MiB` (`16 MiB` for `budget_pressure`) | **Viewport:** `1280×720` @ DPR `1` | **Theme:** `daylight` | **Foliage:** `on`
- **WebGL backend:** `ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)` — **software rasterizer**
- **HTTP cache policy in benchmark server:** `Cache-Control: no-store` forced per response so variants and sequential scenarios cannot inherit Blink immutable HTTP cache hits.

| Variant | Scenario | Frame p50 / p95 / p99 / max (ms) | Vis-Cov Ready (ms) | Cold Fetch / Attach | Evict / Cancel | Cache Hit / Evict | CPU/BVH (MiB, measured) | Est. GPU (MiB, est.) | Def Disp (MiB) | Res Switches |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `local_legacy_single_res` | `stationary` | 100.3 / 183.3 / 183.3 / 183.3 | 0.0 (ready) | 0 / 0 | 0 / 0 | 0 / 0 | 0.5 | 0.4 | 0.0 | 0 |
| `local_legacy_single_res` | `warm_pan` | 99.9 / 155.0 / 190.9 / 199.9 | 0.1 (ready) | 0 / 0 | 0 / 0 | 0 / 0 | 0.5 | 0.4 | 0.0 | 0 |
| `local_legacy_single_res` | `cold_pan_boundaries` | 83.3 / 116.7 / 116.7 / 116.7 | 0.1 (ready) | 12 / 12 | 12 / 0 | 0 / 0 | 0.6 | 0.5 | 0.1 | 0 |
| `local_legacy_single_res` | `bounded_zoom` | 100.0 / 200.0 / 200.0 / 200.0 | 0.2 (ready) | 36 / 13 | 3 / 31 | 0 / 0 | 0.8 | 0.6 | 0.0 | 0 |
| `local_legacy_single_res` | `distant_jump` | 83.3 / 98.4 / 99.8 / 100.1 | 278.5 (ready) | 6 / 6 | 14 / 0 | 0 / 0 | 0.6 | 0.5 | 0.3 | 0 |
| `local_legacy_single_res` | `rapid_reversal` | 83.2 / 100.1 / 140.0 / 150.0 | 0.3 (ready) | 24 / 24 | 20 / 0 | 0 / 0 | 0.7 | 0.6 | 0.1 | 0 |
| `local_legacy_single_res` | `eviction_revisit` | 96.1 / 100.0 / 100.0 / 100.0 | 318.6 (ready) | 28 / 22 | 24 / 0 | 0 / 0 | 0.9 | 0.6 | 0.3 | 0 |
| `local_legacy_single_res` | `failure_retry` | 83.4 / 110.0 / 115.3 / 116.6 | 183.5 (ready, 6 err → recovered) | 6 / 6 | 14 / 0 | 0 / 0 | 0.5 | 0.4 | 0.2 | 0 |
| `local_legacy_single_res` | `budget_pressure` | 83.3 / 149.9 / 150.0 / 150.0 | 0.1 (ready) | 28 / 28 | 12 / 0 | 0 / 0 | 1.0 | 0.8 | 0.1 | 0 |
| `local_single_res` | `stationary` | 99.9 / 149.2 / 149.8 / 150.0 | 0.0 (ready) | 0 / 0 | 0 / 0 | 0 / 0 | 0.5 | 0.4 | 0.0 | 0 |
| `local_single_res` | `warm_pan` | 83.3 / 118.0 / 139.8 / 145.2 | 0.1 (ready) | 0 / 0 | 0 / 0 | 0 / 0 | 0.5 | 0.4 | 0.0 | 0 |
| `local_single_res` | `cold_pan_boundaries` | 83.4 / 101.7 / 113.6 / 116.6 | 0.3 (ready) | 12 / 12 | 0 / 0 | 0 / 0 | 0.8 | 0.6 | 0.0 | 0 |
| `local_single_res` | `bounded_zoom` | 83.3 / 125.0 / 145.0 / 150.0 | 0.3 (ready) | 36 / 17 | 0 / 26 | **5** / 0 | 0.9 | 0.7 | 0.0 | 0 |
| `local_single_res` | `distant_jump` | 100.0 / 100.0 / 100.0 / 100.0 | 288.4 (ready) | 8 / 7 | 0 / 0 | **2** / 0 | 1.1 | 0.9 | 0.0 | 0 |
| `local_single_res` | `rapid_reversal` | 83.4 / 166.6 / 166.7 / 166.7 | 0.1 (ready) | **12 / 12** | 0 / 0 | **8** / 0 | 0.8 | 0.6 | 0.0 | 0 |
| `local_single_res` | `eviction_revisit` | 100.0 / 162.4 / 192.4 / 199.9 | **277.2** (ready) | **14 / 14** | 0 / 0 | **14** / 0 | 0.8 | 0.7 | 0.0 | 0 |
| `local_single_res` | `failure_retry` | 83.2 / 83.4 / 83.4 / 83.4 | **168.1** (ready, 6 err → recovered) | 6 / 6 | 0 / 0 | 0 / 0 | 0.7 | 0.5 | 0.0 | 0 |
| `local_single_res` | `budget_pressure` | 83.3 / 133.4 / 146.8 / 150.1 | 0.2 (ready) | 28 / 28 | 0 / 0 | 0 / 0 | 1.2 | 0.9 | 0.0 | 0 |
| `local_single_res_gpu_prep` | `stationary` | 83.3 / 168.4 / 180.4 / 183.4 | 0.0 (ready) | 0 / 0 | 0 / 0 | 0 / 0 | 0.5 | 0.4 | 0.0 | 0 |
| `local_single_res_gpu_prep` | `warm_pan` | 83.3 / 139.6 / 148.0 / 150.1 | 2.2 (ready) | 0 / 0 | 0 / 0 | 0 / 0 | 0.7 | 0.6 | 0.0 | 0 |
| `local_single_res_gpu_prep` | `cold_pan_boundaries` | 100.0 / 149.9 / 150.0 / 150.0 | 0.1 (ready) | 12 / 6 | 0 / 0 | 0 / 0 | 0.8 | 0.6 | 0.0 | 0 |
| `local_single_res_gpu_prep` | `bounded_zoom` | 75.0 / 121.6 / 150.0 / 150.0 | 1479.7 (ready) | 48 / 28 | 0 / 28 | 6 / 0 | 1.3 | 1.0 | 0.0 | 0 |
| `local_single_res_gpu_prep` | `distant_jump` | 91.7 / 135.1 / 147.0 / 150.0 | 1020.0 (ready) | 6 / 6 | 0 / 0 | 0 / 0 | 0.7 | 0.5 | 0.0 | 0 |
| `local_single_res_gpu_prep` | `rapid_reversal` | 83.2 / 133.4 / 159.7 / 166.7 | 0.1 (ready) | 12 / 9 | 0 / 0 | 12 / 0 | 0.8 | 0.6 | 0.0 | 0 |
| `local_single_res_gpu_prep` | `eviction_revisit` | 83.3 / 118.3 / 143.7 / 150.0 | 206.6 (ready) | 14 / 13 | 0 / 0 | 14 / 0 | 0.8 | 0.7 | 0.0 | 0 |
| `local_single_res_gpu_prep` | `failure_retry` | 116.7 / 211.5 / 255.6 / 266.6 | 1067.2 (ready, 6 err → recovered) | 6 / 6 | 0 / 0 | 0 / 0 | 0.7 | 0.5 | 0.0 | 0 |
| `local_single_res_gpu_prep` | `budget_pressure` | 66.7 / 113.4 / 142.0 / 150.0 | 0.1 (ready) | 28 / 18 | 0 / 1 | 0 / 0 | 1.2 | 0.9 | 0.0 | 0 |

### Key Synthetic Observations
1. **Zero resolution switches (`0/27`):** `bounded_zoom` swept across the full local range (`0.25 – 3.2 px/m`) with zero resolution switches and zero off-resolution HTTP requests.
2. **LRU reuse halves redundant network/decode churn:** On `rapid_reversal`, `local_single_res` executed `12` cold fetches (`8` cache hits, `0` evictions) vs `24` cold fetches (`0` cache hits, `20` evictions) in `local_legacy_single_res`. On `eviction_revisit`, `local_single_res` executed `14` cold fetches (`14` cache hits) vs `28` cold fetches (`24` evictions) in `local_legacy_single_res`.
3. **Deterministic failure surfacing & recovery:** On `failure_retry`, all 3 variants cleanly surfaced `6` failed tiles under injected HTTP 503 and recovered `100%` visible coverage via `retryM2aFailedTiles()` (`failedVisibleTiles === 0`).
4. **Accounting transparency:** `CPU/BVH` and `Def Disp` columns are measured from tracked `BufferGeometry` / `InstancedMesh` / BVH typed arrays; `Est. GPU` is an explicit estimate (`estimatedGpuBytes`) because WebGL2 does not expose driver VRAM allocations directly.

---

## 3. Reassessment of Offscreen GPU Pre-Upload (`localCommitGpuPrepEnabled`)

- **Default in `local_single_res`:** `false` (off).
- **Opt-in A/B variant:** `local_single_res_gpu_prep` (`localCommitGpuPrepEnabled: true`).
- **Evidence & engineering judgment:** Unlike atomic hierarchical swaps (where an entire new resolution set must upload offscreen before flipping visibility in one frame), incremental local single-resolution streaming attaches individual tiles as they arrive under the shared `2.0 ms` scheduler budget. Under synthetic SwiftShader, routing local active tiles through `IncrementalGpuPreparer` added `+731.6 ms` visible-coverage latency on `distant_jump` (`288.4 ms → 1,020.0 ms`) and `+899.1 ms` on `failure_retry` (`168.1 ms → 1,067.2 ms`). On real hardware GPUs with heavy dense Twente tiles (`1,024 m` urban cores or `2,048 m` / `4,096 m` comparison runs), offscreen upload slicing could still smooth main-thread `gl.bufferData` spikes — therefore both paths are benchmarked side-by-side by default in `npm run bench:local-streaming`.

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

Execute these commands on the project owner's local Windows/Linux workstation with hardware WebGL2 GPU (RTX 4060 Ti) and real Twente mosaics:

### 6.1 Primary `1,024 m` Local Single-Resolution Baseline (Full Twente, Foliage On + Off)
```bash
npm run bench:local-streaming -- \
  --mosaic=data/osm/twente-full-1024m-foliage-fix/mosaic.json \
  --variants=local_legacy_single_res,local_single_res,local_single_res_gpu_prep \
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

### 6.2 Fixed `2,048 m` and `4,096 m` Local Comparison (Against Hierarchical Descriptor or Direct Mosaics)
```bash
# Fixed 2,048 m via existing hierarchical descriptor (verifies zero resolution switching):
npm run bench:local-streaming -- \
  --descriptor=data/osm/twente-full-hierarchical.json \
  --tile-size=2048 \
  --variants=local_legacy_single_res,local_single_res,local_single_res_gpu_prep \
  --foliage=on \
  --viewport=1920x1080 \
  --preload-meters=1024 \
  --retain-meters=2048 \
  --local-min-zoom=0.25 \
  --output=benchmarks/results/tkt042-hw-twente-2048m.json \
  --markdown=benchmarks/results/tkt042-hw-twente-2048m.md

# Fixed 4,096 m via existing hierarchical descriptor:
npm run bench:local-streaming -- \
  --descriptor=data/osm/twente-full-hierarchical.json \
  --tile-size=4096 \
  --variants=local_legacy_single_res,local_single_res,local_single_res_gpu_prep \
  --foliage=on \
  --viewport=1920x1080 \
  --preload-meters=1024 \
  --retain-meters=2048 \
  --local-min-zoom=0.25 \
  --output=benchmarks/results/tkt042-hw-twente-4096m.json \
  --markdown=benchmarks/results/tkt042-hw-twente-4096m.md
```

### 6.3 Zoom-Out Floor Sensitivity Check (`localMinZoom = 0.35` / `0.50` at `1920×1080` & `2560×1440`)
```bash
npm run bench:local-streaming -- \
  --mosaic=data/osm/twente-full-1024m-foliage-fix/mosaic.json \
  --variants=local_single_res \
  --scenarios=bounded_zoom,cold_pan_boundaries,budget_pressure \
  --viewport=2560x1440 \
  --local-min-zoom=0.35 \
  --output=benchmarks/results/tkt042-hw-twente-1024m-z035-1440p.json \
  --markdown=benchmarks/results/tkt042-hw-twente-1024m-z035-1440p.md
```

### 6.4 Reference Hierarchical Mode Regression Check (Existing F2 Runner)
```bash
npm run bench:hierarchical-streaming -- \
  --descriptor=data/osm/twente-full-hierarchical.json \
  --variants=f2_combined \
  --viewport=1920x1080 \
  --output=benchmarks/results/tkt042-hw-hierarchical-ref.json \
  --markdown=benchmarks/results/tkt042-hw-hierarchical-ref.md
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
| `npx tsx --test src/world/LocalSingleResolutionStreaming.test.ts` | **10 / 10 pass** | Presets, URL parsing, zoom policy, zero other-res requests, LRU cache, impossible-budget protection, oversized payload & cancellation, worker retention fix, HTTP 503 failure & `retryFailedTiles()`, opt-in GPU prep, picking/theme parity at 1024/2048/4096 m, hierarchical regression |
| Targeted streaming/tiling/foliage/camera regression suite (13 test files) | **65 / 65 pass** | Includes `LocalSingleResolutionStreaming`, `TilingFullTwenteScale`, `Tiling1024Experiment`, `TilingM2aStreaming`, `TilingM2bLifecycleValidation`, `TilingSeamValidation`, `HierarchicalTileStreaming`, `FrameBudgetedStreaming`, `StreamingThroughputAndLatency` (incl. Playwright Web Worker E2E), `StreamingFluidityProfiling`, `NonBlockingTilePreparation`, `FoliageLodOptimization`, `CameraZoomPolicy` |
| `npm test` (full repo) | **525 / 538 pass, 10 fail, 3 skipped** (pre-fix of `TilingFullTwenteScale.test.ts`; **9** unrelated pre-existing road/rail geometry failures remain untouched) | Fixed 3 pre-existing F2-migration test mocks (`FoliageLodOptimization.test.ts`, `StreamingFluidityProfiling.test.ts`, `TilingFullTwenteScale.test.ts`); 9 unrelated road/railway geometry failures in `ElevationAndZIndex`, `JunctionAndTopology`, `PlanarAndRoadSpatialIndex`, `RailwayNetworkTopology`, `RoadNetworkTopology` preserved and reported explicitly |
| `npm run bench:local-streaming -- --synthetic --allow-software --quick` | **27 / 27 runs pass** | Headless SwiftShader synthetic 8×8 multi-shard mosaic; 0 resolution switches; verified cold fetches, LRU reuse, failure surfacing & retry recovery |
| `npm run docs:api` | **Pass (0 errors)** | Regenerated TypeDoc API documentation |
| `npm run lint` & `npm run build` | **Pass (0 errors)** | Verified clean TypeScript + Vite production bundle |
