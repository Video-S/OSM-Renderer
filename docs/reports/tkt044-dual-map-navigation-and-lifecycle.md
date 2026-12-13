# TKT-044 — Dual-Map Navigation and Resource Lifecycle Report

- **Date:** 2026-12-13 (Owner-Accepted Closure)
- **Ticket:** [`tickets/TKT-044-dual-map-navigation-and-lifecycle.md`](../../tickets/TKT-044-dual-map-navigation-and-lifecycle.md) (`closed` — owner confirmed clean Windows `npm ci`, interactive visual QA incl. non-blocking panning, and `12/12` real-Twente RTX 4060 Ti benchmark at `1920 × 1080`)
- **ADR:** [`ADR-0020`](../decisions/ADR-0020-dual-map-navigation-and-resource-lifecycle.md)
- **Prerequisites:** `TKT-042` (`closed`, 2026-12-12) and `TKT-043` (`closed`, 2026-12-13)
- **Owner Hardware Benchmark Artifacts (`full_release` default, `1920 × 1080`):**
  - [`public/assets/aistudio/owner-tkt044-quiescence-full-release_762c969a.json`](../../public/assets/aistudio/owner-tkt044-quiescence-full-release_762c969a.json)
  - [`public/assets/aistudio/owner-tkt044-quiescence-full-release_03920033.md`](../../public/assets/aistudio/owner-tkt044-quiescence-full-release_03920033.md)

---

## 1. Implementation Summary

### 1.1 Cross-Platform Dependency Integrity (WP1)

- Regenerated `package-lock.json` (`lockfileVersion: 3`) with complete `linux-x64` and `win32-x64` optional native platform bindings across all 7 optional-dependency parent packages (`69` optional entries, `0` missing) including `rolldown`, `lightningcss`, `@tailwindcss/oxide`, and `esbuild`.
- Added automated lockfile verifier [`scripts/verify-lockfile-integrity.ts`](../../scripts/verify-lockfile-integrity.ts) wired as `npm run verify:lockfile`.
- **Verified platform install:** Clean Linux x64 installation (`npm ci --no-audit --no-fund`, `324` packages), `npm run verify:lockfile` (`11/11` native platform checks), and owner-confirmed clean native Windows `npm ci` (`2026-12-13`) all succeeded.
- `npm audit` retains the same 6 baseline advisories noted in `TKT-043` (baseline classification only; not an independent security audit).

### 1.2 Pure Dual-Map Navigation & Lifecycle Contract (WP2)

Created [`src/world/dualMap/DualMapNavigationContract.ts`](../../src/world/dualMap/DualMapNavigationContract.ts) independent of Three.js and OpenLayers object identity:

- **Exact coordinate handoff:** `utmToLocalWorldForOrigin` / `localWorldToUtmForOrigin` convert `EPSG:25832` UTM `(easting, northing)` ↔ Local 3D `(+X East, +Z South)` against any arbitrary local mosaic origin (`studyOriginEasting`, `studyOriginNorthing`).
- **Dataset & coverage validation:** `createLocalMosaicCoverageDescriptor` and `validateDestinationCompatibility` explicitly verify both `snapshotId` and `sourceSha256`, tile grid bounds (`minTx..maxTx`, `minTy..maxTy`), and manifest empty-tile records before committing a destination.
- **Destination-transition vs. continuous viewport-streaming separation:** `evaluateLocalTransitionReadinessStep` latches destination readiness once a destination is presented (`ready` or `valid_empty` with `>= 1` rendered frame). Subsequent ordinary local panning and zooming emit non-blocking `ContinuousViewportStreamingSnapshot` updates (`continuousStreaming`) and never re-open the full-screen destination overlay or regress `readinessStatus`.
- **State machine (`DualMapWorkspaceCoordinator`):** Manages monotonic `transitionId`, active mode (`local` | `regional`), independent saved cameras, explicit destination entry (overriding local coordinates without losing saved local zoom/azimuth), first-class `'snapshot_mismatch'` status with `rollbackLocalCamera` on rejected/cancelled destination entries, rapid-toggle cancellation, stale callback rejection, and transition history.
- **Opt-in warm payload cache (`DualMapBoundedWarmCache`):** Strictly bounded LRU cache of raw compressed `OSMTILE1` `ArrayBuffer` payloads (default `16` entries / `32 MiB`; zero GPU/Three.js/OpenLayers references) used only when `bounded_warm_cache` is explicitly selected (`?transitionPolicy=bounded_warm_cache`).
- **Simulation readiness boundary (`DualMapSimulationReadinessBoundary`):** Pure boundary decoupling geographic readiness (`ready` / `valid_empty`) from future authoritative colony simulation readiness so geographic geometry alone never grants gameplay interaction readiness, and map mode switches never advance, reset, or duplicate simulated state.

### 1.3 Integrated Dual-Map Workspace & Cleanup Hardening (WP3–WP4 + Correction Pass)

- **`src/App.tsx` (`DualMapWorkspaceShell`):** Mounts strictly one renderer at a time (`Local3DViewerApp` WebGL `<Canvas>` OR lazy-loaded `RegionalVectorMapView` OpenLayers Canvas2D). Keyed remounting per destination transition guarantees clean teardown of outgoing GPU/worker/DOM resources before activating the incoming view. Supports `M` keyboard toggle (suppressed inside inputs), `?transitionPolicy=full_release|bounded_warm_cache` (`full_release` default), and preserves all standalone diagnostic/benchmark URLs (`?view=regional-map`, `?view=local-standalone`, `?benchmark=1`, `?fixture=...`, `?m1a=1`, `?streamingMode=hierarchical`).
- **`src/app/App.tsx`:** Defaults to `local_single_resolution` (`1,024 m`, `minZoom = 0.25x`, `localCommitGpuPrepEnabled = false`) when `dualMapIntegrated = true`, adds top-right `Regional Map (M)` switcher, separates blocking destination-transition readiness (`ready`, `valid_empty`, `outside_coverage`, `snapshot_mismatch`, `failed`, `cancelled`) from non-blocking post-arrival continuous tile streaming (`onContinuousStreamingChange`), omits Retry on non-retryable `'snapshot_mismatch'`/`'outside_coverage'` states, exposes `getWebGlMemoryInfo()` and `getTileStreamDiagnostics()` on `window.__M21_LAB__`, and disposes `TileStreamManager` + clears scene/renderer refs on unmount.
- **`src/components/regionalMap/RegionalVectorMapView.tsx`:** Integrates dual-map switcher (`Local 3D` and `Enter Local 3D View Here`), camera restoration, and hardened unmount cleanup (`map.setTarget(undefined)` before `map.dispose()` plus `RegionalLayerLifecycle.dispose()`).
- **`src/scene/CameraController.tsx`:** Freezes frame-0 mount pose/frustum (`initialMountSpecRef`) so distant destination handoffs start directly at the target tile on frame 0 with zero intervening origin-tile downloads—and so subsequent sidebar resizes never overwrite interactive camera pan/rotate/zoom.
- **`src/world/tiling/TileStreamManager.ts`:** Aborts in-flight manifest fetches on `dispose()`, clears `onDiagnosticsChange` and `manifestPayload` on `dispose()`, exposes `evaluateViewportReadiness()`, and supports opt-in `warmPayloadCache`.
- **`src/world/regionalMap/RegionalLayerLifecycle.ts`:** Fixed abort-and-immediate-revisit race condition while preserving strict `maxConcurrentChunkLoads` concurrency enforcement via dedicated `activeFetchCount` tracking.
- **`benchmarks/dualMapLifecycleRunner.ts`:** Uses `window.__M21_LAB__.getTileStreamDiagnostics()` via `parseLocalStreamingDiagnosticsSnapshot` (missing/malformed diagnostics remain `null` with `diagnosticsAvailable: false`, never coerced to `0`), requires geographic readiness (`isTransitionGeographicallyReady`) on every benchmark transition, adds a **Dense Urban Regional-to-Local Lifecycle** scenario (`selectDenseUrbanDestination`) verifying dense `buildings_detail` chunk load, outgoing Regional 2D disposal, ordinary non-blocking local pan (`MutationObserver` confirming `dual-map-transition-overlay` never opens), outgoing Local 3D disposal, and post-zoom-out inactive detail chunk release to `0`, and separates destination-readiness timing from background preload completion by snapshotting `AtReadiness` tile counts immediately upon arrival and then running bounded stationary polling (`waitForStreamingQuiescence`, `50 ms` poll interval, `DEFAULT_STREAMING_QUIESCENCE_TIMEOUT_MS = 10_000 ms`, configurable via `--quiescence-timeout-ms=`) recorded separately as `streamingQuiescenceMs`.

---

## 2. Automated Verification Results (Sandbox — Linux x64, Synthetic Data)

> **Environment note:** All automated tests and benchmarks below ran on Linux x64 inside the build sandbox using synthetic fixtures and Chromium SwiftShader software WebGL. They do **not** substitute for Windows `npm ci`, real-Twente hardware benchmarking, or owner visual acceptance.

| Check | Command | Exit Code | Result |
|---|---|---:|---|
| Lockfile cross-platform check | `npm run verify:lockfile` | `0` | **PASS** (`lockfileVersion=3`, `7` optional parents, `69` optional entries, `11/11` `win32-x64` & `linux-x64` native checks passed) |
| Clean Linux install | `npm ci --no-audit --no-fund` | `0` | **PASS** (`324` packages installed cleanly on Linux x64) |
| TKT-044 unit & lifecycle suite | `npx tsx --test src/world/DualMapNavigationAndLifecycle.test.ts` | `0` | **PASS** (`19/19` passed, including destination-vs-streaming separation, snapshot-mismatch rollback, non-zero-coercing benchmark diagnostics, readiness gating, dense urban target selection, delayed/stuck stationary quiescence polling, and direct `--flag=value` CLI parsing) |
| Workspace UI & Search E2E | `npx tsx --test src/world/WorkspaceUiAndSearch.test.ts` | `0` | **PASS** (`3/3` passed, including integrated Local 3D `0.25x` clamp & reload/rotate/search E2E) |
| Regional Vector Map suite | `npx tsx --test src/world/RegionalVectorMap.test.ts` | `0` | **PASS** (`18/18` passed, confirming concurrency & abort-revisit parity; `40/40` combined across the 3 focused suites) |
| Full repository test suite | `npm test` | `1` | `579` total: **`567` passed**, **`9` failed** (all 9 are pre-existing legacy road/railway topology/geometry tests untouched by TKT-044: `ElevationAndZIndex.test.ts` [1], `JunctionAndTopology.test.ts` [4], `PlanarAndRoadSpatialIndex.test.ts` [1], `RailwayNetworkTopology.test.ts` [1], `RoadNetworkTopology.test.ts` [2]), **`3` skipped** (`299.6 s`). **Zero** TKT-042/043/044/workspace/tiling/streaming regressions. |
| TypeScript check | `npm run lint` (`tsc --noEmit`) | `0` | **PASS** (`0` errors) |
| Production build | `npm run build` | `0` | **PASS** |
| API documentation | `npm run docs:api` | `0` | **PASS** (`0` errors, `5` pre-existing warnings) |

---

## 3. Benchmark Results & Hardware Evidence

### 3.1 Final Owner Real-Twente Hardware Validation (RTX 4060 Ti, `1920 × 1080`, `full_release` Default — **12/12 PASSED**)

Executed by the project owner on `2026-12-13T19:21:43.085Z` (`public/assets/aistudio/owner-tkt044-quiescence-full-release_762c969a.json` / `_03920033.md`) against real Twente (`data/osm/twente-full-1024m-foliage-fix/mosaic.json` + `data/osm/regional-vector-map/twente-full-v12.rvmap.sqlite`) on **NVIDIA GeForce RTX 4060 Ti** (`ANGLE Direct3D11 vs_5_0 ps_5_0`, `isSoftwareWebGL: false`, `1920 × 1080`, `cyclesPerPolicy = 6`, `streamingQuiescenceTimeoutMs = 10,000`):

- **Policy Outcome (`full_release` retained as default):** **12 / 12 validation checks PASSED** (`0` failures, `0` external network requests, `0` console/page errors). `bounded_warm_cache` remains retained as an experimental opt-in alternative (`?transitionPolicy=bounded_warm_cache`) and was not included in this `1920 × 1080` hardware artifact.
- **Startup & Initial Switch:** Local 3D initial startup `2,388.55 ms` (`ready`, `16` loaded / `0` pending tiles, settled `133.82 MiB` / post-GC `124.78 MiB`, `142` WebGL geometries / `1` texture); initial switch to Regional 2D `434.72 ms` (`ready`, settled `139.66 MiB` / post-GC `126.47 MiB`).
- **Distant Destination Handoff (`345088, 5794816` → `322048, 5813760`, `tx_314_ty_5677`, `29,828.1 m`):**
  - Transition arrival: **`328.31 ms`** (`ready`, `0 m` arrival error), tiles at readiness: `10` loaded / `6` pending / `0` failed; stationary quiescence: **`58.49 ms`** (`16` loaded / `0` pending / `0` failed, `quiesced = true`); `16` requested tiles, **`0` intervening tiles**, transfer `3,449,299 B` (`3,368.5 KiB`), post-arrival frame pacing (`45` samples): avg `16.67 ms` / P50 `16.7 ms` / **P95 `16.7 ms`** / max `16.8 ms`, settled `202.44 MiB` / post-GC `102.75 MiB`, `102` geometries / `1` texture.
- **Dense Urban Regional-to-Local Lifecycle (`chunk 85:1414`, `35,500` detail features → `tx_341_ty_5658` `[349696, 5794304]`):**
  - Regional zoom (`2.5 m/px`): `2` loaded detail chunks (`90,204` features, `0` failed layers, settled `318.38 MiB` / post-GC `261.54 MiB`).
  - R→L direct entry: **`838.81 ms`** (`ready`, `0 m` error, readiness tiles `12/13` → `319.70 ms` quiescence to `25/0`, `0` intervening tiles, outgoing Regional disposed: `true`, `295` geometries / `1` texture, settled `350.61 MiB` / post-GC `340.37 MiB`).
  - Ordinary local pan (`1,086.1 m`): `ordinaryPanOverlayShown: false`, `ordinaryPanReadinessAfter: 'ready'`.
  - L→R return & post-zoom-out cleanup (`48 m/px`): `101.06 ms` (`ready`, outgoing Local disposed: `true`); **`0` detail chunks remaining**, `0` loaded chunks, `1` inactive release, settled `307.70 MiB` / post-GC `263.98 MiB`.
- **Rapid Toggle & Cancellation:** Final mode `local`, status `ready`, `0 m` arrival error, `2` cancelled transitions recorded, `1` mounted `<canvas>`, settled in **`272.53 ms`**.
- **6-Cycle Summary Metrics:**
  - Median L→R: **`115.33 ms`** (P95 `170.44 ms`) | Median R→L: **`397.10 ms`** (P95 `620.94 ms`)
  - Median Streaming Quiescence: **`63.87 ms`** (Max `123.11 ms`, Max readiness pending tiles `17`)
  - Peak Settled JS Heap: **`350.61 MiB`** | Peak Post-GC JS Heap: **`340.37 MiB`**
  - Steady-State Local Post-GC Drift (`Cycle 1 -> 6`): **`-9.35 MiB`** (`104.20 -> 94.85 MiB`) | Regional Post-GC Drift: **`+2.09 MiB`** (`114.06 -> 116.15 MiB`)
  - Avg Cycle Transfer: **`2,808.1 KiB`** (`2,875,486 B`)

| Cycle | Dest Tile | Readiness (R/L) | L→R (ms) | R→L (ms) | Err (m) | Readiness Tiles (L/P) | Quiescence (ms) | Final Tiles (L/P) | Local Req | Transfer (KiB) | Reg Post-GC (MiB) | Local Post-GC (MiB) | WebGL Geom/Tex | Post-Local P95 (ms) |
|---:|---|---|---:|---:|---:|---|---:|---|---:|---:|---:|---:|---|---:|
| 1 | `tx_314_ty_5677` | ready/ready | `64.00` | `270.69` | `0` | `9/7` | `52.69` | `16/0` | `16` | `3,906.4` | `114.06` | `104.20` | `102/1` | `16.80` |
| 2 | `tx_358_ty_5649` | ready/ready | `98.01` | `244.58` | `0` | `9/16` | `56.94` | `25/0` | `17` | `1,715.5` | `114.30` | `92.73` | `6/1` | `16.80` |
| 3 | `tx_314_ty_5677` | ready/ready | `78.01` | `277.17` | `0` | `9/7` | `68.15` | `16/0` | `15` | `3,889.2` | `114.41` | `104.52` | `102/1` | `16.75` |
| 4 | `tx_358_ty_5649` | ready/ready | `132.64` | `517.02` | `0` | `8/17` | `63.58` | `25/0` | `17` | `1,715.5` | `114.55` | `94.29` | `6/1` | `16.80` |
| 5 | `tx_314_ty_5677` | ready/ready | `174.76` | `648.20` | `0` | `10/6` | `123.11` | `16/0` | `16` | `3,906.4` | `116.02` | `106.15` | `102/1` | `16.70` |
| 6 | `tx_358_ty_5649` | ready/ready | `157.48` | `539.16` | `0` | `9/16` | `64.16` | `25/0` | `17` | `1,715.5` | `116.15` | `94.85` | `6/1` | `16.70` |

### 3.2 Historical Owner Real-Twente Hardware Validation (RTX 4060 Ti, `1280 × 720`, Pre-Quiescence-Fix Runner — **11/12**)

- **Environment & invocation note:** Owner ran the prior `npm run bench:dual-map -- ...` command on Windows PowerShell against real Twente (`twente-full-1024m-foliage-fix` + `twente-full-v12.rvmap.sqlite`) on an **RTX 4060 Ti**. Flag forwarding through `npm run bench:dual-map --` stripped/mangled arguments under PowerShell, reverting `--viewport` to default **`1280 × 720`**.
- **Recorded hardware outcome:** **11 / 12 checks passed** for **both** `full_release` and `bounded_warm_cache`, with zero renderer regressions and non-blocking ordinary panning confirmed interactively and in-runner.
- **Sole failed check (`zeroPendingTilesAfterSettledCycles` on Cycle 4):** Both policies failed solely on Cycle 4 (`8` loaded tiles, `1` pending tile, `0` failed tiles, successful geographic readiness), while all other cycles reported `9` loaded tiles and `0` pending tiles.
- **Root cause (benchmark race resolved in §3.1):** `TileStreamManager` settles destination geographic readiness once *visible* frustum tiles render (`8` visible tiles + 1 WebGL frame), while preload-margin tiles drain asynchronously (`8/17` readiness draining in `63.58 ms` to `25/0` in §3.1 Cycle 4). Separating `waitForStreamingQuiescence(...)` resolved the race without changing renderer behavior.

### 3.3 Synthetic Chromium Lifecycle Benchmark (Post-Quiescence Fix, SwiftShader)

Executed air-gapped in headless Chromium with **SwiftShader software WebGL** (`1280 × 720`, ephemeral synthetic 6×6 `OSMTILE1` mosaic + matching synthetic `RVMAP1` pack, `4` cycles per policy):

```bash
npx tsx benchmarks/dualMapLifecycleRunner.ts --synthetic --cycles=4
```

| Policy | Validation | Median L→R (ms) | Median R→L (ms) | Median Quiescence (ms) | Local Tiles | Intervening Tiles | Dense Urban Pan Overlay | Post-Zoom-Out Detail Chunks | Peak Post-GC JS Heap (MiB) |
|---|---|---:|---:|---:|---|---:|---|---:|---:|
| `full_release` (default) | **PASS (12/12)** | `1,346.2` | `2,039.19` | `0.04` | `9/0` | `0` | `false` (status `ready`) | `0` | `89.48` |
| `bounded_warm_cache` (opt-in) | **PASS (12/12)** | `1,584.28` | `1,854.28` | `0.02` | `9/0` | `0` | `false` (status `ready`) | `0` | `89.47` |

- **All 12 validation checks PASSED for both policies:** Destination-readiness timings remain uninflated (`waitUntilSettled` without quiescence wait), readiness tile counts (`AtReadiness`) are recorded separately from `streamingQuiescenceMs` (`waitForStreamingQuiescence` polling `getTileStreamDiagnostics()` while stationary up to `10,000 ms`), and both `zeroPendingTilesAfterSettledCycles` and `denseUrbanLifecycleAndInactiveCleanup` fail deterministically if pending work stalls past the timeout or produces missing diagnostics / `failedTiles > 0`.

---

## 4. Limitations and Measurement Boundaries

1. **JS heap & WebGL counters ≠ total OS/GPU memory proof:** Settled JS heap, diagnostic post-GC JS heap (`CDP HeapProfiler.collectGarbage`), and `gl.info.memory` (`geometries`, `textures`) verify JavaScript retention and tracked Three.js resource disposal, **not** total OS browser process or GPU driver memory reclamation.
2. **Experimental warm-cache hardware status:** The final `1920 × 1080` hardware benchmark artifact exercised `full_release` (retained as default); `bounded_warm_cache` remains an experimental opt-in alternative (`?transitionPolicy=bounded_warm_cache`) backed by synthetic `12/12` verification and the earlier `1280 × 720` RTX 4060 Ti run (`11/12` before the benchmark quiescence fix).
3. **Owner closure confirmations:** Clean Windows `npm ci`, final interactive visual acceptance (including non-blocking ordinary local navigation), and the `12/12` real-Twente RTX 4060 Ti benchmark at `1920 × 1080` were confirmed by the project owner on `2026-12-13`.

---

## 5. Reproducible Owner Verification Commands (PowerShell)

Run from the repository root on Windows PowerShell:

### 5.1 Dependency & Lockfile Verification

```powershell
npm ci
npm run verify:lockfile
```

### 5.2 Interactive Visual & Dual-Map Navigation QA on Real Twente

```powershell
Remove-Item Env:OVERIJSSEL_HIERARCHICAL_MOSAIC_PATH -ErrorAction SilentlyContinue
$env:OVERIJSSEL_REGIONAL_MOSAIC_PATH="data/osm/twente-full-1024m-foliage-fix/mosaic.json"
$env:OVERIJSSEL_REGIONAL_VECTOR_MAP_PATH="data/osm/regional-vector-map/twente-full-v12.rvmap.sqlite"
npm run dev
```

Suggested manual checks at `http://localhost:3000/` (and opt-in `http://localhost:3000/?transitionPolicy=bounded_warm_cache`):
- Verify Local 3D boots in bounded `local_single_resolution` (`0.25x` minZoom).
- Pan and zoom continuously across multiple tile boundaries in Local 3D and verify that the full-screen destination loading overlay **never** reappears during ordinary navigation.
- Switch Local ↔ Regional using both the top-right button and the `M` key; verify each view restores its own camera pose on ordinary return.
- In Regional 2D, zoom into a dense urban center (e.g., Enschede or Hengelo) so `buildings_detail` loads, select a location/feature, and click **Enter Local 3D View Here**; verify direct arrival with explicit transition overlay while loading, no origin detour, and non-blocking panning after arrival.
- Test clicking an out-of-coverage point outside the local mosaic grid and verify explicit error/return UI (without poisoning subsequent ordinary returns to Local 3D).
- Verify standalone entry points still open cleanly: `/?view=regional-map`, `/?view=local-standalone`, `/?streamingMode=hierarchical`.

### 5.3 Reproducible Real-Twente Dual-Map Lifecycle Benchmark (`full_release` Default & Optional Comparison)

Invoke `npx tsx` directly using `--flag=value` arguments so PowerShell does not drop or split forwarded npm flags:

Default policy verification (recommended):

```powershell
Remove-Item Env:OVERIJSSEL_HIERARCHICAL_MOSAIC_PATH -ErrorAction SilentlyContinue
npx tsx benchmarks/dualMapLifecycleRunner.ts --mosaic="data/osm/twente-full-1024m-foliage-fix/mosaic.json" --vector-pack="data/osm/regional-vector-map/twente-full-v12.rvmap.sqlite" --policy=full_release --cycles=6 --viewport=1920x1080 --output-json="benchmarks/results/owner-tkt044-quiescence-full-release.json" --output-md="benchmarks/results/owner-tkt044-quiescence-full-release.md"
```

Optional A/B comparison (`full_release` vs. `bounded_warm_cache`):

```powershell
Remove-Item Env:OVERIJSSEL_HIERARCHICAL_MOSAIC_PATH -ErrorAction SilentlyContinue
npx tsx benchmarks/dualMapLifecycleRunner.ts --mosaic="data/osm/twente-full-1024m-foliage-fix/mosaic.json" --vector-pack="data/osm/regional-vector-map/twente-full-v12.rvmap.sqlite" --policy=both --cycles=6 --viewport=1920x1080 --output-json="benchmarks/results/owner-tkt044-quiescence-both.json" --output-md="benchmarks/results/owner-tkt044-quiescence-both.md"
```
