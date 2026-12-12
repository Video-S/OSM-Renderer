---
id: TKT-043
title: "Lightweight Regional Vector Map"
type: feature
status: in_progress
priority: high
created: 2026-12-12
updated: 2026-12-12
---

# TKT-043 — Lightweight Regional Vector Map

## Summary

Build a standalone, locally served 2D vector map for regional observation and strategic planning, derived from the canonical Overijssel snapshot. It is not a zoomed-out version of the detailed 3D renderer.

## Context

The owner accepts a 2D map and an explicit map-mode switch. Regional presentation should omit individual trees, bins, small walls and other incidental details, while allowing route, exploration and security planning. The detailed 3D map and simulation will use the same geography. Exact styling, layer selection and map library are open.

## Work

1. Evaluate suitable existing vector mapping technologies and a minimal custom alternative if warranted. Compare offline/local asset support, package size, rendering costs, vector picking, coordinate/projection interoperability, dynamic overlays, licensing, dependency and maintenance burden. Choose and document an approach; no mandatory library or tile format.
2. Build a reproducible regional vector preparation pipeline from the canonical OSM store/source, independent of OSMTILE1 triangles. Use an appropriately bounded synthetic fixture and pilot coverage; provide owner commands for full Twente. Include snapshot/hash/schema/coverage provenance. Keep source identity and feature mapping where relevant, handle extract boundaries, and include OSM attribution. No external basemap, geocoding or internet dependency at runtime.
3. Provide a standalone regional view with pan/zoom, clear coverage, selectable relevant features and a geographic destination output. Select practical layers (e.g. main road network, water, rail, settlements, selected footprints/land use), with appropriate scale-dependent display generalization. Preserve topology where needed for visual continuity; generalized geometry is not the authoritative routing graph.
4. Demonstrate dynamic symbols, line/route overlays and polygon/area planning overlays using deterministic mock data. Support enough selection/editing interaction to show viability for future plans; no real route solver, task system or authoritative state. Separate static geography from future player-filtered intelligence and dynamic state.
5. Measure package size, startup/load latency, pan/zoom responsiveness, memory/accounted geometry, draw/render cost, and overlay updates at representative regional scales. Compare candidates with evidence; a bounded full-map package or tiled vector delivery are both acceptable if justified.

## Acceptance criteria

- [x] Technology decision documented with alternatives and constraints; chosen solution runs offline against local versioned assets.
- [x] Reproducible bounded vector preparation with identity/coverage validation, deterministic tests and no dependency on detailed 3D meshes.
- [x] Regional pan/zoom, geographic selection and synthetic moving-symbol, route and area overlays demonstrated; incidental details omitted; no hidden intelligence implied by geography.
- [x] Known coordinate fixtures round-trip between vector map and existing baked UTM coordinates within a documented tolerance appropriate for selecting a destination; source feature mapping tested, including tile/extract boundaries.
- [ ] Benchmark and documented owner commands for real Twente vector generation and evaluation; report actual synthetic and owner measurements separately. *(Synthetic air-gapped benchmark, runner, and PowerShell/Bash owner commands completed; real-Twente owner generation and hardware benchmark measurements pending.)*
- [ ] Owner accepts visual usefulness/readability and responsiveness before closure.

## Dependencies and boundaries

May be developed independently of [TKT-042](./TKT-042-local-single-resolution-streaming-baseline.md) once shared source/coordinate contracts are inspected. [TKT-044](./TKT-044-dual-map-navigation-and-lifecycle.md) integrates the two modes. Do not build a global navigation graph or gameplay rules here.

## Related

- [Offline OSM data store](../docs/architecture/offline-overijssel-osm-dataset.md)
- `RegionalProjection.ts`, `TileGrid.ts`, `OverijsselOsmStore.ts` and existing offline search/feature metadata

## Shared scope and verification rules

Read [developer guidelines](../GEMINI.md), [current status](../docs/STATUS.md), [implemented architecture](../docs/architecture/overview.md), and sections 13–15 of the [colony simulation design discussion](../docs/plans/colony-sim-design-discussion.md). Current source and tests take precedence over historical plans. Work only on this ticket; successor tickets require separate owner direction. The implementing model may select suitable technical approaches, with rationale, alternatives and limitations documented. Preserve the canonical snapshot, accepted E2+/R+ geometry semantics, existing assets, benchmark provenance and the reference hierarchy unless an explicit later decision permits retirement. Do not introduce gameplay, authoritative simulation, routing AI or speculative combat mechanics. Synthetic dynamic entities or planning fixtures must be clearly labelled and must not become authoritative gameplay state.

Use deterministic unit/integration/browser tests; visual acceptance is the owner's responsibility, not the implementing model's. Do not run full regional bakes or overwrite owner data. Local real-data assets and hardware may be unavailable to the implementer: provide exact reproducible commands, synthetic fixtures and raw machine-readable results plus a concise report. Separate synthetic/software-rendering results from owner hardware evidence. Report actual commands, exit codes, existing failures and new regressions; do not silently skip failed checks or claim unrun tests. Run relevant regression tests, `npm test`, `npm run lint`, `npm run build`, and `npm run docs:api` if exported APIs change. Update architecture/status docs and an ADR where a substantive contract changes. Do not close while a required owner gate or acceptance criterion remains unmet. Report decisions, outstanding uncertainties, changed files and test evidence for independent review.

## Verification

- **Status:** `in_progress` — implemented, hardened against architectural review findings (`RVMAP1` v1.1.0), and deterministically verified in sandbox; real-Twente generation, owner hardware benchmarking, and visual QA remain open before closure.
- **Architectural decision & full report:**
  - [`docs/decisions/ADR-0019-lightweight-regional-vector-map.md`](../docs/decisions/ADR-0019-lightweight-regional-vector-map.md) — library trade-off evaluation (`ol` v10 Canvas2D vs MapLibre GL JS, Leaflet, deck.gl, custom Canvas2D), `RVMAP1` v1.1.0 storage/generalization/multipolygon/continuity/provenance contract, session-scoped layer loading lifecycle, overlay/intelligence decoupling, and limitations.
  - [`docs/reports/tkt043-regional-vector-map.md`](../docs/reports/tkt043-regional-vector-map.md) — implementation summary, synthetic benchmark measurements (cold detail zoom + continuous `rAF` frame pacing + synchronous Canvas2D cost + peak JS heap), security/offline checks, and reproducible PowerShell & Bash owner commands for real-Twente generation and benchmarking.
- **Automated checks executed (sandbox, 2026-12-12, post-review hardening):**
  - `npx tsx --test src/world/RegionalVectorMap.test.ts` — **10 / 10 passed** (`0` failed; covers `RVMAP1` v1.1.0 build/validation, `OSMTILE1`-free isolation, incidental clutter omission, multipolygon multiple outers + CCW/CW inner holes + courtyard holes + incomplete relations, transport visual continuity for short bridges/switches/connectors + pinned T-junctions + isolated stub omission, session-scoped `RegionalLayerLifecycleController` failure/retry/dispose abort semantics, strict canonical provenance defaults + production `503` without silent synthetic fallback, `EPSG:25832` / WGS84 / 3D local / `TileGrid` `< 0.01 m` round-trip, OpenLayers feature/projection parity, HTTP allowlist & offline header enforcement, synthetic overlay decoupling, and CLI parsing).
  - `npx tsx benchmarks/regionalVectorMapRunner.ts --synthetic --output=benchmarks/results/tkt043-synthetic-regional-map.json --markdown=benchmarks/results/tkt043-synthetic-regional-map.md` — **PASSED** (`0` external map requests, `0` page errors, `0` failed layers, `28.0 KiB` pack / `61` features / `508` vertices, manifest `40.0 ms`, overview layers `144.5 ms`, cold overview→district zoom rAF P95 `33.40 ms` triggering all 3 detail layers on demand, steady-state continuous rAF pan P95 `16.80 ms` overview / `16.80 ms` regional / `16.74 ms` district with `0` frames `> 33.3 ms`, isolated `renderSync()` P95 `12.93 / 13.89 / 10.35 ms`, peak JS heap `96.3 MiB`, dynamic overlays avg `1.34 ms` at 6 units / `6.50 ms` at 60 units, max UTM round-trip error `0.0000 m`).
  - `npm test` — **552 total across 54 suites: 540 passed, 9 failed, 3 skipped** (all 9 failures are pre-existing unrelated road/railway geometry tests; zero regressions from prior baselines).
  - `npm run lint` (`tsc --noEmit`) & `npm run build` (`vite build`) — verified with `0` errors (`0 kB` added to the default 3D viewer entry bundle).
- **Pending owner gates:**
  1. Generate real Twente `RVMAP1` pack from local `overijssel-261114-8ae28196.sqlite` into a new output file (e.g. `data/osm/regional-vector-map/twente-full.rvmap.sqlite`, never overwriting existing baked assets).
  2. Run `npx tsx benchmarks/regionalVectorMapRunner.ts --pack=data/osm/regional-vector-map/twente-full.rvmap.sqlite ...` on owner hardware and record real-data measurements separately from synthetic numbers.
  3. Perform interactive visual QA (`?view=regional-map`) for strategic readability, multipolygon/hole clarity, road/rail continuity, decluttering, extract boundary clarity, overlay editing/toggling, and responsiveness before closing `TKT-043`.
