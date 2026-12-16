[**3D Map Viewer API Reference**](../../../README.md)

***

[3D Map Viewer API Reference](../../../README.md) / [types/MapFeature](../README.md) / PointLandmarkFeature

# Interface: PointLandmarkFeature

Defined in: types/MapFeature.ts:561

## Properties

### cartoLabel?

> `optional` **cartoLabel?**: `string`

Defined in: types/MapFeature.ts:589

***

### height

> **height**: `number`

Defined in: types/MapFeature.ts:570

***

### heightSource?

> `optional` **heightSource?**: `"default"` \| `"mapped"`

Defined in: types/MapFeature.ts:572

***

### id

> **id**: `string`

Defined in: types/MapFeature.ts:562

***

### isBridge?

> `optional` **isBridge?**: `boolean`

Defined in: types/MapFeature.ts:575

***

### isTunnel?

> `optional` **isTunnel?**: `boolean`

Defined in: types/MapFeature.ts:576

***

### landmarkType

> **landmarkType**: [`LandmarkType`](../type-aliases/LandmarkType.md)

Defined in: types/MapFeature.ts:569

***

### layer?

> `optional` **layer?**: `number`

Defined in: types/MapFeature.ts:574

***

### leafType?

> `optional` **leafType?**: `"broadleaved"` \| `"needleleaved"` \| `"mixed"` \| `"leafless"`

Defined in: types/MapFeature.ts:588

***

### name?

> `optional` **name?**: `string`

Defined in: types/MapFeature.ts:567

***

### osmTags?

> `optional` **osmTags?**: [`RawGeoJsonProperties`](RawGeoJsonProperties.md)

Defined in: types/MapFeature.ts:591

***

### physicalDomain?

> `optional` **physicalDomain?**: `"public_transport"` \| `"access_control"` \| `"building_entrance"` \| `"traffic_control"` \| `"street_furniture"` \| `"structural_landmark"`

Defined in: types/MapFeature.ts:578

***

### placementClassification?

> `optional` **placementClassification?**: [`InfrastructurePlacementClassification`](InfrastructurePlacementClassification.md)

Defined in: types/MapFeature.ts:577

***

### position

> **position**: \[`number`, `number`\]

Defined in: types/MapFeature.ts:568

***

### primaryTag?

> `optional` **primaryTag?**: `string`

Defined in: types/MapFeature.ts:590

***

### rawOsmNodeId?

> `optional` **rawOsmNodeId?**: `string`

Defined in: types/MapFeature.ts:565

Verified raw OSM node ID string (e.g. '45898349') when derived from an OSM node

***

### representationMode?

> `optional` **representationMode?**: `"metadata_only"` \| `"excluded_non_physical"` \| `"physical_mesh"`

Defined in: types/MapFeature.ts:585

***

### representationReason?

> `optional` **representationReason?**: `string`

Defined in: types/MapFeature.ts:586

***

### resolvedContext?

> `optional` **resolvedContext?**: [`PointLandmarkResolvedContext`](PointLandmarkResolvedContext.md)

Defined in: types/MapFeature.ts:587

***

### sourceFeatureId?

> `optional` **sourceFeatureId?**: `string`

Defined in: types/MapFeature.ts:563

***

### type

> **type**: `"landmark"`

Defined in: types/MapFeature.ts:566

***

### width?

> `optional` **width?**: `number`

Defined in: types/MapFeature.ts:571

***

### widthSource?

> `optional` **widthSource?**: `"default"` \| `"mapped"`

Defined in: types/MapFeature.ts:573
