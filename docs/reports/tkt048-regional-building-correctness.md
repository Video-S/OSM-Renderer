# TKT-048 — Regional Building Correctness Report

> **Date:** 2026-12-14  
> **Ticket:** [`tickets/TKT-048-regional-building-correctness.md`](../../tickets/TKT-048-regional-building-correctness.md) (`status: closed` — owner accepted real Twente `v1.3.0` empirical audit & visual verification on `2026-12-14`, with explicit hardware benchmark waiver)  
> **Baseline Evidence:** [`docs/reports/tkt047-geographic-coverage-audit.md`](./tkt047-geographic-coverage-audit.md) (closed `2026-12-14`; canonical snapshot `overijssel-261114-8ae28196`, SHA-256 `8ae281964831675c89f45db6aaa3566168a224767d3313c7068ad255c5f221c0`)

---

## 1. Executive Summary & Empirical Baseline

`TKT-048` addresses findings **`F-01` through `F-04`** from the owner-accepted `TKT-047` full-Overijssel and Twente geographic coverage audit without modifying Local 3D baking/geometry, `building:part` (`F-06`), Local 3D lifecycle filtering (`F-07`), or Regional 2D zoom visibility thresholds (`F-05`: `buildings_major <= 14 m/px`, `buildings_detail <= 6 m/px`).

Empirical baseline established by the owner's `TKT-047` audit (`2026-12-14T18:58:09Z`):

| Metric | Measured Baseline |
| --- | ---: |
| Estimated logical physical buildings in canonical Overijssel | `841,857` |
| Duplicate-tagged building multipolygon outer ways (`F-01`) | `1` (`way/272583002`, Enschede) |
| Outer-only-tagged building multipolygons (`F-01`) | `0` |
| Highway + building overlap ways (`F-02`) | `0` |
| Barrier + architectural overlap ways (`F-02`) | `1` (`way/1491168737`, Enschede) |
| Building ways straddling `4,096 m` chunk boundaries in Overijssel (`F-03`) | `5,029` |
| Boundary-straddling `buildings_detail` footprints in `twente-full-v12.rvmap.sqlite` (`F-03`) | `1,954` (measured candidate count; not an independently observed disappearance count) |
| Twente `buildings_major` / `buildings_detail` features in v1.2.0 pack | `17,062` / `437,830` across `111` chunks |
| Holed Twente buildings (`F-04` topology scope) | `252` buildings (`364` holes) |

---

## 2. Implemented Changes (`F-01`–`F-04`)

### 2.1 `F-01` — Building Multipolygon Correctness (`RegionalVectorMapBuilder.ts`)

- **Relation-first building scan:** Building multipolygon relations (`type=multipolygon` or `type=boundary`) are now scanned and resolved *before* standalone building ways, collecting `suppressedBuildingOuterWayIds` strictly for building outer ways represented by a building multipolygon.
- **Outer-only tag inheritance:** When a multipolygon relation has no primary building/land/water/barrier tag of its own, physical building classification is inherited cleanly from its `outer` member ways (while respecting conflicting primary non-building relation tags via `hasConflictingPrimaryNonBuildingRelationTag`).
- **Node-ID ring stitching (`stitchWayRingsByNodeIds`):** Multi-way fragmented and reversed member ways are stitched primarily by exact OSM node IDs, falling back to coordinate matching only when node IDs are unavailable.
- **Disconnected outers & strict hole matching:** Disconnected outer rings are emitted as `MultiPolygon`, and interior holes are associated strictly with their enclosing outer ring via full-ring topology containment (`isRingEnclosedByOuterUtm`).
- **Explicit incomplete building relation handling:** Incomplete building multipolygons (missing member ways or unclosed outer/inner segments) are omitted and explicitly counted in `omittedCounts.incompleteBuildingRelationsOmitted` without silently emitting a misleading solid outer-way footprint.
- **Non-suppression of unrelated features:** Standalone features sharing geometry with another relation (e.g., a building inside a forest multipolygon `inner` hole, or a strategic `highway=tertiary` on a building multipolygon outer way) retain their independent representation.

### 2.2 `F-02` — Multi-Tag Way Classification (`RegionalVectorMapBuilder.ts`)

- Decoupled way classification so `highway=*`, `railway=*`, and `barrier=*` branches no longer short-circuit valid physical building evaluation (`classifyPhysicalBuilding`).
- Closed ways carrying both a linear/barrier role and a physical building/architectural role (e.g., `highway=tertiary + building=roof`, `highway=footway + building=roof`, `barrier=wall + man_made=tower`, `barrier=wall + amenity=shelter`) contribute cleanly to all legitimate layers while respecting OSM `area=no` and closed-ring semantics.
- Open ways and explicit `area=no` ways never generate building footprints, and no duplicate building geometry is emitted within `buildings_major` + `buildings_detail`.

### 2.3 `F-03` — Extent-Aware Chunk Discovery (`RVMAP1` v1.3.0 & `v1.2.0` Compatibility)

- **Format upgrade (`RVMAP1` schema `1.3.0`, builder `1.3.0-tkt048`):**
  - `layer_chunks` in `RegionalVectorMapSqliteStore.ts` stores conservative integer-meter UTM `EPSG:25832` bounds (`min_easting`, `min_northing`, `max_easting`, `max_northing`) computed over all geometry vertices of the chunk's features via `computeRegionalFeaturesUtmBounds` (padded outward by `±0.15 m` to cover decimeter quantization).
  - Manifest `availableChunks` emits 8-element tuples `[cx, cy, featureCount, compressedBytes, minEasting, minNorthing, maxEasting, maxNorthing]` (parsed via `parseRegionalChunkIndexTuple`).
  - Zero geometry duplication across chunks; zero arbitrary fixed viewport halo; stable OSM feature identities preserved (`osm:way:*`, `osm:relation:*`).
- **Runtime selection & eviction protection (`RegionalLayerLifecycle.ts`):**
  - `ensureForViewport` tests `viewportUtmBounds` against each chunk's conservative geometry bounds (`meta.bounds`), discovering and loading every chunk whose buildings intersect the viewport across edges, corners, and arbitrarily elongated buildings.
  - Every extent-required chunk is added to `ch.activeViewportKeys` and protected from LRU/feature/byte eviction while its bounds intersect the viewport, while preserving concurrency capping (`2`), abort/stale-response rejection, and zoom-out inactive release (`4,000 ms` grace).
- **Full `RVMAP1` `v1.2.0` read backward compatibility:**
  - `RegionalVectorMapContract.ts`, `RegionalVectorMapSqliteStore.ts` (`PRAGMA table_info(layer_chunks)`), `RegionalVectorMapHttpHandler.ts` (`X-RVMAP-Schema-Version` header), `RegionalMapProjectionOl.ts`, and `RegionalLayerLifecycle.ts` continue to open, verify, serve, decode, and stream legacy `v1.2.0` packs (falling back cleanly to nominal `4,096 m` chunk bounds for 4-element tuples).

### 2.4 `F-04` — Net-Area Tiering & Topology-Safe Building Simplification

- **Net-area tiering (`RegionalVectorMapBuilder.ts`):** Building tier (`buildings_major >= 400 m²` vs. `buildings_detail < 400 m²`) and simplification tolerance (`1.5 m` vs. `0.6 m`) are computed from **net area** (`outerArea - enclosedHolesArea`) *before* simplification.
- **Full 2D polygon topology validation & progressive fallback (`RegionalVectorMapContract.ts`):**
  - Implemented pure 2D OGC-style validation (`validateBuildingPolygonTopologyUtm`: non-degenerate outer/holes, zero outer/hole self-intersections, full-ring hole enclosure `isRingEnclosedByOuterUtm`, zero hole-hole overlap, net area `>= 1.0 m²`).
  - `simplifyBuildingRingSafelyUtm` and `simplifyBuildingPolygonSafelyUtm` progressively fall back (`tol -> 0.5*tol -> 0.25*tol -> 0`) so Douglas-Peucker simplification never introduces self-intersections, hole escapes, or discards valid source buildings. Fallbacks and unrecoverable source-topology rejections are explicitly accounted in `omittedCounts.buildingSimplificationFallbacks` and `omittedCounts.buildingTopologyRejected`.

### 2.5 `F-05` — Zoom Visibility Policy Preserved

- No zoom thresholds were changed: `buildings_major` remains active at `<= 14 m/px` and `buildings_detail` remains active at `<= 6 m/px`.

---

## 3. Reproducible Building Completeness Audit (`GeographicCoverageAudit.ts`)

- Added `auditRegionalBuildingCompleteness(indexPath, regionalMapPath, options)` and integrated it into `runGeographicCoverageAudit(...)` whenever both `sqlite_index` and `regional_2d_pack` are provided (Markdown Section `6b` + JSON `regionalBuildingCompleteness`).
- Reconciles every eligible logical building in the region's UTM query bounds (`osm:way:*` and `osm:relation:*`) against the emitted `buildings_major` + `buildings_detail` features, explicitly accounting for:
  - suppressed building multipolygon outer ways,
  - non-physical lifecycle tags,
  - open/degenerate/sliver (`< 1.0 m²`) ways,
  - incomplete building multipolygons,
  - unrecoverable source-topology rejections,
  - outside-region exclusions,
  - duplicate multipolygon outer emissions (target: `0`),
  - chunk-extent containment violations (target: `0`),
  - unexplained missing or extra building IDs (target: `0`).
- Added WGS84 `lonLat` coordinates to sampled `buildingsDetailStraddlingChunkBounds` entries so the owner can inspect exact Twente boundary sites directly.

---

## 4. Verification & Owner Closure (`2026-12-14`)

| Gate | Status | Evidence |
| --- | --- | --- |
| Targeted TKT-048 & regression test batch (`RegionalVectorMap.test.ts`, `GeographicCoverageAudit.test.ts`, `DualMapNavigationAndLifecycle.test.ts`, `OverijsselOfflineStore.test.ts`) | **Passed (synthetic/sandbox)** | `53` passed, `0` failed, `1` skipped (optional canonical PBF absent in sandbox); covers all `F-01`–`F-04` scenarios, completeness audit, edge/corner/elongated extent discovery, eviction protection, stale cancellation, and legacy `v1.2.0` pack compatibility |
| Full `npm test` | **Passed with 0 new regressions (sandbox)** | `575` passed (`+5` over TKT-047's `570`), `9` pre-existing unrelated geometry failures, `3` skipped (`587` total) |
| `npm run docs:api` | **Passed (sandbox)** | `0` errors, `5` pre-existing warnings |
| `npm run lint` & `npm run build` | **Passed (sandbox)** | `0` TypeScript/Vite build errors |
| Real Twente `v1.3.0` pack build (`twente-full-v13-tkt048.rvmap.sqlite`) | **Owner-verified (`2026-12-14`)** | Built cleanly from canonical `overijssel-261114-8ae28196.sqlite` without overwriting `twente-full-v12.rvmap.sqlite`; unchanged regional pack file size |
| Real Twente coverage & building completeness audit (`tkt048-twente-v13-audit.json` / `.md`) | **Owner-verified (`2026-12-14`)** | `454,890` expected and emitted building features (`reconciledCleanly: true`), `0` unexplained missing/extra buildings, `0` duplicate multipolygon outer emissions, `0` chunk extent violations, `76` building simplification fallbacks, `0` building topology rejections; also measured `104,769` omitted minor highway elements and `121` omitted isolated short transport features (handed off to `TKT-049`) |
| Visual verification of Twente building locations | **Owner-accepted (`2026-12-14`)** | Building correctness accepted; owner observed missing smaller roads and paths during visual testing (outside building correctness scope; addressed in [`TKT-049`](../../tickets/TKT-049-regional-road-and-path-coverage.md)) |
| Hardware Regional 2D & Dual-Map benchmark execution | **Explicitly waived by owner (`2026-12-14`)** | Owner waived further hardware benchmark execution for `TKT-048`. Recorded as an explicit waiver — **not** measured hardware performance parity. |

---

## 5. Owner Verification Procedure (Windows PowerShell)

All commands preserve the accepted baseline pack (`data/osm/regional-vector-map/twente-full-v12.rvmap.sqlite`) and accepted Local 3D mosaic (`data/osm/twente-full-1024m-foliage-fix/mosaic.json`).

### Step 1 — Build distinct Twente `RVMAP1` v1.3.0 candidate pack

```powershell
npm run osm:build-regional-map -- --preset=twente-full --index=data/osm/overijssel-261114-8ae28196.sqlite --out=data/osm/regional-vector-map/twente-full-v13-tkt048.rvmap.sqlite
```

### Step 2 — Run coverage & building completeness reconciliation audit

```powershell
npm run osm:audit-coverage -- --no-pbf --index=data/osm/overijssel-261114-8ae28196.sqlite --local-mosaic=data/osm/twente-full-1024m-foliage-fix/mosaic.json --regional-map=data/osm/regional-vector-map/twente-full-v13-tkt048.rvmap.sqlite --out-json=docs/reports/tkt048-twente-v13-audit.json --out-md=docs/reports/tkt048-twente-v13-audit.md
```

Check Section `6` and Section `6b` in `docs/reports/tkt048-twente-v13-audit.md`:
- `schemaVersion: 1.3.0`, `extentAwareChunks: true`
- `chunkExtentViolations: 0`
- `duplicateMultipolygonOuterEmissions: 0`
- `unexplainedMissingBuildings: 0`
- `unexplainedExtraBuildings: 0`
- `reconciledCleanly: true`

### Step 3 — Launch dev server with the v1.3.0 Regional pack & accepted Local 3D mosaic

```powershell
$env:OVERIJSSEL_REGIONAL_VECTOR_MAP_PATH = "data/osm/regional-vector-map/twente-full-v13-tkt048.rvmap.sqlite"
$env:OVERIJSSEL_REGIONAL_MOSAIC_PATH = "data/osm/twente-full-1024m-foliage-fix/mosaic.json"
npm run dev
```

### Step 4 — Representative Twente-only visual inspection sites

Open the Regional 2D map and inspect at local zoom (`<= 6 m/px` for `buildings_detail`, `<= 14 m/px` for `buildings_major`):

1. **Duplicate-tagged multipolygon outer (`F-01`):** `way/272583002` (`building=office`), Enschede — **`[6.891504, 52.222919]`** (confirm clean single courtyard footprint with no solid duplicate overlap).
2. **Barrier + architectural multi-tag (`F-02`):** `way/1491168737`, South Enschede — **`[6.861663, 52.180939]`** (confirm architectural footprint is rendered cleanly).
3. **Chunk-boundary straddling buildings (`F-03`):**
   - `way/53326798` (`building=retail`), Delden/Borne — **`[6.714716, 52.267082]`**
   - Additional Twente `buildings_detail` straddlers (`osm:way:272430957`, `osm:way:272431233`, `osm:way:272354598`, `osm:way:272358215` — exact WGS84 `lonLat` coordinates are printed in Section 6 of `docs/reports/tkt048-twente-v13-audit.md`).
   - Pan slowly so the building's center leaves the viewport while its overhanging portion remains visible inside the adjacent `4,096 m` chunk; confirm zero popping or disappearance across chunk edges and corners.
4. **Courtyard & complex-outline buildings (`F-04`):** Inspect representative courtyard buildings in Enschede / Hengelo centers (confirm interior courtyards remain punched cleanly with no self-intersecting spikes).

### Step 5 — Verify Regional 2D & Dual-Map hardware performance/memory parity

```powershell
npm run bench:regional-map -- --pack=data/osm/regional-vector-map/twente-full-v13-tkt048.rvmap.sqlite --viewport=1920x1080 --output=benchmarks/results/owner-tkt048-regional-v13.json --markdown=benchmarks/results/owner-tkt048-regional-v13.md
npm run bench:dual-map-lifecycle -- --mosaic=data/osm/twente-full-1024m-foliage-fix/mosaic.json --regional-pack=data/osm/regional-vector-map/twente-full-v13-tkt048.rvmap.sqlite --viewport=1920x1080 --output=benchmarks/results/owner-tkt048-dual-map-v13.json --markdown=benchmarks/results/owner-tkt048-dual-map-v13.md
```

Compare memory residency, zoom-out chunk release (`0` detail chunks remaining), and frame pacing against the accepted `TKT-043` / `TKT-044` baselines.
