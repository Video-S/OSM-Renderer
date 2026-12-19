# Benchmarks and Reports

Preserved measurement artifacts and their accompanying reports. Read each report's environment and methodology; results from different hardware and datasets are not automatically comparable.

| Report | Evidence |
| --- | --- |
| [M2.1 railway prototype](./m2-1-railway-prototype-report.md) | [Baseline JSON](./m2-1-baseline-data.json) |
| M2.2 production benchmarking | [Results JSON](./m2-2-production-benchmarks.json) |
| [TKT-019 Hengelo scaling](./tkt019-hengelo-scaling-report.md) | Regional scalability work |
| [TKT-020 road/planar scaling](./tkt020-hengelo-scaling-report.md) | Geometry cost investigation |
| [TKT-028 1,024 m tile experiment](./tkt028-1024m-tile-size-experiment.md) | Tile-size comparison |
| [TKT-028 streaming performance](./tkt028-m2b-streaming-performance-report.md) | Streaming hardware/memory measurements |
| [TKT-034 full-Twente baseline](./tkt034-full-twente-baseline.md) | Completed 120-shard / 1,920-tile bake & integrity baseline |
| [TKT-036 runtime foliage LOD](./tkt036-foliage-lod-optimization.md) | Runtime foliage canopy LOD, trunk suppression & frustum culling evaluation |
| [TKT-037 spatial batching feasibility](./tkt037-spatial-batching-feasibility.md) | Offline `1,024 m → 2,048 m / 4,096 m` tile consolidation & benchmark plan |
| [TKT-038 instanced feature picking](./tkt038-instanced-feature-picking.md) | Spatially accelerated instanced picking (`InstancedSpatialIndex`) & multi-mosaic benchmark plan |
| [TKT-039 streaming fluidity profiling](./tkt039-streaming-fluidity-profiling.md) | Camera-movement & streaming frame-time profiling instrumentation & benchmark plan |
| [TKT-040 non-blocking tile preparation](./tkt040-non-blocking-tile-preparation.md) | Compact zero-copy worker transfer, worker-side instanced BVH & main-thread tile prep evaluation |
| [TKT-041 hierarchical tile streaming](./tkt041-hierarchical-tile-streaming.md) | Uniform-viewport `1,024 m / 2,048 m / 4,096 m` hierarchical streaming, synthetic validation, full-Twente interactive verification & benchmark plan |
| [TKT-041-F1 frame-budgeted streaming](./tkt041-f1-frame-budgeted-streaming.md) | Shared per-frame streaming scheduler, offscreen 1×1 incremental GPU prep, deferred disposal, Section 12 transition critical-path analysis & F1 reference (`combined_prewarm`) |
| [TKT-041-F2 streaming throughput & granularity](./tkt041-f2-streaming-throughput-and-granularity.md) | Decoupled 8-stage bounded pipeline, compressed HTTP worker transfer, RTX 4060 Ti hardware validation (`f2_combined` accepted foundation), documented limitations & Candidate A/B/C granularity study |
| [TKT-042 local single-resolution baseline](./tkt042-local-single-resolution-streaming-baseline.md) | `local_single_resolution` baseline (`1,024 m`, provisional `0.25–16.0` zoom, `1,536 MiB` budgets, LRU reuse) & owner RTX 4060 Ti validation |
| [TKT-043 regional vector map](./tkt043-regional-vector-map.md) | Strictly offline OpenLayers v10 Canvas2D (`EPSG:25832`) + `RVMAP1` v1.2.0 complete buildings, adaptive chunk budgets & owner RTX 4060 Ti validation |
| [TKT-044 dual-map navigation & lifecycle](./tkt044-dual-map-navigation-and-lifecycle.md) | Single-active-renderer dual-map shell, origin-invariant UTM↔Local handoff, `full_release` default vs. experimental `bounded_warm_cache`, and `1920 × 1080` RTX 4060 Ti `12/12` hardware artifacts ([JSON](../../public/assets/aistudio/owner-tkt044-quiescence-full-release_762c969a.json) / [MD](../../public/assets/aistudio/owner-tkt044-quiescence-full-release_03920033.md)) |
| [TKT-047 geographic coverage & correctness audit](./tkt047-geographic-coverage-audit.md) | Closed empirical Overijssel + Twente OSM audit (`overijssel-261114-8ae28196`), 6-state Geographic Coverage Matrix, findings register (`F-01`–`F-11`), 10-domain World Builder readiness assessment, and owner audit artifacts ([JSON](../../public/assets/aistudio/tkt047-overijssel-audit_9f071b4f.json) / [MD](../../public/assets/aistudio/tkt047-overijssel-audit_1ffc922a.md)) |
| [TKT-048 regional building correctness](./tkt048-regional-building-correctness.md) | Closed (`2026-12-14`) `RVMAP1` v1.3.0 `F-01`–`F-04` fixes & owner empirical Twente verification (`454,890` buildings, `0` unexplained deltas, `0` chunk extent violations, explicit hardware benchmark waiver) |
| [TKT-049 regional road & path coverage](./tkt049-regional-road-and-path-coverage.md) | Closed (`2026-12-14`) `RVMAP1` v1.4.0 progressive 4-tier transport (`589,916` Twente features / `127,466` highways / `454,890` buildings [`17,061` major + `437,829` detail], `23.27 MiB`, `0` unexplained deltas, owner visual & perceived performance acceptance) |
| [TKT-050 regional land and water coverage](./tkt050-regional-land-and-water-coverage.md) | Closed. Owner accepted Twente v1.5.0 with 147,949 land and water features. |
| [TKT-051 Local 3D buildings](./tkt051-local-3d-building-correctness-and-coverage.md) | Closed 2026-12-15. Canonical v2 audit and matched geometry comparison accepted. Full Twente rebake and verification deferred. |
| [TKT-052 Local 3D land, ground cover & water](./tkt052-local-3d-land-and-water-coverage.md) | Closed (`2026-12-16`). Owner accepted 9-shard candidate (`39,646` land/water features, `0` non-land/water triangle deltas, `0` unexplained losses; [audit.json](../../public/assets/aistudio/audit_694c06df.json) / [audit.md](../../public/assets/aistudio/audit_3e927069.md) / [cost-vs-tkt051-v2.json](../../public/assets/aistudio/cost-vs-tkt051-v2_e5ad72cd.json)); full-region rebake deferred. |
| [TKT-053 Local 3D physical objects & access infrastructure](./tkt053-local-3d-physical-objects-and-access-infrastructure.md) | `closed` (2026-12-19). Owner accepted candidate-v2; [missing-building closure evidence](./tkt053-missing-building-investigation.md) includes remaining station limitation. |
| [TKT-055 optional 3DBAG](./tkt055-3dbag-integration.md) | Code integration authorized 2026-12-19; historical branch evidence, merged-code verification and remaining candidate validation/coverage work. |
| [TKT-056 authoritative physical building geometry](./tkt056-authoritative-building-geometry.md) | `in_progress` (2026-12-19). Authoritative pre-procedural 3DBAG resolution (`3dbag-v7-auth`), `plan-v3` screening, landmark diagnostics, entrance attachment, corrected policy comparison tooling, and Windows owner verification commands. |

Other benchmark datasets and raw harness code remain in the repository's top-level `benchmarks/` directory because they are used by executable tooling. The writers for the M2.1 and M2.2 reports now output to this directory.
