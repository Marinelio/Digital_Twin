/**
 * Smart Home Digital Twin - Backend Policy Engine & Real-time Gateway
 * ====================================================================
 * This process is the only service that evaluates automation policies and
 * dispatches actuator commands.  Virtual sensors remain the only publishers of
 * sensor telemetry; the simulation orchestrator asks them to enter a scenario
 * over MQTT instead of injecting fake readings directly.
 *
 * Responsibilities
 * - Subscribe to sensor telemetry and actuator acknowledgements.
 * - Evaluate the fire-safety and climate-comfort policies (with hysteresis).
 * - Orchestrate timed simulation scenarios for every sensor container.
 * - Stream state to the 3D web client over WebSocket.
 * - Expose a small HTTP API for state, scenarios and policy control.
 */

'use strict';

const http = require('http');
const crypto = require('crypto');
const mqtt = require('mqtt');
const WebSocket = require('ws');

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------
const MQTT_BROKER_HOST = process.env.MQTT_BROKER || 'mqtt-broker';
const MQTT_BROKER_PORT = process.env.MQTT_PORT || '1883';
const MQTT_URL = 'mqtt://' + MQTT_BROKER_HOST + ':' + MQTT_BROKER_PORT;
const WS_PORT = Number.parseInt(process.env.WS_PORT || '8080', 10);
const SIMULATION_TOPIC = process.env.SIMULATION_TOPIC || 'home/simulation/control';
const SENSOR_STALE_MS = Number.parseInt(process.env.SENSOR_STALE_MS || '12000', 10);
const MAX_SIMULATION_SECONDS = Number.parseInt(process.env.MAX_SIMULATION_SECONDS || '300', 10);
const APP_VERSION = '2.0.0';
const PROCESS_STARTED_AT = new Date().toISOString();

// ---------------------------------------------------------------------------
// Scenario catalogue
// ---------------------------------------------------------------------------
const SCENARIOS = {
  nominal: {
    id: 'nominal',
    label: 'Nominal',
    icon: 'OK',
    tone: 'normal',
    description: 'All virtual sensors return to comfortable ambient conditions.',
    defaultDurationSeconds: 0,
    expectedActuators: [],
  },
  fire: {
    id: 'fire',
    label: 'Fire Drill',
    icon: 'FIRE',
    tone: 'critical',
    description: 'Camera detects flames, smoke rises and indoor air heats up. Fire safety policy should trip.',
    defaultDurationSeconds: 45,
    expectedActuators: ['alarm'],
  },
  smoke: {
    id: 'smoke',
    label: 'Smoke Spike',
    icon: 'SMOKE',
    tone: 'critical',
    description: 'Particulate smoke crosses the 100 ppm trip point without a camera fire detection.',
    defaultDurationSeconds: 45,
    expectedActuators: ['alarm'],
  },
  heatwave: {
    id: 'heatwave',
    label: 'Heatwave',
    icon: 'HEAT',
    tone: 'warning',
    description: 'Temperature and humidity climb together above the comfort thresholds, starting HVAC cooling.',
    defaultDurationSeconds: 60,
    expectedActuators: ['hvac'],
  },
};

const DEFAULT_SCENARIO_DURATIONS = Object.fromEntries(
  Object.values(SCENARIOS)
    .filter((scenario) => scenario.id !== 'nominal')
    .map((scenario) => [scenario.id, scenario.defaultDurationSeconds])
);

// ---------------------------------------------------------------------------
// Policy catalogue (thresholds are part of the state so the UI can explain them)
// ---------------------------------------------------------------------------
const POLICY_DEFINITIONS = {
  fire_safety: {
    id: 'fire_safety',
    name: 'Fire Emergency',
    icon: 'FIRE',
    severity: 'safety_critical',
    enabled: true,
    actuator: 'alarm',
    onRule: 'vision.fire_found == true OR air.smoke_level > 100',
    offRule: 'no fire AND air.smoke_level <= 85',
    description: 'Latches the emergency alarm on flame detection or critical smoke, with an 85 ppm clearance threshold.',
    thresholds: { smokeTrip: 100, smokeClear: 85 },
  },
  climate_comfort: {
    id: 'climate_comfort',
    name: 'Climate Comfort',
    icon: 'HVAC',
    severity: 'comfort',
    enabled: true,
    actuator: 'hvac',
    onRule: 'climate.temperature > 28.0 AND climate.moisture > 60.0',
    offRule: 'climate.temperature < 27.0 OR climate.moisture < 57.0',
    description: 'Starts cooling and dehumidification above the comfort envelope and stops after conditions recover.',
    thresholds: { temperatureOn: 28.0, moistureOn: 60.0, temperatureClear: 27.0, moistureClear: 57.0 },
  },
};

// ---------------------------------------------------------------------------
// Runtime state
// ---------------------------------------------------------------------------
const systemState = {
  sensors: {
    climate: { temperature: null, moisture: null, lastUpdated: null, scenario: 'nominal', sensorId: 'sensor-climate' },
    air: { smoke_level: null, pressure: null, lastUpdated: null, scenario: 'nominal', sensorId: 'sensor-air' },
    vision: { fire_found: false, confidence: 0.0, lastUpdated: null, scenario: 'nominal', sensorId: 'sensor-vision' },
  },
  actuators: {
    alarm: { status: 'OFF', trigger: 'STARTUP', lastUpdated: PROCESS_STARTED_AT, policyId: 'fire_safety' },
    hvac: { status: 'OFF', mode: 'IDLE', lastUpdated: PROCESS_STARTED_AT, policyId: 'climate_comfort' },
  },
  policies: {},
  simulation: {
    id: null,
    scenario: 'nominal',
    label: SCENARIOS.nominal.label,
    active: false,
    startedAt: null,
    expiresAt: null,
    durationSeconds: 0,
    remainingSeconds: 0,
    requestId: null,
    startedBy: 'system',
    description: SCENARIOS.nominal.description,
  },
  history: [],
  meta: {
    version: APP_VERSION,
    startedAt: PROCESS_STARTED_AT,
    mqttConnected: false,
    wsClients: 0,
    uptimeSeconds: 0,
    sensorStaleAfterMs: SENSOR_STALE_MS,
  },
};

for (const definition of Object.values(POLICY_DEFINITIONS)) {
  systemState.policies[definition.id] = {
    ...definition,
    status: definition.enabled ? 'ARMED' : 'DISARMED',
    lastEvaluatedAt: null,
    lastTransitionAt: PROCESS_STARTED_AT,
    evaluationCount: 0,
  };
}

// ---------------------------------------------------------------------------
// Utilities
// ---------------------------------------------------------------------------
function isoNow() {
  return new Date().toISOString();
}

function broadcast(payload) {
  const serialized = JSON.stringify(payload);
  for (const client of wss.clients) {
    if (client.readyState === WebSocket.OPEN) {
      try {
        client.send(serialized);
      } catch (err) {
        console.error('[WS] Failed to send message:', err.message);
      }
    }
  }
}

function sensorIsOnline(sensor) {
  if (!sensor.lastUpdated) return false;
  const timestamp = Date.parse(sensor.lastUpdated);
  return Number.isFinite(timestamp) && Date.now() - timestamp <= SENSOR_STALE_MS;
}

function buildState() {
  const sensors = {};
  for (const [key, value] of Object.entries(systemState.sensors)) {
    sensors[key] = { ...value, online: sensorIsOnline(value) };
  }

  const policies = {};
  for (const [key, value] of Object.entries(systemState.policies)) {
    policies[key] = {
      ...value,
      status: value.enabled ? (systemState.actuators[value.actuator].status === 'ON' ? 'ACTIVE' : 'ARMED') : 'DISARMED',
    };
  }

  const now = Date.now();
  const simulation = {
    ...systemState.simulation,
    remainingSeconds: systemState.simulation.active
      ? Math.max(0, Math.ceil((Date.parse(systemState.simulation.expiresAt) - now) / 1000))
      : 0,
  };

  return {
    sensors,
    actuators: systemState.actuators,
    policies,
    simulation,
    history: systemState.history,
    meta: {
      ...systemState.meta,
      uptimeSeconds: Math.floor((now - Date.parse(PROCESS_STARTED_AT)) / 1000),
      wsClients: typeof wss !== 'undefined' ? wss.clients.size : 0,
    },
  };
}

function severityForCategory(category) {
  if (category === 'FIRE_POLICY' || category === 'SIMULATION_FIRE') return 'critical';
  if (category === 'HVAC_POLICY') return 'info';
  if (category === 'SIMULATION') return 'warning';
  if (category === 'POLICY_CONTROL') return 'warning';
  return 'info';
}

function logSystemEvent(category, message, options) {
  const opts = options || {};
  const event = {
    id: crypto.randomUUID(),
    timestamp: isoNow(),
    category,
    severity: opts.severity || severityForCategory(category),
    message,
    details: opts.details || {},
  };

  systemState.history.unshift(event);
  if (systemState.history.length > 100) systemState.history.length = 100;

  console.log('[EVENT][' + event.category + '][' + event.severity + '] ' + message);
  broadcast({ type: 'EVENT_LOG', event });
  return event;
}

function numberOrNull(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

// ---------------------------------------------------------------------------
// MQTT connection and actuator dispatch
// ---------------------------------------------------------------------------
console.log('[MQTT] Connecting to ' + MQTT_URL + '...');
const mqttClient = mqtt.connect(MQTT_URL, {
  clientId: 'backend-engine-' + Math.random().toString(16).slice(2, 10),
  clean: true,
  connectTimeout: 5000,
  reconnectPeriod: 2000,
});

let mqttHasConnected = false;

mqttClient.on('connect', () => {
  systemState.meta.mqttConnected = true;
  console.log('[MQTT] Connected to ' + MQTT_URL);

  mqttClient.subscribe(['home/sensors/#', 'home/actuators/#'], { qos: 1 }, (err, granted) => {
    if (err) {
      console.error('[MQTT] Subscription failed:', err.message);
      return;
    }
    console.log('[MQTT] Subscribed: ' + granted.map((entry) => entry.topic).join(', '));
  });

  // Re-assert actuator state on every reconnect. Retained topics make the last
  // known state visible to any observer that joins later.
  publishActuator('alarm', systemState.actuators.alarm, true);
  publishActuator('hvac', systemState.actuators.hvac, true);

  if (!mqttHasConnected) {
    mqttHasConnected = true;
    // Clear any retained scenario left behind by an older backend process.
    publishSimulationControl('STOP', null).catch(() => {});
    logSystemEvent('SYSTEM', 'Digital twin engine connected to MQTT broker.', {
      details: { broker: MQTT_URL, version: APP_VERSION },
      severity: 'success',
    });
  } else if (systemState.simulation.active) {
    // Reconnected mid-scenario: refresh the retained command with the remaining time.
    publishSimulationControl('START', systemState.simulation).catch(() => {});
  } else {
    // Clear a stale retained START if the scenario was stopped while offline.
    publishSimulationControl('STOP', null).catch(() => {});
  }

  broadcast({ type: 'SYSTEM_STATUS', state: buildState() });
});

mqttClient.on('close', () => {
  if (systemState.meta.mqttConnected) {
    console.warn('[MQTT] Connection closed; reconnecting...');
  }
  systemState.meta.mqttConnected = false;
});

mqttClient.on('reconnect', () => {
  console.log('[MQTT] Reconnecting...');
});

mqttClient.on('error', (err) => {
  console.error('[MQTT] Client error:', err.message);
});

function publishActuator(name, payload, retain) {
  if (!mqttClient.connected && !retain) {
    console.warn('[MQTT] Broker offline; actuator command has been queued by paho.');
  }
  mqttClient.publish(
    'home/actuators/' + name,
    JSON.stringify(payload),
    { qos: 1, retain: Boolean(retain) },
    (err) => {
      if (err) console.error('[MQTT] Actuator publish failed for ' + name + ':', err.message);
    }
  );
}

function publishSimulationControl(action, simulation) {
  const now = new Date();
  const expiresAt = simulation && simulation.expiresAt ? simulation.expiresAt : null;
  const remainingSeconds = simulation && expiresAt
    ? Math.max(0, Math.ceil((Date.parse(expiresAt) - now.getTime()) / 1000))
    : 0;

  const payload = {
    type: 'SIMULATION_CONTROL',
    action,
    scenario: action === 'STOP' ? 'nominal' : simulation.scenario,
    duration_seconds: action === 'STOP' ? 0 : remainingSeconds,
    started_at: simulation ? simulation.startedAt : null,
    expires_at: action === 'STOP' ? null : expiresAt,
    request_id: simulation ? simulation.requestId : null,
    source: 'backend-engine',
    issued_at: now.toISOString(),
  };

  return new Promise((resolve, reject) => {
    mqttClient.publish(SIMULATION_TOPIC, JSON.stringify(payload), { qos: 1, retain: true }, (err) => {
      if (err) {
        console.error('[SIMULATION] Could not publish control message:', err.message);
        reject(err);
      } else {
        console.log('[SIMULATION] Control -> ' + JSON.stringify(payload));
        resolve();
      }
    });
  });
}

// ---------------------------------------------------------------------------
// Policy engine
// ---------------------------------------------------------------------------
function setActuator(name, desired, details) {
  const actuator = systemState.actuators[name];
  const changed = actuator.status !== desired.status || actuator.mode !== desired.mode;
  if (!changed) return false;

  const updated = {
    ...desired,
    lastUpdated: isoNow(),
    policyId: details.policyId,
  };

  systemState.actuators[name] = updated;
  publishActuator(name, updated, true);

  const action = desired.status === 'ON' ? 'ACTIVATED' : 'DEACTIVATED';
  const severity = name === 'alarm' && desired.status === 'ON'
    ? 'critical'
    : name === 'alarm'
      ? 'success'
      : 'info';
  logSystemEvent(
    name === 'alarm' ? 'FIRE_POLICY' : 'HVAC_POLICY',
    actuatorLabel(name) + ' ' + action + ' - ' + details.reason,
    { details, severity }
  );

  broadcast({ type: 'ACTUATOR_UPDATE', actuator: name, state: buildState(), timestamp: isoNow() });
  return true;
}

function actuatorLabel(name) {
  return name === 'alarm' ? 'Emergency fire alarm' : 'Smart HVAC unit';
}

function evaluatePolicies() {
  const { climate, air, vision } = systemState.sensors;
  const firePolicy = systemState.policies.fire_safety;
  const climatePolicy = systemState.policies.climate_comfort;
  const smoke = typeof air.smoke_level === 'number' ? air.smoke_level : null;
  const hasFire = vision.fire_found === true;

  // --- Fire safety ---------------------------------------------------------
  const alarmIsOn = systemState.actuators.alarm.status === 'ON';
  let alarmWanted = false;
  if (firePolicy.enabled) {
    if (alarmIsOn) {
      alarmWanted = hasFire || (smoke !== null && smoke > firePolicy.thresholds.smokeClear);
    } else {
      alarmWanted = hasFire || (smoke !== null && smoke > firePolicy.thresholds.smokeTrip);
    }
  }

  let fireReason = 'Policy disarmed';
  if (alarmWanted) {
    if (hasFire && smoke !== null && smoke > 100) fireReason = 'Vision fire detection + critical smoke';
    else if (hasFire) fireReason = 'Vision fire detection';
    else fireReason = 'Smoke ' + smoke + ' ppm > ' + firePolicy.thresholds.smokeTrip + ' ppm';
  } else if (firePolicy.enabled) {
    fireReason = 'No fire and smoke below clearance threshold';
  }

  setActuator('alarm', {
    status: alarmWanted ? 'ON' : 'OFF',
    trigger: alarmWanted ? fireReason : (firePolicy.enabled ? 'HAZARDS_CLEARED' : 'POLICY_DISARMED'),
  }, {
    policyId: firePolicy.id,
    reason: fireReason,
    thresholdState: { fire: hasFire, smoke },
  });

  firePolicy.lastEvaluatedAt = isoNow();
  firePolicy.evaluationCount += 1;

  // --- Climate comfort -----------------------------------------------------
  const temperature = typeof climate.temperature === 'number' ? climate.temperature : null;
  const moisture = typeof climate.moisture === 'number' ? climate.moisture : null;
  const hvacIsOn = systemState.actuators.hvac.status === 'ON';
  let hvacWanted = false;

  if (climatePolicy.enabled) {
    if (hvacIsOn) {
      hvacWanted = !(temperature !== null && temperature < climatePolicy.thresholds.temperatureClear)
        && !(moisture !== null && moisture < climatePolicy.thresholds.moistureClear);
    } else {
      hvacWanted = temperature !== null
        && moisture !== null
        && temperature > climatePolicy.thresholds.temperatureOn
        && moisture > climatePolicy.thresholds.moistureOn;
    }
  }

  let hvacReason = 'Policy disarmed';
  if (hvacWanted) {
    hvacReason = 'Comfort envelope exceeded (temp ' + temperature + 'C, humidity ' + moisture + '%)';
  } else if (climatePolicy.enabled) {
    hvacReason = 'Climate inside comfort envelope';
  }

  setActuator('hvac', {
    status: hvacWanted ? 'ON' : 'OFF',
    mode: hvacWanted ? 'COOLING_AND_DEHUMIDIFYING' : 'IDLE',
    reason: hvacReason,
  }, {
    policyId: climatePolicy.id,
    reason: hvacReason,
    thresholdState: { temperature, moisture },
  });

  climatePolicy.lastEvaluatedAt = isoNow();
  climatePolicy.evaluationCount += 1;
}

function setPolicyEnabled(policyId, enabled, actor) {
  const policy = systemState.policies[policyId];
  if (!policy) return { ok: false, error: 'Unknown policy: ' + policyId };

  const nextEnabled = Boolean(enabled);
  const changed = policy.enabled !== nextEnabled;
  policy.enabled = nextEnabled;
  policy.status = nextEnabled ? 'ARMED' : 'DISARMED';
  policy.lastTransitionAt = isoNow();

  if (changed) {
    logSystemEvent('POLICY_CONTROL', policy.name + ' policy ' + (nextEnabled ? 'ARMED' : 'DISARMED') + ' by ' + (actor || 'operator'), {
      details: { policyId, enabled: nextEnabled, actor: actor || 'operator' },
      severity: 'warning',
    });
    evaluatePolicies();
    broadcast({ type: 'POLICY_UPDATE', state: buildState(), timestamp: isoNow() });
  }

  return { ok: true, policy: systemState.policies[policyId], state: buildState() };
}

// ---------------------------------------------------------------------------
// Simulation orchestrator
// ---------------------------------------------------------------------------
let simulationClock = null;

function startSimulation(scenarioId, durationSeconds, actor) {
  const id = String(scenarioId || '').toLowerCase();
  const scenario = SCENARIOS[id];

  if (!scenario) return { ok: false, error: 'Unknown scenario: ' + scenarioId };
  if (id === 'nominal') return stopSimulation('Operator selected nominal conditions', actor || 'web');

  if (!mqttClient.connected) {
    return { ok: false, error: 'MQTT broker is not connected. Scenario not started.' };
  }

  let requestedDuration = scenario.defaultDurationSeconds;
  if (durationSeconds !== undefined && durationSeconds !== null) {
    const parsedDuration = Number.parseInt(durationSeconds, 10);
    if (!Number.isFinite(parsedDuration) || parsedDuration < 5 || parsedDuration > MAX_SIMULATION_SECONDS) {
      return { ok: false, error: 'durationSeconds must be an integer between 5 and ' + MAX_SIMULATION_SECONDS };
    }
    requestedDuration = parsedDuration;
  }

  const startedAt = new Date();
  const expiresAt = new Date(startedAt.getTime() + requestedDuration * 1000);
  const requestId = crypto.randomUUID();

  const simulation = {
    id: requestId,
    scenario: id,
    label: scenario.label,
    active: true,
    startedAt: startedAt.toISOString(),
    expiresAt: expiresAt.toISOString(),
    durationSeconds: requestedDuration,
    remainingSeconds: requestedDuration,
    requestId,
    startedBy: actor || 'web',
    description: scenario.description,
  };

  systemState.simulation = simulation;

  publishSimulationControl('START', simulation).catch((err) => {
    console.error('[SIMULATION] Failed to deliver scenario:', err.message);
    logSystemEvent('SYSTEM', 'Scenario control delivery failed: ' + err.message, { severity: 'critical' });
  });

  logSystemEvent('SIMULATION', scenario.label + ' started for ' + requestedDuration + 's (by ' + simulation.startedBy + ')', {
    details: {
      scenario: id,
      durationSeconds: requestedDuration,
      requestId,
      expectedActuators: scenario.expectedActuators,
    },
    severity: scenario.tone === 'critical' ? 'critical' : 'warning',
  });

  broadcast({ type: 'SIMULATION_UPDATE', state: buildState(), timestamp: isoNow() });
  return { ok: true, simulation, message: scenario.label + ' simulation started.' };
}

function stopSimulation(reason, actor) {
  const wasActive = systemState.simulation.active;
  const previousScenario = systemState.simulation.scenario;
  const previousLabel = systemState.simulation.label;

  systemState.simulation = {
    id: null,
    scenario: 'nominal',
    label: SCENARIOS.nominal.label,
    active: false,
    startedAt: null,
    expiresAt: null,
    durationSeconds: 0,
    remainingSeconds: 0,
    requestId: null,
    startedBy: actor || 'system',
    description: SCENARIOS.nominal.description,
  };

  if (mqttClient.connected) {
    publishSimulationControl('STOP', null).catch((err) => {
      console.error('[SIMULATION] Failed to clear scenario:', err.message);
    });
  }

  if (wasActive) {
    logSystemEvent('SIMULATION', previousLabel + ' ended - ' + (reason || 'scenario complete') + '.', {
      details: { scenario: previousScenario, reason: reason || 'Scenario complete', actor: actor || 'system' },
      severity: 'success',
    });
  }

  broadcast({ type: 'SIMULATION_UPDATE', state: buildState(), timestamp: isoNow() });
  return { ok: true, simulation: systemState.simulation, message: 'Simulation stopped.' };
}

function tickSimulation() {
  const simulation = systemState.simulation;
  if (!simulation.active) return;

  const remainingMs = Date.parse(simulation.expiresAt) - Date.now();
  if (!Number.isFinite(remainingMs) || remainingMs <= 0) {
    stopSimulation('Scenario timer elapsed; sensors returning to ambient', 'simulation-engine');
    return;
  }

  const remainingSeconds = Math.max(1, Math.ceil(remainingMs / 1000));
  if (remainingSeconds !== simulation.remainingSeconds) {
    systemState.simulation.remainingSeconds = remainingSeconds;
    broadcast({
      type: 'SIMULATION_UPDATE',
      state: buildState(),
      simulation: { ...systemState.simulation, remainingSeconds },
      timestamp: isoNow(),
    });
  }
}

simulationClock = setInterval(tickSimulation, 1000);
if (typeof simulationClock.unref === 'function') simulationClock.unref();

// ---------------------------------------------------------------------------
// MQTT message handling
// ---------------------------------------------------------------------------
mqttClient.on('message', (topic, rawMessage) => {
  let payload;
  try {
    payload = JSON.parse(rawMessage.toString());
  } catch (err) {
    console.warn('[MQTT] Ignoring non-JSON message on ' + topic);
    return;
  }

  if (topic.startsWith('home/sensors/')) {
    const subtopic = topic.slice('home/sensors/'.length);
    const lastUpdated = isoNow();
    const scenario = typeof payload.scenario === 'string' ? payload.scenario : systemState.simulation.scenario;
    const sensorId = typeof payload.sensor_id === 'string' ? payload.sensor_id : undefined;

    if (subtopic === 'climate') {
      const temperature = numberOrNull(payload.temperature);
      const moisture = numberOrNull(payload.moisture);
      if (temperature === null || moisture === null) {
        console.warn('[MQTT] Invalid climate payload ignored:', payload);
        return;
      }
      systemState.sensors.climate = { temperature, moisture, lastUpdated, scenario, sensorId };
    } else if (subtopic === 'air') {
      const smokeLevel = numberOrNull(payload.smoke_level);
      const pressure = numberOrNull(payload.pressure);
      if (smokeLevel === null || pressure === null) {
        console.warn('[MQTT] Invalid air payload ignored:', payload);
        return;
      }
      systemState.sensors.air = { smoke_level: smokeLevel, pressure, lastUpdated, scenario, sensorId };
    } else if (subtopic === 'vision/yolo') {
      systemState.sensors.vision = {
        fire_found: payload.fire_found === true,
        confidence: numberOrNull(payload.confidence) || 0,
        smoke_visible: payload.smoke_visible === true,
        lastUpdated,
        scenario,
        sensorId,
      };
    } else {
      return;
    }

    evaluatePolicies();
    broadcast({ type: 'TELEMETRY_UPDATE', sensor: subtopic, payload, state: buildState(), timestamp: lastUpdated });
  } else if (topic.startsWith('home/actuators/')) {
    const actuatorName = topic.slice('home/actuators/'.length);
    if (!systemState.actuators[actuatorName]) return;

    systemState.actuators[actuatorName] = {
      ...systemState.actuators[actuatorName],
      ...payload,
      lastUpdated: isoNow(),
    };

    broadcast({ type: 'ACTUATOR_UPDATE', actuator: actuatorName, payload, state: buildState(), timestamp: isoNow() });
  }
});

// ---------------------------------------------------------------------------
// HTTP API
// ---------------------------------------------------------------------------
function sendJson(res, statusCode, payload) {
  const serialized = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(serialized),
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, PATCH, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  });
  res.end(serialized);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
      if (body.length > 65536) {
        reject(new Error('Request body too large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (!body.trim()) return resolve({});
      try {
        resolve(JSON.parse(body));
      } catch (err) {
        reject(new Error('Malformed JSON body'));
      }
    });
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, PATCH, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    });
    return res.end();
  }

  const requestedUrl = new URL(req.url || '/', 'http://' + (req.headers.host || 'localhost'));
  const path = requestedUrl.pathname;

  try {
    if (req.method === 'GET' && path === '/health') {
      return sendJson(res, 200, {
        status: 'HEALTHY',
        mqttConnected: mqttClient.connected,
        activeScenario: systemState.simulation.scenario,
        simulationActive: systemState.simulation.active,
        timestamp: isoNow(),
      });
    }

    if (req.method === 'GET' && path === '/api/state') {
      return sendJson(res, 200, { ok: true, state: buildState() });
    }

    if (req.method === 'GET' && path === '/api/scenarios') {
      return sendJson(res, 200, {
        ok: true,
        scenarios: Object.values(SCENARIOS),
        defaultDurations: DEFAULT_SCENARIO_DURATIONS,
        maxDurationSeconds: MAX_SIMULATION_SECONDS,
      });
    }

    if (req.method === 'GET' && path === '/api/policies') {
      return sendJson(res, 200, { ok: true, policies: buildState().policies });
    }

    if (req.method === 'POST' && path === '/api/simulations') {
      const body = await readJsonBody(req);
      const result = startSimulation(
        body.scenario || body.scenarioId,
        body.durationSeconds,
        body.actor || 'http-api'
      );
      if (!result.ok) {
        return sendJson(res, result.error.includes('MQTT') ? 503 : 400, result);
      }
      return sendJson(res, 202, result);
    }

    if (req.method === 'POST' && path === '/api/simulations/stop') {
      const body = await readJsonBody(req);
      return sendJson(res, 200, stopSimulation('Stopped by API operator', body.actor || 'http-api'));
    }

    const policyMatch = path.match(/^\/api\/policies\/([a-z_]+)$/);
    if ((req.method === 'POST' || req.method === 'PATCH') && policyMatch) {
      const body = await readJsonBody(req);
      if (typeof body.enabled !== 'boolean') {
        return sendJson(res, 400, { ok: false, error: 'Body must contain a boolean "enabled" field.' });
      }
      const result = setPolicyEnabled(policyMatch[1], body.enabled, body.actor || 'http-api');
      return sendJson(res, result.ok ? 200 : 404, result);
    }

    if (req.method === 'GET' && path === '/') {
      return sendJson(res, 200, {
        name: 'Smart Home Digital Twin Backend',
        version: APP_VERSION,
        endpoints: [
          'GET /health',
          'GET /api/state',
          'GET /api/scenarios',
          'GET /api/policies',
          'POST /api/simulations',
          'POST /api/simulations/stop',
          'POST|PATCH /api/policies/:id',
          'WS /',
        ],
      });
    }

    return sendJson(res, 404, { ok: false, error: 'Not found' });
  } catch (err) {
    console.error('[HTTP] Request failed:', err.message);
    return sendJson(res, 400, { ok: false, error: err.message });
  }
});

// ---------------------------------------------------------------------------
// WebSocket gateway & command routing
// ---------------------------------------------------------------------------
const wss = new WebSocket.Server({ server });

function send(ws, payload) {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(payload));
}

function commandError(ws, message) {
  send(ws, { type: 'COMMAND_ERROR', ok: false, error: message, timestamp: isoNow() });
}

function commandResult(ws, action, result) {
  send(ws, { type: 'COMMAND_RESULT', ok: true, action, result, timestamp: isoNow() });
}

function handleWebSocketCommand(ws, data) {
  const action = String(data.action || '').toUpperCase();
  let result;

  if (action === 'START_SCENARIO' || action === 'START_SIMULATION' || action === 'TRIGGER_SCENARIO') {
    result = startSimulation(
      data.scenario || data.scenarioId,
      data.durationSeconds,
      data.actor || 'web-ui'
    );
    if (!result.ok) return commandError(ws, result.error);
    return commandResult(ws, action, result);
  }

  if (action === 'STOP_SIMULATION' || action === 'STOP_SCENARIO' || action === 'RESET_ALL') {
    result = stopSimulation('Stopped by web operator', 'web-ui');
    return commandResult(ws, action, result);
  }

  // Backwards-compatible shortcut commands.
  if (action === 'TRIGGER_MANUAL_FIRE') {
    result = data.enabled === false
      ? stopSimulation('Manual fire drill cancelled', 'web-ui')
      : startSimulation('fire', data.durationSeconds, 'web-ui');
    if (!result.ok) return commandError(ws, result.error);
    return commandResult(ws, action, result);
  }

  if (action === 'TRIGGER_MANUAL_SMOKE') {
    result = startSimulation('smoke', data.durationSeconds, 'web-ui');
    if (!result.ok) return commandError(ws, result.error);
    return commandResult(ws, action, result);
  }

  if (action === 'TRIGGER_MANUAL_HEATWAVE') {
    result = startSimulation('heatwave', data.durationSeconds, 'web-ui');
    if (!result.ok) return commandError(ws, result.error);
    return commandResult(ws, action, result);
  }

  if (action === 'SET_POLICY_ENABLED') {
    if (typeof data.policyId !== 'string' || typeof data.enabled !== 'boolean') {
      return commandError(ws, 'SET_POLICY_ENABLED requires policyId and boolean enabled.');
    }
    result = setPolicyEnabled(data.policyId, data.enabled, data.actor || 'web-ui');
    if (!result.ok) return commandError(ws, result.error);
    return commandResult(ws, action, result);
  }

  if (action === 'REQUEST_STATE' || action === 'PING') {
    return send(ws, { type: 'INIT_STATE', state: buildState(), scenarios: Object.values(SCENARIOS), timestamp: isoNow() });
  }

  return commandError(ws, 'Unknown action: ' + (action || '(empty)'));
}

wss.on('connection', (ws, req) => {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });

  console.log('[WS] Client connected from ' + (req.socket.remoteAddress || 'unknown') + '; clients=' + wss.clients.size);
  send(ws, {
    type: 'INIT_STATE',
    state: buildState(),
    scenarios: Object.values(SCENARIOS),
    defaultDurations: DEFAULT_SCENARIO_DURATIONS,
    maxDurationSeconds: MAX_SIMULATION_SECONDS,
    timestamp: isoNow(),
  });

  ws.on('message', (raw) => {
    let data;
    try {
      data = JSON.parse(raw.toString());
    } catch (err) {
      return commandError(ws, 'Malformed JSON command.');
    }
    try {
      handleWebSocketCommand(ws, data);
    } catch (err) {
      console.error('[WS] Command failed:', err);
      commandError(ws, 'Internal command error: ' + err.message);
    }
  });

  ws.on('close', () => {
    console.log('[WS] Client disconnected; clients=' + wss.clients.size);
  });

  ws.on('error', (err) => {
    console.error('[WS] Client error:', err.message);
  });
});

const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    ws.ping();
  }
}, 30000);
if (typeof heartbeat.unref === 'function') heartbeat.unref();

// ---------------------------------------------------------------------------
// Startup / shutdown
// ---------------------------------------------------------------------------
logSystemEvent('SYSTEM', 'Digital twin engine booting; waiting for virtual sensors...', {
  details: { version: APP_VERSION },
  severity: 'info',
});

server.listen(WS_PORT, '0.0.0.0', () => {
  console.log('');
  console.log('============================================================');
  console.log(' Smart Home Digital Twin Backend Engine');
  console.log(' HTTP + WebSocket gateway: http://0.0.0.0:' + WS_PORT);
  console.log(' MQTT target: ' + MQTT_URL);
  console.log(' Sim scenario topic: ' + SIMULATION_TOPIC);
  console.log('============================================================');
  console.log('');
});

let shuttingDown = false;
function gracefulShutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log('\n[SYSTEM] ' + signal + ' received; shutting down gracefully...');

  if (simulationClock) clearInterval(simulationClock);
  clearInterval(heartbeat);

  if (mqttClient.connected) {
    mqttClient.publish(SIMULATION_TOPIC, JSON.stringify({ type: 'SIMULATION_CONTROL', action: 'STOP', scenario: 'nominal' }), { qos: 1, retain: true });
  }

  for (const client of wss.clients) {
    try { client.close(1001, 'Server shutting down'); } catch (err) { /* ignore */ }
  }

  wss.close();
  server.close(() => {
    mqttClient.end(false, () => {
      console.log('[SYSTEM] Shutdown complete.');
      process.exit(0);
    });
  });

  setTimeout(() => process.exit(0), 4000).unref();
}

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));
