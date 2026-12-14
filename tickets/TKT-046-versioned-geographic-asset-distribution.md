---
id: TKT-046
title: "Versioned Geographic Asset Distribution and Persistent Caching"
type: feature
status: cancelled
priority: medium
created: 2026-12-12
updated: 2026-12-14
---

# TKT-046 — Versioned Geographic Asset Distribution and Persistent Caching

## Cancellation rationale (2026-12-14)

Explicitly **cancelled** by project owner decision on `2026-12-14` following closure of `TKT-044` and the updated World Builder architectural direction ([`docs/plans/colony-sim-design-discussion.md`](../docs/plans/colony-sim-design-discussion.md), sections 16–17). Asset distribution and persistent browser caching infrastructure should be driven by demonstrated requirements rather than speculation. All historical implementations, assets, architectural decisions, and benchmark evidence are preserved intact. **Do not reuse ID `TKT-046`.**

## Summary (historical — preserved)

Establish a multiplayer-ready static geographic delivery and persistent client-cache foundation for both map representations, independently of live authoritative gameplay state. Avoid downloading unchanged geographic assets on every session.

## Dependencies

Use the stable contracts produced by [TKT-043](./TKT-043-regional-vector-map.md) and [TKT-044](./TKT-044-dual-map-navigation-and-lifecycle.md) and the recommended local delivery granularity from [TKT-045](./TKT-045-local-streaming-simplification-and-headroom.md). Research/design may happen earlier; final storage/transfer assumptions must reflect the measured local path.

## Work

1. Evaluate versioned immutable packages, per-tile HTTP caching and persistent browser storage options (including browser quota/eviction and installation/export alternatives if useful). Choose a small justified implementation appropriate to current browser architecture. Avoid assuming unlimited disk or requiring all Twente assets be loaded into RAM.
2. Specify identity covering source snapshot, projection, asset type, bake/schema version and content revision/integrity. A server/client mismatch, incomplete package, corrupted cache entry or interrupted download must be detected and recoverable. Prevent mixing incompatible local/vector assets. Preserve existing source attribution and distribution/licensing obligations; document any remaining review.
3. Implement a bounded persistent cache and delivery flow for static local and vector assets. Keep live simulation state outside immutable asset caches. Provide cache diagnostics, invalidation, retry, quota handling/eviction and a clear way to release storage. Retain compatibility with existing local bakes or provide non-destructive packaging/migration without full rebaking.
4. Exercise first visit, reload/restart with warm cache, partial download, network interruption, corrupted bytes, snapshot/version switch, quota failure and local→regional→local reuse. Measure actual transfer and disk bytes, hit rates, time to usable coverage, CPU/decode work and memory. Compare cold/warm under explicit network latency/bandwidth profiles and actual remote-client setup where owner can provide it. Throttled localhost is not proof of WAN throughput.
5. Document reproducible distribution/setup commands and trust/consistency boundaries. No new authoritative gameplay server, matchmaking, accounts, cloud deployment or general multiplayer framework required.

## Acceptance criteria

- [ ] Documented version/identity and cache strategy, rationale and limits; both representations use matching source identities and immutable payloads.
- [ ] Unchanged cached assets survive browser reload/restart under normal storage retention and are reused without redundant payload transfer; tests verify invalidation/mismatch and corruption recovery.
- [ ] Cache is bounded and recoverable under quota/storage failure, interrupted requests and version changes; no stale map assets silently used as current.
- [ ] End-to-end synthetic network tests with actual transfer counters and owner-ready commands; real hardware/remote validation where available, clearly distinguished from emulation. Owner agrees on distribution policy and accepts measured results before closure.
- [ ] No changes to gameplay progression or player-knowledge security model; static caching remains separate from mutable/filtered gameplay updates.

## Related

- [Canonical offline store](../docs/architecture/offline-overijssel-osm-dataset.md)
- `RegionalMosaicHttpHandler.ts`, `tilePackHttpHandler.ts`, `TileDecodeClient.ts`
- [TKT-043](./TKT-043-regional-vector-map.md), [TKT-044](./TKT-044-dual-map-navigation-and-lifecycle.md), [TKT-045](./TKT-045-local-streaming-simplification-and-headroom.md)

## Shared scope and verification rules

Read [developer guidelines](../GEMINI.md), [current status](../docs/STATUS.md), [implemented architecture](../docs/architecture/overview.md), and sections 13–15 of the [colony simulation design discussion](../docs/plans/colony-sim-design-discussion.md). Current source and tests take precedence over historical plans. Work only on this ticket; successor tickets require separate owner direction. The implementing model may select suitable technical approaches, with rationale, alternatives and limitations documented. Preserve the canonical snapshot, accepted E2+/R+ geometry semantics, existing assets, benchmark provenance and the reference hierarchy unless an explicit later decision permits retirement. Do not introduce gameplay, authoritative simulation, routing AI or speculative combat mechanics. Synthetic dynamic entities or planning fixtures must be clearly labelled and must not become authoritative gameplay state.

Use deterministic unit/integration/browser tests; visual acceptance is the owner's responsibility, not the implementing model's. Do not run full regional bakes or overwrite owner data. Local real-data assets and hardware may be unavailable to the implementer: provide exact reproducible commands, synthetic fixtures and raw machine-readable results plus a concise report. Separate synthetic/software-rendering results from owner hardware evidence. Report actual commands, exit codes, existing failures and new regressions; do not silently skip failed checks or claim unrun tests. Run relevant regression tests, `npm test`, `npm run lint`, `npm run build`, and `npm run docs:api` if exported APIs change. Update architecture/status docs and an ADR where a substantive contract changes. Do not close while a required owner gate or acceptance criterion remains unmet. Report decisions, outstanding uncertainties, changed files and test evidence for independent review.

## Verification

- Status: Cancelled (`2026-12-14`) — no implementation executed; retired by owner decision before work began.
