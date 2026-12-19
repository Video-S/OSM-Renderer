[**3D Map Viewer API Reference**](../../../README.md)

***

[3D Map Viewer API Reference](../../../README.md) / [types/MapFeature](../README.md) / BarrierFeature

# Interface: BarrierFeature

Defined in: types/MapFeature.ts:482

## Properties

### barrierType

> **barrierType**: [`BarrierType`](../type-aliases/BarrierType.md)

Defined in: types/MapFeature.ts:492

***

### cartoLabel?

> `optional` **cartoLabel?**: `string`

Defined in: types/MapFeature.ts:533

***

### geometryMode?

> `optional` **geometryMode?**: `"open_linear"` \| `"closed_perimeter"` \| `"polygonal_footprint"` \| `"linear_bollard_row"` \| `"linear_gate"`

Defined in: types/MapFeature.ts:493

***

### height

> **height**: `number`

Defined in: types/MapFeature.ts:525

***

### heightSource?

> `optional` **heightSource?**: `"default"` \| `"mapped"`

Defined in: types/MapFeature.ts:527

***

### id

> **id**: `string`

Defined in: types/MapFeature.ts:483

***

### isBridge?

> `optional` **isBridge?**: `boolean`

Defined in: types/MapFeature.ts:529

***

### isTunnel?

> `optional` **isTunnel?**: `boolean`

Defined in: types/MapFeature.ts:530

***

### layer?

> `optional` **layer?**: `number`

Defined in: types/MapFeature.ts:528

***

### materialBucket?

> `optional` **materialBucket?**: `"hedge"` \| `"wall"` \| `"fence"` \| `"city_wall"` \| `"retaining_wall"` \| `"guard_rail"` \| `"kerb"` \| `"ditch"` \| `"cliff"` \| `"wood_fence"`

Defined in: types/MapFeature.ts:513

***

### name?

> `optional` **name?**: `string`

Defined in: types/MapFeature.ts:486

***

### nodeIds?

> `optional` **nodeIds?**: (`string` \| `number`)[]

Defined in: types/MapFeature.ts:490

***

### osmTags?

> `optional` **osmTags?**: [`RawGeoJsonProperties`](RawGeoJsonProperties.md)

Defined in: types/MapFeature.ts:535

***

### placementClassification?

> `optional` **placementClassification?**: [`InfrastructurePlacementClassification`](InfrastructurePlacementClassification.md)

Defined in: types/MapFeature.ts:531

***

### points

> **points**: \[`number`, `number`\][]

Defined in: types/MapFeature.ts:487

***

### polygon?

> `optional` **polygon?**: \[`number`, `number`\][][]

Defined in: types/MapFeature.ts:489

Polygonal footprint (outer ring + optional holes) when geometryMode === 'polygonal_footprint'

***

### primaryTag?

> `optional` **primaryTag?**: `string`

Defined in: types/MapFeature.ts:534

***

### profileKind?

> `optional` **profileKind?**: `"hedge"` \| `"retaining_wall"` \| `"guard_rail"` \| `"handrail"` \| `"chain"` \| `"kerb"` \| `"ditch"` \| `"jersey_barrier"` \| `"tree_row"` \| `"linear_gate"` \| `"solid_wall"` \| `"fence_open"` \| `"bollard_row"`

Defined in: types/MapFeature.ts:499

***

### rawOsmNodeIds?

> `optional` **rawOsmNodeIds?**: `string`[]

Defined in: types/MapFeature.ts:491

***

### sourceFeatureId?

> `optional` **sourceFeatureId?**: `string`

Defined in: types/MapFeature.ts:484

***

### structuralContext?

> `optional` **structuralContext?**: [`BarrierStructuralContext`](BarrierStructuralContext.md)

Defined in: types/MapFeature.ts:532

***

### type

> **type**: `"barrier"`

Defined in: types/MapFeature.ts:485

***

### width

> **width**: `number`

Defined in: types/MapFeature.ts:524

***

### widthSource?

> `optional` **widthSource?**: `"default"` \| `"mapped"`

Defined in: types/MapFeature.ts:526
