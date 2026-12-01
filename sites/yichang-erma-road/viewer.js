import {
  Color, DirectionalLight, Fog, Group, HemisphereLight, MathUtils, NeutralToneMapping,
  PerspectiveCamera, PointLight, Scene, Vector3, WebGLRenderer,
} from "three";
import { OrbitControls } from "./vendor/controls/OrbitControls.js";
import { GLTFLoader } from "./vendor/loaders/GLTFLoader.js";
import { MeshoptDecoder } from "./vendor/libs/meshopt_decoder.module.js";

// Positions are the Blender close-up lights in glTF coordinates.
const closeupLights = {
  station: { position: [-10.549, 10.574, 16.829], color: "#fff4df", intensity: 20 },
  court: { position: [10.017, 9.201, 24.639], color: "#ffdfb1", intensity: 16 },
  bakery: { position: [-93.716, 6.885, -10.054], color: "#ffe5bd", intensity: 26 },
};
const movementCodes = new Set(["KeyW", "KeyA", "KeyS", "KeyD"]);

export async function createViewer(host, { initialShot, onInteraction }) {
  const renderer = new WebGLRenderer({ antialias: true, powerPreference: "high-performance" });
  const canvas = renderer.domElement;
  canvas.tabIndex = 0;
  canvas.setAttribute("aria-label", "二马路三维场景，按 WASD 移动");
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
  renderer.toneMapping = NeutralToneMapping;

  const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
  const cameraData = fetch("./assets/cameras.json?v=2.3").then((response) => {
    if (!response.ok) throw new Error("机位文件读取失败 (" + response.status + ")");
    return response.json();
  });
  let cameraSet, district, details, postal;
  try {
    [cameraSet, district, details, postal] = await Promise.all([
      cameraData,
      loader.loadAsync("./assets/district.glb?v=2.3"),
      loader.loadAsync("./assets/details.glb?v=2.3"),
      loader.loadAsync("./assets/postal-night.glb"),
    ]);
  } catch (error) {
    renderer.dispose();
    throw error;
  }

  const scene = new Scene();
  scene.background = new Color("#b9c7cb");
  scene.fog = new Fog(scene.background, 1020, 1630);
  scene.add(district.scene, details.scene);
  const skylight = new HemisphereLight("#e7edff", "#a29786", 1.58);
  scene.add(skylight);
  const sun = new DirectionalLight("#fff1dd", 2.28);
  sun.position.set(-170, 260, 190);
  scene.add(sun);
  const closeupLight = new PointLight("#ffffff", 0, 14);
  scene.add(closeupLight);
  const postalLights = new Group();
  for (const entry of cameraSet.nightLights) {
    const light = new PointLight(new Color(...entry.color), entry.intensity, entry.distance);
    light.position.fromArray(entry.position);
    postalLights.add(light);
  }
  scene.add(postal.scene, postalLights);

  const camera = new PerspectiveCamera(46, 1, .08, 2480);
  const controls = new OrbitControls(camera, canvas);
  controls.enableDamping = true;
  controls.dampingFactor = .105;
  controls.autoRotateSpeed = .78;
  controls.zoomSpeed = .86;
  controls.rotateSpeed = .66;
  controls.minPolarAngle = .035;
  controls.maxPolarAngle = Math.PI / 2 + .17;

  let active = true;
  let queuedFrame = 0;
  let previousFrameTime;
  let shotId;
  let sourceView = cameraSet.views[initialShot];
  const heldKeys = new Set();
  const forward = new Vector3();
  const right = new Vector3();
  const motion = new Vector3();
  host.append(canvas);

  function moveCamera(delta) {
    const ahead = Number(heldKeys.has("KeyW")) - Number(heldKeys.has("KeyS"));
    const sideways = Number(heldKeys.has("KeyD")) - Number(heldKeys.has("KeyA"));
    if (!ahead && !sideways) return;
    const speed = MathUtils.clamp(camera.position.distanceTo(controls.target) * .38, 1.6, 120);
    forward.subVectors(controls.target, camera.position).setY(0).normalize();
    right.crossVectors(forward, camera.up);
    motion.copy(forward).multiplyScalar(ahead).addScaledVector(right, sideways).normalize();
    motion.multiplyScalar(speed * delta);
    camera.position.add(motion);
    controls.target.add(motion);
  }

  function draw(timestamp) {
    queuedFrame = 0;
    if (!active) return;
    const delta = previousFrameTime === undefined ? 1 / 60 : Math.min((timestamp - previousFrameTime) / 1000, .1);
    previousFrameTime = timestamp;
    if (heldKeys.size) moveCamera(delta);
    controls.update(delta);
    renderer.render(scene, camera);
    if (controls.autoRotate || heldKeys.size) requestDraw();
  }

  function requestDraw() {
    if (active && !queuedFrame) queuedFrame = requestAnimationFrame(draw);
  }

  function updateProjection() {
    const aspect = camera.aspect;
    const aspectCorrection = Math.max(1, sourceView.aspect / aspect);
    const verticalFov = 2 * Math.atan(Math.tan(MathUtils.degToRad(sourceView.fov / 2)) * aspectCorrection);
    camera.fov = Math.min(91, MathUtils.radToDeg(verticalFov));
    const [shiftX, shiftY] = sourceView.shift;
    const offsetScale = Math.min(1, aspect / sourceView.aspect);
    camera.setViewOffset(aspect, 1, shiftX * aspect * offsetScale, -shiftY * aspect * offsetScale, aspect, 1);
  }

  function resize() {
    const { width, height } = host.getBoundingClientRect();
    if (!width || !height) return;
    renderer.setSize(width, height, false);
    camera.aspect = width / height;
    updateProjection();
    requestDraw();
  }

  function setShot(id, reset = false) {
    if (id === shotId && !reset) return;
    const shot = cameraSet.views[id];
    if (!shot) return;
    heldKeys.clear();
    shotId = id;
    sourceView = shot;
    const overview = id === "district-overview";
    scene.background.set(shot.night ? "#111e2b" : "#b9c7cb");
    scene.fog.color.copy(scene.background);
    skylight.intensity = shot.night ? .29 : 1.58;
    sun.intensity = shot.night ? .20 : 2.28;
    postal.scene.visible = shot.night;
    postalLights.visible = shot.night;
    const light = closeupLights[id.split("-")[0]];
    closeupLight.intensity = light?.intensity ?? 0;
    if (light) {
      closeupLight.position.fromArray(light.position);
      closeupLight.color.set(light.color);
    }
    const damping = controls.enableDamping;
    controls.enableDamping = false;
    controls.autoRotate = false;
    controls.update();
    controls.minDistance = overview ? 18 : .42;
    controls.maxDistance = overview ? 1120 : 350;
    controls.maxPolarAngle = overview ? Math.PI / 2 - .025 : Math.PI / 2 + .17;
    camera.position.fromArray(shot.eye);
    controls.target.fromArray(shot.target);
    controls.update();
    controls.enableDamping = damping;
    previousFrameTime = undefined;
    updateProjection();
    requestDraw();
  }

  function focus() {
    canvas.focus({ preventScroll: true });
  }

  canvas.addEventListener("pointerdown", focus);
  canvas.addEventListener("keydown", (event) => {
    if (!active || event.isComposing || event.ctrlKey || event.metaKey || event.altKey || !movementCodes.has(event.code)) return;
    event.preventDefault();
    if (heldKeys.has(event.code)) return;
    const starting = heldKeys.size === 0;
    heldKeys.add(event.code);
    if (starting) {
      onInteraction();
      moveCamera(1 / 60);
      previousFrameTime = undefined;
    }
    requestDraw();
  });
  canvas.addEventListener("keyup", (event) => heldKeys.delete(event.code));
  canvas.addEventListener("blur", () => heldKeys.clear());
  window.addEventListener("blur", () => heldKeys.clear());
  controls.addEventListener("start", onInteraction);
  controls.addEventListener("change", requestDraw);
  new ResizeObserver(resize).observe(host);
  resize();
  setShot(initialShot);
  renderer.render(scene, camera);

  return {
    focus,
    setShot,
    setActive(value) {
      if (value === active) return;
      active = value;
      controls.enabled = value;
      heldKeys.clear();
      previousFrameTime = undefined;
      if (value) requestDraw();
    },
    setOrbit(value) {
      if (controls.autoRotate === value) return;
      controls.autoRotate = value;
      previousFrameTime = undefined;
      requestDraw();
    },
  };
}
