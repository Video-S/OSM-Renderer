[**3D Map Viewer API Reference**](../../../README.md)

***

[3D Map Viewer API Reference](../../../README.md) / [types/MapFeature](../README.md) / PointLandmarkResolvedContext

# Interface: PointLandmarkResolvedContext

Defined in: types/MapFeature.ts:538

## Properties

### associationMethod?

> `optional` **associationMethod?**: `"none"` \| `"shared_osm_node"` \| `"spatial_proximity"`

Defined in: types/MapFeature.ts:545

***

### attachedProvider?

> `optional` **attachedProvider?**: `"osm"` \| `"3dbag"`

Defined in: types/MapFeature.ts:572

Physical geometry provider of the attached host building.

***

### attachmentShiftM?

> `optional` **attachmentShiftM?**: `number`

Defined in: types/MapFeature.ts:570

Horizontal shift in meters applied when snapping an entrance to a resolved physical wall.

***

### attachmentStatus?

> `optional` **attachmentStatus?**: `"attached_physical_wall"` \| `"attached_osm_wall"` \| `"unresolved_distance"` \| `"ambiguous_host"` \| `"unassociated"`

Defined in: types/MapFeature.ts:563

Entrance attachment outcome against the resolved building physical wall (TKT-056 WP6).

***

### baseY

> **baseY**: `number`

Defined in: types/MapFeature.ts:539

***

### crossingMarkingStyle?

> `optional` **crossingMarkingStyle?**: `"surface"` \| `"zebra"` \| `"dashes"` \| `"dots"` \| `"lines"`

Defined in: types/MapFeature.ts:557

***

### emitAttachedBench?

> `optional` **emitAttachedBench?**: `boolean`

Defined in: types/MapFeature.ts:553

***

### emitAttachedBin?

> `optional` **emitAttachedBin?**: `boolean`

Defined in: types/MapFeature.ts:554

***

### emitAttachedShelter?

> `optional` **emitAttachedShelter?**: `boolean`

Defined in: types/MapFeature.ts:552

***

### hasCrossingMarkings?

> `optional` **hasCrossingMarkings?**: `boolean`

Defined in: types/MapFeature.ts:556

***

### hasCrossingSignals?

> `optional` **hasCrossingSignals?**: `boolean`

Defined in: types/MapFeature.ts:558

***

### hasLevelCrossingBarrier?

> `optional` **hasLevelCrossingBarrier?**: `boolean`

Defined in: types/MapFeature.ts:560

***

### hostId?

> `optional` **hostId?**: `string`

Defined in: types/MapFeature.ts:544

***

### hostKind?

> `optional` **hostKind?**: `"building"` \| `"railway"` \| `"road"` \| `"platform"` \| `"barrier"` \| `"ground"`

Defined in: types/MapFeature.ts:543

***

### isDwarfSignal?

> `optional` **isDwarfSignal?**: `boolean`

Defined in: types/MapFeature.ts:559

***

### isExplicitDoor?

> `optional` **isExplicitDoor?**: `boolean`

Defined in: types/MapFeature.ts:561

***

### offsetX?

> `optional` **offsetX?**: `number`

Defined in: types/MapFeature.ts:541

***

### offsetZ?

> `optional` **offsetZ?**: `number`

Defined in: types/MapFeature.ts:542

***

### resolvedSpanWidth?

> `optional` **resolvedSpanWidth?**: `number`

Defined in: types/MapFeature.ts:555

***

### suppressedReason?

> `optional` **suppressedReason?**: `"underground"` \| `"concealed_indoor"` \| `"deduplicated_stop"` \| `"metadata_only"` \| `"excluded_non_physical"`

Defined in: types/MapFeature.ts:546

***

### yaw

> **yaw**: `number`

Defined in: types/MapFeature.ts:540
