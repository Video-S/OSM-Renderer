# ADR-0019 — Lightweight Regional Vector Map (`RVMAP1` + OpenLayers `EPSG:25832`)

- **Status:** Accepted (Implementation verified on synthetic harness; pending owner real-Twente generation, hardware benchmarking, and visual acceptance under [TKT-043](../../tickets/TKT-043-regional-vector-map.md))
- **Date:** 2026-12-12
- **Related:** [TKT-043](../../tickets/TKT-043-regional-vector-map.md), [ADR-0011](./ADR-0011-baked-tiles-and-runtime-streaming.md), [ADR-0012](./ADR-0012-bounded-regional-mosaics.md), [ADR-0018](./ADR-0018-local-single-resolution-streaming-baseline.md), [Colony Sim Design Discussion](../plans/colony-sim-design-discussion.md) (§13–15), [TKT-043 Report](../reports/tkt043-regional-vector-map.md)

---

## 1. Context

Following the dual-map product direction recorded in [`docs/plans/colony-sim-design-discussion.md`](../plans/colony-sim-design-discussion.md) (§15) and the local single-resolution baseline (`TKT-042` / `ADR-0018`), regional navigation, logistics planning, exploration, security planning, and intelligence observation will be served by a **lightweight 2D strategic regional vector map** rather than streaming full-detail 3D `OSMTILE1` geometry across all of Twente.

Key architectural constraints:
1. **100% Offline Runtime:** Zero external basemap, tile CDN, glyph CDN, style server, or geocoding dependencies at runtime.
2. **Canonical OSM Provenance:** Must derive directly from the immutable canonical Overijssel OSM SQLite store (`overijssel-261114-8ae28196`, `OverijsselOsmStore`) with zero dependency on `OSMTILE1` 3D triangle bakes.
3. **Exact Coordinate & Identity Interoperability:** Must align with `RegionalProjection.ts` (`EPSG:25832` UTM Zone 32N), `TileGrid.ts` (`1,024 m` tile keys `tx_..._ty_...`), and stable OSM feature IDs so destinations selected on the regional map hand off accurately to the local 3D renderer (`TKT-044`).
4. **Strategic Planning Interface:** Must support dynamic moving symbols, editable multi-waypoint routes, editable area/polygon planning zones, and player-filtered intelligence overlays strictly decoupled from static geography.
5. **Display Generalization ≠ Authoritative Navigation:** Visual simplification of roads/railways for regional readability must remain independent of any future server-side authoritative routing graph.

---

## 2. Evaluated Rendering Technologies

Established mapping libraries were evaluated before considering a custom renderer:

| Candidate | License | Rendering Engine | Native `EPSG:25832` UTM | Offline Labels & Assets | Interactive Route/Polygon Editing | Bundle Cost (gzipped) | Key Trade-Offs |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **OpenLayers (`ol` v10) — CHOSEN** | BSD-2-Clause | HTML5 Canvas 2D (`VectorImageLayer` bitmap cache + `VectorLayer`) | **Yes** — custom projection wired directly to `RegionalProjection.ts` (zero `proj4`) | Native Canvas 2D text + built-in `declutter: true`; zero SDF glyph PBF pipeline | **Built-in** (`Draw`, `Modify`, `forEachFeatureAtPixel` RBush) | **110.2 kB** JS + **1.35 kB** CSS (measured code-split Vite chunk; 0 kB on 3D viewer) | Zero extra WebGL context (avoids dual-map GPU contention in TKT-044); exact meter alignment; Canvas2D requires offline generalization to stay lightweight at regional scale |
| **MapLibre GL JS** | BSD-3-Clause | WebGL2 | No (Web Mercator `EPSG:3857` / WGS84; ~1.63× scale distortion at 52.3°N) | Requires local SDF font glyph `.pbf` toolchain or DOM overlay for offline text | External plugin or custom pointer state machine | ~220–260 kB | Excellent for dense MVT datasets, but spawns a second WebGL2 context competing with Three.js and adds offline glyph-PBF build/asset overhead |
| **Leaflet** | BSD-2-Clause | Canvas 2D / SVG | Plugin (`proj4leaflet`) | No built-in label collision decluttering | Requires third-party plugins (`leaflet-draw` / `leaflet-geoman`) | ~42 kB | Raster-tile-centric architecture; weaker spatial vector picking and polygon editing ergonomics without plugins |
| **deck.gl** | MIT | WebGL2 / WebGPU | Custom view / Mercator default | Complex SDF/bitmap icon & label setup | No native GIS draw/modify interactions | > 500 kB | Heavy runtime and separate WebGL2 context; over-engineered for a lightweight 2D planning map |
| **Minimal Custom Canvas2D Renderer** | Internal | HTML5 Canvas 2D | Yes | Manual collision & HiDPI scaling | Must build pan/zoom inertia, RBush picking, vertex editing, snapping from scratch | ~15–20 kB | Lowest bundle size, but high ongoing maintenance burden for editing interactions, decluttering, and standard vector interoperability |

### Decision

Adopt **OpenLayers (`ol` v10)** in **native `EPSG:25832` UTM Canvas 2D mode**, code-split lazily behind `?view=regional-map` (`src/App.tsx`):
- Registers `EPSG:25832` directly using `geoToUtm32N` / `utm32NToGeo` from `src/world/tiling/RegionalProjection.ts` (`src/world/regionalMap/RegionalMapProjectionOl.ts`), achieving **`0.0000 m` pixel↔UTM round-trip error** in headless browser verification with zero `proj4` dependency.
- Uses **zero WebGL contexts**, eliminating GPU context pressure when `TKT-044` later pairs the regional map with the Three.js 3D renderer.
- Renders static generalized base layers via `VectorImageLayer` (offscreen bitmap caching during interactive pan/zoom), settlement labels via `VectorLayer` with `declutter: true`, and dynamic operational overlays (moving symbols, editable routes, editable zones, decoupled intelligence sectors) via lightweight dedicated `VectorLayer`s.
- Ships native TypeScript definitions, built-in `Draw` / `Modify` interactions for route and zone authoring, and adds **0 bytes** to the existing 3D viewer's initial JS bundle (`RegionalVectorMapView` code-splits to `396.72 kB` min / `110.24 kB` gzipped + `5.26 kB` CSS).

---

## 3. Data Preparation, Storage Format (`RVMAP1`), and Generalization

### Offline Preparation (`RegionalVectorMapBuilder.ts` + `scripts/build-regional-vector-map.ts`)
- Reads directly from the canonical `overijssel-261114-8ae28196.sqlite` spatial store after validating snapshot identity and SHA-256 via `OverijsselOsmStore` (zero dependency on `OSMTILE1` 3D tiles).
- Filters tags **before** resolving node coordinates, discarding incidental clutter (`natural=tree`, `amenity=bench`, `amenity=waste_basket`, `highway=street_lamp`, `highway=footway|path|cycleway|service|residential|steps`, `barrier=*`, small sheds/garages/houses, non-physical route relations) and recording exact omitted counts in metadata.
- **Multipolygon & Hole Correctness (`RVMAP1` v1.1.0):** Both `land_water_overview` and `strategic_footprints` assemble full OSM multipolygon relations (stitching both `outer` and `inner` member ways up to 5,000 members), preserving all significant disconnected outer polygons (`MultiPolygon` / `Polygon`) under stable `osm:relation:<id>` identities, assigning significant inner holes (e.g., islands in water, clearings in forests, building courtyards) to their smallest containing outer ring with explicit **CCW outer / CW inner** winding for Canvas 2D nonzero fill, omitting only below-threshold holes (`omittedCounts.smallHolesOmitted`), and preserving valid parts of incomplete relations while tagging `incomplete: 'true'` and incrementing `omittedCounts.incompleteRelationPartsOmitted`.
- **Visual Transport Continuity (Non-Authoritative):** Before dropping short linear transport ways, an ephemeral per-mode (`road`, `rail`, `water_linear`) Union-Find pass over shared OSM node IDs preserves short connecting ways (bridges, rail switches, roundabouts, short secondary connectors meeting primary corridors) whenever their connected component exceeds the layer's minimum corridor length or connects to a primary transport corridor. Only isolated short stubs are dropped (`omittedCounts.isolatedShortTransportOmitted`). Shared junction vertices are pinned during Douglas-Peucker simplification (`simplifyPolylineUtm(..., pinnedIndices)`) so T-junctions stay visually attached. This continuity pass is purely a build-time cartographic filter and is **not** a routing graph.
- Projects geometries to `EPSG:25832` UTM meters aligned 1:1 with `RegionalMosaicPlan` (`twente-pilot` or `twente-full`) and embeds the authentic `OVERIJSSEL_BOUNDARY_RING` extract perimeter so out-of-extract territory (Gelderland SW, Germany E/SE/NE) is unmistakably indicated.

### Versioned Storage Format (`RVMAP1` v1.1.0 SQLite) & Canonical Provenance
- Stored as a single self-contained `.rvmap.sqlite` file (`RegionalVectorMapSqliteStore.ts`, written atomically via temp-file rename; refuses overwrite without `--force`; never touches existing baked assets).
- **Strict Canonical Provenance Enforcement:** Opening a pack validates format, schema (`1.1.0`), indexed SQLite `snapshot_id`/`source_sha256` column agreement with `metadata_json`, and canonical Overijssel identity (`overijssel-261114-8ae28196` + SHA-256 `8ae28196...`) by default. Synthetic (`snapshotMode: 'synthetic'`) and custom non-canonical (`snapshotMode: 'custom'`) packs are rejected unless explicitly opted in (`allowSynthetic: true` / `allowCustomSnapshot: true` or `OVERIJSSEL_REGIONAL_VECTOR_MAP_ALLOW_SYNTHETIC=1` / `OVERIJSSEL_ALLOW_CUSTOM_SNAPSHOT=1`). Outside development (`NODE_ENV=production`), automatic synthetic fallback is disabled and missing packs return HTTP `503 RVMAP_NOT_FOUND`.
- Partitioned into **7 semantic layers across 3 progressive zoom tiers** supporting `Point`, `LineString`, `Polygon`, and `MultiPolygon` geometries:
  - **Overview (loaded immediately at startup):** `extract_boundary` (25 m tol), `land_water_overview` (22 m tol, >= 25,000 m² areas / >= 8,000 m² water, >= 2,500 m² holes), `transport_primary` (14 m tol — motorway/trunk/primary/secondary roads, main railways, rivers/canals), `settlements_major` (cities, towns, villages, major rail stations).
  - **Regional (lazy-loaded at `<= 28 / 24 m/px`):** `transport_secondary` (6 m tol — tertiary/unclassified connectors, rail sidings, named streams), `settlements_minor` (suburbs, quarters, hamlets, strategic POIs).
  - **District (lazy-loaded at `<= 12 m/px`):** `strategic_footprints` (2.5 m tol — industrial/warehouse/hospital/station/civic/named footprints `>= 350–600 m²`, >= 300 m² courtyard holes, omitting ordinary houses/sheds).
- Coordinates are delta-encoded in integer decimeters relative to the region's UTM origin (`RVMAP_COORDINATE_SCALE = 10`, anchor quantization error `<= 0.15 m`) and deflate-compressed (`zlib` level 6) with per-layer SHA-256 verification and direct `Content-Encoding: deflate` HTTP passthrough (`/api/regional-map/manifest`, `/api/regional-map/layers/:layerId`), emitting `X-RVMAP-Snapshot-Mode` and `X-OSM-Source-Sha256` provenance headers.

### Session-Scoped Layer Loading Lifecycle (`RegionalLayerLifecycle.ts`)
- Every map mount or dataset reload creates a dedicated `RegionalLayerLifecycleController` with a monotonic `sessionId` and `AbortController`.
- Unmounting or replacing the map aborts all in-flight manifest and layer requests and ignores any late-resolving responses before feature conversion or source mutation (preventing stale writes during future `TKT-044` dual-map transitions).
- Asynchronous detail-layer failures transition the affected layer explicitly to `'error'` without unhandled promise rejections or 60 Hz zoom-driven retry storms, surfacing per-layer and bulk retry actions in the UI.

---

## 4. Architectural Boundaries & Consequences

1. **Display Geometry vs. Authoritative Navigation:** Every `RVMAP1` manifest and layer payload carries `nonAuthoritativeDisplayGeometry: true`. Generalized display polylines and visual continuity preservation must never be treated as a validated routing network or pathfinding graph.
2. **Static Geography vs. Dynamic Overlays & Intelligence:** Static OSM layers, synthetic operational overlays (`RegionalOperationalOverlays.ts`: moving units, planned routes, planning zones), and player-filtered intelligence sectors live in separate data structures and OpenLayers layers. Static roads/water/settlements remain legible regardless of whether intelligence is recent, stale, unscouted, or hidden.
3. **Standalone Scope (No TKT-044 Coupling):** Accessed standalone via `?view=regional-map` and emits `RegionalDestinationHandoff` payloads (`utmEasting`, `utmNorthing`, `lon`, `lat`, `worldX`, `worldZ`, `tx`, `ty`, `tileId`) ready for future `TKT-044` dual-map lifecycle integration without implementing mode switching yet.
4. **Known Limitations:**
   - Real-Twente pack generation (`overijssel-261114-8ae28196.sqlite`), real-data pan/zoom frame pacing, and visual cartographic usefulness/readability have **not yet been evaluated on the owner's hardware**; only the synthetic Twente corridor harness has run locally in this sandbox.
   - Very dense urban areas on the real 49 × 41 km Twente dataset may warrant tuning `strategic_footprints` or `transport_secondary` min-area/min-length thresholds after owner visual review.
   - Multipolygon hole-to-outer containment uses bbox + multi-probe ray casting (`isPointInRingUtm`); deeply nested island-in-hole-in-island (depth >= 3) rings are flattened into independent significant outer polygons rather than recursive multi-level shells.
   - `RVMAP1` currently delivers whole-region per-layer bundles (which remain compact for Twente via generalization + delta-deflate). Scaling later to multi-province extents may introduce spatial chunking of the `district` tier without changing the OpenLayers `EPSG:25832` runtime contract.
