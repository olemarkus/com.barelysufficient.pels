# Inverters that hold zero export themselves

"Avoid paying to export" has two lanes. An inverter with a writable
`target_power` is limited in watts from the meter reading. An inverter whose own
app holds export at zero is only switched: PELS starts the mode once in a costly
stretch and puts the earlier setting back when the stretch ends. Its effect is
already in the meter reading, so it takes no part in the watt lane's sums or in
per-phase export protection.

| Inverter | Start / stop cards | Setting PELS reads | Free to take when |
| --- | --- | --- | --- |
| Huawei SUN2000 (`com.huawei.fusionsolar`, `sun2000_modbus`) | `sun2000_enable_zero_export` / `sun2000_disable_zero_export` | `activepower_controlmode` | `0`; `6` confirms the start |
| SolaX (`com.msd.inverter.solax`, Modbus inverters) | `export_control_user_limit_<model>` with 0 W / the saved limit | `measure_export_limit` | 1..60000 W, at least one card step |
| Fronius Symo (`se.andreas.fronius-modbus-control`, `symo`) | `symo_start_zero_export` / `symo_stop_zero_export` | `production_limit_pct` | 100; nothing reports the mode |

The adapter states this as its `inverterZeroExportBinding`
(`lib/device/inverterZeroExportBinding.ts`). `InverterAppActions` runs the cards
on the shared Homey API key. `ZeroExportPlanner` decides, and
`InverterZeroExportLane` converges and owns the claim's phase.

- **Few writes.** Some of these inverters keep the setting in memory that takes a
  limited number of writes. A meter movement, an offline inverter or a restart
  never changes the setting. An unconfirmed start is tried three times per claim;
  a hand-back is retried with a growing wait of up to about two hours.
- **Confirmation.** A card run is not the inverter's state. Huawei and SolaX
  confirm through the reported setting, which the device poll may take five
  minutes to read. Fronius reports nothing, so an accepted run confirms, and PELS
  runs the start card again every 30 minutes because the mode ends when the app
  restarts.
- **Outside changes.** Any other setting reported while PELS holds the inverter is
  the owner's or the grid operator's: PELS drops the claim, turns the opt-in off
  and writes nothing. A change on a Fronius Symo cannot be seen.
- **Fronius GEN24 is excluded.** Its inverter controls conflict with the battery
  control PELS uses on it.
