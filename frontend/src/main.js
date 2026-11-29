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
    air: { smoke_level: null, co2_ppm: null, pressure: null, lastUpdated: null, online: false, scenario: 'nominal' },
    vision: { fire_found: false, confidence: 0, smoke_visible: false, lastUpdated: null, online: false, scenario: 'nominal' },
    occupancy: { occupied: false, people: 0, lux: null, lastUpdated: null, online: false, scenario: 'nominal' },
    energy: { power_kw: null, voltage: null, current_a: null, energy_today_kwh: null, lastUpdated: null, online: false, scenario: 'nominal' },
  },
  actuators: {
    alarm: { status: 'OFF', trigger: 'Awaiting telemetry' },
    hvac: { status: 'OFF', mode: 'IDLE' },
    ventilation: { status: 'OFF', mode: 'CLOSED' },
    lighting: { status: 'OFF', mode: 'AMBIENT' },
    energy_alert: { status: 'OFF', mode: 'NORMAL' },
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
  replay: {
    active: false,
    playing: false,
    mode: 'live',
    samples: [],
    index: -1,
    timer: null,
    selectedId: null,
  },
  recording: {
    samples: [],
    selectedId: null,
  },
};

let ws = null;
let reconnectTimer = null;
let reconnectAttempts = 0;
let stateInitialized = false;
let eventCount = 0;
let recordingRefreshTimer = null;
let labDebounce = null;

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
  iso: { pos: [14.5, 11.5, 17.5], target: [0, 0.3, 0] },
  front: { pos: [0, 5.2, 21], target: [0, 1.0, 0] },
  top: { pos: [0.1, 24, 0.1], target: [0, 0.2, 0] },
  hvac: { pos: [7.6, 4.4, 6.8], target: [3.8, 1.6, 0] },
};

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

function buildApiBase() {
  const override = new URLSearchParams(window.location.search).get('api');
  if (override) return override.replace(/\/$/, '');
  const protocol = window.location.protocol === 'https:' ? 'https:' : 'http:';
  const host = window.location.hostname || 'localhost';
  return protocol + '//' + host + ':8080';
}

const API_BASE = buildApiBase();

function connectWebSocket() {
  const url = buildWebSocketUrl();
  console.log('[WS] Connecting to ' + url);
  updateConnectionBadge(false, 'CONNECTING');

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
    updateConnectionBadge(true, 'LIVE');
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    fetchRecording();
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
    updateConnectionBadge(false, 'RECONNECTING');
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
    if (twinState.replay.active) return;
    applyState(message.state);
    renderAll();
    if (message.state && Array.isArray(message.state.history)) renderHistory(message.state.history);
    if (!stateInitialized) {
      stateInitialized = true;
      addToast('Twin gateway online. Recorder is live.', 'success');
    }
    return;
  }

  if (message.type === 'RECORDING_SAMPLE' && message.sample) {
    addRecordingSample(message.sample, message.count);
    return;
  }

  if (message.type === 'RECORDING_CLEARED') {
    twinState.recording.samples = [];
    twinState.recording.selectedId = null;
    renderRecordingTable();
    setText('recording-count', '0 samples');
    if (twinState.replay.active) exitReplay(true);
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
    if (message.state && !twinState.replay.active) {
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

  if (message.type === 'TELEMETRY_UPDATE' || message.type === 'ACTUATOR_UPDATE' ||
      message.type === 'POLICY_UPDATE' || message.type === 'SIMULATION_UPDATE' ||
      message.type === 'SYSTEM_STATUS') {
    if (twinState.replay.active) return;
    applyState(message.state);
    renderAll();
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
  if (badge) badge.className = 'connection-badge ' + (connected ? 'connected' : 'disconnected');
  if (label) label.textContent = text;
}

// ---------------------------------------------------------------------------
// Small DOM/number helpers
// ---------------------------------------------------------------------------
function byId(id) {
  return document.getElementById(id);
}

function setText(id, text) {
  const node = byId(id);
  if (node) node.textContent = text;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function setBar(id, percent) {
  const bar = byId(id);
  if (bar) bar.style.width = clamp(percent, 0, 100).toFixed(1) + '%';
}

function setTag(id, text, tone) {
  const tag = byId(id);
  if (!tag) return;
  tag.textContent = text;
  tag.className = 'state-tag ' + (tone || '');
}

function formatAge(iso) {
  if (!iso) return { ageSeconds: null, stale: true };
  const timestamp = Date.parse(iso);
  if (!Number.isFinite(timestamp)) return { ageSeconds: null, stale: true };
  const ageSeconds = Math.max(0, Math.round((Date.now() - timestamp) / 1000));
  return { ageSeconds, stale: ageSeconds * 1000 > SENSOR_STALE_MS };
}

function formatFreshness(iso) {
  const age = formatAge(iso);
  if (age.ageSeconds === null) return 'WAITING FOR TELEMETRY';
  if (age.stale || !twinState.connected) return 'STALE / LAST FRAME ' + age.ageSeconds + 's AGO';
  return 'LIVE / ' + age.ageSeconds + 's AGO';
}

function formatClock(iso) {
  const date = iso ? new Date(iso) : new Date();
  if (Number.isNaN(date.getTime())) return '--:--:--';
  return date.toLocaleTimeString('en-GB', { hour12: false });
}

function valueOrDash(value, digits) {
  if (!isFiniteNumber(value)) return '--';
  return digits === undefined ? String(value) : value.toFixed(digits);
}

// ---------------------------------------------------------------------------
// Sensor rendering
// ---------------------------------------------------------------------------
function renderAll() {
  renderTelemetry();
  renderPolicies();
  renderActuators();
  renderSimulationHud();
  renderReplayUi();
  renderFreshness();
  maybeFillLabFromLive();
}

function renderTelemetry() {
  const climate = twinState.sensors.climate || {};
  const air = twinState.sensors.air || {};
  const vision = twinState.sensors.vision || {};
  const occupancy = twinState.sensors.occupancy || {};
  const energy = twinState.sensors.energy || {};

  // Climate ---------------------------------------------------------------
  const temperature = isFiniteNumber(climate.temperature) ? climate.temperature : null;
  const moisture = isFiniteNumber(climate.moisture) ? climate.moisture : null;
  setText('val-temperature', valueOrDash(temperature, 1));
  setText('val-moisture', valueOrDash(moisture, 1));
  setBar('bar-temperature', temperature === null ? 0 : ((temperature - 15) / 20) * 100);
  setBar('bar-moisture', moisture === null ? 0 : moisture);

  if (temperature === null || moisture === null) {
    setTag('badge-climate', 'WAIT', '');
  } else if (temperature > 28 && moisture > 60) {
    setTag('badge-climate', 'HOT / HUMID', 'danger');
  } else if (temperature > 28 || moisture > 60) {
    setTag('badge-climate', 'ELEVATED', 'warning');
  } else {
    setTag('badge-climate', 'COMFORT', 'normal');
  }

  // Air -------------------------------------------------------------------
  const smoke = isFiniteNumber(air.smoke_level) ? air.smoke_level : null;
  const co2 = isFiniteNumber(air.co2_ppm) ? air.co2_ppm : null;
  const pressure = isFiniteNumber(air.pressure) ? air.pressure : null;
  setText('val-smoke', smoke === null ? '--' : String(Math.round(smoke)));
  setText('val-co2', co2 === null ? '--' : String(Math.round(co2)));
  setText('val-pressure', valueOrDash(pressure, 1));
  setBar('bar-smoke', smoke === null ? 0 : (smoke / 160) * 100);
  setBar('bar-co2', co2 === null ? 0 : ((co2 - 380) / 1200) * 100);
  setBar('bar-pressure', pressure === null ? 0 : ((pressure - 995) / 30) * 100);

  if (smoke === null) {
    setTag('badge-air', 'WAIT', '');
  } else if (smoke > 100) {
    setTag('badge-air', 'HAZARD', 'danger');
  } else if (co2 !== null && co2 > 900) {
    setTag('badge-air', 'CO2 HIGH', 'danger');
  } else if (smoke > 40 || (co2 !== null && co2 > 700)) {
    setTag('badge-air', 'VENT', 'warning');
  } else {
    setTag('badge-air', 'CLEAN', 'normal');
  }

  // Vision ----------------------------------------------------------------
  const fireFound = vision.fire_found === true;
  const confidence = isFiniteNumber(vision.confidence) ? vision.confidence : 0;
  const smokeVisible = vision.smoke_visible === true;
  const cameraBox = byId('cam-bounding-box');
  const cameraSmoke = byId('cam-smoke');
  const cameraStatus = byId('cam-status-label');

  setText('val-confidence', vision.lastUpdated ? (confidence * 100).toFixed(1) + '%' : '--');
  if (cameraBox) cameraBox.classList.toggle('hidden', !fireFound);
  setText('bbox-confidence', Math.round(confidence * 100) + '%');
  if (cameraSmoke) cameraSmoke.classList.toggle('hidden', !(smokeVisible || (smoke !== null && smoke > 50)));

  if (!vision.lastUpdated) {
    setTag('badge-vision', 'WAIT', '');
    if (cameraStatus) cameraStatus.textContent = 'OBJECTS: WAITING';
  } else if (fireFound) {
    setTag('badge-vision', 'FIRE', 'danger');
    if (cameraStatus) cameraStatus.textContent = 'OBJECT: FIRE / FLAME';
  } else if (smokeVisible) {
    setTag('badge-vision', 'SMOKE HAZE', 'warning');
    if (cameraStatus) cameraStatus.textContent = 'OBJECT: SMOKE ONLY';
  } else {
    setTag('badge-vision', 'CLEAR', 'normal');
    if (cameraStatus) cameraStatus.textContent = 'OBJECTS: NONE';
  }

  // Occupancy -------------------------------------------------------------
  const occupied = occupancy.occupied === true;
  const people = isFiniteNumber(occupancy.people) ? occupancy.people : 0;
  const lux = isFiniteNumber(occupancy.lux) ? occupancy.lux : null;
  setText('val-occupied', occupancy.lastUpdated ? (occupied ? 'YES' : 'NO') : '--');
  setText('val-people', people === 1 ? '1 person' : people + ' people');
  setText('val-lux', valueOrDash(lux, 1));
  setBar('bar-lux', lux === null ? 0 : (lux / 500) * 100);

  if (!occupancy.lastUpdated) {
    setTag('badge-occupancy', 'WAIT', '');
  } else if (!occupied) {
    setTag('badge-occupancy', 'VACANT', 'normal');
  } else if (lux !== null && lux < 80) {
    setTag('badge-occupancy', 'DARK', 'warning');
  } else {
    setTag('badge-occupancy', 'PRESENT', 'normal');
  }

  // Energy ----------------------------------------------------------------
  const power = isFiniteNumber(energy.power_kw) ? energy.power_kw : null;
  const voltage = isFiniteNumber(energy.voltage) ? energy.voltage : null;
  const energyToday = isFiniteNumber(energy.energy_today_kwh) ? energy.energy_today_kwh : null;
  setText('val-power', valueOrDash(power, 2));
  setText('val-voltage', valueOrDash(voltage, 1));
  setText('val-energy-today', valueOrDash(energyToday, 2));
  setBar('bar-power', power === null ? 0 : (power / 6) * 100);

  if (!energy.lastUpdated) {
    setTag('badge-energy', 'WAIT', '');
  } else if (power !== null && power > 4.0) {
    setTag('badge-energy', 'PEAK', 'danger');
  } else if (power !== null && power > 3.2) {
    setTag('badge-energy', 'HIGH', 'warning');
  } else {
    setTag('badge-energy', 'NORMAL', 'normal');
  }
}

function renderFreshness() {
  const map = {
    climate: 'fresh-climate',
    air: 'fresh-air',
    vision: 'fresh-vision',
    occupancy: 'fresh-occupancy',
    energy: 'fresh-energy',
  };
  const replaySample = twinState.replay.active ? currentReplaySample() : null;
  for (const [sensorKey, elementId] of Object.entries(map)) {
    const sensor = twinState.sensors[sensorKey] || {};
    const element = byId(elementId);
    if (!element) continue;
    if (twinState.replay.active) {
      const stamp = replaySample ? formatClock(replaySample.timestamp) : '--:--:--';
      element.textContent = (twinState.replay.mode === 'lab' ? 'LAB / ' : 'RECORDED / ') + stamp;
      element.classList.add('online');
      element.classList.remove('stale');
      continue;
    }
    const age = formatAge(sensor.lastUpdated);
    element.textContent = formatFreshness(sensor.lastUpdated);
    element.classList.toggle('online', !age.stale && age.ageSeconds !== null && twinState.connected);
    element.classList.toggle('stale', (age.stale || !twinState.connected) && age.ageSeconds !== null);
  }
  // Fault badges must win over the normal freshness text (health.js).
  if (typeof renderSensorHealth === 'function') renderSensorHealth();
}

// ---------------------------------------------------------------------------
// Policy & actuator rendering
// ---------------------------------------------------------------------------
const POLICY_VIEW = {
  fire_safety: {
    actuator: 'alarm',
    state: 'state-alarm',
    detail: 'trigger-alarm-source',
    label: 'policy-label-fire_safety',
    toggle: 'toggle-policy-fire_safety',
  },
  climate_comfort: {
    actuator: 'hvac',
    state: 'state-hvac',
    detail: 'mode-hvac',
    label: 'policy-label-climate_comfort',
    toggle: 'toggle-policy-climate_comfort',
  },
  air_quality: {
    actuator: 'ventilation',
    state: 'state-ventilation',
    detail: 'mode-ventilation',
    label: 'policy-label-air_quality',
    toggle: 'toggle-policy-air_quality',
  },
  occupancy_lighting: {
    actuator: 'lighting',
    state: 'state-lighting',
    detail: 'mode-lighting',
    label: 'policy-label-occupancy_lighting',
    toggle: 'toggle-policy-occupancy_lighting',
  },
  peak_demand: {
    actuator: 'energy_alert',
    state: 'state-energy-alert',
    detail: 'mode-energy-alert',
    label: 'policy-label-peak_demand',
    toggle: 'toggle-policy-peak_demand',
  },
};

function actuatorIsOn(name) {
  const actuator = twinState.actuators[name];
  return Boolean(actuator && actuator.status === 'ON');
}

function renderPolicies() {
  for (const [policyId, view] of Object.entries(POLICY_VIEW)) {
    const policy = twinState.policies[policyId] || {};
    const actuator = twinState.actuators[view.actuator] || {};
    const active = actuator.status === 'ON';
    const card = document.querySelector('[data-policy="' + policyId + '"]');
    const state = byId(view.state);
    const label = byId(view.label);
    const toggle = byId(view.toggle);

    if (state) {
      state.textContent = active ? 'ON' : 'OFF';
      state.classList.toggle('on', active);
    }
    if (card) {
      card.classList.toggle('active', active);
      card.classList.toggle('disarmed', policy.enabled === false);
    }
    if (label) {
      label.textContent = policy.enabled === false ? 'DISARMED' : 'ARMED';
      label.classList.toggle('off', policy.enabled === false);
    }
    if (toggle) toggle.checked = policy.enabled !== false;
  }

  setText('state-alarm', actuatorIsOn('alarm') ? 'ON' : 'OFF');
  setText('state-hvac', actuatorIsOn('hvac') ? 'ON' : 'OFF');
  setText('state-ventilation', actuatorIsOn('ventilation') ? 'ON' : 'OFF');
  setText('state-lighting', actuatorIsOn('lighting') ? 'ON' : 'OFF');
  setText('state-energy-alert', actuatorIsOn('energy_alert') ? 'ON' : 'OFF');

  const alarm = twinState.actuators.alarm || {};
  const hvac = twinState.actuators.hvac || {};
  const vent = twinState.actuators.ventilation || {};
  const light = twinState.actuators.lighting || {};
  const energy = twinState.actuators.energy_alert || {};

  setText('trigger-alarm-source', alarm.trigger || 'Awaiting telemetry');
  setText('mode-hvac', hvac.status === 'ON' ? 'Cooling / dehumidifying' : 'Standby');
  setText('mode-ventilation', vent.status === 'ON' ? 'Fresh air' : 'Closed');
  setText('mode-lighting', light.status === 'ON' ? 'Occupancy' : 'Ambient');
  setText('mode-energy-alert', energy.status === 'ON' ? 'Peak advisory' : 'Normal');

  const switchValues = {
    fire_safety: twinState.policies.fire_safety,
    climate_comfort: twinState.policies.climate_comfort,
    air_quality: twinState.policies.air_quality,
    occupancy_lighting: twinState.policies.occupancy_lighting,
    peak_demand: twinState.policies.peak_demand,
  };
  for (const [policyId, policy] of Object.entries(switchValues)) {
    const toggle = byId('toggle-policy-' + policyId);
    if (toggle && policy) toggle.checked = policy.enabled !== false;
  }
}

function renderActuators() {
  const alarmOn = actuatorIsOn('alarm');
  const hvacOn = actuatorIsOn('hvac');
  const ventOn = actuatorIsOn('ventilation');
  const lightOn = actuatorIsOn('lighting');
  const energyOn = actuatorIsOn('energy_alert');

  const banner = byId('emergency-banner');
  if (banner) banner.classList.toggle('hidden', !alarmOn);
  if (alarmOn) setText('emergency-banner-text', 'FIRE EMERGENCY / ' + (twinState.actuators.alarm.trigger || 'ALARM ACTIVE'));

  const effect = byId('scene-effect-overlay');
  if (effect) {
    effect.classList.toggle('alarm', alarmOn);
    effect.classList.toggle('hvac', hvacOn && !alarmOn);
  }

  const reaction = byId('twin-reaction-alert');
  const reactionText = byId('twin-reaction-text');
  if (!reaction || !reactionText) return;

  const reactions = [];
  if (alarmOn) reactions.push({ tone: 'fire', text: 'FIRE / WALLS PULSING RED' });
  if (hvacOn) reactions.push({ tone: 'hvac', text: 'HVAC / CYAN OUTLINE + FAN' });
  if (ventOn) reactions.push({ tone: 'vent', text: 'VENT / ROOF TURBINE ACTIVE' });
  if (lightOn) reactions.push({ tone: 'lighting', text: 'LIGHTS / WARM GLAZING' });
  if (energyOn) reactions.push({ tone: 'energy', text: 'PEAK / DEMAND ADVISORY' });

  reaction.classList.remove('fire', 'hvac', 'vent', 'lighting', 'energy');
  if (reactions.length === 0) {
    reaction.classList.add('hidden');
  } else {
    reaction.classList.remove('hidden');
    reaction.classList.add(reactions[0].tone);
    const additional = reactions.length > 1 ? '  +' + (reactions.length - 1) : '';
    reactionText.textContent = reactions[0].text + additional;
    reaction.title = reactions.map((item) => item.text).join(' / ');
  }
}

function renderSimulationHud() {
  const simulation = twinState.simulation || {};
  const hud = byId('simulation-hud');
  if (!hud) return;

  const active = simulation.active === true && !twinState.replay.active;
  hud.classList.toggle('hidden', !active);
  hud.classList.remove('tone-critical', 'tone-warning');
  if (!active) {
    document.querySelectorAll('[data-scenario]').forEach((button) => button.classList.remove('active'));
    return;
  }

  const definition = twinState.scenarios.find((item) => item.id === simulation.scenario);
  if (definition) {
    if (definition.tone === 'critical' || definition.tone === 'warning') hud.classList.add('tone-' + definition.tone);
    setText('simulation-icon', definition.icon || 'SIM');
  }
  setText('simulation-label', simulation.label || simulation.scenario || 'Scenario');
  hud.title = simulation.description || '';

  const remaining = simulation.expiresAt
    ? Math.max(0, Math.ceil((Date.parse(simulation.expiresAt) - Date.now()) / 1000))
    : Number(simulation.remainingSeconds || 0);
  setText('sim-countdown', String(Number.isFinite(remaining) ? remaining : 0));
  const duration = Number(simulation.durationSeconds || 0);
  const progress = byId('sim-progress-fill');
  if (progress) progress.style.width = (duration > 0 ? clamp((remaining / duration) * 100, 0, 100) : 0) + '%';

  document.querySelectorAll('[data-scenario]').forEach((button) => {
    const isActive = button.getAttribute('data-scenario') === simulation.scenario;
    button.classList.toggle('active', isActive);
  });
}

// ---------------------------------------------------------------------------
// Recording & replay
// ---------------------------------------------------------------------------
function addRecordingSample(sample, count) {
  if (!sample) return;
  const existingIndex = twinState.recording.samples.findIndex((item) => item.id === sample.id);
  if (existingIndex >= 0) {
    twinState.recording.samples[existingIndex] = sample;
  } else {
    twinState.recording.samples.unshift(sample);
  }
  twinState.recording.samples = twinState.recording.samples.slice(0, 360);
  setText('recording-count', (count || twinState.recording.samples.length) + ' samples');
  renderRecordingTable();
}

function fetchRecording() {
  fetch(API_BASE + '/api/recording?limit=360')
    .then((response) => {
      if (!response.ok) throw new Error('HTTP ' + response.status);
      return response.json();
    })
    .then((payload) => {
      if (!payload.ok) throw new Error(payload.error || 'Recorder error');
      twinState.recording.samples = Array.isArray(payload.samples) ? payload.samples : [];
      setText('recording-count', payload.count + ' samples');
      setText('recording-status', 'REC');
      renderRecordingTable();
      if (!twinState.replay.active) updateReplayReadout(null);
    })
    .catch((err) => {
      setText('recording-status', 'OFFLINE');
      console.warn('[RECORDER] Could not fetch recording:', err.message);
    });
}

function sampleValue(sample, group, key, digits) {
  const value = sample && sample.sensors && sample.sensors[group] ? sample.sensors[group][key] : null;
  return valueOrDash(value, digits);
}
