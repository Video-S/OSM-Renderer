# Geometry and Rendering Rules

## 1. Physical Elevation Policy & Stacking Conventions

The 3D map viewer enforces a single, authoritative, physically grounded elevation model defined in `src/world/ElevationPolicy.ts`.

### Core Architectural Principles
1. **Separation of 2D Semantic Ownership and 3D Physical Elevation**:
   - Mutually exclusive ground-cover fills (land-use, subzoning, parks, paved lots, sports pitches) are resolved in 2D via batch MultiPolygon Boolean subtraction (`polygon-clipping`). Because their footprints are strictly disjoint, all ground-cover surfaces share a single flush elevation plane (`GROUND_COVER_SURFACE = +0.025 m`), producing seamless 0.0 mm flush boundaries without z-fighting.
2. **Uniform At-Grade Road Baseline (`ROAD_SURFACE = +0.050 m`)**:
   - All ordinary at-grade roads, residential streets, footpaths, and cycleways share the agreed physical elevation baseline of **`+0.050 m`**.
   - Ordinary roads of different classes (`primary`, `residential`, `footway`, `cycleway`) **never** receive arbitrary physical elevation tiers or feature-ID micro-offsets. Micro-offsets conceal defects rather than fixing them and create stepped seams at intersections.
   - Coplanar road overlaps at intersections are eliminated geometrically in 2D via boundary-derived junction meshing and Boolean carriageway subtraction.
3. **Multi-Tiered Surface Constants**:

| Physical Layer | Elevation (Y) | Description |
| :--- | :--- | :--- |
| `WATER_BOTTOM` | `-0.040 m` | Depression bed for lakes, rivers, and canals |
| `GROUND` | `-0.015 m` | Base canvas plane beneath all mapped ground cover |
| `LANDUSE` | `-0.005 m` | Substrate reference plane |
| `WATER_SURFACE` | `+0.015 m` | Water surface level within carved ground cutouts |
| `GROUND_COVER_SURFACE` | `+0.025 m` | Uniform flush ground plane for parks, grass, land-use, and paved lots |
| `PARKING_SPACE_SURFACE`| `+0.028 m` | Mapped individual parking stall decal (+3 mm above host lot) |
| `PARKING_MARKINGS` | `+0.029 m` | Unioned painted stall stripes (+4 mm above host lot) |
| `PITCH_MARKINGS` | `+0.029 m` | Unioned white sports pitch lines (+4 mm above host pitch) |
| **`ROAD_SURFACE`** | **`+0.050 m`** | **Agreed baseline for all ordinary at-grade roads and paths** |
| `RAILWAY_BALLAST` | `+0.060 m` | Crushed stone railway ballast bed (+10 mm above road grade) |
| `RAILWAY_SLEEPERS` | `+0.072 m` | Perpendicular wooden/concrete cross-ties |
| `RAILWAY_RAILS` | `+0.085 m` | Twin steel rail extrusions |
| **`BRIDGE_ROAD_DECK`** | **`+2.850 m`** | Standard layer-1 bridge road deck (`ROAD_SURFACE + 2.8 m`) |
| **`TUNNEL_DEPTH`** | **`-2.000 m`** | Subterranean corridor floor for underground ways |

---

## 2. Road Ribbons & Boundary-Derived Junction Meshing

Roads are generated in `src/world/GeometryBuilder.ts` through a multi-stage procedural meshing pipeline:

```
[OSM Road Centerlines] 
       │
       ▼
1. Detect Topological Junctions (TopologicalNodeIndex)
       │
       ▼
2. Calculate Per-Road Trim Distances (Half-width of widest intersecting road / sin(θ))
       │
       ▼
3. Trim Incoming Road Polyline Ends (trimPolylineByArcLength)
       │
       ▼
4. Generate Trimmed Road Ribbons with Orthogonal Portals (generateRoadRibbon)
       │
       ▼
5. Collect Portal Boundary Edges & Synthesize Coplanar Junction Polygon
       │
       ▼
6. Apply Miter Clamping on Acute Turns (Limit = 2.0x width)
```

### Road Ribbon Construction (`generateRoadRibbon`)
- Takes a centerline polyline and road width.
- Computes tangent vectors between consecutive points and perpendicular normal vectors `(-tz, tx)` in the horizontal $XZ$ plane.
- Clamps miter lengths on sharp corners to prevent acute spikes (`miterScale <= 2.0`).
- Generates orthogonal end portals connecting left and right ribbon edges where roads meet junctions, preventing jagged diagonal seams.

### Boundary-Derived Junction Polygon Meshing
- Ordinary intersections are not formed by blindly stacking overlapping road ribbons.
- When $N \ge 2$ roads meet at a topological node, incoming road ribbons are trimmed back along their arc length based on the intersection envelope.
- The junction polygon is synthesized directly from the ordered boundary vertices of the connecting road portals.
- The resulting flat polygon sits exactly at `ROAD_SURFACE = 0.050 m` with zero gap and zero positive-area overlap.

---

## 3. 2D Path vs. Carriageway Boolean Clipping

When non-vehicular paths (`footway`, `cycleway`, `path`) cross or run alongside vehicular carriageways (`motorway`, `primary`, `secondary`, `residential`):
- The 2D outline of vehicular carriageways is subtracted from the path ribbon geometry using `polygonClipping.difference()`.
- If Boolean clipping fails on degenerate input, the system records a diagnostic error (`degenerate_path_clipping_failure`) and drops the overlapping segment rather than silently falling back to a duplicate coplanar surface.

---

## 4. Building Footprints, Holes, Extrusion & Material-Group Batching

Buildings are synthesized in Stage 9 of `GeometryBuilder.ts`:
1. **Footprint & Hole Extraction**: Outer boundary rings and interior hole rings (e.g., open-air courtyards, lightwells) are extracted from GeoJSON Polygons/MultiPolygons.
2. **Region-Boundary Clipping**: Intersecting buildings are clipped against `[-clipRadius, +clipRadius]` using `clipPolygonRingsToBox()`.
3. **Vertical Prism Extrusion & Open-Air Roof Structures**:
   - Solid footprints with optional interior holes are extruded via `THREE.ExtrudeGeometry` (with bevels controlled by `bevelEnabled`), rotated `-Math.PI / 2` into XZ world space, and elevated to `min_height` when present.
   - Open-air canopies (`building=roof`, `carport`, `canopy`, `grandstand`, `shelter`) generate an elevated roof slab with ground-level cylindrical support columns (`generateOpenAirRoofWithPillars`).
4. **Height Resolution**:
   - Explicit `height` tag in meters.
   - Estimated from `building:levels` tag: $\text{height} = \text{levels} \times 3.2\text{ m}$.
   - Fallback: `defaultBuildingHeight = 12.0 m`.
5. **Material-Group Consolidation (`mergeBuildingItemsByMaterial` — `TKT-023`)**:
   - Buildings are bucketed by visual material family (`default`, `landmark`, `arch_industrial`, `arch_commercial`, `arch_civic`, `arch_religious`, `arch_transit`, `arch_historic`), with each bucket mesh (`Buildings_${bucketKey}`) using a 2-element `[roofMat, wallMat]` material array and `castShadow = receiveShadow = true`.
   - Rather than interleaving individual buildings' groups (`2–3` groups per building), `mergeBuildingItemsByMaterial()` packs non-indexed triangle buffers contiguously by sorted `materialIndex` (all roof/cap triangles followed by all wall/bevel/pillar triangles), emitting at most **one `BufferGeometry` group per active material slot** (`<= 2` groups per bucket mesh) while rebuilding contiguous ascending `faceRanges` across all material blocks so `resolveInspectedFeature()` continues resolving every roof, bevel, wall, and pillar triangle back to its individual OSM feature.

---

## 5. Grade-Separated Bridges & Approach Ramps

Bridges are constructed via `src/world/BridgeAndTunnelBuilder.ts`:
- **Deck Elevation**: Elevated road decks sit at `ROAD_SURFACE + BRIDGE_BASE_CLEARANCE = 2.850 m` for layer 1 (`+1.4 m` per additional layer).
- **Approach Ramp Profiles (`buildBridgeProfile3D`)**:
  - Transition length: $\min(12.0\text{ m}, 30\% \text{ of span})$.
  - Central deck clearance: At least $40\%$ (`MIN_CENTRAL_DECK_FRACTION = 0.40`) of the bridge length remains flat at full clearance height over crossed roads or water bodies.
- **Short Bridge Handling**:
  - Bridges shorter than $5.0\text{ m}$ (`MIN_RAMPED_BRIDGE_SPAN_METERS`) use vertical abutment headwalls (`rampMode = 'abutment_headwall'`) at full `2.850 m` elevation to maintain underpass clearance.
  - Short bridges over water or roads are **never** reclassified as at-grade culverts based solely on length.
- **Substructure & Parapets**:
  - Vertical concrete pier pillars are generated under the deck at span intervals.
  - Protective parapets/guardrails rise `+0.85 m` along outer deck edges.

---

## 6. Subterranean Tunnels, Semantic Placement Classification & 3D Portals (`M2.3-E4-T` / `TKT-014`)

Semantic vertical placement and enclosure are classified by `classifyInfrastructurePlacement` (`src/world/InfrastructurePlacementClassifier.ts`) independently of 3D mesh generation:
- **Semantic Placement Categories (`InfrastructurePlacementKind`)**:
  - `surface_open`: Ordinary open-air surface ways (`layer = 0`, `tunnel=no`, culverts on roads/railways, `railway=subway` without underground tags, and `layer < 0` ways without physical tunnel/underground tags, where `verticalRelation = 'relative_layer_only'`).
  - `elevated`: Bridges, viaducts, and positive-layer elevated structures (`bridge=*` or `layer > 0`).
  - `open_cutting`: Open depressed excavations (`cutting=yes|left|right|both`, `embankment=cutting`), rendered as open surface infrastructure.
  - `covered_passage`: Covered surface ways (`covered=yes|arcade|colonnade|booth`, `tunnel=building_passage|passage|corridor|avalanche_protector|covered|gallery`), rendered at-grade on the surface rather than subterranean.
  - `underground_tunnel`: Confirmed subterranean tunnels (`tunnel=yes|railway|underpass|subway` or `location=underground|underwater`).
  - `unknown_or_conflicting`: Contradictory vertical tags (`bridge=yes` + `tunnel=yes`, `tunnel=yes` + `layer > 0`, `bridge=yes` + `layer < 0`, `tunnel=no` + `location=underground`, or unrecognized `tunnel=*` values), which never generate speculative underground geometry or portals.
- **Subterranean Depth**: Floor sits at `TUNNEL_DEPTH = -2.000 m` ($-1.0\text{ m}$ per additional negative layer below $-1$).
- **Scaled 3D Entrance Portals (`generateTunnelPortalAndTraceGeometries`)**:
  - Portal opening width, arch clearance height, lintel/pillar thickness, coping collar, and splayed wing walls scale with road width, railway type (`rail`, `subway`, `light_rail`, `tram`, vehicular road, footway/cycleway), and `maxheight=*` when tagged.
  - In graph mode, portals are emitted only at confirmed grade transitions (`confirmed_transition`) or valid unclipped standalone entrances (`intentionally_standalone`), and suppressed at internal multi-segment tunnel continuations (`confirmed_elevated_continuation`), clipped tile boundaries (`boundary_clipped_continuation`), and unresolved endpoints (`unresolved_connection`).
- **Short Portal Entrance Transitions & Continuous 3D Underground Geometry (`buildTunnelUndergroundProfile3D`)**:
  - At justified portal entrances, a short threshold transition slopes from surface elevation (`+0.050 m` road / `+0.060 m` railway ballast) inside the portal opening down to subterranean depth (`-2.000 m`), remaining strictly within the mapped tunnel segment.
  - Continuous 3D underground road ribbons (`Tunnel_Underground_Roads`) and 3D underground railway ballast, sleepers, and twin steel rails (`Tunnel_Underground_Railway_Ballast`, `Tunnel_Underground_Railway_Sleepers`, `Tunnel_Underground_Railway_Rails`) are generated along the subterranean profile while preserving continuous planar surface ground-cover overhead.
- **Surface Traces**: Dashed, translucent surface indicator lines (`Tunnel_Underground_Trace` / `Railway_Tunnel_Traces`) indicate underground route alignment.

---

## 7. Railways

Railways are synthesized via the modular railway rendering subsystem (`src/world/infrastructure/railways/RailwayGeometryBuilder.ts`, `src/world/infrastructure/railways/RailwayTopology.ts`, `src/world/infrastructure/rendering/UvRibbonBuilder.ts`, and `src/world/infrastructure/rendering/InfrastructureShaderChunks.ts`) using the **Hybrid Close-Zoom 3D + Medium/Far Procedural UV-Ribbon Architecture** (`ADR-0008`):

- **Canonical Dimensions (`RAILWAY_DIMENSION_SPEC`)**:
  - Standard clear inner gauge: `1.435 m` (`0.20 m` visual rail width; `1.635 m` rail center-to-center spacing; `0.16 m` visual rail width for tramways).
  - Standard ballast width: `3.45 m` (`2.60 m` for tram/light-rail; `1.80 m` for miniature/narrow-gauge).
  - Standard sleeper dimensions: `2.55 m` width (`2.20 m` tram), `0.26 m` longitudinal thickness, `0.09 m` height, spaced at `0.725 m` close-zoom intervals (`1.45 m` procedural medium/far period).
- **Physical Vertical Stacking (`ElevationPolicy`)**:
  - **Ballast Bed (`Railway_Ballast`)**: Crushed-stone UV-ribbon bed at `RAILWAY_BASE = +0.060 m` (`renderOrder = 14`, `polygonOffset: -3.0`).
  - **Cross-Tie Sleepers (`Railway_Sleepers` / `Railway_Sleepers_3D`)**: Sleeper zone at `+0.072 m` (`+0.012 m` step above ballast, `renderOrder = 15`, `polygonOffset: -3.5`).
  - **Twin Steel Rails (`Railway_Rails` / `Railway_Rails_3D`)**: Steel rails at `+0.085 m` (`+0.025 m` above ballast, `renderOrder = 16`, `polygonOffset: -4.0`).

### Hybrid Zoom-Based LOD & Derivative-Filtered Shaders
1. **Close Zoom (`cameraZoom > 4.5 CSS px/m`)**:
   - Enables `Railway_Sleepers_3D` (`THREE.InstancedMesh` 3D sleeper/bearer boxes) and `Railway_Rails_3D` (3D extruded twin steel rail ribbons with `0.11 m` vertical profile height).
   - At genuine turnout toes (`hasSwitchAtStart` / `hasSwitchAtEnd`), inner diverging switch blades smoothly taper in width from `0.32` to `1.0` over `4.2 m` while colinear chained ways maintain full `1.0` rail width.
2. **Medium & Overview Zoom (`cameraZoom <= 4.5 CSS px/m`)**:
   - Switches visibility to `Railway_Sleepers` and `Railway_Rails` flat continuous UV-ribbons (`u = continuousArcLengthMeters`, `v = signedLateralOffsetMeters`).
   - `configureProceduralSleeperMaterial` and `configureProceduralRailMaterial` (`InfrastructureShaderChunks.ts`) apply screen-space `fwidth` analytic box-filtering and energy-conserving coverage attenuation (`1.0 / sqrt(coverageBoost)`) so converging tracks neither shimmer at sub-pixel zoom nor bloom in luminance at station throats.

### Topological Phase Propagation, Shared Turnout Bearers & Multi-Interval Clipping
1. **Mainline-First Ordering & Continuous Phase Chaining (`RailwayTopology.ts`)**:
   - `sortRailwaysMainlineFirst` prioritizes continuous through-tracks (`branchCount = 0`) ahead of single-ended turnouts (`branchCount = 1`) and crossovers (`branchCount = 2`).
   - `computeContinuousTrackPhases` propagates cumulative arc-length phase (`uOffsetMeters`) across colinear way joints so chained short OSM ways (`< 1.2 m`) receive uninterrupted sleeper placement.
2. **Two-Pass Sleeper Placement & Explicit Track Association (`supportedTrackIds`)**:
   - `HostTrackSpatialIndex` indexes track segments in an `8 m x 8 m` uniform spatial grid.
   - **Pass 1 (Mainlines & Shared Turnout Bearers)**: Along genuine turnout throats identified by `isTurnoutThroatPair` (shared topological switch node or minimum polyline approach `< 0.55 m` at shallow angle `cosAngle > 0.86`), sleepers elongate laterally (`[uMin, uMax]`, up to `4.90 m`) into shared timber turnout bearers supporting both tracks and recording both track indices in `supportedTrackIds`.
   - **Pass 2 (Branching & Parallel Tracks)**: Candidate sleepers check `existing.supportedTrackIds.has(trackIdx)` before treating an overlapping bearer as support for the current track. Closely spaced independent parallel tracks (`2.1 m–2.5 m` centerline separation) clamp their lateral extent symmetrically at the inter-track midpoint (`0.5 * centerDist - 0.02 m`) and clip remaining foreign overlaps via `subtractIntervalFromList`, preserving both left and right sleeper segments around diamond crossings with zero 2D OBB overlaps.
3. **Static Spatial Chunking (`128 m x 128 m`) & Adaptive Bridge Sampling**:
   - Railway sub-layers are partitioned into `128 m x 128 m` spatial chunk meshes inside their respective layer groups (`Railway_Ballast`, `Railway_Sleepers`, `Railway_Rails`, `Railway_Sleepers_3D`, `Railway_Rails_3D`) while exposing aggregated `faceRanges` and `instanceInfos` on the layer group for raycast inspection.

---

## 8. Geometry Validation & Z-Fighting Elimination

Z-fighting is audited programmatically by `src/world/ZFightingValidator.ts`:
- **Positive-Area Overlap Detection**: Triangle pairs sharing coplanar elevations are projected to 2D; overlapping intersections $> 0.05\text{ m²}$ are flagged as conflicts.
- **Same-Feature Self-Overlap Check**: Detects self-intersecting loops or overlapping quads within single road ribbons.
- **Junction Portal Continuity**: Compares the boundary edges of trimmed roads against the synthesized junction polygon boundary; gaps $> 0.02\text{ m}$ are flagged as defects.
- **Depth Bias (`polygonOffset`)**: Material depth offsets (`DEPTH_OFFSET_CONFIG`) provide secondary hardware depth buffer separation for intentional overlays (decals, markings) without substituting for geometric clipping.

---

## 9. Resource Lifecycle & GPU Memory Management

- **BufferGeometry Merging (`mergeWithFaceRanges` & `mergeBuildingItemsByMaterial`)**: Non-building layers batch same-material meshes via `mergeWithFaceRanges()`, while multi-material building buckets consolidate triangles contiguously by `materialIndex` via `mergeBuildingItemsByMaterial()` (`<= 2` WebGL groups per bucket instead of `O(buildings)` interleaved draw calls).
- **Face Feature Range Tracking (`faceRanges`)**: Merged geometries maintain monotonically ordered triangle face ranges (`startFace .. endFace`) mapping `faceIndex` back to `InspectableFeatureInfo` via binary search in `resolveInspectedFeature()`.
- **BVH-Accelerated Raycasting (`SceneResourceManager.enableMeshBvh` / `enableGroupBvh`, `TKT-024`)**: Static scene meshes construct an indirect `MeshBVH` (`{ indirect: true }`, `three-mesh-bvh`) once at geometry build time and attach `acceleratedRaycast` (`raycaster.firstHitOnly = true`), preserving original triangle indices (`0 .. triCount - 1`), `geometry.index`, and `geometry.groups` while accelerating full-scene hover/click raycasting on `2 × 2 km` extracts from `61.2 ms` to `0.69 ms` (`0.021 ms` on `708,440` building triangles).
- **Immediate Intermediate Disposal**: Temporary geometries created during intermediate extrusion, non-indexed normalization, and Boolean clipping are tracked by `SceneResourceManager.registerGeometry()` and immediately freed via `releaseIntermediateGeometry()`.
- **Idempotent Cleanup**: `BuiltSceneGeometry.dispose()` disposes all GPU buffers, index arrays, `MeshBVH` acceleration structures (`boundsTree`), materials, and textures in a single pass and clears any retained `infrastructureRenderPreview` reference.

---

## 10. Graph-to-Renderer Adapter & Safe Preview Integration (`M2.3-E1` / `TKT-007`)

`src/world/infrastructure/rendering/InfrastructureRenderAdapter.ts` provides a pure-TypeScript translation layer between `InfrastructureGraph` (`ADR-0009`) and the 3D geometry pipeline:

1. **Production Infrastructure Render Configuration (`InfrastructureRenderOptions`, Updated Under `TKT-026`)**:
   - Under `TKT-026` (`in_progress` pending project-owner visual approval), `DEFAULT_INFRASTRUCTURE_RENDER_OPTIONS` permanently selects `{ roads: 'graph-surface', railways: 'graph-R+', railwaySwitchPolicy: 'graph', railwayBallastStrategy: 'surface-first' }`.
   - Legacy and intermediate render options (`'legacy'`, `'graph-preview'`, road `'graph'`, railway `'graph'`/`'graph-switches'`, `railwayBallastStrategy: 'ribbon'`) have been retired; option parsers (`parseInfrastructureRenderOptionsFromSearch`, `normalizeInfrastructureRenderOptions`) canonicalize to E2+ (`'graph-surface'`) and R+ (`'graph-R+'`) with graph-informed switches and surface-first ballast.
   - `prepareInfrastructureRenderPreview` builds one shared `InfrastructureGraph` and one `InfrastructureRenderDescriptorBundle` per dataset (memoized across camera frames, theme updates, and hover events).
2. **Domain Descriptor Handoff Contracts**:
   - **Road Descriptors (`RoadEdgeRenderDescriptor`, `RoadNodeRenderDescriptor` — consumed in Stage E2)**: Preserve canonical IDs, ordered metric polylines, `roadClass`, `tier` (`'vehicular' | 'path'`), `width`, `lanes`, `normalizedOneway`, `rawOnewayTag`, `surface`, `isCulvert`, boundary-clip flags, incident half-edge tangents, and explicit cross-tier contact flags (`isCrossTier`, `isCrossTierOnlyInteraction`, `requiresVehicularJunctionTrimming`, `requiresVehicularContinuityMiter`, `requiresPathJunctionTrimming`) so path contacts never trigger full-width vehicular carriageway junction trimming (`ADR-0002`, `ADR-0009` Resolution 3).
   - **Railway Descriptors (`RailwayEdgeRenderDescriptor`, `RailwayNodeRenderDescriptor`, `RailwayFlatCrossingRenderDescriptor` — for planned Stage E3)**: Preserve canonical IDs, polylines, `railwayType`, `gauge`, `electrified`, `service`, `usage`, `isSecondaryBranch`, confirmed vs. unresolved turnout topology (`turnoutStatus`, `turnoutTopology`), and flat diamond crossings with `allowsBranchInterchange: false`.
   - **Cross-Domain Descriptors (`LevelCrossingRenderDescriptor`, `GradeTransitionRenderDescriptor`, `GradeSeparatedCrossingRenderDescriptor`, `InfrastructureRenderUnresolvedDiagnostics` — for planned Stage E4)**: Preserve confirmed level crossings, grade-separated crossings, bridge/tunnel portal transitions (`atGradeToStructureDirection`, `continuousTraversalDot`), and unresolved diagnostics strictly separated from confirmed descriptors.
   - **Source Lineage**: Preserve `sourceFeatureId`, `sourceFeatureIds`, `deduplicatedFeatureIds`, `sourceFeatureToRoadEdgeIds`, `sourceFeatureToRailwayEdgeIds`, and `roadFeatureLineage` / `railwayFeatureLineage` (`chainingMap`, `deduplicatedMap`) for `InspectableFeatureInfo` and `faceRanges`.

---

## 11. Graph-Driven At-Grade Road & Junction Rendering (`M2.3-E2` / `TKT-008` — Historical Design Record; Retired Under `TKT-026`)

> **Retirement Note (`TKT-026`):** The E2 (`roads: 'graph'`) boundary-derived junction solver described below was superseded by E2+ (`roads: 'graph-surface'`, Section 12) and removed from `GraphRoadGeometryBuilder.ts` in `TKT-026`. The specification below is retained for historical context regarding upstream graph continuity semantics.

When earlier builds selected `infrastructureRenderOptions.roads === 'graph'`, Stage 6A–C of `GeometryBuilder.buildScene()` delegated at-grade road and junction meshing to `buildGraphAtGradeRoadGeometries` in `src/world/infrastructure/roads/GraphRoadGeometryBuilder.ts`:

1. **Authoritative Graph Topology Consumption**:
   - Consumes `InfrastructureRenderDescriptorBundle` (`roadNodes`, `roadEdges`, `gradeTransitions`, `roadFeatureLineage`) directly without invoking legacy `splitRoadsAtSharedInteriorNodes` or `TopologicalNodeIndex`.
   - Filters `edge.isAtGradeBuildable === true` (including `isCulvert === true`, which remains at `ROAD_SURFACE = 0.050 m`), while elevated bridges (`isBridge || layer > 0`) and subterranean tunnels (`isTunnel || layer < 0`) continue through Stage 6D.
2. **Localized Road-Footprint Junction Synthesis & Non-Pinching Continuity Joins**:
   - **Branching Vehicular Junctions (`requiresVehicularJunctionTrimming === true`, `vehicularHalfEdgeCount >= 3`)**: `solveBoundaryDerivedJunctionNode` constructs junctions around the actual road footprints rather than deforming or pinching incoming road widths:
     - Each incident road arm is cut at a localized `trimDist` (bounded by `localRadiusCap = Math.max(bBranch.width, maxBranchWidth) * 1.65` and the edge's available length budget, without clamping to the first polyline segment) using a **100% full-width strictly orthogonal portal** (`RoadEndPortal`), guaranteeing that roads never narrow as they approach a junction.
     - Unclamped arc-length stub polylines (`extractPolylineSpan`) and their full-width curved curb chains (`activeRightChain`, `activeLeftChain`) are extracted along `[0, trimDist]` for each arm and combined into a localized road-footprint contour (with `polygonClipping.union` fallback over the arm footprint strips and central core polygon) so unequal-width or acute intersections follow the true road curbs instead of stretching long triangular chord wedges across free space.
     - Candidate rings are validated by `validateAndTriangulateJunctionRing` for finite coordinates, `>= 3` unique vertices, zero fold-back spikes, zero ring self-intersections (`!hasRingSelfIntersection`), positive signed area `>= 0.05 m²`, positive portal widths on every arm, and upward-only (`+Y`) earcut triangles. Endpoint trim distances and portals are committed to `trimmedEndpoints` **transactionally** only after validation succeeds.
     - When a short or tightly curved approach arm has a clamped `trimDist` whose ribbon still overlaps the unioned junction footprint, 2D Boolean subtraction (`polygonClipping.difference`) trims the ribbon cleanly against `junctionMultiPoly` and synchronizes `portalConnections` via `resolveEffectivePortalOnJunctionBoundary` (`<= 0.02 m` seam continuity, zero positive-area coplanar overlap).
   - **Split/Merge Outside-Curb Transitions (restricted three-/four-arm vehicular junctions)**: When one uniquely wider road meets exactly two narrower, same-class branches straddling its forward continuation (with at most one additional different-class side arm), an ordinary one-pair taper would create a false shoulder on the other branch. The opposite-sides check uses signed lateral cross-products of both branch directions: each must be at least 0.035 from the trunk axis, their signs must differ, and their combined lateral separation must be at least 0.15. This admits asymmetric real splits (Veloursstraat node/5207303141 and four-arm Parallelweg LS node/45922214) while excluding nearly coincident or same-side rays. The E2 solver instead unions two independent, additive one-sided width fins with the original full-width road stubs. Each fin follows the corresponding branch's mitered outside curb and fades smoothly to its unchanged orthogonal portal; the interior edges, the central fork opening, original source widths outside the junction, and provenance remain unchanged. A 1.4cm transverse end cap is formed by displacing the final outer-curb vertex while retaining the original inner portal vertex. This prevents the strict ring validator from rejecting a zero-width 180° fold-back and stays within the 1.5cm portal reconciliation tolerance. The polygon must pass self-intersection and area-budget validation, otherwise the existing source-footprint union is used. This is not generalized junction smoothing.
   - **Degree-2 Continuity Joins (`requiresVehicularContinuityMiter === true` and degree-2 path joins)**: Matching-width arms use a single bounded miter portal at `node.position` without first-segment width clamping. When widths differ, the shared miter is not used: nearly opposite through-arms in two- and three-arm junctions are joined by a bounded local taper between their independently full-width portals. At three-arm forks the diverging branch joins the taper through the existing footprint union. Gently curving two-arm connections (up to roughly 35° of deflection) also qualify; three-arm forks require a uniquely identifiable continuous pair (up to roughly 23°), with same-class through-arms for vehicular junctions. Short, strongly bent, or ambiguous approaches retain the ordinary local union rather than averaging road widths.
   - **Cross-Tier Contacts (`isCrossTierOnlyInteraction === true`)**: Through-roads contacted by footpaths keep continuous vehicular ribbons without vehicular junction trimming, while overlapping path/cycleway/steps footprints are subtracted against vehicular carriageways and junctions via 2D Boolean difference (`polygonClipping.difference`) using `buildGraphRibbonPolygonRing` (which includes semicircular start/end cap geometry when caps are active).
   - **Path-Tier Junctions & Steps**: Pure path intersections and cross-tier nodes with `>= 2` path half-edges may synthesize `path-junction-${node.id}` polygons at `ROAD_SURFACE` without creating vehicular junctions. These path patches are emitted after vehicular ribbons and clipped against their actual at-grade footprints before path ribbons are built. `highway=steps` edges emit both a base ramp (`0.050 m`) and upward-wound (`+Y`) treads (`+0.006 m`).
3. **Multi-Segment Provenance, Curve-Preserving Ribbon Sanitization & Authoritative Endpoint Cap Rules**:
   - Simplified multi-way edges (`provenanceSegments.length > 1`) are split at each constituent `startVertexIndex .. endVertexIndex` boundary using shared cross-section portals so each constituent OSM way receives its own `FaceFeatureRange` and `InspectableFeatureInfo` (`sourceFeatureId`, `osmTags`, `name`).
   - `sanitizeSubSegmentPolylineAndPortals` preserves interior curve vertices unless a vertex physically crosses behind the portal plane (`segLen0 <= portalOverhang + bendOverhang + 0.05`), ensuring curved roads retain their shape right up to junctions; `validateAndPruneHorizontalGeometry` verifies that every emitted horizontal road, path, step-tread, and junction triangle has strictly upward (`+Y`) geometric winding (`cross(v1 - v0, v2 - v0)`).
   - Semicircular dead-end caps are suppressed at grade transitions **only** when the graph edge or its topological node has an authoritative grade transition (`edge.startGradeTransitionId` / `edge.endGradeTransitionId`, `node.gradeTransitionIds.length > 0`) or connects to a non-at-grade road edge at that shared node — never via arbitrary coordinate proximity to unconnected bridges or tunnels.
4. **Geometric Triangle Winding & Normal Audit (`auditGraphRoadMeshIntegrity`)**:
   - `auditGraphRoadMeshIntegrity(roadsRoot)` reads actual indexed triangle positions, computes geometric face normals via `cross(v1 - v0, v2 - v0)`, verifies that every non-degenerate (`area > 1e-6 m²`) horizontal at-grade road, path, step-tread, and junction triangle faces upward (`geomNormal.y > 0.99`) and agrees with stored vertex normals (`dot > 0.99`), reports degenerate triangles separately, and attributes any defect to `meshName`, `faceIndex`, `featureId`, `sourceFeatureId`, and world-space `vertices`.


### Clipped road footprint finalization

After Boolean subtraction, graph road remainders are conditioned on the coordinate grid. A polygon union resolves any folded boundaries introduced by conditioning before triangulation. The same finalized polygons supply clipping footprints and junction portal reconciliation. Winding, overlap, and continuity validation remain mandatory.


## 12. E2+/R+ Surface-First Production Architecture (`TKT-026` — In Progress, Pending Owner Visual Approval)

As of `TKT-026` (2026-11-19, `in_progress` pending project-owner visual approval; local Windows technical verification complete on `6436b7e`), **E2+ (`roads: 'graph-surface'`)** is the sole production road renderer and **R+ (`railways: 'graph-R+'`, `railwaySwitchPolicy: 'graph'`, `railwayBallastStrategy: 'surface-first'`)** is the sole production railway renderer, while the historical Legacy and E2 portal-chord road/railway renderers described in sections 2, 10, and 11 have been retired. In production (`roads: 'graph-surface'`), `buildGraphAtGradeRoadGeometries` (`src/world/infrastructure/roads/GraphRoadGeometryBuilder.ts`) buffers untrimmed provenance centerline segments into rounded 2D footprints via `SurfaceFirstRoadFootprints.ts`, subtracts higher-priority coplanar road areas using a `32 m` `RoadFootprintSpatialGrid`, and triangulates the visible remainder at `ROAD_SURFACE = 0.050 m` (`+0.006 m` for `highway=steps` treads). Both early E2+ geometry defects (missing disks at internal provenance splits and the `0.0312 m²` H01 pinched-ring overlap) are resolved (`0` coverage defects and `0` positive-area coplanar overlaps across all 12 benchmark datasets), and `4 × 4 km` scaling was recorded across two distinct pre-promotion captures (`2.99 s` SwiftShader / `11.74 s` `1280×720` WebGL road build on frozen Hengelo S5; `7.67 s` SwiftShader / `14.23 s` `1280×720` WebGL on live Overijssel `r = 2000 m`; preserved separately in `TKT-026` due to absent raw JSON artifacts). See [ADR-0010](../decisions/ADR-0010-surface-first-road-rendering.md), [technical design](e2-plus-surface-first-road-rendering.md), and `tickets/TKT-026-promote-e2plus-rplus-retire-legacy-renderers.md`.


## 13. Subterranean Visual Integration, Tunnel Clearances & Structural Retaining Wall Context (`M2.3-E4-T2` / `TKT-015`)

Milestone 2.3 Stage E4-T2 refines the visual integration of tunnels, underpasses, and their supporting structures:

1. **Centralized Subterranean Tunnel Clearance & Depth Policy (`ElevationPolicy.ts`)**:
   - Subterranean tunnel base floor elevation is updated to `TUNNEL_DEPTH = -5.0 m` (`TUNNEL_LAYER_STEP = 5.0 m`), with structural roof slab cover beneath the surface `TUNNEL_ROOF_COVER_THICKNESS = 0.4 m`.
   - `resolveTunnelClearanceAndDepth` dynamically computes minimum clearance and floor depth based on explicit OSM `maxheight` tags, domain, and vehicle/train clearance standards:
     - Pedestrian/cycleway underpasses: `2.6 m` vertical clearance.
     - Vehicular road tunnels: `3.8 m` vertical clearance.
     - Non-electrified / urban transit railway tunnels: `4.6 m` vertical clearance.
     - Electrified mainline railway tunnels: `5.2 m` vertical clearance (ensuring overhead pantograph clearance).
     - Open cuttings: `-1.8 m` floor depression.
   - Graph-connected multi-segment tunnel chains harmonize on the deepest required vertical clearance across shared internal joints to maintain a continuous, non-stepped vertical profile.

2. **Context-Aware Structural Retaining Wall & Barrier Extrusion (`StructuralContextResolver.ts`)**:
   - Barriers (`barrier=*`, particularly `barrier=retaining_wall`) ingest topological node IDs and vertical tags (`layer`, `tunnel`, `cutting`, `location`).
   - `resolveBarrierStructuralContexts` associates barriers with nearby subterranean or cutting infrastructure using shared topological nodes, compatible vertical tags, and bounded corridor spatial indexing, classifying each barrier into:
     - `surface_standard`: standard above-ground barrier extruded upward from surface elevation (`Y = +0.025 m`).
     - `subterranean_enclosed`: retaining walls completely enclosed inside an underpass/tunnel (e.g., Europatunnel Hengelo `way/375064982` and `way/375064983`), placed on the corridor floor (`Y <= -4.0 m`, `topY <= -0.4 m`) in `Tunnel_Underground_Barriers`, hidden by default.
     - `cutting_or_portal_approach`: retaining walls lining open approach ramps and cuttings, extruded via `generateProfiledBarrierRibbon3D` with variable per-vertex `[baseY, topY]` profiles that span from the depressed trench floor up to the surface rim (`Y = +0.05 m - +0.075 m`).
     - `unassociated_negative_layer`: negative-layer barriers without verified corridor association, falling back conservatively to surface elevation with diagnostic tracking.

3. **Subterranean Disappearance, Localized Ground Cutouts & Visibility Separation**:
   - Surface dashed tunnel traces (`Tunnel_Underground_Trace`, `Railway_Tunnel_Traces`) are disabled by default (`showUndergroundTunnelTraces: false`).
   - Buried underground road, railway, and barrier meshes (`Tunnel_Underground_Roads`, `Tunnel_Underground_Railway_*`, `Tunnel_Underground_Barriers`) are hidden by default (`visible = false`, toggleable via `showHiddenUndergroundGeometry`), eliminating unnecessary draw calls while preserving complete `faceRanges` inspectability.
   - Visible portal entrances feature a localized recess/ramp transition dropping beneath ground cover inside the portal hood, accompanied by localized portal opening cutouts carved into overlapping `landuse`/`park` polygons without cutting overhead surface buildings or roads.

4. **Conservative Fallback for Conflicting Vertical Tags**:
   - Infrastructure features with conflicting placement tags (`placementClassification.hasConflict === true`) route to a conservative at-grade surface fallback, preserving source feature identity and recording `conflictingPlacementFallbackCount` in diagnostics.

---

## 14. Physical Objects, Differentiated Barriers & Access Infrastructure (`TKT-053`, In Progress)

1. **Differentiated Barriers (`LocalPhysicalObjectSemantics.ts`, `PhysicalObjectGeometry.ts`):**
   - Unit-aware `parseOsmLengthMeters` / `resolveOsmDimensionMeters` prefer explicit mapped `width`, `height`, `est_height`, `maxwidth:physical`, and `maxwidth` over documented per-type defaults.
   - Barrier geometry separates five explicit modes: `open_linear`, `closed_perimeter` (hollow perimeter ribbon for closed fences/walls/hedges without `area=yes`), `polygonal_footprint` (extruded polygon preserving multipolygon holes for `area=yes` or explicit hedge/wall/breakwater footprints), `linear_bollard_row`, and `linear_gate`. Multi-tagged surfaces (e.g., `leisure=dog_park + barrier=fence`) retain their primary TKT-052 surface while emitting their independent secondary barrier.
   - Barrier meshes render across **10 bounded `barrier:*` slots** (`wall`, `retaining_wall`, `fence`, `hedge`, `cliff`, `guardrail`, `kerb`, `ditch`, `bollard`, `gate`) defined across all 7 themes in `mapThemes.ts` and `ThemeMaterialRegistry.ts`. Existing `StructuralContextResolver.ts` retaining-wall profiling and subterranean barrier hiding are preserved.
2. **Contextual Point Object Placement (`PhysicalObjectContextResolver.ts`):**
   - Resolves host association via exact shared OSM node IDs first (`rawOsmNodeIds` on roads/railways/barriers, `outerRingOsmNodeIds` on buildings), with bounded spatial-grid fallback when explicit node IDs are absent.
   - **Barrier gate cutouts:** Shared-node or tightly aligned physical gate/access nodes split host linear/perimeter barriers across the opening width so gates never intersect uninterrupted solid walls.
   - **Host elevation & roadside/trackside orientation:** Access objects, crossings, and signals inherit host bridge deck elevation (`computeRoadDeckY` / `computeRailwayDeckY`), align to road/railway tangents, and offset trackside/roadside poles cleanly outside the carriageway/track gauge.
   - **Building entrances & exterior doors:** Distinguished from each other (`entrance=*` vs. `door=*`), attached flush to verified outer-ring building wall segments with vertical `min_height`/`level` support, and rendered in `StreetFurniture_entrance` with **zero modification to TKT-051 building volume meshes**.
   - **Public transport, traffic control & street furniture:** Physical stops (`bus_stop`, `tram_stop`, `subway_entrance`) and deduplicated shelters/platforms are rendered across **8 bounded `furniture:*` slots** (`metal`, `wood`, `stone`, `lamp`, `signal`, `transit`, `entrance`, `marking` with `polygonOffset`), while abstract `public_transport=stop_position`, station label nodes, unmarked/unspecified crossings, semantic `give_way`/`stop` priority rules without `traffic_sign=*`, `information=office`, and `surveillance:type=guard` remain `metadata_only` without inventing physical meshes.
3. **Tiled Determinism, Binary Compatibility & Truthful Accounting:**
   - `TiledStudyPipeline.ts` precomputes the study-wide `physicalObjectPlan` once before per-tile slicing, preserving deterministic half-open single-tile ownership (`pointInHalfOpenBox`) for point objects and clean tile-boundary clipping for polygonal and gate-cut barriers.
   - `OSMTILE1_FORMAT_VERSION = 1` and `BAKE_SCHEMA_VERSION = '1.1.0'` remain unchanged.
   - `GeometryBuilder.ts` records `renderedSourceIds` only when visible geometry or instances are actually emitted, eliminating false-positive rendered counts for hidden underground, concealed indoor, deduplicated, or metadata-only features.


