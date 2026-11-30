# AGENTS.md — Developer & AI Agent Operations Manual

This repository is a deliberately **simulated** residential digital twin. It is
an operations-console demo, not a safety or building-control product. Any change
must keep that distinction obvious in the UI and documentation.

---

## 1. System contract

Eight Docker Compose services:

| Service | Role |
| :--- | :--- |
| mqtt-broker | Eclipse Mosquitto, TCP :1883 and WS :9001 |
| sensor-climate | Fake temperature and humidity |
| sensor-air | Fake smoke, CO2 and pressure |
| dummy-ai-camera | Fake edge-YOLO fire/smoke metadata |
| sensor-occupancy | Fake presence, people count and ambient lux |
| sensor-energy | Fake demand, voltage, current and accumulated energy |
| backend-engine | 5-policy engine, scenarios, recorder, replay data, policy lab, HTTP/WS |
| frontend | Nginx-hosted Three.js twin and operations console |

### Non-negotiable rules

1. **Sensors own their readings.** The browser/backend must not publish synthetic
   values into <code>home/sensors/#</code>. Scenario commands tell each sensor to
   move its own model; the sensor publishes the resulting data.
2. **Policies are evaluated only in the backend.**
3. **Actuator state is retained MQTT.** All five actuator topics are retained.
4. **The policy lab is read-only.** It must never call <code>setActuator</code>,
   publish MQTT or modify live policy state.
5. **Replay is local.** Live WebSocket state is suspended while replay is active;
   returning live asks the backend for a fresh snapshot.
6. **Keep the UI flat and technical.** Do not reintroduce giant rounded-glass
   cards, neon gradients or emoji-driven UI. The 3D scene is the visual centre.
7. **Keep fake-data labelling.** The SIMULATED badge and README warnings stay.

---

## 2. Data flow

~~~text
UI / REST
   │ START_SCENARIO
   ▼
backend-engine ──retained command──► home/simulation/control
        │                                    │
        │                     ┌──────────────┼──────────────┬──────────────┬──────────────┐
        │                     ▼              ▼              ▼              ▼              ▼
        │              climate           air          vision        occupancy        energy
        │                     │              │              │              │              │
        │                     └─────── telemetry home/sensors/# ──────────┘              │
        │                                    │
        │                                    ▼
        │                            policy evaluation
        │                                    │
        │                     ┌──────────────┼──────────────┬──────────────┬──────────────┐
        │                     ▼              ▼              ▼              ▼              ▼
        │                   alarm          hvac      ventilation      lighting      energy_alert
        │                     │              │              │              │              │
        │                     └──────────────┴──── retained MQTT ─────────┴──────────────┘
        │                                    │
        │                                    ▼
        └──────── recorder / WS state ──► frontend (3D + panels)
~~~

### Scenario lifecycle

1. Backend validates scenario and duration (5–300 s).
2. Publishes retained START to <code>home/simulation/control</code> with
   <code>expires_at</code>.
3. Sensors subscribe and shape their local values with first-order lag + noise.
4. Backend evaluates policies on every incoming frame.
5. On expiry or STOP, retained STOP is published; sensors return to ambient.
6. Actuators clear through their policy's hysteresis thresholds, not instantly.

Sensors also expire the scenario locally as a safety net. A late-starting sensor
gets the retained command and joins mid-scenario.

---

## 3. Repository map

~~~text
DT/
├── docker-compose.yml
├── Makefile
├── config/mosquitto/mosquitto.conf
├── sensors/
│   ├── sim_common.py       # shared MQTT / ScenarioRuntime / signal helpers
│   ├── climate.py
│   ├── air_quality.py
│   ├── dummy_camera.py
│   ├── occupancy.py
│   └── energy.py
├── backend/
│   └── server.js           # state, policies, scenarios, recorder, API, WS
├── frontend/src/
│   ├── index.html
│   ├── style.css
│   ├── main.js             # 3D scene, WS, core render, recorder ingest
│   ├── replay.js           # recording table + replay
│   ├── lab.js              # policy lab + event log + toasts
│   ├── health.js           # sensor fault badges + DEGRADED policy markers
│   ├── controls.js         # controls, command dispatch, live indicators
│   ├── boot.js             # boot only
│   ├── model.html          # standalone mathematical model lab
│   ├── model.css
│   ├── model.js
│   └── vendor/
├── simulation/
│   └── house_model.py      # Python reference implementation of the model
├── tests/
│   ├── smoke_test.py
│   └── test_house_model.py
├── docs/
│   ├── MODEL.md            # derivation, parameter table, validation
│   ├── presentation.html   # Greek 11-slide deck
│   ├── presentation.pdf
│   ├── digital-twin.mmd    # Mermaid source
│   ├── digital-twin.svg    # rendered diagram
│   └── screenshots/
└── README.md / AGENTS.md / LICENSE
~~~

**Do not create JavaScript files near the 50 KB tool-write limit.** This repo
splits UI modules deliberately. Keep new logic in a focused file and load it
before <code>boot.js</code>.

Script order in <code>index.html</code>:
three, OrbitControls, main, replay, lab, health, controls, boot.

The model lab is a separate page: <code>model.html</code> loads only
<code>model.css</code> and <code>model.js</code>. Do not mix dashboard globals into
it. Its Python reference is <code>simulation/house_model.py</code>.

---

## 4. MQTT contracts

### Sensor metadata

~~~json
{
  "sensor_id": "sensor-energy",
  "scenario": "evening",
  "scenario_remaining_s": 18.4,
  "request_id": "uuid",
  "timestamp": "2026-11-27T22:19:37.000Z"
}
~~~

| Topic | Interval | Fields |
| :--- | :--- | :--- |
| home/sensors/climate | 3 s | temperature, moisture |
| home/sensors/air | 3 s | smoke_level, co2_ppm, pressure |
| home/sensors/vision/yolo | 2 s | fire_found, confidence, smoke_visible, model, stream_id, inference_ms, detections |
| home/sensors/occupancy | 3 s | occupied, people, lux, motion, zone |
| home/sensors/energy | 3 s | power_kw, voltage, current_a, energy_today_kwh |

Idle ranges: ~23–24.5 °C, 44–48 % RH, 4–20 ppm smoke, 480–560 ppm CO2,
1012–1015 hPa, 180–260 lx, 0.7–1.0 kW.

### Scenario command

Retained QoS 1 <code>home/simulation/control</code>:

~~~json
{
  "type": "SIMULATION_CONTROL",
  "action": "START",
  "scenario": "evening",
  "duration_seconds": 30,
  "started_at": "2026-11-27T22:19:37.000Z",
  "expires_at": "2026-11-27T22:20:07.000Z",
  "request_id": "uuid",
  "fault": null,
  "source": "backend-engine",
  "issued_at": "2026-11-27T22:19:37.000Z"
}
~~~

Allowed scenarios: <code>nominal</code>, <code>fire</code>, <code>smoke</code>,
<code>heatwave</code>, <code>evening</code>, <code>sensor_fault</code>.

For <code>sensor_fault</code>, <code>fault</code> is
<code>{"sensor": "climate|air|vision|occupancy|energy", "mode": "spike|stuck|dropout"}</code>
(default air / spike); every other scenario sends <code>null</code>. Only the
named sensor applies the fault, in <code>ScenarioRuntime.apply_fault()</code>,
after computing its normal reading; the others behave as nominal.

### Actuators

| Topic | Fields |
| :--- | :--- |
| home/actuators/alarm | status, trigger, policyId, lastUpdated |
| home/actuators/hvac | status, mode, reason, policyId |
| home/actuators/ventilation | status, mode, reason, policyId |
| home/actuators/lighting | status, mode, reason, policyId |
| home/actuators/energy_alert | status, mode, reason, policyId |

All retained, QoS 1.

---

## 5. Policies

Definitions live in <code>POLICY_DEFINITIONS</code>; evaluation in
<code>evaluatePolicies()</code>; actuator dispatch in <code>setActuator()</code>.

| ID | Trip | Clear | Actuator |
| :--- | :--- | :--- | :--- |
| fire_safety | fire OR smoke > 100 | no fire AND smoke <= 85 | alarm |
| climate_comfort | temp > 28 AND humidity > 60 | temp < 27 OR humidity < 57 | hvac |
| air_quality | smoke > 40 OR CO2 > 900 | smoke < 30 AND CO2 < 800 | ventilation |
| occupancy_lighting | occupied AND lux < 80 | unoccupied OR lux >= 120 | lighting |
| peak_demand | power > 4.0 | power < 3.2 | energy_alert |

Every policy has an enabled flag, live status ARMED/ACTIVE/DISARMED, thresholds,
rule text and history in the event log. Disarming forces the actuator to its idle
mode.

Do not evaluate policies in the browser. The browser only renders decisions from
the backend.

### Sensor health (data quality)

Every incoming frame passes <code>assessSensorFrame()</code> before policies run;
<code>checkSensorStaleness()</code> polls once a second for silence.

| Status | Rule |
| :--- | :--- |
| NO_DATA | No frame yet since backend start (not a fault) |
| OK | Plausible and not frozen |
| IMPLAUSIBLE | A field outside <code>PLAUSIBLE_RANGES</code> |
| STUCK | All <code>STUCK_FIELDS</code> identical for <code>STUCK_FRAMES</code> (8) frames; vision is exempt |
| STALE | No frame for <code>SENSOR_STALE_MS</code> |

- <code>evaluatePolicies()</code> reads a sensor only when its status is OK;
  otherwise its values are null.
- <code>POLICY_INPUTS</code> maps policies to sensors; a policy with an unhealthy
  input gets <code>degraded: [sensorKey]</code>.
- **Fail-safe hold** (<code>applyFaultHold()</code>): a degraded policy may turn
  ON from healthy inputs but never turns OFF; the actuator keeps a
  <code>HOLD - …</code> trigger/reason and the event log shows HELD / RESUMED.
- State and recorded samples carry <code>sensors[key].health = {status, reason, since}</code>.
- Raw values are kept in state for display; the UI must label them as faulty.

---

## 6. Recorder, replay and policy lab

### Recorder

- <code>recordSample(force)</code> every 2 s, capped by
  <code>RECORDING_INTERVAL_MS</code>; forced on actuator transitions.
- In-memory ring <code>RECORDING_LIMIT</code> (default 720).
- Append-only JSONL at <code>DATA_DIR/telemetry.jsonl</code>, mounted as
  <code>backend-data</code>.
- <code>loadRecording()</code> restores the latest ring on startup.
- Broadcasts <code>RECORDING_SAMPLE</code> and <code>RECORDING_CLEARED</code>.

### Replay

- Frontend fetches <code>GET /api/recording?limit=360</code>.
- Selecting a row or pressing Play enters local replay.
- Live state messages are ignored while replay is active.
- Return live sends <code>REQUEST_STATE</code> and re-renders the current state.
- Playback supports 0.5x–4x and step controls.

### Policy lab

- <code>POST /api/policy-simulate</code> with nested readings.
- <code>simulatePolicySnapshot()</code> is pure: it does not mutate state.
- Frontend renders decisions and builds a temporary lab sample for 3D preview.
- Editing a field schedules a 650 ms debounced dry run.
- The lab must remain clearly marked **LAB PREVIEW / UNSAVED**.

---

## 7. HTTP and WebSocket

HTTP:

| Method | Path | Purpose |
| :--- | :--- | :--- |
| GET | /health | Health + MQTT |
| GET | /api/state | Full state |
| GET | /api/scenarios | Catalogue |
| GET | /api/policies | Policy metadata/status |
| GET | /api/recording?limit=N | Recorded samples |
| POST | /api/recording/clear | Clear recording |
| POST | /api/policy-simulate | Read-only dry run |
| POST | /api/simulations | Start scenario |
| POST | /api/simulations/stop | Stop scenario |
| PATCH/POST | /api/policies/:id | Arm/disarm |

WS server types: INIT_STATE, TELEMETRY_UPDATE, ACTUATOR_UPDATE, POLICY_UPDATE,
SIMULATION_UPDATE, EVENT_LOG, RECORDING_SAMPLE, RECORDING_CLEARED,
COMMAND_RESULT, COMMAND_ERROR, SYSTEM_STATUS.

WS client commands: START_SCENARIO, STOP_SIMULATION, SET_POLICY_ENABLED,
REQUEST_STATE. Legacy trigger actions remain.

---

## 8. Frontend conventions

- Flat technical styling; no blur/glass/rounded neon cards.
- Keep the 3D scene; add reactions through materials and cached objects.
- <code>main.js</code> holds the Three.js scene and core rendering.
- <code>replay.js</code>, <code>lab.js</code>, <code>controls.js</code> and
  <code>boot.js</code> are separate to respect write-size limits and logical
  boundaries.
- Reuse <code>byId</code>, <code>setText</code>, <code>formatClock</code>,
  <code>setTag</code>; do not duplicate helper definitions.
- All DOM lookups are defensive; panels must survive missing WebGL.
- Use <code>textContent</code> for event/log data, never raw HTML injection.
- The data panel defaults to open; collapsing is a UI-only state.
- Keep the simulated/recorded/lab preview distinctions visible.

---

## 9. Physical model lab

The model lab is the mathematical explanation of the house. It is deliberately
separate from the live MQTT sensor services.

- <code>frontend/src/model.html</code> — diagram, equations, controls, charts.
- <code>frontend/src/model.js</code> — browser implementation of the same ODEs.
- <code>simulation/house_model.py</code> — dependency-free Python reference.
- <code>docs/MODEL.md</code> — derivation, assumptions, parameter table,
  stability bound, results and limitations.

The model is a **two-node lumped-capacitance network**:

~~~text
C_a dT_a/dt = (UA_env + UA_inf)(T_o − T_a)
            + UA_am(T_m − T_a) + Q_solar,a + Q_int + Q_HVAC
C_m dT_m/dt = UA_am(T_a − T_m) + UA_mo(T_o − T_m) + Q_solar,m
dw/dt = ACH/3600 (w_o − w) + (G_w − G_dehum)/m_air
dC/dt = ACH/3600 (C_o − C) + n G_CO2 / V
~~~

The controller is a deadband thermostat, and the integration is explicit Euler
at 60 s. The model must remain deterministic; do not add random sensor noise to
the model page. The live digital twin is the noisy counterpart.

When changing the model:

1. Update the equations in both <code>model.js</code> and
   <code>house_model.py</code>.
2. Keep the default parameter values aligned.
3. Update <code>docs/MODEL.md</code> and the parameter table.
4. Run <code>python3 -m unittest tests.test_house_model -v</code>.
5. Open <code>/model.html</code> and verify all four charts and CSV export.

Do not claim the model is calibrated to a real building. It is a transparent
screening model.

The teacher-facing Greek deck is <code>docs/presentation.html</code> with a
print-ready <code>docs/presentation.pdf</code>. It embeds
<code>docs/digital-twin.svg</code>; the editable source is
<code>docs/digital-twin.mmd</code>. Keep Greek narrative and English technical
terms, and keep the deck self-contained apart from local docs assets.

---

## 10. Testing & definition of done

~~~bash
docker compose up --build -d
python3 tests/smoke_test.py
~~~

Expected: <code>== Result: 48 passed, 0 failed ==</code>.

Physical model tests:

~~~bash
python3 -m unittest tests.test_house_model -v
~~~

Tests cover:

- five services / recorder / CO2 / energy / occupancy presence;
- dry-run with all five policy decisions;
- heatwave HVAC + arm/disarm;
- evening lighting + peak advisory + arm/disarm;
- fire alarm + ventilation + hysteresis clear;
- sensor faults: spike / dropout / stuck detection, recovery and alarm hold.

Before finishing:

- [ ] <code>docker compose up --build -d</code> succeeds.
- [ ] <code>python3 tests/smoke_test.py</code> passes 48/48.
- [ ] <code>python3 -m unittest tests.test_house_model -v</code> passes.
- [ ] <code>/model.html</code> loads without console errors and all four charts draw.
- [ ] <code>node --check</code> passes for backend and all frontend JS files.
- [ ] <code>python3 -m py_compile sensors/*.py simulation/*.py tests/*.py</code> passes.
- [ ] New frontend JS files are readable by Nginx (mode 0644).
- [ ] No sensor telemetry is written by backend/browser.
- [ ] Lab remains read-only; replay remains local.
- [ ] README/AGENTS contracts updated for any topic or payload change.
- [ ] SIMULATED labels remain visible.

---

## 11. Extension recipes

### Add a sensor

1. Create <code>sensors/&lt;name&gt;.py</code> with <code>ScenarioRuntime</code>,
   <code>connect_with_retry</code> and <code>publish_json</code> from
   <code>sim_common.py</code>.
2. Add a profile table for all relevant scenarios.
3. Add a Compose service using <code>./sensors</code>.
4. Add payload parsing to <code>backend/server.js</code> and state fields.
5. Add a sensor card to <code>index.html</code> and rendering to
   <code>main.js</code>.
6. Include it in recorder snapshots and the policy lab where relevant.
7. Extend the smoke test and contracts.

### Add a policy

1. Add to <code>POLICY_DEFINITIONS</code> with on/clear rules and thresholds.
2. Add an actuator state and <code>ACTUATOR_META</code> entry.
3. Evaluate in <code>evaluatePolicies()</code> using hysteresis.
4. Add a row/switch to the automation rail and a dry-run decision.
5. Extend <code>simulatePolicySnapshot()</code>.
6. Add a 3D material/light reaction and CSS state class.
7. Test in both live and lab modes.

### Real camera

The <code>RealUltralyticsYOLOModel</code> template in
<code>sensors/dummy_camera.py</code> is the insertion point. Add dependencies and
device mapping, replace the detector instantiation, keep the payload schema, and
remove/update the fake-data labelling honestly.

---

## 12. Security and safety

- Anonymous MQTT, plain HTTP/WS and open CORS are local-demo choices only.
- Do not expose ports 1883/9001/8080 to untrusted networks.
- Do not use synthetic fire or occupancy state for real decisions.
- Any real-device integration must add fail-safe design, authentication, TLS,
  privacy review and independent safety validation.