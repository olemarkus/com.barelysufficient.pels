# OCPP Bridge compatibility

`lib/device/ocppBridge/` owns the OCPP Bridge app's charger
(`com.wisse.ocppbridge`, `charger` driver, Homey class `evcharger`), which
connects an OCPP 1.6 charger to Homey. Behaviour as of versions 1.3.0 to
2.0.0, which are the same for PELS.

**Start and stop.** A write to the app's `evcharger_charging` (or its twin
`onoff`) starts a session when none is open, resumes a paused one, and ends
the session on false. The app publishes the switch as on only while the
charger draws, so a session the car holds open reads off. Its
`evcharger_charging_state` tells these apart:

- `plugged_in_charging` is a session drawing.
- `plugged_in_paused` is an open session that does not draw: the car holds it
  (full, or its own schedule), or the charger holds it, as at a 0 A limit.
- `plugged_in` is a car with no session, before a start or after a stop.

The adapter reads the switch from the state and drops the app's own switch
events: on for `plugged_in_charging`, and for `plugged_in_paused` unless
`charging_limit` reads 0, so PELS's start resumes a session Homey paused. A
paused switch is dated by the newer of the state and the limit. The charger
keeps its current limit across a stop, so the planned current goes out before
the switch (`current_before_start`).

**Charging current.** The app's `set_charging_current_limit` card (`amps`,
1-80 A) sets the charger's current limit, with or without an open session.
The app keeps the value between the `minCurrent` (default 6) and `maxCurrent`
(default 16) device settings and publishes the limit it set on
`charging_limit`, which is empty on a freshly paired charger until a limit is
first set. The adapter offers the card as built-in current control through the
owner's Homey API key, scoped to this charger, while the device declares
`charging_limit`, an empty one included, and reads an integer 6-32 A value
from it as the charger's current, dated by the capability. The card fails when
the charger refuses the limit, which fails the current command; under built-in
current control a start waits for that command, so PELS writes the switch only
once the charger accepts a limit.

The app moves a request outside `minCurrent` to `maxCurrent` to the nearer one
without an error, so `configureTargetPower` keeps the EV preset's ladder
between them on the preset's phases. With `minCurrent` above 6 the ladder
starts at that amp, and with less room than that PELS does not start the
charger. A car's own charging range applies within the charger's: when no
current is in both, the charger is held off.

The app's other cards that write the same limit (`pause_charging`,
`resume_charging`, `adjust_to_available_power`, `adjust_to_available_current`,
`protect_main_fuse`, `limit_grid_import`, `charge_from_solar`,
`charge_from_solar_protect_fuse`, `protect_fuses`) are the binding's
`additionalFlowWrites`: an owner's Flow running one on this charger holds
built-in current control back.

**Phases.** `carPhases` `"1"` reports the 1-phase EV preset. The app's
default of `"3"` is no evidence of three-phase charging, so the owner picks.

**Without a key.** The switch reading and the start and stop need no key.
Without a Homey API key PELS starts and stops the charger through
`evcharger_charging` and runs no card.

`test/e2e/ocppBridgeChargerSdkE2E.test.ts` drives PELS against a model of the
app's state, switch, card and settings range:

- a stop, then a start with the planned limit set before the switch;
- whole-amp reductions through `set_charging_current_limit` with an API key;
- a start and stop without an API key, with no card run;
- a start and stop with a saved API key and no current model, with no card run;
- a charger that refuses the limit, which is not started;
- a freshly paired charger, whose first limit goes out before the start;
- a session a full car holds open, which reads on and is not started again;
- a ceiling at `maxCurrent`;
- a floor at `minCurrent`, also under a charging range that starts lower;
- a start at `minCurrent`, only once there is room for it;
- a stopped charger without room, which gets no further stop.
