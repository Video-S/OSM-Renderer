/**
 * Centralized camera zoom policy for ordinary maps, local tile fixtures, and
 * regional baked tile mosaics.
 *
 * Regional LOD0 mosaics span hundreds of tiles without LOD1–LOD3 yet; the
 * conservative `DEFAULT_REGIONAL_MIN_ZOOM` (`0.15`) prevents accidental
 * full-region zoom-outs from overwhelming the GPU while allowing explicit,
 * validated developer and benchmark overrides (e.g. `?regionalMinZoom=0.05` or
 * `BENCHMARK_REGIONAL_OVERVIEW_MIN_ZOOM = 0.015`).
 */

/** Minimum orthographic zoom for ordinary maps and small (<= 64-tile) Hengelo fixtures. */
export const STANDARD_MIN_ZOOM = 0.15;

/** Maximum orthographic zoom preserved across all rendering modes. */
export const STANDARD_MAX_ZOOM = 16.0;

/**
 * Initial conservative minimum zoom for regional tiled streaming (> 64 tiles).
 * Interim safety cap until regional LOD1–LOD3 tiers are implemented.
 */
export const DEFAULT_REGIONAL_MIN_ZOOM = 0.15;

/**
 * Legacy full-region overview minimum zoom preserved for explicit benchmark opt-in
 * when measuring full-region LOD0 rendering cost.
 */
export const BENCHMARK_REGIONAL_OVERVIEW_MIN_ZOOM = 0.015;

/** Grid tile count above which a streamed tile pack is treated as a regional mosaic. */
export const REGIONAL_MIN_ZOOM_TILE_THRESHOLD = 64;

/** Minimum allowed value for an explicit `regionalMinZoom` developer/benchmark override. */
export const MIN_ALLOWED_REGIONAL_MIN_ZOOM = 0.01;

/** Maximum allowed value for an explicit `regionalMinZoom` developer/benchmark override. */
export const MAX_ALLOWED_REGIONAL_MIN_ZOOM = 4.0;

/** URL query parameter name for overriding the regional zoom-out limit. */
export const REGIONAL_MIN_ZOOM_QUERY_PARAM = 'regionalMinZoom';

/**
 * Provisional local single-resolution zoom bounds (TKT-042).
 * Configurable for benchmarks and owner evaluation; NOT finalized game camera limits.
 */
export const DEFAULT_LOCAL_MIN_ZOOM = 0.25;
export const DEFAULT_LOCAL_MAX_ZOOM = 16.0;
export const LOCAL_MIN_ZOOM_QUERY_PARAM = 'localMinZoom';
export const LOCAL_MAX_ZOOM_QUERY_PARAM = 'localMaxZoom';
export const MIN_ALLOWED_LOCAL_MAX_ZOOM = 0.25;
export const MAX_ALLOWED_LOCAL_MAX_ZOOM = 24.0;

/** Default isometric camera polar tilt angle from vertical (matches CameraController.tsx). */
export const DEFAULT_CAMERA_TILT_ANGLE_RAD = Math.PI / 3.25;

export interface VisibleWorldDimensionsSnapshot {
  viewportWidthPx: number;
  viewportHeightPx: number;
  zoom: number;
  tiltAngleDeg: number;
  pixelsPerMeter: number;
  /** Visible ground-plane width across viewport (meters). */
  visibleWorldWidthMeters: number;
  /** Visible ground-plane depth projected along tilted orthographic view (meters). */
  visibleWorldDepthMeters: number;
  /** Camera-plane vertical span prior to tilt projection (meters). */
  cameraPlaneHeightMeters: number;
  /** Ground-plane area covered by viewport (km^2). */
  visibleGroundAreaKm2: number;
}

export interface ReferenceViewportSize {
  label: string;
  widthPx: number;
  heightPx: number;
}

export const REFERENCE_TEST_VIEWPORTS: readonly ReferenceViewportSize[] = Object.freeze([
  { label: '1280x720', widthPx: 1280, heightPx: 720 },
  { label: '1920x1080', widthPx: 1920, heightPx: 1080 },
  { label: '2560x1440', widthPx: 2560, heightPx: 1440 },
]);

export type RegionalMinZoomOverrideReason =
  | 'absent'
  | 'valid'
  | 'invalid_format'
  | 'out_of_range';

export interface ParsedRegionalMinZoomOverride {
  rawValue: string | null;
  overrideMinZoom: number | null;
  isValid: boolean;
  reason: RegionalMinZoomOverrideReason;
}

export interface ParsedLocalZoomBoundsOverride {
  minZoom: ParsedRegionalMinZoomOverride;
  maxZoom: {
    rawValue: string | null;
    overrideMaxZoom: number | null;
    isValid: boolean;
    reason: RegionalMinZoomOverrideReason;
  };
}

export type CameraZoomPolicySource =
  | 'standard_default'
  | 'regional_default'
  | 'local_default'
  | 'url_override'
  | 'programmatic_override'
  | 'fallback_invalid_override';

export interface CameraZoomPolicy {
  mode: 'standard' | 'regional' | 'local_single_resolution';
  minZoom: number;
  maxZoom: number;
  source: CameraZoomPolicySource;
  requestedOverrideRaw: string | null;
  invalidOverrideRejected: boolean;
}

export interface ResolveCameraZoomPolicyOptions {
  /** True when regional tiled streaming (e.g. > 64 tiles or `/api/tiles-region`) is active. */
  isRegionalStreaming: boolean;
  /** True when explicit local single-resolution streaming mode (TKT-042) is active. */
  isLocalSingleResolution?: boolean;
  /** Optional parsed URL override from `parseRegionalMinZoomFromSearch`. */
  urlOverride?: ParsedRegionalMinZoomOverride | null;
  /** Optional programmatic override (e.g. benchmark harness requesting `0.015`). */
  programmaticOverride?: number | null;
  /** Optional parsed URL local zoom overrides from `parseLocalZoomBoundsFromSearch`. */
  localUrlOverrides?: ParsedLocalZoomBoundsOverride | null;
  /** Optional programmatic local minimum zoom override (TKT-042). */
  localMinZoomOverride?: number | null;
  /** Optional programmatic local maximum zoom override (TKT-042). */
  localMaxZoomOverride?: number | null;
}

const STRICT_NUMERIC_PATTERN = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

/**
 * Validates an explicit `regionalMinZoom` override supplied via URL query string
 * or programmatic benchmark call.
 *
 * Rejects non-finite, zero, negative, malformed, or unreasonable values
 * outside `[MIN_ALLOWED_REGIONAL_MIN_ZOOM, MAX_ALLOWED_REGIONAL_MIN_ZOOM]`.
 */
export function validateRegionalMinZoomOverride(
  value: number | string | null | undefined
): ParsedRegionalMinZoomOverride {
  if (value === null || value === undefined) {
    return {
      rawValue: null,
      overrideMinZoom: null,
      isValid: false,
      reason: 'absent',
    };
  }

  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.length === 0 || !STRICT_NUMERIC_PATTERN.test(trimmed)) {
      return {
        rawValue: value,
        overrideMinZoom: null,
        isValid: false,
        reason: 'invalid_format',
      };
    }
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed)) {
      return {
        rawValue: value,
        overrideMinZoom: null,
        isValid: false,
        reason: 'invalid_format',
      };
    }
    if (
      parsed <= 0 ||
      parsed < MIN_ALLOWED_REGIONAL_MIN_ZOOM ||
      parsed > MAX_ALLOWED_REGIONAL_MIN_ZOOM
    ) {
      return {
        rawValue: value,
        overrideMinZoom: null,
        isValid: false,
        reason: 'out_of_range',
      };
    }
    return {
      rawValue: value,
      overrideMinZoom: parsed,
      isValid: true,
      reason: 'valid',
    };
  }

  if (typeof value === 'number') {
    const rawValue = String(value);
    if (!Number.isFinite(value)) {
      return {
        rawValue,
        overrideMinZoom: null,
        isValid: false,
        reason: 'invalid_format',
      };
    }
    if (
      value <= 0 ||
      value < MIN_ALLOWED_REGIONAL_MIN_ZOOM ||
      value > MAX_ALLOWED_REGIONAL_MIN_ZOOM
    ) {
      return {
        rawValue,
        overrideMinZoom: null,
        isValid: false,
        reason: 'out_of_range',
      };
    }
    return {
      rawValue,
      overrideMinZoom: value,
      isValid: true,
      reason: 'valid',
    };
  }

  return {
    rawValue: String(value),
    overrideMinZoom: null,
    isValid: false,
    reason: 'invalid_format',
  };
}

/**
 * Parses and validates `?regionalMinZoom=<number>` from a URL search string.
 */
export function parseRegionalMinZoomFromSearch(
  search: string
): ParsedRegionalMinZoomOverride {
  const params = new URLSearchParams(search);
  if (!params.has(REGIONAL_MIN_ZOOM_QUERY_PARAM)) {
    return {
      rawValue: null,
      overrideMinZoom: null,
      isValid: false,
      reason: 'absent',
    };
  }
  return validateRegionalMinZoomOverride(
    params.get(REGIONAL_MIN_ZOOM_QUERY_PARAM)
  );
}

export function validateLocalMaxZoomOverride(
  value: number | string | null | undefined
): {
  rawValue: string | null;
  overrideMaxZoom: number | null;
  isValid: boolean;
  reason: RegionalMinZoomOverrideReason;
} {
  if (value === null || value === undefined) {
    return { rawValue: null, overrideMaxZoom: null, isValid: false, reason: 'absent' };
  }
  const rawValue = typeof value === 'string' ? value : String(value);
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.length === 0 || !STRICT_NUMERIC_PATTERN.test(trimmed)) {
      return { rawValue, overrideMaxZoom: null, isValid: false, reason: 'invalid_format' };
    }
  }
  const parsed = typeof value === 'number' ? value : Number(rawValue.trim());
  if (!Number.isFinite(parsed)) {
    return { rawValue, overrideMaxZoom: null, isValid: false, reason: 'invalid_format' };
  }
  if (parsed < MIN_ALLOWED_LOCAL_MAX_ZOOM || parsed > MAX_ALLOWED_LOCAL_MAX_ZOOM) {
    return { rawValue, overrideMaxZoom: null, isValid: false, reason: 'out_of_range' };
  }
  return { rawValue, overrideMaxZoom: parsed, isValid: true, reason: 'valid' };
}

/**
 * Parses and validates `?localMinZoom=<number>&localMaxZoom=<number>` from a URL search string.
 */
export function parseLocalZoomBoundsFromSearch(
  search: string
): ParsedLocalZoomBoundsOverride {
  const params = new URLSearchParams(search);
  const minZoom = params.has(LOCAL_MIN_ZOOM_QUERY_PARAM)
    ? validateRegionalMinZoomOverride(params.get(LOCAL_MIN_ZOOM_QUERY_PARAM))
    : { rawValue: null, overrideMinZoom: null, isValid: false, reason: 'absent' as const };
  const maxZoom = params.has(LOCAL_MAX_ZOOM_QUERY_PARAM)
    ? validateLocalMaxZoomOverride(params.get(LOCAL_MAX_ZOOM_QUERY_PARAM))
    : { rawValue: null, overrideMaxZoom: null, isValid: false, reason: 'absent' as const };
  return { minZoom, maxZoom };
}

/**
 * Computes ground-plane visible world dimensions for the orthographic camera at a
 * given viewport size, zoom, and polar tilt angle from vertical.
 */
export function computeVisibleWorldDimensions(params: {
  viewportWidthPx: number;
  viewportHeightPx: number;
  zoom: number;
  tiltAngleRad?: number;
}): VisibleWorldDimensionsSnapshot {
  const widthPx =
    Number.isFinite(params.viewportWidthPx) && params.viewportWidthPx > 0
      ? params.viewportWidthPx
      : 1280;
  const heightPx =
    Number.isFinite(params.viewportHeightPx) && params.viewportHeightPx > 0
      ? params.viewportHeightPx
      : 720;
  const zoom =
    Number.isFinite(params.zoom) && params.zoom > 0 ? params.zoom : 1.0;
  const tilt =
    typeof params.tiltAngleRad === 'number' &&
    Number.isFinite(params.tiltAngleRad) &&
    params.tiltAngleRad >= 0 &&
    params.tiltAngleRad < Math.PI / 2 - 0.05
      ? params.tiltAngleRad
      : DEFAULT_CAMERA_TILT_ANGLE_RAD;

  const cosTilt = Math.max(0.1, Math.cos(tilt));
  const visibleWorldWidthMeters = widthPx / zoom;
  const cameraPlaneHeightMeters = heightPx / zoom;
  const visibleWorldDepthMeters = cameraPlaneHeightMeters / cosTilt;
  const visibleGroundAreaKm2 =
    (visibleWorldWidthMeters * visibleWorldDepthMeters) / 1_000_000;

  return {
    viewportWidthPx: Math.round(widthPx),
    viewportHeightPx: Math.round(heightPx),
    zoom: Number(zoom.toFixed(4)),
    tiltAngleDeg: Number(((tilt * 180) / Math.PI).toFixed(2)),
    pixelsPerMeter: Number(zoom.toFixed(4)),
    visibleWorldWidthMeters: Number(visibleWorldWidthMeters.toFixed(1)),
    visibleWorldDepthMeters: Number(visibleWorldDepthMeters.toFixed(1)),
    cameraPlaneHeightMeters: Number(cameraPlaneHeightMeters.toFixed(1)),
    visibleGroundAreaKm2: Number(visibleGroundAreaKm2.toFixed(4)),
  };
}

/**
 * Generates a visible world dimension table across reference viewport sizes and zoom levels.
 */
export function computeVisibleWorldDimensionsTable(
  zoomLevels: readonly number[],
  viewports: readonly ReferenceViewportSize[] = REFERENCE_TEST_VIEWPORTS,
  tiltAngleRad: number = DEFAULT_CAMERA_TILT_ANGLE_RAD
): Array<VisibleWorldDimensionsSnapshot & { viewportLabel: string }> {
  const rows: Array<VisibleWorldDimensionsSnapshot & { viewportLabel: string }> = [];
  for (const vp of viewports) {
    for (const z of zoomLevels) {
      if (!Number.isFinite(z) || z <= 0) continue;
      rows.push({
        viewportLabel: vp.label,
        ...computeVisibleWorldDimensions({
          viewportWidthPx: vp.widthPx,
          viewportHeightPx: vp.heightPx,
          zoom: z,
          tiltAngleRad,
        }),
      });
    }
  }
  return rows;
}

/**
 * Resolves the effective camera zoom policy for the active scene mode.
 *
 * - Explicit local single-resolution streaming (`isLocalSingleResolution: true`) uses
 *   configurable provisional bounds (`DEFAULT_LOCAL_MIN_ZOOM = 0.25`, `DEFAULT_LOCAL_MAX_ZOOM = 16.0`)
 *   with explicit programmatic / URL overrides (`localMinZoom`, `localMaxZoom`).
 * - Non-regional modes (ordinary OSM maps, fixtures, and <= 64-tile Hengelo packs)
 *   receive `STANDARD_MIN_ZOOM = 0.15` and `STANDARD_MAX_ZOOM = 16.0`.
 */
export function resolveCameraZoomPolicy(
  options: ResolveCameraZoomPolicyOptions
): CameraZoomPolicy {
  if (options.isLocalSingleResolution) {
    let minZoom = DEFAULT_LOCAL_MIN_ZOOM;
    let maxZoom = DEFAULT_LOCAL_MAX_ZOOM;
    let source: CameraZoomPolicySource = 'local_default';
    let requestedOverrideRaw: string | null = null;
    let invalidOverrideRejected = false;

    if (
      options.localMinZoomOverride !== undefined &&
      options.localMinZoomOverride !== null
    ) {
      const v = validateRegionalMinZoomOverride(options.localMinZoomOverride);
      if (v.isValid && v.overrideMinZoom !== null) {
        minZoom = v.overrideMinZoom;
        source = 'programmatic_override';
        requestedOverrideRaw = v.rawValue;
      } else {
        source = 'fallback_invalid_override';
        requestedOverrideRaw = v.rawValue;
        invalidOverrideRejected = true;
      }
    } else if (
      options.programmaticOverride !== undefined &&
      options.programmaticOverride !== null
    ) {
      const v = validateRegionalMinZoomOverride(options.programmaticOverride);
      if (v.isValid && v.overrideMinZoom !== null) {
        minZoom = v.overrideMinZoom;
        source = 'programmatic_override';
        requestedOverrideRaw = v.rawValue;
      } else {
        source = 'fallback_invalid_override';
        requestedOverrideRaw = v.rawValue;
        invalidOverrideRejected = true;
      }
    } else if (
      options.localUrlOverrides?.minZoom &&
      options.localUrlOverrides.minZoom.reason !== 'absent'
    ) {
      const v = options.localUrlOverrides.minZoom;
      if (v.isValid && v.overrideMinZoom !== null) {
        minZoom = v.overrideMinZoom;
        source = 'url_override';
        requestedOverrideRaw = v.rawValue;
      } else {
        source = 'fallback_invalid_override';
        requestedOverrideRaw = v.rawValue;
        invalidOverrideRejected = true;
      }
    } else if (options.urlOverride && options.urlOverride.reason !== 'absent') {
      const v = options.urlOverride;
      if (v.isValid && v.overrideMinZoom !== null) {
        minZoom = v.overrideMinZoom;
        source = 'url_override';
        requestedOverrideRaw = v.rawValue;
      } else {
        source = 'fallback_invalid_override';
        requestedOverrideRaw = v.rawValue;
        invalidOverrideRejected = true;
      }
    }

    if (
      options.localMaxZoomOverride !== undefined &&
      options.localMaxZoomOverride !== null
    ) {
      const vMax = validateLocalMaxZoomOverride(options.localMaxZoomOverride);
      if (vMax.isValid && vMax.overrideMaxZoom !== null) {
        maxZoom = Math.max(minZoom, vMax.overrideMaxZoom);
        if (source === 'local_default') source = 'programmatic_override';
      } else {
        invalidOverrideRejected = true;
      }
    } else if (
      options.localUrlOverrides?.maxZoom &&
      options.localUrlOverrides.maxZoom.reason !== 'absent'
    ) {
      const vMax = options.localUrlOverrides.maxZoom;
      if (vMax.isValid && vMax.overrideMaxZoom !== null) {
        maxZoom = Math.max(minZoom, vMax.overrideMaxZoom);
        if (source === 'local_default') source = 'url_override';
      } else {
        invalidOverrideRejected = true;
      }
    }

    return {
      mode: 'local_single_resolution',
      minZoom,
      maxZoom: Math.max(minZoom, maxZoom),
      source,
      requestedOverrideRaw,
      invalidOverrideRejected,
    };
  }

  if (!options.isRegionalStreaming) {
    return {
      mode: 'standard',
      minZoom: STANDARD_MIN_ZOOM,
      maxZoom: STANDARD_MAX_ZOOM,
      source: 'standard_default',
      requestedOverrideRaw: null,
      invalidOverrideRejected: false,
    };
  }

  // Programmatic override (e.g. benchmark harness) takes precedence when provided.
  if (
    options.programmaticOverride !== undefined &&
    options.programmaticOverride !== null
  ) {
    const validated = validateRegionalMinZoomOverride(
      options.programmaticOverride
    );
    if (validated.isValid && validated.overrideMinZoom !== null) {
      return {
        mode: 'regional',
        minZoom: validated.overrideMinZoom,
        maxZoom: STANDARD_MAX_ZOOM,
        source: 'programmatic_override',
        requestedOverrideRaw: validated.rawValue,
        invalidOverrideRejected: false,
      };
    }
    return {
      mode: 'regional',
      minZoom: DEFAULT_REGIONAL_MIN_ZOOM,
      maxZoom: STANDARD_MAX_ZOOM,
      source: 'fallback_invalid_override',
      requestedOverrideRaw: validated.rawValue,
      invalidOverrideRejected: true,
    };
  }

  const urlOverride = options.urlOverride;
  if (urlOverride && urlOverride.reason !== 'absent') {
    if (urlOverride.isValid && urlOverride.overrideMinZoom !== null) {
      return {
        mode: 'regional',
        minZoom: urlOverride.overrideMinZoom,
        maxZoom: STANDARD_MAX_ZOOM,
        source: 'url_override',
        requestedOverrideRaw: urlOverride.rawValue,
        invalidOverrideRejected: false,
      };
    }
    return {
      mode: 'regional',
      minZoom: DEFAULT_REGIONAL_MIN_ZOOM,
      maxZoom: STANDARD_MAX_ZOOM,
      source: 'fallback_invalid_override',
      requestedOverrideRaw: urlOverride.rawValue,
      invalidOverrideRejected: true,
    };
  }

  return {
    mode: 'regional',
    minZoom: DEFAULT_REGIONAL_MIN_ZOOM,
    maxZoom: STANDARD_MAX_ZOOM,
    source: 'regional_default',
    requestedOverrideRaw: null,
    invalidOverrideRejected: false,
  };
}

/**
 * Clamps any candidate camera zoom value into the active `[minZoom, maxZoom]` range.
 * Non-finite inputs safely fall back to `minZoom`.
 */
export function clampCameraZoom(
  zoom: number,
  minZoom: number = STANDARD_MIN_ZOOM,
  maxZoom: number = STANDARD_MAX_ZOOM
): number {
  const safeMax =
    Number.isFinite(maxZoom) && maxZoom > 0 ? maxZoom : STANDARD_MAX_ZOOM;
  const safeMin =
    Number.isFinite(minZoom) && minZoom > 0
      ? Math.min(minZoom, safeMax)
      : Math.min(STANDARD_MIN_ZOOM, safeMax);
  if (!Number.isFinite(zoom)) {
    return safeMin;
  }
  return Math.max(safeMin, Math.min(safeMax, zoom));
}

/**
 * Resolves the target camera framing for a reset or "Frame Region" operation,
 * ensuring the resulting zoom never escapes `[minZoom, maxZoom]`.
 */
export function resolveCameraResetOrFrameTarget(options: {
  boundsFraming: {
    position: [number, number, number];
    target: [number, number, number];
    zoom: number;
  } | null;
  fallbackPosition: [number, number, number];
  fallbackTarget: [number, number, number];
  fallbackZoom: number;
  minZoom: number;
  maxZoom: number;
}): {
  position: [number, number, number];
  target: [number, number, number];
  zoom: number;
} {
  const base = options.boundsFraming ?? {
    position: options.fallbackPosition,
    target: options.fallbackTarget,
    zoom: options.fallbackZoom,
  };
  return {
    position: base.position,
    target: base.target,
    zoom: clampCameraZoom(base.zoom, options.minZoom, options.maxZoom),
  };
}

/**
 * Interpolates between `startZoom` and `destZoom` along eased progress `t ∈ [0, 1]`
 * while clamping both endpoints and the interpolated result to `[minZoom, maxZoom]`
 * so transition animations cannot transiently escape the zoom cap.
 */
export function interpolateClampedCameraZoom(
  startZoom: number,
  destZoom: number,
  t: number,
  minZoom: number,
  maxZoom: number
): number {
  const clampedStart = clampCameraZoom(startZoom, minZoom, maxZoom);
  const clampedDest = clampCameraZoom(destZoom, minZoom, maxZoom);
  const clampedT = Number.isFinite(t) ? Math.max(0, Math.min(1, t)) : 1;
  return clampCameraZoom(
    clampedStart + (clampedDest - clampedStart) * clampedT,
    minZoom,
    maxZoom
  );
}
