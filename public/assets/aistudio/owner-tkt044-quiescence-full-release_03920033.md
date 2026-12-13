# TKT-044 — Dual-Map Navigation & Resource Lifecycle Benchmark Report

- **Generated:** 2026-12-13T19:21:43.085Z
- **Dataset Mode:** `local_files`
- **Local Mosaic:** `C:\Users\igord\Downloads\OSM Renderer\OSM-Renderer-verified\data\osm\twente-full-1024m-foliage-fix\mosaic.json`
- **Regional Vector Pack:** `C:\Users\igord\Downloads\OSM Renderer\OSM-Renderer-verified\data\osm\regional-vector-map\twente-full-v12.rvmap.sqlite`
- **Viewport:** 1920 × 1080
- **WebGL Renderer:** ANGLE (NVIDIA, NVIDIA GeForce RTX 4060 Ti (0x00002803) Direct3D11 vs_5_0 ps_5_0, D3D11) (hardware WebGL)
- **Cycles per Policy:** 6
- **Streaming Quiescence Timeout:** 10000 ms

> **Measurement boundary:** Chromium JS heap (settled and diagnostic post-GC via CDP HeapProfiler.collectGarbage) and WebGL gl.info counters measure JavaScript object retention and tracked Three.js allocations only. They do NOT establish total OS browser process or GPU driver memory release.

## Summary by Transition Policy

| Policy | Valid | Init Local (ms) | Median L→R (ms) | Median R→L (ms) | Median Quiescence (ms) | Distant Handoff (ms) | Intervening Tiles | Peak Post-GC JS Heap (MiB) | Steady-State Local Post-GC Drift (MiB) | Avg Cycle Transfer (KiB) |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `full_release` | PASS | 2388.55 | 115.33 | 397.1 | 63.87 | 328.31 | 0 | 340.37 | -9.35 | 2808.1 |

## Detailed Results — `full_release`

- **Distant destination handoff:** `tx_314_ty_5677` (29828.1 m from origin), status `ready`, error 0 m, tiles at readiness: 10/6, quiescence: 58.49 ms (final 16/0, quiesced=true), requested 16 tiles, intervening tiles: 0, post-arrival frame P95: 16.7 ms.
- **Dense urban regional-to-local lifecycle:** chunk `85:1414` (35500 detail features) -> `tx_341_ty_5658`; regional urban zoom loaded 2 detail chunk(s) (90204 features, post-GC 261.54 MiB); R→L 838.81 ms (status `ready`, err 0 m, at readiness 12/13, quiescence 319.7 ms -> 25/0, intervening 0, regional disposed: true); ordinary local pan 1086.1 m (overlay shown: false, status `ready`); L→R 101.06 ms (local disposed: true); post-zoom-out detail chunks remaining: 0 (post-GC 263.98 MiB).
- **Rapid toggle / cancellation:** final mode `local`, status `ready`, error 0 m, cancelled transitions recorded: 2, settled in 272.53 ms.
- **Validation checks (ALL PASSED):**
  - `singleRendererMountedEveryStep`: PASS
  - `localDiagnosticsAvailableEveryStep`: PASS
  - `allTransitionsGeographicallyReady`: PASS
  - `zeroExternalNetworkRequests`: PASS
  - `zeroPageOrConsoleErrors`: PASS
  - `distantDestinationAccurate`: PASS
  - `zeroInterveningTilesOnDistantHandoff`: PASS
  - `denseUrbanLifecycleAndInactiveCleanup`: PASS
  - `ordinaryLocalPanRemainsNonBlocking`: PASS
  - `rapidCancellationSettledCleanly`: PASS
  - `zeroPendingTilesAfterSettledCycles`: PASS
  - `localCameraRestoredOnOrdinaryReturn`: PASS

| Cycle | Dest Tile | Readiness (R/L) | L→R (ms) | R→L (ms) | Err (m) | Readiness Tiles (L/P) | Quiescence (ms) | Final Tiles (L/P) | Local Req | Transfer (KiB) | Reg Post-GC (MiB) | Local Post-GC (MiB) | WebGL Geom/Tex | Post-Local P95 (ms) |
|---:|---|---|---:|---:|---:|---|---:|---|---:|---:|---:|---:|---|---:|
| 1 | `tx_314_ty_5677` | ready/ready | 64 | 270.69 | 0 | 9/7 | 52.69 | 16/0 | 16 | 3906.4 | 114.06 | 104.2 | 102/1 | 16.8 |
| 2 | `tx_358_ty_5649` | ready/ready | 98.01 | 244.58 | 0 | 9/16 | 56.94 | 25/0 | 17 | 1715.5 | 114.3 | 92.73 | 6/1 | 16.8 |
| 3 | `tx_314_ty_5677` | ready/ready | 78.01 | 277.17 | 0 | 9/7 | 68.15 | 16/0 | 15 | 3889.2 | 114.41 | 104.52 | 102/1 | 16.75 |
| 4 | `tx_358_ty_5649` | ready/ready | 132.64 | 517.02 | 0 | 8/17 | 63.58 | 25/0 | 17 | 1715.5 | 114.55 | 94.29 | 6/1 | 16.8 |
| 5 | `tx_314_ty_5677` | ready/ready | 174.76 | 648.2 | 0 | 10/6 | 123.11 | 16/0 | 16 | 3906.4 | 116.02 | 106.15 | 102/1 | 16.7 |
| 6 | `tx_358_ty_5649` | ready/ready | 157.48 | 539.16 | 0 | 9/16 | 64.16 | 25/0 | 17 | 1715.5 | 116.15 | 94.85 | 6/1 | 16.7 |
