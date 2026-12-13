# TKT-043 — Lightweight Regional Vector Map Implementation & Verification Report

- **Date:** 2026-12-13 (Owner-Accepted Closure — `RVMAP1` v1.2.0 + Runtime Memory Optimization Pass)
- **Ticket:** [`tickets/TKT-043-regional-vector-map.md`](../../tickets/TKT-043-regional-vector-map.md) (`closed` — accepted by owner on 2026-12-13 following real-Twente hardware validation)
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

### C. Targeted Runtime Memory Optimization & Housekeeping Pass (`RVMAP1` v1.2.0 Unchanged)
- **Owner Real-Twente v1.2.0 Baseline Evidence:**
  - Owner accepted visual usefulness, complete building representation, and interactive responsiveness on `twente-full-v12.rvmap.sqlite` (`18.66 MiB`, `484,964` total features).
  - Remaining concern was runtime JS heap consumption: `91.1 MiB` initial overview → `354.6 MiB` post-cold-zoom → `822.5 MiB` post-pan → **`1,046.3 MiB` peak observed JS heap** (max `9` resident building chunks, `0` evictions).
- **Allocation & Retention Audit Findings (Not a Leak, but High Retained + Transient Footprint):**
  1. **Duplicate Geometry & Tuple Allocations:** `decodeRegionalLayerPayload` materialized full `RegionalVectorFeature` arrays with nested `[easting, northing]` tuple arrays for every vertex before `regionalFeatureToOlFeature` converted them into OpenLayers geometries, doubling transient peak allocations during chunk decode.
  2. **Heavy Per-Feature Property Maps & `ObjectEvent` Dispatch:** Each OpenLayers building `Feature` stored redundant OSM/label/bounds properties (`osmType`, `osmId`, `layer`, `label`, `areaSqM`, `centroid`, `bbox`, etc.) via default `Feature` construction/event hooks across tens of thousands of footprints.
  3. **Chunk-Count-Only Budget (`16` chunks) Ignored Urban Density & Never Released on Zoom-Out:** Urban `4,096 m` chunks (Enschede/Hengelo) hold vastly more features than rural chunks, so `9` resident chunks stayed below `16` (`0` evictions) and remained permanently resident even after zooming back out to overview scale.
  4. **Unbounded Parallel Chunk Fetches & Per-Feature Removal Loops:** Multiple chunks decoded and inserted simultaneously during rapid pan/zoom, while eviction called `removeFeature()` in a per-feature loop.
- **Implemented Runtime Improvements (100% Compatible with Existing `twente-full-v12.rvmap.sqlite` — Zero Pack Regeneration Needed):**
  1. **Direct Flat-Coordinate OL Decode & Compact Metadata (`RegionalMapProjectionOl.ts`):** `decodeEncodedPayloadToOlFeatures(payload, { compact: true })` decodes `RVMAP1` v1.2.0 delta coordinates straight into flat OpenLayers coordinate arrays (`LineString(flat, 'XY')`, `Polygon(flat, 'XY', ends)`, `MultiPolygon(flat, 'XY', endss)`), attaches minimal properties silently (`setProperties(props, true)`), and resolves OSM provenance (`parseOsmIdentityFromFeatureId`) and extent center lazily on click inspection.
  2. **Adaptive Residency Budgets (`RegionalLayerLifecycle.ts`, `REGIONAL_DEFAULT_MEMORY_POLICY`):** Supplements `maxLoadedChunksPerLayer = 10` with `maxLoadedFeaturesPerLayer = 45,000` and `maxEstimatedBytesPerLayer = 48 MiB` (`estimateRegionalChunkMemoryBytes`: `featureCount * 640 + vertexCount * 40`), strictly protecting live `activeViewportKeys` from eviction.
  3. **Inactive Zoom-Out Release with Grace Period:** Releases all `buildings_detail` chunks via `VectorSource.clear(true)` after `inactiveChunkReleaseGraceMs = 4,000 ms` above `6 m/px`; rapid zoom reversals cancel the timer cleanly with zero reload cost.
  4. **Bounded Preparation Concurrency & Per-Chunk Abort/Stale Guards:** Caps concurrent chunk fetch/decode/commit at `maxConcurrentChunkLoads = 2` (prioritized nearest viewport center), aborts departed chunks via per-chunk `AbortController`, and rejects late stale completions before commit or eviction. Batched `VectorSource.removeFeatures(prev)` replaces per-feature eviction loops, and unmount clears all sources.
  5. **Reproducible Baseline A/B Mode & Benchmark Memory Lifecycle Suite:** `?memoryPolicy=baseline` reproduces v1.2.0 behavior on the exact same pack. `benchmarks/regionalVectorMapRunner.ts` adds `--compare-baseline`, diagnostic-only `--js-flags=--expose-gc` + CDP `HeapProfiler.collectGarbage` (separating transient peak, settled heap, and post-GC retained heap — never used in runtime app code), and a 4-phase `memoryLifecycle` stress suite (urban multi-hub churn & eviction, evicted-area revisit reload cost, zoom-out inactive release & grace period, and rapid-navigation stale-request churn).
- **Offline & Dependency Housekeeping:**
  - **Strict Air-Gapped HTML Cleanup (`index.html`):** Removed the 3 external `fonts.googleapis.com` / `fonts.gstatic.com` `<link>` tags; `benchmarks/regionalVectorMapRunner.ts` now fails on **any** external network request with zero font exemptions.
  - **Lockfile & Non-Breaking `npm audit` Classification (`package-lock.json`):** Generated/synchronized `package-lock.json` and applied non-breaking `npm audit fix` (zero changes to `package.json`), resolving **2 of 8** advisories cleanly (`ws 8.22.0 -> 8.23.2` high, `cross-spawn 7.0.6 -> 7.1.2` critical). The remaining **6** reported advisories were intentionally not force-upgraded (`--force` would introduce breaking downgrades) and have **zero browser / offline regional-map runtime exposure**:
    - *Server-side legacy live-Overpass XML path only (`3` entries in prod tree):* `xmldom@0.6.0` (critical, no upstream fix; used only by `src/server/osm/osmDataHandler.ts` live Overpass XML fallback & 2 topology tests) and `@xmldom/xmldom@0.8.3` / `osmtogeojson@3.0.0-beta.5` (`--force` would downgrade `osmtogeojson` to `2.2.12`, breaking multipolygon conversion).
    - *Dev-only (`3` entries in `devDependencies`):* `minimatch@10.2.6` (moderate) via `typedoc@0.28.20` / `typedoc-plugin-markdown` (used strictly by `npm run docs:api`; `--force` would downgrade `typedoc` to `0.23.25`).

---

## 2. Deterministic Verification Results (Sandbox / Synthetic Harness)

> **Evidence Boundary:** All results below were measured in the Linux sandbox against the deterministic synthetic Twente fixture (`RVMAP1` v1.2.0, `532` features across `8` layers including `470` `buildings_detail` footprints spanning `6` aligned `4,096 m` spatial chunks) and minimal canonical-schema SQLite OSM stores. Because the synthetic fixture has only `6` populated building chunks (`<= 10` chunk limit / `470 <= 45,000` feature limit), LRU eviction is additionally exercised deterministically in unit tests; real multi-hundred-thousand-building heap savings must be measured on owner hardware against `twente-full-v12.rvmap.sqlite`.

### Automated Tests & Build Checks (`2026-12-13`)
- `npx tsx --test src/world/RegionalVectorMap.test.ts` — **18 / 18 passed** (`0` failed, `0` skipped):
  1–13. All prior `RVMAP1` v1.2.0 tests (codec, direct canonical SQLite prep with complete physical buildings, `EPSG:25832` round-trip, offline HTTP security, overlay stepping/editing, CLI parser, multipolygon holes & incomplete relations, visual transport continuity, session-scoped layer lifecycle, canonical provenance & prod `503`, `4,096 m` spatial chunking + SQLite integrity/tamper detection + `/chunks/:cx/:cy` security, viewport chunk streaming + LRU eviction, default-off overlays + style memoization).
  14. **Direct flat-coordinate OpenLayers decoding (`decodeEncodedPayloadToOlFeatures`) parity & compact metadata:** Verifies exact geometry/coordinate parity with legacy `decodeRegionalLayerPayload` + `regionalFeatureToOlFeature` across `LineString`, `Polygon`, and `MultiPolygon` (with inner holes), compact property omission, and `parseOsmIdentityFromFeatureId` round-trip.
  15. **Adaptive feature-count & estimated-byte residency budgets with live-viewport protection:** Verifies dense chunks trigger LRU eviction well below chunk-count caps while strictly protecting live `activeViewportKeys`.
  16. **Inactive zoom-out release & rapid zoom-reversal cancellation:** Verifies `buildings_detail` chunks remain resident during `inactiveChunkReleaseGraceMs`, cancel release cleanly on rapid zoom reversal, and release via `clearLayerChunks` after grace expiry.
  17. **Bounded chunk preparation concurrency (`maxConcurrentChunkLoads = 2`), per-chunk abort, and late stale-response rejection:** Verifies in-flight concurrency never exceeds cap, departed chunks abort cleanly, and late responses never commit obsolete geography or evict live viewport chunks.
  18. **Strict offline `index.html` asset audit & benchmark CLI flag parsing:** Verifies zero external `http(s)://` font/CDN `<link>` or `<script>` tags in `index.html` and verifies `--memory-policy`, `--compare-baseline`, and `--chunk-grace-ms` parsing.
- Full `npm test` suite — **560 tests across 54 suites: 548 passed, 9 failed, 3 skipped** (all 9 failures are pre-existing unrelated road/railway geometry tests; `+5` new passing tests, zero regressions).
- `npm run docs:api` — **passed (`0` errors, `5` pre-existing warnings)**.
- `npm run lint` (`tsc --noEmit`) & `npm run build` (`vite build`) — **passed (`0` errors)**; `0 kB` added to default 3D viewer entry bundle.

### Synthetic Headless Chromium `--compare-baseline` Benchmark (`benchmarks/results/tkt043-synthetic-regional-map.json`)
Executed via `npx tsx benchmarks/regionalVectorMapRunner.ts --synthetic --compare-baseline --quick --output=benchmarks/results/tkt043-synthetic-regional-map.json --markdown=benchmarks/results/tkt043-synthetic-regional-map.md` under strict air-gapped Playwright route blocking (`1280×720`, software-composited Linux headless Chromium, diagnostic-only `--expose-gc` + CDP GC):

| Metric | v1.2.0 Baseline (Synthetic) | Optimized Default (Synthetic) | Notes |
| --- | ---: | ---: | --- |
| Strict Offline Air-Gapped Audit | **PASSED** (`0` external reqs) | **PASSED** (`0` external reqs) | Zero external requests of **any** kind (including fonts) |
| Synthetic Pack (`twente-full` extent) | `52.0 KiB` (`532` features, `6` chunks) | `52.0 KiB` (`532` features, `6` chunks) | Unchanged `RVMAP1` v1.2.0 format |
| Peak Observed JS Heap | `91.5 MiB` | `91.4 MiB` | Transient + retained peak |
| Post-Overview Retained (Post-GC) | `80.0 MiB` | `80.0 MiB` | Settled `80.4 MiB` |
| Post-Cold-Zoom Retained (Post-GC) | `80.9 MiB` | `80.8 MiB` | Settled `83.4 MiB` |
| Post-Urban-Churn Retained (Post-GC) | `82.5 MiB` | `82.4 MiB` | Settled `85.0 MiB` (synthetic has `6` total chunks) |
| Post-Zoom-Out Retained (Post-GC) | `82.7 MiB` | `81.9 MiB` | Settled `83.5 MiB` (`-0.5 MiB` reclaimed on tiny fixture) |
| Zoom-Out Chunks Remaining / Released | `6` / `0` | **`0` / `7`** | Released after grace period via `VectorSource.clear(true)` |
| Real Pointer Drag (`DragPan`, `16 m/px`) | — | rAF Avg `16.66 ms` · P95 **`16.80 ms`** | `0` frames `> 33.3 ms`; Canvas2D P95 `0.80 ms` |
| Regional / Local Interactive Drag P95 | `16.70 ms` / `33.38 ms` | `16.70 ms` / `33.40 ms` | Interactivity fully preserved |
| Coordinate Round-Trip (`EPSG:25832`) | — | **Max error `0.0000 m`** | All 5 fixtures incl. DE border passed (`<= 0.25 m`) |

---

## 3. Reproducible Owner Commands (Existing Real Twente `RVMAP1` v1.2.0 Pack — No Regeneration Required)

> **Zero Regeneration Guarantee:** The runtime memory optimizations are **100% compatible** with the existing `data/osm/regional-vector-map/twente-full-v12.rvmap.sqlite` pack (`RVMAP1` v1.2.0). Do **not** regenerate or overwrite `twente-full-v12.rvmap.sqlite` or any `OSMTILE1` mosaics.

### Step A — Run Side-by-Side `v1.2.0 Baseline` vs. `Optimized` Memory & Responsiveness Benchmark (Recommended)

This runs both `?memoryPolicy=baseline` and `?memoryPolicy=optimized` back-to-back against your existing `twente-full-v12.rvmap.sqlite`, recording peak, settled, and diagnostic post-GC retained JS heap, urban multi-hub eviction, evicted-area reload latency, zoom-out inactive release, rapid stale-request churn, and strict `0`-external-request air-gapped verification.

**Windows PowerShell:**
```powershell
npx tsx benchmarks/regionalVectorMapRunner.ts `
  --pack=data/osm/regional-vector-map/twente-full-v12.rvmap.sqlite `
  --compare-baseline `
  --viewport=1920x1080 `
  --stress-units=60 `
  --output=benchmarks/results/tkt043-owner-twente-full-v12-memory.json `
  --markdown=benchmarks/results/tkt043-owner-twente-full-v12-memory.md
```

**Bash (Linux / macOS / Git Bash):**
```bash
npx tsx benchmarks/regionalVectorMapRunner.ts \
  --pack=data/osm/regional-vector-map/twente-full-v12.rvmap.sqlite \
  --compare-baseline \
  --viewport=1920x1080 \
  --stress-units=60 \
  --output=benchmarks/results/tkt043-owner-twente-full-v12-memory.json \
  --markdown=benchmarks/results/tkt043-owner-twente-full-v12-memory.md
```

*(Optional single-policy run: omit `--compare-baseline` to run only the default `optimized` policy, or pass `--memory-policy=baseline` for baseline only.)*

### Step B — Optional Interactive Sanity Check (`?view=regional-map`)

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
- Click buildings in `buildings_major` and `buildings_detail` to confirm OSM identity inspection (`osm:way:*` / `osm:relation:*`) remains intact with compact feature metadata.
- Zoom into dense urban areas (Enschede / Hengelo), pan across multiple hubs, then zoom back out above `6 m/px` and wait `> 4 s` to confirm smooth inactive chunk release without visible glitches; test rapid zoom-out/zoom-in within `< 4 s` to confirm zero reload flicker.

### Reference — Rebuilding `twente-full-v12.rvmap.sqlite` (Only if Pack Is Missing)

```powershell
npx tsx scripts/build-regional-vector-map.ts `
  --preset=twente-full `
  --index=data/osm/overijssel-261114-8ae28196.sqlite `
  --out=data/osm/regional-vector-map/twente-full-v12.rvmap.sqlite
```

---

## 4. Limitations & Deferred Items Recorded at Closure

1. **Deferred Cross-Platform Windows Lockfile Defect:** The `package-lock.json` generated on Linux during TKT-043 housekeeping lacked Windows x64 optional native dependencies (Rolldown, Lightning CSS, Tailwind Oxide, esbuild). Tracked and repaired under `TKT-044` WP1.
2. **Memory-Measurement Limitations:** Chromium's `performance.memory.usedJSHeapSize` measures V8 JS heap only (mixing transient garbage with retained objects until GC) and does not directly report off-heap Canvas2D bitmaps, DOM/compositor surfaces, or GPU memory; diagnostic GC runs only in the benchmark harness, never in runtime app code.
3. **Outstanding Integrated Dual-Map Lifecycle Verification:** TKT-043 validated the standalone regional view (`?view=regional-map`). Cross-mode switching, full outgoing-renderer release, shared budget transitions, and abort-then-immediate-revisit chunk races belong to `TKT-044`.
4. **Remaining `npm audit` Classification (Not an Independent Security Audit):** Six remaining advisories (`xmldom@0.6.0` / `osmtogeojson` in the legacy server-side live-Overpass XML path; `minimatch` via dev-only `typedoc`) remain subject to the existing documented classification and were not force-downgraded.
5. **Out of Scope (Deferred to TKT-044+):** Dual-map mode switching & camera/lifecycle handoff (`TKT-044`), local streaming simplification (`TKT-045`), versioned asset distribution (`TKT-046`), authoritative regional routing graph, and gameplay simulation.

---

## 5. Owner Hardware Validation & Acceptance — 2026-12-13

> **Provenance:** The measurements below were supplied by the project owner from local hardware execution against `data/osm/regional-vector-map/twente-full-v12.rvmap.sqlite` (owner artifacts `tkt043-owner-twente-full-v12-memory.json` and `tkt043-owner-twente-full-v12-memory.md`, not assumed to be checked into the repository or independently inspected by the assistant).

| Metric | v1.2.0 Baseline | Optimized |
| --- | ---: | ---: |
| Peak observed JS heap, MiB | 1,231.5 | 1,077.3 |
| Post-cold-zoom retained heap, MiB | 328.9 | 270.6 |
| Post-pan retained heap, MiB | 382.6 | 277.4 |
| Post-urban-navigation retained heap, MiB | 479.5 | 221.5 |
| Post-zoom-out retained heap, MiB | 586.6 | 257.0 |
| Peak resident building features | 235,927 | 93,667 |
| Peak resident chunks | 16 | 10 |
| Regional drag P95, ms | 16.8 | 16.7 |
| Local-scale drag P95, ms | 16.8 | 16.8 |
| Cold zoom completion, ms | 1,987 | 1,808 |
| Evicted-area revisit, ms | 1,127 | 917 |

**Additional owner-supplied evidence:** `13/13` validation checks passed, `33` distinct chunks exercised across `14` destinations, `54` cumulative LRU evictions, `14` stale requests cancelled or skipped, `0` remaining detailed chunks after zoom-out release, `0` external requests, `0` reported layer failures, and `0` measured coordinate round-trip error. The owner accepted `TKT-043` for closure on `2026-12-13`; no further standalone regional renderer optimization is required.
