import type { FeatureLike } from 'ol/Feature.js';
import CircleStyle from 'ol/style/Circle.js';
import Fill from 'ol/style/Fill.js';
import RegularShape from 'ol/style/RegularShape.js';
import Stroke from 'ol/style/Stroke.js';
import Style from 'ol/style/Style.js';
import Text from 'ol/style/Text.js';

const SANS_FONT = '"Plus Jakarta Sans", system-ui, -apple-system, sans-serif';
const MONO_FONT = '"JetBrains Mono", ui-monospace, monospace';

const MAX_DYNAMIC_STYLE_CACHE_SIZE = 8_192;

function setBoundedCache<K, V>(cache: Map<K, V>, key: K, value: V): V {
  if (cache.size >= MAX_DYNAMIC_STYLE_CACHE_SIZE) {
    cache.clear();
  }
  cache.set(key, value);
  return value;
}

// Cached immutable static styles to avoid per-frame allocations during rendering
const EXTRACT_BOUNDARY_STYLE = new Style({
  stroke: new Stroke({
    color: 'rgba(245, 158, 11, 0.58)',
    width: 1.75,
    lineDash: [8, 6],
  }),
  fill: new Fill({
    color: 'rgba(15, 23, 42, 0.0)',
  }),
});

const LAND_STYLES: Record<string, Style> = {
  water_body: new Style({
    fill: new Fill({ color: '#11334d' }),
    stroke: new Stroke({ color: '#1d567f', width: 1 }),
  }),
  forest: new Style({
    fill: new Fill({ color: '#13271f' }),
    stroke: new Stroke({ color: '#1d3b2e', width: 0.75 }),
  }),
  heath_wetland: new Style({
    fill: new Fill({ color: '#1b2622' }),
    stroke: new Stroke({ color: '#2b3b34', width: 0.75 }),
  }),
  built_up: new Style({
    fill: new Fill({ color: '#192231' }),
    stroke: new Stroke({ color: '#263347', width: 0.75 }),
  }),
  industrial_zone: new Style({
    fill: new Fill({ color: '#242033' }),
    stroke: new Stroke({ color: '#3f3759', width: 1 }),
  }),
  commercial_zone: new Style({
    fill: new Fill({ color: '#222836' }),
    stroke: new Stroke({ color: '#374157', width: 0.85 }),
  }),
  military_zone: new Style({
    fill: new Fill({ color: '#2c2023' }),
    stroke: new Stroke({ color: '#6b3a3e', width: 1, lineDash: [4, 4] }),
  }),
};

const DEFAULT_LAND_STYLE = new Style({
  fill: new Fill({ color: '#1a2332' }),
  stroke: new Stroke({ color: '#2a364a', width: 0.75 }),
});

/**
 * Cohesive neutral architectural palette for complete physical building footprints.
 * Distinguishes physical building forms subtly without treating any building class
 * as more or less strategically important.
 *
 * Canvas2D performance optimization:
 * - Above `4.5 m/px`, buildings render fill-only (`BUILDING_FILL_ONLY_STYLES`), avoiding
 *   expensive per-polygon Canvas2D `stroke()` calls across dense neighborhoods while
 *   eliminating muddy stroke overlap on terraced rows.
 * - At `<= 4.5 m/px`, subtle outlines (`BUILDING_STROKED_STYLES`) clarify individual
 *   houses, sheds, garages, and courtyard holes.
 */
const BUILDING_PALETTE: Record<string, { fill: string; stroke: string; strokeWidth: number }> = {
  building_residential: { fill: '#334155', stroke: '#4d5f78', strokeWidth: 0.65 },
  building_general: { fill: '#313f52', stroke: '#4b5c74', strokeWidth: 0.65 },
  building_outbuilding: { fill: '#283445', stroke: '#3e4e63', strokeWidth: 0.55 },
  building_agricultural: { fill: '#353e3b', stroke: '#4e5c56', strokeWidth: 0.7 },
  building_industrial: { fill: '#3d3654', stroke: '#625787', strokeWidth: 0.85 },
  building_commercial: { fill: '#374152', stroke: '#5c6b82', strokeWidth: 0.75 },
  building_civic: { fill: '#2e4159', stroke: '#5579a6', strokeWidth: 0.85 },
  building_hospital: { fill: '#4a2b34', stroke: '#9e4c5e', strokeWidth: 0.95 },
  building_station: { fill: '#244154', stroke: '#4b8cb5', strokeWidth: 0.95 },
};

const BUILDING_FILL_ONLY_STYLES: Record<string, Style> = {};
const BUILDING_STROKED_STYLES: Record<string, Style> = {};

for (const [kind, colors] of Object.entries(BUILDING_PALETTE)) {
  BUILDING_FILL_ONLY_STYLES[kind] = new Style({
    fill: new Fill({ color: colors.fill }),
  });
  BUILDING_STROKED_STYLES[kind] = new Style({
    fill: new Fill({ color: colors.fill }),
    stroke: new Stroke({ color: colors.stroke, width: colors.strokeWidth }),
  });
}

const DEFAULT_BUILDING_FILL_ONLY = BUILDING_FILL_ONLY_STYLES.building_general;
const DEFAULT_BUILDING_STROKED = BUILDING_STROKED_STYLES.building_general;

// Memoized style caches (zero per-frame style object allocation across steady-state panning)
const transportStyleCache = new Map<string, Style | Style[]>();
const settlementStyleCache = new Map<string, Style>();
const intelStyleCache = new Map<string, Style>();
const zoneStyleCache = new Map<string, Style>();
const routeStyleCache = new Map<string, Style[]>();
const unitStyleCache = new Map<string, Style>();

export function clearRegionalStyleCaches(): void {
  transportStyleCache.clear();
  settlementStyleCache.clear();
  intelStyleCache.clear();
  zoneStyleCache.clear();
  routeStyleCache.clear();
  unitStyleCache.clear();
}

export function styleExtractBoundary(): Style {
  return EXTRACT_BOUNDARY_STYLE;
}

export function styleLandWaterFeature(feature: FeatureLike): Style {
  const kind = String(feature.get('kind') ?? '');
  return LAND_STYLES[kind] ?? DEFAULT_LAND_STYLE;
}

export function styleBuildingFootprintFeature(
  feature: FeatureLike,
  resolution: number
): Style {
  const kind = String(feature.get('kind') ?? 'building_general');
  if (resolution > 4.5) {
    return BUILDING_FILL_ONLY_STYLES[kind] ?? DEFAULT_BUILDING_FILL_ONLY;
  }
  return BUILDING_STROKED_STYLES[kind] ?? DEFAULT_BUILDING_STROKED;
}

interface BaseLinearTransportSpec {
  color: string;
  tunnelColor?: string;
  width: number;
  zIndex: number;
  lineDash?: number[];
  lineCap?: CanvasLineCap;
  casingColor?: string;
  casingWidth?: number;
}

function getLinearTransportBaseSpec(kind: string, scale: number): BaseLinearTransportSpec | null {
  switch (kind) {
    case 'motorway':
      return {
        color: '#d97706',
        tunnelColor: 'rgba(217, 119, 6, 0.55)',
        width: 2.4 * scale,
        casingColor: '#78350f',
        casingWidth: 4.2 * scale,
        zIndex: 40,
        lineCap: 'round',
      };
    case 'trunk':
      return {
        color: '#b45309',
        tunnelColor: 'rgba(180, 83, 9, 0.55)',
        width: 2.1 * scale,
        zIndex: 36,
        lineCap: 'round',
      };
    case 'primary':
      return {
        color: '#94a3b8',
        tunnelColor: 'rgba(148, 163, 184, 0.52)',
        width: 1.8 * scale,
        zIndex: 32,
        lineCap: 'round',
      };
    case 'secondary':
      return {
        color: '#64748b',
        tunnelColor: 'rgba(100, 116, 139, 0.52)',
        width: 1.35 * scale,
        zIndex: 28,
        lineCap: 'round',
      };
    case 'tertiary':
      return {
        color: '#526277',
        tunnelColor: 'rgba(82, 98, 119, 0.52)',
        width: 1.12 * scale,
        zIndex: 24,
        lineCap: 'round',
      };
    case 'busway':
      return {
        color: '#8f6b5c',
        tunnelColor: 'rgba(143, 107, 92, 0.52)',
        width: 1.05 * scale,
        zIndex: 23,
        lineCap: 'round',
      };
    case 'unclassified':
      return {
        color: '#465467',
        tunnelColor: 'rgba(70, 84, 103, 0.52)',
        width: 0.95 * scale,
        zIndex: 21,
        lineCap: 'round',
      };
    // Neighbourhood tier (`transport_local`, <= 14 m/px)
    case 'residential':
      return {
        color: '#5d6b7d',
        tunnelColor: 'rgba(93, 107, 125, 0.5)',
        width: 1.15 * scale,
        zIndex: 18,
        lineCap: 'round',
      };
    case 'living_street':
      return {
        color: '#55687a',
        tunnelColor: 'rgba(85, 104, 122, 0.5)',
        width: 1.0 * scale,
        zIndex: 17,
        lineCap: 'round',
      };
    case 'road':
      return {
        color: '#566373',
        tunnelColor: 'rgba(86, 99, 115, 0.5)',
        width: 1.0 * scale,
        zIndex: 17,
        lineCap: 'round',
      };
    case 'pedestrian':
      return {
        color: '#827b6f',
        tunnelColor: 'rgba(130, 123, 111, 0.5)',
        width: 1.0 * scale,
        zIndex: 16,
        lineCap: 'round',
      };
    case 'service':
      return {
        color: '#4a5666',
        tunnelColor: 'rgba(74, 86, 102, 0.48)',
        width: 0.88 * scale,
        zIndex: 15,
        lineCap: 'round',
      };
    case 'service_alley':
      return {
        color: '#455160',
        tunnelColor: 'rgba(69, 81, 96, 0.48)',
        width: 0.8 * scale,
        zIndex: 14,
        lineCap: 'round',
      };
    // Close neighbourhood tier (`transport_paths`, <= 6 m/px)
    case 'cycleway':
      return {
        color: '#3e8e8e',
        tunnelColor: 'rgba(62, 142, 142, 0.5)',
        width: 0.88 * scale,
        zIndex: 13,
        lineCap: 'round',
      };
    case 'track':
      return {
        color: '#7a6850',
        tunnelColor: 'rgba(122, 104, 80, 0.48)',
        width: 0.88 * scale,
        lineDash: [6, 3],
        zIndex: 12,
        lineCap: 'butt',
      };
    case 'footway':
      return {
        color: '#867e70',
        tunnelColor: 'rgba(134, 126, 112, 0.48)',
        width: 0.78 * scale,
        lineDash: [3, 3],
        zIndex: 11,
        lineCap: 'butt',
      };
    case 'path':
      return {
        color: '#7b7e68',
        tunnelColor: 'rgba(123, 126, 104, 0.48)',
        width: 0.74 * scale,
        lineDash: [4, 3],
        zIndex: 10,
        lineCap: 'butt',
      };
    case 'bridleway':
      return {
        color: '#7d5f52',
        tunnelColor: 'rgba(125, 95, 82, 0.48)',
        width: 0.8 * scale,
        lineDash: [5, 4],
        zIndex: 10,
        lineCap: 'butt',
      };
    case 'steps':
      return {
        color: '#a89d8a',
        tunnelColor: 'rgba(168, 157, 138, 0.5)',
        width: 1.05 * scale,
        lineDash: [1.5, 2.5],
        zIndex: 11,
        lineCap: 'butt',
      };
    case 'service_driveway':
      return {
        color: '#424d5c',
        tunnelColor: 'rgba(66, 77, 92, 0.45)',
        width: 0.72 * scale,
        zIndex: 9,
        lineCap: 'round',
      };
    case 'service_parking_aisle':
      return {
        color: '#3c4756',
        tunnelColor: 'rgba(60, 71, 86, 0.45)',
        width: 0.68 * scale,
        zIndex: 9,
        lineCap: 'round',
      };
    case 'rail_siding':
      return {
        color: '#64748b',
        tunnelColor: 'rgba(100, 116, 139, 0.48)',
        width: 0.9 * scale,
        lineDash: [3, 4],
        zIndex: 20,
      };
    case 'waterway_canal':
      return {
        color: '#2272a8',
        tunnelColor: 'rgba(34, 114, 168, 0.48)',
        width: 2.4 * scale,
        zIndex: 26,
        lineCap: 'round',
      };
    case 'waterway_river':
      return {
        color: '#2272a8',
        tunnelColor: 'rgba(34, 114, 168, 0.48)',
        width: 1.9 * scale,
        zIndex: 26,
        lineCap: 'round',
      };
    case 'waterway_stream':
      return {
        color: '#1b5882',
        tunnelColor: 'rgba(27, 88, 130, 0.45)',
        width: 1.0 * scale,
        zIndex: 16,
      };
    default:
      return null;
  }
}

export function styleTransportFeature(
  feature: FeatureLike,
  resolution: number
): Style | Style[] {
  const kind = String(feature.get('kind') ?? 'secondary');
  const zoomBucket =
    resolution > 45 ? 0 : resolution > 18 ? 1 : resolution > 7 ? 2 : resolution > 2.5 ? 3 : 4;
  const placement = String(feature.get('placement') ?? '');
  const rawLayer = feature.get('layer');
  const clampedLayer =
    typeof rawLayer === 'number' && Number.isFinite(rawLayer)
      ? Math.max(-5, Math.min(5, Math.round(rawLayer)))
      : 0;
  const ref = feature.get('ref') as string | null;
  const lengthMeters = Number(feature.get('lengthMeters') ?? 0);
  // Restrict expensive curved line-placement route shields to substantial highway segments
  const showShield =
    zoomBucket >= 1 &&
    Boolean(ref) &&
    lengthMeters >= 600 &&
    (kind === 'motorway' || kind === 'trunk' || (kind === 'primary' && zoomBucket >= 2));

  const cacheKey = `${kind}:${zoomBucket}:${placement}:${clampedLayer}:${showShield ? ref : ''}`;
  const cached = transportStyleCache.get(cacheKey);
  if (cached) return cached;

  const scale =
    zoomBucket === 0
      ? 0.85
      : zoomBucket === 1
        ? 1.0
        : zoomBucket === 2
          ? 1.25
          : zoomBucket === 3
            ? 1.55
            : 2.05;

  // Paved pedestrian & service plaza areas (Polygon / MultiPolygon — rendered as surface fill,
  // never as a thick perimeter road stroke)
  if (kind === 'pedestrian_area' || kind === 'service_area') {
    const isPed = kind === 'pedestrian_area';
    const isElevated = placement === 'elevated';
    const isTunnel = placement === 'underground_tunnel';
    const zBase = (isPed ? 5 : 4) + (isElevated ? 18 : isTunnel ? -10 : 0) + clampedLayer * 3;
    const style = new Style({
      fill: new Fill({
        color: isPed
          ? isTunnel
            ? 'rgba(124, 118, 107, 0.16)'
            : 'rgba(124, 118, 107, 0.28)'
          : isTunnel
            ? 'rgba(74, 86, 102, 0.15)'
            : 'rgba(74, 86, 102, 0.26)',
      }),
      stroke: new Stroke({
        color: isPed ? 'rgba(148, 140, 126, 0.55)' : 'rgba(94, 109, 128, 0.5)',
        width: isElevated ? 1.2 : 0.75,
        ...(isTunnel ? { lineDash: [4, 4] } : {}),
      }),
      zIndex: zBase,
    });
    return setBoundedCache(transportStyleCache, cacheKey, style);
  }

  let style: Style | Style[];
  const layerZDelta = clampedLayer * 4;

  if (kind === 'rail_main') {
    const isBridge = placement === 'elevated';
    const isTunnel = placement === 'underground_tunnel';
    const zBase = 34 + (isBridge ? 22 : isTunnel ? -18 : 0) + layerZDelta;
    const styles: Style[] = [];
    if (isBridge) {
      styles.push(
        new Style({
          stroke: new Stroke({ color: '#0b111c', width: 2.2 * scale + 2.6, lineCap: 'butt' }),
          zIndex: zBase - 1,
        })
      );
    }
    styles.push(
      new Style({
        stroke: new Stroke({
          color: isTunnel ? 'rgba(51, 65, 85, 0.5)' : '#334155',
          width: 2.2 * scale,
        }),
        zIndex: zBase,
      }),
      new Style({
        stroke: new Stroke({
          color: isTunnel ? 'rgba(203, 213, 225, 0.45)' : '#cbd5e1',
          width: 1.15 * scale,
          lineDash: isTunnel ? [4, 6] : [5, 5],
        }),
        zIndex: zBase + 1,
      })
    );
    style = styles;
    return setBoundedCache(transportStyleCache, cacheKey, style);
  }

  const base = getLinearTransportBaseSpec(kind, scale);
  if (!base) {
    style = new Style({
      stroke: new Stroke({ color: '#475569', width: 1.0 }),
      zIndex: 15 + layerZDelta,
    });
    return setBoundedCache(transportStyleCache, cacheKey, style);
  }

  const isBridge = placement === 'elevated';
  const isTunnel = placement === 'underground_tunnel';
  const isCovered = placement === 'covered_passage';
  const isCutting = placement === 'open_cutting';
  const zBase =
    base.zIndex +
    (isBridge ? 22 : isTunnel ? -18 : isCovered ? 2 : 0) +
    layerZDelta;

  const shieldText =
    showShield && kind === 'motorway'
      ? new Text({
          text: String(ref),
          font: `600 10px ${MONO_FONT}`,
          fill: new Fill({ color: '#fef3c7' }),
          backgroundFill: new Fill({ color: '#92400e' }),
          backgroundStroke: new Stroke({ color: '#f59e0b', width: 1 }),
          padding: [1, 4, 1, 4],
          placement: 'line',
          maxAngle: 0.4,
        })
      : undefined;

  if (isBridge) {
    // Elevated bridge: dark abutment casing beneath the deck + raised zIndex
    const bridgeCasingWidth = Math.max(base.casingWidth ?? 0, base.width + 2.4);
    const styles: Style[] = [
      new Style({
        stroke: new Stroke({
          color: '#0b111c',
          width: bridgeCasingWidth + (base.casingColor ? 1.2 : 0),
          lineCap: 'butt',
        }),
        zIndex: zBase - 1,
      }),
    ];
    if (base.casingColor && base.casingWidth) {
      styles.push(
        new Style({
          stroke: new Stroke({
            color: base.casingColor,
            width: base.casingWidth,
            lineCap: base.lineCap ?? 'round',
          }),
          zIndex: zBase,
        })
      );
    }
    styles.push(
      new Style({
        stroke: new Stroke({
          color: base.color,
          width: base.width,
          ...(base.lineDash ? { lineDash: base.lineDash } : {}),
          lineCap: base.lineCap ?? 'round',
        }),
        zIndex: zBase + 1,
        ...(shieldText ? { text: shieldText } : {}),
      })
    );
    style = styles;
  } else if (isTunnel) {
    // Underground tunnel: muted translucent dashed line + lowered zIndex beneath surface roads
    style = new Style({
      stroke: new Stroke({
        color: base.tunnelColor ?? 'rgba(100, 116, 139, 0.48)',
        width: Math.max(0.8, base.width * 0.92),
        lineDash: base.lineDash ? [3, 4] : [5, 4],
        lineCap: 'butt',
      }),
      zIndex: zBase,
      ...(shieldText ? { text: shieldText } : {}),
    });
  } else if (isCovered) {
    // Covered passage / arcade: subtle dashed dark structural casing
    style = [
      new Style({
        stroke: new Stroke({
          color: '#1b2434',
          width: base.width + 1.8,
          lineDash: [4, 3],
          lineCap: 'butt',
        }),
        zIndex: zBase - 1,
      }),
      new Style({
        stroke: new Stroke({
          color: base.color,
          width: base.width,
          ...(base.lineDash ? { lineDash: base.lineDash } : {}),
          lineCap: base.lineCap ?? 'round',
        }),
        zIndex: zBase,
        ...(shieldText ? { text: shieldText } : {}),
      }),
    ];
  } else if (isCutting) {
    style = [
      new Style({
        stroke: new Stroke({
          color: '#1e293b',
          width: base.width + 1.4,
          lineCap: base.lineCap ?? 'round',
        }),
        zIndex: zBase - 1,
      }),
      new Style({
        stroke: new Stroke({
          color: base.color,
          width: base.width,
          ...(base.lineDash ? { lineDash: base.lineDash } : {}),
          lineCap: base.lineCap ?? 'round',
        }),
        zIndex: zBase,
        ...(shieldText ? { text: shieldText } : {}),
      }),
    ];
  } else if (base.casingColor && base.casingWidth) {
    style = [
      new Style({
        stroke: new Stroke({
          color: base.casingColor,
          width: base.casingWidth,
          lineCap: base.lineCap ?? 'round',
        }),
        zIndex: zBase,
      }),
      new Style({
        stroke: new Stroke({
          color: base.color,
          width: base.width,
          ...(base.lineDash ? { lineDash: base.lineDash } : {}),
          lineCap: base.lineCap ?? 'round',
        }),
        zIndex: zBase + 1,
        ...(shieldText ? { text: shieldText } : {}),
      }),
    ];
  } else {
    style = new Style({
      stroke: new Stroke({
        color: base.color,
        width: base.width,
        ...(base.lineDash ? { lineDash: base.lineDash } : {}),
        lineCap: base.lineCap ?? 'round',
      }),
      zIndex: zBase,
      ...(shieldText ? { text: shieldText } : {}),
    });
  }

  return setBoundedCache(transportStyleCache, cacheKey, style);
}

// Shared immutable point marker symbols reused across all memoized settlement styles
const CITY_MARKER = new CircleStyle({
  radius: 4.5,
  fill: new Fill({ color: '#f8fafc' }),
  stroke: new Stroke({ color: '#0f172a', width: 1.5 }),
});
const TOWN_MARKER = new CircleStyle({
  radius: 3.5,
  fill: new Fill({ color: '#e2e8f0' }),
  stroke: new Stroke({ color: '#0f172a', width: 1.25 }),
});
const VILLAGE_MARKER = new CircleStyle({
  radius: 2.5,
  fill: new Fill({ color: '#cbd5e1' }),
  stroke: new Stroke({ color: '#0f172a', width: 1 }),
});
const RAIL_STATION_MARKER = new RegularShape({
  points: 4,
  radius: 4.5,
  angle: Math.PI / 4,
  fill: new Fill({ color: '#38bdf8' }),
  stroke: new Stroke({ color: '#0b1220', width: 1.25 }),
});
const RAIL_HALT_MARKER = new RegularShape({
  points: 4,
  radius: 3.2,
  angle: Math.PI / 4,
  fill: new Fill({ color: '#38bdf8' }),
  stroke: new Stroke({ color: '#0b1220', width: 1.25 }),
});
const POI_MARKER = new RegularShape({
  points: 4,
  radius: 3.2,
  fill: new Fill({ color: '#a78bfa' }),
  stroke: new Stroke({ color: '#0b1220', width: 1 }),
});
const MINOR_PLACE_MARKER = new RegularShape({
  points: 4,
  radius: 3.2,
  fill: new Fill({ color: '#94a3b8' }),
  stroke: new Stroke({ color: '#0b1220', width: 1 }),
});

const TEXT_HALO_CITY = new Stroke({ color: '#0b1220', width: 3.2 });
const TEXT_HALO_TOWN = new Stroke({ color: '#0b1220', width: 2.8 });
const TEXT_HALO_STD = new Stroke({ color: '#0b1220', width: 2.5 });
const TEXT_FILL_WHITE = new Fill({ color: '#f8fafc' });
const TEXT_FILL_SLATE_200 = new Fill({ color: '#e2e8f0' });
const TEXT_FILL_SLATE_300 = new Fill({ color: '#cbd5e1' });
const TEXT_FILL_SLATE_400 = new Fill({ color: '#94a3b8' });
const TEXT_FILL_SKY_300 = new Fill({ color: '#7dd3fc' });

export function styleSettlementFeature(
  feature: FeatureLike,
  resolution: number
): Style | undefined {
  const kind = String(feature.get('kind') ?? '');
  const name = String(feature.get('name') ?? '');
  if (!name) return undefined;

  if (kind === 'place_village' && resolution > 95) return undefined;
  if (kind === 'rail_station' && resolution > 55) return undefined;
  if (kind === 'rail_halt' && resolution > 22) return undefined;
  if (
    kind !== 'place_city' &&
    kind !== 'place_town' &&
    kind !== 'place_village' &&
    kind !== 'rail_station' &&
    kind !== 'rail_halt' &&
    resolution > 24
  ) {
    return undefined;
  }

  const cacheKey = `${kind}:${name}`;
  const cached = settlementStyleCache.get(cacheKey);
  if (cached) return cached;

  let style: Style;
  if (kind === 'place_city') {
    style = new Style({
      image: CITY_MARKER,
      text: new Text({
        text: name.toUpperCase(),
        font: `700 12px ${SANS_FONT}`,
        offsetY: -12,
        fill: TEXT_FILL_WHITE,
        stroke: TEXT_HALO_CITY,
      }),
      zIndex: 80,
    });
  } else if (kind === 'place_town') {
    style = new Style({
      image: TOWN_MARKER,
      text: new Text({
        text: name,
        font: `600 11px ${SANS_FONT}`,
        offsetY: -10,
        fill: TEXT_FILL_SLATE_200,
        stroke: TEXT_HALO_TOWN,
      }),
      zIndex: 70,
    });
  } else if (kind === 'place_village') {
    style = new Style({
      image: VILLAGE_MARKER,
      text: new Text({
        text: name,
        font: `500 10px ${SANS_FONT}`,
        offsetY: -9,
        fill: TEXT_FILL_SLATE_300,
        stroke: TEXT_HALO_STD,
      }),
      zIndex: 60,
    });
  } else if (kind === 'rail_station' || kind === 'rail_halt') {
    style = new Style({
      image: kind === 'rail_station' ? RAIL_STATION_MARKER : RAIL_HALT_MARKER,
      text: new Text({
        text: name,
        font: `500 10px ${MONO_FONT}`,
        offsetY: 11,
        fill: TEXT_FILL_SKY_300,
        stroke: TEXT_HALO_STD,
      }),
      zIndex: 65,
    });
  } else {
    style = new Style({
      image: kind.startsWith('poi_') ? POI_MARKER : MINOR_PLACE_MARKER,
      text: new Text({
        text: name,
        font: `500 9.5px ${SANS_FONT}`,
        offsetY: -8,
        fill: TEXT_FILL_SLATE_400,
        stroke: TEXT_HALO_STD,
      }),
      zIndex: 55,
    });
  }

  return setBoundedCache(settlementStyleCache, cacheKey, style);
}

// ============================================================================
// Dynamic Operational Overlays & Decoupled Intelligence Styles (Synthetic Demo)
// ============================================================================

export function styleIntelSectorFeature(feature: FeatureLike): Style {
  const status = String(feature.get('intelStatus') ?? 'unscouted');
  const label = String(feature.get('sectorName') ?? '');
  const cacheKey = `${status}:${label}`;
  const cached = intelStyleCache.get(cacheKey);
  if (cached) return cached;

  let fillColor = 'rgba(100, 116, 139, 0.14)';
  let strokeColor = 'rgba(148, 163, 184, 0.45)';
  let lineDash: number[] | undefined = [6, 5];
  let textColor = '#94a3b8';

  if (status === 'observed_recent') {
    fillColor = 'rgba(16, 185, 129, 0.08)';
    strokeColor = 'rgba(16, 185, 129, 0.45)';
    lineDash = [3, 4];
    textColor = '#6ee7b7';
  } else if (status === 'hazard_reported') {
    fillColor = 'rgba(239, 68, 68, 0.14)';
    strokeColor = 'rgba(239, 68, 68, 0.72)';
    lineDash = [8, 4];
    textColor = '#fca5a5';
  } else if (status === 'stale_recon') {
    fillColor = 'rgba(245, 158, 11, 0.09)';
    strokeColor = 'rgba(245, 158, 11, 0.5)';
    lineDash = [5, 5];
    textColor = '#fcd34d';
  }

  const style = new Style({
    fill: new Fill({ color: fillColor }),
    stroke: new Stroke({ color: strokeColor, width: 1.4, lineDash }),
    text: new Text({
      text: label,
      font: `500 9.5px ${MONO_FONT}`,
      fill: new Fill({ color: textColor }),
      stroke: TEXT_HALO_STD,
      overflow: true,
    }),
    zIndex: 10,
  });
  return setBoundedCache(intelStyleCache, cacheKey, style);
}

const ZONE_PALETTE: Record<string, { fill: string; stroke: string; text: string }> = {
  security: {
    fill: 'rgba(245, 158, 11, 0.12)',
    stroke: '#f59e0b',
    text: '#fde68a',
  },
  exploration: {
    fill: 'rgba(6, 182, 212, 0.12)',
    stroke: '#06b6d4',
    text: '#a5f3fc',
  },
  logistics: {
    fill: 'rgba(16, 185, 129, 0.12)',
    stroke: '#10b981',
    text: '#a7f3d0',
  },
};

export function styleOperationalZoneFeature(feature: FeatureLike): Style {
  const kind = String(feature.get('zoneKind') ?? 'security');
  const name = String(feature.get('name') ?? '');
  const isSelected = Boolean(feature.get('isSelected'));
  const cacheKey = `${kind}:${isSelected ? 1 : 0}:${name}`;
  const cached = zoneStyleCache.get(cacheKey);
  if (cached) return cached;

  const colors = ZONE_PALETTE[kind] ?? ZONE_PALETTE.security;
  const style = new Style({
    fill: new Fill({ color: colors.fill }),
    stroke: new Stroke({
      color: isSelected ? '#ffffff' : colors.stroke,
      width: isSelected ? 2.5 : 1.75,
    }),
    text: new Text({
      text: name,
      font: `600 10px ${SANS_FONT}`,
      fill: new Fill({ color: colors.text }),
      stroke: TEXT_HALO_STD,
      overflow: true,
    }),
    zIndex: 50,
  });
  return setBoundedCache(zoneStyleCache, cacheKey, style);
}

export function styleOperationalRouteFeature(feature: FeatureLike): Style[] {
  const purpose = String(feature.get('routePurpose') ?? 'logistics');
  const isSelected = Boolean(feature.get('isSelected'));
  const cacheKey = `${purpose}:${isSelected ? 1 : 0}`;
  const cached = routeStyleCache.get(cacheKey);
  if (cached) return cached;

  const color =
    purpose === 'logistics'
      ? '#10b981'
      : purpose === 'patrol'
        ? '#f59e0b'
        : '#06b6d4';

  const styles = [
    new Style({
      stroke: new Stroke({
        color: '#0b1220',
        width: isSelected ? 5.5 : 4.2,
        lineCap: 'round',
        lineJoin: 'round',
      }),
      zIndex: 60,
    }),
    new Style({
      stroke: new Stroke({
        color: isSelected ? '#ffffff' : color,
        width: isSelected ? 3.2 : 2.3,
        lineDash: purpose === 'expedition' ? [8, 6] : undefined,
        lineCap: 'round',
        lineJoin: 'round',
      }),
      zIndex: 61,
    }),
  ];
  return setBoundedCache(routeStyleCache, cacheKey, styles);
}

const UNIT_BG_FILL = new Fill({ color: 'rgba(15, 23, 42, 0.82)' });

export function styleMovingUnitFeature(feature: FeatureLike): Style {
  const kind = String(feature.get('unitKind') ?? 'supply_convoy');
  const label = String(feature.get('label') ?? '');
  const headingRad = Number(feature.get('headingRad') ?? 0);
  const isSelected = Boolean(feature.get('isSelected'));

  // Quantize heading to 5-degree increments (72 buckets) to eliminate 60 Hz Style allocations
  const olRotation = Math.PI / 2 - headingRad;
  const rotBucket = ((Math.round((olRotation * 180) / Math.PI / 5) % 72) + 72) % 72;
  const cacheKey = `${kind}:${isSelected ? 1 : 0}:${rotBucket}:${label}`;
  const cached = unitStyleCache.get(cacheKey);
  if (cached) return cached;

  const fillColor =
    kind === 'supply_convoy'
      ? '#10b981'
      : kind === 'recon_patrol'
        ? '#06b6d4'
        : '#f59e0b';

  const style = new Style({
    image: new RegularShape({
      points: 3,
      radius: isSelected ? 8.5 : 6.8,
      rotation: (rotBucket * 5 * Math.PI) / 180,
      fill: new Fill({ color: fillColor }),
      stroke: new Stroke({
        color: isSelected ? '#ffffff' : '#0b1220',
        width: isSelected ? 2 : 1.5,
      }),
    }),
    text: new Text({
      text: label,
      font: `600 10px ${MONO_FONT}`,
      offsetY: -13,
      fill: TEXT_FILL_WHITE,
      backgroundFill: UNIT_BG_FILL,
      padding: [1, 4, 1, 4],
    }),
    zIndex: 90,
  });
  return setBoundedCache(unitStyleCache, cacheKey, style);
}

export const DESTINATION_MARKER_STYLE = new Style({
  image: new RegularShape({
    points: 4,
    radius: 9,
    radius2: 2.5,
    angle: Math.PI / 4,
    fill: new Fill({ color: '#38bdf8' }),
    stroke: new Stroke({ color: '#ffffff', width: 1.75 }),
  }),
  zIndex: 100,
});
