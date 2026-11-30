#!/usr/bin/env python3
"""Unit tests for the single-zone house model."""

from __future__ import annotations

import math
import sys
import tempfile
import unittest
from dataclasses import replace
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from simulation.house_model import (  # noqa: E402
    ModelParams,
    PRESETS,
    humidity_ratio_from_rh,
    rh_from_humidity_ratio,
    saturation_pressure_kpa,
    simulate,
    write_csv,
)


class HouseModelTests(unittest.TestCase):
    def test_psychrometric_round_trip(self):
        for temperature in (5.0, 20.0, 24.0, 32.0):
            for rh in (20.0, 45.0, 70.0):
                w = humidity_ratio_from_rh(temperature, rh)
                self.assertAlmostEqual(rh_from_humidity_ratio(temperature, w), rh, places=6)

    def test_saturation_pressure_monotonic(self):
        self.assertGreater(saturation_pressure_kpa(30), saturation_pressure_kpa(20))
        self.assertGreater(saturation_pressure_kpa(20), saturation_pressure_kpa(10))

    def test_passive_house_cools_toward_outdoor(self):
        params = replace(
            ModelParams(),
            hvac_enabled=False,
            solar_peak_w_m2=0.0,
            solar_aperture_m2=0.0,
            occupants=0,
            internal_gain_w=0.0,
            lighting_gain_w=0.0,
            t_out_mean_c=20.0,
            t_out_swing_c=0.0,
            t_initial_c=30.0,
            rh_initial_pct=50.0,
            duration_hours=96.0,
        )
        result = simulate(params)
        final_temperature = result["samples"][-1]["t_air_c"]
        self.assertLess(final_temperature, 22.0)
        self.assertGreater(final_temperature, 20.0)
        self.assertFalse(math.isnan(final_temperature))
        self.assertLessEqual(result["summary"]["hvac_kwh"], 1e-9)

    def test_hot_day_stays_in_thermal_band(self):
        result = simulate(PRESETS["hot"])
        summary = result["summary"]
        self.assertLessEqual(summary["peak_temp_c"], 26.1)
        self.assertGreaterEqual(summary["min_temp_c"], 22.5)
        self.assertLessEqual(summary["max_rh_pct"], 65.0)
        self.assertGreater(summary["comfort_pct"], 95.0)
        self.assertGreater(summary["hvac_kwh"], 0.0)
        self.assertEqual(len(result["samples"]), 1441)

    def test_all_samples_are_physical(self):
        result = simulate(PRESETS["evening"])
        for sample in result["samples"]:
            self.assertGreaterEqual(sample["t_air_c"], -30.0)
            self.assertLessEqual(sample["t_air_c"], 70.0)
            self.assertGreaterEqual(sample["rh_in_pct"], 0.0)
            self.assertLessEqual(sample["rh_in_pct"], 100.0)
            self.assertGreaterEqual(sample["co2_ppm"], 350.0)
            self.assertLessEqual(sample["co2_ppm"], 5000.0)
            self.assertGreaterEqual(sample["power_total_kw"], 0.0)

    def test_csv_export(self):
        result = simulate(replace(PRESETS["mild"], duration_hours=2.0))
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "model.csv"
            write_csv(result, path)
            self.assertTrue(path.exists())
            self.assertGreater(path.stat().st_size, 100)
            header = path.read_text(encoding="utf-8").splitlines()[0]
            self.assertIn("t_air_c", header)
            self.assertIn("co2_ppm", header)


if __name__ == "__main__":
    unittest.main()
