# Eva Meter Reader

The Eva Smart Home meter (`com.datek.eva`, driver `meter-reader`) reports RMS
current in amps as `measure_rms_current` for phase A,
`measure_rms_current_phase_b` for phase B and `measure_rms_current_phase_c` for
phase C. The adapter makes a complete set available to Main fuse as
`measure_current.l1`, `measure_current.l2` and `measure_current.l3`. Live reports
use the same names when the meter read was projected. Whole-home power stays
on `measure_power`.
