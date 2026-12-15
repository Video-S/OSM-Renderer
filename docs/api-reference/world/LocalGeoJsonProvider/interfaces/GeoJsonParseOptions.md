[**3D Map Viewer API Reference**](../../../README.md)

***

[3D Map Viewer API Reference](../../../README.md) / [world/LocalGeoJsonProvider](../README.md) / GeoJsonParseOptions

# Interface: GeoJsonParseOptions

Defined in: world/LocalGeoJsonProvider.ts:894

## Properties

### coordinateTransformer?

> `optional` **coordinateTransformer?**: [`CoordinateTransformer`](../../WorldCoordinates/interfaces/CoordinateTransformer.md)

Defined in: world/LocalGeoJsonProvider.ts:895

***

### disableRegionClipping?

> `optional` **disableRegionClipping?**: `boolean`

Defined in: world/LocalGeoJsonProvider.ts:896

***

### onBuildingGroup?

> `optional` **onBuildingGroup?**: (`group`) => `void`

Defined in: world/LocalGeoJsonProvider.ts:897

#### Parameters

##### group

`GroupReview`

#### Returns

`void`

***

### onRejectedBuildingRing?

> `optional` **onRejectedBuildingRing?**: (`id`, `ring`) => `void`

Defined in: world/LocalGeoJsonProvider.ts:898

#### Parameters

##### id

`string`

##### ring

\[`number`, `number`\][]

#### Returns

`void`
