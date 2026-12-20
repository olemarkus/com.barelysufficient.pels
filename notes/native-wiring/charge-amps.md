# Charge Amps native charging control

The ChargeAmps app exposes `evcharger_charging` for starting and pausing,
`evcharger_charging_state` for plug state, and `target_power` for the
charging limit. PELS claims the limit with `target_power_mode` set to
`homey`, then prepares the target before starting. Halo, Luna and Dawn
also expose `onoff`; their charging control uses the charging switch.

The app advertises a 230 W grid and a 1,380 W minimum. Its minimum current
is 6 A on every active phase of an outlet. Aura distributes a shared watt
target among eligible connected outlets. The adapter sizes the floor at 253 V for up to
three phases on each accessible outlet when a car or its phase count
changes. On the 230 W grid, the resulting minimum is 4,600 W for
one outlet and 9,200 W when Aura can address both. The published maximum and any higher exclusion boundary still
apply. A later Homey capability-options update can supply or change the
range. The saved manual control model uses the same bounded watt range.
