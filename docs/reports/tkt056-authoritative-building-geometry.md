# TKT-056 — Authoritative Physical Building Geometry Resolution

**Status:** Implemented on `main` (2026-12-19); **canonical Twente verification and owner visual acceptance pending** (`TKT-056` remains `in_progress`).  
**Decision record:** [ADR-0023](../decisions/ADR-0023-authoritative-physical-building-geometry.md)  
**Predecessor:** [TKT-055](tkt055-3dbag-integration.md) (`3dbag-v6` / `3dbag-v6-priority`)

---

## 1. Owner-Validated Empirical Reference (`TKT-055` `3dbag-v6-priority`)

Recorded from the owner's canonical nine-shard (144-tile) Twente run (`overijssel-261114-8ae28196.sqlite`, `3DBAG v20250903`, `prepare-v3`, `plan-v2`):

| Metric | Value |
| --- | ---: |
| Logical buildings | `141,554` |
| Imported buildings | `128,187` (`90.56%` count / `90.67%` OSM footprint area) |
| LoD `2.2` / `1.3` / `1.2` | `122,016` / `6,137` / `34` |
| Fallbacks | `13,367` |
| Whole-group substitutions | `63` |
| Building triangles / total decoded triangles | `5,924,774` / `60,857,297` |
| Building batches | `551` |
| Compressed storage | `221.53 MiB` |
| Missing / extra / cross-shard discrepancies / unpaired seams | `0` / `0` / `0` / `0` |

Dominant remaining rejection categories motivating `TKT-056`:

- `Outside envelope`: `1,359` buildings (`99,895 m²`)
- `Footprint disagreement`: `1,142` buildings (`101,586 m²`)
- `Provider overlap`: `786` buildings (`175,710 m²`)
- `Building groups`: `40` buildings (`102,560 m²`)
- `Road crossings`: `8` buildings (`140,664 m²` — ~`17,583 m²` avg)

---

## 2. Existing Architecture & Dependency Assessment (WP1 Audit)

Inspection of the `TKT-055` production pipeline identified five root causes preventing 3DBAG from serving as the authoritative physical building source:

1. **Procedural assembly ran before 3DBAG selection:** `LocalGeoJsonProvider.ts` always invoked `resolveBuildings()` before calling `onBuildingVolumes` (`BagProvider.apply()`). As a result, complex buildings underwent polygon subtraction, tag mutation, and remainder synthesis before 3DBAG eligibility was evaluated.
2. **Spatial discovery coupled to `±2.0 m` envelope:** `BagProvider.apply()` seeded study buildings and expanded BFS components solely from OSM footprints (`4.5 m` gap) and enforced a hard `±2.0 m` bounding-box envelope in `selectShell()`, rejecting valid extensions and wings that crossed slightly beyond `2.0 m`.
3. **Group/part rejections blocked landmarks:** `BagProvider.apply()` rejected entire building groups whenever any member part had `min_height > 0` (such as church bell towers and spires), mapped-height disagreement, or a distinct `ref:bag` on a child wing.
4. **`screen.py` (`plan-v2`) screening defects:**
   - **Destructive `provider-overlap` erasure:** Any raw 3DBAG-vs-3DBAG intersection `> 0.05 m²` immediately overwrote *both* rows to `status='provider-overlap'` before selection knew whether either row was linked, emitted, or merely a tiny shared-wall cadastral sliver.
   - **Missing multipolygon originals:** `screen.py` only queried `ways` when building `originals[i]`, leaving `originals[i] = None` for `type=multipolygon` / `type=building` relations. Large complexes were therefore falsely vetoed as `crossing-road` even when the road already crossed the mapped OSM footprint.
   - **Overbroad open-air crossing check:** Ways tagged `covered=yes|arcade|colonnade|partial`, `indoor=yes`, or `highway=corridor|elevator|proposed|construction` were treated as open-air at-grade crossings.
5. **`scripts/compare-3dbag-policies.ts` reporting bugs (WP7):**
   - `geometryCost()` emits keys `'triangles.buildings'`, `'decoded'`, `'buildingBatches'`, `'vertices.buildings'`, and `'decodedVertices'`. The previous comparison script read non-existent `totals.building` (`0`) and `totals.totalTriangles` (`0`), and mapped `totals.buildingDraws` into `buildingBatches`.

---

## 3. Design & Implementation Summary (WP2–WP7)

| Work package | Files | Key changes |
| --- | --- | --- |
| **WP1** Landmark diagnostic | `scripts/3dbag/diagnose_landmarks.py`, `scripts/3dbag/test_diagnose_landmarks.py` | Pure-stdlib read-only diagnostic separating `imported`, `rejected_by_policy`, and `no_reconstruction_available` across 7 categories (`places_of_worship`, `historic_heritage`, `stations_transit`, `civic_institutional`, `towers_monuments`, `large_commercial_industrial`, `large_or_tall_other`). Joins OSM `ways` + `relations` (including `type=building` part counts), screened SQLite metadata, and candidate sidecars, with pure-stdlib UTM 32N -> WGS84 inverse and `--compare` recovery/regression diff. |
| **WP2** Authoritative pre-procedural resolution | `src/world/BuildingShell.ts`, `src/types/MapFeature.ts`, `src/world/BuildingVolumes.ts`, `src/world/LocalGeoJsonProvider.ts`, `src/server/tiles/OfflineHengeloTileBaker.ts`, `scripts/bake-regional-pilot.ts` | Added `BoundsXZ`, `ResolvedBuildingPhysics`, `computeFootprintBoundsXZ()`, and `createResolvedBuildingPhysics()`. Added non-destructive `analyzeBuildingRelationships(all)`. Added `resolveBuildingPhysics` callback invoked *before* `resolveBuildings()`. Added opt-in `--3dbag-authoritative` CLI flag (`3dbag-v7-auth-<sha>-<context>`, mutually exclusive with `--3dbag-priority`). Preserves OSM-only default, `3dbag-v6`, and `3dbag-v6-priority`. |
| **WP3** Group, tower, part, passage, canopy rules | `src/server/tiles/BagProvider.ts` | In `authoritative` mode: removes IoU/centroid/Hausdorff/hole conformity rejections (keeping only anti-wrong-ID guards: `intersection > 0.05`, `overlapRatioMin >= 0.20`, `areaRatio >= 0.15`); separates child parts with their own valid distinct `ref:bag` (`isIndependentPart: true`); absorbs ground parts and enclosed elevated towers/spires (`min_height > 0` within outline) while preserving `replacedPartIds` and `replacedPartOsmNodeIds`; preserves `tunnel=building_passage` access (`group:passage-preservation`); preserves disjoint/external open canopies as procedural siblings; guards multi-tier groups against flat LoD `1.2` flattening (`group:lod-too-coarse`). Runs procedural assembly only on non-3DBAG buildings (and on demand if pruned). |
| **WP4** Physical-extent discovery | `src/server/tiles/BagProvider.ts`, `src/world/tiling/TiledStudyPipeline.ts` | Seeds and expands BFS components using `union(osmBox, bagBox)` via fast PK SQLite extent lookup (with payload outline fallback), clamped to query context and `screen.py`'s `±128 m` window. Replaces hard `±2 m` envelope cap with `min(max(context - 32, 8), 64)` m. Updates tile slicing and scene bounds to use `physicalGeometry.boundsXZ`. |
| **WP5** `plan-v3` screening & emitted overlap resolution | `scripts/3dbag/screen.py`, `scripts/3dbag/test_screen.py`, `src/server/tiles/BagProvider.ts` | Upgrades `screen.py` to `plan-v3` (reusing `prepared-v3.sqlite`): non-destructive `row.providerOverlaps`, `row.screenCrossings`, multipolygon/building `relations` assembly with courtyard holes, and `covered`/`indoor`/`corridor` exclusions. In `resolveAuthoritative()`, overlap resolution runs strictly among actually emitted representations with synchronous fixed-point pruning and strict shared-wall cadastral sliver waiver (`<=0.5 m²`, `<=1%`, `<=0.08 m` thick, `<=0.12 m` deep). Legacy `conservative`/`priority` still honour `providerOverlaps` conservatively if run on `plan-v3`. |
| **WP6** `ResolvedBuildingPhysics` & entrance attachment | `src/world/PhysicalObjectContextResolver.ts`, `src/world/GeometryBuilder.ts`, `src/world/tiling/TiledStudyPipeline.ts`, `src/server/tiles/OfflineHengeloTileBaker.ts` | Populates `physicalGeometry` on every emitted building. Adds `projectPointOntoBuildingWall()` covering outer walls and courtyard hole walls (flipping courtyard normals *into* the courtyard). Indexes `replacedPartOsmNodeIds` for absorbed parts. Snaps 3DBAG-hosted entrances within `4.0 m`, flags `>4.0 m` honestly as `unresolved_distance` (no teleportation), flags dual-wall ties within `0.12 m` as `ambiguous_host`, leaves OSM-only entrances unchanged, and uses shifted physical position for tile ownership/collar inclusion. Writes `*.sqlite.physical-objects.json` diagnostics sidecar. |
| **WP7** Corrected & extended comparison tooling | `scripts/compare-3dbag-policies.ts`, `scripts/compare-3dbag.ts` | Fixes `buildingTriangles` (`triangles.buildings`), `totalDecodedTriangles` (`decoded`), `buildingBatches` vs `buildingDraws`, `buildingVertices`, `totalDecodedVertices`, and `nonBuildingNonFoliageChangedTiles`. Adds `retained`, resolved `physicalAreaM2`/`pctPhysicalArea`, `groupReplacedCount`/`groupReplacedPartsTotal`, `independentParts`, and aggregated `entranceAttachment`. Exports `buildGeometryDeltaSummary` / `summarizeAudits` for regression testing. |

### Known limitations

- Buildings lacking a single unambiguous valid `ref:bag` or absent/invalid in `3DBAG v20250903` remain procedural OSM.
- Entrances whose resolved physical 3DBAG wall is `>4.0 m` from the OSM node remain at the OSM anchor and are reported as `unresolved_distance`.
- `resolveAuthoritative()` requires a `plan-v3` screened index (`screen.py` run on `prepared-v3.sqlite`); `plan-v2` is rejected cleanly with an explicit error.
- `--3dbag-regularize` remains disabled and unchanged.

---

## 4. Verification Status (2026-12-19, Linux x64 Sandbox)

### Passed in sandbox (synthetic & fixture data)

- `node --import tsx --test src/world/AuthoritativeBuildingGeometry.test.ts`: **12/12 passed** (all 13 Section 12 categories: substantial footprint & asymmetric centroid acceptance vs disjoint wrong-ID rejection; `+8 m` beyond former `±2 m` envelope; `+6 m` cross-shard/tile discovery & clipping with zero unpaired seam vertices; complex church with elevated `min_height=15` bell tower resolved *without* procedural assembly and preserving picking provenance; independent-`ref:bag` child part; courtyard multipolygon hole preservation & inward-normal courtyard entrance snapping; `building_passage` fallback vs disjoint canopy sibling preservation; WP5 raw unlinked overlap, shared-wall sliver waiver, genuine bag-vs-bag and bag-vs-osm fallbacks; infrastructure `crossing-road`/`crossing-railway` rejection; absorbed-part-node entrance snapping, `>4.0 m` `unresolved_distance`, and unchanged OSM-only entrances; determinism, OSM-only invariance, `plan-v3` requirement, and CLI arg checks; WP7 `compare-3dbag-policies.ts` reporting math).
- `node --import tsx --test src/world/AuthoritativeBuildingGeometry.test.ts src/world/BagProvider.test.ts src/world/LocalPhysicalObjects.test.ts`: **42/42 passed**.
- `node --import tsx --test src/world/BuildingVolumes.test.ts src/world/MissingBuildingRemediation.test.ts src/world/BuildingBatching.test.ts src/world/BuildingReview.test.ts`: **28/28 passed**.
- `python3 -m py_compile scripts/3dbag/screen.py scripts/3dbag/test_screen.py scripts/3dbag/diagnose_landmarks.py scripts/3dbag/test_diagnose_landmarks.py` and `PYTHONPATH=scripts/3dbag python3 -m unittest scripts/3dbag/test_diagnose_landmarks.py scripts/3dbag/test_diagnose.py`: **5/5 passed**.

### Unverified locally (requires owner Windows environment)

- Python geospatial tests `test_screen.py` and `test_prepare.py` (sandbox Python lacks `shapely`/`pyproj`/`numpy`).
- Canonical nine-shard Twente `plan-v3` screening (`screened-v3.sqlite`), `--3dbag-authoritative` bake (`3dbag-v7-auth`), real-data `diagnose_landmarks.py` & `diagnose_rejections.py`, real-data `compare-3dbag-policies.ts` & `compare-3dbag.ts`, and interactive visual/hardware QA.

---

## 5. Windows PowerShell Owner Verification Commands (Deliverable 9)

Adjust paths if your local `data/3dbag` or `data/osm` directories use different names.

### Step 1 — Run Python unit tests (uses existing Python 3.12 venv)

```powershell
$py = ".\.venv-3dbag\Scripts\python.exe"
$env:PYTHONPATH = "scripts\3dbag"
& $py -m unittest scripts/3dbag/test_screen.py scripts/3dbag/test_prepare.py scripts/3dbag/test_diagnose.py scripts/3dbag/test_diagnose_landmarks.py
```

### Step 2 — Screen existing `prepared-v3.sqlite` with `plan-v3` (no re-download or re-prepare)

```powershell
& $py scripts/3dbag/screen.py `
  data/3dbag/prepared-v3.sqlite `
  data/osm/overijssel-261114-8ae28196.sqlite `
  data/3dbag/screened-v3-plan-v3.sqlite
```

### Step 3 — Run read-only landmark baseline diagnostic on existing `3dbag-v6-priority`

```powershell
& $py scripts/3dbag/diagnose_landmarks.py `
  data/3dbag/screened-v3-plan-v3.sqlite `
  data/osm/overijssel-261114-8ae28196.sqlite `
  data/osm/tkt055-3dbag-v6-priority `
  --out data/reports/tkt056-landmarks-v6-priority.json
```

### Step 4 — Bake canonical 9-shard Twente study area with `--3dbag-authoritative`

```powershell
node --import tsx scripts/bake-regional-pilot.ts `
  --preset=twente-study-9 `
  --3dbag=data/3dbag/screened-v3-plan-v3.sqlite `
  --3dbag-authoritative `
  --out-dir=data/osm/tkt056-3dbag-v7-auth
```

*(If your 9-shard study preset name differs, pass the same `--preset` / `--center-lon` / `--center-lat` / `--cols` / `--rows` flags used for `tkt055-3dbag-v6-priority`.)*

### Step 5 — Run matched comparisons and landmark/rejection diffs

```powershell
# Policy comparison: conservative v6 vs authoritative v7-auth
node --import tsx scripts/compare-3dbag-policies.ts `
  data/osm/tkt055-3dbag-v6 `
  data/osm/tkt056-3dbag-v7-auth `
  data/reports/tkt056-compare-v6-vs-v7-auth.json

# Policy comparison: priority v6-priority vs authoritative v7-auth
node --import tsx scripts/compare-3dbag-policies.ts `
  data/osm/tkt055-3dbag-v6-priority `
  data/osm/tkt056-3dbag-v7-auth `
  data/reports/tkt056-compare-v6-priority-vs-v7-auth.json

# Full OSM-only baseline vs authoritative v7-auth
node --import tsx scripts/compare-3dbag.ts `
  data/osm/tkt053-candidate-v2 `
  data/osm/tkt056-3dbag-v7-auth `
  data/reports/tkt056-compare-osm-vs-v7-auth.json

# Remaining rejections diagnostic
& $py scripts/3dbag/diagnose_rejections.py `
  data/3dbag/screened-v3-plan-v3.sqlite `
  data/osm/tkt056-3dbag-v7-auth `
  --out data/reports/tkt056-rejections-v7-auth.json

# Landmark recovery & regression diff: v6-priority -> v7-auth
& $py scripts/3dbag/diagnose_landmarks.py `
  data/3dbag/screened-v3-plan-v3.sqlite `
  data/osm/overijssel-261114-8ae28196.sqlite `
  data/osm/tkt055-3dbag-v6-priority `
  --compare data/osm/tkt056-3dbag-v7-auth `
  --out data/reports/tkt056-landmarks-compare.json
```

### Step 6 — Start interactive visual QA server

```powershell
$env:OVERIJSSEL_REGIONAL_MOSAIC_PATH = "data/osm/tkt056-3dbag-v7-auth/mosaic.json"
npm run dev
```

Focus visual QA on:
1. Top recovered landmarks (`topRecovered` in `tkt056-landmarks-compare.json` — especially churches, historic buildings, towers, and multipolygon complexes).
2. Large complexes previously rejected for `crossing-road` or `provider-overlap`.
3. Enschede Centraal and other stations (canopies, passages, picking provenance).
4. Courtyard buildings and entrances on shifted 3DBAG walls (plus any `unresolved_distance` diagnostics).
5. Buildings extending beyond `±2 m` across tile and shard boundaries.
6. Any regressed entries (`regressed.entries` in `tkt056-compare-v6-priority-vs-v7-auth.json`).
