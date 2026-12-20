# ADR-0023 — Authoritative physical building geometry resolution

**Status:** Implemented (`3dbag-v8-auth` / `plan-v4`, updated `2026-12-20`); **canonical Twente verification and owner visual acceptance pending** (`TKT-056` remains `in_progress`). Extends [ADR-0022](ADR-0022-optional-offline-3dbag-shells.md) without retiring `3dbag-v6`, `3dbag-v6-priority`, or the independent OSM-only default. No public distribution clearance.

---

## Context

`TKT-055` demonstrated that optional offline 3DBAG shells materially improve recognizability and architectural fidelity. On the owner-validated canonical nine-shard Twente study area (`overijssel-261114-8ae28196.sqlite`, `3DBAG v20250903`, `141,554` logical buildings), the experimental `3dbag-v6-priority` policy reached `128,187` imported buildings (`90.56%` count, `90.67%` OSM footprint area, `122,016` LoD `2.2`, `6,137` LoD `1.3`, `34` LoD `1.2`, `63` whole-group substitutions, `0` missing/extra logical buildings, `0` cross-shard discrepancies, `0` unpaired seam vertices).

However, `3dbag-v6`, `3dbag-v6-priority`, and the initial `3dbag-v7-auth` draft (`273661d`) still allowed OSM geometry assumptions to interfere with 3DBAG resolution:

1. `OverijsselOsmStore.ts` suppressed duplicate building tags on multipolygon outer ways during conversion without preserving structured `ref:bag` claims from `type=building` relations, outline members, multipolygons, and outer ways; `prepare.py` also marked a `ref:bag` ambiguous when repeated across a relation and its own outer way.
2. `LocalGeoJsonProvider.ts` rejected invalid OSM procedural rings or contradictory OSM `height`/`min_height` intervals *before* `BagProvider` could resolve a valid 3DBAG shell for that building.
3. `selectShell()` and `resolveAuthoritative()` still allowed OSM-derived heuristics (`implausible-overlap`, `implausible-scale`, `outside-envelope`, `multi-component`, `multi-outline-relation`, `mapped-height-mismatch`, `lod-too-coarse`) to veto a resolved 3DBAG model, and allowed overlapping procedural OSM neighbours to displace valid 3DBAG models back to procedural fallback.
4. `screen.py` (`plan-v2`) destructively overwrote both rows to `status='provider-overlap'` for any raw 3DBAG overlap `> 0.05 m²` and omitted relation-assembled footprints; `plan-v3` still inherited `prepare-v3`'s relation/outer-way `ambiguous` table without logical-owner collapsing.
5. Building entrances previously remained anchored to OSM outer wall coordinates rather than the resolved physical walls.

---

## Decision

> **When a building has a usable, unambiguously linked 3DBAG model, render that model. Its footprint, walls, height, roof, courtyards, and physical subdivisions take precedence over OSM geometry for every building class. OSM supplies logical identity, names, use, addresses, POIs, entrance identities, and relationships. Procedural OSM fills gaps where usable 3DBAG geometry is unavailable.**

| Responsibility | Authoritative source |
| --- | --- |
| Logical building existence, identity, and provenance (`sourceFeatureId`, `sourceFeatureIds`) | OSM |
| Classification, function, names, addresses, POIs, and entrance identity/semantics | OSM |
| Physical footprint, walls, roofs, courtyards, and heights (when an unambiguous valid match exists) | 3DBAG (with procedural OSM fallback) |
| Physical spatial bounds (`boundsXZ`), entrance attachment & orientation, and future collision/navigation obstacle foundation | Resolved physical geometry (`ResolvedBuildingPhysics`) |

Key architectural contracts implemented under `--3dbag-authoritative` (`3dbag-v8-auth-<sha>-<context>`, requiring `plan-v4` screening):

1. **Identity before procedural validation:**
   - `OverijsselOsmStore.ts` collects structured `_bagRefClaims` across ways, `type=building` relations, outline members, multipolygons, and outer ways **before** conversion suppresses duplicate outer tags.
   - `LocalGeoJsonProvider.ts` parses `bagRefClaims` (stripping internal `_bagRefClaims` in `cleanLegacyOsmTags()` so OSM-only output is unchanged) and defers procedural ring and `height`/`min_height` interval rejections whenever `resolveBuildingPhysics` is active, enforcing them strictly when a feature actually falls back to procedural generation.
   - `BagProvider.ts` collapses repeated identical normalized `ref:bag` claims within the same logical owner (shared `type=building` outline or `MultiPolygon` components), resolves distinct independently identified `building:part`s separately, preserves all contributing OSM IDs in `sourceFeatureIds` for picking inspection, and keeps genuine conflicting claims or distinct multi-owner duplicates explicit (`ambiguous`). Proximity-based identity matching is never used.

2. **Best usable source geometry without OSM geometry vetoes:**
   - `selectShell()` selects the highest usable detail (`LoD 2.2 -> 1.3 -> 1.2`) using genuine source validity and mesh integrity checks.
   - In `authoritative` mode, OSM height, footprint similarity (`overlapRatioMin`, `areaRatio`, IoU), centroid offset, bounding-box envelope, part arrangement, multi-component/multi-outline OSM geometry, or coarse LoD **cannot veto** a resolved 3DBAG model. OSM disagreement metrics remain recorded in audit metadata for debugging only.
   - Imported 3DBAG meshes are never stretched, translated, or deformed. No 3DBAG-exclusive buildings and no hardcoded landmark-class exceptions are introduced.

3. **Reserve 3DBAG geometry before building fallbacks & trim intruding procedural neighbours:**
   - `resolveAuthoritative()` resolves and reserves matched 3DBAG models ahead of procedural `resolveBuildings()`, emitting each matched model once with tile fragments covering its actual physical extent (`union(osmBox, bagBox)` BFS discovery).
   - Duplicate procedural hosts, absorbed parts (including enclosed elevated towers/spires), and remainders are suppressed while preserving all constituent OSM IDs (`replacedPartIds`, `replacedPartOsmNodeIds`) and keeping separate buildings and vertically disjoint open structures (`roof`, `carport`, `canopy`, `grandstand`, `shelter`) as procedural siblings.
   - When a procedural OSM fallback intrudes horizontally and vertically into a reserved 3DBAG building, the overlapping procedural polygon area is **trimmed** deterministically (`pc.difference` with hairline-spike cleanup) so the usable procedural remainder survives while the reserved 3DBAG model is never deformed or displaced.
   - Irreconcilable emitted 3DBAG-vs-3DBAG overlaps (beyond strict shared-wall cadastral slivers `<=0.5 m²`, `<=1%`, `<=0.08 m` thick, `<=0.12 m` deep) are surfaced explicitly (`reason: 'conflict'`) with **both conflicting source IDs** and fall back synchronously in an order-independent fixed-point loop.

4. **`plan-v4` screening (`scripts/3dbag/screen.py` + `logical_refs.py`):**
   - Reuses existing `prepared-v3.sqlite` with no re-download or re-prepare.
   - Recomputes and writes logical-owner `ambiguous` refs (`compute_logical_ambiguous_bag_refs`) using Union-Find collapsing across `type=building` relations, outlines, multipolygons, and outer ways so repeated claims on the same logical building are not falsely marked ambiguous.
   - Indexes `ref:bag` from multipolygon outer ways, `type=building` relations, and independent `building:part`s, expands nested relation members, preserves non-destructive `row.providerOverlaps` & `row.screenCrossings`, excludes `covered`/`indoor`/`corridor` ways from open-air at-grade crossings, and retains strict open-air infrastructure safety (`crossing-road`, `crossing-railway`, etc.).

5. **Integration contracts (`ResolvedBuildingPhysics`, passages, picking, entrances, and backward compatibility):**
   - `tunnel=building_passage` / `building:part=passage` open passages are preserved (`group:passage-preservation`).
   - Every emitted building carries `physicalGeometry: ResolvedBuildingPhysics`; `PhysicalObjectContextResolver.ts` snaps 3DBAG-hosted entrances onto outer and courtyard-hole physical walls within `4.0 m`, flagging `>4.0 m` as `unresolved_distance` and dual-wall ties (`<=0.12 m`) as `ambiguous_host`, and updates tile ownership for shifted entrances.
   - `GeometryBuilder.ts` uses resolved physical footprints/shells directly when `importedShell` is present (so invalid OSM footprints/intervals cannot drop a resolved 3DBAG building) and merges `constituentSourceIds` and `bagRefClaims` source IDs into picking metadata.
   - Independent OSM-only default, `3dbag-v6`, `3dbag-v6-priority`, disabled `--3dbag-regularize`, `OSMTILE1` v1 binary format, materials, batching, and deterministic shard decisions are preserved. Provider & cache identity are versioned to `3dbag-v8-auth-<sha>-<context>` / `plan-v4`.

---

## Consequences and limits

- **Unverified on canonical Twente data locally:** All TypeScript and pure-stdlib Python unit/integration suites pass in the Linux sandbox, but Python geospatial tests (`test_prepare.py`, `test_screen.py`), canonical nine-shard `plan-v4` re-screening, `3dbag-v8-auth` baking, `verify-regional-mosaic.ts`, matched policy comparisons, and interactive visual QA must be executed on the owner's Windows environment.
- **No automatic default promotion:** Promoting `--3dbag-authoritative` requires canonical empirical verification and explicit owner visual acceptance.
- **No gameplay or simulation:** `ResolvedBuildingPhysics` prepares a clean physical geometry boundary without introducing collision, pathfinding, dynamic LOD, or gameplay.
- **Known limits:** Buildings whose OSM `ref:bag` is missing, genuinely ambiguous/conflicting, or absent/invalid in `3DBAG v20250903` remain procedural OSM. Entrances `>4.0 m` from a shifted 3DBAG wall stay at their OSM anchor and are reported as `unresolved_distance`.

See the [implementation report and owner verification commands](../reports/tkt056-authoritative-building-geometry.md) and [TKT-056](../../tickets/TKT-056-authoritative-physical-building-geometry.md).
