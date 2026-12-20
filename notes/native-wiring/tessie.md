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

The car is offered in the charger's **Car** section for matching. The adapter converts
`charge_limit` from a fraction to a percentage and exposes the app's `wake` action
for a matched car (`notes/ev-car-link/README.md` § Waking a car).

A Tessie car can also be the charging endpoint. With vehicle consent, PELS writes
`charging_amps` and uses `charging_control` for start and stop. It converts
`charger_power` from kW to W and uses the dated charging state, Park, availability
and home coordinates for session eligibility. The installation is configured for
home AC charging. The amp setting is evidence of preparation while stopped at
zero power. While charging, it needs a subsequent measured-power reading
consistent with the limit before it can settle the step.

The vehicle never participates as a physical charger in car matching. A physical
charger with standing PELS control and this car selected, or with an empty car
selection, takes precedence over the vehicle control route. A Homey Flow that
sets the car's amps or charging switch also holds the Tessie route.

When both devices have control authority and the matcher has settled their link,
the executor can request a current handoff on a steady charging plan. The
transport validates the charger's exact native current against the plan. A physical
start command requires fresh current evidence because it can reset the charger's
limit. PELS then raises the car's requested amps to its reported ceiling. The charger owns the live charging limit.
No switching commands go to the Tessie device during that session.
