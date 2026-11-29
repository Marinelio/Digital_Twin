/**
 * User controls, command dispatch and clock/live indicators.
 */

function sendCommand(payload) {
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    addToast('Gateway is not connected.', 'error');
    return false;
  }
  ws.send(JSON.stringify(payload));
  return true;
}

function startScenario(scenarioId) {
  if (twinState.replay.active) exitReplay(true);
  const duration = Number(twinState.selectedDuration) || 45;
  const command = { action: 'START_SCENARIO', scenario: scenarioId, durationSeconds: duration, actor: 'web-ui' };
  if (scenarioId === 'sensor_fault') {
    const sensor = byId('fault-sensor');
    const mode = byId('fault-mode');
    command.fault = {
      sensor: sensor ? sensor.value : 'air',
      mode: mode ? mode.value : 'spike',
    };
  }
  if (!sendCommand(command)) return;
  const button = document.querySelector('[data-scenario="' + scenarioId + '"]');
  if (button) {
    button.classList.add('active');
    setTimeout(() => { if (!twinState.simulation.active) button.classList.remove('active'); }, 1200);
  }
}

function stopScenario() {
  if (twinState.replay.active) exitReplay(true);
  sendCommand({ action: 'STOP_SIMULATION', actor: 'web-ui' });
}

function setPolicy(policyId, enabled) {
  if (twinState.replay.active) exitReplay(true);
  if (!sendCommand({ action: 'SET_POLICY_ENABLED', policyId, enabled, actor: 'web-ui' })) {
    const policy = twinState.policies[policyId];
    const toggle = byId('toggle-policy-' + policyId);
    if (policy && toggle) toggle.checked = policy.enabled !== false;
  }
}

function setupPolicySwitches() {
  for (const policyId of Object.keys(POLICY_VIEW)) {
    const toggle = byId('toggle-policy-' + policyId);
    if (!toggle) continue;
    toggle.addEventListener('change', () => setPolicy(policyId, toggle.checked));
  }
}

function setDataPanelCollapsed(collapsed) {
  const panel = byId('data-panel');
  const button = byId('data-panel-toggle');
  if (!panel || !button) return;
  panel.classList.toggle('collapsed', collapsed);
  button.textContent = collapsed ? 'Show' : 'Hide';
  if (!collapsed) fetchRecording();
}

function setupUserControls() {
  document.querySelectorAll('[data-scenario]').forEach((button) => {
    button.addEventListener('click', () => startScenario(button.getAttribute('data-scenario')));
  });

  const reset = byId('btn-reset');
  if (reset) reset.addEventListener('click', stopScenario);
  const stop = byId('btn-stop-sim');
  if (stop) stop.addEventListener('click', stopScenario);

  const duration = byId('sim-duration');
  if (duration) {
    duration.addEventListener('change', () => {
      twinState.selectedDuration = Number(duration.value) || 45;
    });
  }

  setupPolicySwitches();

  const cameraButtons = {
    'btn-cam-iso': 'iso',
    'btn-cam-front': 'front',
    'btn-cam-top': 'top',
    'btn-cam-hvac': 'hvac',
  };
  Object.entries(cameraButtons).forEach(([id, key]) => {
    const button = byId(id);
    if (!button) return;
    button.addEventListener('click', () => {
      document.querySelectorAll('.camera-button').forEach((item) => item.classList.remove('active'));
      button.classList.add('active');
      const preset = CAMERA_PRESETS[key];
      if (preset && camera && controls) {
        camera.position.set(...preset.pos);
        controls.target.set(...preset.target);
        controls.update();
      }
    });
  });

  const panelToggle = byId('data-panel-toggle');
  if (panelToggle) {
    panelToggle.addEventListener('click', () => {
      const panel = byId('data-panel');
      setDataPanelCollapsed(!panel.classList.contains('collapsed'));
    });
  }

  const clearRecording = byId('btn-clear-recording');
  if (clearRecording) {
    clearRecording.addEventListener('click', async () => {
      if (!window.confirm('Clear all recorded telemetry? Replay history will be lost.')) return;
      try {
        const response = await fetch(API_BASE + '/api/recording/clear', { method: 'POST' });
        if (!response.ok) throw new Error('HTTP ' + response.status);
        twinState.recording.samples = [];
        twinState.recording.selectedId = null;
        renderRecordingTable();
        setText('recording-count', '0 samples');
        addToast('Recorded telemetry cleared.', 'success');
      } catch (err) {
        addToast('Could not clear recorder: ' + err.message, 'error');
      }
    });
  }

  const prev = byId('btn-replay-prev');
  if (prev) prev.addEventListener('click', () => stepReplay(-1));
  const next = byId('btn-replay-next');
  if (next) next.addEventListener('click', () => stepReplay(1));
  const play = byId('btn-replay-play');
  if (play) play.addEventListener('click', playReplay);
  const live = byId('btn-replay-live');
  if (live) live.addEventListener('click', () => exitReplay(false));
  const exit = byId('btn-exit-replay');
  if (exit) exit.addEventListener('click', () => exitReplay(false));
  const speed = byId('replay-speed');
  if (speed) {
    speed.addEventListener('change', () => {
      if (twinState.replay.playing) startPlaybackTimer();
    });
  }

  const fill = byId('btn-lab-fill');
  if (fill) {
    fill.addEventListener('click', () => {
      const selected = currentReplaySample() || (twinState.recording.selectedId
        ? twinState.recording.samples.find((sample) => sample.id === twinState.recording.selectedId)
        : null) || twinState.recording.samples[0];
      if (selected) fillLabFromSample(selected);
      else fillLabFromSensors(twinState.sensors);
    });
  }
  const run = byId('btn-lab-run');
  if (run) run.addEventListener('click', runPolicyLab);
  document.querySelectorAll('.lab-grid input').forEach((input) => {
    input.addEventListener('input', scheduleLabRun);
    input.addEventListener('change', scheduleLabRun);
  });

  window.addEventListener('keydown', (event) => {
    if (event.target && ['INPUT', 'SELECT', 'TEXTAREA'].includes(event.target.tagName)) return;
    if (event.key === '1') startScenario('fire');
    if (event.key === '2') startScenario('smoke');
    if (event.key === '3') startScenario('heatwave');
    if (event.key === '4') startScenario('evening');
    if (event.key === '5') startScenario('sensor_fault');
    if (event.key === '0' || event.key === 'Escape') stopScenario();
  });
}

function updateClock() {
  const clock = byId('clock-display');
  if (clock) clock.textContent = formatClock();
}

function updateLiveIndicators() {
  renderFreshness();
  if (!twinState.replay.active) renderSimulationHud();
  renderReplayProgress();
  updateClock();
}
