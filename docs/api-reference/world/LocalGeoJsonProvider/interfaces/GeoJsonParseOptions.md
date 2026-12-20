[**3D Map Viewer API Reference**](../../../README.md)

***

[3D Map Viewer API Reference](../../../README.md) / [world/LocalGeoJsonProvider](../README.md) / GeoJsonParseOptions

# Interface: GeoJsonParseOptions

Defined in: world/LocalGeoJsonProvider.ts:975

## Properties

### coordinateTransformer?

> `optional` **coordinateTransformer?**: [`CoordinateTransformer`](../../WorldCoordinates/interfaces/CoordinateTransformer.md)

Defined in: world/LocalGeoJsonProvider.ts:976

***

### disableRegionClipping?

> `optional` **disableRegionClipping?**: `boolean`

Defined in: world/LocalGeoJsonProvider.ts:977

***

### onBuildingGroup?

> `optional` **onBuildingGroup?**: (`group`) => `void`

Defined in: world/LocalGeoJsonProvider.ts:988

#### Parameters

##### group

`GroupReview`

#### Returns

`void`

***

### onBuildingVolumes?

> `optional` **onBuildingVolumes?**: (`all`, `resolved`) => `void`

Defined in: world/LocalGeoJsonProvider.ts:978

#### Parameters

##### all

[`BuildingFeature`](../../../types/MapFeature/interfaces/BuildingFeature.md)[]

##### resolved

[`BuildingFeature`](../../../types/MapFeature/interfaces/BuildingFeature.md)[]

#### Returns

`void`

***

### onRejectedBuildingRing?

> `optional` **onRejectedBuildingRing?**: (`id`, `ring`) => `void`

Defined in: world/LocalGeoJsonProvider.ts:989

#### Parameters

##### id

`string`

##### ring

\[`number`, `number`\][]

#### Returns

`void`

***

### resolveBuildingPhysics?

> `optional` **resolveBuildingPhysics?**: (`all`, `runProcedural`) => [`BuildingFeature`](../../../types/MapFeature/interfaces/BuildingFeature.md)[]

Defined in: world/LocalGeoJsonProvider.ts:984

Authoritative physical building resolver invoked BEFORE procedural OSM building assembly
(ADR-0023 / TKT-056). Receives raw parsed OSM buildings and a `runProcedural` callback so
procedural assembly runs strictly on fallback buildings not resolved by an external provider.

#### Parameters

##### all

[`BuildingFeature`](../../../types/MapFeature/interfaces/BuildingFeature.md)[]

##### runProcedural

(`subset`) => [`BuildingFeature`](../../../types/MapFeature/interfaces/BuildingFeature.md)[]

#### Returns

[`BuildingFeature`](../../../types/MapFeature/interfaces/BuildingFeature.md)[]
