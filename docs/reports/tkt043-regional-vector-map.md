# TKT-043 — Lightweight Regional Vector Map Implementation & Verification Report

- **Date:** 2026-12-12
- **Ticket:** [`tickets/TKT-043-regional-vector-map.md`](../../tickets/TKT-043-regional-vector-map.md) (`in_progress` — pending owner real-Twente generation, hardware benchmarking, and visual acceptance)
- **Decision Record:** [`ADR-0019`](../decisions/ADR-0019-lightweight-regional-vector-map.md)

---

## 1. Summary of Architecture & Evaluated Alternatives

We evaluated **OpenLayers (`ol` v10)**, **MapLibre GL JS**, **Leaflet**, **deck.gl**, and a **minimal custom Canvas 2D renderer** against the offline strategic planning requirements (full matrix in [`ADR-0019`](../decisions/ADR-0019-lightweight-regional-vector-map.md)).

**Selected stack:**
- **Map Engine:** **OpenLayers (`ol` v10, BSD-2-Clause)** running pure **HTML5 Canvas 2D** in native **`EPSG:25832` UTM Zone 32N** wired directly to `src/world/tiling/RegionalProjection.ts` (zero `proj4`, zero extra WebGL context, zero external glyph PBF or basemap CDN dependencies).
- **Code-Split Bundle Size (verified via `npm run build`):**
  - `RegionalVectorMapView` chunk: **`396.72 kB` minified (`110.24 kB` gzipped)** + **`5.26 kB` CSS (`1.35 kB` gzipped)**.
  - Main 3D viewer initial bundle impact: **`0 kB`** (loaded lazily only when visiting `/?view=regional-map`).
- **Offline Storage Format (`RVMAP1` v1.1.0):** Single self-contained SQLite file (`*.rvmap.sqlite`) built directly from `OverijsselOsmStore` (`overijssel-261114-8ae28196.sqlite`) with zero dependency on `OSMTILE1` 3D meshes. Supports `Point`, `LineString`, `Polygon`, and `MultiPolygon` (preserving significant disconnected outer polygons and inner holes with CCW outer / CW inner winding, plus explicit accounting for omitted small holes and incomplete relation parts), preserves visual transport continuity across short connecting segments (bridges, switches, connectors) via ephemeral per-mode connected components and pinned T-junction vertices without introducing a routing graph, validates canonical snapshot identity and source SHA-256 by default (disabling automatic synthetic fallback in `NODE_ENV=production`), delta-quantizes to decimeters (`<= 0.15 m`), deflate-compresses, and serves offline via `/api/regional-map/manifest` and `/api/regional-map/layers/:layerId`.
- **Session-Scoped Layer Loading Lifecycle (`RegionalLayerLifecycle.ts`):** Every map mount owns a monotonic `sessionId` and `AbortController`. Disposal aborts all in-flight manifest/layer fetches and discards late responses before feature conversion or source mutation. Detail-layer load failures are captured explicitly per layer without zoom-driven retry storms and expose per-layer and bulk retry controls.
- **Standalone Strategic Planning View (`/?view=regional-map`):** Demonstrates smooth pan/zoom, geographic & overlay selection emitting interoperable `RegionalDestinationHandoff` coordinates (`UTM EPSG:25832`, `WGS84`, 3D study-world `(x, z)`, aligned `1,024 m` tile `tx_..._ty_...`), explicit source provenance badge (`Canonical OSM` / `Custom OSM` / `Synthetic`), and clearly labelled **deterministic synthetic operational overlays** (moving convoys/patrols, editable multi-waypoint routes, editable security/exploration/logistics polygons, and decoupled player-intelligence sectors).

---

## 2. Deterministic Verification Results (Sandbox / Synthetic Harness)

> **Evidence Boundary:** All results below were measured in the Linux sandbox against a deterministic synthetic Twente corridor fixture (`synthetic-twente-corridor-v1`) and minimal canonical-schema SQLite test stores. They **do not** substitute for generating and benchmarking the real 49.2 × 41.0 km Twente pack from `overijssel-261114-8ae28196.sqlite` or owner hardware visual acceptance.

### Automated Tests & Build Checks
- `npx tsx --test src/world/RegionalVectorMap.test.ts` — **10 / 10 passed** (`0` failed):
  1. Douglas-Peucker simplification & decimeter delta codec (`<= 0.15 m`)
  2. Direct preparation from canonical-schema SQLite OSM store (zero `OSMTILE1`, verified omission of trees/bins/benches/lamps/footways/residential/walls/sheds/route relations, overwrite guard, integrity & snapshot mismatch checks)
  3. Coordinate round-trip across Hengelo, Enschede, Almelo, Oldenzaal, German border outside Overijssel extract, and `1,024 m` tile seam (`tx_340_ty_5660`) within `< 0.01 m`
  4. Offline HTTP handler security (strict `:layerId` allowlist blocking `../secret`, deflate passthrough, explicit `503` on missing configured pack, zero external URLs)
  5. Deterministic synthetic operational overlay stepping, route waypoint editing, and zone polygon editing
  6. CLI argument parser verification for documented Bash and PowerShell invocations
  7. **Multipolygon correctness:** multiple disconnected significant outers, segment stitching, significant inner holes (CCW outer / CW inner winding, net area), tiny hole omission accounting, strategic courtyard building holes, OpenLayers `MultiPolygon` conversion, and incomplete relation partial preservation (`tags.incomplete = 'true'`)
  8. **Transport continuity:** short `18 m` primary bridge, `12 m` main rail switch, and `25 m` tertiary connector attached to primary corridor preserved; intermediate T-junction node pinned through Douglas-Peucker simplification; isolated disconnected `20 m` unclassified stub omitted and accounted
  9. **Layer loading lifecycle:** concurrent load coalescing, explicit async detail-layer error capture with zero passive zoom retry storms, explicit recovery via `retryFailedLayers()` with phase timing breakdown, and `dispose()` aborting in-flight requests and ignoring stale resolutions
  10. **Canonical provenance & production fallback policy:** default rejection of synthetic and custom non-canonical packs without explicit opt-in, rejection of tampered SQLite provenance columns and mismatched canonical hashes, HTTP `503` (no silent synthetic fallback) under `NODE_ENV=production`, and clearly labelled `X-RVMAP-Snapshot-Mode: synthetic` fallback only in development
- Full `npm test` suite — **552 tests across 54 suites: 540 passed, 9 pre-existing unrelated road/railway geometry failures, 3 skipped** (zero regressions from prior baselines).
- `npm run lint` (`tsc --noEmit`) & `npm run build` (`vite build`) — **passed with 0 errors**.

### Synthetic Headless Chromium Benchmark (`benchmarks/results/tkt043-synthetic-regional-map.json`)
Executed via `npx tsx benchmarks/regionalVectorMapRunner.ts --synthetic ...` under strict air-gapped Playwright route blocking (all non-localhost requests aborted), explicitly separating **actual `requestAnimationFrame` frame pacing**, **cold first-time detail-layer loading**, **isolated synchronous `renderSync()` CPU draw cost**, and **peak observed JS heap memory**:

| Metric | Measured (Synthetic Linux Headless Harness) |
| --- | --- |
| Offline Air-Gapped Network Audit | **PASSED** (`0` external map/tile/geocoding/glyph requests, `0` page errors, `0` failed layers) |
| Synthetic Pack Size (`twente-full` extent) | `28.0 KiB` SQLite (`61` features, `508` vertices, `16.6 KiB` raw → `6.4 KiB` deflated, `2.59×`) |
| Startup (`manifest` / `overview layers` / cold Vite page ready) | `40.0 ms` / `144.5 ms` / `5254.3 ms` (includes cold Vite dev-mode ESM transform of `ol`) |
| JS Heap Memory (`performance.memory` milestones) | Post-Overview `82.2 MiB` · Post-Cold-Zoom `83.8 MiB` · Post-Pan `92.4 MiB` · Post-Overlay-Stress `96.3 MiB` · **Peak `96.3 MiB`** |
| **Cold Zoom-In (`42 → 5 m/px`, 39 rAF frames, first-time detail loads)** | rAF Avg `27.77 ms`, P50 `33.30 ms`, P95 `33.40 ms`, Max `66.60 ms` (`>16.7 ms`: 25, `>33.3 ms`: 11); Async Canvas2D P95 `14.72 ms`; triggered `transport_secondary` (`108.4 ms` total / `0.1 ms` convert), `settlements_minor` (`95.5 ms` / `0.4 ms` convert), `strategic_footprints` (`105.7 ms` / `0.2 ms` convert) |
| **Continuous `rAF` Pan — Overview (`42 m/px`, 72 frames)** | rAF Avg `16.67 ms`, P95 `16.80 ms`, Max `16.80 ms` (`>33.3 ms`: `0`); Async Canvas2D P95 `12.50 ms` |
| **Continuous `rAF` Pan — Regional (`16 m/px`, 71 frames)** | rAF Avg `17.14 ms`, P95 `16.80 ms`, Max `33.30 ms` (`>33.3 ms`: `0`); Async Canvas2D P95 `12.25 ms` |
| **Continuous `rAF` Pan — District (`5 m/px`, 73 frames)** | rAF Avg `16.67 ms`, P95 `16.74 ms`, Max `16.80 ms` (`>33.3 ms`: `0`); Async Canvas2D P95 `13.10 ms` |
| **Isolated Sync `renderSync()` CPU Draw Cost (18 steps/scale)** | Overview P95 `12.93 ms` · Regional P95 `13.89 ms` · District P95 `10.35 ms` |
| Dynamic Synthetic Overlays (`6` baseline / `60` stressed units, 45 steps) | Baseline Avg `1.34 ms` (Max `12.20 ms`) · Stressed Avg `6.50 ms` (Max `30.30 ms`) |
| Coordinate Round-Trip (`EPSG:25832`, 5 fixtures incl. DE border) | **Max error `0.0000 m`** (tolerance `<= 0.25 m`; all 5 passed) |

---

## 3. Reproducible Owner Commands (Real Full Twente Dataset)

> **Safety Guarantee:** These commands write exclusively to `data/osm/regional-vector-map/*.rvmap.sqlite` and **never modify or overwrite** existing `OSMTILE1` mosaics (`twente-pilot-1024m-*`, `twente-full-1024m`, consolidated `2048m`/`4096m` packs) or `overijssel-261114-8ae28196.sqlite`.

### Step A — Generate the Full Twente Regional Vector Map from Canonical OSM SQLite

**Windows PowerShell:**
```powershell
npx tsx scripts/build-regional-vector-map.ts `
  --preset=twente-full `
  --index=data/osm/overijssel-261114-8ae28196.sqlite `
  --out=data/osm/regional-vector-map/twente-full.rvmap.sqlite
```

**Bash (Linux / macOS / Git Bash):**
```bash
npx tsx scripts/build-regional-vector-map.ts \
  --preset=twente-full \
  --index=data/osm/overijssel-261114-8ae28196.sqlite \
  --out=data/osm/regional-vector-map/twente-full.rvmap.sqlite
```

*(Add `--force` only if intentionally regenerating an existing `.rvmap.sqlite` file. Use `--preset=twente-pilot` to generate a smaller 16.4 × 16.4 km pilot pack instead.)*

### Step B — Launch Locally & Visually Inspect the Standalone Regional Map

**Windows PowerShell:**
```powershell
$env:OVERIJSSEL_REGIONAL_VECTOR_MAP_PATH = "data/osm/regional-vector-map/twente-full.rvmap.sqlite"
npm run dev
```

**Bash:**
```bash
OVERIJSSEL_REGIONAL_VECTOR_MAP_PATH=data/osm/regional-vector-map/twente-full.rvmap.sqlite npm run dev
```

Then open **`http://localhost:3000/?view=regional-map`** in your browser to evaluate cartographic readability, multipolygon/hole rendering (lakes, islands, courtyards), road/rail continuity at bridges and junctions, pan/zoom responsiveness, extract boundary clarity, feature/destination selection, route/zone drawing & vertex editing, moving synthetic symbols, and intelligence-layer separation.

### Step C — Run Reproducible Hardware Benchmark on Real Full Twente Pack

*(Canonical `overijssel-261114-8ae28196` provenance and SHA-256 are enforced automatically by default; pass `--allow-custom-snapshot` or `--allow-synthetic` only when explicitly benchmarking non-canonical test packs.)*

**Windows PowerShell:**
```powershell
npx tsx benchmarks/regionalVectorMapRunner.ts `
  --pack=data/osm/regional-vector-map/twente-full.rvmap.sqlite `
  --viewport=1920x1080 `
  --stress-units=60 `
  --output=benchmarks/results/tkt043-owner-twente-full.json `
  --markdown=benchmarks/results/tkt043-owner-twente-full.md
```

**Bash:**
```bash
npx tsx benchmarks/regionalVectorMapRunner.ts \
  --pack=data/osm/regional-vector-map/twente-full.rvmap.sqlite \
  --viewport=1920x1080 \
  --stress-units=60 \
  --output=benchmarks/results/tkt043-owner-twente-full.json \
  --markdown=benchmarks/results/tkt043-owner-twente-full.md
```

---

## 4. Limitations & Open Acceptance Gates

1. **Owner Real-Twente Generation & Hardware Benchmark:** Must run Steps A & C against `overijssel-261114-8ae28196.sqlite` on owner hardware to measure real full-Twente `.rvmap.sqlite` size, build duration, feature/vertex counts, cold first-time detail-layer decode/convert times, continuous `rAF` pan/zoom frame pacing, and peak memory.
2. **Owner Visual Acceptance:** Visual clarity, multipolygon hole & corridor continuity readability, label hierarchy, extract-boundary legibility, and operational overlay contrast remain the project owner's responsibility.
3. **Known Technical Boundaries:** Deeply nested multipolygon hierarchies (depth >= 3, island-in-hole-in-island) are emitted as independent outer polygons rather than recursive shells; `performance.memory` is Chromium-only (`memory.supported: false` on engines that omit it); `RVMAP1` v1.1.0 remains whole-region per-layer delivery pending real-Twente size verification.
4. **Out of Scope (Deferred to TKT-044+):** Dual-map mode switching & camera/lifecycle handoff with the 3D local viewer (`TKT-044`), authoritative regional routing graph, gameplay simulation rules, and cross-session static asset distribution (`TKT-046`).
