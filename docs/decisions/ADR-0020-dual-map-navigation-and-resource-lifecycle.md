# ADR-0020: Dual-Map Navigation Contract and Resource Lifecycle

- **Status:** Implemented, hardware-validated, and owner-accepted (`TKT-044` `closed`, 2026-12-13; `full_release` retained as default; `bounded_warm_cache` retained as experimental opt-in alternative)
- **Date:** 2026-12-13
- **Related Tickets:** `TKT-044`, `TKT-042` (`closed`), `TKT-043` (`closed`), `TKT-045` (future), `TKT-046` (future)
- **Related ADRs:** `ADR-0001`, `ADR-0006`, `ADR-0011`, `ADR-0012`, `ADR-0013`, `ADR-0018`, `ADR-0019`

---

## 1. Context

Following owner acceptance of the local single-resolution 3D streaming baseline (`TKT-042` / `ADR-0018`) and the lightweight offline 2D regional vector map (`TKT-043` / `ADR-0019`), the two views still operated only as separate entry points (`/` for 3D vs. `?view=regional-map` for 2D). The dual-map workspace required:

1. Explicit mode switching between Local 3D (`local_single_resolution`) and Regional 2D (`RVMAP1` + OpenLayers Canvas2D) with independent camera state, no automatic full-detail resolution changes in gameplay mode, and preservation of all standalone diagnostic/benchmark entry points.
2. Geographically exact destination handoff across arbitrary local origins, coordinate axes (`EPSG:25832` UTM `+Easting, +Northing` ↔ Local 3D `+X East, +Z South`), and datasets without downloading intervening detailed tiles around the previous origin or location.
3. Deterministic lifecycle ownership enforcing a single active renderer at a time, cancelling in-flight HTTP/worker work on unmount/replacement, comparing default full outgoing-renderer release against an opt-in bounded warm cache, and avoiding duplicate listeners or stale attachment on rapid mode toggles.
4. Explicit coverage-based destination readiness distinguishing `ready`, `valid_empty`, `outside_coverage`, `snapshot_mismatch`, `failed`, and `cancelled`, while keeping geographic readiness strictly decoupled from future authoritative colony simulation state.
5. Reproducible cross-platform dependency installation (`package-lock.json` including both `linux-x64` and `win32-x64` optional native bindings).

---

## 2. Decision

### 2.1 Library-Independent Navigation & Lifecycle Contract (`DualMapNavigationContract.ts`)

Introduce a pure TypeScript coordination module (`src/world/dualMap/DualMapNavigationContract.ts`) free of Three.js, React Three Fiber, and OpenLayers object identity:

- **Shared absolute coordinates (`EPSG:25832`):** All persisted navigation positions, saved local camera states, saved regional camera states, and destination handoff requests store absolute UTM Easting/Northing coordinates (`easting`, `northing`), optional WGS84 lon/lat, and canonical dataset provenance (`snapshotId`, `sourceSha256`).
- **Origin-invariant conversion:** `utmToLocalWorldForOrigin(easting, northing, origin)` and `localWorldToUtmForOrigin(worldX, worldZ, origin)` convert explicitly against the active local mosaic's `studyOriginEasting` / `studyOriginNorthing` using `+X = +ΔEasting` and `+Z = -ΔNorthing` (`+X East, +Z South`). No shared `(0, 0)` origin assumption exists between the regional vector pack and local 3D mosaic.
- **Explicit transition state machine (`DualMapWorkspaceCoordinator`):**
  - Tracks `activeMode` (`'local'` | `'regional'`), monotonic `transitionId`, `status` (`'idle'`, `'loading'`, `'ready'`, `'valid_empty'`, `'outside_coverage'`, `'snapshot_mismatch'`, `'failed'`, `'cancelled'`), `savedLocalCamera`, `savedRegionalCamera`, `pendingDestination`, `activeDestination`, `lastCoverageReadiness`, and a bounded transition/cancellation history.
  - Ordinary mode toggles (`Local -> Regional -> Local`) preserve each view's independent camera pose (`easting`, `northing`, `zoom`, `azimuthDeg` for Local 3D; `centerEasting`, `centerNorthing`, `resolution`, `rotationRad` for Regional 2D).
  - Explicit Regional → Local destination selection (`enterLocalDestination`) overrides only the target Local 3D coordinates (and optional feature selection) while preserving the saved Local 3D zoom/azimuth (or falling back to a bounded default local zoom).
  - Rapid toggles and mid-load destination replacements increment `transitionId`, mark superseded in-flight requests as `'cancelled'`, and reject any stale readiness/error callbacks bearing an outdated `transitionId`.

### 2.2 Single Active Renderer Workspace Shell (`src/App.tsx`)

Replace direct single-mode mounting at `/` with `DualMapWorkspaceShell`:

- **Single active renderer invariant:** Exactly one renderer (`Local3DViewerApp` WebGL `<Canvas>` OR lazy-loaded `RegionalVectorMapView` OpenLayers Canvas2D) is mounted at any moment. Mounting is keyed by `transitionId` when entering a new Local destination so outgoing WebGL/worker/scene resources and incoming destination state cannot interleave.
- **Explicit controls:** Top-right mode switcher buttons (`Regional Map (M)` in Local 3D; `Local 3D` and feature/point `Enter Local 3D View Here` in Regional 2D) plus keyboard shortcut `M` (ignored while focused in text inputs/textareas/selects).
- **Local 3D integrated default:** When mounted inside `DualMapWorkspaceShell` (`dualMapIntegrated = true`), Local 3D defaults to `local_single_resolution` (`1,024 m` baseline, `minZoom = 0.25x`, `maxZoom = 16.0x`, zero cross-resolution switches, `localCommitGpuPrepEnabled = false` per `ADR-0018`).
- **Preserved standalone & benchmark entry points:** `?view=regional-map`, `?view=local-standalone`, `?benchmark=1`, `?fixture=...`, `?m1a=1`, and `?streamingMode=hierarchical` bypass `DualMapWorkspaceShell` and retain their exact historical standalone behavior so prior benchmarks and diagnostic harnesses remain reproducible without regression.

### 2.3 Zero-Intervening-Tile Distant Destination Handoff

To eliminate origin-area tile downloads when entering a distant destination from Regional 2D:

1. `CameraController.tsx` accepts the initial `explicitPose` (`signal > 0`) on mount and freezes the frame-0 mount pose/frustum in a mount-time `useRef` (`initialMountSpecRef`) so `<OrthographicCamera>` and `<MapControls>` initialize directly at the destination coordinates on frame 0—while never overwriting interactive user pan/rotate/zoom when later sidebar toggles resize the viewport.
2. `TileStreamManager.ts` receives `updateViewport(...)` directly around the validated destination coordinates before the first WebGL frame renders.
3. No camera flight across intermediate world space occurs; only tiles covering the destination viewport (and its bounded local margin) are requested.

### 2.4 Coverage-Based Destination Readiness vs. Continuous Viewport Streaming

`validateDestinationCompatibility(...)`, `TileStreamManager.evaluateViewportReadiness(...)`, and `evaluateLocalTransitionReadinessStep(...)` explicitly separate **destination-transition readiness** from **continuous post-arrival viewport streaming**:

- **`snapshot_mismatch`:** First-class terminal non-ready status (`DualMapReadinessStatus` and `DualMapSimulationReadinessBoundary.geographyStatus`). Rejects handoff before fetching local tiles if `snapshotId` or `sourceSha256` disagrees between the regional pack and local mosaic, rolls `savedLocalCamera` back to the last valid local camera so subsequent ordinary Local returns are unpoisoned, and omits the misleading `Retry Destination` button in favor of `Return to Regional Map`.
- **`outside_coverage`:** Rejects handoff explicitly if destination UTM coordinates lie outside the local mosaic's tile grid bounds (`minTx..maxTx`, `minTy..maxTy`), rolling back `savedLocalCamera`.
- **`valid_empty`:** Distinguishes valid empty tiles (`isEmpty === true` in the manifest, e.g. outside the Overijssel extract boundary) from streaming errors, settling with a dismissible top banner once rendered.
- **`ready`:** Reported only when all required non-empty visible destination tiles are loaded (zero pending, zero failed) and at least one WebGL frame has rendered at the destination.
- **`failed`:** Surfaces failed destination tile loads explicitly with Retry, Return to Regional Map, and Cancel actions without leaving silent half-loaded state.
- **Non-blocking continuous post-arrival streaming:** Once an active destination transition settles (`ready` or `valid_empty` with `>= 1` presented frame), `Local3DViewerApp` latches the transition settled and `DualMapWorkspaceCoordinator` refuses to regress that `transitionId` back to `'loading'` or error states. Subsequent ordinary local panning and zooming update `continuousStreaming` (`ContinuousViewportStreamingSnapshot`) non-blockingly and **never** reopen the full-screen destination loading overlay. Explicit mode switches or new `requestEnterLocalDestination` calls increment `transitionId` and restore full blocking loading/cancel/retry behavior for the new destination.

### 2.5 Resource Release Policy: `full_release` Default vs. Opt-In `bounded_warm_cache`

- **Default reference policy (`full_release`):** Leaving Local 3D unmounts `<Canvas>`, disposes `TileStreamManager` (aborts in-flight manifest & tile HTTP fetches, terminates/releases decode worker pool, clears `onDiagnosticsChange` and `manifestPayload`, disposes tile geometries/BVHs/materials), and clears scene refs. Leaving Regional 2D calls `map.setTarget(undefined)`, `map.dispose()`, and disposes `RegionalLayerLifecycle` (aborting all in-flight chunk fetches, clearing zoom-out timers, clearing cached chunk layers).
- **Opt-in experimental alternative (`bounded_warm_cache`, selectable via `?transitionPolicy=bounded_warm_cache` or benchmark `--policy`):** Retains a strictly bounded LRU cache (`DualMapBoundedWarmCache`, default max `16` entries / `32 MiB`) of raw compressed `OSMTILE1` tile payload bytes (pure `ArrayBuffer`s—zero Three.js geometries, zero GPU buffers, zero OpenLayers objects) across Local ↔ Regional transitions to avoid redundant HTTP/SQLite tile transfers on revisit while keeping WebGL/Canvas2D disposal identical.
- **Why `full_release` is retained as default:** Full release provides the cleanest deterministic lifecycle baseline, zero cross-mode retained buffers, and lowest implementation complexity. Owner `1920 × 1080` hardware validation on RTX 4060 Ti passed `12/12` checks with `full_release` (`115.33 ms` median L→R, `397.10 ms` median R→L, `63.87 ms` median quiescence, `-9.35 MiB` steady-state local post-GC JS heap drift) and confirmed visual/interactive responsiveness without requiring further renderer optimization.

### 2.6 Simulation Readiness Boundary (Decoupled Architecture Hook)

`DualMapSimulationReadinessBoundary` (`DualMapNavigationContract.ts`) defines an explicit, pure-TypeScript separation between geographic readiness (`GeographicReadinessState`) and future authoritative colony simulation readiness (`SimulationReadinessState`):

- Geographic readiness (`ready` / `valid_empty`) alone never sets `interactionReady = true` when a future simulation adapter reports `simulationState !== 'ready'`.
- Mode switches (`Local <-> Regional`) notify visibility/filter listeners without advancing, resetting, or duplicating simulation ticks or entity counts.
- Only mock boundary fixtures are exercised in tests; no gameplay or authoritative simulation is implemented.

---

## 3. Lifecycle Bugs Identified and Fixed During Hardening

1. **`RegionalLayerLifecycle.ts` abort-and-immediate-revisit race & concurrency accounting:** Previously, if a chunk fetch was aborted on pan/zoom and immediately re-requested before the old fetch settled, the stale `inflightByKey` entry blocked the re-request. Detaching aborted entries from `inflightByKey` while tracking `activeFetchCount` separately fixed both immediate revisit recovery and strict enforcement of `maxConcurrentChunkLoads`.
2. **`TileStreamManager.ts` manifest fetch abort on unmount:** Added `manifestAbortController` aborted on `dispose()`, and cleared `onDiagnosticsChange` and `manifestPayload` on `dispose()` to prevent late manifest resolution or diagnostics callbacks from mutating an unmounted Local 3D view.
3. **`CameraController.tsx` mount-pose freeze:** Freezing the frame-0 mount pose/frustum in `initialMountSpecRef` eliminated both origin-tile fetches on distant destination mounts and a subtle R3F bug where sidebar resizes recomputing `boundsFraming` could overwrite interactive camera pan/rotate/zoom state.
4. **`RegionalVectorMapView.tsx` unmount teardown:** Explicitly invokes `map.setTarget(undefined)` before `map.dispose()` and tears down `RegionalLayerLifecycle` cleanly.
5. **Post-arrival overlay regression & snapshot-mismatch rollback (correction pass):** Previously, `evaluateAndReportLocalCoverageReadiness` re-emitted `'loading'` whenever ordinary local panning brought an uncached tile into view, popping up the full-screen destination overlay mid-pan; and `snapshot_mismatch` collapsed into `'failed'` after overwriting `savedLocalCamera`. Separating destination-transition readiness (`evaluateLocalTransitionReadinessStep`) from continuous viewport streaming (`continuousStreaming`) and adding first-class `'snapshot_mismatch'` + `rollbackLocalCamera` resolved both defects while preserving explicit loading/cancel/retry for actual transitions.

---

## 4. Alternatives Considered

1. **Keeping both WebGL `<Canvas>` and OpenLayers `<canvas>` mounted concurrently (hidden via CSS):** Rejected as default because keeping a live WebGL context, Three.js tile meshes, decode workers, and OpenLayers canvas layers simultaneously resident conflicts with the memory headroom motivation for the dual-map architecture (`TKT-042`–`TKT-045`).
2. **Retaining decoded Three.js `BufferGeometry` / `InstancedMesh` objects across mode switches:** Rejected because Three.js GPU buffers and WebGL context handles are tied to the active `WebGLRenderer`; retaining compressed `OSMTILE1` `ArrayBuffer` bytes in `DualMapBoundedWarmCache` achieves cross-transition transfer savings without leaking renderer-bound GPU objects.
3. **Timer-based loading screens or automatic zoom-threshold switching between 3D and 2D:** Rejected per `TKT-044` requirements and `colony-sim-design-discussion.md` §15; mode switching is explicit, and readiness is strictly coverage-driven.

---

## 5. Consequences, Limitations, and Open Gates

- **Honest measurement boundaries:** Chromium JS heap metrics (`settled` and diagnostic post-GC via CDP `HeapProfiler.collectGarbage`) and Three.js `gl.info.memory` (`geometries`, `textures`) verify JavaScript retention and tracked Three.js resource cleanup, **not** total OS browser process or GPU driver memory release. `bounded_warm_cache` remains an experimental opt-in alternative (not re-run in the final `1920 × 1080` hardware benchmark artifact).
- **Owner acceptance recorded (`TKT-044` closed, 2026-12-13):**
  1. Owner confirmed clean Windows x64 `npm ci` succeeded (matching Linux x64 `npm ci` and `npm run verify:lockfile` `11/11`).
  2. Owner real-Twente hardware benchmark passed **12/12 checks** at `1920 × 1080` on **RTX 4060 Ti** (`full_release`, `6` cycles, `public/assets/aistudio/owner-tkt044-quiescence-full-release_762c969a.json` / `_03920033.md`; earlier `1280 × 720` run passed `11/12` for both policies before separating stationary quiescence polling and avoiding PowerShell `npm run --` flag stripping).
  3. Owner confirmed final interactive visual acceptance, including non-blocking continuous local panning, direct distant destination entry, camera preservation, and explicit loading/error/out-of-coverage UX.
- **No retirement of hierarchical reference:** `f2_combined` hierarchical streaming (`ADR-0015`–`ADR-0017`) remains intact and runnable via `?streamingMode=hierarchical` / standalone benchmarks; formal simplification/retirement decisions belong to `TKT-045`.
