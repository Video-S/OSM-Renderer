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

- **Status:** `in_progress` — follow-up pass (`RVMAP1` v1.2.0) implemented and deterministically verified in sandbox; owner real-Twente v1.2.0 generation, hardware benchmarking, and visual QA remain open before closure.
- **Architectural decision & full report:**
  - [`docs/decisions/ADR-0019-lightweight-regional-vector-map.md`](../docs/decisions/ADR-0019-lightweight-regional-vector-map.md) — library trade-off evaluation (`ol` v10 Canvas2D), `RVMAP1` v1.2.0 complete physical building representation (`buildings_major` `>= 400 m²` + spatially chunked `4,096 m` `buildings_detail` `< 400 m²` with bounded 16-chunk LRU eviction), `ViewHint.INTERACTING` rendering performance root-cause analysis, style memoization, `imageRatio: 1.25`, default-off demo overlays, multipolygon/continuity/provenance contracts, and limitations.
  - [`docs/reports/tkt043-regional-vector-map.md`](../docs/reports/tkt043-regional-vector-map.md) — root-cause investigation, synthetic v1.2.0 benchmark measurements (real Playwright pointer drag + interactive drag & settled re-render + uncached re-render + cold chunk zoom + peak JS heap), and reproducible PowerShell & Bash owner commands.
- **Automated checks executed (sandbox, 2026-12-13, `RVMAP1` v1.2.0 follow-up pass):**
  - `npx tsx --test src/world/RegionalVectorMap.test.ts` — **13 / 13 passed** (`0` failed; covers complete physical building inclusion regardless of semantic type, non-physical/degenerate exclusion, small residential & large industrial multipolygon courtyard holes, `4,096 m` spatial chunking + SQLite integrity/tamper detection, strict HTTP `/chunks/:cx/:cy` allowlist/integer validation, viewport chunk streaming + bounded LRU eviction + failure/retry recovery, default-off demo overlays + style memoization, transport visual continuity, canonical provenance defaults, `EPSG:25832` round-trip, and CLI parsing).
  - `npx tsx benchmarks/regionalVectorMapRunner.ts --synthetic --output=benchmarks/results/tkt043-synthetic-regional-map.json --markdown=benchmarks/results/tkt043-synthetic-regional-map.md` — **PASSED** (`0` external map requests, `0` page errors, `0` failed layers, `0` demo overlays enabled at startup, `52.0 KiB` pack / `532` features / `2,863` vertices / `6` verified `buildings_detail` chunks, cold `42 → 3 m/px` zoom triggering all 4 detail layers + local chunks, **real Playwright pointer drag at `16 m/px` rAF Avg `16.66 ms` / P95 `16.70 ms` / Canvas2D P95 `0.81 ms`**, interactive drag Canvas2D P95 `0.60–0.87 ms` with settled re-render `7.70–17.10 ms` vs uncached re-render Canvas2D P95 `11.30–22.67 ms`, peak JS heap `107.8 MiB`, max UTM round-trip error `0.0000 m`).
  - `npm test` — **555 total across 54 suites: 543 passed, 9 failed, 3 skipped** (all 9 failures are pre-existing unrelated road/railway geometry tests; `+3` new passing tests, zero regressions).
  - `npm run docs:api` — **0 errors** (`5` pre-existing warnings).
  - `npm run lint` (`tsc --noEmit`) & `npm run build` (`vite build`) — verified with `0` errors (`0 kB` added to default 3D viewer entry bundle).
- **Pending owner gates:**
  1. Generate real Twente `RVMAP1` v1.2.0 pack from local `overijssel-261114-8ae28196.sqlite` into a new output file (e.g. `data/osm/regional-vector-map/twente-full-v12.rvmap.sqlite`, never overwriting existing `OSMTILE1` baked assets).
  2. Run `npx tsx benchmarks/regionalVectorMapRunner.ts --pack=data/osm/regional-vector-map/twente-full-v12.rvmap.sqlite ...` on owner hardware and compare real pointer drag, interactive drag + settled re-render, uncached re-render, and local chunk streaming against the v1.1.0 baseline (`73.52 ms` regional pan).
  3. Perform interactive visual QA (`?view=regional-map`) verifying clean startup geography (demo overlays off by default), complete residential/urban building footprints, `14 m/px` / `6 m/px` / `4.5 m/px` visual transitions, multipolygon courtyards, corridor continuity, and responsiveness before closing `TKT-043`.
