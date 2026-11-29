#!/usr/bin/env python3
"""
Virtual Air Quality Sensor Microservice
---------------------------------------
Simulates a particulate/smoke sensor and a barometric pressure sensor.  Values
stay in plausible indoor ranges during normal operation and follow the active
simulation scenario during drills.

Topic: home/sensors/air
Payload: {"smoke_level": 12, "pressure": 1013.0, ...metadata}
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
    format="%(asctime)s [%(levelname)s] [air-sensor] %(message)s",
    datefmt="%Y-%m-%d %H:%M:%S",
)
logger = logging.getLogger("air_sensor")

MQTT_BROKER = os.getenv("MQTT_BROKER", "mqtt-broker")
MQTT_PORT = int(os.getenv("MQTT_PORT", "1883"))
MQTT_TOPIC = os.getenv("MQTT_TOPIC", "home/sensors/air")
PUBLISH_INTERVAL = float(os.getenv("PUBLISH_INTERVAL", "3.0"))

PROFILES = {
    "nominal": {"smoke": 9.0, "co2": 520.0, "pressure": 1013.2, "smoke_tau": 8.0, "co2_tau": 30.0, "pressure_tau": 40.0},
    "heatwave": {"smoke": 11.0, "co2": 690.0, "pressure": 1009.1, "smoke_tau": 12.0, "co2_tau": 22.0, "pressure_tau": 25.0},
    "fire": {"smoke": 168.0, "co2": 1380.0, "pressure": 1010.0, "smoke_tau": 2.2, "co2_tau": 5.0, "pressure_tau": 18.0},
    "smoke": {"smoke": 138.0, "co2": 1160.0, "pressure": 1012.2, "smoke_tau": 2.5, "co2_tau": 6.0, "pressure_tau": 20.0},
    "evening": {"smoke": 10.0, "co2": 660.0, "pressure": 1012.6, "smoke_tau": 10.0, "co2_tau": 20.0, "pressure_tau": 30.0},
}

running = True


def signal_handler(sig, frame):  # noqa: ARG001
    global running
    logger.info("Termination signal received. Shutting down air quality sensor gracefully...")
    running = False


signal.signal(signal.SIGINT, signal_handler)
signal.signal(signal.SIGTERM, signal_handler)


def main() -> None:
    logger.info("Initializing Virtual Air Quality Sensor...")
    client_id = f"sensor-air-{os.getpid()}-{random.randint(1000, 9999)}"
    client = create_mqtt_client(client_id)
    runtime = ScenarioRuntime("sensor-air", client)

    if not connect_with_retry(client, MQTT_BROKER, MQTT_PORT, should_continue=lambda: running):
        logger.error("Could not establish connection to MQTT broker. Exiting.")
        sys.exit(1)

    smoke = 10.0 + random.uniform(-2.0, 2.0)
    co2 = 520.0 + random.uniform(-18.0, 18.0)
    pressure = 1013.2 + random.uniform(-0.4, 0.4)
    last_tick = time.monotonic()

    logger.info("Broadcasting air telemetry to '%s' every %.1fs", MQTT_TOPIC, PUBLISH_INTERVAL)

    try:
        while running:
            tick_start = time.monotonic()
            dt = tick_start - last_tick
            last_tick = tick_start
            scenario, _remaining = runtime.current()
            profile = PROFILES.get(scenario, PROFILES["nominal"])

            smoke = approach(
                smoke,
                profile["smoke"],
                dt,
                profile["smoke_tau"],
                noise_std=0.35,
                low=2.0,
                high=500.0,
            )
            co2 = approach(
                co2,
                profile["co2"],
                dt,
                profile["co2_tau"],
                noise_std=2.5,
                low=380.0,
                high=2200.0,
            )
            pressure = approach(
                pressure,
                profile["pressure"],
                dt,
                profile["pressure_tau"],
                noise_std=0.025,
                low=980.0,
                high=1045.0,
            )

            payload = {
                "smoke_level": int(round(smoke)),
                "co2_ppm": int(round(co2)),
                "pressure": round(pressure, 1),
                **runtime.metadata(),
            }
            sent = runtime.publish_telemetry(MQTT_TOPIC, payload)
            if sent is None:
                logger.warning("FAULT dropout: reading computed but not published")
                time.sleep(next_interval(PUBLISH_INTERVAL, tick_start))
                continue
            payload = sent
            logger.info(
                "Published -> smoke=%sppm co2=%sppm pressure=%.1fhPa scenario=%s",
                payload["smoke_level"],
                payload["co2_ppm"],
                payload["pressure"],
                payload["scenario"],
            )
            time.sleep(next_interval(PUBLISH_INTERVAL, tick_start))

    except Exception as err:
        logger.error("Unexpected error in air sensor loop: %s", err, exc_info=True)
    finally:
        logger.info("Disconnecting air sensor MQTT client...")
        client.loop_stop()
        client.disconnect()
        logger.info("Air quality sensor stopped.")


if __name__ == "__main__":
    main()
