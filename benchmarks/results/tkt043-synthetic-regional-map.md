# TKT-043 Regional Vector Map Benchmark Report

- **Generated:** 2026-12-12T16:44:34.456Z
- **Context:** `synthetic_harness` (linux / x64, Node v22.23.5)
- **Viewport:** 1280×720
- **Validation:** **PASSED**
- **Offline Air-Gapped Check:** PASSED (0 external map requests)

## Package Metrics

- **Region:** `twente-full-1024m-synthetic` (`synthetic-twente-corridor-v1`, mode `synthetic`)
- **SQLite Pack Size:** 28.0 KiB (28,672 bytes)
- **Totals:** 61 features, 508 vertices, 16.6 KiB raw → 6.4 KiB deflated (2.59×)

| Layer | Tier | Features | Vertices | Raw (KiB) | Compressed (KiB) |
| --- | --- | ---: | ---: | ---: | ---: |
| `extract_boundary` | overview | 1 | 299 | 3.7 | 1.9 |
| `land_water_overview` | overview | 19 | 95 | 4.1 | 1.2 |
| `transport_primary` | overview | 10 | 46 | 2.4 | 1.0 |
| `settlements_major` | overview | 13 | 13 | 2.4 | 0.6 |
| `transport_secondary` | regional | 4 | 13 | 1.0 | 0.5 |
| `settlements_minor` | regional | 7 | 7 | 1.4 | 0.5 |
| `strategic_footprints` | district | 7 | 35 | 1.7 | 0.7 |

## Startup & Memory Milestones

- **Page Load → Overview Ready:** 5254.3 ms (manifest 40.0 ms, overview layers 144.5 ms)
- **JS Heap Memory (Chromium `performance.memory`):** Post-Overview 82.2 MiB · Post-Cold-Zoom 83.8 MiB · Post-Pan 92.4 MiB · Post-Overlay-Stress 96.3 MiB · **Peak Observed: 96.3 MiB**

## Cold Zoom-In & First-Time Detail Layer Loading

- **Transition:** 42 → 5 m/px over 1077.3 ms wall (39 rAF frames)
- **Actual rAF Frame Pacing:** Avg 27.77 ms · P50 33.30 ms · P95 33.40 ms · Max 66.60 ms (frames > 16.7 ms: 25, > 33.3 ms: 11)
- **Async Canvas2D Render Duration:** Avg 9.26 ms · P95 14.72 ms · Max 18.90 ms
- **Detail Layers Loaded Cold During Zoom:** `transport_secondary`, `settlements_minor`, `strategic_footprints`

| Layer | Fetch (ms) | Decode (ms) | OL Convert (ms) | Commit (ms) | Total (ms) | Features |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `extract_boundary` | 138.50 | 0.60 | 0.30 | 0.50 | 139.90 | 1 |
| `land_water_overview` | 138.80 | 0.20 | 0.70 | 0.70 | 140.40 | 19 |
| `transport_primary` | 140.30 | 0.00 | 0.90 | 0.40 | 141.60 | 10 |
| `settlements_major` | 141.50 | 0.10 | 0.20 | 0.20 | 142.00 | 13 |
| `transport_secondary` | 108.10 | 0.00 | 0.10 | 0.20 | 108.40 | 4 |
| `settlements_minor` | 95.00 | 0.00 | 0.40 | 0.10 | 95.50 | 7 |
| `strategic_footprints` | 105.20 | 0.10 | 0.20 | 0.20 | 105.70 | 7 |

## Continuous `rAF` Pan Frame Pacing (Steady State)

| Scale | Res (m/px) | Layers | Features | rAF Frames | rAF Avg (ms) | rAF P95 (ms) | rAF Max (ms) | >16.7 ms | >33.3 ms | Async Canvas2D P95 (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| overview | 42 | 7 | 61 | 72 | 16.67 | 16.80 | 16.80 | 6 | 0 | 12.50 |
| regional | 16 | 7 | 61 | 71 | 17.14 | 16.80 | 33.30 | 5 | 0 | 12.25 |
| district | 5 | 7 | 61 | 73 | 16.67 | 16.74 | 16.80 | 4 | 0 | 13.10 |

## Synchronous Canvas2D `renderSync()` Cost (Isolated CPU Draw Time)

| Scale | Res (m/px) | Steps | Sync Avg (ms) | Sync P50 (ms) | Sync P95 (ms) | Sync Max (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| overview | 42 | 18 | 9.19 | 9.00 | 12.93 | 13.10 |
| regional | 16 | 18 | 9.42 | 8.65 | 13.89 | 14.40 |
| district | 5 | 18 | 8.83 | 8.85 | 10.35 | 10.60 |

## Dynamic Synthetic Operational Overlays

| Profile | Units | Steps | Avg Tick + Render (ms) | Max Tick + Render (ms) |
| --- | ---: | ---: | ---: | ---: |
| Baseline Demo | 6 | 45 | 1.34 | 12.20 |
| Stressed Demo | 60 | 45 | 6.50 | 30.30 |

## Coordinate Round-Trip Interoperability (`EPSG:25832`)

- **Max UTM Error:** 0.0000 m (tolerance <= 0.25 m)

| Fixture | Expected UTM (E, N) | Error (m) | Tile ID | In Grid | In Overijssel | Status |
| --- | --- | ---: | --- | --- | --- | --- |
| Hengelo Center | 349419.5, 5792528.3 | 0.0000 | `tx_341_ty_5656` | yes | yes | PASS |
| Enschede Center | 356124.2, 5787765.2 | 0.0000 | `tx_347_ty_5652` | yes | yes | PASS |
| Almelo Center | 340819.1, 5803284.3 | 0.0000 | `tx_332_ty_5667` | yes | yes | PASS |
| Oldenzaal Center | 358847.3, 5797893.0 | 0.0000 | `tx_350_ty_5662` | yes | yes | PASS |
| East Extract Border (DE) | 368042.5, 5795613.0 | 0.0000 | `tx_359_ty_5659` | yes | no | PASS |
