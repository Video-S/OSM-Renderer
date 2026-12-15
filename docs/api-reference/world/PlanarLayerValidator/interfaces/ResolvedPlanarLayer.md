[**3D Map Viewer API Reference**](../../../README.md)

***

[3D Map Viewer API Reference](../../../README.md) / [world/PlanarLayerValidator](../README.md) / ResolvedPlanarLayer

# Interface: ResolvedPlanarLayer

Defined in: world/PlanarLayerValidator.ts:35

## Properties

### area

> **area**: `number`

Defined in: world/PlanarLayerValidator.ts:44

***

### band

> **band**: `"substrate"` \| `"above_water"`

Defined in: world/PlanarLayerValidator.ts:41

***

### baseTier

> **baseTier**: `number`

Defined in: world/PlanarLayerValidator.ts:42

***

### bbox

> **bbox**: [`PlanarBoundingBox`](PlanarBoundingBox.md)

Defined in: world/PlanarLayerValidator.ts:47

***

### category

> **category**: `"water"` \| `"landuse"` \| `"park"`

Defined in: world/PlanarLayerValidator.ts:38

***

### depthOffset

> **depthOffset**: `object`

Defined in: world/PlanarLayerValidator.ts:53

#### polygonOffset?

> `optional` **polygonOffset?**: `boolean`

#### polygonOffsetFactor?

> `optional` **polygonOffsetFactor?**: `number`

#### polygonOffsetUnits?

> `optional` **polygonOffsetUnits?**: `number`

***

### elevationY

> **elevationY**: `number`

Defined in: world/PlanarLayerValidator.ts:49

Uniform flush physical elevation (+0.025m for all mutually exclusive ground-cover fills)

***

### hasSurfaceMarkings

> **hasSurfaceMarkings**: `boolean`

Defined in: world/PlanarLayerValidator.ts:50

***

### higherOverlappingIds

> **higherOverlappingIds**: `string`[]

Defined in: world/PlanarLayerValidator.ts:59

IDs of polygons that replace (carve out) this polygon in their shared 2D region

***

### higherOverlappingMultiPolygon

> **higherOverlappingMultiPolygon**: [`MultiPolygonCoords`](../type-aliases/MultiPolygonCoords.md)

Defined in: world/PlanarLayerValidator.ts:61

MultiPolygon geometry of higher-priority replacing features (for clipping procedural markings)

***

### id

> **id**: `string`

Defined in: world/PlanarLayerValidator.ts:36

***

### isDeduplicatedInto?

> `optional` **isDeduplicatedInto?**: `string`

Defined in: world/PlanarLayerValidator.ts:65

True if merged into another canonical duplicate polygon

***

### markingElevationY

> **markingElevationY**: `number`

Defined in: world/PlanarLayerValidator.ts:51

***

### perimeter

> **perimeter**: `number`

Defined in: world/PlanarLayerValidator.ts:46

***

### renderOrder

> **renderOrder**: `number`

Defined in: world/PlanarLayerValidator.ts:52

***

### resolvedArea

> **resolvedArea**: `number`

Defined in: world/PlanarLayerValidator.ts:45

***

### resolvedMultiPolygon

> **resolvedMultiPolygon**: [`MultiPolygonCoords`](../type-aliases/MultiPolygonCoords.md)

Defined in: world/PlanarLayerValidator.ts:63

Final non-overlapping MultiPolygon geometry after batch Boolean union subtraction

***

### semanticClass

> **semanticClass**: [`SemanticSurfaceClass`](../type-aliases/SemanticSurfaceClass.md)

Defined in: world/PlanarLayerValidator.ts:40

***

### sourceFeatureIds

> **sourceFeatureIds**: `string`[]

Defined in: world/PlanarLayerValidator.ts:37

***

### subtype

> **subtype**: `string`

Defined in: world/PlanarLayerValidator.ts:39

***

### topologicalRank

> **topologicalRank**: `number`

Defined in: world/PlanarLayerValidator.ts:43
