---
id: TKT-045
title: "Local Streaming Simplification and Gameplay Headroom"
type: tech_debt
status: cancelled
priority: medium
created: 2026-12-12
updated: 2026-12-14
---

# TKT-045 — Local Streaming Simplification and Gameplay Headroom

## Cancellation rationale (2026-12-14)

Explicitly **cancelled** by project owner decision on `2026-12-14` following closure of `TKT-044` and the updated World Builder architectural direction ([`docs/plans/colony-sim-design-discussion.md`](../docs/plans/colony-sim-design-discussion.md), sections 16–17). Further local streaming optimization and synthetic gameplay workload benchmarking should be driven by demonstrated requirements from real consuming systems rather than speculation. All historical implementations (`TKT-037`–`TKT-044`), assets, architectural decisions, and benchmark evidence are preserved intact. **Do not reuse ID `TKT-045`.**

## Summary (historical — preserved)

Use the integrated dual-map experience and representative dynamic workloads to choose an appropriate local streaming/batching policy, then simplify the gameplay path. Do not optimize the old full-detail hierarchy merely because it exists.

## Dependencies

[TKT-042](./TKT-042-local-single-resolution-streaming-baseline.md) and [TKT-044](./TKT-044-dual-map-navigation-and-lifecycle.md) provide the baseline and mode lifecycle. Preserve historical TKT-037/040/041/F1/F2 evidence. The owner must approve a decision before destructive removal of the reference hierarchy or existing assets.

## Work

1. Propose and measure local camera coverage ranges (close individual-agent view to useful zoomed-out local operations) and fixed tile granularity/batching candidates. Use the existing 1,024/2,048/4,096 m packs where available for comparable physical viewport and margins. Consider independent transfer/storage/render batching only if measurements justify it. No arbitrary smaller tile size, new full bake or speculative generalization.
2. Add deterministic synthetic dynamic workloads representing hundreds of visible or nearby agents (vary counts and visible subset), moving/animated proxies, picking, construction overlays and operational UI updates. Use representative motion and update rates, report assumptions; do not implement agent behavior or claim simulation performance from rendering proxies. Regional symbol/overlay workloads should also be represented.
3. Measure stationary and active streaming performance, cold/warm pan, local zoom and repeated mode switching. Record frame tails and hitch counts with measured display cadence, main-thread breakdown, estimated GPU cost, geometry counts, CPU/worker memory accounting and actual request/commit events. Compare dynamic off/on. Use owner hardware and synthetic tests separately; make a resource-headroom recommendation rather than inventing performance claims or universal thresholds.
4. Refactor reusable streaming machinery out of unnecessary resolution-management coupling. Keep a single selected detailed dataset in gameplay mode, ordinary visible/preload/retention scheduling, bounded queues/bytes, safe cancellation, and explicit destination preparation. Remove gameplay-path dependency on pending-resolution/prewarm/atomic swap machinery. Retain reference mode or a documented reproducible reference revision until owner approval of deprecation; avoid duplicating whole streamers or leaving two divergent copies of correctness-critical logic.
5. Recommend local zoom-out cap, granularity, cache/concurrency defaults and whether incremental GPU prep is warranted. Record measured trade-offs and follow-up gates; if data does not justify a final choice, leave a configurable conservative default and report the blocker.

## Acceptance criteria

- [ ] Benchmark comparisons hold physical coverage, camera pose, dynamic workload, device and cache condition constant; distinguish genuine cold events from warm pans and report overfetch.
- [ ] Representative dynamic workload exposes client headroom and limitations, with actual owner hardware data and owner-approved targets/configuration; no claim of server capacity.
- [ ] Gameplay local streamer does not depend on hierarchy transitions; reusable resource controls/picking/geometry correctness retained and regression tests pass. Reference remains reproducible; no destructive retirement without approval.
- [ ] Document decision and any superseded/qualified ADR scope, retained components, remaining technical debt and measured limitations; preserve benchmark provenance.
- [ ] Owner accepts local zoom range, responsiveness and dynamic readability, and reviews the recommended architecture before closure.

## Related

- [TKT-042](./TKT-042-local-single-resolution-streaming-baseline.md), [TKT-044](./TKT-044-dual-map-navigation-and-lifecycle.md), [TKT-037 spatial batching report](../docs/reports/tkt037-spatial-batching-feasibility.md), [F2 report](../docs/reports/tkt041-f2-streaming-throughput-and-granularity.md)
- ADR-0015 through ADR-0017 and existing streaming benchmark harnesses

## Shared scope and verification rules

Read [developer guidelines](../GEMINI.md), [current status](../docs/STATUS.md), [implemented architecture](../docs/architecture/overview.md), and sections 13–15 of the [colony simulation design discussion](../docs/plans/colony-sim-design-discussion.md). Current source and tests take precedence over historical plans. Work only on this ticket; successor tickets require separate owner direction. The implementing model may select suitable technical approaches, with rationale, alternatives and limitations documented. Preserve the canonical snapshot, accepted E2+/R+ geometry semantics, existing assets, benchmark provenance and the reference hierarchy unless an explicit later decision permits retirement. Do not introduce gameplay, authoritative simulation, routing AI or speculative combat mechanics. Synthetic dynamic entities or planning fixtures must be clearly labelled and must not become authoritative gameplay state.

Use deterministic unit/integration/browser tests; visual acceptance is the owner's responsibility, not the implementing model's. Do not run full regional bakes or overwrite owner data. Local real-data assets and hardware may be unavailable to the implementer: provide exact reproducible commands, synthetic fixtures and raw machine-readable results plus a concise report. Separate synthetic/software-rendering results from owner hardware evidence. Report actual commands, exit codes, existing failures and new regressions; do not silently skip failed checks or claim unrun tests. Run relevant regression tests, `npm test`, `npm run lint`, `npm run build`, and `npm run docs:api` if exported APIs change. Update architecture/status docs and an ADR where a substantive contract changes. Do not close while a required owner gate or acceptance criterion remains unmet. Report decisions, outstanding uncertainties, changed files and test evidence for independent review.

## Verification

- Status: Cancelled (`2026-12-14`) — no implementation executed; retired by owner decision before work began.
