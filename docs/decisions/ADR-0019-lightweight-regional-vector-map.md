# ADR-0019 — Lightweight Regional Vector Map (`RVMAP1` + OpenLayers `EPSG:25832`)

- **Status:** Accepted (Updated `2026-12-13` with runtime memory optimization & strict offline housekeeping pass on unchanged `RVMAP1` v1.2.0 + OpenLayers Canvas2D; owner visually accepted real-Twente v1.2.0 completeness and interactive responsiveness; pending final owner hardware memory comparison under [TKT-043](../../tickets/TKT-043-regional-vector-map.md))
- **Date:** 2026-12-12 (Revised 2026-12-13)
- **Related:** [TKT-043](../../tickets/TKT-043-regional-vector-map.md), [ADR-0011](./ADR-0011-baked-tiles-and-runtime-streaming.md), [ADR-0012](./ADR-0012-bounded-regional-mosaics.md), [ADR-0018](./ADR-0018-local-single-resolution-streaming-baseline.md), [Colony Sim Design Discussion](../plans/colony-sim-design-discussion.md) (§13–15), [TKT-043 Report](../reports/tkt043-regional-vector-map.md)

---

## 1. Context

Following the dual-map product direction recorded in [`docs/plans/colony-sim-design-discussion.md`](../plans/colony-sim-design-discussion.md) (§15) and the local single-resolution baseline (`TKT-042` / `ADR-0018`), regional navigation, logistics planning, exploration, security planning, and intelligence observation will be served by a **lightweight 2D strategic regional vector map** rather than streaming full-detail 3D `OSMTILE1` geometry across all of Twente.

Key architectural constraints:
1. **100% Offline Runtime:** Zero external basemap, tile CDN, glyph CDN, style server, or geocoding dependencies at runtime.
2. **Canonical OSM Provenance:** Must derive directly from the immutable canonical Overijssel OSM SQLite store (`overijssel-261114-8ae28196`, `OverijsselOsmStore`) with zero dependency on `OSMTILE1` 3D triangle bakes.
3. **Exact Coordinate & Identity Interoperability:** Must align with `RegionalProjection.ts` (`EPSG:25832` UTM Zone 32N), `TileGrid.ts` (`1,024 m` tile keys `tx_..._ty_...`), and stable OSM feature IDs so destinations selected on the regional map hand off accurately to the local 3D renderer (`TKT-044`).
4. **Geographic Completeness ≠ Gameplay Importance:** Geographic representation must not permanently discard valid physical buildings based on speculative gameplay/strategic semantics (e.g., excluding ordinary houses, sheds, or generic `building=yes` footprints). Scale-dependent visibility and spatial chunking must be grounded solely in visual pixel significance and computational/memory cost.
5. **Strategic Planning Interface:** Must support dynamic moving symbols, editable multi-waypoint routes, editable area/polygon planning zones, and player-filtered intelligence overlays strictly decoupled from static geography (and disabled by default on startup so clean unobstructed geography renders immediately with zero idle repaint loop).
6. **Display Generalization ≠ Authoritative Navigation:** Visual simplification of roads/railways for regional readability must remain independent of any future server-side authoritative routing graph.

---

## 2. Evaluated Rendering Technologies

Established mapping libraries were evaluated before considering a custom renderer:

| Candidate | License | Rendering Engine | Native `EPSG:25832` UTM | Offline Labels & Assets | Interactive Route/Polygon Editing | Bundle Cost (gzipped) | Key Trade-Offs |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **OpenLayers (`ol` v10) — CHOSEN** | BSD-2-Clause | HTML5 Canvas 2D (`VectorImageLayer` bitmap cache + `VectorLayer`) | **Yes** — custom projection wired directly to `RegionalProjection.ts` (zero `proj4`) | Native Canvas 2D text + built-in `declutter: true`; zero SDF glyph PBF pipeline | **Built-in** (`Draw`, `Modify`, `forEachFeatureAtPixel` RBush) | **~110 kB** JS + **1.35 kB** CSS (code-split Vite chunk; 0 kB on 3D viewer) | Zero extra WebGL context (avoids dual-map GPU contention in TKT-044); exact meter alignment; `VectorImageLayer` blits cached offscreen bitmaps during `ViewHint.INTERACTING` drags while spatially chunked local layers bound Canvas2D work |
| **MapLibre GL JS** | BSD-3-Clause | WebGL2 | No (Web Mercator `EPSG:3857` / WGS84; ~1.63× scale distortion at 52.3°N) | Requires local SDF font glyph `.pbf` toolchain or DOM overlay for offline text | External plugin or custom pointer state machine | ~220–260 kB | Excellent for dense MVT datasets, but spawns a second WebGL2 context competing with Three.js and adds offline glyph-PBF build/asset overhead |
| **Leaflet** | BSD-2-Clause | Canvas 2D / SVG | Plugin (`proj4leaflet`) | No built-in label collision decluttering | Requires third-party plugins (`leaflet-draw` / `leaflet-geoman`) | ~42 kB | Raster-tile-centric architecture; weaker spatial vector picking and polygon editing ergonomics without plugins |
| **deck.gl** | MIT | WebGL2 / WebGPU | Custom view / Mercator default | Complex SDF/bitmap icon & label setup | No native GIS draw/modify interactions | > 500 kB | Heavy runtime and separate WebGL2 context; over-engineered for a lightweight 2D planning map |
| **Minimal Custom Canvas2D Renderer** | Internal | HTML5 Canvas 2D | Yes | Manual collision & HiDPI scaling | Must build pan/zoom inertia, RBush picking, vertex editing, snapping from scratch | ~15–20 kB | Lowest bundle size, but high ongoing maintenance burden for editing interactions, decluttering, and standard vector interoperability |

### Decision

Retain **OpenLayers (`ol` v10)** in **native `EPSG:25832` UTM Canvas 2D mode**, code-split lazily behind `?view=regional-map` (`src/App.tsx`):
- Registers `EPSG:25832` directly using `geoToUtm32N` / `utm32NToGeo` from `src/world/tiling/RegionalProjection.ts` (`src/world/regionalMap/RegionalMapProjectionOl.ts`), achieving **`0.0000 m` pixel↔UTM round-trip error** in headless browser verification with zero `proj4` dependency.
- Uses **zero WebGL contexts**, eliminating GPU context pressure when `TKT-044` later pairs the regional map with the Three.js 3D renderer.
- Renders static generalized base layers via `VectorImageLayer` (`imageRatio: 1.25` — reducing offscreen rasterized pixel area by `30.6%` vs `1.5`), settlement labels via `VectorLayer` with `declutter: true`, and dynamic operational overlays via lightweight dedicated `VectorLayer`s defaulted OFF at startup.
- Memoizes all OpenLayers `Style` instances via bounded caches (`RegionalMapStyles.ts`), uses fill-only building rendering above `4.5 m/px` (crisp subtle outline strokes at `<= 4.5 m/px`), and restricts curved highway route shields to segments `>= 600 m`.

### Rendering Performance Root-Cause Finding (`ViewHint.INTERACTING`)
- **Finding:** During owner hardware testing of v1.1.0, real interactive panning felt smooth even while the automated benchmark reported `Regional pan: 73.52 ms avg / 100.00 ms P95`. Inspection of `ol/renderer/canvas/VectorImageLayer.js` and `ol/interaction/DragPan.js` confirmed the exact cause:
  - OpenLayers' `DragPan` interaction calls `view.beginInteraction()` (setting `ViewHint.INTERACTING`), which allows `VectorImageLayer` to blit its pre-rasterized offscreen canvas bitmap (`< 1 ms` Canvas2D cost) instead of re-rasterizing vector paths on every frame; full vector re-rasterization occurs once when the drag settles (`view.endInteraction()`).
  - The v1.1.0 benchmark harness mutated `view.setCenter()` programmatically **without** `view.beginInteraction()`, bypassing the offscreen bitmap fast-path and forcing synchronous full re-rasterization of all `VectorImageLayer`s across `1.5² = 2.25×` viewport area on every single animation frame, compounded by uncached `Style` allocations and an active 60 Hz synthetic unit animation loop.
- **Resolution:** Upgraded the renderer (memoized styles, `imageRatio: 1.25`, fill-only district buildings, default-off demo overlays) AND upgraded the benchmark harness to transparently measure: (1) genuine Playwright pointer drag (`page.mouse` → OpenLayers `DragPan`), (2) `interactive_drag` (`ViewHint.INTERACTING`) + post-drag `settledRerenderMs`, (3) `uncached_rerender` (programmatic pan without interaction hint, explicitly labelled as worst-case per-frame re-rasterization), and (4) isolated `renderSync()` CPU draw cost.

---

## 3. Data Preparation, Storage Format (`RVMAP1` v1.2.0), and Complete Building Representation

### Offline Preparation (`RegionalVectorMapBuilder.ts` + `scripts/build-regional-vector-map.ts`)
- Reads directly from the canonical `overijssel-261114-8ae28196.sqlite` spatial store after validating snapshot identity and SHA-256 via `OverijsselOsmStore` (zero dependency on `OSMTILE1` 3D tiles).
- Discards incidental non-building map clutter (`natural=tree`, `amenity=bench`, `amenity=waste_basket`, `highway=street_lamp`, `highway=footway|path|cycleway|service|residential|steps`, `barrier=*`, non-physical route relations) while retaining **100% of valid physical building footprints**.
- **Complete Building Representation (`RVMAP1` v1.2.0):**
  - Replaces v1.1.0's selective `strategic_footprints` filter with `classifyPhysicalBuilding(tags)`, matching the 3D renderer's physical structure semantics (`FeatureCatalogue.ts`): excludes **only** explicitly non-physical building tags (`no`, `demolished`, `razed`, `removed`, `destroyed`, `proposed`, `planned`, recorded in `omittedCounts.nonPhysicalBuildingsOmitted`) and degenerate geometry (`< 4` closed ring nodes or `< 1.0 m²`, recorded in `omittedCounts.degenerateBuildingsOmitted`).
  - Preserves **all** valid houses, detached homes, terraced rows, apartments, sheds, garages, agricultural barns, greenhouses, commercial/industrial/civic buildings, and generic `building=yes` footprints with stable OSM identities (`osm:way:<id>`, `osm:relation:<id>`).
  - Applies fallback-safe ring simplification (`simplifyBuildingRingWithFallback`) so Douglas-Peucker simplification never collapses tiny valid footprints.
  - Partitions buildings strictly by **geometric footprint area** (visual pixel significance) and **computational/memory cost**, never by assumed strategic importance:
    - **`buildings_major`** (`tier: 'district'`, monolithic, active at `<= 14 m/px`, `simplifyTolerance: 1.5 m`, net area `>= 400 m²` — at `14 m/px`, a `400 m²` footprint spans `~1.4×1.4 px`; smaller buildings are sub-pixel at district scale).
    - **`buildings_detail`** (`tier: 'local'`, **spatially chunked at `4,096 m`**, active at `<= 6 m/px`, `simplifyTolerance: 0.6 m`, net area `1.0 m² .. < 400 m²`).
- **Multipolygon & Hole Correctness:** `land_water_overview`, `buildings_major`, and `buildings_detail` all assemble full OSM multipolygon relations (stitching both `outer` and `inner` member ways up to 5,000 members), preserving disconnected outer polygons (`MultiPolygon` / `Polygon`) under stable `osm:relation:<id>` identities and interior courtyard/island holes (`>= 4.0 m²` for buildings, `>= 2,500 m²` for land/water) with explicit **CCW outer / CW inner** winding. Incomplete relations retain valid parts tagged `incomplete: 'true'`.
- **Visual Transport Continuity (Non-Authoritative):** Ephemeral per-mode (`road`, `rail`, `water_linear`) Union-Find over shared OSM node IDs preserves short connecting ways (bridges, rail switches, short connectors meeting primary corridors) and pins shared T-junction vertices through Douglas-Peucker simplification. Isolated short stubs are omitted (`omittedCounts.isolatedShortTransportOmitted`). This is purely a cartographic filter and **not** a routing graph.
- Projects geometries to `EPSG:25832` UTM meters aligned 1:1 with `RegionalMosaicPlan` (`twente-pilot` or `twente-full`) and embeds `OVERIJSSEL_BOUNDARY_RING`.

### Versioned Storage Format (`RVMAP1` v1.2.0 SQLite) & Spatial Chunk Delivery
- Stored as a single self-contained `.rvmap.sqlite` file (`RegionalVectorMapSqliteStore.ts`, written atomically via temp-file rename; refuses overwrite without `--force`; never touches existing baked assets).
- Extends SQLite storage with a `layer_chunks (layer_id, cx, cy, encoding, feature_count, vertex_count, raw_bytes, compressed_bytes, sha256, payload)` table keyed by `4,096 m` UTM chunk coordinates (`cx = floor(easting / 4096)`, `cy = floor(northing / 4096)` — aligned with Twente's `4 × 1,024 m` shard grid, ~120 chunks across full Twente).
- **8 semantic layers across 4 progressive zoom tiers:**
  - **Overview (always active):** `extract_boundary` (25 m tol), `land_water_overview` (22 m tol), `transport_primary` (14 m tol), `settlements_major`.
  - **Regional (`<= 28 / 18 m/px`, monolithic):** `transport_secondary` (6 m tol), `settlements_minor`.
  - **District (`<= 14 m/px`, monolithic):** `buildings_major` (1.5 m tol, `>= 400 m²`).
  - **Local (`<= 6 m/px`, `4,096 m` spatial chunks):** `buildings_detail` (0.6 m tol, `< 400 m²`, all remaining valid physical buildings).
- **Strict Canonical Provenance & Offline HTTP Security:** Validates `RVMAP1` v1.2.0 schema, indexed `snapshot_id`/`source_sha256` agreement, and canonical Overijssel identity (`overijssel-261114-8ae28196`) by default; rejects synthetic/custom packs unless explicitly opted in; returns HTTP `503 RVMAP_NOT_FOUND` outside development instead of silent synthetic fallback. Serves `/api/regional-map/manifest`, `/api/regional-map/layers/:layerId`, and `/api/regional-map/layers/:layerId/chunks/:cx/:cy` with strict layer allowlist validation, base-10 safe integer regex validation (`/^-?\d{1,7}$/`) on `:cx`/`:cy`, parameterized SQLite lookups, and per-chunk SHA-256 verification.

### Session-Scoped Layer & Spatial Chunk Lifecycle (`RegionalLayerLifecycle.ts` & `RegionalMapProjectionOl.ts`)
- Every map mount or dataset reload creates a dedicated `RegionalLayerLifecycleController` with a monotonic `sessionId` and `AbortController`.
- **Direct Flat-Coordinate OpenLayers Decoding & Lean Feature Metadata (`decodeEncodedPayloadToOlFeatures`):** Decodes `RVMAP1` v1.2.0 delta-encoded coordinates directly into flat OpenLayers coordinate arrays (`LineString(flat, 'XY')`, `Polygon(flat, 'XY', ends)`, `MultiPolygon(flat, 'XY', endss)`), eliminating intermediate `RegionalVectorFeature` objects and nested `[easting, northing]` tuple arrays on the hot path. Attaches only compact render/inspection properties via `setProperties(props, true)` (`silent = true`), deriving OSM provenance lazily from the feature ID (`osm:way:<id>`, `osm:relation:<id>`) and inspector anchor lazily from geometry extent center when needed. Zero changes to the `RVMAP1` v1.2.0 file format are required.
- **Adaptive Residency Budgets (`REGIONAL_DEFAULT_MEMORY_POLICY`):** Viewport changes at local zoom (`<= 6 m/px`) stream only the `4,096 m` `buildings_detail` chunks intersecting the active UTM viewport (`ensureForViewport()`), governed by triple LRU residency limits that account for dense urban chunks:
  - `maxLoadedChunksPerLayer = 10` (reduced from `16`),
  - `maxLoadedFeaturesPerLayer = 45,000`, and
  - `maxEstimatedBytesPerLayer = 48 MiB` (`featureCount * 640 + vertexCount * 40`),
  strictly protecting all **live** `activeViewportKeys` so visible geography is never evicted.
- **Inactive Zoom-Out Release with Grace Period:** When the map zooms beyond `buildings_detail`'s visibility threshold (`> 6 m/px`), a `4,000 ms` grace timer (`inactiveChunkReleaseGraceMs`) prevents churn during rapid zoom reversals and then releases all resident building chunks via `VectorSource.clear(true)` (`O(1)` RBush/listener drop). Individual chunk evictions use batched `VectorSource.removeFeatures(prev)` instead of per-feature removal loops, and unmount clears all OpenLayers vector sources explicitly.
- **Bounded Chunk Preparation Concurrency & Per-Chunk Stale Cancellation:** At most `maxConcurrentChunkLoads = 2` chunks fetch/decode/commit concurrently (prioritized nearest to viewport center). Queued chunks that leave the viewport are dropped before network/decode; in-flight chunks carry per-chunk `AbortController`s aborted immediately on viewport/zoom exit; post-fetch, post-decode, and post-convert staleness guards ensure late responses can never commit obsolete geography or evict live viewport chunks.
- **Reproducible Baseline Comparison Mode:** `?memoryPolicy=baseline` restores the v1.2.0 baseline policy (`maxLoadedChunksPerLayer = 16`, no feature/byte budget, no inactive zoom-out release, unbounded concurrency, intermediate `RegionalVectorFeature` decode path) so owner hardware benchmarks can measure `v1.2.0 baseline` vs. `optimized` side by side on the exact same `twente-full-v12.rvmap.sqlite` pack.
- **Strict Zero-External-Request Offline Runtime:** Removed external Google Fonts `<link>` tags from `index.html` so runtime execution makes strictly `0` external network requests of any kind.
- Unmounting or replacing the map aborts all in-flight manifest, layer, and chunk requests and ignores late responses before feature conversion or source mutation (`TKT-044` ready).
- Layer and chunk failures transition explicitly to `'error'` without zoom/pan retry storms and expose per-layer and bulk retry controls.

---

## 4. Architectural Boundaries & Consequences

1. **Display Geometry vs. Authoritative Navigation:** Every `RVMAP1` manifest, monolithic layer, and chunk payload carries `nonAuthoritativeDisplayGeometry: true`. Generalized display geometry must never be treated as a validated routing network or pathfinding graph.
2. **Static Geography vs. Dynamic Overlays & Intelligence:** Static OSM layers, synthetic operational overlays (`RegionalOperationalOverlays.ts`), and player-filtered intelligence sectors live in separate data structures and OpenLayers layers. Demo overlays start disabled by default (`DEFAULT_OVERLAY_VISIBILITY` all `false`, unit playback paused) with a one-click toggle so geography is immediately unobstructed.
3. **Standalone Scope (No TKT-044 Coupling):** Accessed standalone via `?view=regional-map` and emits `RegionalDestinationHandoff` payloads ready for future `TKT-044` dual-map lifecycle integration.
4. **Known Limitations:**
   - **Owner Real-Twente Baseline & Remaining Gate:** The owner verified real Twente `RVMAP1` v1.2.0 (`18.66 MiB`, `484,964` features) and accepted its visual usefulness, complete building representation, and interactive responsiveness; however, v1.2.0 baseline peak JS heap reached `1,046.3 MiB` (`91.1 -> 354.6 -> 822.5 MiB` across milestones with `9` resident building chunks and `0` evictions), motivating the runtime memory optimization pass above. Side-by-side owner hardware benchmarking (`--compare-baseline`) of the optimized runtime against the existing `twente-full-v12.rvmap.sqlite` pack remains open before closing `TKT-043`.
   - **Browser Heap Retention vs. V8 GC:** Chromium's `performance.memory.usedJSHeapSize` mixes transiently allocated garbage with genuinely retained objects until V8 collects; runtime code never triggers forced GC, while the benchmark runner records both settled and diagnostic post-GC retained heap.
   - **Dense Urban Chunk Headroom:** If post-optimization real-Twente measurements still show elevated single-viewport memory in dense Enschede/Hengelo cores at `<= 6 m/px`, `maxLoadedFeaturesPerLayer`, `maxEstimatedBytesPerLayer`, or `buildings_detail` activation resolution (`6 -> 4.5 m/px`) can be tuned cleanly without altering `RVMAP1` v1.2.0.
   - Multipolygon hole-to-outer containment uses bbox + multi-probe ray casting (`isPointInRingUtm`); deeply nested island-in-hole-in-island (depth >= 3) rings are flattened into independent significant outer polygons rather than recursive multi-level shells.
