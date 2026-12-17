# ADR-0022 — Optional offline 3DBAG building shells

Status: implemented on the TKT-055 feature branch, **pending production validation and owner acceptance** (2026-12-17). This is not a declaration of main-branch behavior or public distribution clearance.

## Context and decision

[TKT-055](../../tickets/TKT-055-optional-3dbag-integration.md) builds on the complete-volume-before-clipping contract in [ADR-0021](ADR-0021-local-building-volumes.md). The [TKT-054 research](https://github.com/Video-S/OSM-Renderer/blob/d42c3d5ab7826d94c4bbf7907848cd896ffb9ec9/docs/reports/tkt054-3dbag-feasibility.md) demonstrated selective substitution; the owner subsequently approved production integration. The separate research branch remains intact.

- OSM retains semantic identity, logical building assembly, tags, classification and picking. Do not append provider-exclusive buildings or perform proximity matching. The provider only replaces a complete eligible resolved OSM component, before tile clipping. An absent provider leaves the procedural route intact.
- Prepare the versioned CityJSON download offline in a private SQLite index. Preserve 16-character BAG identifiers, reject ambiguous claims across the canonical OSM index, choose valid LoD 2.2 then 1.3 then 1.2, and retain attempts and quality diagnostics. Reproject RD New into UTM32, rebase NAP heights relative to each building's ground, retain semantic roof/wall/ground triangles. This is not terrain.
- Use explicit selection vetoes: exact identifier, footprint IoU >= 0.90, centroid distance <= 1 m, envelope within 2 m of original outline bounds, neighbour/group/open/elevated restrictions. Screen globally for the bounded provider index before independent shard selection. Screening policy plan-v2 checks overlapping candidate outlines and new at-grade highway/path/barrier/linear-rail centreline crossings. This is a conservative planar test, not a proof of clearance against full infrastructure meshes.
- Use existing building material slots, batching, face ranges, clipping and OSMTILE1 layout. Retain double precision imported positions until clipping; encode the existing tile format. Keep Local 3D rendering independent of Regional 2D and eventual navigation.
- Bind shard reuse and mosaic compatibility to provider policy, screened file SHA-256 and context. Bind tile HTTP cache URLs to actual content hash. No additional runtime dataset service is needed. Old plan-v1 screening is rejected; re-screen the raw prepared index, not the existing screened file.
- Maintain attribution and provenance; do not assume public redistribution of combined mesh packs is cleared by either source licence alone.

## Consequences and limits

A valid exact match is not necessarily an eligible replacement. Grouped building parts, unsupported solids and conflicting footprints retain OSM geometry. This intentionally does not repair existing OSM building correctness defects. The implemented path still needs real bounded acquisition, matched production baking, independent shard validation, owner visual acceptance and hardware evidence. No dynamic LOD, generalized conflation, whole-region migration or gameplay work is authorized.

See the [implementation report](../reports/tkt055-3dbag-integration.md) for precise commands, verification evidence and open gates.
