# TKT-056 — Authoritative Physical Building Geometry Resolution

**Status:** Implemented (`3dbag-v8-auth` / `plan-v4`, updated `2026-12-20`); **canonical Twente verification and owner visual acceptance pending** (`TKT-056` remains `in_progress`).  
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

## 2. Existing Architecture & Implementation Correction (`3dbag-v7-auth` -> `3dbag-v8-auth`)

Inspection of `TKT-055` and the initial `3dbag-v7-auth` (`273661d`) revision identified remaining architectural gaps where OSM geometry or tag placement still overrode valid 3DBAG models:

1. **Identity lost during conversion or misclassified as ambiguous:** `OverijsselOsmStore.ts` stripped duplicate building tags on multipolygon outer ways before `ref:bag` evidence across `type=building` relations, outline members, multipolygons, and outer ways was preserved; `prepare.py` also marked a `ref:bag` ambiguous when repeated on a relation and its own outer way.
2. **Procedural OSM validation ran before 3DBAG resolution:** `LocalGeoJsonProvider.ts` dropped buildings with contradictory OSM `height`/`min_height` intervals or self-intersecting OSM rings before `BagProvider` could resolve a valid 3DBAG shell.
3. **Remaining OSM-geometry vetoes and procedural displacement:** `BagProvider.ts` still rejected resolved 3DBAG shells for OSM overlap/scale disagreement (`implausible-overlap`, `implausible-scale`), bounding-box envelope (`outside-envelope`), disconnected OSM outlines (`multi-component`, `multi-outline-relation`), mapped OSM height divergence (`mapped-height-mismatch`), or coarse LoD (`lod-too-coarse`), and reverted a valid 3DBAG model when an unmatched procedural OSM neighbour overlapped it.
4. **`screen.py` `plan-v3` inherited `prepare-v3`'s `ambiguous` table** without logical-owner collapsing and did not index `ref:bag` placed solely on multipolygon outer ways or `type=building` relations.

---

## 3. Design & Implementation Summary (`3dbag-v8-auth` / `plan-v4`)

| Area | Files | Key changes |
| --- | --- | --- |
| **1. Identity before procedural validation** | `src/types/MapFeature.ts`, `src/server/osm/OverijsselOsmStore.ts`, `src/world/LocalGeoJsonProvider.ts`, `src/world/GeometryBuilder.ts` | Added `BagRefClaim` (`sourceId`, `role`, `ref`) and `BuildingFeature.bagRefClaims` / `proceduralInvalidReason`. `convertBuildingMembers()` collects normalized `ref:bag` claims across ways, `type=building` relations, outline members, multipolygons, and outer ways before outer-tag suppression. `LocalGeoJsonProvider.ts` strips `_bagRefClaims` in `cleanLegacyOsmTags()` (OSM-only invariance) and defers procedural ring/interval rejection for `ref:bag`-bearing features until procedural fallback actually runs. `GeometryBuilder.ts` bypasses procedural ring/interval checks when `importedShell` is present and merges `constituentSourceIds` + `bagRefClaims` source IDs into `InspectableFeatureInfo.sourceFeatureIds`. |
| **2. Unconditional best-source selection (`3dbag-v8-auth`)** | `src/server/tiles/BagProvider.ts`, `scripts/bake-regional-pilot.ts`, `scripts/compare-3dbag-policies.ts` | Versioned provider identity to `3dbag-v8-auth-<sha>-<context>` requiring `plan-v4` screening. `selectShell()` selects `LoD 2.2 -> 1.3 -> 1.2` with genuine mesh/source integrity checks only; OSM footprint similarity, centroid offset, bounding box, height disagreement, disconnected outlines, and part arrangement can no longer veto a resolved model (OSM metrics remain in audit output for diagnostics). Union-Find collapses repeated claims per logical owner while keeping distinct independent-`ref:bag` parts separate and surfacing conflicts (`conflictingClaimIds`) as `ambiguous`. |
| **3. Reserve 3DBAG first & trim intruding procedural fallbacks** | `src/server/tiles/BagProvider.ts` | Emits each matched 3DBAG model once with tile fragments over its actual physical extent (`union(osmBox, bagBox)` BFS). Suppresses duplicate procedural hosts, absorbed parts (including enclosed elevated towers/spires), and remainders while keeping separate buildings, open passages (`tunnel=building_passage`), and vertically disjoint canopies (`roof`, `carport`, `canopy`, `grandstand`, `shelter`). Trims horizontally & vertically overlapping procedural OSM fallbacks against reserved 3DBAG solids (`pc.difference` + sub-0.1 mm hairline-spike cleanup in `cleanTrimmedRing`) and records `trimmedAreaM2` / `trimmedByIds` on the fallback audit. Surfaces genuine 3DBAG-vs-3DBAG overlaps explicitly as `reason: 'conflict'` with both source IDs (`conflict.otherId` / `otherRef`). |
| **4. Logical-owner `plan-v4` screening** | `scripts/3dbag/logical_refs.py`, `scripts/3dbag/test_logical_refs.py`, `scripts/3dbag/prepare.py`, `scripts/3dbag/screen.py`, `scripts/3dbag/test_screen.py` | Extracted pure-stdlib `logical_refs.py` (`compute_logical_ambiguous_bag_refs`) using Union-Find across `type=building` relations, outlines, multipolygons, and outer ways. `screen.py` (`plan-v4`) reuses existing `prepared-v3.sqlite`, recomputes & replaces the `ambiguous` table directly from `overijssel.sqlite`, expands nested multipolygon relations, indexes relation/outer-way/part `ref:bag`s, and retains `plan-v3` non-destructive `providerOverlaps` & open-air infrastructure checks. |
| **5. `ResolvedBuildingPhysics`, entrances & diagnostics** | `src/world/BuildingShell.ts`, `src/world/PhysicalObjectContextResolver.ts`, `src/world/tiling/TiledStudyPipeline.ts`, `scripts/3dbag/diagnose_landmarks.py`, `scripts/compare-3dbag-policies.ts`, `scripts/compare-3dbag.ts` | Preserves `ResolvedBuildingPhysics` outer & courtyard-hole entrance snapping (`4.0 m` guard, `unresolved_distance` / `ambiguous_host`, shifted tile ownership, `*.sqlite.physical-objects.json` sidecar), read-only `diagnose_landmarks.py`, and corrected geometry-cost comparison reporting. Preserves OSM-only default, `3dbag-v6`, `3dbag-v6-priority`, disabled `--3dbag-regularize`, and `OSMTILE1` v1 format. |

### Known limitations

- Buildings lacking a single unambiguous valid `ref:bag` or absent/invalid in `3DBAG v20250903` remain procedural OSM.
- Entrances whose resolved physical 3DBAG wall is `>4.0 m` from the OSM node remain at the OSM anchor and are reported as `unresolved_distance`.
- `resolveAuthoritative()` requires a `plan-v4` screened index (`screen.py` run on `prepared-v3.sqlite`); `plan-v2` and `plan-v3` are rejected cleanly with an explicit error.
- `--3dbag-regularize` remains disabled and unchanged.

---

## 4. Verification Status (2026-12-20, Linux x64 Sandbox)

### Passed in sandbox (synthetic & fixture data)

- `node --import tsx --test src/world/Authoritative3dbagResolution.test.ts src/world/AuthoritativeBuildingGeometry.test.ts src/world/BagProvider.test.ts`: **39/39 passed** — including all 7 end-to-end TDD cases in `Authoritative3dbagResolution.test.ts` (Case 1 relation vs outline `ref:bag` equivalence + picking provenance; Case 2 multipolygon relation vs outer-way `ref:bag` equivalence; Case 3 disconnected OSM polygons + single BAG model; Case 4 contradictory OSM `height`/`min_height` and bowtie ring surviving under 3DBAG while failing on procedural controls; Case 5 procedural neighbour trimming across reversed feature order and independent West/East shard boundary; Case 6 stepped 3D church `18 m` hall + `48 m` tower decoded roof/wall/picking verification + reversed OSM-taller-than-3DBAG height control; Case 7 conflicting claims, duplicate owners, explicit dual-ID 3DBAG-vs-3DBAG conflicts, quality/missing fallbacks, `3dbag-v8-auth`/`plan-v4` contract, and OSM-only invariance).
- 12-suite building/store/tiling/seam regression run (`Authoritative3dbagResolution`, `AuthoritativeBuildingGeometry`, `BagProvider`, `BuildingVolumes`, `BuildingBatching`, `BuildingReview`, `MissingBuildingRemediation`, `LocalPhysicalObjects`, `GeometryBuilder`, `OverijsselOfflineStore`, `TilingM1bBakeAndVerify`, `TilingRegionalSeams`): **116 passed, 0 failed, 2 skipped** (canonical offline Hengelo SQLite tests skipped when canonical DB is absent).
- `python3 -m unittest discover -s scripts/3dbag -p "test_logical_refs.py" -v` (**2/2 passed**), `python3 -m unittest discover -s scripts/3dbag -p "test_diagnose_landmarks.py" -v` (**3/3 passed**), and `python3 -m py_compile scripts/3dbag/logical_refs.py scripts/3dbag/prepare.py scripts/3dbag/screen.py scripts/3dbag/test_logical_refs.py scripts/3dbag/test_prepare.py scripts/3dbag/test_screen.py`.

### Unverified locally (requires owner Windows environment)

- Python geospatial tests `test_prepare.py` and `test_screen.py` (sandbox Python lacks `shapely`/`pyproj`/`numpy`).
- Canonical nine-shard Twente `plan-v4` screening (`screened-v4-plan-v4.sqlite`), `--3dbag-authoritative` (`3dbag-v8-auth`) bake, `verify-regional-mosaic.ts`, real-data `diagnose_landmarks.py` & `diagnose_rejections.py`, real-data `compare-3dbag-policies.ts` & `compare-3dbag.ts`, and interactive visual/hardware QA.

---

## 5. Windows PowerShell Owner Verification Commands

All commands write to **fresh** outputs and never overwrite previously accepted assets. Existing `data/3dbag/prepared-v3.sqlite` is reused directly because `screen.py` (`plan-v4`) recomputes the logical-owner `ambiguous` table from `overijssel-261114-8ae28196.sqlite`.

### Step 1 — Run Python and TypeScript regression tests

```powershell
$py = ".\.venv-3dbag\Scripts\python.exe"
$env:PYTHONPATH = "scripts\3dbag"

& $py -m unittest scripts/3dbag/test_logical_refs.py scripts/3dbag/test_prepare.py scripts/3dbag/test_screen.py scripts/3dbag/test_diagnose_landmarks.py

node --import tsx --test src/world/Authoritative3dbagResolution.test.ts src/world/AuthoritativeBuildingGeometry.test.ts src/world/BagProvider.test.ts
```

### Step 2 — Screen existing `prepared-v3.sqlite` with `plan-v4` into a fresh SQLite file

```powershell
& $py scripts/3dbag/screen.py `
  data/3dbag/prepared-v3.sqlite `
  data/osm/overijssel-261114-8ae28196.sqlite `
  data/3dbag/screened-v4-plan-v4.sqlite
```

### Step 3 — Bake the canonical 9-shard Twente grid (`12x12` tiles) with `--3dbag-authoritative` into a fresh output directory

```powershell
node --import tsx scripts/bake-regional-pilot.ts `
  --preset=twente-pilot `
  --cols=12 `
  --rows=12 `
  --center-lon=6.845 `
  --center-lat=52.24 `
  --3dbag=data/3dbag/screened-v4-plan-v4.sqlite `
  --3dbag-authoritative `
  --out-dir=data/osm/tkt056-3dbag-v8-auth
```

### Step 4 — Verify structural & binary tile integrity of the fresh mosaic

```powershell
node --import tsx scripts/verify-regional-mosaic.ts `
  --index=data/osm/tkt056-3dbag-v8-auth/mosaic.json
```

### Step 5 — Run matched comparisons and landmark/rejection diagnostics (fresh report outputs)

```powershell
# Policy comparison: v6-priority vs authoritative v8-auth
node --import tsx scripts/compare-3dbag-policies.ts `
  data/osm/tkt055-3dbag-v6-priority `
  data/osm/tkt056-3dbag-v8-auth `
  data/reports/tkt056-compare-v6-priority-vs-v8-auth.json

# Full OSM-only baseline vs authoritative v8-auth
node --import tsx scripts/compare-3dbag.ts `
  data/osm/tkt053-candidate-v2 `
  data/osm/tkt056-3dbag-v8-auth `
  data/reports/tkt056-compare-osm-vs-v8-auth.json

# Remaining rejections diagnostic
& $py scripts/3dbag/diagnose_rejections.py `
  data/3dbag/screened-v4-plan-v4.sqlite `
  data/osm/tkt056-3dbag-v8-auth `
  --out data/reports/tkt056-rejections-v8-auth.json

# Landmark recovery & regression diff: v6-priority -> v8-auth
& $py scripts/3dbag/diagnose_landmarks.py `
  data/3dbag/screened-v4-plan-v4.sqlite `
  data/osm/overijssel-261114-8ae28196.sqlite `
  data/osm/tkt055-3dbag-v6-priority `
  --compare data/osm/tkt056-3dbag-v8-auth `
  --out data/reports/tkt056-landmarks-compare-v8.json
```

### Step 6 — Start interactive visual QA server against the fresh mosaic

```powershell
$env:OVERIJSSEL_REGIONAL_MOSAIC_PATH = "data/osm/tkt056-3dbag-v8-auth/mosaic.json"
npm run dev
```

Focus visual QA on:
1. Churches, towers, historic landmarks, and multipolygon/relation-tagged buildings (verifying stepped 3D roof/tower silhouettes and picking provenance).
2. Unmatched procedural neighbours adjacent to 3DBAG buildings (verifying trimmed remainders without overlap or 3DBAG deformation).
3. Enschede Centraal and other stations (canopies, `building_passage` openings, picking provenance).
4. Courtyard buildings and entrances on shifted 3DBAG walls (plus any `unresolved_distance` diagnostics).
5. Buildings extending across tile and shard boundaries, and any `reason='conflict'` dual-ID 3DBAG-vs-3DBAG conflicts.
