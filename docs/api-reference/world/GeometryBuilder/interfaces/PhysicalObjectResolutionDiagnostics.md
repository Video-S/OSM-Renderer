[**3D Map Viewer API Reference**](../../../README.md)

***

[3D Map Viewer API Reference](../../../README.md) / [world/GeometryBuilder](../README.md) / PhysicalObjectResolutionDiagnostics

# Interface: PhysicalObjectResolutionDiagnostics

Defined in: world/PhysicalObjectContextResolver.ts:18

## Properties

### attachedSheltersDeduplicated

> **attachedSheltersDeduplicated**: `number`

Defined in: world/PhysicalObjectContextResolver.ts:27

***

### attachedSheltersPlanned

> **attachedSheltersPlanned**: `number`

Defined in: world/PhysicalObjectContextResolver.ts:26

***

### barrierOpeningsCut

> **barrierOpeningsCut**: `number`

Defined in: world/PhysicalObjectContextResolver.ts:30

***

### deduplicatedStopsCount

> **deduplicatedStopsCount**: `number`

Defined in: world/PhysicalObjectContextResolver.ts:25

***

### entrancesAmbiguous?

> `optional` **entrancesAmbiguous?**: `number`

Defined in: world/PhysicalObjectContextResolver.ts:39

Entrances left unattached because two nearby building walls were spatially ambiguous.

***

### entrancesAssociatedToBuildings

> **entrancesAssociatedToBuildings**: `number`

Defined in: world/PhysicalObjectContextResolver.ts:31

***

### entrancesAttachedTo3dbagWalls?

> `optional` **entrancesAttachedTo3dbagWalls?**: `number`

Defined in: world/PhysicalObjectContextResolver.ts:33

Entrances whose host building uses 3DBAG physical geometry and snapped cleanly onto a 3DBAG wall.

***

### entrancesShiftedToPhysicalWall?

> `optional` **entrancesShiftedToPhysicalWall?**: `number`

Defined in: world/PhysicalObjectContextResolver.ts:35

Entrances shifted by >5 cm to attach cleanly onto a resolved 3DBAG physical wall.

***

### entrancesUnresolvedPhysicalWall?

> `optional` **entrancesUnresolvedPhysicalWall?**: `number`

Defined in: world/PhysicalObjectContextResolver.ts:37

Entrances associated to a 3DBAG host whose resolved physical wall exceeded max snap distance (>4.0 m).

***

### excludedNonPhysicalCount

> **excludedNonPhysicalCount**: `number`

Defined in: world/PhysicalObjectContextResolver.ts:22

***

### metadataOnlyCount

> **metadataOnlyCount**: `number`

Defined in: world/PhysicalObjectContextResolver.ts:21

***

### physicalMeshesPlanned

> **physicalMeshesPlanned**: `number`

Defined in: world/PhysicalObjectContextResolver.ts:20

***

### sharedNodeAssociations

> **sharedNodeAssociations**: `number`

Defined in: world/PhysicalObjectContextResolver.ts:28

***

### spatialProximityAssociations

> **spatialProximityAssociations**: `number`

Defined in: world/PhysicalObjectContextResolver.ts:29

***

### suppressedConcealedIndoorCount

> **suppressedConcealedIndoorCount**: `number`

Defined in: world/PhysicalObjectContextResolver.ts:24

***

### suppressedUndergroundCount

> **suppressedUndergroundCount**: `number`

Defined in: world/PhysicalObjectContextResolver.ts:23

***

### totalLandmarksEvaluated

> **totalLandmarksEvaluated**: `number`

Defined in: world/PhysicalObjectContextResolver.ts:19
