# Thermia heating

The Thermia Heat Pump app (`com.thermia`, `heatpump`) reports indoor temperature in
`measure_temperature` and whole-pump power in `measure_power`. Its standard
`target_temperature` is the heating setpoint (5–30 °C in 0.5 °C steps). The
adapter exposes one heating device with those capabilities and `meter_power`.
The SDK write goes to the standard heating setpoint.

The heat pump's `onoff` powers the whole unit, including hot water. It is
excluded from the control view, including when a binary switch was previously
selected, so the planner never sheds the heat pump through it. The hot-water
switch and setpoints stay out of the heating view.

PELS keeps a managed heat pump switched on. The adapter declares `onoff` = true
as a kept value (`DeviceAdapter.keptCapabilityValues`). When a whole-device
read or a live report shows `onoff` = false on a managed heat pump, transport
writes `onoff` = true through the device write service
(`transport/keptCapabilityValues.ts`). It sends no second write while one is on
its way, none for a whole-device read whose reading is no newer than the last
write, and none while Homey reports the heat pump unavailable. So a write the
heat pump took without turning on is repeated once the switch reports off
again. A failed write is repeated at the next whole-device read, since Homey
does not report an unchanged switch a second time. PELS never writes
`onoff` = false. An unmanaged heat pump's switch is left alone.
Without a valid indoor temperature the temperature pair is withheld. Power-limit
control needs an observed power reading. Indoor temperature and power can come
from the heat pump or be supplied through the Thermia app's Flow cards.

Thermia Online (`com.niklasjohansson.thermia`) uses the generic temperature pair
for setpoint adjustment. Its device supplies no built-in power reading.
