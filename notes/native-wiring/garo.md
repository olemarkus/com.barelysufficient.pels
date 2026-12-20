# Garo GLB compatibility

PELS supports the GLBDC charger in the Garo − GLB app
(`com.softblockrefinery.garo-charger-meter`, driver `glbdc`). The app publishes
`mode` and `connector` after the charger initializes.

PELS uses `mode` to enable charging with `ALWAYS_ON` and pause with
`ALWAYS_OFF`. The app's Scheduled setting (`SCHEMA`) leaves charging under
the charger's own schedule. PELS sends neither switch nor current commands
in that mode.

PELS writes `current_limit` in whole amps from 6 to 32 A and observes the
charger's reported limit. The charger may clamp the limit to its installation
maximum. Built-in current control sets the charger's all-day current limit,
so leave its current-limit schedule to PELS while this control is enabled.
PELS prepares the planned current before enabling charging. Select one or
three charging phases under the charger setup so PELS can size the steps
in watts.

`connector` reports a car waiting, charging, finished or unplugged.
`DISABLED` reports a deactivated connector. The car may still be plugged in,
so this reading leaves the last accepted plug observation in place.
