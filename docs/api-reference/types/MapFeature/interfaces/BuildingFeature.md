[**3D Map Viewer API Reference**](../../../README.md)

***

[3D Map Viewer API Reference](../../../README.md) / [types/MapFeature](../README.md) / BuildingFeature

# Interface: BuildingFeature

Defined in: types/MapFeature.ts:277

## Properties

### amenity?

> `optional` **amenity?**: `string`

Defined in: types/MapFeature.ts:295

***

### association?

> `optional` **association?**: `"relation"` \| `"contained"` \| `"orphan"` \| `"ambiguous"`

Defined in: types/MapFeature.ts:280

***

### buildingArchetype?

> `optional` **buildingArchetype?**: `"residential"` \| `"commercial"` \| `"industrial"` \| `"civic"` \| `"religious"` \| `"transit"` \| `"historic"`

Defined in: types/MapFeature.ts:293

***

### buildingType

> **buildingType**: `string`

Defined in: types/MapFeature.ts:292

***

### cartoLabel?

> `optional` **cartoLabel?**: `string`

Defined in: types/MapFeature.ts:296

***

### footprint

> **footprint**: \[`number`, `number`\][][]

Defined in: types/MapFeature.ts:288

***

### fullFootprint?

> `optional` **fullFootprint?**: \[`number`, `number`\][][]

Defined in: types/MapFeature.ts:283

***

### height

> **height**: `number`

Defined in: types/MapFeature.ts:289

***

### id

> **id**: `string`

Defined in: types/MapFeature.ts:284

***

### incomplete?

> `optional` **incomplete?**: `boolean`

Defined in: types/MapFeature.ts:281

***

### isRoofOnly?

> `optional` **isRoofOnly?**: `boolean`

Defined in: types/MapFeature.ts:294

***

### levels?

> `optional` **levels?**: `number`

Defined in: types/MapFeature.ts:291

***

### liveClip?

> `optional` **liveClip?**: `number`

Defined in: types/MapFeature.ts:282

***

### minHeight

> **minHeight**: `number`

Defined in: types/MapFeature.ts:290

***

### name?

> `optional` **name?**: `string`

Defined in: types/MapFeature.ts:287

***

### osmTags?

> `optional` **osmTags?**: [`RawGeoJsonProperties`](RawGeoJsonProperties.md)

Defined in: types/MapFeature.ts:298

***

### parentId?

> `optional` **parentId?**: `string`

Defined in: types/MapFeature.ts:279

***

### primaryTag?

> `optional` **primaryTag?**: `string`

Defined in: types/MapFeature.ts:297

***

### roofPlan?

> `optional` **roofPlan?**: `object`

Defined in: types/MapFeature.ts:278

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

Defined in: types/MapFeature.ts:285

***

### type

> **type**: `"building"`

Defined in: types/MapFeature.ts:286
