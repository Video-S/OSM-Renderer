# TKT-050 — Regional Land and Water Coverage

> **Closed on 2026-12-14.** Owner verification is recorded in section 6.

---

## 1. Context & Empirical Baseline (`TKT-047`–`TKT-049`)

`TKT-049` is formally **closed** (`2026-12-14`) after owner acceptance of `twente-full-v14-tkt049.rvmap.sqlite` (`589,916` features; `127,466` eligible highways; `454,890` buildings = `17,061` major + `437,829` detail; `24,403,968` bytes / `23.27 MiB`; `0` unexplained deltas; visual and perceived performance accepted).

Prior to `TKT-050`, Regional 2D land and water representation was limited to a single monolithic `land_water_overview` layer using coarse area thresholds (`>= 25,000 m²` land / `>= 8,000 m²` water) and a narrow classifier. The empirical Overijssel inventory (`tkt047-overijssel-audit_9f071b4f.json`) and Twente `RVMAP1` pack inspection established the scale of missing land and hydrology features:

- **Twente `smallAreasOmitted` baseline:** `45,754`–`45,799` polygons dropped solely by the `25,000 m²` / `8,000 m²` area cutoffs (`1,470` `smallHolesOmitted` under the former `2,500 m²` hole threshold).
- **Major Overijssel dataset categories previously omitted or under-represented:** `landuse=grass` (`113,023`), `landuse=forest` (`62,585`), `natural=water` (`23,525`), `landuse=farmland` (`17,106`), `amenity=parking` (`15,607`, distinct from `23,829` individual `amenity=parking_space` stalls), `landuse=meadow` (`11,659`), `natural=shrubbery` (`11,205`), `waterway=ditch` (`8,642`), `natural=scrub` (`7,162`), `waterway=stream` (`5,434`), `tunnel=culvert` (`4,655`), `landuse=static_caravan` (`4,308`), `leisure=garden` (`4,190`), `landuse=residential` (`3,514`), `leisure=pitch` (`3,215`), `natural=wetland` (`2,997`), `leisure=playground` (`2,786`), and `waterway=drain` (`2,296`).

`TKT-050` upgrades the Regional 2D pipeline to `RVMAP1` v1.5.0 without modifying Local 3D (`OSMTILE1`) or altering Regional 2D building (`<= 14 m/px`, `<= 6 m/px`) or transport (`null`, `<= 28 m/px`, `<= 14 m/px`, `<= 6 m/px`) visibility thresholds.

---

## 2. Progressive 16-Layer Schema & Visibility Policy (`RVMAP1` v1.5.0)

**Guiding principle:** Display scale determines whether eligible physical land and water features are rendered, never whether they exist in the baked regional pack.

| Layer ID | Domain / Tier | Delivery | Visible Resolution | Simplification Tolerance | Area / Feature Partition |
| --- | --- | --- | --- | --- | --- |
| `extract_boundary` | Overview | Monolithic | Always (`null`) | `25.0 m` | Overijssel extract boundary & region frame |
| `land_water_overview` | Land — Overview | Monolithic | Always (`null`) | `10.0 m` | Land polygons `>= 25,000 m²` (forests, farmland, large parks, urban/industrial zones) |
| `land_regional` | Land — Regional | Monolithic | `<= 28 m/px` | `4.0 m` | Land polygons `2,500 – 25,000 m²` (meadows, orchards, heath, wetlands, quarries, parks) |
| `land_local` | Land — Neighbourhood | Extent-aware `4,096 m` chunks | `<= 14 m/px` | `1.5 m` | Land polygons `250 – 2,500 m²` (neighbourhood parks, pitches, cemeteries, allotments, surface parking, civic squares) |
| `land_detail` | Land — Close | Extent-aware `4,096 m` chunks | `<= 6 m/px` | `0.7 m` | Fine ground cover `1.0 – 250 m²` (playgrounds, gardens, grass verges, small paved/surface plots) |
| `water_overview` | Water — Overview | Monolithic | Always (`null`) | `8.0 m` | Water bodies `>= 8,000 m²`; major linear rivers & canals (`waterway=river`, `canal`, `fairway`) |
| `water_regional` | Water — Regional | Monolithic | `<= 28 m/px` | `3.0 m` | Water bodies `1,000 – 8,000 m²`; all surface `waterway=stream` (named and unnamed) & `waterway=riverbank` |
| `water_detail` | Water — Neighbourhood / Close | Extent-aware `4,096 m` chunks | `<= 14 m/px` (`< 100 m²` ponds gated `<= 6 m/px` in style) | `0.8 m` | Water bodies/ponds `1.0 – 1,000 m²`; surface ditches (`waterway=ditch`), drains (`waterway=drain`), brooks & small channels (`> 0.5 m`) |
| `transport_primary` | Transport — Overview | Monolithic | Always (`null`) *(unchanged)* | `3.0 m` | Motorways, trunks, primary, secondary, mainline rail |
| `transport_secondary` | Transport — Municipality | Monolithic | `<= 28 m/px` *(unchanged)* | `2.0 m` | Tertiary, unclassified, busways, secondary rail/sidings |
| `transport_local` | Transport — Neighbourhood | Extent-aware `4,096 m` chunks | `<= 14 m/px` *(unchanged)* | `1.0 m` | Residential, living streets, pedestrian streets/plazas, general service roads |
| `transport_paths` | Transport — Close | Extent-aware `4,096 m` chunks | `<= 6 m/px` *(unchanged)* | `0.7 m` | Driveways, parking aisles, tracks, cycleways, footways, paths, bridleways, steps |
| `buildings_major` | Buildings — Neighbourhood | Monolithic | `<= 14 m/px` *(unchanged)* | `1.5 m` | Physical buildings `>= 400 m²` net area |
| `buildings_detail` | Buildings — Close | Extent-aware `4,096 m` chunks | `<= 6 m/px` *(unchanged)* | `0.6 m` | Physical buildings `1.0 – 400 m²` net area |
| `settlements_major` | Annotations — Overview | Monolithic | Always (`null`) | `0 m` | Cities, towns, major rail stations |
| `settlements_minor` | Annotations — Regional | Monolithic | `<= 28 m/px` | `0 m` | Villages, suburbs, hamlets, neighbourhoods |

### Backward Compatibility

`RVMAP_SUPPORTED_SCHEMA_VERSIONS` supports `'1.2.0'`, `'1.3.0'`, `'1.4.0'`, and `'1.5.0'`. `RegionalVectorMapSqliteStore.verifyAllLayersIntegrity()`, `RegionalLayerLifecycleController.ensureForViewport()`, and `RegionalVectorMapView.tsx` inspect the loaded manifest's layer list so existing 8-layer `v1.2.0`/`v1.3.0` and 10-layer `v1.4.0` packs verify, serve, and stream cleanly without requesting v1.5.0-only layers.

---

## 3. Classification, Deterministic Drawing Order & Exclusions

Both `RegionalVectorMapBuilder.ts` and `GeographicCoverageAudit.ts` share the single exported `classifyPhysicalLandOrWater(tags, options)` and `selectLandWaterPolygonLayerId(domain, netAreaSqMeters)` functions.

### Deterministic 7-Tier Rendering Order

OpenLayers layer `zIndex` values in `RegionalVectorMapView.tsx` and intra-layer style `zIndex` bands in `RegionalMapStyles.ts` enforce strict bottom-to-top cartographic stacking:

1. **Broad functional land-use backgrounds** (`farmland`, `built_up`, `industrial_zone`, `commercial_zone`, `railway_land`, `civic_campus`, `quarry`, `military_zone` — intra-layer `zIndex: 1–5`).
2. **Specific physical ground-cover surfaces** (`forest`, `orchard`, `meadow`, `grass`, `heath`, `scrub`, `wetland`, `bare_ground`, `park`, `recreation`, `allotments`, `cemetery`, `garden`, `pitch`, `playground` — intra-layer `zIndex: 10–18`).
3. **Paved civic & surface parking areas** (`parking`, `civic_square`, `aeroway_paved` — intra-layer `zIndex: 20–22`).
4. **Water bodies & linear surface waterways** (`water_overview: 13`, `water_regional: 14`, `water_detail: 15`; intra-layer `water_body: 25`, `water_pond: 26`, `waterway_*: 27–29`; `intermittent=yes` / `seasonal=*` rendered with translucent/dashed styling).
5. **Transport infrastructure** (`transport_paths: 20`, `transport_local: 22`, `transport_secondary: 24`, `transport_primary: 26`, with grade-separated bridges elevated above water and roads).
6. **Building footprints** (`buildings_major: 32`, `buildings_detail: 34`).
7. **Map annotations & operational overlays** (`settlements_minor: 42`, `settlements_major: 45`, operational overlays `50–75`).

### Explicit, Auditable Exclusion Policy

| Exclusion Category | OSM Tag Pattern | Omitted Counter | Rationale |
| --- | --- | --- | --- |
| Buried culverts & underground waterways | `waterway=*` with `tunnel=culvert`, `tunnel=yes`, `covered=yes`, or `location=underground` (classified via `InfrastructurePlacementClassifier.ts`) | `buriedCulvertsOmitted` | Excluded from exposed surface water layers so subterranean pipes/culverts do not draw over roads or ground surfaces |
| Non-surface parking & micro stalls | `amenity=parking` with `parking=multi-storey\|underground\|rooftop\|carports\|sheds`, plus individual `amenity=parking_space` stalls | `nonSurfaceOrStallParkingOmitted` | Multi-storey garages are represented by their physical building footprints; individual 2.5 × 5 m stall rectangles add extreme polygon clutter |
| Non-physical lifecycle land/water | `landuse\|natural\|leisure\|waterway=proposed\|planned\|abandoned\|disused\|demolished\|razed\|removed\|destroyed\|construction` | `nonPhysicalLandWaterOmitted` | Non-physical or unbuilt lifecycle records |
| Degenerate geometry / slivers | Polygons `< 1.0 m²` net area, inner holes `< 4.0 m²`, or waterways `<= 0.5 m` | `degenerateLandWaterOmitted` / `smallHolesOmitted` | Unrenderable sub-meter digitization slivers; meaningful islands `>= 4.0 m²` are retained |
| Unrecoverable source topology | Self-intersecting outer rings failing `simplifyLandWaterPolygonSafelyUtm` | `landWaterTopologyRejected` | Prevents corrupted Canvas2D fills while rescuing valid outers whose raw inner ring is malformed |
| Oversized relations exceeding ceiling | Multipolygon relations with `> 50,000` way members (raised from `5,000`) | `largeRelationsMemberLimitOmitted` | Prevents silent dropping of large real-world forest/farmland/water multipolygons while preserving bounded memory safety |

### Multipolygon & Multi-Tag Correctness

- **Precedence & deduplication:** multipolygon relations check `building -> highway_area -> land_water -> untagged outer inheritance`. Outer ways already emitted by a valid land/water multipolygon (including outer-only-tagged relations) are suppressed from duplicate standalone emission, while valid closed outers on partially clipped border relations are retained with `incomplete='true'`.
- **Multi-tag non-suppression:** the standalone barrier guard only skips bare barriers without land/water semantics, preserving fenced parks, playgrounds, sports pitches, and surface parking (`barrier=fence + leisure=park`). Building shells (`building=*`) and pedestrian plaza `highway_area` polygons remain owned by their respective pipelines without duplicate land emission.
- **Shared waterway confluences:** shared OSM node IDs across waterways are pinned during polyline simplification so streams, ditches, drains, and canals connect cleanly.

---

## 4. Chunking, Combined Residency Budgets & Expected Twente Scale (Estimate)

- **Large-polygon monolithic retention vs. local/detail chunking:** keeping polygons `>= 2,500 m²` (land) and `>= 1,000 m²` (water) in monolithic `land_water_overview` / `land_regional` / `water_overview` / `water_regional` layers prevents multi-kilometer forests, farmland tracts, and lakes from inflating `4,096 m` chunk extent boxes.
- **Extent-aware `4,096 m` chunking:** `land_local`, `land_detail`, and `water_detail` reuse the 8-tuple `availableChunks` extent-aware index (`layer_chunks`), guaranteeing zero chunk-boundary pop-in for straddling neighbourhood parks, gardens, ponds, and ditches with zero cross-chunk duplication.
- **Combined 6-layer cross-layer residency budgets (`RegionalLayerLifecycle.ts`):** `REGIONAL_DEFAULT_MEMORY_POLICY` scales combined residency limits across all 6 chunked layers (`buildings_detail`, `transport_local`, `transport_paths`, `land_local`, `land_detail`, `water_detail`) to **`maxTotalLoadedChunks: 42`**, **`maxTotalLoadedFeatures: 110,000`**, and **`maxTotalEstimatedBytes: 96 MiB`** (retaining per-layer caps of `10` chunks / `45,000` features / `48 MiB`, `4,000 ms` zoom-out release grace, concurrency `2`, and strict active-viewport protection).
- **Canvas2D close-zoom styling cost control:** `styleLandWaterFeature` renders `land_local` and `land_detail` fill-only above `8 m/px` (avoiding thousands of stroke passes at mid-zoom) and `styleWaterFeature` caches memoized styles while gating `< 100 m²` ponds to `<= 6 m/px`.
- **Expected Twente pack impact *(estimate — not yet measured on real data)*:** adding full Twente land polygons (~`150k–220k` polygons across all 4 tiers) and small ponds/streams/ditches/drains (~`15k–25k` water features) is estimated to add roughly `18–35 MiB` compressed SQLite footprint (totaling ~`42–60 MiB`), while keeping province/municipality initial load lightweight because `land_local`, `land_detail`, and `water_detail` stay unloaded until neighbourhood/close zoom. Actual empirical numbers will be measured when the owner builds `twente-full-v15-tkt050.rvmap.sqlite`.

---

## 5. Owner Verification Instructions (Windows PowerShell — Direct `npx tsx`)

Do **not** overwrite the accepted `twente-full-v12.rvmap.sqlite`, `twente-full-v13-tkt048.rvmap.sqlite`, or `twente-full-v14-tkt049.rvmap.sqlite` packs, or `data/osm/twente-full-1024m-foliage-fix/mosaic.json`. Build and audit the TKT-050 candidate to a new versioned file using direct `npx tsx` invocations:

```powershell
# 1. Build Twente v1.5.0 candidate pack
npx tsx scripts/build-regional-vector-map.ts --preset=twente-full --index=data/osm/overijssel-261114-8ae28196.sqlite --out=data/osm/regional-vector-map/twente-full-v15-tkt050.rvmap.sqlite

# 2. Run geographic coverage + source-to-output building (6b), transport (6c), and land & water (6d) completeness audit
npx tsx scripts/audit-geographic-coverage.ts --no-pbf --index=data/osm/overijssel-261114-8ae28196.sqlite --local-mosaic=data/osm/twente-full-1024m-foliage-fix/mosaic.json --regional-map=data/osm/regional-vector-map/twente-full-v15-tkt050.rvmap.sqlite --out-json=docs/reports/tkt050-twente-v15-audit.json --out-md=docs/reports/tkt050-twente-v15-audit.md

# 3. Launch the viewer pointing at the new v1.5.0 pack
$env:OVERIJSSEL_REGIONAL_VECTOR_MAP_PATH = "data/osm/regional-vector-map/twente-full-v15-tkt050.rvmap.sqlite"
$env:OVERIJSSEL_REGIONAL_MOSAIC_PATH = "data/osm/twente-full-1024m-foliage-fix/mosaic.json"
npm run dev
```

### Representative Twente Visual QA Areas

In addition to the exact verified OSM way/relation IDs and WGS84 coordinates automatically emitted in Section `6d` of `docs/reports/tkt050-twente-v15-audit.md`, inspect the following Twente locations across province (`> 28 m/px`), municipality (`<= 28 m/px`), neighbourhood (`<= 14 m/px`), and close neighbourhood (`<= 6 m/px`) zoom levels:

| Area | Approximate WGS84 | What to Verify |
| --- | --- | --- |
| Enschede Volkspark & City Center | `52.2189°N, 6.8832°E` | Urban park polygons, ponds, gardens, sports pitches, playgrounds, surface parking areas (below roads & buildings), clean close-zoom contrast |
| Het Rutbeek (South Enschede) | `52.1778°N, 6.8355°E` | Multi-component recreational lake with islands/holes, surrounding woodland, heath, beach/bare ground, and parking areas |
| Hengelo Twentekanaal & Prins Bernhardplantsoen | `52.2590°N, 6.7945°E` | Canal + bridges drawn strictly above water, neighbourhood parks, small water features, and buried culverts absent from exposed surface water |
| Almelo Canal & Surrounding Agricultural Belt | `52.3567°N, 6.6625°E` | Farmland, meadows, ditches, drains, intermittent waterways (dashed styling), and smooth chunk-seam continuity when panning |
| Delden / Landgoed Twickel | `52.2640°N, 6.7160°E` | Large forest/woodland multipolygons with clearings/holes, orchards, streams, and rural tracks above land cover |
| Haaksbergen / Buurserzand | `52.1558°N, 6.7418°E` | Heathland, scrub, wetlands, small ponds (`< 100 m²` appearing cleanly at `<= 6 m/px`), and smooth zoom-out chunk release |

---

## 6. Verification Summary

### Verified in Linux x64 Sandbox (`2026-12-14`)

- **Targeted regression & E2E suites (5 files — `RegionalVectorMap.test.ts`, `GeographicCoverageAudit.test.ts`, `DualMapNavigationAndLifecycle.test.ts`, `OverijsselOfflineStore.test.ts`, `WorkspaceUiAndSearch.test.ts`):** **`66` passed, `0` failed, `1` skipped** (canonical local Overijssel SQLite/PBF absent in sandbox). Covers all 14 TKT-050 scenarios (land/water classification, buried culverts, intermittent hydrology, parking vs stalls, deterministic 7-tier drawing order, multipolygon islands `>= 4 m²` / disconnected outers / outer deduplication / outer-only inheritance / fenced parks, topology-safe simplification & malformed-hole rescue, progressive visibility thresholds with unchanged building & transport thresholds, extent-aware `4,096 m` chunk seams, combined 6-layer residency eviction & zoom-out release, Section `6d` completeness audit, updated semantic readiness assessment, legacy `v1.2.0`/`v1.3.0`/`v1.4.0` backward compatibility, and Playwright workspace E2E).
- **Full regression suite (all 65 `src/world/*.test.ts` files, executed in 3 serial-concurrency batches):** **`585` passed, `9` failed, `3` skipped (`597` total)** — **`0` new regressions** (`+5` new TKT-050 tests passing). All `9` failures are the same pre-existing unrelated Local 3D geometry/road-network failures previously recorded across `TKT-042`–`TKT-049`, and `3` skips are canonical local-disk dataset guards.
- **API documentation:** `npm run docs:api` — **`0` errors**, `5` pre-existing unrelated TypeDoc warnings.
- **Type check & build:** verified via `npm run lint` (`0` errors) and `npm run build` (`vite build` succeeded).

### Owner closure on 2026-12-14

The owner accepted visual quality and perceived performance for `twente-full-v15-tkt050.rvmap.sqlite` and reported “It's really good. Performance is also still holding up. I think we might be able to continue.”

| Metric | Verified result |
|---|---:|
| Regional schema | RVMAP1 v1.5.0 |
| Total geographic features | 731,651 |
| Buildings | 454,890 |
| Eligible highway features | 127,466 |
| Eligible land and water features | 147,949 |
| Land features | 132,304 |
| Water bodies | 8,214 |
| Surface waterways | 7,431 |
| Preserved land/water holes and islands | 5,915 |
| Land/water simplification fallbacks | 1,175 |
| Land/water topology rejections | 0 |
| Unexplained completeness deltas | 0 across all three audited domains |
| Chunk extent violations | 0 across all three audited domains |
| Pack size | 32,870,400 bytes |
| Targeted tests | 66 passed, 0 failed, 1 skipped |
| Full regression suite | 585 passed, 9 pre-existing failures, 3 skipped |
| Owner visual quality | Accepted |
| Owner perceived performance | Accepted |

The owner supplied these figures. The checkout contains no raw owner audit artifacts. No additional hardware cycle was required and measured performance parity has not been established.
