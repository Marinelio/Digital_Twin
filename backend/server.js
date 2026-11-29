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
 * - Evaluate five automation policies with hysteresis.
 * - Orchestrate timed simulation scenarios for every sensor container.
 * - Record telemetry samples, support replay and run policy dry-runs.
 * - Stream state to the 3D web client over WebSocket.
 * - Expose an HTTP API for state, scenarios, policies and recording.
 */

'use strict';

const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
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
const DATA_DIR = process.env.DATA_DIR || './data';
const RECORDING_FILE = path.join(DATA_DIR, 'telemetry.jsonl');
const RECORDING_INTERVAL_MS = Number.parseInt(process.env.RECORDING_INTERVAL_MS || '2000', 10);
const RECORDING_LIMIT = Number.parseInt(process.env.RECORDING_LIMIT || '720', 10);
const APP_VERSION = '2.1.0';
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
  evening: {
    id: 'evening',
    label: 'Evening Peak',
    icon: 'EVE',
    tone: 'warning',
    description: 'A dark occupied room and a deferrable EV charge test the lighting and peak-demand policies.',
    defaultDurationSeconds: 45,
    expectedActuators: ['lighting', 'energy_alert'],
  },
  sensor_fault: {
    id: 'sensor_fault',
    label: 'Sensor Fault',
    icon: 'FAULT',
    tone: 'warning',
    description: 'One virtual sensor fails (goes silent, freezes or reports impossible values). The data-quality layer must detect it and keep policies from acting on bad data.',
    defaultDurationSeconds: 60,
    expectedActuators: [],
  },
};

// ---------------------------------------------------------------------------
// Sensor fault model & data-quality checks
// ---------------------------------------------------------------------------
const FAULT_SENSORS = ['climate', 'air', 'vision', 'occupancy', 'energy'];
const FAULT_MODES = ['dropout', 'stuck', 'spike'];
const DEFAULT_FAULT = { sensor: 'air', mode: 'spike' };

// Physically plausible ranges. A frame with any field outside its range is
// IMPLAUSIBLE and its values are not used by the policy engine.
const PLAUSIBLE_RANGES = {
  climate: { temperature: [-30, 60], moisture: [0, 100] },
  air: { smoke_level: [0, 1000], co2_ppm: [300, 10000], pressure: [870, 1085] },
  vision: { confidence: [0, 1] },
  occupancy: { lux: [0, 100000], people: [0, 20] },
  energy: { power_kw: [0, 30], voltage: [150, 260] },
};

// Fields that always carry a little noise on a healthy sensor. If all of them
// repeat exactly for STUCK_FRAMES consecutive frames the sensor is STUCK.
// The camera is not listed: its healthy output is legitimately constant
// (no fire, confidence 0), so a frozen camera cannot be told apart this way.
const STUCK_FIELDS = {
  climate: ['temperature', 'moisture'],
  air: ['smoke_level', 'co2_ppm', 'pressure'],
  occupancy: ['lux'],
  energy: ['power_kw', 'voltage'],
};
// 8 identical frames = ~24 s at 3 s/frame. Fewer frames would sometimes flag a
// healthy but slow-moving climate sensor whose rounded values repeat by chance.
const STUCK_FRAMES = Number.parseInt(process.env.STUCK_FRAMES || '8', 10);

// Which sensors each policy reads. A policy with an unhealthy input is DEGRADED.
const POLICY_INPUTS = {
  fire_safety: ['air', 'vision'],
  climate_comfort: ['climate'],
  air_quality: ['air'],
  occupancy_lighting: ['occupancy'],
  peak_demand: ['energy'],
};

const SENSOR_LABELS = {
  climate: 'Climate',
  air: 'Air quality',
  vision: 'Edge vision',
  occupancy: 'Occupancy',
  energy: 'Energy',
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
    name: 'Fire emergency',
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
    name: 'Climate comfort',
    icon: 'HVAC',
    severity: 'comfort',
    enabled: true,
    actuator: 'hvac',
    onRule: 'climate.temperature > 28.0 AND climate.moisture > 60.0',
    offRule: 'climate.temperature < 27.0 OR climate.moisture < 57.0',
    description: 'Starts cooling and dehumidification above the comfort envelope and stops after conditions recover.',
    thresholds: { temperatureOn: 28.0, moistureOn: 60.0, temperatureClear: 27.0, moistureClear: 57.0 },
  },
  air_quality: {
    id: 'air_quality',
    name: 'Fresh-air ventilation',
    icon: 'AIR',
    severity: 'air_quality',
    enabled: true,
    actuator: 'ventilation',
    onRule: 'air.smoke_level > 40 OR air.co2_ppm > 900',
    offRule: 'air.smoke_level < 30 AND air.co2_ppm < 800',
    description: 'Opens the fresh-air vent for moderate smoke or rising CO2, before the fire alarm threshold is reached.',
    thresholds: { smokeOn: 40, smokeClear: 30, co2On: 900, co2Clear: 800 },
  },
  occupancy_lighting: {
    id: 'occupancy_lighting',
    name: 'Occupancy lighting',
    icon: 'LIGHT',
    severity: 'comfort',
    enabled: true,
    actuator: 'lighting',
    onRule: 'occupancy.occupied == true AND occupancy.lux < 80',
    offRule: 'occupancy.occupied == false OR occupancy.lux >= 120',
    description: 'Turns on the living-room lights when someone is present in low ambient light.',
    thresholds: { luxOn: 80, luxClear: 120 },
  },
  peak_demand: {
    id: 'peak_demand',
    name: 'Peak-demand advisory',
    icon: 'ENERGY',
    severity: 'energy',
    enabled: true,
    actuator: 'energy_alert',
    onRule: 'energy.power_kw > 4.0',
    offRule: 'energy.power_kw < 3.2',
    description: 'Raises a peak-demand advisory when whole-home load exceeds 4 kW, for example during EV charging.',
    thresholds: { powerOn: 4.0, powerClear: 3.2 },
  },
};
const ACTUATOR_META = {
  alarm: { label: 'Emergency fire alarm', category: 'FIRE_POLICY', onSeverity: 'critical', offSeverity: 'success' },
  hvac: { label: 'HVAC climate unit', category: 'HVAC_POLICY', onSeverity: 'info', offSeverity: 'info' },
  ventilation: { label: 'Fresh-air ventilation', category: 'AIR_POLICY', onSeverity: 'info', offSeverity: 'info' },
  lighting: { label: 'Occupancy lighting', category: 'LIGHTING_POLICY', onSeverity: 'info', offSeverity: 'info' },
  energy_alert: { label: 'Peak-demand advisory', category: 'ENERGY_POLICY', onSeverity: 'warning', offSeverity: 'info' },
};

// ---------------------------------------------------------------------------
// Runtime state
// ---------------------------------------------------------------------------
const systemState = {
  sensors: {
    climate: { temperature: null, moisture: null, lastUpdated: null, scenario: 'nominal', sensorId: 'sensor-climate' },
    air: { smoke_level: null, co2_ppm: null, pressure: null, lastUpdated: null, scenario: 'nominal', sensorId: 'sensor-air' },
    vision: { fire_found: false, confidence: 0.0, lastUpdated: null, scenario: 'nominal', sensorId: 'sensor-vision' },
    occupancy: { occupied: false, people: 0, lux: null, lastUpdated: null, scenario: 'nominal', sensorId: 'sensor-occupancy' },
    energy: { power_kw: null, voltage: null, current_a: null, energy_today_kwh: null, lastUpdated: null, scenario: 'nominal', sensorId: 'sensor-energy' },
  },
  actuators: {
    alarm: { status: 'OFF', trigger: 'STARTUP', lastUpdated: PROCESS_STARTED_AT, policyId: 'fire_safety' },
    hvac: { status: 'OFF', mode: 'IDLE', lastUpdated: PROCESS_STARTED_AT, policyId: 'climate_comfort' },
    ventilation: { status: 'OFF', mode: 'CLOSED', lastUpdated: PROCESS_STARTED_AT, policyId: 'air_quality' },
    lighting: { status: 'OFF', mode: 'AMBIENT', lastUpdated: PROCESS_STARTED_AT, policyId: 'occupancy_lighting' },
    energy_alert: { status: 'OFF', mode: 'NORMAL', lastUpdated: PROCESS_STARTED_AT, policyId: 'peak_demand' },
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
    fault: null,
  },
  sensorHealth: {},
  history: [],
  meta: {
    version: APP_VERSION,
    startedAt: PROCESS_STARTED_AT,
    mqttConnected: false,
    wsClients: 0,
    uptimeSeconds: 0,
    sensorStaleAfterMs: SENSOR_STALE_MS,
    recordingCount: 0,
    recordingIntervalMs: RECORDING_INTERVAL_MS,
    dataDir: DATA_DIR,
  },
};

for (const definition of Object.values(POLICY_DEFINITIONS)) {
  systemState.policies[definition.id] = {
    ...definition,
    status: definition.enabled ? 'ARMED' : 'DISARMED',
    lastEvaluatedAt: null,
    lastTransitionAt: PROCESS_STARTED_AT,
    evaluationCount: 0,
    degraded: [],
  };
}

for (const key of FAULT_SENSORS) {
  systemState.sensorHealth[key] = {
    status: 'NO_DATA',
    reason: 'No telemetry received yet',
    since: PROCESS_STARTED_AT,
    lastSignature: null,
    repeatCount: 0,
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
    sensors[key] = { ...value, online: sensorIsOnline(value), health: publicHealth(key) };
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
      recordingCount: recording.length,
    },
  };
}

function publicHealth(key) {
  const health = systemState.sensorHealth[key];
  if (!health) return null;
  return { status: health.status, reason: health.reason, since: health.since };
}

function severityForCategory(category) {
  if (category === 'FIRE_POLICY' || category === 'SIMULATION_FIRE') return 'critical';
  if (category === 'HVAC_POLICY' || category === 'AIR_POLICY' || category === 'LIGHTING_POLICY') return 'info';
  if (category === 'ENERGY_POLICY' || category === 'REPLAY') return 'warning';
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
// Sensor health (data-quality layer)
// ---------------------------------------------------------------------------
// Every frame is checked before the policy engine may use it:
//   IMPLAUSIBLE - a value is outside its physical range (spike)
//   STUCK       - noisy values repeat exactly for STUCK_FRAMES frames
//   STALE       - no frame for SENSOR_STALE_MS (dropout)
// Only sensors whose health is OK feed the policies.
function sensorIsUsable(key) {
  const health = systemState.sensorHealth[key];
  return Boolean(health && health.status === 'OK');
}

function setSensorHealth(key, status, reason) {
  const health = systemState.sensorHealth[key];
  if (!health) return false;
  const previous = health.status;
  health.reason = reason;
  if (previous === status) return false;

  health.status = status;
  health.since = isoNow();
  const label = SENSOR_LABELS[key] || key;
  if (status === 'OK') {
    if (previous !== 'NO_DATA') {
      logSystemEvent('SENSOR_HEALTH', label + ' sensor recovered (' + previous + ' -> OK).', {
        details: { sensor: key, previous, status },
        severity: 'success',
      });
    }
  } else {
    logSystemEvent('SENSOR_HEALTH', label + ' sensor fault detected: ' + status + ' - ' + reason, {
      details: { sensor: key, previous, status, reason },
      severity: 'warning',
    });
  }
  return true;
}

function assessSensorFrame(key) {
  const sensor = systemState.sensors[key];
  const health = systemState.sensorHealth[key];
  if (!sensor || !health) return false;

  for (const [field, [min, max]] of Object.entries(PLAUSIBLE_RANGES[key] || {})) {
    const value = sensor[field];
    if (typeof value === 'number' && (value < min || value > max)) {
      health.lastSignature = null;
      health.repeatCount = 0;
      return setSensorHealth(key, 'IMPLAUSIBLE', field + '=' + value + ' outside ' + min + '..' + max);
    }
  }

  const fields = STUCK_FIELDS[key];
  if (fields) {
    const signature = JSON.stringify(fields.map((field) => sensor[field]));
    health.repeatCount = signature === health.lastSignature ? health.repeatCount + 1 : 0;
    health.lastSignature = signature;
    if (health.repeatCount >= STUCK_FRAMES - 1) {
      return setSensorHealth(key, 'STUCK', fields.join(', ') + ' unchanged for ' + (health.repeatCount + 1) + ' frames');
    }
  }

  return setSensorHealth(key, 'OK', 'Readings plausible');
}

function checkSensorStaleness() {
  let changed = false;
  for (const key of FAULT_SENSORS) {
    const sensor = systemState.sensors[key];
    if (!sensor.lastUpdated || sensorIsOnline(sensor)) continue;
    if (setSensorHealth(key, 'STALE', 'No frame for over ' + Math.round(SENSOR_STALE_MS / 1000) + ' s')) changed = true;
  }
  if (changed) {
    evaluatePolicies();
    broadcast({ type: 'SYSTEM_STATUS', state: buildState() });
    recordSample(true);
  }
}

// Unhealthy inputs of a policy (NO_DATA at start-up is not a fault).
function degradedInputs(policyId) {
  return (POLICY_INPUTS[policyId] || []).filter((key) => {
    const health = systemState.sensorHealth[key];
    return health && health.status !== 'OK' && health.status !== 'NO_DATA';
  });
}

// Fail-safe rule: a policy may still switch ON from healthy inputs, but it
// never switches OFF because an unhealthy sensor stopped reporting a hazard.
function applyFaultHold(policy, isOn, wanted, reason) {
  policy.degraded = degradedInputs(policy.id);
  if (policy.enabled && isOn && !wanted && policy.degraded.length > 0) {
    const names = policy.degraded.map((key) => SENSOR_LABELS[key] || key).join(' + ');
    return { wanted: true, reason: 'HOLD - ' + names + ' sensor unhealthy; not clearing on bad data' };
  }
  return { wanted, reason };
}

// ---------------------------------------------------------------------------
// Telemetry recorder (in-memory ring + append-only JSONL persistence)
// ---------------------------------------------------------------------------
let recording = [];
let lastRecordedAt = 0;
let recordingWriteWarned = false;
let recordingInitialized = false;

function loadRecording() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    if (fs.existsSync(RECORDING_FILE)) {
      const lines = fs.readFileSync(RECORDING_FILE, 'utf8').split('\n').filter(Boolean);
      const parsed = [];
      for (const line of lines.slice(-RECORDING_LIMIT)) {
        try {
          const sample = JSON.parse(line);
          if (sample && sample.timestamp && sample.sensors) parsed.push(sample);
        } catch (err) {
          // A crash can leave one partial line at the end; ignore it.
        }
      }
      recording = parsed;
      console.log('[RECORDER] Loaded ' + recording.length + ' samples from ' + RECORDING_FILE);
    } else {
      console.log('[RECORDER] No previous recording at ' + RECORDING_FILE);
    }
    recordingInitialized = true;
  } catch (err) {
    recordingInitialized = true;
    console.warn('[RECORDER] Persistence unavailable (' + err.message + '); recording in memory only.');
  }
}

function createRecordingSample() {
  const sensors = {};
  for (const [key, value] of Object.entries(systemState.sensors)) {
    sensors[key] = { ...value, health: publicHealth(key) };
  }

  const actuators = {};
  for (const [key, value] of Object.entries(systemState.actuators)) {
    actuators[key] = {
      status: value.status,
      mode: value.mode,
      trigger: value.trigger,
      policyId: value.policyId,
    };
  }

  const policies = {};
  for (const [key, value] of Object.entries(systemState.policies)) {
    policies[key] = {
      enabled: value.enabled,
      status: value.status,
      lastTransitionAt: value.lastTransitionAt,
      degraded: value.degraded || [],
    };
  }

  return {
    id: crypto.randomUUID(),
    timestamp: isoNow(),
    sensors,
    actuators,
    policies,
    simulation: {
      scenario: systemState.simulation.scenario,
      label: systemState.simulation.label,
      active: systemState.simulation.active,
      fault: systemState.simulation.fault || null,
    },
  };
}

function recordSample(force) {
  if (!recordingInitialized) return null;
  const now = Date.now();
  if (!force && now - lastRecordedAt < RECORDING_INTERVAL_MS) return null;

  const sample = createRecordingSample();
  recording.push(sample);
  if (recording.length > RECORDING_LIMIT) recording.splice(0, recording.length - RECORDING_LIMIT);
  lastRecordedAt = now;

  fs.appendFile(RECORDING_FILE, JSON.stringify(sample) + '\n', (err) => {
    if (err && !recordingWriteWarned) {
      recordingWriteWarned = true;
      console.warn('[RECORDER] Could not append sample: ' + err.message);
    }
  });

  broadcast({ type: 'RECORDING_SAMPLE', sample, count: recording.length, timestamp: sample.timestamp });
  return sample;
}

function recordingResponse(limit) {
  const size = Math.min(Math.max(Number.parseInt(limit, 10) || 240, 1), RECORDING_LIMIT);
  const samples = recording.slice(-size).reverse();
  return {
    ok: true,
    samples,
    count: recording.length,
    limit: size,
    intervalMs: RECORDING_INTERVAL_MS,
    persisted: true,
    file: RECORDING_FILE,
  };
}

// ---------------------------------------------------------------------------
// Policy sandbox (read-only dry-run used by the Data panel)
// ---------------------------------------------------------------------------
function readSandboxValue(source, key, fallback) {
  if (!source || typeof source !== 'object') return fallback;
  const value = source[key];
  return value === undefined ? fallback : value;
}

function simulatePolicySnapshot(input) {
  const current = systemState.sensors;
  const climate = input.climate || {};
  const air = input.air || {};
  const vision = input.vision || {};
  const occupancy = input.occupancy || {};
  const energy = input.energy || {};

  const readings = {
    climate: {
      temperature: numberOrNull(readSandboxValue(climate, 'temperature', current.climate.temperature)),
      moisture: numberOrNull(readSandboxValue(climate, 'moisture', current.climate.moisture)),
    },
    air: {
      smoke_level: numberOrNull(readSandboxValue(air, 'smoke_level', current.air.smoke_level)),
      co2_ppm: numberOrNull(readSandboxValue(air, 'co2_ppm', current.air.co2_ppm)),
      pressure: numberOrNull(readSandboxValue(air, 'pressure', current.air.pressure)),
    },
    vision: {
      fire_found: Boolean(readSandboxValue(vision, 'fire_found', current.vision.fire_found)),
      confidence: numberOrNull(readSandboxValue(vision, 'confidence', current.vision.confidence)),
    },
    occupancy: {
      occupied: Boolean(readSandboxValue(occupancy, 'occupied', current.occupancy.occupied)),
      people: numberOrNull(readSandboxValue(occupancy, 'people', current.occupancy.people)),
      lux: numberOrNull(readSandboxValue(occupancy, 'lux', current.occupancy.lux)),
    },
    energy: {
      power_kw: numberOrNull(readSandboxValue(energy, 'power_kw', current.energy.power_kw)),
      voltage: numberOrNull(readSandboxValue(energy, 'voltage', current.energy.voltage)),
      current_a: numberOrNull(readSandboxValue(energy, 'current_a', current.energy.current_a)),
      energy_today_kwh: numberOrNull(readSandboxValue(energy, 'energy_today_kwh', current.energy.energy_today_kwh)),
    },
  };

  function decide(policyId, active, reason, target) {
    const policy = systemState.policies[policyId];
    return {
      id: policy.id,
      name: policy.name,
      enabled: policy.enabled,
      active: policy.enabled && active,
      wouldTrigger: policy.enabled && active,
      reason: policy.enabled ? reason : 'Policy is disarmed.',
      actuator: policy.actuator,
      targetStatus: policy.enabled && active ? 'ON' : 'OFF',
      targetMode: target || null,
      onRule: policy.onRule,
    };
  }

  const fire = readings.vision.fire_found;
  const smoke = readings.air.smoke_level;
  const co2 = readings.air.co2_ppm;
  const temp = readings.climate.temperature;
  const humidity = readings.climate.moisture;
  const lux = readings.occupancy.lux;
  const occupied = readings.occupancy.occupied;
  const power = readings.energy.power_kw;

  const decisions = [
    decide(
      'fire_safety',
      fire || (smoke !== null && smoke > 100),
      fire ? 'Vision reports a fire.' : (smoke !== null && smoke > 100 ? 'Smoke is above 100 ppm.' : 'No fire and smoke below trip point.'),
      'ALARM'
    ),
    decide(
      'climate_comfort',
      temp !== null && humidity !== null && temp > 28 && humidity > 60,
      'Temperature ' + temp + ' C and humidity ' + humidity + '%.',
      'COOLING_AND_DEHUMIDIFYING'
    ),
    decide(
      'air_quality',
      (smoke !== null && smoke > 40) || (co2 !== null && co2 > 900),
      'Smoke ' + smoke + ' ppm / CO2 ' + co2 + ' ppm.',
      'FRESH_AIR'
    ),
    decide(
      'occupancy_lighting',
      occupied === true && lux !== null && lux < 80,
      'Occupied=' + occupied + ', ambient light=' + lux + ' lux.',
      'OCCUPANCY'
    ),
    decide(
      'peak_demand',
      power !== null && power > 4.0,
      'Whole-home load is ' + power + ' kW.',
      'PEAK_ADVISORY'
    ),
  ];

  const actuators = {};
  for (const decision of decisions) {
    actuators[decision.actuator] = decision.targetStatus;
  }

  return {
    ok: true,
    evaluatedAt: isoNow(),
    readings,
    decisions,
    actuators,
    triggered: decisions.filter((decision) => decision.wouldTrigger).map((decision) => decision.id),
  };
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
  for (const [name, actuator] of Object.entries(systemState.actuators)) {
    publishActuator(name, actuator, true);
  }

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
    fault: action === 'STOP' || !simulation ? null : (simulation.fault || null),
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
function isHeld(actuatorState) {
  return /^HOLD\b/.test(String(actuatorState.trigger || actuatorState.reason || ''));
}

function setActuator(name, desired, details) {
  const actuator = systemState.actuators[name];
  if (!actuator) return false;

  // Entering or leaving a fault HOLD is a change even when status stays ON.
  const holdChanged = isHeld(actuator) !== isHeld(desired);
  const changed = actuator.status !== desired.status || actuator.mode !== desired.mode || holdChanged;
  if (!changed) return false;

  const updated = {
    ...desired,
    lastUpdated: isoNow(),
    policyId: details.policyId,
  };

  systemState.actuators[name] = updated;
  publishActuator(name, updated, true);

  const meta = ACTUATOR_META[name] || { label: name, category: 'SYSTEM', onSeverity: 'info', offSeverity: 'info' };
  let action = desired.status === 'ON' ? 'ACTIVATED' : 'DEACTIVATED';
  if (actuator.status === desired.status && holdChanged) action = isHeld(desired) ? 'HELD' : 'RESUMED';
  const severity = desired.status === 'ON' ? meta.onSeverity : meta.offSeverity;

  logSystemEvent(
    meta.category,
    meta.label + ' ' + action + ' - ' + details.reason,
    { details, severity }
  );

  broadcast({ type: 'ACTUATOR_UPDATE', actuator: name, state: buildState(), timestamp: isoNow() });
  recordSample(true);
  return true;
}

function actuatorLabel(name) {
  return (ACTUATOR_META[name] && ACTUATOR_META[name].label) || name;
}

function evaluatePolicies() {
  const { climate, air, vision, occupancy, energy } = systemState.sensors;
  const firePolicy = systemState.policies.fire_safety;
  const climatePolicy = systemState.policies.climate_comfort;
  const airPolicy = systemState.policies.air_quality;
  const lightingPolicy = systemState.policies.occupancy_lighting;
  const peakPolicy = systemState.policies.peak_demand;

  // Readings from an unhealthy sensor are treated as unknown (null).
  const airOk = sensorIsUsable('air');
  const climateOk = sensorIsUsable('climate');
  const occupancyOk = sensorIsUsable('occupancy');
  const smoke = airOk && typeof air.smoke_level === 'number' ? air.smoke_level : null;
  const co2 = airOk && typeof air.co2_ppm === 'number' ? air.co2_ppm : null;
  const hasFire = sensorIsUsable('vision') && vision.fire_found === true;
  const temperature = climateOk && typeof climate.temperature === 'number' ? climate.temperature : null;
  const moisture = climateOk && typeof climate.moisture === 'number' ? climate.moisture : null;
  const occupied = occupancyOk && occupancy.occupied === true;
  const lux = occupancyOk && typeof occupancy.lux === 'number' ? occupancy.lux : null;
  const power = sensorIsUsable('energy') && typeof energy.power_kw === 'number' ? energy.power_kw : null;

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

  ({ wanted: alarmWanted, reason: fireReason } = applyFaultHold(firePolicy, alarmIsOn, alarmWanted, fireReason));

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

  ({ wanted: hvacWanted, reason: hvacReason } = applyFaultHold(climatePolicy, hvacIsOn, hvacWanted, hvacReason));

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

  // --- Fresh-air ventilation ----------------------------------------------
  const ventilationIsOn = systemState.actuators.ventilation.status === 'ON';
  let ventilationWanted = false;

  if (airPolicy.enabled) {
    if (ventilationIsOn) {
      ventilationWanted = (smoke !== null && smoke > airPolicy.thresholds.smokeClear)
        || (co2 !== null && co2 > airPolicy.thresholds.co2Clear);
    } else {
      ventilationWanted = (smoke !== null && smoke > airPolicy.thresholds.smokeOn)
        || (co2 !== null && co2 > airPolicy.thresholds.co2On);
    }
  }

  let airReason = 'Policy disarmed';
  if (ventilationWanted) {
    airReason = smoke !== null && smoke > airPolicy.thresholds.smokeOn
      ? 'Smoke ' + smoke + ' ppm above ventilation threshold'
      : 'CO2 ' + co2 + ' ppm above ventilation threshold';
  } else if (airPolicy.enabled) {
    airReason = 'Air quality below ventilation threshold';
  }

  ({ wanted: ventilationWanted, reason: airReason } = applyFaultHold(airPolicy, ventilationIsOn, ventilationWanted, airReason));

  setActuator('ventilation', {
    status: ventilationWanted ? 'ON' : 'OFF',
    mode: ventilationWanted ? 'FRESH_AIR' : 'CLOSED',
    reason: airReason,
  }, {
    policyId: airPolicy.id,
    reason: airReason,
    thresholdState: { smoke, co2 },
  });
  airPolicy.lastEvaluatedAt = isoNow();
  airPolicy.evaluationCount += 1;

  // --- Occupancy lighting --------------------------------------------------
  const lightingIsOn = systemState.actuators.lighting.status === 'ON';
  let lightingWanted = false;

  if (lightingPolicy.enabled) {
    if (lightingIsOn) {
      lightingWanted = occupied && (lux === null || lux < lightingPolicy.thresholds.luxClear);
    } else {
      lightingWanted = occupied && lux !== null && lux < lightingPolicy.thresholds.luxOn;
    }
  }

  let lightingReason = 'Policy disarmed';
  if (lightingWanted) {
    lightingReason = 'Occupied room at ' + lux + ' lux';
  } else if (lightingPolicy.enabled) {
    lightingReason = occupied ? 'Ambient light adequate' : 'Room unoccupied';
  }

  ({ wanted: lightingWanted, reason: lightingReason } = applyFaultHold(lightingPolicy, lightingIsOn, lightingWanted, lightingReason));

  setActuator('lighting', {
    status: lightingWanted ? 'ON' : 'OFF',
    mode: lightingWanted ? 'OCCUPANCY' : 'AMBIENT',
    reason: lightingReason,
  }, {
    policyId: lightingPolicy.id,
    reason: lightingReason,
    thresholdState: { occupied, lux },
  });
  lightingPolicy.lastEvaluatedAt = isoNow();
  lightingPolicy.evaluationCount += 1;

  // --- Peak-demand advisory ------------------------------------------------
  const peakIsOn = systemState.actuators.energy_alert.status === 'ON';
  let peakWanted = false;

  if (peakPolicy.enabled) {
    peakWanted = peakIsOn
      ? (power !== null && power > peakPolicy.thresholds.powerClear)
      : (power !== null && power > peakPolicy.thresholds.powerOn);
  }

  let peakReason = 'Policy disarmed';
  if (peakWanted) {
    peakReason = 'Whole-home load ' + power + ' kW above peak threshold';
  } else if (peakPolicy.enabled) {
    peakReason = 'Demand within advisory threshold';
  }

  ({ wanted: peakWanted, reason: peakReason } = applyFaultHold(peakPolicy, peakIsOn, peakWanted, peakReason));

  setActuator('energy_alert', {
    status: peakWanted ? 'ON' : 'OFF',
    mode: peakWanted ? 'PEAK_ADVISORY' : 'NORMAL',
    reason: peakReason,
  }, {
    policyId: peakPolicy.id,
    reason: peakReason,
    thresholdState: { power },
  });
  peakPolicy.lastEvaluatedAt = isoNow();
  peakPolicy.evaluationCount += 1;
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
    recordSample(true);
  }

  return { ok: true, policy: systemState.policies[policyId], state: buildState() };
}

// ---------------------------------------------------------------------------
// Simulation orchestrator
// ---------------------------------------------------------------------------
let simulationClock = null;

function parseFault(input) {
  const source = input && typeof input === 'object' ? input : {};
  const sensor = String(source.sensor || DEFAULT_FAULT.sensor).toLowerCase();
  const mode = String(source.mode || DEFAULT_FAULT.mode).toLowerCase();
  if (!FAULT_SENSORS.includes(sensor)) {
    return { error: 'fault.sensor must be one of: ' + FAULT_SENSORS.join(', ') };
  }
  if (!FAULT_MODES.includes(mode)) {
    return { error: 'fault.mode must be one of: ' + FAULT_MODES.join(', ') };
  }
  return { fault: { sensor, mode } };
}

function startSimulation(scenarioId, durationSeconds, actor, faultInput) {
  const id = String(scenarioId || '').toLowerCase();
  const scenario = Object.prototype.hasOwnProperty.call(SCENARIOS, id) ? SCENARIOS[id] : null;

  if (!scenario) return { ok: false, error: 'Unknown scenario: ' + scenarioId };

  let fault = null;
  if (id === 'sensor_fault') {
    const parsed = parseFault(faultInput);
    if (parsed.error) return { ok: false, error: parsed.error };
    fault = parsed.fault;
  }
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
    label: fault ? scenario.label + ' (' + fault.sensor + ' / ' + fault.mode + ')' : scenario.label,
    fault,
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

  logSystemEvent('SIMULATION', simulation.label + ' started for ' + requestedDuration + 's (by ' + simulation.startedBy + ')', {
    details: {
      scenario: id,
      durationSeconds: requestedDuration,
      requestId,
      expectedActuators: scenario.expectedActuators,
      fault,
    },
    severity: scenario.tone === 'critical' ? 'critical' : 'warning',
  });

  broadcast({ type: 'SIMULATION_UPDATE', state: buildState(), timestamp: isoNow() });
  recordSample(true);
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
    fault: null,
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
  if (wasActive) recordSample(true);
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

// Dropout detection cannot wait for a frame (there is none), so poll it.
const healthClock = setInterval(checkSensorStaleness, 1000);
if (typeof healthClock.unref === 'function') healthClock.unref();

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
  // 'null', '5' or '[]' are valid JSON but not telemetry; without this guard
  // reading a property of null would crash the whole backend process.
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    console.warn('[MQTT] Ignoring message that is not a JSON object on ' + topic);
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
      systemState.sensors.air = {
        smoke_level: smokeLevel,
        co2_ppm: numberOrNull(payload.co2_ppm),
        pressure,
        lastUpdated,
        scenario,
        sensorId,
      };
    } else if (subtopic === 'vision/yolo') {
      systemState.sensors.vision = {
        fire_found: payload.fire_found === true,
        confidence: numberOrNull(payload.confidence) || 0,
        smoke_visible: payload.smoke_visible === true,
        lastUpdated,
        scenario,
        sensorId,
      };
    } else if (subtopic === 'occupancy') {
      const lux = numberOrNull(payload.lux);
      if (lux === null) {
        console.warn('[MQTT] Invalid occupancy payload ignored:', payload);
        return;
      }
      systemState.sensors.occupancy = {
        occupied: payload.occupied === true,
        people: Number.parseInt(payload.people, 10) || 0,
        lux,
        lastUpdated,
        scenario,
        sensorId,
      };
    } else if (subtopic === 'energy') {
      const powerKw = numberOrNull(payload.power_kw);
      const voltage = numberOrNull(payload.voltage);
      if (powerKw === null || voltage === null) {
        console.warn('[MQTT] Invalid energy payload ignored:', payload);
        return;
      }
      systemState.sensors.energy = {
        power_kw: powerKw,
        voltage,
        current_a: numberOrNull(payload.current_a),
        energy_today_kwh: numberOrNull(payload.energy_today_kwh),
        lastUpdated,
        scenario,
        sensorId,
      };
    } else {
      return;
    }

    assessSensorFrame(subtopic === 'vision/yolo' ? 'vision' : subtopic);
    evaluatePolicies();
    broadcast({ type: 'TELEMETRY_UPDATE', sensor: subtopic, payload, state: buildState(), timestamp: lastUpdated });
    recordSample(false);
  } else if (topic.startsWith('home/actuators/')) {
    const actuatorName = topic.slice('home/actuators/'.length);
    if (!systemState.actuators[actuatorName]) return;

    systemState.actuators[actuatorName] = {
      ...systemState.actuators[actuatorName],
      ...payload,
      lastUpdated: isoNow(),
    };

    broadcast({ type: 'ACTUATOR_UPDATE', actuator: actuatorName, payload, state: buildState(), timestamp: isoNow() });
    recordSample(false);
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
        faultSensors: FAULT_SENSORS,
        faultModes: FAULT_MODES,
      });
    }

    if (req.method === 'GET' && path === '/api/policies') {
      return sendJson(res, 200, { ok: true, policies: buildState().policies });
    }

    if (req.method === 'GET' && path === '/api/recording') {
      return sendJson(res, 200, recordingResponse(requestedUrl.searchParams.get('limit')));
    }

    if (req.method === 'POST' && path === '/api/recording/clear') {
      recording = [];
      lastRecordedAt = 0;
      fs.writeFile(RECORDING_FILE, '', (err) => {
        if (err) console.warn('[RECORDER] Could not truncate recording:', err.message);
      });
      logSystemEvent('RECORDER', 'Recorded telemetry cleared by API operator', { severity: 'warning' });
      broadcast({ type: 'RECORDING_CLEARED', count: 0, timestamp: isoNow() });
      return sendJson(res, 200, { ok: true, count: 0 });
    }

    if (req.method === 'POST' && path === '/api/policy-simulate') {
      const body = await readJsonBody(req);
      return sendJson(res, 200, simulatePolicySnapshot(body.readings || body));
    }

    if (req.method === 'POST' && path === '/api/simulations') {
      const body = await readJsonBody(req);
      const result = startSimulation(
        body.scenario || body.scenarioId,
        body.durationSeconds,
        body.actor || 'http-api',
        body.fault || { sensor: body.faultSensor, mode: body.faultMode }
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
          'GET /api/recording',
          'POST /api/recording/clear',
          'POST /api/policy-simulate',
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
      data.actor || 'web-ui',
      data.fault || { sensor: data.faultSensor, mode: data.faultMode }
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
loadRecording();
logSystemEvent('SYSTEM', 'Digital twin engine booting; waiting for virtual sensors...', {
  details: { version: APP_VERSION, recordingCount: recording.length },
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
  clearInterval(healthClock);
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