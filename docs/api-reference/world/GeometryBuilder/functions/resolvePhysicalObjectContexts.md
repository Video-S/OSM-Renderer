[**3D Map Viewer API Reference**](../../../README.md)

***

[3D Map Viewer API Reference](../../../README.md) / [world/GeometryBuilder](../README.md) / resolvePhysicalObjectContexts

# Function: resolvePhysicalObjectContexts()

> **resolvePhysicalObjectContexts**(`input`): [`PhysicalObjectResolutionResult`](../interfaces/PhysicalObjectResolutionResult.md)

Defined in: world/PhysicalObjectContextResolver.ts:336

Resolves contextual placement, orientation, host elevation, shelter/stop deduplication,
building entrance wall attachment, and gate-in-barrier opening cutouts globally for all
physical point objects and linear/perimeter barriers.

## Parameters

### input

#### barriers

readonly [`BarrierFeature`](../../../types/MapFeature/interfaces/BarrierFeature.md)[]

#### buildings

readonly [`BuildingFeature`](../../../types/MapFeature/interfaces/BuildingFeature.md)[]

#### landmarks

readonly [`PointLandmarkFeature`](../../../types/MapFeature/interfaces/PointLandmarkFeature.md)[]

#### landuse?

readonly [`LanduseFeature`](../../../types/MapFeature/interfaces/LanduseFeature.md)[]

#### railways

readonly [`RailwayFeature`](../../../types/MapFeature/interfaces/RailwayFeature.md)[]

#### roads

readonly [`RoadFeature`](../../../types/MapFeature/interfaces/RoadFeature.md)[]

## Returns

[`PhysicalObjectResolutionResult`](../interfaces/PhysicalObjectResolutionResult.md)
