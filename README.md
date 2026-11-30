# NEXUS — Simulated Residential Digital Twin

[![Docker](https://img.shields.io/badge/Docker-Compose-2496ED?logo=docker&logoColor=white)](https://www.docker.com/)
[![MQTT](https://img.shields.io/badge/MQTT-Mosquitto_2.0-660066?logo=eclipsemosquitto&logoColor=white)](https://mosquitto.org/)
[![Python](https://img.shields.io/badge/Sensors-Python_3.11-3776AB?logo=python&logoColor=white)](https://www.python.org/)
[![Node.js](https://img.shields.io/badge/Backend-Node.js_20-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Three.js](https://img.shields.io/badge/Web-Three.js_WebGL-000000?logo=three.js&logoColor=white)](https://threejs.org/)

A deliberately **fake digital twin** of a smart home, built as a complete
microservice demo. Five containerised virtual sensors publish plausible,
smoothly changing telemetry over MQTT. A Node.js backend evaluates five
automation policies, orchestrates timed scenarios, records telemetry and offers
a policy sandbox. A browser-based 3D house plus a restrained operations console
make the state and policy reactions visible.

> **Simulation only. Not a safety system.**
> There are no real sensors, people, cameras or actuators behind this project.
> Fire, smoke, occupancy, energy and climate readings are synthetic. Do not use
> it for life safety, real building control or any decision affecting property
> or people.

---

## What is implemented

| Requirement | Implementation |
| :--- | :--- |
| More sensors | Climate, air quality (smoke + CO2 + pressure), edge vision, occupancy/light and whole-home energy — five Docker services |
| More policies | Fire safety, climate comfort, fresh-air ventilation, occupancy lighting and peak-demand advisory |
| 3D house | Three.js scene with fire pulse, smoke and embers, HVAC fan, ventilation turbine, warm lighting, energy meter and camera presets |
| Web panel | Flat technical console: sensor telemetry, policy engine, actuator state, event audit and service/connection health |
| Data panel | Persistent telemetry recorder, historical replay at 0.5–4x, and an editable policy lab that previews the twin and policy decisions |
| Mathematical model | Two-node lumped-capacitance house model with thermal, moisture and CO2 balances, plus an interactive Model Lab and Python reference implementation |
| Scenarios | Fire, Smoke, Heatwave, Evening Peak, Sensor Fault and Nominal, each with a countdown and auto-expiry |
| Data quality | Every frame is checked for impossible values, frozen readings and silence; only healthy sensors feed the policies |
| Documentation | This README, [AGENTS.md](AGENTS.md), and an HTTP-driven end-to-end test |

The web app uses locally vendored Three.js and OrbitControls. There are no CDN
dependencies for the core UI.

### Screenshots

**Nominal — five live sensors and the recorder**

![Nominal dashboard](docs/screenshots/dashboard-idle.png)

**Evening peak — occupancy lighting and peak-demand advisory**

![Evening peak](docs/screenshots/evening-peak.png)

**Fire drill — fire and ventilation policies, red 3D reaction**

![Fire drill](docs/screenshots/fire-drill.png)

**Policy lab — edit readings, dry-run all five policies, preview the result**

![Policy lab](docs/screenshots/policy-lab.png)

**Replay — inspect a historical frame without touching live actuators**

![Replay](docs/screenshots/replay.png)

---

## Architecture

Eight Docker Compose services:

~~~mermaid
flowchart LR
    subgraph Sensors["Virtual sensor services"]
        C["sensor-climate<br/>temperature / humidity"]
        A["sensor-air<br/>smoke / CO2 / pressure"]
        V["dummy-ai-camera<br/>edge vision metadata"]
        O["sensor-occupancy<br/>presence / ambient light"]
        E["sensor-energy<br/>power / voltage / energy"]
    end

    B[("Eclipse Mosquitto<br/>:1883 / :9001")]

    subgraph Backend["backend-engine :8080"]
        P["Policy engine<br/>5 rules"]
        S["Scenario orchestrator"]
        R["Telemetry recorder<br/>JSONL + ring buffer"]
        L["Policy lab<br/>read-only dry run"]
        W["HTTP API + WebSocket"]
    end

    F["frontend :3000<br/>Three.js 3D house<br/>operations console<br/>recorder / replay / lab"]

    C --> B
    A --> B
    V --> B
    O --> B
    E --> B
    B --> P
    P -->|"retained actuator topics"| B
    S -->|"retained scenario command"| B
    B -->|"scenario command"| C
    B -->|"scenario command"| A
    B -->|"scenario command"| V
    B -->|"scenario command"| O
    B -->|"scenario command"| E
    W <-->|"state / events / recording / commands"| F
    R --> W
    L --> W
~~~

### Important design decisions

1. **Sensors own their readings.** The web UI and backend never inject raw
   readings into <code>home/sensors/#</code>. A scenario command asks each sensor
   to change its own physical model; each sensor then publishes its own data.
2. **Hysteresis.** Fire clears at 85 ppm after tripping at 100. HVAC clears at
   27 °C or 57 % after tripping at 28 °C / 60 %. Ventilation has separate trip
   and clear bands. This prevents relay chatter around thresholds.
3. **The lab is read-only.** The policy lab calls a dry-run evaluator and paints
   a temporary local preview. It does not publish actuator commands or alter the
   live twin.
4. **Replay is local.** Historical frames are rendered from the recorder; live
   WebSocket updates are suspended while replaying and the current state is
   requested again when you return live.
5. **Recording is persistent.** Samples are appended to a JSONL file in the
   <code>backend-data</code> Docker volume, so replay history survives backend
   restarts.

---

## Quick start

### Prerequisites

- Docker Engine 24+ with Compose v2.
- Ports **3000**, **8080**, **1883** and **9001** free.
- A WebGL-capable browser.

### Run

~~~bash
cd DT
docker compose up --build -d
~~~

Open:

| URL | Purpose |
| :--- | :--- |
| <http://localhost:3000> | 3D digital twin, telemetry, recorder and policy lab |
| <http://localhost:3000/model.html> | Interactive mathematical model lab |
| <http://localhost:8080/health> | Backend / MQTT health |
| <http://localhost:8080/api/state> | Full live state |
| <http://localhost:8080/api/recording> | Recorded samples |
| ws://localhost:8080 | WebSocket state/control channel |
| localhost:1883 | MQTT broker |

Stop:

~~~bash
docker compose down
~~~

Remove the retained MQTT state and recorded telemetry:

~~~bash
docker compose down -v
~~~

Convenience targets:

~~~bash
make up      # start in the background
make logs    # follow logs
make test    # end-to-end HTTP test
make down    # stop containers
~~~

---

## The operations console

The panel design was replaced with a flat, high-density instrumentation style:
sharp panels, hairline dividers, monospaced numbers and restrained accent colour.
The 3D scene is still the centrepiece. The interface intentionally avoids large
rounded cards, glassy gradients and neon decoration.

### Telemetry rail

Five compact sensor sections:

- **Climate** — temperature, humidity, comfort tag and threshold bars.
- **Air quality** — smoke ppm, CO2 ppm, pressure, ventilation state.
- **Edge vision** — fake camera frame, fire bounding box, smoke haze and
  confidence.
- **Occupancy** — presence, people count, ambient lux and zone.
- **Energy** — demand kW, voltage, accumulated energy and peak tag.

Each section includes a live/stale freshness line. A sensor is marked stale
after 12 seconds without a frame.

### Automation rail

Five compact policy cards, each with:

- on/off state;
- trigger/clear rule;
- live actuator mode or trigger reason;
- arm/disarm switch;
- active highlight.

The event log below records policy changes, scenario starts/stops, actuator
transitions, operator actions and recorder events.

### 3D reactions

- **Fire** — red pulsing walls, roof beacon, chimney embers, smoke puffs and a
  red scene vignette.
- **HVAC cooling** — cyan outline, perimeter glow, spinning condenser fan and
  cyan ambient light.
- **Ventilation** — roof turbine spins and glows teal, with a small exhaust
  light.
- **Occupancy lighting** — glazing and porch light turn warm; interior light
  increases.
- **Peak-demand advisory** — exterior meter LED turns amber.

Camera presets: **Isometric**, **Front**, **Top**, **HVAC**.

### Scenario controls

Choose 30/45/60/90 seconds, then inject:

- **Fire** — vision fire + high smoke/CO2 + heat.
- **Smoke** — critical particulate smoke and elevated CO2, camera sees haze.
- **Heatwave** — high dry-bulb temperature and humidity.
- **Evening Peak** — occupied room, low ambient light and a 4.7 kW EV charging
  peak, exercising lighting and energy advisory together.
- **Sensor fault** — pick a sensor and a fault mode with the two **Fault**
  selectors; that one sensor misbehaves (see below).
- **Nominal** — stop, return all sensors to ambient and let hysteresis clear
  actuators.

Keyboard shortcuts: **1** fire, **2** smoke, **3** heatwave, **4** evening,
**5** sensor fault, **0** / **Esc** stop.

---

## Sensor faults and data quality

Real sensor networks fail: probes freeze, transmitters die and electronics
glitch. The **Sensor Fault** scenario makes one virtual sensor fail so you can
watch the backend's data-quality layer catch it.

| Fault mode | What the sensor does | How the backend detects it | Health status |
| :--- | :--- | :--- | :--- |
| <code>spike</code> | Publishes physically impossible values (e.g. 4800 ppm smoke, 127 °C) | A value is outside its plausible range | <code>IMPLAUSIBLE</code> (on the first frame) |
| <code>stuck</code> | Keeps repeating its last reading | Normally noisy fields repeat exactly for 8 frames | <code>STUCK</code> (~24 s) |
| <code>dropout</code> | Goes silent | No frame for 12 s | <code>STALE</code> (~12 s) |

What happens when a sensor is unhealthy:

1. Its card turns red and shows <code>FAULT / &lt;status&gt;</code> plus the reason.
   The raw (bad) values stay visible on purpose.
2. Its readings are treated as **unknown** by the policy engine, so impossible
   smoke cannot trip the fire alarm and a frozen thermometer cannot run the HVAC.
3. Every policy that reads it is marked <code>DEGRADED</code>.
4. **Fail-safe hold:** a policy may still turn ON from its healthy inputs, but it
   never turns OFF just because its sensor died. A ringing alarm stays on (trigger
   <code>HOLD - …</code>) until the sensor is healthy again and the hazard has
   really cleared.
5. When the fault ends the sensor recovers to <code>OK</code> and an event is logged.

Plausible ranges: temperature −30…60 °C, humidity 0…100 %, smoke 0…1000 ppm,
CO2 300…10000 ppm, pressure 870…1085 hPa, camera confidence 0…1, light
0…100000 lx, people 0…20, demand 0…30 kW, voltage 150…260 V.

The camera is not checked for <code>stuck</code>: its healthy output is
legitimately constant (no fire, confidence 0), so a frozen camera cannot be told
apart from a quiet room. That limitation is deliberate and worth noticing.

---

## Data recorder, replay and policy lab

The bottom data panel is a persistent recorder and analysis workspace.

### Recorder

- Samples every **2 seconds** (configurable) and forces a sample on actuator
  transitions.
- Keeps a 720-sample in-memory ring.
- Appends every sample to <code>/app/data/telemetry.jsonl</code> in the
  <code>backend-data</code> volume.
- Restores the latest 720 samples on backend startup.
- Table shows time, temperature, smoke, CO2, demand, occupancy and active
  actuator summary. Click any row to inspect it.
- **Clear** calls the API to erase both the ring and the persisted file.

### Replay

1. Click a recorded row (or press **Play**).
2. The twin enters replay mode: the 3D model, sensor rail and policy cards show
   the historical frame.
3. Use **← / →**, **Play/Pause**, speed **0.5x / 1x / 2x / 4x**, and the progress
   bar.
4. **Return live** requests a fresh state snapshot; live telemetry resumes.

The UI shows **RECORDED / HH:MM:SS** in each sensor freshness slot while in
replay so old readings are not mistaken for live ones. Live WebSocket state is
suspended during replay.

### Policy lab

The lab accepts editable readings:

- temperature, humidity, smoke, CO2, ambient lux, demand;
- occupied and fire checkboxes.

**Evaluate & preview** sends the readings to
<code>POST /api/policy-simulate</code>. The backend runs the real policy
definitions and returns five decisions with reasons and target actuator states.
The result is:

- listed in the lab with **TRIGGER** / **IDLE** / **DISABLED**;
- rendered in the 3D twin as a temporary **LAB PREVIEW**;
- never written to MQTT, the live policy state or live actuators.

Editing a lab input triggers a debounced dry run and preview automatically.
**Return live** restores the real state.

The dry-run evaluator treats each policy as starting from its idle actuator
state, which is why it reports trip conditions rather than hysteresis state.

---

## Presentation (Greek)

A short Greek presentation with English technical terminology is included:

- [docs/presentation.html](docs/presentation.html) — interactive 11-slide HTML deck.
- [docs/presentation.pdf](docs/presentation.pdf) — print-ready PDF.
- [docs/digital-twin.mmd](docs/digital-twin.mmd) — Mermaid source for the data-flow diagram.
- [docs/digital-twin.svg](docs/digital-twin.svg) — rendered diagram used in the deck.

Open the HTML directly or serve the docs folder:

~~~bash
python3 -m http.server 4000 --directory docs
# then open http://localhost:4000/presentation.html
~~~

## Mathematical model and Model Lab

The teacher-facing physical explanation is in
[docs/MODEL.md](docs/MODEL.md). It derives a two-node lumped-capacitance model
for the same house:

- indoor air and building mass temperatures;
- envelope conduction, infiltration and solar gains;
- occupancy and lighting gains;
- moisture transport and dehumidification;
- CO2 as a well-mixed tracer;
- deadband HVAC control, COP and electrical energy;
- explicit Euler integration at 60 s;
- a comfort metric and full parameter table.

Open **Model Lab** from the dashboard header or at
<http://localhost:3000/model.html>. The page includes the network diagram,
equations, editable parameters, a 24-hour simulation, four charts and CSV
export. <code>Seed from live twin</code> copies the current indoor temperature, humidity,
CO2 and occupancy into the initial state; the forecast itself remains a
physical model rather than a replay of recorded data.

![Model lab](docs/screenshots/model-lab.png)

The reference implementation is [simulation/house_model.py](simulation/house_model.py):

~~~bash
python3 simulation/house_model.py --preset hot --hours 24 --json
python3 simulation/house_model.py --preset evening --hours 12 --out /tmp/evening.csv
python3 -m unittest tests.test_house_model -v
~~~

## Scenarios

| Scenario | Climate | Air | Vision | Occupancy / energy | Expected reactions |
| :--- | :--- | :--- | :--- | :--- | :--- |
| <code>nominal</code> | 23.8 °C / 46 % | 9 ppm / 520 ppm / 1013 hPa | clear | 1 person / 240 lx / 0.8 kW | everything idles |
| <code>fire</code> | 30.1 °C / 38.5 % | 168 ppm / 1380 ppm / 1010 hPa | fire, confidence 0.92–0.98 | occupied / 155 lx / 0.55 kW | alarm + ventilation |
| <code>smoke</code> | 24.4 °C / 44.5 % | 138 ppm / 1160 ppm / 1012 hPa | smoke haze, no fire | occupied / 145 lx / 0.62 kW | alarm + ventilation |
| <code>heatwave</code> | 31.4 °C / 69.5 % | 11 ppm / 690 ppm / 1009 hPa | clear | occupied / 190 lx / 3.15 kW | HVAC |
| <code>evening</code> | 24 °C / 46 % | 10 ppm / 660 ppm / 1013 hPa | clear | 2 people / 42 lx / 4.72 kW | lighting + peak advisory |
| <code>sensor_fault</code> | nominal | nominal | nominal | nominal | the chosen sensor fails; its health goes bad and dependent policies are DEGRADED |

Sensors approach their targets with a first-order lag and noise. They do not
jump instantly. A sensor that starts during an active scenario reads the retained
command and joins it.

---

## Policies

| Policy | Trip rule | Clear rule | Actuator |
| :--- | :--- | :--- | :--- |
| **Fire safety** | <code>vision.fire_found</code> or smoke &gt; 100 ppm | no fire and smoke ≤ 85 ppm | <code>alarm</code> |
| **Climate comfort** | temperature &gt; 28 °C and humidity &gt; 60 % | temperature &lt; 27 °C or humidity &lt; 57 % | <code>hvac</code> |
| **Fresh-air ventilation** | smoke &gt; 40 ppm or CO2 &gt; 900 ppm | smoke &lt; 30 ppm and CO2 &lt; 800 ppm | <code>ventilation</code> |
| **Occupancy lighting** | occupied and ambient lux &lt; 80 | unoccupied or lux ≥ 120 | <code>lighting</code> |
| **Peak-demand advisory** | demand &gt; 4.0 kW | demand &lt; 3.2 kW | <code>energy_alert</code> |

Policy states:

| State | Meaning |
| :--- | :--- |
| **ARMED** | Enabled and watching telemetry |
| **ACTIVE** | Enabled and its actuator is ON |
| **DISARMED** | Operator disabled it; actuator forced OFF |

Each policy can be armed/disarmed live. Disarming immediately dispatches the
safe idle actuator state and logs a POLICY_CONTROL event. Re-arming evaluates
the current telemetry.

The fire policy's trigger text is latched to the first cause; if smoke trips it
before the camera's next frame, it will show the smoke trigger. This is
intentional and visible in the audit log.

---

## Service map

| Service | Image / runtime | Ports | Role |
| :--- | :--- | :--- | :--- |
| mqtt-broker | Eclipse Mosquitto 2 | 1883, 9001 | Retained telemetry / commands |
| sensor-climate | Python 3.11 | — | Temperature and humidity |
| sensor-air | Python 3.11 | — | Smoke, CO2, pressure |
| dummy-ai-camera | Python 3.11 | — | Edge vision metadata |
| sensor-occupancy | Python 3.11 | — | Presence and lux |
| sensor-energy | Python 3.11 | — | Power, voltage, energy |
| backend-engine | Node.js 20 | 8080 | Policies, scenarios, recorder, API, WS |
| frontend | Nginx + Three.js | 3000 | 3D twin and operations console |

Volumes:

- <code>mosquitto-data</code> — broker persistence.
- <code>backend-data</code> — telemetry JSONL recorder.

---

## Data contracts

### Sensor metadata

Every sensor payload includes:

~~~json
{
  "sensor_id": "sensor-energy",
  "scenario": "evening",
  "scenario_remaining_s": 18.4,
  "request_id": "uuid",
  "timestamp": "2026-11-27T22:19:37.000Z"
}
~~~

### Sensor topics and fields

| Topic | Interval | Domain fields |
| :--- | :--- | :--- |
| home/sensors/climate | 3 s | temperature °C, moisture % |
| home/sensors/air | 3 s | smoke_level ppm, co2_ppm, pressure hPa |
| home/sensors/vision/yolo | 2 s | fire_found, confidence, smoke_visible, model, stream_id, inference_ms, detections |
| home/sensors/occupancy | 3 s | occupied, people, lux, motion, zone |
| home/sensors/energy | 3 s | power_kw, voltage, current_a, energy_today_kwh |

Examples:

~~~json
{"temperature":23.7,"moisture":46.0,"sensor_id":"sensor-climate","scenario":"nominal","timestamp":"..."}
{"smoke_level":10,"co2_ppm":527,"pressure":1013.4,"sensor_id":"sensor-air","scenario":"nominal","timestamp":"..."}
{"occupied":true,"people":1,"lux":238.0,"motion":true,"zone":"living-room","sensor_id":"sensor-occupancy","scenario":"nominal","timestamp":"..."}
{"power_kw":0.82,"voltage":231.3,"current_a":3.5,"energy_today_kwh":15.07,"sensor_id":"sensor-energy","scenario":"nominal","timestamp":"..."}
~~~

### Simulation control

Topic <code>home/simulation/control</code>, retained QoS 1:

~~~json
{
  "type": "SIMULATION_CONTROL",
  "action": "START",
  "scenario": "evening",
  "duration_seconds": 30,
  "started_at": "2026-11-27T22:19:37.000Z",
  "expires_at": "2026-11-27T22:20:07.000Z",
  "request_id": "uuid",
  "source": "backend-engine",
  "issued_at": "2026-11-27T22:19:37.000Z"
}
~~~

STOP uses <code>action: "STOP"</code> and <code>scenario: "nominal"</code>.
Durations are 5–300 seconds. For <code>sensor_fault</code> the command also
carries <code>"fault": {"sensor": "air", "mode": "spike"}</code>; sensor is one of
climate, air, vision, occupancy, energy and mode one of spike, stuck, dropout.
Other scenarios send <code>"fault": null</code>. A late-starting sensor receives the retained
command and joins the active scenario.

### Actuators

| Topic | Meaning |
| :--- | :--- |
| home/actuators/alarm | emergency alarm status and trigger |
| home/actuators/hvac | cooling/dehumidification status and mode |
| home/actuators/ventilation | fresh-air vent status and mode |
| home/actuators/lighting | occupancy lighting status and mode |
| home/actuators/energy_alert | peak-demand advisory status and mode |

All retained and QoS 1.

---

## HTTP API

Base URL: <http://localhost:8080>

| Method | Path | Purpose |
| :--- | :--- | :--- |
| GET | /health | Health, MQTT state, active scenario |
| GET | /api/state | Full live state, policies, actuators, history |
| GET | /api/scenarios | Scenario catalogue |
| GET | /api/policies | Policy definitions and runtime status |
| GET | /api/recording?limit=300 | Newest-first recorded samples |
| POST | /api/recording/clear | Clear in-memory and persisted recording |
| POST | /api/policy-simulate | Read-only policy dry run |
| POST | /api/simulations | Start a scenario |
| POST | /api/simulations/stop | Stop a scenario |
| PATCH / POST | /api/policies/:id | Arm/disarm a policy |

Examples:

~~~bash
# Live state
curl -s http://localhost:8080/api/state | python3 -m json.tool

# Recorded history
curl -s 'http://localhost:8080/api/recording?limit=20' | python3 -m json.tool

# Start an evening peak scenario for 30 s
curl -s -X POST http://localhost:8080/api/simulations \
  -H 'Content-Type: application/json' \
  -d '{"scenario":"evening","durationSeconds":30}'

# Stop
curl -s -X POST http://localhost:8080/api/simulations/stop \
  -H 'Content-Type: application/json' -d '{}'

# Dry-run the five policies against edited readings
curl -s -X POST http://localhost:8080/api/policy-simulate \
  -H 'Content-Type: application/json' \
  -d '{"readings":{"climate":{"temperature":31,"moisture":66},"air":{"smoke_level":120,"co2_ppm":1100},"vision":{"fire_found":true},"occupancy":{"occupied":true,"lux":45},"energy":{"power_kw":4.8}}}'

# Disarm / re-arm lighting
curl -s -X PATCH http://localhost:8080/api/policies/occupancy_lighting \
  -H 'Content-Type: application/json' -d '{"enabled":false}'
curl -s -X PATCH http://localhost:8080/api/policies/occupancy_lighting \
  -H 'Content-Type: application/json' -d '{"enabled":true}'
~~~

Invalid scenario or duration returns 400. If MQTT is down, scenario start returns
503. Policy lab is always read-only.

---

## WebSocket protocol

Connect to <code>ws://localhost:8080</code>. The page uses the current hostname;
override with <code>?ws=ws://host:port</code> and the recorder API with
<code>?api=http://host:port</code>.

Server messages:

- INIT_STATE — state snapshot and scenario catalogue.
- TELEMETRY_UPDATE — sensor frame + full state.
- ACTUATOR_UPDATE — actuator transition.
- POLICY_UPDATE — policy arm/disarm + state.
- SIMULATION_UPDATE — scenario start/tick/stop.
- EVENT_LOG — audit row.
- RECORDING_SAMPLE — new recorded sample and count.
- RECORDING_CLEARED — recorder was cleared.
- COMMAND_RESULT / COMMAND_ERROR — command acknowledgement.
- SYSTEM_STATUS — broker status.

Client commands:

~~~json
{"action":"START_SCENARIO","scenario":"fire","durationSeconds":30}
{"action":"STOP_SIMULATION"}
{"action":"SET_POLICY_ENABLED","policyId":"occupancy_lighting","enabled":false}
{"action":"REQUEST_STATE"}
~~~

Legacy manual trigger actions are still accepted for compatibility.

---

## MQTT hands-on

~~~bash
mosquitto_sub -h localhost -t 'home/#' -v
mosquitto_sub -h localhost -t 'home/sensors/#' -v
~~~

Start a scenario directly through MQTT (sensors react, but the backend HUD and
recorder do not know about it, so prefer the API):

~~~bash
mosquitto_pub -h localhost -t 'home/simulation/control' -m '{
  "type":"SIMULATION_CONTROL",
  "action":"START",
  "scenario":"evening",
  "duration_seconds":20,
  "request_id":"manual-evening"
}'
~~~

Stop:

~~~bash
mosquitto_pub -h localhost -t 'home/simulation/control' -m '{
  "type":"SIMULATION_CONTROL",
  "action":"STOP",
  "scenario":"nominal"
}'
~~~

---

## Repository layout

~~~text
DT/
├── docker-compose.yml
├── Makefile
├── config/mosquitto/mosquitto.conf
├── sensors/
│   ├── Dockerfile
│   ├── requirements.txt
│   ├── sim_common.py
│   ├── climate.py
│   ├── air_quality.py
│   ├── dummy_camera.py
│   ├── occupancy.py
│   └── energy.py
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
│       ├── main.js          # 3D scene, WebSocket, core render
│       ├── replay.js        # recorder table and replay
│       ├── lab.js           # policy lab and event log
│       ├── health.js        # sensor health / degraded policy badges
│       ├── controls.js      # buttons, switches, commands
│       ├── boot.js          # boot sequence
│       ├── model.html       # interactive physical-model lab
│       ├── model.css
│       ├── model.js
│       └── vendor/
├── simulation/
│   └── house_model.py       # Python reference ODE model
├── tests/
│   ├── smoke_test.py        # 48-check end-to-end test
│   └── test_house_model.py  # model unit tests
├── docs/
│   ├── MODEL.md             # mathematical derivation and validation
│   ├── presentation.html    # Greek slide deck
│   ├── presentation.pdf     # print-ready deck
│   ├── digital-twin.mmd      # Mermaid source
│   ├── digital-twin.svg      # rendered Mermaid diagram
│   └── screenshots/
├── README.md
├── AGENTS.md
└── LICENSE
~~~

The dashboard JavaScript is split into small classic scripts to keep each file
readable and cache-friendly. All share the same global state and load in order:
main → replay → lab → health → controls → boot. The model lab is a standalone
page with its own <code>model.css</code> and <code>model.js</code>.

---

## Running without Docker

### 1. Broker

The checked-in config writes to <code>/mosquitto/data</code> for the container.
For local development use:

~~~bash
cat > /tmp/dt-mosquitto.conf <<'EOF'
listener 1883 0.0.0.0
allow_anonymous true
EOF
mosquitto -c /tmp/dt-mosquitto.conf
~~~

### 2. Backend

~~~bash
cd backend
npm install
MQTT_BROKER=localhost WS_PORT=8080 DATA_DIR=./data node server.js
~~~

### 3. Sensors

~~~bash
cd sensors
python3 -m pip install -r requirements.txt
MQTT_BROKER=localhost python3 climate.py
MQTT_BROKER=localhost python3 air_quality.py
MQTT_BROKER=localhost python3 dummy_camera.py
MQTT_BROKER=localhost python3 occupancy.py
MQTT_BROKER=localhost python3 energy.py
~~~

### 4. Frontend

~~~bash
python3 -m http.server 3000 --directory frontend/src
~~~

Open <http://localhost:3000>. If needed:
<http://localhost:3000/?ws=ws://HOST:8080&api=http://HOST:8080>.

### 5. Tests

~~~bash
python3 tests/smoke_test.py --base-url http://localhost:8080
~~~

---

## Configuration

### Ports

| Host port | Service | Purpose |
| :--- | :--- | :--- |
| 3000 | frontend | Operations console |
| 8080 | backend-engine | API + WebSocket |
| 1883 | mqtt-broker | MQTT |
| 9001 | mqtt-broker | MQTT WebSockets |

### Environment

| Service | Variable | Default | Meaning |
| :--- | :--- | :--- | :--- |
| all sensors | MQTT_BROKER | mqtt-broker | Broker host |
| all sensors | MQTT_PORT | 1883 | Broker port |
| all sensors | SIMULATION_TOPIC | home/simulation/control | Scenario topic |
| climate/air/occupancy/energy | PUBLISH_INTERVAL | 3.0 | Seconds between frames |
| dummy-ai-camera | PUBLISH_INTERVAL | 2.0 | Seconds between frames |
| backend-engine | WS_PORT | 8080 | API/WS port |
| backend-engine | DATA_DIR | ./data | Recorder directory; /app/data in Compose |
| backend-engine | RECORDING_INTERVAL_MS | 2000 | Sampling interval |
| backend-engine | RECORDING_LIMIT | 720 | In-memory sample limit |
| backend-engine | MAX_SIMULATION_SECONDS | 300 | Maximum scenario duration |
| backend-engine | SENSOR_STALE_MS | 12000 | Stale threshold |
| backend-engine | STUCK_FRAMES | 8 | Identical frames before a sensor is STUCK |

Recorder disk usage grows with runtime. The in-memory ring is bounded; the JSONL
file is append-only. Clear it from the data panel or delete the
<code>backend-data</code> volume to reclaim space.

---

## Testing

With the stack running:

~~~bash
make test
# or
python3 tests/smoke_test.py
~~~

The test exercises the real MQTT pipeline through the HTTP API. It checks:

- health, MQTT connection and five-policy registration;
- presence of occupancy, energy and CO2 telemetry;
- recorder availability and limit handling;
- dry-run returns all five decisions and all five trigger on a stress case;
- heatwave → HVAC and policy arm/disarm;
- evening → lighting + peak advisory and lighting arm/disarm;
- fire → vision, alarm, ventilation and eventual hysteresis clear;
- sensor faults → spike / dropout / stuck detection and recovery, no false alarm
  from impossible smoke, and the fail-safe alarm hold.

Expected output ends with:

~~~text
== Result: 48 passed, 0 failed ==
~~~

The test takes about a minute. Do not operate the UI concurrently; the test and
the UI share one live orchestrator, so extra commands can legitimately change
state mid-test.

### Physical model tests

The reference house model has its own unit tests; they do not require Docker:

~~~bash
python3 -m unittest tests.test_house_model -v
# or
make test-model
~~~

These validate psychrometric conversions, passive cooling, physical bounds,
comfort calculation and CSV export.

Manual checks:

~~~bash
curl -s http://localhost:8080/health
curl -s http://localhost:8080/api/state | python3 -m json.tool | head -90
curl -s 'http://localhost:8080/api/recording?limit=5' | python3 -m json.tool
~~~

Or inspect MQTT:

~~~bash
mosquitto_sub -h localhost -t 'home/#' -v
~~~

### Reset a stuck demo

~~~bash
curl -s -X POST http://localhost:8080/api/simulations/stop \
  -H 'Content-Type: application/json' -d '{}'
for p in fire_safety climate_comfort air_quality occupancy_lighting peak_demand; do
  curl -s -X PATCH http://localhost:8080/api/policies/$p \
    -H 'Content-Type: application/json' -d '{"enabled":true}' >/dev/null
done
~~~

Or restart the backend; sensors receive the retained STOP.

---

## Troubleshooting

| Symptom | Fix |
| :--- | :--- |
| UI stuck on CONNECTING | Backend down or 8080 blocked. Check <code>docker compose ps</code> and backend logs. |
| Telemetry WAITING | Sensor container not healthy; inspect its logs. |
| 3D blank but panels live | WebGL unavailable; fallback message appears. Check browser GPU. |
| Data panel empty | Backend recorder not reachable at 8080; check API base, or wait 2 s for the first sample. |
| Replay immediately exits | Another browser command/state update? Replay ignores live state while active; press Return live to resync. |
| Lab results disagree with live actuators | Lab is a dry run from idle state and does not include hysteresis. |
| Clear recording does nothing | Check backend API logs; confirm API base and volume write access. |
| Port conflict | Change host port mappings in <code>docker-compose.yml</code>. |

Logs:

~~~bash
docker compose logs -f backend-engine
docker compose logs -f sensor-climate sensor-air dummy-ai-camera sensor-occupancy sensor-energy
docker compose logs -f frontend
~~~

---

## Limitations and extensions

- **Fake by design.** No real hardware, ML inference or camera streams are used.
- **Single zone.** One house / one climate and occupancy zone.
- **Recorder file is append-only.** The in-memory ring is bounded, but on-disk
  cleanup is manual.
- **In-memory live state.** Policies, scenario timers and event audit reset with
  the backend; recorded telemetry does not.
- **No auth or TLS.** Anonymous MQTT and plain HTTP/WS are for local labs only.
- **Dry-run simplification.** Policy lab assumes idle actuator start states and
  does not model hysteresis or runtime delays.

Natural next steps:

- Add room-level sensors and per-room lighting/HVAC.
- Persist audit and policy settings to SQLite/Postgres.
- Add a real recorder query API with time-range filters and export.
- Replace the simulated camera with Ultralytics YOLO.
- Add authentication, TLS and rate limiting.
- Feed the policy evaluator from a real BMS or EnergyPlus co-simulation.

---

## Safety and ethics

This project generates synthetic hazards and automation decisions. It must not
be used to claim real fire detection, occupancy monitoring or energy control.
If you connect real devices or cameras, you are responsible for safety
engineering, fail-safe behaviour, privacy and regulatory compliance.

---

## License

MIT — see [LICENSE](LICENSE). Contributions that preserve the explicitly
simulated nature of the project are welcome.
