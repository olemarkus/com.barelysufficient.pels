# Home battery vendor bindings

A home battery's **binding** says how PELS drives it through its Homey app. It
belongs to the battery's integration adapter (`DeviceAdapter.homeBatteryBinding`,
`lib/device/deviceAdapter.ts`); common code reads it and names no app. The
standard binding (`lib/device/homeBatteryBinding.ts`) is Homey's own: a
writable signed `target_power` (positive charges) taken over through
`target_power_mode` set to `homey`. A battery whose app follows Homey's
conventions needs no adapter.

A `capability` binding states:

- **claims**: the capabilities that hand the battery to Homey, in preference
  order, each with its Homey value and what a rejected write means
  (`unanswered`, or `app_refuses_control` for an app that refuses PELS in its
  current setup). The first one the battery declares setable with that value
  is its claim.
- **setpointSign**: `1` when a positive `target_power` charges, `-1` when the
  app reads it as discharge. PELS keeps its own sign (positive charges) above
  the transport. The declared range is flipped into it at parse
  (`resolveBatteryControlSurface`) and each setpoint back out at write
  (`toBatterySetpointCapabilityValue`). `measure_power` is Homey's sign
  (positive charging) in every app below, so it is never flipped and the
  executor's sign check compares like with like.
- **rangeDefaults**: the `target_power` edges for a driver that declares none. Homey fills an undeclared edge with its own default (±25 kW, step 1), so PELS reads that value as undeclared.
- **zeroSetpointW**: what PELS writes for a 0 W setpoint, `0` unless the app
  reads an exact 0 as one of its own modes. A hand-back always writes an exact 0.

## When PELS stops driving a battery

PELS stops commanding a battery it may no longer drive and drops its claim
record (`lib/battery/batteryStop.ts`). It writes nothing when the owner turns
Managed or **Let PELS control this battery** off, when the Homey API key is
removed, in capacity simulation, for a battery that does not answer, one whose
reading is gone or one that left the plan, and for a claim a restart cannot
adopt. A battery that moved the wrong way gets one 0 W first. On a silent
meter with a limit on, the fail-closed pass sets each battery PELS can read to
0 W once; with no limit on, it leaves them as they are. Only a meterless
price-only home still returns the battery to its own mode (the hand-back
below) between schedule commands. Most bindings keep the last command once
PELS stops sending; expiring app-action commands lapse.

An `app_actions` binding is for a battery whose Homey app offers control only
through its own Flow action cards. PELS runs those cards with the owner's
Homey API key (see "App-action bindings" below). It states:

- **appUri**: the battery's app (`homey:app:<id>`); its app-level cards are
  `<appUri>:<actionId>`.
- **commandLifetime(setpointW)**: per command, in PELS's sign: `persistent`
  (it holds until the next) or `expires` after `lifetimeMs` (the app's own
  countdown, or its own policy, drops it). An app may keep some commands and
  drop others.
- **commandPacing**: `unpaced`, or `paced` for an app whose control writes
  PELS keeps few. The storage lane (`lib/executor/batteryExecutor.ts`) then
  holds a setpoint that raises grid import (less discharge, more charge) until
  `importRaisingIntervalMs` after the last setpoint sent. The plan keeps
  deciding it, and it goes out when due. A setpoint that lowers grid import
  always goes at once: shedding credits a discharge increase before the
  battery delivers it, so pacing one would be credit for a command never sent.
  The first setpoint and the hand-back are never paced. A house load that
  crosses a step of the battery's grid and comes back inside the interval
  costs no write, since the step back up equals the setpoint in force.
- **resolve(device, devices)**: the battery's actions, from the host's last
  full device inventory, or why there are none (`reasonCode`, logged only).
  The actions carry the exact target, the signed range in PELS's sign, and
  `command(setpointW)` (the ordered cards for a charge, discharge or 0 W hold).
- **resolveTarget(device, devices)**: the app and controlled device identity,
  independent of command range and admission.
- **handBack(target, devices)**: cards that return that recorded target to its own mode,
  from the same inventory as `resolve`, for an app whose card depends on the
  target device's driver. Only a meterless price-only home runs them, between
  schedule commands.
- **readControlMode(target, devices)** (optional): who the app reports running
  the target, `homey` (under Homey's control), `own` with the app's mode name,
  or `unreported`. Control never decides on it. The host logs each change
  (`home_battery_control_mode_changed`), and the battery card names an `own`
  mode while the battery does not follow PELS's setpoints. Sigenergy reads the
  plant's `ems_work_mode` ("Remote EMS" is `homey`).

The battery owner stores the target in `battery_control_claim.<deviceId>`
before the first write and carries it through the actuator on commands and
hand-back. Transport checks command identity again before each action POST.
Retries and restart recovery always use that stored target. Records contain
identity, never executable card IDs or arguments. A record from before targets
were stored names no target: PELS drops it without a write. Rated powers are
unnecessary to start a hand-back, so PELS can turn off remote EMS even if
removing a limit later fails. A claim with a recorded target continues to use
that exact plant.
The normal battery-removal policy still applies when the battery device itself
is absent from two complete snapshots.

The transport resolves the control surface from the binding at parse
(`lib/device/transport/homeBatteryObservation.ts`) and the storage writes at
write time (`requestStoragePower`, `releaseStorageControl` in
`lib/device/transport/deviceWrites.ts`). Planner, executor and UI read only the
resolved `HomeBatteryControlSurface`, in PELS's sign.

See [Home battery discharge order](battery-discharge-order.md) for the
planner policy for spare solar, limit relief and resuming after a limit.

## Meter-mode bindings

A `meter_modes` binding is for a battery with no power setpoint that follows the
whole-home meter in a mode written to its claim capability. It states the claim
capability, what a rejected write means, the capability's value for each kind
of command (`discharge`, `hold`, `chargeSurplus`, `chargeGrid`) and
`resolvePowers`, the most the battery discharges and charges from its own reads.
The surface resolver (`resolveMeterModeSurface`, `lib/device/batteryControlWiring.ts`)
turns it into a `setpoint` surface whose `response` is `follows_meter`, with the
charge power as its one grid-charge power; every other battery's `response` is
`delivers_setpoint`, carrying the claim value that hands it to Homey.

- **Command.** A setpoint maps to one mode (`meterModeFor`,
  `lib/ports/homeBatteryResponse.ts`): any discharge covers the house's import, 0 W
  holds, a charge below the grid-charge power takes surplus only, and a charge at
  it charges at that power, from the grid when surplus falls short. The transport
  writes that mode to the claim capability; there is no `target_power` write.
- **Claim and hand-back.** The claim record is the ordinary `claim_capability`
  one: the mode the battery held before PELS's first write, restored on
  hand-back with no zero-setpoint write first. Any of PELS's four modes reads
  as engaged; a mode outside them, reported after PELS's last write, is
  contested and then a takeover. A mode the owner left the battery in, even
  one of PELS's, is recorded and restored, never refused as someone else's
  claim.
- **Own mode's grid charge.** A limit hold is handed back once the room fits
  what the battery's own mode takes from the grid (`resolveOwnModeChargeW`).
  For a meter-following battery that is declared by the mode it returns to,
  the recorded one (`toOwnModeGridCharge`): 0 for a mode that only follows the
  meter, the grid-charge power for one of `gridChargingModes`. Its charge
  ceiling says nothing about it: a mode that holds the meter at zero takes
  only surplus.
- **Confirmation.** The storage lane judges the battery by the mode it reports,
  never its power (`settleMeterMode`, `lib/executor/batteryExecutor.ts`): in its
  mode it covers whatever the house imports or exports, so its power teaches no
  ceiling, and one with nothing to cover is idle, not unresponsive. A command
  still unreported past the confirmation window goes out again at the next
  rebuild, unless the battery left PELS's modes, which is a takeover.

## HomeWizard Plug-In Battery

`lib/device/homewizard/` (HomeWizard app `com.homewizard` 3.20.3) is the one
`meter_modes` binding. The batteries take no power setting; the P1 meter
(`energy_v2`) holds the whole group's one mode, `battery_group_charge_mode`
(`zero`, `zero_charge_only`, `zero_discharge_only`, `standby`, `to_full`,
`predictive`), and the group's power (`measure_power.battery_group_power_w`,
positive charging), average charge level (`battery_group_average_soc`) and
limits (`measure_power.battery_group_max_consumption_w` to charge,
`..._max_production_w` to discharge).

- **One battery per group.** The adapter reads the P1 as two views
  (`DeviceAdapter.projectRead`): the P1 under its own id, still the whole-home
  meter (the meter pickers and the boot-time meter adoption read Homey
  Energy's report and the raw registry, which never hold a view), and the group
  as a battery, `<P1 id>~battery_group`. Each `plugin_battery` device is read
  by no view: its power and level are the group's again, and its own
  `target_power_mode` accepts only `device`.
- **Modes.** Discharge `zero_discharge_only`, hold `standby`, surplus charge
  `zero_charge_only`, grid charge `to_full` at the group's charge limit,
  which is also its one grid-charge power. The reported limit can be one
  battery's even with several. A group whose limits the P1 has not
  reported is watched only.
- **Writes.** PELS writes the mode capability on the P1. A change made within
  5 s of the last one is dropped while the write still answers success, so a command is confirmed only when the P1 reports the mode; an unreported
  one goes out again. A hand-back is confirmed the same way: PELS keeps the
  claim record until the P1 reports the restored mode, and writes the
  hand-back again if the group still shows another mode 15 s later
  (`HAND_BACK_REPORT_WINDOW_MS`). The app also logs every write by another app
  as a likely override: each PELS command adds one. That is an accepted cost; the app's Flow cards avoid the
  counter but need the owner's Homey API key and leave no mode to restore.
- **No export.** In every mode the group holds the P1 at zero: it covers the
  house's import or takes its export, never sells to the grid.

## App-action bindings

The common host is `lib/device/homeBatteryAppActions.ts`; the adapter only
builds card ids and arguments. All I/O stays with the host: the card inventory
(`manager/flow/flowcardaction`), the device reads, and the runs, through the
one owner of the owner's Homey API key, `HomeyActionAccess`
(`lib/device/transport/homeyActionAccess.ts`). Charger current shares that
owner: one key (setting `_homey_flow_api_key`, entered where charger current
asks for it), one key generation, one action in flight per device, the same
timeouts, and a permission refusal that invalidates the key for both. The
battery's device page offers the same key block as a charger's page
(`HomeyApiKeySetup`, the existing `ui_charging_access*` routes) while its
control reads `needs_homey_api_key`, and keeps it there to check, replace or
remove once the key is saved (`batteryUsesHomeyApiKey` on the device list).

- **API key.** With no key saved, or one Homey refused Flow permission, the
  battery is one PELS only watches: its card, device page and device-list row
  read `Add a Homey API key with Flow permission to let PELS control the battery`
  (`needs_homey_api_key`). A saved key not yet checked, or one whose last check
  could not reach Homey, still counts: the runner checks it before its next
  action.
- **No readings.** A battery Homey lists as available whose app declares its
  readings with an entry for each and a value in none (seen on a Marstek local
  driver with the battery's Local API off) reads `unobserved` with cause
  `no_readings`: control treats it as not observed, and its card, device page
  and device-list row read `PELS can only watch it: its app reports no readings from the battery`
  (`not_reporting`). An app still starting has no entries yet, so it reads the
  plain not-observed state and says nothing. A binding names what an empty
  read means (`noReadingsCause`): `no_readings`, or `local_api_off` for an app
  that reads the battery over a local API (`needs_local_api`). Such a battery
  has no facet the plan can admit, so it has no plan row; its Overview card
  shows the same line instead of `Waiting for an update.`
- **Fail closed.** The battery is drivable only while every card its commands
  and its hand-back could run (a full charge, a full discharge, a 0 W hold, the
  hand-back) is in the last inventory read, and the adapter resolved its
  actions. A missing or renamed card, an inventory not read yet, or actions
  the adapter cannot resolve make it one PELS only observes, logged once per
  reason (`home_battery_actions_unavailable`). A missing command card, or a
  saved key denied permission, also leaves it one PELS only observes. A
  hand-back runs on its own cards alone, so a price-only hand-back it owes
  still runs.
  The inventory is read when a full device read shows such a battery, again
  after an hour, and a minute after a failed read, a failed run, or a read
  that lacked one of a bound battery's cards.
- **Removing the key.** The settings UI's Remove key stops PELS driving every
  battery that runs on the key, without a write, and then removes it
  (`BatteryControlOwner.stopBeforeHomeyApiKeyRemoval`). Such a battery
  keeps PELS's last command until the owner sets its mode in its own app.
- **No claim to observe.** The app reports nothing PELS could read as a claim.
  The battery control owner treats PELS's own claim record
  (`{ handBack: 'app_actions', target, claimedAtMs }`) as the claim: written before the
  first command, removed when PELS stops driving the battery, adopted at boot,
  like any other. A record from before targets were stored names nothing to
  write through, so PELS only drops it, whatever the reason it stops. Its standing is always held. **A takeover cannot
  be detected**: an owner who changes the battery's mode in its own app while
  PELS holds it is not seen, and PELS's next command overrides the change. To
  take the battery back, turn its Managed or Power-limit control off in PELS.
- **Verification** is unchanged: every command is judged against the
  battery's own `measure_power`, and the sign check against the whole-home
  meter marks a battery that moves the wrong way sign-inverted: PELS sets it
  to 0 W once and stops driving it.
- **Keep-alive.** A setpoint whose command `expires` is sent again at a third of its
  lifetime while the plan keeps deciding it, and a re-send that fails is tried
  again 20 s later (`KEEP_ALIVE_RETRY_MS`), so one failure still leaves
  several tries before the app's countdown runs out (`BatteryLeverRead.keepAliveFor`, the storage
  lane's drift in `lib/executor/batteryExecutor.ts`). It goes through the
  owner's admission and Main's fenced actuator like any setpoint, so nothing
  below the actuator seam keeps a battery PELS should release. When the meter
  goes silent the plan stops, nothing is re-sent, and the app's countdown
  returns the battery to its own mode.
- **Holding back.** For every battery, the storage lane sends a new setpoint
  that raises grid import only once the one in force has its verdict or 90 s
  have passed, does not turn a battery back to idle or charge within 2 minutes
  of starting a discharge or stopping a charge (`DIRECTION_DWELL_MS`), treats a
  setpoint within the setpoint tolerance as the one in force, and after a
  failed write waits out the doubling retry delay before any new setpoint. A
  setpoint that lowers grid import goes at once. An app that asks for few
  writes adds its own spacing (`commandPacing`,
  `lib/executor/batteryCommandHold.ts`).

## Batteries and their bindings

| Battery and Homey app | Binding | Adapter |
|---|---|---|
| Marstek Venus (`com.kaoh.marstek`), AlphaESS (`com.alphaess`), SOLARWATT (`com.solarwatt`), SolarEdge (`com.solaredge`, `battery_modbus`) | standard | none |
| Sessy (`nl.sessy`) | claim `control_strategy` = `POWER_STRATEGY_API`, rejection = `app_refuses_control`; range defaults -1800/+2200 W | `lib/device/sessy/` |
| Anker SOLIX (`com.anker.solix` 1.1.0, driver `battery`) | standard claim; `setpointSign` -1 | `lib/device/anker/` |
| Zinvolt (`com.zinvolt` 1.2.1, drivers `base`, `core`, `power`) | standard claim; `zeroSetpointW` 10; hand-back zero reports `INACTIVE` | `lib/device/zinvolt/` |
| Marstek Venus (Marstek Battery Connector, `com.niewold.marstek` 0.9.1, driver `marstek-venus`) | app actions: `marstek_passive_mode` (`power` W, negative charges; `seconds` 900, 3600 for 0 W) to command, `marstek_auto_mode` for own-mode balancing and hand-back; expires after its countdown; 5 s between commands, 30 s before an import raise; ±2500 W | `lib/device/marstek/` |
| Sigenergy (`com.sigenergy` 0.6.6, driver `battery`, cards on the `plant`) | app actions on the plant, kW: charge `force_charge_from_grid`; discharge `set_ess_max_discharge_power` then mode 6; hold mode 1 (Standby); hand back `set_remote_ems` off, then both limits removed; persistent; range from the plant's rated powers | `lib/device/sigenergy/` |
| Zendure SolarFlow (local Zendure app, `com.tweakers.zendure`, driver `zendure`) | app actions: `set-power` (`power` W, positive discharges; range from the model named in the `model_name` setting (1.1.2), else ±800 W, which every model accepts) to command and hold 0 W; hand back `set-power` 0 (the app's idle; it has no own mode); a charge expires (90 s), a discharge and the hold persist | `lib/device/zendure/` |
| Huawei LUNA2000 (`com.huawei.fusionsolar` 1.3.9, driver `luna2000_modbus`) | app actions, unsigned W on a 100 W grid: charge and 0 W hold `luna2000_start_force_charge_duration`, discharge `luna2000_start_force_discharge_duration`, each for 10 minutes; hand back `luna2000_stop_force_charge_discharge`; expires after 10 min; range from the battery's max charge and discharge power settings | `lib/device/huawei/` |
| SolaX battery (`com.msd.inverter.solax` 4.4.10 and 5.0.3, driver `solax_modbus_battery`, or class `battery` on the inverter's driver; cards on the inverter) | app actions on the inverter: `set_remote_control_power_ram_<suffix>` mode 4 (Push Power, `power` W, positive charges) with a 300 s `timeout` to command and hold 0 W; hand back `disable_remote_control_ram_<suffix>`; expires after 300 s; ±30 kW | `lib/device/solax/` |
| Fronius GEN24 battery (Fronius Control app, `se.andreas.fronius-modbus-control` 1.4.13, driver `gen24`) | app actions on the battery, W on a 300 W grid: charge `set_charge_kw`, discharge `force_discharge_kw`, hold `pause_battery`; hand back `reset_control`; persistent; paced, import-raising commands wait 5 minutes; range from the app's `maxBatteryKw` setting | `lib/device/fronius/` |
| Zendure cloud app (`com.zendure.flow` 1.0.25: SolarFlow 800, 800 Plus, 800 Pro, 1600 AC+, 2400 AC, 2400 AC+, 2400 Pro, 4000 Mix AC+, 4000 Mix Pro, Hyper 2000); Huawei `luna2000_emma_modbus` and the FusionSolar OpenAPI drivers | standard (no `target_power`): watch-only | none |

## What each adapter does and why

**Sessy.** Sessy declares no `target_power_mode`. Its `target_power` acts only
under the `POWER_STRATEGY_API` control strategy, and the app refuses to set a
strategy unless the battery uses its local login, so a rejected claim means its
app refuses control (the battery is watch-only for a while). Its driver
declares no range, so the edges are the app's own charge and discharge presets
rather than Homey's ±25 kW.

**Anker SOLIX.** The app's own `target_power` is titled "On-Grid Port Output
Power (+) / Grid-to-Battery Charge Power (-)": positive discharges. Without the flip PELS would
discharge when it meant to charge, and the executor's sign check would
eventually mark the battery sign-inverted and stop driving it.

**Zinvolt.** The binding uses the app's smallest charge step, 10 W, for a 0 W
hold so the battery keeps reporting `target_power_mode` = `homey`. From
1.2.1, the exact 0 W `target_power` of a hand-back succeeds and immediately
reports `INACTIVE`. While a hand-back is pending, PELS treats that report as
its own idle command and retries the recorded mode, including after restart.
A claim over a saved zero can also report `INACTIVE` before its first setpoint.
If that setpoint fails after the claim was accepted, PELS hands the battery
back. During ordinary control, an owner choosing `INACTIVE` still takes over.

**Marstek Venus (Connector app).** The local driver declares no
`target_power`, only readings; its passive-mode card sets a power for a
countdown (`cd_time`). The power is negative to charge and positive to
discharge, the device's convention, so the binding sends PELS's charge as a
negative power. The app's API takes few writes: owners report it getting
stuck under many commands, and two commands within seconds can crash it. A
countdown that runs out leaves the battery in Passive at 0 W, not in Auto. So
PELS sends a charge or discharge with a 900 s countdown (sent again every
5 minutes) and a 0 W hold with a 3600 s countdown (sent again every
20 minutes), leaves at least 5 s between any two commands, and sends a
setpoint that raises grid import no sooner than 30 s after the last
(`commandPacing`). The hand-back is the app's Auto mode, the battery's
own self-consumption. While PELS holds the claim, it also selects Auto for
unrestricted household supply and solar storage, and confirms it through
`battery_mode`. Where the Marstek app offers `marstek_get_mode`, PELS asks
for updated mode telemetry after selecting Auto or sending Passive while a
different mode is reported. The read shares the per-device action lane for
ordering and has a short caller timeout. A late read can still hold the lane
until it answers. An ordinary setpoint while Passive is reported needs no
extra read; when the report remains stale, a later command can refresh it.
Multiple Venus batteries can balance together with their
native meter group configured in Marstek. PELS uses Passive for deliberate
holds, power caps, grid charging, sales, and while solar is reserved for a
higher-priority device. The Bluetooth and cloud drivers take no power setpoint
(the app's store page: Bluetooth sets only an on/off work mode; the cloud
driver offers no cards), so the adapter binds both `watch_only` with reason
`controlled_through_local_device`: PELS only watches them, and their card,
device page and device-list row read `PELS can only watch this device: PELS controls this battery through its local network device`.
The local driver reads the battery over its Local API and lists its readings
empty while that API is off, so its binding's `noReadingsCause` is
`local_api_off`: such a battery reads `needs_local_api`, `PELS can only watch it: turn on the battery's Local API so its app reports it`.
An owner who pairs one battery with both drivers, as one did, sees which device
PELS controls and what it needs.
A Venus E 3.0 has been seen leaving `measure_power` and the charging state
empty for days while its level, stored energy, totals and port powers update.
Without a power reading PELS cannot plan or drive a battery, so while
`measure_power` has no value the adapter reads the battery's power from its AC
ports: `measure_power_ongrid` plus `measure_power_offgrid` (a Venus E has no
solar input). The app shows each port divided by the owner-editable
`factor_ongrid_power` / `factor_offgrid_power` (-1 by default), so the adapter
multiplies back and negates: a raw port value is positive while the battery
delivers, as Marstek's Open API example reads (a Venus E 3.0 charging at full
power published +2491 W on-grid), and PELS's sign is positive while charging.
A battery that read the other way would not follow PELS's setpoint as read, so
verification would release it as not responding and re-probe after 15, 30,
then every 60 minutes. The battery reports each port as an unsigned 16-bit
number, so a small negative power arrives wrapped (off-grid -65525 W published
for a raw 65525, which is -11 W); the adapter undoes the wrap, and a port still
beyond 5 kW has no reading. A `measure_power` the app does publish always wins
(`lib/device/marstek/gridSidePower.ts`).

**Sigenergy.** The battery device reads the plant's ESS power; control is the
plant device's cards. The adapter resolves the one `plant` device of the app
from the device inventory, and the battery is unavailable with none, with two
(two systems), or with a second `battery` device (both read the same plant, so
PELS would drive it twice). The range is the plant's rated charge and discharge
power from its settings; while either is unknown the plant also refuses to
remove a limit, so PELS does not drive it. The hand-back turns remote EMS off
first, then removes both charge and discharge limits through the app's cards.
These limits apply independently of EMS mode. The app uses its persisted rated
powers to clear them; if those are unknown or a cleanup card fails, remote EMS
is already off and the claim remains pending for cleanup retries. The durable claim retains the plant
target until hand-back succeeds; pairing another plant, including across a
restart, does not redirect that hand-back or authorize commands on the replacement. Some firmware returns to Max
self consumption rather than the mode chosen in mySigen, and a limit the owner
had set before PELS is not restored; neither is readable through the app.

**Zendure (local app).** The app's one control is the `set-power` card, run on
the battery: positive discharges, negative charges, and 0 is the battery's idle.
The app has no card that returns the battery to a mode of its
own, so the hand-back is that idle: the battery stays at 0 W until the owner's
own flows set it again. A 0 W hold is the same card; that is safe for an
app-action binding, which reads no claim back, so the hold cannot look like a
takeover (the Zinvolt problem). A charge on a full battery, or one still
ramping, is dropped within one or two of the app's polls (15 s by default,
owner-set since 1.1.2), and the battery
returns to its stored settings. So a charge expires: PELS declares 90 s and the
storage lane sends it again every 30 s. A discharge holds until the next
command. The 0 W hold is the app's idle itself and holds until the next
command; PELS never repeats it on a timer. Since 1.1.2 a write the battery
does not take fails the card run, which the executor records as a failed send;
before it, the card still succeeded and only the executor's verification
against `measure_power` (Homey's sign) saw the failure. The range follows the
model: 1.1.2 names it in the `model_name` setting, and each model's charge and
discharge maximum is the one the app enforces for it (the SolarFlow 800 Plus
and Pro charge faster than they discharge). A model PELS does not know, or an
empty setting, gets ±800 W, which every model accepts.

**Zendure (cloud app).** Every battery driver offers AC input (charge) and AC
output (discharge) power cards, but declares only `measure_battery` and
`battery_charging_state`: no `measure_power`. PELS would command a battery it
cannot verify, and a failed card run reports `false`. The battery stays watch-only on the standard binding.

**Huawei LUNA2000 (Modbus).** The timed forced-run cards set the power and the
duration and start the run, starting nothing if any part fails, and the
battery's own timer ends the run. PELS sends 10 minutes
and declares that lifetime, so the storage lane renews the run every 200 s
(a third of it), and a PELS that stops leaves the battery in its own working mode
within 10 minutes. The cards take unsigned W and clamp to the battery's max
charge or discharge power (kept in the device settings); the range is those settings on the cards' 100 W
grid, and while either is unknown or 0 (which also fails the card) PELS only
watches the battery. A 0 W hold is a forced charge at 0 W, which the card
accepts; the stop card is the hand-back, returning the battery to its working
mode. `measure_power` is Homey's sign, updated on the app's poll (60 s by
default), so verification is slower than for a local battery. The EMMA driver
offers only working-mode and grid-charge cards, and the OpenAPI drivers are
read-only: both stay watch-only.

**Huawei EMMA and Huawei Inverter + Battery (SolarEdge + Growatt Modbus app).**
Each tile keeps its solar role and gets a separate battery view for charge level
and power. EMMA publishes signed power, positive while charging. Inverter + Battery publishes separate
charge and discharge values. Multiple tiles can report the same battery, so
PELS shows these readings on the individual devices and excludes them from
whole-home battery totals. The app offers mode commands for these tiles, so
PELS leaves battery control with the device's app.

**Fronius GEN24 (Fronius Control app).** The battery device carries its own
cards. `set_charge_kw` and `force_discharge_kw` take watts despite their ids:
the first charges at least that much, from the grid when solar falls short,
the second discharges at least that much. The app has no card for an exact
0 W: `pause_battery` blocks discharge and still lets solar charge the battery,
so a PELS hold can read as a charge. `reset_control` clears every restriction
and is the hand-back. Commands persist. Every command is a write to the
inverter's storage control over Modbus, which PELS keeps few (owner decision,
2026-11-17): the range is on a 300 W grid, which is also the planner's
deadband for this battery, and the binding is `paced` at five minutes. The
range comes from the app's `maxBatteryKw` setting, rounded down to the grid;
while it is 0 the battery is unavailable. The app's other Fronius battery
drivers and the other Fronius apps offer no battery control.

**SolaX (Modbus).** The battery device only reads the inverter it follows;
the cards are on the inverter, one pair per inverter driver (`g4`, `g4_pro`,
`x1_vast`, `x3_ies`, `ultra`), and G3 inverters have none. Homey does not say
which inverter a battery follows, so the adapter needs the only SolaX Modbus inverter and the only SolaX battery in
the inventory; with two of either, PELS only watches. From 5.0 the app can add
a battery, a feed-in meter and a load meter together with the inverter, all on
the inverter's driver. The adapter takes the one of class `battery` as the
battery, and only a device with `status_inverter_run_mode` as an inverter. The remote-control card
sets the battery's own power, positive to charge, without a permanent settings
write. The inverter leaves remote control after the card's timeout, and the app
renews it until the disable card runs. PELS sends a
300 s timeout and declares that lifetime, so its own re-send every 100 s keeps
the command after an app restart. Because the
app keeps re-sending, a PELS that stops leaves the battery on its last command
until the hand-back, as for a persistent command. The hand-back writes remote
control off, and the inverter returns to its own work mode. The card id of the
hand-back depends on the inverter's driver, so `handBack` takes the inventory:
an inverter missing from it names a card no app lists, the hand-back fails,
and the claim stays owed. The app reports no battery limit, so the range is
the card's ±30 kW, and a battery that delivers less teaches PELS its plateau.
Both cards unlock the inverter first only when its `auto_unlock` setting is
on; a refused write fails the card. `measure_power` is the inverter's battery
power, positive while charging: Homey's sign.

**Not bound.** Each stays watch-only.

- *Sonnen* (`com.sonnen.battery` 2.8.0): manual charge and discharge
  setpoints work only in the Manual operating mode, and every card run posts a
  Homey timeline notification, so each PELS setpoint change would post one.
- *Solis* (`nl.orangeframe.solis` 1.0.0): forced charge and discharge take
  amps rather than watts, and there is
  no 0 W hold: the smallest charge is 1 A, and the stop card returns the battery
  to self-use.
- *Indevolt* (`nl.robceelen.indevolt` 1.8.2): real-time control takes a state
  and W, but the drivers report the battery's power only as separate
  `measure_power.charge` and `measure_power.discharge`, with no `measure_power`
  PELS could verify a command against.
