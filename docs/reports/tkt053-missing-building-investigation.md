# TKT-053 — Missing Building Investigation and Correctness Remediation

- **Date:** 2026-12-18 (updated & closed 2026-12-19)
- **Ticket:** [`TKT-053`](../../tickets/TKT-053-local-3d-physical-objects-and-access-infrastructure.md) (`status: closed` on `2026-12-19` by owner acceptance)
- **Canonical reference case:** Enschede Centraal (`6.8895°E, 52.2225°N`, UTM `EPSG:25832` `E = 355840.56, N = 5787884.74`, LOD0 tile `tx_347_ty_5652`)
- **Affected canonical OSM identities:** `way/371743831` (main station building, `2,190.0279 m²`), `way/371743832` (`building:part=roof`), `way/1556412220` (`building:part`, height `23 m`), `way/371744962` (neighbouring roof structure intersecting the uncovered footprint by `~0.116 m²`)
- **Format compatibility:** Preserves `OSMTILE1` v1 binary format and `BAKE_SCHEMA_VERSION = '1.1.0'` verbatim.

---

## 1. Executive Summary

Following the owner's report that the Enschede Centraal station building (`way/371743831`) disappeared while interior paths, doors, and other physical objects remained visible—and following the revert (`8a6d4fd`) of two earlier partial attempts (`9502d8d`, `5c3e780`)—all 13 stages of the Local 3D pipeline were audited end to end from canonical SQLite ingestion through runtime scene reconstruction and camera/picking verification.

The investigation established **three concrete defects** (one primary assembly root cause, one HTTP/client cache-invalidation defect, and one Node `Buffer` pool-aliasing decode defect) and quantified the broader population of suppressed buildings across real Overijssel datasets:

1. **Stage 4 — Building-part reconciliation (`src/world/BuildingVolumes.ts`, primary root cause):** `resolveBuildings()` unconditionally deleted every parent building host participating in a `building:part` group while restricting remainder reconstruction to a narrow 10-condition special case. Across the canonical 9-shard Overijssel audit (`144` tiles, `overijssel-261114-8ae28196`), **39 of 40 incomplete building-part groups** (`> 95,000 m²` of uncovered host footprint, including Enschede Centraal `way/371743831`) were suppressed (`retained: 0`). Subtracting both member parts and overlapping non-member `building:part` footprints cleanly recovers all genuinely uncovered building footprints without introducing overlapping solid volumes.
2. **Stage 10 — Immutable HTTP & warm-cache tile URLs (`src/world/tiling/TileStreamManager.ts` vs. `src/server/tiles/tilePackHttpHandler.ts`):** The tile server serves `/api/tiles-region/:lod/:tx/:ty` with `Cache-Control: public, max-age=31536000, immutable`, while `TileStreamManager` previously fetched tiles without including `record.manifest.contentHash` in the request URL or `warmPayloadCache` key. Rebakes sharing the same `snapshotId` and `bakeSchemaVersion` could reuse stale payloads across requests or warm-cache transitions. `TileStreamManager` now appends `?v=<contentHash.slice(0, 16)>` in both `startTileFetch` and `startTileFetchAndDecode`.
3. **Stage 11 — Node `Buffer` shared-slab aliasing during binary decode (`src/world/tiling/TileBinaryCodec.ts`, `src/world/tiling/CompactTileTransport.ts`):** `ByteReader` and `CompactByteReader` used `this.bytes.slice(...).buffer`, which aliases Node's shared `Buffer` pool slab instead of copying when given a Node `Buffer` instance, risking corrupted typed-array decoding in server/CLI decoders. Both readers now normalize input bytes to a plain `Uint8Array` view.

### Explicit Verification Boundary

Neither the canonical SQLite database (`overijssel-261114-8ae28196.sqlite`) nor the owner's earlier `data/osm/tkt053-station-fix-v2/mosaic.json` candidate exists in this sandbox environment. Complete code audits and synthetic end-to-end tests of Stages 5–9 and 12–13 on Enschede Centraal-shaped geometry in tile `tx_347_ty_5652` found **zero** rendering, clipping, `geo.groups`, normal-winding, material-slot, transform, frustum, or raycast-picking defects on either the compact or legacy decode paths. Because a real-data-only anomaly in the earlier `tkt053-station-fix-v2` artifact cannot be ruled out without inspecting the owner's files directly, a reusable read-only diagnostic CLI (`scripts/inspect-missing-buildings.ts`) is included so the owner can verify the canonical SQLite source, any prior candidate, and a fresh bounded rebake locally.

---

## 2. Complete 13-Stage Pipeline Audit

| Stage | Subsystem / Files | Finding | Status |
|---|---|---|---|
| 1. Canonical OSM SQLite source | `src/server/osm/OverijsselOsmStore.ts` | Spatial index reads ways/relations and outer/inner rings cleanly; `auditRawElement` hook intact. Canonical SQLite absent in sandbox. | Audited (owner SQLite check via CLI) |
| 2. Source-to-GeoJSON conversion | `src/server/osm/OverijsselOsmStore.ts`, `src/world/LocalGeoJsonProvider.ts` | Preserves `building=*`, `building:part=*`, heights, levels, and outer-ring node IDs; strips internal `_ringNodeIds` from cleaned tags. | Verified clean |
| 3. Classification & lifecycle filtering | `src/world/FeatureCatalogue.ts`, `src/world/LocalGeoJsonProvider.ts` | `building=train_station` resolves to `buildingArchetype: 'transit'` with default height `13 m`; active station buildings are not excluded by lifecycle filters. | Verified clean |
| 4. Building part & outline reconciliation | `src/world/BuildingVolumes.ts` | **Primary root cause:** `resolveBuildings()` unconditionally dropped all grouped hosts while gating remainder recovery behind 10 narrow conditions, suppressing 39/40 incomplete hosts in the 9-shard Overijssel audit. | **Fixed & tested** |
| 5. Building volume generation | `src/world/BuildingVolumes.ts`, `src/world/BuildingRoof.ts` | Solid walls, roof slabs, and pitched roofs emit valid outward-facing geometry; generalized remainder sanitization prevents sliver rings (`< 0.05 m²`), micro-holes (`< 0.02 m²`), and invalid pitched roofs on split/holed remainders. | **Hardened & tested** |
| 6. Tile & shard assignment | `src/world/tiling/TiledStudyPipeline.ts`, `src/world/tiling/RegionalProjection.ts` | Enschede Centraal (`6.8895°E, 52.2225°N`) projects deterministically to UTM `E=355840.56, N=5787884.74` inside LOD0 tile `tx_347_ty_5652`. | Verified clean |
| 7. Mesh generation & clipping | `src/world/GeometryBuilder.ts`, `src/world/tiling/MeshBoxClipper.ts` | Per-archetype building meshes (`Buildings_arch_transit`) clip cleanly to tile bounds with finite vertices and preserved material groups. | Verified clean |
| 8. Merging, material groups & face ranges | `src/world/GeometryBuilder.ts`, `src/world/tiling/OfflineHengeloTileBaker.ts` | 100% of indexed triangles belong to valid `geometry.groups` slots; no zero-group multi-material drops observed. | Verified clean |
| 9. Serialization & compression | `src/world/tiling/TilePackContract.ts`, `src/world/tiling/TileBinaryCodec.ts` | `OSMTILE1` v1 (`BAKE_SCHEMA_VERSION = '1.1.0'`) round-trips positions, normals, indices, material groups, flags, and `featureInfos` losslessly. | Verified clean |
| 10. HTTP payload delivery & caching | `src/server/tiles/tilePackHttpHandler.ts`, `src/world/tiling/TileStreamManager.ts` | **Cache-invalidation root cause:** Server sent `Cache-Control: public, max-age=31536000, immutable` while client fetched without `contentHash`. Fixed by keying both URL and `warmPayloadCache` with `?v=<contentHash.slice(0, 16)>`. | **Fixed & tested** |
| 11. Worker decoding & compact transport | `src/world/tiling/TileDecodeWorker.ts`, `src/world/tiling/CompactTileTransport.ts`, `src/world/tiling/TileBinaryCodec.ts` | **Node `Buffer` slab-aliasing defect:** `ByteReader`/`CompactByteReader` now normalize input to a plain `Uint8Array` view before `.slice()`. Both compact and legacy paths match identically. | **Fixed & tested** |
| 12. Runtime scene reconstruction & materials | `src/world/tiling/TileSceneReconstructor.ts`, `src/world/tiling/ThemeMaterialRegistry.ts` | `Buildings_arch_transit` reconstructs with valid `MeshLambertMaterial` slots across `tactical`, `natural_daylight`, and `daylight` themes, `visible=true`, valid `tileCenter` world transform, and outward normals. | Verified clean (synthetic E2E) |
| 13. Camera, frustum & picking | `src/components/MapScene.tsx`, `src/world/GeometryBuilder.ts` | Isometric `OrthographicCamera` frustum intersects reconstructed building bounds; both top-down and isometric `Raycaster` hits resolve `way/371743831-0-remainder` via `resolveInspectedFeature`. | Verified clean (synthetic E2E) |

---

## 3. Quantified Affected Building Population

### 3.1 Canonical 9-Shard Overijssel Audit (`overijssel-261114-8ae28196`, 144 tiles)

From the owner's canonical 9-shard geographic coverage audit covering Hengelo and Enschede (`144` tiles, `90` resolved building-part groups):

- **40** of the **90** resolved building-part groups had incomplete part coverage affecting **81** components.
- Prior to remediation, only **1** incomplete parent (`way/273468923`, `2,800.74 m²`) met the legacy 10-condition fallback; the remaining **39** real buildings were suppressed with `retained: 0`, representing **`> 95,000 m²`** of missing building footprint across Hengelo and Enschede.
- Largest suppressed hosts in the 9-shard region included:
  - `relation/6268944` (`15,133.54 m²`), `relation/8795863` (`13,715.94 m²`), `relation/19190329` (`13,552.02 m²`), `way/272582959` (`9,305.54 m²`), `relation/3611485` (`8,114.90 m²`), `way/741015613` (`6,973.24 m²`), `way/272638190` (`5,123.75 m²`), `way/271013220` (`4,853.31 m²`), `relation/3635463` (`3,194.32 m²`), `way/383471172` (`2,692.58 m²`), `way/272584288` (`2,540.59 m²`), **Enschede Centraal `way/371743831`** (`2,190.03 m²` total, `1,744.68 m²` uncovered, parts `way/371743832-0` + `way/1556412220-0`), `way/272639201` (`2,077.25 m²`), `way/270585378` (`1,740.86 m²`), `way/270601737` (`1,545.65 m²`), `way/270868447` (`1,478.43 m²`), `way/273484187` (`1,293.18 m²`), `way/1412971257` (`1,073.25 m²`), plus `21` smaller buildings.

### 3.2 Real Overijssel Hengelo Scaling Extracts (`hengelo-s1`–`hengelo-s5`, Unclipped `parseGeoJson`)

Measured directly in the sandbox against `benchmarks/datasets/hengelo-scaling/hengelo-s{1..5}-*.geojson.gz` before and after remediation:

| Dataset | Buildings (Before → After) | Incomplete Groups | Retained Uncovered Area (Before → After) | Added Remainders | Triangle Impact |
|---|---:|---:|---:|---:|---|
| `hengelo-s1-250m` | `68 → 68` | `0` | `0 → 0 m²` | `+0` | `+0` |
| `hengelo-s2-500m` | `253 → 254` | `1` (`way/436990717`, `12,447.64 m²`) | `0 → 8,468.42 m²` | `+1` | Bounded |
| `hengelo-s3-1km` | `1,613 → 1,614` | `1` (`way/436990717`) | `0 → 481.62 m²` | `+1` | Bounded |
| `hengelo-s4-2km` | `12,667 → 12,673` | `3` of `5` groups | `0 → 1,867.05 m²` | `+6` | `+216` / `334,014` tris |
| `hengelo-s5-4km` | `35,555 → 35,561` | `3` of `6` groups | `0 → 1,867.28 m²` | `+6` | **`+216` / `863,236` tris (`+0.025%`)** |

Per-group breakdown on `hengelo-s5-4km`:
- **`way/1412971257`** (`1,263.15 m²` area, `1,071.58 m²` uncovered by member parts): subtracting external/orphan overlapping `building:part` footprints cleanly excluded `~977.30 m²` already covered by neighbouring parts and retained **`94.28 m²`** across 4 non-overlapping remainder pieces (matching the `~95 m²` estimate recorded in the TKT-051 report).
- **`way/273484187`** (`1,466.41 m²` area, `1,291.32 m²` uncovered): retained **`1,291.32 m²`** (`1` remainder).
- **`way/436990717`** (`12,449.16 m²` area, `481.71 m²` uncovered): retained **`481.68 m²`** (`1` remainder; `0.03 m²` sliver cleanly discarded).

---

## 4. Implemented Remediations & Diagnostic Tooling

### 4.1 Generalized Incomplete-Building Remainder Reconstruction (`src/world/BuildingVolumes.ts`)

- Replaced the narrow 10-condition remainder gate in `resolveBuildings()` with general host-remainder recovery for every incomplete non-roof-only building host (`uncoveredArea > 0.05 m²`).
- Subtracts **both** member `building:part` footprints **and** any overlapping non-member/orphan `building:part` footprints (bbox-prefiltered) so neighbouring canopies or cross-referenced parts (such as `way/371744962`'s `~0.116 m²` intersection at Enschede Centraal or external parts over `way/1412971257`) never cause either overlapping solid volumes or whole-building rejection.
- Sanitizes each clipped remainder via `cleanRing` and `sanitizeRemainderPolygon` (dropping outer rings `< 0.05 m²` and micro-holes `< 0.02 m²`), clears `fullFootprint: undefined`, safely recomputes pitched `roofPlan` only on single-piece hole-free remainders (flattening split or holed pitched remainders rather than mis-extruding ridges across voids), and assigns deterministic IDs (`${hostId}-remainder`, `${hostId}-remainder-1`, ...).
- Preserves existing behavior for complete part breakdowns (`uncoveredArea <= 0.05 m²`, zero remainders) and open roof-only hosts (`isRoofOnly`, zero remainders).

### 4.2 Content-Hashed Tile URLs & Warm-Cache Invalidation (`src/world/tiling/TileStreamManager.ts`)

- Added `buildTileFetchUrl(record, useCompressed)` appending `v=<record.manifest.contentHash.slice(0, 16)>` to tile fetch URLs in both `startTileFetch` and `startTileFetchAndDecode`, and keyed `warmPayloadCache` by the versioned URL.
- Guarantees immediate invalidation across browser HTTP caches (`Cache-Control: public, max-age=31536000, immutable`) and in-memory warm caches whenever a tile is rebaked with changed geometry under the same `snapshotId` and `bakeSchemaVersion`.

### 4.3 Node `Buffer` Slab-Safe Binary Readers (`src/world/tiling/TileBinaryCodec.ts`, `src/world/tiling/CompactTileTransport.ts`)

- Normalized `this.bytes = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)` in both `ByteReader` and `CompactByteReader` so `this.bytes.slice(...).buffer` always returns a standalone tightly-sized `ArrayBuffer`, even when invoked with a pooled Node `Buffer`.

### 4.4 Reusable Read-Only Diagnostic CLI (`scripts/inspect-missing-buildings.ts`)

- Strictly read-only inspection tool supporting `--index-path`, `--mosaic`, `--lon`, `--lat`, `--radius`, `--tile`, `--ids`, and `--json-out` (defaulting to Enschede Centraal `6.8895, 52.2225` and the four station source IDs).
- Traces Stages 1–7 directly from an OSM SQLite index (`OverijsselOsmStore` → `LocalGeoJsonProvider` → `GeometryBuilder`) and Stages 9–13 directly from a baked regional mosaic (`mosaic.json` → shard SQLite → `decodeTileBinaryCompact` & `decodeTileBinary` → `reconstructTileSceneFromDecoded`), auditing `geo.groups` coverage, zero-group multi-material anomalies, material colors across themes, outward winding/normal alignment, tile-local/world/UTM/WGS84 bounds, isometric `OrthographicCamera` frustum visibility, and top-down + isometric raycast picking (`resolveInspectedFeature`).

---

## 5. Sandbox Verification Results (2026-12-18)

### 5.1 Automated Tests

- **New regression suite (`src/world/MissingBuildingRemediation.test.ts`):** 5/5 passing covering:
  1. Enschede Centraal-shaped assembly with `0.116 m²` neighbouring canopy overlap (`way/371744962`) confirming `way/371743831-0-remainder` emission and zero overlap.
  2. Multi-piece, courtyard/holed, pitched, complete-breakdown, and open roof-only host edge cases.
  3. Full Stages 1–13 end-to-end bake, decode (compact & legacy), scene reconstruction, frustum, raycast picking, and `inspect-missing-buildings.ts` CLI smoke verification.
  4. Node `Buffer` shared pool-slab decode safety in both `decodeTileBinary` and `decodeTileBinaryCompact`.
  5. `TileStreamManager` `?v=<contentHash>` URL versioning and `warmPayloadCache` invalidation across rebakes.
- **Targeted 11-suite regression run:**
  ```bash
  node --import tsx --test --test-concurrency=1 --test-force-exit \
    src/world/BuildingVolumes.test.ts \
    src/world/BuildingReview.test.ts \
    src/world/BuildingBatching.test.ts \
    src/world/MissingBuildingRemediation.test.ts \
    src/world/LocalPhysicalObjects.test.ts \
    src/world/TilingM1bCodecAndRegistry.test.ts \
    src/world/TilingM1bBakeAndVerify.test.ts \
    src/world/TilingRegionalMosaic.test.ts \
    src/world/TilingM2aStreaming.test.ts \
    src/world/NonBlockingTilePreparation.test.ts \
    src/world/RegionalMosaicIdentityAndZoomPolicy.test.ts
  ```
  - **2026-12-19 vertical-overlap guard & elevated-group diagnostics update:** Added `effectiveVerticalInterval` / `verticallyOverlaps` in `src/world/BuildingVolumes.ts` so strictly vertically disjoint elevated structures, canopies, and external skybridges are never subtracted from building geometry underneath (while preserving accepted TKT-051 vertically overlapping open undersides), and added `elevatedGroupSummary` / `elevatedGroups` diagnostics in `LocalBuildingAudit.ts`, `GeographicCoverageAudit.ts`, and `scripts/inspect-missing-buildings.ts`.
  - **12-suite targeted regression result (`2026-12-19`, including `MissingBuildingRemediation.test.ts` `6/6` and `GeographicCoverageAudit.test.ts` `3/3`):** **72 passed, 0 failed, 1 skipped** (canonical 8×8 Hengelo SQLite test skipped because offline `data/osm/` SQLite is absent in sandbox).
- **Updated existing expectations:** `src/world/BuildingReview.test.ts`, `src/world/BuildingVolumes.test.ts`, `src/world/GeographicCoverageAudit.test.ts`, and `src/world/TilingM1bBakeAndVerify.test.ts` updated for the generalized remainder contract.
- **TypeScript & production build:** `npm run lint` (`tsc --noEmit`) and `npm run build` (`vite build`) verified clean.

---

## 6. Canonical Nine-Shard Owner Validation & Closure (2026-12-19)

`TKT-053` was **formally closed on `2026-12-19`** following owner validation of the matched 9-shard Overijssel candidate (`overijssel-261114-8ae28196`, `144/144` tiles) against the accepted `TKT-052` baseline:

| Metric | Result |
|---|---:|
| Tiles audited | `144/144` |
| Incomplete groups retaining geometry | `38/40` |
| Total retained remainder footprint | `68,764 m²` |
| Building volumes | `141,765 → 141,867` |
| Building triangle increase | `+0.15%` |
| Total decoded triangle increase | `+1.72%` |
| Compressed storage increase | `+7.11%` |
| Unexplained physical object losses | `0` |

The owner-provided `audit.json` identifies the accepted mosaic as `data/osm/tkt053-candidate-v2/mosaic.json` (12 × 12 tiles, nine shards); `cost-vs-tkt052.json` matches all 144 tiles, with no different shard origins. The audit records 103 retained remainder volumes and 68,763.85 m² total retained area, of which 1,744.68 m² is the station remainder. The two zero-retained incomplete groups have overlapping external parts; this does not prove wall/roof completeness. Physical objects reconcile 16,886 rendered source identities, with zero pre-GeoJSON drops, zero unexplained losses and zero duplicate point-object tiles. The separate verifier log and station-specific end-to-end inspection JSON were not supplied to the integrating agent; no independent canonical rebake or hardware benchmark is claimed. TKT-055 still excludes complex building groups until its eligibility policy is safely refined.

### Owner Visual QA & Known Limitation

- Enschede Centraal (`way/371743831`) has **substantially improved**, but still exhibits **missing walls and partial roof geometry** under procedural OSM reconstruction.
- The owner accepts this limitation for `TKT-053` closure; further station-specific procedural reconstruction is not a prerequisite for closing `TKT-053`.

### Reproducible Reference Commands (Windows PowerShell)

### Step 1 — Read-only inspection of canonical SQLite and (optional) previous `tkt053-station-fix-v2` candidate

```powershell
# Inspect canonical SQLite (Stages 1-7) and optional existing mosaic (Stages 9-13)
npx tsx scripts/inspect-missing-buildings.ts `
  --index-path=data/osm/overijssel-261114-8ae28196.sqlite `
  --mosaic=data/osm/tkt053-station-fix-v2/mosaic.json `
  --lon=6.8895 --lat=52.2225 --radius=300 `
  --json-out=artifacts/tkt053-station-v2-inspect.json
```

*(Omit `--mosaic=...` if `tkt053-station-fix-v2` is no longer on disk.)*

### Step 2 — Fresh bounded 4×4 rebake around Enschede Centraal (`data/osm/tkt053-building-fix-candidate`)

```powershell
npx tsx scripts/bake-regional-pilot.ts `
  --index-path=data/osm/overijssel-261114-8ae28196.sqlite `
  --out-dir=data/osm/tkt053-building-fix-candidate `
  --cols=4 --rows=4 --shard-dimension=4 `
  --center-lon=6.8895 --center-lat=52.2225 `
  --force

npx tsx scripts/verify-regional-mosaic.ts `
  --index=data/osm/tkt053-building-fix-candidate/mosaic.json
```

### Step 3 — Read-only inspection of the fresh candidate and visual QA in the viewer

```powershell
npx tsx scripts/inspect-missing-buildings.ts `
  --index-path=data/osm/overijssel-261114-8ae28196.sqlite `
  --mosaic=data/osm/tkt053-building-fix-candidate/mosaic.json `
  --lon=6.8895 --lat=52.2225 --radius=300 `
  --json-out=artifacts/tkt053-building-fix-candidate-inspect.json

# Launch server pointed explicitly at the fresh candidate mosaic
$env:OVERIJSSEL_REGIONAL_MOSAIC_PATH = "data/osm/tkt053-building-fix-candidate/mosaic.json"
npm run dev
```

Confirm in the viewer at Enschede Centraal (`tx_347_ty_5652`) and additional incomplete-part buildings in Hengelo/Enschede that:
- `way/371743831-0-remainder` renders visibly as a solid transit station building alongside `way/371743832`, `way/1556412220`, and `way/371744962` with no overlap artifacts,
- clicking the station resolves the building in the Inspector, and
- matched 9-shard rebuild / visual QA meets acceptance before closing `TKT-053`.
