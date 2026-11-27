# AGENTS.md — Developer & AI Agent Operations Manual

Welcome to the **NEXUS Smart Home Digital Twin** codebase. This document defines
the architectural contracts, data flows, testing workflow and extension recipes
for humans and autonomous coding agents.

---

## 1. System contract

The project is a deliberately **fake** cyber-physical digital twin. It has six
Docker Compose services:

| Service | Role |
| :--- | :--- |
| mqtt-broker | Eclipse Mosquitto 2.0; TCP :1883 and WebSockets :9001 |
| sensor-climate | Python fake temperature/humidity sensor |
| sensor-air | Python fake smoke/pressure sensor |
| dummy-ai-camera | Python fake edge-YOLO metadata publisher |
| backend-engine | Policy engine, scenario orchestrator, HTTP API, WebSocket gateway |
| frontend | Nginx static host for the Three.js 3D twin and HUD |

### Non-negotiable data-flow rules

1. **Virtual sensors are the only publishers of sensor telemetry.**
   The backend and browser must never write synthetic readings to
   <code>home/sensors/#</code> in normal operation.
2. **Simulations are commands, not readings.**
   The backend publishes a retained command to
   <code>home/simulation/control</code>. Each sensor interprets that command and
   shapes its own data.
3. **Policies are evaluated in the backend only.**
   The browser renders state; it does not decide actuator state.
4. **Actuators are retained MQTT state.**
   <code>home/actuators/alarm</code> and <code>home/actuators/hvac</code> are
   published by the backend and mirrored to the HUD.
5. **The web app is offline-capable for assets.**
   Three.js and OrbitControls are vendored in <code>frontend/src/vendor</code>.
   Do not replace them with a CDN dependency without a clear reason.

### Process flow

~~~text
UI / REST
   │ START_SCENARIO
   ▼
backend-engine ──retained command──► home/simulation/control
                                            │
                     ┌──────────────────────┼──────────────────────┐
                     ▼                      ▼                      ▼
              sensor-climate          sensor-air            dummy-ai-camera
                     │                      │                      │
                     └──────── telemetry home/sensors/# ──────────┘
                                            │
                                            ▼
                                    backend policies
                                            │
                             ┌──────────────┴──────────────┐
                             ▼                             ▼
                   home/actuators/alarm          home/actuators/hvac
                             │                             │
                             └──────────────┬──────────────┘
                                            ▼
                                  WebSocket state stream
                                            │
                                            ▼
                                    Three.js 3D twin
~~~

---

## 2. Repository layout

~~~text
DT/
├── docker-compose.yml           # Six services, bridge network, MQTT volume
├── Makefile                     # up / down / logs / test
├── config/mosquitto/mosquitto.conf
├── sensors/
│   ├── Dockerfile
│   ├── requirements.txt
│   ├── sim_common.py            # MQTT + ScenarioRuntime + signal helpers
│   ├── climate.py
│   ├── air_quality.py
│   └── dummy_camera.py
├── backend/
│   ├── Dockerfile
│   ├── package.json
│   └── server.js
├── frontend/
│   ├── Dockerfile
│   ├── nginx.conf
│   └── src/
│       ├── index.html
│       ├── style.css
│       ├── main.js
│       └── vendor/{three.min.js,OrbitControls.js}
├── tests/smoke_test.py
├── docs/screenshots/
├── README.md
├── AGENTS.md
└── LICENSE
~~~

---

## 3. MQTT contracts

### 3.1 Sensor topics

All sensor messages carry metadata:

~~~json
{
  "sensor_id": "sensor-climate",
  "scenario": "nominal",
  "scenario_remaining_s": 0,
  "request_id": null,
  "timestamp": "2026-11-27T21:50:37.000Z"
}
~~~

| Topic | Interval | Fields |
| :--- | :--- | :--- |
| home/sensors/climate | 3 s | temperature (°C), moisture (%) |
| home/sensors/air | 3 s | smoke_level (ppm), pressure (hPa) |
| home/sensors/vision/yolo | 2 s | fire_found, confidence, smoke_visible, model, stream_id, inference_ms, detections |

Normal ranges: temperature 23–25 °C, humidity 43–49 %, smoke 4–20 ppm,
pressure 1011–1015 hPa. Values are bounded and move via an exponential approach
with small Gaussian process noise; do not replace this with pure random jumps.

### 3.2 Scenario control

Topic: <code>home/simulation/control</code>, retained, QoS 1, published only by
the backend (or deliberately by a human tester).

Schema:

~~~json
{
  "type": "SIMULATION_CONTROL",
  "action": "START",
  "scenario": "fire",
  "duration_seconds": 45,
  "started_at": "2026-11-27T21:51:13.993Z",
  "expires_at": "2026-11-27T21:51:58.993Z",
  "request_id": "uuid",
  "source": "backend-engine",
  "issued_at": "2026-11-27T21:51:13.993Z"
}
~~~

STOP uses <code>action: "STOP"</code>, <code>scenario: "nominal"</code> and no
expiry. Allowed scenarios: <code>nominal</code>, <code>fire</code>,
<code>smoke</code>, <code>heatwave</code>. Duration is 5–300 seconds.

Sensors subscribe in <code>ScenarioRuntime._on_connect</code> and expire
scenarios locally (<code>current()</code>) as a safety net if the backend dies.
Retained commands mean a late-starting sensor joins the active scenario.

### 3.3 Actuators

| Topic | Required fields |
| :--- | :--- |
| home/actuators/alarm | status: ON/OFF, trigger, policyId, lastUpdated |
| home/actuators/hvac | status: ON/OFF, mode, reason, policyId, lastUpdated |

Both retained and QoS 1.

---

## 4. Policy specifications

Policies live in <code>POLICY_DEFINITIONS</code> and runtime state in
<code>systemState.policies</code> in <code>backend/server.js</code>. They are
evaluated after every sensor message and after every arm/disarm action.

### fire_safety

~~~text
ON:    vision.fire_found == true OR air.smoke_level > 100
CLEAR: no fire AND air.smoke_level <= 85
ACTUATOR: alarm
~~~

Hysteresis band 85–100 ppm prevents chatter. Trigger text is latched to the
first cause. When disarmed, the alarm is forced OFF with trigger
<code>POLICY_DISARMED</code>.

### climate_comfort

~~~text
ON:    temperature > 28.0 °C AND moisture > 60.0 %
CLEAR: temperature < 27.0 °C OR moisture < 57.0 %
ACTUATOR: hvac (mode COOLING_AND_DEHUMIDIFYING when ON)
~~~

When disarmed, HVAC is forced to OFF/IDLE.

Do not evaluate these in the browser. The HUD only renders the state and shows
the thresholds for transparency.

---

## 5. HTTP and WebSocket API

### HTTP

| Method | Path | Purpose |
| :--- | :--- | :--- |
| GET | /health | Health and MQTT state |
| GET | /api/state | Full public state |
| GET | /api/scenarios | Scenario catalogue |
| GET | /api/policies | Policies and live status |
| POST | /api/simulations | Start scenario |
| POST | /api/simulations/stop | Stop scenario |
| PATCH/POST | /api/policies/:id | Set enabled boolean |

Start body: <code>{"scenario":"fire","durationSeconds":30}</code>.
Policy body: <code>{"enabled":false}</code>.

### WebSocket

Server messages: INIT_STATE, TELEMETRY_UPDATE, ACTUATOR_UPDATE, POLICY_UPDATE,
SIMULATION_UPDATE, EVENT_LOG, COMMAND_RESULT, COMMAND_ERROR, SYSTEM_STATUS.

Client commands:

~~~json
{"action":"START_SCENARIO","scenario":"heatwave","durationSeconds":30}
{"action":"STOP_SIMULATION"}
{"action":"SET_POLICY_ENABLED","policyId":"fire_safety","enabled":false}
{"action":"REQUEST_STATE"}
~~~

Legacy manual trigger actions are supported in
<code>handleWebSocketCommand</code>; new code should use the generic commands.

---

## 6. Frontend conventions

- <code>main.js</code> is deliberately framework-free: DOM, WebSocket and
  Three.js only.
- The browser never invents sensor values. It initializes with placeholders and
  replaces them with backend state.
- The 3D initialization is inside try/catch and can fail without killing the
  telemetry panel. Keep top-level code free of references to <code>THREE</code>.
- Three.js animation loop mutates cached materials/lights; do not allocate new
  geometries inside <code>animate()</code>.
- Keep the "SIMULATED DATA" chip and fake disclaimers.
- Local assets only: no Google Fonts or CDNs required for core function.
- UI classes: policy switches, simulation HUD, event log categories and the
  scene-effect overlay are part of the demo contract. Preserve IDs used by
  <code>main.js</code>.

---

## 7. Testing and validation

~~~bash
docker compose up --build -d
python3 tests/smoke_test.py
~~~

The smoke test uses only the HTTP API, but it exercises the real MQTT sensor
pipeline. It covers:

- health and MQTT connection;
- invalid scenario/duration rejection;
- heatwave → threshold → HVAC ON;
- policy disarm → HVAC OFF; re-arm → HVAC ON;
- fire → vision detection → alarm ON;
- stop → sensor recovery → alarm OFF via hysteresis.

Expected final line: <code>== Result: 19 passed, 0 failed ==</code>.
Allow 40–60 seconds. Do not operate the UI at the same time; the test and the
UI intentionally share one orchestrator, so concurrent scenario commands can
make the test flaky by design.

Manual smoke checks:

~~~bash
docker compose ps
curl -s http://localhost:8080/health
curl -s http://localhost:8080/api/state | python3 -m json.tool | head -60
mosquitto_sub -h localhost -t 'home/#' -v
~~~

When iterating on the frontend without rebuilding, you can serve the source:

~~~bash
python3 -m http.server 3000 --directory frontend/src
~~~

It still connects to <code>ws://HOST:8080</code>; use
<code>?ws=ws://HOST:8080</code> for non-default hosts.

---

## 8. Code style

- **Python**: PEP 8, type hints, module docstrings, logging, graceful SIGINT and
  SIGTERM. Use the shared helpers rather than duplicating MQTT retry logic.
- **Node.js**: strict mode, async/await or callbacks with error handling, no
  unhandled promise rejections, validate all external input and JSON.
- **JavaScript UI**: no framework assumptions, defensive DOM access, safe
  <code>textContent</code> for log data, reconnection with backoff.
- **Three.js**: cache materials/geometries, dispose when adding removable
  objects, keep the render loop allocation-free.
- **Docker**: keep images small, use Compose service names for DNS, healthcheck
  <code>/health</code>, and avoid adding host dependencies.

---

## 9. Extension recipes

### A. Tune a scenario

1. Edit the relevant <code>PROFILES</code> table in the sensor module.
2. Adjust the scenario definition (<code>SCENARIOS</code>) and default duration
   in <code>backend/server.js</code> if needed.
3. Rebuild sensor and backend containers.
4. Run the smoke test.

Keep targets inside physically plausible ranges. A scenario should ramp over
seconds, not jump one sample.

### B. Add a new sensor container

Use the existing sensors as templates:

1. Create <code>sensors/power_meter.py</code>.
2. Use <code>create_mqtt_client</code>, <code>ScenarioRuntime</code>,
   <code>connect_with_retry</code> and <code>publish_json</code> from
   <code>sim_common.py</code>.
3. Add a profile table for <code>nominal</code> and relevant scenarios.
4. Add a service to <code>docker-compose.yml</code> using the shared
   <code>./sensors</code> build.
5. Add the topic/payload handling in <code>backend/server.js</code>.
6. Add a telemetry card in <code>frontend/src/index.html</code> and rendering in
   <code>main.js</code>/<code>style.css</code>.
7. Extend <code>tests/smoke_test.py</code> and README contracts.

### C. Replace the fake camera with real YOLO

The <code>RealUltralyticsYOLOModel</code> class in
<code>sensors/dummy_camera.py</code> is the intended insertion point.

1. Add <code>ultralytics</code> and <code>opencv-python-headless</code> to
   <code>sensors/requirements.txt</code>.
2. Add trained weights to <code>sensors/weights/</code>.
3. Add a camera device mapping in Compose if using a local camera.
4. Instantiate the real model in <code>main()</code> instead of
   <code>DummyYOLOModel</code>.
5. Keep the published schema (<code>fire_found</code>, <code>confidence</code>,
   <code>smoke_visible</code>) and the scenario metadata contract.

This changes the project from fake to partially real. Update the README and the
UI "SIMULATED DATA" chip accordingly. Never claim real safety capability without
independent validation.

### D. Add another policy

1. Add a definition to <code>POLICY_DEFINITIONS</code> with thresholds and
   on/clear rules.
2. Add its runtime record in the initialization loop.
3. Evaluate it in <code>evaluatePolicies()</code> and call
   <code>setActuator()</code>.
4. Add an actuator topic/state and retained publish.
5. Add UI card and switch controls.
6. Document it and add test coverage.

### E. Persist state or history

The backend is intentionally in-memory. If adding persistence:

- store policy enabled flags and audit events outside the container;
- do not persist an active scenario without an expiry, or a restart could
  resume a stale fire drill;
- keep the retained scenario STOP-on-startup behavior.

---

## 10. Safety and security rules

- This is a **simulation**. Do not use synthetic alarm state as evidence of a
  real fire or safety condition.
- Anonymous MQTT and plain HTTP/WS are for local development only. Add auth,
  TLS, network isolation and rate limiting before any shared deployment.
- Do not expose ports 1883/9001/8080 to untrusted networks.
- Do not add features that silently turn fake data into safety decisions.
- Any real-hardware or real-camera integration must be clearly labeled in the UI
  and documentation.

---

## 11. Definition of done

Before considering a change complete:

- [ ] <code>docker compose up --build -d</code> succeeds.
- [ ] <code>python3 tests/smoke_test.py</code> reaches 19/19.
- [ ] <code>node --check backend/server.js frontend/src/main.js</code> passes.
- [ ] <code>python3 -m py_compile sensors/*.py tests/smoke_test.py</code> passes.
- [ ] No sensor telemetry is injected directly by the backend or browser.
- [ ] Scenario expiry and policy hysteresis still work.
- [ ] README/AGENTS data contracts are updated if topics or payloads changed.
- [ ] The UI still clearly says the data is simulated.
