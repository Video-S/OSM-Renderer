import * as THREE from 'three';
import type { MapStyleTheme, RoadClass } from '../../types/MapFeature';
import { MAP_THEMES, getBuildingFinish, getLandmarkWallColor } from '../../styles/mapThemes';
import {
  DEPTH_OFFSET_CONFIG,
  getLanduseElevationAndOffset,
  isNonVehicularRoadClass,
} from '../ElevationPolicy';
import {
  configureProceduralRailMaterial,
  configureProceduralSleeperMaterial,
  type ProceduralRailwayMaterialControl,
} from '../infrastructure/rendering/InfrastructureShaderChunks';
import { CANONICAL_PHYSICAL_SURFACES } from '../LocalLandWaterSemantics';

interface RegisteredMaterialEntry {
  slotKey: string;
  material: THREE.MeshStandardMaterial;
  applyTheme: (theme: MapStyleTheme) => void;
}

const KNOWN_BARRIER_KEYS = [
  'hedge',
  'wall',
  'city_wall',
  'retaining_wall',
  'fence',
  'wood_fence',
  'guard_rail',
  'kerb',
  'ditch',
  'cliff',
] as const;
const KNOWN_FURNITURE_STYLES = [
  'wood',
  'metal',
  'lamp',
  'stone',
  'transit',
  'signal',
  'marking',
  'entrance',
] as const;

export class ThemeMaterialRegistry {
  private entries = new Map<string, RegisteredMaterialEntry>();
  private railwayShaderControls: ProceduralRailwayMaterialControl[] = [];
  private activeTheme: MapStyleTheme;
  private currentCameraZoom: number;
  private currentWireframe = false;
  private isDisposed = false;

  constructor(
    initialTheme: MapStyleTheme = MAP_THEMES.tactical,
    initialCameraZoom = 1.0
  ) {
    this.activeTheme = initialTheme;
    this.currentCameraZoom = initialCameraZoom;
    this.preRegisterKnownMaterials();
  }

  get theme(): MapStyleTheme {
    return this.activeTheme;
  }

  get cameraZoom(): number {
    return this.currentCameraZoom;
  }

  get materialCount(): number {
    return this.entries.size;
  }

  get disposed(): boolean {
    return this.isDisposed;
  }

  getAllSlotKeys(): string[] {
    return Array.from(this.entries.keys());
  }

  hasMaterial(slotKey: string): boolean {
    return this.entries.has(slotKey);
  }

  getMaterial(slotKey: string): THREE.MeshStandardMaterial {
    if (this.isDisposed) {
      throw new Error(`ThemeMaterialRegistry has been disposed (requested slot "${slotKey}")`);
    }
    const existing = this.entries.get(slotKey);
    if (existing) {
      return existing.material;
    }
    const created = this.createEntryForSlotKey(slotKey);
    created.material.wireframe = this.currentWireframe;
    this.entries.set(slotKey, created);
    return created.material;
  }

  getMaterials(slotKeys: readonly string[]): THREE.MeshStandardMaterial | THREE.MeshStandardMaterial[] {
    if (slotKeys.length === 1) {
      return this.getMaterial(slotKeys[0]);
    }
    return slotKeys.map((k) => this.getMaterial(k));
  }

  applyTheme(newTheme: MapStyleTheme): void {
    if (this.isDisposed) return;
    this.activeTheme = newTheme;
    for (const entry of this.entries.values()) {
      entry.applyTheme(newTheme);
    }
    for (const ctrl of this.railwayShaderControls) {
      ctrl.updateThemeColors(newTheme);
    }
  }

  setCameraZoom(zoom: number): void {
    if (this.isDisposed) return;
    if (Math.abs(zoom - this.currentCameraZoom) < 1e-6 && this.railwayShaderControls.length === 0) {
      return;
    }
    this.currentCameraZoom = zoom;
    for (const ctrl of this.railwayShaderControls) {
      ctrl.updateZoom(zoom);
    }
  }

  setWireframe(enabled: boolean): void {
    if (this.isDisposed) return;
    this.currentWireframe = enabled;
    for (const entry of this.entries.values()) {
      entry.material.wireframe = enabled;
    }
  }

  dispose(): void {
    if (this.isDisposed) return;
    this.isDisposed = true;
    for (const entry of this.entries.values()) {
      entry.material.dispose();
    }
    this.entries.clear();
    this.railwayShaderControls = [];
  }

  private preRegisterKnownMaterials(): void {
    const fixedSlots: string[] = [
      'ground',
      'water',
      'water:intermittent',
      'parking_markings',
      'pitch_markings',
      'bridge_substructure',
      'bridge_parapets',
      'tunnel_portals',
      'tunnel_mouths',
      'tunnel_traces',
      'tunnel_underground_roads',
      'barrier_underground_wall',
      'foliage:trunk',
      'foliage:broadleaved',
      'foliage:needleleaved',
      'landmark_point',
      'building:roof:default',
      'building:wall:default',
      'building:wall:landmark',
      'railway:ballast',
      'railway:sleepers_uv',
      'railway:rails_uv',
      'railway:sleepers_3d',
      'railway:rails_3d',
      'railway:bridge_substructure',
      'railway:bridge_parapets',
      'railway:tunnel_portals',
      'railway:tunnel_traces',
      'railway:tunnel_ug_ballast',
      'railway:tunnel_ug_sleepers',
      'railway:tunnel_ug_rails',
    ];

    for (const key of fixedSlots) {
      this.getMaterial(key);
    }
    for (const bKey of KNOWN_BARRIER_KEYS) {
      this.getMaterial(`barrier:${bKey}`);
    }
    for (const fStyle of KNOWN_FURNITURE_STYLES) {
      this.getMaterial(`furniture:${fStyle}`);
    }

    const themeRef = this.activeTheme;
    for (const roadClass of Object.keys(themeRef.roadColors)) {
      this.getMaterial(`road:${roadClass}`);
    }
    for (const luSubtype of Object.keys(themeRef.landuseColors)) {
      this.getMaterial(`landuse:${luSubtype}`);
    }
    for (const terrainSubtype of Object.keys(themeRef.terrainColors ?? {})) {
      this.getMaterial(`park:${terrainSubtype}`);
    }
    for (const surfaceKey of CANONICAL_PHYSICAL_SURFACES) {
      this.getMaterial(`landuse:surface_${surfaceKey}`);
      this.getMaterial(`park:surface_${surfaceKey}`);
    }
    for (const archKey of Object.keys(themeRef.buildingArchetypeColors ?? {})) {
      this.getMaterial(`building:roof:arch_${archKey}`);
      this.getMaterial(`building:wall:arch_${archKey}`);
    }
  }

  private createEntryForSlotKey(slotKey: string): RegisteredMaterialEntry {
    const theme = this.activeTheme;

    if (slotKey === 'ground') {
      const mat = new THREE.MeshStandardMaterial({
        color: theme.groundColor,
        roughness: 0.95,
        metalness: 0.05,
      });
      return {
        slotKey,
        material: mat,
        applyTheme: (t) => mat.color.set(t.groundColor),
      };
    }

    if (slotKey === 'water') {
      const mat = new THREE.MeshStandardMaterial({
        color: theme.waterColor,
        roughness: 0.15,
        metalness: 0.45,
        side: THREE.DoubleSide,
        ...DEPTH_OFFSET_CONFIG.water,
      });
      return {
        slotKey,
        material: mat,
        applyTheme: (t) => mat.color.set(t.waterColor),
      };
    }

    if (slotKey === 'water:intermittent') {
      const resolveColor = (t: MapStyleTheme) => t.intermittentWaterColor || t.waterColor;
      const mat = new THREE.MeshStandardMaterial({
        color: resolveColor(theme),
        roughness: 0.38,
        metalness: 0.2,
        side: THREE.DoubleSide,
        ...DEPTH_OFFSET_CONFIG.water,
      });
      return {
        slotKey,
        material: mat,
        applyTheme: (t) => mat.color.set(resolveColor(t)),
      };
    }

    if (slotKey === 'parking_markings') {
      const resolveColor = (t: MapStyleTheme) =>
        t.id === 'daylight' ? '#f8fafc' : t.id === 'blueprint' ? '#48cae4' : '#94a3b8';
      const mat = new THREE.MeshStandardMaterial({
        color: resolveColor(theme),
        roughness: 0.5,
        metalness: 0.1,
        side: THREE.DoubleSide,
        ...DEPTH_OFFSET_CONFIG.parkingMarkings,
      });
      return {
        slotKey,
        material: mat,
        applyTheme: (t) => mat.color.set(resolveColor(t)),
      };
    }

    if (slotKey === 'pitch_markings') {
      const resolveColor = (t: MapStyleTheme) =>
        t.id === 'blueprint' ? '#90e0ef' : '#e2e8f0';
      const mat = new THREE.MeshStandardMaterial({
        color: resolveColor(theme),
        roughness: 0.55,
        metalness: 0.05,
        side: THREE.DoubleSide,
        ...DEPTH_OFFSET_CONFIG.pitchMarkings,
      });
      return {
        slotKey,
        material: mat,
        applyTheme: (t) => mat.color.set(resolveColor(t)),
      };
    }

    if (slotKey.startsWith('landuse:')) {
      const subtype = slotKey.slice('landuse:'.length);
      const isSurfaceOverride = subtype.startsWith('surface_');
      const surfaceKey = isSurfaceOverride ? subtype.slice('surface_'.length) : undefined;
      const tierInfo = getLanduseElevationAndOffset(subtype);
      const resolveColor = (t: MapStyleTheme) =>
        (surfaceKey ? t.surfaceColors?.[surfaceKey] : undefined) ||
        t.landuseColors[subtype] ||
        t.landuseColors.landuse ||
        '#0f172a';
      const roughness = surfaceKey
        ? surfaceKey === 'asphalt' || surfaceKey === 'concrete' || surfaceKey === 'paving_stones'
          ? 0.82
          : surfaceKey === 'grass' || surfaceKey === 'artificial_turf'
            ? 0.84
            : 0.9
        : subtype === 'parking' || subtype === 'parking_space' || subtype === 'plaza'
          ? 0.82
          : 0.9;
      const mat = new THREE.MeshStandardMaterial({
        color: resolveColor(theme),
        roughness,
        metalness: 0.05,
        side: THREE.DoubleSide,
        ...tierInfo.depthOffset,
      });
      return {
        slotKey,
        material: mat,
        applyTheme: (t) => mat.color.set(resolveColor(t)),
      };
    }

    if (slotKey.startsWith('park:')) {
      const subtype = slotKey.slice('park:'.length);
      const isSurfaceOverride = subtype.startsWith('surface_');
      const surfaceKey = isSurfaceOverride ? subtype.slice('surface_'.length) : undefined;
      const resolveColor = (t: MapStyleTheme) =>
        (surfaceKey ? t.surfaceColors?.[surfaceKey] : undefined) ||
        t.terrainColors?.[subtype] ||
        t.parkColor;
      const roughness = surfaceKey
        ? surfaceKey === 'asphalt' || surfaceKey === 'concrete' || surfaceKey === 'paving_stones'
          ? 0.82
          : surfaceKey === 'grass' || surfaceKey === 'artificial_turf'
            ? 0.84
            : 0.9
        : 0.78;
      const mat = new THREE.MeshStandardMaterial({
        color: resolveColor(theme),
        roughness,
        metalness: 0.05,
        side: THREE.DoubleSide,
        ...DEPTH_OFFSET_CONFIG.parks,
      });
      return {
        slotKey,
        material: mat,
        applyTheme: (t) => mat.color.set(resolveColor(t)),
      };
    }

    if (slotKey.startsWith('road:')) {
      const roadClass = slotKey.slice('road:'.length) as RoadClass;
      const isPath = isNonVehicularRoadClass(roadClass);
      const depthConfig = isPath ? DEPTH_OFFSET_CONFIG.paths : DEPTH_OFFSET_CONFIG.roads;
      const resolveColor = (t: MapStyleTheme) => t.roadColors[roadClass] || '#64748b';
      const mat = new THREE.MeshStandardMaterial({
        color: resolveColor(theme),
        roughness: 0.8,
        metalness: 0.1,
        side: THREE.DoubleSide,
        ...depthConfig,
      });
      return {
        slotKey,
        material: mat,
        applyTheme: (t) => mat.color.set(resolveColor(t)),
      };
    }

    if (slotKey === 'bridge_substructure') {
      const resolveColor = (t: MapStyleTheme) =>
        t.id === 'daylight' ? '#64748b' : t.id === 'blueprint' ? '#0077b6' : '#334155';
      const mat = new THREE.MeshStandardMaterial({
        color: resolveColor(theme),
        roughness: 0.78,
        metalness: 0.18,
        side: THREE.DoubleSide,
      });
      return {
        slotKey,
        material: mat,
        applyTheme: (t) => mat.color.set(resolveColor(t)),
      };
    }

    if (slotKey === 'bridge_parapets') {
      const resolveColor = (t: MapStyleTheme) =>
        t.id === 'daylight' ? '#94a3b8' : t.id === 'blueprint' ? '#48cae4' : '#64748b';
      const mat = new THREE.MeshStandardMaterial({
        color: resolveColor(theme),
        roughness: 0.55,
        metalness: 0.3,
        side: THREE.DoubleSide,
        ...DEPTH_OFFSET_CONFIG.roads,
      });
      return {
        slotKey,
        material: mat,
        applyTheme: (t) => mat.color.set(resolveColor(t)),
      };
    }

    if (slotKey === 'tunnel_portals') {
      const resolveColor = (t: MapStyleTheme) =>
        t.id === 'daylight' ? '#94a3b8' : t.id === 'blueprint' ? '#0096c7' : '#475569';
      const mat = new THREE.MeshStandardMaterial({
        color: resolveColor(theme),
        roughness: 0.65,
        metalness: 0.25,
        side: THREE.DoubleSide,
        ...DEPTH_OFFSET_CONFIG.roads,
      });
      return {
        slotKey,
        material: mat,
        applyTheme: (t) => mat.color.set(resolveColor(t)),
      };
    }

    if (slotKey === 'tunnel_mouths') {
      const mat = new THREE.MeshStandardMaterial({
        color: '#070a12',
        roughness: 0.95,
        metalness: 0.05,
        side: THREE.DoubleSide,
        ...DEPTH_OFFSET_CONFIG.railways,
      });
      return {
        slotKey,
        material: mat,
        applyTheme: () => mat.color.set('#070a12'),
      };
    }

    if (slotKey === 'tunnel_traces') {
      const resolveColor = (t: MapStyleTheme) =>
        t.id === 'daylight' ? '#475569' : t.id === 'blueprint' ? '#00b4d8' : '#38bdf8';
      const mat = new THREE.MeshStandardMaterial({
        color: resolveColor(theme),
        roughness: 0.6,
        metalness: 0.2,
        transparent: true,
        opacity: 0.55,
        side: THREE.DoubleSide,
        ...DEPTH_OFFSET_CONFIG.railways,
      });
      return {
        slotKey,
        material: mat,
        applyTheme: (t) => mat.color.set(resolveColor(t)),
      };
    }

    if (slotKey === 'tunnel_underground_roads') {
      const resolveColor = (t: MapStyleTheme) =>
        t.id === 'daylight' ? '#475569' : t.id === 'blueprint' ? '#0077b6' : '#334155';
      const mat = new THREE.MeshStandardMaterial({
        color: resolveColor(theme),
        roughness: 0.85,
        metalness: 0.1,
        side: THREE.DoubleSide,
        ...DEPTH_OFFSET_CONFIG.roads,
      });
      return {
        slotKey,
        material: mat,
        applyTheme: (t) => mat.color.set(resolveColor(t)),
      };
    }

    if (slotKey === 'barrier_underground_wall') {
      const resolveColor = (t: MapStyleTheme) =>
        (t.barrierColors as Record<string, string> | undefined)?.wall || '#475569';
      const mat = new THREE.MeshStandardMaterial({
        color: resolveColor(theme),
        roughness: 0.82,
        metalness: 0.1,
        side: THREE.DoubleSide,
      });
      return {
        slotKey,
        material: mat,
        applyTheme: (t) => mat.color.set(resolveColor(t)),
      };
    }

    if (slotKey.startsWith('barrier:')) {
      const bKey = slotKey.slice('barrier:'.length);
      const resolveColor = (t: MapStyleTheme) =>
        (t.barrierColors as Record<string, string> | undefined)?.[bKey] ||
        (bKey === 'hedge' ? '#15803d' : '#64748b');
      const isMetallicBarrier = bKey === 'guard_rail' || bKey === 'fence';
      const mat = new THREE.MeshStandardMaterial({
        color: resolveColor(theme),
        roughness: bKey === 'hedge' ? 0.85 : isMetallicBarrier ? 0.5 : 0.78,
        metalness: isMetallicBarrier ? 0.45 : 0.08,
        side: THREE.DoubleSide,
      });
      return {
        slotKey,
        material: mat,
        applyTheme: (t) => mat.color.set(resolveColor(t)),
      };
    }

    if (slotKey === 'foliage:trunk') {
      const resolveColor = (t: MapStyleTheme) => t.foliageColors?.trunk || '#451a03';
      const mat = new THREE.MeshStandardMaterial({
        color: resolveColor(theme),
        roughness: 0.9,
        metalness: 0.05,
      });
      return {
        slotKey,
        material: mat,
        applyTheme: (t) => mat.color.set(resolveColor(t)),
      };
    }

    if (slotKey === 'foliage:broadleaved') {
      const resolveColor = (t: MapStyleTheme) => t.foliageColors?.broadleaved || '#16a34a';
      const mat = new THREE.MeshStandardMaterial({
        color: resolveColor(theme),
        roughness: 0.78,
        metalness: 0.05,
      });
      return {
        slotKey,
        material: mat,
        applyTheme: (t) => mat.color.set(resolveColor(t)),
      };
    }

    if (slotKey === 'foliage:needleleaved') {
      const resolveColor = (t: MapStyleTheme) => t.foliageColors?.needleleaved || '#15803d';
      const mat = new THREE.MeshStandardMaterial({
        color: resolveColor(theme),
        roughness: 0.75,
        metalness: 0.05,
      });
      return {
        slotKey,
        material: mat,
        applyTheme: (t) => mat.color.set(resolveColor(t)),
      };
    }

    if (slotKey === 'landmark_point') {
      const resolveColor = (t: MapStyleTheme) => (t.id === 'tactical' ? '#38bdf8' : '#f59e0b');
      const mat = new THREE.MeshStandardMaterial({
        color: resolveColor(theme),
        roughness: 0.35,
        metalness: 0.65,
      });
      return {
        slotKey,
        material: mat,
        applyTheme: (t) => mat.color.set(resolveColor(t)),
      };
    }

    if (slotKey.startsWith('furniture:')) {
      const styleGroup = slotKey.slice('furniture:'.length);
      const resolveColor = (t: MapStyleTheme) => {
        if (styleGroup === 'wood') {
          if (t.id === 'blueprint') return '#48cae4';
          return t.foliageColors?.trunk ?? '#b45309';
        }
        if (styleGroup === 'metal') return t.id === 'daylight' ? '#475569' : '#8b95a1';
        if (styleGroup === 'lamp') return t.id === 'daylight' ? '#334155' : t.id.startsWith('natural_') ? '#5a636a' : '#fde047';
        if (styleGroup === 'transit') return t.id === 'blueprint' ? '#90e0ef' : t.id.startsWith('natural_') ? '#2f658d' : '#0284c7';
        if (styleGroup === 'signal') return t.id === 'blueprint' ? '#caf0f8' : t.id.startsWith('natural_') ? '#475259' : '#334155';
        if (styleGroup === 'marking') return t.id === 'blueprint' ? '#caf0f8' : '#e2e8f0';
        if (styleGroup === 'entrance') return t.id === 'blueprint' ? '#48cae4' : t.id.startsWith('natural_') ? '#5c4b3c' : '#78350f';
        return t.id === 'daylight' ? '#94a3b8' : t.id.startsWith('natural_') ? '#8d8b85' : '#38bdf8';
      };
      const roughness =
        styleGroup === 'wood' || styleGroup === 'entrance'
          ? 0.75
          : styleGroup === 'marking'
            ? 0.85
            : styleGroup === 'metal' || styleGroup === 'transit' || styleGroup === 'signal'
              ? 0.42
              : styleGroup === 'lamp'
                ? 0.35
                : 0.55;
      const metalness =
        styleGroup === 'wood' || styleGroup === 'entrance' || styleGroup === 'marking'
          ? 0.08
          : styleGroup === 'metal' || styleGroup === 'transit' || styleGroup === 'signal'
            ? 0.62
            : styleGroup === 'lamp'
              ? 0.55
              : 0.2;
      const mat = new THREE.MeshStandardMaterial({
        color: resolveColor(theme),
        roughness,
        metalness,
        polygonOffset: styleGroup === 'marking',
        polygonOffsetFactor: styleGroup === 'marking' ? -2 : 0,
        polygonOffsetUnits: styleGroup === 'marking' ? -2 : 0,
      });
      return {
        slotKey,
        material: mat,
        applyTheme: (t) => mat.color.set(resolveColor(t)),
      };
    }

    if (slotKey.startsWith('building:colour:')) {
      const [, , surface, color] = slotKey.split(':');
      const finish = (t: typeof theme) => getBuildingFinish(t, surface === 'roof' ? 'roof' : 'wall');
      const mat = new THREE.MeshStandardMaterial({color, ...finish(theme)});
      return {slotKey, material:mat, applyTheme:t=>{ Object.assign(mat,finish(t)); }};
    }
    if (slotKey === 'building:wall:default') {
      const mat = new THREE.MeshStandardMaterial({
        color: theme.buildingWallColor,
        ...getBuildingFinish(theme, 'wall'),
      });
      return {
        slotKey,
        material: mat,
        applyTheme: (t) => {
          mat.color.set(t.buildingWallColor);
          Object.assign(mat, getBuildingFinish(t, 'wall'));
        },
      };
    }

    if (slotKey === 'building:roof:default') {
      const mat = new THREE.MeshStandardMaterial({
        color: theme.buildingRoofColor,
        ...getBuildingFinish(theme, 'roof'),
      });
      return {
        slotKey,
        material: mat,
        applyTheme: (t) => {
          mat.color.set(t.buildingRoofColor);
          Object.assign(mat, getBuildingFinish(t, 'roof'));
        },
      };
    }

    if (slotKey === 'building:wall:landmark') {
      const mat = new THREE.MeshStandardMaterial({
        color: getLandmarkWallColor(theme),
        ...getBuildingFinish(theme, 'wall', 'landmark'),
      });
      return {
        slotKey,
        material: mat,
        applyTheme: (t) => {
          mat.color.set(getLandmarkWallColor(t));
          Object.assign(mat, getBuildingFinish(t, 'wall', 'landmark'));
        },
      };
    }

    if (slotKey.startsWith('building:wall:arch_') || slotKey.startsWith('building:roof:arch_')) {
      const isRoof = slotKey.startsWith('building:roof:arch_');
      const archKey = slotKey.slice(isRoof ? 'building:roof:arch_'.length : 'building:wall:arch_'.length);
      const resolveColor = (t: MapStyleTheme) => {
        const entry = (t.buildingArchetypeColors as Record<string, { wall: string; roof: string }> | undefined)?.[archKey];
        if (entry) return isRoof ? entry.roof : entry.wall;
        return isRoof ? t.buildingRoofColor : t.buildingWallColor;
      };
      const mat = new THREE.MeshStandardMaterial({
        color: resolveColor(theme),
        ...getBuildingFinish(theme, isRoof ? 'roof' : 'wall', 'archetype'),
      });
      return {
        slotKey,
        material: mat,
        applyTheme: (t) => {
          mat.color.set(resolveColor(t));
          Object.assign(mat, getBuildingFinish(t, isRoof ? 'roof' : 'wall', 'archetype'));
        },
      };
    }

    if (slotKey === 'railway:ballast') {
      const mat = new THREE.MeshStandardMaterial({
        color: theme.railwayColors.ballast,
        roughness: 0.92,
        metalness: 0.08,
        side: THREE.FrontSide,
        depthFunc: THREE.LessEqualDepth,
        stencilWrite: true,
        stencilRef: 14,
        stencilFunc: THREE.NotEqualStencilFunc,
        stencilZPass: THREE.ReplaceStencilOp,
        ...DEPTH_OFFSET_CONFIG.railways,
      });
      return {
        slotKey,
        material: mat,
        applyTheme: (t) => mat.color.set(t.railwayColors.ballast),
      };
    }

    if (slotKey === 'railway:sleepers_uv') {
      const mat = new THREE.MeshStandardMaterial({
        color: '#ffffff',
        roughness: 0.88,
        metalness: 0.06,
        side: THREE.FrontSide,
        depthFunc: THREE.LessEqualDepth,
        stencilWrite: true,
        stencilRef: 15,
        stencilFunc: THREE.NotEqualStencilFunc,
        stencilZPass: THREE.ReplaceStencilOp,
        ...DEPTH_OFFSET_CONFIG.railwaySleepers,
      });
      const ctrl = configureProceduralSleeperMaterial(mat, theme, this.currentCameraZoom);
      this.railwayShaderControls.push(ctrl);
      return {
        slotKey,
        material: mat,
        applyTheme: () => {
          // Handled via railwayShaderControls.updateThemeColors
        },
      };
    }

    if (slotKey === 'railway:rails_uv') {
      const mat = new THREE.MeshStandardMaterial({
        color: '#ffffff',
        roughness: 0.72,
        metalness: 0.22,
        side: THREE.FrontSide,
        depthFunc: THREE.LessEqualDepth,
        stencilWrite: true,
        stencilRef: 16,
        stencilFunc: THREE.NotEqualStencilFunc,
        stencilZPass: THREE.ReplaceStencilOp,
        ...DEPTH_OFFSET_CONFIG.railwayRails,
      });
      const ctrl = configureProceduralRailMaterial(mat, theme, this.currentCameraZoom);
      this.railwayShaderControls.push(ctrl);
      return {
        slotKey,
        material: mat,
        applyTheme: () => {
          // Handled via railwayShaderControls.updateThemeColors
        },
      };
    }

    if (slotKey === 'railway:sleepers_3d') {
      const resolveColor = (t: MapStyleTheme) => t.railwayColors.sleeper || '#64748b';
      const mat = new THREE.MeshStandardMaterial({
        color: resolveColor(theme),
        roughness: 0.86,
        metalness: 0.08,
        side: THREE.FrontSide,
        ...DEPTH_OFFSET_CONFIG.railwaySleepers,
      });
      return {
        slotKey,
        material: mat,
        applyTheme: (t) => mat.color.set(resolveColor(t)),
      };
    }

    if (slotKey === 'railway:rails_3d') {
      const mat = new THREE.MeshStandardMaterial({
        color: theme.railwayColors.rail,
        roughness: 0.65,
        metalness: 0.28,
        side: THREE.FrontSide,
        stencilWrite: true,
        stencilRef: 16,
        stencilFunc: THREE.NotEqualStencilFunc,
        stencilZPass: THREE.ReplaceStencilOp,
        ...DEPTH_OFFSET_CONFIG.railwayRails,
      });
      return {
        slotKey,
        material: mat,
        applyTheme: (t) => mat.color.set(t.railwayColors.rail),
      };
    }

    if (slotKey === 'railway:bridge_substructure') {
      const resolveColor = (t: MapStyleTheme) =>
        t.id === 'daylight' ? '#64748b' : t.id === 'blueprint' ? '#0077b6' : '#334155';
      const mat = new THREE.MeshStandardMaterial({
        color: resolveColor(theme),
        roughness: 0.85,
        metalness: 0.15,
      });
      return {
        slotKey,
        material: mat,
        applyTheme: (t) => mat.color.set(resolveColor(t)),
      };
    }

    if (slotKey === 'railway:bridge_parapets') {
      const resolveColor = (t: MapStyleTheme) =>
        t.id === 'daylight' ? '#94a3b8' : t.id === 'blueprint' ? '#48cae4' : '#64748b';
      const mat = new THREE.MeshStandardMaterial({
        color: resolveColor(theme),
        roughness: 0.75,
        metalness: 0.2,
      });
      return {
        slotKey,
        material: mat,
        applyTheme: (t) => mat.color.set(resolveColor(t)),
      };
    }

    if (slotKey === 'railway:tunnel_portals') {
      const resolveColor = (t: MapStyleTheme) =>
        t.id === 'daylight' ? '#94a3b8' : t.id === 'blueprint' ? '#0096c7' : '#475569';
      const mat = new THREE.MeshStandardMaterial({
        color: resolveColor(theme),
        roughness: 0.85,
      });
      return {
        slotKey,
        material: mat,
        applyTheme: (t) => mat.color.set(resolveColor(t)),
      };
    }

    if (slotKey === 'railway:tunnel_traces') {
      const resolveColor = (t: MapStyleTheme) =>
        t.id === 'daylight' ? '#475569' : t.id === 'blueprint' ? '#00b4d8' : '#38bdf8';
      const mat = new THREE.MeshStandardMaterial({
        color: resolveColor(theme),
        roughness: 0.9,
      });
      return {
        slotKey,
        material: mat,
        applyTheme: (t) => mat.color.set(resolveColor(t)),
      };
    }

    if (slotKey === 'railway:tunnel_ug_ballast') {
      const mat = new THREE.MeshStandardMaterial({
        color: theme.railwayColors.ballast,
        roughness: 0.92,
        metalness: 0.08,
        side: THREE.DoubleSide,
      });
      return {
        slotKey,
        material: mat,
        applyTheme: (t) => mat.color.set(t.railwayColors.ballast),
      };
    }

    if (slotKey === 'railway:tunnel_ug_sleepers') {
      const resolveColor = (t: MapStyleTheme) => t.railwayColors.sleeper || '#64748b';
      const mat = new THREE.MeshStandardMaterial({
        color: resolveColor(theme),
        roughness: 0.88,
        metalness: 0.08,
        side: THREE.DoubleSide,
      });
      return {
        slotKey,
        material: mat,
        applyTheme: (t) => mat.color.set(resolveColor(t)),
      };
    }

    if (slotKey === 'railway:tunnel_ug_rails') {
      const mat = new THREE.MeshStandardMaterial({
        color: theme.railwayColors.rail,
        roughness: 0.65,
        metalness: 0.28,
        side: THREE.DoubleSide,
      });
      return {
        slotKey,
        material: mat,
        applyTheme: (t) => mat.color.set(t.railwayColors.rail),
      };
    }

    // Fallback material
    const fallback = new THREE.MeshStandardMaterial({
      color: theme.groundColor,
      roughness: 0.85,
      metalness: 0.1,
    });
    return {
      slotKey,
      material: fallback,
      applyTheme: (t) => fallback.color.set(t.groundColor),
    };
  }
}
