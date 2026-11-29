#!/usr/bin/env python3
"""
End-to-end smoke test for the simulated digital twin.
====================================================
Uses only the backend HTTP API and the virtual sensors' real MQTT pipeline.
Run after 'docker compose up -d':

    python3 tests/smoke_test.py
    python3 tests/smoke_test.py --base-url http://192.168.1.20:8080
"""

from __future__ import annotations

import argparse
import json
import sys
import time
import urllib.error
import urllib.request

PASS = 0
FAIL = 0


def request_json(base_url, path, method="GET", body=None):
    data = None if body is None else json.dumps(body).encode("utf-8")
    request = urllib.request.Request(
        base_url.rstrip("/") + path,
        data=data,
        method=method,
        headers={"Content-Type": "application/json", "Accept": "application/json"},
    )
    with urllib.request.urlopen(request, timeout=10) as response:
        return json.loads(response.read().decode("utf-8"))


def state(base_url):
    return request_json(base_url, "/api/state")["state"]


def wait_for(base_url, description, predicate, timeout=25.0, interval=1.0):
    deadline = time.monotonic() + timeout
    last = None
    while time.monotonic() < deadline:
        last = state(base_url)
        if predicate(last):
            check(True, description)
            return last
        time.sleep(interval)
    check(False, description + " (last state: " + json.dumps(last, default=str)[:700] + ")")
    return last


def check(condition, description, details=""):
    global PASS, FAIL
    if condition:
        PASS += 1
        print("  PASS  " + description)
    else:
        FAIL += 1
        print("  FAIL  " + description + ((" -- " + details) if details else ""))


def set_policy(base_url, policy_id, enabled):
    request_json(base_url, "/api/policies/" + policy_id, "PATCH", {"enabled": enabled})


def stop(base_url):
    request_json(base_url, "/api/simulations/stop", "POST", {"actor": "smoke-test"})


def health(s, sensor):
    return (s["sensors"][sensor].get("health") or {}).get("status")


def start_fault(base_url, sensor, mode, duration=60):
    return request_json(
        base_url,
        "/api/simulations",
        "POST",
        {"scenario": "sensor_fault", "durationSeconds": duration, "fault": {"sensor": sensor, "mode": mode}},
    )


def run_sensor_fault_tests(base_url):
    print("\n-- Sensor fault scenarios --")
    wait_for(
        base_url,
        "all sensors report healthy data before fault injection",
        lambda s: all(health(s, key) == "OK" for key in ("climate", "air", "vision", "occupancy", "energy")),
        timeout=15,
    )

    try:
        start_fault(base_url, "air", "melting")
        check(False, "unknown fault mode rejected")
    except urllib.error.HTTPError as err:
        check(err.code == 400, "unknown fault mode rejected", "HTTP " + str(err.code))

    # Spike: impossible smoke values must not trip the fire alarm.
    response = start_fault(base_url, "air", "spike", 30)
    check(response.get("ok") is True, "air spike fault accepted")
    spike = wait_for(base_url, "air spike is detected as IMPLAUSIBLE", lambda s: health(s, "air") == "IMPLAUSIBLE", timeout=10)
    check("air" in spike["policies"]["fire_safety"].get("degraded", []), "fire policy is marked degraded by the air fault")
    alarm_stayed_off = True
    for _ in range(6):
        if state(base_url)["actuators"]["alarm"]["status"] != "OFF":
            alarm_stayed_off = False
        time.sleep(1)
    check(alarm_stayed_off, "impossible smoke readings do not trip the fire alarm")
    stop(base_url)
    wait_for(base_url, "air sensor recovers to OK after the fault ends", lambda s: health(s, "air") == "OK", timeout=10)

    # Dropout: a silent sensor becomes STALE.
    start_fault(base_url, "energy", "dropout", 40)
    wait_for(base_url, "energy dropout is detected as STALE", lambda s: health(s, "energy") == "STALE", timeout=20)
    stop(base_url)
    wait_for(base_url, "energy sensor recovers after dropout", lambda s: health(s, "energy") == "OK", timeout=10)

    # Stuck: frozen readings are detected.
    start_fault(base_url, "climate", "stuck", 60)
    wait_for(base_url, "frozen climate readings are detected as STUCK", lambda s: health(s, "climate") == "STUCK", timeout=40)
    stop(base_url)
    wait_for(base_url, "climate sensor recovers once readings move again", lambda s: health(s, "climate") == "OK", timeout=12)

    # Fail-safe hold: an active alarm is not cleared because its sensor died.
    request_json(base_url, "/api/simulations", "POST", {"scenario": "fire", "durationSeconds": 30})
    # Wait for smoke itself to be critical, so only the smoke reading keeps the
    # alarm on once the camera stops seeing flames.
    wait_for(
        base_url,
        "fire alarm is on and smoke is critical before the air sensor fails",
        lambda s: s["actuators"]["alarm"]["status"] == "ON" and (s["sensors"]["air"]["smoke_level"] or 0) > 110,
        timeout=30,
    )
    start_fault(base_url, "air", "dropout", 40)
    wait_for(base_url, "air sensor goes STALE during the alarm", lambda s: health(s, "air") == "STALE", timeout=20)
    held = state(base_url)
    check(held["actuators"]["alarm"]["status"] == "ON", "alarm is held ON while its smoke sensor is unhealthy")
    check("HOLD" in (held["actuators"]["alarm"].get("trigger") or ""), "held alarm explains why it is held")
    stop(base_url)
    wait_for(
        base_url,
        "alarm clears normally once the air sensor is healthy and smoke is low",
        lambda s: health(s, "air") == "OK" and s["actuators"]["alarm"]["status"] == "OFF",
        timeout=40,
    )


def main():
    parser = argparse.ArgumentParser(description="Digital twin end-to-end smoke test")
    parser.add_argument("--base-url", default="http://localhost:8080")
    args = parser.parse_args()
    base_url = args.base_url.rstrip("/")

    print("\n== Digital Twin :: integration smoke test ==")
    try:
        health = request_json(base_url, "/health")
        check(health.get("status") == "HEALTHY", "backend health endpoint is healthy")
        check(health.get("mqttConnected") is True, "backend is connected to MQTT")

        catalogue = request_json(base_url, "/api/scenarios")
        scenario_ids = {scenario["id"] for scenario in catalogue["scenarios"]}
        check(
            {"nominal", "fire", "smoke", "heatwave", "evening", "sensor_fault"} <= scenario_ids,
            "scenario catalogue is complete",
        )
        policies = request_json(base_url, "/api/policies")["policies"]
        check(len(policies) == 5, "five policies are registered", str(len(policies)))

        # Begin from a clean, fully armed state.
        stop(base_url)
        for policy_id in policies:
            set_policy(base_url, policy_id, True)
        wait_for(base_url, "simulation stopped before starting", lambda s: not s["simulation"]["active"], timeout=6)

        initial = state(base_url)
        check(
            {"occupancy", "energy"} <= set(initial["sensors"].keys())
            and initial["sensors"]["air"].get("co2_ppm") is not None,
            "occupancy, energy and CO2 telemetry are present",
        )

        recording = request_json(base_url, "/api/recording?limit=5")
        check(recording.get("ok") is True and recording.get("count", 0) > 0, "telemetry recorder has samples")
        check(len(recording.get("samples", [])) <= 5, "recording limit is respected")

        dry_run = request_json(
            base_url,
            "/api/policy-simulate",
            "POST",
            {
                "readings": {
                    "climate": {"temperature": 31, "moisture": 66},
                    "air": {"smoke_level": 120, "co2_ppm": 1100},
                    "vision": {"fire_found": True, "confidence": 0.96},
                    "occupancy": {"occupied": True, "lux": 45},
                    "energy": {"power_kw": 4.8},
                }
            },
        )
        check(len(dry_run.get("decisions", [])) == 5, "policy dry-run returns five decisions")
        check(len(dry_run.get("triggered", [])) == 5, "all five policies trigger in the stress scenario")

        # Reject bad input instead of partially mutating state.
        try:
            request_json(base_url, "/api/simulations", "POST", {"scenario": "meteor", "durationSeconds": 10})
            check(False, "unknown scenario rejected")
        except urllib.error.HTTPError as err:
            check(err.code == 400, "unknown scenario rejected", "HTTP " + str(err.code))

        try:
            request_json(base_url, "/api/simulations", "POST", {"scenario": "fire", "durationSeconds": 2})
            check(False, "out-of-range duration rejected")
        except urllib.error.HTTPError as err:
            check(err.code == 400, "out-of-range duration rejected", "HTTP " + str(err.code))

        # -- Heatwave / HVAC policy -------------------------------------
        print("\n-- Heatwave scenario --")
        response = request_json(base_url, "/api/simulations", "POST", {"scenario": "heatwave", "durationSeconds": 30})
        check(response.get("ok") is True, "heatwave simulation accepted")
        wait_for(
            base_url,
            "temperature and humidity cross the comfort threshold",
            lambda s: (s["sensors"]["climate"]["temperature"] or 0) > 28.0
            and (s["sensors"]["climate"]["moisture"] or 0) > 60.0,
            timeout=20,
        )
        heat = wait_for(
            base_url,
            "climate policy activates HVAC",
            lambda s: s["actuators"]["hvac"]["status"] == "ON",
            timeout=10,
        )
        check(
            heat["policies"]["climate_comfort"]["status"] == "ACTIVE",
            "climate policy reports ACTIVE",
        )

        set_policy(base_url, "climate_comfort", False)
        wait_for(base_url, "disarming climate policy forces HVAC off", lambda s: s["actuators"]["hvac"]["status"] == "OFF", timeout=6)
        set_policy(base_url, "climate_comfort", True)
        wait_for(base_url, "rearming climate policy resumes cooling", lambda s: s["actuators"]["hvac"]["status"] == "ON", timeout=8)

        stop(base_url)
        check(not state(base_url)["simulation"]["active"], "heatwave simulation stopped")

        # -- Evening / lighting + energy policies -----------------------
        print("\n-- Evening peak scenario --")
        response = request_json(base_url, "/api/simulations", "POST", {"scenario": "evening", "durationSeconds": 30})
        check(response.get("ok") is True, "evening simulation accepted")
        evening = wait_for(
            base_url,
            "lighting and peak-demand policies both activate",
            lambda s: s["actuators"]["lighting"]["status"] == "ON"
            and s["actuators"]["energy_alert"]["status"] == "ON",
            timeout=22,
        )
        check(evening["policies"]["occupancy_lighting"]["status"] == "ACTIVE", "lighting policy reports ACTIVE")
        check(evening["policies"]["peak_demand"]["status"] == "ACTIVE", "peak-demand policy reports ACTIVE")

        set_policy(base_url, "occupancy_lighting", False)
        wait_for(base_url, "disarming lighting policy forces lights off", lambda s: s["actuators"]["lighting"]["status"] == "OFF", timeout=6)
        set_policy(base_url, "occupancy_lighting", True)
        wait_for(base_url, "rearming lighting policy restores lights", lambda s: s["actuators"]["lighting"]["status"] == "ON", timeout=8)

        stop(base_url)

        # -- Fire / safety policy ---------------------------------------
        print("\n-- Fire drill scenario --")
        response = request_json(base_url, "/api/simulations", "POST", {"scenario": "fire", "durationSeconds": 20})
        check(response.get("ok") is True, "fire simulation accepted")
        wait_for(
            base_url,
            "edge vision reports a fire classification",
            lambda s: s["sensors"]["vision"]["fire_found"] is True and s["sensors"]["vision"]["confidence"] > 0.8,
            timeout=10,
        )
        fire_state = wait_for(
            base_url,
            "fire safety policy activates the alarm",
            lambda s: s["actuators"]["alarm"]["status"] == "ON",
            timeout=10,
        )
        check(fire_state["policies"]["fire_safety"]["status"] == "ACTIVE", "fire policy reports ACTIVE")
        check(
            "fire" in (fire_state["actuators"]["alarm"].get("trigger") or "").lower()
            or "smoke" in (fire_state["actuators"]["alarm"].get("trigger") or "").lower(),
            "alarm carries a human-readable trigger",
        )
        wait_for(
            base_url,
            "fresh-air ventilation reacts to fire smoke",
            lambda s: s["actuators"]["ventilation"]["status"] == "ON",
            timeout=12,
        )

        stop(base_url)
        wait_for(
            base_url,
            "fire scenario stops and alarm eventually clears",
            lambda s: not s["simulation"]["active"] and s["actuators"]["alarm"]["status"] == "OFF",
            timeout=25,
        )

        run_sensor_fault_tests(base_url)

        print("\n== Result: " + str(PASS) + " passed, " + str(FAIL) + " failed ==")
        return 0 if FAIL == 0 else 1

    except Exception as err:
        print("\nERROR: " + str(err))
        return 2
    finally:
        try:
            stop(base_url)
            for policy_id in ("fire_safety", "climate_comfort", "air_quality", "occupancy_lighting", "peak_demand"):
                set_policy(base_url, policy_id, True)
        except Exception:
            pass


if __name__ == "__main__":
    sys.exit(main())
