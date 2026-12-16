/**
 * Local 3D Physical Objects & Access Infrastructure Semantics (TKT-053).
 *
 * Pure, deterministic classification, unit-aware dimension parsing, and explicit
 * representation-policy rules for:
 *  - Linear, closed-perimeter, and polygonal-footprint barriers
 *  - Point barriers and physical access-control objects
 *  - Building entrances and exterior doors
 *  - Public transport infrastructure
 *  - Traffic-control infrastructure and physical crossings
 *  - Street furniture and small physical structures
 *
 * Guiding principle:
 *   Every mapped, physically existing feature should have an appropriate representation
 *   proportional to available information, physical characteristics, and cost.
 *   Mapped facts take precedence over inferred defaults; semantic rules and abstract
 *   geographic entities are kept distinct from physical objects so we never invent
 *   unsupported obstacles, zebra markings, or sign posts.
 */

export type OsmDimensionSource = 'mapped' | 'default';

export interface ResolvedOsmDimension {
  meters: number;
  source: OsmDimensionSource;
}

export type PhysicalObjectDomain =
  | 'barrier_linear'
  | 'barrier_perimeter'
  | 'barrier_footprint'
  | 'access_control'
  | 'building_entrance'
  | 'public_transport'
  | 'traffic_control'
  | 'street_furniture'
  | 'structural_landmark';

export type PhysicalRepresentationMode =
  | 'physical_mesh'
  | 'metadata_only'
  | 'excluded_non_physical';

export type BarrierGeometryMode =
  | 'open_linear'
  | 'closed_perimeter'
  | 'polygonal_footprint'
  | 'linear_bollard_row'
  | 'linear_gate';

export type BarrierProfileKind =
  | 'solid_wall'
  | 'retaining_wall'
  | 'hedge'
  | 'fence_open'
  | 'guard_rail'
  | 'handrail'
  | 'chain'
  | 'kerb'
  | 'ditch'
  | 'jersey_barrier'
  | 'bollard_row'
  | 'linear_gate'
  | 'tree_row';

export type BarrierMaterialBucket =
  | 'hedge'
  | 'wall'
  | 'city_wall'
  | 'retaining_wall'
  | 'fence'
  | 'wood_fence'
  | 'guard_rail'
  | 'kerb'
  | 'ditch'
  | 'cliff';

export type FurnitureStyleGroup =
  | 'wood'
  | 'metal'
  | 'lamp'
  | 'stone'
  | 'transit'
  | 'signal'
  | 'marking'
  | 'entrance';

export interface BarrierSemanticsSpec {
  barrierType: string;
  geometryMode: BarrierGeometryMode;
  profileKind: BarrierProfileKind;
  materialBucket: BarrierMaterialBucket;
  defaultWidth: number;
  defaultHeight: number;
  minWidth: number;
  maxWidth: number;
  minHeight: number;
  maxHeight: number;
  cartoLabel: string;
  primaryTag: string;
}

export interface PointPhysicalObjectClassification {
  landmarkType: string;
  domain: PhysicalObjectDomain;
  representationMode: PhysicalRepresentationMode;
  reason?: string;
  cartoLabel: string;
  primaryTag: string;
  defaultHeight: number;
  defaultWidth?: number;
  minHeight?: number;
  maxHeight?: number;
  minWidth?: number;
  maxWidth?: number;
  /** True when the feature is a physical street/access/transit/traffic/entrance mesh */
  isPhysicalPointObject: boolean;
  /** True when the feature is a crossing with physical road markings */
  hasCrossingMarkings?: boolean;
  /** Crossing marking style when hasCrossingMarkings is true */
  crossingMarkingStyle?: 'zebra' | 'dashes' | 'dots' | 'lines' | 'surface';
  /** True when a crossing also has physical traffic signals */
  hasCrossingSignals?: boolean;
  /** True when a bus stop / platform node requests an explicit shelter canopy */
  requestsShelter?: boolean;
  /** True when a bus stop / platform node requests a bench */
  requestsBench?: boolean;
  /** True when a bus stop / platform node requests a waste bin */
  requestsBin?: boolean;
  /** True when a railway signal is a compact dwarf signal */
  isDwarfSignal?: boolean;
  /** Trackside side preference for railway signals */
  signalSide?: 'left' | 'right' | 'overhead';
  /** True when a level crossing has physical barrier arms */
  hasLevelCrossingBarrier?: boolean;
  /** True when an entrance has explicit physical door specification */
  isExplicitDoor?: boolean;
}

/**
 * Non-physical lifecycle / negation values that must never generate physical 3D meshes.
 */
export const NON_PHYSICAL_OBJECT_VALUES = new Set<string>([
  'no',
  'none',
  'false',
  '0',
  'demolished',
  'razed',
  'removed',
  'destroyed',
  'proposed',
  'planned',
  'abandoned',
  'disused',
  'ruins',
]);

export function isNonPhysicalObjectValue(raw: unknown): boolean {
  if (raw === null || raw === undefined) return false;
  const norm = String(raw).trim().toLowerCase();
  return norm.length > 0 && NON_PHYSICAL_OBJECT_VALUES.has(norm);
}

/**
 * Unit-aware OSM measurement parser (replaces naive `parseFloat` for heights and widths).
 *
 * Supported formats:
 *  - Plain decimal / comma-decimal metres: `"2.4"`, `"1,8"`, `"2.4 m"`, `"2.4m"`, `"2.4 metres"`, `"2.4 meters"`
 *  - Centimetres: `"180 cm"`, `"45cm"`
 *  - Millimetres: `"350 mm"`, `"350mm"`
 *  - Feet & optional inches: `"6'"`, `"6 ft"`, `"6 feet"`, `"6'4\""`, `"6' 4.5\""`
 *  - Inches: `"24 in"`, `"24\""`, `"24 inches"`
 *
 * Returns `null` when missing, non-positive, non-finite, or unparseable.
 */
export function parseOsmLengthMeters(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw > 0 ? raw : null;
  }
  if (typeof raw !== 'string') return null;

  const trimmed = raw.trim();
  if (!trimmed) return null;

  // Feet + optional inches: e.g. `6'4"`, `6' 4.5"`, `5'`
  const feetInchesMatch = trimmed.match(
    /^(\d+(?:[.,]\d+)?)\s*(?:'|ft\.?|feet|foot)(?:\s*(\d+(?:[.,]\d+)?)\s*(?:"|in\.?|inch(?:es)?)?)?$/i
  );
  if (feetInchesMatch) {
    const feet = Number(feetInchesMatch[1].replace(',', '.'));
    const inches = feetInchesMatch[2] ? Number(feetInchesMatch[2].replace(',', '.')) : 0;
    const total = feet * 0.3048 + inches * 0.0254;
    return Number.isFinite(total) && total > 0 ? total : null;
  }

  // Inches only: e.g. `24"`, `24 in`
  const inchesMatch = trimmed.match(/^(\d+(?:[.,]\d+)?)\s*(?:"|in\.?|inch(?:es)?)$/i);
  if (inchesMatch) {
    const val = Number(inchesMatch[1].replace(',', '.')) * 0.0254;
    return Number.isFinite(val) && val > 0 ? val : null;
  }

  // Metric with optional unit: m / meters / metres / cm / mm
  const metricMatch = trimmed.match(
    /^(\d+(?:[.,]\d+)?)\s*(mm|cm|m|meters?|metres?)?$/i
  );
  if (metricMatch) {
    const num = Number(metricMatch[1].replace(',', '.'));
    if (!Number.isFinite(num) || num <= 0) return null;
    const unit = (metricMatch[2] || 'm').toLowerCase();
    if (unit === 'mm') return Number((num * 0.001).toFixed(6));
    if (unit === 'cm') return Number((num * 0.01).toFixed(6));
    return num;
  }

  return null;
}

/**
 * Resolves a mapped OSM dimension with explicit provenance (`mapped` vs `default`)
 * and physically sane clamping bounds.
 */
export function resolveOsmDimensionMeters(
  rawValues: ReadonlyArray<unknown>,
  fallbackMeters: number,
  bounds?: { min?: number; max?: number }
): ResolvedOsmDimension {
  const minVal = bounds?.min ?? 0.02;
  const maxVal = bounds?.max ?? 50;
  for (const raw of rawValues) {
    const parsed = parseOsmLengthMeters(raw);
    if (parsed !== null) {
      return {
        meters: Math.max(minVal, Math.min(maxVal, parsed)),
        source: 'mapped',
      };
    }
  }
  return {
    meters: Math.max(minVal, Math.min(maxVal, fallbackMeters)),
    source: 'default',
  };
}

/**
 * Returns true if the feature carries an area land-cover / building / leisure tag
 * that represents an enclosed region rather than a solid barrier footprint.
 */
function hasEnclosingNonBarrierAreaTag(props: Record<string, any>): boolean {
  if (props.building && !isNonPhysicalObjectValue(props.building)) return true;
  if (props.landuse && !isNonPhysicalObjectValue(props.landuse)) return true;
  if (props.leisure && !isNonPhysicalObjectValue(props.leisure)) return true;
  if (props.amenity && !isNonPhysicalObjectValue(props.amenity)) return true;
  if (props.tourism && !isNonPhysicalObjectValue(props.tourism)) return true;
  if (props.aeroway && !isNonPhysicalObjectValue(props.aeroway)) return true;
  if (
    props.natural &&
    !isNonPhysicalObjectValue(props.natural) &&
    props.natural !== 'shrubbery' &&
    props.natural !== 'scrub' &&
    props.natural !== 'hedge'
  ) {
    return true;
  }
  return false;
}

/**
 * Resolves barrier material bucket from subtype and explicit OSM material / wall / fence_type tags.
 */
export function resolveBarrierMaterialBucket(
  barrierType: string,
  props: Record<string, any>
): BarrierMaterialBucket {
  const material = String(props.material ?? '').trim().toLowerCase();
  const fenceType = String(props.fence_type ?? '').trim().toLowerCase();

  if (barrierType === 'hedge') return 'hedge';
  if (barrierType === 'city_wall') return 'city_wall';
  if (barrierType === 'retaining_wall' || barrierType === 'jersey_barrier') {
    return 'retaining_wall';
  }
  if (barrierType === 'kerb') return 'kerb';
  if (barrierType === 'ditch') return 'ditch';
  if (barrierType === 'cliff' || barrierType === 'embankment' || barrierType === 'earth_bank') {
    return 'cliff';
  }
  if (barrierType === 'guard_rail' || barrierType === 'handrail' || barrierType === 'chain') {
    return 'guard_rail';
  }
  if (barrierType === 'fence') {
    if (
      material === 'wood' ||
      material === 'timber' ||
      fenceType === 'wood' ||
      fenceType === 'split_rail' ||
      fenceType === 'picket' ||
      fenceType === 'plank' ||
      fenceType === 'panel' ||
      fenceType === 'railing_wood' ||
      fenceType === 'poles'
    ) {
      return 'wood_fence';
    }
    return 'fence';
  }
  if (barrierType === 'weir' || barrierType === 'dam' || barrierType === 'breakwater' || barrierType === 'groyne') {
    return 'retaining_wall';
  }
  return 'wall';
}

const LINEAR_AND_POLYGON_BARRIER_VALUES = new Set<string>([
  'wall',
  'city_wall',
  'retaining_wall',
  'fence',
  'hedge',
  'guard_rail',
  'handrail',
  'kerb',
  'chain',
  'ditch',
  'jersey_barrier',
  'embankment',
  'earth_bank',
  'block',
  'bollard',
  'gate',
  'swing_gate',
  'lift_gate',
  'cycle_barrier',
  'cable_barrier',
  'wire_fence',
  'yes',
]);

/**
 * Classifies linear or polygonal barriers (`barrier=*`, `natural=cliff|tree_row`,
 * `man_made=embankment|breakwater|groyne`, `waterway=weir|dam`).
 *
 * Explicitly distinguishes:
 *  - Open linear barriers (`open_linear`)
 *  - Closed perimeter barriers enclosing an area (`closed_perimeter`) — NEVER extruded solid
 *  - Mapped physical footprint barriers (`polygonal_footprint`) — extruded with holes
 *  - Linear bollard rows (`linear_bollard_row`) and linear gates (`linear_gate`)
 */
export function classifyBarrierSemantics(
  props: Record<string, any>,
  geomType: string
): BarrierSemanticsSpec | null {
  const isLine = geomType === 'LineString' || geomType === 'MultiLineString';
  const isPoly = geomType === 'Polygon' || geomType === 'MultiPolygon';
  if (!isLine && !isPoly) return null;

  if (
    props['demolished:barrier'] ||
    props['razed:barrier'] ||
    props['removed:barrier'] ||
    props['destroyed:barrier'] ||
    props['proposed:barrier'] ||
    props['planned:barrier'] ||
    props['disused:barrier'] ||
    props['abandoned:barrier']
  ) {
    return null;
  }

  const rawBarrier = props.barrier ? String(props.barrier).trim().toLowerCase() : '';
  if (rawBarrier && isNonPhysicalObjectValue(rawBarrier)) return null;

  let barrierType: string | null = null;
  let primaryTag = '';

  if (rawBarrier && LINEAR_AND_POLYGON_BARRIER_VALUES.has(rawBarrier)) {
    barrierType = rawBarrier === 'wire_fence' || rawBarrier === 'cable_barrier'
      ? 'fence'
      : rawBarrier === 'yes'
        ? 'fence'
        : rawBarrier;
    primaryTag = `barrier=${rawBarrier}`;
  } else if (isLine && props.natural === 'tree_row') {
    barrierType = 'tree_row';
    primaryTag = 'natural=tree_row';
  } else if (isLine && props.natural === 'cliff') {
    barrierType = 'cliff';
    primaryTag = 'natural=cliff';
  } else if (props.man_made === 'embankment' && (isLine || (isPoly && props.area === 'yes'))) {
    barrierType = 'embankment';
    primaryTag = 'man_made=embankment';
  } else if (
    (props.man_made === 'breakwater' || props.man_made === 'groyne') &&
    (isLine || isPoly)
  ) {
    barrierType = String(props.man_made).toLowerCase();
    primaryTag = `man_made=${barrierType}`;
  } else if (
    (props.waterway === 'weir' || props.waterway === 'dam') &&
    (isLine || (isPoly && props.area === 'yes'))
  ) {
    barrierType = String(props.waterway).toLowerCase();
    primaryTag = `waterway=${barrierType}`;
  } else if (props.historic === 'citywalls' && (isLine || isPoly)) {
    barrierType = 'city_wall';
    primaryTag = 'historic=citywalls';
  }

  if (!barrierType) return null;

  // Determine geometry mode
  let geometryMode: BarrierGeometryMode = 'open_linear';
  const areaTag = String(props.area ?? '').trim().toLowerCase();

  if (barrierType === 'bollard' && isLine) {
    geometryMode = 'linear_bollard_row';
  } else if (
    (barrierType === 'gate' ||
      barrierType === 'swing_gate' ||
      barrierType === 'lift_gate' ||
      barrierType === 'cycle_barrier') &&
    isLine
  ) {
    geometryMode = 'linear_gate';
  } else if (isPoly) {
    if (areaTag === 'no') {
      geometryMode = 'closed_perimeter';
    } else if (barrierType === 'hedge') {
      // Explicit area=yes or natural=shrubbery/scrub co-tag => polygonal hedge footprint.
      // Closed hedge enclosing a garden/park/building without area=yes => closed perimeter.
      const isExplicitHedgeFootprint =
        areaTag === 'yes' ||
        props.natural === 'shrubbery' ||
        props.natural === 'scrub';
      if (isExplicitHedgeFootprint && !hasEnclosingNonBarrierAreaTag(props)) {
        geometryMode = 'polygonal_footprint';
      } else {
        geometryMode = 'closed_perimeter';
      }
    } else if (
      areaTag === 'yes' &&
      (barrierType === 'wall' ||
        barrierType === 'city_wall' ||
        barrierType === 'retaining_wall' ||
        barrierType === 'embankment' ||
        barrierType === 'earth_bank' ||
        barrierType === 'jersey_barrier' ||
        barrierType === 'block' ||
        barrierType === 'breakwater' ||
        barrierType === 'groyne' ||
        barrierType === 'weir' ||
        barrierType === 'dam')
    ) {
      geometryMode = 'polygonal_footprint';
    } else if (
      (barrierType === 'breakwater' || barrierType === 'groyne') &&
      areaTag !== 'no'
    ) {
      geometryMode = 'polygonal_footprint';
    } else {
      // Closed fence/wall/retaining_wall/kerb/etc. without area=yes encloses an area
      // (garden, courtyard, dog park, compound) -> render as perimeter ribbon only!
      geometryMode = 'closed_perimeter';
    }
  }

  const kerbSubtype = String(props.kerb ?? '').trim().toLowerCase();
  const kerbDefaultHeight =
    kerbSubtype === 'flush'
      ? 0.03
      : kerbSubtype === 'lowered'
        ? 0.06
        : kerbSubtype === 'rolled'
          ? 0.10
          : kerbSubtype === 'raised'
            ? 0.16
            : 0.14;

  const specByType: Record<
    string,
    {
      profileKind: BarrierProfileKind;
      defaultWidth: number;
      defaultHeight: number;
      minWidth: number;
      maxWidth: number;
      minHeight: number;
      maxHeight: number;
      label: string;
    }
  > = {
    wall: {
      profileKind: 'solid_wall',
      defaultWidth: 0.35,
      defaultHeight: 1.8,
      minWidth: 0.12,
      maxWidth: 4.0,
      minHeight: 0.3,
      maxHeight: 15.0,
      label: 'Wall',
    },
    city_wall: {
      profileKind: 'solid_wall',
      defaultWidth: 1.2,
      defaultHeight: 4.5,
      minWidth: 0.4,
      maxWidth: 6.0,
      minHeight: 1.0,
      maxHeight: 20.0,
      label: 'Historic City Wall',
    },
    retaining_wall: {
      profileKind: 'retaining_wall',
      defaultWidth: 0.5,
      defaultHeight: 2.0,
      minWidth: 0.18,
      maxWidth: 4.0,
      minHeight: 0.3,
      maxHeight: 16.0,
      label: 'Retaining Wall',
    },
    hedge: {
      profileKind: 'hedge',
      defaultWidth: 0.9,
      defaultHeight: 1.5,
      minWidth: 0.3,
      maxWidth: 8.0,
      minHeight: 0.4,
      maxHeight: 8.0,
      label: 'Hedge',
    },
    fence: {
      profileKind: 'fence_open',
      defaultWidth: 0.12,
      defaultHeight: 1.4,
      minWidth: 0.06,
      maxWidth: 1.0,
      minHeight: 0.4,
      maxHeight: 6.0,
      label: 'Fence',
    },
    guard_rail: {
      profileKind: 'guard_rail',
      defaultWidth: 0.18,
      defaultHeight: 0.85,
      minWidth: 0.08,
      maxWidth: 0.6,
      minHeight: 0.4,
      maxHeight: 2.0,
      label: 'Guard Rail',
    },
    handrail: {
      profileKind: 'handrail',
      defaultWidth: 0.08,
      defaultHeight: 0.95,
      minWidth: 0.05,
      maxWidth: 0.3,
      minHeight: 0.6,
      maxHeight: 1.5,
      label: 'Handrail',
    },
    chain: {
      profileKind: 'chain',
      defaultWidth: 0.10,
      defaultHeight: 0.85,
      minWidth: 0.06,
      maxWidth: 0.4,
      minHeight: 0.4,
      maxHeight: 1.5,
      label: 'Barrier Chain',
    },
    kerb: {
      profileKind: 'kerb',
      defaultWidth: 0.18,
      defaultHeight: kerbDefaultHeight,
      minWidth: 0.08,
      maxWidth: 0.6,
      minHeight: 0.02,
      maxHeight: 0.45,
      label: 'Kerb',
    },
    ditch: {
      profileKind: 'ditch',
      defaultWidth: 0.85,
      defaultHeight: 0.08,
      minWidth: 0.3,
      maxWidth: 6.0,
      minHeight: 0.04,
      maxHeight: 0.35,
      label: 'Barrier Ditch',
    },
    jersey_barrier: {
      profileKind: 'jersey_barrier',
      defaultWidth: 0.55,
      defaultHeight: 0.90,
      minWidth: 0.25,
      maxWidth: 1.5,
      minHeight: 0.4,
      maxHeight: 2.0,
      label: 'Jersey Barrier',
    },
    block: {
      profileKind: 'jersey_barrier',
      defaultWidth: 0.70,
      defaultHeight: 0.75,
      minWidth: 0.3,
      maxWidth: 2.5,
      minHeight: 0.3,
      maxHeight: 2.0,
      label: 'Barrier Block',
    },
    embankment: {
      profileKind: 'solid_wall',
      defaultWidth: 1.5,
      defaultHeight: 1.5,
      minWidth: 0.5,
      maxWidth: 10.0,
      minHeight: 0.4,
      maxHeight: 12.0,
      label: 'Embankment',
    },
    earth_bank: {
      profileKind: 'solid_wall',
      defaultWidth: 1.5,
      defaultHeight: 1.4,
      minWidth: 0.5,
      maxWidth: 10.0,
      minHeight: 0.4,
      maxHeight: 10.0,
      label: 'Earth Bank',
    },
    cliff: {
      profileKind: 'solid_wall',
      defaultWidth: 1.6,
      defaultHeight: 3.5,
      minWidth: 0.5,
      maxWidth: 10.0,
      minHeight: 0.8,
      maxHeight: 30.0,
      label: 'Cliff / Escarpment',
    },
    weir: {
      profileKind: 'solid_wall',
      defaultWidth: 1.2,
      defaultHeight: 1.2,
      minWidth: 0.4,
      maxWidth: 8.0,
      minHeight: 0.3,
      maxHeight: 8.0,
      label: 'Weir',
    },
    dam: {
      profileKind: 'solid_wall',
      defaultWidth: 2.5,
      defaultHeight: 2.8,
      minWidth: 0.6,
      maxWidth: 15.0,
      minHeight: 0.5,
      maxHeight: 25.0,
      label: 'Dam',
    },
    breakwater: {
      profileKind: 'solid_wall',
      defaultWidth: 2.4,
      defaultHeight: 1.8,
      minWidth: 0.6,
      maxWidth: 15.0,
      minHeight: 0.4,
      maxHeight: 10.0,
      label: 'Breakwater',
    },
    groyne: {
      profileKind: 'solid_wall',
      defaultWidth: 1.8,
      defaultHeight: 1.4,
      minWidth: 0.5,
      maxWidth: 12.0,
      minHeight: 0.3,
      maxHeight: 8.0,
      label: 'Groyne',
    },
    bollard: {
      profileKind: 'bollard_row',
      defaultWidth: 0.22,
      defaultHeight: 0.85,
      minWidth: 0.1,
      maxWidth: 0.6,
      minHeight: 0.35,
      maxHeight: 1.8,
      label: 'Bollard Row',
    },
    gate: {
      profileKind: 'linear_gate',
      defaultWidth: 0.14,
      defaultHeight: 1.45,
      minWidth: 0.06,
      maxWidth: 0.5,
      minHeight: 0.6,
      maxHeight: 3.5,
      label: 'Gate',
    },
    swing_gate: {
      profileKind: 'linear_gate',
      defaultWidth: 0.14,
      defaultHeight: 1.1,
      minWidth: 0.06,
      maxWidth: 0.5,
      minHeight: 0.6,
      maxHeight: 2.5,
      label: 'Swing Gate',
    },
    lift_gate: {
      profileKind: 'linear_gate',
      defaultWidth: 0.16,
      defaultHeight: 1.05,
      minWidth: 0.06,
      maxWidth: 0.5,
      minHeight: 0.6,
      maxHeight: 2.2,
      label: 'Lift Gate',
    },
    cycle_barrier: {
      profileKind: 'linear_gate',
      defaultWidth: 0.14,
      defaultHeight: 1.05,
      minWidth: 0.06,
      maxWidth: 0.5,
      minHeight: 0.6,
      maxHeight: 1.6,
      label: 'Cycle Barrier',
    },
    tree_row: {
      profileKind: 'tree_row',
      defaultWidth: 1.0,
      defaultHeight: 8.0,
      minWidth: 0.5,
      maxWidth: 6.0,
      minHeight: 2.0,
      maxHeight: 25.0,
      label: 'Tree Row',
    },
  };

  const entry = specByType[barrierType] ?? specByType.wall;
  return {
    barrierType,
    geometryMode,
    profileKind: entry.profileKind,
    materialBucket: resolveBarrierMaterialBucket(barrierType, props),
    defaultWidth: entry.defaultWidth,
    defaultHeight: entry.defaultHeight,
    minWidth: entry.minWidth,
    maxWidth: entry.maxWidth,
    minHeight: entry.minHeight,
    maxHeight: entry.maxHeight,
    cartoLabel: entry.label,
    primaryTag,
  };
}

/**
 * Set of all point landmark types that are rendered as physical 3D objects
 * (access objects, building entrances/doors, public transport stops/shelters,
 * traffic signals/crossings/signs/calming, railway signals/level crossings,
 * and street furniture).
 */
export const PHYSICAL_POINT_OBJECT_TYPES = new Set<string>([
  // Existing street furniture
  'bench',
  'picnic_table',
  'waste_basket',
  'street_lamp',
  'bicycle_parking',
  'fountain',
  'shelter',
  'post_box',
  // TKT-053 additional street furniture & small physical structures
  'information',
  'fire_hydrant',
  'flagpole',
  'surveillance',
  'buffer_stop',
  // TKT-053 point barriers & access-control objects
  'bollard',
  'gate',
  'swing_gate',
  'lift_gate',
  'cycle_barrier',
  'stile',
  'kissing_gate',
  'turnstile',
  'block',
  'jersey_barrier_point',
  'cattle_grid',
  'kerb_point',
  'height_restrictor',
  'barrier_chain_point',
  // TKT-053 building entrances & doors
  'entrance',
  'door',
  // TKT-053 public transport infrastructure
  'bus_stop',
  'tram_stop',
  'subway_entrance',
  // TKT-053 traffic-control infrastructure & physical crossings
  'traffic_signals',
  'crossing_markings',
  'traffic_sign',
  'railway_signal',
  'railway_level_crossing',
  'traffic_calming',
]);

/**
 * Point barrier subtypes that create a physical opening through an intersecting
 * linear/perimeter barrier (wall, fence, hedge) when sharing an OSM node or sitting
 * directly on the barrier segment.
 */
export const BARRIER_OPENING_POINT_TYPES = new Set<string>([
  'gate',
  'swing_gate',
  'lift_gate',
  'cycle_barrier',
  'stile',
  'kissing_gate',
  'turnstile',
  'sally_port',
  'entrance',
]);

const POINT_BARRIER_SPECS: Record<
  string,
  { landmarkType: string; label: string; defaultHeight: number; defaultWidth: number }
> = {
  bollard: { landmarkType: 'bollard', label: 'Bollard', defaultHeight: 0.85, defaultWidth: 0.22 },
  gate: { landmarkType: 'gate', label: 'Gate', defaultHeight: 1.45, defaultWidth: 2.6 },
  swing_gate: { landmarkType: 'swing_gate', label: 'Swing Gate', defaultHeight: 1.1, defaultWidth: 3.4 },
  lift_gate: { landmarkType: 'lift_gate', label: 'Lift Gate', defaultHeight: 1.05, defaultWidth: 3.8 },
  cycle_barrier: { landmarkType: 'cycle_barrier', label: 'Cycle Barrier', defaultHeight: 1.05, defaultWidth: 2.0 },
  stile: { landmarkType: 'stile', label: 'Stile', defaultHeight: 1.15, defaultWidth: 1.2 },
  kissing_gate: { landmarkType: 'kissing_gate', label: 'Kissing Gate', defaultHeight: 1.2, defaultWidth: 1.4 },
  turnstile: { landmarkType: 'turnstile', label: 'Turnstile', defaultHeight: 1.1, defaultWidth: 1.1 },
  'full-height_turnstile': { landmarkType: 'turnstile', label: 'Full-Height Turnstile', defaultHeight: 2.1, defaultWidth: 1.3 },
  block: { landmarkType: 'block', label: 'Barrier Block', defaultHeight: 0.75, defaultWidth: 0.85 },
  jersey_barrier: { landmarkType: 'jersey_barrier_point', label: 'Jersey Barrier', defaultHeight: 0.9, defaultWidth: 1.6 },
  chain: { landmarkType: 'barrier_chain_point', label: 'Barrier Chain', defaultHeight: 0.85, defaultWidth: 2.2 },
  cattle_grid: { landmarkType: 'cattle_grid', label: 'Cattle Grid', defaultHeight: 0.05, defaultWidth: 2.6 },
  kerb: { landmarkType: 'kerb_point', label: 'Kerb Transition', defaultHeight: 0.08, defaultWidth: 1.5 },
  height_restrictor: { landmarkType: 'height_restrictor', label: 'Height Restrictor', defaultHeight: 2.5, defaultWidth: 3.4 },
  sally_port: { landmarkType: 'gate', label: 'Sally Port', defaultHeight: 1.8, defaultWidth: 2.4 },
  wicket_gate: { landmarkType: 'gate', label: 'Wicket Gate', defaultHeight: 1.3, defaultWidth: 1.2 },
  bump_gate: { landmarkType: 'swing_gate', label: 'Bump Gate', defaultHeight: 1.1, defaultWidth: 3.0 },
  hampshire_gate: { landmarkType: 'gate', label: 'Hampshire Gate', defaultHeight: 1.1, defaultWidth: 2.4 },
  horse_stile: { landmarkType: 'stile', label: 'Horse Stile', defaultHeight: 1.2, defaultWidth: 1.6 },
  entrance: { landmarkType: 'entrance', label: 'Barrier Entrance', defaultHeight: 1.6, defaultWidth: 1.6 },
  spikes: { landmarkType: 'cattle_grid', label: 'Traffic Spikes', defaultHeight: 0.08, defaultWidth: 2.6 },
  bus_trap: { landmarkType: 'cattle_grid', label: 'Bus Trap', defaultHeight: 0.06, defaultWidth: 2.8 },
  sump_buster: { landmarkType: 'block', label: 'Sump Buster', defaultHeight: 0.25, defaultWidth: 0.8 },
  debris: { landmarkType: 'block', label: 'Barrier Debris', defaultHeight: 0.7, defaultWidth: 1.1 },
  log: { landmarkType: 'block', label: 'Barrier Log', defaultHeight: 0.45, defaultWidth: 1.8 },
  toll_booth: { landmarkType: 'shelter', label: 'Toll Booth', defaultHeight: 2.6, defaultWidth: 2.4 },
  border_control: { landmarkType: 'lift_gate', label: 'Border Control', defaultHeight: 1.2, defaultWidth: 4.0 },
  yes: { landmarkType: 'bollard', label: 'Point Barrier', defaultHeight: 0.85, defaultWidth: 0.4 },
};

const PHYSICAL_INFORMATION_SUBTYPES = new Set<string>([
  'board',
  'guidepost',
  'map',
  'sign',
  'terminal',
  'route_marker',
  'tactile_map',
  'tactile_model',
  'audioguide',
  'stele',
  'kiosk',
  'yes',
]);

const EXPLICIT_CROSSING_MARKINGS = new Set<string>([
  'zebra',
  'lines',
  'dashes',
  'dots',
  'ladder',
  'surface',
  'pictograms',
  'rails',
  'both',
  'yes',
]);

const TRAFFIC_CALMING_PHYSICAL_VALUES = new Set<string>([
  'bump',
  'hump',
  'table',
  'cushion',
  'rumble_strip',
  'choker',
  'island',
  'chicane',
  'dip',
  'dynamic_bump',
  'yes',
]);

/**
 * Classifies a GeoJSON Point feature across the TKT-053 physical-object domains:
 *  - Point barriers & access control
 *  - Building entrances & doors
 *  - Public transport stops / stations / stop positions
 *  - Traffic-control infrastructure & physical crossings
 *  - Railway signals & level crossings
 *  - Street furniture & small physical structures
 *
 * Returns `null` when the point feature is outside these domains (so the caller can
 * continue with existing trees, structural towers/masts, or POIs).
 */
export function classifyPhysicalPointObject(
  props: Record<string, any>
): PointPhysicalObjectClassification | null {
  // 1. Point barriers & access-control objects
  if (props.barrier) {
    const val = String(props.barrier).trim().toLowerCase();
    if (isNonPhysicalObjectValue(val)) {
      return {
        landmarkType: 'excluded_barrier',
        domain: 'access_control',
        representationMode: 'excluded_non_physical',
        reason: `non_physical_barrier_${val}`,
        cartoLabel: `Excluded Barrier (${val})`,
        primaryTag: `barrier=${val}`,
        defaultHeight: 0,
        isPhysicalPointObject: false,
      };
    }
    const spec = POINT_BARRIER_SPECS[val];
    if (spec) {
      let defaultHeight = spec.defaultHeight;
      if (val === 'kerb') {
        const kerbType = String(props.kerb ?? '').trim().toLowerCase();
        defaultHeight =
          kerbType === 'flush'
            ? 0.03
            : kerbType === 'lowered'
              ? 0.06
              : kerbType === 'rolled'
                ? 0.10
                : kerbType === 'raised'
                  ? 0.16
                  : 0.08;
      }
      return {
        landmarkType: spec.landmarkType,
        domain: 'access_control',
        representationMode: 'physical_mesh',
        cartoLabel: spec.label,
        primaryTag: `barrier=${val}`,
        defaultHeight,
        defaultWidth: spec.defaultWidth,
        minHeight: 0.02,
        maxHeight: 6.0,
        minWidth: 0.1,
        maxWidth: 12.0,
        isPhysicalPointObject: true,
      };
    }
  }

  // 2. Building entrances & exterior doors (also handles nodes with both entrance=* and door=*)
  if (props.entrance || props.door) {
    const entranceVal = props.entrance ? String(props.entrance).trim().toLowerCase() : '';
    const doorVal = props.door ? String(props.door).trim().toLowerCase() : '';
    if (
      (entranceVal && isNonPhysicalObjectValue(entranceVal) && !doorVal) ||
      (doorVal && isNonPhysicalObjectValue(doorVal) && !entranceVal) ||
      (entranceVal && isNonPhysicalObjectValue(entranceVal) && doorVal && isNonPhysicalObjectValue(doorVal))
    ) {
      return {
        landmarkType: 'excluded_entrance',
        domain: 'building_entrance',
        representationMode: 'excluded_non_physical',
        reason: 'non_physical_entrance_or_door',
        cartoLabel: 'Excluded Entrance',
        primaryTag: entranceVal ? `entrance=${entranceVal}` : `door=${doorVal}`,
        defaultHeight: 0,
        isPhysicalPointObject: false,
      };
    }
    const isExplicitDoor = Boolean(doorVal && !isNonPhysicalObjectValue(doorVal));
    const landmarkType = isExplicitDoor ? 'door' : 'entrance';
    const defaultWidth =
      entranceVal === 'garage' || entranceVal === 'service'
        ? 2.6
        : doorVal === 'revolving' || doorVal === 'sliding'
          ? 1.8
          : 1.15;
    const defaultHeight =
      entranceVal === 'garage' ? 2.4 : 2.15;
    return {
      landmarkType,
      domain: 'building_entrance',
      representationMode: 'physical_mesh',
      cartoLabel: isExplicitDoor ? `Exterior Door (${doorVal})` : `Building Entrance (${entranceVal || 'yes'})`,
      primaryTag: entranceVal ? `entrance=${entranceVal}` : `door=${doorVal}`,
      defaultHeight,
      defaultWidth,
      minHeight: 1.2,
      maxHeight: 6.0,
      minWidth: 0.6,
      maxWidth: 8.0,
      isPhysicalPointObject: true,
      isExplicitDoor,
    };
  }

  // 3. Public transport point infrastructure
  const highwayVal = props.highway ? String(props.highway).trim().toLowerCase() : '';
  const ptVal = props.public_transport ? String(props.public_transport).trim().toLowerCase() : '';
  const railwayVal = props.railway ? String(props.railway).trim().toLowerCase() : '';

  if (ptVal === 'stop_position' && highwayVal !== 'bus_stop' && railwayVal !== 'tram_stop') {
    // Abstract vehicle stopping coordinate on the road/track — never a physical obstacle.
    return {
      landmarkType: 'stop_position',
      domain: 'public_transport',
      representationMode: 'metadata_only',
      reason: 'abstract_stop_position',
      cartoLabel: 'Transit Stop Position (Metadata)',
      primaryTag: 'public_transport=stop_position',
      defaultHeight: 0,
      isPhysicalPointObject: false,
    };
  }

  if (
    highwayVal === 'bus_stop' ||
    ptVal === 'platform' ||
    railwayVal === 'tram_stop' ||
    railwayVal === 'subway_entrance'
  ) {
    if (isNonPhysicalObjectValue(highwayVal) || isNonPhysicalObjectValue(ptVal)) {
      return {
        landmarkType: 'excluded_transit',
        domain: 'public_transport',
        representationMode: 'excluded_non_physical',
        reason: 'non_physical_transit',
        cartoLabel: 'Excluded Transit Stop',
        primaryTag: highwayVal ? `highway=${highwayVal}` : `public_transport=${ptVal}`,
        defaultHeight: 0,
        isPhysicalPointObject: false,
      };
    }

    const shelterTag = String(props.shelter ?? '').trim().toLowerCase();
    const benchTag = String(props.bench ?? '').trim().toLowerCase();
    const binTag = String(props.bin ?? '').trim().toLowerCase();
    const requestsShelter = shelterTag === 'yes' || shelterTag === 'separate';
    const requestsBench = benchTag === 'yes';
    const requestsBin = binTag === 'yes';

    if (railwayVal === 'subway_entrance') {
      return {
        landmarkType: 'subway_entrance',
        domain: 'public_transport',
        representationMode: 'physical_mesh',
        cartoLabel: 'Subway Entrance',
        primaryTag: 'railway=subway_entrance',
        defaultHeight: 2.6,
        defaultWidth: 2.4,
        isPhysicalPointObject: true,
      };
    }

    if (railwayVal === 'tram_stop') {
      return {
        landmarkType: 'tram_stop',
        domain: 'public_transport',
        representationMode: 'physical_mesh',
        cartoLabel: 'Tram Stop',
        primaryTag: 'railway=tram_stop',
        defaultHeight: 2.8,
        defaultWidth: 0.7,
        isPhysicalPointObject: true,
        requestsShelter,
        requestsBench,
        requestsBin,
      };
    }

    return {
      landmarkType: 'bus_stop',
      domain: 'public_transport',
      representationMode: 'physical_mesh',
      cartoLabel: highwayVal === 'bus_stop' ? 'Bus Stop' : 'Transit Platform Stop',
      primaryTag: highwayVal === 'bus_stop' ? 'highway=bus_stop' : 'public_transport=platform',
      defaultHeight: 2.9,
      defaultWidth: 0.65,
      isPhysicalPointObject: true,
      requestsShelter,
      requestsBench,
      requestsBin,
    };
  }

  if (
    ptVal === 'station' ||
    ptVal === 'stop_area' ||
    railwayVal === 'station' ||
    railwayVal === 'halt' ||
    props.amenity === 'bus_station'
  ) {
    // Point station labels represent logical stations whose physical buildings/platforms
    // are already mapped as polygons/ways; keep as metadata rather than inventing a pole on rails.
    return {
      landmarkType: 'transit_station',
      domain: 'public_transport',
      representationMode: 'metadata_only',
      reason: 'abstract_station_node',
      cartoLabel: railwayVal === 'halt' ? 'Railway Halt (Metadata)' : 'Transit Station (Metadata)',
      primaryTag: railwayVal
        ? `railway=${railwayVal}`
        : ptVal
          ? `public_transport=${ptVal}`
          : 'amenity=bus_station',
      defaultHeight: 0,
      isPhysicalPointObject: false,
    };
  }

  // 4. Traffic-control infrastructure & physical crossings
  if (highwayVal === 'traffic_signals') {
    return {
      landmarkType: 'traffic_signals',
      domain: 'traffic_control',
      representationMode: 'physical_mesh',
      cartoLabel: 'Traffic Signals',
      primaryTag: 'highway=traffic_signals',
      defaultHeight: 4.2,
      defaultWidth: 0.4,
      isPhysicalPointObject: true,
    };
  }

  if (highwayVal === 'crossing') {
    const crossingVal = String(props.crossing ?? '').trim().toLowerCase();
    const markingsVal = String(props['crossing:markings'] ?? '').trim().toLowerCase();
    const signalsVal = String(props['crossing:signals'] ?? '').trim().toLowerCase();

    const hasCrossingSignals =
      signalsVal === 'yes' ||
      signalsVal === 'separate' ||
      crossingVal === 'traffic_signals' ||
      crossingVal === 'controlled';

    let hasCrossingMarkings = false;
    let crossingMarkingStyle: 'zebra' | 'dashes' | 'dots' | 'lines' | 'surface' = 'zebra';

    if (markingsVal && markingsVal !== 'no' && EXPLICIT_CROSSING_MARKINGS.has(markingsVal)) {
      hasCrossingMarkings = true;
      crossingMarkingStyle =
        markingsVal === 'dashes'
          ? 'dashes'
          : markingsVal === 'dots'
            ? 'dots'
            : markingsVal === 'lines'
              ? 'lines'
              : markingsVal === 'surface'
                ? 'surface'
                : 'zebra';
    } else if (
      markingsVal !== 'no' &&
      (crossingVal === 'zebra' ||
        crossingVal === 'marked' ||
        crossingVal === 'uncontrolled' ||
        crossingVal === 'traffic_signals' ||
        crossingVal === 'controlled')
    ) {
      hasCrossingMarkings = true;
      crossingMarkingStyle =
        crossingVal === 'zebra' || crossingVal === 'uncontrolled' ? 'zebra' : 'dashes';
    }

    if (!hasCrossingMarkings && !hasCrossingSignals) {
      // Unmarked or underspecified crossing: keep semantic identity, NEVER invent zebra markings.
      return {
        landmarkType: 'unmarked_crossing',
        domain: 'traffic_control',
        representationMode: 'metadata_only',
        reason: crossingVal === 'unmarked' || markingsVal === 'no'
          ? 'unmarked_crossing'
          : 'unspecified_crossing_markings',
        cartoLabel: 'Unmarked Crossing (Metadata)',
        primaryTag: 'highway=crossing',
        defaultHeight: 0,
        isPhysicalPointObject: false,
      };
    }

    return {
      landmarkType: 'crossing_markings',
      domain: 'traffic_control',
      representationMode: 'physical_mesh',
      cartoLabel: hasCrossingSignals ? 'Signalized Crossing' : 'Marked Crossing',
      primaryTag: 'highway=crossing',
      defaultHeight: hasCrossingSignals ? 3.8 : 0.04,
      defaultWidth: 3.2,
      isPhysicalPointObject: true,
      hasCrossingMarkings,
      crossingMarkingStyle,
      hasCrossingSignals,
    };
  }

  if (highwayVal === 'give_way' || highwayVal === 'stop') {
    // Distinguish physical sign evidence from abstract priority rules.
    const hasPhysicalSign =
      Boolean(props.traffic_sign && !isNonPhysicalObjectValue(props.traffic_sign));
    if (!hasPhysicalSign) {
      return {
        landmarkType: highwayVal,
        domain: 'traffic_control',
        representationMode: 'metadata_only',
        reason: `semantic_priority_rule_${highwayVal}`,
        cartoLabel: highwayVal === 'stop' ? 'Stop Rule (Metadata)' : 'Give Way Rule (Metadata)',
        primaryTag: `highway=${highwayVal}`,
        defaultHeight: 0,
        isPhysicalPointObject: false,
      };
    }
    return {
      landmarkType: 'traffic_sign',
      domain: 'traffic_control',
      representationMode: 'physical_mesh',
      cartoLabel: highwayVal === 'stop' ? 'Stop Sign' : 'Give Way Sign',
      primaryTag: `highway=${highwayVal}`,
      defaultHeight: 2.3,
      defaultWidth: 0.65,
      isPhysicalPointObject: true,
    };
  }

  if (highwayVal === 'speed_camera' || (props.traffic_sign && !isNonPhysicalObjectValue(props.traffic_sign))) {
    return {
      landmarkType: 'traffic_sign',
      domain: 'traffic_control',
      representationMode: 'physical_mesh',
      cartoLabel: highwayVal === 'speed_camera' ? 'Speed Camera' : 'Traffic Sign',
      primaryTag: highwayVal === 'speed_camera' ? 'highway=speed_camera' : `traffic_sign=${props.traffic_sign}`,
      defaultHeight: highwayVal === 'speed_camera' ? 3.0 : 2.3,
      defaultWidth: 0.6,
      isPhysicalPointObject: true,
    };
  }

  if (props.traffic_calming) {
    const tcVal = String(props.traffic_calming).trim().toLowerCase();
    if (isNonPhysicalObjectValue(tcVal)) {
      return {
        landmarkType: 'excluded_traffic_calming',
        domain: 'traffic_control',
        representationMode: 'excluded_non_physical',
        reason: `non_physical_traffic_calming_${tcVal}`,
        cartoLabel: 'Excluded Traffic Calming',
        primaryTag: `traffic_calming=${tcVal}`,
        defaultHeight: 0,
        isPhysicalPointObject: false,
      };
    }
    if (TRAFFIC_CALMING_PHYSICAL_VALUES.has(tcVal)) {
      return {
        landmarkType: 'traffic_calming',
        domain: 'traffic_control',
        representationMode: 'physical_mesh',
        cartoLabel: `Traffic Calming (${tcVal})`,
        primaryTag: `traffic_calming=${tcVal}`,
        defaultHeight: tcVal === 'table' ? 0.11 : 0.09,
        defaultWidth: tcVal === 'table' ? 4.2 : tcVal === 'cushion' ? 1.9 : 3.6,
        isPhysicalPointObject: true,
      };
    }
  }

  // Note: road topology nodes (turning_circle, turning_loop, mini_roundabout, passing_place,
  // motorway_junction, trailhead) are intentionally NOT classified as point landmarks so they
  // fall through to FeatureCatalogue's explicit unsupported point-infrastructure classification.

  // 5. Railway point infrastructure
  if (railwayVal === 'signal') {
    const sigHeight = String(props['railway:signal:main:height'] ?? props['railway:signal:shunting:height'] ?? '').trim().toLowerCase();
    const isDwarfSignal = sigHeight === 'dwarf';
    const rawPos = String(props['railway:signal:position'] ?? '').trim().toLowerCase();
    const signalSide: 'left' | 'right' | 'overhead' =
      rawPos === 'left' ? 'left' : rawPos === 'overhead' ? 'overhead' : 'right';
    return {
      landmarkType: 'railway_signal',
      domain: 'traffic_control',
      representationMode: 'physical_mesh',
      cartoLabel: isDwarfSignal ? 'Railway Dwarf Signal' : 'Railway Signal',
      primaryTag: 'railway=signal',
      defaultHeight: isDwarfSignal ? 0.95 : 4.2,
      defaultWidth: 0.45,
      isPhysicalPointObject: true,
      isDwarfSignal,
      signalSide,
    };
  }

  if (railwayVal === 'level_crossing' || railwayVal === 'crossing') {
    const barrierTag = String(props['crossing:barrier'] ?? '').trim().toLowerCase();
    const hasLevelCrossingBarrier = Boolean(barrierTag && !isNonPhysicalObjectValue(barrierTag));
    return {
      landmarkType: 'railway_level_crossing',
      domain: 'traffic_control',
      representationMode: 'physical_mesh',
      cartoLabel: railwayVal === 'level_crossing' ? 'Railway Level Crossing' : 'Railway Pedestrian Crossing',
      primaryTag: `railway=${railwayVal}`,
      defaultHeight: 2.6,
      defaultWidth: railwayVal === 'level_crossing' ? 4.4 : 2.2,
      isPhysicalPointObject: true,
      hasLevelCrossingBarrier,
    };
  }

  if (railwayVal === 'buffer_stop') {
    return {
      landmarkType: 'buffer_stop',
      domain: 'traffic_control',
      representationMode: 'physical_mesh',
      cartoLabel: 'Railway Buffer Stop',
      primaryTag: 'railway=buffer_stop',
      defaultHeight: 1.15,
      defaultWidth: 1.8,
      isPhysicalPointObject: true,
    };
  }

  // Note: railway topology nodes (switch, railway_crossing, milestone) intentionally fall through
  // to FeatureCatalogue's explicit unsupported point-infrastructure classification.

  // 6. Street furniture & small physical structures
  if (highwayVal === 'street_lamp') {
    return {
      landmarkType: 'street_lamp',
      domain: 'street_furniture',
      representationMode: 'physical_mesh',
      cartoLabel: 'Street Lamp',
      primaryTag: 'highway=street_lamp',
      defaultHeight: 5.5,
      defaultWidth: 0.35,
      isPhysicalPointObject: true,
    };
  }

  const amenityVal = props.amenity ? String(props.amenity).trim().toLowerCase() : '';
  if (amenityVal === 'bench') {
    return {
      landmarkType: 'bench',
      domain: 'street_furniture',
      representationMode: 'physical_mesh',
      cartoLabel: 'Park Bench',
      primaryTag: 'amenity=bench',
      defaultHeight: 0.9,
      defaultWidth: 1.9,
      isPhysicalPointObject: true,
    };
  }
  if (props.leisure === 'picnic_table') {
    return {
      landmarkType: 'picnic_table',
      domain: 'street_furniture',
      representationMode: 'physical_mesh',
      cartoLabel: 'Picnic Table',
      primaryTag: 'leisure=picnic_table',
      defaultHeight: 0.85,
      defaultWidth: 2.0,
      isPhysicalPointObject: true,
    };
  }
  if (amenityVal === 'waste_basket' || amenityVal === 'recycling' || amenityVal === 'waste_disposal') {
    return {
      landmarkType: 'waste_basket',
      domain: 'street_furniture',
      representationMode: 'physical_mesh',
      cartoLabel: amenityVal === 'recycling' ? 'Recycling Bin' : 'Waste Basket',
      primaryTag: `amenity=${amenityVal}`,
      defaultHeight: amenityVal === 'recycling' ? 1.4 : 1.1,
      defaultWidth: amenityVal === 'recycling' ? 1.0 : 0.65,
      isPhysicalPointObject: true,
    };
  }
  if (amenityVal === 'bicycle_parking' || amenityVal === 'bicycle_rental') {
    return {
      landmarkType: 'bicycle_parking',
      domain: 'street_furniture',
      representationMode: 'physical_mesh',
      cartoLabel: amenityVal === 'bicycle_rental' ? 'Bicycle Rental Dock' : 'Bicycle Rack',
      primaryTag: `amenity=${amenityVal}`,
      defaultHeight: 0.95,
      defaultWidth: 2.3,
      isPhysicalPointObject: true,
    };
  }
  if (amenityVal === 'fountain' || amenityVal === 'drinking_water') {
    return {
      landmarkType: 'fountain',
      domain: 'street_furniture',
      representationMode: 'physical_mesh',
      cartoLabel: amenityVal === 'drinking_water' ? 'Drinking Water Fountain' : 'Fountain',
      primaryTag: `amenity=${amenityVal}`,
      defaultHeight: amenityVal === 'drinking_water' ? 1.15 : 2.0,
      defaultWidth: amenityVal === 'drinking_water' ? 0.6 : 2.6,
      isPhysicalPointObject: true,
    };
  }
  if (amenityVal === 'shelter') {
    return {
      landmarkType: 'shelter',
      domain: 'street_furniture',
      representationMode: 'physical_mesh',
      cartoLabel: 'Weather Shelter',
      primaryTag: 'amenity=shelter',
      defaultHeight: 2.6,
      defaultWidth: 3.0,
      isPhysicalPointObject: true,
    };
  }
  if (
    amenityVal === 'post_box' ||
    amenityVal === 'vending_machine' ||
    amenityVal === 'parcel_locker' ||
    amenityVal === 'telephone' ||
    amenityVal === 'clock' ||
    amenityVal === 'charging_station'
  ) {
    return {
      landmarkType: 'post_box',
      domain: 'street_furniture',
      representationMode: 'physical_mesh',
      cartoLabel: `Street ${amenityVal.replace(/_/g, ' ')}`,
      primaryTag: `amenity=${amenityVal}`,
      defaultHeight: amenityVal === 'clock' ? 3.2 : 1.5,
      defaultWidth: 0.76,
      isPhysicalPointObject: true,
    };
  }

  if (props.tourism === 'information') {
    const infoSubtype = String(props.information ?? '').trim().toLowerCase();
    if (infoSubtype === 'office' || infoSubtype === 'visitor_centre') {
      return {
        landmarkType: 'information_office',
        domain: 'street_furniture',
        representationMode: 'metadata_only',
        reason: `indoor_information_${infoSubtype}`,
        cartoLabel: 'Tourist Information Office (Metadata)',
        primaryTag: `tourism=information;information=${infoSubtype}`,
        defaultHeight: 0,
        isPhysicalPointObject: false,
      };
    }
    if (!infoSubtype || PHYSICAL_INFORMATION_SUBTYPES.has(infoSubtype)) {
      return {
        landmarkType: 'information',
        domain: 'street_furniture',
        representationMode: 'physical_mesh',
        cartoLabel: infoSubtype ? `Information (${infoSubtype})` : 'Information Board',
        primaryTag: 'tourism=information',
        defaultHeight: infoSubtype === 'guidepost' ? 2.4 : 2.0,
        defaultWidth: infoSubtype === 'guidepost' ? 0.5 : 1.35,
        isPhysicalPointObject: true,
      };
    }
  }

  if (props.emergency === 'fire_hydrant') {
    const hydrantType = String(props['fire_hydrant:type'] ?? '').trim().toLowerCase();
    if (hydrantType === 'underground') {
      return {
        landmarkType: 'underground_hydrant',
        domain: 'street_furniture',
        representationMode: 'metadata_only',
        reason: 'underground_fire_hydrant',
        cartoLabel: 'Underground Fire Hydrant (Metadata)',
        primaryTag: 'emergency=fire_hydrant',
        defaultHeight: 0,
        isPhysicalPointObject: false,
      };
    }
    return {
      landmarkType: 'fire_hydrant',
      domain: 'street_furniture',
      representationMode: 'physical_mesh',
      cartoLabel: 'Fire Hydrant',
      primaryTag: 'emergency=fire_hydrant',
      defaultHeight: 0.85,
      defaultWidth: 0.36,
      isPhysicalPointObject: true,
    };
  }

  if (props.man_made === 'flagpole') {
    return {
      landmarkType: 'flagpole',
      domain: 'street_furniture',
      representationMode: 'physical_mesh',
      cartoLabel: 'Flagpole',
      primaryTag: 'man_made=flagpole',
      defaultHeight: 7.5,
      defaultWidth: 0.25,
      minHeight: 2.5,
      maxHeight: 25.0,
      isPhysicalPointObject: true,
    };
  }

  if (props.man_made === 'surveillance') {
    const survType = String(props['surveillance:type'] ?? '').trim().toLowerCase();
    if (survType === 'guard') {
      return {
        landmarkType: 'surveillance_guard',
        domain: 'street_furniture',
        representationMode: 'metadata_only',
        reason: 'non_hardware_surveillance_guard',
        cartoLabel: 'Security Guard (Metadata)',
        primaryTag: 'man_made=surveillance',
        defaultHeight: 0,
        isPhysicalPointObject: false,
      };
    }
    return {
      landmarkType: 'surveillance',
      domain: 'street_furniture',
      representationMode: 'physical_mesh',
      cartoLabel: 'Surveillance Camera',
      primaryTag: 'man_made=surveillance',
      defaultHeight: 3.4,
      defaultWidth: 0.35,
      isPhysicalPointObject: true,
    };
  }

  return null;
}

/**
 * Returns true if a Polygon/MultiPolygon feature with a primary land/park/building
 * classification ALSO carries an independent physical `barrier=*` tag that must be
 * preserved as a secondary barrier feature (e.g., `leisure=dog_park + barrier=fence`,
 * `natural=shrubbery + barrier=hedge`, `amenity=parking + barrier=wall`).
 */
export function extractSecondaryBarrierSemantics(
  props: Record<string, any>,
  geomType: string,
  primaryCategory: string
): BarrierSemanticsSpec | null {
  if (primaryCategory === 'barrier') return null;
  if (!props.barrier) return null;
  if (geomType !== 'Polygon' && geomType !== 'MultiPolygon' && geomType !== 'LineString' && geomType !== 'MultiLineString') {
    return null;
  }
  return classifyBarrierSemantics(props, geomType);
}
