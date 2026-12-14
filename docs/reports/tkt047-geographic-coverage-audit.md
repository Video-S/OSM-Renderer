# TKT-047 — Geographic Coverage and Correctness Audit Report

> **Date:** 2026-12-14  
> **Ticket:** [`TKT-047`](../../tickets/TKT-047-geographic-coverage-and-correctness-audit.md) (`in_progress` — pending owner full-Overijssel audit execution & review)  
> **Target Canonical Snapshot:** `overijssel-261114-8ae28196` (`SHA-256: 8ae2819661e11a65079438da21b9d806ee20321b5c0c9882964262f1bf81597c`, `40,185,412` bytes)  
> **Audit Tooling:** `npm run osm:audit-coverage` (`scripts/audit-geographic-coverage.ts`, `src/server/osm/GeographicCoverageAudit.ts`, schema `1.0.0`)

---

## 1. Executive Summary & Evidence Boundaries

Following owner closure of `TKT-044` and cancellation of `TKT-045`/`TKT-046`, the repository is transitioning toward an independently consumable **World Builder** separating four responsibilities ([`docs/plans/colony-sim-design-discussion.md`](../plans/colony-sim-design-discussion.md), sections 16–17): geographic data ingestion and preparation, semantic world representation, headless navigation, and geographic rendering.

Before building new feature renderers, semantic models, or full-Overijssel geographic packs, **TKT-047** audits the existing OSM-to-renderer pipeline and introduces reusable, read-only audit tooling (`npm run osm:audit-coverage`) to measure what exists in the canonical Overijssel dataset versus what survives indexing, semantic classification, Local 3D rendering, and Regional 2D rendering.

### Explicit Separation of Evidence

This report strictly separates three evidence tiers and **never** extrapolates synthetic or Twente-only metrics into full-Overijssel empirical claims:

| Evidence Tier | Status in This Sandbox (`2026-12-14`) | What It Proves / Does Not Prove |
| --- | --- | --- |
| **1. Codebase & Architecture Audit** | **Complete** | Exact pipeline behavior, branching order, classification drop points, and defects verified directly in production source code (`OsmPbfReader.ts`, `OverijsselIndexBuilder.ts`, `OverijsselOsmStore.ts`, `LocalGeoJsonProvider.ts`, `FeatureCatalogue.ts`, `GeometryBuilder.ts`, `OfflineHengeloTileBaker.ts`, `RegionalVectorMapBuilder.ts`, `RegionalLayerLifecycle.ts`, `RegionalMapProjectionOl.ts`). |
| **2. Deterministic Synthetic Fixture Verification** | **Complete** (`src/world/GeographicCoverageAudit.test.ts`, `3/3` passing) | Executes real `buildOverijsselSpatialIndex`, `buildRegionalVectorMapFromOsmStore`, `bakeHengeloTilesFromStore`, and `runGeographicCoverageAudit` on a synthetic Overijssel/Hengelo PBF reproducing every defect documented below (`F-01`–`F-10`), verifying PBF-vs-SQLite discrepancy detection, unsupported dataset-derived tag preservation, and byte-for-byte JSON/Markdown determinism. |
| **3. Empirical Full-Overijssel Dataset & Baked Packs** | **Unverified locally** (`data/osm/` absent in sandbox) | **Real Overijssel element counts, tag distributions, exact defect magnitudes, Twente empirical mosaic/RVMAP1 metrics, and visual inspection remain unverified until the owner runs `npm run osm:audit-coverage` locally (Section 7).** Existing Twente packs (`twente-full-1024m`, `twente-full-v12.rvmap.sqlite`) cover only the eastern Twente subregion (`49.152 × 40.960 km`), not western/northern Overijssel (Zwolle, Deventer, Kampen, Hardenberg, Steenwijkerland). |

---

## 2. End-to-End Pipeline Trace

The repository does **not** have a single unified OSM pipeline. Four distinct processing paths diverge immediately after SQLite indexing, and support in one path does **not** imply support in another:

```text
Geofabrik PBF (overijssel-261114.osm.pbf, 40,185,412 B, SHA-256 8ae28196...)
  │
  ▼ [Stage 1: Streaming PBF Parse] src/server/osm/OsmPbfReader.ts
  │   • Preserves: node/way/relation IDs, lon/lat (nanodegree -> WGS84 deg),
  │     dense/regular tags, way node refs, relation member type/ref/role.
  │   • Discards: OSM info metadata (version, timestamp, changeset, uid, user, visible).
  │
  ▼ [Stage 2: Offline Spatial Index Build] src/server/osm/OverijsselIndexBuilder.ts
  │   • Stores ALL nodes, ALL ways, ALL relations verbatim in SQLite tables
  │     (`nodes`, `ways`, `relations`) with full `tags_json`, `refs_json`, `members_json`.
  │   • Populates 32-bit float R*Tree tables (`tagged_node_rtree`, `way_rtree`, `relation_rtree`).
  │   • Spatial omission boundary: untagged nodes are NOT in `tagged_node_rtree` (resolved via ways);
  │     ways with 0 resolved node coords and relations with 0 resolved member bboxes are omitted
  │     from R*Trees (still stored in base tables).
  │
  ├──────────────────────────────────────────────────────────────────────────┐
  │                                                                          │
  ▼ [Path A/B: OverijsselOsmStore.queryBBox()]                               ▼ [Path C: Direct SQLite Scan]
  │   src/server/osm/OverijsselOsmStore.ts                                     src/server/regionalMap/RegionalVectorMapBuilder.ts
  │   • R*Tree query (+0.0001° float-rounding guard).                          • Bypasses `osmtogeojson` and `FeatureCatalogue` entirely!
  │   • Relation expansion policy (`shouldExpandRelationMembers`):             • Reads `tagged_node_rtree`, `way_rtree`, `relation_rtree` directly.
  │     - Always expands `multipolygon` & `building`.                          • Drops any way missing ≥1 node ref (`resolveRefsToUtm`).
  │     - Skips `boundary=administrative`, `route` (non-ferry),                • Projects WGS84 -> EPSG:25832 UTM (`RegionalProjection.ts`).
  │       `route_master`, `public_transport`, `network`, `superroute`.         • Classifies into 8 fixed `RVMAP1` v1.2.0 display layers:
  │     - Caps `restriction`/`site`/`waterway`/`bridge`/`tunnel` at ≤500         water, natural_areas, landuse_settlements, roads_major,
  │       members and generic relations at ≤150 members (max depth 2).           roads_secondary, railways, buildings_major (≥400 m²),
  │   • Converts Overpass-shaped JSON -> GeoJSON via `osmtogeojson`:             buildings_detail (<400 m², 4,096 m spatial chunks).
  │     - Drops `type=restriction` (non-geometric) and `type=building`         • Writes `nonAuthoritativeDisplayGeometry: true` packs.
  │       relations; preserves multipolygons as GeoJSON Polygons/MultiPolygons.│
  │   • Enriches way features with `__osmNodeIds` & node-level tags            ▼ [Regional 2D Runtime]
  │     (`__osmNodeTags`).                                                       src/world/regionalMap/RegionalLayerLifecycle.ts
  │                                                                              src/world/regionalMap/RegionalMapProjectionOl.ts
  ├──────────────────────────────────────────────┐                               • OpenLayers v10 Canvas2D (`EPSG:25832`).
  │                                              │                               • `compact: true` strips `tags` from OL features.
  ▼ [Path A: Live/Local 3D]                      ▼ [Path B: Offline Baked 3D]    • `buildings_detail` fetched strictly by viewport bbox
    `LocalGeoJsonProvider.ts` (WorldCoordinates)   `OfflineHengeloTileBaker.ts`    vs chunk-grid index (zero overlap/halo).
    • Tangent-plane `WorldCoordinates.ts`.         `TiledStudyPipeline.ts`
    • Captures ONLY 5 rail/crossing node kinds.    • UTM `EPSG:25832` (`RegionalProjection.ts`),
    • `FeatureCatalogue.ts` classifies into          1,024 m tiles in 4×4 bounded shards (1,024 m context).
      building / road / railway / water /          • Same `FeatureCatalogue.ts` + `GeometryBuilder.ts`
      landuse / natural / barrier / tree.            (E2+ roads, R+ railways, `InfrastructurePlacementClassifier`).
    • Drops standalone `entrance`, `door`,         • Clips geometry to tile + collar; writes `OSMTILE1` v1.1.0
      point `barrier=*` nodes, closed barrier        binary with `featureInfos` preserving `sourceFeatureId`,
      ways, `building:part`, `addr:housenumber`      `osmTags`, and `placementClassification` ONLY for rendered
      nodes, utilities, street furniture.            features (unrendered features never enter `featureInfos`).
    • `FeatureCatalogue` 19-key diagnostic
      fallback mislabels unsupported keys as
      `primaryTag: 'untagged'`.
```

### Key Path Divergences (Never Assume Parity)

1. **Non-physical buildings (`building=demolished|razed|removed|destroyed|proposed|planned`):** Regional 2D (`RegionalVectorMapBuilder.ts`) explicitly excludes them via `NON_PHYSICAL_BUILDING_VALUES` and records `omittedCounts.nonPhysicalBuildingsOmitted`. Local 3D (`FeatureCatalogue.ts` line 340) checks only `props.building !== 'no'` and extrudes them as solid 3D buildings (`F-07`).
2. **Building multipolygons with inner holes:** Local 3D inherits `osmtogeojson` multipolygon assembly (which deduplicates outer member ways and preserves inner holes). Regional 2D does custom SQLite scanning that duplicates dual-tagged outer ways and loses holes on outer-only-tagged multipolygons (`F-01`).
3. **`highway=*` + `building=*` overlap ways (e.g., covered arcade/roof over footway):** Local 3D prioritizes `building` before `highway` (renders building footprint, drops highway line). Regional 2D checks `if (tags.highway) { ... continue; }` *before* `classifyPhysicalBuilding(tags)`, dropping the building footprint (`F-02`).
4. **Rail/crossing point nodes:** Live/Local 3D `LocalGeoJsonProvider.ts` extracts 5 rail/crossing node kinds (`level_crossing`, `crossing`, `switch`, `railway_crossing`, `buffer_stop`) for R+ railway markings; Regional 2D renders railway lines only; general pedestrian `highway=crossing`, `entrance=*`, and `barrier=gate` nodes are dropped by both renderers (`F-08`).
5. **Coordinate system & tile clipping:** Live/Local 3D uses tangent-plane `WorldCoordinates.ts` over a single request bbox; Offline Baked 3D uses UTM `EPSG:25832` in bounded 4×4 shards clipped to 1,024 m tiles; Regional 2D uses UTM `EPSG:25832` across the full region with 4,096 m spatial chunks for `buildings_detail`.

---

## 3. Geographic Coverage Matrix (Codebase + Synthetic Baseline)

**Coverage states used:** `supported`, `partially_supported`, `unsupported`, `incorrect`, `intentionally_excluded`, `unverified`.

> **Important:** `Full-Overijssel Raw/Logical Counts` are **`unverified` locally** because the canonical PBF/SQLite files are not present in this sandbox. Running `npm run osm:audit-coverage` on the owner's machine populates exact measured source counts, indexed counts, dataset-derived long-tail tag rows (every tag key present in the PBF, never restricted to this list), and representative OSM IDs into the JSON and Markdown outputs automatically.

| Feature Category | Primary OSM Tags | Full-Overijssel Count | Source | Indexed (SQLite) | Semantic Preservation | Local 3D (Live) | Local 3D (Baked `OSMTILE1`) | Regional 2D (`RVMAP1`) | Primary Loss / Defect Stage | Semantic / Nav Priority |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| **Buildings (closed ways & multipolygons)** | `building=*`, `man_made=storage_tank\|silo\|tower` | *unverified* (owner run) | `unverified` | `unverified` | `partially_supported` | `incorrect` (`F-07`) | `incorrect` (`F-07`) | `incorrect` (`F-01`, `F-02`, `F-03`, `F-04`) | `feature_catalogue` & `regional_vector_map_builder` / `lifecycle` | **Critical** |
| **Non-physical / lifecycle buildings** | `building=no\|demolished\|razed\|proposed\|planned` | *unverified* | `unverified` | `unverified` | `partially_supported` | `incorrect` (`F-07`) | `incorrect` (`F-07`) | `intentionally_excluded` | `feature_catalogue` (Local 3D extrudes them) | Medium |
| **Building parts & 3D building relations** | `building:part=*`, `type=building` | *unverified* | `unverified` | `unverified` | `unsupported` (`F-06`) | `unsupported` | `unsupported` | `unsupported` | `osmtogeojson` & `feature_catalogue` & `regional_builder` | High |
| **Major roads** | `highway=motorway\|trunk\|primary\|secondary\|tertiary\|unclassified` | *unverified* | `unverified` | `unverified` | `partially_supported` | `supported` (E2+) | `partially_supported` (seams `F-11`) | `supported` (display) | `feature_catalogue` (access/lanes not graph-normalized) | **Critical** |
| **Minor roads & service ways** | `highway=residential\|living_street\|service\|track` | *unverified* | `unverified` | `unverified` | `partially_supported` | `supported` (E2+) | `partially_supported` (seams `F-11`) | `intentionally_excluded` | `regional_builder` (scale clarity policy) | **Critical** |
| **Pedestrian & cycling ways** | `highway=footway\|cycleway\|path\|pedestrian\|steps\|bridleway` | *unverified* | `unverified` | `unverified` | `partially_supported` | `supported` (E2+) | `partially_supported` | `intentionally_excluded` | `regional_builder` (scale policy); `sidewalk=*` attrs unused | **Critical** |
| **Bridges, tunnels & grade separation** | `bridge=*`, `tunnel=*`, `layer=*`, `covered=*`, `cutting=*` | *unverified* | `unverified` | `unverified` | `partially_supported` | `supported` | `partially_supported` (seams `F-11`) | `unsupported` | `regional_builder` (2D flat); `overpass`/`level` gaps | **Critical** |
| **Railways & tram/light-rail** | `railway=rail\|light_rail\|tram\|subway\|narrow_gauge\|...` | *unverified* | `unverified` | `unverified` | `partially_supported` | `supported` (R+) | `partially_supported` (seams `F-11`) | `partially_supported` (`rail` & `light_rail` only) | `regional_builder` omits `tram`/`industrial`/`yard` | High |
| **Linear & polygon barriers** | `barrier=fence\|wall\|hedge\|retaining_wall\|guard_rail` | *unverified* | `unverified` | `unverified` | `partially_supported` | `partially_supported` (open ways only) | `partially_supported` | `unsupported` | `feature_catalogue` drops **closed-polygon** barriers (`F-08`) | **Critical** |
| **Point barriers & gates** | `barrier=gate\|bollard\|lift_gate\|stile\|kissing_gate` (nodes) | *unverified* | `unverified` | `unverified` | `unsupported` (`F-08`) | `unsupported` | `unsupported` | `unsupported` | `local_geojson_provider` & `feature_catalogue` | **Critical** |
| **Entrances & doors** | `entrance=*`, `door=*` (nodes) | *unverified* | `unverified` | `unverified` | `unsupported` (`F-08`) | `unsupported` | `unsupported` | `unsupported` | `feature_catalogue` (drops & mislabels `untagged`) | **Critical** |
| **Waterways & water bodies** | `waterway=*`, `natural=water`, `landuse=reservoir\|basin` | *unverified* | `unverified` | `unverified` | `partially_supported` | `supported` | `partially_supported` | `supported` (area/width filtered) | `regional_builder` omits narrow ditches/streams (`F-05`) | High |
| **Land use, parks & natural areas** | `landuse=*`, `natural=*`, `leisure=*` | *unverified* | `unverified` | `unverified` | `partially_supported` | `partially_supported` | `partially_supported` | `partially_supported` (area thresholds) | `feature_catalogue` & `regional_builder` | High |
| **Parking & vehicle service areas** | `amenity=parking`, `parking=*`, `highway=service` | *unverified* | `unverified` | `unverified` | `partially_supported` | `partially_supported` | `partially_supported` | `unsupported` | `feature_catalogue` (no parking capacity/access semantics) | High |
| **Traffic restrictions, crossings & access** | `type=restriction`, `highway=crossing`, `oneway`, `access`, `maxspeed` | *unverified* | `unverified` | `unverified` | `unsupported` (`F-08`) | `unsupported` | `unsupported` | `unsupported` | `osmtogeojson` drops `type=restriction`; `FeatureCatalogue` ignores modal tags | **Critical** |
| **Street furniture & mapped POIs** | `amenity=*`, `shop=*`, `highway=street_lamp\|bus_stop`, `bench` | *unverified* | `unverified` | `unverified` | `unsupported` | `unsupported` | `unsupported` | `unsupported` | `feature_catalogue` (outside building/landuse) | Low |
| **Utilities & power infrastructure** | `power=*`, `man_made=pipeline\|mast`, `telecom=*` | *unverified* | `unverified` | `unverified` | `unsupported` | `unsupported` | `unsupported` | `unsupported` | `feature_catalogue` & `regional_builder` | Low |
| **Addresses, places & admin boundaries** | `addr:housenumber`, `place=*`, `boundary=administrative` | *unverified* | `unverified` | `supported` (FTS5 search) | `partially_supported` | `unsupported` | `unsupported` | `unsupported` | `feature_catalogue` drops standalone Dutch BAG address nodes (`F-08`) | Medium |
| **Unmapped dataset-derived long tail** | *Any other primary key present in Overijssel PBF* | *unverified* | `unverified` | `unverified` | `unsupported` | `unsupported` | `unsupported` | `unsupported` | Automatically enumerated by `osm:audit-coverage` (verified on `seamark:type`, `advertising` in synthetic test) | Low–Medium |

---

## 4. Geographic Correctness Investigation

### 4.1 Regional 2D Building Representation Deep-Dive (`RegionalVectorMapBuilder.ts`, `RegionalLayerLifecycle.ts`, `RegionalMapProjectionOl.ts`)

The owner reported that the Regional 2D view does not yet represent every building correctly. Auditing the entire `RVMAP1` build and OpenLayers runtime path separates **confirmed builder defects**, **confirmed runtime chunking defects**, **deliberate display policy**, **source-data deficiencies**, and **unverified visual concerns**:

#### Confirmed Builder Defects (Reproduced Empirically in `GeographicCoverageAudit.test.ts`)

1. **`F-01` (Critical) — Building Multipolygon Duplication & Lost Courtyard Holes (`RegionalVectorMapBuilder.ts` lines 857–881 & 946–1013):**
   - **Duplicate solid outer polygon fills courtyard holes:** Step 3 (`way_rtree` scan) emits every closed way passing `classifyPhysicalBuilding(tags)` without checking whether that way is already an `outer` member of a `type=multipolygon` building relation processed in Step 4 (`relation_rtree` scan). When both the relation and its outer way carry `building=*` (a very common pattern in Dutch BAG/OSM imports), the builder emits **both** `osm:way:<outerId>` (solid polygon with 0 holes) and `osm:relation:<relId>` (polygon with courtyard holes). In the Regional 2D Canvas2D renderer, the solid outer way paints directly over the courtyard hole, hiding it visually and inflating building counts.
   - **Outer-only-tagged building multipolygons lose holes completely:** Step 4 checks `classifyPhysicalBuilding(tags)` solely on the **relation's** own tags (`line 950`). In OSM, valid multipolygons frequently carry `type=multipolygon` on the relation and `building=*` on the `outer` member way(s). Step 4 skips the relation entirely, while Step 3 emits the outer way as a solid polygon without its `inner` rings.
   - *Synthetic test confirmation:* `GeographicCoverageAudit.test.ts` built a real `RVMAP1` pack containing both patterns (`rel/6001` + `way/5002`, and `rel/6002` + `way/5004`). Inspection confirmed both `osm:way:5002` (1 ring) and `osm:relation:6001` (2 rings) were emitted simultaneously, while `osm:relation:6002` was skipped and `osm:way:5004` had 1 ring (hole lost).

2. **`F-02` (High) — `highway=*` + `building=*` Overlap Ways Swallowed (`RegionalVectorMapBuilder.ts` lines 791–881):**
   - `if (tags.highway) { ... continue; }` (lines 796–820) executes **before** `classifyPhysicalBuilding(tags)` (line 857). Any closed way carrying both `highway=*` (e.g., `footway`, `pedestrian`, `service`, `platform`) and `building=*` (e.g., `roof`, `yes`, canopy/arcade) exits the loop early and is omitted from both `buildings_major` and `buildings_detail`.
   - Similarly, line 791 (`if (tags.barrier && !tags.building && !tags.highway && !tags.landuse) continue;`) skips architectural structures tagged with `barrier=*` + `man_made=tower|silo|water_tower` (without an explicit `building=*` tag).
   - *(Precision check: `railway=station` + `building=train_station` is **not** swallowed because line 822 only catches `railway === 'rail' || railway === 'light_rail'`.)*
   - *Synthetic test confirmation:* `way/5006` (`building=roof`, `highway=footway`) was completely absent from the generated `RVMAP1` pack.

3. **`F-04` (Medium) — Simplification & Hole-Topology Edge Cases (`RegionalVectorMapBuilder.ts` lines 311–509, 868–1010):**
   - Outer and inner rings are simplified independently via Douglas-Peucker (`1.5 m` for `buildings_major`, `0.6 m` for `buildings_detail`) with no post-simplification self-intersection check or inner-within-outer verification. Thin walls around courtyards (`< 1.5 m`) can fold or invert.
   - Courtyard buildings with gross outer area `>= 400 m²` and net area `< 400 m²` are initially simplified at the coarser `1.5 m` tolerance before `netArea < 400` routes them to `buildings_detail`.
   - `stitchWayRings()` stitches multi-way relation rings by exact floating-point UTM coordinate equality (`pointKey`) rather than OSM node IDs.
   - `isRingContainedInOuter()` tests at most 6 sampled vertices + bbox midpoint rather than guaranteeing full inner-ring containment.

#### Confirmed Runtime Chunk-Boundary Defect

4. **`F-03` (High) — Centroid-Only `4,096 m` Chunk Assignment Without Viewport Halo (`RegionalVectorMapSqliteStore.ts`, `RegionalLayerLifecycle.ts`):**
   - `partitionFeaturesIntoSpatialChunks()` assigns each `buildings_detail` feature to exactly one `4,096 m × 4,096 m` chunk based on `anchorUtm` (centroid/anchor).
   - `RegionalLayerLifecycle.ensureForViewport()` computes required chunks strictly from `[floor(minE / 4096) .. floor(maxE / 4096)] × [floor(minN / 4096) .. floor(maxN / 4096)]` with **zero boundary margin/halo**.
   - Any building whose footprint crosses a `4,096 m` chunk border disappears when the viewport intersects only the non-anchor side of the border, and pops abruptly into view as soon as the viewport touches the anchor chunk.
   - *Synthetic test confirmation:* `way/5009` straddling an exact `4,096 m` seam was empirically detected in the baked `RVMAP1` pack (`buildingsDetailStraddlingChunkBounds.count === 1`).

#### Verified Sound / Deliberate Policy (NOT Defects)

- **`F-05` — Deliberate Zoom-Dependent Presentation Policy (`RegionalVectorMapContract.ts`):** `buildings_major` (`>= 400 m²`) is visible at `<= 14 m/px` and `buildings_detail` (`< 400 m²`) is visible at `<= 6 m/px`. Small buildings disappearing when zoomed out past `6 m/px` is deliberate visual readability and memory-budget policy (`ADR-0019`), **not** a missing-building bug.
- **OpenLayers Polygon/Hole Decoding (`RegionalMapProjectionOl.ts`):** Flat-coordinate `Polygon` and `MultiPolygon` decoding preserves ring stride and CCW outer / CW inner winding consistent with Canvas2D's nonzero fill rule. (`compact: true` strips `tags` from OL features to save RAM, which is documented memory policy, though it prevents runtime tag inspection on Regional 2D features.)
- **Non-physical Building Exclusion (`RegionalVectorMapBuilder.ts`):** Filtering `building=no|demolished|razed|removed|destroyed|proposed|planned` is intentional and counted in `omittedCounts.nonPhysicalBuildingsOmitted`.

#### Source-Data Deficiencies & Unverified Visual Concerns

- **Source-data deficiencies:** Open/unclosed ways tagged `building=*`, degenerate ways (`< 4` vertices), ways with missing node references at the Overijssel extract boundary (dropped wholesale by `resolveRefsToUtm`), and multipolygons with missing `outer` roles or unresolved members are data-quality/extract-boundary limitations that `npm run osm:audit-coverage` now counts and surfaces with representative IDs.
- **Unverified visual concerns:** Sub-pixel Canvas2D stroke aliasing, z-order overlap against landuse/water fills, and dense Dutch city-center visual legibility on real Overijssel data (`twente-full-v12.rvmap.sqlite`) belong to **owner visual QA** and are explicitly not claimed verified here.

---

### 4.2 Local 3D Feature Representation & Divergence Gaps

- **`F-06` (High) — `building:part=*` and `type=building` Unsupported Everywhere:** Neither Local 3D (`FeatureCatalogue.ts`) nor Regional 2D (`RegionalVectorMapBuilder.ts`) handles `building:part=*` ways or `type=building` relations. `osmtogeojson` drops `type=building` relations, and `FeatureCatalogue` falls through `building:part` without matching any rule. Complex churches, hospitals, stations, and Dutch terraced/multi-level structures therefore lose height/roof/footprint subdivision.
- **`F-07` (High) — Non-Physical Buildings Extruded in Local 3D:** `FeatureCatalogue.ts` line 340 accepts any `props.building && props.building !== 'no'`, extruding `demolished`, `razed`, `removed`, `destroyed`, `proposed`, and `planned` buildings as solid 3D meshes in both live and baked Local 3D.
- **`F-08` (Critical) — Navigation-Critical Point & Closed-Polygon Features Dropped:**
  - `FeatureCatalogue.ts` classifies `barrier=*` only for `LineString` geometries, silently dropping **closed-polygon** barriers (`Polygon`/`MultiPolygon`, e.g., walled compounds or fenced yards) and **all point `barrier=*` nodes** (`gate`, `bollard`, `lift_gate`, `stile`, `cycle_barrier`).
  - `entrance=*` and `door=*` nodes are dropped completely.
  - Standalone `addr:housenumber` nodes (pervasive in Dutch BAG imports where address points sit inside or at the entrance of buildings) are dropped from `FeatureCatalogue` (only `OverijsselSearchIndex` FTS5 reads them).
  - `type=restriction` turn-restriction relations are dropped during `osmtogeojson` conversion before `FeatureCatalogue` ever sees them.
- **`F-09` (Medium) — `FeatureCatalogue` Diagnostic Blind Spot (`FeatureCatalogue.ts` lines 1800–1829):** `detectPrimaryTag()` scans a hardcoded 19-key `candidateKeys` array. Every tagged feature outside those 19 keys (`entrance`, `door`, `building:part`, `addr:housenumber`, `public_transport`, `sport`, `craft`, `historic`, `tourism`, `advertising`, `seamark:type`, etc.) is collapsed into `primaryTag: 'untagged'` in `FeatureCoverageReport`, masking real unsupported OSM domains.

---

### 4.3 Topology, Grade Separation & Cross-Shard Boundaries

- **`F-10` (Medium) — PBF-to-SQLite & Extract-Boundary Losses:**
  - `OsmPbfReader.ts` discards OSM metadata (`version`, `timestamp`, `changeset`, `uid`, `user`), preventing downstream freshness or edit-provenance audits.
  - `OverijsselIndexBuilder.ts` omits ways with 0 resolved nodes and relations with 0 resolved member bboxes from R*Trees (preserved in base tables, invisible to spatial queries).
  - `RegionalVectorMapBuilder.resolveRefsToUtm()` discards an entire way if even **1** node ref is missing (e.g., long cross-border highways/rivers exiting the Overijssel extract into Gelderland or Germany).
  - `OverijsselOsmStore.queryBBox()` caps relation expansion (≤500 members for `restriction`/`site`/`waterway`/`bridge`/`tunnel`, ≤150 generic, max depth 2) and skips `boundary=administrative`, `route` (non-ferry), `route_master`, `public_transport`, `network`, and `superroute`.
- **`F-11` (High) — Cross-Shard Seam & Regional Coverage Boundaries (`TKT-032`, `TKT-034`):**
  - Per `TKT-032` and [`docs/reports/tkt034-full-twente-baseline.md`](tkt034-full-twente-baseline.md), manifest checksum/integrity checks (`120/120` shards, `1,920/1,920` tiles) do **not** establish cross-shard geometric or semantic continuity. The **218** shard interfaces and **99** 4-way junctions in `twente-full-1024m` still require targeted `scripts/audit-regional-seams.ts` evaluation and owner visual inspection, particularly for long corridors, bridges/tunnels (`InfrastructurePlacementClassifier`), multi-way water/landuse relations, and R+ sleeper/ribbon phases.
  - Existing Twente baked packs (`twente-full-1024m`, `twente-full-v12.rvmap.sqlite`) cover only eastern Overijssel; western and northern Overijssel (Zwolle, Deventer, Kampen, Hardenberg, Steenwijkerland) have zero baked Local 3D or Regional 2D empirical coverage today.

---

## 5. Semantic & Navigation Readiness Assessment (World Builder)

Evaluating the 10 information domains required by future headless semantic and navigation systems (without designing or implementing routing/navmeshes in this ticket):

| # | Information Domain | Status | Explicit OSM Source Facts | Processing Assumptions / Losses Today |
| --- | --- | --- | --- | --- |
| 1 | **Stable feature identity & provenance** | `preserved` (baked rendered only) / `transformed` | OSM `node/way/relation` numeric IDs & canonical snapshot SHA-256 (`overijssel-261114-8ae28196`). | Rendered `OSMTILE1` features keep `sourceFeatureId` (`way/123`) & `osmTags`, but clipped multi-tile features duplicate per tile without a canonical cross-tile registry. Regional 2D `compact: true` strips `tags` at runtime. Unrendered features have no semantic record. |
| 2 | **Building footprints & entrances** | `discarded` (entrances) / `transformed` (footprints) | Closed `building=*` ways, multipolygons, `building:part=*`, `entrance=*`/`door=*` nodes, BAG `addr:housenumber` nodes. | Entrances/doors and standalone address nodes are dropped (`F-08`); `building:part` is unsupported (`F-06`); Regional 2D has multipolygon hole defects (`F-01`); Local 3D extrudes demolished/proposed buildings (`F-07`). |
| 3 | **Connectivity & junctions** | `transformed` (render-only) | Shared OSM node IDs across intersecting ways (`__osmNodeIds`). | E2+/R+ build transient road/rail graphs strictly inside `GeometryBuilder` for mesh synthesis and discard them after baking. No persisted topology graph or cross-shard node stitching exists. |
| 4 | **Pedestrian & vehicle access** | `discarded` / `requires_inference` | `access`, `foot`, `bicycle`, `motor_vehicle`, `hgv`, `psv`, `sidewalk`, `cycleway`, `maxspeed`, `lanes`. | Raw tags sit in SQLite and on rendered `osmTags`, but no normalized modal access model exists. Default Netherlands/OSM highway-class modal permissions are not inferred anywhere. |
| 5 | **Directionality & turn restrictions** | `discarded` | `oneway=*`, `junction=roundabout`, `turn:lanes=*`, `type=restriction` relations (`from`/`via`/`to`). | `type=restriction` relations are dropped by `osmtogeojson` (`F-08`). `oneway` is used only for cosmetic road-marking decals, never exported as directed edge semantics. |
| 6 | **Barriers & gates** | `discarded` (nodes & closed ways) / `transformed` (open ways) | Linear `barrier=*` ways, closed `barrier=*` polygons, point `barrier=gate\|bollard\|stile` nodes, `access`/`locked` tags. | Only open `LineString` barriers survive into Local 3D meshes (`F-08`). Closed-polygon enclosures and point gates/bollards—critical for knowing where an enclosure can be crossed—are discarded. |
| 7 | **Bridges, tunnels & grade separation** | `preserved` (Local 3D) / `discarded` (Regional 2D) | `bridge=*`, `tunnel=*`, `layer=*`, `covered=*`, `cutting=*`, `embankment=*`, `level=*`. | `InfrastructurePlacementClassifier` cleanly classifies surface/bridge/tunnel/culvert/covered/conflicting for E2+/R+ Local 3D meshes and stores `placementClassification` in `featureInfos`. Regional 2D flattens everything; cross-shard grade continuity remains open (`F-11`). |
| 8 | **Surface characteristics** | `transformed` (visual only) / `requires_inference` | `surface=*`, `tracktype=*`, `smoothness=*`, `lit=*`, `width=*`. | Used to pick visual road/path materials in `GeometryBuilder`; many ways omit explicit `surface` in OSM and require class-based inference for travel-cost models. |
| 9 | **Potentially traversable open areas** | `transformed` / `requires_inference` | `highway=pedestrian` (`area=yes`), `place=square`, `leisure=park`, `landuse=grass\|meadow\|farmland`, `natural=heath\|sand`. | Rendered as flat visual landuse polygons; no distinction between traversable public plazas/parks, private yards, fenced plots, or marsh/water hazards. |
| 10 | **Parking & service access** | `partially_supported` / `discarded` | `amenity=parking`, `parking=surface\|underground\|multi-storey`, `highway=service` (`service=parking_aisle\|driveway`), `capacity`. | `highway=service` renders as road geometry; `amenity=parking` polygons render as paved area, while point parking nodes, `parking=*` structure type, and capacity/access tags are unused. |

---

## 6. Prioritized Findings Register & Candidate Successor Scopes

> **Note:** No successor tickets are created in TKT-047. The table below provides prioritized evidence-backed scopes for owner review and explicit future authorization.

| ID | Severity | Subsystem | Finding Summary | Evidence Basis | Candidate Follow-Up Scope |
| --- | --- | --- | --- | --- | --- |
| **F-01** | **Critical** | Regional 2D Builder | Building multipolygon outer ways duplicated (filling courtyard holes) and outer-only-tagged building multipolygons lose holes (`RegionalVectorMapBuilder.ts`). | Codebase + Synthetic empirical `RVMAP1` test | **Regional 2D Building Correctness Fix:** collect all `type=multipolygon` outer way IDs first, merge relation + outer tags, emit one deduplicated holed polygon per logical building. |
| **F-02** | **High** | Regional 2D Builder | `highway=*` + `building=*` overlap ways (and `barrier=*` + `man_made` architectural structures) swallowed before building classification. | Codebase + Synthetic empirical `RVMAP1` test | Include in Regional 2D Building Correctness Fix: allow multi-role ways to emit building footprints alongside transport/barrier classification. |
| **F-03** | **High** | Regional 2D Runtime / Store | Centroid-only `4,096 m` `buildings_detail` chunking + zero-halo viewport query causes buildings straddling chunk seams to pop in/out. | Codebase + Synthetic empirical `RVMAP1` test | Include in Regional 2D Building Correctness Fix: expand chunk query by a bounded margin (or store chunk bbox metadata / duplicate straddling feature refs with runtime dedup). |
| **F-04** | **Medium** | Regional 2D Builder | Independent outer/inner DP simplification, coarse `1.5 m` pre-simplification of courtyard buildings `<400 m²` net, float-key stitching, 6-vertex containment probe. | Codebase audit | Include in Regional 2D Building Correctness Fix: stitch by OSM node IDs, validate hole topology after simplification, choose tolerance by net area. |
| **F-05** | **Info** | Regional 2D Policy | `buildings_major` (`<=14 m/px`) vs `buildings_detail` (`<=6 m/px`) and minor-road/narrow-waterway omission are deliberate scale policy, not bugs. | Codebase + `ADR-0019` | Document clearly in UI/diagnostics if needed; no defect fix required. |
| **F-06** | **High** | Local 3D & Regional 2D | `building:part=*` and `type=building` relations unsupported across all renderers (`osmtogeojson` drops `type=building`). | Codebase + Synthetic test | **Building Semantics & `building:part` Support:** add `type=building` + `building:part` ingestion before full-Overijssel rebake. |
| **F-07** | **High** | Local 3D (`FeatureCatalogue`) | Non-physical buildings (`demolished`, `razed`, `proposed`, `planned`) extruded as solid 3D buildings in Local 3D. | Codebase + Synthetic test | Align `FeatureCatalogue.ts` with `NON_PHYSICAL_BUILDING_VALUES` (shared contract across Local 3D, Regional 2D, and Semantic World layer). |
| **F-08** | **Critical** | Semantic / Navigation Pipeline | `entrance=*`, `door=*`, point `barrier=*` nodes (gates/bollards), closed-polygon barriers, standalone BAG `addr:housenumber` nodes, and `type=restriction` relations dropped before semantic/geometry output. | Codebase + Synthetic test | **World Builder Semantic Ingestion Layer:** extract renderer-independent canonical semantic entities directly from SQLite (`OverijsselOsmStore` / direct reader) rather than inheriting `osmtogeojson` + `FeatureCatalogue` visual losses. |
| **F-09** | **Medium** | Diagnostics (`FeatureCatalogue`) | Hardcoded 19-key `detectPrimaryTag()` collapses unsupported OSM domains into `primaryTag: 'untagged'`. | Codebase + Synthetic test | Replace 19-key whitelist fallback with deterministic key inspection so `FeatureCoverageReport` never hides unsupported domains. |
| **F-10** | **Medium** | Ingestion & Extract Boundaries | `OsmPbfReader` drops OSM version/timestamp/changeset metadata; `resolveRefsToUtm()` drops entire boundary-crossing ways if 1 node ref is missing; `queryBBox()` caps relation expansion. | Codebase + Synthetic perturbation test | Decide extract-boundary policy (clip vs drop) and metadata retention when designing World Builder ingestion contract. |
| **F-11** | **High** | Cross-Shard Topology & Coverage | `TKT-032` 218 shard interfaces / 99 junctions unvalidated; Twente packs exclude western/northern Overijssel. | Historical `TKT-032`/`TKT-034` evidence | Run `scripts/audit-regional-seams.ts` on `twente-full-1024m` and resolve `F-01`–`F-08` before any full-Overijssel rebake. |

---

## 7. Reusable Audit Tooling & Owner Execution Commands

`npm run osm:audit-coverage` operates strictly **read-only** against local geographic assets, streams the PBF and iterates SQLite cursors in bounded batches (suitable for full Overijssel without loading the full dataset into JS memory), writes JSON and Markdown outputs atomically, and produces deterministic diffable reports (`schemaVersion: 1.0.0`).

### Run Full Overijssel + Twente Audit (Windows PowerShell)

Run from the repository root where your local `data/osm/` files live:

```powershell
# Default paths (auto-detects canonical Overijssel PBF, SQLite index, Twente 3D mosaic & Regional 2D pack):
npm run osm:audit-coverage
```

Or specify explicit asset paths and output locations (e.g., if your Regional 2D pack or mosaic has a different filename):

```powershell
npm run osm:audit-coverage -- `
  --pbf=data/osm/overijssel-261114.osm.pbf `
  --index=data/osm/overijssel-261114-8ae28196.sqlite `
  --local-mosaic=data/osm/twente-full-1024m/mosaic.json `
  --regional-map=data/osm/regional-vector-map/twente-full-v12.rvmap.sqlite `
  --out-json=benchmarks/results/tkt047-overijssel-audit.json `
  --out-md=benchmarks/results/tkt047-overijssel-audit.md `
  --max-samples=10 `
  --sample-tiles=64
```

### Run Full Overijssel + Twente Audit (Bash / WSL / Linux)

```bash
npm run osm:audit-coverage -- \
  --pbf=data/osm/overijssel-261114.osm.pbf \
  --index=data/osm/overijssel-261114-8ae28196.sqlite \
  --local-mosaic=data/osm/twente-full-1024m/mosaic.json \
  --regional-map=data/osm/regional-vector-map/twente-full-v12.rvmap.sqlite \
  --out-json=benchmarks/results/tkt047-overijssel-audit.json \
  --out-md=benchmarks/results/tkt047-overijssel-audit.md \
  --max-samples=10 \
  --sample-tiles=64
```

### Owner Visual Follow-Up Using Representative IDs

1. Open `benchmarks/results/tkt047-overijssel-audit.md` after the run completes.
2. Inspect the **Regional 2D Building Representation Diagnostics** section — every defect bucket (`dualTaggedMultipolygonOuterWays`, `outerOnlyBuildingMultipolygons`, `highwayAndBuildingOverlapWays`, `buildingsStraddling4096mChunkBoundary`) lists representative `way/<id>` / `relation/<id>` entries with WGS84 `[lon, lat]` coordinates.
3. Navigate to several representative coordinates in the dual-map viewer (`?view=regional-map` and Local 3D) to visually confirm courtyard hole fill-in (`F-01`), missing canopy/arcade footprints (`F-02`), and `4,096 m` chunk-border popping (`F-03`) against real Overijssel buildings.
4. Keep `benchmarks/results/tkt047-overijssel-audit.json` as the baseline artifact to diff future fix tickets quantitatively.
