# Geographic Coverage and Correctness Audit Report (`TKT-047`)

- **Schema version:** `1.0.0`
- **Generated at:** `2026-12-14T18:58:09.531Z`
- **Canonical target snapshot:** `overijssel-261114-8ae28196`
- **Empirical full-Overijssel rendering verified:** `false`

## 1. Audited Inputs and Availability

| Input role | Status | Snapshot ID | Canonical match | Coverage scope | Notes |
| --- | --- | --- | --- | --- | --- |
| `pbf_source` | **available** | `overijssel-261114-8ae28196` | true | `full_overijssel` | Verified canonical snapshot overijssel-261114-8ae28196 (114506422 bytes). |
| `sqlite_index` | **available** | `overijssel-261114-8ae28196` | true | `full_overijssel` | Verified canonical SQLite index overijssel-261114-8ae28196. |
| `local_3d_mosaic` | **available** | `overijssel-261114-8ae28196` | true | `subregion_twente` | Sub-region mosaic (twente-full-1024m, 48×40 tiles) covers Twente only — does NOT establish empirical full-Overijssel rendering coverage. |
| `regional_2d_pack` | **available** | `overijssel-261114-8ae28196` | true | `subregion_twente` | Sub-region pack (twente-full-1024m) covers Twente only — does NOT establish empirical full-Overijssel rendering coverage. |

### Explicitly Unverified Areas

- Empirical full-Overijssel rendering coverage (existing Twente packs cover Twente only; full Overijssel has not been baked).
- Owner visual verification of representative building/seam locations on real hardware.

## 2. Canonical / Source PBF Inventory

- **File:** 114,506,422 bytes · SHA-256 `8ae281964831675c89f45db6aaa3566168a224767d3313c7068ad255c5f221c0` · MD5 `461949c7c40f7d90b4bbb695d0933f57`
- **Raw elements:** 11,929,711 nodes (889,565 tagged, 11,040,146 untagged) · 1,471,295 ways (1,182,273 closed, 289,022 open, 0 degenerate) · 22,499 relations (22,499 tagged)
- **Geographic extent:** lon [5.6398, 7.2702], lat [51.2542, 53.3566] · tagged nodes inside Overijssel: 888,499, outside: 1,066
- **Invalid/incomplete elements:** non-finite nodes=0, degenerate ways=0, empty relations=0, multipolygons without outer=0, self-referential relations=0

## 3. SQLite Spatial Index Inventory & Building Risk Diagnostics

- **Rows:** nodes=11,929,711, tagged_node_rtree=889,565, ways=1,471,295, way_rtree=1,471,295, relations=22,499, relation_rtree=22,498
- **Raw vs. logical buildings:** 841,324 closed building ways + 534 building multipolygon relations → **841,857 logical physical buildings** (excluding 1 duplicate-tagged multipolygon outer ways)
- **Regional 2D building defect candidates:** duplicate-tagged multipolygon outers=1, outer-only-tagged multipolygons (holes lost)=0, highway+building overlaps=0, standalone building:part=537, type=building relations=42, non-physical buildings=2, 4,096 m chunk-boundary straddlers=5,029
- **Local 3D FeatureCatalogue simulation:** unsupported=735,126 (of which 654,320 were collapsed as `primaryTag="untagged"`)

## 4. Source (PBF) vs. Indexed (SQLite) Discrepancies

- 1 relations exist in SQLite "relations" table but are omitted from "relation_rtree" (unresolved/deeply-nested members; unreachable by spatial bbox queries).
- **Ingestion metadata loss:** OSM element version, timestamp, changeset, uid, and user (DenseInfo / Info fields are intentionally skipped by OsmPbfReader.ts)

## 5. Empirical Baked Local 3D Mosaic Summary

- **Region:** `twente-full-1024m` (48×40 tiles @ 1024 m, 120 shards, 1,609 non-empty / 311 empty tiles, 862,098 manifest features)
- **Sampled decoded tiles:** 64 (43,541 featureInfos; with osmTags=43,541, placementClassification=1,493)
- **Scope caveat:** Sub-region mosaic (twente-full-1024m, 48×40 tiles) covers Twente only — does NOT establish empirical full-Overijssel rendering coverage.

## 6. Empirical Baked Regional 2D (`RVMAP1`) Summary

- **Region:** `twente-full-1024m` (Twente Regional Vector Map (49.2 × 41.0 km), mode=`canonical`, 484,964 features, 19,566,592 bytes)
- **Buildings:** major=17,062, detail=437,830 (111 chunks), multipolygons=3, features with holes=252 (364 total holes), duplicate feature IDs=0, `buildings_detail` straddling chunk bounds=1,954
- **Scope caveat:** Sub-region pack (twente-full-1024m) covers Twente only — does NOT establish empirical full-Overijssel rendering coverage.

## 7. Geographic Coverage Matrix

| Feature category | Raw count | Logical count | Source | Indexed | Semantic | Local 3D (live) | Local 3D (baked) | Regional 2D | Primary loss stage |
| --- | ---: | ---: | --- | --- | --- | --- | --- | --- | --- |
| Buildings (physical footprints & multipolygons) | 841,633 | 841,857 | `supported` | `supported` | `partially_supported` | `partially_supported` | `partially_supported` | `incorrect` | `regional2d_builder_and_chunking / local3d_non_physical_filter` |
| Building parts & 3D building relations | 579 | unmeasured | `supported` | `supported` | `unsupported` | `unsupported` | `unsupported` | `unsupported` | `osmtogeojson_and_feature_classification` |
| Non-physical / demolished / proposed buildings | 2 | 2 | `supported` | `supported` | `partially_supported` | `incorrect` | `incorrect` | `intentionally_excluded` | `local3d_feature_catalogue_missing_lifecycle_filter` |
| Vehicular roads & streets | 267,570 | unmeasured | `supported` | `supported` | `partially_supported` | `supported` | `partially_supported` | `partially_supported` | `regional2d_minor_road_omission / semantic_access_unmodeled` |
| Pedestrian, cycle & micro-mobility paths | 95,017 | unmeasured | `supported` | `supported` | `partially_supported` | `partially_supported` | `partially_supported` | `intentionally_excluded` | `regional2d_policy / local3d_point_crossings_and_sidewalk_tags` |
| Railways, tramways & rail topology nodes | 5,325 | unmeasured | `supported` | `supported` | `partially_supported` | `supported` | `partially_supported` | `partially_supported` | `regional2d_non_mainline_rail / transit_relations` |
| Bridges, tunnels, culverts & vertical layers | 12,534 | unmeasured | `supported` | `supported` | `supported` | `partially_supported` | `partially_supported` | `unsupported` | `regional2d_2d_flattening / shard_boundary_long_spans` |
| Linear & polygonal barriers (walls, fences, hedges, kerbs) | 26,053 | 26,053 | `supported` | `supported` | `partially_supported` | `partially_supported` | `partially_supported` | `intentionally_excluded` | `feature_catalogue_polygon_and_subtype_filter` |
| Point barriers & access controls (gates, bollards, stiles) | 22,344 | 22,344 | `supported` | `supported` | `unsupported` | `unsupported` | `unsupported` | `intentionally_excluded` | `local_geojson_provider_and_feature_catalogue` |
| Building entrances & doors | 1,937 | 1,937 | `supported` | `supported` | `unsupported` | `unsupported` | `unsupported` | `intentionally_excluded` | `feature_catalogue_unrecognized_key` |
| Waterways (rivers, canals, streams, ditches) & water bodies | 42,260 | unmeasured | `supported` | `supported` | `partially_supported` | `supported` | `partially_supported` | `partially_supported` | `regional2d_small_water_and_ditches / linear_waterway_relations` |
| Land use, parks, forests & natural ground cover | 421,436 | unmeasured | `supported` | `supported` | `partially_supported` | `partially_supported` | `partially_supported` | `partially_supported` | `regional2d_overview_min_area / semantic_traversability_unmodeled` |
| Parking lots, service areas & civic yards | 65,735 | unmeasured | `supported` | `supported` | `partially_supported` | `partially_supported` | `partially_supported` | `intentionally_excluded` | `semantic_lot_to_road_connectivity / parking_nodes` |
| Turn restrictions, crossings & traffic control nodes | 5,832 | 5,832 | `supported` | `supported` | `partially_supported` | `unsupported` | `unsupported` | `intentionally_excluded` | `osmtogeojson_drops_restriction_relations / feature_catalogue` |
| Street furniture, trees, landmarks & POIs | 83,810 | unmeasured | `supported` | `supported` | `partially_supported` | `partially_supported` | `partially_supported` | `partially_supported` | `feature_catalogue_poi_filter` |
| Power, telecom & utility infrastructure | 10,910 | unmeasured | `supported` | `supported` | `partially_supported` | `unsupported` | `unsupported` | `unsupported` | `feature_catalogue_and_regional_builder` |
| Addresses, settlements & administrative boundaries | 644,783 | unmeasured | `supported` | `supported` | `partially_supported` | `unsupported` | `unsupported` | `partially_supported` | `feature_catalogue_standalone_addr_nodes / query_bbox_boundary_skip` |
| Discovered OSM domain: route=* | 10,552 | unmeasured | `supported` | `supported` | `unsupported` | `unsupported` | `unsupported` | `unsupported` | `feature_catalogue_and_regional_builder` |
| Discovered OSM domain: noexit=* | 6,205 | unmeasured | `supported` | `supported` | `unsupported` | `unsupported` | `unsupported` | `unsupported` | `feature_catalogue_and_regional_builder` |
| Discovered OSM domain: traffic_calming=* | 4,284 | unmeasured | `supported` | `supported` | `unsupported` | `unsupported` | `unsupported` | `unsupported` | `feature_catalogue_and_regional_builder` |
| Discovered OSM domain: seamark:type=* | 3,572 | unmeasured | `supported` | `supported` | `unsupported` | `unsupported` | `unsupported` | `unsupported` | `feature_catalogue_and_regional_builder` |
| Discovered OSM domain: traffic_sign=* | 2,851 | unmeasured | `supported` | `supported` | `unsupported` | `unsupported` | `unsupported` | `unsupported` | `feature_catalogue_and_regional_builder` |
| Discovered OSM domain: expected_rwn_route_relations=* | 2,444 | unmeasured | `supported` | `supported` | `unsupported` | `unsupported` | `unsupported` | `unsupported` | `feature_catalogue_and_regional_builder` |
| Discovered OSM domain: emergency=* | 1,969 | unmeasured | `supported` | `supported` | `unsupported` | `unsupported` | `unsupported` | `unsupported` | `feature_catalogue_and_regional_builder` |
| Discovered OSM domain: office=* | 1,524 | unmeasured | `supported` | `supported` | `unsupported` | `unsupported` | `unsupported` | `unsupported` | `feature_catalogue_and_regional_builder` |
| Discovered OSM domain: network:type=* | 1,356 | unmeasured | `supported` | `supported` | `unsupported` | `unsupported` | `unsupported` | `unsupported` | `feature_catalogue_and_regional_builder` |
| Discovered OSM domain: golf=* | 1,066 | unmeasured | `supported` | `supported` | `unsupported` | `unsupported` | `unsupported` | `unsupported` | `feature_catalogue_and_regional_builder` |
| Discovered OSM domain: public_transport=* | 1,040 | unmeasured | `supported` | `supported` | `unsupported` | `unsupported` | `unsupported` | `unsupported` | `feature_catalogue_and_regional_builder` |
| Discovered OSM domain: source=* | 975 | unmeasured | `supported` | `supported` | `unsupported` | `unsupported` | `unsupported` | `unsupported` | `feature_catalogue_and_regional_builder` |
| Discovered OSM domain: expected_rcn_route_relations=* | 906 | unmeasured | `supported` | `supported` | `unsupported` | `unsupported` | `unsupported` | `unsupported` | `feature_catalogue_and_regional_builder` |
| Discovered OSM domain: playground=* | 854 | unmeasured | `supported` | `supported` | `unsupported` | `unsupported` | `unsupported` | `unsupported` | `feature_catalogue_and_regional_builder` |
| Discovered OSM domain: created_by=* | 402 | unmeasured | `supported` | `supported` | `unsupported` | `unsupported` | `unsupported` | `unsupported` | `feature_catalogue_and_regional_builder` |
| Discovered OSM domain: crossing=* | 368 | unmeasured | `supported` | `supported` | `unsupported` | `unsupported` | `unsupported` | `unsupported` | `feature_catalogue_and_regional_builder` |
| Discovered OSM domain: surface=* | 352 | unmeasured | `supported` | `supported` | `unsupported` | `unsupported` | `unsupported` | `unsupported` | `feature_catalogue_and_regional_builder` |
| Discovered OSM domain: area:highway=* | 318 | unmeasured | `supported` | `supported` | `unsupported` | `unsupported` | `unsupported` | `unsupported` | `feature_catalogue_and_regional_builder` |
| Discovered OSM domain: note=* | 279 | unmeasured | `supported` | `supported` | `unsupported` | `unsupported` | `unsupported` | `unsupported` | `feature_catalogue_and_regional_builder` |
| Discovered OSM domain: indoor=* | 270 | unmeasured | `supported` | `supported` | `unsupported` | `unsupported` | `unsupported` | `unsupported` | `feature_catalogue_and_regional_builder` |

## 8. Semantic and Navigation Information Readiness

| Domain | Source | Indexed | Local 3D pipeline | Regional 2D | Mapped facts vs. assumptions |
| --- | --- | --- | --- | --- | --- |
| Stable geographic feature identity and provenance | `available` | `preserved` | `transformed` | `preserved` | OSM element type (node/way/relation) and 64-bit numeric ID plus canonical PBF SHA-256 snapshot identity. *Assumptions:* Local 3D appends part suffixes (way/123-0), merges chained roads into sourceFeatureIds arrays, and strips PBF version/changeset/timestamp metadata at ingestion. Regional 2D emits stable osm:<type>:<id> IDs (lazily parsed in compact mode), but loses member-way-to-relation links. |
| Building footprints and entrances | `available` | `preserved` | `transformed` | `transformed` | Building footprints (closed ways + multipolygon outer/inner rings), building:part=*, height/levels, and entrance=*/door=* point nodes on building perimeters. *Assumptions:* Local 3D clamps building height >= 2.5 m (default 12 m / 3.2 m per level when unmapped), rejects self-intersecting rings, renders demolished/proposed buildings as solid, and discards all entrance=*/door=* and building:part=* elements. Regional 2D simplifies footprints (0.6 m / 1.5 m), drops holes < 4 m², and duplicates multipolygon outer ways carrying building=*. |
| Connectivity and junctions | `available` | `preserved` | `preserved` | `discarded` | Explicit shared OSM node IDs between intersecting road/path/railway ways, railway=switch, railway=level_crossing, and highway=crossing nodes. *Assumptions:* Local 3D RoadNetworkBuilder/RailwayNetworkBuilder use verified _nodeIds where aligned (1e-7 deg tolerance) and fall back to 0.15 m spatial snapping (TopologicalNodeIndex) when node IDs are absent or clipped at tile borders. Clipping introduces synthetic boundary vertices with undefined OSM node IDs. Regional 2D uses a transient DisjointSet for visual continuity only and discards all topology. |
| Pedestrian and vehicle access | `available` | `preserved` | `discarded` | `discarded` | Explicit access=*, foot=*, bicycle=*, motor_vehicle=*, hgv=*, wheelchair=*, sidewalk=*, cycleway=*, maxspeed=*, maxheight=*, maxweight=* tags. *Assumptions:* Local 3D infers vehicular vs non-vehicular purely from highway=* class (isNonVehicularRoadClass) for rendering elevation/width only; access restrictions and modal permissions are NOT parsed into topology edges (only left verbatim inside raw osmTags on rendered features). Regional 2D discards all access tags and minor/pedestrian ways. |
| Directionality and turn restrictions | `available` | `preserved` | `transformed` | `discarded` | oneway=* tags, junction=roundabout, turn:lanes=* tags, and type=restriction relations (from/via/to members). *Assumptions:* RoadNetworkBuilder normalizes oneway=* into forward/reverse/bidirectional/unknown and preserves attribute_break nodes where oneway changes. However, type=restriction relations are completely discarded by osmtogeojson, and turn:lanes=* are not parsed. |
| Barriers and gates | `available` | `preserved` | `transformed` | `discarded` | Linear barriers (walls, fences, hedges, retaining_walls, guard_rails), polygonal barriers, and point barrier nodes (gates, bollards, lift_gates, cycle_barriers, stiles, blocks) on way vertices. *Assumptions:* Local 3D preserves only 11 linear barrier values (with default heights 1.6 m / widths 0.5 m when unmapped) and discards ALL point barriers (gates/bollards/stiles) and ALL closed-polygon barriers. |
| Bridges, tunnels and grade separation | `available` | `preserved` | `preserved` | `discarded` | bridge=*, tunnel=*, layer=*, covered=*, cutting=*, location=underground, culvert=*, incline=*, ele=*, level=*, maxheight=*. *Assumptions:* InfrastructurePlacementClassifier.ts provides strong deterministic separation of physical placement vs relative layer, but LocalGeoJsonProvider also applies a heuristic demoting short bridges (<15 m) crossing narrow streams/ditches to at-grade culverts (assumption, not raw OSM fact). |
| Surface characteristics | `available` | `preserved` | `transformed` | `discarded` | surface=*, smoothness=*, tracktype=*, incline=*, width=*, lit=*, tactile_paving=*. *Assumptions:* RoadNetworkBuilder preserves raw surface=* string and uses it as an attribute_break boundary, but Local 3D rendering does not yet map all surface/smoothness/tracktype values to distinct traversal/visual classes and falls back to roadClass width defaults when width=* is absent (requires_inference for untagged roads). |
| Potentially traversable open areas | `requires_inference` | `preserved` | `transformed` | `transformed` | Explicit pedestrian plazas (highway=pedestrian+area=yes), parks, squares, meadows, farmland, forests, heath, pitches, and private/fenced enclosures. *Assumptions:* OSM rarely tags open-area walkability explicitly; traversability must be inferred from landuse/natural/leisure + access=* + enclosing barriers + water/building subtractions. Current Local 3D surface-priority subtraction is purely visual (z-fighting prevention), not semantic walkability. |
| Parking and service access | `available` | `preserved` | `transformed` | `discarded` | amenity=parking polygons/nodes, parking=surface|multi-storey|underground, highway=service (service=parking_aisle|driveway|alley|emergency_access). *Assumptions:* Local 3D renders surface parking lots with procedural stall markings and renders service roads, but does not link parking polygons to access edges or parse service=* subtypes into structured navigation semantics. Regional 2D omits both. |

## 9. Prioritized Findings Register

| ID | Severity | Category | Stage | Prevalence | Summary / Recommended Successor Scope |
| --- | --- | --- | --- | --- | --- |
| **F-01** | `high` | `builder_defect` | RegionalVectorMapBuilder (way_rtree vs relation_rtree) | 1 duplicate-tagged multipolygon outer ways + 0 outer-only-tagged building multipolygons (holes lost) | **Regional 2D duplicates multipolygon building outer ways & obscures courtyard holes.** *Next:* Regional 2D building multipolygon deduplication & outer-tag inheritance fix in RegionalVectorMapBuilder. |
| **F-02** | `high` | `builder_defect` | RegionalVectorMapBuilder way classification loop (lines 791–820) | 0 highway+building ways + 1 barrier+architectural ways | **Regional 2D swallows building footprints also tagged with highway=* (and barrier+* architectural structures).** *Next:* Reorder or decouple multi-tag way classification in RegionalVectorMapBuilder so closed physical buildings are not preempted by highway/barrier checks. |
| **F-03** | `high` | `runtime_defect` | RegionalVectorMapSqliteStore partitioning & RegionalLayerLifecycle viewport range | 1954 baked buildings_detail footprints extend outside their assigned 4,096 m chunk bounds | **Regional 2D 4,096 m chunk assignment uses centroid-only without overlap, causing boundary-straddling buildings to pop in/out.** *Next:* Add small viewport query margin (e.g., 128–256 m) in RegionalLayerLifecycle or store chunk-intersecting bbox padding in RVMAP1. |
| **F-04** | `medium` | `builder_defect` | RegionalVectorMapBuilder geometry simplification (lines 1361–1456) | 252 baked buildings with 364 holes; 1470 small holes + 0 incomplete parts omitted | **Regional 2D simplification & hole handling lack post-DP topology validation and mix major/detail tolerances on courtyard buildings.** *Next:* Node-ID-based ring stitching, net-area tolerance selection, and post-simplification containment/self-intersection guard in RegionalVectorMapBuilder. |
| **F-05** | `low` | `deliberate_policy` | RegionalVectorMapContract layer resolution thresholds | 437830 / 454892 buildings (< 400 m²) appear only at <= 6 m/px | **Regional 2D zoom-dependent visibility (buildings_major <=14 m/px, buildings_detail <=6 m/px) hides residential buildings at mid-zoom.** *Next:* Keep as documented scale policy unless owner requests adjusting buildings_detail maxResolutionMetersPerPx or adding a UI scale hint. |
| **F-06** | `medium` | `pipeline_gap` | osmtogeojson + FeatureCatalogue + RegionalVectorMapBuilder | 537 standalone building:part ways + 42 type=building relations | **building:part=* and type=building relations are unsupported across both Local 3D and Regional 2D.** *Next:* Decide explicit policy for building:part (semantic model vs optional 3D extrusion) and remove candidateKeys blind spot. |
| **F-07** | `medium` | `builder_defect` | FeatureCatalogue.ts line 340 | 2 ways + 0 relations with demolished/razed/proposed/planned building tags | **Local 3D renders non-physical lifecycle buildings (demolished, razed, proposed, planned) as solid 3D buildings.** *Next:* Unify physical building lifecycle predicate between FeatureCatalogue and RegionalVectorMapBuilder. |
| **F-08** | `high` | `pipeline_gap` | OverijsselOsmStore.queryBBox() -> osmtogeojson -> FeatureCatalogue | 1833 entrances, 22344 point barriers/gates, 2012 turn-restriction relations, 23613 access-tagged elements | **Critical semantic & navigation features (entrances, point barriers/gates, turn restrictions, access tags) are discarded by rendering pipelines.** *Next:* Design direct SQLite-to-Semantic World Builder extraction pipeline bypassing osmtogeojson and renderer-only FeatureCatalogue filtering. |
| **F-09** | `medium` | `pipeline_gap` | FeatureCatalogue.ts lines 1800–1829 (candidateKeys fallback) | 654320 / 735126 unsupported elements collapsed as primaryTag="untagged" | **FeatureCatalogue diagnostic blind spot collapses uncatalogued tagged OSM features into "untagged".** *Next:* Replace fixed candidateKeys fallback with dynamic first-non-metadata-tag reporting or rely on GeographicCoverageAudit for inventory. |
| **F-10** | `medium` | `source_data_deficiency` | OsmPbfReader -> OverijsselIndexBuilder -> RegionalVectorMapBuilder | 0 unindexed ways, 1 unindexed relations, 0 ways with missing node refs | **Source/index spatial gaps: ways with missing node refs, unindexed relations, and PBF metadata omission.** *Next:* Report extract-border incomplete elements explicitly in World Builder preparation; consider partial-ref recovery only where topologically valid. |
| **F-11** | `high` | `topology_boundary_limitation` | OfflineHengeloTileBaker (4×4 shards) & RegionalVectorMapBuilder (region preset) | 218 shard interfaces / 99 junctions in twente-full-1024m remain open (TKT-032/TKT-034); existing Twente packs do not cover western/northern Overijssel (Zwolle, Deventer, Kampen, Hardenberg, Steenwijkerland). | **Cross-shard seams (TKT-032), sub-region Twente coverage vs full Overijssel, and clipping boundaries remain open.** *Next:* Complete TKT-032 seam audit across Twente before scaling bakes; keep semantic/navigation data continuous across Overijssel. |
