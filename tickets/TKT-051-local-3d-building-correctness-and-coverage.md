---
id: TKT-051
title: Local 3D Building Correctness and Coverage
type: feature
status: closed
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
- [x] Verify v2 hotel recovery and corrected provenance and record the matched decoded comparison.
- [x] Owner accepted the implementation on 2026-12-15 with the documented limitations.

## Deferred asset work

The owner explicitly removed the full Twente rebake and its empirical verification from the acceptance criteria. Both remain deferred and unperformed for this implementation. The accepted full-region foliage-fix mosaic remains in service. See the [future reproduction commands](../docs/reports/tkt051-local-3d-building-correctness-and-coverage.md#deferred-full-twente-reproduction).

## Implementation notes

[ADR-0021](../docs/decisions/ADR-0021-local-building-volumes.md) documents the interpretation and exclusions. TKT-032 and TKT-034 remain separate.

## Verification

The canonical v2 audit decoded 144/144 tiles in nine shards, with 141,765 volumes, 144,446 fragments and zero missing expected fragments reported. It confirmed the 2,800.74 m² hotel remainder and all four pick identities. The owner reported approximately 0.25% more decoded triangles over the matched accepted baseline and zero non-building triangle change from v1 to v2.

The [implementation report](../docs/reports/tkt051-local-3d-building-correctness-and-coverage.md) records the unresolved Cube volume, roof fallbacks, incomplete groups, orphan parts and rejected polygons. Prior remediation verification passed 79 targeted tests with two skips. The full suite passed 599, skipped three and matched all 15 known failures. Lint, build and API generation passed. No additional visual test or hardware benchmark is claimed.

## Related files and documentation

- [Building interpretation](../src/world/BuildingVolumes.ts)
- [Roof construction](../src/world/BuildingRoof.ts)
- [Tests](../src/world/BuildingVolumes.test.ts)
- [Coverage diagnostics](../src/server/osm/LocalBuildingAudit.ts)
