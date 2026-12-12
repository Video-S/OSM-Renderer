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
- **Offline Storage Format (`RVMAP1` v1.0.0):** Single self-contained SQLite file (`*.rvmap.sqlite`) built directly from `OverijsselOsmStore` (`overijssel-261114-8ae28196.sqlite`) with zero dependency on `OSMTILE1` 3D meshes. Features are filtered to omit incidental details (trees, bins, benches, lamps, minor residential/footway streets, barriers, small sheds/houses, non-physical route relations), generalized via Douglas-Peucker per zoom tier, delta-quantized to decimeters (`<= 0.15 m`), deflate-compressed, and served offline via `/api/regional-map/manifest` and `/api/regional-map/layers/:layerId`.
- **Standalone Strategic Planning View (`/?view=regional-map`):** Demonstrates smooth pan/zoom, geographic & overlay selection emitting interoperable `RegionalDestinationHandoff` coordinates (`UTM EPSG:25832`, `WGS84`, 3D study-world `(x, z)`, aligned `1,024 m` tile `tx_..._ty_...`), and clearly labelled **deterministic synthetic operational overlays** (moving convoys/patrols, editable multi-waypoint routes, editable security/exploration/logistics polygons, and decoupled player-intelligence sectors).

---

## 2. Deterministic Verification Results (Sandbox / Synthetic Harness)

> **Evidence Boundary:** All results below were measured in the Linux sandbox against a deterministic synthetic Twente corridor fixture (`synthetic-twente-corridor-v1`) and a minimal canonical-schema SQLite test store. They **do not** substitute for generating and benchmarking the real 49.2 × 41.0 km Twente pack from `overijssel-261114-8ae28196.sqlite` or owner hardware visual acceptance.

### Automated Tests & Build Checks
- `npx tsx --test src/world/RegionalVectorMap.test.ts` — **6 / 6 passed** (`0` failed):
  - Douglas-Peucker simplification & decimeter delta codec (`<= 0.15 m`)
  - Direct preparation from canonical-schema SQLite OSM store (zero `OSMTILE1`, verified omission of trees/bins/benches/lamps/footways/residential/walls/sheds/route relations, overwrite guard, integrity & snapshot mismatch checks)
  - Coordinate round-trip across Hengelo, Enschede, Almelo, Oldenzaal, German border outside Overijssel extract, and `1,024 m` tile seam (`tx_340_ty_5660`) within `< 0.01 m`
  - Offline HTTP handler security (strict `:layerId` allowlist blocking `../secret`, deflate passthrough, explicit `503` on missing configured pack, zero external URLs)
  - Deterministic synthetic operational overlay stepping, route waypoint editing, and zone polygon editing
  - CLI argument parser verification for documented Bash and PowerShell invocations
- Full `npm test` suite — **548 tests across 54 suites: 536 passed, 9 pre-existing unrelated road/railway geometry failures, 3 skipped** (zero regressions from the 542-test baseline).
- `npm run lint` (`tsc --noEmit`) & `npm run build` (`vite build`) — **passed with 0 errors**.

### Synthetic Headless Chromium Benchmark (`benchmarks/results/tkt043-synthetic-regional-map.json`)
Executed via `npx tsx benchmarks/regionalVectorMapRunner.ts --synthetic ...` under strict air-gapped Playwright route blocking (all non-localhost requests aborted):

| Metric | Measured (Synthetic Linux Headless Harness) |
| --- | --- |
| Offline Air-Gapped Network Audit | **PASSED** (`0` external map/tile/geocoding/glyph requests, `0` page errors) |
| Synthetic Pack Size (`twente-full` extent) | `28.0 KiB` SQLite (`61` features, `508` vertices, `16.6 KiB` raw → `6.4 KiB` deflated, `2.59×`) |
| Startup (`manifest` / `overview layers` / cold Vite page ready) | `46.3 ms` / `153.7 ms` / `3886.1 ms` (includes cold Vite dev-mode ESM transform of `ol`) |
| JS Heap Used (Post-Load) | `80.3 MiB` |
| Overview Pan (`42 m/px`, 4 layers) | Avg `13.90 ms`, P95 `27.77 ms`, Max `45.70 ms` |
| Regional Pan (`16 m/px`, 6 layers lazy-loaded) | Avg `10.32 ms`, P95 `12.97 ms`, Max `16.80 ms` |
| District Pan (`5 m/px`, all 7 layers lazy-loaded) | Avg `9.23 ms`, P95 `11.22 ms`, Max `12.50 ms` |
| Dynamic Synthetic Overlays (`6` baseline units, 45 steps) | Avg `1.37 ms`, Max `5.50 ms` |
| Dynamic Synthetic Overlays (`60` stressed units, 45 steps) | Avg `4.39 ms`, Max `9.50 ms` |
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

Then open **`http://localhost:3000/?view=regional-map`** in your browser to evaluate cartographic readability, pan/zoom responsiveness, extract boundary clarity, feature/destination selection, route/zone drawing & vertex editing, moving synthetic symbols, and intelligence-layer separation.

### Step C — Run Reproducible Hardware Benchmark on Real Full Twente Pack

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

1. **Owner Real-Twente Generation & Hardware Benchmark:** Must run Steps A & C against `overijssel-261114-8ae28196.sqlite` on owner hardware to measure real full-Twente `.rvmap.sqlite` size, build duration, feature/vertex counts, and interactive Canvas2D pan/zoom frame times.
2. **Owner Visual Acceptance:** Visual clarity, label hierarchy, road/rail/waterway/extract-boundary legibility, and operational overlay contrast remain the project owner's responsibility.
3. **Out of Scope (Deferred to TKT-044+):** Dual-map mode switching & camera/lifecycle handoff with the 3D local viewer (`TKT-044`), authoritative regional routing graph, gameplay simulation rules, and cross-session static asset distribution (`TKT-046`).
