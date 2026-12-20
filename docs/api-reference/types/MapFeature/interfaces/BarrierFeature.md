[**3D Map Viewer API Reference**](../../../README.md)

***

[3D Map Viewer API Reference](../../../README.md) / [types/MapFeature](../README.md) / BarrierFeature

# Interface: BarrierFeature

Defined in: types/MapFeature.ts:492

## Properties

### barrierType

> **barrierType**: [`BarrierType`](../type-aliases/BarrierType.md)

Defined in: types/MapFeature.ts:502

***

### cartoLabel?

> `optional` **cartoLabel?**: `string`

Defined in: types/MapFeature.ts:543

***

### geometryMode?

> `optional` **geometryMode?**: `"open_linear"` \| `"closed_perimeter"` \| `"polygonal_footprint"` \| `"linear_bollard_row"` \| `"linear_gate"`

Defined in: types/MapFeature.ts:503

***

### height

> **height**: `number`

Defined in: types/MapFeature.ts:535

***

### heightSource?

> `optional` **heightSource?**: `"default"` \| `"mapped"`

Defined in: types/MapFeature.ts:537

***

### id

> **id**: `string`

Defined in: types/MapFeature.ts:493

***

### isBridge?

> `optional` **isBridge?**: `boolean`

Defined in: types/MapFeature.ts:539

***

### isTunnel?

> `optional` **isTunnel?**: `boolean`

Defined in: types/MapFeature.ts:540

***

### layer?

> `optional` **layer?**: `number`

Defined in: types/MapFeature.ts:538

***

### materialBucket?

> `optional` **materialBucket?**: `"hedge"` \| `"wall"` \| `"fence"` \| `"city_wall"` \| `"retaining_wall"` \| `"guard_rail"` \| `"kerb"` \| `"ditch"` \| `"cliff"` \| `"wood_fence"`

Defined in: types/MapFeature.ts:523

***

### name?

> `optional` **name?**: `string`

Defined in: types/MapFeature.ts:496

***

### nodeIds?

> `optional` **nodeIds?**: (`string` \| `number`)[]

Defined in: types/MapFeature.ts:500

***

### osmTags?

> `optional` **osmTags?**: [`RawGeoJsonProperties`](RawGeoJsonProperties.md)

Defined in: types/MapFeature.ts:545

***

### placementClassification?

> `optional` **placementClassification?**: [`InfrastructurePlacementClassification`](InfrastructurePlacementClassification.md)

Defined in: types/MapFeature.ts:541

***

### points

> **points**: \[`number`, `number`\][]

Defined in: types/MapFeature.ts:497

***

### polygon?

> `optional` **polygon?**: \[`number`, `number`\][][]

Defined in: types/MapFeature.ts:499

Polygonal footprint (outer ring + optional holes) when geometryMode === 'polygonal_footprint'

***

### primaryTag?

> `optional` **primaryTag?**: `string`

Defined in: types/MapFeature.ts:544

***

### profileKind?

> `optional` **profileKind?**: `"hedge"` \| `"retaining_wall"` \| `"guard_rail"` \| `"handrail"` \| `"chain"` \| `"kerb"` \| `"ditch"` \| `"jersey_barrier"` \| `"tree_row"` \| `"linear_gate"` \| `"solid_wall"` \| `"fence_open"` \| `"bollard_row"`

Defined in: types/MapFeature.ts:509

***

### rawOsmNodeIds?

> `optional` **rawOsmNodeIds?**: `string`[]

Defined in: types/MapFeature.ts:501

***

### sourceFeatureId?

> `optional` **sourceFeatureId?**: `string`

Defined in: types/MapFeature.ts:494

***

### structuralContext?

> `optional` **structuralContext?**: [`BarrierStructuralContext`](BarrierStructuralContext.md)

Defined in: types/MapFeature.ts:542

***

### type

> **type**: `"barrier"`

Defined in: types/MapFeature.ts:495

***

### width

> **width**: `number`

Defined in: types/MapFeature.ts:534

***

### widthSource?

> `optional` **widthSource?**: `"default"` \| `"mapped"`

Defined in: types/MapFeature.ts:536
