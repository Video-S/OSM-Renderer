# TKT-042 Local Single-Resolution Streaming Baseline Report

- **Generated:** 2026-12-12T15:16:03.603Z
- **Dataset Source:** `synthetic` (`synthetic-1024m-8x8`)
- **Fixed Tile Size:** 1024 m (8×8 = 64 tiles, 64 non-empty)
- **Physical Margins:** preload 1024 m / retain 2048 m
- **Local Zoom Bounds:** min 0.25 / max 16
- **CPU/BVH Budget:** 1536 MiB (pressure test: 0.5 MiB)
- **Viewport:** 1280×720 @ DPR 1 | **Theme:** `daylight`
- **WebGL Renderer:** `ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)` (Google Inc. (Google))
- **Renderer Classification:** **SOFTWARE RASTERIZER (SwiftShader synthetic harness — validates functional correctness, bounded memory, LRU reuse, failure recovery, and relative pipeline behavior; frame timings DO NOT represent hardware GPU performance)**
- **Validation Summary:** **27/27 passed**, **0 failed**, **0 inconclusive**

> **Warning:** Headless software WebGL (SwiftShader) detected. Results validate deterministic pipeline behavior and relative variant characteristics; do not use SwiftShader frame times for hardware GPU acceptance.

## 1. Variant & Scenario Comparison

| Variant | Foliage | Scenario | Status | Frame p50 / p95 / p99 / max (ms) | Vis-Cov Ready (ms) | Cold Fetch / Attach | Evict / Cancel | Cache Hit / Evict | Peak / End CPU+BVH (MiB) | Peak / End Est. GPU (MiB) | Budget Outcome | Res Switches |
|---|---|---|---|---:|---:|---:|---:|---:|---:|---:|---|---:|
| `local_legacy_single_res` | on | `stationary` | `passed` | 50.1 / 146.3 / 161.7 / 165.6 | 0.0 (ready) | 0 / 0 | 0 / 0 | 0 / 0 | 0.53 / 0.53 | 0.41 / 0.41 | `unbounded_legacy` | 0 |
| `local_legacy_single_res` | on | `warm_pan` | `passed` | 83.3 / 136.6 / 160.6 / 166.6 | 0.0 (ready) | 0 / 0 | 0 / 0 | 0 / 0 | 0.50 / 0.50 | 0.39 / 0.39 | `unbounded_legacy` | 0 |
| `local_legacy_single_res` | on | `cold_pan_boundaries` | `passed` | 91.6 / 179.2 / 209.2 / 216.7 | 0.2 (ready) | 12 / 12 | 12 / 0 | 0 / 0 | 0.65 / 0.58 | 0.49 / 0.45 | `unbounded_legacy` | 0 |
| `local_legacy_single_res` | on | `bounded_zoom` | `passed` | 83.4 / 155.1 / 177.7 / 183.3 | 216.4 (ready) | 46 / 29 | 7 / 27 | 0 / 0 | 1.05 / 1.05 | 0.82 / 0.82 | `unbounded_legacy` | 0 |
| `local_legacy_single_res` | on | `distant_jump` | `passed` | 83.3 / 98.2 / 99.6 / 99.9 | 264.2 (ready) | 6 / 6 | 14 / 0 | 0 / 0 | 0.60 / 0.58 | 0.45 / 0.45 | `unbounded_legacy` | 0 |
| `local_legacy_single_res` | on | `rapid_reversal` | `passed` | 66.8 / 133.3 / 146.6 / 149.9 | 0.1 (ready) | 24 / 24 | 20 / 0 | 0 / 0 | 0.70 / 0.68 | 0.53 / 0.53 | `unbounded_legacy` | 0 |
| `local_legacy_single_res` | on | `eviction_revisit` | `passed` | 83.4 / 135.7 / 158.3 / 164.0 | 305.4 (ready) | 28 / 22 | 24 / 0 | 0 / 0 | 0.90 / 0.90 | 0.58 / 0.58 | `unbounded_legacy` | 0 |
| `local_legacy_single_res` | on | `failure_retry` | `passed` | 83.3 / 140.0 / 148.0 / 150.0 | 182.8 (ready) | 6 / 6 | 14 / 0 | 0 / 0 | 0.55 / 0.53 | 0.41 / 0.41 | `unbounded_legacy` | 0 |
| `local_legacy_single_res` | on | `budget_pressure` | `passed` | 83.3 / 150.0 / 175.6 / 182.0 | 0.2 (ready) | 28 / 28 | 12 / 0 | 0 / 0 | 1.20 / 0.95 | 0.94 / 0.74 | `unbounded_legacy` | 0 |
| `local_single_res` | on | `stationary` | `passed` | 83.3 / 99.9 / 100.0 / 100.0 | 0.0 (ready) | 0 / 0 | 0 / 0 | 0 / 0 | 0.50 / 0.50 | 0.39 / 0.39 | `within_budget` | 0 |
| `local_single_res` | on | `warm_pan` | `passed` | 83.2 / 100.1 / 126.1 / 133.4 | 0.2 (ready) | 0 / 0 | 0 / 0 | 0 / 0 | 0.68 / 0.68 | 0.53 / 0.53 | `within_budget` | 0 |
| `local_single_res` | on | `cold_pan_boundaries` | `passed` | 83.4 / 115.9 / 169.8 / 183.3 | 0.1 (ready) | 12 / 12 | 0 / 0 | 0 / 0 | 0.80 / 0.80 | 0.62 / 0.62 | `within_budget` | 0 |
| `local_single_res` | on | `bounded_zoom` | `passed` | 83.3 / 148.3 / 149.7 / 150.0 | 140.4 (ready) | 32 / 16 | 0 / 22 | 12 / 0 | 1.25 / 1.25 | 0.97 / 0.97 | `within_budget` | 0 |
| `local_single_res` | on | `distant_jump` | `passed` | 100.1 / 112.6 / 113.7 / 114.0 | 318.1 (ready) | 6 / 6 | 0 / 0 | 0 / 0 | 0.65 / 0.65 | 0.51 / 0.51 | `within_budget` | 0 |
| `local_single_res` | on | `rapid_reversal` | `passed` | 83.3 / 120.0 / 143.9 / 149.9 | 0.1 (ready) | 12 / 12 | 0 / 0 | 12 / 0 | 0.80 / 0.80 | 0.62 / 0.62 | `within_budget` | 0 |
| `local_single_res` | on | `eviction_revisit` | `passed` | 83.3 / 131.7 / 146.4 / 150.1 | 245.4 (ready) | 14 / 14 | 0 / 0 | 14 / 0 | 0.85 / 0.85 | 0.66 / 0.66 | `within_budget` | 0 |
| `local_single_res` | on | `failure_retry` | `passed` | 69.3 / 83.3 / 83.3 / 83.3 | 95.8 (ready) | 6 / 6 | 0 / 0 | 0 / 0 | 0.65 / 0.65 | 0.51 / 0.51 | `within_budget` | 0 |
| `local_single_res` | on | `budget_pressure` | `passed` | 66.7 / 131.6 / 143.1 / 145.8 | 0.1 (ready) | 13 / 12 | 11 / 1 | 0 / 0 | 0.58 / 0.50 | 0.39 / 0.39 | `budget_exception_visible_protected` | 0 |
| `local_single_res_gpu_prep` | on | `stationary` | `passed` | 83.3 / 133.4 / 160.0 / 166.7 | 0.0 (ready) | 0 / 0 | 0 / 0 | 0 / 0 | 0.50 / 0.50 | 0.39 / 0.39 | `within_budget` | 0 |
| `local_single_res_gpu_prep` | on | `warm_pan` | `passed` | 83.3 / 100.0 / 153.4 / 166.7 | 0.1 (ready) | 0 / 0 | 0 / 0 | 0 / 0 | 0.50 / 0.50 | 0.39 / 0.39 | `within_budget` | 0 |
| `local_single_res_gpu_prep` | on | `cold_pan_boundaries` | `passed` | 83.3 / 121.7 / 157.7 / 166.7 | 0.1 (ready) | 12 / 9 | 0 / 0 | 0 / 0 | 0.80 / 0.80 | 0.62 / 0.62 | `within_budget` | 0 |
| `local_single_res_gpu_prep` | on | `bounded_zoom` | `passed` | 100.0 / 150.0 / 163.1 / 166.8 | 871.0 (ready) | 39 / 16 | 0 / 28 | 6 / 0 | 0.98 / 0.98 | 0.76 / 0.76 | `within_budget` | 0 |
| `local_single_res_gpu_prep` | on | `distant_jump` | `passed` | 111.2 / 125.8 / 131.8 / 133.3 | 1032.1 (ready) | 6 / 6 | 0 / 0 | 0 / 0 | 0.65 / 0.65 | 0.51 / 0.51 | `within_budget` | 0 |
| `local_single_res_gpu_prep` | on | `rapid_reversal` | `passed` | 83.2 / 133.4 / 146.6 / 149.9 | 0.2 (ready) | 12 / 10 | 0 / 0 | 12 / 0 | 0.80 / 0.80 | 0.62 / 0.62 | `within_budget` | 0 |
| `local_single_res_gpu_prep` | on | `eviction_revisit` | `passed` | 83.4 / 121.7 / 157.6 / 166.6 | 224.5 (ready) | 14 / 12 | 0 / 0 | 14 / 0 | 0.85 / 0.85 | 0.66 / 0.66 | `within_budget` | 0 |
| `local_single_res_gpu_prep` | on | `failure_retry` | `passed` | 83.3 / 115.0 / 129.6 / 133.3 | 745.1 (ready) | 6 / 6 | 0 / 0 | 0 / 0 | 0.65 / 0.65 | 0.51 / 0.51 | `within_budget` | 0 |
| `local_single_res_gpu_prep` | on | `budget_pressure` | `passed` | 66.8 / 130.1 / 171.3 / 183.2 | 107.0 (ready) | 13 / 12 | 13 / 0 | 0 / 0 | 0.58 / 0.48 | 0.39 / 0.37 | `budget_exception_visible_protected` | 0 |

## 2. Peak Queue Residency & Budget Enforcement Telemetry

| Variant | Scenario | Cap (MiB) | Peak Loaded / Loading | Peak Q / F / R / D / C / Disp / Cache | Peak Queued / Disp (MiB) | Budg Evict / Press / Exc | Oversized Adm | Notes |
|---|---|---:|---:|---:|---:|---:|---:|---|
| `local_legacy_single_res` | `stationary` | 1536 | 21 / 0 | 0 / 0 / 0 / 0 / 0 / 0 / 0 | 0.00 / 0.00 | 0 / 0 / 0 | 0 | — |
| `local_legacy_single_res` | `warm_pan` | 1536 | 20 / 0 | 0 / 0 / 0 / 0 / 0 / 0 / 0 | 0.00 / 0.00 | 0 / 0 / 0 | 0 | — |
| `local_legacy_single_res` | `cold_pan_boundaries` | 1536 | 24 / 4 | 0 / 4 / 1 / 4 / 4 / 4 / 0 | 0.10 / 0.10 | 0 / 0 / 0 | 0 | — |
| `local_legacy_single_res` | `bounded_zoom` | 1536 | 42 / 44 | 36 / 8 / 3 / 8 / 31 / 5 / 0 | 0.78 / 0.13 | 0 / 0 / 0 | 0 | — |
| `local_legacy_single_res` | `distant_jump` | 1536 | 20 / 14 | 8 / 8 / 1 / 6 / 6 / 14 / 0 | 0.15 / 0.35 | 0 / 0 / 0 | 0 | — |
| `local_legacy_single_res` | `rapid_reversal` | 1536 | 24 / 4 | 0 / 4 / 1 / 4 / 4 / 8 / 0 | 0.10 / 0.20 | 0 / 0 / 0 | 0 | — |
| `local_legacy_single_res` | `eviction_revisit` | 1536 | 20 / 14 | 10 / 8 / 1 / 7 / 10 / 15 / 0 | 0.25 / 0.38 | 0 / 0 / 0 | 0 | — |
| `local_legacy_single_res` | `failure_retry` | 1536 | 20 / 14 | 8 / 8 / 1 / 6 / 6 / 14 / 0 | 0.15 / 0.35 | 0 / 0 / 0 | 0 | — |
| `local_legacy_single_res` | `budget_pressure` | 0.5 | 48 / 16 | 8 / 8 / 1 / 8 / 16 / 6 / 0 | 0.40 / 0.15 | 0 / 0 / 0 | 0 | — |
| `local_single_res` | `stationary` | 1536 | 20 / 0 | 0 / 0 / 0 / 0 / 0 / 0 / 0 | 0.00 / 0.00 | 0 / 0 / 0 | 0 | — |
| `local_single_res` | `warm_pan` | 1536 | 25 / 0 | 0 / 0 / 0 / 0 / 0 / 0 / 2 | 0.00 / 0.00 | 0 / 0 / 0 | 0 | — |
| `local_single_res` | `cold_pan_boundaries` | 1536 | 24 / 4 | 4 / 4 / 1 / 4 / 4 / 0 / 12 | 0.10 / 0.00 | 0 / 0 / 0 | 0 | — |
| `local_single_res` | `bounded_zoom` | 1536 | 48 / 30 | 30 / 8 / 1 / 8 / 24 / 0 / 12 | 0.60 / 0.00 | 0 / 0 / 0 | 0 | — |
| `local_single_res` | `distant_jump` | 1536 | 20 / 14 | 14 / 8 / 1 / 6 / 6 / 0 / 14 | 0.15 / 0.00 | 0 / 0 / 0 | 0 | — |
| `local_single_res` | `rapid_reversal` | 1536 | 24 / 8 | 4 / 4 / 1 / 4 / 6 / 0 / 12 | 0.15 / 0.00 | 0 / 0 / 0 | 0 | — |
| `local_single_res` | `eviction_revisit` | 1536 | 24 / 14 | 14 / 8 / 1 / 8 / 8 / 0 / 14 | 0.20 / 0.00 | 0 / 0 / 0 | 0 | — |
| `local_single_res` | `failure_retry` | 1536 | 20 / 14 | 14 / 8 / 1 / 6 / 6 / 0 / 14 | 0.15 / 0.00 | 0 / 0 / 0 | 0 | — |
| `local_single_res` | `budget_pressure` | 0.5 | 20 / 4 | 4 / 4 / 1 / 4 / 4 / 0 / 0 | 0.10 / 0.00 | 12 / 26 / 14 | 0 | Visible local coverage (0.50 MiB) exceeds total memory budget (0.50 MiB); visible tiles preserved and speculative preloads suppressed. |
| `local_single_res_gpu_prep` | `stationary` | 1536 | 20 / 0 | 0 / 0 / 0 / 0 / 0 / 0 / 0 | 0.00 / 0.00 | 0 / 0 / 0 | 0 | — |
| `local_single_res_gpu_prep` | `warm_pan` | 1536 | 20 / 0 | 0 / 0 / 0 / 0 / 0 / 0 / 0 | 0.00 / 0.00 | 0 / 0 / 0 | 0 | — |
| `local_single_res_gpu_prep` | `cold_pan_boundaries` | 1536 | 22 / 4 | 4 / 4 / 1 / 4 / 4 / 0 / 8 | 0.10 / 0.00 | 0 / 0 / 0 | 0 | — |
| `local_single_res_gpu_prep` | `bounded_zoom` | 1536 | 36 / 44 | 44 / 8 / 5 / 8 / 27 / 0 / 6 | 0.69 / 0.00 | 0 / 0 / 0 | 0 | — |
| `local_single_res_gpu_prep` | `distant_jump` | 1536 | 20 / 14 | 14 / 8 / 1 / 6 / 6 / 0 / 14 | 0.15 / 0.00 | 0 / 0 / 0 | 0 | — |
| `local_single_res_gpu_prep` | `rapid_reversal` | 1536 | 24 / 8 | 4 / 4 / 1 / 4 / 6 / 0 / 12 | 0.15 / 0.00 | 0 / 0 / 0 | 0 | — |
| `local_single_res_gpu_prep` | `eviction_revisit` | 1536 | 24 / 14 | 14 / 8 / 1 / 7 / 8 / 0 / 14 | 0.20 / 0.00 | 0 / 0 / 0 | 0 | — |
| `local_single_res_gpu_prep` | `failure_retry` | 1536 | 20 / 14 | 14 / 8 / 1 / 6 / 6 / 0 / 14 | 0.15 / 0.00 | 0 / 0 / 0 | 0 | — |
| `local_single_res_gpu_prep` | `budget_pressure` | 0.5 | 19 / 4 | 4 / 4 / 1 / 4 / 4 / 0 / 0 | 0.10 / 0.00 | 13 / 53 / 25 | 0 | Visible local coverage (0.50 MiB) exceeds total memory budget (0.50 MiB); visible tiles preserved and speculative preloads suppressed. |

## 3. Visible World Dimensions at Reference Viewports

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
