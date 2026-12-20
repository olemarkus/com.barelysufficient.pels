# Thermia heating

The Thermia Heat Pump app (`com.thermia`, `heatpump`) reports indoor temperature in
`measure_temperature` and whole-pump power in `measure_power`. Its standard
`target_temperature` is the heating setpoint (5–30 °C in 0.5 °C steps). The
adapter exposes one heating device with those capabilities and `meter_power`.
The SDK write goes to the standard heating setpoint.

The heat pump's `onoff` powers the whole unit, including hot water. It is
excluded from the control view, including when a binary switch was previously
selected. The hot-water switch and setpoints stay out of the heating view.
Without a valid indoor temperature the temperature pair is withheld. Power-limit
control needs an observed power reading. Indoor temperature and power can come
from the heat pump or be supplied through the Thermia app's Flow cards.

Thermia Online (`com.niklasjohansson.thermia`) uses the generic temperature pair
for setpoint adjustment. Its device supplies no built-in power reading.
