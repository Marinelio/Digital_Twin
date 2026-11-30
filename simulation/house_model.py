#!/usr/bin/env python3
"""
Single-zone lumped-capacitance building model
=============================================

This is the reference numerical model behind the interactive Model Lab in the web
UI.  It treats the house as two thermal capacitances (indoor air + building mass)
and balances sensible heat, moisture and CO2 with the outdoors, occupants, solar
gains and the HVAC unit.

The model is intentionally compact but physically meaningful:

    C_a dT_a/dt = UA_env (T_o - T_a) + UA_inf (T_o - T_a)
                  + UA_am (T_m - T_a) + Q_solar,a + Q_int + Q_HVAC

    C_m dT_m/dt = UA_am (T_a - T_m) + UA_mo (T_o - T_m) + Q_solar,m

    dw/dt = ACH/3600 (w_o - w) + G_w / m_air - G_dehum / m_air

    dC/dt = ACH/3600 (C_o - C) + n G_CO2 / V

Temperature, humidity ratio, CO2 and energy are integrated with explicit Euler
at a 60 s default time step.  The stable step is orders of magnitude below the
shortest thermal time constant of the default parameter set.

Usage:
    python3 simulation/house_model.py --preset hot --hours 24 --out /tmp/hot.csv
    python3 simulation/house_model.py --preset winter --json
"""

from __future__ import annotations

import argparse
import csv
import json
import math
from dataclasses import asdict, dataclass, replace
from pathlib import Path
from typing import Dict, List, Tuple

P_ATM_KPA = 101.325
RHO_AIR = 1.2
CP_AIR = 1005.0
SECONDS_PER_HOUR = 3600.0


@dataclass
class ModelParams:
    # Geometry and construction
    floor_area_m2: float = 100.0
    ceiling_height_m: float = 2.7
    ua_envelope_w_k: float = 80.0
    ua_air_mass_w_k: float = 450.0
    ua_mass_out_w_k: float = 25.0
    c_air_j_k: float = 1.2e6
    c_mass_j_k: float = 2.5e7
    ach: float = 0.6

    # Weather
    t_out_mean_c: float = 30.0
    t_out_swing_c: float = 6.0
    outdoor_rh_pct: float = 55.0
    solar_peak_w_m2: float = 650.0
    solar_aperture_m2: float = 6.0
    solar_split_air: float = 0.55

    # People and internal gains
    occupants: int = 2
    internal_gain_w: float = 250.0
    lighting_gain_w: float = 250.0
    people_gain_w: float = 100.0

    # HVAC and control
    hvac_enabled: bool = True
    hvac_cool_w: float = 5000.0
    hvac_heat_w: float = 4000.0
    cop_cool: float = 3.2
    cop_heat: float = 3.5
    thermostat_c: float = 24.0
    deadband_c: float = 0.4
    dehum_kg_s: float = 8e-4
    dehum_rh_threshold_pct: float = 55.0

    # Moisture and CO2
    moisture_per_person_kg_s: float = 70.0 / 1000.0 / 3600.0
    co2_per_person_m3_s: float = 5e-6
    co2_outdoor_ppm: float = 420.0

    # Initial state and simulation control
    t_initial_c: float = 26.0
    rh_initial_pct: float = 50.0
    co2_initial_ppm: float = 500.0
    duration_hours: float = 24.0
    timestep_s: float = 60.0
    base_electric_kw: float = 0.35
    lighting_electric_kw: float = 0.15


PRESETS: Dict[str, ModelParams] = {
    "hot": ModelParams(),
    "mild": replace(
        ModelParams(),
        t_out_mean_c=24.0,
        t_out_swing_c=5.0,
        solar_peak_w_m2=500.0,
        t_initial_c=23.0,
        rh_initial_pct=48.0,
    ),
    "evening": replace(
        ModelParams(),
        t_out_mean_c=27.0,
        t_out_swing_c=5.0,
        solar_peak_w_m2=480.0,
        occupants=4,
        t_initial_c=26.0,
        rh_initial_pct=52.0,
        co2_initial_ppm=620.0,
    ),
}


def clamp(value: float, low: float, high: float) -> float:
    return max(low, min(high, value))


def saturation_pressure_kpa(temp_c: float) -> float:
    """Tetens equation; valid over normal indoor/outdoor temperatures."""
    return 0.61078 * math.exp((17.27 * temp_c) / (temp_c + 237.3))


def humidity_ratio_from_rh(temp_c: float, rh_pct: float) -> float:
    """kg water / kg dry air from dry-bulb temperature and relative humidity."""
    p_sat = saturation_pressure_kpa(temp_c)
    p_v = clamp(rh_pct, 0.0, 100.0) / 100.0 * p_sat
    return 0.62198 * p_v / max(P_ATM_KPA - p_v, 1e-6)


def rh_from_humidity_ratio(temp_c: float, w: float) -> float:
    """Relative humidity (%) from humidity ratio and dry-bulb temperature."""
    p_v = P_ATM_KPA * w / (0.62198 + w)
    p_sat = saturation_pressure_kpa(temp_c)
    return clamp(100.0 * p_v / p_sat, 0.0, 100.0)


def hvac_step(params: ModelParams, t_air: float, cooling: bool, heating: bool) -> Tuple[bool, bool]:
    """Thermostat with a deadband; returns (cooling, heating)."""
    if not params.hvac_enabled:
        return False, False
    lo = params.thermostat_c - params.deadband_c
    hi = params.thermostat_c + params.deadband_c
    if cooling and t_air <= lo:
        cooling = False
    elif heating and t_air >= hi:
        heating = False
    elif not cooling and not heating:
        if t_air >= hi:
            cooling = True
        elif t_air <= lo:
            heating = True
    if cooling:
        heating = False
    if heating:
        cooling = False
    return cooling, heating


def simulate(params: ModelParams) -> Dict:
    """Run explicit Euler integration and return samples + summary."""
    if params.timestep_s <= 0 or params.duration_hours <= 0:
        raise ValueError("duration_hours and timestep_s must be positive")
    volume = max(1.0, params.floor_area_m2 * params.ceiling_height_m)
    ach_s = max(0.0, params.ach) / SECONDS_PER_HOUR
    ua_inf = ach_s * volume * RHO_AIR * CP_AIR
    m_air = RHO_AIR * volume
    w = humidity_ratio_from_rh(params.t_initial_c, params.rh_initial_pct)
    t_air = params.t_initial_c
    t_mass = params.t_initial_c
    co2 = params.co2_initial_ppm
    cooling = False
    heating = False
    hvac_kwh = 0.0
    total_kwh = 0.0
    comfort_steps = 0

    steps = max(1, int(round(params.duration_hours * SECONDS_PER_HOUR / params.timestep_s)))
    samples: List[Dict] = []

    for step in range(steps + 1):
        t = step * params.timestep_s
        hour = (t / SECONDS_PER_HOUR) % 24.0
        t_out = params.t_out_mean_c + params.t_out_swing_c * math.sin(2 * math.pi * (hour - 9.0) / 24.0)
        if 6.0 <= hour <= 18.0:
            solar_irr = max(0.0, params.solar_peak_w_m2 * math.sin(math.pi * (hour - 6.0) / 12.0))
        else:
            solar_irr = 0.0
        solar_total = solar_irr * params.solar_aperture_m2
        solar_air = solar_total * params.solar_split_air
        solar_mass = solar_total * (1.0 - params.solar_split_air)
        lights = 1.0 if solar_irr < 20.0 and params.occupants > 0 else 0.0
        internal = params.internal_gain_w + params.occupants * params.people_gain_w + lights * params.lighting_gain_w
        w_out = humidity_ratio_from_rh(t_out, params.outdoor_rh_pct)
        rh = rh_from_humidity_ratio(t_air, w)
        comfort = (20.0 <= t_air <= 26.0) and (30.0 <= rh <= 65.0) and (co2 <= 1000.0)

        if comfort:
            comfort_steps += 1

        cooling, heating = hvac_step(params, t_air, cooling, heating)
        q_hvac = 0.0
        if cooling:
            q_hvac = -params.hvac_cool_w
        elif heating:
            q_hvac = params.hvac_heat_w

        dehumidifying = cooling and rh > params.dehum_rh_threshold_pct
        energy_removed = params.dehum_kg_s if dehumidifying else 0.0

        d_t_air = (
            params.ua_envelope_w_k * (t_out - t_air)
            + ua_inf * (t_out - t_air)
            + params.ua_air_mass_w_k * (t_mass - t_air)
            + solar_air
            + internal
            + q_hvac
        ) / max(params.c_air_j_k, 1.0)
        d_t_mass = (
            params.ua_air_mass_w_k * (t_air - t_mass)
            + params.ua_mass_out_w_k * (t_out - t_mass)
            + solar_mass
        ) / max(params.c_mass_j_k, 1.0)
        d_w = ach_s * (w_out - w) + (params.occupants * params.moisture_per_person_kg_s - energy_removed) / m_air
        d_co2 = ach_s * (params.co2_outdoor_ppm - co2) + (params.occupants * params.co2_per_person_m3_s / volume) * 1e6

        power_hvac_kw = (abs(q_hvac) / (params.cop_cool if cooling else params.cop_heat)) / 1000.0 if q_hvac else 0.0
        power_total_kw = params.base_electric_kw + lights * params.lighting_electric_kw + power_hvac_kw

        samples.append({
            "step": step,
            "time_s": t,
            "time_h": round(t / SECONDS_PER_HOUR, 3),
            "t_air_c": round(t_air, 3),
            "t_mass_c": round(t_mass, 3),
            "t_out_c": round(t_out, 3),
            "rh_in_pct": round(rh, 2),
            "rh_out_pct": round(params.outdoor_rh_pct, 2),
            "co2_ppm": round(co2, 1),
            "solar_w": round(solar_total, 1),
            "internal_w": round(internal, 1),
            "hvac_q_w": round(q_hvac, 1),
            "hvac_mode": "cooling" if cooling else ("heating" if heating else "off"),
            "power_hvac_kw": round(power_hvac_kw, 4),
            "power_total_kw": round(power_total_kw, 4),
            "comfort": bool(comfort),
        })

        if step < steps:
            dt = params.timestep_s
            t_air += d_t_air * dt
            t_mass += d_t_mass * dt
            w += d_w * dt
            co2 = clamp(co2 + d_co2 * dt, 350.0, 5000.0)
            # Condensation as a physical clamp; latent heat is not modelled.
            w_max = humidity_ratio_from_rh(t_air, 99.5)
            if w > w_max:
                w = w_max
            t_air = clamp(t_air, -30.0, 70.0)
            t_mass = clamp(t_mass, -30.0, 70.0)
            hvac_kwh += power_hvac_kw * dt / SECONDS_PER_HOUR
            total_kwh += power_total_kw * dt / SECONDS_PER_HOUR

    if samples:
        samples[-1]["power_hvac_kw"] = round(samples[-1]["power_hvac_kw"], 4)

    peak_t = max(sample["t_air_c"] for sample in samples)
    min_t = min(sample["t_air_c"] for sample in samples)
    max_rh = max(sample["rh_in_pct"] for sample in samples)
    max_co2 = max(sample["co2_ppm"] for sample in samples)
    summary = {
        "duration_hours": params.duration_hours,
        "timestep_s": params.timestep_s,
        "peak_temp_c": round(peak_t, 2),
        "min_temp_c": round(min_t, 2),
        "mean_temp_c": round(sum(sample["t_air_c"] for sample in samples) / len(samples), 2),
        "max_rh_pct": round(max_rh, 1),
        "max_co2_ppm": round(max_co2, 0),
        "hvac_kwh": round(hvac_kwh, 3),
        "total_kwh": round(total_kwh, 3),
        "comfort_pct": round(100.0 * comfort_steps / len(samples), 1),
        "volume_m3": round(volume, 1),
        "ua_infiltration_w_k": round(ua_inf, 1),
        "samples": len(samples),
    }
    return {"params": asdict(params), "samples": samples, "summary": summary}


def write_csv(result: Dict, path: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fieldnames = list(result["samples"][0].keys())
    with path.open("w", newline="", encoding="utf-8") as handle:
        writer = csv.DictWriter(handle, fieldnames=fieldnames)
        writer.writeheader()
        writer.writerows(result["samples"])


def main() -> None:
    parser = argparse.ArgumentParser(description="Simulate the single-zone house model")
    parser.add_argument("--preset", choices=sorted(PRESETS), default="hot")
    parser.add_argument("--hours", type=float, default=None)
    parser.add_argument("--dt", type=float, default=None, help="Time step in seconds")
    parser.add_argument("--out", type=Path, default=None, help="Write samples to CSV")
    parser.add_argument("--json", action="store_true", help="Print the result summary as JSON")
    args = parser.parse_args()

    params = PRESETS[args.preset]
    if args.hours is not None:
        params = replace(params, duration_hours=args.hours)
    if args.dt is not None:
        params = replace(params, timestep_s=args.dt)
    result = simulate(params)
    if args.out:
        write_csv(result, args.out)
        print("Wrote " + str(args.out))
    if args.json:
        print(json.dumps(result["summary"], indent=2))
    else:
        print("Preset: " + args.preset)
        for key, value in result["summary"].items():
            print("  " + key + ": " + str(value))


if __name__ == "__main__":
    main()