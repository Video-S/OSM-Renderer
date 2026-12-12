---
id: TKT-043
title: "Lightweight Regional Vector Map"
type: feature
status: open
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

- [ ] Technology decision documented with alternatives and constraints; chosen solution runs offline against local versioned assets.
- [ ] Reproducible bounded vector preparation with identity/coverage validation, deterministic tests and no dependency on detailed 3D meshes.
- [ ] Regional pan/zoom, geographic selection and synthetic moving-symbol, route and area overlays demonstrated; incidental details omitted; no hidden intelligence implied by geography.
- [ ] Known coordinate fixtures round-trip between vector map and existing baked UTM coordinates within a documented tolerance appropriate for selecting a destination; source feature mapping tested, including tile/extract boundaries.
- [ ] Benchmark and documented owner commands for real Twente vector generation and evaluation; report actual synthetic and owner measurements separately.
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

- Status: Unverified — ticket created; no implementation or benchmark run yet.
