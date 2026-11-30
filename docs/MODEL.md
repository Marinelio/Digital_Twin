# Mathematical Model of the House

This document explains the physical model behind the **Model Lab**
(<code>/model.html</code>) and the reference implementation in
[simulation/house_model.py](../simulation/house_model.py). It is intentionally
small enough to audit, but it contains the important physics: thermal mass,
envelope heat loss, ventilation, solar gains, occupancy, latent moisture and CO2.

The live twin is a real-time synthetic testbed; this model is its transparent
physical explanation. Both describe the same 100 m² single-zone house, but the
live sensors add deliberate noise and scenario forcing.

---

## 1. Modelling assumptions

- **Single well-mixed zone.** Indoor air has one temperature, one humidity ratio
  and one CO2 concentration. The model does not resolve individual rooms.
- **Two thermal capacitances.** Air/furniture is the fast node; the concrete and
  furniture mass is the slow node. The mass is not directly occupied, so it
  exchanges heat with the air and, weakly, with the outside.
- **Lumped conductances.** Envelope conduction, windows and thermal bridges are
  collapsed into <code>UA_env</code>. Infiltration is modelled separately through
  the air-change rate so it can also transport moisture and CO2.
- **No phase-change material, no dynamic solar geometry, no zonal airflow.**
  Solar irradiance is a smooth daily half-sine; it represents the effective
  aperture of the glazing.
- **Humidity ratio is the moisture state.** Relative humidity is a diagnostic
  variable derived from temperature and humidity ratio using the Tetens
  saturation curve. Condensation is clamped, not modelled as a latent-heat flux.
- **CO2 is a passive tracer.** No chemical reactions; outdoor concentration is
  constant and occupants are the only indoor source.
- **HVAC is a perfect modulated source with COP.** The thermostat is a deadband
  controller; there is no compressor cycling or part-load map.
- **Explicit Euler at 60 s.** The default parameters are far from the numerical
  stability limit, as shown in Section 7.

---

## 2. Nomenclature

| Symbol | Meaning | Unit |
| :--- | :--- | :--- |
| <code>T_a</code> | Indoor air temperature | °C |
| <code>T_m</code> | Building-mass temperature | °C |
| <code>T_o</code> | Outdoor air temperature | °C |
| <code>C_a</code> | Effective air/furniture capacitance | J/K |
| <code>C_m</code> | Building-mass capacitance | J/K |
| <code>UA_env</code> | Envelope conductance (excluding infiltration) | W/K |
| <code>UA_inf</code> | Infiltration conductance, from ACH | W/K |
| <code>UA_am</code> | Air-to-mass conductance | W/K |
| <code>UA_mo</code> | Mass-to-outdoor conductance | W/K |
| <code>ACH</code> | Air changes per hour | 1/h |
| <code>w</code> | Indoor humidity ratio | kg/kg dry air |
| <code>w_o</code> | Outdoor humidity ratio | kg/kg dry air |
| <code>C</code> | Indoor CO2 concentration | ppm |
| <code>V</code> | Zone volume | m³ |
| <code>P_HVAC</code> | HVAC electrical power | W |
| <code>Q_HVAC</code> | HVAC thermal power (negative = cooling) | W |
| <code>COP</code> | Coefficient of performance | — |

The values are in SI units throughout, with temperatures in °C for readability
and differences in K (numerically identical).

---

## 3. Thermal network

The house is a two-node resistor-capacitor network:

~~~mermaid
flowchart LR
    TO["Outdoor T_o"] --- R1["1 / (UA_env + UA_inf)"] --- TA["Indoor air C_a, T_a"]
    TA --- R2["1 / UA_am"] --- TM["Mass C_m, T_m"]
    TO --- R3["1 / UA_mo"] --- TM
    Q["Q_solar + Q_int + Q_HVAC"] --> TA
    QS["Q_solar,m"] --> TM
~~~

### 3.1 Air node

~~~
C_a dT_a/dt =
    UA_env (T_o - T_a)
  + UA_inf (T_o - T_a)
  + UA_am  (T_m - T_a)
  + Q_solar,a
  + Q_int
  + Q_HVAC
~~~

### 3.2 Mass node

~~~
C_m dT_m/dt =
    UA_am (T_a - T_m)
  + UA_mo (T_o - T_m)
  + Q_solar,m
~~~

The solar gain is split between the nodes:

~~~
Q_solar,a = f_a  A_eff  I(t)
Q_solar,m = (1 - f_a) A_eff I(t)
~~~

where <code>A_eff</code> is the effective solar aperture (m²) and
<code>I(t)</code> is global horizontal irradiance (W/m²). The default split is
<code>f_a = 0.55</code>.

### 3.3 Internal gains

~~~
Q_int = Q_base + n_people Q_person + l(t) Q_lighting
~~~

- <code>Q_base = 250 W</code> for appliances and electronics.
- <code>Q_person = 100 W</code> sensible per occupant.
- Lighting adds 250 W when daylight is low and the house is occupied.
- The electrical baseline and lighting are counted separately in the energy
  metric; the thermal model uses their heat release.

### 3.4 Infiltration conductance

~~~
UA_inf = ACH/3600 * V * rho_air * cp_air
V = A_floor * h_ceiling
~~~

With the defaults (<code>ACH = 0.6</code>, <code>V = 270 m³</code>) this gives
<code>UA_inf ≈ 54.3 W/K</code>. Total envelope-plus-infiltration conductance is
then <code>80 + 54.3 = 134.3 W/K</code>.

---

## 4. Moisture balance

We use humidity ratio <code>w</code> rather than relative humidity because
<code>w</code> is conserved by mixing and ventilation. Relative humidity is
recovered from temperature.

~~~
dw/dt = ACH/3600 (w_o - w)
      + (G_w - G_dehum) / m_air

m_air = rho_air V
~~~

- Occupant moisture: 70 g/h/person, converted to kg/s.
- Dehumidifier: 2.9 kg/h when the HVAC is cooling and indoor RH exceeds 55 %.
- Condensation: if <code>w</code> exceeds 99.5 % saturation at
  <code>T_a</code>, it is clamped to saturation.

### 4.1 Psychrometrics

Saturation vapour pressure uses the Tetens equation:

~~~
p_sat(T) = 0.61078 exp(17.27 T / (T + 237.3))     [kPa, T in °C]
~~~

Relative humidity from <code>w</code>:

~~~
p_v = p_atm w / (0.62198 + w)
RH  = 100 p_v / p_sat(T_a)
~~~

Humidity ratio from relative humidity:

~~~
p_v = RH/100 p_sat(T)
w   = 0.62198 p_v / (p_atm - p_v)
~~~

The model uses <code>p_atm = 101.325 kPa</code>.

---

## 5. CO2 balance

CO2 is modelled as a well-mixed tracer with a constant outdoor concentration:

~~~
dC/dt = ACH/3600 (C_o - C) + n_people G_CO2 / V
~~~

- <code>C_o = 420 ppm</code>.
- <code>G_CO2 = 5.0 × 10⁻⁶ m³/s</code> per person (approximately 18 L/h).
- <code>C</code> is in ppm; the generation term is multiplied by 10⁶.

With two occupants and 0.6 ACH the steady elevation is roughly

~~~
ΔC = n_people G_CO2 / (ACH/3600 * V) * 1e6
   = 2 * 5e-6 / (0.6/3600 * 270) * 1e6
   ≈ 222 ppm
~~~

which is close to the simulated 642 ppm (420 + 222).

---

## 6. HVAC controller and energy

The thermostat is a deadband controller around a setpoint
<code>T_set</code> with half-band <code>ΔT</code>:

~~~
if T_a ≥ T_set + ΔT: cooling = ON, heating = OFF
if T_a ≤ T_set − ΔT: heating = ON, cooling = OFF
once ON, cooling remains ON until T_a ≤ T_set − ΔT
once ON, heating remains ON until T_a ≥ T_set + ΔT
~~~

Thermal power is a constant rated capacity:

~~~
Q_HVAC = -P_cool,rated   when cooling
Q_HVAC = +P_heat,rated   when heating
Q_HVAC = 0               otherwise
~~~

Electrical power uses a constant COP:

~~~
P_HVAC = |Q_HVAC| / COP
P_total = P_base + P_lighting + P_HVAC
~~~

The HVAC is switched off entirely by the **HVAC enabled** control in the UI.

The annual/period energy is the integral

~~~
E_HVAC = ∫ P_HVAC dt
E_total = ∫ P_total dt
~~~

reported in kWh.

---

## 7. Weather forcing

Outdoor temperature is a daily sinusoid with its peak at 15:00:

~~~
T_o(t) = T_mean + A_T sin(2π (h(t) - 9) / 24)
~~~

Solar irradiance is a half-sine between 06:00 and 18:00:

~~~
I(t) = I_peak sin(π (h(t) - 6) / 12),   6 ≤ h(t) ≤ 18
I(t) = 0,                               otherwise
~~~

Outdoor relative humidity is constant within a run. This keeps the model
transparent and makes the effect of each parameter easy to see.

---

## 8. Numerical solution and stability

The state vector is

~~~
x = [T_a, T_m, w, C]ᵀ
~~~

and the model is integrated with explicit Euler:

~~~
x_{k+1} = x_k + Δt f(x_k, u_k)
~~~

with <code>Δt = 60 s</code> by default and a 24 h horizon. The controller is
updated before each derivative evaluation (zero-order hold, as in a real
thermostat).

Stability of the fastest thermal mode requires approximately

~~~
Δt < 2 C_a / (UA_env + UA_inf + UA_am)
   = 2 × 1.2e6 / (80 + 54.3 + 450)
   ≈ 4100 s
~~~

The chosen 60 s step is about 68 times smaller, so the default simulation is
comfortably stable. The UI keeps the step fixed at 60 s; the Python reference
also defaults to 60 s and supports <code>--dt</code> for experiments.

---

## 9. Default parameters

| Parameter | Default | Unit |
| :--- | :--- | :--- |
| Floor area | 100 | m² |
| Ceiling height | 2.7 | m |
| UA envelope | 80 | W/K |
| UA air–mass | 450 | W/K |
| UA mass–outdoor | 25 | W/K |
| Air/furniture capacitance | 1.2 | MJ/K |
| Mass capacitance | 25 | MJ/K |
| Air changes | 0.6 | 1/h |
| Outdoor mean | 30 | °C |
| Outdoor swing | 6 | K |
| Outdoor RH | 55 | % |
| Peak solar | 650 | W/m² |
| Solar aperture | 6 | m² |
| Occupants | 2 | people |
| HVAC cooling | 5.0 | kW thermal |
| HVAC heating | 4.0 | kW thermal |
| Cooling COP | 3.2 | — |
| Heating COP | 3.5 | — |
| Thermostat | 24.0 | °C |
| Deadband | ±0.4 | K |
| Dehumidification | 2.9 | kg/h |
| Initial indoor temperature | 26 | °C |
| Initial RH | 50 | % |
| Initial CO2 | 500 | ppm |

The interactive page exposes the most important parameters. The Python
reference has the full set in <code>ModelParams</code>.

---

## 10. Comfort metric

A time step is counted as comfortable when all of the following hold:

~~~
20 °C ≤ T_a ≤ 26 °C
30 % ≤ RH ≤ 65 %
CO2 ≤ 1000 ppm
~~~

The reported comfort percentage is

~~~
comfort % = 100 × (comfortable steps) / (total steps)
~~~

This is a transparent screening metric, not a full ASHRAE 55 / ISO 7730 PMV
calculation. A future version could add clothing, air speed, mean radiant
temperature and metabolic rate to compute PMV/PPD.

---

## 11. Example results

Using the reference Python implementation with 24 h and 60 s steps:

| Preset | Peak T | Min T | Mean T | Max RH | Max CO2 | HVAC kWh | Total kWh | Comfort |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Hot day / HVAC | 26.0 °C | 23.5 °C | 24.0 °C | 56.2 % | 642 ppm | 22.6 | 32.8 | 100 % |
| Mild day / passive | 24.7 °C | 23.0 °C | 24.0 °C | 55.7 % | 642 ppm | 14.8 | 25.0 | 100 % |
| Evening / 4 people | 26.0 °C | 23.4 °C | 24.0 °C | 55.7 % | 864 ppm | 20.2 | 30.5 | 100 % |

The hot-day run shows the deadband cycling around the 24 °C setpoint, the
dehumidifier holding indoor RH near 56 %, and 864 ppm CO2 with four occupants in
the evening case. The mild case still uses HVAC because the 24 °C setpoint is
below the 24 °C outdoor mean for part of the day; set the thermostat higher or
disable HVAC to explore passive behaviour.

---

## 12. How to run it

Interactive: open <http://localhost:3000/model.html> (or **Model Lab** in the
dashboard header). Edit parameters, press **Run simulation**, seed initial
conditions from the live twin, or download the result as CSV.

Reference implementation:

~~~bash
python3 simulation/house_model.py --preset hot --hours 24 --json
python3 simulation/house_model.py --preset evening --hours 12 --out /tmp/evening.csv
python3 -m unittest tests.test_house_model -v
~~~

The CSVs contain every state and flux per step, so they can be used for
regression tests or imported into another tool.

---

## 13. Validation and limitations

The model is validated against internal invariants, not measured house data:

- psychrometric round-trip tests;
- passive cooling toward outdoor temperature;
- bounded temperature/RH/CO2;
- HVAC energy and comfort metrics;
- CSV export integrity.

Important limitations:

- It is a **single zone** and does not model room-to-room transport.
- It has no dynamic window opening, shading, wind-driven infiltration, thermal
  bridging detail or solar orientation.
- The dehumidifier is a fixed moisture sink, not a full coil psychrometric model.
- The thermostat is ideal; real equipment has minimum run times, defrost and
  part-load performance.
- Weather is deterministic and not forecast-driven.
- Comfort is a screening band, not PMV/PPD.

These simplifications are deliberate: the model is meant to be readable and
fast enough to run in a browser while still showing the correct energy and mass
balance structure.
