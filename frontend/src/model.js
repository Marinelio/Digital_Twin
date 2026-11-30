/**
 * Interactive single-zone house model.
 * Mirrors simulation/house_model.py: 2R2C thermal network + moisture + CO2.
 */

'use strict';

const P_ATM_KPA = 101.325;
const RHO_AIR = 1.2;
const CP_AIR = 1005.0;
const SECONDS_PER_HOUR = 3600.0;

const MODEL_DEFAULTS = {
  floorArea: 100.0,
  ceilingHeight: 2.7,
  uaEnvelope: 80.0,
  uaAm: 450.0,
  uaMo: 25.0,
  cAir: 1.2e6,
  cMass: 2.5e7,
  ach: 0.6,
  tOutMean: 30.0,
  tOutSwing: 6.0,
  rhOut: 55.0,
  solarPeak: 650.0,
  aperture: 6.0,
  solarSplitAir: 0.55,
  occupants: 2,
  internalGain: 250.0,
  lightingGain: 250.0,
  peopleGain: 100.0,
  hvacEnabled: true,
  hvacCool: 5000.0,
  hvacHeat: 4000.0,
  copCool: 3.2,
  copHeat: 3.5,
  thermostat: 24.0,
  deadband: 0.4,
  dehumKgH: 2.9,
  dehumThreshold: 55.0,
  moisturePerPerson: 70.0 / 1000.0 / 3600.0,
  co2PerPerson: 5e-6,
  co2Outdoor: 420.0,
  tInitial: 26.0,
  rhInitial: 50.0,
  co2Initial: 500.0,
  durationHours: 24.0,
  timestep: 60.0,
  baseElectric: 0.35,
  lightingElectric: 0.15,
};

const MODEL_PRESETS = {
  hot: { ...MODEL_DEFAULTS },
  mild: {
    ...MODEL_DEFAULTS,
    tOutMean: 24.0,
    tOutSwing: 5.0,
    solarPeak: 500.0,
    tInitial: 23.0,
    rhInitial: 48.0,
  },
  evening: {
    ...MODEL_DEFAULTS,
    tOutMean: 27.0,
    tOutSwing: 5.0,
    solarPeak: 480.0,
    occupants: 4,
    tInitial: 26.0,
    rhInitial: 52.0,
    co2Initial: 620.0,
  },
};

const MODEL_COLORS = {
  amber: '#d8a74f',
  teal: '#5bb9c8',
  red: '#d85b5b',
  blue: '#7d9cc2',
  green: '#70ad89',
  muted: '#5c6877',
  grid: '#1e2730',
  text: '#8592a3',
  dim: '#5c6877',
};

let lastResult = null;
let autoTimer = null;

function clamp(value, low, high) {
  return Math.max(low, Math.min(high, value));
}

function saturationPressureKpa(tempC) {
  return 0.61078 * Math.exp((17.27 * tempC) / (tempC + 237.3));
}

function humidityRatioFromRh(tempC, rhPct) {
  const pSat = saturationPressureKpa(tempC);
  const pv = clamp(rhPct, 0, 100) / 100 * pSat;
  return 0.62198 * pv / Math.max(P_ATM_KPA - pv, 1e-6);
}

function rhFromHumidityRatio(tempC, w) {
  const pv = P_ATM_KPA * w / (0.62198 + w);
  const pSat = saturationPressureKpa(tempC);
  return clamp(100 * pv / pSat, 0, 100);
}

function thermostatStep(params, tAir, cooling, heating) {
  if (!params.hvacEnabled) return [false, false];
  const lo = params.thermostat - params.deadband;
  const hi = params.thermostat + params.deadband;
  if (cooling && tAir <= lo) cooling = false;
  else if (heating && tAir >= hi) heating = false;
  else if (!cooling && !heating) {
    if (tAir >= hi) cooling = true;
    else if (tAir <= lo) heating = true;
  }
  if (cooling) heating = false;
  if (heating) cooling = false;
  return [cooling, heating];
}

function simulateModel(params) {
  const volume = Math.max(1, params.floorArea * params.ceilingHeight);
  const achS = Math.max(0, params.ach) / SECONDS_PER_HOUR;
  const uaInf = achS * volume * RHO_AIR * CP_AIR;
  const mAir = RHO_AIR * volume;
  const dt = Math.max(10, params.timestep);
  const duration = Math.max(1, params.durationHours);
  const steps = Math.round(duration * SECONDS_PER_HOUR / dt);
  const dehumKgS = Math.max(0, params.dehumKgH) / SECONDS_PER_HOUR;

  let tAir = params.tInitial;
  let tMass = params.tInitial;
  let w = humidityRatioFromRh(tAir, params.rhInitial);
  let co2 = params.co2Initial;
  let cooling = false;
  let heating = false;
  let hvacKwh = 0;
  let totalKwh = 0;
  let comfortSteps = 0;
  const samples = [];

  for (let step = 0; step <= steps; step += 1) {
    const timeS = step * dt;
    const hour = (timeS / SECONDS_PER_HOUR) % 24;
    const tOut = params.tOutMean + params.tOutSwing * Math.sin(2 * Math.PI * (hour - 9) / 24);
    let solarIrr = 0;
    if (hour >= 6 && hour <= 18) {
      solarIrr = Math.max(0, params.solarPeak * Math.sin(Math.PI * (hour - 6) / 12));
    }
    const solarTotal = solarIrr * params.aperture;
    const solarAir = solarTotal * params.solarSplitAir;
    const solarMass = solarTotal * (1 - params.solarSplitAir);
    const lights = solarIrr < 20 && params.occupants > 0 ? 1 : 0;
    const internal = params.internalGain + params.occupants * params.peopleGain + lights * params.lightingGain;
    const wOut = humidityRatioFromRh(tOut, params.rhOut);
    const rh = rhFromHumidityRatio(tAir, w);
    const comfort = tAir >= 20 && tAir <= 26 && rh >= 30 && rh <= 65 && co2 <= 1000;
    if (comfort) comfortSteps += 1;

    const control = thermostatStep(params, tAir, cooling, heating);
    cooling = control[0];
    heating = control[1];
    let qHvac = 0;
    if (cooling) qHvac = -params.hvacCool;
    else if (heating) qHvac = params.hvacHeat;

    const dehumidifying = cooling && rh > params.dehumThreshold;
    const moistureRemoval = dehumidifying ? dehumKgS : 0;
    const dTair = (
      params.uaEnvelope * (tOut - tAir)
      + uaInf * (tOut - tAir)
      + params.uaAm * (tMass - tAir)
      + solarAir
      + internal
      + qHvac
    ) / Math.max(params.cAir, 1);
    const dTmass = (
      params.uaAm * (tAir - tMass)
      + params.uaMo * (tOut - tMass)
      + solarMass
    ) / Math.max(params.cMass, 1);
    const dw = achS * (wOut - w) + (params.occupants * params.moisturePerPerson - moistureRemoval) / mAir;
    const dCo2 = achS * (params.co2Outdoor - co2) + (params.occupants * params.co2PerPerson / volume) * 1e6;
    const powerHvac = qHvac === 0 ? 0 : Math.abs(qHvac) / (cooling ? params.copCool : params.copHeat) / 1000;
    const powerTotal = params.baseElectric + lights * params.lightingElectric + powerHvac;

    samples.push({
      step,
      time_s: timeS,
      time_h: timeS / SECONDS_PER_HOUR,
      t_air_c: tAir,
      t_mass_c: tMass,
      t_out_c: tOut,
      rh_in_pct: rh,
      co2_ppm: co2,
      solar_w: solarTotal,
      internal_w: internal,
      hvac_q_w: qHvac,
      hvac_mode: cooling ? 'cooling' : (heating ? 'heating' : 'off'),
      power_hvac_kw: powerHvac,
      power_total_kw: powerTotal,
      comfort,
    });

    if (step < steps) {
      tAir += dTair * dt;
      tMass += dTmass * dt;
      w += dw * dt;
      co2 = clamp(co2 + dCo2 * dt, 350, 5000);
      const wMax = humidityRatioFromRh(tAir, 99.5);
      if (w > wMax) w = wMax;
      tAir = clamp(tAir, -30, 70);
      tMass = clamp(tMass, -30, 70);
      hvacKwh += powerHvac * dt / SECONDS_PER_HOUR;
      totalKwh += powerTotal * dt / SECONDS_PER_HOUR;
    }
  }

  const temperatures = samples.map((s) => s.t_air_c);
  const rhValues = samples.map((s) => s.rh_in_pct);
  const co2Values = samples.map((s) => s.co2_ppm);
  const summary = {
    duration_hours: duration,
    timestep_s: dt,
    peak_temp_c: Math.max(...temperatures),
    min_temp_c: Math.min(...temperatures),
    mean_temp_c: temperatures.reduce((a, b) => a + b, 0) / temperatures.length,
    max_rh_pct: Math.max(...rhValues),
    max_co2_ppm: Math.max(...co2Values),
    hvac_kwh: hvacKwh,
    total_kwh: totalKwh,
    comfort_pct: 100 * comfortSteps / samples.length,
    volume_m3: volume,
    ua_infiltration_w_k: uaInf,
    samples: samples.length,
  };
  return { params, samples, summary };
}

function byId(id) {
  return document.getElementById(id);
}

function setValue(id, value) {
  const field = byId(id);
  if (field) field.value = String(value);
}

function applyPreset(name) {
  const preset = MODEL_PRESETS[name];
  if (!preset) return;
  setValue('in-tout', preset.tOutMean);
  setValue('in-swing', preset.tOutSwing);
  setValue('in-rhout', preset.rhOut);
  setValue('in-solar', preset.solarPeak);
  setValue('in-aperture', preset.aperture);
  setValue('in-floor', preset.floorArea);
  setValue('in-ua-env', preset.uaEnvelope);
  setValue('in-ua-am', preset.uaAm);
  setValue('in-cair', preset.cAir / 1e6);
  setValue('in-cmass', preset.cMass / 1e6);
  setValue('in-ach', preset.ach);
  setValue('in-occupants', preset.occupants);
  setValue('in-qint', preset.internalGain);
  setValue('in-cool', preset.hvacCool / 1000);
  setValue('in-cop', preset.copCool);
  setValue('in-thermostat', preset.thermostat);
  setValue('in-deadband', preset.deadband);
  setValue('in-dehum', preset.dehumKgH);
  setValue('in-tinit', preset.tInitial);
  setValue('in-rhinit', preset.rhInitial);
  setValue('in-co2init', preset.co2Initial);
  setValue('in-hours', preset.durationHours);
  const hvac = byId('in-hvac');
  if (hvac) hvac.checked = preset.hvacEnabled;
}

function numberField(id, fallback) {
  const field = byId(id);
  if (!field) return fallback;
  const value = Number(field.value);
  return Number.isFinite(value) ? value : fallback;
}

function readParams() {
  const base = MODEL_DEFAULTS;
  return {
    ...base,
    floorArea: clamp(numberField('in-floor', base.floorArea), 20, 500),
    uaEnvelope: clamp(numberField('in-ua-env', base.uaEnvelope), 10, 600),
    uaAm: clamp(numberField('in-ua-am', base.uaAm), 50, 3000),
    cAir: clamp(numberField('in-cair', base.cAir / 1e6), 0.2, 10) * 1e6,
    cMass: clamp(numberField('in-cmass', base.cMass / 1e6), 1, 200) * 1e6,
    ach: clamp(numberField('in-ach', base.ach), 0.05, 5),
    tOutMean: clamp(numberField('in-tout', base.tOutMean), -15, 48),
    tOutSwing: clamp(numberField('in-swing', base.tOutSwing), 0, 15),
    rhOut: clamp(numberField('in-rhout', base.rhOut), 5, 100),
    solarPeak: clamp(numberField('in-solar', base.solarPeak), 0, 1200),
    aperture: clamp(numberField('in-aperture', base.aperture), 0, 50),
    occupants: clamp(Math.round(numberField('in-occupants', base.occupants)), 0, 20),
    internalGain: clamp(numberField('in-qint', base.internalGain), 0, 3000),
    hvacEnabled: Boolean(byId('in-hvac') && byId('in-hvac').checked),
    hvacCool: clamp(numberField('in-cool', base.hvacCool / 1000), 0, 30) * 1000,
    hvacHeat: clamp(numberField('in-cool', base.hvacCool / 1000), 0, 30) * 800,
    copCool: clamp(numberField('in-cop', base.copCool), 1.5, 6),
    copHeat: clamp(numberField('in-cop', base.copCool), 1.5, 6),
    thermostat: clamp(numberField('in-thermostat', base.thermostat), 12, 32),
    deadband: clamp(numberField('in-deadband', base.deadband), 0.1, 3),
    dehumKgH: clamp(numberField('in-dehum', base.dehumKgH), 0, 20),
    tInitial: clamp(numberField('in-tinit', base.tInitial), -20, 50),
    rhInitial: clamp(numberField('in-rhinit', base.rhInitial), 5, 98),
    co2Initial: clamp(numberField('in-co2init', base.co2Initial), 350, 5000),
    durationHours: clamp(numberField('in-hours', base.durationHours), 4, 72),
  };
}

function drawChart(canvas, series, options) {
  if (!canvas) return;
  const width = canvas.clientWidth || 500;
  const height = canvas.clientHeight || 172;
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.round(width * dpr);
  canvas.height = Math.round(height * dpr);
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, width, height);

  const pad = { left: 42, right: 12, top: 20, bottom: 22 };
  const plotW = width - pad.left - pad.right;
  const plotH = height - pad.top - pad.bottom;
  const duration = options.duration || 24;

  let min = options.yMin;
  let max = options.yMax;
  if (!Number.isFinite(min) || !Number.isFinite(max)) {
    const all = series.flatMap((item) => item.values);
    min = Math.min(...all);
    max = Math.max(...all);
    const span = Math.max(1e-3, max - min);
    min -= span * 0.1;
    max += span * 0.1;
  }
  if (max <= min) max = min + 1;
  const x = (time) => pad.left + clamp(time / duration, 0, 1) * plotW;
  const y = (value) => pad.top + (1 - (value - min) / (max - min)) * plotH;

  ctx.fillStyle = '#0a0f14';
  ctx.fillRect(0, 0, width, height);

  if (options.band) {
    const band = options.band;
    ctx.fillStyle = 'rgba(216, 167, 79, 0.06)';
    ctx.fillRect(pad.left, y(band[1]), plotW, y(band[0]) - y(band[1]));
  }

  ctx.strokeStyle = MODEL_COLORS.grid;
  ctx.lineWidth = 1;
  ctx.font = '8px ' + 'monospace';
  ctx.fillStyle = MODEL_COLORS.dim;
  for (let i = 0; i <= 4; i += 1) {
    const value = min + (max - min) * (i / 4);
    const yPos = y(value);
    ctx.beginPath();
    ctx.moveTo(pad.left, yPos);
    ctx.lineTo(width - pad.right, yPos);
    ctx.stroke();
    ctx.fillText(value.toFixed(options.decimals === undefined ? 0 : options.decimals), 4, yPos + 3);
  }

  for (let i = 0; i <= 4; i += 1) {
    const hours = duration * (i / 4);
    const xPos = x(hours);
    ctx.beginPath();
    ctx.moveTo(xPos, pad.top);
    ctx.lineTo(xPos, pad.top + plotH);
    ctx.stroke();
    ctx.fillText(hours.toFixed(0) + 'h', xPos - 5, height - 6);
  }

  if (options.threshold !== undefined) {
    ctx.save();
    ctx.strokeStyle = 'rgba(216, 91, 91, 0.55)';
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(pad.left, y(options.threshold));
    ctx.lineTo(width - pad.right, y(options.threshold));
    ctx.stroke();
    ctx.restore();
  }

  for (const item of series) {
    ctx.strokeStyle = item.color;
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    let started = false;
    for (let i = 0; i < item.values.length; i += 1) {
      const time = item.times[i];
      const value = item.values[i];
      if (!Number.isFinite(value)) continue;
      if (!started) {
        ctx.moveTo(x(time), y(value));
        started = true;
      } else {
        ctx.lineTo(x(time), y(value));
      }
    }
    ctx.stroke();
  }

  let legendX = pad.left + 2;
  for (const item of series) {
    ctx.fillStyle = item.color;
    ctx.fillRect(legendX, 6, 8, 2);
    ctx.fillStyle = MODEL_COLORS.text;
    ctx.fillText(item.label, legendX + 12, 10);
    legendX += ctx.measureText(item.label).width + 28;
  }
}

function hourlyAverage(samples, key) {
  const buckets = new Map();
  for (const sample of samples) {
    const hour = Math.floor(sample.time_h);
    if (!buckets.has(hour)) buckets.set(hour, []);
    buckets.get(hour).push(sample[key]);
  }
  const times = [];
  const values = [];
  for (const [hour, entries] of [...buckets.entries()].sort((a, b) => a[0] - b[0])) {
    times.push(hour + 0.5);
    values.push(entries.reduce((sum, value) => sum + value, 0) / entries.length);
  }
  return { times, values };
}

function renderCharts(result) {
  const samples = result.samples;
  const times = samples.map((sample) => sample.time_h);
  const duration = result.params.durationHours;
  const powerTotal = hourlyAverage(samples, 'power_total_kw');
  const powerHvac = hourlyAverage(samples, 'power_hvac_kw');
  drawChart(byId('chart-temp'), [
    { label: 'indoor', values: samples.map((s) => s.t_air_c), times, color: MODEL_COLORS.amber },
    { label: 'outdoor', values: samples.map((s) => s.t_out_c), times, color: MODEL_COLORS.blue },
  ], { duration, band: [20, 26], decimals: 0 });

  drawChart(byId('chart-rh'), [
    { label: 'indoor', values: samples.map((s) => s.rh_in_pct), times, color: MODEL_COLORS.teal },
  ], { duration, band: [30, 65], yMin: 0, yMax: 100, decimals: 0 });

  drawChart(byId('chart-co2'), [
    { label: 'indoor', values: samples.map((s) => s.co2_ppm), times, color: MODEL_COLORS.green },
  ], { duration, threshold: 1000, yMin: 350, decimals: 0 });

  drawChart(byId('chart-power'), [
    { label: 'total', values: powerTotal.values, times: powerTotal.times, color: MODEL_COLORS.blue },
    { label: 'HVAC', values: powerHvac.values, times: powerHvac.times, color: MODEL_COLORS.amber },
  ], { duration, yMin: 0, decimals: 1 });
}

function setNote(text) {
  const note = byId('model-note');
  if (note) note.textContent = text;
}

function renderResult(result, presetName) {
  lastResult = result;
  const summary = result.summary;
  const setKpi = (id, value, digits) => {
    const node = byId(id);
    if (node) node.textContent = Number(value).toFixed(digits);
  };
  setKpi('kpi-peak', summary.peak_temp_c, 1);
  setKpi('kpi-min', summary.min_temp_c, 1);
  setKpi('kpi-comfort', summary.comfort_pct, 1);
  setKpi('kpi-hvac', summary.hvac_kwh, 1);
  setKpi('kpi-total', summary.total_kwh, 1);
  setKpi('kpi-co2', summary.max_co2_ppm, 0);
  const state = byId('model-state');
  if (state) state.textContent = (presetName || 'custom').toUpperCase() + ' / ' + result.params.durationHours + ' H';
  setNote('Simulated with ' + result.params.durationHours + ' h at 60 s steps. HVAC electrical demand uses COP ' + result.params.copCool.toFixed(1) + '.');
  renderCharts(result);
}

function downloadCsv() {
  if (!lastResult) return;
  const fields = [
    'time_h', 't_air_c', 't_mass_c', 't_out_c', 'rh_in_pct', 'co2_ppm',
    'solar_w', 'internal_w', 'hvac_q_w', 'hvac_mode', 'power_hvac_kw', 'power_total_kw', 'comfort',
  ];
  const lines = [fields.join(',')];
  for (const sample of lastResult.samples) {
    lines.push(fields.map((field) => sample[field]).join(','));
  }
  const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = 'house-model.csv';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function runModel() {
  const preset = byId('model-preset') ? byId('model-preset').value : 'custom';
  const params = readParams();
  const result = simulateModel(params);
  renderResult(result, preset);
}

function scheduleRun() {
  if (autoTimer) clearTimeout(autoTimer);
  autoTimer = setTimeout(runModel, 260);
}

function markCustom() {
  const preset = byId('model-preset');
  if (preset) preset.value = 'custom';
  scheduleRun();
}

function seedFromLive() {
  const host = window.location.hostname || 'localhost';
  const api = new URLSearchParams(window.location.search).get('api') || ('http://' + host + ':8080');
  setNote('Reading live twin state...');
  fetch(api.replace(/\/$/, '') + '/api/state')
    .then((response) => response.json())
    .then((payload) => {
      const state = payload.state || {};
      const sensors = state.sensors || {};
      const climate = sensors.climate || {};
      const air = sensors.air || {};
      const occupancy = sensors.occupancy || {};
      setValue('in-tinit', Number(climate.temperature || 26).toFixed(1));
      setValue('in-rhinit', Number(climate.moisture || 50).toFixed(1));
      setValue('in-co2init', Number(air.co2_ppm || 500).toFixed(0));
      setValue('in-occupants', occupancy.people || 0);
      const preset = byId('model-preset');
      if (preset) preset.value = 'custom';
      runModel();
      setNote('Initial state seeded from the live twin at ' + new Date().toLocaleTimeString() + '. The forecast itself is independent.');
    })
    .catch((err) => setNote('Could not seed from live twin: ' + err.message));
}

function setupModel() {
  const preset = byId('model-preset');
  if (preset) {
    preset.addEventListener('change', () => {
      if (preset.value === 'custom') return;
      applyPreset(preset.value);
      runModel();
    });
  }

  document.querySelectorAll('.control-grid input, #in-hours').forEach((input) => {
    input.addEventListener('change', markCustom);
  });

  const run = byId('btn-model-run');
  if (run) run.addEventListener('click', runModel);
  const seed = byId('btn-model-seed');
  if (seed) seed.addEventListener('click', seedFromLive);
  const csv = byId('btn-model-csv');
  if (csv) csv.addEventListener('click', downloadCsv);

  window.addEventListener('resize', () => {
    if (lastResult) renderCharts(lastResult);
  });

  applyPreset('hot');
  runModel();
}

window.addEventListener('DOMContentLoaded', setupModel);
