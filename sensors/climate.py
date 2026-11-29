#!/usr/bin/env python3
"""
Virtual Climate Sensor Microservice
-----------------------------------
Simulates an indoor temperature / relative-humidity sensor.  Readings drift
smoothly instead of jumping randomly, and the service reacts to scenario
commands from the backend simulation orchestrator.

Topic: home/sensors/climate
Payload: {"temperature": 24.5, "moisture": 45.2, ...metadata}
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
    format="%(asctime)s [%(levelname)s] [climate-sensor] %(message)s",
    datefmt="%Y-%m-%d %H:%M:%S",
)
logger = logging.getLogger("climate_sensor")

MQTT_BROKER = os.getenv("MQTT_BROKER", "mqtt-broker")
MQTT_PORT = int(os.getenv("MQTT_PORT", "1883"))
MQTT_TOPIC = os.getenv("MQTT_TOPIC", "home/sensors/climate")
PUBLISH_INTERVAL = float(os.getenv("PUBLISH_INTERVAL", "3.0"))

# Scenario targets.  Taus control how quickly a room drifts toward the target;
# a real room never teleports from 24 C to 31 C in a single sample.
PROFILES = {
    "nominal": {"temperature": 23.8, "moisture": 46.0, "temp_tau": 20.0, "humidity_tau": 24.0},
    "heatwave": {"temperature": 31.4, "moisture": 69.5, "temp_tau": 5.0, "humidity_tau": 4.5},
    "fire": {"temperature": 30.1, "moisture": 38.5, "temp_tau": 6.0, "humidity_tau": 7.0},
    "smoke": {"temperature": 24.4, "moisture": 44.5, "temp_tau": 12.0, "humidity_tau": 14.0},
}

running = True


def signal_handler(sig, frame):  # noqa: ARG001
    global running
    logger.info("Termination signal received. Shutting down climate sensor gracefully...")
    running = False


signal.signal(signal.SIGINT, signal_handler)
signal.signal(signal.SIGTERM, signal_handler)


def main() -> None:
    logger.info("Initializing Virtual Climate Sensor...")
    client_id = f"sensor-climate-{os.getpid()}-{random.randint(1000, 9999)}"
    client = create_mqtt_client(client_id)
    runtime = ScenarioRuntime("sensor-climate", client)

    if not connect_with_retry(client, MQTT_BROKER, MQTT_PORT, should_continue=lambda: running):
        logger.error("Could not establish connection to MQTT broker. Exiting.")
        sys.exit(1)

    temperature = 24.2 + random.uniform(-0.4, 0.4)
    moisture = 46.0 + random.uniform(-1.0, 1.0)
    last_tick = time.monotonic()

    logger.info("Broadcasting climate telemetry to '%s' every %.1fs", MQTT_TOPIC, PUBLISH_INTERVAL)

    try:
        while running:
            tick_start = time.monotonic()
            dt = tick_start - last_tick
            last_tick = tick_start
            scenario, _remaining = runtime.current()
            profile = PROFILES.get(scenario, PROFILES["nominal"])

            temperature = approach(
                temperature,
                profile["temperature"],
                dt,
                profile["temp_tau"],
                noise_std=0.035,
                low=16.0,
                high=38.0,
            )
            moisture = approach(
                moisture,
                profile["moisture"],
                dt,
                profile["humidity_tau"],
                noise_std=0.09,
                low=20.0,
                high=92.0,
            )

            payload = {
                "temperature": round(temperature, 1),
                "moisture": round(moisture, 1),
                **runtime.metadata(),
            }
            sent = runtime.publish_telemetry(MQTT_TOPIC, payload)
            if sent is None:
                logger.warning("FAULT dropout: reading computed but not published")
                time.sleep(next_interval(PUBLISH_INTERVAL, tick_start))
                continue
            payload = sent
            logger.info(
                "Published -> temp=%.1fC humidity=%.1f%% scenario=%s",
                payload["temperature"],
                payload["moisture"],
                payload["scenario"],
            )
            time.sleep(next_interval(PUBLISH_INTERVAL, tick_start))

    except Exception as err:  # keep the container loop observable in logs
        logger.error("Unexpected error in climate sensor loop: %s", err, exc_info=True)
    finally:
        logger.info("Disconnecting climate sensor MQTT client...")
        client.loop_stop()
        client.disconnect()
        logger.info("Climate sensor stopped.")


if __name__ == "__main__":
    main()
