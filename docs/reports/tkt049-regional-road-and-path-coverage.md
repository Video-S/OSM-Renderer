# TKT-049 — Regional Road and Path Coverage

> **Status: `closed` (2026-12-14 — owner accepted).** Owner built `data/osm/regional-vector-map/twente-full-v14-tkt049.rvmap.sqlite` (`24,403,968` bytes / `23.27 MiB`), verified clean source-to-output building and transport reconciliation in `tkt049-twente-v14-audit.json` / `.md` (`589,916` total features; `127,466` eligible highways; `454,890` buildings = `17,061` major + `437,829` detail; `0` unexplained missing/extra features; `0` duplicate transport IDs; `0` chunk extent violations; `0` minor-highway and isolated-short-transport policy omissions), and accepted visual quality and perceived performance. No additional hardware benchmark cycle was required (no measured hardware performance parity is claimed).

---

## 1. Context & Prerequisite Closure (`TKT-048`)

`TKT-048` (Regional Building Correctness) is formally **closed** following owner acceptance of `tkt048-twente-v13-audit.json` / `.md`:

- **`454,890`** expected and emitted building features in Twente (`17,061` major + `437,829` detail).
- **`0`** unexplained missing or extra buildings, **`0`** duplicate multipolygon outer emissions, **`0`** chunk extent violations, **`76`** topology-safe simplification fallbacks, **`0`** topology rejections, unchanged pack file size.
- **Explicit hardware benchmark waiver:** the owner waived additional hardware benchmark runs for `TKT-048` (recorded explicitly as a waiver, not as measured hardware performance parity).
- Stale `F-01`–`F-04` defect wording in `GeographicCoverageAudit.ts` has been reconciled so clean `v1.3.0+` / `v1.4.0` packs mark `F-01`–`F-04` as `[RESOLVED in RVMAP1 v1.3.0+/TKT-048]` (`severity: 'low'`) while keeping them active when auditing legacy `v1.2.0` packs.

During `TKT-048` visual QA, the owner observed missing smaller roads and paths. The `tkt048-twente-v13-audit.json` baseline confirmed **`104,769`** minor highways omitted via `OMITTED_MINOR_HIGHWAYS` and **`121`** short isolated transport features omitted via minimum-length/connectivity pruning. `TKT-049` resolves those omissions in the Regional 2D `RVMAP1` pipeline without altering Local 3D (`OSMTILE1`) or Regional 2D building visibility thresholds.

---

## 2. Progressive 4-Tier Transport Presentation (`RVMAP1` v1.4.0)

**Guiding principle:** Zoom level determines whether eligible physical roads and paths are displayed, never whether they exist in the baked regional pack.

| Layer ID | Scale Tier | Delivery | Visible Resolution | Simplification Tolerance | Min Length | Included Infrastructure |
| --- | --- | --- | --- | --- | --- | --- |
| `transport_primary` | Overview (Province) | Monolithic | Always visible (`null`) | `3.0 m` | `0 m` | Motorways, trunks, primary, secondary (`*_link` included), mainline rail, major waterways (rivers, canals) |
| `transport_secondary` | Municipality | Monolithic | `<= 28 m/px` | `2.0 m` | `0 m` | Tertiary (`tertiary_link`), unclassified, busways (`busway`/`bus_guideway`), secondary rail/sidings, named streams |
| `transport_local` | Neighbourhood | Extent-aware `4,096 m` chunks | `<= 14 m/px` | `1.0 m` | `0 m` | Residential streets, living streets, `highway=road`, pedestrian streets, pedestrian plazas (`pedestrian_area`), general service roads & alleys (`service`, `service=alley`), service yards (`service_area`) |
| `transport_paths` | Close neighbourhood | Extent-aware `4,096 m` chunks | `<= 6 m/px` | `0.7 m` | `0 m` | Driveways (`service=driveway`), parking aisles (`service=parking_aisle`), agricultural/forest tracks (`track`), cycleways (`cycleway`), footways & sidewalks (`footway`), generic paths (`path`), bridleways (`bridleway`), steps (`steps`), minor pedestrian/service areas |

### Threshold & Non-Duplication Rationale

- **Overview preserved:** `transport_primary` and `transport_secondary` retain the established strategic overview and municipality transitions (`> 28 m/px` and `<= 28 m/px`) with tighter close-zoom tolerances (`3.0 m` and `2.0 m`) so junctions meet local streets cleanly without duplicating features across tiers.
- **Aligned with existing building zoom cadence:** `transport_local` activates at `<= 14 m/px` alongside `buildings_major <= 14 m/px`, and `transport_paths` activates at `<= 6 m/px` alongside `buildings_detail <= 6 m/px`. Neither building threshold was modified.
- **Zero cross-tier duplication:** every physical OSM highway way or highway-area multipolygon is assigned to exactly one layer by `classifyPhysicalHighway` in `src/server/regionalMap/RegionalVectorMapBuilder.ts`.
- **Backward compatibility:** `RVMAP_SUPPORTED_SCHEMA_VERSIONS` supports `'1.2.0'`, `'1.3.0'`, and `'1.4.0'`. Existing 8-layer `v1.2.0` and `v1.3.0` packs continue to pass integrity verification, serve via HTTP with their original `X-RVMAP-Schema-Version` header, and stream cleanly without requesting absent `transport_local`/`transport_paths` layers.

---

## 3. Physical Highway Classification, Geometry Rules & Exclusions

Both `RegionalVectorMapBuilder.ts` and `GeographicCoverageAudit.ts` share a single exported `classifyPhysicalHighway(tags, options)` function (zero parallel classification).

### Eligible Physical Highways & Geometry Semantics

- **Zero arbitrary length/isolation omission:** the TKT-043 `DisjointSet` isolation filter and `minLengthMeters` thresholds are removed (`isolatedShortTransportOmitted = 0`, `minorRoadsOmitted = 0`). Short cul-de-sacs, bridges, switches, steps, and isolated physical footpaths are preserved.
- **Closed loops vs. areas:** closed ways default to `LineString` (preserving roundabouts, `junction=circular|jughandle`, and unmarked residential turning loops) and are simplified with loop-safe `simplifyTransportLineSafelyUtm` so loops never collapse below 4 vertices or break closure. Explicit `area=yes` non-loop closed ways and `type=multipolygon` highway relations emit `Polygon`/`MultiPolygon` (`pedestrian_area` / `service_area`) with outer-way deduplication that never suppresses adjacent linear roads sharing boundary nodes.
- **Cross-tier junction pinning:** shared OSM node IDs across all road tiers (`transport_primary`, `transport_secondary`, `transport_local`, `transport_paths`), railways, and highway-area boundaries are pinned during polyline simplification so intersections and crossings remain geometrically connected.
- **Grade separation (`InfrastructurePlacementClassifier.ts` reuse):** linear transport features record compact `placement` (`elevated`, `underground_tunnel`, `covered_passage`, `open_cutting`) and non-zero `layer` onto both baked payloads and compact OpenLayers features. `RegionalMapStyles.ts` renders bridges with dark abutment casings and elevated z-order (`layer * 4` shifts), tunnels with translucent dashed strokes below surface features, and covered passages with distinct dashed casings; the click inspector surfaces `Grade Separation` and `OSM Layer`.

### Explicit, Auditable Exclusions

| Exclusion Category | OSM Tag Pattern | Omitted Counter |
| --- | --- | --- |
| Non-physical lifecycle | `highway=proposed`, `abandoned`, `disused`, `demolished`, `razed`, `removed`, `destroyed`, `no` | `nonPhysicalHighwaysOmitted` |
| Under construction | `highway=construction` | `constructionHighwaysOmitted` |
| Indoor corridors | `highway=corridor`, `indoor=yes`, `indoor=corridor` | `indoorCorridorsOmitted` |
| Non-linear highway tags | `bus_stop`, `platform`, `crossing`, `turning_circle`, `turning_loop`, `mini_roundabout`, `street_lamp`, `traffic_signals`, `stop`, `give_way`, `speed_camera`, `elevator`, `milestone`, `rest_area`, `services`, `emergency_access_point`, `passing_place`, `toll_gantry` | `nonLinearHighwayTagsOmitted` |
| Degenerate geometry | `< 2` resolved nodes, zero-length polylines, or `< 1 m²` area slivers | `degenerateHighwaysOmitted` |

---

## 4. Chunking, Combined Residency Budgets & Expected Twente Scale (Estimate)

- **Extent-aware `4,096 m` spatial chunking:** `transport_local` and `transport_paths` reuse the `v1.3.0` extent-aware chunk schema (`layer_chunks` `min_easting`/`min_northing`/`max_easting`/`max_northing` + 8-tuple `availableChunks`). Long streets or cycleways straddling chunk seams keep single chunk ownership with zero duplication and are discovered whenever the viewport intersects any part of their actual extent.
- **Combined cross-layer residency budgets (`RegionalLayerLifecycle.ts`):** `REGIONAL_DEFAULT_MEMORY_POLICY` enforces combined limits across `buildings_detail`, `transport_local`, and `transport_paths` (`maxTotalLoadedChunks: 24`, `maxTotalLoadedFeatures: 75,000`, `maxTotalEstimatedBytes: 72 MiB`), strictly protecting every active viewport chunk across all active layers, cancelling stale inflight chunk requests, and releasing all three chunked layers back to `0` chunks after zoom-out grace (`4,000 ms`).
- **Expected Twente pack impact *(estimate — not yet measured on real data)*:** adding the previously omitted `104,769` minor highways + `121` short segments (~`105k` polylines/plazas partitioned across ~`100–120` active `4,096 m` chunks per tier) is estimated to add roughly `12–25 MiB` compressed SQLite footprint to the Twente pack while keeping initial overview memory nearly unchanged because `transport_local` and `transport_paths` remain unloaded above `14 m/px` and `6 m/px`. Actual real-dataset sizes and feature counts will be measured when the owner builds `twente-full-v14-tkt049.rvmap.sqlite`.

---

## 5. Owner Verification Instructions (Windows PowerShell — Direct `npx tsx`)

Do **not** overwrite the accepted `twente-full-v12.rvmap.sqlite` or `twente-full-v13-tkt048.rvmap.sqlite` packs. Build the TKT-049 candidate to a new versioned file using direct `npx tsx` invocations:

```powershell
# 1. Build Twente v1.4.0 candidate pack
npx tsx scripts/build-regional-vector-map.ts --preset=twente-full --index=data/osm/overijssel-261114-8ae28196.sqlite --out=data/osm/regional-vector-map/twente-full-v14-tkt049.rvmap.sqlite

# 2. Run geographic coverage + source-to-output building & transport completeness audit
npx tsx scripts/audit-geographic-coverage.ts --no-pbf --index=data/osm/overijssel-261114-8ae28196.sqlite --local-mosaic=data/osm/twente-full-1024m-foliage-fix/mosaic.json --regional-map=data/osm/regional-vector-map/twente-full-v14-tkt049.rvmap.sqlite --out-json=docs/reports/tkt049-twente-v14-audit.json --out-md=docs/reports/tkt049-twente-v14-audit.md

# 3. Launch the viewer pointing at the new v1.4.0 pack
$env:OVERIJSSEL_REGIONAL_VECTOR_MAP_PATH = "data/osm/regional-vector-map/twente-full-v14-tkt049.rvmap.sqlite"
$env:OVERIJSSEL_REGIONAL_MOSAIC_PATH = "data/osm/twente-full-1024m-foliage-fix/mosaic.json"
npm run dev
```

### Representative Twente Visual QA Areas

In addition to the exact verified OSM way/relation IDs and WGS84 coordinates automatically emitted in Section `6c` of `docs/reports/tkt049-twente-v14-audit.md`, inspect the following Twente locations across province (`> 28 m/px`), municipality (`<= 28 m/px`), neighbourhood (`<= 14 m/px`), and close neighbourhood (`<= 6 m/px`) zoom levels:

| Area | Approximate WGS84 | What to Verify |
| --- | --- | --- |
| Enschede City Center / Oude Markt | `52.2215°N, 6.8937°E` | Pedestrian plazas (`pedestrian_area`), residential grids, alleys, footways, cycleways, dense buildings (`<= 14` / `<= 6 m/px` unchanged) |
| Hengelo Center & Rail Corridor | `52.2625°N, 6.7935°E` | Grade-separated road/cycleway bridges and rail underpasses/tunnels, level crossing junction alignment, service roads & parking aisles |
| Almelo Center & Canal Crossings | `52.3567°N, 6.6625°E` | Canal bridges (`elevated` casing + elevated z-order), residential streets, roundabouts preserved as closed loops |
| Delden / Twickel Estate Rural Perimeter | `52.2602°N, 6.7115°E` | Agricultural/forest `track` networks, rural `cycleway`/`path`/`bridleway` connectivity at `<= 6 m/px` |
| Haaksbergen / Buurserzand | `52.1558°N, 6.7418°E` | Rural tracks, short isolated paths, farm driveways (`service=driveway`), and chunk-boundary continuity when panning |

---

## 6. Empirical Acceptance Results & Closure Verification (`2026-12-14`)

### Owner Real-Twente `v1.4.0` Results (`tkt049-twente-v14-audit.json` / `.md`, accepted)

| Metric | Measured v1.4.0 Result |
| --- | ---: |
| Pack path | `data/osm/regional-vector-map/twente-full-v14-tkt049.rvmap.sqlite` |
| Pack size | `24,403,968` bytes (`23.27 MiB`) |
| Total geographic features | `589,916` |
| Eligible highway features | `127,466` |
| Building features | `454,890` (`17,061` major + `437,829` detail) |
| Unexplained missing or extra building & highway features | `0` |
| Duplicate transport IDs | `0` |
| Chunk extent violations | `0` |
| Minor-highway and isolated-short-transport policy omissions | `0` |
| Visual quality & perceived performance | **Owner accepted** |
| Additional hardware benchmark cycle | **Not required by owner** *(not claimed as measured hardware performance parity)* |

### Verified in Linux x64 Sandbox (`2026-12-14`)

- **Targeted regression & E2E suites (5 files):** `61` passed, `0` failed, `1` skipped (canonical local Overijssel SQLite/PBF absent in sandbox). Covers all 14 TKT-049 scenarios plus `v1.2.0` (8-layer, 4-tuple) and `v1.3.0` (8-layer, 8-tuple) backward compatibility and Playwright workspace E2E.
- **Full regression suite (all 65 `src/world/*.test.ts` files, `--test-concurrency=1`):** **`580` passed, `9` failed, `3` skipped (`592` total)** — **`0` new regressions**. All `9` failures are the same pre-existing unrelated Local 3D geometry/road-network test failures previously recorded across `TKT-042`–`TKT-044` (and `3` skips are canonical local-disk dataset guards).
- **API documentation:** `npm run docs:api` — **0 errors**, 5 pre-existing unrelated TypeDoc warnings.
- **Type check & build:** `npm run lint` (`0` errors) and `npm run build` (`vite build` succeeded).

`TKT-049` is formally **closed**. Remaining regional land-use, ground-cover, water-body, and linear waterway coverage is tracked under `TKT-050`.
