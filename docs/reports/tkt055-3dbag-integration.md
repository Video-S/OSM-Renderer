# TKT-055 — Optional offline 3DBAG integration

**2026-12-19. Status: code integration authorized by the owner; TKT-055 remains in progress. OSM-only default preserved; updated asset verification and acceptance pending.** [Ticket](../../tickets/TKT-055-optional-3dbag-integration.md) · [ADR-0022](../decisions/ADR-0022-optional-offline-3dbag-shells.md).

## 0. Main reconciliation and continuation (2026-12-19)

The owner authorized merging the pre-existing feature implementation into `main` so Gemini can continue in its main-only workspace. The reconciled tree combines the six TKT-055 commits through `f26da611` with the accepted TKT-053 changes and closure on `26e5ea5`. Research branch `research/tkt054-3dbag-feasibility` at `d42c3d5a` is preserved. No accepted map assets, dependency lockfile, source datasets or bake format were changed. TKT-055 remains `in_progress`; selecting the optional offline provider requires `--3dbag`.

Both branches changed the tile URL. The reconciliation shares a URL builder for both fetching paths, preserves the TKT-053 version parameter and warm-cache identity, and includes the full SHA-256 as `content=` to activate the TKT-055 server-side stale-manifest rejection. Tests cover equal hash prefixes with different full hashes and server rejection of a mismatched full hash. Also close the SQLite input/output handles in `screen.py` on success or exception, resolving the owner's reported Windows temporary file lock; the geometric `plan-v2` policy is unchanged. Existing compatible screened databases may be reused, with their original provenance digest preserved.

### Merged-code verification (2026-12-19, Linux x64)

Actual dependency checkout: Node 24.24.0, `npm ci` using the existing lockfile; Python 3.12.16 using the exact pinned `scripts/3dbag/requirements.txt` in an isolated venv. Results:

| Check | Result |
| --- | --- |
| Python preparation/download/screen tests | **6 passed**, 0 failures |
| Focused building/provider/audit/tiling/seams tests | **91 passed**, 0 failures, 1 skipped (canonical SQLite absent) |
| `npm run lint` | Pass |
| `npm run build` | Pass (existing Vite config/chunk-size warnings) |
| `npm run docs:api` | Pass, 0 errors / 15 warnings; no unrelated generated link churn committed |
| Full pre-reconciliation main (`624858b`, code-identical to closure `26e5ea5`) | 640 tests: **618 pass, 19 fail, 3 skipped** |
| Full reconciled implementation | 647 tests: **625 pass, 19 fail, 3 skipped** |

Both full runs used `node --import tsx --test --test-concurrency=1 --test-force-exit src/world/*.test.ts`, identical Node/dependencies and Linux environment. Compared the exact failing test-name sets: **0 new failures, 0 removed failures**. This is not a clean full-suite claim: historical geometry/topology/benchmark failures remain; two browser tests cannot launch because Playwright Chromium is not installed. No canonical assets or target-hardware GPU tests are available in this checkout. Only synthetic/offline repository fixtures were executed here. The owner previously reported the Windows focused tests, lint/build and all six Python tests (after locally closing the screening SQLite handles) passed; Windows re-execution of the revised handles is still outstanding.

### Historical owner production comparison (pre-TKT-053 reconciliation)

- 139 bulk tiles selected and present, 0 missing; `v20250903`. Preparation reported `151,396` LoD 2.2, `6,985` LoD 1.3, `50` LoD 1.2, `5,544` quality and `9` no-valid-LoD records. Screening indexed 130,372 outlines; 826 vetoes (777 provider overlap, 26 path, 12 barrier, 11 road). Prepared and screened databases were about 235 MB each.
- Both nine-shard mosaics structurally verified 144/144 tiles. 141,554 logical OSM identities: 90,671 imported LoD 2.2, 3,121 LoD 1.3, 30 LoD 1.2 = 93,822 (66.28%); imported OSM area 68.13%. Largest recorded fallback category `neighbour` (24,546); 8,705 unavailable, 7,941 disagreement, 4,571 quality, 118 group. Missing/extra/unpaired reported 0 in that comparison; this is not proof of every surface or all seam types.
- Building triangles 3,568,815 → 5,260,585 (+47.40%); total decoded expanded triangles 58,501,338 → 60,193,108 (+2.89%); building batches 557 → 557; mosaic compressed payload 177.75 → 210.39 MiB (+18.36%). The owner saw substantial fidelity improvement but noted warped edges/reconstruction artifacts. This did not constitute final benchmark or asset acceptance.

### Next work on main

1. Repeat the matched nine-shard comparison on the current accepted OSM baseline using fresh output directories. Reuse canonical index, release manifest and compatible `screened-plan-v2.sqlite` geometry; no full-Twente rebake yet.
2. Investigate actual reason distribution and high-impact neighbour rejections (`coverageByDetail`, `waivedSummary`, `topByCategory` in `compare-3dbag.ts`). Verify `3dbag-v4` active-footprint, vertical-separation, and shared-wall sliver outcomes on canonical data.
3. Verify safe whole-group substitution (`groupReplacements` in `compare-3dbag.ts`), including Enschede Centraal (`way/371743831`) and the remaining complex building groups, confirming preserved canopies/passages, independent neighbours, picking identity, and entrance semantics.
4. Evaluate opt-in `--3dbag-regularize` (`3dbag-v4-reg`) in an isolated before/after comparison on representative shards (and/or the nine-shard study) with human owner visual QA.
5. Report baseline versus candidate coverage by count and area, reasons, triangle/storage/batch/processing cost, independent shard/codec/picking and performance evidence. Keep provider disabled by default and accepted assets untouched until separate owner authorization. No additional datasets, navigation or gameplay.

### 0.1 Coverage precision, safe whole-group substitution and opt-in regularization (`3dbag-v4`, 2026-12-19)

Root-cause investigation of the historical `24,546` `neighbour` rejections (17.34% of logical buildings) on real Overijssel geometry (`benchmarks/datasets/hengelo-scaling/hengelo-s5-4km.geojson.gz`, first 5,000 buildings) showed that comparing a `EPSG:28992 -> 25832` 3DBAG outline against an adjoining neighbour's `EPSG:4326 -> 25832` OSM footprint under a flat `0.05 m²` area veto rejected **15.62%** at a `0.5 cm` datum/quantization offset, **32.52%** at `1.0 cm`, and **42.06%** at `2.0 cm`, even when both adjoining terraced buildings were valid 3DBAG candidates with `0.000 m²` mutual overlap. In addition, the prior `3dbag-v3` provider indexed superseded parent outlines from `all` alongside `resolved`, ignored 3D vertical separation, and rejected all `building:part` groups unconditionally.

Implemented in `src/server/tiles/BagProvider.ts` (policy bumped to `3dbag-v4`, reusing existing `plan-v2` screened SQLite databases without re-download/re-prepare/re-screen), `src/world/BuildingShell.ts`, `src/world/BuildingShellRegularizer.ts`, `src/world/GeometryBuilder.ts`, `scripts/bake-regional-pilot.ts`, and `scripts/compare-3dbag.ts`:

- **Active-footprint convergent fixed-point neighbour resolution:** Evaluates candidates against `resolved` active volumes using connected-component expansion across shard borders (clamped inside both the OSM context margin and `screen.py`'s `±128 m` screened window). Two active 3DBAG candidates compare 3DBAG-vs-3DBAG outlines (never waiving 3DBAG-vs-3DBAG overlap `> 0.05 m²`). Failing candidates deactivate synchronously per round (order-independent) and re-check neighbours against reverted OSM footprints (`vs-osm-overlap-cascade`).
- **3D vertical separation & new-collision protection:** Uses `effectiveVerticalInterval` (`src/world/BuildingVolumes.ts`) so strictly vertically disjoint elevated canopies/structures do not veto buildings underneath (`vertical-separation`), while a taller 3DBAG shell that newly penetrates an elevated OSM canopy above a lower OSM host treats pre-existing 3D overlap as `0` and is rejected.
- **Conservative shared-wall / rounding sliver discriminator (OSM neighbours only):** Waives a new overlap against an OSM procedural neighbour *only* when all four strict guards hold: (a) footprints already touch/adjoin in OSM (`minBoundaryDistance <= 0.05 m`), (b) per-component hydraulic thickness `2·A/P <= 0.08 m`, (c) max vertex & edge-midpoint penetration depth `<= 0.12 m`, and (d) newly occupied area `<= 1.5 m²` and `<= 1.5%` of the smaller building. Non-adjoining shifts across alleys and physical protrusions remain rejected with exact conflict diagnostics (`maxThicknessM`, `maxDepthM`, `boundaryDistM`).
- **Safe whole-group substitution (no station-specific exceptions):** Eligible single-component solid host groups with unambiguous 16-digit `ref:bag` may substitute their member parts and remainders when all guards pass: no multi-outline relations, no distinct member `ref:bag`, no elevated/passage members (`minHeight > 0`, `tunnel=building_passage`, `covered=yes`, `location=overhead`), LoD `2.2` or `1.3` only (forbids flat LoD `1.2` downgrade), every member `>= 95%` contained in the 3DBAG outline, mapped member heights preserved (`shell.height >= 0.65 × maxMappedMemberHeight`), and zero conflicting external/orphan `building:part`s or neighbours. Replaced member IDs remain preserved in `BuildingShell.replacedPartIds`, `InspectableFeatureInfo.sourceFeatureIds`, `renderedSourceIds`, and `_3d:groupReplaced: true`, while host `outerRingOsmNodeIds` and footprint remain intact for entrance/door attachment. `compare-3dbag.ts` reconciles whole-group replacements explicitly in `groupReplacements` while preserving strict unexplained `missing`/`extra` and `logicalMissing`/`logicalExtra` checks plus `coverageByDetail`, `waivedSummary`, and `topByCategory`.
- **Opt-in conservative geometric regularization (`--3dbag-regularize`, policy `3dbag-v4-reg`):** Disabled by default. `regularizeBuildingShell()` operates on a welded vertex graph shared across `roof`, `wall`, and `ground` (maintaining watertightness and unchanged XZ coordinates), levels strictly flat roof components (slope `<= 2°`, spread `<= 0.15 m`), smooths strictly planar pitched clusters (adjacent normal angle `<= 2.5°`, residual `<= 0.08 m`, preserving ridge/valley/hip vertices and leaving curved/vaulted roofs untouched), and verifies all normals/bounds/degeneracy invariants with automatic fallback to the unmodified shell.
- **Sandbox verification (2026-12-19, Linux x64, canonical `data/osm/` & Python geospatial packages absent):**
  - `BagProvider.test.ts`: **13 passed, 0 failed** (including active 3DBAG rowhouses, cross-shard seam parity, order-independent cascades, shared-wall slivers vs protrusions/alleys, 3D vertical separation & collision, Enschede Centraal-shaped whole-group substitution & picking/entrances, 5 whole-group rejection gates, flat/pitched/vaulted/fallback regularization, and real `hengelo-s3-1km` extract).
  - Empirical synthetic +2 cm shift check on real `hengelo-s5-4km.geojson.gz` (`33,964` audited buildings, `13.39 s` `BagProvider.apply()`): `33,850` imported (`29,049` `active-bag-neighbour`, `6` `shared-wall-sliver`), `2` `neighbour` rejections; of the 6 real Hengelo complex groups, 3 clean groups (`way/440933110`, `way/273462215`, `way/436990717`) safely substituted while `way/1412971257` (`neighbour:vs-osm-part`), `way/273484187` (`group:elevated-or-passage-member`), and `way/274392707` (`group:height-mismatch`) were safely rejected.
  - Focused 10-suite TS batch (`BagProvider`, `BuildingVolumes`, `BuildingBatching`, `BuildingReview`, `MissingBuildingRemediation`, `GeographicCoverageAudit`, `TilingM1bBakeAndVerify`, `TilingM1bCodecAndRegistry`, `TilingRegionalSeams`, `TilingM2aStreaming`): **68 passed, 0 failed, 1 skipped** (offline canonical SQLite absent).
  - `npm run lint`, `npm run build`, and `npm run docs:api`: verified clean (see verification summary). Python suite was not re-run in this sandbox (`numpy`/`pyproj`/`shapely`/`mapbox_earcut` unavailable; no Python files were modified). Canonical 9-shard owner bakes, `compare-3dbag.ts` evidence, and visual/hardware QA remain open.

### 0.2 Second coverage pass: `unavailable`, `disagreement`, and `quality` remediation (`prepare-v2` / `3dbag-v5`, 2026-12-19)

**Owner evaluation of `3dbag-v4`:** The owner reported positive visual quality and perceived performance for `3dbag-v4` and considers the integration architecture itself successful, with remaining work focused on improving geometry selection and establishing the realistically attainable coverage ceiling (aiming toward 90–95% only if achievable without sacrificing geographical correctness). Numeric `v4` comparison artifacts were not attached to the workspace, so no `v4` numeric counts are claimed here.

**Root-cause analysis of the three dominant non-neighbour rejection categories:**

1. **`unavailable` (historical `v3`: 8,705 logical buildings):**
   - *Source inventory & preparation audit:* `scripts/3dbag/prepare.py` drops zero CityObjects of type `Building`. In the historical `v3` run, `screen.py` indexed `130,372` valid 3DBAG outlines across `157.35 km²` (study + 128 m collar) against `141,554` OSM logical buildings in the smaller `151.00 km²` study box, confirming that a large share of `unavailable` reflects real dataset coverage/temporal discrepancies between `overijssel-261114` OSM and `v20250903` 3DBAG rather than preparation omissions.
   - *OSM `ref:bag` anomalies observed in `hengelo-s5-4km.geojson.gz` (`35,981` hosts):* `13` `static_caravan` features carry 16-digit BAG *Standplaats* IDs (object-type digits `03` instead of Pand `10`), `22,857` (`63.5%`) have `source:date = 2014` (prone to historical BAG Pand re-IDs or splits), and `815` (`2.26%`) have `source:date >= 2025-09-03` (post-`v20250903` OSM additions). Additionally, legacy `prepare.py` and `BagProvider.ts` rejected valid 15-digit Pand IDs missing a leading zero (`^[1-9][0-9]{2}10[0-9]{10}$`) or carrying the `NL.IMBAG.Pand.` prefix, and `prepare.py`'s global `ambiguous` scan counted absent/lifecycle-excluded buildings and `building:part` members sharing their host's `ref:bag`.
   - *Implemented remedy (`prepare-v2` + `3dbag-v5`):* Added shared `normalize_bag_ref` / `normalizeBagRef` (trim, strip optional `NL.IMBAG.Pand.`, zero-pad exact 15-digit Pand IDs; tagged with waiver `normalized-bag-ref`), excluded lifecycle-absent buildings and non-host parts from `prepare.py`'s global `ambiguous` scan (and host+own-part self-collision in `BagProvider.ts`), refined `no-single-id` into `missing-ref-bag` / `multi-ref-bag` / `malformed-ref-bag`, and added lazy, read-only shard-local forensic classification for `unavailable` records **without ever performing proximity matching or importing unlinked shells**: `non-pand-bag-id`, `outside-manifest-bounds`, `spatial-reid-match` (`IoU >= 0.90 && centroid <= 1.0 m` under a different 3DBAG ID), `remodel-or-split-in-3dbag` (`0.20 <= IoU < 0.90`), `post-release-osm`, and `absent-in-3dbag`.

2. **`disagreement` (historical `v3`: 7,941 logical buildings):**
   - *Scale-bias root cause:* Fixed `IoU >= 0.90` penalizes small buildings severely for routine decimeter-level `EPSG:28992 -> 25832` vs `EPSG:4326 -> 25832` / photogrammetric edge jitter. Across `35,981` real single-ring Hengelo hosts in `hengelo-s5-4km.geojson.gz`, `32.1%` are `< 20 m²` (contributing only `4.5%` of total area). Evaluating `8,996` real hosts (1-in-4 sample, `3,349` `< 25 m²`) under controlled perturbations:
     - `0.15 m` shift: legacy `IoU >= 0.90` accepted `77.51%` overall (`39.89%` on `< 25 m²`), whereas `3dbag-v5` `boundary-congruence` accepted **`99.89%`** overall (**`99.70%`** on `< 25 m²`, `100.00%` area).
     - `0.20 m` shift: legacy accepted `62.64%` (`11.68%` on `< 25 m²`); `3dbag-v5` accepted **`99.12%`** (**`97.64%`** on `< 25 m²`, `99.95%` area).
     - `0.30 m` shift: legacy accepted `32.19%` (`0.69%` on `< 25 m²`); `3dbag-v5` accepted **`86.92%`** (**`64.89%`** on `< 25 m²`, `98.81%` area).
     - `0.50 m` shift and `1.00 m` extension (genuine positional shifts / extensions): legacy accepted `7.17%` / `9.96%` and `3dbag-v5` accepted **`7.17%` / `9.96%`** (**`0.00%` false-positive increase**).
   - *Implemented remedy (`3dbag-v5`):* Kept Path 1 (`IoU >= 0.90 && centroidOffsetM <= 1.0`) unchanged and added a strictly guarded, scale-consistent **`boundary-congruence`** Path 2 (`symmetricBoundaryHausdorff <= 0.35 m` across outer rings and holes, `centroidOffsetM <= 0.35 m`, `iou >= 0.78`, `areaRatio >= 0.80`, identical hole count; tagged with waiver `boundary-congruence`). Remaining rejections are classified into `hole-mismatch`, `centroid-only`, `moderate-edge-shift`, `extension-or-remodel`, or `severe-mismatch` with `{ iou, centroidOffsetM, hausdorffM, areaRatio }` metrics.

3. **`quality` (historical `v3`: 4,571 logical buildings; `5,544` prepared DB rows):**
   - *Root cause:* In 3DBAG `v20250903`, `b3_kwaliteitsindicator` is `false` whenever *any* of four conditions holds: `b3_bag_bag_overlap > 0`, `b3_val3dity_lod22 != []`, `b3_pw_selectie_reden == _HIGHEST_YET_INSUFFICIENT_COVERAGE`, or `b3_pw_selectie_reden == _LATEST_BUT_OUTDATED`. Legacy `prepare.py` bailed out immediately to `status="quality"` on any `b3_bag_bag_overlap > 0` (even `0.001 m²`, despite `screen.py`'s `0.05 m²` `provider-overlap` gate), on any `b3_kwaliteitsindicator != True` without attempting valid LoD `1.3`/`1.2`, and on `HIGHEST_YET_INSUFFICIENT_COVERAGE` even when `b3_pw_onvoldoende == False`.
   - *Implemented remedy (`prepare-v2` + `3dbag-v5`):*
     - Hard-rejects remain strictly enforced: `b3_pw_onvoldoende != False` (`insufficient-pointcloud`), `b3_bag_bag_overlap > 0.05 m²` (`bag-overlap`, aligned with `screen.py`), `*OUTDATED*` selection reason (`outdated-pointcloud`), and unknown selection reasons (`pw-selection:...`).
     - High-confidence point-cloud selections with `b3_kwaliteitsindicator != True`: LoD `2.2` is permitted *only* when the sole trigger is a tiny overlap `0 < b3_bag_bag_overlap <= 0.05 m²`, non-glass roof, and `rmse_22 <= 1.0 m` (`qualityFallback="tiny-bag-overlap"`); otherwise LoD `2.2` is skipped (`quality-indicator`) and `prepare.py` falls through to **LoD `1.3` -> `1.2`** under strict guards (`val3dity == []`, non-glass roof, `rmse <= 1.5 m`, `height >= 1.5 m`, `qualityFallback="quality-indicator-lower-lod"`).
     - Partial-coverage selections (`HIGHEST_YET_INSUFFICIENT_COVERAGE` / `_HIGHEST_YET_INSUFFICIENT_COVERAGE` with `b3_pw_onvoldoende == False`): LoD `2.2` is never used (`partial-coverage`), glass roofs are rejected (`partial-coverage-glass-roof`), and **LoD `1.3` -> `1.2`** is attempted under the same strict guards (`qualityFallback="partial-coverage-lower-lod"`).
     - Defense-in-depth in `BagProvider.ts`: forbids `partial-coverage-lower-lod` on whole-group substitution (`group:partial-coverage-quality`), rejects any lower-LoD quality fallback whose height disagrees with mapped/derived OSM height outside `[0.65×, 1.75×]` (`quality:mapped-height-mismatch`), and records waivers `quality-lower-lod` / `tiny-bag-overlap`.

**Coverage ceiling reporting & forensic tooling:**
- `scripts/compare-3dbag.ts` now emits `preparePolicy`, `screenPolicy`, and a full count-based + area-weighted `coverageSummary` (`totalLogical`, `totalAreaM2`, `imported`, `byLod`, `fallback`, `byCategory`, `byDetail`, `waivedChecks`) plus a mutually exclusive `ceilingBreakdown` separating `imported`, `structuralExclusions`, `sourceUnavailable`, `sourceQualityAndGeometry`, `spatialAndSafetyVetoes`, and `borderlineWatchlist` (`spatial-reid-match`, `moderate-edge-shift`, `centroid-only`) so the realistically attainable ceiling is directly observable from canonical data.
- `scripts/3dbag/diagnose_rejections.py` provides a read-only Python forensic diagnostic report over `<screened.sqlite> <osm.sqlite> <candidate-dir>` cross-tabulating `unavailable`, `disagreement`, `quality`, and raw SQLite quality flags by both count and OSM area.

**Geometric regularization (`--3dbag-regularize` / `BuildingShellRegularizer.ts`) — Future Experimental Research Topic:**
- Left **completely unchanged and disabled by default** (`3dbag-v5-reg` only when explicitly passed `--3dbag-regularize`). Per owner direction, geometric regularization is documented as a **future experimental research topic** rather than an active acceptance gate for TKT-055.

**Sandbox verification (`prepare-v2` / `3dbag-v5`, 2026-12-19, Linux x64, canonical `data/osm/` & Python geospatial packages absent):**
- `BagProvider.test.ts`: **16 passed, 0 failed** (all 13 prior tests plus 3 new `3dbag-v5` suites covering `ref:bag` normalization/non-ambiguity/no-single-id taxonomy, `boundary-congruence` vs extensions/holes/shifts, quality fallback defense-in-depth, and read-only `unavailable` forensic classification).
- 10-suite focused TS batch (`BagProvider`, `BuildingVolumes`, `BuildingBatching`, `BuildingReview`, `MissingBuildingRemediation`, `GeographicCoverageAudit`, `TilingM1bBakeAndVerify`, `TilingM1bCodecAndRegistry`, `TilingRegionalSeams`, `TilingM2aStreaming`): **71 passed, 0 failed, 1 skipped** (offline canonical SQLite absent).
- Hengelo empirical `boundary-congruence` verification on `8,996` real hosts (`hengelo-s5-4km.geojson.gz`): confirmed `0.15–0.30 m` small-building recovery with `0.00%` false-positive increase at `0.50 m` shifts and `1.00 m` extensions.
- Python syntax check (`python3 -m py_compile` on `prepare.py`, `screen.py`, `diagnose_rejections.py`, `test_prepare.py`, `test_screen.py`): passed; stdlib smoke test of `diagnose_rejections.py` on a temporary synthetic fixture: passed. Full Python `unittest` suite (`test_download.py`, `test_prepare.py`, `test_screen.py`) was **not executed in this sandbox** because `numpy`, `pyproj`, `shapely`, `mapbox_earcut`, and `fiona` are not installed; canonical 9-shard bakes, `compare-3dbag.ts`, `diagnose_rejections.py`, and owner visual/hardware QA remain open.

### 0.3 Final coverage pass: `_LATEST` point-cloud classification, disagreement audit, and diagnostic reconciliation (`prepare-v3` / `3dbag-v6`, 2026-12-19)

**Owner canonical nine-shard Twente progression (`v3` → `v4` → `v5`):**

The owner prepared, screened, baked, and compared the canonical nine-shard (`144`-tile) Twente dataset across `v3`, `v4`, and `v5` (`prepare-v2` / `3dbag-v5`). Note: `comparison-v5.json` and `diagnostics-v5.json` were not present in the sandbox filesystem, so only the canonical numbers reported by the owner in the assignment brief are recorded below; no unattached JSON fields are inferred.

| Metric | `v3` | `v4` | `v5` (`prepare-v2` / `3dbag-v5`) |
| --- | --- | --- | --- |
| Imported buildings | `93,822` | `118,318` | `120,437` |
| Building coverage (count) | `66.28%` | `83.59%` | `85.08%` |
| Footprint area coverage | `68.13%` | `86.52%` | `87.06%` |
| LoD 2.2 buildings | `90,671` | `114,344` | `114,579` |

Additional owner-verified `v5` invariants:
- `0` missing or extra logical buildings (`logicalMissing == 0`, `logicalExtra == 0`).
- `0` cross-shard provider decision discrepancies (`decisionDifferences == 0`).
- `0` unpaired seam vertices (`unpaired == 0`).
- `63` successful whole-group substitutions, including Enschede Centraal (`way/371743831`) at LoD `2.2`.
- Total decoded triangles increased by approximately `+3.85%` relative to the OSM-only baseline; building batches decreased from `558` to `551`; non-building triangle counts remained unchanged.

**WP1 — Point-cloud selection classification (`pw-selection:_LATEST`, `prepare-v3`):**
- *Root cause:* In `v5`, `2,298` of `2,529` remaining `quality` rejections (~`1.62` percentage points of all logical buildings) were rejected with `pw-selection:_LATEST`. Upstream 3DBAG (`docs.3dbag.nl`) defines `b3_kwaliteitsindicator = (b3_bag_bag_overlap == 0) AND (b3_val3dity_lod22 == []) AND (b3_pw_selectie_reden != _HIGHEST_YET_INSUFFICIENT_COVERAGE) AND (b3_pw_selectie_reden != _LATEST_BUT_OUTDATED)`. In 3DBAG `v20250903` / Roofer, `_LATEST` (leading underscore = non-preferred branch) is emitted when the latest point cloud has **sufficient coverage** (`b3_pw_onvoldoende == False`) and is **not outdated** (outdated point clouds emit `_LATEST_BUT_OUTDATED`; insufficient coverage emits `_HIGHEST_YET_INSUFFICIENT_COVERAGE`). Upstream `b3_kwaliteitsindicator` explicitly accepts `_LATEST` when overlap is zero and `b3_val3dity_lod22 == []`. `prepare-v1` (used in `v3`/`v4`) had no allowlist and therefore accepted valid `_LATEST` buildings at LoD `2.2`; `prepare-v2` introduced `HIGH_CONFIDENCE_PW_REASONS` with `"LATEST_WITH_SUFFICIENT_COVERAGE"` instead of `"_LATEST"`, unintentionally regressing `2,298` valid `_LATEST` buildings (which also explains why LoD `2.2` count grew only `+235` from `v4` to `v5` despite `boundary-congruence` and `tiny-bag-overlap` recoveries).
- *Implemented fix (`scripts/3dbag/prepare.py`, `PREPARE_POLICY = "prepare-v3"`):* Added `"_LATEST"` and `"LATEST"` to `HIGH_CONFIDENCE_PW_REASONS` while **preserving the explicit allowlist** (`None`, `""`, `"NONE"`, and unrecognized values remain hard-rejected as `pw-selection:...`). All hard-reject gates (`b3_pw_onvoldoende is not False`, `b3_bag_bag_overlap > 0.05`, `*OUTDATED*`) still execute strictly before the allowlist, and `_LATEST` records still pass every subsequent `b3_val3dity`, `b3_kwaliteitsindicator` (LoD `2.2` only if `True` or guarded `tiny-bag-overlap`; otherwise guarded LoD `1.3`/`1.2` fallback), solid geometry triangulation/winding/ground, `screen.py` `plan-v2`, and `BagProvider.ts` footprint/height/neighbour/group checks.

**WP2 — Remaining footprint disagreements (`7,866` in `v5`: `<0.50`: `708`, `0.50–0.78`: `4,000`, `0.78–0.85`: `1,661`, `0.85–0.90`: `1,440`, `>=0.90`: `57`):**
- *Audit findings:* Full code audit of `measure()`, `common()`, `symmetricBoundaryHausdorff()`, and `selectShell()` in `src/server/tiles/BagProvider.ts` confirmed **no coordinate-projection, winding, clipping, or numerical defect**.
  - The `57` rejections at `IoU >= 0.90` fail `centroidOffsetM <= 1.0 m`, which occurs on large footprints where an asymmetric wing, extension, or shifted end-wall displaces the centroid by `> 1.0 m` (e.g. a `100 m × 40 m` warehouse vs `105 m × 40 m`: `IoU = 0.952`, `centroidOffsetM = 2.5 m`, `hausdorffM = 5.0 m`). Retaining `centroidOffsetM <= 1.0 m` is an essential spatial safety guard.
  - The `3,101` rejections in `0.78–0.90` IoU failed `boundary-congruence` (`hausdorffM <= 0.35 m`, `centroidOffsetM <= 0.35 m`, `areaRatio >= 0.80`, matching hole count). Because unaltered BAG imports in Dutch OSM agree with 3DBAG to `1–3 cm` (`IoU >= 0.97`), these `0.78–0.90` rejections reflect real geometric divergence: post-2014 additions/extensions (`63.5%` of Hengelo OSM hosts carry `source:date = 2014`), different footprint conventions (BAG roof-overhang/gallery projections vs OSM ground-wall footprints or courtyard holes), or `0.4–1.5 m` manual digitization offsets. Relaxing `hausdorffM` or `IoU` further would detach walls from OSM entrances/doors, barriers, and footpaths.
- *Decision & changes (`BagProvider.ts`, `POLICY_BASE = "3dbag-v6"`):*
  - **Retained all validated geometric acceptance thresholds unchanged** (no proximity matching, generalized spatial conflation, or threshold relaxation).
  - Replaced the speculative `'extension-or-remodel'` disagreement label with the purely geometric `'partial-footprint-mismatch'` (and `'remodel-or-split-in-3dbag'` with `'partial-overlap-in-3dbag'` in read-only `unavailable` diagnostics), because footprint geometry metrics alone do not establish historical modification.
  - Enriched `diagnose_rejections.py` disagreement output with `byIouAndDetail`, `byHausdorffBucket`, `byCentroidBucket`, `byAreaRatioBucket`, `topMidIouExamples` (`0.78–0.90`), and `topHighIouExamples` (`>=0.90`).

**WP3 — Diagnostic tooling correction (`scripts/3dbag/diagnose_rejections.py`):**
- *Root cause:* Canonical execution failed with `KeyError: 'studyUtmBounds'` because compact `RegionalMosaicIndex` (`mosaic.json`) shard entries store only `{ id, file }` without inline `studyUtmBounds`.
- *Permanent fix:* Added `resolve_shard_pack_path()`, `resolve_sidecar_path()`, and `resolve_shard_bounds()` which open each shard SQLite pack (`candidate_dir / shard["file"]`) read-only and reconstruct exact UTM bounds from `metadata` (`tile_size_meters`, `min_tx`, `max_tx`, `min_ty`, `max_ty`) using `TileGrid.ts`'s exact integer-tile formula (`min_tx * tile_size`, `(max_tx + 1) * tile_size`, `min_ty * tile_size`, `(max_ty + 1) * tile_size`), falling back to inline `shard["studyUtmBounds"]` only when the pack file is absent. Logical counts, boundary inequalities (`< min / >= max`), and multi-component area sums reconcile identically with `scripts/compare-3dbag.ts`. Added pure-stdlib Python regression test suite `scripts/3dbag/test_diagnose.py` exercising the actual compact `mosaic.json` + shard SQLite metadata layout.

**Realistic coverage ceiling & conclusion of coverage work:**
- Recovering the `~2,298` misclassified `_LATEST` buildings in `prepare-v3` / `3dbag-v6` is expected to bring canonical nine-shard coverage to approximately **`~86.5–87%`** by building count and **`~88.5–89%`** by footprint area (exact figures to be confirmed by the owner's `v6` run), with remaining fallbacks dominated by genuine `overijssel-261114` vs `v20250903` dataset differences (`unavailable`, `no-single-id`, real `disagreement`), unavoidable source quality limits (insufficient/outdated point clouds, `>0.05 m²` overlaps), and intentional structural/safety exclusions (`open-or-elevated`, `group` safety gates, `neighbour`, `screen.py` infrastructure vetoes). This establishes the realistic geographically faithful ceiling without proximity matching or threshold relaxation.
- Geometric regularization (`--3dbag-regularize` / `BuildingShellRegularizer.ts`) remains **unchanged and disabled by default** (`3dbag-v6-reg` only if opted in) and is formally deferred to a **future experimental research ticket** outside `TKT-055`.

**Sandbox verification (`prepare-v3` / `3dbag-v6`, 2026-12-19, Linux x64, canonical `data/osm/`, `v5` JSON artifacts, and Python geospatial packages absent):**
- `python3 -m py_compile scripts/3dbag/*.py`: pass across all 6 Python modules (`download.py`, `prepare.py`, `screen.py`, `diagnose_rejections.py`, `test_prepare.py`, `test_diagnose.py`, plus existing `test_download.py`, `test_screen.py`, `conflicts.py`, `review_rejections.py`).
- `python3 -m unittest discover -s scripts/3dbag -p 'test_diagnose.py' -v`: **2 passed, 0 failed** (verifies compact `mosaic.json` SQLite shard-bounds reconstruction, seam-boundary ownership inequalities, multi-component area summation, and disagreement/quality/unavailable reconciliation).
- `BagProvider.test.ts`: **17 passed, 0 failed** (includes new `3dbag-v6` policy versioning & high-IoU `centroid-only` large-building safety guard test).
- 10-suite focused TS batch (`BagProvider`, `BuildingVolumes`, `BuildingReview`, `BuildingBatching`, `MissingBuildingRemediation`, `LocalPhysicalObjects`, `TilingM1bCodecAndRegistry`, `TilingM1bBakeAndVerify`, `TilingRegionalMosaic`, `RegionalMosaicIdentityAndZoomPolicy`): **77 passed, 0 failed, 1 skipped** (offline canonical SQLite absent).
- `npm run docs:api`, `npm run lint`, and `npm run build`: verified clean.
- **Not executed in sandbox (remaining owner closure gates):** Python geospatial `unittest` suite (`test_download.py`, `test_prepare.py`, `test_screen.py` in pinned Python 3.12 venv), canonical nine-shard `prepare-v3` / `screen.py` (`plan-v2`) / `3dbag-v6` bake + `compare-3dbag.ts` + `diagnose_rejections.py`, and owner visual/hardware QA sign-off for formal `TKT-055` closure.

### 0.4 Experimental 3DBAG-priority geometry selection (`--3dbag-priority` / `3dbag-v6-priority`, 2026-12-19)

**Owner canonical nine-shard `v6` (`prepare-v3` / `3dbag-v6`) conservative baseline:**

The owner confirmed the `prepare-v3` / `3dbag-v6` canonical nine-shard baseline, which is preserved unchanged as the conservative reference policy:

| Metric | `v3` | `v4` | `v5` | `v6` (conservative baseline) |
| --- | --- | --- | --- | --- |
| Logical buildings | `141,554` | `141,554` | `141,554` | `141,554` |
| Imported buildings | `93,822` | `118,318` | `120,437` | `122,639` |
| Building coverage (count) | `66.28%` | `83.59%` | `85.08%` | `86.64%` |
| Footprint area coverage | `68.13%` | `86.52%` | `87.06%` | `88.22%` |
| LoD 2.2 imports | `90,671` | `114,344` | `114,579` | `116,755` |
| Footprint disagreement rejections | `7,941` | — | `7,866` | `7,956` |

**Architectural decision (source authority):** Satisfied with 3DBAG's visual improvement, the owner reconsidered the relative authority of the two geographical sources: **where an unambiguous and valid 3DBAG representation exists, it should be the preferred source of physical building geometry**, while OSM remains authoritative for identity, classification, entrances, POIs, and other semantic information. Footprint disagreement alone is no longer sufficient grounds for rejecting valid reconstructed geometry.

**Implemented opt-in experimental policy (`--3dbag-priority`):**
- **Opt-in flag & distinct cache identity (`scripts/bake-regional-pilot.ts`, `src/server/tiles/BagProvider.ts`):** Passing `--3dbag-priority` alongside `--3dbag=<screened.sqlite>` selects `BagSelectionPolicy = 'priority'` with distinct provider/cache identity `3dbag-v6-priority-<sha>-<context>` (and `selectionPolicy: 'priority'` in `mosaic.json` provenance). Conservative `3dbag-v6-<sha>-<context>` remains the default when `--3dbag` is passed without `--3dbag-priority`, and OSM-only remains the default when `--3dbag` is omitted. Promoting `--3dbag-priority` to the default for `--3dbag` is gated behind numerical validation and owner visual acceptance.
- **Defensible minimum spatial correspondence (not an arbitrary lower IoU threshold):** Under `priority`, buildings passing conservative Path 1 or Path 2 are accepted identically; buildings that would have failed conservative footprint agreement are evaluated against three physically defensible correspondence invariants (and tagged with waiver `3dbag-priority` plus full footprint metrics `iou`, `centroidOffsetM`, `hausdorffM`, `areaRatio`, `overlapRatioMin`, `bagAreaM2`, `newlyOccupiedAreaM2`, `unoccupiedOsmAreaM2`):
  1. `overlapRatioMin = intersection / min(osmArea, bagArea) >= 0.50` — blocks swapped/mislinked `ref:bag` IDs (`disagreement:implausible-overlap`).
  2. `areaRatio = min(osmArea, bagArea) / max(osmArea, bagArea) >= 0.50` — blocks split/merged buildings or wrong-ID scale collapses (`disagreement:implausible-scale`).
  3. `centroidOffsetM <= max(2.0 m, 0.15 × sqrt(min(osmArea, bagArea)))` — blocks extreme asymmetric truncations (`disagreement:implausible-centroid`).
- **All existing spatial, structural, and semantic protections preserved:** `screen.py` (`plan-v2` — audited and verified **100% reusable without re-screening** because `screen.py` already screens every valid prepared building within `bounds ± 128 m` for `provider-overlap > 0.05 m²` and newly introduced at-grade road/path/barrier/rail centreline crossings independently of `BagProvider.ts`'s footprint threshold), the `±2.0 m` spatial envelope check (`outside-envelope`, now also attaching `metrics` for diagnostics), quality/geometry/winding checks, whole-group substitution guards (`>=95%` member containment, mapped height preservation, elevated/passage member bans, distinct member `ref:bag` ban, LoD `2.2`/`1.3` only), active-footprint convergent fixed-point neighbour conflict resolution, OSM identity/materials/picking/batching, and untouched unmodified 3DBAG mesh vertices (never stretched or translated). Regularization (`--3dbag-regularize`) remains disabled and out of scope.
- **Spatial indexing, tile ownership, clipping, and cross-shard BFS audit & hardening:**
  1. `BuildingShell.boundsXZ` (`src/world/BuildingShell.ts`, populated directly from local `roof`/`wall`/`ground` vertices in `BagProvider.ts`) records the exact XZ envelope of the unmodified 3DBAG shell.
  2. `TiledStudyPipeline.ts` (`sliceStudyInputsForTile`) and `LocalGeoJsonProvider.ts` (scene `bounds`) now union `computeRingBBox(b.footprint)` with `b.importedShell?.boundsXZ`, ensuring every tile overlapped by a protruding 3DBAG shell receives the building even at zero collar before `GeometryBuilder.ts` clips the double-precision shell to `tile.localBounds`.
  3. `BagProvider.ts` cross-shard connected-component BFS expansion was widened from `(pad=3, dist=2.5 m)` to `(pad=5, dist=4.5 m)` so two buildings up to `4.0 m` apart in OSM whose priority shells extend up to `±2.0 m` toward each other across a shard boundary always reach identical conflict decisions on both shards.
- **Direct policy comparison & diagnostics tooling:**
  - Added [`scripts/compare-3dbag-policies.ts`](../../scripts/compare-3dbag-policies.ts) to compare a conservative `v6` mosaic directory directly against a `--3dbag-priority` mosaic directory across the same nine-shard extent, reporting: recovered buildings split by LoD (`2.2`, `1.3`, `1.2`) and prior `v6` rejection reason; any `v6`-accepted buildings that regress to procedural OSM; count-based and footprint-area-weighted coverage; exact `newlyOccupiedAreaM2` and `unoccupiedOsmAreaM2` totals; rejection category/detail deltas and newly revealed conflicts (`disagreement -> neighbour / outside-envelope / group / implausible-*`); full `OSMTILE1` decode, geometry/storage/batch costs, cross-shard decision differences, and seam vertex pairing; plus top-15 owner-inspection samples with WGS84 `(lon, lat)` coordinates.
  - Extended `scripts/compare-3dbag.ts` and `scripts/3dbag/diagnose_rejections.py` with `selectionPolicy` and `footprintAreaChanges` (`importedNewlyOccupiedAreaM2`, `importedUnoccupiedOsmAreaM2`, `priorityWaivedCount`, `priorityWaivedNewlyOccupiedAreaM2`, `priorityWaivedUnoccupiedOsmAreaM2`).

**Sandbox verification (`--3dbag-priority`, 2026-12-19, Linux x64, canonical `data/osm/` & Python geospatial packages absent):**
- `python3 -m py_compile scripts/3dbag/*.py && python3 -m unittest discover -s scripts/3dbag -p 'test_diagnose.py' -v`: **2 passed, 0 failed**.
- `node --import tsx --test --test-concurrency=1 src/world/BagProvider.test.ts`: **20 passed, 0 failed** (including 3 new `--3dbag-priority` suites: CLI/identity/v6 preservation, harmless discrepancies vs implausible/envelope/neighbour/group/screen vetoes without mesh distortion, and zero-collar tile slicing + clipping + cross-shard `4.5 m` BFS parity + end-to-end 2-shard `compare-3dbag-policies.ts` verification with `0` decision discrepancies and `0` unpaired seam vertices).
- 10-suite focused TS regression batch (`BagProvider`, `BuildingVolumes`, `BuildingBatching`, `BuildingReview`, `MissingBuildingRemediation`, `GeometryBuilder`, `TilingProjectionAndGrid`, `TilingM1bCodecAndRegistry`, `TilingRegionalMosaic`, `TilingRegionalSeams`): **94 passed, 0 failed, 0 skipped**.
- `npm run docs:api`, `npm run lint`, and `npm run build`: verified clean (see verification summary).
- **Not executed in sandbox (remaining decision gates):** Canonical nine-shard `--3dbag-priority` bake reusing `screened-v3-plan-v2.sqlite`, `compare-3dbag-policies.ts` (`v6` vs `priority`) + `compare-3dbag.ts` (`osm-only` vs `priority`) + `diagnose_rejections.py` evaluation, and owner visual inspection of representative changes before deciding whether to promote `--3dbag-priority` to default for `--3dbag`.

The original December 17 continuation account below is retained as historical evidence, not the current workspace state. For new validation commands use `main`, not the original historical feature revision.

## 1. Scope and revision

Implementation branch feature/tkt055-3dbag-integration originated at main 8a6d4fd1157b05742e67f7453ffbae941658a6d7. The three inherited commits are 2a825278e9a38ee49e0856bb3923434199f117df (provider, bake, identity), be371278612cc52ada4c307eb6a89bec43da784b (precision and benchmarks), and 27bb7b37c3fc8352da8b7bc932674c9f15555683 (screening). Initial HEAD matched the handover. Continuation commit ef771977ba9de7263bc1d26720e1899efa214b01 corrects an isolated screening defect. The research branch research/tkt054-3dbag-feasibility at d42c3d5ab7826d94c4bbf7907848cd896ffb9ec9 was verified unchanged. [Research report](https://github.com/Video-S/OSM-Renderer/blob/d42c3d5ab7826d94c4bbf7907848cd896ffb9ec9/docs/reports/tkt054-3dbag-feasibility.md).

Canonical OSM: overijssel-261114-8ae28196, SHA-256 8ae281964831675c89f45db6aaa3566168a224767d3313c7068ad255c5f221c0. At the original branch revision, the procedural baseline was 8a6d4fd plus TKT-055 changes, not the later accepted TKT-053 fix. The reconciled main baseline now requires a fresh matched comparison.

## 2. Implemented architecture (source inspection, not end-to-end verification)

| Stage | Implemented contract |
| --- | --- |
| [Download](../../scripts/3dbag/download.py) | Pinned v20250903 object-store release, FlatGeobuf tile index, bounds plus 250 m collar, tile SHA-256 verification before publication and cache reuse, replayable manifest including missing tiles. |
| [Prepare](../../scripts/3dbag/prepare.py) | Validate tile hashes, RD New/NAP reference system, transform to E, height above local ground, -N; semantic face triangulation with holes and winding checks; SQLite status, compressed payload, quality/attempt diagnostics and global ambiguous OSM claims. |
| [Screen](../../scripts/3dbag/screen.py) | Separate output; matching OSM source SHA; bounded outline overlap and newly introduced at-grade infrastructure centreline crossing vetoes; metadata includes input/script digests and policy. |
| [Provider](../../src/server/tiles/BagProvider.ts) | Exact 16-digit ref:bag, one active component, no complex groups/open/elevated structures, no globally ambiguous claims. IoU >= 0.90, centroid offset <= 1 m, mesh envelope within original bounds +2 m, neighbour overlap veto. Failure leaves procedural OSM geometry. |
| Geometry | LocalGeoJsonProvider resolves logical volumes before callback; TiledStudyPipeline disables pre-clipping; GeometryBuilder uses BuildingShell caps/walls and existing materials, clips before Float32 conversion, preserves OSM face/pick identity. |
| Bake/serve | OfflineHengeloTileBaker writes per-shard building audit sidecar, OSMTILE1 pack identity; regional bake CLI --3dbag accepts screened SQLite; mosaic manifest carries provider attribution; HTTP handler checks shard provider identity; tile URL includes content hash. |
| Runtime | Existing compressed transfer, worker decoding and scene reconstruction; no 3DBAG runtime service. No dynamic building LOD or tile format redesign. |

The download manifest includes a fresh verifiedUTC timestamp on each execution, including replay. Since prepare embeds the manifest, a replay can reproduce source bytes and decisions without reproducing the SQLite file hash. Byte-identical reproducibility is not established; keep the existing raw/screened database for unchanged inputs. Preparation chooses 2.2, then 1.3, then 1.2 when reconstruction and quality gates allow; attempts are recorded. Provider rejection after compilation does not retry lower LoDs. The ground baseline is flattened and NAP absolute terrain is not represented. Complex groups (including the known station group), unresolved source records and unsupported geometry remain procedural. This ticket does not repair independent OSM group defects.

Screen plan-v2 / provider 3dbag-v3 identity: the policy and full SHA-256 of screened SQLite plus context are bound into lodPolicyHash and mosaic metadata. Context must be >=128 m; each shard must lie inside the screened study bounds. Old plan-v1 is incompatible; create a new screened database from the raw prepared database. Do not re-download or prepare again solely for this policy change. An OSM-only bake omits --3dbag entirely.

## 3. Demonstrated defect and correction

Original screen.py only considered highway/barrier ways. A railway centreline could intersect the newly imported outline while not intersecting the original. A 10 x 10 m fixture with a 0.48 m footprint translation retains IoU ~0.908 and meets the footprint threshold; the track crosses the newly occupied strip after the 0.2 m inward tolerance. The original implementation incorrectly retained status 2.2. The added fixture failed against the original code (one failure), then passed after adding linear railway catalogue types to the existing at-grade screen. Existing crossings and explicit bridge controls remain accepted. Railway POIs and turntables are not linear track types. The provider now requires plan-v2 and its TS fixture tests reject the old policy. Python screening code and test blob hashes were verified against the committed versions.

This is a centreline veto only; it does not prove complete road/rail width clearance, passage semantics, neighbour shell-volume separation or door attachment fidelity. Missing source members, complex relation controls, spatial collar and varying grade semantics remain empirical risks. Do not infer universal clearance from this fixture.

## 4. Historical executed tests and environmental limitations (2026-12-17)

The execution environment cannot resolve github.com from the container; git ls-remote returned exit 128. Repository reads/writes were available via the authenticated GitHub connector, not a runnable checkout. The canonical SQLite, downloaded CityJSON, prepared databases and production candidate assets are absent from this environment; none were substituted. No production benchmark reports were found on the implementation tree. The installed Python is 3.13.5 with pyproj 3.7.2, Shapely 2.1.2, Fiona 1.10.1 and NumPy 2.3.5; mapbox-earcut is absent. This is not the pinned Python environment. Node 22.16.0 and npm 10.9.2 are present but no dependency checkout is available.

| Check | Actual continuation result |
| --- | --- |
| Original download.py, screen.py and test_screen.py | Reconstructed verbatim from GitHub and verified Git blob SHA-1 against 31c2c460691f7c96e219310ad2d66491b85df6df, 7f14d787d1a20df961204d43ba0ac741344c3569, 203829fde9ae494ea2933e100ee9b6ae278e4bb8 respectively. |
| Original Python screening test | python -m unittest -v test_screen: 1 pass, exit 0. |
| Extended railway regression on old screen | Same command: 1 failure, exit 1; newly crossing rail was not rejected. |
| Extended regression on fixed screen | Same command: 1 pass, exit 0. Fixed source/test hashes 2494f63ea35a87ab75171009b8a0a43d32130303 / 431a0149bf3bae99d8fc0d2ea5929f75e67c4b3a. Eight synthetic outlines, 2 overlap vetoes, 1 new path veto, 1 new railway veto. |
| Cache/checksum and screening tests | python -m unittest -v test_download test_screen: 3 pass, exit 0; cache reuse without network, corrupt cache refusal, failed new checksum does not publish. |
| Python preparation tests | Not run: mapbox-earcut and pinned environment unavailable. |
| BagProvider.test.ts and related TS tests | Not run: checkout/dependencies unavailable. |
| npm test, npm run lint, npm run build, npm run docs:api | Not run. No current-branch result or distinction of historical failures can be claimed yet. |
| Canonical data acquisition, preparation, screening, bake, actual WebGL/runtime | Not run. |

## 5. Production measurement requirements (repeat on reconciled code)

The 1,098-building TKT-054 research cohort recorded 95.08% exact matches, 91.35% valid 2.2, 81.51% imported count, 69.29% imported OSM area, +80.31% building triangles, +62.90% compressed building-only storage and 112 -> 112 draw calls. These are historical experimental observations, not production results.

[compare-3dbag.ts](../../scripts/compare-3dbag.ts) checks matched config and OSM SHA, pack provider identity, decode, material groups, face ranges, reconstructed visible meshes, pick metadata, bounds, seam vertex pairs, missing/extra geometry, provider decision differences, absent imports and geometry/storage costs. Its coverage aggregates candidate audit records by logical source ID assigned to centroid-in-shard, and fallback reason; report counts and OSM-area fractions, explicitly qualify complex-group and boundary denominator limitations. Non-building triangle counts are not proof of byte-identical geometry. Compare reported missing/extra, unpaired seams, absent imports and decision differences individually; a successful process exit does not imply all diagnostic counts are zero. [bagPair.ts](../../benchmarks/bagPair.ts) verifies the served 144 tile hashes against the selected local packs, exercises actual production streaming at two poses and measures available WebGL frame diagnostics. It is not a per-building visual test.

Record the following in a continuation commit after the actual run: exact code revision, OSM and provider identities, complete/missing manifest tiles, preparation and screening wall time/peak RSS where measured, raw/cache/SQLite bytes, LoD2.2/1.3/1.2 and fallback counts and area fractions, reason distribution (including largest exclusions), building and total vertices/triangles/materials/batches/storage, offline bake time and RSS, streaming/decode/reconstruct costs, runtime CPU/GPU timings and memory where measurable, seam and picking results. Do not claim VRAM from JS heap or attribute bytes. Owner visual QA remains mandatory; no LLM screenshot gate.

## 6. Owner procedure — Windows PowerShell (commands inspected, not executed here)

Keep both existing main and TKT-054 worktrees intact. Run from the main checkout root. Use Node 24 (as in the research run), Python 3.12 and curl.exe. Use a fresh detached verification worktree for an exact reproducible main revision; keep the existing main checkout and its accepted assets untouched. If an implementation worktree already exists and is clean, fetch and fast-forward that worktree instead. Reuse the canonical index in main; never copy or rebuild it just for this ticket. Keep caches/candidates private.

### A. Worktree and dependency checks

```powershell
$ErrorActionPreference = 'Stop'
function Check-Exit($step) { if ($LASTEXITCODE -ne 0) { throw "$step failed (exit $LASTEXITCODE)" } }
$repo = (git rev-parse --show-toplevel).Trim()
Check-Exit 'Locate repository'
$idx = Join-Path $repo 'data/osm/overijssel-261114-8ae28196.sqlite'
$regional = Join-Path $repo 'data/osm/regional-vector-map/twente-full-v15-tkt050.rvmap.sqlite'
if (!(Test-Path $idx)) { throw "Locate your existing canonical index: $idx" }
git fetch origin main
Check-Exit 'Fetch'
$rev = (git rev-parse FETCH_HEAD).Trim()
Check-Exit 'Resolve revision'
$wt = Join-Path (Split-Path $repo -Parent) 'OSM-Renderer-tkt055-validation'
if (Test-Path $wt) { throw 'Choose a new worktree directory or update the existing clean one' }
git worktree add --detach $wt $rev
Check-Exit 'Worktree'
Set-Location $wt
git rev-parse HEAD
node --version
py -3.12 --version
npm ci
Check-Exit 'npm ci'
$lab = Join-Path $env:TEMP ('tkt055-' + (Get-Date -Format 'yyyyMMdd-HHmmss'))
New-Item -ItemType Directory $lab | Out-Null
py -3.12 -m venv "$lab/venv"
Check-Exit 'venv'
$py = "$lab/venv/Scripts/python.exe"
& $py -m pip install -r scripts/3dbag/requirements.txt
Check-Exit 'Python dependencies'
& $py -m unittest discover -s scripts/3dbag -p 'test_*.py' -v
Check-Exit 'Python fixtures'
node --import tsx --test --test-concurrency=1 src/world/BagProvider.test.ts src/world/BuildingVolumes.test.ts src/world/BuildingBatching.test.ts src/world/BuildingReview.test.ts src/world/TilingM1bBakeAndVerify.test.ts src/world/TilingM1bCodecAndRegistry.test.ts src/world/TilingRegionalSeams.test.ts src/world/TilingM2aStreaming.test.ts
Check-Exit 'Focused TS suites (investigate before expensive bake)'
npm test 2>&1 | Tee-Object "$lab/npm-test.txt"
$fullTestExit = $LASTEXITCODE
Write-Host "Full suite exit: $fullTestExit (investigate failures; do not assume historical)"
npm run lint
Check-Exit 'lint'
npm run build
Check-Exit 'build'
npm run docs:api
Check-Exit 'API docs'
```

If full suite fails, preserve the log and compare failures to the same branch base rather than assuming old status reports apply. Stop for unexplained regressions before baking. Generated docs may modify the detached worktree; don't commit unrelated changes.

### B. Bounded acquisition, preparation and screening

The cache path below can be replaced with an existing v20250903 **bulk CityJSON** cache; the TKT-054 live API response cache is not equivalent. The default 12x12 aligned study bounds are 347136,5783552,359424,5795840 in EPSG:25832. The dry run must confirm them. Use a complete cache (not --cached-subset) for acceptance. The manifest records hashes and can be replayed via --replay with the same bounds; copy it to a separate file before replaying.

```powershell
$plan = @('--preset=twente-pilot','--cols=12','--rows=12','--center-lon=6.845','--center-lat=52.24',"--index-path=$idx")
$base = Join-Path $lab 'osm-only'
$bag = Join-Path $lab 'bag-enabled'
node --import tsx scripts/bake-regional-pilot.ts @plan "--out-dir=$base" "--report-out=$lab/plan.json" --dry-run
Check-Exit 'Dry run'
$p = Get-Content "$lab/plan.json" -Raw | ConvertFrom-Json
$b = $p.grid.utmBounds
if ($p.grid.totalTiles -ne 144 -or $p.grid.totalShards -ne 9 -or $b.minEasting -ne 347136 -or $b.minNorthing -ne 5783552 -or $b.maxEasting -ne 359424 -or $b.maxNorthing -ne 5795840) { throw 'Unexpected study extent; do not download/bake until resolved' }
$cache = Join-Path $repo 'data/osm/3dbag-v20250903-tkt055-cache'
& $py scripts/3dbag/download.py $cache --bounds 347136 5783552 359424 5795840
Check-Exit 'Download and SHA verification'
Copy-Item "$cache/manifest.json" "$lab/source-manifest.json"
$m = Get-Content "$lab/source-manifest.json" -Raw | ConvertFrom-Json
if ($m.missing.Count -ne 0) { throw 'Incomplete source cache' }
$raw = Join-Path $lab 'prepared-v3.sqlite'
$screened = Join-Path $lab 'screened-v3-plan-v2.sqlite'
& $py scripts/3dbag/prepare.py $cache $idx $raw --workers 3 2>&1 | Tee-Object "$lab/prepare.txt"
Check-Exit 'Prepare (prepare-v3)'
& $py scripts/3dbag/screen.py $raw $idx $screened 2>&1 | Tee-Object "$lab/screen.txt"
Check-Exit 'Screen (plan-v2)'
Get-Item $raw,$screened | Select-Object Name,Length
Get-FileHash $screened -Algorithm SHA256
```

To verify an existing complete source manifest without redownloading valid cached tiles, optionally run:

```powershell
& $py scripts/3dbag/download.py $cache --bounds 347136 5783552 359424 5795840 --replay "$lab/source-manifest.json"
Check-Exit 'Replay manifest and cached tile hashes'
```

This updates the cache manifest timestamp; retain the archived original. Because `prepare-v3` updates `b3_pw_selectie_reden` (`_LATEST` / `LATEST`) classification, re-run `prepare.py` and `screen.py` into fresh SQLite files (reusing the existing bulk CityJSON `$cache` without re-downloading tiles). Never pass an already screened database to `screen.py`. On Windows choose fewer workers if memory requires it; record the choice. Retain logs and manifest; preparation and screening currently print elapsed seconds, but peak RSS must be collected separately if needed.

### C. Matched bakes, comparison and rejection diagnostics

Use same revision/config and fresh paths. A partial failed bake may be resumed only with unchanged source, provider and code, and matching sidecars. Do not force reuse or overwrite accepted assets. If an isolated issue is found use the existing --shards flag in a separate diagnostic directory before repeating a complete bake.

```powershell
if ((Test-Path $base) -or (Test-Path $bag)) { throw 'Choose fresh candidate directories' }
node --import tsx scripts/bake-regional-pilot.ts @plan "--out-dir=$base" 2>&1 | Tee-Object "$lab/osm-bake.txt"
Check-Exit 'OSM-only bake'
node --import tsx scripts/bake-regional-pilot.ts @plan "--out-dir=$bag" "--3dbag=$screened" 2>&1 | Tee-Object "$lab/bag-bake.txt"
Check-Exit '3DBAG v6 bake'
node --import tsx scripts/verify-regional-mosaic.ts "--index=$base/mosaic.json"
Check-Exit 'OSM pack verification'
node --import tsx scripts/verify-regional-mosaic.ts "--index=$bag/mosaic.json"
Check-Exit '3DBAG pack verification'
node --import tsx scripts/compare-3dbag.ts $base $bag "$lab/comparison-v6.json"
Check-Exit 'Matched comparison'
& $py scripts/3dbag/diagnose_rejections.py $screened $idx $bag --out "$lab/diagnostics-v6.json" 2>&1 | Tee-Object "$lab/diagnostics-v6.txt"
Check-Exit 'Rejection diagnostics'
$c = Get-Content "$lab/comparison-v6.json" -Raw | ConvertFrom-Json
$c.coverageSummary | ConvertTo-Json -Depth 8
$c | Select-Object preparePolicy,screenPolicy,logical,decisionDifferences,minOutsideDistance,absentImports,missing,extra,groupReplacements | ConvertTo-Json -Depth 6
$c.enabled | ConvertTo-Json -Depth 8
Write-Host "Artifacts: $lab"
```

Inspect `coverageSummary` (both count-based and area-weighted shares, `byLod`, `byCategory`, `byDetail`, `waivedChecks`, and `ceilingBreakdown`), `diagnostics-v6.json` (`unavailable`, `disagreement` including `byIouAndDetail` / `byHausdorffBucket` / `byCentroidBucket` / `topMidIouExamples` / `topHighIouExamples`, `quality`, and `dbQualityBreakdown`), plus `missing`/`extra` IDs, `absentImports`, `enabled.unpaired`, `enabled.discrepantCrossings`, `decisionDifferences`, `nonBuildingChangedTiles`, `groupReplacements`, and the largest rejection samples. Verify that `diagnostics-v6.json` `totalLogical`, `totalAreaM2`, and `imported` reconcile identically with `comparison-v6.json`. Explain all discrepancies; do not accept solely on a successful command. Compare against identical procedural baseline, not a prior accepted pack. Preserve evidence and report exact errors before doing another full bake.

### C2. Experimental `--3dbag-priority` bake and `v6`-vs-`priority` comparison

Existing `screened-v3-plan-v2.sqlite`, `osm-only`, and `bag-enabled` (`v6`) directories can be reused directly (no new download, `prepare.py`, or `screen.py` run is required). Bake into a fresh `$bagPriority` directory and compare against both `osm-only` and conservative `v6`:

```powershell
# Point $existingLab to your existing v6 validation artifact directory (containing osm-only, bag-enabled, screened-v3-plan-v2.sqlite):
$base = Join-Path $existingLab 'osm-only'
$bagV6 = Join-Path $existingLab 'bag-enabled'
$screened = Join-Path $existingLab 'screened-v3-plan-v2.sqlite'
$bagPriority = Join-Path $existingLab 'bag-priority'
if (Test-Path $bagPriority) { throw 'Choose a fresh priority output directory' }

node --import tsx scripts/bake-regional-pilot.ts @plan "--out-dir=$bagPriority" "--3dbag=$screened" --3dbag-priority 2>&1 | Tee-Object "$existingLab/bag-priority-bake.txt"
Check-Exit '3DBAG priority bake'
node --import tsx scripts/verify-regional-mosaic.ts "--index=$bagPriority/mosaic.json"
Check-Exit '3DBAG priority pack verification'
node --import tsx scripts/compare-3dbag.ts $base $bagPriority "$existingLab/comparison-v6-priority-vs-osm.json"
Check-Exit 'Priority vs OSM comparison'
node --import tsx scripts/compare-3dbag-policies.ts $bagV6 $bagPriority "$existingLab/comparison-v6-vs-priority.json"
Check-Exit 'Direct v6 vs priority policy comparison'
& $py scripts/3dbag/diagnose_rejections.py $screened $idx $bagPriority --out "$existingLab/diagnostics-v6-priority.json" 2>&1 | Tee-Object "$existingLab/diagnostics-v6-priority.txt"
Check-Exit 'Priority rejection diagnostics'

$diff = Get-Content "$existingLab/comparison-v6-vs-priority.json" -Raw | ConvertFrom-Json
$diff.coverageComparison | ConvertTo-Json -Depth 8
$diff.recovered | ConvertTo-Json -Depth 6
$diff.regressed | Select-Object total,byPriorV6Lod,byNewPriorityDetail | ConvertTo-Json -Depth 6
$diff.footprintAreaChanges | ConvertTo-Json -Depth 6
$diff.rejectionChanges | Select-Object newlyRevealedConflicts,implausibleRejections,conflictTransitions | ConvertTo-Json -Depth 6
$diff.geometryAndSeamComparison.delta | ConvertTo-Json -Depth 6
$diff.inspectionSamples | ConvertTo-Json -Depth 6
```

Use `$diff.inspectionSamples` (`largestRecovered`, `largestNewlyOccupiedArea`, `largestUnoccupiedOsmArea`, `largestHoleMismatchRecovered`, `largestRegressed`, `largestNewlyRevealedConflicts`, `largestImplausibleRejections` — each with WGS84 `lon`/`lat`) to visually compare `bag-enabled` (`v6`) vs `bag-priority` in the viewer (`$env:OVERIJSSEL_REGIONAL_MOSAIC_PATH = Join-Path $bagPriority 'mosaic.json'`). Do not promote `--3dbag-priority` to the default until numerical validation and owner visual inspection confirm acceptable quality.

### D. Owner visual and optional hardware comparison

From the same verification worktree, use the same existing Regional 2D pack if present. In the first PowerShell terminal set the following, start the server, and open http://localhost:3055/?view=local-standalone. Inspect familiar streets, large industrial roofs, party walls, courtyards, station surroundings, shifted building/road/rail boundaries and doors. Check selected building identity and appearance in both modes. Keep identical camera and theme when comparing. No LLM screenshot interpretation.

```powershell
$env:PORT = '3055'
if (Test-Path $regional) { $env:OVERIJSSEL_REGIONAL_VECTOR_MAP_PATH = $regional }
$env:OVERIJSSEL_REGIONAL_MOSAIC_PATH = Join-Path $base 'mosaic.json'
npm run dev
# Stop with Ctrl+C before starting the candidate.
$env:OVERIJSSEL_REGIONAL_MOSAIC_PATH = Join-Path $bag 'mosaic.json'
npm run dev
```

Optional benchmark: while each respective server is running, use a second terminal at the verification worktree root. Set $lab to the exact artifact directory printed above. Install Chromium once if not already available using npx playwright install chromium. Do not pass --software for a target-hardware claim.

```powershell
$lab = 'REPLACE_WITH_PRINTED_ARTIFACT_DIRECTORY'
$base = Join-Path $lab 'osm-only'
$bag = Join-Path $lab 'bag-enabled'
# While OSM-only is served:
node --import tsx benchmarks/bagPair.ts http://localhost:3055 $base "$lab/osm-runtime.json"
# After switching the server to 3DBAG:
node --import tsx benchmarks/bagPair.ts http://localhost:3055 $bag "$lab/bag-runtime.json"
```

The benchmark uses two fixed zooms, fresh browser contexts and verifies every served tile hash. Record GPU renderer, comparable frame/CPU/GPU medians, draw counts, memory diagnostics and load time. Software-only runs (explicit --software) are smoke tests, not target-hardware performance evidence. Save comparison.json, both logs, source manifest and any runtime JSON; no need to upload private raw inputs or full baked assets.

## 7. Licensing

[© 3DBAG by tudelft3d and 3DGI](https://docs.3dbag.nl/en/copyright/) — [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). Record reprojecting, ground rebasing, triangulation, material mapping and clipping; retain attribution and licence links. Commercial reuse is permitted with the licence conditions. [© OpenStreetMap contributors](https://www.openstreetmap.org/copyright) via Geofabrik — [ODbL 1.0](https://opendatacommons.org/licenses/odbl/1-0/). Follow [OSMF attribution guidance](https://osmfoundation.org/wiki/Licence/Attribution_Guidelines). A rendered Produced Work and reusable keyed combined database/mesh pack may have different obligations. Separate files alone do not settle whether a derivative database exists. Before public distribution review ODbL share-alike and machine-readable offer requirements, attribution, change disclosure and restrictive packaging/DRM with both licences. **No combined-asset public distribution clearance.**

## 8. Continuation checklist

- [x] Inspect inherited branch head, three commits, research revision, implementation files and relevant project policy.
- [x] Reproduce and correct new rail-crossing screen defect; update screening policy and provider compatibility contract.
- [x] Run isolated exact-source screening and download cache fixtures; preserve code and test evidence.
- [x] Add ticket, ADR and reproducible owner procedure; preserve research and main.
- [x] Run pinned Python preparation/screening/download suite and TS focused/full/lint/build checks on reconciled code; 19 baseline-identical full-suite failures and environment limitations documented.
- [ ] Verify actual bounded source acquisition, cache replay, preparation, global ID claims, source checks, lower LoD and veto distribution.
- [ ] Verify matched production bakes and comparison (including seam decisions, drawable/picking evidence, unrelated categories).
- [ ] Verify HTTP, worker, scene attachment and actual rendered output; record software/hardware distinction.
- [ ] Review large rejected geometry based on evidence; no open-ended conflation work.
- [x] Reconcile code with separately accepted TKT-053 changes by explicit owner authorization. Updated canonical comparison remains open.
- [ ] Owner visual and target-hardware acceptance or explicit waiver; document remaining restrictions.
- [x] Owner authorized code merge into main; do not close TKT-055 or replace accepted assets without updated validation and owner acceptance.

No full Overijssel bake, dynamic LOD, terrain, external integrations, simulation, navigation or speculative optimization authorized.
