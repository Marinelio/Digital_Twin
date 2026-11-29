#!/usr/bin/env python3
"""
Edge AI Vision Microservice (Simulated YOLO Camera)
---------------------------------------------------
Simulates an edge camera that runs an object detector locally and publishes
only inference metadata - never raw video.  This keeps the MQTT traffic light
and mirrors a realistic edge-AI deployment.

Topic: home/sensors/vision/yolo
Payload: {"fire_found": false, "confidence": 0.0, ...metadata}

The class boundary makes it straightforward to replace this deterministic
simulator with a real Ultralytics model (see RealUltralyticsYOLOModel below).
"""

from __future__ import annotations

import abc
import logging
import os
import random
import signal
import sys
import time
from typing import Any, Dict

from sim_common import (
    ScenarioRuntime,
    connect_with_retry,
    create_mqtt_client,
    next_interval,
)

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] [ai-camera] %(message)s",
    datefmt="%Y-%m-%d %H:%M:%S",
)
logger = logging.getLogger("simulated_camera")

MQTT_BROKER = os.getenv("MQTT_BROKER", "mqtt-broker")
MQTT_PORT = int(os.getenv("MQTT_PORT", "1883"))
MQTT_TOPIC = os.getenv("MQTT_TOPIC", "home/sensors/vision/yolo")
PUBLISH_INTERVAL = float(os.getenv("PUBLISH_INTERVAL", "2.0"))
MODEL_NAME = os.getenv("MODEL_NAME", "firenet-tiny-v1")
STREAM_ID = os.getenv("STREAM_ID", "CAM-01/LIVING-ROOM")

running = True


def signal_handler(sig, frame):  # noqa: ARG001
    global running
    logger.info("Termination signal received. Shutting down AI camera microservice...")
    running = False


signal.signal(signal.SIGINT, signal_handler)
signal.signal(signal.SIGTERM, signal_handler)


# =====================================================================
# MODULAR VISION DETECTOR INTERFACE
# =====================================================================
class VisionDetectorBase(abc.ABC):
    """Abstract interface for edge computer-vision inference engines."""

    @abc.abstractmethod
    def run_inference(self) -> Dict[str, Any]:
        """Execute inference and return lightweight metadata."""


class DummyYOLOModel(VisionDetectorBase):
    """
    Simulation backed by the shared scenario runtime.

    A fire drill produces a stable high-confidence detection; smoke alone makes
    the camera report visible haze but *no* fire classification.  This is useful
    for demonstrating that different sensors can disagree during an incident.
    """

    def __init__(self, runtime: ScenarioRuntime):
        self.runtime = runtime
        self._last_scenario = "nominal"

    def run_inference(self) -> Dict[str, Any]:
        scenario, _remaining = self.runtime.current()
        if scenario != self._last_scenario:
            if scenario == "fire":
                logger.warning(">>> EDGE AI: fire class detected (simulated scenario 'fire') <<<")
            elif scenario == "smoke":
                logger.warning(">>> EDGE AI: smoke visible, no flame class (scenario 'smoke') <<<")
            elif self._last_scenario == "fire":
                logger.info(">>> EDGE AI: fire scene cleared <<<")
            self._last_scenario = scenario

        if scenario == "fire":
            fire_found = True
            confidence = round(random.uniform(0.92, 0.98), 2)
            smoke_visible = True
        else:
            fire_found = False
            confidence = 0.0
            smoke_visible = scenario == "smoke"

        return {
            "fire_found": fire_found,
            "confidence": confidence,
            "smoke_visible": smoke_visible,
            "model": MODEL_NAME,
            "stream_id": STREAM_ID,
            "inference_ms": round(random.uniform(17.0, 31.0), 1),
            "detections": 1 if fire_found else 0,
        }


# =====================================================================
# REAL YOLO IMPLEMENTATION BLUEPRINT (kept as a documented extension point)
# =====================================================================
class RealUltralyticsYOLOModel(VisionDetectorBase):
    """
    Production template using Ultralytics YOLO and OpenCV.

    Activate by installing 'ultralytics' and 'opencv-python-headless', adding
    trained fire weights, and replacing DummyYOLOModel in main().  The container
    must also receive the camera device (see README / AGENTS.md).
    """

    def __init__(self, model_path: str = "weights/fire_yolov8n.pt", camera_index: int = 0):
        from ultralytics import YOLO  # intentionally lazy: demo image has no CV deps
        import cv2

        self.model = YOLO(model_path)
        self.capture = cv2.VideoCapture(camera_index)
        logger.info("Loaded real YOLO model %s from camera %s", model_path, camera_index)

    def run_inference(self) -> Dict[str, Any]:
        success, frame = self.capture.read()
        if not success:
            return {"fire_found": False, "confidence": 0.0, "smoke_visible": False}
        results = self.model(frame, verbose=False)
        max_confidence = 0.0
        for result in results:
            for box in result.boxes:
                class_name = self.model.names[int(box.cls[0])].lower()
                confidence = float(box.conf[0])
                if class_name in {"fire", "flame", "smoke"} and confidence > 0.60:
                    max_confidence = max(max_confidence, confidence)
        return {
            "fire_found": max_confidence > 0.0,
            "confidence": round(max_confidence, 2),
            "smoke_visible": max_confidence > 0.0,
            "model": self.model.ckpt_path,
            "inference_ms": 0.0,
            "detections": 1 if max_confidence > 0.0 else 0,
        }


def main() -> None:
    logger.info("Initializing simulated Edge Vision AI Camera microservice...")
    client_id = f"camera-yolo-{os.getpid()}-{random.randint(1000, 9999)}"
    client = create_mqtt_client(client_id)
    runtime = ScenarioRuntime("sensor-vision", client)

    if not connect_with_retry(client, MQTT_BROKER, MQTT_PORT, should_continue=lambda: running):
        logger.error("Could not establish connection to MQTT broker. Exiting.")
        sys.exit(1)

    detector: VisionDetectorBase = DummyYOLOModel(runtime)
    logger.info("Broadcasting edge vision metadata to '%s' every %.1fs", MQTT_TOPIC, PUBLISH_INTERVAL)

    try:
        while running:
            tick_start = time.monotonic()
            payload = {**detector.run_inference(), **runtime.metadata()}
            sent = runtime.publish_telemetry(MQTT_TOPIC, payload)
            if sent is None:
                logger.warning("FAULT dropout: reading computed but not published")
                time.sleep(next_interval(PUBLISH_INTERVAL, tick_start))
                continue
            payload = sent
            if payload.get("fire_found"):
                logger.warning("Published FIRE detection -> confidence=%.2f", payload["confidence"])
            else:
                logger.info(
                    "Published vision telemetry -> smoke_visible=%s scenario=%s",
                    payload.get("smoke_visible"),
                    payload["scenario"],
                )
            time.sleep(next_interval(PUBLISH_INTERVAL, tick_start))

    except Exception as err:
        logger.error("Unexpected error in AI camera loop: %s", err, exc_info=True)
    finally:
        logger.info("Disconnecting AI camera MQTT client...")
        client.loop_stop()
        client.disconnect()
        logger.info("AI camera stopped.")


if __name__ == "__main__":
    main()
