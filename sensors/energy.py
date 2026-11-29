#!/usr/bin/env python3
"""
Virtual Energy Meter
--------------------
Simulates whole-home real power, voltage, current and accumulated energy.  The
evening peak scenario drives a deferrable EV charge so the peak-demand policy
has something meaningful to detect.

Topic: home/sensors/energy
"""

from __future__ import annotations

import logging
import os
import random
import signal
import sys
import time

from sim_common import (
    ScenarioRuntime,
    approach,
    connect_with_retry,
    create_mqtt_client,
    next_interval,
)

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] [energy-sensor] %(message)s",
    datefmt="%Y-%m-%d %H:%M:%S",
)
logger = logging.getLogger("energy_sensor")

MQTT_BROKER = os.getenv("MQTT_BROKER", "mqtt-broker")
MQTT_PORT = int(os.getenv("MQTT_PORT", "1883"))
MQTT_TOPIC = os.getenv("MQTT_TOPIC", "home/sensors/energy")
PUBLISH_INTERVAL = float(os.getenv("PUBLISH_INTERVAL", "3.0"))

PROFILES = {
    "nominal": {"power_kw": 0.82, "voltage": 231.4, "power_tau": 5.0},
    "heatwave": {"power_kw": 3.15, "voltage": 229.4, "power_tau": 4.0},
    "fire": {"power_kw": 0.55, "voltage": 230.8, "power_tau": 3.0},
    "smoke": {"power_kw": 0.62, "voltage": 230.9, "power_tau": 3.0},
    "evening": {"power_kw": 4.72, "voltage": 228.2, "power_tau": 4.5},
}

running = True


def signal_handler(sig, frame):  # noqa: ARG001
    global running
    logger.info("Termination signal received. Shutting down energy sensor gracefully...")
    running = False


signal.signal(signal.SIGINT, signal_handler)
signal.signal(signal.SIGTERM, signal_handler)


def main() -> None:
    logger.info("Initializing Virtual Energy Meter...")
    client_id = f"sensor-energy-{os.getpid()}-{random.randint(1000, 9999)}"
    client = create_mqtt_client(client_id)
    runtime = ScenarioRuntime("sensor-energy", client)

    if not connect_with_retry(client, MQTT_BROKER, MQTT_PORT, should_continue=lambda: running):
        logger.error("Could not establish connection to MQTT broker. Exiting.")
        sys.exit(1)

    power_kw = 0.84 + random.uniform(-0.06, 0.06)
    voltage = 231.3 + random.uniform(-0.2, 0.2)
    energy_today_kwh = 14.8 + random.uniform(-0.3, 0.3)
    last_tick = time.monotonic()

    logger.info("Broadcasting energy telemetry to '%s' every %.1fs", MQTT_TOPIC, PUBLISH_INTERVAL)

    try:
        while running:
            tick_start = time.monotonic()
            dt = tick_start - last_tick
            last_tick = tick_start
            scenario, _remaining = runtime.current()
            profile = PROFILES.get(scenario, PROFILES["nominal"])

            power_kw = approach(
                power_kw,
                profile["power_kw"],
                dt,
                profile["power_tau"],
                noise_std=0.012,
                low=0.05,
                high=9.5,
            )
            voltage = approach(
                voltage,
                profile["voltage"],
                dt,
                tau_seconds=12.0,
                noise_std=0.03,
                low=215.0,
                high=245.0,
            )
            energy_today_kwh += max(0.0, power_kw) * dt / 3600.0
            current_a = (power_kw * 1000.0) / max(voltage, 1.0)

            payload = {
                "power_kw": round(power_kw, 2),
                "voltage": round(voltage, 1),
                "current_a": round(current_a, 1),
                "energy_today_kwh": round(energy_today_kwh, 2),
                **runtime.metadata(),
            }
            sent = runtime.publish_telemetry(MQTT_TOPIC, payload)
            if sent is None:
                logger.warning("FAULT dropout: reading computed but not published")
                time.sleep(next_interval(PUBLISH_INTERVAL, tick_start))
                continue
            payload = sent
            logger.info(
                "Published -> power=%.2fkW voltage=%.1fV current=%.1fA today=%.2fkWh scenario=%s",
                payload["power_kw"],
                payload["voltage"],
                payload["current_a"],
                payload["energy_today_kwh"],
                payload["scenario"],
            )
            time.sleep(next_interval(PUBLISH_INTERVAL, tick_start))

    except Exception as err:
        logger.error("Unexpected error in energy loop: %s", err, exc_info=True)
    finally:
        logger.info("Disconnecting energy sensor MQTT client...")
        client.loop_stop()
        client.disconnect()
        logger.info("Energy sensor stopped.")


if __name__ == "__main__":
    main()
