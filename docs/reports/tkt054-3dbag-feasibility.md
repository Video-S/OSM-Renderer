# TKT-054 | Optional 3DBAG building shells

**17 December 2026 · Research decision gate · Defer production integration.** Selective offline substitution is technically viable. A unique identifier alone overstates the useful coverage. Of 1,098 logical buildings, 1,044 matched exactly, 895 passed the experimental policy and 681 of those had reported sloping roof area. That last group represents 55.26% of OSM footprint area. It is an opportunity for visible improvement, not a visual score. Building payloads grew 63% compressed. The two complex groups, including Enschede Centraal, still require separate consideration. Owner visual and hardware evaluation and distribution review remain open.

Branch `research/tkt054-3dbag-feasibility` started at main `8a6d4fd1157b05742e67f7453ffbae941658a6d7`. The [research code](../../research/tkt054/) stages a temporary copy of src. Production, accepted bakes, [ADR-0021](../decisions/ADR-0021-local-building-volumes.md) and [TKT-051](tkt051-local-3d-building-correctness-and-coverage.md) remain unchanged. No production authorization or full-region bake is implied.

## Inputs and measurement boundaries

The supplied Geofabrik PBF is 114,506,422 bytes, SHA-256 `8ae281964831675c89f45db6aaa3566168a224767d3313c7068ad255c5f221c0`, OSM base 2026-11-14 21:20:41 UTC. The project index builder verified it and built a 951,541,760-byte SQLite index in 37.7 s. Both published modes use this index. A December extract used while checking the harness is excluded. The [documented dated download](../architecture/offline-overijssel-osm-dataset.md) returned 404. Preserve the canonical input.

[3DBAG](https://docs.3dbag.nl/en/) reconstructs BAG footprints with selected AHN laser point clouds. The latest [release notes](https://docs.3dbag.nl/en/overview/release_notes/) I could verify list 2025.09.03, published 9 September 2025, using roofer 1.0.0-beta-5. The live [API](https://docs.3dbag.nl/en/delivery/webservices/) returned CityJSON 2.0 features on 17 December 2026 without an immutable release identifier. Do not equate release date, BAG registration and survey year. Retain the raw responses for byte reproduction. [Coverage JSON](../../research/tkt054/results/coverage.json) records URLs, page hashes, sizes and results. The [viewer](https://3dbag.nl/en/viewer) and 3D Tiles suit visual inspection. CityJSON retains keyed parents, child solids, transform and semantics together. GeoPackage, FlatGeobuf, OBJ and IFC are alternatives. Prefer versioned CityJSON downloads for larger studies.

Each [site](../../research/tkt054/acquire.py) uses a 310 m RD square around a rounded centre. The renderer queries a 380 m radius for context. Select complete logical footprints by centroid and sum net area including holes, without cutting the source to the window. OSM denominators use accepted LocalGeoJsonProvider components before parent suppression, grouped by source ID after OverijsselOsmStore relation-role transfer, multipolygon assembly and duplicate outer suppression. Count grouped parts under their parent, retain independent unresolved parts. Three relation identities, two grouped parents and zero independent orphan/ambiguous parts occurred in the selection. Rejected or missing upstream OSM geometry cannot enter this denominator. No inference about province-wide coverage is justified. Sites were deliberately selected, including small rural controls and explicitly tagged farms.

| Site | Logical | Unique match | Valid 2.2 | Imported | Area imported |
|---|---:|---:|---:|---:|---:|
| Enschede station |29|22|20|17|50.73%|
| Enschede centre |231|221|209|191|76.65%|
| Hengelo residential |72|66|64|60|71.02%|
| Hengelo industry |46|45|43|39|86.28%|
| Ootmarsum historic |252|247|241|213|79.81%|
| Rural |2|2|2|2|100%|
| Fields |5|5|5|5|100%|
| Lonneker village |286|268|264|221|73.35%|
| Farm |9|8|8|8|99.74%|
| Heritage |138|138|126|118|61.01%|
| Factory |28|22|21|21|27.08%|
| **Total** |**1,098**|**1,044**|**1,003**|**895**|**69.29%**|

### Identity and reconstruction

1,085 logical records carried a 16-digit ref:bag. Preserve leading zeros and strip only the NL.IMBAG.Pand. prefix on the provider side. Thirteen lacked the tag. No malformed-only, multi-key, shared-key or duplicate provider match affected the selected cohort. Four shared keys occurred in the wider station query. Reject collisions even when one claimant lies outside the sample. No spatial assignment was performed.

All 41 unmatched valid IDs also [returned HTTP 404](../../research/tkt054/results/lookup.json) individually, with the station as a successful control. Their OSM start years include 23 in 2023–25 and 14 records have source dates in 2026. Timing is plausible but cannot explain every absence. Eleven of 1,055 provider centroids had no OSM key claim in the surrounding query. These are identifier-exclusive records. Untagged buildings, displaced centroids and different subdivisions preclude a physical absence claim. Followed next links across 29 pages and counted 1,148 returned feature records before centroid selection. API numberMatched often exceeded returned parent count, e.g. 68 versus 34 at station. Completeness of the reverse census remains uncertain.

| Representation | Available on exact matches | Passing source validation | Count coverage | Area coverage |
|---|---:|---:|---:|---:|
| 1.2 simple extrusion |1,044|1,044|95.08%|95.10%|
| 1.3 stepped volumes |1,044|1,041|94.81%|94.19%|
| 2.2 reconstructed roofs |1,044|1,003|91.35%|76.87%|
| 2.2 admitted by importer | |895|81.51%|69.29%|

Source validation requires child geometry and an empty corresponding val3dity error list. Only 2.2 was triangulated. The [quality indicator](https://docs.3dbag.nl/en/schema/attributes/) also considers BAG overlap and point-cloud selection. 998 provider centroids passed and 57 failed. Survey years were 2018 (9), 2019 (30), 2021 (680) and 2022 (336). Exact pairs had median footprint intersection over union 0.99744, median centroid offset 0.009 m (p95 0.522 m), signed BAG minus OSM area median +0.001 m² (range −79.80 to +117.86 m²) and median 2.2 RMSE 0.329 m (p95 1.148 m). Agreement between two BAG-derived outlines is not independent geodetic accuracy.

The 203 fallbacks comprise 13 missing tags, 41 absent keys, two complex hosts, 40 further source-invalid solids, 37 rejected by the roof/ground normal test, 14 further quality failures and 56 footprint disagreements. First failure wins. One source-invalid case already fell under complex hosts. Thresholds of IoU ≥0.90 and centroid distance ≤1 m are conservative research choices. A near-vertical or inverted triangle can fail the normal test even with clean source validation. No repair or silent flipping of entire surfaces was attempted.

**Enschede Centraal** way/371743831 matches 0153100000261851 at IoU 0.99967 and 0.002 m centroid offset. The canonical group contains ways 371743832 and 1556412220. Existing suppression leaves 1,744.68 of 2,190.03 m² uncovered. Centre relation/3635463 similarly leaves 3,194.32 of 3,272.25 m² uncovered. Both modes retain the existing grouped output. Adding a parent solid over these members could duplicate geometry or obstruct elevated space. This study neither fixes the defects nor demonstrates an imported station.

## Geometry boundary and limitations

The candidate replaces the complete shell inside GeometryBuilder immediately before MeshBoxClipper. A staged source substitution avoids a production extension point and fails if its expected text changes. A single validated OSM component owns all imported child solids. Keep complex groups, elevated or open structures, overlapping independent parts and unmatched or rejected records procedural. Within this experiment the provider never appends a second building. Independent overlapping OSM outlines and pre-existing group defects remain possible.

Decode each page's scale and translation, then transform RD New horizontal coordinates (EPSG:7415 compound, horizontal 28992) with pyproj to 25832. Local axes are east minus origin, up, origin north minus north. Subtract the building's b3_h_maaiveld from all NAP heights. This flattens the local datum, preserves relative slopes and makes no terrain claim. Project each face onto its dominant plane, triangulate with Earcut including inner rings, preserve source winding and check projected area. Ground and roof share cap slot 0, walls use slot 1. Compute flat normals and zero UVs for current untextured finishes. Reuse archetypes, colours, face ranges, OSM identities, picking and the tactical material registry. Derived height and roof diagnostics identify imports. No dynamic LOD or tile format migration.

As in ADR-0021, clip triangles after construction. A future adapter should decide once per complete group offline, pin provider version and transformation metadata in a bake manifest, query both source and imported envelopes with a collar across shards and keep decisions stable across neighbouring bakes. A missing provider should bypass import completely. Test independent shard seams before adoption. The harness covers tile boundaries within aligned grids, without SQLite pack streaming, shard handoff, terrain, roads or entrance tests. Check shifted walls against pavement, adjacent buildings, doors and access routes. For future navigation and collision derive simplified solids from the same accepted shell while preserving explicit openings and elevation. A roof or closed reconstruction alone cannot establish walkability.

## Matched building-only experiment

Node 24.24.0, Linux 6.18.64, AMD EPYC 9V45 virtual CPU, Python 3.12.16 and repository lockfile. Both modes use identical selected IDs, 1× height, 2×2 aligned 1,024 m tiles per site, tactical style, BVH enabled, OSMTILE1 binary with empty ground omitted. 44 tile files per mode, 22 nonempty. Metrics sum independent site views. Draw calls are material groups confirmed by [WebGL render counters](../../research/tkt054/results/webgl.txt) in Chromium SwiftShader. Each toggle keeps the same camera. No GPU or frame-time conclusions.

| Metric | [OSM](../../research/tkt054/results/baseline.json) | [Candidate](../../research/tkt054/results/candidate.json) |
|---|---:|---:|
| Decoded vertices |132,804|239,460|
| Decoded triangles |44,268|79,820 (+80.31%)|
| Triangles per logical building min / median / p95 / max |12 / 28 / 92 / 856|12 / 52 / 196 / 1,482|
| Static batches / draws / unique slots |56 / 112 / 13|56 / 112 / 13|
| Binary bytes |5,075,524|8,891,348 (+75.18%)|
| Per-tile gzip bytes summed |1,209,007|1,969,426 (+62.90%)|
| Attribute and index bytes |4,249,728|7,662,720|
| Node peak RSS KiB |328,188|342,984|
| Read prepared shell JSON ms |—|24.0|
| Build and encode ms |464.5|514.8|
| Cached file read and copy ms |9.1|15.9|
| Decode ms |20.3|31.7|
| Reconstruct ms |9.1|9.3|

Raw API bodies 8,419,508 bytes, prepared shell JSON 5,472,241 bytes. Cached Python import, transformation and triangulation took 2.49 s within a 3.11 s evaluation including matching and output. Network, indexing and shared OSM selection excluded from paired times. Single observations in separate processes include startup effects in RSS, with additional validation outside timed stages. Gzip is a storage comparison. Attribute bytes exclude BVH, textures and driver allocations. No hardware VRAM or reliable CPU/GPU frame costs were measured. These ratios apply only to buildings.

All 895 imports preserved decoded surface area within max(0.01 m², 0.001%), including 44 crossing tile boundaries. Face ranges cover every decoded building triangle and reference known identities. Reconstruction checks the first pick in each batch. Independent reruns reproduced both tile-stream hashes. Four Python tests cover projection regression, matching and ambiguity, holes, finite input, deterministic winding and surface semantics. The projection control is a regression point, not a surveyed accuracy certificate. Existing tests passed 25 with one optional 8×8 integration skip at the default index path. Lint and build passed.

## Distribution review

[© 3DBAG by tudelft3d and 3DGI](https://docs.3dbag.nl/en/copyright/) · [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). Commercial reuse, copying, modification and redistribution including baked forms are permitted with credit, source/copyright and licence links, retained notices and change disclosure. Record reprojecting, ground rebasing, triangulation, material mapping and clipping. Do not imply endorsement or impose additional restrictions on licensed material. Review DRM and packaging before distribution.

[© OpenStreetMap contributors](https://www.openstreetmap.org/copyright) via Geofabrik · [ODbL 1.0](https://opendatacommons.org/licenses/odbl/1-0/). Follow [OSMF game attribution guidance](https://osmfoundation.org/wiki/Licence/Attribution_Guidelines) in the viewer or credits with accessible details. A rendered view can be a Produced Work. A reusable keyed mesh pack or derived association table may constitute a Derivative Database. Separate source files alone do not settle this. Public use of a derivative database or its produced work can trigger share-alike and machine-readable database or alterations offers under §§4.4–4.6. Before shipping, determine whether the particular joined extract is collective or derivative, whether both licences can be honoured in that package, what offer to host and how to keep licensed data outside restrictive game terms. No distribution clearance claimed.

## Owner reproduction

Use a fresh checkout of this branch, Node 24, Python 3.12, curl and an empty external research directory. Example PowerShell from repository root with the supplied PBF in Downloads. The SQLite file stays outside the web root. An existing verified index can replace the index creation step.

```powershell
npm ci
$lab = Join-Path $env:TEMP "tkt054-local"
New-Item -ItemType Directory -Force $lab
python -m venv "$lab/venv"
$py = "$lab/venv/Scripts/python.exe"
& $py -m pip install -r research/tkt054/requirements.txt
node --import tsx research/tkt054/index.mjs "$HOME/Downloads/overijssel-261114.osm.pbf" "$lab/canonical.sqlite"
& $py research/tkt054/run.py "$lab/sample" "$lab/canonical.sqlite"
& $py research/tkt054/verify.py "$lab/sample"
& $py research/tkt054/test_study.py "$lab/sample"
& $py -m http.server 8054 --bind 127.0.0.1 --directory "$lab/sample"
```

Open [baseline](http://127.0.0.1:8054/?site=centre&mode=baseline) or [candidate](http://127.0.0.1:8054/?site=centre&mode=candidate). Space switches in place. Select station, historic, village and factory. Click roofs and walls to compare OSM picks. Inspect ridges, party walls, courtyards, missing groups and ground contact. Record equal-view frame timing and memory on target hardware after warm-up. Both versions coexist in this viewer, so isolate them for residency profiling. Keep raw caches private. Fresh API responses can change and cause the optional hash test to fail. Compare page hashes before attributing drift to code. Run test_study.py without arguments for fixture tests alone.

```sh
node --import tsx --test src/world/BuildingVolumes.test.ts src/world/BuildingBatching.test.ts src/world/BuildingReview.test.ts src/world/TilingM1bBakeAndVerify.test.ts
npm run lint
npm run build
```

**Recommendation.** Keep the exact-key route as the candidate for owner review. The highest-value unresolved issues are large invalid solids and multi-part ownership. General spatial matching would not address these. Reconsider selective production use only after visual and hardware review, independent shard tests and licence review. No merge or asset replacement.
