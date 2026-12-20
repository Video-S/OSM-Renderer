[**3D Map Viewer API Reference**](../../../README.md)

***

[3D Map Viewer API Reference](../../../README.md) / [types/MapFeature](../README.md) / PointLandmarkFeature

# Interface: PointLandmarkFeature

Defined in: types/MapFeature.ts:585

## Properties

### cartoLabel?

> `optional` **cartoLabel?**: `string`

Defined in: types/MapFeature.ts:613

***

### height

> **height**: `number`

Defined in: types/MapFeature.ts:594

***

### heightSource?

> `optional` **heightSource?**: `"default"` \| `"mapped"`

Defined in: types/MapFeature.ts:596

***

### id

> **id**: `string`

Defined in: types/MapFeature.ts:586

***

### isBridge?

> `optional` **isBridge?**: `boolean`

Defined in: types/MapFeature.ts:599

***

### isTunnel?

> `optional` **isTunnel?**: `boolean`

Defined in: types/MapFeature.ts:600

***

### landmarkType

> **landmarkType**: [`LandmarkType`](../type-aliases/LandmarkType.md)

Defined in: types/MapFeature.ts:593

***

### layer?

> `optional` **layer?**: `number`

Defined in: types/MapFeature.ts:598

***

### leafType?

> `optional` **leafType?**: `"broadleaved"` \| `"needleleaved"` \| `"mixed"` \| `"leafless"`

Defined in: types/MapFeature.ts:612

***

### name?

> `optional` **name?**: `string`

Defined in: types/MapFeature.ts:591

***

### osmTags?

> `optional` **osmTags?**: [`RawGeoJsonProperties`](RawGeoJsonProperties.md)

Defined in: types/MapFeature.ts:615

***

### physicalDomain?

> `optional` **physicalDomain?**: `"public_transport"` \| `"access_control"` \| `"building_entrance"` \| `"traffic_control"` \| `"street_furniture"` \| `"structural_landmark"`

Defined in: types/MapFeature.ts:602

***

### placementClassification?

> `optional` **placementClassification?**: [`InfrastructurePlacementClassification`](InfrastructurePlacementClassification.md)

Defined in: types/MapFeature.ts:601

***

### position

> **position**: \[`number`, `number`\]

Defined in: types/MapFeature.ts:592

***

### primaryTag?

> `optional` **primaryTag?**: `string`

Defined in: types/MapFeature.ts:614

***

### rawOsmNodeId?

> `optional` **rawOsmNodeId?**: `string`

Defined in: types/MapFeature.ts:589

Verified raw OSM node ID string (e.g. '45898349') when derived from an OSM node

***

### representationMode?

> `optional` **representationMode?**: `"metadata_only"` \| `"excluded_non_physical"` \| `"physical_mesh"`

Defined in: types/MapFeature.ts:609

***

### representationReason?

> `optional` **representationReason?**: `string`

Defined in: types/MapFeature.ts:610

***

### resolvedContext?

> `optional` **resolvedContext?**: [`PointLandmarkResolvedContext`](PointLandmarkResolvedContext.md)

Defined in: types/MapFeature.ts:611

***

### sourceFeatureId?

> `optional` **sourceFeatureId?**: `string`

Defined in: types/MapFeature.ts:587

***

### type

> **type**: `"landmark"`

Defined in: types/MapFeature.ts:590

***

### width?

> `optional` **width?**: `number`

Defined in: types/MapFeature.ts:595

***

### widthSource?

> `optional` **widthSource?**: `"default"` \| `"mapped"`

Defined in: types/MapFeature.ts:597
