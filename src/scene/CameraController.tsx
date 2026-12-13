import React, { useEffect, useRef, useMemo } from 'react';
import * as THREE from 'three';
import { useFrame, useThree } from '@react-three/fiber';
import { MapControls, OrthographicCamera } from '@react-three/drei';
import type { MapControls as MapControlsImpl } from 'three-stdlib';
import {
  STANDARD_MAX_ZOOM,
  STANDARD_MIN_ZOOM,
  clampCameraZoom,
  interpolateClampedCameraZoom,
  resolveCameraResetOrFrameTarget,
} from './cameraZoomPolicy';
import { getGlobalStreamingProfiler } from '../world/tiling/StreamingProfiler';

export interface BoundingBox2D {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
  widthMeters?: number;
  depthMeters?: number;
}

export interface VerticalEnvelope {
  minY: number;
  maxY: number;
}

export interface CameraControllerProps {
  bounds?: BoundingBox2D;
  verticalEnvelope?: VerticalEnvelope;
  resetSignal?: number;
  frameRegionSignal?: number;
  rotateStepSignal?: number; // +/- 1 for 45 deg rotation step
  zoomStepSignal?: number; // +/- 1 for discrete toolbar zoom in/out step
  onResetComplete?: () => void;
  onCameraOrientationChange?: (orientation: { zoom: number; azimuthDeg: number }) => void;
  target?: [number, number, number];
  fixedTiltAngle?: number; // radians from vertical Y axis, default ~55 deg
  minZoom?: number;
  maxZoom?: number;
  initialZoom?: number;
  explicitPose?: {
    target: [number, number, number];
    zoom: number;
    azimuthRad?: number;
    signal: number;
    animate?: boolean;
  };
  onRegisterImperativePoseSetter?: (
    setter:
      | ((target: [number, number, number], zoom: number, azimuthDeg?: number) => void)
      | null
  ) => void;
  /** Zero-overhead synchronous camera pose reader used on mode switch (TKT-044). */
  onRegisterCameraPoseReader?: (
    reader:
      | (() => {
          target: [number, number, number];
          zoom: number;
          azimuthDeg: number;
          tiltRad: number;
        })
      | null
  ) => void;
  controlsEnabled?: boolean;
}

export const DEFAULT_CAMERA_POS: [number, number, number] = [380, 460, 380];
export const DEFAULT_CAMERA_TARGET: [number, number, number] = [0, 0, 0];
export const DEFAULT_TILT_ANGLE = Math.PI / 3.25; // ~55.4 degrees (classic isometric angle)
export const DEFAULT_AZIMUTH = Math.PI / 4; // 45 degrees
export const DEFAULT_INITIAL_ZOOM = 0.85;

/**
 * Computes projected bounds framing for the orthographic camera.
 * Projects the 4 ground corners of the bounding box into screen coordinates
 * taking into account camera azimuth and polar tilt, applying viewport aspect ratio and padding.
 */
export function computeProjectedBoundsFraming(
  bounds: BoundingBox2D,
  viewportWidth: number,
  viewportHeight: number,
  fixedTiltAngle: number = DEFAULT_TILT_ANGLE,
  azimuthAngle: number = DEFAULT_AZIMUTH,
  paddingFactor: number = 1.25,
  minZoom: number = STANDARD_MIN_ZOOM,
  maxZoom: number = STANDARD_MAX_ZOOM
): { target: [number, number, number]; position: [number, number, number]; zoom: number } {
  const cx = (bounds.minX + bounds.maxX) / 2;
  const cz = (bounds.minZ + bounds.maxZ) / 2;
  const target: [number, number, number] = [cx, 0, cz];

  const corners: [number, number][] = [
    [bounds.minX, bounds.minZ],
    [bounds.maxX, bounds.minZ],
    [bounds.maxX, bounds.maxZ],
    [bounds.minX, bounds.maxZ],
  ];

  const cosAz = Math.cos(azimuthAngle);
  const sinAz = Math.sin(azimuthAngle);
  const cosTilt = Math.cos(fixedTiltAngle);

  let minU = Infinity,
    maxU = -Infinity;
  let minV = Infinity,
    maxV = -Infinity;

  for (const [x, z] of corners) {
    const rx = x - cx;
    const rz = z - cz;

    // Projected horizontal screen coordinate (perpendicular to view azimuth)
    const u = rx * cosAz - rz * sinAz;
    // Projected vertical screen coordinate (along view azimuth, foreshortened by tilt)
    const v = (rx * sinAz + rz * cosAz) * cosTilt;

    if (u < minU) minU = u;
    if (u > maxU) maxU = u;
    if (v < minV) minV = v;
    if (v > maxV) maxV = v;
  }

  // Use 0.78 octagonal inscribed factor so 45°-rotated square bounding boxes of circular OSM queries
  // frame the actual urban neighborhood tightly rather than empty diagonal corners
  const spanU = Math.max((maxU - minU) * 0.78 * paddingFactor, 20);
  const spanV = Math.max((maxV - minV) * 0.78 * paddingFactor, 20);

  const zoomU = viewportWidth / spanU;
  const zoomV = viewportHeight / spanV;
  const safeMax =
    Number.isFinite(maxZoom) && maxZoom > 0 ? maxZoom : STANDARD_MAX_ZOOM;
  const framingUpperCap = Math.min(8.0, safeMax);
  const zoom = clampCameraZoom(
    Math.min(zoomU, zoomV, framingUpperCap),
    minZoom,
    safeMax
  );

  const dist = Math.min(Math.max(spanU, spanV) * 1.5, 25000);
  const camX = cx + dist * Math.sin(fixedTiltAngle) * sinAz;
  const camY = dist * Math.cos(fixedTiltAngle);
  const camZ = cz + dist * Math.sin(fixedTiltAngle) * cosAz;

  return {
    target,
    position: [camX, camY, camZ],
    zoom,
  };
}

/**
 * Computes tight scene-derived orthographic clipping planes [near, far] from the actual
 * 3D world-space scene bounding box ([minX..maxX] x [yMin..yMax] x [minZ..maxZ]) and camera pose.
 * Prevents near-plane clipping when panning/zooming close to tall structures while maximizing
 * fixed-point depth-buffer precision.
 */
export function computeSceneFrustumPlanes(
  bounds: BoundingBox2D | undefined,
  cameraPosition: [number, number, number],
  cameraTarget: [number, number, number],
  verticalEnvelope: VerticalEnvelope = { minY: -4.0, maxY: 65.0 }
): { near: number; far: number; depthSpan: number } {
  const bMinX = bounds && Number.isFinite(bounds.minX) ? bounds.minX : -500;
  const bMaxX = bounds && Number.isFinite(bounds.maxX) ? bounds.maxX : 500;
  const bMinZ = bounds && Number.isFinite(bounds.minZ) ? bounds.minZ : -500;
  const bMaxZ = bounds && Number.isFinite(bounds.maxZ) ? bounds.maxZ : 500;

  // Include ground plane expansion (1.5x tile span) so ground edges never clip during pan/rotation
  const halfSpanX = Math.max((bMaxX - bMinX) * 0.75, 400);
  const halfSpanZ = Math.max((bMaxZ - bMinZ) * 0.75, 400);
  const cx = (bMinX + bMaxX) * 0.5;
  const cz = (bMinZ + bMaxZ) * 0.5;

  const minX = cx - halfSpanX;
  const maxX = cx + halfSpanX;
  const minZ = cz - halfSpanZ;
  const maxZ = cz + halfSpanZ;
  const minY = Math.min(-4.0, verticalEnvelope.minY - 2.0);
  const maxY = Math.max(15.0, verticalEnvelope.maxY + 5.0);

  const vx = cameraTarget[0] - cameraPosition[0];
  const vy = cameraTarget[1] - cameraPosition[1];
  const vz = cameraTarget[2] - cameraPosition[2];
  const vLen = Math.hypot(vx, vy, vz) || 1.0;
  const dirX = vx / vLen;
  const dirY = vy / vLen;
  const dirZ = vz / vLen;

  const xs = [minX, maxX];
  const ys = [minY, maxY];
  const zs = [minZ, maxZ];

  let dMin = Infinity;
  let dMax = -Infinity;

  for (const x of xs) {
    for (const y of ys) {
      for (const z of zs) {
        const dx = x - cameraPosition[0];
        const dy = y - cameraPosition[1];
        const dz = z - cameraPosition[2];
        const depth = dx * dirX + dy * dirY + dz * dirZ;
        if (depth < dMin) dMin = depth;
        if (depth > dMax) dMax = depth;
      }
    }
  }

  const rawSpan = Math.max(20, dMax - dMin);
  const margin = Math.max(4.0, rawSpan * 0.05);
  const near = Math.max(0.1, Math.min(dMin - margin, Math.max(0.1, dMin * 0.5)));
  const far = Math.max(near + 20, Math.ceil(dMax + margin));

  return {
    near: Number(near.toFixed(2)),
    far: Number(far.toFixed(2)),
    depthSpan: Number((far - near).toFixed(2)),
  };
}

export const CameraController: React.FC<CameraControllerProps> = ({
  bounds,
  verticalEnvelope,
  resetSignal = 0,
  frameRegionSignal = 0,
  rotateStepSignal = 0,
  zoomStepSignal = 0,
  onResetComplete,
  onCameraOrientationChange,
  target = DEFAULT_CAMERA_TARGET,
  fixedTiltAngle = DEFAULT_TILT_ANGLE,
  minZoom = STANDARD_MIN_ZOOM,
  maxZoom = STANDARD_MAX_ZOOM,
  initialZoom = DEFAULT_INITIAL_ZOOM,
  explicitPose,
  onRegisterImperativePoseSetter,
  onRegisterCameraPoseReader,
  controlsEnabled = true,
}) => {
  const safeMaxZoom =
    Number.isFinite(maxZoom) && maxZoom > 0 ? maxZoom : STANDARD_MAX_ZOOM;
  const safeMinZoom =
    Number.isFinite(minZoom) && minZoom > 0
      ? Math.min(minZoom, safeMaxZoom)
      : Math.min(STANDARD_MIN_ZOOM, safeMaxZoom);
  const clampedInitialZoom = clampCameraZoom(
    initialZoom,
    safeMinZoom,
    safeMaxZoom
  );

  const controlsRef = useRef<MapControlsImpl>(null);
  const { camera, invalidate, gl, size } = useThree();

  const lastResetSignal = useRef(resetSignal);
  const lastFrameRegionSignal = useRef(frameRegionSignal);
  const lastRotateStepSignal = useRef(rotateStepSignal);
  const lastZoomStepSignal = useRef(zoomStepSignal);
  const lastExplicitPoseSignal = useRef(0);
  const lastBoundsKey = useRef<string>('');
  const lastReportedZoomRef = useRef<number>(-1);
  const lastReportedAzimuthRef = useRef<number>(-999);
  const onOrientationChangeRef = useRef(onCameraOrientationChange);
  onOrientationChangeRef.current = onCameraOrientationChange;

  // Animation state for smooth camera transitions
  const isResetting = useRef(false);
  const resetProgress = useRef(0);
  const startPos = useRef(new THREE.Vector3());
  const startTarget = useRef(new THREE.Vector3());
  const startZoom = useRef(clampedInitialZoom);

  const destPos = useRef(new THREE.Vector3(...DEFAULT_CAMERA_POS));
  const destTarget = useRef(new THREE.Vector3(...target));
  const destZoom = useRef(clampedInitialZoom);

  // Compute framing from region bounds when available
  const boundsFraming = useMemo(() => {
    if (!bounds || !Number.isFinite(bounds.minX) || !Number.isFinite(bounds.maxX)) {
      return null;
    }
    return computeProjectedBoundsFraming(
      bounds,
      size.width || 1200,
      size.height || 800,
      fixedTiltAngle,
      DEFAULT_AZIMUTH,
      1.05,
      safeMinZoom,
      safeMaxZoom
    );
  }, [
    bounds?.minX,
    bounds?.maxX,
    bounds?.minZ,
    bounds?.maxZ,
    size.width,
    size.height,
    fixedTiltAngle,
    safeMinZoom,
    safeMaxZoom,
  ]);

  // Orthographic zoom changes the visible ground footprint, not the camera's
  // distance from its target. Keep explicit navigation at least as far back as
  // world framing, with clearance for the widest allowed vertical viewport.
  const framedDistance = boundsFraming
    ? Math.hypot(
        boundsFraming.position[0] - boundsFraming.target[0],
        boundsFraming.position[1] - boundsFraming.target[1],
        boundsFraming.position[2] - boundsFraming.target[2]
      )
    : Math.hypot(...DEFAULT_CAMERA_POS);
  const widestHalfHeight = (size.height || 800) / (2 * safeMinZoom);
  const cosTilt = Math.max(Math.cos(fixedTiltAngle), 1e-5);
  const maxSceneY = Math.max(15, (verticalEnvelope?.maxY ?? 65) + 5);
  const navigationDistance = Math.max(
    framedDistance,
    widestHalfHeight * Math.tan(fixedTiltAngle) + maxSceneY / cosTilt + 4
  );

  // Prevent right-click browser context menu
  useEffect(() => {
    const canvas = gl.domElement;
    const preventContextMenu = (e: MouseEvent) => {
      e.preventDefault();
    };
    canvas.addEventListener('contextmenu', preventContextMenu);
    return () => {
      canvas.removeEventListener('contextmenu', preventContextMenu);
    };
  }, [gl]);

  // 1. Initial framing or explicit region change: fit to loaded region bounds
  useEffect(() => {
    if (!bounds || (explicitPose && explicitPose.signal > 0)) return;
    const key = `${bounds.minX.toFixed(1)},${bounds.maxX.toFixed(1)},${bounds.minZ.toFixed(1)},${bounds.maxZ.toFixed(1)}`;
    if (key !== lastBoundsKey.current && boundsFraming && controlsRef.current) {
      const isInitialLoad = lastBoundsKey.current === '';
      lastBoundsKey.current = key;

      isResetting.current = true;
      resetProgress.current = isInitialLoad ? 0.85 : 0;

      startPos.current.copy(camera.position);
      startTarget.current.copy(controlsRef.current.target);
      if ('zoom' in camera) {
        startZoom.current = clampCameraZoom(
          (camera as THREE.OrthographicCamera).zoom,
          safeMinZoom,
          safeMaxZoom
        );
      }

      destPos.current.set(...boundsFraming.position);
      destTarget.current.set(...boundsFraming.target);
      destZoom.current = clampCameraZoom(
        boundsFraming.zoom,
        safeMinZoom,
        safeMaxZoom
      );

      invalidate();
    }
  }, [boundsFraming, camera, invalidate, bounds, safeMinZoom, safeMaxZoom]);

  // 1b. Handle viewport resize smoothly without resetting camera pose
  useEffect(() => {
    if ('updateProjectionMatrix' in camera) {
      (camera as THREE.OrthographicCamera).updateProjectionMatrix();
      invalidate();
    }
  }, [size.width, size.height, camera, invalidate]);

  // 1c. Enforce zoom limit immediately whenever minZoom/maxZoom changes (e.g. mode/dataset switch)
  useEffect(() => {
    startZoom.current = clampCameraZoom(
      startZoom.current,
      safeMinZoom,
      safeMaxZoom
    );
    destZoom.current = clampCameraZoom(
      destZoom.current,
      safeMinZoom,
      safeMaxZoom
    );
    if ('zoom' in camera) {
      const ortho = camera as THREE.OrthographicCamera;
      const clamped = clampCameraZoom(ortho.zoom, safeMinZoom, safeMaxZoom);
      if (clamped !== ortho.zoom) {
        ortho.zoom = clamped;
        ortho.updateProjectionMatrix();
        controlsRef.current?.update();
        invalidate();
      }
    }
  }, [safeMinZoom, safeMaxZoom, camera, invalidate]);

  // 2. Handle explicit "Frame Region" signal
  useEffect(() => {
    if (frameRegionSignal > lastFrameRegionSignal.current && controlsRef.current) {
      lastFrameRegionSignal.current = frameRegionSignal;

      const framing = resolveCameraResetOrFrameTarget({
        boundsFraming,
        fallbackPosition: DEFAULT_CAMERA_POS,
        fallbackTarget: DEFAULT_CAMERA_TARGET,
        fallbackZoom: DEFAULT_INITIAL_ZOOM,
        minZoom: safeMinZoom,
        maxZoom: safeMaxZoom,
      });

      isResetting.current = true;
      resetProgress.current = 0;

      startPos.current.copy(camera.position);
      startTarget.current.copy(controlsRef.current.target);
      if ('zoom' in camera) {
        startZoom.current = clampCameraZoom(
          (camera as THREE.OrthographicCamera).zoom,
          safeMinZoom,
          safeMaxZoom
        );
      }

      destPos.current.set(...framing.position);
      destTarget.current.set(...framing.target);
      destZoom.current = framing.zoom;

      invalidate();
    } else {
      lastFrameRegionSignal.current = frameRegionSignal;
    }
  }, [frameRegionSignal, boundsFraming, camera, invalidate, safeMinZoom, safeMaxZoom]);

  // 3. Handle standard reset signal
  useEffect(() => {
    if (resetSignal > lastResetSignal.current && controlsRef.current) {
      lastResetSignal.current = resetSignal;
      isResetting.current = true;
      resetProgress.current = 0;

      startPos.current.copy(camera.position);
      startTarget.current.copy(controlsRef.current.target);

      if ('zoom' in camera) {
        startZoom.current = clampCameraZoom(
          (camera as THREE.OrthographicCamera).zoom,
          safeMinZoom,
          safeMaxZoom
        );
      }

      const framing = resolveCameraResetOrFrameTarget({
        boundsFraming,
        fallbackPosition: DEFAULT_CAMERA_POS,
        fallbackTarget: DEFAULT_CAMERA_TARGET,
        fallbackZoom: clampedInitialZoom,
        minZoom: safeMinZoom,
        maxZoom: safeMaxZoom,
      });

      destPos.current.set(...framing.position);
      destTarget.current.set(...framing.target);
      destZoom.current = framing.zoom;

      invalidate();
    } else {
      lastResetSignal.current = resetSignal;
    }
  }, [resetSignal, boundsFraming, camera, clampedInitialZoom, invalidate, safeMinZoom, safeMaxZoom]);

  // 4. Handle manual 45-degree rotation steps
  useEffect(() => {
    if (rotateStepSignal !== lastRotateStepSignal.current && controlsRef.current) {
      const step = rotateStepSignal > lastRotateStepSignal.current ? 1 : -1;
      lastRotateStepSignal.current = rotateStepSignal;

      const angle = (Math.PI / 4) * step;
      const cos = Math.cos(angle);
      const sin = Math.sin(angle);

      const targetVec = controlsRef.current.target;
      const dx = camera.position.x - targetVec.x;
      const dz = camera.position.z - targetVec.z;

      camera.position.x = targetVec.x + (dx * cos - dz * sin);
      camera.position.z = targetVec.z + (dx * sin + dz * cos);
      camera.lookAt(targetVec);

      controlsRef.current.update();
      invalidate();
    } else {
      lastRotateStepSignal.current = rotateStepSignal;
    }
  }, [rotateStepSignal, camera, invalidate]);

  // 4b. Handle discrete zoom in/out toolbar buttons clamped by active zoom policy
  useEffect(() => {
    if (zoomStepSignal !== lastZoomStepSignal.current && controlsRef.current) {
      const step = zoomStepSignal > lastZoomStepSignal.current ? 1 : -1;
      lastZoomStepSignal.current = zoomStepSignal;
      if ('zoom' in camera) {
        const ortho = camera as THREE.OrthographicCamera;
        const factor = step > 0 ? 1.35 : 1 / 1.35;
        const nextZoom = clampCameraZoom(ortho.zoom * factor, safeMinZoom, safeMaxZoom);
        if (isResetting.current) {
          destZoom.current = nextZoom;
        }
        ortho.zoom = nextZoom;
        ortho.updateProjectionMatrix();
        controlsRef.current.update();
        invalidate();
      }
    } else {
      lastZoomStepSignal.current = zoomStepSignal;
    }
  }, [zoomStepSignal, safeMinZoom, safeMaxZoom, camera, invalidate]);

  // 5. Handle explicit camera pose jump or smooth search fly-to
  useEffect(() => {
    if (
      explicitPose &&
      explicitPose.signal > lastExplicitPoseSignal.current &&
      controlsRef.current
    ) {
      lastExplicitPoseSignal.current = explicitPose.signal;

      const [tx, ty, tz] = explicitPose.target;
      const curTarget = controlsRef.current.target;
      const curAz = Math.atan2(
        camera.position.x - curTarget.x,
        camera.position.z - curTarget.z
      );
      const az =
        explicitPose.azimuthRad ??
        (Number.isFinite(curAz) ? curAz : DEFAULT_AZIMUTH);
      const dist = navigationDistance;
      const camX = tx + dist * Math.sin(fixedTiltAngle) * Math.sin(az);
      const camY = ty + dist * Math.cos(fixedTiltAngle);
      const camZ = tz + dist * Math.sin(fixedTiltAngle) * Math.cos(az);
      const targetZoom = clampCameraZoom(
        explicitPose.zoom,
        safeMinZoom,
        safeMaxZoom
      );

      if (explicitPose.animate) {
        isResetting.current = true;
        resetProgress.current = 0;
        startPos.current.copy(camera.position);
        startTarget.current.copy(controlsRef.current.target);
        if ('zoom' in camera) {
          startZoom.current = clampCameraZoom(
            (camera as THREE.OrthographicCamera).zoom,
            safeMinZoom,
            safeMaxZoom
          );
        }
        destPos.current.set(camX, camY, camZ);
        destTarget.current.set(tx, ty, tz);
        destZoom.current = targetZoom;
        invalidate();
        return;
      }

      isResetting.current = false;
      camera.position.set(camX, camY, camZ);
      controlsRef.current.target.set(tx, ty, tz);
      if ('zoom' in camera) {
        const ortho = camera as THREE.OrthographicCamera;
        ortho.zoom = targetZoom;
        ortho.updateProjectionMatrix();
      }
      camera.lookAt(tx, ty, tz);
      controlsRef.current.update();
      invalidate();
    }
  }, [explicitPose, fixedTiltAngle, safeMinZoom, safeMaxZoom, navigationDistance, camera, invalidate]);

  // 5b. Register imperative pose setter so automated benchmarks do not trigger React re-renders per frame
  useEffect(() => {
    if (!onRegisterImperativePoseSetter) return;

    const applyImperativePose = (
      poseTarget: [number, number, number],
      poseZoom: number,
      azimuthDeg?: number
    ) => {
      if (!controlsRef.current) return;
      isResetting.current = false;

      const [tx, ty, tz] = poseTarget;
      const az =
        typeof azimuthDeg === 'number' ? (azimuthDeg * Math.PI) / 180 : DEFAULT_AZIMUTH;
      const dist = navigationDistance;
      const camX = tx + dist * Math.sin(fixedTiltAngle) * Math.sin(az);
      const camY = ty + dist * Math.cos(fixedTiltAngle);
      const camZ = tz + dist * Math.sin(fixedTiltAngle) * Math.cos(az);

      camera.position.set(camX, camY, camZ);
      controlsRef.current.target.set(tx, ty, tz);
      if ('zoom' in camera) {
        const ortho = camera as THREE.OrthographicCamera;
        ortho.zoom = clampCameraZoom(poseZoom, safeMinZoom, safeMaxZoom);
        const { near, far } = computeSceneFrustumPlanes(
          bounds,
          [camX, camY, camZ],
          [tx, ty, tz],
          verticalEnvelope
        );
        ortho.near = near;
        ortho.far = far;
        ortho.updateProjectionMatrix();
      }
      camera.lookAt(tx, ty, tz);

      const prevDamping = controlsRef.current.enableDamping;
      controlsRef.current.enableDamping = false;
      controlsRef.current.update();
      controlsRef.current.enableDamping = prevDamping;

      invalidate();
    };

    onRegisterImperativePoseSetter(applyImperativePose);
    return () => {
      onRegisterImperativePoseSetter(null);
    };
  }, [
    onRegisterImperativePoseSetter,
    fixedTiltAngle,
    safeMinZoom,
    safeMaxZoom,
    bounds,
    verticalEnvelope,
    navigationDistance,
    camera,
    invalidate,
  ]);

  // 5c. Register zero-overhead camera pose reader for dual-map camera preservation (TKT-044)
  useEffect(() => {
    if (!onRegisterCameraPoseReader) return;
    const readPose = () => {
      const t = controlsRef.current?.target;
      const tx = t ? t.x : target[0];
      const ty = t ? t.y : target[1];
      const tz = t ? t.z : target[2];
      const dx = camera.position.x - tx;
      const dz = camera.position.z - tz;
      const rawDeg = (Math.atan2(dx, dz) * 180) / Math.PI;
      const azimuthDeg = Number((((rawDeg % 360) + 360) % 360).toFixed(2));
      const zoom =
        'zoom' in camera
          ? clampCameraZoom(
              (camera as THREE.OrthographicCamera).zoom,
              safeMinZoom,
              safeMaxZoom
            )
          : clampedInitialZoom;
      return {
        target: [tx, ty, tz] as [number, number, number],
        zoom,
        azimuthDeg,
        tiltRad: fixedTiltAngle,
      };
    };
    onRegisterCameraPoseReader(readPose);
    return () => {
      onRegisterCameraPoseReader(null);
    };
  }, [
    onRegisterCameraPoseReader,
    camera,
    target,
    safeMinZoom,
    safeMaxZoom,
    clampedInitialZoom,
    fixedTiltAngle,
  ]);

  // Frame loop
  useFrame((state, delta) => {
    if (!controlsRef.current) return;
    const prof = getGlobalStreamingProfiler();
    const profOn = prof.enabled;
    const tCamTotal0 = profOn ? performance.now() : 0;
    let controlsUpdateMs = 0;
    let frustumMs = 0;
    let orientationCallbackMs = 0;
    let targetXForProf: number | undefined;
    let targetZForProf: number | undefined;
    let zoomForProf: number | undefined;
    let azForProf: number | undefined;

    const activeCamera = state.camera;

    if (isResetting.current) {
      resetProgress.current += delta * 2.8;
      const t = Math.min(1.0, resetProgress.current);
      const ease = t * t * (3 - 2 * t);

      activeCamera.position.lerpVectors(startPos.current, destPos.current, ease);
      controlsRef.current.target.lerpVectors(startTarget.current, destTarget.current, ease);

      if ('zoom' in activeCamera) {
        const ortho = activeCamera as THREE.OrthographicCamera;
        ortho.zoom = interpolateClampedCameraZoom(
          startZoom.current,
          destZoom.current,
          ease,
          safeMinZoom,
          safeMaxZoom
        );
        ortho.updateProjectionMatrix();
      }

      if (t >= 1.0) {
        isResetting.current = false;
        if (onResetComplete) {
          onResetComplete();
        }
      }
    }

    const tCtrl0 = profOn ? performance.now() : 0;
    controlsRef.current.update();
    if (profOn) {
      controlsUpdateMs = performance.now() - tCtrl0;
    }

    if (
      'isOrthographicCamera' in activeCamera &&
      (activeCamera as THREE.OrthographicCamera).isOrthographicCamera
    ) {
      const ortho = activeCamera as THREE.OrthographicCamera;
      const tFrust0 = profOn ? performance.now() : 0;
      const clampedZoom = clampCameraZoom(ortho.zoom, safeMinZoom, safeMaxZoom);
      let projectionDirty = false;
      if (clampedZoom !== ortho.zoom) {
        ortho.zoom = clampedZoom;
        projectionDirty = true;
      }
      const t = controlsRef.current.target;
      const { near, far } = computeSceneFrustumPlanes(
        bounds,
        [ortho.position.x, ortho.position.y, ortho.position.z],
        [t.x, t.y, t.z],
        verticalEnvelope
      );
      if (Math.abs(ortho.near - near) > 0.5 || Math.abs(ortho.far - far) > 2.0) {
        ortho.near = near;
        ortho.far = far;
        projectionDirty = true;
      }
      if (projectionDirty) {
        ortho.updateProjectionMatrix();
      }
      if (profOn) {
        frustumMs = performance.now() - tFrust0;
        targetXForProf = t.x;
        targetZForProf = t.z;
        zoomForProf = ortho.zoom;
        const dxP = ortho.position.x - t.x;
        const dzP = ortho.position.z - t.z;
        azForProf = ((Math.round((Math.atan2(dxP, dzP) * 180) / Math.PI) % 360) + 360) % 360;
      }
      if (onOrientationChangeRef.current) {
        const dx = ortho.position.x - t.x;
        const dz = ortho.position.z - t.z;
        const rawDeg = (Math.atan2(dx, dz) * 180) / Math.PI;
        const normDeg = ((Math.round(rawDeg) % 360) + 360) % 360;
        const roundedZoom = Number(ortho.zoom.toFixed(2));
        if (
          Math.abs(roundedZoom - lastReportedZoomRef.current) >= 0.01 ||
          normDeg !== lastReportedAzimuthRef.current
        ) {
          lastReportedZoomRef.current = roundedZoom;
          lastReportedAzimuthRef.current = normDeg;
          const tCb0 = profOn ? performance.now() : 0;
          onOrientationChangeRef.current({ zoom: roundedZoom, azimuthDeg: normDeg });
          if (profOn) {
            orientationCallbackMs = performance.now() - tCb0;
          }
        }
      }
    }

    if (profOn) {
      prof.recordCameraUseFrame({
        totalMs: performance.now() - tCamTotal0,
        controlsUpdateMs,
        frustumMs,
        orientationCallbackMs,
        targetX: targetXForProf,
        targetZ: targetZForProf,
        zoom: zoomForProf,
        azimuthDeg: azForProf,
      });
    }
  });

  // When mounted with an explicit destination/saved camera pose (signal > 0), start the
  // OrthographicCamera and MapControls directly at that target on frame 0 so no intervening
  // tiles around (0, 0) are ever requested during distant destination handoffs.
  // Freeze the mount-time pose & frustum in a ref so later viewport resizes (e.g. toggling
  // a sidebar) or re-renders never cause R3F to overwrite the user's interactive camera pose.
  const initialMountSpecRef = useRef<{
    position: [number, number, number];
    target: [number, number, number];
    zoom: number;
    near: number;
    far: number;
  } | null>(null);
  if (initialMountSpecRef.current === null) {
    const mountPose =
      explicitPose && explicitPose.signal > 0
        ? (() => {
            const [tx, ty, tz] = explicitPose.target;
            const az =
              typeof explicitPose.azimuthRad === 'number' &&
              Number.isFinite(explicitPose.azimuthRad)
                ? explicitPose.azimuthRad
                : DEFAULT_AZIMUTH;
            const dist = navigationDistance;
            return {
              position: [
                tx + dist * Math.sin(fixedTiltAngle) * Math.sin(az),
                ty + dist * Math.cos(fixedTiltAngle),
                tz + dist * Math.sin(fixedTiltAngle) * Math.cos(az),
              ] as [number, number, number],
              target: [tx, ty, tz] as [number, number, number],
              zoom: clampCameraZoom(explicitPose.zoom, safeMinZoom, safeMaxZoom),
            };
          })()
        : {
            position: boundsFraming ? boundsFraming.position : DEFAULT_CAMERA_POS,
            target: boundsFraming ? boundsFraming.target : DEFAULT_CAMERA_TARGET,
            zoom: boundsFraming
              ? clampCameraZoom(boundsFraming.zoom, safeMinZoom, safeMaxZoom)
              : clampedInitialZoom,
          };
    const mountFrustum = computeSceneFrustumPlanes(
      bounds,
      mountPose.position,
      mountPose.target,
      verticalEnvelope
    );
    initialMountSpecRef.current = {
      position: mountPose.position,
      target: mountPose.target,
      zoom: mountPose.zoom,
      near: mountFrustum.near,
      far: mountFrustum.far,
    };
  }
  const initialMountPose = initialMountSpecRef.current;
  const initialFrustum = initialMountSpecRef.current;

  return (
    <>
      <OrthographicCamera
        makeDefault
        position={initialMountPose.position}
        zoom={initialMountPose.zoom}
        near={initialFrustum.near}
        far={initialFrustum.far}
      />
      <MapControls
        ref={controlsRef}
        makeDefault
        target={initialMountPose.target}
        enabled={controlsEnabled}
        minPolarAngle={fixedTiltAngle}
        maxPolarAngle={fixedTiltAngle}
        minZoom={safeMinZoom}
        maxZoom={safeMaxZoom}
        enableDamping
        dampingFactor={0.12}
        screenSpacePanning={false}
        mouseButtons={{
          LEFT: THREE.MOUSE.PAN,
          MIDDLE: THREE.MOUSE.DOLLY,
          RIGHT: THREE.MOUSE.ROTATE,
        }}
        enableRotate={controlsEnabled}
        enableZoom
        enablePan={controlsEnabled}
      />
    </>
  );
};
