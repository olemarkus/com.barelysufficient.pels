# Wallbox compatibility

`lib/device/wallbox/` owns the community Wallbox app (`nl.xseth.wallbox`,
`wallbox` driver, Wallbox cloud). Behaviour as of versions 1.2.0 and 2.0.1.

**Start and stop.** A write to the app's `evcharger_charging` pauses or
resumes the session. The app publishes the switch as on only while `status` is
`Charging`, so a resumed session waiting for a full car,
or for the charger's own schedule, reads off. Its `status` tells these apart:

- `Charging` and `Waiting` are a session PELS lets run.
- `Paused` is one it paused.

The adapter reads the switch from `status` and drops the app's own switch
events.

**Charging current before 2.0.0.** The app has no current capability. Its app card
`change_ampere` sets the charger's `maxChargingCurrent` in the Wallbox cloud,
from 1 A to `max_available_current`. The adapter offers it as built-in current
control through the owner's Homey API key, scoped to this charger, like
Futurehome.

**Charging current from 2.0.0.** The app adds `onoff`, `target_power` and
`target_power_mode` to every charger, with no value until something writes
them. `target_power` is the charging current times 230 W, whatever the
charger's phases, declared from 0 W to `max_available_current` × 230 W in 230 W
steps with 1380 W (6 A) excluded below. Written while charging, it sets the
current. Written while paused, it is kept and applied at the next start. A
start with no kept value starts from 0 A. So the adapter:

- uses `target_power` for the current, without an API key, and offers no
  `change_ampere` route;
- writes the current before it resumes (`current_before_start`), which also
  gives `target_power` its first value, so the start check that waits for one
  can pass;
- sends a step as its amps times 230 W, and reads a value back the same way,
  converted to the phase preset's watts.

`onoff` keeps no value and is not used; the charging switch stays the control.

**Current reading.** Every poll publishes the configured maximum on
`measure_current`, soon after a command and every couple of minutes otherwise.
The adapter reads that value as the charger's current reading. It is the
cloud's answer, not proof the charger applied it, and it is accepted as
Futurehome's saved limit is. The app reports no phases, so the owner picks the
EV phase model.

`test/e2e/wallboxChargerSdkE2E.test.ts` drives PELS against a model of the app's poll,
pause, resume and card in two cases:

- a pause, then a confirmed resume for a car that finished meanwhile;
- whole-amp reductions through `change_ampere` with an API key;
- a 2.x charger paused with no `target_power` value resumes, current first, in
  amps times 230 W on a 3-phase preset, with and without a saved 1.2.0 setup
  and key.
