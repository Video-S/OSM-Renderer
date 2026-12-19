[**3D Map Viewer API Reference**](../../../README.md)

***

[3D Map Viewer API Reference](../../../README.md) / [types/MapFeature](../README.md) / BarrierFeature

# Interface: BarrierFeature

Defined in: types/MapFeature.ts:480

## Properties

### barrierType

> **barrierType**: [`BarrierType`](../type-aliases/BarrierType.md)

Defined in: types/MapFeature.ts:490

***

### cartoLabel?

> `optional` **cartoLabel?**: `string`

Defined in: types/MapFeature.ts:531

***

### geometryMode?

> `optional` **geometryMode?**: `"open_linear"` \| `"closed_perimeter"` \| `"polygonal_footprint"` \| `"linear_bollard_row"` \| `"linear_gate"`

Defined in: types/MapFeature.ts:491

***

### height

> **height**: `number`

Defined in: types/MapFeature.ts:523

***

### heightSource?

> `optional` **heightSource?**: `"default"` \| `"mapped"`

Defined in: types/MapFeature.ts:525

***

### id

> **id**: `string`

Defined in: types/MapFeature.ts:481

***

### isBridge?

> `optional` **isBridge?**: `boolean`

Defined in: types/MapFeature.ts:527

***

### isTunnel?

> `optional` **isTunnel?**: `boolean`

Defined in: types/MapFeature.ts:528

***

### layer?

> `optional` **layer?**: `number`

Defined in: types/MapFeature.ts:526

***

### materialBucket?

> `optional` **materialBucket?**: `"hedge"` \| `"wall"` \| `"fence"` \| `"city_wall"` \| `"retaining_wall"` \| `"guard_rail"` \| `"kerb"` \| `"ditch"` \| `"cliff"` \| `"wood_fence"`

Defined in: types/MapFeature.ts:511

***

### name?

> `optional` **name?**: `string`

Defined in: types/MapFeature.ts:484

***

### nodeIds?

> `optional` **nodeIds?**: (`string` \| `number`)[]

Defined in: types/MapFeature.ts:488

***

### osmTags?

> `optional` **osmTags?**: [`RawGeoJsonProperties`](RawGeoJsonProperties.md)

Defined in: types/MapFeature.ts:533

***

### placementClassification?

> `optional` **placementClassification?**: [`InfrastructurePlacementClassification`](InfrastructurePlacementClassification.md)

Defined in: types/MapFeature.ts:529

***

### points

> **points**: \[`number`, `number`\][]

Defined in: types/MapFeature.ts:485

***

### polygon?

> `optional` **polygon?**: \[`number`, `number`\][][]

Defined in: types/MapFeature.ts:487

Polygonal footprint (outer ring + optional holes) when geometryMode === 'polygonal_footprint'

***

### primaryTag?

> `optional` **primaryTag?**: `string`

Defined in: types/MapFeature.ts:532

***

### profileKind?

> `optional` **profileKind?**: `"hedge"` \| `"retaining_wall"` \| `"guard_rail"` \| `"handrail"` \| `"chain"` \| `"kerb"` \| `"ditch"` \| `"jersey_barrier"` \| `"tree_row"` \| `"linear_gate"` \| `"solid_wall"` \| `"fence_open"` \| `"bollard_row"`

Defined in: types/MapFeature.ts:497

***

### rawOsmNodeIds?

> `optional` **rawOsmNodeIds?**: `string`[]

Defined in: types/MapFeature.ts:489

***

### sourceFeatureId?

> `optional` **sourceFeatureId?**: `string`

Defined in: types/MapFeature.ts:482

***

### structuralContext?

> `optional` **structuralContext?**: [`BarrierStructuralContext`](BarrierStructuralContext.md)

Defined in: types/MapFeature.ts:530

***

### type

> **type**: `"barrier"`

Defined in: types/MapFeature.ts:483

***

### width

> **width**: `number`

Defined in: types/MapFeature.ts:522

***

### widthSource?

> `optional` **widthSource?**: `"default"` \| `"mapped"`

Defined in: types/MapFeature.ts:524
