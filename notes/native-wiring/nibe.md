# NIBE myUplink compatibility

`lib/device/nibe/` owns the room capability mapping for the community app
**Nibe heatpumps** (`com.nibe.myuplink`). It supports the legacy `heatpump`
and `s-series` drivers and the model-specific drivers in version 2.0.

These drivers expose the room setpoint as `target_temperature.room` and
the room reading as `measure_temperature.room` when available.

- **F-series (`heatpump`)**: `target_temperature.room` is the room sensor
  setpoint of climate system 1. A write publishes the value only after myUplink
  accepts it, and a refused write reports as failed. `measure_temperature.room`
  is the BT50 room sensor. Each capability appears the first time myUplink
  reports its value. The
  pump uses the setpoint through its room sensor, so a pump runs on its own
  heat curve when no BT50 is fitted.
- **S-series (`s-series`)**: both capabilities come from the first myUplink
  smart-home zone that is not command-only. A write sets every controllable
  zone to the value and publishes it. A failed write is logged and the app
  republishes the zone's setpoint on its next refresh rather than throwing,
  so PELS sees the failure as the pump's own report of the old value. The app
  removes both capabilities when the system has no controllable zone.
- **Model-specific drivers**: F-generation devices use the pump's room
  temperature and room target. S-generation devices read both values from the
  first controllable zone and write only to that zone. Its target can be
  reported on a later refresh.

The adapter projects a declared room pair onto `target_temperature` /
`measure_temperature` when the room target is writable and neither standard
capability is declared. The device view carries the mapping through
validation, so reports and writes use the same Homey IDs. A usable room
reading is required before PELS admits temperature control.

The app declares no range for `target_temperature.room`, so PELS reads Homey's
default target range.

Nibe Live Heating exposes `target_temperature` and `measure_temperature` for
room control. PELS uses the pair directly. Nibe Live Main has Homey class
`heatpump` and exposes `onoff` as a status indicator. The adapter matches the
reported `class` and Nibe Live driver identity. Main stays in Homey's inventory
and has no PELS control view. The household meter still includes its draw.

The myUpTech myUplink app's Generic Device publishes the first mapped room
sensor as `measure_temperature` and its setpoint as `target_temperature`.
The dedicated NIBE device reports outdoor temperature as `measure_temperature`
and exposes boost controls as `onoff.hwBoost1` and `onoff.ventBoost1`.
