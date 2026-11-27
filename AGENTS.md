# AGENTS.md — Developer & AI Agent Operations Manual

Welcome to the **Smart Home Digital Twin** codebase. This document defines the engineering standards, architectural contracts, operational workflows, and extension recipes for AI coding assistants and autonomous agents interacting with this repository.

---

## 1. System Architecture Overview

The system implements a decoupled, event-driven cyber-physical digital twin architecture. Every sensor, edge vision detector, rule policy engine, and frontend visualization runs as an isolated microservice orchestrated via Docker Compose:

```
[Virtual Sensors & Vision Microservices]
  ├── sensor-climate    ──(MQTT: home/sensors/climate)──┐
  ├── sensor-air        ──(MQTT: home/sensors/air)──────┼──► [Eclipse Mosquitto]
  └── dummy-ai-camera   ──(MQTT: home/sensors/vision)───┘         │ (Port 1883)
                                                                  ▼
[Backend & Policy Engine (Node.js)] ◄─────────────────────────────┘
  ├── Evaluates Policy 1 (Fire Emergency) ──(MQTT: home/actuators/alarm)──┐
  ├── Evaluates Policy 2 (HVAC / Moisture) ──(MQTT: home/actuators/hvac)──┤
  └── WebSocket Gateway (Port 8080) ──────────────────────────────────────┘
                                                                  │
                                                                  ▼
[Frontend 3D Visualizer (Three.js + Nginx)] ◄─────────────────────┘
  └── Port 3000: WebGL 3D House + Real-time HUD Dashboard
```

---

## 2. Directory Layout & File Manifest

```
DT/
├── docker-compose.yml           # Orchestration for all 6 microservices
├── config/
│   └── mosquitto/
│       └── mosquitto.conf       # Mosquitto 2.0 configuration (ports 1883 & 9001)
├── sensors/
│   ├── Dockerfile               # Base Python 3.11-slim container for sensors
│   ├── requirements.txt         # Python dependencies (paho-mqtt)
│   ├── climate.py               # Microservice: Temperature & Moisture generator
│   ├── air_quality.py           # Microservice: Smoke level & Pressure generator
│   └── dummy_camera.py          # Microservice: YOLO fire detection placeholder
├── backend/
│   ├── Dockerfile               # Node.js 20-alpine container
│   ├── package.json             # Backend dependencies (mqtt, ws)
│   └── server.js                # Core policy engine & WebSocket streaming gateway
├── frontend/
│   ├── Dockerfile               # Nginx Alpine container serving static assets
│   ├── nginx.conf               # Nginx server configuration with gzip & no-cache
│   └── src/
│       ├── index.html           # HTML5 UI HUD, control panel & WebGL canvas
│       ├── style.css            # Cyber-physical glassmorphism design system
│       └── main.js              # Three.js 3D house scene, animations & WS client
├── README.md                    # User-facing manual & system documentation
└── AGENTS.md                    # This file (Agent architecture & operating guide)
```

---

## 3. Data Contracts & MQTT Topics

### Sensor Telemetry Topics (`home/sensors/#`)

| Topic | Publisher | Interval | Schema / Example Payload | Description |
| :--- | :--- | :--- | :--- | :--- |
| `home/sensors/climate` | `sensor-climate` | ~3.0s | `{"temperature": 24.5, "moisture": 45.2}` | Indoor temperature (°C) and relative humidity (%) |
| `home/sensors/air` | `sensor-air` | ~3.0s | `{"smoke_level": 12, "pressure": 1013.0}` | Particulate/smoke (ppm) and atmospheric pressure (hPa) |
| `home/sensors/vision/yolo` | `dummy-ai-camera` | ~2.0s | `{"fire_found": false, "confidence": 0.0}` | Edge YOLO object detection metadata (fire classification) |

### Actuator Dispatch Topics (`home/actuators/#`)

| Topic | Publisher | Trigger Condition | Schema / Example Payload | Description |
| :--- | :--- | :--- | :--- | :--- |
| `home/actuators/alarm` | `backend-engine` | Policy 1 | `{"status": "ON", "trigger": "YOLO_FIRE", "timestamp": "..."}` | Safety alarm siren & emergency protocols |
| `home/actuators/hvac` | `backend-engine` | Policy 2 | `{"status": "ON", "mode": "COOLING_AND_DEHUMIDIFYING"}` | Climate HVAC unit cooling and dehumidification |

---

## 4. Automation Policy Specifications

### Policy 1: Fire Emergency Policy
- **Rule Formulation**:
  ```
  IF (vision.fire_found == true) OR (air.smoke_level > 100)
    THEN Actuator `alarm` -> "ON"
  ELSE
    THEN Actuator `alarm` -> "OFF"
  ```
- **Digital Twin Visual Effect**:
  - The 3D House walls pulse bright glowing RED (`emissive = #ff1744`, intensity oscillates via sine wave).
  - Roof strobe beacon activates and flashes.
  - Rising flame/smoke particle animation emits from the chimney.
  - UI Header displays emergency banner; Alarm card displays red flashing status.

### Policy 2: Climate & HVAC Management Policy
- **Rule Formulation**:
  ```
  IF (climate.temperature > 28.0) AND (climate.moisture > 60.0)
    THEN Actuator `hvac` -> "ON" (Mode: "COOLING_AND_DEHUMIDIFYING")
  ELSE
    THEN Actuator `hvac` -> "OFF" (Mode: "IDLE")
  ```
- **Digital Twin Visual Effect**:
  - House outline wireframe edges transition to glowing electric cyan / light blue (`#00e5ff`).
  - Exterior HVAC compressor fan blades spin at high velocity.
  - Cyan ambient cooling light glows from the HVAC unit.
  - UI HVAC card displays cyan cooling badge.

---

## 5. Agent Recipes & Common Workflows

### Recipe A: Replacing the Dummy Camera with a Real YOLO Model
The `sensors/dummy_camera.py` script is architected around the `VisionDetectorBase` abstraction. To integrate real computer vision:

1. Update `sensors/requirements.txt`:
   ```txt
   paho-mqtt>=1.6.1,<3.0.0
   ultralytics>=8.0.0
   opencv-python-headless>=4.8.0
   ```
2. Place model weights file (e.g. `weights/fire_yolov8n.pt`) inside `sensors/weights/`.
3. In `sensors/dummy_camera.py`, activate the `RealUltralyticsYOLOModel` class:
   ```python
   from ultralytics import YOLO
   import cv2

   class RealUltralyticsYOLOModel(VisionDetectorBase):
       def __init__(self, model_path="weights/fire_yolov8n.pt", source=0):
           self.model = YOLO(model_path)
           self.cap = cv2.VideoCapture(source)

       def run_inference(self) -> dict:
           ret, frame = self.cap.read()
           if not ret:
               return {"fire_found": False, "confidence": 0.0}
           results = self.model(frame, verbose=False)
           fire_detected = False
           max_conf = 0.0
           for r in results:
               for box in r.boxes:
                   cls_name = self.model.names[int(box.cls[0])].lower()
                   conf = float(box.conf[0])
                   if "fire" in cls_name and conf > 0.60:
                       fire_detected = True
                       max_conf = max(max_conf, conf)
           return {"fire_found": fire_detected, "confidence": round(max_conf, 2)}
   ```
4. Update `main()` to instantiate `RealUltralyticsYOLOModel`.

### Recipe B: Adding a New Virtual Sensor Microservice (e.g., Smart Meter / Power)
1. Create `sensors/power_meter.py`:
   - Follow the structure of `sensors/climate.py`.
   - Publish `{ "power_kw": 2.4, "voltage": 230.1 }` to `home/sensors/power`.
2. Add service to `docker-compose.yml`:
   ```yaml
   sensor-power:
     build:
       context: ./sensors
       dockerfile: Dockerfile
     container_name: sensor-power
     command: ["python", "power_meter.py"]
     environment:
       - MQTT_BROKER=mqtt-broker
       - MQTT_PORT=1883
     depends_on:
       - mqtt-broker
     networks:
       - digital-twin-net
   ```
3. Update `backend/server.js`:
   - Add `power` to `systemState.sensors`.
   - Add policy rule (e.g. if power > 5.0 kW, trigger load shedding actuator).
4. Update `frontend/src/main.js` and `frontend/src/index.html`:
   - Add telemetry card and 3D visual cue (e.g., exterior electrical panel).

### Recipe C: Running and Debugging Locally Without Docker
When developing or testing individual components without spinning up containers:

1. **Start Mosquitto**:
   ```bash
   mosquitto -c config/mosquitto/mosquitto.conf
   ```
2. **Start Backend**:
   ```bash
   cd backend && npm install && MQTT_BROKER=localhost node server.js
   ```
3. **Start Virtual Sensors**:
   ```bash
   cd sensors && pip install -r requirements.txt
   MQTT_BROKER=localhost python climate.py
   MQTT_BROKER=localhost python air_quality.py
   MQTT_BROKER=localhost python dummy_camera.py
   ```
4. **Inspect Live MQTT Telemetry**:
   ```bash
   mosquitto_sub -h localhost -p 1883 -t 'home/#' -v
   ```
5. **Publish Manual Test Messages**:
   ```bash
   # Trigger fire alarm via YOLO topic:
   mosquitto_pub -h localhost -t 'home/sensors/vision/yolo' -m '{"fire_found": true, "confidence": 0.96}'
   
   # Trigger HVAC via climate topic:
   mosquitto_pub -h localhost -t 'home/sensors/climate' -m '{"temperature": 30.5, "moisture": 65.0}'
   ```

---

## 6. Code Style & Quality Standards

- **Python**: Follow PEP 8 with explicit type hints and docstrings. Log using standard library `logging` with timestamps. Handle SIGINT and SIGTERM gracefully for zero-downtime container termination.
- **Node.js**: Clean asynchronous patterns. Avoid unhandled promise rejections. Protect JSON parsers with `try/catch` to prevent malformed MQTT payloads from crashing the daemon.
- **Three.js & WebGL**: Cache materials and geometries. Clean up objects on disposal. Never instantiate heavy geometries inside the animation loop.
