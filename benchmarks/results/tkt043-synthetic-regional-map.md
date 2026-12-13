# TKT-043 Regional Vector Map Benchmark Report

- **Generated:** 2026-12-13T16:24:19.283Z
- **Context:** `synthetic_harness` · policy `optimized` (linux / x64, Node v22.23.5)
- **Viewport:** 1280×720
- **Validation:** **PASSED**
- **Strict Offline Air-Gapped Check:** PASSED (0 external requests of any kind, including fonts)

## Package Metrics

- **Schema / Region:** `RVMAP1 v1.2.0` · `twente-full-1024m-synthetic` (`synthetic-twente-corridor-v1`, mode `synthetic`)
- **SQLite Pack Size:** 52.0 KiB (53,248 bytes)
- **Totals:** 532 features, 2,863 vertices, 105.7 KiB raw → 16.2 KiB deflated (6.52×), 6 verified spatial chunks

| Layer | Tier | Delivery | Features | Vertices | Raw (KiB) | Compressed (KiB) |
| --- | --- | --- | ---: | ---: | ---: | ---: |
| `extract_boundary` | overview | monolithic | 1 | 299 | 3.7 | 1.9 |
| `land_water_overview` | overview | monolithic | 19 | 95 | 4.1 | 1.2 |
| `transport_primary` | overview | monolithic | 10 | 46 | 2.4 | 1.0 |
| `settlements_major` | overview | monolithic | 13 | 13 | 2.4 | 0.6 |
| `transport_secondary` | regional | monolithic | 4 | 13 | 1.0 | 0.5 |
| `settlements_minor` | regional | monolithic | 7 | 7 | 1.4 | 0.5 |
| `buildings_major` | district | monolithic | 8 | 40 | 2.1 | 0.8 |
| `buildings_detail` | local | chunked (6 chunks) | 470 | 2,350 | 88.6 | 9.7 |

## Startup & Memory Milestones (Settled vs. Diagnostic Post-GC Retained Heap)

- **Page Load → Overview Ready:** 3275.9 ms (manifest 40.3 ms, overview layers 72.4 ms, demo overlays enabled at startup: 0)
- **Peak Observed JS Heap (Transient + Retained):** **91.4 MiB**

| Milestone | Settled JS Heap | Diagnostic Post-GC Retained Heap |
| --- | ---: | ---: |
| Post-Overview Load | 80.4 MiB | 80.0 MiB |
| Post-Cold-Detail-Zoom | 83.4 MiB | 80.8 MiB |
| Post-Continuous-Pan | 89.6 MiB | 81.8 MiB |
| Post-Urban-Multi-Hub Churn | 85.0 MiB | 82.4 MiB |
| Post-Zoom-Out Inactive Release | 83.5 MiB | 81.9 MiB |
| Post-Overlay-Stress | 89.3 MiB | 83.3 MiB |

## Baseline (`v1.2.0`) vs. Optimized Memory Policy Comparison

| Metric | v1.2.0 Baseline | Optimized (Default) | Delta / Notes |
| --- | ---: | ---: | --- |
| Peak Observed JS Heap | 91.5 MiB | 91.4 MiB | -0.1 MiB (-0.1%) |
| Post-Overview Retained (Post-GC) | 80.0 MiB | 80.0 MiB | Direct flat OL decode + lean props |
| Post-Cold-Zoom Retained (Post-GC) | 80.9 MiB | 80.8 MiB | Concurrency cap=2 + lean buildings |
| Post-Urban-Churn Retained (Post-GC) | 82.5 MiB | 82.4 MiB | -0.1 MiB |
| Post-Zoom-Out Retained (Post-GC) | 82.7 MiB | 81.9 MiB | -0.7 MiB |
| Peak Resident Building Chunks | 6 | 6 | Adaptive chunk + feature + byte budget |
| Peak Resident Building Features | 470 | 470 | Visible viewport strictly protected |
| Evicted Chunks (LRU) | 0 | 0 | Adaptive LRU eviction |
| Zoom-Out Chunks Remaining / Released | 6 / 0 | 0 / 7 | Released via `VectorSource.clear(true)` |
| Stale Chunks Aborted / Skipped | 0 | 0 | Rapid navigation churn |
| Evicted Hub Revisit Reload Wall | 25.7 ms | 22.2 ms | Reload trade-off after eviction |
| Regional Interactive Drag P95 | 16.70 ms | 16.70 ms | Interactivity preserved |
| Local Interactive Drag P95 | 33.38 ms | 33.40 ms | Interactivity preserved |

## Memory & Spatial Chunk Lifecycle Stress Suite

- **1. Urban Multi-Hub Navigation (11 stops across 6 available building chunks):** Observed 6 distinct chunks; resident after churn = 6 chunks (470 detail buildings); peak resident = 6 chunks (470 detail buildings); **evictions = 0**; Settled 85.0 MiB / Post-GC 82.4 MiB (Peak 84.8 MiB)
- **2. Evicted Area Revisit (Hengelo):** Wall reload = **22.2 ms**, reloaded chunks = 0, resident chunks after = 6, failed layers = 0; Settled 82.9 MiB / Post-GC 82.5 MiB
- **3. Zoom-Out Inactive Release (3 → 24 m/px, grace 600 ms):** Pre-release = 6 chunks (470 detail buildings, Post-GC 82.5 MiB) → During grace = 6 chunks → Post-release = **0 chunks** (7 released, Post-GC 81.9 MiB, reclaimed **0.5 MiB**)
- **4. Rapid Navigation Stale-Request Churn (6 rapid jumps @ 25 ms dwell):** Stale chunks aborted/skipped = **0**, settled resident chunks = 6, total evictions = 0, failed layers = 0; Settled 85.0 MiB / Post-GC 82.4 MiB (Peak 86.9 MiB)

## Cold Zoom-In & First-Time Detail Layer / Chunk Loading

- **Transition:** 42 → 3 m/px over 664.4 ms wall (20 rAF frames)
- **Actual rAF Frame Pacing:** Avg 33.34 ms · P50 33.35 ms · P95 50.93 ms · Max 66.70 ms (frames > 16.7 ms: 14, > 33.3 ms: 10)
- **Async Canvas2D Render Duration:** Avg 3.44 ms · P95 10.98 ms · Max 44.30 ms
- **Detail Layers Loaded Cold During Zoom:** `transport_secondary`, `settlements_minor`, `buildings_major`, `buildings_detail` (1 spatial chunks resident, 0 evicted)

| Layer | Fetch (ms) | Decode (ms) | OL Convert (ms) | Commit (ms) | Total (ms) | Features |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `extract_boundary` | 67.40 | 0.00 | 0.90 | 0.60 | 68.90 | 1 |
| `land_water_overview` | 67.90 | 0.00 | 0.60 | 0.60 | 69.10 | 19 |
| `transport_primary` | 69.30 | 0.00 | 0.30 | 0.10 | 69.70 | 10 |
| `settlements_major` | 68.60 | 0.00 | 0.20 | 0.20 | 69.00 | 13 |
| `transport_secondary` | 102.50 | 0.00 | 0.40 | 1.40 | 104.30 | 4 |
| `settlements_minor` | 111.20 | 0.00 | 0.30 | 0.10 | 111.60 | 7 |
| `buildings_major` | 121.60 | 0.00 | 0.40 | 0.30 | 122.30 | 8 |
| `buildings_detail` | 104.80 | 0.00 | 1.10 | 1.60 | 107.50 | 94 |

## Real Pointer Drag (`DragPan` Input at Regional Scale 16 m/px)

- **Mouse Drag:** (-220 px, 120 px) in 28 pointer steps → **rAF Avg 16.66 ms · P95 16.80 ms · Max 16.80 ms** (66 frames, >16.7 ms: 5, >33.3 ms: 0); Async Canvas2D P95 0.80 ms

## Interactive Drag Pan (`ViewHint.INTERACTING`) + Settled Re-Rasterization

| Scale | Res (m/px) | Layers | Chunks | Features | rAF Frames | rAF Avg (ms) | rAF P95 (ms) | >16.7 ms | >33.3 ms | Drag Canvas2D P95 (ms) | Settled Re-Render (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| overview | 42 | 7 | 0 | 62 | 34 | 16.66 | 16.70 | 1 | 0 | 0.90 | 6.00 |
| regional | 16 | 7 | 0 | 62 | 33 | 16.67 | 16.70 | 1 | 0 | 0.83 | 7.40 |
| district | 5 | 8 | 2 | 237 | 26 | 21.15 | 33.40 | 8 | 3 | 0.78 | 11.10 |
| local | 2.5 | 8 | 2 | 237 | 26 | 21.15 | 33.40 | 9 | 4 | 0.40 | 11.40 |

## Uncached Per-Frame Full Re-Rasterization (Programmatic Pan without Interaction Hint)

| Scale | Res (m/px) | rAF Frames | rAF Avg (ms) | rAF P95 (ms) | rAF Max (ms) | >16.7 ms | >33.3 ms | Async Canvas2D P95 (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| overview | 42 | 34 | 16.67 | 16.73 | 16.80 | 2 | 0 | 8.54 |
| regional | 16 | 33 | 16.67 | 16.70 | 16.80 | 1 | 0 | 10.52 |
| district | 5 | 30 | 18.34 | 25.93 | 50.00 | 4 | 2 | 23.91 |
| local | 2.5 | 33 | 17.17 | 16.70 | 33.30 | 1 | 0 | 17.16 |

## Synchronous Canvas2D `renderSync()` Cost (Isolated CPU Draw Time)

| Scale | Res (m/px) | Steps | Sync Avg (ms) | Sync P50 (ms) | Sync P95 (ms) | Sync Max (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| overview | 42 | 8 | 6.64 | 5.75 | 10.56 | 11.40 |
| regional | 16 | 8 | 7.09 | 6.50 | 9.28 | 9.80 |
| district | 5 | 8 | 11.38 | 9.60 | 19.49 | 23.90 |
| local | 2.5 | 8 | 12.81 | 12.20 | 15.69 | 15.90 |

## Dynamic Synthetic Operational Overlays (Explicitly Enabled for Benchmark)

| Profile | Units | Steps | Avg Tick + Render (ms) | Max Tick + Render (ms) |
| --- | ---: | ---: | ---: | ---: |
| Baseline Demo | 6 | 20 | 2.00 | 3.40 |
| Stressed Demo | 60 | 20 | 5.38 | 13.00 |

## Coordinate Round-Trip Interoperability (`EPSG:25832`)

- **Max UTM Error:** 0.0000 m (tolerance <= 0.25 m)

| Fixture | Expected UTM (E, N) | Error (m) | Tile ID | In Grid | In Overijssel | Status |
| --- | --- | ---: | --- | --- | --- | --- |
| Hengelo Center | 349419.5, 5792528.3 | 0.0000 | `tx_341_ty_5656` | yes | yes | PASS |
| Enschede Center | 356124.2, 5787765.2 | 0.0000 | `tx_347_ty_5652` | yes | yes | PASS |
| Almelo Center | 340819.1, 5803284.3 | 0.0000 | `tx_332_ty_5667` | yes | yes | PASS |
| Oldenzaal Center | 358847.3, 5797893.0 | 0.0000 | `tx_350_ty_5662` | yes | yes | PASS |
| East Extract Border (DE) | 368042.5, 5795613.0 | 0.0000 | `tx_359_ty_5659` | yes | no | PASS |
