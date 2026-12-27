# Wallbox EV compatibility

`lib/device/wallboxEv/` owns the Wallbox EV app (`nl.luukschakenraad.wallbox`,
`wallbox` driver, Homey class `evcharger`).

**What the app exposes.** `evcharger_charging` starts and pauses the session.
`status` carries the charger's own state in lowercase (`charging`, `paused`,
`ready`, `car_full`, `scheduled` and others), next to `status_code`,
`car_connected`, `measure_power`, `measure_current`, `max_charging_current`,
`meter_power.charged`, `meter_power.total`, `eco_smart`, `last_updated` and
`alarm_connectivity`. The charging level is the setable `target_power`, with
`target_power_mode` (`homey` or `device`).

**Target before start.** The app acts on `target_power` only in mode `homey`;
a new charger starts in `device`. It sets the current from the target, rounded
down to whole amps on the phases the car charges on, and pauses charging below
6 A. In `homey`, a start without a target high enough for 6 A fails. The app
never sets a target itself, so a newly added charger reports none. PELS claims
the mode as for every `target_power` stepper, then writes its step to
`target_power` and starts the charger after that (`current_before_start`). The
app counts a target written before the mode change as soon as the mode is
`homey`.

The app reads the charger every 120 seconds and about 30 seconds after a start
or stop, so its published capabilities change only then.

**Matching.** The app declares the `status`, `locked` and `evcharger_charging`
the community Wallbox app (`notes/native-wiring/wallbox.md`) is matched on.
`eco_smart`, `car_connected` and `target_power_mode` identify this app, and the
registry tries it first, so a capability lookup gives each charger its own
adapter.

`test/e2e/wallboxEvSdkE2E.test.ts` covers a paused charger with no target in
mode `device`: PELS claims the mode, writes a step, then starts it.
