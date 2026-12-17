---
id: TKT-055
title: Optional offline 3DBAG building geometry integration
type: feature
status: blocked
priority: high
created: 2026-12-17
updated: 2026-12-17
---

# TKT-055 — Optional offline 3DBAG integration

## Summary

Integrate the owner-approved TKT-054 building shell approach into the existing offline Local 3D production pipeline without replacing OSM semantics, batching, clipping, picking or streaming. Preserve the OSM-only route and accepted assets.

## Acceptance criteria

- [ ] Pinned bounded acquisition, reproducible preparation, identifier/quality validation, LoD fallback, spatial vetoes and source compatibility verified on canonical data.
- [ ] Focused Python and TypeScript tests, relevant building/tiling/serialization suites, full suite, lint and build executed; historical failures distinguished from new failures.
- [ ] Imported drawable geometry, material groups, identity/picking, world bounds, serialization, HTTP, worker and reconstruction validated; OSM-only mode verified.
- [ ] Independent adjacent shards agree on eligible geometry and seams; provider/content change invalidates incompatible reuse.
- [ ] Matched nine-shard candidate results record coverage by LoD/fallback and OSM area, rejection reasons, geometry, storage, processing, streaming and runtime costs; no unexplained loss or unrelated geometry regression.
- [ ] Owner accepts visual appearance and target-hardware performance, or explicitly records any waiver.
- [ ] Distribution obligations and remaining limitations recorded; no claim of public distribution clearance.

## Implementation notes

Continue feature/tkt055-3dbag-integration, not main. Initial implementation commits 2a825278, be371278, 27bb7b37; rail-screen fix ef771977. The research branch at d42c3d5a remains untouched. Gemini's independent building correctness work is explicitly excluded. The branch base 8a6d4fd1 predates any subsequent accepted correction.

Blocked for full validation: execution environment has no checkout/network access to repository dependencies or canonical local data. Isolated screening and cache fixtures were executed against hash-verified source copies; full tests and canonical bakes must still run in a suitable environment. Do not close or merge without owner authorization.

## Verification

- Original screening fixture passed; extended railway regression failed before fix and passed after.
- Two offline download cache/checksum tests passed.
- Preparation tests, TS tests, npm test, lint, build, canonical production bake, full rendering and owner acceptance remain unexecuted in this continuation environment.

## Related files and documentation

- [Implementation report and owner procedure](../docs/reports/tkt055-3dbag-integration.md)
- [ADR-0022](../docs/decisions/ADR-0022-optional-offline-3dbag-shells.md)
- [ADR-0021](../docs/decisions/ADR-0021-local-building-volumes.md)
- [Provider](../src/server/tiles/BagProvider.ts)
- [Provider tests](../src/world/BagProvider.test.ts)
- [Research report, immutable research revision](https://github.com/Video-S/OSM-Renderer/blob/d42c3d5ab7826d94c4bbf7907848cd896ffb9ec9/docs/reports/tkt054-3dbag-feasibility.md)
