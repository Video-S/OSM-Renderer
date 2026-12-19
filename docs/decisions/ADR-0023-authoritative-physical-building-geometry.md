# ADR-0023 — Authoritative physical building geometry resolution

**Status:** Implemented on `main` (2026-12-19); **canonical Twente verification and owner visual acceptance pending** (`TKT-056` remains `in_progress`). Extends [ADR-0022](ADR-0022-optional-offline-3dbag-shells.md) without retiring `3dbag-v6`, `3dbag-v6-priority`, or the independent OSM-only default. No public distribution clearance.

---

## Context

`TKT-055` demonstrated that optional offline 3DBAG shells materially improve recognizability and architectural fidelity. On the owner-validated canonical nine-shard Twente study area (`overijssel-261114-8ae28196.sqlite`, `3DBAG v20250903`, `141,554` logical buildings), the experimental `3dbag-v6-priority` policy reached `128,187` imported buildings (`90.56%` count, `90.67%` OSM footprint area, `122,016` LoD `2.2`, `6,137` LoD `1.3`, `34` LoD `1.2`, `63` whole-group substitutions, `0` missing/extra logical buildings, `0` cross-shard discrepancies, `0` unpaired seam vertices).

However, `3dbag-v6` and `3dbag-v6-priority` still treated 3DBAG as a **post-hoc replacement** subordinate to procedural OSM assembly:

1. `resolveBuildings()` ran procedural polygon subtraction, tagging, and remainder synthesis on all buildings *before* `BagProvider.apply()` could inspect whether a valid 3DBAG shell existed.
2. Spatial discovery and shard selection were coupled to OSM footprints plus a hard `±2.0 m` envelope cap, rejecting legitimate extensions and wings (`outside-envelope`: `1,359` buildings / `99,895 m²`).
3. Landmark groups such as churches, towers, and multi-tier complexes were frequently rejected whenever any constituent `building:part` had `min_height > 0` or mapped height divergence (`group`: `40` buildings / `102,560 m²`), or when a child part carried its own distinct `ref:bag`.
4. `screen.py` (`plan-v2`) destructively overwrote both rows to `status='provider-overlap'` for any raw 3DBAG overlap `> 0.05 m²` (`786` buildings / `175,710 m²`) before knowing whether either building was even linked or emitted, and only assembled original OSM footprints from `ways` (omitting `relations` and `covered=yes`/`indoor=yes` passages), falsely vetoing large multipolygon complexes as `crossing-road` (`8` buildings / `140,664 m²`).
5. Building entrances remained anchored to OSM outer wall coordinates rather than the resolved physical walls.

---

## Decision

> **3DBAG determines the physical representation of a matched building. OSM determines its identity, meaning, and relationship to the surrounding world.**

| Responsibility | Authoritative source |
| --- | --- |
| Logical building existence, identity, and provenance (`sourceFeatureId`, `sourceFeatureIds`) | OSM |
| Classification, function, names, addresses, POIs, and entrance identity/semantics | OSM |
| Physical footprint, walls, roofs, and heights (when an unambiguous valid match exists) | 3DBAG (with procedural OSM fallback) |
| Physical spatial bounds (`boundsXZ`), entrance attachment & orientation, and future collision/navigation obstacle foundation | Resolved physical geometry (`ResolvedBuildingPhysics`) |

Key architectural contracts implemented under `--3dbag-authoritative` (`3dbag-v7-auth-<sha>-<context>`, requiring `plan-v3` screening):

1. **Authoritative resolution before procedural assembly (`WP2`):**
   - `LocalGeoJsonProvider.ts` exposes `resolveBuildingPhysics(all, runProcedural)` ahead of `resolveBuildings()`.
   - `analyzeBuildingRelationships(all)` in `BuildingVolumes.ts` performs pure, non-destructive host-to-part relationship analysis (`type=building` relations or `>=99.9%` footprint containment) with zero polygon subtraction, tag mutation, or remainder synthesis.
   - Procedural `resolveBuildings()` runs strictly on the subset of buildings not resolved from 3DBAG (and on demand for any candidate pruned during emitted-representation conflict resolution).

2. **Minimum correspondence guards, no mesh deformation (`WP3`):**
   - Footprint disagreement, centroid displacement, courtyard hole differences, and extensions beyond the former `±2.0 m` envelope are no longer rejection grounds.
   - Only anti-wrong-ID safety guards remain: `intersection > 0.05 m²`, `overlapRatioMin >= 0.20` (`implausible-overlap`), and `areaRatio >= 0.15` (`implausible-scale`), plus strict `ref:bag` uniqueness, quality, and geometry validity checks.
   - Imported 3DBAG meshes are never stretched, translated, or deformed. No proximity-based identity matching, no 3DBAG-exclusive buildings, and no hardcoded landmark-class exceptions are introduced.

3. **Complex groups, elevated towers, passages, canopies, and independent child parts (`WP3`):**
   - Ground-level parts and enclosed elevated towers/spires (`min_height > 0` within the 3DBAG outline) are absorbed into a single authoritative 3DBAG shell while preserving all constituent IDs in `replacedPartIds` (picking provenance) and `replacedPartOsmNodeIds` (entrance association).
   - Child `building:part`s carrying their own distinct valid `ref:bag` resolve independently (`isIndependentPart: true`) instead of rejecting their parent host.
   - Explicit ground-level traversable passages (`tunnel=building_passage` / `building:part=passage` overlapping the 3DBAG solid by `>0.5 m²`) fall back to procedural OSM (`group:passage-preservation`).
   - Vertically disjoint or external open canopies (`roof`, `carport`, `canopy`, `grandstand`, `shelter`) survive as procedural siblings alongside the host's 3DBAG shell.
   - Multi-tier/towered groups are guarded against flattening into a single flat LoD `1.2` box (`group:lod-too-coarse`).

4. **Physical-extent discovery and cross-shard consistency (`WP4`):**
   - `BagProvider.resolveAuthoritative()` discovers study roots and expands connected neighbour components using `union(osmBox, bagBox)` via fast primary-key SQLite extent lookup (with payload outline fallback if extent columns are absent), clamped strictly within the query context margin and `screen.py`'s `±128 m` window.
   - Envelope safety pad scales with the actual query context margin (`min(max(context - 32, 8), 64)` m) instead of a fixed `±2.0 m` cap.
   - Downstream tile slicing (`TiledStudyPipeline.ts`) and scene bounds (`LocalGeoJsonProvider.ts`) consume `physicalGeometry.boundsXZ`.

5. **Non-destructive `plan-v3` screening and emitted-representation conflict resolution (`WP5`):**
   - `scripts/3dbag/screen.py` (`plan-v3`) reuses existing `prepared-v3.sqlite` with no re-download or re-prepare.
   - Raw 3DBAG-vs-3DBAG overlaps are annotated non-destructively in `row.providerOverlaps` rather than overwriting both rows to `status='provider-overlap'`. Legacy `conservative`/`priority` modes still honour `providerOverlaps` conservatively if run on `plan-v3`.
   - Original OSM footprints are assembled from both `ways` and `relations` (`type=multipolygon` and `type=building`, including courtyard holes).
   - `covered=yes|arcade|colonnade|partial`, `indoor=yes`, and `highway=corridor|elevator|proposed|construction` are excluded from at-grade open-air crossing vetoes, while newly buried open-air roads, railways, paths, and barriers remain strictly vetoed. Structured crossing evidence is recorded in `row.screenCrossings`.
   - In `resolveAuthoritative()`, overlap resolution runs strictly among **actually emitted** representations via a synchronous, order-independent fixed-point loop. Tiny shared-wall cadastral slivers between two adjoining emitted 3DBAG buildings (`<=0.5 m²`, `<=1%` of smaller, `<=0.08 m` thick, `<=0.12 m` deep) are waived (`bag-shared-wall-sliver`); genuine 3DBAG-vs-3DBAG or 3DBAG-vs-OSM intrusions revert cleanly to procedural OSM.

6. **Uniform `ResolvedBuildingPhysics` contract and entrance attachment (`WP6`):**
   - Every emitted building (3DBAG or procedural OSM) carries `physicalGeometry: ResolvedBuildingPhysics`.
   - `PhysicalObjectContextResolver.ts` indexes resolved physical outer rings and courtyard holes plus `replacedPartOsmNodeIds`, snapping 3DBAG-hosted entrances onto the closest physical wall within `4.0 m` (updating `offsetX`, `offsetZ`, and outward-from-solid `yaw` — pointing *into* courtyards for hole walls).
   - Entrances whose resolved physical wall exceeds `4.0 m` are never teleported; they are flagged `attachmentStatus: 'unresolved_distance'`. Ambiguous dual-wall matches within `0.12 m` are flagged `ambiguous_host`.
   - Tile ownership (`GeometryBuilder.ts`) and collar filtering (`TiledStudyPipeline.ts`) use the shifted physical position for `attached_physical_wall` 3DBAG entrances. OSM-only entrance placement is unchanged.
   - Diagnostics are persisted per shard to `*.sqlite.physical-objects.json` when `--3dbag` is enabled.

7. **Preservation of existing contracts and references:**
   - Independent OSM-only default, `3dbag-v6` (`conservative`), and `3dbag-v6-priority` (`priority`) remain reproducible and selectable.
   - `--3dbag-regularize` remains disabled by default.
   - `OSMTILE1` v1 binary format, existing CityJSON cache, `prepare-v3` SQLite schema, materials, batching, picking, and provenance remain intact.

---

## Consequences and limits

- **Unverified on canonical Twente data locally:** All code and synthetic regression suites pass in the Linux sandbox, but the canonical nine-shard `plan-v3` re-screen, `--3dbag-authoritative` bake, policy comparisons, landmark recovery diff, and visual QA must be executed on the owner's Windows environment.
- **No automatic default promotion:** Promoting `--3dbag-authoritative` over `3dbag-v6` / `3dbag-v6-priority` requires canonical empirical comparison and explicit owner visual acceptance.
- **No gameplay or simulation:** `ResolvedBuildingPhysics` prepares a clean physical geometry boundary for future collision/navigation extraction; no collision, pathfinding, dynamic LOD, or gameplay is implemented.
- **Known limits:** Buildings whose OSM `ref:bag` is missing, ambiguous, duplicated, or absent/invalid in `3DBAG v20250903` remain procedural OSM. Entrances `>4.0 m` from a shifted 3DBAG wall stay at their OSM anchor and are explicitly reported as `unresolved_distance`.

See the [implementation report and owner verification commands](../reports/tkt056-authoritative-building-geometry.md) and [TKT-056](../../tickets/TKT-056-authoritative-physical-building-geometry.md).
