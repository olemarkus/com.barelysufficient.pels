# Tessie

`lib/device/tessie/` owns a Tesla read through the Tessie app
(`com.adamnoren.tessie`, driver `car`). Behaviour as of version 2.0.1.

The car device has class `car` and publishes the battery level as
`measure_battery`. Its plug state is `charging_status`, an enum with Tesla's
charging states: `Disconnected`, `Starting`, `Charging`, `Stopped`, `Complete`
and `NoPower`. It has no `ev_charging_state`, which car matching reads.

The adapter reads `charging_status` as `ev_charging_state` in the projected read
and in live reports, with the same meaning PELS gives Tesla's charging states
elsewhere: `Disconnected` is `plugged_out`, `Charging` is `plugged_in_charging`,
`Starting` and `Stopped` are `plugged_in_paused`, and `Complete` is
`plugged_in_finished`. `NoPower` and any other value say nothing about the plug,
so the read carries no value and car matching keeps the last accepted state.

The car is then offered in the charger's **Car** section and matched to the
charger it is plugged into like any other car. PELS sends it nothing but the app's
`wake` Flow action card (`notes/ev-car-link/README.md` § Waking a car). The adapter also converts `charge_limit` from a fraction to a percentage.
