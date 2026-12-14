---
id: TKT-047
title: "Geographic Coverage and Correctness Audit"
type: tech_debt
status: closed
priority: high
created: 2026-12-14
updated: 2026-12-14
---

# TKT-047 — Geographic Coverage and Correctness Audit

## Summary

Implement a reusable, evidence-driven geographic coverage and correctness audit across the canonical Overijssel OpenStreetMap dataset (`overijssel-261114-8ae28196`) and the full ingestion, indexing, live/local 3D, offline baked 3D (`OSMTILE1`), and Regional 2D (`RVMAP1`) processing paths. Establish what information exists in the source, what survives each stage, where data is lost or represented incorrectly (including reported Regional 2D building representation issues), and what information is available for future World Builder semantic and headless navigation layers.

## Context

`TKT-044` is formally closed and owner-accepted, establishing a satisfactory integrated Local 3D and Regional 2D navigation/performance foundation. Following owner direction ([`docs/plans/colony-sim-design-discussion.md`](../docs/plans/colony-sim-design-discussion.md), sections 16–17), the project is evolving toward an independently consumable **World Builder** with four responsibilities:

1. Geographic data ingestion and preparation.
2. Semantic world representation.
3. Headless navigation.
4. Geographic rendering.

`TKT-045` and `TKT-046` have been cancelled so further optimization and distribution infrastructure are driven by demonstrated needs. Before adding new OSM feature renderers, changing production geometry, or performing a full-Overijssel bake, we need a systematic, empirical inventory and defect baseline across the entire Overijssel source dataset.

## Scope boundaries (explicit exclusions)

This ticket **must not**:

- Modify production rendering geometry or add new OSM feature renderers.
- Redesign rendering architecture or alter streaming/performance defaults.
- Run a full-Overijssel geometry bake or overwrite existing geographic assets.
- Introduce a new OSM snapshot.
- Implement routing, navigation graphs, navmeshes, agent movement, simulation, or gameplay.
- Restructure the repository into packages or finalize public World Builder APIs.
- Resume `TKT-045` or `TKT-046`, or create/implement successor tickets.
- Close `TKT-047` before owner execution and review on the real Overijssel dataset.

## Acceptance criteria

- [x] Administrative reconciliation completed: `TKT-045` and `TKT-046` marked `cancelled` with rationale; ticket workflow docs recognize `cancelled`; `docs/STATUS.md` and affected docs reconciled without erasing historical evidence.
- [x] Reusable, read-only audit CLI (`npm run osm:audit-coverage`) implemented with explicit source/snapshot identity, configurable input/output paths, deterministic JSON and Markdown output, bounded memory (streaming PBF + cursor SQLite), progress reporting, and non-destructive failure/missing-asset handling.
- [x] Full-dataset inventory analyzes nodes, ways, relations, tag keys/values, meaningful feature-defining tag combinations, geometry types, multipolygons and other relations, invalid/incomplete elements, and PBF vs. SQLite index discrepancies, distinguishing raw OSM elements, logical geographic features, and generated geometry.
- [x] Machine-readable and human-readable Geographic Coverage Matrix assesses every discovered feature category independently across pipeline stages (`Source`, `Indexed`, `Semantic preservation`, `Local 3D live`, `Local 3D baked`, `Regional 2D`) using `supported`, `partially_supported`, `unsupported`, `incorrect`, `intentionally_excluded`, and `unverified` states, distinguishing implementation-inferred coverage from empirically measured baked-pack coverage.
- [x] Geographic correctness investigation documents root causes for Regional 2D building representation issues (missing footprints, multipolygon holes, duplicates, `building:part` / `type=building`, chunk boundaries, simplification, zoom visibility), Local 3D feature gaps, and topology/boundary limitations (reusing `TKT-032` seam evidence).
- [x] Semantic and navigation readiness assessment classifies all 10 required geographic information domains (`available`, `preserved`, `transformed`, `discarded`, `missing_from_source`, `requires_inference`) and separates mapped facts from processing assumptions.
- [x] Prioritized Findings Register produced with prevalence, pipeline stage, representative IDs/coordinates, impact, and candidate successor ticket scopes (without creating successor tickets).
- [x] Deterministic synthetic fixtures and automated tests exercise all required scenarios (supported/unsupported, partial tags, semantically preserved unrendered features, multipolygons & building parts, missing/invalid geometry, grade separation, deliberate exclusions, PBF vs. SQLite discrepancies, missing baked assets, empirical baked-asset inspection) and pass alongside `npm run lint` and `npm run build`.
- [x] Owner executed `npm run osm:audit-coverage` on the real canonical Overijssel dataset (`overijssel-261114.osm.pbf`, `overijssel-261114-8ae28196.sqlite`, `data/osm/twente-full-1024m-foliage-fix/mosaic.json`, `data/osm/regional-vector-map/twente-full-v12.rvmap.sqlite`), reviewed the findings (`2026-12-14`), and accepted closure. Outstanding visual verification of Regional 2D building defects transfers explicitly to [`TKT-048`](./TKT-048-regional-building-correctness.md).

## Implementation notes

- Audit classification reuses `classifyGeoJsonFeature` (`src/world/FeatureCatalogue.ts`), `classifyInfrastructurePlacement` (`src/world/InfrastructurePlacementClassifier.ts`), and `RegionalVectorMapBuilder` classification rules rather than inventing a parallel feature classifier.
- Real-dataset empirical results (`2026-12-14T18:58:09Z`) are preserved in [`public/assets/aistudio/tkt047-overijssel-audit_9f071b4f.json`](../public/assets/aistudio/tkt047-overijssel-audit_9f071b4f.json) and [`public/assets/aistudio/tkt047-overijssel-audit_1ffc922a.md`](../public/assets/aistudio/tkt047-overijssel-audit_1ffc922a.md) and incorporated into [`docs/reports/tkt047-geographic-coverage-audit.md`](../docs/reports/tkt047-geographic-coverage-audit.md), reconciling canonical PBF SHA-256 (`8ae281964831675c89f45db6aaa3566168a224767d3313c7068ad255c5f221c0`) and byte size (`114,506,422` B).

## Related files and documentation

- [`src/server/osm/GeographicCoverageAudit.ts`](../src/server/osm/GeographicCoverageAudit.ts)
- [`scripts/audit-geographic-coverage.ts`](../scripts/audit-geographic-coverage.ts)
- [`src/world/GeographicCoverageAudit.test.ts`](../src/world/GeographicCoverageAudit.test.ts)
- [`docs/reports/tkt047-geographic-coverage-audit.md`](../docs/reports/tkt047-geographic-coverage-audit.md)
- [`public/assets/aistudio/tkt047-overijssel-audit_9f071b4f.json`](../public/assets/aistudio/tkt047-overijssel-audit_9f071b4f.json)
- [`public/assets/aistudio/tkt047-overijssel-audit_1ffc922a.md`](../public/assets/aistudio/tkt047-overijssel-audit_1ffc922a.md)
- [`docs/plans/colony-sim-design-discussion.md`](../docs/plans/colony-sim-design-discussion.md) (sections 16–17)
- [`docs/STATUS.md`](../docs/STATUS.md)
- [`tickets/TKT-045-local-streaming-simplification-and-headroom.md`](./TKT-045-local-streaming-simplification-and-headroom.md) (`cancelled`)
- [`tickets/TKT-046-versioned-geographic-asset-distribution.md`](./TKT-046-versioned-geographic-asset-distribution.md) (`cancelled`)
- [`tickets/TKT-048-regional-building-correctness.md`](./TKT-048-regional-building-correctness.md) (successor for `F-01`–`F-04` and visual verification)

## Verification

### Automated sandbox verification (`2026-12-14`, Linux x64)

- `npx tsx --test src/world/GeographicCoverageAudit.test.ts` — **exit 0** (`3/3` passed).
- `npx tsx --test src/world/GeographicCoverageAudit.test.ts src/world/OverijsselOfflineStore.test.ts src/world/FeatureCoverage.test.ts src/world/RegionalVectorMap.test.ts` — **exit 0** (`35` passed, `0` failed, `1` skipped live-data test).
- `npm test` — `582` total (`570` passed, `9` pre-existing unrelated geometry failures, `3` skipped; `0` new regressions).
- `npm run docs:api`, `npm run lint` (`0` errors), `npm run build` (`Build succeeded`).

### Owner real-dataset audit execution & acceptance (`2026-12-14T18:58:09Z`)

- Executed `npm run osm:audit-coverage` against canonical `overijssel-261114.osm.pbf` (`114,506,422` B, SHA-256 `8ae281964831675c89f45db6aaa3566168a224767d3313c7068ad255c5f221c0`), `overijssel-261114-8ae28196.sqlite` (`951,640,064` B, `0` PBF↔SQLite row deltas), `data/osm/twente-full-1024m-foliage-fix/mosaic.json` (`643,702,784` B, `1,920` tiles, `64` sampled tiles decoded), and `data/osm/regional-vector-map/twente-full-v12.rvmap.sqlite` (`19,566,592` B, `484,964` features, `17,062` major + `437,830` detail buildings across `111` chunks).
- Established empirical baseline (`841,857` logical physical buildings in Overijssel; `1` duplicate-tagged multipolygon outer, `0` outer-only multipolygons, `0` highway+building overlaps, `1` barrier+architectural overlap, `5,029` Overijssel / `1,954` Twente `4,096 m` chunk-boundary straddlers as measured defect candidates).
- Accepted and closed by owner on `2026-12-14`. Visual verification of Regional 2D building rendering defects was **not** part of TKT-047 closure and transfers explicitly to [`TKT-048`](./TKT-048-regional-building-correctness.md).
