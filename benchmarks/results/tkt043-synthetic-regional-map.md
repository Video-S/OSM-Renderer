# TKT-043 Regional Vector Map Benchmark Report

- **Generated:** 2026-12-12T16:11:36.244Z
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

## Startup & Pan/Zoom Responsiveness

- **Page Load → Overview Ready:** 3886.1 ms (manifest 46.3 ms, overview layers 153.7 ms)
- **JS Heap Used (Post-Load):** 80.3 MiB

| Scale | Res (m/px) | Loaded Layers | Features | Vertices | Pan Avg (ms) | Pan P95 (ms) | Pan Max (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| overview | 42 | 4 | 43 | 453 | 13.90 | 27.77 | 45.70 |
| regional | 16 | 6 | 54 | 473 | 10.32 | 12.97 | 16.80 |
| district | 5 | 7 | 61 | 508 | 9.23 | 11.22 | 12.50 |

## Dynamic Synthetic Operational Overlays

| Profile | Units | Steps | Avg Tick + Render (ms) | Max Tick + Render (ms) |
| --- | ---: | ---: | ---: | ---: |
| Baseline Demo | 6 | 45 | 1.37 | 5.50 |
| Stressed Demo | 60 | 45 | 4.39 | 9.50 |

## Coordinate Round-Trip Interoperability (`EPSG:25832`)

- **Max UTM Error:** 0.0000 m (tolerance <= 0.25 m)

| Fixture | Expected UTM (E, N) | Error (m) | Tile ID | In Grid | In Overijssel | Status |
| --- | --- | ---: | --- | --- | --- | --- |
| Hengelo Center | 349419.5, 5792528.3 | 0.0000 | `tx_341_ty_5656` | yes | yes | PASS |
| Enschede Center | 356124.2, 5787765.2 | 0.0000 | `tx_347_ty_5652` | yes | yes | PASS |
| Almelo Center | 340819.1, 5803284.3 | 0.0000 | `tx_332_ty_5667` | yes | yes | PASS |
| Oldenzaal Center | 358847.3, 5797893.0 | 0.0000 | `tx_350_ty_5662` | yes | yes | PASS |
| East Extract Border (DE) | 368042.5, 5795613.0 | 0.0000 | `tx_359_ty_5659` | yes | no | PASS |
