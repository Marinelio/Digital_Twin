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
        check({"nominal", "fire", "smoke", "heatwave"} <= scenario_ids, "scenario catalogue is complete")

        # Begin from a clean, fully armed state.
        stop(base_url)
        set_policy(base_url, "fire_safety", True)
        set_policy(base_url, "climate_comfort", True)
        wait_for(base_url, "simulation stopped before starting", lambda s: not s["simulation"]["active"], timeout=6)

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

        stop(base_url)
        wait_for(
            base_url,
            "fire scenario stops and alarm eventually clears",
            lambda s: not s["simulation"]["active"] and s["actuators"]["alarm"]["status"] == "OFF",
            timeout=25,
        )

        print("\n== Result: " + str(PASS) + " passed, " + str(FAIL) + " failed ==")
        return 0 if FAIL == 0 else 1

    except Exception as err:
        print("\nERROR: " + str(err))
        return 2
    finally:
        try:
            stop(base_url)
            set_policy(base_url, "fire_safety", True)
            set_policy(base_url, "climate_comfort", True)
        except Exception:
            pass


if __name__ == "__main__":
    sys.exit(main())
