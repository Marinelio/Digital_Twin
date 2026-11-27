/**
 * NEXUS — Simulated Smart Home Digital Twin
 * =========================================
 * Three.js 3D house + real-time dashboard for the scenario-driven fake sensor
 * network.  The browser never invents sensor values: it only renders the state
 * and telemetry pushed by the backend over WebSocket.
 */

'use strict';

// ---------------------------------------------------------------------------
// Client state
// ---------------------------------------------------------------------------
const twinState = {
  sensors: {
    climate: { temperature: null, moisture: null, lastUpdated: null, online: false, scenario: 'nominal' },
    air: { smoke_level: null, pressure: null, lastUpdated: null, online: false, scenario: 'nominal' },
    vision: { fire_found: false, confidence: 0, smoke_visible: false, lastUpdated: null, online: false, scenario: 'nominal' },
  },
  actuators: {
    alarm: { status: 'OFF', trigger: 'Awaiting telemetry' },
    hvac: { status: 'OFF', mode: 'IDLE' },
  },
  policies: {},
  simulation: {
    active: false,
    scenario: 'nominal',
    label: 'Nominal',
    remainingSeconds: 0,
    durationSeconds: 0,
    expiresAt: null,
  },
  history: [],
  meta: {},
  scenarios: [],
  connected: false,
  selectedDuration: 45,
};

let ws = null;
let reconnectTimer = null;
let reconnectAttempts = 0;
let stateInitialized = false;
let eventCount = 0;

const SENSOR_STALE_MS = 12000;

// 3D scene references
let scene;
let camera;
let renderer;
let controls;
let houseGroup;
let wallMesh;
let roofMesh;
let outlineLines;
let hvacFanGroup;
let hvacLedMaterial;
let perimeterRingMaterial;
let beaconMaterial;
let alarmLight;
let fireLight;
let hvacLight;
let ventLight;
let interiorLight;
let windowMaterial;
let porchLightMaterial;
let ventFanGroup;
let ventBladeMaterial;
let meterLedMaterial;
let fireParticles;
let smokeParticles;
let fireGlowSprite;
let particleGeometry;
let smokeGeometry;
let clock = null;

// Kept as plain arrays so this script can still boot the dashboard when WebGL
// (or the vendored Three.js file) is unavailable.
const CAMERA_PRESETS = {
  iso: { pos: [12.5, 9.5, 15], target: [0, 2.5, 0] },
  front: { pos: [0, 4.4, 19], target: [0, 2.8, 0] },
  top: { pos: [0.1, 23, 0.1], target: [0, 0.5, 0] },
  hvac: { pos: [7.2, 4.1, 6.2], target: [3.8, 1.9, 0] },
};

// ---------------------------------------------------------------------------
// Small DOM helpers
// ---------------------------------------------------------------------------
function byId(id) {
  return document.getElementById(id);
}

function setText(id, text) {
  const element = byId(id);
  if (element) element.textContent = text;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function formatAge(iso) {
  if (!iso) return { ageSeconds: null, stale: true };
  const timestamp = Date.parse(iso);
  if (!Number.isFinite(timestamp)) return { ageSeconds: null, stale: true };
  const ageSeconds = Math.max(0, Math.round((Date.now() - timestamp) / 1000));
  return { ageSeconds, stale: ageSeconds * 1000 > SENSOR_STALE_MS };
}

function formatFreshness(iso, stale) {
  const age = formatAge(iso);
  if (age.ageSeconds === null) return 'WAITING FOR TELEMETRY';
  if (age.stale || stale) return 'STALE / LAST FRAME ' + age.ageSeconds + 'S AGO';
  return 'LIVE / ' + age.ageSeconds + 'S AGO';
}

// ---------------------------------------------------------------------------
// 3D scene
// ---------------------------------------------------------------------------
function initThreeScene() {
  if (typeof THREE === 'undefined') {
    throw new Error('Three.js failed to load');
  }

  const container = byId('canvas-container');
  const canvas = byId('webgl-canvas');
  if (!container || !canvas) throw new Error('3D canvas element missing');

  clock = new THREE.Clock();
  scene = new THREE.Scene();
  scene.background = new THREE.Color(0x03070f);
  scene.fog = new THREE.FogExp2(0x03070f, 0.019);

  const aspect = window.innerWidth / window.innerHeight;
  camera = new THREE.PerspectiveCamera(45, aspect, 0.1, 1000);
  camera.position.set(...CAMERA_PRESETS.iso.pos);

  renderer = new THREE.WebGLRenderer({
    canvas,
    antialias: true,
    powerPreference: 'high-performance',
    alpha: false,
  });
  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 0.92;
  if ('outputEncoding' in renderer) renderer.outputEncoding = THREE.sRGBEncoding;

  controls = new THREE.OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.dampingFactor = 0.06;
  controls.maxPolarAngle = Math.PI / 2 - 0.025;
  controls.minDistance = 6;
  controls.maxDistance = 42;
  controls.target.set(...CAMERA_PRESETS.iso.target);
  controls.update();

  setupLighting();
  setupEnvironment();
  buildHouseModel();
  setupParticleSystem();

  window.addEventListener('resize', onWindowResize);
  animate();
}

function setupLighting() {
  scene.add(new THREE.AmbientLight(0x1b2a45, 0.62));

  const hemisphere = new THREE.HemisphereLight(0x5b87b5, 0x070d17, 0.42);
  scene.add(hemisphere);

  const sunLight = new THREE.DirectionalLight(0xcfe2ff, 1.18);
  sunLight.position.set(16, 25, 13);
  sunLight.castShadow = true;
  sunLight.shadow.mapSize.width = 2048;
  sunLight.shadow.mapSize.height = 2048;
  sunLight.shadow.camera.near = 0.5;
  sunLight.shadow.camera.far = 70;
  sunLight.shadow.camera.left = -14;
  sunLight.shadow.camera.right = 14;
  sunLight.shadow.camera.top = 14;
  sunLight.shadow.camera.bottom = -14;
  sunLight.shadow.bias = -0.0005;
  scene.add(sunLight);

  const rimLight = new THREE.DirectionalLight(0x0ea5e9, 0.34);
  rimLight.position.set(-12, 8, -10);
  scene.add(rimLight);

  interiorLight = new THREE.PointLight(0xffd7a1, 1.35, 11, 2);
  interiorLight.position.set(0, 2.5, 0);
  scene.add(interiorLight);

  alarmLight = new THREE.PointLight(0xff1744, 0, 20, 2);
  alarmLight.position.set(0, 7.2, 0);
  scene.add(alarmLight);

  fireLight = new THREE.PointLight(0xff6a00, 0, 9, 2);
  fireLight.position.set(1.55, 6.9, 0.75);
  scene.add(fireLight);

  hvacLight = new THREE.PointLight(0x00e5ff, 0, 11, 2);
  hvacLight.position.set(4.0, 1.8, 0.2);
  scene.add(hvacLight);

  ventLight = new THREE.PointLight(0x5eead4, 0, 7, 2);
  ventLight.position.set(-1.7, 6.1, -0.7);
  scene.add(ventLight);
}

function setupEnvironment() {
  const gridHelper = new THREE.GridHelper(56, 56, 0x1e293b, 0x0b1220);
  gridHelper.position.y = 0;
  scene.add(gridHelper);

  const discGeo = new THREE.CylinderGeometry(10.0, 10.4, 0.28, 72);
  const discMat = new THREE.MeshStandardMaterial({
    color: 0x050b15,
    roughness: 0.86,
    metalness: 0.3,
  });
  const pedestal = new THREE.Mesh(discGeo, discMat);
  pedestal.position.y = 0.14;
  pedestal.receiveShadow = true;
  scene.add(pedestal);

  perimeterRingMaterial = new THREE.MeshBasicMaterial({
    color: 0x00e5ff,
    side: THREE.DoubleSide,
    transparent: true,
    opacity: 0.25,
  });
  const ringGeo = new THREE.RingGeometry(10.08, 10.24, 80);
  const ringMesh = new THREE.Mesh(ringGeo, perimeterRingMaterial);
  ringMesh.rotation.x = -Math.PI / 2;
  ringMesh.position.y = 0.3;
  scene.add(ringMesh);

  // Front walkway
  const pathMat = new THREE.MeshStandardMaterial({ color: 0x182336, roughness: 0.92 });
  for (let i = 0; i < 5; i += 1) {
    const slab = new THREE.Mesh(new THREE.BoxGeometry(1.6, 0.1, 0.8), pathMat);
    slab.position.set(0, 0.31, 3.35 + i * 1.1);
    slab.receiveShadow = true;
    scene.add(slab);
  }

  // Low-poly landscaping so the model reads as a house, not a floating box.
  createTree(-5.4, 1.2, 1.0);
  createTree(5.9, -2.9, 0.82);
  createTree(-5.8, -3.2, 0.68);

  const shrubMat = new THREE.MeshStandardMaterial({ color: 0x163a2c, roughness: 0.9 });
  for (let i = 0; i < 6; i += 1) {
    const shrub = new THREE.Mesh(new THREE.IcosahedronGeometry(0.28 + (i % 2) * 0.08, 0), shrubMat);
    const side = i < 3 ? -1 : 1;
    shrub.position.set(side * (2.0 + (i % 3) * 0.55), 0.48, 3.15 + (i % 2) * 0.35);
    shrub.castShadow = true;
    scene.add(shrub);
  }
}

function createTree(x, z, scale) {
  const group = new THREE.Group();
  group.position.set(x, 0.28, z);
  group.scale.setScalar(scale);

  const trunk = new THREE.Mesh(
    new THREE.CylinderGeometry(0.12, 0.19, 1.3, 7),
    new THREE.MeshStandardMaterial({ color: 0x4a3424, roughness: 0.95 })
  );
  trunk.position.y = 0.65;
  trunk.castShadow = true;
  group.add(trunk);

  const foliageMat = new THREE.MeshStandardMaterial({ color: 0x14533f, roughness: 0.85 });
  const crown1 = new THREE.Mesh(new THREE.IcosahedronGeometry(0.85, 0), foliageMat);
  crown1.position.y = 1.7;
  crown1.castShadow = true;
  group.add(crown1);

  const crown2 = new THREE.Mesh(new THREE.IcosahedronGeometry(0.58, 0), foliageMat);
  crown2.position.set(0.42, 2.18, 0.15);
  crown2.castShadow = true;
  group.add(crown2);

  scene.add(group);
}

function makeLabelSprite(text, color) {
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 128;
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = 'rgba(6, 12, 24, 0.78)';
  ctx.strokeStyle = color;
  ctx.lineWidth = 4;
  ctx.beginPath();
  if (typeof ctx.roundRect === 'function') {
    ctx.roundRect(4, 4, 504, 120, 18);
  } else {
    ctx.rect(4, 4, 504, 120);
  }
  ctx.fill();
  ctx.stroke();
  ctx.fillStyle = color;
  ctx.font = '700 42px monospace';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, 256, 66);

  const texture = new THREE.CanvasTexture(canvas);
  texture.minFilter = THREE.LinearFilter;
  const material = new THREE.SpriteMaterial({ map: texture, transparent: true, depthTest: true });
  const sprite = new THREE.Sprite(material);
  sprite.scale.set(2.5, 0.625, 1);
  return sprite;
}

function buildHouseModel() {
  houseGroup = new THREE.Group();
  houseGroup.position.set(0, 0.28, 0);

  const baseMat = new THREE.MeshStandardMaterial({ color: 0x1c2940, roughness: 0.9 });
  const baseMesh = new THREE.Mesh(new THREE.BoxGeometry(6.7, 0.4, 5.45), baseMat);
  baseMesh.position.y = 0.2;
  baseMesh.receiveShadow = true;
  houseGroup.add(baseMesh);

  const wallWidth = 6.0;
  const wallHeight = 3.6;
  const wallDepth = 4.8;
  const wallGeo = new THREE.BoxGeometry(wallWidth, wallHeight, wallDepth);

  wallMesh = new THREE.Mesh(
    wallGeo,
    new THREE.MeshStandardMaterial({
      color: 0x93a5bd,
      roughness: 0.7,
      metalness: 0.12,
      emissive: new THREE.Color(0x000000),
      emissiveIntensity: 0,
    })
  );
  wallMesh.position.y = wallHeight / 2 + 0.4;
  wallMesh.castShadow = true;
  wallMesh.receiveShadow = true;
  houseGroup.add(wallMesh);

  const wallEdges = new THREE.EdgesGeometry(wallGeo);
  outlineLines = new THREE.LineSegments(
    wallEdges,
    new THREE.LineBasicMaterial({
      color: 0x475569,
      transparent: true,
      opacity: 0.55,
    })
  );
  outlineLines.position.copy(wallMesh.position);
  houseGroup.add(outlineLines);

  const roofRadius = 4.75;
  const roofHeight = 2.35;
  const roofGeo = new THREE.ConeGeometry(roofRadius, roofHeight, 4);
  roofGeo.rotateY(Math.PI / 4);

  roofMesh = new THREE.Mesh(
    roofGeo,
    new THREE.MeshStandardMaterial({
      color: 0x0e1b2d,
      roughness: 0.58,
      metalness: 0.3,
      emissive: new THREE.Color(0x000000),
      emissiveIntensity: 0,
    })
  );
  roofMesh.position.y = wallHeight + 0.4 + roofHeight / 2;
  roofMesh.castShadow = true;
  roofMesh.receiveShadow = true;
  houseGroup.add(roofMesh);

  const roofEdges = new THREE.EdgesGeometry(roofGeo);
  const roofLines = new THREE.LineSegments(
    roofEdges,
    new THREE.LineBasicMaterial({ color: 0x3b4e69, transparent: true, opacity: 0.55 })
  );
  roofLines.position.copy(roofMesh.position);
  houseGroup.add(roofLines);

  // Chimney
  const chimney = new THREE.Mesh(
    new THREE.BoxGeometry(0.75, 1.8, 0.75),
    new THREE.MeshStandardMaterial({ color: 0x2b3b53, roughness: 0.8 })
  );
  chimney.position.set(1.55, wallHeight + 1.65, 0.75);
  chimney.castShadow = true;
  houseGroup.add(chimney);

  const chimneyCap = new THREE.Mesh(
    new THREE.BoxGeometry(0.95, 0.12, 0.95),
    new THREE.MeshStandardMaterial({ color: 0x475569, roughness: 0.7 })
  );
  chimneyCap.position.set(1.55, wallHeight + 2.58, 0.75);
  houseGroup.add(chimneyCap);

  // Roof emergency beacon
  beaconMaterial = new THREE.MeshStandardMaterial({
    color: 0x7f1d1d,
    emissive: 0x000000,
    emissiveIntensity: 0,
    roughness: 0.3,
    metalness: 0.35,
  });
  const beacon = new THREE.Mesh(new THREE.CylinderGeometry(0.19, 0.24, 0.34, 16), beaconMaterial);
  beacon.position.set(0, wallHeight + roofHeight + 0.56, 0);
  houseGroup.add(beacon);

  const beaconTop = new THREE.Mesh(
    new THREE.SphereGeometry(0.2, 16, 10),
    beaconMaterial
  );
  beaconTop.position.set(0, wallHeight + roofHeight + 0.76, 0);
  houseGroup.add(beaconTop);

  // Door and porch
  const door = new THREE.Mesh(
    new THREE.BoxGeometry(1.25, 2.25, 0.12),
    new THREE.MeshStandardMaterial({ color: 0x101b2c, roughness: 0.68 })
  );
  door.position.set(0, 1.52, wallDepth / 2 + 0.07);
  houseGroup.add(door);

  const doorHandle = new THREE.Mesh(
    new THREE.SphereGeometry(0.055, 12, 8),
    new THREE.MeshStandardMaterial({ color: 0xfbbf24, metalness: 0.85, roughness: 0.3 })
  );
  doorHandle.position.set(0.42, 1.55, wallDepth / 2 + 0.16);
  houseGroup.add(doorHandle);

  porchLightMaterial = new THREE.MeshBasicMaterial({ color: 0xffd18a });
  const porchLight = new THREE.Mesh(
    new THREE.BoxGeometry(0.22, 0.12, 0.1),
    porchLightMaterial
  );
  porchLight.position.set(0.95, 2.72, wallDepth / 2 + 0.09);
  houseGroup.add(porchLight);

  // Windows
  windowMaterial = new THREE.MeshStandardMaterial({
    color: 0x2e9cd1,
    emissive: 0x0b5e86,
    emissiveIntensity: 0.55,
    roughness: 0.1,
    metalness: 0.8,
    transparent: true,
    opacity: 0.88,
  });

  const frontWindowGeo = new THREE.BoxGeometry(1.5, 1.25, 0.1);
  const windowLeft = new THREE.Mesh(frontWindowGeo, windowMaterial);
  windowLeft.position.set(-1.85, 2.38, wallDepth / 2 + 0.07);
  houseGroup.add(windowLeft);

  const windowRight = new THREE.Mesh(frontWindowGeo, windowMaterial);
  windowRight.position.set(1.85, 2.38, wallDepth / 2 + 0.07);
  houseGroup.add(windowRight);

  const sideWindow = new THREE.Mesh(new THREE.BoxGeometry(0.1, 1.05, 2.8), windowMaterial);
  sideWindow.position.set(-wallWidth / 2 - 0.07, 2.38, -0.2);
  houseGroup.add(sideWindow);

  const backWindow = new THREE.Mesh(frontWindowGeo, windowMaterial);
  backWindow.position.set(0, 2.38, -wallDepth / 2 - 0.07);
  houseGroup.add(backWindow);

  // Window frames (thin dark bars)
  const frameMaterial = new THREE.MeshStandardMaterial({ color: 0x0a1220, roughness: 0.6 });
  const frameLeft = new THREE.Mesh(new THREE.BoxGeometry(0.07, 1.35, 0.14), frameMaterial);
  frameLeft.position.set(-1.85, 2.38, wallDepth / 2 + 0.1);
  houseGroup.add(frameLeft);
  const frameRight = frameLeft.clone();
  frameRight.position.x = 1.85;
  houseGroup.add(frameRight);

  buildHvacUnit(wallWidth, wallDepth);
  buildVentUnit(wallHeight, roofHeight, wallDepth);
  buildEnergyMeter(wallWidth, wallDepth);

  const hvacLabel = makeLabelSprite('HVAC-01', '#00e5ff');
  hvacLabel.position.set(3.95, 2.2, 0.1);
  houseGroup.add(hvacLabel);

  const camLabel = makeLabelSprite('CAM-01', '#94a3b8');
  camLabel.scale.set(1.9, 0.475, 1);
  camLabel.position.set(-2.8, 3.55, 2.5);
  houseGroup.add(camLabel);

  // Small exterior camera housing
  const camBody = new THREE.Mesh(
    new THREE.BoxGeometry(0.38, 0.22, 0.24),
    new THREE.MeshStandardMaterial({ color: 0x1e293b, metalness: 0.5, roughness: 0.4 })
  );
  camBody.position.set(-2.75, 3.35, 2.45);
  houseGroup.add(camBody);
  const camLens = new THREE.Mesh(
    new THREE.CylinderGeometry(0.07, 0.07, 0.06, 12),
    new THREE.MeshBasicMaterial({ color: 0x00e5ff })
  );
  camLens.rotation.x = Math.PI / 2;
  camLens.position.set(-2.75, 3.35, 2.59);
  houseGroup.add(camLens);

  scene.add(houseGroup);
}

function buildVentUnit(wallHeight, roofHeight, wallDepth) {
  const ventGroup = new THREE.Group();
  // Sit the turbine on the left roof slope so it reads clearly from the default camera.
  ventGroup.position.set(-1.65, wallHeight + 0.4 + roofHeight * 0.63, -wallDepth * 0.12);

  const base = new THREE.Mesh(
    new THREE.CylinderGeometry(0.36, 0.42, 0.12, 18),
    new THREE.MeshStandardMaterial({ color: 0x1b293a, roughness: 0.55, metalness: 0.48 })
  );
  base.position.y = 0.02;
  ventGroup.add(base);

  const mast = new THREE.Mesh(
    new THREE.CylinderGeometry(0.07, 0.08, 0.32, 12),
    new THREE.MeshStandardMaterial({ color: 0x42536a, metalness: 0.6, roughness: 0.35 })
  );
  mast.position.y = 0.22;
  ventGroup.add(mast);

  ventBladeMaterial = new THREE.MeshStandardMaterial({
    color: 0x769a9c,
    emissive: 0x000000,
    emissiveIntensity: 0,
    roughness: 0.4,
    metalness: 0.35,
  });

  ventFanGroup = new THREE.Group();
  ventFanGroup.position.y = 0.43;
  for (let i = 0; i < 5; i += 1) {
    const blade = new THREE.Mesh(new THREE.BoxGeometry(0.43, 0.035, 0.14), ventBladeMaterial);
    blade.position.x = 0.2;
    blade.rotation.y = (i * Math.PI * 2) / 5 + 0.22;
    ventFanGroup.add(blade);
  }
  const hub = new THREE.Mesh(
    new THREE.SphereGeometry(0.11, 14, 10),
    new THREE.MeshStandardMaterial({ color: 0x1b293a, metalness: 0.55, roughness: 0.35 })
  );
  ventFanGroup.add(hub);
  ventGroup.add(ventFanGroup);

  houseGroup.add(ventGroup);
}

function buildEnergyMeter(wallWidth, wallDepth) {
  const meterGroup = new THREE.Group();
  meterGroup.position.set(-wallWidth / 2 + 0.55, 1.35, wallDepth / 2 + 0.08);

  const caseMesh = new THREE.Mesh(
    new THREE.BoxGeometry(0.34, 0.52, 0.13),
    new THREE.MeshStandardMaterial({ color: 0x1b293a, roughness: 0.55, metalness: 0.35 })
  );
  meterGroup.add(caseMesh);

  const screen = new THREE.Mesh(
    new THREE.BoxGeometry(0.24, 0.16, 0.02),
    new THREE.MeshBasicMaterial({ color: 0x0a111a })
  );
  screen.position.set(0, 0.08, 0.075);
  meterGroup.add(screen);

  meterLedMaterial = new THREE.MeshBasicMaterial({ color: 0x34d399 });
  const led = new THREE.Mesh(new THREE.BoxGeometry(0.055, 0.055, 0.02), meterLedMaterial);
  led.position.set(0.1, -0.15, 0.08);
  meterGroup.add(led);

  houseGroup.add(meterGroup);
}

function buildHvacUnit(wallWidth) {
  const hvacGroup = new THREE.Group();
  hvacGroup.position.set(wallWidth / 2 + 0.8, 0.84, 0);

  const cabinet = new THREE.Mesh(
    new THREE.BoxGeometry(1.05, 1.25, 1.05),
    new THREE.MeshStandardMaterial({ color: 0x2b3b53, metalness: 0.62, roughness: 0.38 })
  );
  cabinet.castShadow = true;
  hvacGroup.add(cabinet);

  const grill = new THREE.Mesh(
    new THREE.CylinderGeometry(0.41, 0.41, 0.05, 28),
    new THREE.MeshStandardMaterial({ color: 0x0b1220, metalness: 0.7, roughness: 0.4 })
  );
  grill.rotation.x = Math.PI / 2;
  grill.position.z = 0.54;
  hvacGroup.add(grill);

  hvacFanGroup = new THREE.Group();
  hvacFanGroup.position.set(0, 0, 0.57);

  const bladeMat = new THREE.MeshBasicMaterial({ color: 0x00e5ff, transparent: true, opacity: 0.85 });
  for (let i = 0; i < 4; i += 1) {
    const blade = new THREE.Mesh(new THREE.BoxGeometry(0.33, 0.075, 0.02), bladeMat);
    blade.rotation.z = (i * Math.PI) / 2;
    hvacFanGroup.add(blade);
  }
  const hub = new THREE.Mesh(
    new THREE.CylinderGeometry(0.06, 0.06, 0.06, 12),
    new THREE.MeshBasicMaterial({ color: 0x94a3b8 })
  );
  hub.rotation.x = Math.PI / 2;
  hvacFanGroup.add(hub);
  hvacGroup.add(hvacFanGroup);

  hvacLedMaterial = new THREE.MeshBasicMaterial({ color: 0x1e293b });
  const led = new THREE.Mesh(new THREE.BoxGeometry(0.12, 0.05, 0.03), hvacLedMaterial);
  led.position.set(0.35, 0.45, 0.54);
  hvacGroup.add(led);

  const stand = new THREE.Mesh(
    new THREE.BoxGeometry(0.85, 0.16, 0.85),
    new THREE.MeshStandardMaterial({ color: 0x0f172a, roughness: 0.8 })
  );
  stand.position.y = -0.68;
  hvacGroup.add(stand);

  houseGroup.add(hvacGroup);
}

function createParticleTexture() {
  const canvas = document.createElement('canvas');
  canvas.width = 64;
  canvas.height = 64;
  const ctx = canvas.getContext('2d');
  const gradient = ctx.createRadialGradient(32, 32, 0, 32, 32, 32);
  gradient.addColorStop(0, 'rgba(255, 255, 255, 1)');
  gradient.addColorStop(0.28, 'rgba(255, 255, 255, 0.92)');
  gradient.addColorStop(0.64, 'rgba(255, 255, 255, 0.28)');
  gradient.addColorStop(1, 'rgba(255, 255, 255, 0)');
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, 64, 64);
  const texture = new THREE.CanvasTexture(canvas);
  texture.minFilter = THREE.LinearFilter;
  return texture;
}

function setupParticleSystem() {
  const texture = createParticleTexture();

  // Hot embers: small, additive and rising from the chimney.
  const fireCount = 140;
  particleGeometry = new THREE.BufferGeometry();
  const firePositions = new Float32Array(fireCount * 3);
  const fireVelocities = [];

  for (let i = 0; i < fireCount; i += 1) {
    firePositions[i * 3] = 1.55 + (Math.random() - 0.5) * 0.85;
    firePositions[i * 3 + 1] = 6.75 + Math.random() * 2.8;
    firePositions[i * 3 + 2] = 0.75 + (Math.random() - 0.5) * 0.85;
    fireVelocities.push({
      x: (Math.random() - 0.5) * 0.012,
      y: 0.022 + Math.random() * 0.04,
      z: (Math.random() - 0.5) * 0.012,
    });
  }

  particleGeometry.setAttribute('position', new THREE.BufferAttribute(firePositions, 3));
  particleGeometry.userData = {
    velocities: fireVelocities,
    originX: 1.55,
    originZ: 0.75,
    spread: 0.85,
    startY: 6.75,
    topY: 10.8,
  };

  const fireMaterial = new THREE.PointsMaterial({
    map: texture,
    color: 0xff5a00,
    size: 0.21,
    transparent: true,
    opacity: 0,
    depthWrite: false,
    alphaTest: 0.02,
    blending: THREE.AdditiveBlending,
  });

  fireParticles = new THREE.Points(particleGeometry, fireMaterial);
  fireParticles.renderOrder = 2;
  scene.add(fireParticles);

  // Cooler smoke puffs, larger and softer, emitted slightly above the fire.
  const smokeCount = 80;
  smokeGeometry = new THREE.BufferGeometry();
  const smokePositions = new Float32Array(smokeCount * 3);
  const smokeVelocities = [];

  for (let i = 0; i < smokeCount; i += 1) {
    smokePositions[i * 3] = 1.55 + (Math.random() - 0.5) * 1.25;
    smokePositions[i * 3 + 1] = 7.0 + Math.random() * 2.5;
    smokePositions[i * 3 + 2] = 0.75 + (Math.random() - 0.5) * 1.25;
    smokeVelocities.push({
      x: (Math.random() - 0.5) * 0.02,
      y: 0.014 + Math.random() * 0.026,
      z: (Math.random() - 0.5) * 0.02,
    });
  }

  smokeGeometry.setAttribute('position', new THREE.BufferAttribute(smokePositions, 3));
  smokeGeometry.userData = {
    velocities: smokeVelocities,
    originX: 1.55,
    originZ: 0.75,
    spread: 1.25,
    startY: 7.0,
    topY: 12.4,
  };

  const smokeMaterial = new THREE.PointsMaterial({
    map: texture,
    color: 0x9aa8bb,
    size: 1.15,
    transparent: true,
    opacity: 0,
    depthWrite: false,
    alphaTest: 0.01,
    blending: THREE.NormalBlending,
  });

  smokeParticles = new THREE.Points(smokeGeometry, smokeMaterial);
  smokeParticles.renderOrder = 1;
  scene.add(smokeParticles);

  // Soft additive glow at the chimney mouth, visible only during a fire drill.
  fireGlowSprite = new THREE.Sprite(new THREE.SpriteMaterial({
    map: texture,
    color: 0xff3d00,
    transparent: true,
    opacity: 0,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  }));
  fireGlowSprite.position.set(1.55, 6.9, 0.75);
  fireGlowSprite.scale.set(3.2, 3.2, 1);
  fireGlowSprite.renderOrder = 0;
  scene.add(fireGlowSprite);
}

function updateParticleCloud(points, isActive, targetOpacity) {
  if (!points) return;

  points.material.opacity += ((isActive ? targetOpacity : 0) - points.material.opacity) * 0.075;
  if (points.material.opacity <= 0.01) return;

  const positions = points.geometry.attributes.position.array;
  const data = points.geometry.userData;
  const velocities = data.velocities;

  for (let i = 0; i < velocities.length; i += 1) {
    positions[i * 3] += velocities[i].x;
    positions[i * 3 + 1] += velocities[i].y;
    positions[i * 3 + 2] += velocities[i].z;

    if (positions[i * 3 + 1] > data.topY) {
      positions[i * 3] = data.originX + (Math.random() - 0.5) * data.spread;
      positions[i * 3 + 1] = data.startY + Math.random() * 0.45;
      positions[i * 3 + 2] = data.originZ + (Math.random() - 0.5) * data.spread;
    }
  }
  points.geometry.attributes.position.needsUpdate = true;
}

function updateParticles(isFireActive) {
  updateParticleCloud(fireParticles, isFireActive, 0.92);
  updateParticleCloud(smokeParticles, isFireActive, 0.34);
  if (fireGlowSprite) {
    fireGlowSprite.material.opacity += ((isFireActive ? 0.42 : 0) - fireGlowSprite.material.opacity) * 0.08;
  }
}

function animate() {
  requestAnimationFrame(animate);

  const elapsed = clock.getElapsedTime();
  controls.update();

  const isAlarmOn = twinState.actuators.alarm && twinState.actuators.alarm.status === 'ON';
  const isHvacOn = twinState.actuators.hvac && twinState.actuators.hvac.status === 'ON';
  const isVentOn = twinState.actuators.ventilation && twinState.actuators.ventilation.status === 'ON';
  const isLightingOn = twinState.actuators.lighting && twinState.actuators.lighting.status === 'ON';
  const isEnergyAlert = twinState.actuators.energy_alert && twinState.actuators.energy_alert.status === 'ON';

  if (isAlarmOn) {
    const pulse = (Math.sin(elapsed * 8) + 1) / 2;
    wallMesh.material.color.setHex(0x2c0309);
    wallMesh.material.emissive.setHex(0xff0000);
    wallMesh.material.emissiveIntensity = 0.12 + pulse * 0.34;
    roofMesh.material.color.setHex(0x190207);
    roofMesh.material.emissive.setHex(0xd40000);
    roofMesh.material.emissiveIntensity = 0.1 + pulse * 0.3;
    outlineLines.material.color.setHex(0xff3355);
    outlineLines.material.opacity = 0.45 + pulse * 0.45;
    alarmLight.intensity = 1.2 + pulse * 3.4;
    fireLight.intensity = 0.6 + pulse * 2.4;
    if (beaconMaterial) {
      beaconMaterial.emissive.setHex(0xff1744);
      beaconMaterial.emissiveIntensity = 0.8 + pulse * 2.4;
    }
  } else {
    wallMesh.material.color.setHex(0x93a5bd);
    wallMesh.material.emissive.setHex(0x000000);
    wallMesh.material.emissiveIntensity = 0;
    roofMesh.material.color.setHex(0x0e1b2d);
    roofMesh.material.emissive.setHex(0x000000);
    roofMesh.material.emissiveIntensity = 0;
    alarmLight.intensity = 0;
    fireLight.intensity = 0;
    if (beaconMaterial) {
      beaconMaterial.emissive.setHex(0x000000);
      beaconMaterial.emissiveIntensity = 0;
    }
  }

  updateParticles(isAlarmOn);

  if (isHvacOn) {
    hvacFanGroup.rotation.z -= 0.4;
    const cyanPulse = 0.65 + (Math.sin(elapsed * 4) + 1) * 0.15;
    outlineLines.material.color.setHex(0x00e5ff);
    outlineLines.material.opacity = cyanPulse;
    perimeterRingMaterial.color.setHex(0x00e5ff);
    perimeterRingMaterial.opacity = 0.55;
    hvacLight.intensity = 1.9;
    hvacLedMaterial.color.setHex(0x00e5ff);
  } else {
    hvacFanGroup.rotation.z -= 0.006;
    if (!isAlarmOn) {
      outlineLines.material.color.setHex(0x475569);
      outlineLines.material.opacity = 0.55;
    }
    perimeterRingMaterial.color.setHex(0x00e5ff);
    perimeterRingMaterial.opacity = 0.22;
    hvacLight.intensity = 0;
    hvacLedMaterial.color.setHex(0x1e293b);
  }

  // Ventilation turbine and teal exhaust glow.
  if (ventFanGroup) {
    ventFanGroup.rotation.y += isVentOn ? 0.22 : 0.004;
  }
  if (ventBladeMaterial) {
    ventBladeMaterial.emissive.setHex(isVentOn ? 0x0f766e : 0x000000);
    ventBladeMaterial.emissiveIntensity = isVentOn ? 0.9 : 0;
    ventBladeMaterial.color.setHex(isVentOn ? 0x5eead4 : 0x769a9c);
  }
  if (ventLight) ventLight.intensity = isVentOn ? 1.0 : 0;

  // Occupancy lighting warms the glazing and porch; HVAC keeps its cool cast.
  if (windowMaterial) {
    if (isLightingOn) {
      windowMaterial.color.setHex(0xffd9a3);
      windowMaterial.emissive.setHex(0xffb35c);
      windowMaterial.emissiveIntensity = 1.05;
    } else {
      windowMaterial.color.setHex(0x2e9cd1);
      windowMaterial.emissive.setHex(0x0b5e86);
      windowMaterial.emissiveIntensity = 0.55;
    }
  }
  if (porchLightMaterial) {
    porchLightMaterial.color.setHex(isLightingOn ? 0xffc46b : 0x8a6d3d);
  }
  interiorLight.intensity = isLightingOn ? 1.9 + Math.sin(elapsed * 2) * 0.12 : 1.25;

  // Small exterior energy meter LED stays green until a demand advisory fires.
  if (meterLedMaterial) {
    meterLedMaterial.color.setHex(isEnergyAlert ? 0xf59e0b : 0x34d399);
  }

  renderer.render(scene, camera);
}

function onWindowResize() {
  if (!camera || !renderer) return;
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
}

// ---------------------------------------------------------------------------
// WebSocket gateway
// ---------------------------------------------------------------------------
function buildWebSocketUrl() {
  const override = new URLSearchParams(window.location.search).get('ws');
  if (override) return override;
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const host = window.location.hostname || 'localhost';
  return protocol + '//' + host + ':8080';
}

function connectWebSocket() {
  const url = buildWebSocketUrl();
  console.log('[WS] Connecting to ' + url);
  updateConnectionBadge(false, 'WS CONNECTING...');

  try {
    ws = new WebSocket(url);
  } catch (err) {
    console.error('[WS] Unable to create socket:', err);
    scheduleReconnect();
    return;
  }

  ws.onopen = () => {
    twinState.connected = true;
    reconnectAttempts = 0;
    updateConnectionBadge(true, 'LIVE // WS CONNECTED');
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  };

  ws.onmessage = (event) => {
    let message;
    try {
      message = JSON.parse(event.data);
    } catch (err) {
      console.warn('[WS] Ignoring malformed server message');
      return;
    }
    handleServerMessage(message);
  };

  ws.onclose = () => {
    twinState.connected = false;
    updateConnectionBadge(false, 'WS RECONNECTING...');
    scheduleReconnect();
  };

  ws.onerror = () => {
    if (ws && ws.readyState !== WebSocket.CLOSED) ws.close();
  };
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  reconnectAttempts += 1;
  const delay = Math.min(10000, 1200 * reconnectAttempts);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectWebSocket();
  }, delay);
}

function handleServerMessage(message) {
  if (message.type === 'INIT_STATE') {
    twinState.scenarios = Array.isArray(message.scenarios) ? message.scenarios : twinState.scenarios;
    applyState(message.state);
    renderAll();
    if (Array.isArray(message.state && message.state.history)) {
      renderHistory(message.state.history);
    }
    if (!stateInitialized) {
      stateInitialized = true;
      addToast('Digital twin gateway online.', 'success');
    }
    return;
  }

  if (message.type === 'TELEMETRY_UPDATE' || message.type === 'ACTUATOR_UPDATE' ||
      message.type === 'POLICY_UPDATE' || message.type === 'SIMULATION_UPDATE' ||
      message.type === 'SYSTEM_STATUS') {
    applyState(message.state);
    renderAll();
    return;
  }

  if (message.type === 'EVENT_LOG' && message.event) {
    appendLogEntry(message.event);
    return;
  }

  if (message.type === 'COMMAND_RESULT') {
    if (message.result && message.result.message) {
      addToast(message.result.message, message.result.ok === false ? 'error' : 'success');
    }
    if (message.state) {
      applyState(message.state);
      renderAll();
    }
    return;
  }

  if (message.type === 'COMMAND_ERROR') {
    addToast(message.error || 'Command rejected.', 'error');
    renderPolicies();
    return;
  }
}

function applyState(state) {
  if (!state) return;
  if (state.sensors) twinState.sensors = state.sensors;
  if (state.actuators) twinState.actuators = state.actuators;
  if (state.policies) twinState.policies = state.policies;
  if (state.simulation) twinState.simulation = state.simulation;
  if (state.meta) twinState.meta = state.meta;
  if (Array.isArray(state.history)) twinState.history = state.history;
}

function updateConnectionBadge(connected, text) {
  const badge = byId('connection-badge');
  const label = byId('connection-status-text');
  if (badge) badge.className = 'status-badge ' + (connected ? 'connected' : 'disconnected');
  if (label) label.textContent = text;
}

// ---------------------------------------------------------------------------
// Dashboard rendering
// ---------------------------------------------------------------------------
function renderAll() {
  renderTelemetry();
  renderActuators();
  renderPolicies();
  renderSimulationHud();
  renderFreshness();
}

function renderTelemetry() {
  const climate = twinState.sensors.climate || {};
  const air = twinState.sensors.air || {};
  const vision = twinState.sensors.vision || {};

  // Climate ---------------------------------------------------------------
  const temp = isFiniteNumber(climate.temperature) ? climate.temperature : null;
  const moisture = isFiniteNumber(climate.moisture) ? climate.moisture : null;

  setText('val-temperature', temp === null ? '--' : temp.toFixed(1));
  setText('val-moisture', moisture === null ? '--' : moisture.toFixed(1));
  setBarWidth('bar-temperature', temp === null ? 0 : ((temp - 15) / 20) * 100);
  setBarWidth('bar-moisture', moisture === null ? 0 : moisture);

  const badgeClimate = byId('badge-climate');
  if (badgeClimate) {
    if (temp === null || moisture === null) {
      badgeClimate.textContent = 'WAIT';
      badgeClimate.className = 'mini-status normal';
    } else if (temp > 28 && moisture > 60) {
      badgeClimate.textContent = 'HOT & HUMID';
      badgeClimate.className = 'mini-status danger';
    } else if (temp > 28 || moisture > 60) {
      badgeClimate.textContent = 'ELEVATED';
      badgeClimate.className = 'mini-status warning';
    } else {
      badgeClimate.textContent = 'COMFORT';
      badgeClimate.className = 'mini-status normal';
    }
  }

  // Air -------------------------------------------------------------------
  const smoke = isFiniteNumber(air.smoke_level) ? air.smoke_level : null;
  const pressure = isFiniteNumber(air.pressure) ? air.pressure : null;

  setText('val-smoke', smoke === null ? '--' : String(Math.round(smoke)));
  setText('val-pressure', pressure === null ? '--' : pressure.toFixed(1));
  setBarWidth('bar-smoke', smoke === null ? 0 : (smoke / 160) * 100);
  setBarWidth('bar-pressure', pressure === null ? 0 : ((pressure - 995) / 30) * 100);

  const badgeAir = byId('badge-air');
  if (badgeAir) {
    if (smoke === null) {
      badgeAir.textContent = 'WAIT';
      badgeAir.className = 'mini-status normal';
    } else if (smoke > 100) {
      badgeAir.textContent = 'HAZARDOUS';
      badgeAir.className = 'mini-status danger';
    } else if (smoke > 50) {
      badgeAir.textContent = 'MODERATE';
      badgeAir.className = 'mini-status warning';
    } else {
      badgeAir.textContent = 'CLEAN';
      badgeAir.className = 'mini-status normal';
    }
  }

  // Vision ----------------------------------------------------------------
  const fireFound = vision.fire_found === true;
  const confidence = isFiniteNumber(vision.confidence) ? vision.confidence : 0;
  const smokeVisible = vision.smoke_visible === true;

  setText('val-confidence', vision.lastUpdated ? (confidence * 100).toFixed(1) + '%' : '--');
  setBarWidth('bar-confidence', confidence * 100);

  const bbox = byId('cam-bounding-box');
  const bboxConfidence = byId('bbox-confidence');
  const camSmoke = byId('cam-smoke');
  const badgeVision = byId('badge-vision');
  const camStatus = byId('cam-status-label');

  if (bbox) bbox.classList.toggle('hidden', !fireFound);
  if (bboxConfidence) bboxConfidence.textContent = Math.round(confidence * 100) + '%';
  if (camSmoke) camSmoke.classList.toggle('hidden', !(smokeVisible || (smoke !== null && smoke > 50)));

  if (badgeVision) {
    if (!vision.lastUpdated) {
      badgeVision.textContent = 'WAIT';
      badgeVision.className = 'mini-status normal';
    } else if (fireFound) {
      badgeVision.textContent = 'FIRE';
      badgeVision.className = 'mini-status danger';
    } else if (smokeVisible) {
      badgeVision.textContent = 'SMOKE HAZE';
      badgeVision.className = 'mini-status warning';
    } else {
      badgeVision.textContent = 'CLEAR';
      badgeVision.className = 'mini-status normal';
    }
  }

  if (camStatus) {
    if (!vision.lastUpdated) camStatus.textContent = 'OBJECTS: WAITING';
    else if (fireFound) camStatus.textContent = 'OBJECT: FIRE / FLAME';
    else if (smokeVisible) camStatus.textContent = 'OBJECT: SMOKE ONLY';
    else camStatus.textContent = 'OBJECTS: NONE';
  }
}

function setBarWidth(id, percent) {
  const bar = byId(id);
  if (bar) bar.style.width = clamp(percent, 0, 100).toFixed(1) + '%';
}

function renderActuators() {
  const alarm = twinState.actuators.alarm || { status: 'OFF' };
  const hvac = twinState.actuators.hvac || { status: 'OFF' };
  const isAlarmOn = alarm.status === 'ON';
  const isHvacOn = hvac.status === 'ON';

  const alarmBadge = byId('state-alarm');
  const alarmText = byId('text-alarm');
  const alarmSource = byId('trigger-alarm-source');
  const emergencyBanner = byId('emergency-banner');
  const emergencyText = byId('emergency-banner-text');

  if (alarmBadge) alarmBadge.className = 'actuator-badge ' + (isAlarmOn ? 'on emergency' : 'off');
  if (alarmText) alarmText.textContent = isAlarmOn ? 'ALARM: ACTIVE' : 'ALARM: OFF';
  if (alarmSource) alarmSource.textContent = alarm.trigger || (isAlarmOn ? 'Hazard detected' : 'Normal conditions');
  if (emergencyBanner) emergencyBanner.classList.toggle('hidden', !isAlarmOn);
  if (emergencyText) emergencyText.textContent = 'FIRE EMERGENCY - ' + (alarm.trigger || 'ALARM ACTIVE');

  const hvacBadge = byId('state-hvac');
  const hvacText = byId('text-hvac');
  const hvacMode = byId('mode-hvac');
  if (hvacBadge) hvacBadge.className = 'actuator-badge ' + (isHvacOn ? 'on hvac-active' : 'off');
  if (hvacText) hvacText.textContent = isHvacOn ? 'HVAC: COOLING' : 'HVAC: IDLE';
  if (hvacMode) {
    if (!isHvacOn) hvacMode.textContent = 'Standby';
    else if (hvac.mode === 'COOLING_AND_DEHUMIDIFYING') hvacMode.textContent = 'Cooling + Dehumidifying';
    else hvacMode.textContent = hvac.mode || 'Cooling';
  }

  const sceneEffect = byId('scene-effect-overlay');
  if (sceneEffect) {
    sceneEffect.classList.toggle('alarm', isAlarmOn);
    sceneEffect.classList.toggle('hvac', !isAlarmOn && isHvacOn);
  }

  const reaction = byId('twin-reaction-alert');
  const reactionText = byId('twin-reaction-text');
  if (reaction && reactionText) {
    if (isAlarmOn) {
      reaction.classList.remove('hidden');
      reaction.classList.remove('hvac-reaction');
      reactionText.textContent = 'FIRE REACTION // WALLS PULSING RED';
    } else if (isHvacOn) {
      reaction.classList.remove('hidden');
      reaction.classList.add('hvac-reaction');
      reactionText.textContent = 'HVAC REACTION // CYAN OUTLINE + FAN';
    } else {
      reaction.classList.add('hidden');
      reaction.classList.remove('hvac-reaction');
    }
  }
}

function renderPolicies() {
  ['fire_safety', 'climate_comfort'].forEach((policyId) => {
    const policy = twinState.policies[policyId];
    if (!policy) return;

    const checkbox = byId('toggle-policy-' + policyId);
    const label = byId('policy-label-' + policyId);
    if (checkbox) checkbox.checked = policy.enabled;
    if (label) {
      label.textContent = policy.enabled ? 'ARMED' : 'DISARMED';
      label.classList.toggle('off', !policy.enabled);
    }
  });
}

function renderSimulationHud() {
  const simulation = twinState.simulation || {};
  const hud = byId('simulation-hud');
  if (!hud) return;

  const scenario = simulation.scenario || 'nominal';
  const active = simulation.active === true;
  hud.classList.toggle('hidden', !active);
  hud.classList.remove('tone-critical', 'tone-warning');
  if (active) {
    const definition = twinState.scenarios.find((item) => item.id === scenario);
    const tone = definition ? definition.tone : 'warning';
    if (tone === 'critical' || tone === 'warning') hud.classList.add('tone-' + tone);

    setText('simulation-icon', definition ? definition.icon : 'SIM');
    setText('simulation-label', simulation.label || scenario);
    hud.title = simulation.description || '';

    const remainingToExpiry = simulation.expiresAt
      ? Math.max(0, Math.ceil((Date.parse(simulation.expiresAt) - Date.now()) / 1000))
      : Number(simulation.remainingSeconds || 0);
    const remaining = Number.isFinite(remainingToExpiry) ? remainingToExpiry : 0;
    setText('sim-countdown', String(remaining));

    const duration = Number(simulation.durationSeconds || 0);
    const percent = duration > 0 ? clamp((remaining / duration) * 100, 0, 100) : 0;
    const progress = byId('sim-progress-fill');
    if (progress) progress.style.width = percent.toFixed(1) + '%';
  }

  document.querySelectorAll('[data-scenario]').forEach((button) => {
    const isActive = active && button.getAttribute('data-scenario') === scenario;
    button.classList.toggle('scenario-active', isActive);
    button.setAttribute('aria-pressed', isActive ? 'true' : 'false');
  });
}

function renderFreshness() {
  renderSensorFreshness('climate', 'fresh-climate');
  renderSensorFreshness('air', 'fresh-air');
  renderSensorFreshness('vision', 'fresh-vision');
}

function renderSensorFreshness(sensorKey, elementId) {
  const sensor = twinState.sensors[sensorKey] || {};
  const element = byId(elementId);
  if (!element) return;
  const age = formatAge(sensor.lastUpdated);
  const stale = age.stale || !twinState.connected;
  element.textContent = formatFreshness(sensor.lastUpdated, stale);
  element.classList.toggle('online', !stale && age.ageSeconds !== null);
  element.classList.toggle('stale', stale && age.ageSeconds !== null);

  const badge = byId(sensorKey === 'vision' ? 'badge-vision' : 'badge-' + sensorKey);
  if (badge && stale && age.ageSeconds !== null && sensor.lastUpdated) {
    badge.textContent = 'STALE';
    badge.className = 'mini-status warning';
  }
}

// ---------------------------------------------------------------------------
// Event log & toasts
// ---------------------------------------------------------------------------
function eventClass(event) {
  if (event.severity === 'critical') return 'critical';
  if (event.category === 'FIRE_POLICY') return 'alarm';
  if (event.category === 'HVAC_POLICY') return 'hvac';
  if (event.category === 'SIMULATION') return 'simulation';
  if (event.category === 'POLICY_CONTROL') return 'policy';
  if (event.severity === 'success') return 'success';
  if (event.category === 'SYSTEM') return 'system';
  return 'info';
}

function formatEventTime(event) {
  if (event.timestamp) {
    const date = new Date(event.timestamp);
    if (!Number.isNaN(date.getTime())) {
      return date.toLocaleTimeString('en-GB', { hour12: false });
    }
  }
  return new Date().toLocaleTimeString('en-GB', { hour12: false });
}

function appendLogEntry(event, skipTrim) {
  const container = byId('event-log-container');
  if (!container) return;

  const row = document.createElement('div');
  row.className = 'log-entry ' + eventClass(event);

  const time = document.createElement('span');
  time.className = 'log-time';
  time.textContent = '[' + formatEventTime(event) + ']';

  const message = document.createElement('span');
  message.className = 'log-msg';
  message.textContent = event.message || '';

  row.appendChild(time);
  row.appendChild(message);
  container.prepend(row);

  eventCount = Math.max(eventCount + 1, container.children.length);
  setText('log-count', eventCount + ' events');

  if (!skipTrim) {
    while (container.children.length > 60) {
      container.removeChild(container.lastChild);
    }
  }
}

function renderHistory(history) {
  const container = byId('event-log-container');
  if (!container) return;
  container.innerHTML = '';
  eventCount = 0;

  const events = Array.isArray(history) ? history : [];
  events.slice().reverse().forEach((event) => appendLogEntry(event, true));
  while (container.children.length > 60) container.removeChild(container.lastChild);
  setText('log-count', events.length + ' events');
}

function addToast(message, type) {
  const container = byId('toast-container');
  if (!container || !message) return;

  const toast = document.createElement('div');
  toast.className = 'toast ' + (type || '');
  toast.textContent = message;
  container.appendChild(toast);

  setTimeout(() => {
    toast.classList.add('fade-out');
    setTimeout(() => toast.remove(), 250);
  }, 3800);
}

// ---------------------------------------------------------------------------
// Command controls
// ---------------------------------------------------------------------------
function sendCommand(payload) {
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    addToast('The twin gateway is not connected yet.', 'error');
    return false;
  }
  ws.send(JSON.stringify(payload));
  return true;
}

function startScenario(scenarioId) {
  const duration = Number(twinState.selectedDuration) || 45;
  if (!sendCommand({ action: 'START_SCENARIO', scenario: scenarioId, durationSeconds: duration, actor: 'web-ui' })) {
    return;
  }
  const button = document.querySelector('[data-scenario="' + scenarioId + '"]');
  if (button) button.classList.add('busy');
  setTimeout(() => {
    const currentButton = document.querySelector('[data-scenario="' + scenarioId + '"]');
    if (currentButton) currentButton.classList.remove('busy');
  }, 800);
}

function stopScenario() {
  sendCommand({ action: 'STOP_SIMULATION', actor: 'web-ui' });
}

function setPolicy(policyId, enabled) {
  if (!sendCommand({ action: 'SET_POLICY_ENABLED', policyId, enabled, actor: 'web-ui' })) {
    const policy = twinState.policies[policyId];
    const checkbox = byId('toggle-policy-' + policyId);
    if (policy && checkbox) checkbox.checked = policy.enabled;
  }
}

function setupUserControls() {
  document.querySelectorAll('[data-scenario]').forEach((button) => {
    button.addEventListener('click', () => {
      startScenario(button.getAttribute('data-scenario'));
    });
  });

  const resetButton = byId('btn-reset');
  if (resetButton) resetButton.addEventListener('click', stopScenario);

  const stopButton = byId('btn-stop-sim');
  if (stopButton) stopButton.addEventListener('click', stopScenario);

  const durationSelect = byId('sim-duration');
  if (durationSelect) {
    durationSelect.addEventListener('change', () => {
      twinState.selectedDuration = Number(durationSelect.value) || 45;
    });
  }

  const fireToggle = byId('toggle-policy-fire_safety');
  if (fireToggle) {
    fireToggle.addEventListener('change', () => setPolicy('fire_safety', fireToggle.checked));
  }

  const climateToggle = byId('toggle-policy-climate_comfort');
  if (climateToggle) {
    climateToggle.addEventListener('change', () => setPolicy('climate_comfort', climateToggle.checked));
  }

  const cameraButtons = {
    'btn-cam-iso': 'iso',
    'btn-cam-front': 'front',
    'btn-cam-top': 'top',
    'btn-cam-hvac': 'hvac',
  };

  Object.entries(cameraButtons).forEach(([buttonId, presetKey]) => {
    const button = byId(buttonId);
    if (!button) return;

    button.addEventListener('click', () => {
      document.querySelectorAll('.cam-btn').forEach((item) => item.classList.remove('active'));
      button.classList.add('active');
      const preset = CAMERA_PRESETS[presetKey];
      if (preset && camera && controls) {
        camera.position.set(...preset.pos);
        controls.target.set(...preset.target);
        controls.update();
      }
    });
  });

  window.addEventListener('keydown', (event) => {
    if (event.target && ['INPUT', 'SELECT', 'TEXTAREA'].includes(event.target.tagName)) return;
    if (event.key === '1') startScenario('fire');
    if (event.key === '2') startScenario('smoke');
    if (event.key === '3') startScenario('heatwave');
    if (event.key === '0' || event.key === 'Escape') stopScenario();
  });
}

function updateClock() {
  const clockElement = byId('clock-display');
  if (!clockElement) return;
  clockElement.textContent = new Date().toLocaleTimeString('en-GB', { hour12: false });
}

function updateLiveIndicators() {
  renderFreshness();
  renderSimulationHud();
  updateClock();
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------
window.addEventListener('DOMContentLoaded', () => {
  setupUserControls();
  updateClock();
  setInterval(updateLiveIndicators, 1000);

  try {
    initThreeScene();
  } catch (err) {
    console.error('[3D] Initialization failed:', err);
    const fallback = byId('webgl-fallback');
    if (fallback) fallback.classList.remove('hidden');
    addToast('3D view unavailable; telemetry remains live.', 'error');
  }

  connectWebSocket();
});