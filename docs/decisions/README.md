# Architectural Decision Records (ADRs)

## Purpose of an ADR

An Architectural Decision Record (ADR) captures significant architectural, algorithmic, or structural design decisions made in this project. It documents the context, the trade-offs considered, the decision itself, and the consequences for future implementation and maintenance.

Recording ADRs prevents repeating past investigations, clarifies why specific solutions were chosen over naive alternatives, and provides an authoritative reference for human engineers and AI coding assistants.

---

## When to Create an ADR

Create a new ADR when introducing or changing:

1. **Elevation & Stacking Rules**: Changes to physical elevation baselines, layering tiers, or z-index conventions.
2. **Procedural Geometry Algorithms**: Road junction synthesis, polygon clipping, triangulation, miter clamping, or bridge ramp profiles.
3. **Data Pipeline & Topology**: How OSM nodes, ways, and relations are indexed, grouped, chained, or snapped.
4. **Scene & Resource Lifecycle**: GPU buffer disposal, instancing, or Three.js scene graph management.
5. **Camera & Projection Systems**: Coordinate conversions, camera projection mode (orthographic vs. perspective), or framing math.

---

## Updating or Superseding Decisions

- Architectural decisions must not be silently rewritten or abandoned.
- If a subsequent requirement or performance issue requires changing an accepted decision, create a new ADR that explicitly references and marks the previous ADR as `Superseded by ADR-XXXX`.
- If an ADR undergoes minor non-breaking clarification, update its status notes while preserving the historical context.

---

## Template

All ADRs must be structured using the reusable template:

- **[ADR Template (ADR-TEMPLATE.md)](ADR-TEMPLATE.md)**

---

## Index of Architectural Decisions

These ADRs span historic Goalpost 1 decisions and current regional architecture. Original decisions are preserved; later ADRs may qualify their scope. For current implementation status see [../STATUS.md](../STATUS.md).

- **[ADR-0001: Geographic Coordinates, Projection, and Local World Coordinates](ADR-0001-geographic-coordinates-and-local-projection.md)**  
  Local/live equirectangular projection (+X East, +Y Up, +Z South); offline regional tiling uses UTM EPSG:25832 as recorded in ADR-0011.

- **[ADR-0002: Boundary-Derived Road Junction Polygon Synthesis and Coplanar Overlap Resolution](ADR-0002-boundary-derived-road-junction-meshing.md)**  
  Historical, superseded road strategy: trimmed roads and explicit junction polygons. Production roads use E2+ (ADR-0010).

- **[ADR-0003: Loaded Region Boundary Clipping and Bounded Scene Sizing](ADR-0003-loaded-region-boundary-clipping.md)**  
  Strict metric bounding box clipping using Liang-Barsky line clipping and a topology-aware convex decomposition polygon fallback for concave and holed shapes.

- **[ADR-0004: Grade-Separated Infrastructure, Elevation Policy, and Bridge/Culvert Disambiguation](ADR-0004-grade-separated-infrastructure-and-elevation-policy.md)**  
  Physical clearance for bridges (`+2.850 m`) and tunnels (`-2.000 m`), approach ramp profiles ($\min(12\text{ m}, 30\%)$), abutment headwalls, and strict culvert disambiguation.

- **[ADR-0005: Source-Feature Provenance Tracking and Diagnostic Accounting](ADR-0005-source-feature-provenance-and-diagnostics.md)**  
  End-to-end feature identity preservation through merged buffer geometries via `faceRanges` binary search and exhaustive diagnostic metric counters.

- **[ADR-0006: GPU Resource Lifecycle and Deterministic Intermediate Geometry Disposal](ADR-0006-gpu-resource-lifecycle-and-disposal.md)**  
  Centralized GPU allocation tracking via `SceneResourceManager` with immediate intermediate buffer disposal and single-pass idempotent scene cleanup.

- **[ADR-0007: Isometric Orthographic Camera Framing and Region Navigation](ADR-0007-orthographic-camera-framing-and-navigation.md)**  
  Isometric orthographic camera math with projected bounds framing, 0.78 octagonal inscribed ratio, and dynamic frustum plane calculation.

- **[ADR-0008: Hybrid Railway Rendering, Multi-Interval Turnout Support, and UV-Ribbon Architecture](ADR-0008-hybrid-railway-rendering-and-uv-ribbon-architecture.md)**  
  Hybrid railway rendering architecture combining close-zoom (`> 4.5 px/m`) 3D instanced sleepers and extruded steel rails with medium/far procedural `fwidth` UV-ribbons, multi-interval turnout/parallel sleeper clipping, and `128 m x 128 m` spatial chunking.

- **[ADR-0009: Infrastructure Graph Topology, Domain Contracts, and Simplification Architecture](ADR-0009-infrastructure-graph-topology.md)**  
  OSMnx-referenced pure-TypeScript infrastructure topology graph (`RoadNetwork`, `RailwayNetwork`, `GradeTransitionRelation`, `RailwayFlatCrossingRelation`, `LevelCrossingRelation`, `GradeSeparatedCrossingRelation`), non-destructive pre-deduplication/pre-chaining `TopologySourceData` handoff, non-interstitial degree-2 simplification with per-segment provenance, and staged renderer integration plan.

- **[ADR-0010: Surface-First At-Grade Road Rendering (`E2+` / `roads: 'graph-surface'`)](ADR-0010-surface-first-road-rendering.md)**  
  Selection and completed `TKT-026` production promotion (owner-approved 2026-11-19) of surface-first rounded 2D edge-stroke buffering and priority-ordered Boolean ownership subtraction (`SurfaceFirstRoadFootprints.ts`) as the sole production at-grade road renderer, retiring Legacy and E2 (`ADR-0002` / `solveBoundaryDerivedJunctionNode`).

- **[ADR-0011: Baked Geometry Tiles, Regional Projection, and Runtime Streaming](ADR-0011-baked-tiles-and-runtime-streaming.md)**  
  Accepted implemented LOD0 offline `OSMTILE1` packs, UTM regional alignment, tile decoding/eviction, themes and provenance; clarifies the separate local/live projection.

- **[ADR-0012: Bounded Offline Shards and Manifest-Based Regional Mosaics](ADR-0012-bounded-regional-mosaics.md)**  
  Accepted pilot 4 × 4 shards, manifest rebasing, resumable baking, default candidate, bounded SQLite handles; 120-shard full Twente remains pending validation.

- **[ADR-0013: Regional Orthographic Zoom-Out Safety Policy](ADR-0013-regional-camera-zoom-policy.md)**  
  Accepted LOD0 `minZoom=0.15` guard, validated developer overrides and explicit benchmark overview; not LOD1–LOD3.

- **[ADR-0014: Spatially Accelerated Instanced Feature Picking (Mesh-Local Flat Typed-Array BVH)](ADR-0014-spatially-accelerated-instanced-feature-picking.md)**  
  Decouples instanced feature picking (`O(log N + k)`) from rendering batch granularity via a mesh-local flat typed-array 3D AABB BVH with union LOD bounds, strict hierarchy visibility rejection, exact narrow-phase `Mesh.raycast`, and deterministic disposal (`TKT-038`).

- **[ADR-0015: Uniform-Viewport Hierarchical Tile Streaming (1,024 m / 2,048 m / 4,096 m)](ADR-0015-hierarchical-tile-streaming.md)**  
  Zoom-dependent uniform-viewport resolution selection with hysteresis deadbands, lightweight non-duplicating hierarchical mosaic descriptors, shared bounded SQLite LRU handle pooling, off-scene worker preparation, atomic frame-boundary swaps, bounded multi-resolution budgets with `deferred_budget` safeguards, and active-resolution-only picking parity (`TKT-041`; extended by `ADR-0016` and `ADR-0017` as accepted foundation).

- **[ADR-0016: Frame-Budgeted Streaming, Offscreen Incremental GPU Preparation, Deferred Disposal, and Transition Critical-Path Prioritization](ADR-0016-frame-budgeted-streaming-and-incremental-gpu-prep.md)**  
  `1,536 MiB` desktop CPU budget default, shared priority-ordered per-frame streaming scheduler (`StreamingWorkloadScheduler`), public-API offscreen 1×1 `WebGLRenderTarget` incremental GPU upload (`IncrementalGpuPreparer`), bounded deferred geometry disposal (`DeferredDisposalQueue`), time-based transition debouncing (`150 ms`), destination-over-preload fetch/worker priority, 7-stage transition critical-path attribution, and optional predictive pre-warming (`TKT-041-F1`; `combined_prewarm` validated on hardware as F1 reference).

- **[ADR-0017: Decoupled Multi-Stage Streaming Pipeline, Compressed Worker Transfer, Reserved Destination Fairness, and Latency-Aware Adaptive Prewarming](ADR-0017-decoupled-streaming-pipeline-and-adaptive-prewarm.md)**  
  Accepted foundation (`TKT-041-F2` closed 2026-11-27; `f2_combined` default). Decouples HTTP retrieval from worker decoding into 8 bounded pipeline stages with immediate HTTP slot release, single-owner byte transfer, and oversized-payload (`>160 MB`) forward-progress admission; adds reserved destination slots, dynamic reprioritization, tail-tile boost, running-worker-job retention, `?compressed=1` deflate transfer + concurrent worker `DecompressionStream('deflate')`, latency-aware adaptive prewarming, and Candidate A/B/C granularity study (further uniform full-detail optimization deferred pending dual-map exploration).

- **[ADR-0018: Local Single-Resolution Streaming Baseline (`local_single_resolution`)](ADR-0018-local-single-resolution-streaming-baseline.md)**  
  Implemented, hardware-validated and owner-accepted (`TKT-042` `closed`, 2026-12-12; local GPU prep disabled by default; final granularity and zoom limits provisional). Introduces explicit single-resolution local streaming (`1,024 m` initial baseline; fixed `2,048 m`/`4,096 m` comparison supported) with zero cross-resolution switches while keeping `f2_combined` hierarchical mode runnable as reference; generalizes `1,536 MiB` CPU/BVH resource budgets, inactive LRU cache reuse, impossible-budget visible protection, physical meter margins, running-worker-job retention, single-res explicit error recovery, provisional configurable local zoom bounds (`0.25–16.0`), and opt-in `localCommitGpuPrepEnabled` (`false` by default in `local_single_res`).

- **[ADR-0019: Lightweight Regional Vector Map (`RVMAP1` + OpenLayers Canvas2D)](ADR-0019-lightweight-regional-vector-map.md)**  
  Implemented, hardware-validated and owner-accepted (`TKT-043` `closed`, 2026-12-13). Introduces a strictly offline 2D strategic planning regional vector map (`?view=regional-map`, code-split via `React.lazy`, Canvas2D—zero second WebGL context) with native `EPSG:25832` projection wired directly to `RegionalProjection.ts`, a versioned `RVMAP1` v1.2.0 SQLite pack built directly from `OverijsselOsmStore` (independent of `OSMTILE1` 3D meshes) with 8 layers across 4 zoom tiers (complete physical building representation via `buildings_major` + spatially chunked `4,096 m` `buildings_detail`), direct flat-coordinate OpenLayers decoding, adaptive chunk/feature/byte residency budgets (`10` chunks / `45,000` features / `48 MiB`), `4,000 ms` zoom-out inactive release, bounded concurrency with per-chunk abort/stale guards, explicit `nonAuthoritativeDisplayGeometry: true` provenance, and default-off decoupled synthetic operational/intelligence overlays (`isSyntheticDemo: true`).

- **[ADR-0020: Dual-Map Navigation Contract and Resource Lifecycle](ADR-0020-dual-map-navigation-and-resource-lifecycle.md)**  
  Implemented, hardware-validated, and owner-accepted (`TKT-044` `closed`, 2026-12-13; `full_release` retained as default, `bounded_warm_cache` retained as experimental opt-in alternative). Integrates Local 3D (`local_single_resolution`) and Regional 2D (`RVMAP1` + OpenLayers Canvas2D) inside `DualMapWorkspaceShell` with a single-active-renderer invariant, explicit button/`M`-key switching, origin-invariant `EPSG:25832` UTM ↔ Local 3D (`+X East, +Z South`) coordinate handoff with zero intervening tile downloads, coverage-based readiness (`ready`, `valid_empty`, `outside_coverage`, `snapshot_mismatch`, `failed`, `cancelled`), non-blocking continuous post-arrival streaming, default `full_release` outgoing-renderer disposal vs. experimental `bounded_warm_cache` raw-payload LRU, decoupled `DualMapSimulationReadinessBoundary`, and preserved standalone diagnostic/benchmark URLs.


- [ADR-0021 Local building volumes](ADR-0021-local-building-volumes.md) records the accepted TKT-051 implementation for new Local 3D bakes.

- [ADR-0022 Optional offline 3DBAG shells](ADR-0022-optional-offline-3dbag-shells.md) — feature branch implementation, pending production validation and owner acceptance.

- [ADR-0023 Authoritative physical building geometry resolution](ADR-0023-authoritative-physical-building-geometry.md) — implemented (`2026-12-19`) behind `--3dbag-authoritative` (`3dbag-v7-auth`); canonical Twente verification and owner visual acceptance pending (`TKT-056` `in_progress`).

## Decision record status convention

An ADR may be accepted for one implemented scope while a broader application remains experimental. Keep historical decisions and dates intact. For a new execution path, cross-reference earlier decisions rather than incorrectly marking them globally superseded.

