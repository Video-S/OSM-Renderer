import type { FeatureLike } from 'ol/Feature.js';
import CircleStyle from 'ol/style/Circle.js';
import Fill from 'ol/style/Fill.js';
import RegularShape from 'ol/style/RegularShape.js';
import Stroke from 'ol/style/Stroke.js';
import Style from 'ol/style/Style.js';
import Text from 'ol/style/Text.js';

const SANS_FONT = '"Plus Jakarta Sans", system-ui, -apple-system, sans-serif';
const MONO_FONT = '"JetBrains Mono", ui-monospace, monospace';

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
    fill: new Fill({ color: '#1c2636' }),
    stroke: new Stroke({ color: '#293548', width: 0.75 }),
  }),
  industrial_zone: new Style({
    fill: new Fill({ color: '#272336' }),
    stroke: new Stroke({ color: '#453c61', width: 1 }),
  }),
  commercial_zone: new Style({
    fill: new Fill({ color: '#252a38' }),
    stroke: new Stroke({ color: '#3b4459', width: 0.85 }),
  }),
  military_zone: new Style({
    fill: new Fill({ color: '#2e2224' }),
    stroke: new Stroke({ color: '#6b3a3e', width: 1, lineDash: [4, 4] }),
  }),
};

const DEFAULT_LAND_STYLE = new Style({
  fill: new Fill({ color: '#1a2332' }),
  stroke: new Stroke({ color: '#2a364a', width: 0.75 }),
});

const FOOTPRINT_STYLES: Record<string, Style> = {
  building_industrial: new Style({
    fill: new Fill({ color: '#3b3354' }),
    stroke: new Stroke({ color: '#6b5f96', width: 1 }),
  }),
  building_hospital: new Style({
    fill: new Fill({ color: '#47252d' }),
    stroke: new Stroke({ color: '#c44d5c', width: 1.25 }),
  }),
  building_station: new Style({
    fill: new Fill({ color: '#1f3b4d' }),
    stroke: new Stroke({ color: '#38bdf8', width: 1.25 }),
  }),
  building_civic: new Style({
    fill: new Fill({ color: '#27384d' }),
    stroke: new Stroke({ color: '#60a5fa', width: 1 }),
  }),
  building_commercial: new Style({
    fill: new Fill({ color: '#2e3847' }),
    stroke: new Stroke({ color: '#64748b', width: 0.9 }),
  }),
  default: new Style({
    fill: new Fill({ color: '#293342' }),
    stroke: new Stroke({ color: '#475569', width: 0.8 }),
  }),
};

// Bucketed resolution styles for transport lines to keep style lookups O(1)
const transportStyleCache = new Map<string, Style | Style[]>();

export function styleExtractBoundary(): Style {
  return EXTRACT_BOUNDARY_STYLE;
}

export function styleLandWaterFeature(feature: FeatureLike): Style {
  const kind = String(feature.get('kind') ?? '');
  return LAND_STYLES[kind] ?? DEFAULT_LAND_STYLE;
}

export function styleStrategicFootprintFeature(feature: FeatureLike): Style {
  const kind = String(feature.get('kind') ?? '');
  return FOOTPRINT_STYLES[kind] ?? FOOTPRINT_STYLES.default;
}

export function styleTransportFeature(
  feature: FeatureLike,
  resolution: number
): Style | Style[] {
  const kind = String(feature.get('kind') ?? 'secondary');
  const zoomBucket = resolution > 45 ? 0 : resolution > 18 ? 1 : resolution > 7 ? 2 : 3;
  const ref = feature.get('ref') as string | null;
  const showShield =
    zoomBucket >= 1 &&
    Boolean(ref) &&
    (kind === 'motorway' || kind === 'trunk' || (kind === 'primary' && zoomBucket >= 2));

  const cacheKey = `${kind}:${zoomBucket}:${showShield ? ref : ''}`;
  const cached = transportStyleCache.get(cacheKey);
  if (cached) return cached;

  const scale = zoomBucket === 0 ? 0.85 : zoomBucket === 1 ? 1.0 : zoomBucket === 2 ? 1.25 : 1.5;

  let style: Style | Style[];
  if (kind === 'motorway') {
    style = [
      new Style({
        stroke: new Stroke({ color: '#78350f', width: 4.2 * scale, lineCap: 'round' }),
        zIndex: 40,
      }),
      new Style({
        stroke: new Stroke({ color: '#d97706', width: 2.4 * scale, lineCap: 'round' }),
        zIndex: 41,
        ...(showShield
          ? {
              text: new Text({
                text: String(ref),
                font: `600 10px ${MONO_FONT}`,
                fill: new Fill({ color: '#fef3c7' }),
                backgroundFill: new Fill({ color: '#92400e' }),
                backgroundStroke: new Stroke({ color: '#f59e0b', width: 1 }),
                padding: [1, 4, 1, 4],
                placement: 'line',
                maxAngle: 0.4,
              }),
            }
          : {}),
      }),
    ];
  } else if (kind === 'trunk') {
    style = new Style({
      stroke: new Stroke({ color: '#b45309', width: 2.1 * scale, lineCap: 'round' }),
      zIndex: 36,
    });
  } else if (kind === 'primary') {
    style = new Style({
      stroke: new Stroke({ color: '#94a3b8', width: 1.8 * scale, lineCap: 'round' }),
      zIndex: 32,
    });
  } else if (kind === 'secondary') {
    style = new Style({
      stroke: new Stroke({ color: '#64748b', width: 1.3 * scale, lineCap: 'round' }),
      zIndex: 28,
    });
  } else if (kind === 'tertiary') {
    style = new Style({
      stroke: new Stroke({ color: '#475569', width: 1.05 * scale, lineCap: 'round' }),
      zIndex: 22,
    });
  } else if (kind === 'unclassified') {
    style = new Style({
      stroke: new Stroke({ color: '#334155', width: 0.85 * scale, lineCap: 'round' }),
      zIndex: 18,
    });
  } else if (kind === 'rail_main') {
    style = [
      new Style({
        stroke: new Stroke({ color: '#334155', width: 2.2 * scale }),
        zIndex: 34,
      }),
      new Style({
        stroke: new Stroke({
          color: '#cbd5e1',
          width: 1.15 * scale,
          lineDash: [5, 5],
        }),
        zIndex: 35,
      }),
    ];
  } else if (kind === 'rail_siding') {
    style = new Style({
      stroke: new Stroke({
        color: '#64748b',
        width: 0.9 * scale,
        lineDash: [3, 4],
      }),
      zIndex: 20,
    });
  } else if (kind === 'waterway_canal' || kind === 'waterway_river') {
    style = new Style({
      stroke: new Stroke({
        color: '#2272a8',
        width: (kind === 'waterway_canal' ? 2.4 : 1.9) * scale,
        lineCap: 'round',
      }),
      zIndex: 26,
    });
  } else if (kind === 'waterway_stream') {
    style = new Style({
      stroke: new Stroke({ color: '#1b5882', width: 1.0 * scale }),
      zIndex: 16,
    });
  } else {
    style = new Style({
      stroke: new Stroke({ color: '#475569', width: 1.0 }),
      zIndex: 15,
    });
  }

  transportStyleCache.set(cacheKey, style);
  return style;
}

export function styleSettlementFeature(
  feature: FeatureLike,
  resolution: number
): Style | undefined {
  const kind = String(feature.get('kind') ?? '');
  const name = String(feature.get('name') ?? '');
  if (!name) return undefined;

  if (kind === 'place_city') {
    return new Style({
      image: new CircleStyle({
        radius: 4.5,
        fill: new Fill({ color: '#f8fafc' }),
        stroke: new Stroke({ color: '#0f172a', width: 1.5 }),
      }),
      text: new Text({
        text: name.toUpperCase(),
        font: `700 12px ${SANS_FONT}`,
        offsetY: -12,
        fill: new Fill({ color: '#f8fafc' }),
        stroke: new Stroke({ color: '#0b1220', width: 3.2 }),
      }),
      zIndex: 80,
    });
  }

  if (kind === 'place_town') {
    return new Style({
      image: new CircleStyle({
        radius: 3.5,
        fill: new Fill({ color: '#e2e8f0' }),
        stroke: new Stroke({ color: '#0f172a', width: 1.25 }),
      }),
      text: new Text({
        text: name,
        font: `600 11px ${SANS_FONT}`,
        offsetY: -10,
        fill: new Fill({ color: '#e2e8f0' }),
        stroke: new Stroke({ color: '#0b1220', width: 2.8 }),
      }),
      zIndex: 70,
    });
  }

  if (kind === 'place_village') {
    if (resolution > 95) return undefined;
    return new Style({
      image: new CircleStyle({
        radius: 2.5,
        fill: new Fill({ color: '#cbd5e1' }),
        stroke: new Stroke({ color: '#0f172a', width: 1 }),
      }),
      text: new Text({
        text: name,
        font: `500 10px ${SANS_FONT}`,
        offsetY: -9,
        fill: new Fill({ color: '#cbd5e1' }),
        stroke: new Stroke({ color: '#0b1220', width: 2.5 }),
      }),
      zIndex: 60,
    });
  }

  if (kind === 'rail_station' || kind === 'rail_halt') {
    if (resolution > 55 && kind === 'rail_station') return undefined;
    if (resolution > 22 && kind === 'rail_halt') return undefined;
    return new Style({
      image: new RegularShape({
        points: 4,
        radius: kind === 'rail_station' ? 4.5 : 3.2,
        angle: Math.PI / 4,
        fill: new Fill({ color: '#38bdf8' }),
        stroke: new Stroke({ color: '#0b1220', width: 1.25 }),
      }),
      text: new Text({
        text: name,
        font: `500 10px ${MONO_FONT}`,
        offsetY: 11,
        fill: new Fill({ color: '#7dd3fc' }),
        stroke: new Stroke({ color: '#0b1220', width: 2.5 }),
      }),
      zIndex: 65,
    });
  }

  // Minor districts / strategic POIs
  if (resolution > 24) return undefined;
  return new Style({
    image: new RegularShape({
      points: 4,
      radius: 3.2,
      fill: new Fill({ color: kind.startsWith('poi_') ? '#a78bfa' : '#94a3b8' }),
      stroke: new Stroke({ color: '#0b1220', width: 1 }),
    }),
    text: new Text({
      text: name,
      font: `500 9.5px ${SANS_FONT}`,
      offsetY: -8,
      fill: new Fill({ color: '#94a3b8' }),
      stroke: new Stroke({ color: '#0b1220', width: 2.4 }),
    }),
    zIndex: 55,
  });
}

// ============================================================================
// Dynamic Operational Overlays & Decoupled Intelligence Styles (Synthetic Demo)
// ============================================================================

export function styleIntelSectorFeature(feature: FeatureLike): Style {
  const status = String(feature.get('intelStatus') ?? 'unscouted');
  const label = String(feature.get('sectorName') ?? '');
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

  return new Style({
    fill: new Fill({ color: fillColor }),
    stroke: new Stroke({ color: strokeColor, width: 1.4, lineDash }),
    text: new Text({
      text: label,
      font: `500 9.5px ${MONO_FONT}`,
      fill: new Fill({ color: textColor }),
      stroke: new Stroke({ color: '#0b1220', width: 2.5 }),
      overflow: true,
    }),
    zIndex: 10,
  });
}

export function styleOperationalZoneFeature(feature: FeatureLike): Style {
  const kind = String(feature.get('zoneKind') ?? 'security');
  const name = String(feature.get('name') ?? '');
  const isSelected = Boolean(feature.get('isSelected'));

  const palette: Record<string, { fill: string; stroke: string; text: string }> = {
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
  const colors = palette[kind] ?? palette.security;

  return new Style({
    fill: new Fill({ color: colors.fill }),
    stroke: new Stroke({
      color: isSelected ? '#ffffff' : colors.stroke,
      width: isSelected ? 2.5 : 1.75,
    }),
    text: new Text({
      text: name,
      font: `600 10px ${SANS_FONT}`,
      fill: new Fill({ color: colors.text }),
      stroke: new Stroke({ color: '#0b1220', width: 2.6 }),
      overflow: true,
    }),
    zIndex: 50,
  });
}

export function styleOperationalRouteFeature(feature: FeatureLike): Style[] {
  const purpose = String(feature.get('routePurpose') ?? 'logistics');
  const isSelected = Boolean(feature.get('isSelected'));
  const color =
    purpose === 'logistics'
      ? '#10b981'
      : purpose === 'patrol'
        ? '#f59e0b'
        : '#06b6d4';

  return [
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
}

export function styleMovingUnitFeature(feature: FeatureLike): Style {
  const kind = String(feature.get('unitKind') ?? 'supply_convoy');
  const label = String(feature.get('label') ?? '');
  const headingRad = Number(feature.get('headingRad') ?? 0);
  const isSelected = Boolean(feature.get('isSelected'));

  const fillColor =
    kind === 'supply_convoy'
      ? '#10b981'
      : kind === 'recon_patrol'
        ? '#06b6d4'
        : '#f59e0b';

  // OpenLayers RegularShape rotation is clockwise from North (0 = up), whereas headingRad is math radians (0 = East)
  const olRotation = Math.PI / 2 - headingRad;

  return new Style({
    image: new RegularShape({
      points: 3,
      radius: isSelected ? 8.5 : 6.8,
      rotation: olRotation,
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
      fill: new Fill({ color: '#f8fafc' }),
      backgroundFill: new Fill({ color: 'rgba(15, 23, 42, 0.82)' }),
      padding: [1, 4, 1, 4],
    }),
    zIndex: 90,
  });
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
