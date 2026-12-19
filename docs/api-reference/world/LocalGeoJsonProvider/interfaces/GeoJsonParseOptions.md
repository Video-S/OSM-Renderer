[**3D Map Viewer API Reference**](../../../README.md)

***

[3D Map Viewer API Reference](../../../README.md) / [world/LocalGeoJsonProvider](../README.md) / GeoJsonParseOptions

# Interface: GeoJsonParseOptions

Defined in: world/LocalGeoJsonProvider.ts:927

## Properties

### coordinateTransformer?

> `optional` **coordinateTransformer?**: [`CoordinateTransformer`](../../WorldCoordinates/interfaces/CoordinateTransformer.md)

Defined in: world/LocalGeoJsonProvider.ts:928

***

### disableRegionClipping?

> `optional` **disableRegionClipping?**: `boolean`

Defined in: world/LocalGeoJsonProvider.ts:929

***

### onBuildingGroup?

> `optional` **onBuildingGroup?**: (`group`) => `void`

Defined in: world/LocalGeoJsonProvider.ts:931

#### Parameters

##### group

`GroupReview`

#### Returns

`void`

***

### onBuildingVolumes?

> `optional` **onBuildingVolumes?**: (`all`, `resolved`) => `void`

Defined in: world/LocalGeoJsonProvider.ts:930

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

Defined in: world/LocalGeoJsonProvider.ts:932

#### Parameters

##### id

`string`

##### ring

\[`number`, `number`\][]

#### Returns

`void`
