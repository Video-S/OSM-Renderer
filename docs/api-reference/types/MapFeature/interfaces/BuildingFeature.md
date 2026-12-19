[**3D Map Viewer API Reference**](../../../README.md)

***

[3D Map Viewer API Reference](../../../README.md) / [types/MapFeature](../README.md) / BuildingFeature

# Interface: BuildingFeature

Defined in: types/MapFeature.ts:341

## Properties

### amenity?

> `optional` **amenity?**: `string`

Defined in: types/MapFeature.ts:364

***

### association?

> `optional` **association?**: `"relation"` \| `"contained"` \| `"orphan"` \| `"ambiguous"`

Defined in: types/MapFeature.ts:347

***

### buildingArchetype?

> `optional` **buildingArchetype?**: `"residential"` \| `"commercial"` \| `"industrial"` \| `"civic"` \| `"religious"` \| `"transit"` \| `"historic"`

Defined in: types/MapFeature.ts:362

***

### buildingType

> **buildingType**: `string`

Defined in: types/MapFeature.ts:361

***

### cartoLabel?

> `optional` **cartoLabel?**: `string`

Defined in: types/MapFeature.ts:365

***

### footprint

> **footprint**: \[`number`, `number`\][][]

Defined in: types/MapFeature.ts:355

***

### fullFootprint?

> `optional` **fullFootprint?**: \[`number`, `number`\][][]

Defined in: types/MapFeature.ts:350

***

### height

> **height**: `number`

Defined in: types/MapFeature.ts:358

***

### id

> **id**: `string`

Defined in: types/MapFeature.ts:351

***

### importedShell?

> `optional` **importedShell?**: `BuildingShell`

Defined in: types/MapFeature.ts:342

***

### incomplete?

> `optional` **incomplete?**: `boolean`

Defined in: types/MapFeature.ts:348

***

### isRoofOnly?

> `optional` **isRoofOnly?**: `boolean`

Defined in: types/MapFeature.ts:363

***

### levels?

> `optional` **levels?**: `number`

Defined in: types/MapFeature.ts:360

***

### liveClip?

> `optional` **liveClip?**: `number`

Defined in: types/MapFeature.ts:349

***

### minHeight

> **minHeight**: `number`

Defined in: types/MapFeature.ts:359

***

### name?

> `optional` **name?**: `string`

Defined in: types/MapFeature.ts:354

***

### osmTags?

> `optional` **osmTags?**: [`RawGeoJsonProperties`](RawGeoJsonProperties.md)

Defined in: types/MapFeature.ts:367

***

### outerRingOsmNodeIds?

> `optional` **outerRingOsmNodeIds?**: `string`[]

Defined in: types/MapFeature.ts:357

Verified per-vertex OSM node IDs for the outer ring when derived from a closed OSM way

***

### parentId?

> `optional` **parentId?**: `string`

Defined in: types/MapFeature.ts:346

***

### physicalGeometry?

> `optional` **physicalGeometry?**: `ResolvedBuildingPhysics`

Defined in: types/MapFeature.ts:344

Authoritative resolved physical geometry (3DBAG or procedural OSM) for downstream bounds, slicing, and entrance attachment.

***

### primaryTag?

> `optional` **primaryTag?**: `string`

Defined in: types/MapFeature.ts:366

***

### roofPlan?

> `optional` **roofPlan?**: `object`

Defined in: types/MapFeature.ts:345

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

Defined in: types/MapFeature.ts:352

***

### type

> **type**: `"building"`

Defined in: types/MapFeature.ts:353
