[**3D Map Viewer API Reference**](../../../README.md)

***

[3D Map Viewer API Reference](../../../README.md) / [types/MapFeature](../README.md) / BuildingFeature

# Interface: BuildingFeature

Defined in: types/MapFeature.ts:291

## Properties

### amenity?

> `optional` **amenity?**: `string`

Defined in: types/MapFeature.ts:309

***

### association?

> `optional` **association?**: `"relation"` \| `"contained"` \| `"orphan"` \| `"ambiguous"`

Defined in: types/MapFeature.ts:294

***

### buildingArchetype?

> `optional` **buildingArchetype?**: `"residential"` \| `"commercial"` \| `"industrial"` \| `"civic"` \| `"religious"` \| `"transit"` \| `"historic"`

Defined in: types/MapFeature.ts:307

***

### buildingType

> **buildingType**: `string`

Defined in: types/MapFeature.ts:306

***

### cartoLabel?

> `optional` **cartoLabel?**: `string`

Defined in: types/MapFeature.ts:310

***

### footprint

> **footprint**: \[`number`, `number`\][][]

Defined in: types/MapFeature.ts:302

***

### fullFootprint?

> `optional` **fullFootprint?**: \[`number`, `number`\][][]

Defined in: types/MapFeature.ts:297

***

### height

> **height**: `number`

Defined in: types/MapFeature.ts:303

***

### id

> **id**: `string`

Defined in: types/MapFeature.ts:298

***

### incomplete?

> `optional` **incomplete?**: `boolean`

Defined in: types/MapFeature.ts:295

***

### isRoofOnly?

> `optional` **isRoofOnly?**: `boolean`

Defined in: types/MapFeature.ts:308

***

### levels?

> `optional` **levels?**: `number`

Defined in: types/MapFeature.ts:305

***

### liveClip?

> `optional` **liveClip?**: `number`

Defined in: types/MapFeature.ts:296

***

### minHeight

> **minHeight**: `number`

Defined in: types/MapFeature.ts:304

***

### name?

> `optional` **name?**: `string`

Defined in: types/MapFeature.ts:301

***

### osmTags?

> `optional` **osmTags?**: [`RawGeoJsonProperties`](RawGeoJsonProperties.md)

Defined in: types/MapFeature.ts:312

***

### parentId?

> `optional` **parentId?**: `string`

Defined in: types/MapFeature.ts:293

***

### primaryTag?

> `optional` **primaryTag?**: `string`

Defined in: types/MapFeature.ts:311

***

### roofPlan?

> `optional` **roofPlan?**: `object`

Defined in: types/MapFeature.ts:292

#### baseSource

> **baseSource**: `string`

#### c

> **c**: `number`

#### far

> **far**: `number`

#### heightSource

> **heightSource**: `string`

#### left

> **left**: `number`

#### near

> **near**: `number`

#### requested

> **requested**: `string`

#### right

> **right**: `number`

#### roof

> **roof**: `number`

#### roofSource

> **roofSource**: `string`

#### s

> **s**: `number`

#### shape

> **shape**: `string`

***

### sourceFeatureId?

> `optional` **sourceFeatureId?**: `string`

Defined in: types/MapFeature.ts:299

***

### type

> **type**: `"building"`

Defined in: types/MapFeature.ts:300
