/**
 * Policy laboratory, event log and toast UI.
 */

let labFilled = false;
let labRequestSequence = 0;

function buildLabReadings() {
  return {
    climate: {
      temperature: numberFromInput('lab-temperature'),
      moisture: numberFromInput('lab-moisture'),
    },
    air: {
      smoke_level: numberFromInput('lab-smoke'),
      co2_ppm: numberFromInput('lab-co2'),
    },
    vision: {
      fire_found: Boolean(byId('lab-fire') && byId('lab-fire').checked),
      confidence: byId('lab-fire') && byId('lab-fire').checked ? 0.96 : 0.0,
    },
    occupancy: {
      occupied: Boolean(byId('lab-occupied') && byId('lab-occupied').checked),
      lux: numberFromInput('lab-lux'),
    },
    energy: {
      power_kw: numberFromInput('lab-power'),
    },
  };
}

function numberFromInput(id) {
  const field = byId(id);
  if (!field || field.value.trim() === '') return null;
  const value = Number(field.value);
  return Number.isFinite(value) ? value : null;
}

function setInputValue(id, value) {
  const field = byId(id);
  if (!field) return;
  field.value = value === null || value === undefined ? '' : String(value);
}

function fillLabFromSensors(sensors) {
  const climate = sensors.climate || {};
  const air = sensors.air || {};
  const vision = sensors.vision || {};
  const occupancy = sensors.occupancy || {};
  const energy = sensors.energy || {};
  setInputValue('lab-temperature', isFiniteNumber(climate.temperature) ? climate.temperature : '');
  setInputValue('lab-moisture', isFiniteNumber(climate.moisture) ? climate.moisture : '');
  setInputValue('lab-smoke', isFiniteNumber(air.smoke_level) ? air.smoke_level : '');
  setInputValue('lab-co2', isFiniteNumber(air.co2_ppm) ? air.co2_ppm : '');
  setInputValue('lab-lux', isFiniteNumber(occupancy.lux) ? occupancy.lux : '');
  setInputValue('lab-power', isFiniteNumber(energy.power_kw) ? energy.power_kw : '');
  const occupied = byId('lab-occupied');
  if (occupied) occupied.checked = occupancy.occupied === true;
  const fire = byId('lab-fire');
  if (fire) fire.checked = vision.fire_found === true;
  labFilled = true;
}

function fillLabFromSample(sample) {
  if (!sample || !sample.sensors) return;
  fillLabFromSensors(sample.sensors);
}

function maybeFillLabFromLive() {
  if (labFilled) return;
  if (!twinState.sensors.climate.lastUpdated && !twinState.sensors.air.lastUpdated) return;
  fillLabFromSensors(twinState.sensors);
}

function scheduleLabRun() {
  if (labDebounce) clearTimeout(labDebounce);
  labDebounce = setTimeout(runPolicyLab, 650);
}

async function runPolicyLab() {
  const sequence = ++labRequestSequence;
  const button = byId('btn-lab-run');
  if (button) {
    button.disabled = true;
    button.textContent = 'Evaluating...';
  }
  try {
    const response = await fetch(API_BASE + '/api/policy-simulate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ readings: buildLabReadings() }),
    });
    const payload = await response.json();
    if (!response.ok || !payload.ok) throw new Error(payload.error || 'Policy dry-run failed');
    if (sequence !== labRequestSequence) return;
    renderLabResults(payload);
    previewLabResult(payload);
  } catch (err) {
    if (sequence === labRequestSequence) addToast('Policy lab: ' + err.message, 'error');
  } finally {
    if (sequence === labRequestSequence && button) {
      button.disabled = false;
      button.textContent = 'Evaluate & preview';
    }
  }
}

function renderLabResults(result) {
  const container = byId('lab-results');
  if (!container) return;
  container.textContent = '';
  if (!result || !Array.isArray(result.decisions)) {
    const empty = document.createElement('span');
    empty.className = 'lab-empty';
    empty.textContent = 'No results.';
    container.appendChild(empty);
    return;
  }
  for (const decision of result.decisions) {
    const row = document.createElement('div');
    row.className = 'lab-result ' + (decision.wouldTrigger ? 'trigger' : '') + (decision.enabled === false ? ' disabled' : '');
    row.title = decision.reason;
    const name = document.createElement('span');
    name.className = 'lab-result-name';
    name.textContent = decision.name;
    const verdict = document.createElement('span');
    verdict.className = 'lab-result-verdict';
    verdict.textContent = decision.enabled === false ? 'DISABLED' : (decision.wouldTrigger ? 'TRIGGER' : 'IDLE');
    row.appendChild(name);
    row.appendChild(verdict);
    container.appendChild(row);
  }
}

function previewLabResult(result) {
  if (!result || !result.readings) return;
  const now = new Date().toISOString();
  const sensors = {};
  for (const key of ['climate', 'air', 'vision', 'occupancy', 'energy']) {
    sensors[key] = {
      ...(result.readings[key] || {}),
      lastUpdated: now,
      online: true,
      scenario: 'lab',
    };
  }
  const actuators = {};
  const policies = {};
  for (const decision of result.decisions) {
    actuators[decision.actuator] = {
      status: decision.targetStatus,
      mode: decision.targetMode,
      trigger: decision.reason,
      policyId: decision.id,
    };
    policies[decision.id] = {
      ...(twinState.policies[decision.id] || {}),
      enabled: decision.enabled,
      status: decision.wouldTrigger ? 'ACTIVE' : (decision.enabled ? 'ARMED' : 'DISARMED'),
    };
  }
  const sample = {
    id: 'lab-' + Date.now(),
    timestamp: now,
    sensors,
    actuators,
    policies,
    simulation: { scenario: 'lab', label: 'Policy lab', active: false },
  };
  enterReplay(sample, 'lab');
  setText('replay-scenario', 'Policy lab / modified');
  setText('replay-indicator-label', 'LAB PREVIEW / UNSAVED');
}

function eventClass(event) {
  if (event.severity === 'critical') return 'critical';
  if (event.category === 'FIRE_POLICY') return 'alarm';
  if (event.category === 'HVAC_POLICY' || event.category === 'AIR_POLICY') return 'hvac';
  if (event.category === 'SIMULATION') return 'simulation';
  if (event.category === 'POLICY_CONTROL') return 'policy';
  if (event.severity === 'success') return 'success';
  if (event.category === 'SYSTEM') return 'system';
  return 'info';
}

function appendLogEntry(event, skipTrim) {
  const container = byId('event-log-container');
  if (!container || !event) return;
  const row = document.createElement('div');
  row.className = 'log-entry ' + eventClass(event);
  const time = document.createElement('span');
  time.className = 'log-time';
  time.textContent = '[' + formatClock(event.timestamp) + ']';
  const message = document.createElement('span');
  message.className = 'log-msg';
  message.textContent = event.message || '';
  row.appendChild(time);
  row.appendChild(message);
  container.prepend(row);
  eventCount += 1;
  setText('log-count', eventCount + ' events');
  if (!skipTrim) {
    while (container.children.length > 40) container.removeChild(container.lastChild);
  }
}

function renderHistory(history) {
  const container = byId('event-log-container');
  if (!container) return;
  container.textContent = '';
  eventCount = 0;
  const events = Array.isArray(history) ? history : [];
  events.slice().reverse().forEach((event) => appendLogEntry(event, true));
  while (container.children.length > 40) container.removeChild(container.lastChild);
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
    setTimeout(() => toast.remove(), 220);
  }, 3800);
}
