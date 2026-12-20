[**3D Map Viewer API Reference**](../../../README.md)

***

[3D Map Viewer API Reference](../../../README.md) / [types/MapFeature](../README.md) / BuildingFeature

# Interface: BuildingFeature

Defined in: types/MapFeature.ts:347

## Properties

### amenity?

> `optional` **amenity?**: `string`

Defined in: types/MapFeature.ts:374

***

### association?

> `optional` **association?**: `"relation"` \| `"contained"` \| `"orphan"` \| `"ambiguous"`

Defined in: types/MapFeature.ts:357

***

### bagRefClaims?

> `optional` **bagRefClaims?**: [`BagRefClaim`](BagRefClaim.md)[]

Defined in: types/MapFeature.ts:352

Preserved ref:bag identity evidence collected across ways, type=building relations, multipolygons, and outer ways before procedural filtering.

***

### buildingArchetype?

> `optional` **buildingArchetype?**: `"residential"` \| `"commercial"` \| `"industrial"` \| `"civic"` \| `"religious"` \| `"transit"` \| `"historic"`

Defined in: types/MapFeature.ts:372

***

### buildingType

> **buildingType**: `string`

Defined in: types/MapFeature.ts:371

***

### cartoLabel?

> `optional` **cartoLabel?**: `string`

Defined in: types/MapFeature.ts:375

***

### footprint

> **footprint**: \[`number`, `number`\][][]

Defined in: types/MapFeature.ts:365

***

### fullFootprint?

> `optional` **fullFootprint?**: \[`number`, `number`\][][]

Defined in: types/MapFeature.ts:360

***

### height

> **height**: `number`

Defined in: types/MapFeature.ts:368

***

### id

> **id**: `string`

Defined in: types/MapFeature.ts:361

***

### importedShell?

> `optional` **importedShell?**: `BuildingShell`

Defined in: types/MapFeature.ts:348

***

### incomplete?

> `optional` **incomplete?**: `boolean`

Defined in: types/MapFeature.ts:358

***

### isRoofOnly?

> `optional` **isRoofOnly?**: `boolean`

Defined in: types/MapFeature.ts:373

***

### levels?

> `optional` **levels?**: `number`

Defined in: types/MapFeature.ts:370

***

### liveClip?

> `optional` **liveClip?**: `number`

Defined in: types/MapFeature.ts:359

***

### minHeight

> **minHeight**: `number`

Defined in: types/MapFeature.ts:369

***

### name?

> `optional` **name?**: `string`

Defined in: types/MapFeature.ts:364

***

### osmTags?

> `optional` **osmTags?**: [`RawGeoJsonProperties`](RawGeoJsonProperties.md)

Defined in: types/MapFeature.ts:377

***

### outerRingOsmNodeIds?

> `optional` **outerRingOsmNodeIds?**: `string`[]

Defined in: types/MapFeature.ts:367

Verified per-vertex OSM node IDs for the outer ring when derived from a closed OSM way

***

### parentId?

> `optional` **parentId?**: `string`

Defined in: types/MapFeature.ts:356

***

### physicalGeometry?

> `optional` **physicalGeometry?**: `ResolvedBuildingPhysics`

Defined in: types/MapFeature.ts:350

Authoritative resolved physical geometry (3DBAG or procedural OSM) for downstream bounds, slicing, and entrance attachment.

***

### primaryTag?

> `optional` **primaryTag?**: `string`

Defined in: types/MapFeature.ts:376

***

### proceduralInvalidReason?

> `optional` **proceduralInvalidReason?**: `string`

Defined in: types/MapFeature.ts:354

Deferred procedural OSM validity error when a ref:bag-bearing feature is retained until authoritative physical resolution completes.

***

### roofPlan?

> `optional` **roofPlan?**: `object`

Defined in: types/MapFeature.ts:355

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

Defined in: types/MapFeature.ts:362

***

### type

> **type**: `"building"`

Defined in: types/MapFeature.ts:363
