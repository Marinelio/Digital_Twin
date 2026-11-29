#!/usr/bin/env python3
"""
Virtual Presence & Light Sensor
-------------------------------
A PIR/mmWave-style occupancy sensor plus an ambient-light reading for the
living room.  The lighting policy needs both presence and darkness.

Topic: home/sensors/occupancy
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
    format="%(asctime)s [%(levelname)s] [occupancy-sensor] %(message)s",
    datefmt="%Y-%m-%d %H:%M:%S",
)
logger = logging.getLogger("occupancy_sensor")

MQTT_BROKER = os.getenv("MQTT_BROKER", "mqtt-broker")
MQTT_PORT = int(os.getenv("MQTT_PORT", "1883"))
MQTT_TOPIC = os.getenv("MQTT_TOPIC", "home/sensors/occupancy")
PUBLISH_INTERVAL = float(os.getenv("PUBLISH_INTERVAL", "3.0"))

PROFILES = {
    "nominal": {"occupied": True, "people": 1, "lux": 240.0, "lux_tau": 12.0},
    "heatwave": {"occupied": True, "people": 1, "lux": 190.0, "lux_tau": 12.0},
    "fire": {"occupied": True, "people": 1, "lux": 155.0, "lux_tau": 8.0},
    "smoke": {"occupied": True, "people": 1, "lux": 145.0, "lux_tau": 8.0},
    "evening": {"occupied": True, "people": 2, "lux": 42.0, "lux_tau": 6.0},
}

running = True


def signal_handler(sig, frame):  # noqa: ARG001
    global running
    logger.info("Termination signal received. Shutting down occupancy sensor gracefully...")
    running = False


signal.signal(signal.SIGINT, signal_handler)
signal.signal(signal.SIGTERM, signal_handler)


def main() -> None:
    logger.info("Initializing Virtual Occupancy & Light Sensor...")
    client_id = f"sensor-occupancy-{os.getpid()}-{random.randint(1000, 9999)}"
    client = create_mqtt_client(client_id)
    runtime = ScenarioRuntime("sensor-occupancy", client)

    if not connect_with_retry(client, MQTT_BROKER, MQTT_PORT, should_continue=lambda: running):
        logger.error("Could not establish connection to MQTT broker. Exiting.")
        sys.exit(1)

    lux = 235.0 + random.uniform(-12.0, 12.0)
    occupied = True
    people = 1
    last_tick = time.monotonic()

    logger.info("Broadcasting occupancy telemetry to '%s' every %.1fs", MQTT_TOPIC, PUBLISH_INTERVAL)

    try:
        while running:
            tick_start = time.monotonic()
            dt = tick_start - last_tick
            last_tick = tick_start
            scenario, _remaining = runtime.current()
            profile = PROFILES.get(scenario, PROFILES["nominal"])

            occupied = bool(profile["occupied"])
            people = int(profile["people"]) if occupied else 0
            lux = approach(
                lux,
                profile["lux"],
                dt,
                profile["lux_tau"],
                noise_std=0.8,
                low=0.0,
                high=2000.0,
            )

            payload = {
                "occupied": occupied,
                "people": people,
                "lux": round(lux, 1),
                "motion": occupied,
                "zone": "living-room",
                **runtime.metadata(),
            }
            sent = runtime.publish_telemetry(MQTT_TOPIC, payload)
            if sent is None:
                logger.warning("FAULT dropout: reading computed but not published")
                time.sleep(next_interval(PUBLISH_INTERVAL, tick_start))
                continue
            payload = sent
            logger.info(
                "Published -> occupied=%s people=%s lux=%.1f scenario=%s",
                payload["occupied"],
                payload["people"],
                payload["lux"],
                payload["scenario"],
            )
            time.sleep(next_interval(PUBLISH_INTERVAL, tick_start))

    except Exception as err:
        logger.error("Unexpected error in occupancy loop: %s", err, exc_info=True)
    finally:
        logger.info("Disconnecting occupancy sensor MQTT client...")
        client.loop_stop()
        client.disconnect()
        logger.info("Occupancy sensor stopped.")


if __name__ == "__main__":
    main()
