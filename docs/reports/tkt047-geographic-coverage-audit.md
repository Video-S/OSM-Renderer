# TKT-047 — Geographic Coverage and Correctness Audit Report

> **Date:** 2026-12-14  
> **Ticket:** [`TKT-047`](../../tickets/TKT-047-geographic-coverage-and-correctness-audit.md) (`closed` — owner-accepted investigative audit; visual verification of Regional 2D building defects transferred to [`TKT-048`](../../tickets/TKT-048-regional-building-correctness.md))  
> **Canonical Snapshot Verified:** `overijssel-261114-8ae28196` (`SHA-256: 8ae281964831675c89f45db6aaa3566168a224767d3313c7068ad255c5f221c0`, `MD5: 461949c7c40f7d90b4bbb695d0933f57`, `114,506,422` bytes)  
> **Empirical Owner Audit Artifacts (`2026-12-14T18:58:09Z`):** [`tkt047-overijssel-audit.json`](../../public/assets/aistudio/tkt047-overijssel-audit_9f071b4f.json) · [`tkt047-overijssel-audit.md`](../../public/assets/aistudio/tkt047-overijssel-audit_1ffc922a.md)  
> **Audit Tooling:** `npm run osm:audit-coverage` (`scripts/audit-geographic-coverage.ts`, `src/server/osm/GeographicCoverageAudit.ts`)

---

## 1. Executive Summary & Evidence Boundaries

Following owner closure of `TKT-044` and cancellation of `TKT-045`/`TKT-046`, the repository is transitioning toward an independently consumable **World Builder** separating four responsibilities ([`docs/plans/colony-sim-design-discussion.md`](../plans/colony-sim-design-discussion.md), sections 16–17): geographic data ingestion and preparation, semantic world representation, headless navigation, and geographic rendering.

**TKT-047** audited the full OSM-to-renderer pipeline, implemented reusable read-only audit tooling (`npm run osm:audit-coverage`), and produced an empirical full-Overijssel + Twente baseline on the owner's canonical dataset (`2026-12-14T18:58:09Z`). Because TKT-047 was an investigative ticket, no visual improvement was expected or claimed from its implementation.

### Explicit Separation of Evidence

This report strictly separates four evidence categories and **never** conflates measured defect candidates with individually visually verified rendering defects:

| Evidence Tier | Status (`2026-12-14`) | What It Proves / Does Not Prove |
| --- | --- | --- |
| **1. Codebase & Architecture Audit** | **Complete** | Exact pipeline behavior, branching order, classification drop points, and root causes verified directly in production source code (`OsmPbfReader.ts`, `OverijsselIndexBuilder.ts`, `OverijsselOsmStore.ts`, `LocalGeoJsonProvider.ts`, `FeatureCatalogue.ts`, `GeometryBuilder.ts`, `OfflineHengeloTileBaker.ts`, `RegionalVectorMapBuilder.ts`, `RegionalLayerLifecycle.ts`, `RegionalMapProjectionOl.ts`). |
| **2. Deterministic Synthetic Fixture Verification** | **Complete** (`src/world/GeographicCoverageAudit.test.ts`, `3/3` passing) | Exercises real `buildOverijsselSpatialIndex`, `buildRegionalVectorMapFromOsmStore`, `bakeHengeloTilesFromStore`, and `runGeographicCoverageAudit` on a synthetic Overijssel/Hengelo PBF reproducing `F-01`–`F-10`, PBF-vs-SQLite discrepancy detection, dataset-derived unmapped domains, and deterministic JSON/Markdown outputs. |
| **3. Empirical Full-Overijssel Source & Twente Pack Audit** | **Complete (owner-executed `2026-12-14T18:58:09Z`)** | Measured exact full-Overijssel PBF (`114,506,422` B) and SQLite (`951,640,064` B) counts (`11,929,711` nodes, `1,471,295` ways, `22,499` relations, `841,857` estimated logical physical buildings) plus Twente empirical packs (`data/osm/twente-full-1024m-foliage-fix/mosaic.json`, `643,702,784` B; `data/osm/regional-vector-map/twente-full-v12.rvmap.sqlite`, `19,566,592` B). **Does not establish empirical full-Overijssel rendering coverage** because baked packs cover Twente (`49.152 × 40.960 km`) only. |
| **4. Visual Verification of Regional Building Defects** | **Not yet performed — transferred to `TKT-048`** | Measured candidate counts (e.g., `5,029` Overijssel / `1,954` Twente `4,096 m` boundary-straddling footprints, `1` duplicate-tagged multipolygon outer, `1` barrier+architectural overlap) identify **defect candidates**, NOT buildings independently observed disappearing or failing visually. Visual inspection on real hardware belongs to the owner under [`TKT-048`](../../tickets/TKT-048-regional-building-correctness.md). |

---

## 2. Empirical Full-Overijssel & Twente Baseline (`2026-12-14T18:58:09Z`)

### 2.1 Audited Canonical Assets

| Role | Verified Asset | Size (bytes) | Identity / Match | Coverage Scope |
| --- | --- | ---: | --- | --- |
| Canonical PBF Source | `data/osm/overijssel-261114.osm.pbf` | `114,506,422` | `overijssel-261114-8ae28196` · SHA-256 `8ae281964831675c89f45db6aaa3566168a224767d3313c7068ad255c5f221c0` · MD5 `461949c7c40f7d90b4bbb695d0933f57` (`osmium/1.16.0`) | `full_overijssel` |
| SQLite Spatial Index | `data/osm/overijssel-261114-8ae28196.sqlite` | `951,640,064` | Exact canonical match (`0` node/way/relation count delta vs. PBF) | `full_overijssel` |
| Local 3D Mosaic (`OSMTILE1`) | `data/osm/twente-full-1024m-foliage-fix/mosaic.json` | `643,702,784` (120 shards) | `overijssel-261114-8ae28196` · `48×40` = `1,920` tiles (`1,609` non-empty, `311` empty), `862,098` manifest features, `49,481,703` historical manifest triangles (legacy non-indexed undercount, see [matched comparison](tkt051-local-3d-building-correctness-and-coverage.md#why-the-historical-triangle-counts-differed)) | `subregion_twente` |
| Regional 2D Pack (`RVMAP1` v1.2.0) | `data/osm/regional-vector-map/twente-full-v12.rvmap.sqlite` | `19,566,592` | `overijssel-261114-8ae28196` · `484,964` features, `3,245,881` vertices | `subregion_twente` |

### 2.2 Full-Overijssel Source & SQLite Index Summary

- **Raw OSM elements (exact PBF ↔ SQLite parity):** `11,929,711` nodes (`889,565` tagged, `11,040,146` untagged), `1,471,295` ways (`1,182,273` closed, `289,022` open, `0` degenerate), `22,499` relations (`8,500` `multipolygon`, `42` `building`, `2,012` `restriction`, `10,480` `route`, `561` `boundary`, all `22,499` tagged).
- **Geographic extent:** `lon [5.6398, 7.2702]`, `lat [51.2542, 53.3566]`; `888,499` tagged nodes inside `overijssel.poly` and `1,066` outside.
- **Tag breadth:** `3,081` distinct tag keys observed; top primary keys are `building` (`841,633`), `addr:housenumber` (`621,720`), `highway` (`267,570`), `landuse` (`217,418`), `natural` (`190,340`), `amenity` (`65,670`), and `barrier` (`48,396`).
- **PBF vs. SQLite index integrity:** `0` missing rows (`nodes`, `ways`, `relations` match exactly); `0` ways missing from `way_rtree`; `0` ways with missing node refs; `1` relation omitted from `relation_rtree` (`relation/12224713`, `type=waterway`, unresolved/deeply-nested members); `1,016` relations reference unresolved extract-border members.
- **Logical vs. raw physical buildings (full Overijssel):** `841,324` closed building ways + `534` building multipolygon relations minus `1` duplicate-tagged multipolygon outer way (`way/272583002`) = **`841,857` estimated logical physical buildings**.

### 2.3 Measured Regional Building Risk Candidates & Twente Pack Baseline

| Metric | Empirical Count | Scope & Evidence Distinction |
| --- | ---: | --- |
| Estimated logical physical buildings in Overijssel | `841,857` | Full Overijssel SQLite (`841,324` closed ways + `534` multipolygons − `1` dup outer) |
| Duplicate-tagged building multipolygon outer ways (`F-01`) | `1` | Full Overijssel defect candidate (`way/272583002` at `[6.891504, 52.222919]`, Enschede) |
| Outer-only-tagged building multipolygons (`F-01`) | `0` | Full Overijssel SQLite (structural builder bug still confirmed in synthetic tests) |
| Highway + building overlap ways (`F-02`) | `0` | Full Overijssel SQLite (structural builder bug still confirmed in synthetic tests) |
| Barrier + architectural overlap ways (`F-02`) | `1` | Full Overijssel defect candidate (`way/1491168737` at `[6.861663, 52.180939]`, Enschede) |
| Building ways straddling `4,096 m` chunk boundaries (`F-03`) | `5,029` | Full Overijssel candidate count (not independently observed disappearing) |
| Boundary-straddling `buildings_detail` footprints in Twente pack (`F-03`) | `1,954` | Empirical `twente-full-v12.rvmap.sqlite` candidate count across `111` chunks |
| Twente `buildings_major` features (`>= 400 m²`) | `17,062` | Empirical `twente-full-v12.rvmap.sqlite` |
| Twente `buildings_detail` features (`< 400 m²`, `111` chunks) | `437,830` | Empirical `twente-full-v12.rvmap.sqlite` (`454,892` total: `454,615` way, `277` relation, `3` MultiPolygon, `252` with holes / `364` holes, `0` duplicate IDs; omitted: `1` non-physical, `40` degenerate, `1,470` small holes) |
| Standalone `building:part` ways / `type=building` relations (`F-06`) | `537` / `42` | Full Overijssel SQLite (out of scope for `TKT-048`) |
| Non-physical building ways (`F-07`) | `2` | Full Overijssel SQLite (`way/944254627` `demolished`, `way/1360661508` `building=no`) |
| Open / degenerate building ways | `13` | Full Overijssel SQLite (source-data deficiency) |
| Local 3D `FeatureCatalogue` unsupported elements (`F-09`) | `735,126` | Full Overijssel simulation (`654,320` collapsed as `primaryTag="untagged"`, incl. `621,720` `addr:housenumber`, `6,205` `noexit`, `4,284` `traffic_calming`, `3,572` `seamark:type`, `1,767` `entrance`, `516` `building:part`) |
| Sampled Local 3D `OSMTILE1` tiles (`twente-full-1024m-foliage-fix`) | `64` tiles / `43,541` featureInfos | `19,838` `Building`, `11,223` `Road & Way`, `6,294` `Tree & Foliage`, `2,953` `Landuse`, `1,789` `Barrier`, `1,004` `Water`, `440` `Railway`; `43,541` with `osmTags`, `1,493` with `placementClassification` |

---

## 3. End-to-End Pipeline Trace

The repository does **not** have a single unified OSM pipeline. Four distinct processing paths diverge immediately after SQLite indexing, and support in one path does **not** imply support in another:

```text
Geofabrik PBF (overijssel-261114.osm.pbf, 114,506,422 B, SHA-256 8ae281964831675c...)
  │
  ▼ [Stage 1: Streaming PBF Parse] src/server/osm/OsmPbfReader.ts
  │   • Preserves: node/way/relation IDs, lon/lat (nanodegree -> WGS84 deg),
  │     dense/regular tags, way node refs, relation member type/ref/role.
  │   • Discards: OSM info metadata (version, timestamp, changeset, uid, user, visible).
  │
  ▼ [Stage 2: Offline Spatial Index Build] src/server/osm/OverijsselIndexBuilder.ts
  │   • Stores ALL nodes, ALL ways, ALL relations verbatim in SQLite tables
  │     (`nodes`, `ways`, `relations`, 951,640,064 B) with full JSON payloads.
  │   • Populates 32-bit float R*Tree tables (`tagged_node_rtree`, `way_rtree`, `relation_rtree`).
  │   • Spatial omission boundary: untagged nodes are resolved via ways; 1 relation with
  │     unresolved/deeply-nested members (`relation/12224713`) is omitted from `relation_rtree`.
  │
  ├──────────────────────────────────────────────────────────────────────────┐
  │                                                                          │
  ▼ [Path A/B: OverijsselOsmStore.queryBBox()]                               ▼ [Path C: Direct SQLite Scan]
  │   src/server/osm/OverijsselOsmStore.ts                                     src/server/regionalMap/RegionalVectorMapBuilder.ts
  │   • R*Tree query (+0.0001° float-rounding guard).                          • Bypasses `osmtogeojson` and `FeatureCatalogue` entirely.
  │   • Relation expansion policy (`shouldExpandRelationMembers`):             • Reads `tagged_node_rtree`, `way_rtree`, `relation_rtree` directly.
  │     - Always expands `multipolygon` & `building`.                          • Drops any way missing ≥1 node ref (`resolveRefsToUtm`).
  │     - Skips `boundary=administrative`, `route` (non-ferry),                • Projects WGS84 -> EPSG:25832 UTM (`RegionalProjection.ts`).
  │       `route_master`, `public_transport`, `network`, `superroute`.         • Classifies into 8 fixed `RVMAP1` display layers:
  │     - Caps `restriction`/`site`/`waterway`/`bridge`/`tunnel` at ≤500         extract_boundary, land_water_overview, transport_primary,
  │       members and generic relations at ≤150 members (max depth 2).           settlements_major, transport_secondary, settlements_minor,
  │   • Converts Overpass-shaped JSON -> GeoJSON via `osmtogeojson`:             buildings_major (≥400 m²), buildings_detail (<400 m², 4,096 m chunks).
  │     - Drops `type=restriction` and `type=building` relations;              • Writes `nonAuthoritativeDisplayGeometry: true` packs.
  │       preserves multipolygons as GeoJSON Polygons/MultiPolygons.         │
  │   • Enriches way features with `__osmNodeIds` & `__osmNodeTags`.           ▼ [Regional 2D Runtime]
  │                                                                              src/world/regionalMap/RegionalLayerLifecycle.ts
  ├──────────────────────────────────────────────┐                               src/world/regionalMap/RegionalMapProjectionOl.ts
  │                                              │                               • OpenLayers v10 Canvas2D (`EPSG:25832`).
  ▼ [Path A: Live/Local 3D]                      ▼ [Path B: Offline Baked 3D]    • `compact: true` strips `tags` from OL features.
    `LocalGeoJsonProvider.ts` (WorldCoordinates)   `OfflineHengeloTileBaker.ts`  • In v1.2.0 baseline, `buildings_detail` fetched strictly
    • Tangent-plane `WorldCoordinates.ts`.         `TiledStudyPipeline.ts`         by viewport bbox vs nominal chunk grid (F-03).
    • Captures ONLY 5 rail/crossing node kinds.    • UTM `EPSG:25832`, 1,024 m tiles in 4×4 shards.
    • `FeatureCatalogue.ts` + `GeometryBuilder`    • Same `FeatureCatalogue.ts` + `GeometryBuilder.ts`
      (E2+ roads, R+ railways, placement).           (E2+ roads, R+ railways, `InfrastructurePlacementClassifier`).
    • Drops `entrance`, `door`, point/closed       • Clips geometry to tile + collar; writes `OSMTILE1` v1.1.0
      `barrier=*`, `building:part`, standalone       binary with `featureInfos` only for rendered features.
      `addr:housenumber`, utilities, street furniture.
```

### Key Path Divergences (Never Assume Parity)

1. **Non-physical buildings (F-07).** The historical Local 3D classifier checked only `building=no`. TKT-051 aligned lifecycle exclusions with the Regional 2D absence set for new Local geometry.
2. **Building multipolygons with inner holes:** Local 3D inherits `osmtogeojson` multipolygon deduplication; Regional 2D `v1.2.0` scanned ways and relations independently without suppressing outer ways (`F-01`, `1` dual-tagged outer in Overijssel, `way/272583002`).
3. **Multi-tag building overlaps (`highway=*` + `building=*`, `barrier=*` + architectural `man_made=*`):** Local 3D checks `building` before `highway`; Regional 2D `v1.2.0` checked `barrier` and `highway` with early `continue` before `classifyPhysicalBuilding(tags)` (`F-02`, `0` highway+building and `1` barrier+architectural `way/1491168737` in Overijssel).
4. **Rail/crossing point nodes:** Live/Local 3D captures 5 rail/crossing node kinds; pedestrian `highway=crossing`, `entrance=*`, and `barrier=gate` nodes are dropped by both renderers (`F-08`).
5. **Coordinate system & tile clipping:** Live/Local 3D uses tangent-plane `WorldCoordinates.ts`; Offline Baked 3D uses `EPSG:25832` in bounded 4×4 shards clipped to 1,024 m tiles; Regional 2D uses `EPSG:25832` across the region with `4,096 m` spatial chunks for `buildings_detail`.

---

> Update, 2026-12-15. The owner accepted [TKT-051](./tkt051-local-3d-building-correctness-and-coverage.md) for Local 3D. The matrix preserves the historical baked baseline and records the revised live path. The full Twente rebake and empirical verification remain deferred. The parking row reflects accepted TKT-050 coverage.
>
> Update, 2026-12-16. The owner formally closed [TKT-052](./tkt052-local-3d-land-and-water-coverage.md) on the canonical 9-shard candidate (`39,646` land/water features [`+2,458`], `2,372` shrubbery IDs, `1,352` explicit surface override IDs, `133` intermittent water IDs, `0` unexplained losses in the existing audit, `15,600` fewer unsupported elements in the province-wide catalogue simulation, `0` triangle changes in buildings/roads/railways/barriers; qualified to the 9-shard region, post-GeoJSON scope, qualitative performance acceptance, and deferred full-region asset preparation).

## 4. Empirical Geographic Coverage Matrix (Overijssel Source + Twente Baseline Packs)

**Coverage states:** `supported`, `partially_supported`, `unsupported`, `incorrect`, `intentionally_excluded`, `unverified`.

> **Evidence boundary:** Source and Indexed counts are empirical full-Overijssel measurements (`overijssel-261114-8ae28196`). Local 3D baked and Regional 2D columns reflect empirical Twente baseline packs (`twente-full-1024m-foliage-fix`, `twente-full-v12.rvmap.sqlite`) plus codebase verification — full-Overijssel rendering remains unbaked.

| Feature Category | Raw Count (Overijssel) | Logical Count | Source | Indexed | Semantic Preservation | Local 3D (Live) | Local 3D (Baked Twente) | Regional 2D (`v1.2.0` Baseline) | Primary Loss / Defect Stage |
| --- | ---: | ---: | --- | --- | --- | --- | --- | --- | --- |
| **Buildings (physical footprints & multipolygons)** | `841,633` | `841,857` | `supported` | `supported` | `partially_supported` | `partially_supported` | `partially_supported` | `incorrect` (`F-01`–`F-04`) | `regional2d_builder_and_chunking` (remediated in `TKT-048`) |
| **Building parts & 3D building relations** | `579` | unmeasured | `supported` | `supported` | `partially_supported` | `partially_supported` | `unsupported` (historical) | `unsupported` | F-06 addressed for Local 3D in TKT-051, with incomplete groups and unresolved independent volumes |
| **Non-physical / demolished / proposed buildings** | `2` | `2` | `supported` | `supported` | `intentionally_excluded` | `intentionally_excluded` | `incorrect` (historical F-07) | `intentionally_excluded` | TKT-051 corrected lifecycle filtering for new Local geometry |
| **Vehicular roads & streets** | `267,570` | unmeasured | `supported` | `supported` | `partially_supported` | `supported` (E2+) | `partially_supported` (`F-11`) | `partially_supported` | Regional minor road omission / semantic access unmodeled |
| **Pedestrian, cycle & micro-mobility paths** | `95,017` | unmeasured | `supported` | `supported` | `partially_supported` | `partially_supported` | `partially_supported` | `intentionally_excluded` | Regional scale policy / crossings & sidewalk tags |
| **Railways, tramways & rail topology nodes** | `5,325` | unmeasured | `supported` | `supported` | `partially_supported` | `supported` (R+) | `partially_supported` (`F-11`) | `partially_supported` | Regional non-mainline rail / transit relations |
| **Bridges, tunnels, culverts & vertical layers** | `12,534` | unmeasured | `supported` | `supported` | `supported` | `partially_supported` | `partially_supported` | `unsupported` | Regional 2D flattening / shard-boundary long spans |
| **Linear & polygonal barriers** | `26,053` | `26,053` | `supported` | `supported` | `partially_supported` | `partially_supported` | `partially_supported` | `intentionally_excluded` | `FeatureCatalogue` drops closed-polygon barriers (`F-08`) |
| **Point barriers & gates** | `22,344` | `22,344` | `supported` | `supported` | `unsupported` | `unsupported` | `unsupported` | `intentionally_excluded` | `LocalGeoJsonProvider` & `FeatureCatalogue` (`F-08`) |
| **Building entrances & doors** | `1,937` | `1,937` | `supported` | `supported` | `unsupported` | `unsupported` | `unsupported` | `intentionally_excluded` | `FeatureCatalogue` unrecognized key (`F-08`, `F-09`) |
| **Waterways & water bodies** | `42,260` | unmeasured | `supported` | `supported` | `partially_supported` | `supported` | `partially_supported` | `partially_supported` | Regional small water & ditches / linear relations |
| **Land use, parks, forests & natural areas** | `421,436` | unmeasured | `supported` | `supported` | `partially_supported` | `partially_supported` | `partially_supported` | `partially_supported` | Regional overview min-area / semantic traversability unmodeled |
| **Parking lots, service areas & civic yards** | `65,735` | unmeasured | `supported` | `supported` | `partially_supported` | `partially_supported` | `partially_supported` | `partially_supported` (eligible surface parking since v1.5.0) | Semantic lot-to-road connectivity / parking nodes |
| **Turn restrictions, crossings & traffic control** | `5,832` | `5,832` | `supported` | `supported` | `partially_supported` | `unsupported` | `unsupported` | `intentionally_excluded` | `osmtogeojson` drops `type=restriction` (`F-08`) |
| **Street furniture, trees, landmarks & POIs** | `83,810` | unmeasured | `supported` | `supported` | `partially_supported` | `partially_supported` | `partially_supported` | `partially_supported` | `FeatureCatalogue` POI filter |
| **Power, telecom & utility infrastructure** | `10,910` | unmeasured | `supported` | `supported` | `partially_supported` | `unsupported` | `unsupported` | `unsupported` | `FeatureCatalogue` & `RegionalVectorMapBuilder` |
| **Addresses, settlements & admin boundaries** | `644,783` | unmeasured | `supported` | `supported` | `partially_supported` | `unsupported` | `unsupported` | `partially_supported` | Standalone BAG `addr:housenumber` nodes / `queryBBox` boundary skip |
| **Discovered unmapped OSM long tail (top 20)** | `40,180` | unmeasured | `supported` | `supported` | `unsupported` | `unsupported` | `unsupported` | `unsupported` | `route` (`10,552`), `noexit` (`6,205`), `traffic_calming` (`4,284`), `seamark:type` (`3,572`), `traffic_sign` (`2,851`), `expected_rwn_route_relations` (`2,444`), `emergency` (`1,969`), `office` (`1,524`), `network:type` (`1,356`), `golf` (`1,066`), `public_transport` (`1,040`), `source` (`975`), `expected_rcn_route_relations` (`906`), `playground` (`854`), `created_by` (`402`), `crossing` (`368`), `surface` (`352`), `area:highway` (`318`), `note` (`279`), `indoor` (`270`) |

---

## 5. Geographic Correctness Investigation

### 5.1 Regional 2D Building Representation (`v1.2.0` Baseline — Addressed in `TKT-048`)

1. **`F-01` (High, Builder Defect) — Building Multipolygon Duplication & Outer-Tag Inheritance (`RegionalVectorMapBuilder.ts`):**
   - Step 3 emitted closed `building=*` ways without checking whether they were already `outer` members of a `type=multipolygon` building relation in Step 4, and Step 4 checked building classification solely on the relation's own tags.
   - **Empirical Overijssel count:** `1` duplicate-tagged multipolygon outer (`way/272583002`, `building=office`, `[6.891504, 52.222919]`, Enschede) and `0` outer-only-tagged building multipolygons. Low empirical count in Overijssel does not invalidate the structural defect.
2. **`F-02` (High, Builder Defect) — Multi-Tag Classification Branch Swallowing (`RegionalVectorMapBuilder.ts`):**
   - `tags.barrier` and `tags.highway` early `continue` branches executed before `classifyPhysicalBuilding(tags)`.
   - **Empirical Overijssel count:** `0` highway+building overlap ways and `1` barrier+architectural overlap way (`way/1491168737`, `barrier=wall`, `[6.861663, 52.180939]`, Enschede).
3. **`F-03` (High, Runtime/Store Defect) — Centroid-Only `4,096 m` Chunk Assignment Without Extent Awareness (`RegionalVectorMapSqliteStore.ts`, `RegionalLayerLifecycle.ts`):**
   - `buildings_detail` assigned features to a single `4,096 m` chunk by `anchorUtm` while viewport chunk selection intersected only the nominal chunk grid.
   - **Empirical candidate count:** `5,029` Overijssel building ways straddle `4,096 m` chunk boundaries; `1,954` `buildings_detail` footprints in `twente-full-v12.rvmap.sqlite` extend beyond their owning chunk's nominal bounds. *(This is the measured candidate count, not a count of buildings independently observed disappearing.)*
4. **`F-04` (Medium, Builder Defect) — Simplification & Hole Topology (`RegionalVectorMapBuilder.ts`):**
   - Independent outer/inner DP simplification without post-simplification self-intersection or containment verification, gross-area tolerance selection (`1.5 m` vs `0.6 m`) before net-area check, coordinate-equality stitching instead of OSM node IDs, and 6-vertex hole containment probing.
   - **Empirical Twente baseline:** `252` building features with `364` holes; `1,470` small holes (`< 4 m²`) and `40` degenerate buildings omitted.
5. **`F-05` (Low, Deliberate Policy — Preserved):**
   - `buildings_major` (`>= 400 m²`, `17,062` in Twente) displays at `<= 14 m/px`; `buildings_detail` (`< 400 m²`, `437,830` in Twente) displays at `<= 6 m/px`. Documented scale/memory policy (`ADR-0019`), not a defect.
6. **Visual verification status:** Individually visually verified rendering defects in the Regional 2D viewer have **not** yet been recorded; visual QA transfers explicitly to [`TKT-048`](../../tickets/TKT-048-regional-building-correctness.md).

### 5.2 Local 3D and semantic findings

- **F-06 — Local 3D implementation accepted.** The provincial inventory contains 537 part ways and 42 building relations. The nine-shard candidate v2 decoded all 144 tiles, including 223 part identities and 90 groups. It restored 2,800.74 m² of hotel way/273468923. All four flagged identities retained pick provenance. Cube’s independent volume remains unresolved. There were 28 orphan parts and 40 incomplete parents affecting 81 components. Regional 2D continues to represent footprints.
- **F-07 — Local 3D implementation accepted.** The earlier classifier could admit demolished way/944254627. It already excluded way/1360661508 tagged `building=no`. TKT-051 filters the wider non-physical lifecycle set. The two provincial records are inventory evidence. No per-ID full-region asset verification is claimed.
- **`F-08` (High, Pipeline Gap):** `1,833` entrances, `22,344` point barriers/gates, `2,012` turn-restriction relations, `23,613` access-tagged elements, closed-polygon barriers, and `621,720` standalone `addr:housenumber` elements are discarded by the rendering paths.
- **`F-09` (Medium, Pipeline Gap):** `FeatureCatalogue.ts` collapsed `654,320 / 735,126` unsupported elements as `primaryTag="untagged"` via its 19-key fallback.
- **`F-10` (Medium, Source/Index Gap):** `0` unindexed ways, `1` unindexed relation (`relation/12224713`), `1,016` relations with unresolved extract-border members, and `OsmPbfReader` omission of version/timestamp/changeset metadata.
- **`F-11` (High, Topology/Coverage Boundary):** `218` shard interfaces / `99` 4-way junctions in `twente-full-1024m` remain open (`TKT-032`/`TKT-034`); western and northern Overijssel have no baked Local 3D or Regional 2D packs.

---

## 6. Semantic & Navigation Readiness Assessment (World Builder)

All 10 World Builder geographic information domains are preserved verbatim in the canonical SQLite spatial index (`overijssel-261114-8ae28196.sqlite`), confirming that future semantic and headless navigation builders must ingest directly from SQLite rather than from `osmtogeojson` or rendering geometry:

| # | Information Domain | Source | Indexed | Local 3D | Regional 2D | Empirical Basis & Key Takeaways |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | **Stable feature identity & provenance** | `available` | `preserved` | `transformed` | `preserved` | `11,929,711` nodes, `1,471,295` ways, `22,499` relations pinned to canonical SHA-256; PBF version/changeset stripped. |
| 2 | **Building footprints & entrances** | `available` | `preserved` | `transformed` | `transformed` | `841,857` logical buildings; `1,833` entrance / `104` door nodes and `537` `building:part` ways dropped by renderers. |
| 3 | **Connectivity & junctions** | `available` | `preserved` | `preserved` | `discarded` | Shared OSM node IDs preserved in SQLite; renderers build transient graphs and clip at tile borders. |
| 4 | **Pedestrian & vehicle access** | `available` | `preserved` | `discarded` | `discarded` | `23,613` `access=*` elements unnormalized; default NL modal permissions require explicit inference rules. |
| 5 | **Directionality & turn restrictions** | `available` | `preserved` | `transformed` | `discarded` | `2,012` `type=restriction` relations dropped by `osmtogeojson`; `oneway` normalized visually only. |
| 6 | **Barriers & gates** | `available` | `preserved` | `transformed` | `discarded` | `22,344` point barriers/gates and closed-polygon barriers discarded; only open linear barriers rendered in 3D. |
| 7 | **Bridges, tunnels & grade separation** | `available` | `preserved` | `preserved` | `discarded` | `12,534` grade-separated elements; `InfrastructurePlacementClassifier` is directly reusable (note `<15 m` culvert heuristic). |
| 8 | **Surface characteristics** | `available` | `preserved` | `transformed` | `discarded` | `surface=*` used visually; untagged ways require explicit confidence-tagged inference. |
| 9 | **Potentially traversable open areas** | `requires_inference` | `preserved` | `transformed` | `transformed` | `421,436` landuse/natural/leisure elements require semantic inference separate from visual z-fighting subtraction. |
| 10 | **Parking & service access** | `available` | `preserved` | `transformed` | `discarded` | `65,735` parking/service elements lack structured lot-to-road graph links and `service=*` semantics. |

---

## 7. Prioritized Findings Register & Disposition

| ID | Severity | Category | Empirical Prevalence (`2026-12-14`) | Disposition |
| --- | --- | --- | --- | --- |
| **F-01** | `high` | `builder_defect` | `1` dup multipolygon outer (`way/272583002`), `0` outer-only | **Authorized in `TKT-048`** |
| **F-02** | `high` | `builder_defect` | `0` highway+building, `1` barrier+architectural (`way/1491168737`) | **Authorized in `TKT-048`** |
| **F-03** | `high` | `runtime_defect` | `5,029` Overijssel / `1,954` Twente `buildings_detail` chunk-boundary straddlers (candidates) | **Authorized in `TKT-048`** |
| **F-04** | `medium` | `builder_defect` | `252` holed Twente buildings (`364` holes), `1,470` small holes omitted | **Authorized in `TKT-048`** |
| **F-05** | `low` | `deliberate_policy` | `437,830 / 454,892` Twente buildings `< 400 m²` (`<= 6 m/px`) | **Preserved unchanged in `TKT-048`** |
| **F-06** | `medium` | `pipeline_gap` | `537` `building:part` ways + `42` `type=building` relations | Local 3D implementation accepted in TKT-051, full Twente asset verification deferred |
| **F-07** | `medium` | `builder_defect` | `2` non-physical building ways in Overijssel | Local 3D implementation accepted in TKT-051, full Twente asset verification deferred |
| **F-08** | `high` | `pipeline_gap` | `1,833` entrances, `22,344` point barriers, `2,012` turn restrictions, `23,613` access tags | **Local 3D physical representation in progress (`TKT-053`):** point/closed/polygonal barriers, entrances/doors, transit stops, traffic signals/crossings, and street furniture implemented in sandbox (canonical 9-shard Overijssel bake & visual QA pending); `type=restriction` relations, `access=*` routing permissions, and standalone `addr:housenumber` remain deferred to the independent World Builder semantic layer |
| **F-09** | `medium` | `pipeline_gap` | `654,320 / 735,126` unsupported elements collapsed as `untagged` | **Partially addressed (`TKT-052` closed; `TKT-053` in progress):** `TKT-052` reduced province-wide unsupported elements by `15,600`; `TKT-053` classifies `entrance`, `door`, `traffic_sign`, `traffic_calming`, `public_transport`, `emergency=fire_hydrant`, and physical point barriers/furniture (canonical province-wide re-audit pending owner run); remaining unmapped domains remain deferred |
| **F-10** | `medium` | `source_data_deficiency` | `0` unindexed ways, `1` unindexed relation, `1,016` unresolved border members | Deferred (World Builder ingestion policy) |
| **F-11** | `high` | `topology_boundary_limitation` | `218` shard interfaces / `99` junctions (`TKT-032`/`TKT-034`); western/northern Overijssel unbaked | Open under `TKT-032` / `TKT-034` |

---

## 8. Reusable Audit Tooling & Reference Commands

`npm run osm:audit-coverage` runs read-only with bounded memory and deterministic JSON/Markdown outputs. For post-fix Regional 2D verification commands (including building completeness reconciliation), see [`docs/reports/tkt048-regional-building-correctness.md`](./tkt048-regional-building-correctness.md).

```powershell
# Re-run full Overijssel + Twente audit against canonical assets:
npm run osm:audit-coverage -- `
  --pbf=data/osm/overijssel-261114.osm.pbf `
  --index=data/osm/overijssel-261114-8ae28196.sqlite `
  --local-mosaic=data/osm/twente-full-1024m-foliage-fix/mosaic.json `
  --regional-map=data/osm/regional-vector-map/twente-full-v12.rvmap.sqlite `
  --out-json=benchmarks/results/tkt047-overijssel-audit.json `
  --out-md=benchmarks/results/tkt047-overijssel-audit.md `
  --max-samples=10 `
  --sample-tiles=64
```
