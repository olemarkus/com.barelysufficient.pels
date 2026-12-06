# Peblar compatibility

`lib/device/peblar/` owns both Peblar apps. Its `index.ts` owns the community
app (`com.KyleMichiels.Peblar`, `peblar_charger` driver, local REST), as of
version 4.2.8; the official app is described below.

`peblar_charge_limit` is the charger's live charge limit. It is set in whole amps from 6 A up to the allowed
maximum, which the app declares as the capability maximum. A write sets the
limit and publishes it at once, and every 10 s poll publishes it again.
`evcharger_charging = true` sets the limit to the allowed maximum; `false` sets
it to 0. The app refuses a fourth pause inside ten minutes, and PELS retries a
refused command like any failed one. The app's `evcharger_charging` reads on
while the limit is 6 A or more.

The adapter is built with `createCurrentSwitchChargerAdapter`
(`lib/device/currentSwitchCharger.ts`):

- **on** writes 6 A, never the app's full-current switch.
- **off** uses the app's switch.
- The switch is read from the limit.

Phases come from the charger: one when `peblar_force_1_phase` is set, otherwise
three when the meter sees L2 or L3 live.

## Official app (`com.peblar`)

`lib/device/peblar/official.ts` owns the official app (`business`, `home` and
`home_plus` drivers). Behaviour as of version 1.0.7.

- `evcharger_limit_current` is the charger's stored charge limit, in whole amps
  from 6 A up to the maximum the app declares on the capability. A write
  stores it, and the app's poll reads it back. The adapter steps the charging
  current through it and reads it as the charger's current.
  The EV preset's ladder stops at that declared maximum.
- `evcharger_charging = false` pauses the charger and `true` resumes it at its
  last live limit. The app reads the switch from that live limit (on at 6 A or
  more), so the switch is the canonical one and a released session waiting for
  a full car reads on.
- The stored limit survives a pause, so the planned current goes out before
  the switch (`current_before_start`). The charger keeps the last limit PELS
  set until PELS or the owner changes it.
- The app reports no phase setting, so the owner picks the EV phase model.

`test/e2e/peblarOfficialChargerSdkE2E.test.ts` drives PELS against a model of
the app in which the charger charges at the lower of the two limits. It covers
whole-amp reductions through `evcharger_limit_current`, raises that stop at the
declared maximum, and a pause followed by
a resume with the current set first.

## Community app tests

`test/e2e/peblarChargerSdkE2E.test.ts` drives PELS against a model of the app's
behaviour on one and three phases. It covers the ladder, reductions, a pause
followed by a safe resume (never the allowed maximum), and staying paused when
6 A does not fit.
