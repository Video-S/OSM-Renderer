# TKT-043 Regional Vector Map Benchmark Report

- **Generated:** 2026-12-13T15:30:06.042Z
- **Context:** `synthetic_harness` (linux / x64, Node v22.23.5)
- **Viewport:** 1280×720
- **Validation:** **PASSED**
- **Offline Air-Gapped Check:** PASSED (0 external map requests)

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

## Startup & Memory Milestones

- **Page Load → Overview Ready:** 3733.1 ms (manifest 49.4 ms, overview layers 91.9 ms, demo overlays enabled at startup: 0)
- **JS Heap Memory (Chromium `performance.memory`):** Post-Overview 80.3 MiB · Post-Cold-Zoom 86.9 MiB · Post-Pan 98.5 MiB · Post-Overlay-Stress 107.8 MiB · **Peak Observed: 107.8 MiB**

## Cold Zoom-In & First-Time Detail Layer / Chunk Loading

- **Transition:** 42 → 3 m/px over 1118.9 ms wall (40 rAF frames)
- **Actual rAF Frame Pacing:** Avg 27.91 ms · P50 33.30 ms · P95 33.40 ms · Max 66.70 ms (frames > 16.7 ms: 25, > 33.3 ms: 11)
- **Async Canvas2D Render Duration:** Avg 1.38 ms · P95 0.84 ms · Max 33.70 ms
- **Detail Layers Loaded Cold During Zoom:** `transport_secondary`, `settlements_minor`, `buildings_major`, `buildings_detail` (1 spatial chunks resident, 0 evicted)

| Layer | Fetch (ms) | Decode (ms) | OL Convert (ms) | Commit (ms) | Total (ms) | Features |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `extract_boundary` | 85.80 | 0.70 | 0.30 | 0.60 | 87.40 | 1 |
| `land_water_overview` | 86.50 | 0.30 | 1.00 | 0.70 | 88.50 | 19 |
| `transport_primary` | 88.70 | 0.10 | 0.30 | 0.20 | 89.30 | 10 |
| `settlements_major` | 87.80 | 0.00 | 0.30 | 0.30 | 88.40 | 13 |
| `transport_secondary` | 104.90 | 0.10 | 0.30 | 0.30 | 105.60 | 4 |
| `settlements_minor` | 83.80 | 0.00 | 0.20 | 0.20 | 84.20 | 7 |
| `buildings_major` | 101.50 | 0.20 | 0.40 | 0.30 | 102.40 | 8 |
| `buildings_detail` | 106.70 | 0.40 | 3.50 | 2.00 | 112.60 | 94 |

## Real Pointer Drag (`DragPan` Input at Regional Scale 16 m/px)

- **Mouse Drag:** (-220 px, 120 px) in 28 pointer steps → **rAF Avg 16.66 ms · P95 16.70 ms · Max 16.80 ms** (65 frames, >16.7 ms: 3, >33.3 ms: 0); Async Canvas2D P95 0.81 ms

## Interactive Drag Pan (`ViewHint.INTERACTING`) + Settled Re-Rasterization

| Scale | Res (m/px) | Layers | Chunks | Features | rAF Frames | rAF Avg (ms) | rAF P95 (ms) | >16.7 ms | >33.3 ms | Drag Canvas2D P95 (ms) | Settled Re-Render (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| overview | 42 | 8 | 1 | 156 | 66 | 16.67 | 16.80 | 6 | 0 | 0.87 | 7.70 |
| regional | 16 | 8 | 1 | 156 | 66 | 16.92 | 16.77 | 4 | 0 | 0.67 | 8.90 |
| district | 5 | 8 | 2 | 237 | 49 | 22.79 | 33.40 | 19 | 8 | 0.70 | 14.70 |
| local | 2.5 | 8 | 2 | 237 | 49 | 22.79 | 33.40 | 18 | 7 | 0.60 | 17.10 |

## Uncached Per-Frame Full Re-Rasterization (Programmatic Pan without Interaction Hint)

| Scale | Res (m/px) | rAF Frames | rAF Avg (ms) | rAF P95 (ms) | rAF Max (ms) | >16.7 ms | >33.3 ms | Async Canvas2D P95 (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| overview | 42 | 65 | 17.18 | 16.80 | 33.30 | 7 | 0 | 17.64 |
| regional | 16 | 66 | 16.67 | 16.80 | 16.80 | 5 | 0 | 11.30 |
| district | 5 | 61 | 18.30 | 33.40 | 33.40 | 7 | 4 | 16.30 |
| local | 2.5 | 50 | 22.33 | 33.40 | 33.40 | 17 | 9 | 22.67 |

## Synchronous Canvas2D `renderSync()` Cost (Isolated CPU Draw Time)

| Scale | Res (m/px) | Steps | Sync Avg (ms) | Sync P50 (ms) | Sync P95 (ms) | Sync Max (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| overview | 42 | 16 | 8.81 | 7.75 | 14.43 | 19.00 |
| regional | 16 | 16 | 8.66 | 8.50 | 10.25 | 12.50 |
| district | 5 | 16 | 12.12 | 11.80 | 15.13 | 15.20 |
| local | 2.5 | 16 | 15.69 | 15.20 | 19.98 | 22.00 |

## Dynamic Synthetic Operational Overlays (Explicitly Enabled for Benchmark)

| Profile | Units | Steps | Avg Tick + Render (ms) | Max Tick + Render (ms) |
| --- | ---: | ---: | ---: | ---: |
| Baseline Demo | 6 | 45 | 1.93 | 12.40 |
| Stressed Demo | 60 | 45 | 6.47 | 19.80 |

## Coordinate Round-Trip Interoperability (`EPSG:25832`)

- **Max UTM Error:** 0.0000 m (tolerance <= 0.25 m)

| Fixture | Expected UTM (E, N) | Error (m) | Tile ID | In Grid | In Overijssel | Status |
| --- | --- | ---: | --- | --- | --- | --- |
| Hengelo Center | 349419.5, 5792528.3 | 0.0000 | `tx_341_ty_5656` | yes | yes | PASS |
| Enschede Center | 356124.2, 5787765.2 | 0.0000 | `tx_347_ty_5652` | yes | yes | PASS |
| Almelo Center | 340819.1, 5803284.3 | 0.0000 | `tx_332_ty_5667` | yes | yes | PASS |
| Oldenzaal Center | 358847.3, 5797893.0 | 0.0000 | `tx_350_ty_5662` | yes | yes | PASS |
| East Extract Border (DE) | 368042.5, 5795613.0 | 0.0000 | `tx_359_ty_5659` | yes | no | PASS |
