# 🏠 Smart Home Digital Twin // Cyber-Physical Ops

[![MQTT](https://img.shields.io/badge/MQTT-Mosquitto_2.0-red.svg?logo=eclipse-mosquitto)](https://mosquitto.org/)
[![Docker](https://img.shields.io/badge/Containerized-Docker_Compose-blue.svg?logo=docker)](https://www.docker.com/)
[![Python](https://img.shields.io/badge/Sensors-Python_3.11-yellow.svg?logo=python)](https://python.org/)
[![Node.js](https://img.shields.io/badge/Backend-Node.js_20-green.svg?logo=node.js)](https://nodejs.org/)
[![Three.js](https://img.shields.io/badge/Frontend-Three.js_WebGL-black.svg?logo=three.js)](https://threejs.org/)

A distributed, microservices-driven **Smart Home Digital Twin** platform. Every physical or virtual sensor and edge vision camera runs in an isolated Docker container that streams real-time JSON telemetry over a central **Eclipse Mosquitto MQTT broker**. A **Node.js Rule & Policy Engine** ingests data, evaluates automation rules (Fire Hazard & Climate/HVAC), and streams twin state via **WebSockets** into a **3D WebGL House Visualizer** built with **Three.js**.

---

## 🏗️ System Architecture

```mermaid
flowchart TD
    subgraph Sensors ["Isolated Microservice Containers (Python)"]
        S1["sensor-climate<br/>(Temp & Moisture)"]
        S2["sensor-air<br/>(Smoke & Pressure)"]
        S3["dummy-ai-camera<br/>(Edge Vision / YOLO)"]
    end

    subgraph Broker ["Message Broker"]
        MQTT["Eclipse Mosquitto MQTT<br/>(Port 1883 / 9001)"]
    end

    subgraph Backend ["Rule Engine & Gateway (Node.js)"]
        P1["Policy 1: Fire Emergency"]
        P2["Policy 2: HVAC & Moisture"]
        WS["WebSocket Server<br/>(Port 8080)"]
    end

    subgraph Actuators ["Actuator Channels (MQTT)"]
        A1["home/actuators/alarm"]
        A2["home/actuators/hvac"]
    end

    subgraph Frontend ["3D Digital Twin Visualizer (Nginx + Three.js)"]
        WEB["WebGL 3D House<br/>• Pulsing Red Walls (Fire)<br/>• Glowing Cyan Outlines (HVAC)<br/>• Rotating Fan & Particles<br/>(Port 3000)"]
    end

    S1 -->|"home/sensors/climate"| MQTT
    S2 -->|"home/sensors/air"| MQTT
    S3 -->|"home/sensors/vision/yolo"| MQTT

    MQTT -->|"Subscribe: home/sensors/#"| Backend
    P1 -->|"Trigger: ON/OFF"| A1
    P2 -->|"Trigger: ON/OFF"| A2
    A1 --> MQTT
    A2 --> MQTT

    Backend -->|"Stream State Snapshot"| WS
    WS <-->|"Bi-directional WebSocket"| WEB
```

---

## 📁 Repository Structure

```
DT/
├── docker-compose.yml           # Orchestration for all 6 microservices
├── config/
│   └── mosquitto/
│       └── mosquitto.conf       # Eclipse Mosquitto broker configuration
├── sensors/
│   ├── Dockerfile               # Base Python container for virtual sensors
│   ├── requirements.txt         # Sensor dependencies (paho-mqtt)
│   ├── climate.py               # Climate sensor (temperature & moisture)
│   ├── air_quality.py           # Air sensor (smoke levels & barometric pressure)
│   └── dummy_camera.py          # Edge AI vision placeholder (YOLO fire detector)
├── backend/
│   ├── Dockerfile               # Node.js container
│   ├── package.json             # Backend dependencies (mqtt, ws)
│   └── server.js                # Core policy engine & WebSocket streaming gateway
├── frontend/
│   ├── Dockerfile               # Nginx Alpine web server container
│   ├── nginx.conf               # Nginx configuration (gzip, no-cache headers)
│   └── src/
│       ├── index.html           # UI layout, telemetry cards, HUD overlays
│       ├── style.css            # Dark glassmorphic design system
│       └── main.js              # Three.js 3D scene, twin reactions, and WS client
├── README.md                    # Project documentation (this file)
└── AGENTS.md                    # AI agent & developer guidelines
```

---

## ⚡ Microservices Breakdown

### 1. `mqtt-broker` (Eclipse Mosquitto 2.0)
- Exposes standard MQTT on port `1883` and WebSockets on port `9001`.
- Configured with `allow_anonymous true` for seamless local service mesh routing.
- Mounts [mosquitto.conf](file:///home/marios/DT/config/mosquitto/mosquitto.conf).

### 2. `sensor-climate` ([climate.py](file:///home/marios/DT/sensors/climate.py))
- Simulates indoor ambient conditions.
- Publishes JSON to `home/sensors/climate`:
  ```json
  { "temperature": 24.5, "moisture": 45.2 }
  ```
- Generates natural environmental drift and periodic heatwave events to test Policy 2.

### 3. `sensor-air` ([air_quality.py](file:///home/marios/DT/sensors/air_quality.py))
- Simulates indoor air particulate index and barometric pressure.
- Publishes JSON to `home/sensors/air`:
  ```json
  { "smoke_level": 12, "pressure": 1013.0 }
  ```
- Normal clean air range: 6–25 ppm. Periodic smoke spike simulation (>100 ppm) tests Policy 1.

### 4. `dummy-ai-camera` ([dummy_camera.py](file:///home/marios/DT/sensors/dummy_camera.py))
- Simulates an edge computing device running an object detection / fire classification neural network.
- Does **not** flood the broker with high-bandwidth video frames; instead, it transmits edge inference metadata.
- Baseline payload:
  ```json
  { "fire_found": false, "confidence": 0.0 }
  ```
- **Automated Fire Test:** Every 30 seconds, it triggers a fake fire detection event:
  ```json
  { "fire_found": true, "confidence": 0.94 }
  ```
- Modular architecture makes it easy to replace with real YOLO models (see [Swapping with Real YOLO](#-swapping-dummy-camera-with-real-yolo)).

### 5. `backend-engine` ([server.js](file:///home/marios/DT/backend/server.js))
- Subscribes to `home/sensors/#` and `home/actuators/#`.
- Runs the **Real-Time Policy Engine**:
  - **Policy 1 (Fire Emergency):** If `fire_found == true` OR `smoke_level > 100`, publishes `{"status": "ON"}` to `home/actuators/alarm`.
  - **Policy 2 (HVAC / Moisture):** If `temperature > 28` AND `moisture > 60`, publishes `{"status": "ON"}` to `home/actuators/hvac`.
- Hosts a **WebSocket server** on port `8080`, continuously streaming digital twin state updates to connected clients.

### 6. `frontend` ([Three.js + Nginx](file:///home/marios/DT/frontend/src/))
- High-fidelity Cyber-Physical 3D House rendered using Three.js geometric primitives (`BoxGeometry`, `ConeGeometry`, `EdgesGeometry`).
- **Dynamic Twin Visual Reactions**:
  - 🚨 **Fire Emergency:** House walls pulse glowing RED with dynamic red strobe beacon and rising smoke/fire particles.
  - ❄️ **HVAC Active:** House outline edges glow bright electric cyan / light blue (`#00e5ff`), and the exterior HVAC compressor fan blades spin rapidly.
- Telemetry HUD with real-time gauges, detection preview, event audit log, and camera view presets.

---

## 🚀 Quick Start Guide

### Option 1: Running with Docker Compose (Recommended)

To spin up all 6 microservices simultaneously:

```bash
# 1. Clone or navigate to the repository
cd DT

# 2. Build and launch all containers
docker compose up --build
```

Once running:
- Open your browser to **`http://localhost:3000`** to interact with the **3D Digital Twin Visualizer**.
- The backend WebSocket server runs on **`ws://localhost:8080`**.
- The MQTT broker is reachable at **`localhost:1883`**.

To stop the services:
```bash
docker compose down
```

---

### Option 2: Running Locally (Development Mode)

If you prefer to run services natively without Docker:

```bash
# 1. Start Mosquitto Broker
mosquitto -c config/mosquitto/mosquitto.conf

# 2. In a second terminal: Start Node.js Backend
cd backend
npm install
MQTT_BROKER=localhost node server.js

# 3. In a third terminal: Start the Virtual Sensors
cd sensors
pip install -r requirements.txt
MQTT_BROKER=localhost python climate.py &
MQTT_BROKER=localhost python air_quality.py &
MQTT_BROKER=localhost python dummy_camera.py &

# 4. In a fourth terminal: Serve Frontend
cd frontend/src
python3 -m http.server 3000
```
Open **`http://localhost:3000`** in your browser.

---

## 🧪 Testing Scenarios & Verification

### 1. Automated Test Cycle
- Every **30 seconds**, the `dummy-ai-camera` will trigger a fake fire event (`fire_found: true, confidence: 0.94`).
- Watch the 3D house walls pulse red and the emergency siren flash.
- After 8 seconds, the scene automatically resets to normal.

### 2. Manual Web UI Test Toolbar
At the bottom of the 3D web interface, click any of the scenario buttons:
- **`🔥 Force YOLO Fire`**: Toggles camera fire detection immediately.
- **`💨 Spike Smoke (>100)`**: Forces smoke sensor to 145 ppm, triggering Policy 1.
- **`🌡️ Trigger Heatwave`**: Forces temperature to 31.5°C and moisture to 68%, triggering Policy 2 (HVAC turns on, outline glows cyan, fan spins).
- **`🔄 Reset All`**: Restores all sensors to nominal baseline values.

### 3. CLI Testing via `mosquitto_pub`
You can inject test telemetry directly into the MQTT broker from your terminal:

```bash
# Test Policy 1 via YOLO Fire Event:
mosquitto_pub -h localhost -p 1883 -t 'home/sensors/vision/yolo' -m '{"fire_found": true, "confidence": 0.95}'

# Test Policy 1 via Smoke Spike:
mosquitto_pub -h localhost -p 1883 -t 'home/sensors/air' -m '{"smoke_level": 140, "pressure": 1012}'

# Test Policy 2 via Heat & Moisture:
mosquitto_pub -h localhost -p 1883 -t 'home/sensors/climate' -m '{"temperature": 32.0, "moisture": 72.0}'

# Reset all to safe baseline:
mosquitto_pub -h localhost -p 1883 -t 'home/sensors/vision/yolo' -m '{"fire_found": false, "confidence": 0.0}'
mosquitto_pub -h localhost -p 1883 -t 'home/sensors/air' -m '{"smoke_level": 12, "pressure": 1013}'
mosquitto_pub -h localhost -p 1883 -t 'home/sensors/climate' -m '{"temperature": 24.0, "moisture": 45.0}'
```

---

## 📷 Swapping Dummy Camera with Real YOLO

The [dummy_camera.py](file:///home/marios/DT/sensors/dummy_camera.py) microservice is structured around the `VisionDetectorBase` interface. To connect a live camera (USB webcam, RTSP IP camera, or video stream) running a real Ultralytics YOLO model:

1. Add Ultralytics and OpenCV to `sensors/requirements.txt`:
   ```txt
   paho-mqtt>=1.6.1,<3.0.0
   ultralytics>=8.0.0
   opencv-python-headless>=4.8.0
   ```
2. Place your trained fire detection model weights in `sensors/weights/fire_yolov8.pt`.
3. In [dummy_camera.py](file:///home/marios/DT/sensors/dummy_camera.py), replace `DummyYOLOModel` with the drop-in `RealUltralyticsYOLOModel`:
   ```python
   from ultralytics import YOLO
   import cv2

   class RealUltralyticsYOLOModel(VisionDetectorBase):
       def __init__(self, model_path="weights/fire_yolov8.pt", source=0):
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
4. If passing a physical host camera into the container, add the device mapping to [docker-compose.yml](file:///home/marios/DT/docker-compose.yml):
   ```yaml
   devices:
     - /dev/video0:/dev/video0
   ```

---

## ⚙️ Configuration Reference

| Service | Environment Variable | Default | Description |
| :--- | :--- | :--- | :--- |
| **All Sensors** | `MQTT_BROKER` | `mqtt-broker` | Hostname of the Mosquitto broker |
| **All Sensors** | `MQTT_PORT` | `1883` | TCP port of the Mosquitto broker |
| `sensor-climate` | `PUBLISH_INTERVAL` | `3.0` | Telemetry publishing interval in seconds |
| `sensor-climate` | `HEATWAVE_INTERVAL` | `90` | Period in seconds between automatic heatwave simulations (0 = disabled) |
| `sensor-air` | `SMOKE_SPIKE_INTERVAL` | `120` | Period in seconds between automatic smoke spikes (0 = disabled) |
| `dummy-ai-camera` | `FIRE_CYCLE_INTERVAL` | `30` | Period in seconds between automated fire events |
| `dummy-ai-camera` | `FIRE_DURATION` | `8` | Duration in seconds of the simulated fire event |
| `backend-engine` | `WS_PORT` | `8080` | Port for the WebSocket & HTTP API server |
| `frontend` | Port Mapping | `3000:80` | Host port mapped to Nginx web server |

---

## 🛡️ License & Contributing

Distributed under the MIT License. Contributions and PRs welcome!
