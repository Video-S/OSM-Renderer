# TKT-043 — Lightweight Regional Vector Map Implementation & Verification Report

- **Date:** 2026-12-13 (Follow-up Evaluation & Optimization Pass — `RVMAP1` v1.2.0)
- **Ticket:** [`tickets/TKT-043-regional-vector-map.md`](../../tickets/TKT-043-regional-vector-map.md) (`in_progress` — pending owner real-Twente v1.2.0 regeneration, hardware benchmarking, and visual acceptance)
- **Decision Record:** [`ADR-0019`](../decisions/ADR-0019-lightweight-regional-vector-map.md)

---

## 1. Owner Feedback Investigation & Architectural Changes (`RVMAP1` v1.2.0)

Following owner evaluation of the initial v1.1.0 build on real Twente data, three core findings were investigated and resolved within `TKT-043`:

### A. Complete Building Representation (Eliminating Arbitrary Strategic Filtering)
- **Previous limitation (v1.1.0):** `strategic_footprints` retained only industrial/warehouse/hospital/civic/large buildings (`>= 350–600 m²`) and discarded houses, detached homes, terraced rows, sheds, garages, and generic `building=yes` footprints, creating visually inconsistent gaps and conflating geographic representation with speculative gameplay importance.
- **v1.2.0 solution:**
  - Replaced `strategic_footprints` with `classifyPhysicalBuilding(tags)` matching the 3D renderer's physical building semantics (`FeatureCatalogue.ts`). Excludes **only** explicitly non-physical building tags (`no`, `demolished`, `razed`, `removed`, `destroyed`, `proposed`, `planned` → `omittedCounts.nonPhysicalBuildingsOmitted`) and degenerate slivers (`< 4` closed ring nodes or `< 1.0 m²` → `omittedCounts.degenerateBuildingsOmitted`).
  - **100% of valid physical buildings** (houses, sheds, garages, barns, generic `building=yes`, apartments, commercial, industrial, civic, multipolygon courtyards) are preserved with stable OSM identities (`osm:way:<id>`, `osm:relation:<id>`) and CCW-outer / CW-inner multipolygon hole winding (`>= 4.0 m²` building courtyard holes).
  - Scale-dependent delivery is partitioned **strictly by geometric footprint area (visual pixel significance) and computational/memory cost**:
    - **`buildings_major`** (`tier: 'district'`, monolithic, active `<= 14 m/px`, `simplifyTolerance: 1.5 m`, net area `>= 400 m²` — `~20×20 m` ≈ `1.4×1.4 px` at `14 m/px`).
    - **`buildings_detail`** (`tier: 'local'`, **spatially chunked into aligned `4,096 m` UTM cells** stored in SQLite `layer_chunks`, active `<= 6 m/px`, `simplifyTolerance: 0.6 m`, net area `1.0 m² .. < 400 m²`).
  - `RegionalLayerLifecycleController` streams only the `buildings_detail` chunks intersecting the active UTM viewport at `<= 6 m/px` via `/api/regional-map/layers/buildings_detail/chunks/:cx/:cy` and enforces a bounded LRU eviction cache (`maxLoadedChunksPerLayer = 16`) so full-Twente building coverage stays memory- and CPU-bounded.

### B. Rendering Performance Root-Cause Analysis (`73.52 ms` Regional Pan vs. Smooth Interactive Feel)
- **Owner baseline (v1.1.0 real Twente):** `Overview pan`: `37.88 ms` avg / `50.04 ms` P95 · `Regional pan`: `73.52 ms` avg / `100.00 ms` P95 · `District pan`: `16.67 ms` avg / `16.80 ms` P95 — yet interactive mouse panning felt responsive.
- **Root cause confirmed in OpenLayers source (`ol/renderer/canvas/VectorImageLayer.js` & `ol/interaction/DragPan.js`):**
  1. **Benchmark bypassed `ViewHint.INTERACTING`:** Real mouse dragging (`DragPan`) calls `view.beginInteraction()`, which sets `ViewHint.INTERACTING` and allows `VectorImageLayer` to blit its pre-rasterized offscreen canvas bitmap (`< 1 ms` Canvas2D cost) during continuous drag, performing a single settled vector re-rasterization on mouse release (`view.endInteraction()`). The v1.1.0 benchmark called `view.setCenter()` programmatically *without* `view.beginInteraction()`, forcing synchronous full vector re-rasterization of every visible `VectorImageLayer` across `1.5² = 2.25×` viewport pixel area on **every single frame**.
  2. **Compounding real settled re-render costs fixed in renderer:**
     - **Uncached per-feature `Style` allocations** in `styleSettlementFeature` and operational overlay stylers → replaced with bounded `Map` memoization caches (max `8,192` entries; `5°` quantized heading buckets for moving units).
     - **Default-on 60 Hz synthetic unit animation loop** running during startup and pan benchmarks → synthetic overlays now default **OFF** (`DEFAULT_OVERLAY_VISIBILITY` all `false`, unit playback paused) with a one-click **"Show All / Hide All"** toggle, presenting clean unobstructed geography immediately.
     - **Oversized offscreen raster buffer** (`imageRatio: 1.5` = `2.25×` area) → reduced to `imageRatio: 1.25` (`1.5625×` area, **-30.6%** rasterized pixels on settled re-renders).
     - **Expensive per-building stroke & short-segment curved labels** → `styleBuildingFootprintFeature` renders fill-only above `4.5 m/px` and crisp outline strokes at `<= 4.5 m/px`; curved highway route shields are skipped on segments `< 600 m`.
- **Transparent benchmark upgrade:** `benchmarks/regionalVectorMapRunner.ts` now separately measures:
  1. **Real Playwright pointer drag** (`page.mouse` → OpenLayers `DragPan`) at regional scale (`16 m/px`),
  2. **Interactive drag pan** (`mode: 'interactive_drag'` with `ViewHint.INTERACTING`) + **post-drag `settledRerenderMs`**,
  3. **Uncached per-frame full re-rasterization** (`mode: 'uncached_rerender'` without interaction hint — directly comparable to v1.1.0), and
  4. **Isolated `renderSync()` CPU draw cost** across `overview (42)`, `regional (16)`, `district (5)`, and `local (2.5 m/px)`.

---

## 2. Deterministic Verification Results (Sandbox / Synthetic Harness)

> **Evidence Boundary:** All results below were measured in the Linux sandbox against the deterministic synthetic Twente fixture (`RVMAP1` v1.2.0, `532` features across `8` layers including `470` `buildings_detail` footprints spanning `6` aligned `4,096 m` spatial chunks) and minimal canonical-schema SQLite OSM stores. They **do not** substitute for regenerating and benchmarking the real 49.2 × 41.0 km Twente pack from `overijssel-261114-8ae28196.sqlite` on owner hardware.

### Automated Tests & Build Checks (`2026-12-13`)
- `npx tsx --test src/world/RegionalVectorMap.test.ts` — **13 / 13 passed** (`0` failed):
  1. Douglas-Peucker simplification & decimeter delta codec (`<= 0.15 m`)
  2. Direct preparation from canonical-schema SQLite OSM store (zero `OSMTILE1`; **all** valid physical buildings preserved — large industrial in `buildings_major`, ordinary `house`, `detached`, `shed`, `garage`, generic `building=yes` in `buildings_detail`; only `demolished`, `proposed`, `< 1.0 m²` sliver, and non-building clutter omitted; overwrite guard & provenance checks)
  3. Coordinate round-trip across Hengelo, Enschede, Almelo, Oldenzaal, German border outside Overijssel extract, and `1,024 m` tile seam (`tx_340_ty_5660`) within `< 0.01 m`
  4. Offline HTTP handler security (strict `:layerId` allowlist, deflate passthrough, explicit `503` on missing configured pack, zero external URLs)
  5. Deterministic synthetic operational overlay stepping, route waypoint editing, and zone polygon editing
  6. CLI argument parser verification for Bash and PowerShell invocations
  7. Multipolygon correctness: disconnected outers, segment stitching, CCW/CW inner holes, large industrial courtyard (`buildings_major`), **small residential `288 m²` courtyard house (`buildings_detail`, `osm:relation:6004`, retaining `30 m²` courtyard hole)**, and incomplete relation preservation
  8. Transport continuity: short `18 m` primary bridge, `12 m` rail switch, `25 m` tertiary connector, pinned T-junction vertex, isolated stub omission
  9. Session-scoped monolithic layer loading lifecycle (coalescing, explicit error capture, retry recovery, `dispose()` abort safety)
  10. Canonical provenance defaults & `NODE_ENV=production` `503` enforcement
  11. **Spatial `4,096 m` chunking, SQLite `layer_chunks` integrity & tamper detection, and strict HTTP `/chunks/:cx/:cy` security validation** (rejecting path traversal `../1`, non-integers `1.5`/`abc`, out-of-range coords, and chunk/monolithic endpoint mismatches with `400`; `404` on empty chunks; tamper detection via `verifyAllLayersIntegrity()`)
  12. **Viewport-scoped spatial chunk streaming with bounded LRU eviction** (`maxLoadedChunksPerLayer: 4` across 6 chunks evicting oldest chunks cleanly, failure isolation without passive retry storms, explicit `retryFailedLayers()` recovery)
  13. **Default-off synthetic operational overlays & `RegionalMapStyles` memoization** (identical cached `Style` instances across calls, fill-only buildings at `8 m/px` vs stroked at `3 m/px`)
- Full `npm test` suite — **555 tests across 54 suites: 543 passed, 9 failed, 3 skipped** (all 9 failures are pre-existing unrelated road/railway geometry tests; `+3` new passing tests, zero regressions).
- `npm run docs:api` — **passed (`0` errors, `5` pre-existing warnings)**.
- `npm run lint` (`tsc --noEmit`) & `npm run build` (`vite build`) — **passed (`0` errors)**; `0 kB` added to default 3D viewer entry bundle.

### Synthetic Headless Chromium Benchmark (`benchmarks/results/tkt043-synthetic-regional-map.json`)
Executed via `npx tsx benchmarks/regionalVectorMapRunner.ts --synthetic --output=benchmarks/results/tkt043-synthetic-regional-map.json --markdown=benchmarks/results/tkt043-synthetic-regional-map.md` under strict air-gapped Playwright route blocking (`1280×720`, software-composited Linux headless Chromium):

| Metric | Measured (Synthetic Linux Headless Harness, `RVMAP1` v1.2.0) |
| --- | --- |
| Offline Air-Gapped Audit | **PASSED** (`0` external map requests, `0` page errors, `0` failed layers, `0` demo overlays enabled at startup) |
| Synthetic Pack Size (`twente-full` extent) | `52.0 KiB` SQLite (`532` features, `2,863` vertices, `105.7 KiB` raw → `16.2 KiB` deflated `6.52×`, `6` verified `buildings_detail` chunks) |
| Startup (`manifest` / `overview layers` / cold Vite ready) | `49.4 ms` / `91.9 ms` / `3733.1 ms` |
| JS Heap Memory (`performance.memory`) | Post-Overview `80.3 MiB` · Post-Cold-Zoom `86.9 MiB` · Post-Pan `98.5 MiB` · Post-Overlay-Stress `107.8 MiB` · **Peak `107.8 MiB`** |
| **Cold Zoom-In (`42 → 3 m/px`, 40 rAF frames)** | Triggered all 4 detail layers (`transport_secondary`, `settlements_minor`, `buildings_major`, `buildings_detail` chunk with `94` buildings converted in `3.5 ms` + committed in `2.0 ms`); rAF P95 `33.40 ms`, Async Canvas2D P95 `0.84 ms` |
| **Real Playwright Pointer Drag (`DragPan` at `16 m/px`, 65 frames)** | **rAF Avg `16.66 ms` · P95 `16.70 ms` · Max `16.80 ms` (`0` frames `> 33.3 ms`)** · Async Canvas2D P95 **`0.81 ms`** |
| **Interactive Drag (`ViewHint.INTERACTING`) — Drag Canvas2D P95 / Settled Re-Render** | Overview `0.87 ms` / `7.70 ms` · Regional `0.67 ms` / `8.90 ms` · District `0.70 ms` / `14.70 ms` · Local `0.60 ms` / `17.10 ms` *(17×–38× less Canvas2D work during drag than uncached re-rendering)* |
| **Uncached Full Re-Render Pan (No Interaction Hint) — Async Canvas2D P95** | Overview `17.64 ms` · Regional `11.30 ms` · District `16.30 ms` · Local `22.67 ms` |
| **Isolated Sync `renderSync()` CPU Draw Cost (16 steps/scale)** | Overview P95 `14.43 ms` · Regional P95 `10.25 ms` · District P95 `15.13 ms` · Local P95 `19.98 ms` |
| Dynamic Synthetic Overlays (explicitly enabled, `6` / `60` units, 45 steps) | Baseline Avg `1.93 ms` (Max `12.40 ms`) · Stressed Avg `6.47 ms` (Max `19.80 ms`) |
| Coordinate Round-Trip (`EPSG:25832`, 5 fixtures incl. DE border) | **Max error `0.0000 m`** (tolerance `<= 0.25 m`; all 5 passed) |

---

## 3. Reproducible Owner Commands (Real Full Twente Dataset — `RVMAP1` v1.2.0)

> **Safety Guarantee:** These commands write exclusively to `data/osm/regional-vector-map/*.rvmap.sqlite` and **never modify or overwrite** existing `OSMTILE1` mosaics or `overijssel-261114-8ae28196.sqlite`. Because `RVMAP1` schema upgraded from `1.1.0` to `1.2.0` (complete buildings + `layer_chunks` table), pass `--force` if replacing a previous `twente-full.rvmap.sqlite`, or write to a new filename (`twente-full-v12.rvmap.sqlite`) to keep both side by side.

### Step A — Generate the Full Twente `RVMAP1` v1.2.0 Pack from Canonical OSM SQLite

**Windows PowerShell:**
```powershell
npx tsx scripts/build-regional-vector-map.ts `
  --preset=twente-full `
  --index=data/osm/overijssel-261114-8ae28196.sqlite `
  --out=data/osm/regional-vector-map/twente-full-v12.rvmap.sqlite
```

**Bash (Linux / macOS / Git Bash):**
```bash
npx tsx scripts/build-regional-vector-map.ts \
  --preset=twente-full \
  --index=data/osm/overijssel-261114-8ae28196.sqlite \
  --out=data/osm/regional-vector-map/twente-full-v12.rvmap.sqlite
```

### Step B — Launch Locally & Visually Inspect Complete Buildings + Clean Default Geography

**Windows PowerShell:**
```powershell
$env:OVERIJSSEL_REGIONAL_VECTOR_MAP_PATH = "data/osm/regional-vector-map/twente-full-v12.rvmap.sqlite"
npm run dev
```

**Bash:**
```bash
OVERIJSSEL_REGIONAL_VECTOR_MAP_PATH=data/osm/regional-vector-map/twente-full-v12.rvmap.sqlite npm run dev
```

Open **`http://localhost:3000/?view=regional-map`**:
- Confirm startup displays clean, unobstructed geography with synthetic operational overlays disabled by default (toggleable with one click via **Show All** in the Operational Overlays panel).
- Zoom into residential neighborhoods in Hengelo, Enschede, Almelo, and villages (`<= 14 m/px` for `buildings_major`, `<= 6 m/px` for spatially chunked `buildings_detail`) and verify ordinary houses, terraced rows, sheds, garages, and multipolygon courtyards render consistently with stable OSM IDs on click.

### Step C — Run Reproducible Hardware Benchmark on Real Full Twente v1.2.0 Pack

**Windows PowerShell:**
```powershell
npx tsx benchmarks/regionalVectorMapRunner.ts `
  --pack=data/osm/regional-vector-map/twente-full-v12.rvmap.sqlite `
  --viewport=1920x1080 `
  --stress-units=60 `
  --output=benchmarks/results/tkt043-owner-twente-full-v12.json `
  --markdown=benchmarks/results/tkt043-owner-twente-full-v12.md
```

**Bash:**
```bash
npx tsx benchmarks/regionalVectorMapRunner.ts \
  --pack=data/osm/regional-vector-map/twente-full-v12.rvmap.sqlite \
  --viewport=1920x1080 \
  --stress-units=60 \
  --output=benchmarks/results/tkt043-owner-twente-full-v12.json \
  --markdown=benchmarks/results/tkt043-owner-twente-full-v12.md
```

---

## 4. Limitations & Open Acceptance Gates

1. **Owner Real-Twente v1.2.0 Generation & Hardware Benchmark:** Must run Steps A & C against `overijssel-261114-8ae28196.sqlite` on owner hardware to measure real full-Twente v1.2.0 `.rvmap.sqlite` file size, total building counts (`buildings_major` + `buildings_detail` across `4,096 m` chunks), real pointer-drag `rAF` pacing, interactive drag vs. settled re-rasterization latency, uncached re-render improvement over v1.1.0 (`73.52 ms` regional baseline), and peak JS heap.
2. **Owner Visual Acceptance:** Visual legibility of complete residential/urban building footprints, `14 m/px` / `6 m/px` tier transitions, fill-only vs. stroked building styling at `4.5 m/px`, multipolygon holes, corridor continuity, and operational overlay usability remain the project owner's responsibility.
3. **Dense Urban Chunk Tuning Headroom:** If owner hardware measurements on real Enschede/Hengelo centers show high settled re-rasterization cost or large single-chunk payloads at `<= 6 m/px`, `RVMAP_DEFAULT_CHUNK_SIZE_METERS` (`4,096 m` → `2,048 m`) or `buildings_detail` activation threshold (`6 m/px` → `4.5 m/px`) can be tuned cleanly without architectural changes.
4. **Out of Scope (Deferred to TKT-044+):** Dual-map mode switching & camera/lifecycle handoff with the 3D local viewer (`TKT-044`), authoritative regional routing graph, gameplay simulation rules, and cross-session static asset distribution (`TKT-046`).
