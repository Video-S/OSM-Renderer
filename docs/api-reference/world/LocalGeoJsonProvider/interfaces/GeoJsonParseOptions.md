[**3D Map Viewer API Reference**](../../../README.md)

***

[3D Map Viewer API Reference](../../../README.md) / [world/LocalGeoJsonProvider](../README.md) / GeoJsonParseOptions

# Interface: GeoJsonParseOptions

Defined in: world/LocalGeoJsonProvider.ts:898

## Properties

### coordinateTransformer?

> `optional` **coordinateTransformer?**: [`CoordinateTransformer`](../../WorldCoordinates/interfaces/CoordinateTransformer.md)

Defined in: world/LocalGeoJsonProvider.ts:899

***

### disableRegionClipping?

> `optional` **disableRegionClipping?**: `boolean`

Defined in: world/LocalGeoJsonProvider.ts:900

***

### onBuildingGroup?

> `optional` **onBuildingGroup?**: (`group`) => `void`

Defined in: world/LocalGeoJsonProvider.ts:901

#### Parameters

##### group

`GroupReview`

#### Returns

`void`

***

### onRejectedBuildingRing?

> `optional` **onRejectedBuildingRing?**: (`id`, `ring`) => `void`

Defined in: world/LocalGeoJsonProvider.ts:902

#### Parameters

##### id

`string`

##### ring

\[`number`, `number`\][]

#### Returns

`void`
