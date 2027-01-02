# Alfen compatibility

Two Homey apps drive Alfen chargers. Each has its own adapter, and everything
Alfen-specific stays inside it.

## Official app (`com.alfen`, `chargepoint` driver)

`lib/device/alfen/` owns it. Behaviour as of version 2.1.8.

The app's `target_power` is the charger's external charging limit. A write is
converted to amps per phase at 230 V, to 0.1 A, and sent to the station. The
next read publishes the applied limit back in watts. The app reports the phase
count through `measure_voltage.l2` and `measure_voltage.l3`: a live L2 or L3
means three phases.

The app declares `target_power` with a 230 W step and, until it has read the
station, a 1380 W floor; after that the floor is 6 A per phase. On three phases
a 230 W step is a third of an amp and a 1380 W floor is 2 A per phase, which no
car charges at. The adapter's `overlay` rebuilds the ladder
in the station's own whole amps: steps of `phases × 230` W from 6 A to at most
32 A, bounded by the declared maximum. It uses the same phase rule as the app.

The app's `evcharger_charging` is not a switch. Writing it replaces the same
limit: `true` sets the last limit the app saved, or the station maximum without
one, and `false` sets 0 W. The app
publishes it as "is charging now", which a full car or a car waiting to start
never is. So PELS neither writes nor reads it:

- **on** writes the ladder's lowest charging level (6 A per phase). PELS sets
  its planned level from there with ordinary step commands.
- **off** writes 0 W.
- The switch is read from the limit: on at 6 A per phase or more. On a full
  read it is dated by the limit before conversion to planning watts (`overlay`).
  Realtime limit reports carry the switch they imply, and the app's own switch events are dropped
  (`normalize`).

An owner's EV phase model describes the car's draw, while the station's own
phase count converts its watt limit to amps. Resume and ordinary step commands
both translate the chosen current into the station's watts. Snapshot and
realtime switches use the station's 6 A floor, including when the owner's
minimum is higher. Realtime and resume read that conversion from the complete
native ladder retained by the last full read, even in Manual mode; a missing
native ladder grants no resume command or inferred realtime switch.

PELS does not take Homey's echo of its own write as the new level. The device
read five seconds after each write confirms it.

`test/e2e/alfenChargerSdkE2E.test.ts` drives PELS against a model of this app's
behaviour on one and three phases. It covers:

- the ladder;
- whole-amp reductions;
- a pause and a resume that never use the app's full-power switch;
- a stopped session started at a safe current;
- a stopped session kept off when 6 A does not fit;
- a resume at the station's own 6 A under a saved EV model with the other phase count.

Without the adapter, PELS steps a three-phase station in thirds of an amp and
starts it through the app's switch, at up to 32 A.

## Community Pro-line/ACE app (`Alfen.ProlineSingle`, `alfen-ace` driver)

`lib/device/alfenProline/` owns it. Behaviour as of version 1.3.10. It
is a Modbus TCP driver for Pro-line and ACE stations.

`max_current` is the socket's charging current, in
whole amps from 1 A to the cable limit setting. The app:

- writes it and reads it back;
- lifts either pause on a direct current write;
- repeats the current setpoint before the charger's 60 s validity expires,
  including a 5 A pause.

The app can set 5 A while its load balancing or solar charging waits for
enough current. It keeps `charging_paused` false and can resume on its own
once room is stable. Its `evcharger_charging` switch reports active charging.
Writing true during this pause has no effect. Writing false sets
`charging_paused` true before writing 5 A, which prevents an automatic
resume. An app restart clears that pause.

The adapter is built with `createCurrentSwitchChargerAdapter`
(`lib/device/currentSwitchCharger.ts`):

- `max_current` is a native current control, and Automatic builds whole-amp
  levels from 6 A to the declared maximum.
- **on** writes 6 A, which also lifts the pause.
- **off** uses the app's explicit pause.
- At 5 A with `charging_paused` false, the binary axis stays enabled because
  the app can resume on its own. The observed step stays off, so a PELS
  restore still requires headroom. The ordinary stepped restore cooldown
  paces another attempt if the app pauses again.
- Setting the current slider to exactly 5 A also produces this combination.
  Use the charging switch to request an explicit pause.

Phases come from the charger's `charge_phases` capability, else from
the `grid_phases` setting.

`test/e2e/alfenProlineChargerSdkE2E.test.ts` covers the ladder, current
reductions, explicit pause and safe resume, and the app's internal pause,
automatic resume, and restart.
