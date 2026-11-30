# Smappee EV Wall compatibility

`lib/device/smappee/` owns the Smappee app's EV Wall charger (`com.smappee`,
`ev-wall` driver, Smappee cloud and MQTT). Behaviour as of version 1.3.4 and
version 1.4.1 (test channel); the adapter reads both generations.

| | 1.3.x | 1.4.x |
|---|---|---|
| Homey class | `other` | `evcharger` for new pairings |
| Connector is charging now | custom `charging` | the app's own `evcharger_charging` |
| Plug state | none | the app's own `evcharger_charging_state`: `plugged_out`, `plugged_in`, `plugged_in_charging` |
| Control | setable `charging_mode` | setable `charging_mode` |
| Cable | `cable_connected` | `cable_connected` |

On 1.4.x, `evcharger_charging` replaces `charging` on paired devices and
reports whether the connector is charging. The old `charging` condition and
the `charging_true` and `charging_false` triggers require the 1.3 capability.
`dim` controls the charger LED's brightness.

**Identity.** The adapter recognizes the EV Wall as a charger on both
generations, including a migrated device that still has class `other`.

**Start and stop.** The only control is the setable `charging_mode`
(`normal`, `smart`, `paused`). A write sends the connector's mode to the
Smappee cloud and sets the capability once the cloud accepts it; the
charger's MQTT charging state then publishes the mode again. The adapter
reads the switch as "the mode is not `paused`", so a session in Smappee's own
smart mode counts as running, and a car that has finished in `normal` stays
switched on. A stop writes `paused` and a start writes `normal`, standard
charging. The app's own set is no observation of the charger, so a switch
write is not read back as written.

With an unreadable mode the switch is unread on both generations.

**Plug state.** The adapter uses `charging` on 1.3.x and reads the 1.4 app's
`evcharger_charging` under the same connector observation ID. On 1.4.x PELS
derives its own plug state. With `cable_connected`:

- `cable_connected` false: `plugged_out`.
- Connector charging: `plugged_in_charging`.
- `charging_mode` `paused`: `plugged_in_paused`.
- Otherwise: `plugged_in`, a car that takes nothing.

A connected charger with an unread connector or mode has an unknown plug state.
After a 1.4.x upgrade, the first live connector report restores the plug state
as soon as the other inputs are available. A full read that still has an
empty connector value retains the accepted connector reading and its date.
The derived state uses the newest of its source dates.

**Power.** `measure_power` is the charger's live draw. Version 1.4 adds
`meter_power` for accumulated energy. PELS starts and stops the EV Wall
through `charging_mode`.

**Whole-home meters.** On 1.4.x Smappee Genius, Connect and Plus report
household consumption as `measure_power`, as Energy and Solar already did.
PELS solar control requires signed grid power, with a negative reading on
export.

`test/unit/smappeeEvWallCompatibility.test.ts` checks both capability sets.
`test/e2e/smappeeEvWallSdkE2E.test.ts` drives both apps' mode switch and checks
first-report recovery and control after a 1.4 migration.
