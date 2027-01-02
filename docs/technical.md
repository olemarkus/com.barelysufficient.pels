---
title: "How PELS Works: Capacity Budget, Cooldowns & Price Math"
description: Internal planner behavior, budget logic, cooldowns, estimation rules, and system assumptions used by PELS.
---

# Technical Reference

This document explains the internal logic and assumptions PELS uses to manage your devices. It uses the public vocabulary from the user guide in headings and prose. Raw planner terms are shown only in code-style text or where they are still part of diagnostics, metrics, or existing Homey Flow card names.

## Grid import limit

Grid import limit is independent of the peak demand target for hourly or 15-minute average import. Enable either, both, or neither in **Limits & safety**. Existing installations keep capacity control on; grid import control starts off. The first release supports the Main home; meter areas retain their existing capacity controls.

PELS compares the latest accepted signed whole-home import reading with 95% of the configured grid limit. Negative power means export: solar production is not added back to this constraint. Above that working target, the next meter-driven plan reduces flexible loads immediately, without capacity-period energy grace or recent-resume protection. Device priorities, supported step reductions, configured floors and EV minimum charging current still apply. All admissions, including budget-exempt devices and Smart tasks, must fit measured grid headroom; price and solar policies cannot bypass it.

An undelivered direct electrical reduction keeps the existing bounded 30-second pending-relief credit. PELS requests temperature limits in priority order and continues to direct electrical options without assuming an immediate power drop. Once device telemetry confirms delivery, a whole-home reading that remains high can request more reduction after the post-reduction wait of up to 15 seconds: an unrelated load may have consumed the freed space. A breach that holds steady is re-checked at most every 15 seconds while it lasts; one that grows, or a reading that moves meaningfully, is acted on at once. Restoration uses the existing clear band of up to 0.4 kW (bounded to 10% of the grid target for low limits), 60-second post-shed delay and adaptive 5–10-minute resume cooldown. Restore batching is disabled while grid control is enabled.

This is an observed-power control loop, not electrical protection. Temporary overshoot can occur before the meter updates and devices respond. Use a whole-home net grid meter and choose a threshold appropriate to the connection. Telemetry gaps use the same existing 12-minute silence and frozen-reading policy as other limits, including its one-time fail-closed reduction. No separate grid timeout is introduced.

Capacity-period energy tracking and peak history continue when Peak demand target is off, but its pacing, exhaustion holds, projections and shortfall/manual-action verdicts do not control devices. Grid pressure has its own reason and status, and does not fire capacity-period shortfall Flows.

Each forecast interval has a planning ceiling: the enabled peak demand target minus the safety margin, the grid import target while Grid import limit is on, and the lower of the two when both are. The daily budget caps each hour at it, smart tasks reserve room under it, the weather suggestion and the daily budget's recommended maximum are sized from it, and the daily-budget warning names the limit that sets it. Smart tasks and battery planning use the held monthly cap before month-end when **Follow this month’s peak** applies. The smart-task "maxed out" note names the limit that household import has reached: 98% of the peak demand target, or the grid import target. With neither limit on there is no planning ceiling: no hour is capped by a power limit, smart tasks reserve no room, and a smart task granted both extra permissions plans at its device's top charging or heating level. These forecasts spend the instantaneous grid target as an hourly rate, an approximation; live planner admission still enforces measured grid headroom. Because that limit is instantaneous, a smart task in a home without solar panels never plans a charging or heating level above the grid import target; with solar panels, export can make room for it, so live control decides.

## Permissions

PELS requires the `homey:manager:api` permission to function. This permission grants access to Homey's internal device API (HomeyAPI), which PELS uses to:

1. **Discover devices** – List all devices in your home to find thermostats, water heaters, and other eligible devices
2. **Read device state** – Get current temperatures, power consumption, on/off states, and official EV charging state where available
3. **Control devices** – Set thermostat target temperatures when allowed for that device, turn devices on/off, and pause/resume official EV chargers through `evcharger_charging`

PELS also requests `homey:app:com.gruijter.powerhour`, which lets it read prices from the Power by the Hour app when that price source is selected.

This permission is what lets PELS act on Homey's full device graph the moment a measurement changes — every managed device, every capability, every state. Homey flags it because it is powerful; PELS uses it because that is exactly what whole-home capacity control requires.

---

## Capacity Budget Model

PELS converts the configured peak demand target into an energy allowance for each capacity period. The default is a whole hour, matching Nordic hourly capacity tariffs. A per-home 15-minute option matches quarter-hour peak measurement, used by Belgium's capacity tariff and 15-minute peak tariffs in other markets. A 10 kW cap therefore means 10 kWh per hour or 2.5 kWh per quarter.

### Terminology and Units

Canonical terminology and unit definitions are maintained in the user guide:

- [Getting Started: Terminology and Units](getting-started.md#terminology-and-units)

This technical document uses those same definitions.

### Solar Accounting

When Homey Energy reports solar production, PELS keeps two accounting figures separate. The net grid import drives peak-demand control, daily-budget totals, and billed-usage buckets; negative export is floored at zero for kWh totals. Gross consumption (`net + generation`) is used only where the UI or smart-task reservation needs to understand real managed/background usage before solar production offsets it.

### Peak demand target and safe pace

- **Peak demand target**: The configured average-power ceiling (`limitKw`) for the selected period.
- **Capacity safe pace**: A dynamic run-rate limit derived from the period allowance after the safety margin and the time remaining. PELS starts limiting managed devices when power exceeds this, giving time to react.
- **Manual action needed**: Triggered when PELS projects that the current period will exceed the peak demand target and cannot limit any more devices. The **Peak demand target breach imminent for at least...** trigger fires the same condition only once it has lasted a chosen number of seconds. Diagnostics may still call this `shortfall`.

Overview labels the dynamic power marker **Reduction threshold** and explains which limit or budget sets it. This section describes the capacity side.

### Dynamic Capacity Safe Pace

Rather than simply comparing instantaneous power against your peak demand target, PELS calculates a safe pace that adapts throughout the selected period. Internal code and diagnostics may call this the `softLimit`.

1. **Period allowance after safety margin**: `(peak demand target − margin) × period hours` (for example, 9.8 kWh hourly or 2.45 kWh per quarter)
2. **Used**: Energy already consumed in this period (tracked via power samples)
3. **Remaining**: Budget minus used energy
4. **Time left**: Minutes remaining until the period ends
5. **Burst rate**: Remaining kWh ÷ time left = maximum instantaneous power allowed (on the 15-minute period this is additionally capped at the sustainable rate; see [End-of-Period Drain](#end-of-period-drain) below)

**Example**: If you've used 5 kWh with 30 minutes left in the hour and have a 10 kWh target for that hour:
- Remaining: 10 - 5 = 5 kWh
- Time left: 0.5 hours
- Burst rate: 5 ÷ 0.5 = 10 kW allowed

### End-of-Period Drain

On the hourly period, the last ten minutes bring the house down to the sustainable rate (peak demand target minus safety margin), so the next hour starts at its target rather than over it. At :50 the capacity safe pace is what the house is drawing. It then falls to the sustainable rate at :00, cutting a little at first and the most in the final minutes, and devices are limited one at a time in priority order. In those ten minutes nothing is turned on or stepped up unless the house would still be within the sustainable rate with it, because it would keep running into the next hour. An on/off device cannot run at part power, so when it is next in priority order it is limited as soon as the falling pace passes below the house's draw, which can be early in the window.

A 15-minute quarter is too short to wind down gradually, so it never bursts in the first place: the safe pace never goes above the peak demand target minus the safety margin. Energy you did not use early in a quarter is not spent later in it. The safety margin is your buffer, so size it for your slowest device. The pace still drops below that level after a heavy start, so the quarter's average stays under the peak demand target.

This drain applies only to the capacity controller. The daily budget is a pacing target and has no equivalent period-boundary penalty.

---

## Capacity-period Transitions

When a new capacity period begins:

1. Energy tracking resets (new bucket starts at 0 kWh)
2. The capacity safe pace recalculates with the full period remaining
3. Devices that were limited may become eligible to resume
4. Any exhausted-period state is cleared

PELS handles this automatically—there's no manual intervention needed.

---

## Daily Budget (Soft Constraint)

The daily energy budget is a **soft constraint** that helps pace energy use throughout the day. Compared with peak-demand control:

- **Never triggers manual-action alarms**: If PELS cannot limit enough devices to meet the daily budget, it continues operating without emergency alarms.
- **No period-boundary tightening**: Daily budget pacing is not time-critical, so it does not tighten toward the sustainable rate as a capacity period ends.
- **Combined with the capacity pace**: The planner uses the smallest enabled capacity pace, daily budget pace and grid import target for limiting decisions.
- **Budget exemption is control-only**: Budget-exempt devices are ignored by daily-budget control, but their real usage still appears in reporting and they still count toward grid import and capacity limits.

See [Daily Energy Budget](daily-budget.md) for detailed documentation.

## Daily Budget Weighting Math

Advanced daily-budget tuning (background usage reserve, managed device flexibility, and confidence blending) is documented in:

- [Daily Budget Weighting Math (Advanced)](daily-budget-weights.md)

That document includes the exact formulas used in code and numeric examples for how each parameter changes the plan.

---

## Cooldown Logic

To prevent rapid on/off cycling that could damage equipment or annoy occupants, PELS enforces cooldown periods:

### Limit Cooldown (60 seconds)

- After limiting any device, wait 60 seconds before considering whether devices can resume
- Also applies after detecting overshoot conditions
- Applies to binary starts and increases on running stepped loads alike; the wait starts again when pressure returns or clears
- Recovery also requires sufficient available power, including an extra margin for a recently limited device
- Prevents oscillation when power measurements fluctuate

### Resume Cooldown (base 5 minutes)

- After resuming a device, normally wait 5 minutes before admitting another increase; this also applies to running devices increasing their power level
- The ordinary wait can end early once every recently resumed device has gone from drawing almost nothing to at least half its expected power, and the whole-home meter has reported two new values since it got there, so the second one is known to include it. PELS then checks available power before admitting another increase. A running stepped device that stepped up, such as a charging EV charger given more current, ends it the same way once its draw has risen by half the way to its new level's power, and at least 0.3 kW, or half of one level when the levels are closer than that (a one-phase charger's 1 A is 230 W). The full wait still applies after a setpoint raise on a running device, while any command is waiting for confirmation, or after overshoot or new limiting since the resume
- If a resume is followed by overshoot or new limiting, this cooldown increases to 10 minutes
- When grid import control is off, previously limited devices, whether switched off, stepped down or held at a lower temperature, may resume in a bounded batch (up to three) when fresh measurements show ample available power
- A running stepped device can jump several levels in one increase. The first increase in a pass may use all the power available under the active limits, including its buffer. A later increase in the same batch must fit within half the available power, counting earlier admissions. With grid import control on, only one device can increase per pass. When no enabled power limit applies to a device, one increase per pass may jump straight to the highest level. This also applies to a device excluded from the daily budget when grid import and capacity limits are off
- While the cooldown applies, every held device waits; the one that resumes first (turned-off devices before stepped increases before thermostat raises, by priority within each) shows the countdown and the rest show that other devices are ahead
- Allows slow-starting devices time to draw power before another increase is admitted

### Available-Power Flow Card Cooldowns

- The **"Is there available power for device?"** Flow condition checks available power for the selected device
- The card respects recent same-device PELS limit/resume cooldowns: it stays `false` for 60 seconds after PELS limits that device and for 5 minutes after PELS resumes it
- Repeated failed re-activations on the same device also increase the available-power requirement before the card returns `true`
- This is intended to absorb charger and water-heater step changes without forcing users to build manual hysteresis ladders in Homey flows

### Why These Timers Matter

Power measurements have inherent latency and variance. A heater turning on takes time to ramp up and be reflected in meter readings. Without cooldowns, PELS might see available power, resume a device, then immediately see overshoot before the measurement stabilizes.

---

## Priority Swapping

When a high-priority device is off and there isn't enough available power to resume it, PELS can make room by limiting lower-priority devices that are currently on:

1. Find the off device with the highest priority (lowest number)
2. Calculate how much available power is needed to resume it
3. Look for ON devices with lower priority (higher numbers)
4. If limiting those lower-priority devices would free enough power, do the swap
5. The lower-priority devices are tracked and will not resume until the high-priority device is back on

A device with power steps, such as a charger, is lowered to the gentlest step that frees enough instead of being turned off. While PELS waits for the device it made room for to start, a device ranked above that one can lower the stepped device further, or turn it off; it then stays there until both have started.

**Example**: Your kid's room heater (priority 1) is off, bathroom heater (priority 3) is on. If there's not enough available power for both, PELS will turn off the bathroom to heat the kid's room.

---

## Brief Power Spikes and Slow Devices

PELS can leave devices running through a brief rise above safe pace. With
Peak demand target enabled, it funds this waiting from half the selected period's
safety margin. The consumption projection must leave the other half available
for device response.
A 0.2 kW safety margin provides a 100 Wh waiting allowance in an hour, or
25 Wh in a quarter-hour. Waiting also requires enough room below the peak demand target
on the current consumption projection; a safety margin already being used by
that projection cannot be spent again.

PELS reassesses on whole-home readings. Each pressure episode has a 60-second
deadline, and subsequent spikes share the same period allowance. A late reading
charges the whole waiting interval. After a restart, additional capacity waiting
begins with the next observed capacity period. With Peak demand target disabled,
daily-budget pressure uses the bounded wait without a capacity allowance.

Grid import pressure and a projected peak demand target overshoot receive an immediate
response. Lowering a heat pump's target requests less heating; PELS continues
to read its electrical draw separately. When immediate electrical reductions
are needed, it continues through the priority order to devices that can provide
them. Resuming a limited temperature device keeps the shared power admission
and pacing rules, including when the device also has an on/off control.

## Limiting Order

When power exceeds the safe pace, devices are limited in priority order:

1. **Lowest priority first** (highest number): Priority 5 is limited before priority 3
2. **Multiple devices per plan**: PELS may limit more than one device in a single plan to cover the overshoot; actions are still throttled per device
3. **Respect cooldowns**: No rapid toggling
4. **Resume grace**: Recently resumed devices are protected from being limited again for ~3 minutes unless overshoot is severe (>= 0.5 kW)
5. **Optional minimum temperature**: A device can be configured to drop to a minimum setpoint instead of turning fully off. Devices already at that temperature are skipped.

---

## Resume Order

When available power returns:

1. **Highest priority first** (lowest number): Priority 1 resumes before priority 3
2. **One device per cycle while grid import control is on**: Wait for power measurement after each resume; otherwise a bounded batch of up to three (see [Resume Cooldown](#resume-cooldown-base-5-minutes))
3. **Hysteresis buffer**: Require extra available power beyond the device's power draw to prevent immediate limiting. The buffer scales with the device: 10% of its draw plus 0.1 kW, bounded to 0.2–0.6 kW.
4. **Delayed restart after failed activation**: Devices that are resumed and then quickly need to be limited again require increasingly more available power before the next resume attempt
5. **Respect swap targets**: If a lower-priority device was limited for a higher-priority device, the high-priority one must resume first
6. **Wait for the previous resume to be confirmed**: While another device has not yet confirmed that it turned on or stepped up, no device is turned on, stepped up or given its temperature back

For EV chargers, resume is only attempted while the charger can actually be driven. A charger that is unplugged, discharging, reported unavailable by Homey, or still inside PELS's retry wait after a command that never landed is marked `inactive` instead of limited. This keeps capacity suppression distinct from device unavailability. (A charger that does not report a usable EV charging state at all is not marked `inactive` — it is dropped from the device list entirely, because the state is a capability contract.)

---

## Home Battery

For physical power limits, PELS first considers reductions to grid charging and
available battery discharge. Spare-solar charging keeps its place in the mode's
priority list. PELS uses the [Limiting Order](#limiting-order) for any remaining
need, and keeps a small import margin when sizing battery discharge. When only
daily budget pace binds, the battery's turn can reduce charging down to idle.
Scheduled discharge follows the continuous battery plan.

- **Credit while the battery settles.** A battery needs a moment to follow a new setpoint. For up to **30 seconds** after PELS caps a charge or raises a discharge, the relief it asked for counts as already delivered, so PELS does not limit extra devices for power that is on its way.
- **No credit for a battery that does not follow.** Once those 30 seconds pass, a limit the battery has not followed counts for nothing: PELS stops asking it for more and limits the next devices as it would without a battery. PELS stops commanding a battery that keeps ignoring it and tries again later. An empty battery delivers nothing, so PELS moves on in the same way.
- **Resuming after a limit.** The battery resumes in priority order under the normal cooldown, meter-settling and available-power checks. It steps its discharge down first, and the power it is still supplying stays reserved. PELS then resumes managed battery operation.
- **Restart record.** PELS records which batteries it drives. After a restart, PELS can reuse a compatible recorded claim when meter readings resume. 
- **Let PELS control this battery** (a load's **Power-limit control**). On once **Managed by PELS** is on, unless you turn it off. Off, PELS never takes the battery over: it is no limiting candidate and no surplus consumer, PELS stops commanding it at once, and its charge counts as household load. Its discharge still stays out of the solar surplus, and while **Managed by PELS** is on PELS still reads it and shows it on the Overview. The **Enable/Disable power-limit control for device** Flow cards set it like any device's.

Grid charging counts toward the peak demand target and the daily budget like any load. On a meter outage with a limit on, the one-time fail-closed pass sets the battery to 0 W instead of raising its discharge. Simulation mode stops PELS commanding batteries.

---

## Power Estimation

PELS needs to estimate how much power a device will draw when turned on. One ordered ladder decides it, and it always produces a number — there is no "unknown" left for a consumer to interpret:

1. **Flow figure**: a figure set by the legacy **Set expected power for device** Flow card. It is an instruction, so it wins outright, including over a higher measured reading and over `settings.load`. Stepped loads use their configured power per step, and the Flow card rejects them. A figure typed in **Power when running** ranks the same, for a device without on/off control that has a power reading, such as a metered thermostat PELS has not yet seen run at full power. On an on/off device a typed figure is not used: its power comes from its reading, or it is a last-resort relay (see [Configuration → Last-resort control](/configuration#last-resort) for how a typed figure carries over).
2. **`settings.load` (legacy/custom app setting)**: If present and > 0, use it as expected power
3. **Measured peak**: Highest draw PELS has observed more than twice, from `measure_power`/`meter_power` (and the Homey Energy figure for a device without its own power capability: the live report's `values.W`, or the device's own `energyObj.W` for a device in a room, which the live report lists only inside its zone's total). A Homey Energy figure that comes only from the device's Energy settings with `energy_value_on` at 0 (no positive on/off delta either) is not a reading: Homey cannot clear those fields, so 0 is how an owner says the draw is unknown, and the device is unmetered for power limiting and last-resort control. Kept on a 30-day rolling window and remembered across restarts: a device that keeps reaching its peak holds it, while a one-off spike that never repeats ages out and the next reading takes over. One or two readings above the peak are not learned: PELS takes the third-highest of the device's last ten readings, counting a reading when the reported value has changed, so a device has a measured peak after its third reading. A device's live `measure_power` reports count as readings too, so a device PELS turns off seconds after it starts, such as a start/stop charger larger than the headroom, still learns its peak. When PELS turns a device off on its own and the home meter falls by its reading to within 15 % a minute later, that reading becomes its measured peak at once, so the same charger learns its draw from the first time PELS stops it. A reading above 25 kW is ignored and a stored peak above it is dropped: no household device draws more than three phases of 32 A.
4. **Device Energy settings (Homey Advanced Settings → Energy)**:
   - Use controllable delta when both are set: `energy_value_on - energy_value_off` (clamped to >= 0)
   - Otherwise use `energy_value_on`
5. **Homey Energy metadata** (`energyObj`/`energy`) when available:
   - Approximation delta: `approximation.usageOn - approximation.usageOff` (clamped to >= 0)
   - Approximation on-state: `approximation.usageOn`
   - Fallback to `W` when the device is not explicitly off
6. **Fallback**: Assume 1 kW when nothing above describes the device — 1.38 kW for an EV charger, the typical single-phase charging start. A device card shows no expected draw from this fallback, and a metered device's page says **PELS is learning this device's running power** until it has a measured peak

A declared `settings.load` deliberately outranks the measured peak: it is what the device says about itself. Correct a wrong one in the device's own settings in Homey.

The Flow figure and the learned peak are remembered across restarts.

For devices configured with the built-in **stepped load** control model, resume planning uses the configured per-step **planning power** instead of this generic estimator. In that mode:
- The selected step, measured power, and planning power are intentionally separate values.
- `measure_power = 0` does **not** imply the device is set to `off`; it only means the device is not drawing right now.
- The **Set expected power for device** Flow action is rejected for stepped-load devices.
- Capacity limiting reads the device's **What PELS does when limiting this device** setting (under **Power**) as the *limit* it may go down to — `Turn off` means "as far as off", `Set to step` means "as far as the lowest active step". PELS goes only as deep as the shortfall requires, so a device set to `Turn off` is often left running at a lower step rather than switched off.
- Step resume starts at the lowest active step and only climbs toward the highest step when available power and budget allow it.
- PELS expects vendor-specific flows to report the selected step back through **Report stepped load for [device] as [step]** or **Report stepped load for [device] matching [power]** unless the device exposes that state generically.
- For supported stepped-load devices (such as compatible water heaters and supported EV chargers), **built-in device control** lets PELS set the level directly instead of routing through your own Flow cards, and is on by default. PELS automatically leaves it off, with a notice on the device, when it detects a Homey Flow already writing that device's level, so the existing setup keeps working. The two would override each other, so built-in control cannot be turned on while that Flow exists, and an earlier choice to turn it on is paused until the Flow is gone. To switch, turn off only the conflicting Flow action, select **Check again**, then enable built-in device control in the device's **Setup** section.

For standard Homey EV charging control, PELS uses `evcharger_charging` and `evcharger_charging_state`. PELS also recognises specific charger integrations with their own switches, current limits or power settings. With built-in Easee control, PELS pauses at 0 A and resumes at the active minimum for the car or charger (6 A by default). See [Configure an EV Charger](/ev-charger#charging-current-setup) for the control method for your charger.

PELS combines the estimate with measured power on every cycle, so the actual control loop is anchored in reality:
- Raises running stepped loads directly to the highest level that fits the allowance above, or the highest level when every power limit is off; otherwise it considers the next level using ordinary admission. Grid import control keeps increases to one level at a time. The resume cooldown, including its measurement-based early exit, follows each increase
- An EV charger on a 1-phase or 3-phase amp preset may use every level up to the top of its charging range (32 A when no charging current limits are saved) until the charger refuses a level. The charger refuses a level when it still reports a lower one once the command has settled, and PELS keeps the reported level; a charger that reports the requested level later after all gets back the level it had. After a refusal, the level above is tried again after 15, 30, then 60 minutes, one level at a time. Plugging a car in makes the next try due at once
- On a charger that reports its phase currents, PELS also learns the limit a car keeps, from the charger's readings. A car takes its offer in full when its highest phase draws at least 85 % of it, or no more than 1.3 A less than it. A car that draws less than that, once its draw has stopped climbing, is offered the highest level of its range it takes in full; a car whose draw takes no level of its range in full is held at the lowest level of its range, with nothing saved, until it takes that level in full or follows that lowering. While the latest reading shows a car taking less than its offer in full, PELS does not step it up, unless it has followed a change of its offer. Its one way up is a try of the level above, on spare power only (steps up to its saved limit are ordinary): above a hold at the lowest level at once when the hold began there, else after 15, 30, then 60 minutes; a car that takes the try in full ends its hold, and one whose draw follows the raise takes a share of any offer. A car whose draw follows that lowering takes a share of any offer, and gets the top of its range back. A car whose draw stays has found its limit: PELS saves it for the car matched or confirmed on the charger, or for the charger itself when no car is, and holds that car's offer to it, never below the active minimum. The level above the limit is tried again, on spare power only, after 15, 30, then 60 minutes, and at once at every plug-in; a car that takes it loses the limit, and every level above that limit stays a try on spare power for the rest of the connection. Chargers that share one installation's current are not judged, and a limit saved for one car does not bound the installation. A charger that reports no phase currents is judged on its reported level alone
- Waits for the next measurement before considering another resume
- Adds a hysteresis buffer so a restart never relies on a single estimate alone

For limiting decisions, devices reporting `measure_power = 0` are treated as non-contributing and are skipped rather than falling back to expected power.

For stepped-load devices, limiting relief is computed conservatively from **live measured power**, while resume/step-up budgeting uses the configured **planning power** of the target step. While any other managed device is still limited, stepped devices are capped at their **lowest non-zero step** — resuming from off to that step is allowed, but climbing higher is blocked until all limited devices have recovered. A boosted device may climb past this cap while only lower-priority devices are limited; while a higher-priority device is limited, it is held at its lowest non-zero step like any other.

For `meter_power`, PELS computes an average kW from the change in kWh between two readings, divided by the time between those same two readings as the device itself reported them — not by how often PELS happened to look. Devices publish a cumulative meter on their own schedule (a cloud-backed device may update only every few minutes), so pairing their energy with PELS's own refresh interval would overstate the rate by the ratio between the two. Until the device reports a new value there is no new information, so PELS records no reading for that device rather than treating the unchanged counter as a measured 0 kW. If the counter decreases (reset/rollover), the delta is ignored and the baseline is reset.

---

## Per-Device Diagnostics

PELS keeps a compact **21-day** rolling diagnostics history per managed device. These diagnostics are shown in the settings UI device detail panel and are intended for troubleshooting, not control.

### Unmet Demand vs Starvation

- **Unmet demand** means the device is below the state PELS would prefer right now.
- **Starvation** means that unmet demand stayed unmet because PELS kept blocking the device.
- Starvation is therefore a **subset** of unmet demand.

For temperature devices, unmet demand means the desired target exceeds the currently applied target by at least **0.5 C**. For binary on/off devices, unmet demand means the device is off while PELS would otherwise want it on.

### Starvation Cause Split

Blocked unmet-demand time is split into:

- **Blocked by available power**: insufficient available power under the current active safe pace. This includes cases where the daily budget lowers the effective pace.
- **Blocked by cooldown/delayed restart**: global resume cooldown, limit cooldown, resume throttling, or per-device failed-activation delay.

### EV Scope

EV chargers are measured for unmet demand and starvation when **Charge to a battery level** is on and the car's battery level is known; a charger counts as held back only while the car is below that target and PELS keeps it from charging. A charger PELS runs at a lower current is not held back. Without a target or a known level it is not measured. EV Smart tasks do know the target SoC and ready-by time, but those belong to the Smart task status and history surfaces, not to per-device starvation diagnostics. See [Deadline Charging With State of Charge](/how-to-deadline-charging-soc) for the user setup.

EV chargers are still included in:

- **Hysteresis metrics** such as internal `shed -> restore` and `restore -> setback` cycles
- **Penalty metrics** such as penalty bump count, current penalty level, and max penalty level seen

### Hysteresis And Penalty Metrics

PELS tracks:

- Limit count and resume count
- Average `shed -> restore` duration
- Average, shortest, and longest `restore -> setback` duration
- Failed activation count and stable activation count
- Penalty bump count, current penalty level, and max penalty level seen in the window

### Debug Logging

The debug logging topic **`diagnostics`** emits diagnostics-specific logs. It is separate from the plan topic and is meant for validating this feature without enabling broad planner logs.

When enabled, it logs:

- persisted diagnostics load, repair, and prune actions
- throttled persistence flushes
- skipped attribution after long observation gaps
- unmet-demand start/end transitions
- block-cause changes between `headroom`, `cooldown_backoff`, and `not_blocked`
- limit/resume cycle completions
- activation attempt lifecycle transitions and penalty changes

---

## Power Usage Data Retention

PELS tracks power consumption over time using a tiered retention system:

### Hourly Data (32 days)
Full-resolution hourly buckets are kept for the last 32 days, which always covers the current calendar month. Each bucket contains total energy consumed and the number of samples.

### Daily Summaries (365 days)
Older hourly data is automatically aggregated into daily summaries showing average consumption per hour.

### Hourly Patterns (permanent)
A 24×7 grid (hour of day × day of week) maintains running averages of your usage patterns. This helps identify when you typically use the most power.

Aggregation happens automatically when power data is saved—you don't need to manage this manually.

---

## How PELS Drives Devices

### Supported Devices

PELS manages any Homey device that exposes the capabilities the planner needs:

- **Power support**: a way to report power (`measure_power`/`meter_power`, device Energy settings, Homey Energy metadata, or Homey live `values.W`). Limiting the device waits for its first actual reading. A `settings.load` value refines the *expected* power estimate, but it is not on its own enough to make a device manageable — PELS needs something that reports what the device is actually drawing.
- **Price-only temperature devices**: `target_temperature` + `measure_temperature` is enough for mode and price-based control, even without a power estimate.
- **On/off devices**: `onoff` plus a usable power-estimate path.

Supporting a device and limiting it are two different things. Energy settings and Homey's Energy metadata are enough for PELS to support a device and keep your choices for it. To limit or resume a device for power, PELS needs the device's own power reading: its `measure_power`, a `meter_power` that is moving, or the live value Homey Energy reports for it. Until that reading arrives:

- a temperature device still follows its mode targets and price shift, but PELS does not limit it for power and does not count its draw as managed usage;
- any other device waits, and PELS starts limiting it once its first reading arrives.

Open **Settings → Devices** to enable **Managed by PELS** and **Power-limit control** for each device you want PELS to limit. Check that PELS receives the device's actual draw. If a metering socket measures the device, choose it as the device's power source under **Power** ([Measure a device with a metering socket](/configuration#metering-socket)). If the device's own app provides control and a sub-meter that is not a socket measures its power, see [Limit a temperature device through a virtual thermostat](/how-to-virtual-thermostat-power) or [Combine custom device control with an external power meter](/how-to-virtual-dishwasher-power).

For a temperature device that another app or Flow controls, set **When the temperature changes outside PELS** to **Keep the new temperature**. The choice covers one thing: the device's temperature target. PELS continues reading and displaying its measured temperature and target, but does not change the target for modes, prices, Smart tasks, boosts, or power limiting. Every other control the device exposes still works: PELS can turn it off and on, and a device with power levels is still lowered a level at a time rather than only switched off.

### Limited temperature for a heating and cooling device

When PELS limits a device by setpoint, **Limited temperature** is the target it sends: a heater normally set to 21 °C receives a target of 16 °C while limited, until power allows it back up. The device’s own controller decides whether to heat at that target. This setting changes the target, not the measured temperature.

For a device without on/off or power levels, the heating limit starts at the
lowest target temperature the device accepts, and the **Limited temperature**
field shows that value. Enter a higher number to keep the device warmer while it
is limited; the same limit applies in every mode. Clearing the field puts it back
at the minimum. If the device reports no minimum, PELS uses 10 °C, or 16 °C for
air-treatment devices.

A reversible unit — an air conditioner or a heat pump that also cools — has two stories. While it is heating, the same floor applies. While it is cooling, a floor is the wrong thing to hand it: setting a cooling unit *down* to 16 °C makes it work harder, which is the opposite of limiting. So a device that reports its own heating/cooling mode gets a second setting, **Limited temperature when cooling**, and that one is a ceiling: the point the room may rise to while the device is limited.

PELS reads which way the device is running from the device itself (its `thermostat_mode` capability) and applies the matching limit. A device that does not report a mode — a water heater, a radiator, floor heating — is treated as heating and only ever has the one limit.

Smart tasks measure temperature progress in the same direction: with an explicit cooling mode, the room must cool to reach its target; heating devices move toward the target as they warm. A device that does not report a mode, or reports `auto`, is treated as heating.

Caveats, in the order they tend to matter:

- **The cooling limit starts at 28 °C.** PELS fills it in alongside the heating limit, so a reversible unit is limited from its first peak rather than left running; change it to suit the room. It is used only while the device reports that it is cooling.
- **A limit on the wrong side of the target is not applied.** If the limited temperature would make the device work harder — a heating limit above its current target, or a cooling limit below it — PELS leaves that device's setpoint alone and limits other devices instead. A mode target can move past a limit that was fine when it was set.
- **`auto` mode is treated as heating.** A unit in `auto` may be cooling, but the mode alone cannot say, and PELS does not guess from the room temperature: the guess would flip every time the setpoint moved. A unit in `auto` that is actually cooling can be made to work *harder* by a heating limit, so do not leave limiting by temperature on for it: set its mode explicitly — cooling for the summer, heating for the winter — or have PELS limit it without changing its temperature, by turning it off or stepping it down instead.
- **Both limits stay in force under "Save as current mode target".** That policy switches off the price and solar offsets, not power limiting. If the device's temperature is changed outside PELS *while PELS is limiting its temperature*, that change is not saved as the mode's target — it is treated like any other outside change, and PELS brings the device back to its limit. The same applies while a Smart task controls the device: a change made outside PELS is not saved. A change made at any other time — including while PELS has the device turned off — is saved as usual.
- **"Keep the new temperature" still means no setpoint writes at all.** PELS limits such a device only by turning it off, or by stepping it down if it has power levels. Such a device cannot take a Smart task.

### Available-Power Check For Devices With Power-Limit Control

The **"Is there available power for device?"** Flow condition answers "Can this device safely draw another _X_ kW right now?" for chargers, water heaters, and any other power-limit-controlled load. It evaluates:

- Current available power (safe pace minus current load) plus the device's own measured draw, which is credited back because it is already inside the whole-home reading
- The kW you enter in the card, raised by any failed-activation penalty
- Same-device cooldown after recent PELS limit/resume events

### Thermostats and Water Heaters

PELS is purpose-built for devices with thermal mass — rooms, tanks, floor loops — where short pauses do not move the temperature. That is exactly the load profile that dominates a winter peak hour, which is why PELS makes the biggest difference here.

| Homey app | PELS control |
| --- | --- |
| Thermia Heat Pump (local Modbus) | Adjusts the heating setpoint. Power-limit control uses a power reading from the heat pump or a meter. The Thermia app can receive both indoor temperature and power through Flow. |
| Thermia Online | Adjusts the heating setpoint through standard thermostat control. |

PELS keeps a managed Thermia Heat Pump switched on: when its main switch reads off, PELS switches it back on. PELS limits heating only through the setpoint and never switches the heat pump off.

### Power Meter Behavior

PELS reacts to your power meter in real time. With a fast, steady meter you can run tight safety margins; with a slower meter, widen the margin and PELS will pace accordingly.

A whole-home reading is what drives every planning cycle, so PELS is deliberate about what a gap in readings means. A reading counts as current for 60 seconds; beyond that the last good reading carries forward and PELS keeps acting on the decision it already made. A missing reading is never read as zero, because zero is a more favourable number than anything PELS has actually measured.

If readings stop for **12 minutes**, PELS stops trusting that decision. What it does then depends on whether a limit relies on the meter: Peak demand target, Grid import limit, main fuse protection or a daily budget.

With one of them on, PELS fails closed. It runs one final planning pass that limits every managed device to its floor: stepped devices drop to their lowest step, thermostats and water heaters go to their limited setpoint, and on/off loads turn off. Planning then pauses until a new reading arrives, and nothing resumes while the meter is silent, because resuming safely means knowing the current draw. When a new reading arrives, the next cycle plans normally and devices resume in priority order under the usual resume cooldown. Under Simulation mode the pass is computed and reported but never actuated, and it does not pause planning.

With none of them on, a missing reading cannot push the house over anything, so PELS leaves every managed device as it is: a device that is on stays on at its setpoint and step, and one that is off stays off. Only what needs a measurement changes: solar-surplus loads pause, home batteries are handed back, and solar curtailment is lifted. Planning then pauses until a new reading arrives, and the device cards read *Waiting for a new power reading*. Turning a limit on while readings are still missing makes PELS limit every device at once, as above; turning every limit off while devices are limited leaves them limited until readings return.

A meter that keeps reporting exactly the same number can count as stopped too, when the home's own devices show it should have moved. PELS compares the whole-home reading with the managed devices that report their power (W); a device that reports only the energy it has used (kWh) does not count, because that figure trails behind. If their combined draw moves by a kilowatt or more (or a quarter of the meter's value, on a home drawing more) and stays there while the whole-home reading keeps exactly the same value, the no-readings banner appears after two minutes, and after ten minutes PELS treats the meter as stopped from the moment the reading took that value, so a meter that has held that value for more than twelve minutes gets the fail-closed pass at once. That is a meter that has stopped updating, for example a HAN/P1 reader that lost contact with the electricity meter while its app keeps showing the last value. If the draw comes back before the ten minutes are up, the warning clears. Device readings get ten minutes to settle after the whole-home reading changes, because some devices report later than the meter does. A steady reading on its own is never treated as stopped (Homey reports a value only when it changes, and some meters only past a threshold), and nor is exactly 0 W, which a meter that cannot show export reports for as long as the home exports. A meter seen holding one value for twenty minutes and then moving on reports only on change, so for the next day its steady readings are not checked this way at all. Nor are they while a home battery, or a solar inverter that is producing, is connected to Homey: either can cover a device switching on and keep the grid reading still. A restart keeps a meter already treated as stopped, but a warning starts over. The stretch a suspect meter covered is marked unreliable in the usage history once it moves again.

When PELS takes no readings for more than a minute (it was restarted or updated, say), the usage history for that stretch comes from the meter's own import counter (`meter_power.imported`, kWh) where the whole-home meter has one: the counter's step across the gap is what the home imported, and a gap inside one hour leaves that hour complete. PELS keeps checking the counter against its own readings while it runs, and fills a gap from it only when the counter agreed with them before the gap and its step across the gap is not negative and no more than the home can draw. The counter covers the gap up to when the meter last changed it. The rest of the gap, and any gap the counter cannot vouch for (a Flow-reported home, a meter without the counter, a counter that went backwards or jumped), is filled from the last reading before it. A gap that crosses an hour, or lasts longer than one, is marked unreliable in the usage history even when the counter gave its total, because the counter does not say how that total split between the hours; the counter's total is still what those hours record. The energy recovered from the counter counts as background usage.

A home whose meter has never reported at all is a different case: PELS builds no plan and leaves every device exactly as it is.

### Device Response Time

Heaters and chargers on local protocols respond within seconds; cloud-mediated device apps can take longer to acknowledge. Either way, PELS waits a cooldown cycle for the meter reading to settle before the next move, so every decision is grounded in a measurement that already reflects the previous action.

### Capacity-period enforcement

PELS enforces the peak demand target on the selected **capacity period**: a clock hour for hourly tariffs or an aligned 15-minute quarter for quarter-hour peak tariffs. In hourly mode, the period-end drain brings the safe pace down to the sustainable rate over the last ten minutes of the hour. In 15-minute mode the safe pace never rises above that rate. Either way the house enters the next period at that steady rate. With an hourly period, an on/off device that is bigger than the room it could fill can run for part of the hour: once enough of the hour is unused, PELS starts it and turns it off again when the energy left only covers the rest of the house, with a reserve, and always before the last ten minutes. The peak demand target keeps its full safety margin while it runs.

### Local Control

PELS controls devices through Homey's local API where it's available — no cloud round-trip on the PELS side of the control path. Device apps that bridge to the cloud add their own latency on top.

## Smart task scheduling

Charging, temperature and energy Smart tasks follow the electricity-price source's actual periods.
With 15-minute prices, PELS can choose individual quarters within an hour; hourly prices retain
hourly scheduling. Each scheduled interval has explicit start and end times, including a partial
first period or a ready-by time between price boundaries. This scheduling resolution is independent
of the **Averaging period** used to enforce the peak demand target.

The schedule is normally reconsidered once per hour at the existing `:58` settle, with the existing
initial-planning and explicit-change paths. Between settles, each whole-home meter reading uses
the saved interval covering the current time. Crossing a quarter boundary changes which interval
is active on the next meter-driven plan; it does not trigger another schedule calculation or add a
separate control timer. Normal power limits, priorities, cooldowns and task-completion rules apply.

Daily-budget learning and its allocations remain hourly. Smart tasks receive the share of each
hour's background usage and managed-device allowance that overlaps their interval: a full quarter
receives one quarter of the hourly allowance. Higher-priority task reservations are subtracted
only where their time spans overlap.

Scheduling uses the price after the configured solar and export adjustments. Cost estimates and
recorded task costs use the import price. Metered energy is integrated across each actual price
boundary; missing prices leave the energy recorded and the total cost unavailable. A restart
keeps previously recorded energy and cost and starts measuring again when observations resume.
Old history keeps its recorded hourly costs.

The **Smart task schedule changed** Flow trigger compares total scheduled duration. Its
`planned_hours` tag includes fractions, so two 15-minute periods count as `0.5` hours. Changes to
energy alone or to the chosen periods without changing total duration stay quiet. The
**Current price is one of today's lowest** and **Current price is one of the lowest before a time**
Flow cards continue to compare hourly prices.

## Pricing Model

PELS supports five price schemes:

- **Norway** (spot + grid tariff + taxes/fees + support/adjustment)
- **Sweden** (spot price for your price area from Elpriset just nu, with VAT and your supplier markup, and an optional grid tariff from the Eltariff catalogue)
- **Homey Energy** (values as provided by Homey)
- **Flow tag** (values as provided by flows)
- **Power by the Hour** (prices read from the Power by the Hour app)

### Norway Price Scheme

PELS stores spot prices as øre/kWh **ex VAT** from hvakosterstrommen.no. Norway hourly totals are computed from:

- Spot price (spotpris)
- Grid tariff energy component (nettleie) ex VAT, including the Enova fee (enovaavgift)
- Provider surcharge (incl. VAT in settings; converted to ex VAT internally)
- Consumption tax (elavgift)
- VAT (mva) where applicable
- Either electricity support (strømstøtte) or Norgespris adjustment, depending on the selected Norway pricing model

The grid tariff comes from [Fri Nettleie](https://github.com/kraftsystemet/fri-nettleie) for every grid company: PELS fetches the company's tariff file at each tariff refresh and prices each day on the tariff period valid that day, so an announced change applies from its own date. Fri Nettleie's rates leave out every tax, so PELS adds the 1 øre/kWh Enova fee. PELS saves the file each time it fetches it. When the file cannot be fetched, PELS keeps the tariff it stored while that covers today; otherwise it prices each day on the saved file, on that day's own day type and period. With no file saved yet, as on a new install, prices leave out the grid tariff until a fetch succeeds. When a change of grid company cannot fetch the new company's file, PELS clears the previous company's tariff. The app bundles only which file holds each grid company's tariff (`lib/price/friNettleieFiles.generated.ts`, from `npm run build:fri-nettleie-files`), matched through the company's Elhub GLNs; a few merged grid companies map to their successor's file. `npm run release -- start` runs `npm run check:grid-tariffs` and stops when that map differs from what Fri Nettleie publishes, a file does not read, or a listed grid company gets no tariff.

Calculation summary:

- `totalExVat = spot + gridTariff + providerSurchargeExVat + consumptionTax`

Norway pricing models:

- **Strømstøtte**:
  - `electricitySupportExVat = max(0, spotPriceExVat - threshold) * coverage`
  - `totalPrice = totalExVat * vatMultiplier - electricitySupportExVat * vatMultiplier`
- **Norgespris**:
  - `spotPriceIncVat = spotPriceExVat * vatMultiplier`
  - `eligibleShare = min(1, remainingMonthlyCapKwh / hourlyUsageEstimateKwh)` (or `0` if cap is exhausted)
  - `norgesprisAdjustment = (norgesprisTargetIncVat - spotPriceIncVat) * eligibleShare`
  - `totalPrice = totalExVat * vatMultiplier + norgesprisAdjustment`

Norgespris cap behavior:

- Target is 40 øre/kWh ex. VAT through 2026 and 45 øre/kWh from 1 January 2027 (50 / 56.25 øre incl. VAT where VAT applies).
- Monthly cap is fixed by tariff group: 5000 kWh for `Husholdning`, 1000 kWh for `Hytter og fritidshus`.
- Cap tracking is month-based and resets at calendar month boundaries.
- Cap is consumed in chronological order for current/future hours in the loaded price window.
- `hourlyUsageEstimateKwh` is the month's average hourly usage so far: usage this month divided by the hours elapsed since the month began. Before the month has any usage it is 1 kWh.
- The month's usage and that estimate are taken once per hour and held until the next hour, a new spot series, or a change of tariff group or pricing model. Within an hour, the prices and price level of every hour do not move with the meter, and plan building, the price level Flow and the price view read the same values.
- Past hours in the same price window do not consume current cap.

All component rates are treated as ex VAT, and VAT is applied once after summing the components.

Current policy values:

- Electricity support threshold: 77 øre/kWh ex. VAT through 2026 and 79 øre/kWh from 1 January 2027 (96.25 / 98.75 incl. VAT where VAT applies)
- Electricity support coverage: 90% above the threshold
- Standard consumption tax: 7.13 øre/kWh in 2026 and 7.32 øre/kWh from 1 January 2027. Exempt homes pay none (see Regional rules).
- Enova fee remains 1 øre/kWh: PELS adds it to Fri Nettleie rates.

Regional rules:

- VAT is 25% by default, but price area NO4 is VAT-exempt.
- Households and cabins in Finnmark and in Karlsøy, Kvænangen, Kåfjord, Lyngen, Nordreisa, Skjervøy and Storfjord in Troms pay no consumption tax. Finnmark follows from the county. In Troms, PELS looks up the municipality at the Homey's location once, as part of its grid tariff refresh (at startup, every three hours, and when the county or grid company changes), and saves it. Until then it prices on the standard rate, which the rest of Troms pays.

### Homey, Flow and Power by the Hour price schemes

Homey Energy pricing, Flow tag pricing (any provider) and Power by the Hour pricing store prices exactly as supplied and feed them straight into the planner. PELS treats the source's numbers as authoritative, so adding a new region is a configuration choice in Homey, not a code change in PELS.

The Power by the Hour source reads that app directly over Homey's app-to-app API (`GET /prices` on `com.gruijter.powerhour` from its 9.0, and `GET /dap-prices` on 8.10 to 8.x), so no flow is needed. It offers every electricity price device the app has paired — hourly and quarter-hourly alike — and the owner picks the one that prices their home when there is more than one. The prices are that app's own: the spot price for its bidding zone with whatever markups the owner configured there, and **no grid tariff** unless they added it themselves as a fixed or time-of-day markup. Gas and water price devices are not offered; they price per m³ and would be meaningless to the planner.

Each slot also carries the app's feed-in price, after the export markups the owner set on that device (equal to the import price when they set none). PELS stores it with the period, and when the owner chooses **Power by the Hour** as the export price source it is the period's export price, in place of PELS's own export model, exactly as Homey's export terms are on the Homey Energy source.

Two consequences of the app publishing only the current period onwards:

- Today's stored day is **merged into**, never replaced, so hours already read are kept as the day goes on. A home that switches to this source mid-afternoon simply has no prices for that morning — PELS does not invent them.
- Switching to a different price device **drops** the days built from the previous one, because two devices are two bidding zones and a day half-priced in each is not a series anything can read.
