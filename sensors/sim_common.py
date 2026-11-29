#!/usr/bin/env python3
"""
Shared runtime for the virtual sensor containers.
=================================================
Every sensor microservice is a fully independent Docker service.  This module
provides the small amount of behaviour they have in common:

* MQTT client creation / resilient broker connection.
* A scenario controller that subscribes to 'home/simulation/control'.
* Small deterministic-ish signal helpers used to generate plausible telemetry.

The backend is the only publisher of scenario commands.  Sensors keep producing
their own fake readings - they are never fed raw readings by the web UI - which
means the simulated digitised house still behaves like a real sensor network.
"""

from __future__ import annotations

import json
import logging
import math
import os
import random
import threading
import time
from datetime import datetime, timezone
from typing import Any, Dict, Optional, Tuple

import paho.mqtt.client as mqtt

LOGGER = logging.getLogger("sensor-runtime")

SIMULATION_TOPIC = os.getenv("SIMULATION_TOPIC", "home/simulation/control")
KNOWN_SCENARIOS = {"nominal", "heatwave", "fire", "smoke", "evening", "sensor_fault"}

# ---------------------------------------------------------------------------
# Sensor fault injection
# ---------------------------------------------------------------------------
# During the 'sensor_fault' scenario exactly one sensor misbehaves.  The fault
# is applied to the telemetry *after* the sensor has computed its normal
# reading, so the physical model keeps running underneath, just like a real
# device whose transmitter or probe fails.
#
#   dropout - the sensor goes silent (no frames are published at all)
#   stuck   - the sensor keeps repeating the last reading it had
#   spike   - the sensor publishes physically impossible values
FAULT_MODES = {"dropout", "stuck", "spike"}
FAULT_SENSORS = {"climate", "air", "vision", "occupancy", "energy"}

# Two alternating frames of impossible values per sensor.  The backend's
# plausibility check must reject every one of them.
SPIKE_FRAMES = {
    "climate": [{"temperature": 127.0, "moisture": 140.0}, {"temperature": -55.0, "moisture": -12.0}],
    "air": [{"smoke_level": 4800, "co2_ppm": 120}, {"smoke_level": 0, "co2_ppm": 25000}],
    "vision": [{"fire_found": True, "confidence": 3.7}, {"fire_found": False, "confidence": -0.4}],
    "occupancy": [{"lux": 250000.0, "people": 40}, {"lux": -15.0, "people": -3}],
    "energy": [{"power_kw": 85.0, "voltage": 480.0}, {"power_kw": -12.0, "voltage": 12.0}],
}

# Metadata keys are never frozen or spiked; only the measured values are.
METADATA_KEYS = {"sensor_id", "scenario", "scenario_remaining_s", "request_id", "timestamp"}


def utc_now_iso() -> str:
    """Return a compact UTC timestamp understood by JavaScript."""
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def parse_iso_epoch(value: Any) -> Optional[float]:
    """Parse an ISO-8601 timestamp; return None when it is malformed."""
    if not isinstance(value, str) or not value:
        return None
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=timezone.utc)
        return parsed.timestamp()
    except (TypeError, ValueError):
        return None


def create_mqtt_client(client_id: str) -> mqtt.Client:
    """Create a paho client compatible with paho-mqtt 1.x and 2.x."""
    if hasattr(mqtt, "CallbackAPIVersion"):
        client = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2, client_id=client_id)
    else:  # pragma: no cover - retained for older paho versions
        client = mqtt.Client(client_id=client_id)
    client.reconnect_delay_set(min_delay=1, max_delay=10)
    return client


def connect_with_retry(
    client: mqtt.Client,
    host: str,
    port: int,
    should_continue: Optional[Any] = None,
    max_retries: int = 30,
) -> bool:
    """Connect to Mosquitto, retrying while the broker container starts."""
    attempt = 0
    while attempt < max_retries:
        if should_continue is not None and not should_continue():
            return False
        attempt += 1
        try:
            LOGGER.info("Connecting to MQTT broker at %s:%s (attempt %s/%s)...", host, port, attempt, max_retries)
            client.connect(host, port, keepalive=60)
            client.loop_start()
            LOGGER.info("MQTT network loop started for %s:%s", host, port)
            return True
        except Exception as err:  # connection errors are expected during boot
            wait_time = min(5.0, 0.8 + attempt * 0.4)
            LOGGER.warning("MQTT connection failed: %s. Retrying in %.1fs...", err, wait_time)
            time.sleep(wait_time)
    return False


def publish_json(client: mqtt.Client, topic: str, payload: Dict[str, Any], retain: bool = False) -> bool:
    """Publish a JSON payload and wait briefly for the network loop to flush it."""
    info = client.publish(topic, json.dumps(payload, separators=(",", ":")), qos=1, retain=retain)
    try:
        info.wait_for_publish(timeout=2.0)
        return True
    except Exception as err:  # pragma: no cover - network edge case
        LOGGER.warning("Could not publish to %s: %s", topic, err)
        return False


class ScenarioRuntime:
    """
    Thread-safe listener for backend simulation commands.

    The controller intentionally does not change sensor readings itself.  Each
    sensor asks 'current()' for the active scenario and then shapes its own
    synthetic signal accordingly.  This keeps all telemetry authoritative to the
    sensor containers.
    """

    def __init__(self, sensor_name: str, client: mqtt.Client, topic: str = SIMULATION_TOPIC):
        self.sensor_name = sensor_name
        self.client = client
        self.topic = topic
        self._lock = threading.Lock()
        self._scenario = "nominal"
        self._expires_monotonic = 0.0
        self._request_id: Optional[str] = None
        self._started_at: Optional[str] = None
        self._last_command_at: Optional[str] = None
        self._expiry_logged = False
        # 'sensor-air' -> 'air', 'sensor-vision' -> 'vision'
        self.sensor_key = sensor_name.replace("sensor-", "", 1)
        self._fault_mode: Optional[str] = None
        self._frozen: Optional[Dict[str, Any]] = None
        self._spike_index = 0
        self._fault_logged: Optional[str] = None

        client.on_connect = self._on_connect
        client.on_message = self._on_message

    # ------------------------------------------------------------------
    # MQTT callbacks
    # ------------------------------------------------------------------
    def _on_connect(self, client, userdata, flags, reason_code, properties=None):  # noqa: ARG002
        if reason_code == 0 or str(reason_code) == "0" or getattr(reason_code, "is_failure", False) is False:
            client.subscribe(self.topic, qos=1)
            LOGGER.info("[%s] Subscribed to simulation channel %s", self.sensor_name, self.topic)
        else:
            LOGGER.warning("[%s] MQTT connection rejected: %s", self.sensor_name, reason_code)

    def _on_message(self, client, userdata, msg):  # noqa: ARG002
        if msg.topic != self.topic:
            return
        try:
            payload = json.loads(msg.payload.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as err:
            LOGGER.warning("[%s] Ignoring malformed simulation control: %s", self.sensor_name, err)
            return
        if not isinstance(payload, dict):
            LOGGER.warning("[%s] Ignoring simulation control that is not a JSON object", self.sensor_name)
            return

        action = str(payload.get("action", "")).upper()
        scenario = str(payload.get("scenario", "nominal")).lower()
        request_id = payload.get("request_id")
        now = time.monotonic()
        now_epoch = time.time()

        with self._lock:
            if action == "STOP" or scenario == "nominal":
                self._apply_locked("nominal", 0.0, request_id, payload.get("started_at"))
                LOGGER.info("[%s] Simulation stopped - returning to nominal ambient conditions", self.sensor_name)
                return

            if action not in {"START", "SET"}:
                return

            if scenario not in KNOWN_SCENARIOS:
                LOGGER.warning("[%s] Unknown scenario '%s' ignored", self.sensor_name, scenario)
                return

            expires_at = parse_iso_epoch(payload.get("expires_at"))
            if expires_at is not None:
                remaining = expires_at - now_epoch
                if remaining <= 0:
                    self._apply_locked("nominal", 0.0, request_id, payload.get("started_at"))
                    LOGGER.info("[%s] Retained scenario '%s' has already expired", self.sensor_name, scenario)
                    return
            else:
                try:
                    remaining = float(payload.get("duration_seconds", 45))
                except (TypeError, ValueError):
                    remaining = 45.0
                remaining = max(0.0, min(300.0, remaining))

            self._apply_locked(scenario, now + remaining, request_id, payload.get("started_at"))
            self._fault_mode = self._parse_fault(payload) if scenario == "sensor_fault" else None
            self._frozen = None
            self._spike_index = 0
            self._expiry_logged = False
            if self._fault_mode:
                LOGGER.warning("[%s] FAULT INJECTION: this sensor will now be '%s'", self.sensor_name, self._fault_mode)
            LOGGER.warning(
                "[%s] Scenario '%s' active for ~%.0fs (request %s)",
                self.sensor_name,
                scenario,
                remaining,
                request_id or "n/a",
            )

    def _parse_fault(self, payload: Dict[str, Any]) -> Optional[str]:
        """Return the fault mode if this command targets this sensor."""
        fault = payload.get("fault")
        if not isinstance(fault, dict):
            return None
        sensor = str(fault.get("sensor", "")).lower()
        mode = str(fault.get("mode", "")).lower()
        if sensor != self.sensor_key or mode not in FAULT_MODES:
            return None
        return mode

    def _apply_locked(self, scenario: str, expires_monotonic: float, request_id: Any, started_at: Any) -> None:
        self._scenario = scenario
        if scenario == "nominal":
            self._fault_mode = None
        self._expires_monotonic = expires_monotonic
        self._request_id = str(request_id) if request_id else None
        self._started_at = started_at if isinstance(started_at, str) else None
        self._last_command_at = utc_now_iso()

    # ------------------------------------------------------------------
    # Public state
    # ------------------------------------------------------------------
    def current(self) -> Tuple[str, float]:
        """Return (scenario, remaining_seconds); expires safely to nominal."""
        now = time.monotonic()
        with self._lock:
            if self._scenario != "nominal" and self._expires_monotonic > 0 and now >= self._expires_monotonic:
                self._scenario = "nominal"
                self._expires_monotonic = 0.0
                if not self._expiry_logged:
                    LOGGER.info("[%s] Scenario elapsed - falling back to nominal", self.sensor_name)
                    self._expiry_logged = True
            remaining = max(0.0, self._expires_monotonic - now) if self._scenario != "nominal" else 0.0
            return self._scenario, remaining

    def metadata(self) -> Dict[str, Any]:
        """Small payload suffix added to every telemetry frame."""
        scenario, remaining = self.current()
        with self._lock:
            return {
                "sensor_id": self.sensor_name,
                "scenario": scenario,
                "scenario_remaining_s": round(remaining, 1),
                "request_id": self._request_id,
                "timestamp": utc_now_iso(),
            }

    def apply_fault(self, payload: Dict[str, Any]) -> Optional[Dict[str, Any]]:
        """
        Pass a healthy telemetry frame through the active fault, if any.

        Returns the frame to publish, or None when the sensor is 'silent'.
        """
        scenario, _remaining = self.current()
        with self._lock:
            mode = self._fault_mode if scenario == "sensor_fault" else None

            if mode is None:
                if self._fault_logged:
                    LOGGER.info("[%s] Fault cleared - publishing healthy readings again", self.sensor_name)
                self._frozen = None
                self._fault_logged = None
                return payload

            if self._fault_logged != mode:
                LOGGER.warning("[%s] Simulating fault '%s'", self.sensor_name, mode)
                self._fault_logged = mode

            if mode == "dropout":
                return None

            if mode == "stuck":
                if self._frozen is None:
                    self._frozen = {k: v for k, v in payload.items() if k not in METADATA_KEYS}
                return {**payload, **self._frozen}

            # spike
            frames = SPIKE_FRAMES.get(self.sensor_key, [])
            if not frames:
                return payload
            frame = frames[self._spike_index % len(frames)]
            self._spike_index += 1
            return {**payload, **frame}

    def publish_telemetry(self, topic: str, payload: Dict[str, Any]) -> Optional[Dict[str, Any]]:
        """Apply any active fault, then publish. Returns what was actually sent."""
        outgoing = self.apply_fault(payload)
        if outgoing is None:
            return None
        publish_json(self.client, topic, outgoing)
        return outgoing


def approach(
    current: float,
    target: float,
    dt_seconds: float,
    tau_seconds: float,
    noise_std: float,
    low: float,
    high: float,
) -> float:
    """Exponential approach to a target with a little process noise."""
    dt_seconds = max(0.05, min(dt_seconds, 15.0))
    alpha = 1.0 - math.exp(-dt_seconds / max(0.1, tau_seconds))
    next_value = current + (target - current) * alpha
    if noise_std > 0:
        next_value += random.gauss(0.0, noise_std * math.sqrt(dt_seconds))
    return max(low, min(high, next_value))


def clamp(value: float, low: float, high: float) -> float:
    return max(low, min(high, value))


def next_interval(interval: float, started: float) -> float:
    """Sleep until the next publish deadline, compensating for processing time."""
    return max(0.0, interval - (time.monotonic() - started))
