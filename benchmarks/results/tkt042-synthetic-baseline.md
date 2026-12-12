# TKT-042 Local Single-Resolution Streaming Baseline Report

- **Generated:** 2026-12-12T14:29:48.906Z
- **Dataset Source:** `synthetic` (`synthetic-1024m-8x8`)
- **Fixed Tile Size:** 1024 m (8×8 = 64 tiles, 64 non-empty)
- **Physical Margins:** preload 1024 m / retain 2048 m
- **Local Zoom Bounds:** min 0.25 / max 16
- **CPU/BVH Budget:** 1536 MiB (pressure test: 16 MiB)
- **Viewport:** 1280×720 @ DPR 1 | **Theme:** `daylight`
- **WebGL Renderer:** `ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)` (Google Inc. (Google))
- **Renderer Classification:** **SOFTWARE RASTERIZER (SwiftShader synthetic harness — validates functional correctness, bounded memory, LRU reuse, failure recovery, and relative pipeline behavior; frame timings DO NOT represent hardware GPU performance)**

> **Warning:** Headless software WebGL (SwiftShader) detected. Results validate deterministic pipeline behavior and relative variant characteristics; do not use SwiftShader frame times for hardware GPU acceptance.

## 1. Variant & Scenario Comparison

| Variant | Foliage | Scenario | Frame p50 / p95 / p99 / max (ms) | Vis-Cov Ready (ms) | Cold Fetch / Attach | Evict / Cancel | Cache Hit / Evict | CPU/BVH (MiB) | Est. GPU (MiB) | Def Disp (MiB) | Draw Calls / Tris | Res Switches |
|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `local_legacy_single_res` | on | `stationary` | 100.3 / 183.3 / 183.3 / 183.3 | 0.0 (ready) | 0 / 0 | 0 / 0 | 0 / 0 | 0.5 | 0.4 | 0.0 | 380 / 4080 | 0 |
| `local_legacy_single_res` | on | `warm_pan` | 99.9 / 155.0 / 190.9 / 199.9 | 0.1 (ready) | 0 / 0 | 0 / 0 | 0 / 0 | 0.5 | 0.4 | 0.0 | 380 / 4080 | 0 |
| `local_legacy_single_res` | on | `cold_pan_boundaries` | 83.3 / 116.7 / 116.7 / 116.7 | 0.1 (ready) | 12 / 12 | 12 / 0 | 0 / 0 | 0.6 | 0.5 | 0.1 | 380 / 4080 | 0 |
| `local_legacy_single_res` | on | `bounded_zoom` | 100.0 / 200.0 / 200.0 / 200.0 | 0.2 (ready) | 36 / 13 | 3 / 31 | 0 / 0 | 0.8 | 0.6 | 0.0 | 570 / 6120 | 0 |
| `local_legacy_single_res` | on | `distant_jump` | 83.3 / 98.4 / 99.8 / 100.1 | 278.5 (ready) | 6 / 6 | 14 / 0 | 0 / 0 | 0.6 | 0.5 | 0.3 | 228 / 2448 | 0 |
| `local_legacy_single_res` | on | `rapid_reversal` | 83.2 / 100.1 / 140.0 / 150.0 | 0.3 (ready) | 24 / 24 | 20 / 0 | 0 / 0 | 0.7 | 0.6 | 0.1 | 456 / 4896 | 0 |
| `local_legacy_single_res` | on | `eviction_revisit` | 96.1 / 100.0 / 100.0 / 100.0 | 318.6 (ready) | 28 / 22 | 24 / 0 | 0 / 0 | 0.9 | 0.6 | 0.3 | 342 / 3672 | 0 |
| `local_legacy_single_res` | on | `failure_retry` | 83.4 / 110.0 / 115.3 / 116.6 | 183.5 (ready) | 6 / 6 | 14 / 0 | 0 / 0 | 0.5 | 0.4 | 0.2 | 228 / 2448 | 0 |
| `local_legacy_single_res` | on | `budget_pressure` | 83.3 / 149.9 / 150.0 / 150.0 | 0.1 (ready) | 28 / 28 | 12 / 0 | 0 / 0 | 1.0 | 0.8 | 0.1 | 684 / 7344 | 0 |
| `local_single_res` | on | `stationary` | 99.9 / 149.2 / 149.8 / 150.0 | 0.0 (ready) | 0 / 0 | 0 / 0 | 0 / 0 | 0.5 | 0.4 | 0.0 | 380 / 4080 | 0 |
| `local_single_res` | on | `warm_pan` | 83.3 / 118.0 / 139.8 / 145.2 | 0.1 (ready) | 0 / 0 | 0 / 0 | 0 / 0 | 0.5 | 0.4 | 0.0 | 380 / 4080 | 0 |
| `local_single_res` | on | `cold_pan_boundaries` | 83.4 / 101.7 / 113.6 / 116.6 | 0.3 (ready) | 12 / 12 | 0 / 0 | 0 / 0 | 0.8 | 0.6 | 0.0 | 380 / 4080 | 0 |
| `local_single_res` | on | `bounded_zoom` | 83.3 / 125.0 / 145.0 / 150.0 | 0.3 (ready) | 36 / 17 | 0 / 26 | 5 / 0 | 0.9 | 0.7 | 0.0 | 665 / 7140 | 0 |
| `local_single_res` | on | `distant_jump` | 100.0 / 100.0 / 100.0 / 100.0 | 288.4 (ready) | 8 / 7 | 0 / 0 | 2 / 0 | 1.1 | 0.9 | 0.0 | 399 / 4284 | 0 |
| `local_single_res` | on | `rapid_reversal` | 83.4 / 166.6 / 166.7 / 166.7 | 0.1 (ready) | 12 / 12 | 0 / 0 | 8 / 0 | 0.8 | 0.6 | 0.0 | 380 / 4080 | 0 |
| `local_single_res` | on | `eviction_revisit` | 100.0 / 162.4 / 192.4 / 199.9 | 277.2 (ready) | 14 / 14 | 0 / 0 | 14 / 0 | 0.8 | 0.7 | 0.0 | 456 / 4896 | 0 |
| `local_single_res` | on | `failure_retry` | 83.2 / 83.4 / 83.4 / 83.4 | 168.1 (ready) | 6 / 6 | 0 / 0 | 0 / 0 | 0.7 | 0.5 | 0.0 | 228 / 2448 | 0 |
| `local_single_res` | on | `budget_pressure` | 83.3 / 133.4 / 146.8 / 150.1 | 0.2 (ready) | 28 / 28 | 0 / 0 | 0 / 0 | 1.2 | 0.9 | 0.0 | 798 / 8568 | 0 |
| `local_single_res_gpu_prep` | on | `stationary` | 83.3 / 168.4 / 180.4 / 183.4 | 0.0 (ready) | 0 / 0 | 0 / 0 | 0 / 0 | 0.5 | 0.4 | 0.0 | 380 / 4080 | 0 |
| `local_single_res_gpu_prep` | on | `warm_pan` | 83.3 / 139.6 / 148.0 / 150.1 | 2.2 (ready) | 0 / 0 | 0 / 0 | 0 / 0 | 0.7 | 0.6 | 0.0 | 513 / 5508 | 0 |
| `local_single_res_gpu_prep` | on | `cold_pan_boundaries` | 100.0 / 149.9 / 150.0 / 150.0 | 0.1 (ready) | 12 / 6 | 0 / 0 | 0 / 0 | 0.8 | 0.6 | 0.0 | 342 / 3672 | 0 |
| `local_single_res_gpu_prep` | on | `bounded_zoom` | 75.0 / 121.6 / 150.0 / 150.0 | 1479.7 (ready) | 48 / 28 | 0 / 28 | 6 / 0 | 1.3 | 1.0 | 0.0 | 912 / 9792 | 0 |
| `local_single_res_gpu_prep` | on | `distant_jump` | 91.7 / 135.1 / 147.0 / 150.0 | 1020.0 (ready) | 6 / 6 | 0 / 0 | 0 / 0 | 0.7 | 0.5 | 0.0 | 228 / 2448 | 0 |
| `local_single_res_gpu_prep` | on | `rapid_reversal` | 83.2 / 133.4 / 159.7 / 166.7 | 0.1 (ready) | 12 / 9 | 0 / 0 | 12 / 0 | 0.8 | 0.6 | 0.0 | 456 / 4896 | 0 |
| `local_single_res_gpu_prep` | on | `eviction_revisit` | 83.3 / 118.3 / 143.7 / 150.0 | 206.6 (ready) | 14 / 13 | 0 / 0 | 14 / 0 | 0.8 | 0.7 | 0.0 | 456 / 4896 | 0 |
| `local_single_res_gpu_prep` | on | `failure_retry` | 116.7 / 211.5 / 255.6 / 266.6 | 1067.2 (ready) | 6 / 6 | 0 / 0 | 0 / 0 | 0.7 | 0.5 | 0.0 | 228 / 2448 | 0 |
| `local_single_res_gpu_prep` | on | `budget_pressure` | 66.7 / 113.4 / 142.0 / 150.0 | 0.1 (ready) | 28 / 18 | 0 / 1 | 0 / 0 | 1.2 | 0.9 | 0.0 | 570 / 6120 | 0 |

## 2. Visible World Dimensions at Reference Viewports

| Viewport | Zoom (px/m) | Visible Width (m) | Visible Depth (m, tilted) |
|---|---:|---:|---:|
| 1280x720 | 0.25 | 5120 | 5070 |
| 1280x720 | 0.35 | 3657 | 3621 |
| 1280x720 | 0.50 | 2560 | 2535 |
| 1280x720 | 1.00 | 1280 | 1268 |
| 1280x720 | 2.00 | 640 | 634 |
| 1280x720 | 4.00 | 320 | 317 |
| 1280x720 | 16.00 | 80 | 79 |
| 1920x1080 | 0.25 | 7680 | 7605 |
| 1920x1080 | 0.35 | 5486 | 5432 |
| 1920x1080 | 0.50 | 3840 | 3802 |
| 1920x1080 | 1.00 | 1920 | 1901 |
| 1920x1080 | 2.00 | 960 | 951 |
| 1920x1080 | 4.00 | 480 | 475 |
| 1920x1080 | 16.00 | 120 | 119 |
| 2560x1440 | 0.25 | 10240 | 10140 |
| 2560x1440 | 0.35 | 7314 | 7243 |
| 2560x1440 | 0.50 | 5120 | 5070 |
| 2560x1440 | 1.00 | 2560 | 2535 |
| 2560x1440 | 2.00 | 1280 | 1268 |
| 2560x1440 | 4.00 | 640 | 634 |
| 2560x1440 | 16.00 | 160 | 158 |
