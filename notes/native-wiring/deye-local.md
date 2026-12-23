# Deye Inverter (Local)

`lib/device/deye/` owns the grid meter of the Deye Inverter (Local) app
(`gpm.deye.solarpanel.tcp`, driver `deye`). This is a different app from the
Deye cloud battery integration in `lib/battery/`.

The grid meter is a Homey Energy cumulative meter with the grid total in
`measure_power.grid` and `meter_power` / `meter_power.exported`. It publishes
the grid power per phase in `measure_power.grid_l1`, `measure_power.grid_l2`
and `measure_power.grid_l3`, and the grid CT currents in
`measure_current.ct_l1` to `measure_current.ct_l3`. On a non-hybrid inverter
the same capabilities sit on the inverter device itself, which may also carry
the inverter's output in `measure_current.l1` to `l3` and `measure_voltage.l1`
to `l3`.

The adapter reads the grid phases as `measure_power.l1` to `l3` and the CT
currents as `measure_current.l1` to `l3` (`projectRead`, through
`meterPhaseNames.ts`), one facet at a time, and names live reports the same
way (`routeReport`). A facet is renamed only when all three of its phases are
declared and none of the standard names is, so a device that already has its
own `measure_current.l1` to `l3` keeps those, while its grid power is still
read per phase. The main fuse then uses the phases like any other meter's.
