---
id: TKT-051
title: Local 3D Building Correctness and Coverage
type: feature
status: in_progress
priority: high
created: 2026-12-14
updated: 2026-12-15
---

# TKT-051 — Local 3D Building Correctness and Coverage

## Summary

Address TKT-047 F-06 and F-07 in live and baked Local 3D. Retain the accepted Regional v1.5.0 renderer and existing Local assets.

## Context

The source inventory includes 537 standalone part ways and 42 building relations. Volume counts differ from footprint counts. The historical path ignored mapped roof shapes and applied minimum extrusion clamps.

## Expected behavior

Resolve explicit and inferred groups on complete source polygons, expose mapped and inferred dimensions, preserve picking and clip surfaces at tile boundaries.

## Acceptance criteria

- [x] TKT-050 formally closed with owner acceptance and empirical results.
- [x] Existing building pipeline inspected and supported functionality identified.
- [x] Physical building lifecycle classification corrected.
- [x] Building parts represented with correct parent-outline semantics.
- [x] Explicit building relations supported.
- [x] Valid mapped vertical dimensions respected.
- [x] Common mapped roof shapes represented correctly.
- [x] Mapped building and roof materials/colours used where supported.
- [x] Inferred properties clearly distinguished from mapped facts.
- [x] Multipolygons, courtyards and elevated structures handled correctly.
- [x] Tile and shard building consistency verified through deterministic fixtures.
- [x] Existing batching, picking and streaming contracts preserved.
- [x] Building-specific coverage diagnostics implemented.
- [x] Automated tests pass without new regressions.
- [x] Owner-side candidate bake and verification commands supplied.
- [x] Owner inspected v1 and supplied the canonical nine-shard audit.
- [ ] Verify v2 host recovery, provenance and matched decoded cost.
- [ ] Owner empirical and visual acceptance completed.
- [ ] Full Twente rebake completed and verified when explicitly authorized by the owner.

## Implementation notes

[ADR-0021](../docs/decisions/ADR-0021-local-building-volumes.md) documents the interpretation and exclusions. TKT-032 and TKT-034 remain separate.

## Verification

2026-12-14. Targeted Node suite passed 71 with 2 dataset skips. Lint, build and API generation exited 0. The full suite remains red on existing and environment failures. See the [report](../docs/reports/tkt051-local-3d-building-correctness-and-coverage.md) for exact commands, failure names and remaining gates.

## Related files and documentation

- [Building interpretation](../src/world/BuildingVolumes.ts)
- [Roof construction](../src/world/BuildingRoof.ts)
- [Tests](../src/world/BuildingVolumes.test.ts)
- [Coverage diagnostics](../src/server/osm/LocalBuildingAudit.ts)
