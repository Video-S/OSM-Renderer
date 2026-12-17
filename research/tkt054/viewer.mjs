import * as T from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { resolveInspectedFeature } from "./src/world/GeometryBuilder.ts";
import { ThemeMaterialRegistry } from "./src/world/tiling/ThemeMaterialRegistry.ts";
import { decodeTileBinary } from "./src/world/tiling/TileBinaryCodec.ts";
import { reconstructTileSceneFromDecoded } from "./src/world/tiling/TileSceneReconstructor.ts";
const canvas = new T.WebGLRenderer({ antialias: true, alpha: true });
document.body.append(canvas.domElement);
const scene = new T.Scene(),
  camera = new T.OrthographicCamera(-1, 1, 1, -1, 0.1, 5000);
const controls = new OrbitControls(camera, canvas.domElement);
controls.maxPolarAngle = Math.PI * 0.48;
const light = new T.DirectionalLight(0xfff6df, 2.4);
light.position.set(-80, 120, 65);
scene.add(light, new T.HemisphereLight(0xf6fbff, 0xd7cec5, 1.8));
const params = new URLSearchParams(location.search),
  select = document.querySelector("select");
const status = document.querySelector("#status"),
  pick = document.querySelector("#pick");
const groups = {},
  registry = new ThemeMaterialRegistry();
let mode = params.get("mode") === "baseline" ? "baseline" : "candidate";
function render() {
  canvas.render(scene, camera);
}
function resize() {
  const w = innerWidth,
    h = innerHeight;
  canvas.setSize(w, h);
  Object.assign(camera, {
    left: -w / 2,
    right: w / 2,
    top: h / 2,
    bottom: -h / 2,
  });
  camera.updateProjectionMatrix();
  render();
}
function show() {
  for (const [name, g] of Object.entries(groups)) g.visible = name === mode;
  render();
  status.textContent =
    (mode === "baseline" ? "OSM only" : "3DBAG + OSM fallback") +
    " · " +
    canvas.info.render.triangles +
    " triangles · " +
    canvas.info.render.calls +
    " calls";
  pick.textContent =
    "Click to inspect · Drag to orbit · Right drag to pan · Wheel to zoom";
}
async function start() {
  const sites = await (await fetch("sites.json")).json();
  for (const s in sites) select.add(new Option(s, s));
  select.value = Object.hasOwn(sites, params.get("site"))
    ? params.get("site")
    : "centre";
  select.onchange = () =>
    (location.search = "?site=" + select.value + "&mode=" + mode);
  for (const name of ["baseline", "candidate"]) {
    const group = (groups[name] = new T.Group());
    scene.add(group);
    for (let i = 0; i < 4; i++) {
      const raw = await (
        await fetch(select.value + "-" + name + "-" + i + ".bin")
      ).arrayBuffer();
      const tile = reconstructTileSceneFromDecoded(
        decodeTileBinary(new Uint8Array(raw)),
        {
          materialRegistry: registry,
          placementMode: "study-world-mesh-offset",
        },
      );
      group.add(tile.scene.buildingsGroup);
    }
  }
  const box = new T.Box3().setFromObject(groups.baseline);
  box.getCenter(controls.target);
  camera.position.copy(controls.target).add(new T.Vector3(400, 620, 600));
  camera.zoom = Math.min(innerWidth, innerHeight) / 560;
  controls.update();
  resize();
  show();
  controls.addEventListener("change", render);
  window.onresize = resize;
  function toggle() {
    mode = mode === "candidate" ? "baseline" : "candidate";
    show();
  }
  document.querySelector("button").onclick = toggle;
  window.onkeydown = (e) => {
    if (e.code === "Space") {
      e.preventDefault();
      toggle();
    }
  };
  canvas.domElement.onclick = (e) => {
    const ray = new T.Raycaster();
    ray.setFromCamera(
      new T.Vector2(
        (2 * e.clientX) / innerWidth - 1,
        1 - (2 * e.clientY) / innerHeight,
      ),
      camera,
    );
    const hit = ray.intersectObject(groups[mode])[0];
    if (hit) {
      const f = resolveInspectedFeature(hit);
      pick.textContent = [
        f?.name,
        f?.sourceFeatureId,
        f?.osmTags?.["ref:bag"],
        f?.osmTags?.["_3d:height"],
        f?.heightFormatted,
      ]
        .filter(Boolean)
        .join(" · ");
    }
  };
}
start().catch((e) => {
  status.textContent = e.message;
  console.error(e);
});
