# Wallbox compatibility

`lib/device/wallbox/` owns the community Wallbox app (`nl.xseth.wallbox`,
`wallbox` driver, Wallbox cloud). Behaviour as of versions 1.2.0 and 2.0.1.

**Homey class.** The app filed its chargers under Homey's `socket` class
before 0.3.0 and under `evcharger` from then on. Homey keeps the class a device
was added with, so a charger added before 0.3.0 is still a `socket` on a
current app. The adapter's identity is a charger for either class.

**Start and stop.** A write to the app's `evcharger_charging` pauses or
resumes the session. The app publishes the switch as on only while `status` is
`Charging`, so a resumed session waiting for a full car,
or for the charger's own schedule, reads off. Its `status` tells these apart:

- `Charging` and `Waiting` are a session PELS lets run.
- `Paused` is one it paused.

The adapter reads the switch from `status` and drops the app's own switch
events.

**Charging current before 2.0.0.** The app has no current capability. Its app card
`change_ampere` sets the charger's configured current limit in the Wallbox
cloud, from 1 A to the charger's maximum. The adapter offers it as built-in current
control through the owner's Homey API key, scoped to this charger, like
Futurehome.

**Charging current from 2.0.0.** The app adds `onoff`, `target_power` and
`target_power_mode` to every charger, with no value until something writes
them. `target_power` is the charging current times 230 W, whatever the
charger's phases. After a successful first poll, the app advertises the
charger's maximum in 230 W steps, with 6 A as the first charging step. If
that poll fails on a fresh setup, the app keeps the default 22 kW range even
when later polls succeed. Restart the Wallbox app to refresh the range.
Rejected credentials leave the charger unavailable until the app restarts.

A current-only write applies in `Charging`. In `Paused` or `Waiting`, the app
stores the value for an explicit start. From 2.0.1, that start resumes the
charger and then sends the stored current. A missing target attempts 0 A,
which the charger service rejects. PELS prepares a nonzero target before
requesting start. PELS sends each step as amps times 230 W, without requiring
an API key.

**Phases.** The app reports no phases, and its watts are right only for a
one-phase charger. PELS reads its `target_power` value and declared range as
three-phase watts, 690 W per amp: the same whole-amp rungs from 6 A, each
planned at its three-phase draw. Without a phase model, a three-phase charger
is then planned at its real draw, and a one-phase one is over-estimated, so
PELS stays under the limit rather than over it. Read as one-phase watts, the
range would plan a three-phase charger at a third of its draw. An EV phase
preset chosen by the owner wins: its ladder plans in its own phase watts, and a
value read back is decoded to amps first. The app offers no phase-switching
binding, so the preset is the only phase model.

`onoff` keeps no value and is not used; the charging switch stays the control.

**Step confirmation.** While `Paused` or `Waiting`, PELS reads the stored
`target_power` as the prepared step. While `Charging`, it reads the configured
current from `measure_current`. A transition from `Waiting` to `Charging`
changes the source even when `target_power` stays the same. The configured
current also reveals changes made outside PELS. After a write while charging,
PELS waits for confirmation from a later report. The app normally polls about
10 seconds after a command and every couple of minutes otherwise.

`test/e2e/wallboxChargerSdkE2E.test.ts` covers 1.x switching and its current card,
2.x starts and phase sizing, a target prepared in `Waiting`, an outside current
change, and delayed confirmation. The SDK model also covers the rejected 0 A
start, the first poll's range, and recovery from a rejected login.
