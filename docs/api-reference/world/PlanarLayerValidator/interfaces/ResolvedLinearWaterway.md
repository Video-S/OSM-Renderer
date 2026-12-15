[**3D Map Viewer API Reference**](../../../README.md)

***

[3D Map Viewer API Reference](../../../README.md) / [world/PlanarLayerValidator](../README.md) / ResolvedLinearWaterway

# Interface: ResolvedLinearWaterway

Defined in: world/PlanarLayerValidator.ts:68

## Properties

### clippedAgainstWaterBodies

> **clippedAgainstWaterBodies**: `boolean`

Defined in: world/PlanarLayerValidator.ts:72

True if this waterway intersected one or more surface water polygons and was clipped against them

***

### fullySupersededByWaterBody

> **fullySupersededByWaterBody**: `boolean`

Defined in: world/PlanarLayerValidator.ts:74

True if the entire waterway ribbon lies inside surface water polygons and emits no extra surface fill

***

### id

> **id**: `string`

Defined in: world/PlanarLayerValidator.ts:69

***

### resolvedMultiPolygon

> **resolvedMultiPolygon**: [`MultiPolygonCoords`](../type-aliases/MultiPolygonCoords.md)

Defined in: world/PlanarLayerValidator.ts:78

Clipped residual polygon geometry (empty when not clipped or when fully superseded)

***

### sourceFeatureId

> **sourceFeatureId**: `string`

Defined in: world/PlanarLayerValidator.ts:70

***

### supersedingWaterBodyIds

> **supersedingWaterBodyIds**: `string`[]

Defined in: world/PlanarLayerValidator.ts:76

IDs of surface water polygons that supersede this linear waterway
