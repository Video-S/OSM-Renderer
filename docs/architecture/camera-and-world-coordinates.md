# Camera and World Coordinates

## 1. Geographic Coordinate System & Projection

The map viewer transforms spherical geographic coordinates from the **WGS84** datum (EPSG:4326) into a local Euclidean metric space via `src/world/WorldCoordinates.ts`.

### Projection Model
- **Local Equirectangular Tangent Projection**: The local coordinate system is anchored at the dataset's geographic centroid `(originLon, originLat)`.
- **Projection Formula**:
  $$x = R_{\text{WGS84}} \cdot (\text{lon} - \text{originLon}) \cdot \frac{\pi}{180} \cdot \cos\left(\text{originLat} \cdot \frac{\pi}{180}\right)$$
  $$z = -R_{\text{WGS84}} \cdot (\text{lat} - \text{originLat}) \cdot \frac{\pi}{180}$$
  where the WGS84 equatorial radius $R_{\text{WGS84}} = 6,378,137.0\text{ m}$.
- **Inverse Projection (`unprojectToGeo`)**:
  $$\text{lon} = \text{originLon} + \frac{x}{R_{\text{WGS84}} \cdot \cos\left(\text{originLat} \cdot \frac{\pi}{180}\right)} \cdot \frac{180}{\pi}$$
  $$\text{lat} = \text{originLat} - \frac{z}{R_{\text{WGS84}}} \cdot \frac{180}{\pi}$$

---

## 2. World-Space Units and Axes

The 3D WebGL world space uses a right-handed Cartesian coordinate system:

- **Unit Scale**: `1 unit = 1.0 meter` (strictly physical metric scale).
- **`+X` Axis**: Points **East**.
- **`+Y` Axis**: Points **Up** (vertical physical elevation above ground).
- **`+Z` Axis**: Points **South**. Consequently, **North** is aligned with `-Z`.

---

## 3. Region Bounds vs. Camera Movement

There is an important architectural distinction between **geometry boundary clipping** and **camera navigation**:

1. **Geometry Boundary Clipping**:
   - Features ingested from GeoJSON or Overpass are clipped against an intentional axis-aligned bounding box `[-clipRadius, +clipRadius]` in meters.
   - This ensures that road ribbons, polygon fills, and building footprints terminate cleanly without ragged jagged edges bleeding indefinitely across the canvas.
2. **Camera Navigation**:
   - The camera is **not** physically locked inside the clip box.
   - Users are free to pan, zoom, and rotate around the framed urban district.
   - Clicking **"Reset / Frame Region"** reframes the orthographic camera to snugly fit the loaded geographic bounding box.

---

## 4. Orthographic Isometric Camera Configuration

The viewer uses an **Orthographic Camera** to provide an architectural isometric projection free of perspective distortion:

- **Default Azimuth Angle**: $45^\circ$ (`DEFAULT_AZIMUTH = Math.PI / 4`).
- **Default Polar Tilt Angle**: $\sim 55.4^\circ$ (`DEFAULT_TILT_ANGLE = Math.PI / 3.25`), providing the classic isometric viewing angle where vertical extrusions and horizontal roads balance visual presence.
- **Default Initial Zoom**: `DEFAULT_INITIAL_ZOOM = 0.85`.
- **Near & Far Frustum Planes (`computeSceneFrustumPlanes`)**:
  - Dynamically calculated from the bounding box dimensions and maximum vertical extrusion heights (`verticalEnvelope`).
  - Guarantees that tall buildings ($24\text{ m}$ to $150\text{ m}$) do not clip against the camera near plane when tilted at steep angles ($72^\circ$).

---

## 5. Projected Bounds Framing Math

When the map loads or when the user clicks **"Frame Region"**, `computeProjectedBoundsFraming()` in `src/scene/CameraController.tsx` fits the loaded region to the screen:

1. **Center Calculation**: Target point $(cx, 0, cz)$ is the center of the 2D bounding box.
2. **Corner Screen Projection**: The 4 ground corners of the bounding box `[minX, minZ]`, `[maxX, minZ]`, `[maxX, maxZ]`, `[minX, maxZ]` are projected into 2D camera-screen coordinates $(u, v)$ taking into account the current azimuth and tilt:
   $$u = (x - cx) \cdot \cos(\text{azimuth}) - (z - cz) \cdot \sin(\text{azimuth})$$
   $$v = ((x - cx) \cdot \sin(\text{azimuth}) + (z - cz) \cdot \cos(\text{azimuth})) \cdot \cos(\text{tilt})$$
3. **Octagonal Inscribed Factor (0.78)**:
   - Square bounding boxes rotated at $45^\circ$ contain large empty diagonal corner spaces.
   - A factor of `0.78` frames the central urban neighborhood tightly on screen rather than letterboxing empty corners.
4. **Aspect Ratio Clamping**:
   - Zoom is calculated as $\min(W / \text{spanU}, H / \text{spanV}) \times \text{paddingFactor}$.
   - Clamped within safe bounds `[0.15, 8.0]`.

---

## 6. User Interaction & Controls

Interactive controls are provided via Drei's `MapControls`:

- **Left-Click / Touch Drag**: Horizontal panning in the camera plane.
- **Right-Click / Two-Finger Drag**: Orbit rotation around view azimuth and vertical pitch/tilt.
- **Scroll Wheel / Pinch**: Continuous orthographic zoom in and out.
- **Rotate Step Buttons**: Incremental $45^\circ$ azimuth rotation steps clockwise or counter-clockwise.
- **Frame Region Button**: Smoothly animates camera position, target, and zoom back to the optimal bounding-box frame.

---

## 7. State Preservation Across UI Changes

- **Theme Swapping**: Switching themes (e.g. from *Tactical* to *Blueprint*) updates material colors and shader properties in-place without resetting camera position, rotation, or zoom.
- **Window Resizing**: Resize listeners update camera frustum planes and aspect ratio without altering the user's active look-at target or orientation.

---

## 8. Centralized Camera Zoom Policy & Regional Zoom-Out Cap

Camera zoom limits are centralized in `src/scene/cameraZoomPolicy.ts` and enforced consistently across `CameraController` (`MapControls` scroll/pinch, projected-bounds framing, explicit poses, imperative jumps, camera resets, transition animations, and live zoom-policy transitions):

- **Standard / Non-Regional Maps & Small Tile Fixtures (`<= 64` tiles)**:
  - `STANDARD_MIN_ZOOM = 0.15`
  - `STANDARD_MAX_ZOOM = 16.0` (auto-fit framing remains capped at `8.0` to avoid excessive close-up framing on tiny fixtures)
- **Regional Streaming Default (`> 64` tiles / `/api/tiles-region`)**:
  - `DEFAULT_REGIONAL_MIN_ZOOM = 0.15` — an interim conservative safety cap to prevent zooming out so far that hundreds of detailed LOD0 tiles render simultaneously before LOD1–LOD3 exist.
  - `STANDARD_MAX_ZOOM = 16.0` remains unchanged so close-up inspection is unaffected.
- **Developer URL Override (`regionalMinZoom`)**:
  - Example: `?m2a=1&region=twente-pilot&regionalMinZoom=0.05`
  - Validated strictly to finite positive numbers within `[0.01, 4.0]` (`MIN_ALLOWED_REGIONAL_MIN_ZOOM = 0.01`, `MAX_ALLOWED_REGIONAL_MIN_ZOOM = 4.0`).
  - Invalid, non-finite, zero, negative, or out-of-range values are rejected and fall back safely to `0.15` (with a diagnostic notice in Developer Tools).
  - Non-regional views and smaller Hengelo tile fixtures ignore `regionalMinZoom` and remain on `0.15`.
- **Benchmark Full-Region Overview Opt-In**:
  - `BENCHMARK_REGIONAL_OVERVIEW_MIN_ZOOM = 0.015` is passed explicitly by `benchmarks/regionalFrameCostRunner.ts` via both `regionalMinZoom=0.015` and `loadM2aStreaming({ regionalMinZoom: 0.015 })` so historical full-region overview scenarios (`zoom = 0.05`) retain exact comparability.
- **Dual-Map Integrated & Local Single-Resolution Bounds (`ADR-0018`, `ADR-0020`)**:
  - When mounted inside `DualMapWorkspaceShell` (`TKT-044` `closed`, `local_single_resolution` default) or `?streamingMode=local`, `cameraZoomPolicy.ts` enforces provisional local zoom bounds (`DEFAULT_LOCAL_MIN_ZOOM = 0.25`, `DEFAULT_LOCAL_MAX_ZOOM = 16.0`, overridable via `?localMinZoom=...&localMaxZoom=...`), and `CameraController.tsx` freezes the frame-0 destination mount pose (`initialMountSpecRef`) on explicit Regional → Local handoffs so the orthographic camera starts at the target UTM coordinates on frame 0 without intervening origin-tile fetches or resize-time camera resets.

---

## 9. Numerical & Geographic Limitations

- **Local Tangent Projection Range**: The flat-Earth equirectangular projection assumes a constant meridian radius and cosine factor. For distances $> 25\text{ km}$ from the origin, distortion increases noticeably. Regional baked tile mosaics use projected EPSG:32632 (UTM 32N) coordinates (`src/world/tiling/RegionalProjection.ts`) anchored at the mosaic study origin.
- **Orthographic Zoom Bounds**: Close-up inspection is clamped to `maxZoom = 16.0` (with auto-framing capped at `8.0`) and zoom-out is clamped by the active `CameraZoomPolicy.minZoom` (`0.15` by default). Without LOD1–LOD3 simplification, overriding `regionalMinZoom` below `0.15` on large regional mosaics increases simultaneously rendered LOD0 tile and draw-call counts.
