[**3D Map Viewer API Reference**](../../../README.md)

***

[3D Map Viewer API Reference](../../../README.md) / [world/GeometryBuilder](../README.md) / PhysicalObjectResolutionResult

# Interface: PhysicalObjectResolutionResult

Defined in: world/PhysicalObjectContextResolver.ts:34

## Properties

### contextsByLandmarkId

> **contextsByLandmarkId**: `Map`\<`string`, [`PointLandmarkResolvedContext`](../../../types/MapFeature/interfaces/PointLandmarkResolvedContext.md)\>

Defined in: world/PhysicalObjectContextResolver.ts:35

***

### cutBarrierPolylinesById

> **cutBarrierPolylinesById**: `Map`\<`string`, \[`number`, `number`\][][]\>

Defined in: world/PhysicalObjectContextResolver.ts:37

For barriers that had physical gate/access openings cut, maps barrier.id -> split polyline segments

***

### diagnostics

> **diagnostics**: [`PhysicalObjectResolutionDiagnostics`](PhysicalObjectResolutionDiagnostics.md)

Defined in: world/PhysicalObjectContextResolver.ts:38
