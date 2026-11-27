/**
 * Replay and recording-table UI.
 * Loaded after main.js; shares the global twinState and helper functions.
 */

function renderRecordingTable() {
  const body = byId('recording-body');
  if (!body) return;
  const scroll = body.closest('.sample-scroll');
  const oldScrollTop = scroll ? scroll.scrollTop : 0;
  body.textContent = '';

  const samples = twinState.recording.samples.slice(0, 30);
  if (samples.length === 0) {
    const row = document.createElement('tr');
    const cell = document.createElement('td');
    cell.colSpan = 7;
    cell.textContent = 'No samples yet. The recorder fills every 2 seconds.';
    row.appendChild(cell);
    body.appendChild(row);
    return;
  }

  for (const sample of samples) {
    const row = document.createElement('tr');
    row.title = (sample.simulation && sample.simulation.label ? sample.simulation.label + ' / ' : '') + sample.timestamp;
    row.classList.toggle('selected', sample.id === twinState.recording.selectedId);
    row.addEventListener('click', () => selectRecordingSample(sample));
    const cells = [
      formatClock(sample.timestamp),
      sampleValue(sample, 'climate', 'temperature', 1),
      sampleValue(sample, 'air', 'smoke_level', 0),
      sampleValue(sample, 'air', 'co2_ppm', 0),
      sampleValue(sample, 'energy', 'power_kw', 2),
      sample.sensors && sample.sensors.occupancy && sample.sensors.occupancy.occupied ? 'Y' : 'N',
      sampleState(sample),
    ];
    cells.forEach((text, index) => {
      const cell = document.createElement('td');
      cell.textContent = text;
      if (index === 6) cell.className = 'state-cell';
      row.appendChild(cell);
    });
    body.appendChild(row);
  }
  if (scroll) scroll.scrollTop = oldScrollTop;
}

function sampleState(sample) {
  const a = sample.actuators || {};
  const labels = [];
  if (a.alarm && a.alarm.status === 'ON') labels.push('alarm');
  if (a.hvac && a.hvac.status === 'ON') labels.push('hvac');
  if (a.ventilation && a.ventilation.status === 'ON') labels.push('vent');
  if (a.lighting && a.lighting.status === 'ON') labels.push('light');
  if (a.energy_alert && a.energy_alert.status === 'ON') labels.push('peak');
  return labels.length ? labels.join(' / ') : 'nominal';
}

function selectRecordingSample(sample) {
  if (!sample) return;
  twinState.recording.selectedId = sample.id;
  fillLabFromSample(sample);
  enterReplay(sample, 'sample');
  renderRecordingTable();
}

function chronologicalSamples() {
  return twinState.recording.samples.slice().reverse();
}

function currentReplaySample() {
  if (!twinState.replay.active) return null;
  if (twinState.replay.mode === 'lab') return twinState.replay.labSample || null;
  return twinState.replay.samples[twinState.replay.index] || null;
}

function enterReplay(sample, mode) {
  if (!sample) return;
  stopPlaybackTimer();
  twinState.replay.active = true;
  twinState.replay.mode = mode;
  twinState.replay.samples = chronologicalSamples();
  twinState.replay.index = twinState.replay.samples.findIndex((item) => item.id === sample.id);
  if (twinState.replay.index < 0) {
    twinState.replay.samples.push(sample);
    twinState.replay.index = twinState.replay.samples.length - 1;
  }
  if (mode === 'lab') {
    twinState.replay.labSample = sample;
    twinState.replay.index = -1;
  }
  applyReplaySample(sample);
  renderReplayUi(sample);
}

function applyReplaySample(sample) {
  if (!sample) return;
  const sensors = {};
  for (const key of ['climate', 'air', 'vision', 'occupancy', 'energy']) {
    sensors[key] = { ...(sample.sensors && sample.sensors[key] ? sample.sensors[key] : {}) };
  }
  const actuators = {};
  for (const key of ['alarm', 'hvac', 'ventilation', 'lighting', 'energy_alert']) {
    actuators[key] = { ...(sample.actuators && sample.actuators[key] ? sample.actuators[key] : { status: 'OFF' }) };
  }
  const policies = {};
  for (const key of Object.keys(POLICY_VIEW)) {
    policies[key] = {
      ...(twinState.policies[key] || {}),
      ...((sample.policies && sample.policies[key]) ? sample.policies[key] : {}),
    };
  }
  twinState.sensors = sensors;
  twinState.actuators = actuators;
  twinState.policies = policies;
  twinState.simulation = {
    active: false,
    scenario: sample.simulation ? sample.simulation.scenario : 'replay',
    label: sample.simulation ? sample.simulation.label : 'Recorded sample',
    remainingSeconds: 0,
    durationSeconds: 0,
    expiresAt: null,
  };
  renderAll();
}

function renderReplayUi(sample) {
  const active = twinState.replay.active;
  const indicator = byId('replay-indicator');
  const modeLabel = byId('replay-mode-label');
  if (indicator) indicator.classList.toggle('hidden', !active);
  if (modeLabel) modeLabel.textContent = active ? (twinState.replay.mode === 'lab' ? 'LAB PREVIEW' : 'REPLAY') : 'LIVE STATE';
  setText('replay-kind', twinState.replay.mode === 'lab' ? 'LAB' : 'REPLAY');
  if (active) {
    const label = twinState.replay.mode === 'lab'
      ? 'LAB PREVIEW / UNSAVED'
      : 'RECORDED / ' + formatClock(sample && sample.timestamp);
    setText('replay-indicator-label', label);
    setText('replay-timestamp', sample ? formatClock(sample.timestamp) : '--:--:--');
    setText('replay-scenario', sample && sample.simulation ? (sample.simulation.label || sample.simulation.scenario) : 'Sample');
    setText('replay-caption', twinState.replay.mode === 'lab'
      ? 'Dry-run state. Live actuators are untouched. Edit the policy lab to test another reading.'
      : 'Historical snapshot. Use play to step through the recorded buffer.');
  } else {
    setText('replay-timestamp', 'Live');
    setText('replay-scenario', twinState.simulation.label || 'Nominal');
    setText('replay-caption', 'Select a recorded sample, or press Play to replay the buffer.');
  }
  setText('btn-replay-play', twinState.replay.playing ? 'Pause' : 'Play');
  renderReplayProgress();
}

function updateReplayReadout(sample) {
  if (twinState.replay.active) return;
  setText('replay-timestamp', 'Live');
  setText('replay-scenario', (twinState.simulation && twinState.simulation.label) || 'Nominal');
  setText('replay-mode-label', 'LIVE STATE');
  if (!sample) setText('replay-caption', 'Select a recorded sample, or press Play to replay the buffer.');
}

function renderReplayProgress() {
  const fill = byId('replay-progress-fill');
  if (!fill) return;
  if (!twinState.replay.active || twinState.replay.mode === 'lab') {
    fill.style.width = '0%';
    return;
  }
  const total = Math.max(1, twinState.replay.samples.length);
  fill.style.width = ((twinState.replay.index + 1) / total) * 100 + '%';
}

function stopPlaybackTimer() {
  if (twinState.replay.timer) {
    clearInterval(twinState.replay.timer);
    twinState.replay.timer = null;
  }
  twinState.replay.playing = false;
  setText('btn-replay-play', 'Play');
}

function startPlaybackTimer() {
  stopPlaybackTimer();
  const speed = Number(byId('replay-speed') ? byId('replay-speed').value : 1) || 1;
  const interval = Math.max(160, 1000 / speed);
  twinState.replay.playing = true;
  setText('btn-replay-play', 'Pause');
  twinState.replay.timer = setInterval(() => {
    const nextIndex = twinState.replay.index + 1;
    if (nextIndex >= twinState.replay.samples.length) {
      stopPlaybackTimer();
      return;
    }
    twinState.replay.index = nextIndex;
    const sample = twinState.replay.samples[nextIndex];
    applyReplaySample(sample);
    renderReplayUi(sample);
  }, interval);
}

function playReplay() {
  if (twinState.replay.playing) {
    stopPlaybackTimer();
    return;
  }
  if (twinState.replay.active && twinState.replay.mode === 'lab') {
    addToast('The policy lab preview is static. Select a recorded sample to play.', 'error');
    return;
  }
  const samples = chronologicalSamples();
  if (samples.length === 0) {
    addToast('No recorded samples to replay yet.', 'error');
    return;
  }
  if (!twinState.replay.active) {
    const selectedIndex = samples.findIndex((item) => item.id === twinState.recording.selectedId);
    const index = selectedIndex >= 0 ? selectedIndex : Math.max(0, samples.length - 12);
    twinState.replay.samples = samples;
    twinState.replay.index = index;
    enterReplay(samples[index], 'sample');
  } else if (twinState.replay.index >= twinState.replay.samples.length - 1) {
    twinState.replay.index = 0;
    applyReplaySample(twinState.replay.samples[0]);
    renderReplayUi(twinState.replay.samples[0]);
  }
  startPlaybackTimer();
}

function stepReplay(delta) {
  stopPlaybackTimer();
  const samples = twinState.replay.active ? twinState.replay.samples : chronologicalSamples();
  if (!samples.length) {
    addToast('No recorded samples to step through.', 'error');
    return;
  }
  if (!twinState.replay.active) enterReplay(samples[Math.max(0, samples.length - 1)], 'sample');
  const nextIndex = clamp(twinState.replay.index + delta, 0, samples.length - 1);
  twinState.replay.index = nextIndex;
  const sample = samples[nextIndex];
  applyReplaySample(sample);
  renderReplayUi(sample);
}

function exitReplay(silent) {
  if (!twinState.replay.active) return;
  stopPlaybackTimer();
  twinState.replay.active = false;
  twinState.replay.mode = 'live';
  twinState.replay.labSample = null;
  twinState.replay.samples = [];
  twinState.replay.index = -1;
  renderReplayUi(null);
  renderRecordingTable();
  if (!silent) addToast('Returning to live telemetry.', 'success');
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ action: 'REQUEST_STATE' }));
  } else {
    fetchLiveState();
  }
}

function fetchLiveState() {
  fetch(API_BASE + '/api/state')
    .then((response) => response.json())
    .then((payload) => {
      if (payload && payload.state) {
        applyState(payload.state);
        renderAll();
      }
    })
    .catch((err) => addToast('Could not refresh live state: ' + err.message, 'error'));
}
