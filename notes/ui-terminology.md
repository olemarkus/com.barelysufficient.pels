# UI Terminology Guide

Canonical user-facing vocabulary for PELS. Follow it in UI labels, help text, status strings, and docs. Internal code identifiers (planners, tests, logs) keep their existing names.

## Grid import limit and optional capacity control

**Peak demand target** concerns average grid import over a fixed hour or
15-minute period. Group the switch with **Averaging period**, **Target** (in kW)
and **Safety margin**. Connect the setting to tariffs based on measured peaks.
**Grid import limit** applies to the latest net import reading. **Main fuse**
uses the connection's current or subscribed power. Setup calls the step
**Limits** because the owner can choose which controls apply to their home.

On **Power now**, show the whole-home ceiling by what sets it: **Main fuse N kW**
when the main fuse total is lower than the Grid import limit or no Grid import
limit is on, and **Grid import limit N kW** when the Grid import limit sets it or
equals the fuse total. When grid control binds, the subline names that limit and
the reduction threshold, and the hero's info tooltip names it the same way. Use **Grid import pressure** for the warning chip. For capacity and
daily pacing, say where PELS starts reducing loads and what sets that level. If no axis is enabled, show **Power limits off**. Hide
capacity energy projections when capacity control is off; keep historical usage
and peak measurements. The Available-power widget keeps **Safe pace now** for the
binding rate across all sources; without a limit it shows **Power limits off**,
not a missing-data message. Device reason lines still state the device's need rather
than repeating a house-level ceiling.

When import is above the grid target, the Overview decision sentence leads with
**Grid import is high.** It then says what PELS is doing (`Easing devices off.`,
or `N devices would be eased off.` in simulation). Once nothing is left to ease
off it names control-off devices that are still drawing beside the other
appliances (a control-off device is one source of the import, not necessarily
its cause), or tells the owner `Turn off other appliances to stay under your
limit.`
Never say the grid has no power available: the grid is still supplying it. Where a
surface falls back to the shared reason formatter, a grid hold reads `Limited to
keep grid import down`. Like the card's reason line it names no setting, since the
Grid import limit or the Main fuse total can set the ceiling. It never names the
peak demand target.

Copy about a plan that looks ahead names the limit that sets the planning ceiling
(peak demand target minus safety margin, or the whole-home ceiling's target, whichever enabled
limit is lower), never a peak demand target that is switched off. The whole-home ceiling is named
by what sets it, as on **Power now**: the main fuse when its total is lower than the Grid import
limit or none is on, otherwise the grid import limit. With no limit enabled, the copy that blames a
limit does not render. The grid and main fuse variants are:

- Daily budget warning: `Daily budget exceeds what your grid import limit allows`,
  body `… at most N kWh fits under your grid import limit …`, or `… which does not fit
  under your grid import limit in a day.` (`dailyBudgetWarningStrings.ts`);
  `Daily budget exceeds what your main fuse allows`, body `… fits under your main fuse …`.
  A fuse neither delivers nor holds energy, so the copy says what it allows.
- Daily budget field hint: `Recommended up to N kWh, what your grid import limit allows
  in a day.`, or `… what your main fuse allows in a day.` The peak demand target keeps
  `(safe pace × 24h)`.
- Smart-task preview note: `Import is at your grid import limit right now, so the device
  may wait for room before running.`, or `Import is close to your main fuse right now, so the
  device may wait for room before running.` (`planStarvation.ts`, `atPowerLimitNote`).
- Weather card: `Tomorrow may need more than your grid import limit allows`, or `Tomorrow
  may need more than your main fuse allows`, body `… higher than your main fuse allows in a
  day. PELS will reduce flexible loads near the limit …` (`weatherInsightCopy.ts`).
- Budget page "Current limits" card: only the limits that are on. Peak demand target
  shows `Peak demand target`, `Safety margin` and the safe-pace row; Grid import limit
  shows a `Grid import limit N kW` row; Main fuse shows a `Main fuse` row with its size as
  setup Review names it (`3×20 A`, or the subscription in kVA when it was entered in kVA). `Power limits
  off` shows only when none of the three is on.

The settings hint says PELS starts reducing flexible loads when current grid
import approaches the limit. Net import is the measurement, including negative export with solar. The
settings explanation names meter cadence, device response and temporary overshoot,
and says PELS is not a circuit breaker. Do not claim uninterrupted supply.

## Core principle

> User-facing UI should say **what happens**. Advanced docs may explain why the planner does it.

Prefer: `Waiting to resume — 0.8 kW more needed`
Avoid: `restore blocked: insufficient headroom`

Concrete words over jargon: `limited`, not `shed`; `resume`, not `restore`; `available power`, not `headroom`; `safety margin`, not `soft margin`. The migration to this vocabulary is complete in the settings UI — the older terms only survive in internal code identifiers, legacy Homey flow card names (see [`docs/flow-cards.md`](../docs/flow-cards.md)), and raw planner reason strings documented in [`docs/plan-states.md`](../docs/plan-states.md).

## Language across surfaces

PELS UI, widgets, and Flow card labels remain English in every market. Localized store descriptions translate their prose but cite any in-app PELS label in English so owners can find it. Homey's own menu paths use the target language because Homey translates those labels.

## Hero bar vocabulary

The overview hero uses a specific vocabulary to keep the power/energy distinction clear.

| Concept | Label | Avoid |
|---|---|---|
| Current instantaneous draw | **Power now** | Power consumed currently, Current load |
| Dynamic kW threshold (see below) | **Reduction threshold** on the chart. Explain what PELS does in the subline. | PELS limit, Soft limit |
| Fixed user-configured capacity ceiling | **Peak demand target** | Power limit, Grid cap |
| kWh used so far this hour | **Energy used this hour** | Usage now, Consumed |
| kWh allowed for this hour | **Budget this hour** | Hourly energy budget, Hourly target |
| Projected end-of-hour kWh | **Projected this hour** | Estimate, Forecast, Planner result |

The projection is the planner's `capacityPeriodProjection.projectedKWh` (`lib/plan/capacityPeriodProjection.ts`); UI surfaces show it and do not compute it.

In **Simulation mode** nothing is limited, so the measured energy runs ahead of
the period live control would have had. **Energy used this hour** stays the
measured figure, and the line under it gives the period with control on, which
the projection, its marker, the `Projected over target` verdict and the status chip
follow (`withControlOn` on the plan meta; `formatProjectedEnergySubline` in
`planHeroSummary.ts`):

| Concept | Text |
|---|---|
| Line under the energy used, in simulation | `With control on: about 2.40 kWh, projected 2.90 kWh` |
| Projection marker legend, in simulation | `Projected with control on` |

### Time anchors — every projected/budget figure names its window

The same words (`Projected`, `Budget`) describe an **hour** figure on the
Overview hero and a **day** figure on the Budget tab and the Budget-and-Price
widget. A bare `Projected 16.8 kWh` on one surface next to `Projected this
hour 4.4 kWh` on another reads as a contradiction, so every projected/budget
figure carries its time window in the label:

| Window | Anchor | Where |
|---|---|---|
| Current hour | `… this hour` | Overview hero (`Energy used this hour`, `Budget this hour`, `Projected this hour`) |
| Current day | `Projected today` | Budget tab hero headline; Budget-and-Price widget headline (`Projected today 16.8 kWh · 19.60 kr`) |
| Next day | `Planned for tomorrow` | Budget tab hero headline; Budget-and-Price widget headline — "Planned", not "Projected", because there is nothing measured to project from yet |

The widget headline lead is byte-aligned with the Budget tab's
`DAILY_BUDGET_HEADLINE_LABEL_BY_VIEW` (`dailyBudgetHeroStrings.ts`) — the
widget copy imports those constants (`planPriceWidgetCopy.ts`) so the two
surfaces cannot drift.

### Reduction threshold and its sources

The dynamic tick on the power bar shows where PELS starts reacting. It can come
from two constraints, and **the hero names which one, visibly** — on the
Power-now subline, not only in the marker tooltip:

| Source (`meta.softLimitSource`) | Subline clause (`SAFE_PACE_SOURCE_BY_SOURCE`, appended after ` · `) |
|---|---|
| `capacity` | set by this hour's pace |
| `daily` | set by today's budget |

**Capacity and daily pacing have two sources.** There is no "both" pace
source: the producer (`resolveLimitBinding`, `lib/plan/planContext.ts`)
answers `capacity` when those paces coincide within `SOFT_LIMIT_EPSILON`.
Grid import control adds the independent `grid` source, which wins an exact
tie with the grid import target. When every power
constraint is disabled, the source is `null` and the overview states that
limits are off. Neither state claims a settlement-period pace.
(Unrelated to `limitReason` in the home-limits payload, which has a real
union including `grid` and `both`.)

The threshold subline can read `PELS starts reducing loads near 1.9 kW · set by today's budget`,
and the over-pace subline folds the same clause into its existing parenthetical:
`1.5 kW above the reduction threshold (12.0 kW · set by today's budget)`.

This became load-bearing on 2026-08-02, when device cards stopped naming the
binding ceiling (see § "Device cards say what a device needs"). WHICH ceiling
binds is one house-level fact, so the hero states it once and the cards spend
their single line on what each device needs. The hero is therefore the only
place the owner can read it — and a hover tooltip is not a place: the settings
UI runs in a touch WebView where nothing hovers. The clause renders for capacity
and daily pacing. `softLimitSource` also represents grid control and limits
off, which have their own overview framing. Never guess an attribution or
name the peak demand target when it is not binding.

The marker tooltip below keeps the longer explanation for pointer devices.

| Source (`meta.softLimitSource`) | Tooltip (appended after the `Reduction threshold N kW —` stem plus a space, so the body separates with a semicolon, not a second em-dash) |
|---|---|
| `capacity` | the hourly pace sets this marker; PELS starts reacting here (15-minute capacity period: `the quarter-hour pace sets this marker; …`) |
| `daily` | today's budget sets this marker, which may include power allowed beyond today's budget; PELS starts reacting here |

When `daily` is active and the plan supplies a non-zero allowance for devices
outside today's budget, expose the composition below the power bar:
`The reduction threshold includes 7.0 kW for devices allowed beyond today's budget; usage
counted toward today's budget is paced at 5.0 kW.` The marker tooltip uses the
corresponding detailed form:
`Reduction threshold 12.0 kW — today's budget paces counted usage at 5.0 kW, plus
7.0 kW reserved for devices allowed beyond it; PELS starts reacting here.`
Do not call those devices "exempt" in user-facing copy.

The peak demand target is an average over the selected capacity period, not an instantaneous power threshold. Do not put a hard-cap tick on the Power-now gauge. The energy bar renders the cap as its period-equivalent energy value, labelled `Peak demand target this hour N kWh` or `Peak demand target this quarter N kWh` (followed by ` · set by this month's peak` while live control holds this month's peak, `capacity_follow_month_peak`) — the threshold that turns the projection critical, printed in kWh where the judgement is made. Never say "breaker trips": an average-power tariff ceiling cannot prevent them (see § "Peak demand target is a capacity-period ceiling").

While live control holds this month's peak (`hardCapSource: 'month_peak'`), the marker's tooltip ties the number back to the owner's own cap: `Held at 6.4 kW, this month's highest completed quarter. Your peak demand target of 4 kW applies again from the 1st of next month.` On Limits & safety (Main form and each meter area) the same state replaces the safe-pace summary's words: `This month PELS holds 6.4 kW, your highest completed quarter so far. The reduction threshold starts each period at 6.2 kW (that peak minus the safety margin). Your peak demand target of 4 kW applies again from the 1st of next month.` With the switch off and this month's highest completed quarter above the peak demand target, one line under the month's peak readout says `Above your peak demand target. Turn on Follow this month's peak to let devices use it.`; no line in the other states. The switch's helper text is `When this month's highest completed quarter is above the peak demand target, PELS uses that peak, minus the safety margin, until the month ends. Your grid tariff already counts that peak.` Its toasts name the switch: `Follow this month's peak turned on.` / `Follow this month's peak turned off.`, and `Could not save Follow this month's peak.` on failure.

### Safe pace, peak demand target, and safety margin

Keep these three concepts distinct:

| Term | Meaning |
|---|---|
| **Safe pace** | Dynamic planning pace to stay on track. In hourly mode it legitimately rises above the peak demand target late in an under-used hour. In 15-minute mode it never rises above the peak demand target minus the safety margin: unused energy is not saved for later in the quarter (`notes/capacity-periods.md` § "Control rule"). |
| **Peak demand target** | Configured average-power ceiling for the selected hour or quarter-hour period. |
| **Safety margin** | Buffer below the configured capacity/tariff limit. |

Do not use `power limit` as a casual threshold label where it could blur Safe pace vs Peak demand target.

### Hero legend

Two rows under the power bar — the safe-pace tick legend (swatch + label with
value, the only touch-reachable home for this number since tooltips need
hover), then the segment split:

```text
▮ Reduction threshold 6.0 kW
Managed 3.2 kW  ·  Background 2.9 kW
```

The value line should not repeat the time meaning already carried by the label:
use `1.2 kW`, not `1.2 kW now`.

**Split-pair order is Managed → Background everywhere** — the hero legend
above, the Budget hero split bar, the Usage chart legend, and the Budget
hourly-plan chart legend. Legends follow this reading-priority order (the
pair the user scans for first is the part PELS controls), **not** the chart's
bottom-to-top stack order — a legend that mirrors stack order on one surface
and reading order on another flips the pair between adjacent tabs (decided
2026-07, from PR #1806 review).

Marker grammar for read-only meter tracks:

| Marker | Meaning |
|---|---|
| Solid dot | Actual/current value |
| Hollow dot | Projected/forecast value |
| Thin tick (neutral) | Threshold/target |
| Thin tick (warning-toned) | Peak demand target on the energy bar, in the selected capacity period's kWh; on the Power-now gauge, the whole-home ceiling in kW, labelled `Main fuse N kW` or `Grid import limit N kW` by what sets it (an instantaneous limit, so it belongs on that gauge, unlike the peak demand target) |

Overview status chips are hidden when everything is normal. Show short exception chips only:

| Condition | Chip |
|---|---|
| Current power is above the dynamic threshold | `Above reduction threshold` |
| Projected capacity-period energy is above budget | `Above budget` |
| Projected capacity-period energy is above the peak demand target | `Projected over target` |

`Projected over target` is a **trajectory** chip: it fires when the selected capacity
period is on pace to land past its cap energy, never on instantaneous kW above
the cap (see § "Peak demand target is a capacity-period ceiling").

The hero's decision sentence (the named-subject conclusion at the bottom of the
card — ladder in [`notes/overview-hero-spec.md`](overview-hero-spec.md)
§ "Decision sentence") differentiates the above-hard-cap case so it never
overpromises mitigation. The default reads `Projected to exceed the peak demand target this hour.
Easing devices off.` — but the action clause renders only while a
controllable managed device is still drawing (the trajectory alone does not
imply PELS has load left to act on: the hour may have banked the energy with
everything already settled off, where the sentence is just `Projected to exceed the peak demand target this hour.`). Under Simulation mode the action clause is likewise
dropped, because PELS is not acting and must never claim it is. When the
managed shed cascade is exhausted (no
controllable managed device left running to ease off) and a device with
**Power-limit control** turned off is still drawing, the copy switches to the
honest variant: `Managed devices are already eased off. A device with
Power-limit control turned off is still drawing power. Turn its Power-limit
control back on, or turn off other appliances to stay under your limit.` The
device is one source of the remaining draw, not necessarily its cause, the same
framing as the grid sentence. It names the actual
control (never an invented feature name) and the user's real recourses — turning
that device's Power-limit control back on, or other appliances off, **not** raising the peak demand target (see
§ "Peak demand target is a capacity-period ceiling"). **`eased off`** / **`ease off`** is the sanctioned verb for
the hard-cap shed cascade in this decision sentence (it pairs with the default
`Easing devices off.`); reuse it here rather than reaching for a synonym, and
keep the chip/secondary-text language (`Limited`, and the per-device reason
ladder) for the per-device surfaces below.

When the home is quiet and the projection stays below the target minus the
safety margin with complete coverage, the decision says
`On track for the 10.0 kW hourly target.` In simulation it says
`With control on, on track for the 10.0 kW hourly target.` Use the effective
target and the period in force. Phase, grid import, and budget decisions keep
their precedence.

The monthly settings card appears only when it can show a recommendation,
an active choice or related feedback. Use **Monthly capacity recommendation**
for advice and **Monthly peak demand target** while a temporary target is in
force. Keep the return date and action to resume the normal target visible.

## Device state words (Overview cards)

Every Overview device card leads with one bold canonical state word in its
state row. The backend resolves its complete `DeviceStatus` in
`lib/plan/deviceStatusReadModel.ts`, using executor-owned live execution state.
Between plan builds, a charger showing Idle reads Running as soon as it reports
charging with more than 50 W of measured draw. Holds and resume waits keep their own state.
Cards, device detail, and activity logs consume the same presentation:

| State word | Used when |
|---|---|
| **Running** | The device is on, charging, heating, or otherwise active. A target-only device (no on/off axis) reads **Running** by inference. A temperature device, target-only or on, that the plan simply keeps and that is demonstrably satisfied (drawing ~0 kW, temperature at/above the highest known target while heating, at/below the lowest while cooling) resolves **Idle**. A hold or wait reason keeps its own word; a device actually drawing power always reads Running, and the satisfied check never fires against a PELS-lowered setpoint or while a target write is in flight. |
| **Idle** | The device is available and on (or has no binary on/off axis), but currently has nothing to do — including a satisfied thermostat, target-only or on, at/above its target drawing nothing. One off device reads Idle too: a charger PELS holds off at the car's own charge limit, because nothing is being kept from the car. |
| **Off** | Homey explicitly reports the device off—through its binary control or a stepped-load off step—and no higher-priority PELS state below applies. Never infer this from `0.0 kW`, temperature, or target alone. |
| **Limited** | PELS is lowering, pausing, turning off, or making the device wait for power — including a device the planner left inactive because there is no room ("waiting to resume"). Never pair `Idle` with a waiting/hold reason. |
| **Resuming** | PELS has decided to bring the device back and is turning it on, raising its level, or counting down a short restart wait. A device still waiting for power reads **Limited**. |
| **Manual** | The device is managed but PELS has neither power-limit control nor a driven temperature target for it right now. A mode-only thermostat keeps its factual Running/Idle/Off state. A missing or silent metering socket is named first. Without the owner's grant (Power-limit control, or "Only PELS starts this device"), and for a device with no power reading while Power-limit control is off, the reason line is `Power-limit control is off`: it names the owner's setting and asks for nothing, because a device left unlimited on purpose (a fridge, a PC) is fine as it is. With Power-limit control on and no reading, an on/off device whose setup offers last resort (the same `lastResortAvailable` its setup entry carries, thermostats included) reads `No power reading. Set a Maximum power under Power to limit it as a last resort.` in amber; any other native on/off device reads `Set “Energy used when on” in this device’s Advanced settings in Homey` in amber, with the Homey Energy guide link. With the grant but no power reading otherwise it reads `No power reading from this device`. Any other Manual card has no reason line, rather than name a setting the owner has turned on. |
| **Unavailable** | PELS does not currently trust the device state enough to plan with it. A device Homey reports unavailable reads `Homey reports this device unavailable`; an integration that explains its own (a Tesla) keeps its line. |

A confirmed unplugged or completed Tesla charging session reads **Idle** with
`The car is unplugged` or `The car finished charging` as the reason. The reason
stays visible after PELS rebuilds the plan without control of that session.
The card omits the previous hold reason, level rail, and expected charging power. Physical device unavailability takes precedence in the adapter and
does not qualify for this exception. A confirmed no-power session reads
**Idle** with `The charger is not supplying power`. A Tesla Homey still reports
but PELS cannot place in a home session reads **Idle** (not charging, such as
`The car is offline`) or **Manual** (charging where PELS cannot control
it, such as `The car is not at home`), always with why
(`notes/ev-charger-state-copy.md`).
**Unavailable** is kept for Homey's own unavailability, and says so:
`Homey reports this device unavailable`.
A connected car whose **Control charging through this car** is off reads
**Manual** with `Turn on “Control charging through this car” to let PELS
control charging`: PELS was not asked to control it, so **Unavailable** would
read as a fault while it charges.

**Leave off until turned on again** renders `Off` + `Turned off elsewhere —
turn it on to resume`. A waiting-for-power hold still renders `Limited`; `Off`
is the factual binary state only when PELS is not currently limiting or
resuming the device. This is why the `externalOffHold` reason code remains
absent from `HOLD_REASON_CODES` in `planCardGrammar.ts`.

**A limit and its observed physical state are separate facts.** The shared state
line reads `Limited · Off` when a limited device is observed off, even if it
retains a Low step report or target. A limited device observed running at Low
reads `Limited · Low`. Without a reported level it reads `Limited`; an assumed
or planned step is not an observed level. The rail also shows the observed
position, never the retained target. Because the state word names the level,
the fact line beside it drops `level Low` and keeps only what neither says (a
charger's plug state or battery level).

An off device the plan would resume reads `Resuming` only while PELS is turning
it on or raising its level, or counting down a short restart wait. While a hold
reason (throttled restore, capacity, budget) keeps it off with no command in
flight it reads `Limited · Off`, with the hold's reason line.

The canonical status has no `Unknown` variant. Unavailable observation is
`Unavailable`; a running device without step feedback has no rail position,
and missing feedback cannot confirm a step command. Quiet devices retain their last accepted
observation. When a countdown in the reason line runs out, the line goes rather
than sticking at `0s`; the authoritative state word stays, and the next backend
status supplies any transition. A countdown the reason text does not name (the
line says what a paused device still reports) shows only as the card's ring.

**Boost names no kind.** The `Boost` chip's hover text is
`Can take power from lower-priority devices`, and it is the only wording there is.
**Retired 2026-11-03: `Given priority over other devices`.** A boost takes power
from lower-priority devices only and yields to a limited device ranked above it
(owner ruling 2026-11-03); "other devices" promised priority over every device.
The boost setting hints say the same: `Take power from lower-priority devices
while the battery is low.` and `Step this load up when it is cold, drawing from
lower-priority devices.`
**Retired 2026-08-16: `Temperature boost is active`, `EV boost is active`.**
Two spellings existed because the wire carried two per-axis flags, and both were
wrong twice over: a tank's temperature and a car's battery percentage are the
same quantity in different units, so there is no axis to report; and a boost can
be forced by a smart task on a device whose owner configured no threshold, so
naming a per-device toggle sent that owner to a page where the toggle is off.
The chip says what is true of every boost: this device may take power from
lower-priority devices.
Do not reintroduce a per-kind spelling, and do not let a consumer derive one:
the plan carries a single `boostActive` and nothing beside it.

**Card grammar (2026-07 legibility pass):** one anatomy for every card —
title + at most ONE status chip (ladder: `Let it run now` → `Held back` →
`Boost` → `Budget exempt`; the `Smart task` badge is an
identity/route badge and may coexist), the state row (state word + power
fact), one modality fact line (`20.3 °C · target 22 °C`, `Charging · 64 % ·
level 6 A`; the fact line always names the device's own setpoint and the one
PELS plans to set when they differ, each labelled: `21.8 °C · set to 28 °C →
planned 22 °C` (`formatTemperatureTargetPair`; a bare arrow read as a change in
progress, or as before and after), also while PELS holds the device off and no
write goes out yet; owner ruling 2026-11-17. Stepped devices with a temperature
use the same line. The device page header keeps only the reading on its fact
line and says the rest as a sentence (`DeviceStatus.targetDetail`): `Set to 28
°C. PELS sets 22 °C when it resumes the device (override).`, `… when the Smart
task runs.`, `… when the device is turned on.`, `Set to 28 °C. PELS is setting
22 °C (lowered while power is expensive).`, and in simulation `Set to 28 °C. In
simulation PELS changes nothing; it would set 22 °C.` The bracket names why the
value is not the mode's: `(override)` or the price shift. The planned one is the setpoint PELS will write the next time it
writes to the device. A finished Smart task holding its device until the
ready-by time is the one hold that shows the setpoint alone: the plan's target
is still the task's, PELS will not write it, and the mode's target applies when
the hold ends),
and at most ONE
exception reason line. An EV charger's fact line carries the car's battery
level in the slot a temperature device uses for its measured value — that is
the number the owner is asking the card for, not only the amps PELS set. It
appears only when PELS actually has a level; when it does not there is no number
to show and nothing to qualify, so the line is dropped (device detail says why,
in one of two plain sentences). The one exception is a charger still identifying
its car: its fact line says `no battery level` in that slot until the car is
matched or confirmed (see "Car battery recommendations"). **Retired 2026-08-08: `N % - stale`,
`Invalid report`, and `EV battery: N %, stale`.** A qualified number invited the
reader to use it anyway, and PELS itself does not — the producer either stands
behind a level or reports none. Device detail now reads `Not reported` or
`No car connected`. Quiet states render no chip and no reason.
**Retired 2026-08-14: `target N °C · sensor unavailable`.** The temperature
facet is atomic end to end (observer → planner → UI adapter): a device either
carries a complete reading+target pair or is not a temperature card at all, so
there is no partial state left for that line to describe. A malformed facet in
a payload (e.g. from an older build) is dropped wholly by the WebView adapter
and the card renders its non-temperature variant. `Off` is now
one of the shared state words; the older modality-specific bare `On`/`Off`
output slot and the stepped card's `Off now` / `Level: Max` bold slots remain
retired.

A benign `near_target_idle` classification is one of those quiet states. It
stays available to diagnostics and smart-task completion, but adds no device-card
reason line: the temperature fact already shows the measured value and target.
In particular, do not revive `Holding near setpoint`; a device can legitimately
be idle after overshooting far above a lowered target, where “near” is false.

### EV charger exception labels (stepped card fact line)

An EV charger's exceptional charging states lead the status fact line, before the
level (source: `resolveSteppedEvExceptionLabel` in `packages/shared-domain/src/evChargingStateLabel.ts`, joined
in `resolveFactText` in `lib/plan/deviceStatusReadModel.ts`): `Paused`,
`Discharging`, `Unplugged`, `Charging finished`, `Waiting for charger`, `Car stopped charging`, and the
plugged-in-idle pair below, e.g. `Unplugged · Level 16 A`. They are facts about the plug, so they show whatever PELS
decided, also for a charger with Power-limit control off and beside a hold reason;
the reason slot stays with what the device needs. Routine charging folds into the
same line as `Charging · level 16 A` (lower-case level after the charging word).
A charger without charging levels shows no plug label, except while it identifies
its car: `Plugged in · no battery level`.

`Charging finished` is a session the car has stopped asking power for (an Easee
`Completed`, a go-e `car_finished`). `Waiting for charger` is a session the
charger has not started: it waits for authorisation, its own schedule or its
load balancing, and its reason line reads `Off for now (charger has not started
the session). Check authorisation and schedules in its app.`
`Car stopped charging` is a session the car stopped that the charger will not
start again on PELS's command, as a Zaptec says when it refuses a turn-on; its
reason line reads `Off for now (car stopped charging). It charges again when the
car asks.`

An `Off for now (…)` line whose cause is not PELS's ends with what the owner can
check or what happens next, because an off device with no next step reads as held
by PELS (source: `resolveCommandabilityNextStep` in
`packages/shared-domain/src/commandableNowReason.ts`). A start the device refused
or did not answer ends `PELS tries again within an hour.`, which the 15, 30, then
60 minute backoff keeps true. A start that went off again without a PELS command
reads `Off for now (device went off again). PELS tries again within 15
minutes.`, which its 5, 10, then 15 minute backoff keeps true. A device with
"Leave off until turned on again" that was switched off more than 30 seconds
after PELS turned it on reads the hold's line instead. So does a device its own
smart task holds off this hour, or a charger its target battery level holds off,
since PELS sends neither one a turn-on while the hold lasts (`getInactiveReason`). An unplugged
charger needs no follow-up.

The plugged-in-idle states (`plugged_in`, and a session that waits for a start)
discriminate on the charger's own on/off capability (`evcharger_charging`),
because the plug state only states a fact (connected, not charging), never a
cause:

| Label | Used when |
|---|---|
| `Waiting for car` | The charger has been told to charge and still no current flows — the car (scheduled departure charging, full battery) is the holdout. After 10 minutes the reason line adds `The car is not taking power. Check its charge limit and schedule, wake it in its app, or replug the cable.`, in place of a wait to raise the current. |
| `Charging` | Current flows. When the car takes under 85 % of the offered current, and more than 1.3 A less than it, and the card has no other reason, the reason line is `The car is drawing less current than the charger offers.` |
| `Not charging` | The charger is switched off. Nothing is on offer, so nothing is waiting on the car; blaming it here is false. At the car's own charge limit the line always reads `Not charging · 80 %`, whatever plug state the charger reports. A card whose state word is already `Off` leaves it out of the fact line, where it would only restate the state word; under `Manual` it stays, as the one line naming the plug state. |

The claim turns on the charger's command, not on what PELS wants — PELS's
commanded step is not a command at all when the device's Power-limit control is
off, and reading it as one is what once labelled a switched-off charger
`Waiting for car`. Because the gate is an observation, it holds in simulation
too. Matrix of record: `notes/ev-charger-state-copy.md`.

### A level change nothing confirms (stepped card reason line)

For a Flow-routed level change, the device card shows an amber reason as soon
as the trigger is rejected or the first confirmation window expires. A device
with built-in control still gets a reason after two unanswered commands in a
row while the level remains unconfirmed. The reason takes precedence over the
other stepped lines (source:
`resolveUnansweredStepLine` in `lib/plan/deviceStatusReadModel.ts`, from the
executor's `stepCommandUnanswered`):

| Device | Line |
|---|---|
| Levels set through the owner's Flow | `Level change not confirmed — check the Flows that set and report the level` |
| Levels set through the owner's Flow because that Flow holds built-in control back | `Level change not confirmed — disable your Flow to use built-in control` |
| Levels set by built-in control | `Level change not confirmed by the device` |
| A charger PELS can set the current of, with built-in control waiting for setup and no Flow setting the current | `Level change not applied — finish Charging current setup` |
| A charger whose built-in current control needs a newer version of its app, with no Flow setting the current | `Level change not applied — update the charger app` |

A device whose built-in control a Flow holds back (`flowConflict`, see
`notes/native-wiring/README.md` § "The conflict rule") is pointed at built-in
control rather than at a report-back Flow: built-in control reads the level from
the device itself, so it needs no Flow to carry it back.

Built-in control is always selected. A charger with a charging-current binding
whose built-in control still waits for setup (a Homey API key, car consent or the
single-charger confirmation), and whose current no Flow sets
(`ChargingCurrentControl.unusedBuiltInControl` answers `not_set_up`), has nothing
applying its level, so there is no Flow to check. Its line names the unfinished setup.
When the charger's app is too old for built-in control instead, the answer is
`needs_app_update` and the line asks for the app update. **Setup →
Charging current** offers the missing step; it explains how to set up a Flow
once a Flow sets the current, or for a shared installation. Setup & recommendations shows its charging setup card
and leaves out the level-report card.

Without it the card kept saying `Increasing to 16 A`, or a retry countdown, for
as long as PELS kept asking: the Flow that never reports back read as PELS
never resuming. The line stays while PELS steps the plan back
to wait before asking again, as long as the device has reported no level at all:
otherwise the retry countdown replaced it for all but a moment of each attempt.
A device that reports any other level after
a command has answered it, so it gets no such line: a charger asked for 16 A
that clamps to 10 A and reports 10 A has a working Flow.

The same fact also raises a dismissable setup recommendation (source:
`resolveLevelReportRecommendations` in
`packages/settings-ui/src/ui/recommendationsModel.ts`, from the device list's
`levelUnconfirmed`), because the card line reaches only an owner who opens the
device. Under a Flow it says `Level change not confirmed for <Device>` and
names the card to add, **Report stepped load by step** (or **Report stepped
load by power**), and the
way out for a device with no levels of its own: another way to control it on its
device page. When a Flow holds built-in control back it instead says PELS can
control the device directly and read its level without a Flow, gives the same
handoff step as the conflict notice, and offers **Check again**. Under built-in
control it asks the owner to check that the device is online and accepts level
changes. It leaves once a level comes back.

### Persistent device control failure

Repeated failed writes use the card's existing amber reason line:

- Temperature: `Temperature change not confirmed. Check the device in Homey.`
  When the reported setpoint differs, the device page names the setpoint and
  the one PELS will retry, e.g. `Set to 28 °C. PELS will retry setting 22 °C
  automatically.`
- Direct level control: `Level change not confirmed. Check the device in Homey.`
  This is a different case from a Flow that never reports a level back, and
  does not ask the owner to set up a Flow.
- On/off: `The device refused to turn off. Check it in Homey.`, on a charger
  `The charger refused to pause. Check it in Homey.` It shows after two refused
  stops in a row, while PELS still wants the stop or waits to try it again. A
  refusal is the device's own answer, so the line says so.

The state word and readings keep their usual meanings. A write failure does not
by itself make a device unavailable. The executor resolves the warning from
command evidence, not from the card's reading or plan reason. A temperature or
level warning does not expire with the retry timer. A timeout can leave a write's outcome
unknown, so the line says the change is not confirmed. It clears once the
requested setting is confirmed or that command is no longer needed. Simulation shows no write failure.

### Device cards say what a device needs; the hero says what limits the house

The reason line under a Limited card states **what this device needs**. It does
NOT name the binding ceiling: which ceiling binds — the peak demand target, this hour's
pace, today's budget — is one house-level fact, identical for every device, and
the hero states it once on the Power-now subline (§ "Reduction threshold and its sources"). Repeating
it per card printed the same sentence N times while the reader's actual question
went unanswered.

An ordinary limited on/off device shows **Last reported 2.8 kW** when the
device's positive reading is from before its observed switch-off. The amber
device warning icon opens **Power reading is from before switch-off**, with
the shared dialog and **Open device** action. The card keeps its regular hold
reason and timer. A power reading taken at or after switch-off clears the
icon. A fresh positive reading can still say **Still drawing**, except while
Homey reports the device off and a timed hold (the resume cooldown, a shed
cooldown) counts down: the line then states the wait, and the power line keeps
**Reported 0.2 kW**. Household usage comes from the whole-home meter.

A metered relay PELS switched off says what it reported since: `Waiting for a
power reading after switch-off`, `Reported 2.2 kW after switch-off`, or, once
dated readings after the settle time still show most of the earlier draw,
`Reports off, still drawing 2.2 kW` (`relayPowerReason` in
`lib/plan/deviceStatusReadModel.ts`). The line leads the reason slot on an
on/off card and on a temperature card alike: a thermostat plug can report off
and keep heating on its own thermostat, and a wait for power beside its draw
would read as if it were off. A temperature card skips the waiting line and
keeps its own until there is a draw to report.

Ladder (source of truth: `resolveHeldCardReasonLine` in `planCardReasonLine.ts`,
shared by all three card variants):

| Situation | Line |
|---|---|
| Held on power, shortfall known | `Waiting to resume — 0.8 kW more needed` (running stepped step-up: `Waiting to increase`, no figure, owner ruling 2026-10-29: the gap was the way back to its top step, not what the house is over by; held back: `Held 2 h`) |
| …and held long enough to count as held back | `Held 2 h — 0.8 kW more needed` |
| Held because the selected capacity period's energy budget is spent | `Waiting to resume — this capacity period's budget is spent` (held back: `Held 2 h — this capacity period's budget is spent`) |
| Held in the last ten minutes of the hour only because the next hour's target cannot hold the device (`endOfHourDrain`, `notes/end-of-hour-mode.md`; short against the drain pace too keeps the kW line) | `Waiting to resume — this hour is ending` (stepped step-up: `Waiting to increase — …`; held back: `Held 2 h — this hour is ending`). No kW: the gap would be against the next hour's target while the Overview shows room against the falling drain pace. Promises nothing about the next hour |
| Held because power is reserved for a named device about to start | `Waiting so Water heater can start` (no elapsed-hold stem — it is a cause, not a need) |
| First to resume once the global resume cooldown ends | `Waiting to resume — 55s` (active stepped step-up: `Waiting to increase — 55s`) |
| Held by the same cooldown, behind that device | `Waiting to resume — other devices are ahead` (active stepped step-up: `Waiting to increase — other devices are ahead`) |
| Held on power, no shortfall resolved (rare) | `Waiting to resume` |
| Long held back, no shortfall | `Waiting for available power` |
| Hold that is NOT about power | its own cause (below) |

While the global resume cooldown runs, every device it holds carries it — the
timer is what holds them now, and no amount of freed power lifts it. The
countdown shows on the device PELS resumes first when the timer ends — the
admission order: turned-off devices, then stepped increases, then thermostat
raises, by priority within each — and every other held device shows the queue
line (`lib/plan/planRestoreCooldownCohort.ts`). Whether a device then needs more
power, is blocked by stepped fairness, or would require a priority swap is
decided — and said — on the first pass after the timer, not predicted during it.

**Stepped fairness is stated for as long as it holds** (2026-10-29). While
another device is limited, a stepped device at its lowest active step may not
step up. The plan resolves that hold from state every cycle
(`steppedFairnessHold`, `lib/plan/planSteppedFairnessHold.ts`), and once the
device is at that step the card reads `Holding at 6 A — cannot increase while 2
devices are limited` until the other devices resume. The level comes from the
live report, with `Holding` as the stem while it is unknown or the device is off.
The fairness line replaces the cut's kW
line (the device's own way back to its top step, not what the house is over
by), the shed cooldown's `Waiting after limiting a device`, a meter settle and
the empty line of a device running at the low step. A held-back device keeps
its elapsed stem with the same need: `Held 2 h — cannot increase while 2 devices
are limited`. The move to the step keeps its own line (`Reducing to 6 A`,
`Turning on to 6 A`), and so do a solar-surplus ceiling, the restore cooldown
and queue lines above, a spent period, the end-of-hour drain and holds that are
not about power.

**A stepped device kept below its top step for lack of room reads held**
(2026-10-30). Once the cut and the restore countdowns are over, a running stepped
device PELS stepped down stays planned `keep` at the reduced step, its reason the
plain `keep` (the shedding latch stops a step-up from being tried) or a refused
step-up. The plan resolves that wait every cycle (`steppedStepUpHold`,
`lib/plan/planSteppedStepUpHold.ts`), and the card reads `Limited · Low` with
`Waiting to increase` (held back: `Held 2 h`) until a step-up is admitted, the
device reaches its top step or its demand ends; the hero counts it. The one-cycle
flip after the cut and the restore cooldown and queue lines keep their own words,
a device its owner left at a lower step is not PELS's wait. A device settled at
the step the fairness hold keeps it on reads `Limited · Low` too, with the fairness
line in place of `Waiting to increase`. The activity log keeps it as a device PELS leaves on, so the wait
adds no row (`buildLoggedReasonShape`, `lib/plan/deviceOverviewLog.ts`).

**Held-back cards state the elapsed hold, and still name no ceiling** (2026-08-04).
Once a hold has run long enough to register as held back, the stem becomes
`Held 2 h` instead of `Waiting to resume`. The duration is the device's own
fact — and the only one that answers why THIS card carries the `Let it run now`
action while its neighbours, held in the same cycle, do not. It replaced
`Limited to stay within today's budget`, which opened by restating the `Limited`
state word and closed by naming a house-level ceiling the hero already states
once. The line reads the same whichever ceiling is binding: the budget and the
hourly pace are the same whole-home limit from a device's point of view, and
which one binds moves on its own.

The shortfall is the kW that would actually admit the device — reserves folded
in (`resolveRestoreShortfallKw`), not `need − available`, which understates the
real gate by ~0.5 kW.

Since 2026-08-02 the shortfall exists for **every** power-liftable hold, with no
distinction by which ceiling binds (user ruling): `finalizeCeilingReason`
(`lib/plan/planReasons.ts`) recomputes the device's own admission gap **every
cycle** from the current per-axis availability — including for swap holds,
where the number is THIS device's need against the current pace, never the
swapped-in device's figures. Fresh wins over producer-minted numbers: a
rejection snapshot carried across cooldown/overshoot cycles pinned "2.3 kW more
needed" on prod cards (2026-08-02 evening) while the recovered pace put the
true gap at 1.3 kW. The bare `Waiting to resume` line survives only where the
arithmetic honestly declines (a reserve block — the card names the holder
instead — admission passing this cycle, the exhausted hour on a swap hold, or
inputs missing in tests).

The hourly-exhausted line is the one ceiling hold that must NOT show a kW: the
hour's kWh is spent and cannot be un-spent, so no freed power admits the device
before the hour rolls over. While accrued pace headroom could still fit the
device this hour, the normal kW line applies — the time-based copy is only for
the truly spent hour (`hourlyBudgetExhausted`).

Holds where power is not the blocker keep naming their cause, because freeing
power would not start them and a kW figure would be a lie. A smart task's hold
keeps its line through a shed cooldown, a shortfall, a grid import hold and a spent
capacity period too, since none of them releases a device its own task holds: `Waiting for cheaper
hours` (smart task), `Smart task reached its target` (a smart task
that reached its target holds its device in the hours it did not book while it
stays there, owner ruling 2026-10-17; the line promises no hold until the ready-by
time, since a temperature task has no resume margin and a dip below its target
reopens it; never `Waiting for cheaper hours`, which
would say the task still needs energy; a percentage task keeps this line while a
car that reached its target this plug session stays within the 3-point resume
margin, by the rule the charge-target hold uses, `isChargeTargetReached`), `Waiting for solar surplus`, `Waiting for a smart task` (held off by `Only PELS starts this
device`, `PLAN_STATE_AWAITING_PELS_START_STATUS`; owner ruling 2026-10-29 replaced the
earlier bare `Off`, which read as a fault; a device whose smart task holds it for a cheaper hour reads that
task's `Waiting for cheaper hours` instead, on/off and stepped devices alike), `Reached its battery
target (80%)` and `Waiting for battery level` (a charger's target battery level,
`formatChargeTargetReachedStatus` and `PLAN_STATE_AWAITING_BATTERY_LEVEL_STATUS`;
they name the target, never the car), `At the car’s own charge limit (80%)` (see "A charger stopped at the car's own charge limit"), `Turned off elsewhere — turn
it on to resume`, `Waiting so {device} can start` (startup reservation),
`Holding at 6 A — cannot increase while 2 devices are limited` (stepped fairness),
and the countdown lines (`Waiting to resume — 50s`, or `Waiting to increase — 50s`
for an active stepped device). The other timed holds read the same on every
card, from the shared formatter: `Waiting after limiting a device (30s)`,
`Waiting for power meter to stabilise (8s)`, `Resume pending (9s)`,
`Delaying restart after recent failed attempt (12s)`, `Left off after startup`,
`Waiting after startup`.

After a resume, waiting for a whole-home reading newer than that resume reads
`Waiting for a new power reading`, without a countdown: elapsed time does not
supply the missing reading. A device's timed settling attempt retains
`Waiting for power meter to stabilise (8s)`.

The meter-outage hold reads `Waiting for a new power reading` on the card, in
device detail and in the activity log alike (`PLAN_STATE_METER_SILENT_STATUS`,
reason code `meterSilent`). The whole-home meter stopped reporting past the
12-minute shed timeout and the fail-closed pass limited every managed device.
The line is the same whichever limit is on (Peak demand target, Grid import limit,
main fuse protection or a daily budget): without a measurement no ceiling is
known to bind, so it names none. Like the spent-hour line it carries no kW, because freeing power would not
resume the device; unlike it, it states what the device needs. It pairs with the
no-readings banner's explanation of how the meter outage affects the plan.
Do not substitute `Limited by the peak demand target`: with Peak demand target off that named
a limit that was not even on.

With none of those limits on, the pass leaves every device as it is (reason code
`meterSilentHold`); only solar-surplus loads pause, with their own line. The
card keeps the device's own state word (`Running`, `Off`), never `Limited`, and
reads `Waiting for a new power reading` like the shed: the device waits for a
reading before PELS plans for it again. The timeline notice reads "No limit is on, so PELS leaves your managed devices as they are, apart from solar-surplus loads, until a
new reading arrives.", and the no-readings banner's consequence line "No limit is on, so PELS leaves managed devices as they are, apart from solar-surplus loads, until
a new reading arrives."

A device held while PELS is out of levers (`shortfall`) also reads
`Waiting to resume — 1.5 kW more needed` on its card. `Manual action needed`
is the house-level recourse, carried by the Overview hero and the shortfall
alarm, not by one device's reason line.

`Waiting so {device} can start` reaches a card by TWO routes, and they render
identically on purpose — one situation, one sentence
(`formatReservedForStartStatus`, `packages/shared-domain/src/planStateLabels.ts`).
The restore/hold lane sets the `reservedForStart` reason code outright; reason
normalization instead attaches the holder's name beside an unchanged ceiling code,
because that stage cannot tell a materialized shed from an in-flight one and
`reservedForStart` builds no actuation intent. The owner never sees the
difference; only the executor and the starvation classifier do.

Both routes always NAME the device, so there is no anonymous variant of this
sentence. `Waiting so a scheduled device can start` was removed 2026-08-07 with
the nullable holder name — do not reintroduce it. Both carriers are built only
from a `blocked_by_reserve` admission, which is reached only when a reserve
actually claims against the device, and every reserve carries the holder's name.

**Retired 2026-08-02 — do not reintroduce on a card:** `Turned off by PELS`,
`Lowered by PELS`, `Limited by the peak demand target`, `Limited by today's daily budget`,
`Limited — this hour is near the hard cap`, `Making room for higher-priority
device`, `Blocked by safety rule`. The first two restated the bold `Limited`
state word and named no cause at all; the rest are house-level.

**The spent-hour hold is a documented exception to "cards name no ceiling."**
Every other held card has a device-scoped need to state — the kW that would admit
it. This one has none: the hour's energy is spent, so freeing power changes
nothing, and the reason line's only honest content is the condition itself. It is
the same carve-out that lets a smart-task or solar-surplus hold keep its own
cause. Do not "fix" it by substituting device-scoped wording; there is no
device-scoped fact to substitute.

**Never promise the next hour will be roomier.** The spent-hour line states the
condition (`this capacity period's budget is spent`) and names no recourse. The retired
`— more budget next hour` promised an event PELS cannot underwrite: the hour can
un-exhaust itself mid-flight, because the hour's usage bucket is NET and floored
at zero, so a solar export burst pulls it back under the budget with no rollover
involved. Pointing the owner at the next hour tells them to wait for the wrong
thing. Applies to any future copy, not just this line.

**Retired 2026-08-04 — do not reintroduce anywhere:** `Limited to stay within
today's budget` (the held-back card line; failed both tests at once — it opened
by restating the state word and closed by naming a house-level ceiling), plus
the `budget`/`capacity` badge pair `Budget limited` / `Low power` and the widget
chip word `Waiting`. All four keyed off a starvation cause bucket that no longer
exists: it was a snapshot of whichever constraint bound on the last accumulation
tick, so it flipped mid-hold and took the copy — and the rescue button — with it.
One badge (`Held back`, warn) and one chip word (`Held back`) now serve every
held-back device.

The backend resolves one `DeviceStatus.reason` for the Overview card,
device-detail hero, runtime overview event, and device **activity log**
(`lib/plan/deviceOverviewLog.ts` → `ui_device_log`, shown in device detail and on the Activity page).
Logs do not select a separate ceiling/swap sentence from the planner reason. The Activity page
shows recorded device states and reasons for the Main home, newest first. It has no
Settings row: `View device activity` under the Overview device cards and `View all
device activity` in a device's Activity log open it, both only for the Main home, and
its back arrow (`Back`) returns to the page that opened it, whose top tab stays
lit. History
survives app restarts, with up to seven days, 100 entries per device and 1,000 per
home. Recording-session labels distinguish observations across restarts; a first
observation is not evidence of a change while PELS was stopped. Power fluctuations
and countdown ticks do not create entries. A failed read says “Activity log
unavailable”; unsaved observations say they are waiting to be saved.
`Limited — this hour is near the hard cap` is retired EVERYWHERE: it
misdescribed the trigger (the period's kWh being spent, not cap proximity).
The `hourlyBudget` reason renders
`Waiting to resume — this capacity period's budget is spent` on the card and in the log alike.

Since the 2026-08-08 device-page redesign the device-detail live-status row is
a HERO: it renders the backend's `DeviceStatus` — state label, power fact, one
modality fact line, and the same reason as the Overview card. The backend
resolves the reason from decision and observation, including the simulation
mood transform; the UI only interpolates a supplied countdown. The earlier rule
that the row carried no plan reason except external-off guidance is deliberately
revised: the answer to "why is this Limited?" must not sit three disclosures
down in the activity log. `Turned off by PELS` / `Lowered by PELS` are not in
that formatter at all — they lived in `resolveHeldStateActionLabel`, which was
deleted outright along with them, and the whole `formatDeviceOverview` string
family went with the move to `DeviceStatus`.

**EV limits use the same state label as other devices.** A limited charger
observed off reads `Limited · Off`; one observed running at a reported charging
level reads `Limited · <step>`. These replace the activity-log state labels
`Charging paused` and `Limited to <step>`. The observed plug state may still
explain an exception in the reason line (§ "EV charger card states"). Never
infer a pause from the plan's configured limiting behaviour or retained target.

The kW figure on blocked-resume lines (and the sibling status
`Not enough available power to resume — N kW more needed`) is the
**admission-accurate shortfall** — the amount that, if it became available,
would actually admit the device, with the restore buffer folded in, ceiled to
the 0.1 kW display resolution (`resolveRestoreShortfallKw` in shared-domain).
Always take it from that resolver rather than subtracting the two numbers on
the reason yourself. On the plain admission path the two now agree, since the
flat admission reserve and floor were removed (2026-09-15); on the swap and
startup-reservation paths they still diverge, and `need − available`
understates the real gate there (prod 2026-08-01: a card said 0.5 kW when
admission needed ~1.0 kW more). The
`restoreNeed` keep-side line keeps its `needs X kW, Y kW available` pair: it
describes a planned raise, carries no admission margins, and is not a promise
that freeing the difference resumes anything.

In **simulation mode** the state word stays FACTUAL — `held`/`resuming` are
PELS-acted claims and PELS acts on nothing in simulation, so the bold word
shows what the device is actually doing (Running/Idle/Off) and only the reason
line is hypothetical: `Would be limited …`, `Would be waiting to resume — 0.8 kW
more needed (simulation)`, `Would wait for cheaper hours (simulation)`. The
reason for a device with a decided power-limiting command names that action
while its output is on, or it is controlled by target alone: `Would turn off
(simulation)`, `Would set target to 15 °C
(simulation)`, or `Would set level to 6 A (simulation)`. It uses the executor's
resolved command, never the configured limiting behaviour. A device already at
the decided state, or a hold with no command, keeps its waiting explanation.
Smart-task, solar and fairness holds keep their own device-specific reason.
The action preview carries no resume countdown or resume power shortfall.
Ordinary mode temperature changes also name the proposed
target with `Would set target to 60 °C (simulation)` when the executor has a
temperature command. Power-limit control being off does not remove temperature
authority. Unavailable devices, external-off holds and undriven targets carry no
ordinary action preview. Existing device warnings, price/temporary-target
explanations, smart-task, fairness, step-up and resume reasons take precedence.
The `(simulation)` tag keeps a card scrolled away from the banner honest on its own.
The `Let it run now` action chip never renders under simulation (there is
nothing to release). "Simulation" is the owner's Simulation setting for the home,
the flag the Overview hero reads; a transient write fence (boot, meter
authority) is not a simulation and does not reword cards. Source:
`toSimulationReasonLine` in `simulationReasonMood.ts`, applied in
`lib/plan/deviceStatusReadModel.ts`.

### Device-page limiting statements (no one-button radiogroups)

The device page's limiting control renders a **statement instead of a
radiogroup whenever the action resolution leaves nothing to choose** — a
one-option segmented control looks tappable and was retired 2026-08-08; do not
reintroduce it. Canonical sentences (source:
`resolveShedStatement` in `packages/settings-ui/src/ui/deviceDetail/shedBehavior.ts`):

| Case | Statement |
|---|---|
| EV charger on an amp preset (`ev_charger_1_phase` / `ev_charger_3_phase`) | `When limiting this charger, PELS lowers the charging level, and pauses charging only if lowering is not enough. It resumes when power allows.` |
| EV charger with no level preset (the executor pauses the charging capability) | `When limiting this charger, PELS pauses charging and resumes it when power allows.` |
| Plain binary device | `When limiting this device, PELS turns it off and turns it back on when power allows.` |
| Temperature control disabled, no power-level ladder | `Temperature control is off for this device. When limiting it, PELS turns it off and turns it back on when power allows.` |
| Forced temperature-only | `When limiting this device, PELS lowers its temperature instead of turning it off.` |
| Forced step-only | `When limiting this device, PELS steps it down and back up as power allows.` |
| Power-limit control off | `Power-limit control is off. PELS does not limit this charger/device.` |
| No power reading | `PELS does not limit this charger/device.` |

The temperature-control-disabled row is qualified because the setting denies ONE
axis — anything PELS would write to `target_temperature`. A flagged device that
still has a power-level ladder keeps it, so it gets the real "turn off / step
down" choice (no statement at all), or the forced step-only sentence when it has
no on/off control. The row above is reached only when the flag leaves the device
with nothing but its binary axis, where the sentence is still exactly true.

The two charger rows split on 2026-08-17. A preset charger's amp ladder is
exactly what the planner now parks at an intermediate charging level, so the
bare pause sentence contradicted a charger still running at a lower level
(now labelled `Limited · 16 A`). A charger with no ladder has no level to lower, and pausing
really is the whole of it. The preset row must keep both halves — that PELS
lowers the level, and that it pauses only when lowering is not enough — or the
sentence trades one half-truth for the other.

The EV page's **Charging card** holds the charging rules, when and how much to
charge (Charge boost, `Charge on solar surplus`). The control model is set in
Setup only; the readout that once repeated it at the top of the Charging card was
removed (2026-10-18) because one choice shown in two places read as two settings.
The Charging card on a managed charger eligible for Smart tasks offers
**Avoid charging breaks**, off by default, with hourly and 15-minute prices.
When enabled it shows **Extra cost allowed per avoided break**. An empty field
means **Automatic**, which values each avoided break at 1 kWh at the plan’s
average price. The switch hint says it `Charges in one go when that costs little extra.`
(up to **Extra cost allowed per avoided break**), that charging breaks can make the car
heat its battery again, that it takes effect on the next plan, and that power limits
still apply. The docs explain that a planned task keeps its schedule until its goal or
ready-by time changes; the hint stays short. Changing the setting does not re-plan a saved task, so a
run of setting changes cannot churn its schedule. A saved opt-in remains visible on a managed charger
while Smart task eligibility is unavailable.
An absent entry stays off. On 15-minute prices that differ (the newest published period is
15 minutes and the series is not flat), setup's device step follows the owner ruling of 2026-12-19
(`setupChargingBreaks.ts`). A charger not managed shows only **Managed by PELS**. Once the card's own
Managed switch has saved a charger as managed, setup saves the opt-in on with the Charging card's
write, only when the charger has no entry and its recommendation is read and not dismissed; a failed
save is logged and toasted. A managed charger with an entry, or one its Charging card offers the
switch on, shows the saved state with the first two sentences of the Charging card's hint and saves a
change at once. Every off is final: switching a saved opt-in off removes the entry and dismisses the
recommendation, and a dismissal that cannot be saved is toasted and logged. Managed by PELS turned on
anywhere else saves nothing; the recommendation covers that charger. For a managed
charger whose Charging card offers the switch and where it was never chosen, Setup & recommendations shows
`Avoid charging breaks for {charger}` with `Charges in one go when that costs little extra. On 15‑minute prices,
each break can make the car heat its battery again.` (a non-breaking hyphen in 15‑minute) and
`Review device`, which opens the charger with the switch focused (`chargingBreaksRecommendation.ts`).
Advice never changes the setting; dismissal is retained. Neither appears on hourly or flat prices,
without prices, or before the setting has been read. A failed read of the Smart task chargers marks Setup & recommendations incomplete only
for a managed charger on 15-minute prices.
When PELS can derive usable power levels from the integration, **Control model**
offers **Automatic** and **Manual**. Automatic says `PELS determines the power
levels from your charger’s settings.` and shows **Charging range**; a non-charger
says `the device’s settings` and **Power range**. This includes native watt ranges
and integration-derived current levels. Charger-side settings and limits update
the Automatic model on refresh. Manual keeps the saved phase, range and current setup,
with the existing selector labelled **Manual model**. New devices use Automatic;
existing manual setups keep their choice and get a dismissible recommendation
to review Automatic. Switching reviews the inactive manual model and any saved
maximum before saving; cancelling or dismissing never changes control.
**Default charging current limits** is offered only where the active levels carry
current. On a charger using its own watt levels, a car's limits editor adds
`This charger uses the power levels from its own settings, so these limits apply
only on other chargers.`
The **Power** card opens with where PELS gets the device's power (see "Device
power sources" below), then gathers `Power-limit control`, `Only PELS starts this
device`, what limiting does, and `Leave off until turned on again` on every device
page, so the switch and what it governs read together. An unmanaged charger's page shows neither card: there is nothing to
charge toward or limit, and the Managed switch's hint names what turning it on
adds (`Turn on to set how this charger charges and how PELS limits it.`).

The Charging card leads with **Charge to a battery level** (`Battery level`, %)
and its companion **Charge before the battery level is known** (default on). The
companion's copy names what the car does, never whose car it is: PELS cannot
tell a guest car from a second household car, a car whose app shares no battery
level, or the owner's own car before its app reports in, so every line says
`A car that doesn't report its level ...`. With the companion off, the hint
adds that an energy smart task still charges such a car in its booked hours (a
battery level task cannot plan without the level). The status line under the field
(`buildChargeTargetStatus`, `deviceDetail/evChargeTarget.ts`) never names a car
either: `Charges to 60%. Now 42%.`, `Reached 60%. Charging stops here unless a
smart task asks for more.` (also while a car that reached 60% this plug session
sits within the 3-point resume margin, by the rule the hold uses,
`isChargeTargetReached`), `Battery level not reported, so the car charges to
its own limit.` (plus how to get a level when no car is selected), `Battery level
not reported. Charging is held until it is.`, `No car connected.`; a line saying the car charges gains `Only a smart task starts this charger.` when
`Only PELS starts this device` is the lever (Power-limit control off); and, without a
lever, `PELS only watches this charger. Turn on Power-limit control to stop it at
60%.` Where the car reports a charge limit below the setting, 100% included, the
line is `The car’s own limit (80%) is lower, so charging stops there. Now 72%.`,
and with the setting off it is `The car stops at its own limit (80%).`, the only
line a switched-off setting shows. With no lower limit known, a 100% target never
stops the charger, so it reads `The car charges to its
own limit. Lower the level to stop earlier.` (with the no-level toggle off: `The
car charges to its own limit. Now 100%.`, and the lever lines name `hold a car
until its level is known` instead of a percent).

Device-page length: the page reads as a summary first. **Price response** and
**Power** are closed when the page opens and close again for the next
page; each header's hint line is its summary (`deviceDetail/sectionSummaries.ts`):
`Off`, `On`, `On · +2.5° cheap, −2° expensive`; `Off`, `On · turns off when
limiting`, `On · lowers to 16° when limiting`, `On · steps down when limiting`,
`On · last resort`, `Last resort · check setup`, `Last resort · requires
management`, `On · needs Maximum power`, `Off · no power reading`.
Temperature per mode is one line per mode: name, `Active` chip and priority on
the left, the temperature on the right. The heating-or-cooling note in Price
response shows only for a device that reports a mode. `Report a problem` is the
last thing on the page.

Device-page switches: **each switch heads the card it governs** (Price-based
control in Price response, the solar switches in Solar surplus, Power-limit
control in Power); Setup keeps what is set once. A switch the owner
could turn on is never hidden: while a prerequisite is missing it renders
greyed with a hint naming that prerequisite (`Turn on Managed by PELS in Setup
to use price response.`). Only kind- or home-inapplicable switches and sections
are structurally absent. **The fields under a switch are its settings and are
hidden while it is off** (the price deltas, the solar boost, a boost's level,
the charge target's level); with the switch on but unable to apply, they stay
in view, disabled, under the gate hint. A companion that is a setting of its
own (**Charge before the battery level is known**) stays in view while its
parent is off: greyed, shown off, with `Applies once Charge to a battery level
is on.` A switch's first hint says what it is for; a hint about what happens
once it is on (`data-shown-when-on`) shows only while it is on, for example
**Leave off until turned on again**'s `Devices turned off by PELS still resume
automatically. …` and **Run on solar surplus**'s `If you switch it on yourself
while there is no surplus, PELS will switch it off again.`

### Device-page Temporary card (override, Smart task, schedules)

The **Temporary** card sits directly under the status header on every device
page (`deviceDetail/temporaryCard.ts`). It holds what applies to the device for a
limited time and ends by itself, one Material list row each. The whole row is the
tap target, with its action as the trailing word. The card is hidden when no row
applies.

| Row | Nothing active | Active |
|---|---|---|
| `Override` (managed thermostat) | `Hold a temperature until a time` · `Set` | `22° until 21:30`, or `22° until Sun 21:30` when it ends on a later day · `Change` |
| `Smart task` (device that can carry one) | `Reach a target by a time, at the cheapest hours` · `Add` | `Target 65 °C · Ready by …` · `View` |
| `Schedules` (device a schedule can act on, or one that has schedules) | `None for this device` · `Add` | `2 for this device · next Mon 06:00` · `View` |

The Schedules row says when the device's schedules will not run, so a nightly
task that would be skipped is seen on the page that holds the Managed switch:
`1 for this device · not running while Managed is off` while a switched-on
schedule belongs to a device PELS does not manage, else `2 for this device · 1
needs attention` (`need` for several) when the schedule owner marks some as
unable to run. The Schedules page then names the device instead of `Unavailable
device` and gives the row the reason `PELS does not manage this device, so this
schedule cannot run. Turn on Managed for the device, or delete the schedule.`
(source: `SCHEDULE_UNMANAGED_REASON` in `Schedules.tsx`); the schedule owner's own
reason stays for a managed device that no longer fits the task. The Smart tasks
page carries the same fact above its list, with `See why` opening the task
schedules: `1 task schedule cannot run, so it creates no Smart task.` (`2 task
schedules cannot run, so they create no Smart tasks.`).

In Simulation mode the New smart task page states `Simulation mode is on. PELS
plans this Smart task and shows the plan, but does not run the device.` above its
fields and its preview; the global simulation banner covers the other Smart task
pages.

**Override** is one setting PELS holds on a device until a chosen time; today a
temperature. Its row opens a form in place of the list (copy in
`deviceOverrideDraft.ts`): `Temperature (°C)`, `Ends`: `In 2 hours` / `At 08:00` /
`Pick a time` (then `Date` and `Time`), the resolved end (`Ends today 21:48`,
`Ends tomorrow 08:00`, `Ends Sun 18:00`), `Start override`, `Cancel`. Opened on
an override in force, the form starts on `Pick a time` with that override's own
end, its button reads `Save`, and it adds `End now`. With Keep the new
temperature selected the row is plain text: `Override is not available while this
device is set to Keep the new temperature. Change it under When the temperature
changes outside PELS.`

A new override starts from the device's target in the active mode. It ends `At
08:00` by default from 15:00, `In 2 hours` earlier in the day. Form errors:
`Enter a temperature from 5 to 35 °C.` (`Enter a temperature.` when the device
declares no range), `Choose an end time in the future.`, `Choose an end time
within seven days.`, `Choose a date and time that exists in the Homey time zone.`
Toasts: `Override started.`, `Override changed.`, `Override ended.`, `Could not
save the override.` On a device PELS holds off, the card's fact line names the
setpoint the device was left at and the override it will be set to on resume
(`21.8 °C · set to 28 °C → planned 22 °C`). The overview card carries an `Override` chip beside its state
chip while one is in force, limited or not, and no reason line for it. The Flow cards are titled
`Start temperature override for device` and `End temperature override for device`.

An override outranks a Smart task on the device, and three places say so. The
form, when the device has an open task: `The Smart task on this device waits
until the override ends.`, or, when the task's ready-by time comes before the
chosen end, `The Smart task on this device ends without running: its ready-by
time comes first.` The Smart task row appends `· Waiting for the
override to end` to the open task's line, or `· Ends without running: the
override lasts past its ready-by time`. The New smart task page, for a device
with one in force: `This device has an override until 21:30. A Smart task waits
until it ends; one that must be ready before then ends without running.`

A schedule can start an override: the editor's action control reads `Smart task`
/ `Override` / `Mode`. An override asks for `Device` and `Temperature (°C)` (hint:
`Prices and mode changes do not move the temperature meanwhile; power limits
still apply.`), and under When?, `Start override at` and `End override at` (hint
`Ends the following day.` when the end is at or before the start). A new one is
named `<device> override` and runs 06:00 to 07:00 until the owner changes it. Its
row reads `<device> · Override 26 °C until 07:00`; the list filter adds
`Overrides`, and a device group counts `N schedules` when it holds more than one
kind. Its results: `Override started.`, `Skipped because this device already has
an override.`, `Skipped because the override would already have ended.`, `Skipped
because the device is set to Keep the new temperature.`; paused, it reads
`Scheduled overrides for this device are off`. The Temporary card's Schedules row,
while the device has none, opens a new schedule for it: an override at the
temperature in force or the device's usual one when it has an Override row.

### Device-page limited temperature on a setpoint-only device

On a temperature device without on/off or power levels, **Limited temperature**
shows the device's minimum target when no limit is saved (10 °C if Homey reports
no minimum, 16 °C for air treatment). There is no separate automatic choice: the
field holds a temperature, and the owner raises it to keep the device warmer while
limited; clearing it saves the minimum again. It does not follow the mode
temperature or the measured temperature.

The field's hint is `PELS lowers the target to this while it limits the device.
Keep it below each mode's temperature, or PELS cannot limit the device in that
mode.` A unit that reports heating or cooling starts it with `While heating,
PELS lowers its target to this instead of turning it off.` instead, labels the
field `Limited temperature when heating`, and gives its cooling field the hint
`While cooling, PELS raises its target to this instead of turning it off.` Never describe this target as the device's current measured temperature
or promise that it has stopped drawing.

### A device that doesn't keep PELS's changes

The device page notice above **Managed by PELS** and its recommendation share one
title, `{device} doesn't keep PELS's changes`, and a body that states what PELS
measured: `Between {start} and {last}, {device} reported another temperature
{count} times after PELS set it to {value}, most recently {value}.` (on/off:
`{device} turned on {count} times after PELS turned it off.`; charging current:
`{device} reported another charging current {count} times after PELS set it to
{value}, most recently {value}.`; a level or phase setting names no values). The times are clock times in the Homey's time zone;
a contest that ran for a day or more also dates its start (`6 Dec, 23:53`).
Homey does not say who set a value, so the body never claims a cause: for a
temperature it says `The device may not accept {value}, or a schedule, a Flow or
another app may set it.`, then `If a schedule sets it, choose Keep until the next
change under When the temperature changes outside PELS.`, and it ends with what
the owner can do, ending with turning off **Managed by PELS**. Never write
"something outside PELS" or name one cause as fact. Source:
`packages/settings-ui/src/ui/controlContestCopy.ts`.
Both stay for a day after the device last moved the setting, so a contest that
ran overnight is still explained in the morning. Dismissing the recommendation
hides that contest while it is shown; a later contest on the same device shows
again. In Setup & recommendations its card
carries an amber `Warning` chip instead of `Recommended` and is listed before
the other cards; the Overview banner counts it among its recommendations.

The Overview device card shows an amber warning icon while this warning is
active. Tapping it opens a dialog with the same title and explanation, a close
icon (`Close`) at the top right of the title, and two actions: `Hide warning`
(`Hiding…` while it saves) and `Open device`. One supporting line under the
explanation says what hiding does: `Hide warning removes this icon until it
happens again.` Hide warning acknowledges this conflict, shared with its
recommendation; a later conflict shows again. `Open device`, here and on the
recommendation card, opens the device page with Setup expanded and the notice
in view. Loading acknowledgements does not flash a previously hidden icon. If
acknowledgements cannot be read, the icon remains visible and Hide warning is
disabled. The card's state, reason and status chip stay in place. The Devices
list has no additional chip.

Overview device warnings use the shared `OverviewDeviceWarningIcon` button
and dialog. Warnings that clear when the device reports again, such as the
power reading from before switch-off, use the same icon and **Open device**
action without a **Hide warning** button.

A charger whose selected built-in current control needs a newer version of its
app shows the same amber icon, titled **Update the charger’s app**. Its dialog
says that PELS limits the charger by pausing and resuming charging until the
app is updated. The warning has no **Hide warning** button and clears when the
app reports the current writable or the owner selects Flow control.

An available thermostat with an active temperature target and Power-limit
control enabled shows the amber **Power limiting unavailable** warning when
PELS needs a device power reading. Its dialog says `PELS needs a power reading
from this device to limit it.` and offers **Open device**. The temperature
status stays visible. The warning clears when a plan has a power reading or
the owner turns Power-limit control off.

### Device power sources — one line about where the power comes from

PELS asks for no device power figure (`notes/device-power-sources.md`). The
**Power** card opens with one line naming the source answering now, never a
history (`resolvePowerSourceText`, `deviceDetail/powerSource.ts`):

| Source | Line | Below it |
|---|---|---|
| The device's own meter | `Measured by this device, now 1,500 W` | |
| A metering socket | `Measured by Plug, now 1,500 W` | |
| Homey Energy | `From Homey Energy: 2,000 W when on` | link `Change in Homey` |
| The legacy Flow card, no reading | `No power reading` | `A Flow sets its expected power to 2,000 W.` |
| None | `No power reading` | the ways forward; link `Set up power use in Homey` only where the card asks for Homey Energy |

A metered device without a learned peak adds `PELS is learning this device’s
running power.`; a metered device with a Flow figure adds the Flow line. A
last-resort relay reads `No power reading` with nothing below: it has chosen its
way, and so has one with Power-limit control on that awaits its Maximum power
(the switch below asks for it). The ways forward are one sentence, the same in
the Power card, the Managed hint (prefixed `No power reading.`), guided setup
and Needs setup: `Choose a metering socket, set “Energy used when on” in Homey,
or limit it as a last resort with a Maximum power.` A socket appears only when
one is free (in guided setup also when PELS manages it, since setup can free it),
last resort only for an on/off switch.

**No warning while Power-limit control is off.** A device without a reading
whose Power-limit control is off gets no amber card, no Devices-list triangle,
no warning Setup hint and no Homey guide link: PELS leaves it alone, and its card
says `Power-limit control is off`. With Power-limit control on and last resort
offered, nothing asks for Homey Energy: the card asks for a Maximum power and
the dismissible recommendation below replaces the list triangle.

A device card shows `≈ 1.0 kW when active` only for a figure from a source,
never for PELS's own default.

### Device setup on the device page and in Needs setup

Each device setup choice sits in the device-page section it belongs to. A
select has its own **Save**, which stays off until something changes; a switch
saves as it changes:

- **Power**, under the source line: **Power source**, which reads `This device`
  when the device has its own reading, `None` when it has none, or a metering
  socket. It shows only when a socket exists or one is chosen.
- **Room sensor**, a collapsed section above Activity log because few devices
  need it, shown only for an on/off device with no temperature target of its
  own: **Room temperature sensor**: `None` or a sensor, each labelled with
  its reading (`WC sensor (21.5 °C)`) or `(unavailable)`. Its help line reads
  `Choose a sensor to let PELS run this device as a thermostat. It turns the
  device on below the target temperature and off at it.` with none chosen,
  `PELS turns the device on below the target temperature and off at it, using
  WC sensor.` with one, and `WC sensor is unavailable. PELS keeps the device off
  until it reports again.` while it is unavailable. The section hint reads `A
  temperature sensor PELS runs this device by`.
- **Setup**, after Control model: **On/off control** (`Default` or the device's
  other switch), only for a device that has another switch.
- **Power**: one Power-limit control, the same name on the device page and in
  guided setup. For an on/off device without a power reading it is the
  last-resort switch, with **Maximum power**, the highest total draw behind the
  switch, used to make room before resuming. Its help is the shared sentence
  `Last resort: PELS turns it off only when limiting other devices isn’t enough
  or the household meter stops reporting, and turns it back on when there is
  room.`, used on every surface that describes last resort. A device with
  Power-limit control on and no Maximum power shows the switch On with an empty
  Maximum power, the summary `On · needs Maximum power` and the help `Enter
  Maximum power so PELS can limit it as a last resort.`; turning the switch off
  turns Power-limit control off. Turning it on fills Maximum power from a
  figure typed in Power when running. The ordinary switch
  hides for saved last-resort setups and eligible relays without a reading:
  never both. A last-resort relay that gains a reading shows `Now measured. Use
  the reading to limit it like other devices.` with **Use the reading**, which
  removes the grant and turns ordinary limiting on.

Every select names its default choice; none renders empty. Hints name the
section, for example `Metering socket unavailable. Choose another power source
under Power.` or `Check Power-limit control under Power.`
Every last-resort device's Overview card carries a `Last resort` chip beside its
state, in every state, so it reads apart from ordinarily limited devices. Like
`Override` it is a label, not a button: tapping the card opens the device. While PELS keeps it off, the reason line
says why it went: `Off as a last resort: limiting other devices wasn’t enough`,
or `Off as a last resort: the household meter stopped reporting`, in place of the
bare `Waiting to resume` or `Waiting for a new power reading`. A more specific
line stays: the power it needs to turn back on, a countdown, a spent capacity
period, or power it reported after switch-off.
When a running last-resort relay gains a power reading, its Overview card shows
the measured power and says `Now measured. Use the reading under Power.`
When a relay's maximum plus its start room is above the highest rate admission
can offer from the grid (the grid import target, or the peak demand target minus the
safety margin in 15-minute periods), it fits only while solar export or a
battery makes room. It then gets no priority turn and holds no other device.
Its card shows a warning that names the limit, for example `Maximum power
6.0 kW plus room for its start does not fit under your peak demand target (4.8 kW after
the safety margin), so PELS turns it on only while solar or a battery makes
room. Lower it under Power.`, or `… under your grid import limit (PELS starts
reducing loads near 4.8 kW), …`, or `… under your main fuse (PELS starts reducing
loads near 4.8 kW), …` when the fuse total sets the ceiling, as **Power now** phrases
that level (`lastResortAboveLimit`). An hourly capacity
period sets no such ceiling: its pace rises in an under-used hour.
For an on/off device without power information, the Managed hint gives the ways
forward above.

In **Devices** and during first-run setup, **Needs setup** suggests devices
with setup choices. The **Missing a device?** card holds the rest: **Find another
device** searches by name. `Search for a relay, switch, or other device by its
name in Homey.` Then select **Set up**. **Browse Homey devices** opens the full
**Homey devices** list, where the owner can also request support. A row says
`On Devices`, `Can be set up`, or only
its device type when PELS does not support it, and tapping a `Can be set up` row
opens its setup, never a request. For unmetered relays, the row reads `No power reading. Choose how
PELS can limit it.` and the dialog opens with the ways forward (`No power
reading. Choose a metering socket, set “Energy used when on” in Homey, or limit
it as a last resort with a Maximum power.`), then offers each: the socket, `Set
“Energy used when on” in Homey` (`Only if the draw stays steady while the Homey
switch is on.`), and **Power-limit control** with **Maximum power**. After
choosing the power source and on/off control, select
**Review setup**, then **Add to PELS**. If the socket is already managed,
**Use only as a meter** turns off its management so it can measure the device.
If the meter has yet to report, select **Check meter** after its first reading.
A device whose draw is set in Homey reads `From Homey Energy: 2,000 W when on.`
and can be reviewed as it is.
These dialog actions apply to the selected device and its meter.

A device of a class PELS controls that Homey holds no usable control value for,
such as a virtual switch nobody has switched yet, is listed in its class card
on **Devices**, not under **Needs setup**: PELS has nothing to set up. Its row
has no switches, reads `No value in Homey yet` and has the amber triangle beside
its name; first-run setup lists it locked, with the reason written out. Tapping the triangle says which value is missing and what gives it one:
`Homey has no usable on/off state for this device. Turn it on or off once in
Homey. Then select Refresh devices.` An unavailable device reads `Homey reports
it as unavailable, so check it in Homey first.` instead. In **Homey devices**
its row says `No value in Homey yet`, and tapping it opens that explanation on
Devices, never a support request.

### "Check the power for <Device>" — the power-figure recommendation

A dismissable recommendation, so it reaches the Overview counter: owners do not
read device pages for this. It is raised while PELS sees a managed device draw
well above the figure it plans the device with (`powerFigureCheck` on the device
list, `lib/device/powerFigureCheck.ts`). Source of truth for the copy:
`resolvePowerFigureRecommendations` in
`packages/settings-ui/src/ui/powerFigureRecommendations.ts`.

- The title is `Check the power for <Device>`. The body opens with what PELS saw,
  `PELS has often seen about 4.5 kW leave your home when it turned <Device> off`, then
  names where the figure came from and where to correct it: a Flow
  (`changing it in that Flow`), `its own settings in Homey` (`correcting that
  setting in Homey`), `Homey Energy says 2.0 kW` (`changing “Energy used when on”
  for it in Homey`). The correction opens `Other devices can add to that drop, so
  check the figure before`, since the whole-home drop can include other load. Each ends `If 2.6 kW is right, dismiss this.`: dismissing is the owner
  confirming the figure, so it stays dismissed until that figure changes.
- A default figure raises no recommendation. A device still learning its
  running power needs nothing, and a device without a reading gets the Maximum
  power recommendation below or its card instead.
- A figure from the device's own reading reads `<Device> reports 2.6 kW while it
  runs, but your home has often dropped about 4.5 kW…`, and says other devices can add to that drop but the reading may also be low, for
  example from how it is wired, or come from a power setting in its app.
- A stepped device reads `<Device> has drawn up to 900 W, but its highest level is
  200 W, so PELS sets too little aside each time it turns it back on.`, plus
  `Without levels, PELS controls it by its temperature.` for a temperature
  device.
- The action is `Open device`, landing on the Power card, where the source line
  says where the figure comes from; PELS saves no figure itself. Levels get
  `Review levels`.
- Figures read in W below 1 kW and in kW with one decimal above.

### "Set a Maximum power for <Device>" — the last-resort recommendation

A dismissible recommendation, counted on Overview, for a managed device with
Power-limit control on, no power reading, no Maximum power, and a setup that
offers last resort (`resolveLastResortMaximumRecommendations`). It replaces the
Devices-list warning triangle for that device. The title is `Set a Maximum power
for <Device>`, the body `PELS has no power reading for it. Enter a Maximum power
under Power so PELS can limit it as a last resort.`, and the action `Open device`
lands on the Power card. With Power-limit control off it is not raised.

### "Held back" — the Held-back devices widget

The standalone **Held-back devices** dashboard widget (formerly "Get power now") uses **Held back** for a device PELS is restraining, with a per-device **Let it run now** action (a one-device rescue that lifts the budget for it and clears room from lower-priority load — never a hard-cap change). Its confirm states the consequence for today: `This lets the device use power beyond today’s budget until it reaches its normal target.`, or, while no daily budget is on, `This lets the device take power from lower-priority devices until it reaches its normal target. Any enabled power limits still apply.` Every rescue keeps its budget exemption either way, because it is one of the conditions under which the planner fully reserves the device's steps; the surfaces choose the wording from whether a daily budget is on, and the permission line leaves out `May go over daily budget` without one. The overview card's chip tooltip, shown before any preview, reads `This lets the device take power ahead of lower-priority devices until it reaches its normal target.` Every row reads `Held back · N min`, rolling over into hours past 60 minutes (`Held back · 2 h 15 min`). The former cause-specific `Waiting · N min` variant went with the `budget`/`capacity` bucket on 2026-08-04: the bucket was a snapshot of whichever constraint bound on the last tick, so a steady device flipped chip word — and rescue button — between cycles. (There is no "manual"/"external" cause either: a device held below its target by its own mode or schedule, not by PELS, is not held back and never appears here.) The only row without a rescue button is one whose device already has its own smart task, which says so in a note. This is a deliberate, widget-scoped synonym of the overview **Limited** state word: the widget's job is the devices PELS has kept below a target temperature or battery level, which the owner can release, so the conversational "held back" reads better there than "Limited". The **device-detail diagnostics** surface now also uses **Held back** (formerly "Starved") for the same condition, so the advanced surface no longer forks the user-facing vocabulary. Keep these two deliberate: **Limited** (overview state word) and **Held back** (the widget and device-detail diagnostics).

The widget lists devices PELS has kept below their target for 15 minutes: a temperature device below its mode target, or a charger below its target battery level. A charger's row reads `Held below 80%` where a heater's reads `Held below 65 °C`. Every other device PELS limits is accounted for rather than absent, because a bare "No device is being held back right now" beside two limited devices read as a fault:

- The header **Held-back devices** stays in the calm empty state, so the card always says which widget it is.
- The calm lead is `Nothing held back right now.` When PELS limits nothing else, `Devices PELS keeps below their target temperature or battery level for 15 minutes show up here.` follows.
- Otherwise **Limited, not listed here** names each limited device with why: `No target temperature or battery level`, `Turn on Charge to a battery level to list it` (the real setting), `Battery level not reported`, `At its target`, `Still charging, at a lower rate` (a charger PELS limits to a lower step while the car is below its battery level: it is limited, never held back), or `Listed in 9 min` (rounded up).
- Under a list with rows, one line reads `Also limited: Easee Home`, or `Also limited: 2 devices`.

No other surface may use **held back** for a count or state that includes devices the widget excludes.

### Headroom-widget chips — "Available power" widget

The **Available power** (headroom) dashboard widget shares vocabulary with the rest of the surfaces. Source of truth: `packages/shared-domain/src/headroomWidgetCopy.ts` (count + chip) and `packages/shared-domain/src/priceLevelChips.ts` (price pair).

- **Limited count** reads **"N limited"** (e.g. `2 limited`), the Overview state word. It counts every device PELS is limiting, so it must not say "held back": the **Held-back devices** widget above lists a narrower set, and "2 held back" beside an empty widget read as a contradiction. Helper: `headroomLimitedLabel`.
- **Not-current line** reads **"No recent power reading"** (`HEADROOM_WIDGET_COPY.notCurrentNote`): shown as the meta line when the widget's own aging of the status's `lastPowerUpdate` says the reading is not current — a dead meter leaves the last published status behind. It REPLACES the available-power/limited claims, and the bar/state-label tones go neutral with it: every current-state claim is withdrawn together, only the dimmed last-known numbers remain. Never "stale", never "data outdated" — say what happens.
- **No-measurement empty state** reads **"No new power readings"** (`HEADROOM_WIDGET_COPY.noReadingsSubtitle`), in the value slot beside "No data yet" / "Reopen the dashboard": shown when the status behind the tile was the silent-meter fail-closed pass (`powerKnown: false`, meter silent, or stuck on one value, past the 12-minute shed timeout). The blob carries no headroom then and nothing derived from it is drawn, not even dimmed (owner ruling 2026-09-02); the bare lead matches the Overview's no-readings banner without its time qualifier.
- **Price chip** uses the canonical **"Price low"** / **"Price high"** pair from `priceLevelChips.ts` — never the bare "Cheap" / "Expensive". The widget only ever renders the chip for `cheap` / `expensive` (`SHOW_PRICE_CHIP_FOR` in the renderer); for both `normal` and `unknown` the chip is hidden. The placeholder dash is only the `headroomPriceChipLabel` return value for `unknown` (so logging has a stable token) — the widget never paints it. The screen-reader phrase is the grammatical **"Price: low"** / **"Price: high"** (`headroomPriceAriaLabel`), never the broken "Price Cheap" / "Price Normal" form.

### Smart-task widgets and Device insight

The picker names say what each widget does: **Create smart task** (`create_smart_task`) creates one, **Smart task list** (`smart_tasks`) lists them, **Device insight** (`device`) follows one device. The settings page's own action stays **New smart task**. Source of truth: `DEVICE_WIDGET_COPY` and the `formatDeviceWidget*` helpers in `packages/shared-domain/src/smartTaskCopy/widgetCopy.ts`.

| Concept | Text |
|---|---|
| Tile status chip | The overview state word (`Charging`, `Limited`); only a limited or warning state is coloured |
| Lead figure | `54.0 °C` with `target 65 °C`, or `58%` with the car's name (`formatSmartTaskGoalValue` spacing) |
| Task block title | `Smart task · Charge to 80%` |
| Next planned hour | `Next run 02:00`, or `Planned to run now` |
| Ended task (rest of the day) | `Reached at 05:42`, else why it was missed, else `Ended Today 06:00` |
| What a tap does (read after the tile's content) | `Open the smart task` with an open task (queued or building a plan included), else `Start a smart task` |
| No device chosen | `Choose a device in the widget settings.` |

## Home battery vocabulary

A managed home battery has its own Overview card and device page. While PELS
holds it, its state word is what the battery reports doing, never the plan's
intent: a battery PELS has just asked to supply that still charges reads
`Charging`. The one load word it borrows is `Limited`, while PELS caps its
charge at its place in the priority order (`Limited · Charging`, like a
stepped load's `Limited · 6 A`). The reason line says why PELS holds it.
Its power is shown without a sign, because the state word gives the direction,
and only from 50 W either way; below that no power is shown, and a held battery
keeps the word for what PELS holds it to do. A claimed Marstek in Auto uses
the same household supply and solar storage reason lines.

| Concept | Text |
|---|---|
| State while PELS holds it and it discharges | `Supplying` |
| State while the battery plan sells, the battery discharges and the Main meter exports in the same plan cycle | `Selling to grid` (a sale the house still uses up reads `Supplying`) |
| State while PELS holds it and it charges | `Charging` |
| State while it runs the mode chosen in its own app | `Own mode` |
| State while the battery plan keeps its stored energy for later | `Waiting` |
| State while PELS caps its charge at its place in the priority order | `Limited · Charging` (the load's `Limited` word) |
| Reason while PELS holds it to hold the limit | `Holding your limit so your devices keep running` |
| Reason while PELS caps its charge | `Waiting to charge faster · 2.4 kW more needed` (the reduction from the charge observed when the limit began; `Waiting to charge faster` alone under 0.05 kW) |
| Reason while the battery plan charges from the grid | `Buying cheap electricity for later` |
| Reason while the battery plan stores solar | `Storing solar for later household use` |
| Reason while the battery plan supplies the home | `Using stored energy while power is expensive` |
| Reason while the battery plan keeps its charge | `Keeping stored energy for later` |
| Reason while PELS pauses scheduled discharge for EV charging | `Pausing scheduled discharge for EV charging` |
| Reason while PELS holds it without a battery plan, storing no solar: it covers the home's draw from the grid down to its minimum reserve (state `Supplying`, or `Waiting` with nothing to cover) | `Covering your home's use` |
| Reason while the battery plan sells stored energy | `Selling stored energy while export pays more` |
| Battery plan window, a sale | `Sell to grid` |
| Battery Plan and Setup, while another battery also has planning enabled | `PELS schedules your batteries together. The battery highest in your priority list plans first, and each next battery covers what the others leave. In each planned period the batteries either charge or supply.` (a battery left with nothing to do reads the ordinary `Waiting` / `Keeping stored energy for later`, never a fault) |
| Device page, a sale within a stricter export limit another battery's owner set | `Selling stays within 2 kW at your meter, the lowest export limit set on your batteries.` |
| Device page, selling opt-in under Plan charging with PELS | `Sell stored energy when profitable`; its limit field `Export limit at your meter (kW)` |
| Device page, selling decided | `Selling is planned. Estimated 0.43 EUR lower electricity cost than keeping the energy for your home over this plan.` / `Selling would not lower your cost in this plan, so PELS keeps the energy for your home.` / `Selling waits for an export price for every hour of the plan. PELS keeps planning for your home.` |
| Reason in its own mode (a battery PELS can drive) | `Waiting for PELS to take control` |
| Reason while a battery PELS can drive left a setpoint unanswered, through the back-off and the re-probe, until it answers one (any hold but Power-limit control off, whose own line stays) | `Did not follow PELS's request: trying again later` |
| The same, while its app reports running a mode of its own (a Sigenergy plant in its own EMS) | `Did not follow PELS's request: its app runs AI mode` (the mode as its app names it) |
| Reason in its own mode, control switch off (PELS never takes it over: no charge cap, no discharge, no surplus claim) | `PELS control is off: set its mode in its own app` |
| Reason in its own mode, its app rejected PELS's claim (a Sessy on its cloud login), for 6 h, or until PELS restarts or its controls change | `PELS can only watch it: its app does not accept control` |
| Reason in its own mode, a battery PELS cannot claim (no usable signed power setpoint, or no Homey/API mode to switch to) | `PELS can only watch it: its app does not give Homey control` |
| Reason in its own mode, a battery PELS drives through its app's Flow actions whose app lists its readings and fills none | `PELS can only watch it: its app reports no readings from the battery` |
| The same for an app that reads the battery over its local API (a Marstek on its local driver) | `PELS can only watch it: turn on the battery's Local API so its app reports it` |
| Reason in its own mode, a driver of a battery app that takes no power setpoint while the app controls the battery through its local-network driver (a Marstek on its Bluetooth or cloud driver) | `PELS can only watch this device: PELS controls this battery through its local network device` |
| Reason for an individual battery view that may overlap another device's readings | `PELS can only watch this device. Its readings stay separate from home battery totals` |
| Overview card of a battery in either no-readings state, which never gets a plan row | the same line, with a full stop, in place of `Waiting for an update.` |
| Reason in its own mode, a battery PELS drives through its app's Flow actions while no Homey API key with Flow permission is saved | `Add a Homey API key with Flow permission to let PELS control the battery` |
| Battery section, Homey API key block: no key / saved key not checked yet / Homey unreachable / how-to (the charger block's other lines and buttons unchanged) | `A Homey API key is needed for PELS to control this battery.` / `Check the saved key to let PELS control this battery.` / `Homey access is unavailable. Check the key and try again.` / `… One key works for all supported batteries, inverters, cars, chargers and appliances.` |
| Avoid paying to export, an inverter's row while its app's action cannot run: no key / key without Flow permission / action missing | `Add a Homey API key with Flow permission to let PELS control this inverter.` / `The key needs Flow permission. Replace it with a key that has this permission.` / `The action PELS needs is missing. Update the inverter’s app in Homey.` |
| Avoid paying to export, Homey API key block (shown once, when a listed inverter runs on the key; other lines as the battery block) | `A Homey API key is needed for PELS to control these inverters.` / `Check the saved key to let PELS control these inverters.` |
| Avoid paying to export, nothing to list | `No compatible inverter found. Its Homey app needs to offer a production limit or a zero-export mode PELS supports.` |
| Devices list, appliance group title / row switch (in the Managed column) / Limit and Price cells, the `—` placeholder's tooltip (Limit on a machine that can pause / one that cannot; Price) | `Appliances` / `Let PELS start {name}` / `PELS pauses an appliance only as a last resort, set on its page.` / `PELS does not limit this appliance.`; `PELS starts the program at the cheapest time.` |
| Appliance status on the Devices row and detail hero when no run is active | `No run planned` · `Did not start at 04:00. Its app refused the start.` · `Did not start by 04:00` · `Planned run cancelled at 22:10` · `Start simulated at 04:00. No command sent to the appliance.` · `Done at 05:40` |
| Appliance scheduled start and Ready by target, with dates in the home's time zone | `Starts 11 Jan 02:15 · Ready by 11 Jan 07:00` · `Ready by 11 Jan 07:00 · Waiting for electricity prices` · `Ready by 11 Jan 07:00 · Start time not chosen yet` · `Starts when there is room under your limit · Ready by 11 Jan 07:00` |
| Appliance starting, running, paused and unreadable status. A PELS-started run can carry its dated target as the supporting line, with a possible late finish where resolved. | `Starting` · `Running` · `Started 02:15` · `Target 11 Jan 07:00` · `May finish after the 11 Jan 07:00 target` · `Paused by PELS · Resumes when there is room` · `Paused · Resume it on the machine` · `PELS starts no program. It cannot read its record of this appliance.` |
| Appliance need, the row's second line and the hero's subline, only while its switch is on: no key / key without Flow permission (both stated by the key block on the page instead) / start card missing / remote start off / remote start on, no start offered / remote start to turn off and on for the next run | `Add a Homey API key with Flow permission to let PELS start this appliance.` / `The key needs Flow permission. Replace it with a key that has this permission.` / `The action PELS needs is missing. Update the appliance’s app in Homey.` / `Select a program and turn on remote start on the machine.` / `Select a program on the machine and leave it ready to start.` / `Turn remote start off and on again on the machine to plan the next run.` |
| Appliance with no reading yet, the same line whatever the switch (no `Unavailable` chip: the payload does not say whether Homey reports the device unavailable) | `Waiting for an update from this appliance.` |
| Appliance device page, the one settings card; each switch has only its label beside it and its description as a full-width supporting paragraph under the row | `Let PELS start this appliance` (`When you turn on remote start on the machine, PELS starts the program once, at the cheapest time before Ready by. Turn this off to cancel a planned run.`) · `Ready by` (`The target finish time for each run. Changing it moves a planned run.`) · `Maximum power`, suffix `W`, a text field with a numeric keypad, not under price-only control (filled: `Enter the highest power this appliance draws. At the cheapest time, PELS waits for room for that amount under your limit before it starts the program. If there’s still no room at the latest start, PELS starts the program anyway.`; empty: `Enter the highest power this appliance draws, in watts, to have PELS wait for room under your limit. Without it, PELS starts the program at the cheapest time.`; not whole watts, nothing saved, as the field's error text while the helper under it stays: `Enter the maximum power in whole watts.`) · `Pause when nothing else can be limited`, only on a machine that can pause (`PELS pauses the program only when every other device is already limited and your home is still over your limit, at most once an hour. It resumes its own pause when there is room, at the latest by the end of the next hour. A paused program can finish after Ready by.`) |
| Appliance device page, Homey API key block (directly under the hero, while the switch is on and the key or its Flow permission is missing; other lines as the battery block) | `A Homey API key is needed for PELS to start this appliance.` / `Check the saved key to let PELS start this appliance.` |
| Appliance settings toasts: saved / save failed / a map the runtime would refuse | `Saved` / `Failed to save the appliance settings.` / `These appliance settings cannot be saved.` |
| Homey API key block, removal confirmation (every page) | `Removing this key stops PELS from controlling the batteries, inverters, cars, chargers and appliances that use it. Batteries keep their last setting: set their mode in their own app.` |
| Battery section subtitle on the device page: drivable / one PELS can only watch | `Control and priority` / `What PELS sees` |
| Device-list row, a battery PELS cannot drive (watch-only or no setpoint): stands in for the Power-limit control switch, which is not shown | the card's reason line above |
| Fact line | `64 % charged`; in its own mode also `· supplying` / `· charging` |
| Overview hero, one battery supplying while PELS holds it for the limit (only while it supplies: a capped charge holds nothing) | `Sessy battery is supplying 2.4 kW to hold your limit.` |
| Overview hero, several | `2 batteries are supplying 4.2 kW to hold your limit.` |
| Overview hero, a battery supplying while devices are also limited | `Sessy battery is supplying 2.4 kW to hold your limit. Holding back 2 devices…` |
| Device page and setup's device list, Managed hint (what the switch does, so it reads the same on and off) | `Lets PELS control charging and discharging to store spare solar and hold your limit.`; with Power limits off, `Lets PELS control charging to store spare solar in priority order.`; where the owner turned off the control switch, `Shows its power and charge level on the Overview.` (never claim control PELS does not have) |
| Setup, `Choose what PELS does`, battery row | Switch `Plan charging with PELS` (the device page's), `PELS plans charging and household supply around your prices and solar. With planning off, PELS stores spare solar and otherwise uses the battery for your home, down to the minimum reserve.`; while off, a `Usable capacity (kWh)` field (`From your battery’s specification. PELS needs it to plan.`), empty until a capacity was saved, and the switch waits for it; while on, `Planned for 10 kWh usable capacity.` (+ ` The plan runs once you start managing.` in Simulation mode). Review lists `Plan charging with PELS on`. |
| Device page, Managed hint, a battery PELS cannot drive | `Shows its power and charge level on the Overview.` |
| Device page, control switch hint (greyed out while Managed is off) | `PELS can reduce charging from the grid or use the battery to hold your power limit. The battery shares spare solar with your devices in priority order.` |
| Device page, takeover notice (amber) | `You changed its mode in the battery app` / `PELS has stepped back and leaves it alone. Turn on Managed when you want PELS to use it again.` |
| Device-list row, takeover notice (Managed off) | `You changed its mode in the battery app. PELS leaves it alone until you turn on Managed.` |
| Device page, priority value | `N of M in <mode>` (e.g. `9 of 9 in Home`) |
| Device page, priority hint, control switch on | `Your priority order decides when the battery gets spare solar. When your home needs help holding its power limit, PELS uses available battery power before limiting devices.` |
| Device page, priority hint, control switch off (the priority readout stays) | `Let PELS control this battery so it can hold your limit and store spare solar when its turn comes.`; with Power limits off, `Let PELS control this battery so it can store spare solar when its turn comes.` |
| Device page and device-list row, the control switch of a battery PELS can drive (a load's Power-limit control; owner ruling 2026-11-30) | `Let PELS control this battery` |
| Device page, under Plan charging with PELS, control switch off | `Let PELS control this battery so it can run the battery plan.` |
| Device page, priority hint, with Power limits off (no limit to hold: its place decides only when it gets spare solar) | last: `Last in the list, it stores the spare solar the devices above it leave.`; above other devices: `It stores spare solar before the devices below it get any.` |
| Modes page note, under a list holding a battery PELS can drive (none for a battery it can only watch) | `<battery>: <priority hint for its place in this list>`, one per such battery |

In **Simulation mode** PELS plans the battery as live control would but sends
nothing, so the battery stays in its own mode. A battery PELS would hold reads
what it reports (`Supplying`, `Charging`, or `Own mode` when it reports
neither), never `Limited` or `Selling to grid`; one PELS would leave alone reads
`Own mode`, as under live control. Only the reason line names the hold,
hypothetically, with the `(simulation)` tag (source:
`BATTERY_SIMULATED_REASON_LINES` in `lib/plan/batteryStatusReadModel.ts`), and
the hero names the battery hypothetically, never as supplying, under the
`Simulation mode` chip rather than `Above reduction threshold` (the measured draw over
the safe pace is what the battery would cover):

| Hold | Simulation reason |
|---|---|
| Holding the limit | `Would hold your limit so your devices keep running (simulation)` |
| Capping its charge | `Would charge slower to hold your limit (simulation)` |
| Easing discharge for an exporting phase | `Would discharge less so L1 stays under your main fuse (simulation)` |
| Pausing scheduled discharge for EV charging | `Would pause scheduled discharge for EV charging (simulation)` |
| Covering the home without a battery plan | `Would cover your home's use (simulation)` |
| Battery plan: charge / store solar / supply / sell / keep | `Would buy cheap electricity for later` / `Would store solar for later household use` / `Would use stored energy while power is expensive` / `Would sell stored energy while export pays more` / `Would keep stored energy for later`, each with ` (simulation)` |
| Overview hero, a battery that would hold the limit | `Sessy battery would supply 2.4 kW to hold your limit.` (`2 batteries would supply 4.2 kW …` for several) |
| Overview hero, the same while devices would also be limited | `Sessy battery would supply 2.4 kW to hold your limit. 2 devices would be limited right now.` |

A battery PELS cannot drive (watch-only or no setpoint) is shown while
managed, without a Power-limit control switch or a Priority row on its device
page: its card's reason line says why, the device-list row repeats it, and the
Flow card that turns capacity control on refuses it.

Sources: `lib/plan/batteryStatusReadModel.ts` (card),
`packages/shared-domain/src/batteryControlCopy.ts` (the can-only-watch lines),
`packages/settings-ui/src/ui/planHeroSummary.ts` (hero),
`packages/settings-ui/src/ui/views/ContinuousBatteryPlan.tsx` (battery plan and selling),
`packages/settings-ui/src/ui/deviceDetail/batterySection.ts` and
`packages/settings-ui/public/index.html` (device page, Modes note),
`packages/settings-ui/src/ui/deviceListPresentation.ts` (device-list row).

## Solar surplus vocabulary

THREE per-device surplus controls share the `surplusWilling` opt-in; the label names what happens for that device's modality, and the device's own shape picks which one it gets:

| Concept | Label |
|---|---|
| Temperature device setpoint lift (toggle) | `Use solar surplus` |
| Binary dump-load posture (toggle) | `Run on solar surplus` |
| Stepped-load tracking posture, EV charger (toggle) | `Charge on solar surplus` |
| Stepped-load tracking posture, other stepped device (toggle) | `Match solar surplus` |
| EV charger, under `Charge on solar surplus` while it is on (toggle) | `Charge from the grid when the panels stop` |
| Its supporting text | `When your solar panels stop producing, PELS charges as usual. While they produce, it waits for surplus.` |
| Its line where no solar device in Homey reports production | `Add your solar panels or inverter to Homey so PELS can see when they stop. Until then, it waits for surplus.` |
| Temperature card reason while lifted | `Raised to use your solar power` |
| Dump-load or tracking card reason while running on surplus | `On to use your solar power` |
| Dump-load or tracking card reason while held off | `Waiting for solar surplus` |
| Tracking card reason while held off (EV charger, other stepped device): names the surplus its lowest running step needs, the allocator's own floor | `Waiting for 4.1 kW of solar surplus` |
| Overview hero, devices waiting for solar surplus (never counted as held back) | `1 device is waiting for solar surplus.`; beside devices a limit holds, `Holding back 3 devices, 1 waiting for solar surplus, 2 so the house stays under 12.0 kW.` |

`Charge from the grid when the panels stop` names the trigger the runtime uses, the panels' production, never the clock: say "when the panels stop", not "after sunset". While the panels are not producing the charger is an ordinary managed charger, so its card carries the ordinary reasons and no solar line.

Sources: `lib/plan/planTemperatureCardText.ts` (the two card reasons), `PLAN_STATE_AWAITING_SOLAR_SURPLUS_STATUS` and `formatAwaitingSolarSurplusNeedStatus` in `planStateLabels.ts`, and `packages/settings-ui/src/ui/solarSurplusTrackingCopy.ts` (every tracking string).

**A target a price level moved.** While the price level is what holds a
temperature device's planned target off its mode target, the running or idle
card says so: `Raised while power is cheap` / `Lowered while power is
expensive`. The verb is the target's own number, so a cooling unit reads
`Lowered while power is cheap`. The solar line above wins when a lift is what
the plan commands, a held card keeps the reason that holds it, and an `Off`
card shows no target line. The device's own idle diagnosis wins too (`Not
drawing power`, the setpoint-cap line): a cheap-hour raise above a heater's own
cap is exactly what produces the cap. Source: `resolvePriceTargetReason` in
`lib/plan/planTemperatureCardText.ts`.

### Who may start a device

| Concept | Label |
|---|---|
| Per-device start policy (toggle) | `Only PELS starts this device` |
| Card, while the policy is holding the device off | `Waiting for a smart task` |

The start policy is offered for a device that has used Smart tasks (one stored,
or one in task history, the evidence the "Keep {device} within Smart tasks"
suggestion also reads), a device whose first task is being created, or one
already opted in. Shared Zaptec charging setup also offers it when the charger
needs the policy for built-in current control. **Charging current** names the
chargers that need it and links to their **Only PELS starts this device** row.

**The start rule.** One sentence states who starts a managed device PELS can
switch, from its settings (`packages/settings-ui/src/ui/deviceStartRule.ts`). A
Smart task shows it in its `When the task is done` card with the device's name
(shown with `it` below). The device page does not repeat it under Power-limit
control: that section keeps one help line. Every sentence opens with `PELS`.

| Settings | Sentence |
|---|---|
| Power-limit control on | `PELS turns it on whenever power allows, even after it was turned off elsewhere.` |
| ... with `Leave off until turned on again` | `PELS turns it on whenever power allows, unless it was turned off elsewhere.` |
| ... with a solar-surplus setting the runtime applies (the surplus pool is reachable, the device is in the Main home) | `PELS runs it on your solar surplus.` |
| Power-limit control off, `Only PELS starts this device` | `PELS keeps it off until a smart task needs it. If it is started elsewhere, PELS turns it off again.` |
| Power-limit control off | `PELS does not start it. If it is started elsewhere, PELS leaves it running.` |

The `When the task is done` card says more for the last row, because a task's end
at the ready-by time applies the device's limiting action under Power. Until then
the task decides, also once its goal is reached (owner ruling 2026-10-17):
`At the ready-by time, PELS limits {device} as set under Power, such as turning
it off. After that, PELS does not start it, and leaves it running if it is
started elsewhere.` Nothing is stated until the settings the rule reads have
loaded.

The toggle's hint says what happens: *"If this device is started in Homey, on the
device, or by another Flow, PELS turns it off again. It runs when a smart task
needs it to, and not otherwise."* A second hint appears when the device has no
smart task, because that is the case where the setting means the device never
runs at all: *"This device has no smart task, so nothing will start it while this
is on."*

**The card has no copy for this policy, by ruling (2026-09-10).** The device reads
`Off` and stops there. It is not being held back from anything — off is its
baseline, which is what its owner configured — so the reason code is deliberately
absent from `HOLD_REASON_CODES` (`planCardGrammar.ts`), the same way
`externalOffHold` is, and `formatDeviceReasonUserFacing` returns the empty string
for it exactly as it does for `keep`. No new string, and no card-side branch to
decide one.

When a smart task IS governing the device, its own reason is more specific —
waiting for a car's state of charge, waiting for cheaper hours — and wins on its
own, with no precedence rule needed here.

**A device the policy holds while it is ALSO opted into solar surplus reads the
start policy's line, not "Waiting for solar surplus" (2026-09-10)** — `Off` once
the device is actually off, `Limited` for the cycle in between, as above. The policy
wins the behaviour — surplus is not a PELS start, so the device stays off when the
sun arrives — and the card names the posture that is actually holding it. Naming
the surplus one instead promised a resume that would never come, and sent the
owner to tune an export threshold that could not release the device.

The tracking toggle is the one place the label varies by device kind, and it varies because *what happens* varies: a charger's level is a charging current, a generic stepped load's is a level. Both are resolved from `resolveDeviceDetailKind`, never hardcoded per screen.

**A stopped tracking device can still be drawing, and the card does not yet say so.** `Waiting for solar surplus` is honest for the default `turn_off` shed action — the device really is off. For a device whose Power limiting is set to a level, the solar stop parks it on that level, so the card reads "waiting" while it draws. That is a known gap, accepted deliberately when the floor selector was removed rather than overlooked: the alternative was a second per-device setting duplicating Power limiting. The fix belongs with the stepped card's reason line, which does not render the surplus vocabulary at all yet.

**One toggle is the whole control, and that is deliberate.** There is no per-device "what happens when the surplus runs out" setting: when the surplus cannot fund a device's lowest level, PELS stops it, and *where* it stops is the answer the **Power limiting** section already gives for every other kind of stop. A second selector would be the same question asked twice, in two vocabularies and two units, on one panel — and the Power limiting one is the better of the two, because it lets the owner name the level.

The dump-load toggle's helper copy states the reconcile contract explicitly, because the user must learn from the toggle itself that a manual ON gets corrected. Its hint reads `PELS keeps this device off and turns it on when you have enough solar surplus to cover it. Not for your only water heater: on a run of cloudy days it would stay cold.`, and while the switch is on a second hint adds `If you switch it on yourself while there is no surplus, PELS will switch it off again.` ("enough … to cover it" is load-bearing — the allocator reserves the device's own restore draw before engaging, so a trickle of export is not enough.)

Without a whole-home meter the surplus is an estimate, and the owner-facing name of the house's share is `Power to keep for the house` (Limits & safety, Home control). Copy shared by both kinds of home says `solar surplus`, not `exporting`: a meterless home cannot see export.

The toggle is disabled (with a hint stating why) only while Power-limit control is off in a metered home; without a meter there is no Power-limit control and the toggle itself lets PELS control the device: `Turn on Power-limit control under Power first. PELS needs it to switch this device on and off.` (It mirrors the runtime gate: the posture only takes effect when PELS actually controls the device's on/off — managed AND power-limit-controllable.) An active Smart task does not disable it, here or on "Charge on solar surplus": between the periods a task books, the device keeps following its surplus setting (owner ruling 2026-11-17), as the note under the switch says.

The hint's second sentence warns against the cold-tank trap. Do not soften the water-heater warning; a multi-day cloudy stretch means the tank never heats (comfort and legionella risk).

Internal terms that stay internal: `dump load`, `surplusOnly`, `surplus hold`, `eligibility`, `posture`. Say what happens ("PELS keeps this device off…"), never "hold"/"shed"/"eligible" in user copy.

### Leave off until turned on again

| Concept | Label |
|---|---|
| Setting name (device Setup) | `Leave off until turned on again` |
| Overview state word while held | `Off` |
| Overview reason line while held | `Turned off elsewhere — turn it on to resume` |

Internal name for the state is **external-off hold** — "external" means outside
PELS, and it does not claim a human necessarily performed the action. Keep that
name out of user-facing text. Source: `PLAN_STATE_EXTERNAL_OFF_HOLD_STATUS` in
`planStateLabels.ts`.

The switch is offered for a device PELS can switch on and off while
**Power-limit control** is on: it is that switch's sub-option, and with power
limiting off PELS does not resume the device, so there is nothing to decide
(owner ruling 2026-10-10). An opted-in device keeps the row whatever the state,
so the opt-out stays reachable. It is disabled while **Managed by PELS** is off.
A charger that cannot distinguish an outside stop shows the switch disabled and
off, even with a stored opt-in. The Tesla app’s battery device supports outside
stops while the vehicle reports a stop from charging. Detection is
plan-independent (`lib/observer/externalOffHoldDetection.ts`), and it does not make
the hold safe to pair with Flows: a Flow that turns the device off arms the hold,
and a later Flow that only turns Power-limit control on does not start the
device again. Do not write copy that recommends the hold for Flow-booked hours;
`docs/configuration.md` states the caveat instead.

| When | Hint |
|---|---|
| The charger cannot distinguish an outside stop | `PELS cannot tell when charging is stopped from outside PELS on this charger.` |
| Power-limit control is off, device opted in | `Turn on Power-limit control above first — this setting applies when PELS controls whether the device runs.` |
| The device has a temperature target (information only) | `This covers on and off only. PELS still sets this device’s temperature as usual, unless Keep the new temperature is selected above.` |
| The device has an active smart task (information only) | `This device has an active smart task. In its booked hours, PELS can turn the device on when there is available power, even after it was turned off elsewhere.` |

The hold is the on/off axis only and says nothing about a setpoint
(`notes/temperature-ownership.md`). The temperature hint exists because an
owner who tests the hold assumes PELS has let go of the device entirely, then
reads the mode target being re-applied as a bug.

## Smart task vocabulary

Source of truth: `packages/shared-domain/src/smartTaskCopy/deadlineLabels.ts`. Pull every label from `deadlineLabels(kind, progressDirection)` rather than hardcoding strings. Temperature tasks use `increasing` for heating and `decreasing` for cooling; an unresolved direction uses neutral temperature wording, and legacy records without a direction retain the original heating wording. EV state of charge always increases.

| Concept | Heating temperature task | Cooling temperature task | EV-SoC device | Energy task (on/off device or EV charger) |
|---|---|---|---|---|
| Kind chip | `Temperature` | `Temperature` | `EV` | `Energy` |
| Hero section label (eyebrow — pending hero only) | `Heating smart task` | `Cooling smart task` | `EV smart task` | `Energy smart task` |
| Live state chip — active (pending hero only) | `Heating` | `Cooling` | `Charging` | `Running` |
| Live state chip — building plan (pending hero / list) | `Waiting for a plan` | `Waiting for a plan` | `Waiting for a plan` | `Waiting for a plan` |
| Live state chip — plan ready, first hour later (list only) | `On track` | `On track` | `On track` | `On track` |
| Live state chip — session ended (pending hero / list) | (n/a) | (n/a) | `Paused — unplugged` | `Paused — unplugged` for EV chargers |
| Live state chip — device no longer managed (pending hero / list) | `Paused — not managed` | `Paused — not managed` | `Paused — not managed` | `Paused — not managed` |
| Live state chip — Respond to prices off (pending hero / list) | `Paused — prices off` | `Paused — prices off` | `Paused — prices off` | `Paused — prices off` |
| Live state chip — on track, no active hour | `On track` | `On track` | `On track` | `On track` |
| At-risk chip | `At risk` | `At risk` | `At risk` | `At risk` |
| Cannot-finish chip | `Cannot finish` | `Cannot finish` | `Cannot finish` | `Cannot finish` |
| Device load series (legend) | `Heating` | `Cooling` | `Charging` | `Running` |
| Measured device series (legend) | `Measured Heating` | `Measured Cooling` | `Measured Charging` | `Measured energy` |
| Background load series | `Background usage` | `Background usage` | `Background usage` | `Background usage` |
| Progress series (legend) | `Temperature` | `Temperature` | `Charge level` | `Energy delivered` |
| Active-hour tooltip word | `Heating` | `Cooling` | `Charging` | `Running` |
| Target unit | `°C` | `°C` | `%` | `kWh` |
| Plan inputs card title | `About this estimate` | `About this estimate` | `About this estimate` | `About this estimate` |

An energy task has no level of its own that PELS learns a rate for (its rate is exact, one kWh per
kWh), so its `About this estimate` card shows no per-unit rate row. Its current value is a running total: `2.0 kWh delivered`, never `2.0 kWh now`.

The estimate card leads with `Guaranteed power`, followed by `Latest power reading`.
Show `At least … kW`: the current revision's minimum planning power is a lower
bound, not the full per-period reservation. Individual periods may reserve more.
The guarantee applies during scheduled operation, conditional on forecast background usage and expected higher-priority
usage being correct. House power limits still apply. Do not substitute task-start
power, configured device steps, or measured draw when the revision supplies no
planning power. The measured value is a latest reading, not a promise of fresh
telemetry or future power. A measured zero remains visible.

Show the device's resolved priority and explain the expected higher-priority usage
subtracted before reserving power. Priority 1 has no higher-priority devices;
priority 2 explicitly accounts for priority 1. `Review power guarantee` opens the
existing task editor with permissions expanded, their consequences, and its
existing preview before saving. `Change target or deadline` also opens the editor.
The review links to Modes for changing priorities. Energy tasks use `Measurement details`
instead of `Learning details` because their delivered energy is counted directly. Granting a permission alone
must not promise an improved forecast. Pause permission holds lower-priority
resumes; it does not switch running devices off.

Keep energy learning evidence under a collapsed `Learning details` disclosure,
separate from the guarantee. Sample counts, confidence, and the last accepted
sample describe the energy estimate, not live power or deadline certainty.

The live deadline-plan hero shows only the kind chip plus a risk/failure chip
(`At risk` or `Cannot finish`) and confidence as `Estimating` / `Refining` when
learning is in progress, except on true cannot-finish heroes where the
cannot-finish chip and reason own that row. The headline carries normal live
state directly (`Heating from HH:MM`, `Cooling from HH:MM`, `Charging now`, `On track — no action
needed yet`), so a separate state chip duplicated information. A booked hour that has
started reads `Charging now` only while the device's Overview card reads `Running`;
otherwise (Limited, Resuming through its countdown, Idle) it reads `Planned to run
now`, the device widget's words. In a period booked without planned energy the headline
is `Heating when power is available` (`Heating now` while it runs), never the next planned start, and the list
card and widgets leave their start time out. A satisfied task's page adds `PELS holds the device
until the ready-by time.` only while the device card shows that hold: with price
optimisation off, or in an hour the task booked, nothing holds it. The pending hero
and the smart-task list still emit a state chip because there the state is the
only available signal.

The **live** hero also drops the section-label eyebrow (`Heating smart task` /
`EV smart task`). The panel's `.pels-appbar` title row already says `Smart task`
and the kind chip already says `Temperature` / `EV`, so the eyebrow stacked the
kind a third time. This mirrors the history-detail hero, which dropped its
same-word `Smart task` kicker in the navigation-chrome unification. The
**pending** hero keeps the eyebrow — it carries no kind chip, so the eyebrow is
that hero's only kind signal.

Confidence chips use the same short vocabulary on the live hero and active
smart-task list: low confidence is `Estimating`, medium confidence is
`Refining`, and high confidence renders no chip. The chip now appears **only
during genuine cold-start** — when the rate is bootstrap-sourced or has fewer
than `MIN_LEARNED_SAMPLES_FOR_CONFIDENT_CHIP` (4) accepted samples — and is
**silent on `on_track`** as well as `cannot_meet`. A learned rate that sits at
`low` confidence forever (thermal devices, from inherent per-hour variance) is
no longer treated as cold-start, so it renders no chip rather than nagging a
settled task. The energy estimate instead shows as a range
(`expected…planned`, e.g. `8.0–10.0 kWh`) on the detail hero; the range
collapses to a single figure once the buffer fades with learning. The range
itself signals approximation — no narrating sentence sits beneath it.

Rule: a temperature device must never render the words *charge*, *charging*, or *EV* in user-facing text.

### EV departure charging

Battery-level Smart tasks offer **When to charge**. **Cheapest times** uses the
usual price-based schedule. **Close to ready-by** prefers later times and is
available on on/off chargers. Compatible chargers also offer **Final charge
near ready-by**. It reserves a small final charge at low current. The form tells
owners to turn on preheating in the car separately.

A schedule that stores a choice, **Cheapest times** included, applies it at
each occurrence, and its row shows the choice. A schedule saved without one
keeps the Smart task's own preference, as a Flow card does: its row shows no
choice and its editor leaves **When to charge** empty until the owner picks one.

Show the reserved final low-current window in the preview, task list, and
task detail, even while the schedule chart is unavailable. Dashed borders
and the period readout identify its booked periods. When
no window fits, show `No final low-current window fits. PELS uses its usual
price-based schedule.` in the preview, task list, and task detail. When a
previously scheduled window no longer fits, the detail and list explain that
the final low-current window no longer fits. Keep the feasibility verdict
visible alongside the notice.

### Smart task goal for a charger with no battery level

A charger that is plugged in while PELS has no battery level for the car is offered an energy task
on every creation surface: the Smart tasks page's `New smart task`, the device page's
`Add smart task` and the `Create smart task` widget (`resolveSmartTaskCreationKind`). A battery
target cannot be planned without the level, so offering one there sets up a task that waits all
night. The widget's quick targets are `10 kWh`, `20 kWh`, `30 kWh` and `40 kWh`, minus any the
charger cannot deliver within the published prices. Unplugged, or once a level arrives, the
surfaces offer the battery target again. The picker still lists and draws it as an EV charger. The
Flow cards name their own goal and are unaffected.

### A smart task capped below its target by the car's own charge limit

An EV task whose car's own charge limit sits below the task's target plans to that limit. A car
stopped there has not met the task (owner ruling 2026-12-26: a device's own stop short of the
target never reads as met). Before the car gets there the plan's own verdict stands; once it has
stopped there the task reads **`Device idle`**, keeps trying, and holds no extra permissions.
Raising the car's limit reopens the task and PELS charges again. The surfaces show the limit
wherever the task has a plan (`resolveReportedCarChargeLimit`: `limitValue < targetValue`). A
configured limit reported by the car's Homey app or a Flow reaches these surfaces; a car that stops
at a limit it does not report reads `Device idle` with the rows in "Device idle tasks" below. A
live surface says `Raise the car’s charge limit to continue the task.`; an ended run says `Raise the
car’s charge limit to reach the target next time.` (`RECOURSE_RAISE_CAR_LIMIT`,
`RECOURSE_RAISE_CAR_LIMIT_NEXT_TIME`):

| Surface | Copy |
|---|---|
| Detail hero reason line, before the car gets there | `Your car stops at its own charge limit of 70%, below this smart task’s 80% target. PELS charges it to 70%.` |
| Detail hero reason line, once the car stopped there | `Your car stopped at its own charge limit of 70%, below this smart task’s 80% target. Raise the car’s charge limit to continue the task.` |
| Smart-task list card beside `Target 80 %` | `Car stops at 70%` / `Car stopped at its limit of 70%` (`resolveSmartTaskCarLimitLine`, `resolveSmartTaskDeviceIdleCause`) |
| Smart tasks widget why line and recourse, once the car stopped there | `Car stopped at its limit of 70%.` / `Raise the car’s charge limit to continue the task.` |
| Detail chart card, once the car stopped there | title `Will it reach 80% in time?`, stateline `Now 70% · target 80%` (untoned) |
| Detail hero "Delivered so far" line, before the car gets there | `Delivered 5.0 kWh · 40% → 55% of the car’s 70% limit` |
| Goal field (New smart task page and widget, task editor), goal above the limit | `Your car is set to stop at 70%. PELS charges it to 70%. Raise the car’s charge limit to reach this target.` |
| Past-task detail headline, a run that ended there (`device-idle`) | `The car stopped charging at 70 %, below this smart task’s 80 % target.` |
| Past-task detail supporting line, the same run | `Raise the car’s charge limit to reach the target next time.` |
| Past tasks list `Why:` and widget ended detail, the same run | `The car stopped charging at 70 %, below this smart task’s 80 % target. Raise the car’s charge limit to reach the target next time.` |
| Past-task sentence, an archived run met there (`met-at-car-limit`) | `Your car's own charge limit is below this smart task's 80 % target. PELS counted the run as done at 70 %.` |

The health verdict comes from `resolveEffectivePlanStatus`; the list, widget and detail also
apply the session-pause presentation. Once the car has REACHED its limit it applies ahead of `Paused —
unplugged`: an Easee ends the session at the car's limit and reports unplugged with the car still
in, and telling that owner to plug in would be wrong. A car unplugged on its way to the limit
reads `Paused — unplugged` on the list, widget and detail page, including after a schedule was
committed. The detail uses the unplugged hero instead of a retained car-limit reason; the
committed schedule and car-limit observation stay retained for reconnection. The Flow status
condition and trigger follow the same rule.
Durable exclusions (`Paused — not managed`, a separate meter) and a pending plan outrank it. The
list card's car line shows beside `On track`, `At risk`, `Cannot finish`, `Device idle` and
`Satisfied`, never beside a pending, paused or unavailable chip; a confirmed device-side cause takes
the line on an at-risk or cannot-finish card. With no current reading after a reached car limit
the detail page shows the `Device idle` chip, with the list card's car line as its headline in
place of `Waiting for the first state-of-charge reading` and the car-limit line as its body; only
the progress content is left out. A car unplugged before it reached its limit is just unplugged on
every surface, the Flow status cards included (`resolveReportedCarChargeLimit`).
The hero offers no settings button. Progress on the detail page counts to the car's limit
(`now 55% of the car’s 70% limit`), as the Needs figure does, and the line is left out once
nothing remains. A run that still stops at the limit at its deadline ends `device_idle`; a final
reading within the end-of-run tolerance of the target still ends met. Runs archived as met with
`metReason: 'observed_limit'`, and runs archived between 2026-10-04 and 2026-12-04 as missed with
the car's limit as their cause, keep their outcome. A run in flight that was saved as met at the
limit resumes unmet. The words come from `smartTaskCopy/shortfallCauses.ts` /
`deferredPlanHistoryPostmortem.ts`.

### A charger stopped at the car's own charge limit

Under Power-limit control, or with **Only PELS starts this device** on, a charger stops at the
lower of **Charge to a battery level** and the charge limit the car reports (`resolveReachedCarLimitPercent`). The card
states the active constraint when it is one the owner did not ask for: a car limit below the setting
or the smart task's goal. Where the two are equal the car charged as far as asked, so there is no
constraint to name and the card reads as at a reached setting. The line never tells the owner what
to do. The words come from `packages/shared-domain/src/carChargeLimitCopy.ts`:

| Surface | Copy |
|---|---|
| Overview card, the car's limit set the stop | **Idle**, fact line `Not charging · 80 %`, reason `At the car’s own charge limit (80%)` |
| Overview card, the setting set the stop, or equals the car's limit | **Off**, reason `Reached its battery target (80%)` (unchanged) |
| Device page, setting off and a car limit known | `The car stops at its own limit (80%).` |
| Device page, setting above the car's limit | `The car’s own limit (80%) is lower, so charging stops there. Now 72%.` |

The card's three parts stay the same for as long as the stop lasts, whatever the charger reports of
it, on its own or in a shared installation, during a smart task and after it: never `Limited`, `Resuming`, `Held back` or `Paused`, which promise that PELS is about to
resume, and never `Smart task reached its target` or `Reached its battery target` for a car
stopped below the goal. An energy smart task still tries the car in the hours it
books, and the card shows that try. The line leaves at the next plan after the limit is raised or the level
falls more than 3 points below it. Never write `Car is full`: the car is at a limit its owner set.

### Device idle tasks

The live list, detail, widget and Flow status use **Device idle** for a task whose device stopped
short of the target on its own while PELS allowed it to run: a metered energy task with confirmed
permitted idle, a car at its reported charge limit, or a car the EV car link reports idle at a
limit it does not report. The task keeps trying and can reopen
before the deadline; while the device refuses it holds no extra permissions. The Flow condition's
dropdown keeps its label `Tentatively met` for the same `device_idle` value.

| Surface | Copy |
|---|---|
| Status chip, list and widget | `Device idle` |
| Smart tasks page hero | `1 smart task with an idle device` / `2 smart tasks with idle devices` |
| Smart tasks page hero subline, the first idle task with its list card line | `Zaptec Go: Car stopped at its limit of 70%.` |
| Settings live detail, any other device | `The device stopped taking power while PELS allowed it to run. For example, a water heater stops heating when it reaches its set temperature. It can draw again when power is available.` |
| List card line, any other device | `Device stopped taking power` |
| Widget why-line, any other device | `The device can draw again when power is available.` |
| Car at its reported limit | the car-limit rows in the section above |
| Car link stop at an unreported limit, hero reason line | `Your car stopped at its own charge limit, below this smart task’s target. Raise the car’s charge limit to continue the task.` |
| Car link stop at an unreported limit, list card line | `Car stopped at its own limit` |
| Car link stop at an unreported limit, widget why-line and recourse | `Your car stopped at its own charge limit.` / `Raise the car’s charge limit to continue the task.` |
| Detail chart card, energy task | title `Energy delivered`, stateline `Delivered 2.0 kWh · target 6.0 kWh` |
| Detail chart card, battery or temperature task | its usual title (`Will it reach 80% in time?`), stateline `Now 70% · target 80%`, untoned |
| Past-task detail headline, car link limit | `The car stopped at its own charge limit, below this smart task’s target.` |
| Past-task detail supporting line, any car run | `Raise the car’s charge limit to reach the target next time.` |
| Past-task sentence, any other device | `The device stopped taking power while PELS allowed it to run.` |
| List and widget time prefix | `Due` |

An energy task's detail shows the energy delivered (`formatDeliveredEnergyOfTarget`) and omits the
projected trajectory and upcoming energy bookings; a battery or temperature task shows no
delivered line. Its past-task row reads `7.0 kWh delivered · target 10.0 kWh`; any other kind
keeps the `start → final · target` arrow. A past car run gets no `Review device` button: its
supporting line names the car-side action. The active Flow status tag `device_idle` refers to this
reversible state. The same value on **Smart task ended** reports the terminal archive outcome.

### Live causes on an at-risk or cannot-finish task

A task whose plan is healthy can still be held back by something outside the plan. Only these
causes downgrade its status, and each one has its own copy on every surface through one resolver,
`resolveSmartTaskLiveCause` in `smartTaskCopy/shortfallCauses.ts` (the hero reason line, the list card's line
beside the target, the widget why-line and recourse). The hero offers no settings button for any of
them, and on an at-risk hero its live-state headline (`Charging now`) is suppressed: the fix is on
the device or in the car.

| Cause (reason code) | Widget why-line | List card line | Hero reason line | Widget recourse |
|---|---|---|---|---|
| Car delaying charging (`objective_device_schedule`) | `Your car is delaying charging on its own schedule.` | `Car is delaying charging` | `Your car is delaying charging, for example on its own charging schedule or smart charging. Turn that off in the car so PELS can charge it before the deadline.` | `Turn off the car’s own charging schedule or smart charging.` |
| Device took no power through 15 minutes of permitted delivery (`objective_not_accepting_energy`) | `Device stopped taking power.` | `Device stopped taking power` | `The device stopped taking power while PELS allowed it to run. Check the device. For example, a water heater stops heating when it reaches its set temperature.` | none |

Precedence: the off action first, then the confirmed device-side stops. A car at a limit it does
not report reads `Device idle` with the car-limit copy (see "Device idle tasks"), not a live cause
here; the car's other stops keep the task `At risk`. A car's known charge limit is not a live cause: the
task plans to it (see the section above). List card lines carry no final period, like the other short
lines beside the target; with no current reading the same line is the detail card's headline. The car rows come only from the EV car link,
whatever the task's kind; the not-accepting row is device-neutral and never says *charge*. PELS's
own decisions never downgrade a status: limiting for the peak demand target, the daily budget or a
higher-priority device, and the settle after a command, are already in the plan, and treating them
as live risk flipped the chip (and the status Flow) on every shed cycle. They still appear in the
past-task explanation.

An at-risk task with no live cause and no budget cause uses the widget's hedged line on the detail
hero too (`Limited time left before the deadline.`), with no device button. When higher-priority
tasks and devices take the room the house limit leaves (`floorShortfallCause:
higher_priority_load`: the window would fit the need without them), that line is `Other devices use
the power your limit allows before the deadline.` instead, and the create preview reads `At risk.
Other devices use the power your limit allows before the deadline.`, because the window is not what
is short; the `Not enough time …
Lower the target` sentence and `Adjust device` belong to `Cannot finish`. A budget cause keeps the
hero's own sentence on an at-risk task as well (`Today's daily budget is fully booked. Lower it …`,
or the contributing variant), because it names what to change on the Budget tab, which `Open
Budget` opens; the widget's shorter row hedges it (`Today’s daily budget may run out before the
deadline.`).

Every create-preview verdict line reads `{verdict}. {cause}`, one separator for all of them and
never a dash: `Cannot finish. Not enough usable time before this ready-by time.`, `At risk. This
may need most of the available window.`, and with a budget cause `Cannot finish. Today’s daily
budget runs out before the deadline.` or `At risk. Today’s daily budget may run out before the
deadline.` (the contributing variants likewise). Source: `resolveSmartTaskPreviewStatusCopy` in
`smartTaskCopy/createEditCopy.ts`. The same rule holds for the preview's other lines and the
editor's confirmations: `Can’t preview this yet. {reason}` (`Can’t preview this yet. PELS needs a
current device reading.`), `This goal is already met, so there is nothing to schedule.`, `This is
an estimate. The actual run may differ as prices and other tasks change.` (the Held-back rescue
sheet shares it, `planStarvation.ts`), `Off unless you turn them on. PELS uses them only to meet
this deadline.`, `Smart task updated. The earlier run is now in Past tasks.` and `Smart task
updated. The new permissions apply to this run.`

### Smart task list status chips

The smart-task list uses one chip per task. Source: `SMART_TASK_LIST_STATUS_LABELS` in `smartTaskCopy/listStatus.ts`.

| Chip | Meaning |
|---|---|
| `Waiting for a plan` | Pending; no current plan allocation yet. The task can be waiting for its planning turn or for prices through its deadline; the reason line names the cause. |
| `Paused — unplugged` | EV: charging task is paused because the car is unplugged or the session ended. |
| `Paused — not managed` | "Managed by PELS" is off for the device, so PELS plans nothing for it. The task is **paused, not ended** — it resumes on the next cycle after the device is managed again, and nothing about it is deleted. Both kinds can reach this state. |
| `Paused — prices off` | **Respond to prices** is off for the home, so PELS plans no Smart task. The task is paused with its goal kept, also when an earlier plan was committed, and resumes once the switch is on again. Never `Waiting for a plan` for this state. The remedy names one path, `Settings → Price-aware devices` (`RESPOND_TO_PRICES_SETTINGS_PATH` in `smartTaskCopy/pendingReasons.ts`). |
| `Paused` | A temperature hold on the device takes priority, so the task waits with its goal kept (`A temperature hold takes priority over this task.`). |
| `Unavailable` | The device moved to a separately metered home, where Smart tasks do not run. |
| `On track` | PELS currently expects the task to reach the target — including when the plan is allocated and healthy but its first hour is still in the future. |
| `At risk` | Plan exists but there is limited time or room left, or a live cause outside the plan holds the device back (see "Live causes on an at-risk or cannot-finish task"). |
| `Cannot finish` | Not enough usable time or energy delivery before the deadline. |
| `Device idle` | The device stopped short of the target on its own while PELS allowed it to run; the task keeps trying (see "Device idle tasks"). |
| `Satisfied` | The observed target is met. PELS resumes tracking if a later reading drops below it. |

**`Scheduled` is retired as a status chip** (2026-07 coherence sweep): a task
whose plan is allocated and healthy answered "am I on track?" with
`Scheduled` on the list card and `On track` on the detail hero — two words
for one state read as a discrepancy. The list chip now says `On track` (same
`ok` tone as the `on_track` id); the card's `Starts` row still carries the
start time. `Scheduled` remains valid as a plain **schedule/when-window
label** — the create-widget preview row, the Held-back-devices rescue
preview's when-row, the smart-tasks widget trajectory's run-band key, and
"N scheduled hours" prose — just never as a status chip.

Internal note: the `DeadlineLiveState` enum value is still spelled `queued`
(used in chip-tone resolvers and the list status id) so log schemas and JSON
contracts remain stable — only the user-visible chip label changed. `queued`
and `on_track` now share one label and tone; the distinction stays internal.

The dashboard widget's compressed row variants are registered:
`Unplugged` (for `Paused — unplugged`), `Not managed` (for
`Paused — not managed`), `Prices off` (for `Paused — prices off`) and
`Temperature hold` (for `Paused`) — the widget row at 320–480 px has roughly half the
list card's width and the full em-dash forms truncate. Source:
`SMART_TASK_WIDGET_STATUS_LABELS` in `smartTaskCopy/listStatus.ts`. The same compressed
forms are the sanctioned inline status words on the list card's Ready-by line
(where the full form's own em-dash would double the separator).

**Retired 2026-08-23 — do not reintroduce:** `Paused — not charging yet` (the
chip label), `Not charging yet` (its compressed widget / Ready-by word), and
`Not drawing power yet` (`EV_NOT_RESUMABLE_CARD_LINE`, the device-card variant).
All three belonged to the `paused_not_resumable` status id, which went with the
`objective_charger_not_resumable` lane — deleted after production logs showed
nothing had ever produced the code. The paused bucket's ids
(`paused_unplugged`, `paused_unmanaged`, `paused_prices_off`) are no revival of
that wording: each names a state the owner can act on — replug the car, turn
"Managed by PELS" back on, or turn **Respond to prices** on — whereas `paused_not_resumable` claimed a charger was
connected and undriveable, which nothing could ever observe.

#### Empty-state headlines

The smart-task list distinguishes two zero-active-card states by whether the
Past tasks archive has any finished runs. The `Past tasks` action opens the
archive on its own page. Headlines come from
`DEADLINES_LIST_BASELINE_HEADLINE_BY_STATE` in
`packages/settings-ui/src/ui/deadlinesListHero.ts`; the first-run body is
`SMART_TASK_LIST_CREATE_HINT` in `smartTaskCopy/createEditCopy.ts`.

| State | Headline | When |
|---|---|---|
| First run (no history) | `Add your first smart task` | No active cards and the Past tasks archive is empty. The body, `No smart tasks yet. Set a goal and ready-by time for a managed device. PELS will choose when it runs.`, sits beside the page's `New smart task` action. |
| Between runs (history exists) | `No smart tasks scheduled` | No active cards and the archive has finished runs. The body (`DEADLINES_LIST_BETWEEN_RUNS_BODY`) points to Past tasks. |

#### Creating, editing, and clearing a task

Source: `SMART_TASK_CREATE_PAGE_COPY`, `SMART_TASK_EDIT_COPY` and
`SMART_TASK_AFTER_TASK_COPY` in `smartTaskCopy/createEditCopy.ts`; the create flow shares the
widget's field, preview, and error strings (`CREATE_SMART_TASK_WIDGET_COPY`).

| Concept | Label |
|---|---|
| Smart tasks page action | `New smart task` |
| Device page, Temporary card's Smart task row (absent while checking and when the check fails), no task | `Smart task` / `Reach a target by a time, at the cheapest hours` / `Add` |
| Device page, Temporary card's Smart task row, open task | `Smart task` / `Target 65 °C · Ready by …` / `View` |
| Picker prompt | `Choose the managed device the task is for.` |
| Picker, no eligible device | `No device can take a smart task yet. Turn on Managed by PELS for a thermostat, water heater, EV charger, or an on/off device with a power reading.` |
| Picker row, device with an open task | `Open its smart task` |
| Compose action / back from preview / back to picker | `Preview task` / `Edit goal` / `Choose another device` |
| Task page actions | `Edit task` (tonal) and `Clear task` (destructive text button) |
| Clear confirmation | `Clear smart task?` / `PELS will stop scheduling the task for {device}. The run so far moves to Past tasks.` / `Keep task` / `Clear task` |
| Create preview landing line | `Scheduled 02:00–04:00 · Ready by Tomorrow 07:00` (no `If you save:`: there is no current plan beside it) |
| After-task card (task page, below `About this estimate`) and block (create preview) | `When the task is done` / the start rule with the device's name / `Change` |

A device carries one task at a time: creating never replaces an open task, and
choosing a device that has one opens that task instead.

### Past-task "Why:" sentences

A missed run's one-line explanation. Source of truth: `formatRefinedMissCause` in
`packages/shared-domain/src/deferredPlanHistoryAttribution.ts`, which
`formatPlanHistoryMissedReason` in `deferredPlanHistory.ts` returns for every missed run.
Rendered on the past-tasks list card, the history-detail hero, and the smart-tasks widget
row, always prefixed `Why:`. Every cause renders its `CAUSE_COPY` sentence; for example
`budget_limited` reads `The daily budget held delivery back.` None of them may name a
remedy (the recourse button owns that), and none may suggest raising the peak demand target or the
daily budget.

A run names its last blocker as a full sentence from
`CAUSE_COPY` in `deferredPlanHistoryAttribution.ts`, then `Earlier:` with at most ONE earlier
blocker: the one that held delivery back longest. Two sentences already wrap to about three lines
on a 320 px widget row. A momentary settle (`control_pending`, `Delivery was waiting for device
control to settle.`) is never the earlier blocker; it echoes the hold around it. House capacity
limiting reads `Not enough available power held delivery back.`, never the per-device
`Power-limit control` toggle's name. The car causes name the car, as the live copy does: `The car
stopped at its own charge limit, below this smart task’s target.` and `The car delayed charging on
its own schedule or smart charging.`; a device that stopped reads `The device stopped taking power
before reaching the target.`

### Past-task outcome chips

The smart-task history surface (past-tasks archive, history-detail hero) uses a
closed adjective set to label how a finished run ended. Source: `OUTCOME_LABELS` in
`packages/shared-domain/src/deferredPlanHistory.ts`.

| Outcome (`entry.outcome`) | Chip | Tone |
|---|---|---|
| `met` | `Succeeded` | ok |
| `missed` | `Missed` | warn |
| `device_idle` | `Device idle` | muted |
| `abandoned` | `Abandoned` | muted |
| `replaced` | `Replaced` | muted |
| `recorded_before_upgrade` | `Recorded before upgrade` | muted |
| `unknown` | `Unknown` | muted (legacy entries only; a resolved entry never shows it) |

`Device idle` describes an ended task whose device stopped short of the target on its own and
had not resumed by the deadline: an energy task whose device stopped taking power while
permitted, or a car at its own charge limit. A thermostat cut-out means the tank is
full, so earlier holds and the size of the gap do not make it a miss. Show the measured energy and target with `The device stopped
taking power while PELS allowed it to run.`; a car run names where the car stopped (see "Device
idle tasks"). The weekly archive and 7-day strip
count these as `N ended with the device idle`. The success rate uses only succeeded
and missed runs. Settings detail offers `Review device` for any device but a car. The widget uses
`Check the device and its settings.` for its device guidance.

`Abandoned` describes an unfinished run that was cleared or stopped being
observed before the deadline. `Replaced` describes an unfinished run whose
target or deadline was changed before its deadline. A task still satisfied at
replacement records `Succeeded`; an earlier satisfaction that was reopened by
a trusted observation does not count as success. Forecasts (`on_track`,
`at_risk`, `cannot_meet`) do not determine a replacement's terminal outcome.
Use the distinct `Abandoned` and `Replaced` chips and summary counts, both muted.

#### Chip adjectives vs divider verbs

The chip set is adjective-shaped (`Succeeded` / `Missed` / `Abandoned` / `Replaced`). The
past-tasks week-divider heading previously used a verb form — `Week 20 · 4
deadlines met · ≈ 41 kr` — which didn't line up with the chip vocabulary the
rows underneath it carry. The chip set is the canonical one, and summary copy
now aligns to the chip adjectives (`3 succeeded`, not `3 met`) so the divider
and the rows speak the same language. Shipped in PR #1243: the divider lead
label is now relative (`This week` / `Last week` / `Week of 12 May`) and the
outcome counts use the chip vocabulary (`N succeeded · N missed · N abandoned · N replaced`,
non-zero counts only).

#### 7-day hit-rate strip

A summary strip leads the past-tasks list with the rolling-7-day aggregate.
Source: `SMART_TASK_LIST_7DAY_HIT_RATE_LABEL` and
`formatSmartTaskHitRateFragment` in `packages/shared-domain/src/smartTaskCopy/listCopy.ts`.

- **Lead label:** `Last 7 days, all devices`. The `, all devices` qualifier is
  load-bearing — the strip total always spans every device, so it can't be
  read as a contradiction of a device-filtered "This week" count sitting below
  it.
- **Hit-rate fragment:** `N% of M finished` (e.g. `67% of 3 finished`). The
  percent is succeeded ÷ (succeeded + missed); `M` names that denominator so
  the rate reconciles with the counts beside it. `finished` (the
  `SMART_TASK_LIST_HIT_RATE_FINISHED_NOUN`) names succeeded + missed runs —
  abandoned/replaced runs stopped early and sit outside the denominator. Do
  **not** drift back to the bare `N% hit rate` form, which hid the denominator.

Full strip example: `Last 7 days, all devices · 2 succeeded · 1 missed · 67% of 3 finished`.

### Recourse labels

Smart-task heroes render at most one recourse button. The label is action-oriented and names what the user should do *now*, not where the click lands. The **live "cannot finish"** hero and the **history-detail "missed"** card use *different* label sets — keep them distinct. Source: `CANNOT_MEET_RECOURSE` (live, `smartTaskCopy/deadlineLabels.ts`) and `resolveMissedHistoryRecourse` (history, `smartTaskCopy/missedHistoryRecourse.ts`).

**Live "cannot finish"** (`CANNOT_MEET_RECOURSE`):

| Label | When | Lands on |
|---|---|---|
| `Open Budget` | Daily energy budget is exhausted before the deadline. | Budget tab. |
| `Adjust device` | Any other cannot-finish cause (shortfall, capacity pressure). An at-risk task without a budget cause gets no button, and neither does a live cause (device left off, a confirmed device-side stop, the car's own limit or schedule). | Overview tab + opens the device-settings overlay for the affected device. |

**History-detail "missed"** (`resolveMissedHistoryRecourse`):

| Label | When | Lands on |
|---|---|---|
| `Lower daily budget` | Missed run because the day's energy budget was exhausted before the deadline. | Budget tab. |
| `Review device` | Missed run whose last recorded blocker was anything but the daily budget or the car (the device stopped taking power, capacity pressure, priority, too little time). | Overview tab + opens the device-settings overlay for the entry's device. |
| (none) | Missed run the car held back: its own charge limit (`device_limit`) or schedule (`device_schedule`). No PELS setting changes the car; the widget shows the car-side action (`resolveMissedHistoryCarHint`) instead. | — |
| `Review device` / (none) | Device idle run: no button for a run the car held back (a battery-level run, or any run whose car stopped at its own charge limit), whose supporting line names the car-side action; `Review device` for any other (`resolveDeviceIdleHistoryStop`). | Overview tab + the device-settings overlay. |

The prior "Move deadline later" copy promised an action neither destination offered (deadlines are configured via Flow cards, not the device-settings overlay) and was replaced 2026-05-17. The overlay is honest about scope: shed behaviour, target power, boost, modes, priority, and deltas — i.e. settings the user can audit when a run misses.

### "Plan" vs "deadline" on smart-task surfaces

Reserve *plan* for the planning layer. Smart-task surfaces use *deadline*, *objective*, or *smart task* for lifecycle and identity language ("set a deadline", "smart task ended"). Surface labels prefer non-plan terminology — e.g., the inputs card is titled `About this estimate`, not `Plan inputs`.

### Smart-task extra permissions

Four surfaces set these: the create-smart-task widget's opt-in disclosure (all
three), the smart-task detail page's editor (all three, on **and** off),
the `allow_smart_task_rescue` Flow action, and the Held-back devices "Let it run
now" lane, which grants them implicitly. Their strings come from
`SMART_TASK_EXTRA_PERMISSIONS_TITLE` / `SMART_TASK_EXTRA_PERMISSION_LABELS` in
`smartTaskCopy/permissionsCopy.ts` — never inline a new copy. The one sanctioned duplicate is
`planStarvation.ts`'s `extraPermissionsTitle`, which stays a literal because
that module is deliberately kept off `smartTaskCopy/` so the rescue widget
bundle doesn't pull the smart-task copy modules in; it must stay
character-identical.

Copy says PELS can let a task go over today's budget, limit lower-priority devices, or reserve power so the task can
start sooner. Stay forward: action verbs over hedge phrasing, no "does not
guarantee" disclaimer (raising the peak demand target is never a remedy — see § "Peak demand target
is a capacity-period ceiling"; every smart-task surface doesn't need to repeat the
disclaimer).

**Never say the pause permission turns anything off.** It reserves power; it does not switch devices off, and a device that is already off just waits a little longer before resuming. Copy that promises devices are "held off up front" or "paused, including idle ones" describes the retired implementation and is now untrue — see `notes/deferred-load-objectives/preemptive-power-reservation.md`.

The smart-task detail and list surfaces render the granted permissions on a
single read-only row whose canonical label is **`Extra permissions`**
(source: `SMART_TASK_EXTRA_PERMISSIONS_ROW_LABEL` in
`packages/shared-domain/src/smartTaskCopy/permissionsCopy.ts`). Do **not** re-add a
`(set via Flow)` qualifier: the detail page's editor sets these itself, so
naming the Flow card would send a user out to build an automation for something
the row sits right beside. The editor's own disclosure reuses
`SMART_TASK_EXTRA_PERMISSIONS_TITLE` (`Extra permissions`) with the edit-lane hint
`Only used to hit this ready-by time.` The creation widget uses the same hint
and suppresses a permission toggle only when an `always` grant already stands;
a conditional grant stays available for upgrading. On a surface where the user
GRANTS a permission rather than reads one back, each toggle also carries its
`SMART_TASK_EXTRA_PERMISSION_HINTS` line: `May reserve power to start sooner` on
its own does not say whose power is held back, so its hint names the held-back
devices and denies the switch-off in the same breath. The value clause never says
"pause": the permission reserves power and pauses nothing. The limit and reserve
hints also name their cost as held-back devices, task or not: a lower-priority device need
not belong to any smart task, so a hint that names only missed deadlines
understates it (owner, 2026-10-14).

The two "Extra permissions" blocks on the detail page must never be on screen at
once: the read-only row is suppressed while the editor is open
(`PlanInputsCard`'s `editorOpen`), because a saved value and an unsaved draft
under one label disagree the moment a toggle moves. The open editor shows its
own granted line instead. Value clauses are
`May go over daily budget`, `May limit lower-priority devices`, and
`May reserve power to start sooner`, optionally suffixed with ` if at risk` when
the mode is `at_risk`. `at_risk` is Flow-arg-only and no shipped dropdown offers
it, so no toggle surface needs to express it; the editor's boolean toggles
preserve an existing `at_risk` grant rather than promoting it. `pause` is the
**milder**, boost-free sibling of `limit`: it reserves
power so the task can start sooner, where `limit` boosts the device past the
fairness rules. Never conflate it with boost.

The canonical verb for this is **reserve**, matching shipped copy elsewhere
(`The reduction threshold includes 7.0 kW…`, `Background usage reserve`). Do **not** invent
`keep power free`, `hold power`, or `set power aside`.

A lower-priority device waiting on a reservation renders the reason line
`Waiting so <Device> can start` (`reserved_for_start`, source
`packages/shared-domain/src/planReasonFormatting.ts`). The card's state word is still
**Limited** — `reserved_for_start` is in `HOLD_REASON_CODES`, and § "Device state words"
covers a device made to wait for power. Only the reason line differs: it avoids the
`Limited so … can run` form used by `swappedOut`, because nothing was limited to
build the reservation. Do not reuse `Held back`, which belongs to the budget widget.

`reserved_for_start` is a starvation *counting* cause since 2026-08-08
(`packages/contracts/src/deviceDiagnosticsTypes.ts`): PELS is the reason the device is
down, so a device left waiting long enough does reach `Held back` and does get offered
`Let it run now`. It used to be a pause reason, and device detail read `Not held back` no
matter how long the wait ran. Contrast `awaiting_solar_surplus`, which still pauses — the
owner opted that device into a baseline-off posture, so flagging it would be telling them
their own setting is a problem (`notes/starvation/README.md`).

In user-facing copy this scope is `Extra permissions`. It is **not**
`Allowances`, `Overrides`, `Rescue`, `Rescue scope`, `Rescue permissions`, or
`Smart-task rescue` — even though the code uses `rescue` internally (Flow
action id `allow_smart_task_rescue`, type `DeferredObjectiveRescuePermissions`,
field `objective.rescue`). The internal name predates the user-facing one and
stays as-is for log schema and JSON contract stability; UI copy uses
`Extra permissions`.

Use `while the smart task is scheduled to run` / `while it's scheduled to run` for the shipped `always` mode. Avoid `planned to run` in user-facing error text. Permission changes take effect on the next plan refresh, not immediately; copy should say so when it states the timing at all.

Visible Flow labels and hints use full words for time units: `hours`, not `h`.

A Flow card hint says what the card does in one to three short sentences. A hint
reaches users only with an app release, so leave out what a later release may
change: settings section names, option lists, intervals, limits, and how the
planner behaves. That detail belongs in `docs/flow-cards.md`. Tag names and tag
values are a stable contract and may be named.

### Revision-log row vocabulary

The smart-task detail page renders a `Recent plan changes` panel (live runs) and a `What changed` card (post-finalization). Both surfaces read the same row helpers and the same `resolveRevisionReason` resolver in `packages/shared-domain/src/smartTaskCopy/revisionReasons.ts`, so the canonical short labels for each recorder reason are pinned here and must not drift between surfaces. No runtime log breadcrumb reads them today; any added later must read these labels rather than restate them.

| Recorder reason | Label | Notes |
|---|---|---|
| `flow_card` | `Updated by a Flow card` | A user-authored Flow card fired and updated the task. |
| `prices_arrived` | `Prices arrived` | First time the planner saw prices for the task's window. |
| `prices_revised` | `Tomorrow’s prices published` | Nordpool publication — reserved for fresher horizons, not internal replans. Typographic apostrophe (U+2019) per the smart-task UI's typography convention. |
| `schedule_revised` | `Schedule revised` (live-task surface may render one of three disambiguated variants — see below) | Internal replan changed which hours run (budget/risk/expansion). |
| `rate_refined` | `Rate estimate refined` | Learned delivery rate adjusted the plan length. |
| `objective_changed` | `Smart task settings changed` | User edited target / deadline / device. |
| `device_unavailable` | `Device was unreachable` | Names the *event the recorder saw* — a single SDK read miss, not a sustained offline state. |
| `measured_deviation` | `Measured rate differed from plan` | Names the cause-effect; "rate updated" was rejected as ambiguous. |
| `flow_permission_changed` | `Flow changed what this smart task may do` | Rescue permission toggle (e.g. exempt-from-budget). |
| `direction_changed` | `Thermostat direction changed` | The thermostat switched between heating and cooling. |

Fallback for an unmapped reason code: `Plan refreshed (details unavailable)`. Used only when the recorder ships a code the resolver hasn't learned about — treat its appearance in prod as a copy-update prompt, not a user-facing default state. The producer label stays the bare `Plan refreshed` (consumed by the live panel's summary subline, and the terser variant a later log breadcrumb should read); the row templates on both the live-task panel and the post-finalization history-detail card swap in the longer `Plan refreshed (details unavailable)` variant so the absent diff chip is self-explained. Fallback rows on both surfaces suppress the hour-diff chip (the chip would otherwise misattribute the diff to a vague "Plan refreshed" line that says nothing about why hours changed); the live-task panel additionally emits a one-shot `console.warn` so the gap doesn't go unnoticed.

`schedule_revised` disambiguation (live-task panel only — history-detail rows always render the bare label because the recorder-summarised history entry shape doesn't carry the signals):

| Variant label | Trigger signal | Notes |
|---|---|---|
| `Schedule revised — daily budget shifted` | `floorShortfallCause === 'budget'` | Strongest signal; the most actionable explanation for the user. Wins ties against the other two. |
| `Schedule revised — risk changed` | Prior revision's `planStatus` differed from this revision's (and no budget signal) | E.g. `on_track` → `at_risk` or the reverse. |
| `Schedule revised — more hours booked` | Hours grew vs the prior revision (`hoursAdded > 0 && hoursRemoved === 0`) with no budget or risk signal | Names what changed, not why: hours grow when a task falls behind as well as when a cheap hour appears. The former `cheaper hour opened` was read as the time cheap prices began. |
| `Schedule revised` (bare) | None of the above conclusive | Under-promise rather than mislabel. Mixed-diff swaps (`hoursAdded > 0 && hoursRemoved > 0`) also fall through. |

Em-dash separator (U+2014) per the existing typography convention.

Hour-diff chip wording: `+Nh` (added), `−Nh` (dropped, U+2212 MINUS SIGN to match the typographic minus used by post-finalization rows and cost-meta lines). Both omitted when a revision only redistributed kWh across the same hours.

### Smart task live page (two-chart split)

The live smart-task detail page renders two question-titled chart cards. All strings live in `packages/shared-domain/src/smartTaskCopy/liveDetailCopy.ts` so the UI and runtime log breadcrumbs share one vocabulary.

**Card titles** (always question-shaped):

- Schedule card: `When will it run, and at what price?` (kind-agnostic — the kind verb lives in the planned band, not the title).
- Trajectory card: `Will it reach {target} in time?` where `{target}` is `formatProgressValueForUnit` output (`65.0 °C` / `80%`).

**Pinned readout** (under the schedule chart) — primary line grammar is `time · price · third segment`:

- Time segment: `Now` for the current period (canonical `NOW_MARKER_WORD`), else `HH:MM–HH:MM`.
- Price segment: `0.62 kr/kWh` (two decimals, display-scaled unit).
- Third segment, one of:
  - `{Kind verb} N kWh planned` — planned period (`Heating 2.0 kWh planned` / `Cooling 2.0 kWh planned`), optionally suffixed `· Measured N kWh` only for an exact hourly tracker observation within the task; prorated quarters never claim measured energy.
  - `Idle — {kind verb} starts HH:MM` — idle current period with a later run scheduled (`heating` / `cooling`). Capitalized `Idle` like its sibling segments; the embedded kind verb stays lowercase mid-sentence. Never claims the kind verb as active while the hero says it starts later.
  - `{Kind verb} when power is available` — current period the task booked without planned energy, for example to keep a room warm. The task runs the device there, so no surface names a later start.
  - `Idle` — idle current period, nothing scheduled.
  - `Not scheduled` — idle non-current period.
- Secondary line: at rest it shows `Drag across the chart to read each period`. Selecting a period shows its revision reason (e.g. `Updated as new prices arrived`) when one exists. A booked period in a run marked by an enabled **Avoid charging breaks** preference also shows `Part of a run planned to avoid charging breaks`. If the selected period has neither explanation, the scrub hint stays.

**Trajectory stateline** (under the trajectory chart), two variants:

- On-track: `{X} now · on track — projected ready ≈ {T}, {N} hours before the deadline` (full word `hours`, singular-aware `1 hour`; `just before the deadline` under one hour). Whole hours round down so the safety margin never overstates the available time: 1 hour 40 minutes reads `1 hour before the deadline`. The status word is the lowercase mid-sentence form of the chip vocabulary (`on track` / `at risk`); plan status `invalid` renders no status word at all.
- Danger: `Projected {X} at the deadline · {Y} short` (e.g. `Projected 58.0 °C at the deadline · 7 °C short`). The shortfall amount label (`7 °C short` / `12% short`) is shared with the on-chart gap annotation.

**Scheduled periods / run band**: the schedule chart encodes scheduled periods directly in its bars — filled mint = picked, the same hue dimmed/outlined = eligible but not picked — decoded by the one-line caption key `SMART_TASK_SCHEDULE_CHART_KEY` (`Filled bars are scheduled · dimmed bars are not scheduled`); it carries no band. The trajectory chart keeps its labelled run band with the kind verb — `Heating`, `Cooling`, or `Charging` (`deviceSeriesName`); never a different word (the old trajectory `runs` label is retired). Only the first contiguous band carries the label.

**Deadline marker**: the marker word is `deadline` on both charts. The schedule chart appends the full form (`deadline Sun 09:00`); the trajectory chart uses the bare word on-track and appends the clock time (`deadline 16:00`) only on the danger variant. The trajectory target line is labelled `Target {value}` (`formatSmartTaskTargetLabel`).

**Trust caption** (under the schedule chart): `Scheduled {duration} · avg {P} {unit}`. Duration follows the booked intervals (for example `30m` or `2h 15m`); average planning price is weighted by their duration. The muted unplanned bars show the other available periods.

**Queued "why" subline** (hero, below the headline): `Cheaper than now — starts at HH:MM.` may only render when the producer-verified comparison holds (planned-hours average price strictly below the current hour's price). Otherwise the non-comparative form `Scheduled for the cheapest times it can use — starts at HH:MM.` renders — the claim is true by construction (the planner fills cheapest-first among eligible periods) without comparing to now. Never state "cheaper than now" unverified — the schedule chart below would show the disproof.

**Delivered-so-far subline** (hero): `Delivered X kWh · {start →} {curr} of {target} target` (`still {curr}` on cannot-finish), the energy delivered so far beside the reading, as the history receipt states it. A battery-level or temperature task names no energy total: what it still needs is the `Needs` stat, which follows the reading, and a total built from delivered plus needed climbed with delivery and fell back at each step of the reading (1 % of charge, 0.5 °C). Only an energy task, whose target is energy, reads `Delivered X of Y kWh`, its own count against that target: `Delivered 3.0 of 6.0 kWh`.

### Smart task history detail (receipt-first)

The settings UI composes the receipt and chart readouts in `packages/settings-ui/src/ui/deferredPlanHistoryReceipt.ts` and `deferredPlanHistoryDetailInteraction.ts`. Chart titles come from `historyDetailChartLabels` in `packages/shared-domain/src/deferredPlanHistoryChartLabels.ts`.

**Card titles** (question-shaped, like the live page):

- Trajectory card: `Did it heat up as planned?` / `Did it cool down as planned?` / `Did it change temperature as planned?` / `Did it charge as planned?` / `Was the energy delivered as planned?` (kind- and direction-aware; replaces the retired `Progress history`). The same title heads the card on every run.
- Too little data to chart: `Not enough data to chart this run.` replaces the chart when the run recorded neither an energy-per-unit rate nor two progress readings (or the chart would draw nothing). The line shows whether or not the details are expanded; `View details` appears only when there is a per-hour strip or a revision log to reveal.
- Hourly strip: `When did it run, and what did it cost?` — and the title's promise is paid by the strip's pinned readout (per-hour cost on tap), never left rhetorical.

**Hero (Succeeded, receipt-first)**: outcome chip + headline + the 3-row receipt timeline (`Started` / `Largest planned period` / `Ready`) + the cost narrative line `≈ 3.10 kr · 0.52 kr/kWh on average · 6.0 kWh delivered` (fragments suppress individually when data is missing; minor-unit currencies render whole integers). `View details` expands the trajectory chart AND the hourly strip together. Missed keeps the diagnosis-first shape (charts expanded, shortfall chip + Why + recourse) and the whole-kr `≈ 12 kr spent` cost chip — `spent` names what the figure is (money already spent on the failed run), and the shortfall chip already carries the delivered figure.

**Trajectory legend** (compact DOM row, not an ECharts legend): `Measured` / `Planned` / `Target {value}` (`formatSmartTaskTargetLabel`). The y-axis labels only the floor and mid ticks — the target value is carried by the legend item, never an axis tick (the 67.0/65.0 collision fix).

**Plan-change marker** (revised runs only): on-chart label `Plan changed HH:MM` at the first post-start revision. The default view shows ONLY the final staircase; the `Compare with initial plan` switch (inside the expanded details) reveals the dashed original. Dash grammar: dashed = the superseded initial plan here, and "Planned, didn’t run" on the strip — planned bands stay solid tint.

**Pinned readouts** (the live page's primitive — no floating tooltips on touch, one interaction grammar):

- Trajectory: `21:00 · Measured 56.1 °C · Planned 56.5 °C`; when the hour contains the plan change, the second line is `Plan changed here — {revision-reason label, lowercased mid-sentence} ({±Nh diff})`, e.g. `Plan changed here — tomorrow’s prices published (+3h −3h)`. Unknown reason codes fall back to the bare `Plan changed here` (no misattributed diff). Default selection: the plan-change hour, else the met hour, else the last measured hour.
- Strip: `23:00 · 1.1 kWh · 0.48 kr/kWh ≈ 0.53 kr` (price scaled by the entry's RECORDED cost display) with a second-line verdict: `Ran as planned`, `Skipped at the HH:MM plan change — {reason}` (only when exactly one recorded replan makes the attribution honest; a bare `schedule_revised` reason keeps the stem only — "plan change — schedule revised" is a tautology; never on an entry that records each hour's booking at its start, where a planned bar still had its booking when the hour began), the neutral `Planned, didn’t run`, or `Not scheduled` (gap hours). Default selection: the tallest delivered bar.

**Strip legend chips**: `Price low` / `Price normal` / `Price high` + the dashed sample `Planned, didn’t run` — the SAME string (one phrasing + casing) as the readout's skipped verdict. The colour names the price level; the bar height is energy.

### Usage tab chart readouts (pinned, one interaction grammar)

The four Usage-tab charts (Today-so-far hourly bars, Daily usage history, Typical day pattern, Detailed hourly view heatmap) reuse the smart-task pages' pinned-readout primitive: no floating ECharts tooltip on touch — tap a column (a cell on the heatmap) to select it (visible select border in the on-surface text tone; the current-hour marker keeps its own `--pels-chart-current-border` colour), tap outside the plot to restore the default selection, and the row under the chart carries the values. On desktop (hover-capable fine pointers) the floating tooltip shows the SAME structured content and the pinned row is hidden — one caption per modality, never both. The row is never empty: the default selection is the current hour on the Today view, the most recent complete day on the daily history, the peak point on the typical-day pattern. Resolvers live in `packages/settings-ui/src/ui/chartTooltipFormat.ts`; the over/within-budget stems live with the Budget hero strings in `packages/shared-domain/src/dailyBudgetHeroStrings.ts`.

Two-line grammar — primary line names the time bucket, secondary line carries the measurements joined with ` · ` (measurement segments use non-breaking spaces internally, so a unit never wraps away from its number; wraps happen only at the separators):

- Today so far / Yesterday (hourly): `13:00–14:00` / `Measured 1.31 kWh`, plus `Managed 0.80 kWh · Background 0.51 kWh` when the split exists — and when the split leaves a real remainder (the chart's neutral third stack segment), the line appends it as **`Other 0.12 kWh`**. `Other` is the canonical word for measured energy the split can't attribute (decided 2026-07; "unattributed" was rejected as jargon). It is named only in the tapped readout — the segment stays off-legend by design. Also `Unreliable — some readings missing this hour` (warn tone) when the hour is flagged — the readout names the consequence; the chart legend and stat strip keep their established one-word `Warning`/`Warnings` labels. When solar makes the gross managed/background split exceed measured net usage, prefix the split line with `Before solar:`. The range closes the day at `23:00–00:00`. The in-progress current hour reads `Measured 0.45 kWh so far`.
- Daily usage history: `Thu 4 Jun` / `12.6 kWh` (the rendered date format — locale-dependent, no comma in en-GB-style locales), plus budget context only when a daily budget is configured: `1.2 kWh over budget` (warn tone) or `Within budget of 14.0 kWh`. The budget number is the ACTIVE daily budget — the same one the Budget tab's hero shows — never the budget-adjust draft. The window-clipped oldest day of the 14-day history reads `9.1 kWh (partial day)`.
- Typical day: `13:00–14:00` / `Average 1.24 kWh`.
- Detailed hourly view (week heatmap): `Thu, Jun 4 · 13:00–14:00` / `1.24 kWh` — a cell that aggregates more than one physical hour (DST fall-back) keeps the established `2.40 kWh total` suffix, and flagged cells add the same `Unreliable — some readings missing this hour` consequence line. The default selection is the most recent cell with data; a tap on an empty cell or outside the grid restores it.

Vocabulary stays canonical: `Measured` / `Managed` / `Background` / `Other` / `budget` — never `controlled` / `uncontrolled` / `shed` / `unattributed`.

### Usage hero dead-band chips — `On pace` vs `On track`

The Usage hero's "nothing to report" chip has two deliberate forms (source:
`usageHeroStrings.ts`), because the two windows make genuinely different
claims:

| Chip | Baseline | When |
|---|---|---|
| `On pace` | Elapsed-pace comparison (`… kWh vs pace`) | Early-morning window where the end-of-day projection is suppressed — the claim is only "so far, today matches a typical day's pace". |
| `On track` | End-of-day projection (`… kWh projected vs typical`) | Rest of the day — the claim is "today is projected to end near typical". |

Keep both: collapsing them to one word would either overclaim in the morning
(`On track` before a projection exists) or underclaim later. Each chip pairs
with the delta label of its own baseline, so the pair can't mix.

## Price info — one role per surface

Current/near-term price context renders on exactly four surfaces, each with
its own role. Do **not** add a fifth price surface (or move one of these
roles) without updating this table — four renderings of "the price now" is
the ceiling, and each exists because its page mission needs it:

| Surface | Role | Rendering |
|---|---|---|
| Overview hero | The one *actionable* price fact for the set-and-forget owner | `Cheapest hour ahead: 02:00, 0.18 kr/kWh.` subline (`formatCheapestUpcomingHour`) — nothing else |
| Budget tab | Price as *planning context* for the Optimiser | Exception-only `Price low` / `Price high` header chip + the shaping tagline (`Using cheaper hours`) + prosumer `Export price now:` subline |
| Settings → Electricity prices | Price as *configuration + verification* | The `Right now` card (current price level, native-period price for every source, Norway price parts, export row) + source settings |
| Electricity price widget (owner-requested 2026-10-05) | Price as *expectation*: what counts as low or high, and when that changes | Current price + `Price low` / `Price normal` / `Price high` (chip only for low/high), a subline that always states both lines in the settings page's terms (`Cheap at or below 24.60 øre · expensive from 40.90 øre`, or `… expensive from 0.412 EUR` on a currency source; never `High from` / `low up to`, and never drops the lines), then, when a level is never reached in the window, one more sentence for that level only (`No expensive prices: the highest is 87.84 øre.` / `No cheap prices: the lowest is 73.84 øre.`; both unreached: `No cheap or expensive prices: they stay between 73.84 and 87.84 øre.`), a rolling curve from three hours back (never before today's midnight) to the last known price with low/high shades and both lines drawn as faint dashed horizontals inside the y range (import and both views; the export view has no lines), a `Tomorrow` divider once tomorrow is published, screen-reader phrase `Price now <price>. Price: low|normal|high`, and `The lines can move when tomorrow's prices arrive.` until tomorrow is published. Lines are the producer's effective ones (percentage and minimum difference), never widget-derived. |

The other widgets reuse the same exception-only `Price low` / `Price high` pair
(`priceLevelChips.ts`) — a glance surface, not another role.

The `Prices from` card on Price-aware devices and the line under a device's
Price-based control show configuration only (where prices come from, and
whether they are set up), never a price, so they are not price surfaces.

### Chosen vs assumed price settings

A price setting PELS fills in for the owner is shown as an assumption, never as
a choice (owner ruling 2026-10-11, after two forum owners ran on defaults they
never saw). On Electricity prices:

- Source assumed: `Not chosen yet. Your Homey is in Norway, so PELS uses the
  Norway source.` / `Not chosen yet. Your Homey is outside Norway, so PELS uses
  Homey Energy.` with a `Keep Norway` / `Keep Homey Energy` button, because
  selecting the value the select already shows changes nothing. Power by the
  Hour assumed outside Norway: `Not chosen yet. PELS uses Power by the Hour,
  with the markups you set there.`; Homey Energy because the app has no price
  device: `Not chosen yet. Power by the Hour has no price device, so PELS uses
  Homey Energy.` Homey Energy assumed while Power by the Hour has a price device
  adds a `Use Power by the Hour` button next to `Keep Homey Energy`.
- Source assumed in Sweden: a new install starts on the Swedish source, with
  `Not chosen yet. Your Homey is in Sweden, so PELS uses the Swedish source.` and
  `Keep Sweden`. An install that ran on another assumed source is offered
  `Use Swedish spot prices` and `Use Homey Energy` while the source is unchosen. Use `Continue` on the
  Prices step and reserve `Continue with ordinary target` for an unreachable catalogue.
- Homey Energy without prices, whoever chose it: `Homey Energy has no prices
  for your Homey.` (no "yet": in a country Homey Energy does not cover, none
  will come), then `If Homey Energy covers your country, turn on dynamic prices
  in the Homey app under Energy > Electricity.` Homey Energy covers only some
  countries (not Poland or Switzerland), so the line always names Power by the
  Hour beside it, at the step this Homey has reached: with a price device, `Or
  use Power by the Hour, which already has a price device.` and a `Use Power by
  the Hour` button; running without one, `Power by the Hour offers European
  market prices. Add a price device only if it can represent your tariff.`; not
  installed or not running, `Power by the Hour offers European market prices
  with your own markups. Check that it covers your tariff before adding it.` and a
  `Get Power by the Hour` button that opens its App Store page. A price device
  left as it comes prices on spot, which a flat or day/night tariff does not pay,
  so neither line promises that Power by the Hour fits. With no answer from Homey
  about the app: `You can also supply prices from another source with a Flow.` In
  every case a second paragraph offers Flow prices: `For another tariff, use a
  Flow to send today’s or tomorrow’s hourly prices to PELS. Send both days when
  available to plan further ahead. You need to supply the prices for your own
  contract.`, with `Use Flow prices` and `Set up Flow prices`. Its status row reads `Prices found` / `No prices`: whether PELS can
  use them is the `Price setup` row's to say.
- Export price on Homey Energy while Power by the Hour has a price device and
  the home has no export price or only amounts the owner entered: `Power by the
  Hour can give PELS an export price that follows the market price, after the
  export markups you set in that app. Using it makes Power by the Hour your
  price source for import and export.` with a `Use Power by the Hour` button
  (source, export source and export price in one tap). The disabled `Share of
  spot price` hint then reads `Needs a spot price. For an export price that
  follows the market price, use Power by the Hour above.`
- Tomorrow's status row before 14:00 on the Homey's clock with no prices yet:
  `Prices come later today`, uncoloured. Day-ahead prices publish around 13:00
  CET; only after that is a missing tomorrow a warning (`No data received`).
- Norway settings: `Not chosen yet. PELS uses NO1.` / `… Strømstøtte.` under a
  `Select price area` / `Select pricing model` placeholder, so picking the value
  PELS was using is a choice. No grid company: `Not chosen yet, so your prices
  leave out the grid tariff.`, and the source note never claims the grid tariff
  is included (`…, plus your grid tariff once you choose a grid company.`). The
  county alone changes no price: `Not chosen yet. Showing grid companies in
  Oslo.`
- `Suggested settings` lists only what the owner has not chosen. The grid
  company and county come from the hub's location using NVE and Kartverket map
  data. The price area comes from Homey Energy. `Use these` (`Use this` for a
  single row) saves the settings offered. When Homey Energy's configured area
  and the location-derived area disagree, show both and ask the owner to pick
  the price area in the existing selector. In setup, show the conflict in the
  `Location and grid tariff` summary so it stays visible when collapsed.
  PELS offers only grid companies it lists. It asks for location suggestions
  when the owner opens the page with the grid company or price area missing,
  because the lookup sends the hub's coordinates to NVE and Kartverket.
- `Right now` card, every source: a `Price` row (`Import price` beside an
  export price), using the current published period, including quarter-hours.
  Missing native coverage shows no price; an hourly average never substitutes
  for the current period. The Norway source also shows the parts that add up
  to it, with VAT, in the card's unit:
  `Spot 0.50 · grid tariff 0.25 · surcharge 0.03 · taxes 0.10 · support −0.04`
  (under Norgespris, `Norgespris −0.70` after `Spot`: the signed adjustment to
  the fixed price, partial or zero under the monthly cap; no `support`). A part
  that is zero is left out; shown rounded, the spot price takes the rounding so
  the parts add up to the price. Without a grid company: `Grid tariff not
  included. Choose your grid company below.`; with one whose tariff has not
  arrived: `Grid tariff not included yet. If it stays missing, press Refresh
  tariffs below.`
- Cheap and expensive prices: the price widget's subline, word for word
  (`Cheap at or below 56.50 øre · expensive from 94.20 øre`, plus the
  unreached-level sentence, e.g. `No cheap or expensive prices: they stay
  between 73.84 and 87.84 øre.`). When nothing is cheap or expensive, one
  change that makes the cheapest quarter cheap: a lower threshold when the
  threshold blocks (`At 9 %, the cheapest quarter of these prices, up to
  68.00 øre, counts as cheap.` with a `Use 9 %` button), or a lower minimum
  difference when that blocks (`At 9 øre, the cheapest quarter of these prices,
  up to 73.84 øre, counts as cheap.` with a `Use 9 øre` button). Never below
  5 %, the field's minimum; never a change that would also mark a price
  expensive; nothing when both settings block. Level words here are `cheap` /
  `expensive`, the form's own; the `Price low` / `Price high` chip pair stays
  on chips and legends.
- A Smart task with no price for the current hour says `PELS has no electricity
  prices` with a `Check prices` recourse, not `Waiting for tomorrow’s prices`
  (a Flow price source keeps its own Flow copy).

### Budget tab Yesterday with no recorded budget

A day that closed with no daily budget recorded for it (it ran without one, the
budget was turned off before the day ended, or it closed before PELS kept each
day's budget, as on the first day after updating from 3.28.0) has no budget to
compare against. The Yesterday hero keeps the `Yesterday's total` eyebrow, shows
the day's usage alone (`12.0 kWh`, no `/ N kWh` and no delta chip) and says
`No daily budget was recorded for yesterday.` It never shows `Waiting for daily
budget data` or `Yesterday history is not available yet.` for such a day: no
budget data will arrive for it. The string is `YESTERDAY_NO_BUDGET_RECORDED` in
`packages/shared-domain/src/dailyBudgetHeroStrings.ts`.

### Budget tab when the budget could not be read

`Waiting for daily budget data` and `PELS is preparing the daily plan. Check
again shortly.` are for a budget the app says it does not have yet. A read that
gets no answer says nothing about the plan: today's budget stays up once shown,
and with none to show the hero says `Daily budget couldn’t be read`, then
`PELS tries again shortly.` (`DAILY_BUDGET_UNREAD`,
`DAILY_BUDGET_UNREAD_RETRYING`).

### Budget tab chart readout (pinned, one interaction grammar)

The Budget chart (Progress + Hourly plan modes) reuses the same pinned-readout primitive. Vocabulary: `Budget` / `Actual` / `Projection` / `Price`. The dashed slate reference stroke is the **budget pace** (the daily budget spread across the day, cumulative) — it is labelled `Budget`, never `Plan` (the weather-blind "Plan" line was retired; "typical usage" lives on the Usage and Weather surfaces, not here). Stroke grammar: solid mint `Actual` up to a visible now dot, dotted ice-blue `Projection` after it, dashed slate `Budget` reference with a `Budget N kWh` pill at its end. Resolvers live in `packages/settings-ui/src/ui/budgetRedesignChartData.ts` + `chartTooltipFormat.ts`.

- Progress (cumulative): primary line uses the cumulative `By HH:MM` form — the value reached at that bucket's END boundary, e.g. `By 14:00` / `Budget 8.4 kWh · Actual 7.9 kWh`, plus `Projection 8.6 kWh` when the projection covers the hour. One-decimal kWh (the Budget hero's precision). The end-of-day column reads `By midnight`, never `By 00:00` — a cumulative "by" anchored at 00:00 misreads as the day's start.
- Hourly plan: primary line uses the hourly range form `13:00–14:00` (closing the day at `23:00–00:00`), e.g. `Budget 0.92 kWh (Managed 0.51 · Background 0.41)` plus `Price 0.84 kr/kWh` and `Actual 0.71 kWh`. Two-decimal per-hour buckets; the split halves inside the parenthetical drop their unit (the leading Budget figure names kWh for the line). The Budget overview managed/background split may use the same `Before solar:` prefix as the Usage readout when solar makes gross split attribution exceed measured net usage.
- Default selection: Today follows the current hour in both modes; yesterday/tomorrow anchor on the end-of-day column in Progress mode (the cumulative chart's answer is how the day ends) and on the day's peak hour in Hourly plan mode.

Deliberate distinction: the Budget readout says `Actual` — it pairs with `Budget` (budget vs. actual) — while the Usage readouts say `Measured` (a bare measurement with no budget to compare against). Both terms stay; do not unify them.

The **Budget-and-Price widget** legend says `Used` for the same measured
consumption — the third registered form (source:
`PLAN_PRICE_WIDGET_LEGEND` in `planPriceWidgetCopy.ts`). A dashboard tile
speaks the plainest register (`Used` beside `Budget` and `Price`), the Budget
tab speaks budget-vs-actual, the Usage tab speaks bare measurement. All three
are deliberate; a reviewer flagging the triple should land here, not rename
one of them.

### Chart colour: neutral semantic palette vs the status-toned hero gauge

Two different colour systems coexist, and mixing them up is a review trap.

- **Neutral semantic palette** — every *data* chart (Usage hourly + daily, Budget progress + hourly, smart-task schedule + trajectory). One hue carries one fixed meaning regardless of value: mint = actual/measured/managed/picked, ice-blue = projection/plan/forecast, slate = background/neutral (with bright-slate dashed = budget reference), amber = warning only, red = error only. The tokens are `pels.chart.*` (see `tokens/component.json`). A projection is ice-blue whether it lands above or below budget; a background segment is slate whether usage is high or low.
- **Status-toned hero gauge** — the Overview `Power now` meter is not a semantic-palette chart; its segments show current draw against safe pace. Under safe pace the managed/background pair uses success tones; the trailing segment turns warning-toned when draw crosses safe pace. A momentary kW reading above the peak demand target does not turn the power segments critical because the cap is an average over the selected capacity period. When the projected period energy exceeds the cap, the `Projected over target` chip, hero rim, and energy-bar projection marker carry the critical signal. This is intentional and governed by `notes/overview-hero-spec.md`; preserve the dimmed background segment so the managed/background split remains readable. Colour still never carries meaning alone here: the status chip and the `Managed X kW · Background Y kW` line carry the split and state in text.

## Solar and export price vocabulary

Solar (prosumer) homes introduce two more price concepts next to the one price
every user already knows. Keep the three names distinct — every priced figure
names exactly one of them:

| Concept | Label | Per-hour field | Notes |
|---|---|---|---|
| The import price you're billed — the only price non-solar users ever see | **Import price** | `total` | Money and receipts stay on this; a receipt must reconcile to the bill. "Import price" is the disambiguator used ONLY on surfaces that also show the Export or Planning price; surfaces that show one price concept (all of today's non-solar UI) keep their established bare labels (`Price`; the Electricity prices card's current-period price sits under its `Right now` heading — the separate `Current price` row label was dropped as a redundant restatement). |
| What you're paid — or charged — for exported power | **Export price** | `exportPrice` | Signed: negative means you pay to export. The Budget tab's prosumer-gated subline is the canonical rendering: `Export price now: 0.34 kr/kWh` (`composeExportPriceNow` in `packages/shared-domain/src/dailyBudgetHeroStrings.ts`), rendered only when an export price exists for the current hour. |
| The derived price PELS plans against | **Planning price** | `budgetPrice` | Reason line: `using your solar`. Always labelled an estimate, never "the bill". |

Where each price surfaces (byte-identical for a non-prosumer — a hidden export
config or a no-surplus hour means `budgetPrice` is absent/equal to `total`, so
nothing below renders differently from today):

- **Planning price** drives every planning-facing DISPLAY, matching the
  schedulers (which consume `budgetPrice ?? total` since #1808): the smart-task
  schedule chart + its readout + trust caption ("When will it run, and at what
  price?"), the Budget tab's hourly-plan price curve + readout `Price` segment,
  and the `plan_budget` widget's price curve + projected-cost estimate. Each is
  sourced from the persisted `budgetPrice` and falls back to `total` per hour.
  When a hour's planning price actually diverges from import, the surface adds
  the `using your solar` reason line (Budget hourly chart caption, smart-task
  schedule caption).
- **Price levels** (cheap / normal / expensive: chips, `price_level` Flow cards,
  cheap-hour boost / expensive-hour reduction, the insights capability, level
  colours on charts) classify the **import price** only. Solar never changes a
  level (owner ruling 2026-10-05), so no level carries the `using your solar`
  reason line.
- **Export price** shows on the Budget hero subline (`Export price now:`) and as
  the **Export price** row on the Electricity prices "Right now" card — both
  only when an export price covers the current hour.
- **Import price** (`total`) stays under every money/receipt figure: smart-task
  delivered/planned cost, the Budget chart's Actual / cost cumulative / money
  view, the headline-row estimated-cost figure, and the price-info strings. The
  `plan_budget` widget's projected cost is the sole planning-price money figure,
  and its `Projected …` framing is the estimate label (never "the bill").

"Grid price" was considered and rejected for the import concept: it collides
with the established **Grid tariff** (nettleie) vocabulary on the same
Electricity prices view — for Norwegian users "grid" reads as the nettleie
component, not the all-in billed price.

Shipped solar control labels stay canonical (device-detail surface):

| Control | Label |
|---|---|
| Per-device opt-in to absorb exported solar | **Use solar surplus** |
| The setpoint lift applied while the home exports | **Solar-surplus boost** |

`feed-in`, `plusskunde`, `self-consume`, `curtail`, and `surplus-absorb` are
internal/market terms — user-facing copy says what happens (e.g. "use your own
power instead of exporting it", "what you're paid for power you send to the
grid").

## Solar vocabulary

Canonical labels for the solar surfaces (Usage-tab Solar card, Overview hero
"Solar now" subline, per-device surplus controls, docs). The price triple
(`Import price` / `Export price` / `Planning price`) is registered in the
"Solar and export price vocabulary" section above; keep the two aligned.

| Concept | Label |
|---|---|
| Live PV production headline | `Solar now` |
| Today's generated energy | `Produced` |
| Today's self-consumed energy (kWh + %) | `Used at home` |
| Today's energy sent to the grid | `Exported` |
| Money the self-consumed kWh would have cost to import | `Grid cost avoided` |
| Money the exported kWh earned (signed) | `Earned from export` |

Solar forecast source (Electricity prices view, `SolarForecastForm` in
`ElectricityPricesView.tsx` — the setting choosing which forecast of the home's
solar production feeds the planning price and surplus):

| Concept | Label |
|---|---|
| Section title | `Solar forecast` |
| Source option: prefer Homey when it has data, else learned | `Automatic` |
| Source option: Homey Energy's own forecast (fw 13.4.0+) | `Homey's solar forecast` |
| Source option: PELS's learned model | `Learned from your solar production` |
| Provenance line, Homey active | `Using Homey's solar forecast.` |
| Provenance line, learned active | `Using the forecast PELS learns from your solar production.` |
| Provenance line, pinned Homey with nothing served | `Homey has no solar forecast yet, so planning runs without one. Switch to Automatic to use the forecast PELS learns from your solar production.` |
| Provenance line, learned active but no fit yet | `PELS is still learning your solar production, so planning runs without a forecast yet.` |

`pv`, `irradiance`, `gain`, `probe`, and the source ids (`homey_energy`,
`learned`, `auto`) stay internal — the options and provenance lines above are
the only user-facing renderings.

Fixed line and heading forms:

- Overview hero subline (inventoried in `notes/overview-hero-spec.md`), one
  line, terse noun phrases so it never wraps mid-clause:
  `Solar now 3.2 kW · 1.1 kW at home, 2.1 kW exported`, or
  `Solar now 3.2 kW · all used at home` when export is under 50 W.
- Usage hero reconciliation line, shown only when the Solar card shows
  measured production: `+ 1.5 kWh of your own solar` — it names the energy
  the NET-import headline never saw, so the hero and the card's `Used at
  home` don't read as contradicting numbers on one screen.
- Solar card today block heading: `Today so far` (deliberate reuse of the
  sibling Usage day card's heading). The history block is `Previous days` —
  never "Last 7 days" (the block excludes today, so a window claim reads
  false against the visible rows).
- Previous-days column headers (compact forms, labelled once in a header
  row, never repeated per row as prose): `Day` / `Produced` / `At home` /
  `Exported`.

Rules:

- `Grid cost avoided` and `Earned from export` value **disjoint kWh pools**
  (self-consumed vs exported) — they may appear side by side, but neither may
  ever be summed or relabelled as total "savings". Money figures are always
  prefixed `≈`. The card's money block is today-scoped and says so on the
  labels themselves: `Grid cost avoided today` / `Earned from export today`.
- Partial price coverage appends `· some hours unpriced` INLINE to the money
  value it qualifies (`≈ 12.40 kr · some hours unpriced`) — never as a
  standalone line (a line must not open with a bare middot). Import-price
  coverage qualifies the avoided line; export-price coverage qualifies the
  earned line (independent axes).
- "Used at home" carries the self-consumption percentage inline (`2.9 kWh ·
  69%`) — never a separate jargon row like "self-consumption rate".
- In battery homes `Exported` can honestly exceed `Produced` (stored energy
  discharged to the grid); the card explains this in a supporting note rather
  than clamping the numbers.
- The export-only layout is for Homey-Energy homes whose meter reports export
  without a production device; its note reads `Your meter reports export only
  — production is not measured.` (name the meter, not a "power source" — a
  settings term). Solar surfaces are NOT gated on the power source: the flow
  power card accepts signed watts, so a flow home that reports `import −
  export` observes export on exactly the same evidence as a Homey Energy one.
  What gates them is EVIDENCE, never the source name.
- A home with measured production but no export ever recorded gets the note
  `No export measured. If your home sends power to the grid, check that the
  whole-home power reading PELS gets turns negative while you export.` (source:
  `SolarUsageCard.tsx` — card-local by the PR-5 judge resolution 4 exemption).
  It renders ABOVE the money block, because it qualifies both `Used at home`
  and the `Grid cost avoided` figure computed from that same self-use pool; a
  note under the history rows is read last at 320 px, or not at all. The card
  keeps showing its numbers: with no export observed, `Used at home` IS
  everything produced, so the arithmetic is honest for the data PELS holds —
  the note exists because that data may be incomplete, and because the fix
  belongs to the owner. Deliberately SOURCE-NEUTRAL, matching its source-blind
  render gate: a zero-export inverter on the Power meter source reaches this
  state honestly, and naming a Flow card that owner does not use would name a
  control they do not have. The opening conditional carries the rest — a home
  that genuinely never exports simply reads past it.

**Retired 2026-08-07 — do not reintroduce:** the rule that Flow-source homes get
no solar surfaces at all, on the premise that the flow power card rejects
negative watts. The card began accepting signed watts, so both the premise and
the conclusion are dead; solar surfaces are gated on EVIDENCE, never on the
source name.
- Internal terms that stay out of the UI: `generation buckets`, `export
  buckets`, `self-consumption rate` (as a label), `PV`, `feed-in`. Docs
  exceptions: "feed-in" may appear when explaining export pricing, and "PV"
  may appear once as a first-use gloss — "rooftop solar (PV)" — before the
  doc continues with plain "solar".

Established solar labels already shipped elsewhere (do not rename;
`Use solar surplus` / `Solar-surplus boost` are tabled in the export-price
section above):

- `Raised to use your solar power` — the device reason line while the
  surplus boost is engaged.
- `Before solar:` — the prefix on managed/background splits when gross
  attribution exceeds measured net usage (see the Usage/Budget readout
  sections above).

## Multiple meters vocabulary

The Settings → Multiple meters surface manages parts of the home with their
own electricity meter. Canonical labels (source:
`packages/settings-ui/src/ui/homesManagementCopy.ts`, plus
`homeAreaConfigRulesCopy.ts` for the save-refusal lines and the home names
themselves in the shared `packages/shared-domain/src/homeNames.ts` leaf; the nav-card/panel
chrome lives in the static settings markup):

| Concept | Label |
|---|---|
| One configured part of the home with its own meter (generic noun) | **meter area** |
| The implicit complement — everything not in a meter area | **Main home** |
| The Settings section / panel title | **Multiple meters** |
| The Main home's own meter picker (existing Limits & safety control) | **Whole-home meter** |
| The shell's global home picker, below the global banners | **Showing** |

### The scope bar's `Showing` label

Once a meter area exists, the shell renders one 48 px row naming which part of
the home the page is about: `Showing` followed by the selected home's name
(`Showing Main home`, `Showing Rental unit`). Source: `HOME_SCOPE_BAR_LABEL` in
`packages/settings-ui/src/ui/homeScopeCopy.ts`; the complement's name is the
single `MAIN_HOME_NAME` export in the same module, which every surface naming
the Main home reads.

It sits **below** the global banners, not directly under the tab strip. Those
banners are whole-home alerts — the simulation banner says "Main home" outright
once areas exist — so a scope naming a meter area immediately above one would
group with it and make a global alert read as scoped. Order: global alerts,
then scope, then page.

The bar is not the only anchor, but the second one is narrow on purpose: a card
that reuses a label the app also shows UNSCOPED elsewhere carries the home too
(`Status now · Rental unit`, via `composeHomeScopedTitle`, so its `Power now`
never reads as the Overview's whole-home `Power now`). Everything else on a
scoped page leaves the naming to the sticky bar.

The **Power source** select reads `Not set` until a source has been chosen
(its options are `Flow card` and `Power meter`). An unset source runs as Flow,
but preselecting `Flow card` made the choice look made and could not be
confirmed, since picking the option already shown is no change. The placeholder
is disabled, so it is never picked or saved (`POWER_SOURCE_NOT_SET_VALUE`).

Settings that are **not** home-scoped must not sit under the bar's claim. On
Limits & safety, `Power source` and `Whole-home meter` are app-global, so they
live in their own card that steps aside in area scope, replaced by
`HOME_LIMITS_GLOBAL_SETTINGS_ELSEWHERE` naming where they went. Conversely the
Main home's own hard-cap hint stops saying "**Your** grid tariff step" once areas
exist and names the Main home instead: with the house split, the Main branch has
to be as explicit about its scope as the area branch already is.
The usage reset is Main-only for the same reason: once areas exist the Usage
footer on the Main home reads `Reset the Main home’s usage history under Settings →
Advanced → Data management.`, an area's footer reads `Resetting usage history
covers the Main home only.` (never a pointer to a reset that would erase another
home's history), and the Advanced description names the Main home and says meter
areas keep theirs. Source: `resolveUsageFooterText` and the reset constants in
`homeScopeCopy.ts`.

`Showing` is deliberately a plain statement of what is on screen rather than a
settings-field label, so the bar reads the same on a page you are only looking
at and on one you are editing. It replaced the Limits panel's local `Set limits
for` switcher, which could only ever name one page's job. A home with no meter
areas never sees the bar.

The control is a Material **menu button** (a tonal button opening a menu), not
a form field, and `Showing` renders in the supporting type role beside it. The
bar is chrome: a filled-field costume made it the brightest, largest object
above the fold and out-ranked the tab strip, and its full-width stretch both
wasted ~140 px at 480 px and truncated a real Norwegian area name at 320 px. A
content-sized button shows `Leilighet i underetasjen` in full at 320 px, and its
trailing icon is the same Material `arrow_drop_down` glyph the selects on the
same screen render — one caret language, not two.

The bar is **sticky**, so the home stays named at every scroll position. That
is why the panel's own title does NOT repeat it: a scoped page states its home
once, in the chip, untruncated. (Appending `· <area>` to the app bar was tried
and dropped — the app bar is not sticky either, so the suffix bought ~51 px of
scroll at 320 px and nothing at all at 480 px, while at rest it put an
untruncated name directly above a truncated copy of itself.)

The bar renders **only on pages whose content is already resolved against the
selected home**. A bar naming a home above whole-home figures would be a claim
the page cannot pay, so a surface earns the bar in the same change that teaches
it the scope, never before.

### Per-home Usage honest states

When the Usage tab's selected part of the home cannot be served (a held or
just-removed area, or a runtime still wiring up), the data sections hide
behind one notice card instead of rendering zeros — a fabricated
`0.0 kWh today` would read as a measurement. Canonical copy (source:
`HOME_SCOPE_USAGE_UNAVAILABLE_*` in `homeScopeCopy.ts`): headline
`Usage couldn’t be read`, body `PELS couldn’t read usage for this part of the
home right now. Check back in a moment, or pick another part of the home
above.` A home with no meter areas has no other part to pick, so its body is
`PELS couldn’t read your usage right now. Check back in a moment.`
(`USAGE_UNAVAILABLE_BODY`). A re-read that gets no answer leaves the figures
already drawn for the same home up, and the notice is only for a home with none.
A served meter area with nothing recorded yet is a different, healthy
state: it keeps the normal empty surfaces, but the awaiting-samples line reads
`No usage recorded for this part of the home yet.`
(`formatPowerUsageEmptyForMeterArea` in `powerUsageStrings.ts`) — never the
Main home's `Set up the Report power usage Flow action` remedy, which is not
an area's setup path. The daily-history budget overlay and its
within/over-budget readout context render in Main scope only: the daily budget
is a Main-home constraint (locked decision 3), so painting it on an area's
history would claim the area is held to it.

### Per-home Overview honest states

The Overview follows the shown home the same way Usage does. When the selected
part of the home cannot be served (`homeScope: unavailable`), the hero and
device cards hide behind one notice card instead of rendering fabricated
numbers — a `0.0 kW` hero would answer "am I OK right now?" with a measurement
nobody took. Canonical copy (source: `HOME_SCOPE_OVERVIEW_UNAVAILABLE_*` in
`homeScopeCopy.ts`): headline `Status couldn’t be read`, body `PELS couldn’t
read the current status for this part of the home right now. Check back in a
moment, or pick another part of the home above.`

The device roster determines which managed devices belong on the Overview;
the plan only supplies their decisions. A present plan with no device rows
does not mean there are no managed devices. Main uses the admitted home
membership roster to exclude meter-area devices, even before a plan exists.
`No managed devices` is shown only for a resolved, empty managed roster.
Until membership is known, make no empty-home claim; a failed first read says
`Devices couldn’t be loaded. Reopen this page to try again.` and leaves a valid
hero visible. Transient failures retain the last admitted roster.

A managed device without a current decision still has a card. A device Homey
reports unavailable says `Unavailable in Homey.`; otherwise it says `Waiting
for an update.` Neither invents a power reading, an on/off state, or a reason
PELS would limit it. A missing decision alone does not establish that the home
is waiting for its first power reading; the meter banner/setup step owns that
explanation when the readings fact supports it.

Under a meter area the Main-only elements are OMITTED as not-applicable, never
zeroed: the smart-task row (smart tasks are a Main-home feature) and every
daily-budget-derived hero element (the daily budget is a Main-home constraint,
locked decision 3 — an area's plan meta simply carries no daily allocation, so
`Budget this hour` there is always the area's own capacity allocation). The
hero's `Simulation mode` chip and hypothetical voice follow the area's OWN
control flag (`capacity_dry_run:<id>`), never Main's.

### Home badges and the Modes filter

Once a meter area is in use, every row in the Devices list carries a quiet
outline chip naming the home it belongs to: the area's own name as the owner
authored it, or **Main home** for the implicit complement. A single-home
install renders no badge.

The Devices badge is a label, never a filter. Chips stay short, so the "why it
matters" sentence lives in the tooltip
(`This device belongs to “Rental unit” and counts against that meter.`), which
doubles as the full-name reveal when a long area name is truncated. Source:
`composeHomeBadgeLabel` / `composeHomeBadgeTooltip` in
`packages/settings-ui/src/ui/homesManagementCopy.ts`.

Modes is filtered instead: the shell's **Showing** picker chooses one home, and
the list contains only managed devices assigned to it. Do not repeat a home
badge on those rows—the picker already supplies that context.

Internal terms that stay internal: `sub-home`, `homeId`, `membership`,
`scope` (as a word in copy), `zone rule`, `pin`, `suspect`/`degraded` (store
classifications). Copy says what happens ("Its devices move back to the Main
home", "your settings couldn't be read"), never the resolver or store
vocabulary.

The same two names reach Flow. Both peak-demand triggers, `Peak demand target breach imminent` and its sustained sibling `Peak demand target breach imminent for at
least...`, carry a `Home` tag naming the part of the home that fired it:

| Concept | Label |
|---|---|
| Flow tag naming the part of the home an alert came from | **Home** |
| Its value for the implicit complement | **Main home** |
| Its value for a configured area | the area's own name |
| Its value when a saved area's name is blank | **Meter area** |

The tag is the home's *name*, not its id, so a Flow names a home the way the
owner does. A saved name is untrusted, so the blank case has ONE answer for
every surface: `resolveHomeAreaDisplayName` in `homeNames.ts`, called
by both the Multiple meters list and the runtime that fills the tag. Constants:
`HOMES_MAIN_HOME_NAME` and `HOMES_UNNAMED_AREA_NAME`, same module.

The tag title stays the bare `Home`. It reads as a sentence in a notification
(`Peak demand target breach in [Home]`) and matches the settings vocabulary, since its
values are `Main home` and area names. `Part of home` was considered and
rejected: it is wordier everywhere to defuse a collision that does not happen,
because `Home` as a stock operating-mode name appears as a dropdown *value* on
other cards, never as a tag title.
### Simulation posture across homes

Main's simulation flag and each meter area's control flag are
independent, so the global surfaces render the AGGREGATE posture — all live /
all simulating / mixed (source: `resolveSimulationPosture` and
`resolveSimulationBannerContent` in
`packages/settings-ui/src/ui/simulationPosture.ts`; chip labels in
`settingsHubChipLabels.ts` beside them):

The chip sits on the Simulation mode row in the Settings hub's **Home** group.

| State | Global simulation banner | Settings hub Simulation chip |
|---|---|---|
| Simulating, no meter areas | `Simulation on — devices stay as-is` | `On` |
| Main simulating, areas exist | `Main home simulation on — Main home devices stay as-is` (never appends the areas — the button acts on Main) | `On` while the areas simulate too, else `Partly on` |
| Main live, one area simulating | `PELS is only simulating “<area>”. Turn on control under Limits & safety.`, with `Open Limits & safety`, which selects that area and opens the page holding its control | `Partly on` |
| Main live, several areas simulating | `PELS is only simulating N meter areas. Turn on control under Limits & safety.`, with `Open Limits & safety`, which selects the first simulating area | `Partly on` |
| Everything live | hidden | hidden |

### Beta notice

The Multiple meters page leads with `HOMES_BETA_NOTICE`
(`homesManagementCopy.ts`): `Meter areas are new. They work as intended, but
some PELS features don’t cover them yet. Report anything unexpected and it
gets fixed fast.` Confident and factual — never reworded into a hedge about
whether the feature works, and never an em-dashed aside.

### Honest scope lines and not-supported-yet states

Surfaces that do NOT follow the `Showing` picker say so once meter areas are
**in use** (a resolved roster with at least one area — a single-home install
renders none of these). Canonical copy lives in
`homeScopeCopy.ts`; every line says what happens and names the Main home with
the one registered constant:

| Surface | Copy |
|---|---|
| Budget tab (scope line under the header) | `Your daily budget covers the Main home. Each meter area runs on its own cap and isn’t counted here.` |
| Smart tasks list (info notice under the hero) | `Smart tasks run on Main home devices. A device in a meter area can’t have a smart task yet.` |
| Device-detail diagnostics, area device | `Not measured for meter areas yet. PELS limits and resumes this device normally, but doesn’t record diagnostics for it yet.` |
| Device-detail activity log, area device | `Activity history for meter areas isn’t available here yet. PELS limits and resumes this device normally.` |
| Simulation-mode settings page (note under the switch) | `This switch covers the Main home. Each meter area has its own “Control devices in this area” switch, under Limits & safety.` |

Rules pinned by these lines:

- The Budget line says **Main home**, never "whole home" — the daily budget
  binds Main's tracker and meter (locked decision 3).
- The device-detail lines lead with the honest gap ("Not measured/recorded …
  yet") and then say control is unaffected — an empty diagnostics payload that
  reads as a healthy device is exactly what they exist to prevent (locked
  decision 5). The fetch is skipped: the Main-home payload cannot answer for
  an area device.
- The Simulation-page note composes the toggle name from
  `HOME_LIMITS_CONTROL_LABEL`, so the pointer cannot drift from the real
  control it names.

### Save refusals (`homeAreaConfigRulesCopy.ts`)

Saving a meter area can be refused, and each refusal names one next step
rather than a generic failure. Three of them pin vocabulary:

- **`Main home` is a RESERVED area name.** An area may not be called it, in any
  case. The name is the home selector's label and the `capacity_shortfall` Flow
  token's value, so an area wearing the complement's name would stop both from
  telling the two apart. The rule reads the label from
  `HOME_LIMITS_MAIN_HOME_OPTION`, so **renaming the Main home renames what is
  reserved** — deliberate, but check the refusal copy still reads correctly.
- **Two caps are user-visible:** at most **8 meter areas** and at most **40
  characters** in an area name. Both refusals state the number and the way out.
- **The whole-home-meter requirement fires from the area save** (there is no
  Automatic to choose, so the picker cannot violate it) and always names the
  same control: **Whole-home meter**, under **Limits & safety**. Name it as a
  setting to change, never as an option to pick — the picker's options are
  device names plus a `Choose a meter` placeholder. This is an enforced
  configuration invariant, not guidance the owner may ignore: normal
  user-facing copy must never describe running meter areas with no Main meter
  as a valid steady state. A defensive sampled-meter fence is an internal
  response to untrusted sample provenance, legacy state, or an in-flight
  repair; do not turn it into a normal setup story or say PELS "confused" two
  configured meters.
- **The Homey Energy requirement also runs both directions** (saving an area
  on the Flow source, and switching the source to Flow while areas run), and
  each side names the OTHER side's control: the area save points at
  **Power source**, under **Limits & safety**; the source switch says to
  remove the areas under **Multiple meters**. The switch-side remedy is
  removal on purpose — deleting an area works on any source, so the
  instruction can always be followed. Internal terms (`mutual exclusion`,
  `homey_energy_required`) stay internal.
- **Retired: the id-less aggregate refusal** (`HOMES_METER_UNNAMEABLE`,
  "Your whole-home meter doesn't report a device id"). It described the
  Automatic selection reading an aggregate no picker could name. There is
  no Automatic read left to refuse, and an item without an id is malformed
  and dropped when the report is parsed (owner ruling 2026-09-02: Homey
  Energy names every meter it reports), so no home is in that state. Do not
  resurrect the string.

## Alerts page

`Alerts` is the page's name in both hosts, on its Settings hub row (Automation
group) and on the web app's bell. It lists what PELS alerted the owner about
in the last 7 days, newest first, whether or not a notification was sent. It
is a record, not a status: no actions, no dismissal, nothing about whether a
situation is still going on. Source: `packages/settings-ui/src/ui/alertsCopy.ts`.

- Lede: `Alerts from the last 7 days. Kept when PELS restarts.` With meter
  areas it adds `Power reading alerts cover the Main home.`
- Empty: `No alerts in the last 7 days.` The hub row uses the same line, or
  `Latest alert {time}`. Until the list has been read the hub row says
  `Alerts from the last 7 days`, so it never claims an empty week it has not
  read.
- A first read that fails shows `PELS could not read the alerts for this
  Homey.` with an outlined `Try again` in place of the list, under the page's
  title and back arrow. A later failed read keeps the list already shown.
- In the web app, where the Notifications page exists, a text link
  `Notification settings` sits at the top.
- Each row is a list item: a tone icon (warning, or positive for readings
  back), the time above the headline, the headline, and one sentence in the
  past tense. The time is the clock time today (`18:42`), else
  `24 Dec, 18:42`, in the Homey's time zone; above the headline it leaves the
  sentence the row's width at 320 px. A row that opens something ends with the nav-card
  chevron; a row that leads nowhere has none. A row outlives what it records, so its sentence never
  reads as though it were still happening.

| Row | Headline | Sentence |
|---|---|---|
| Peak demand target | `Manual action needed` | `Peak demand target breach imminent. PELS had no managed devices left to limit.` With meter areas: `... imminent in {home}. ...` |
| Readings stopped | `No new power readings` | `No new power reading for {age}.` or, for a reading that stopped changing, `Your power reading did not change for {age}.`; then `PELS limited your managed devices.`, or with no limit on `No limit was on, so PELS left your managed devices as they were, apart from solar-surplus loads.` |
| Readings back | `Power readings back` | `PELS resumed your managed devices.`, or after a hold `PELS went back to planning your managed devices as usual.` |
| Conflicting control | `{device} doesn't keep PELS's changes` | `Reported another temperature {count} times after PELS set it to {value}.`; charging current likewise; on/off `Turned on {count} times after PELS turned it off.`; phases `The charger reported another phase setting {count} times after PELS changed the charging phases.`; level `Reported another level {count} times after PELS set its level.` |
| Smart task missed | `Smart task missed` | `{device} did not reach its target by its ready-by time.` |

`{age}` is whole minutes, hours or days, as in the no-readings banner. A
conflicting-control row is one per run of changes, updated in place with its
count; it carries no `Hide warning`, which stays on the device's warning.

A tap opens the Overview of that home (peak demand, readings), the device page
where the warning's `Open device` lands (conflicting control), or the run in
Smart task history (missed). A row whose device or meter area is gone stays
and opens nothing. Back returns to the page Alerts was opened from. A run
opened from Alerts closes back to Alerts: its close arrow is named `Back to
Alerts`, as one opened from Past tasks is named `Back to Past tasks`.

## The no-readings banner

The global warning banner above the home-scope bar is the ONE staleness
surface (owner ruling 2026-08-31): the hero renders the last real
measurements with no freshness chip or age text until the shed timeout, then
renders nothing at all (`notes/overview-hero-spec.md` § "Chip row", owner
ruling 2026-09-02); the banner alone says readings stopped. Source of truth: `resolvePowerReadingsBannerContent`
(`packages/shared-domain/src/powerReadingsBanner.ts`), fed by the power
payload's producer-resolved readings fact (`never` | `received` + stamp) aged
against the 60-second freshness threshold — the UI never re-derives the fact
from tracker fields or persisted-blob fallbacks.

- Before the first reading the lead is `No power readings yet.` Once readings
  stop, `Last new power reading {age} ago.` uses the power owner's timestamp,
  including the suspect-reading timestamp when measured device load contradicts
  a repeated value. Show elapsed whole minutes, hours or days.
- A gap before the silent-meter plan says `PELS uses the last reading for its
  power plan.` Only a plan built without a measurement says `PELS plans to keep
  managed devices limited until a new reading arrives.`, or, in a home with no
  limit on, where that plan left the devices as they are, `No limit is on, so PELS leaves managed devices as they are, apart from solar-surplus loads, until a new
  reading arrives.` This
  describes what PELS plans even when simulation is on.
- Hints name the remedy: check the selected meter by its Homey Energy name and
  whether its reading changes. If the name is unavailable, refer to the
  selected whole-home meter. A Flow source points to **Report power usage** and
  the meter the Flow reads.
- The never-received Flow arm names BOTH remedies, **meter first** (`Pick a
  whole-home meter under Limits & safety, or set up a Flow with the Report
  power usage action.`). The meter leads because it is the path with nothing
  to build.
- **One stand-down (owner ruling 2026-09-20):** while no reading has EVER
  arrived and the setup path card is on screen (Overview, Setup &
  recommendations), the card's Power meter step says this banner's own sentence
  and the banner hides. It shows on every panel without the card, and
  always once readings that had arrived stop: that is an alert about a working
  setup, not a setup step. Single-home only. Source:
  `isNoReadingsCarriedBySetupPath` (`packages/settings-ui/src/ui/setupPathFacts.ts`).
- **A meter is optional (owner ruling 2026-12-24):** while no reading has ever
  arrived and Main has no source chosen, or Homey Energy without a meter, the
  banner hides on every page. The setup path still offers the meter. It shows
  once the owner has chosen a meter or a Flow and no reading arrives, and PELS
  Insights waits for a first reading on the same terms.
- The guided `Connect your meter` page also carries the never-received remedy
  and suppresses its duplicate banner. Stopped readings still use the banner.
- Before the first reading, **Check power source** opens the source setting.
  After readings stop, **Check meter** opens the whole-home meter picker for a meter
  source, or the power source setting for a Flow source.
- On a panel scoped to a meter area, the banner uses that area's readings.
  It names the area in the instruction to check its meter in Homey Energy, and
  **Check meter** opens **Multiple meters**. The Main setup stand-down applies
  to Main's warning.
- **Timeline notice (owner ruling 2026-11-22):** inside settings the banner
  stays the one surface, but an owner who is not looking at PELS is told on
  Homey's timeline when the fail-closed pass limits their devices, and again
  when readings return (`lib/power/meterSilenceNotice.ts`). It says what
  happened and how long ago (`PELS has had no new power reading for 12 min and
  has limited your managed devices to stay within your limits. They resume when
  a new reading arrives.`), or for a reading frozen under moving load `Your power
  reading has not changed for 25 min while your devices' own readings did, so
  PELS no longer trusts it and has limited…`, then the banner's stopped-readings
  hint for the source. The return reads `PELS has new power readings again and
  is resuming your managed devices.`
- **Web app notification (power readings):** the **Power reading alerts**
  switch on the web app's Settings → Notifications page (hint `PELS notifies
  this device when it has had no new power reading for 12 minutes, and again
  when readings return.`) sends the
  timeline notice's two announcements as phone notifications, cut to fit:
  title `No new power readings` / `Power readings back`, bodies in
  `lib/webPush/meterSilencePush.ts` and `notes/web-app.md` § "Notifications".
  The title is the bare lead, which a collapsed notification still shows.
- Retired: the onboarding arm ("PELS needs to know where to read your home's
  power use") — an install with no source chosen is the never-received Flow
  arm, which already names both remedies; and the hero's "Power
  readings have dropped. Devices stay limited until data returns." decision
  sentence — the banner is the one surface.

## The setup path

The Overview and Setup & recommendations show `Set up PELS` while essential
configuration is incomplete. `resolveSetupPath` derives progress from accepted
settings. No tour-completed flag is persisted.

- An optional first question asks `What did you install PELS for?`. Its answer
  orders the existing choices and names the owner's goal in Review. It never
  assigns a job or saves a limit. `Heat in the cheapest hours` lists devices
  with a temperature target first under Devices and puts Price-based control
  first on `Choose what PELS does`; it comes first everywhere except Belgium,
  where `Limit power peaks` leads. That goal names no period: the
  averaging period is a Limits setting, and only the Flanders question suggests
  the 15-minute average. `Choose your setup goal` in Setup &
  recommendations opens the same question during or after setup.
- Journey: **Connect the meter → choose one suitable device → confirm relevant
  settings → preview and activate**. Reuse the settings pages with progress,
  `Back to setup`, and `Continue`; the final action is `Review setup`.
- Assume owners know their goal, devices, and contract. Explain only PELS's
  controls, missing prerequisites, consequences, and next action. Background
  belongs in optional documentation, not an introductory lesson.
- One suitable device is enough. Priority is automatic; custom modes, priorities,
  Flows, batteries, daily budgets, Smart tasks, and prices are not universal
  setup requirements.
- **A step appears only when what it configures is in force for this home**
  (owner ruling 2026-09-20: never tell an owner to configure something that is
  not relevant to them). Apply the same test to every step and every setup
  entry. `Power meter` and `Devices` apply to every home. `Limits` applies once
  a managed device may be limited, because a home that has never chosen still
  runs the capacity limit on a built-in 10 kW. A new install starts with
  Peak demand target off outside Norway and Belgium (owner ruling 2026-10-29: on by
  default only where households pay for measured peaks), so its step is already
  done as `Power limits off`, or `Main fuse 3×20 A` once Main fuse is on. A saved
  peak demand target, a saved grid import limit, or an explicit choice to disable
  both completes that step. Wherever Peak demand target starts off, setup offers
  Main fuse once on Limits before the review: `Set your main fuse so PELS can keep
  charging and heating at the same time from tripping it. PELS lowers or pauses
  managed devices to stay under it.`, with a tonal `Set main fuse` on its own row below the step's
  actions; `Continue` skips it. The offer stays while the fuse is off, also once
  a target is on. Beside a tariff with peak hours or a limit in force the offer is
  its own line under the step's detail, `Set main fuse` sits below any `Turn on
  Peak demand target`, and the button hides while the Main fuse switch is on: `You can also set your main fuse so PELS keeps your home under it
  by lowering or pausing managed devices.` Every market gets the same lead and
  action; France adds `Enter it as your subscribed power in kVA.` While the meter's
  phase current is fresh (30 s), the offer adds `Your meter reports three phases,
  so check Connection. The highest phase current at 18:00 was 9.1 A on L2.` The
  Main fuse switch hint reads `PELS lowers or pauses managed devices before your
  home reaches what your main fuse carries.` Fuse protection
  is best effort from meter readings, so the offer never promises the fuse cannot
  trip. With both limits off and no fuse, the Limits step's fact reads
  `Power limits off. Set your main fuse so PELS can keep charging and heating from
  tripping it.` before the measured-peak offer, in every market (owner ruling
  2026-12-19). The Netherlands and France skip the measured-peak offer, and
  France adds `Enter it as your subscribed power in kVA.` Fuse sizes use the multiplication
  sign: `3×25 A`, `1×35 A`.
- **`Prices` appears once something uses prices** (owner ruling 2026-10-11).
  It stays open while PELS prices with a source the owner never chose, a source
  with no prices, or a Norway setting the owner never chose. Its detail names
  what PELS prices with meanwhile, as Limits names its 10 kW: `Norway, without
  your grid tariff. PELS uses NO1 and Strømstøtte until you choose.` / `PELS
  uses Homey Energy until you choose a source.` A source with no prices says
  so: `Homey Energy has no prices for your Homey.` / `Power by the Hour has no
  prices yet.` (chosen while that app is not running or has no price device). Source of truth:
  `resolvePriceSetupStatus` (`packages/settings-ui/src/ui/priceSetupStatus.ts`).
- **Priority is automatic, not a setup step** (owner ruling 2026-09-22). Modes
  explains the optional adjustment: `PELS orders devices automatically. Drag to
  change the order: the top device keeps running longest. Changes save
  automatically.`
- The checklist keeps noun titles and done / next / later status icons.
  Devices says `Choose one device to start`. Its device hint for a power
  device is `PELS may lower or pause this device.`; for an EV charger with
  Power limits off, where nothing lowers it, `PELS can charge it on solar
  surplus or by a set time.` (without solar, `PELS can charge it by a set
  time.`). A device setup cannot manage shows its Managed row dimmed and
  locked, with the reason below it: the device page's power-setup line
  (`Used to measure {device}.`, `Waiting for a power reading from the metering
  socket.`) or, for a battery, `Battery settings could not be read.`. The
  optional priority step reads `Choose what stays on longest`
  while a limit is in force; with Power limits off in a home with solar,
  `Choose what gets spare solar first` / `Optional. In Home, the top device
  gets spare solar first. …`; with neither, setup skips it and the order
  stays in Modes (`setupPriorityStep.ts`). A received reading says `Meter
  connected`; freshness remains the global no-readings banner's responsibility.
- **Detail lines state facts.** Devices never says "Turn on Limit": a device
  that cannot be limited, or that the owner chose not to limit, is a finished
  choice. The one exception is an unchosen Limits step, which names the running
  default and then says how to finish it, because only the owner knows how the
  grid bills the home.
- The Limits detail names each enabled limit. For example,
  `Peak demand target · 8 kW hourly average, 0.4 kW safety margin`. It shows the
  grid import limit first when enabled and names the running default until the
  owner confirms a target. With Main fuse on it names the fuse first, so it never
  reads as a field of the limit after it, by its size in the unit the owner
  entered it in on Limits & safety (kVA by default in France, amps elsewhere):
  `Main fuse 3×20 A, 7 kW grid import limit`, or `Main fuse 1×25 A` alone; a subscription entered in kVA reads in kVA (`Main fuse 9 kVA`).
- Ask about **measured hourly or 15-minute average grid import**, not whether
  the owner has a “capacity tariff”. Connection-capacity charges use that name
  too. `Grid import limit` stays a separate choice. Norway is not asked: every
  Norwegian household pays for its measured hourly peaks, so its unchosen step
  is the running default alone.
- Solar has no setup entry of its own: `Choose what PELS does` offers each
  device's solar action once surplus can reach it. A home with solar, by the
  relevance rule above (a solar device, material export, or a reachable surplus
  pool, whose export latch outlasts a usage-history reset:
  `resolveHomeHasSolar`), that has not shown its first surplus is told it
  is waiting, not broken, in the review and in that page's header: `Solar
  control is available once PELS sees your solar produce more than the home is
  using.` The device cards say nothing about it, since the device page's solar
  switch does not work yet. The known way surplus stays hidden for good is a Flow that
  reports import without its sign, so a Flow home adds `Your Flow must send net
  import, negative when exporting.` to both, and the page header offers `Check
  meter`. In every home, a device page shows the solar switch its device would
  use (owner ruling 2026-12-28), greyed out with one line under it naming what
  the home still needs. The Solar surplus card is then closed when the page
  opens, with `Not available yet` in its header. Setup never enables solar-only settings. The existing controls keep
  their eligibility checks and their opted-in escape hatch. Use the device's
  actual label: `Use solar surplus`, `Run on solar surplus`, `Charge on solar
  surplus`, or `Match solar surplus`. Put missing prerequisites beside the
  action.
- `Choose what PELS does` is an optional page after the required steps and
  before the review (owner ruling 2026-10-29: a home with no limit to hold
  must leave setup with a job for PELS). It is the one place PELS offers
  prices, solar and Smart tasks (owner ruling 2026-10-30): the after-setup
  suggestion and the review lead to it rather than offering them again. It
  lists each managed Main-home device with the job that fits it, through the
  control that already does it: `Price-based control` for a device with a
  temperature target while PELS responds to prices, with `Raises the
  temperature a little in cheap hours and lowers it in expensive ones.`; `New
  smart task` for a device that can carry one (`A smart task charges to the
  level you set by a ready-by time, in the cheapest hours.` for a charger, `A
  smart task reaches the goal you set by a ready-by time, in the cheapest
  hours.` otherwise), whose flow returns to this page, and once it has one the
  task's line as the device page's Smart task box states it (`Target 80 % ·
  Ready by …`) with `View task`; and the device's solar action once surplus can
  reach it. Header: `Optional. You can change each choice later on its device
  page. PELS uses your prices from {source}.`, the last sentence only when PELS
  already has prices. A header with no actions to choose starts with the
  sentence `See what PELS needs for each device.` The solar waiting line follows
  either introduction when it applies. The header omits the step count.
  Turning Price-based control on or
  saving a Smart task here makes a source PELS assumed the owner's, as `Use
  these prices` does; a source with no prices is left for the Prices step.
  Continue offers the page once per visit, never as a completion requirement,
  and a home with nothing to choose skips it.
- The review names the active mode and lists its managed devices in priority
  order, with `Priority N` and each explicitly saved `Mode target: 60 °C`.
  Those are saved mode settings, separate from runtime status and any proposed
  action after price or power adjustments. An unreadable Main home mode catalog
  supplies no mode, target, priority or device-job claim; another area's catalog is never
  used. Modes labels a device without a temperature target `No temperature
  target`, without implying that its power control is binary only.
- The review names what PELS will do with each device: `Follows mode temperatures`
  while temperature control is enabled, `Power-limit control on`
  while a limit is in force (for a battery also while the home has solar to
  store), `Price-based control on` while PELS responds to prices, `Smart task
  set`, and the solar label, joined with ` · `; a device with none of them
  reads `Nothing for PELS to do yet`, except a battery PELS can only watch,
  whose status says so. With several devices the review also says what the
  order decides: `Higher-priority devices keep running longest.` or, without a
  limit in a home with solar, `Higher-priority devices get spare solar first.`
  While the optional page has something to
  offer, the review links back to it: `Choose what PELS does`.
- Simulation is not a completion requirement. The explicit review says
  `Simulation mode is on`, offers `Start managing` and `Keep simulating`, and
  shows saved controls separately from runtime status. The Main simulation
  banner stands down during guided setup; meter-area warnings remain visible.
  No persistent Overview
  completion card. The simulation banner offers `Review and start` (or
  `Review Main home setup` when areas exist). When that button lands on an
  unfinished step, the step's header adds `Continue setup with <step> before you
  start managing, or turn off simulation now.` with `Open Simulation mode`, for as long as the
  visit stays in setup. Guided setup reached any other way does not show it.
- `Waiting for solar surplus` is a normal runtime state; do not substitute it
  for missing readings or incomplete solar configuration. Where a Smart task
  is combined with a solar-surplus setting, state that the task runs the
  device in the periods it plans, also on grid electricity, and that between
  them the device still runs on solar surplus (owner ruling 2026-11-17).

### Tailoring by market: geography only

Country comes from `GET /ui_hub_market` (`lib/home/hubMarket.ts`), from
Homey's location-derived `country`, which follows the location the owner set on
the map. **Never infer a market from the hub's language** (owner ruling
2026-09-19). It changes emphasis, not feature availability or settings. An
unavailable market uses neutral copy. The UI and getting-started guide remain
English-only.

- A new install starts with Peak demand target on only in Norway and Belgium
  (owner ruling 2026-10-29), where households pay for measured peaks; elsewhere
  the runtime writes it off once the hub's country is known
  (`lib/power/capacityMarketDefault.ts`). That is the one place geography sets
  a limit. It leaves an existing install's limit alone (unless a flaky first
  read at boot takes it for new) and never replaces a saved target.
- For Dutch households, an unchosen Peak demand target (an install from before that
  default) explains that grid charges depend on connection size, and that
  turning this limit off preserves prices and solar. The guided Limits step
  offers `Turn off Peak demand target` beside that detail. Like `Use 15-minute
  average`, it writes only its own setting, so the built-in peak demand target stays
  unchosen. Keep the running default visible until the owner makes a choice.
- Dutch solar setup needs no dynamic contract or price configuration. Never
  mention the end of Dutch net metering (salderingsregeling) or its date in the
  UI, docs, recommendations or store copy, and never warn that exported solar
  is worth nothing or costs money (owner ruling 2026-11-05). Offer the features
  (export price, solar use, battery plan) on what they do.
- Belgian advice stays conditional: `In Flanders? Use the 15-minute average for
  measured peaks.` The action is `Use 15-minute average`. It saves only the
  period, never confirms the built-in peak demand target, and preserves completed setup.
  Reuse the existing recommendation dismissal. Advice never changes a setting.
  The one geographic write is the new-install market default
  (`lib/power/capacityMarketDefault.ts`): a new Belgian install starts on the
  15-minute period and follows the month's peak (owner ruling 2026-11-28), so
  the advice only reaches an install that predates that default or a home the
  owner moved to hourly. The 2.5 kW billing minimum belongs in relevant help,
  never as a recommended control target.
- PELS's tracked peak is based on received readings, not the operator's billing
  calculation. Do not promise a bill prediction or reproduce billing rules.

### After setup: optional features

`resolveAfterSetupRecommendations` offers relevant features not already in use,
as one Optional card: `Choose what PELS does`, `PELS can {outcomes}. Choose for
each device.`, action `Choose`, opening the setup page above. The body names
only the outcomes that apply and are not in use, joined `a, b or c`. Solar
needs available surplus, the same fact that puts solar actions on the page.
The card stays out of incomplete setup. Dismissed, it stays away; an owner who
dismissed one of the three cards it replaced (`after-setup:prices`,
`after-setup:solar`, `after-setup:smart-tasks`) does not see that outcome in
it. The dismissible Flemish period advice can appear both during and after
setup.

- **Only what is relevant to this home, never what it already uses, and never
  on an unread fact.** An unread setting looks exactly like a feature nobody
  turned on, so an unknown fact yields no suggestion.
- **A feature the owner turned off is not suggested.** `Respond to prices` off
  is a choice made, not a feature undiscovered.
- **The solar copy never says "export".** It must be true of a zero-export home
  that curtails as well as one that exports: `use more of your own solar`.
- Outcomes, not features: `heat in cheap hours`, `use more of your own solar`,
  `have something ready by a set time`. In the Netherlands, where households
  pay no measured-peak tariff and come to PELS for their solar, solar leads.

The page lists this suggestion before any device fix (owner ruling
2026-10-29): right after setup, what PELS can do for the home matters more than
tuning one device. Device fixes (built-in device control, charging-current
control, a car or a battery-reporting Flow) are offered only for devices PELS
manages.

`Optional` means no configuration defect. `Recommended` identifies a suggested
setup change. `Warning`, in the amber warning tone, marks something PELS
measured going wrong on a device (a device that doesn't keep PELS's changes);
warning cards are listed first and count among the banner's recommendations. Preserve `PELS can do more for this home` / `See what` for optional
suggestions alone and `N recommendations` / `Review` for actual recommendations.
Dismissal means “not relevant to me” and is retained.

In Simulation after setup, a metered Main home with no configured job
can replace the optional banner with `No device has a job yet.` and
`Choose what PELS does`. A missing prerequisite takes precedence. Name
the device, explain what it needs and link to that setting, e.g.
`Finish charging setup`. Keep unrelated warnings and recommendations visible.

### Keep a device within Smart tasks

A managed, switchable device with a current or past Smart task gets an Optional
suggestion while Power-limit control and `Only PELS starts this device` are both
off. This applies to charging, heating, and energy tasks; the copy stays
device-neutral.

- Title: `Keep {device name} within Smart tasks`.
- Body: `Turn on “Only PELS starts this device” to keep it within Smart tasks. PELS turns it off if it is turned on outside a Smart task. Without a Smart task, it stays off.`
- Action: `Review device`, opening that device's settings with Setup expanded
  and `Only PELS starts this device` scrolled into view (the setting the body
  names lives inside the collapsed Setup section).
- Dismissal is remembered per device and suggestion type. Enabling the policy
  removes the suggestion; disabling it brings the suggestion back unless it
  was dismissed. Toggling the policy does not clear a dismissal.

### Set the limited temperature

A managed device with Power-limit control on, a power reading and a
temperature target but no on/off and no steps is limited only through its
target. With no limit saved, PELS lowers the target to the device's minimum,
with the class fallback only when no minimum is reported.
`resolveSetpointShedLimitRecommendations` in
`packages/settings-ui/src/ui/recommendationsModel.ts` offers an optional suggestion
named `Set the limited temperature for {device name}`.

- Body: `PELS limits {device} by lowering its target to {N} °C, the lowest
  temperature it accepts. Set a higher limit if it should stay warmer while
  limited, or dismiss this to keep {N} °C.` Without a reported minimum the
  `, the lowest temperature it accepts` clause is left out, since {N} is PELS's
  fallback. A unit that reports heating or cooling reads `PELS limits {device}
  by changing its target: to {N} °C while heating, the lowest temperature it
  accepts, and 28 °C while cooling. Set your own limits, or dismiss this to keep
  these.`
- Action: `Set temperature`, opening the device with **Limited temperature** in
  view.
- Saving a limit removes the suggestion; dismissing it keeps the minimum.
  Nothing shows until the saved limits are read; a key that reads absent counts
  as "nothing saved" only once fresh reads a moment apart agree. The field
  follows "Device-page limited temperature on a setpoint-only device" above.

### Add a Homey API key for a battery

A managed battery that reads `Add a Homey API key with Flow permission to let PELS control the battery` gets a recommendation, because the setup path
has closed for most homes that reach this state.
`resolveBatteryApiKeyRecommendations` in
`packages/settings-ui/src/ui/recommendationsModel.ts` names it `Let PELS control
{device name}`.

- Body: `PELS can only watch this battery until you add a Homey API key with Flow
  permission. With the key, PELS can use it to hold your limit and store spare
  solar. Add the key in the Battery section of its device page.`
- Action: `Review device`, opening the device page.
- Saving a usable key removes the recommendation; dismissing it is retained.

### Replace a Homey API key that Homey refuses

When Homey refuses the saved key (`permission_denied`: it lacks Flow permission
or was revoked) and a managed charger on built-in control through its app's Flow
actions, or a managed battery on the key, depends on it, Setup & recommendations
shows one warning for the shared key
(`resolveRefusedHomeyApiKeyRecommendations` in
`packages/settings-ui/src/ui/homeyApiKeyRecommendation.ts`).

- Title: `Replace the Homey API key`.
- Body: `Homey refuses the saved API key, so PELS cannot control {Garage and
  Marstek Venus}. In the Homey Web App → Settings → API Keys, create a key with
  Flow permission, then save it on the device page.`
- Action: `Replace key`, opening the first such device on its charging control
  or Homey API key block.
- A key Homey could not be reached to check (`unavailable`) raises nothing; the
  runtime checks it again. A charger on a saved key never gets the
  `Add a Homey API key` setup card; one with no current route reads `Choose
  built-in control on its device page.` instead.

### A peak demand target the home keeps running into

When the home is on pace to exceed the peak demand target and PELS has nothing left it
can turn down on 3 or more of the last 7 local days, under the peak demand target
in force now, Setup & recommendations shows a recommendation
(`resolveHardCapReachRecommendations` in
`packages/settings-ui/src/ui/hardCapReachRecommendation.ts`, from the Main home's
`hard_cap_shortfalls` log served on the power payload).

- Title: `The {5.0 kW} peak demand target is often out of reach`.
- Body: `On {N} of the last 7 days, the home was on pace to exceed the peak demand target and
  PELS had nothing left it could turn down. Devices PELS does not control
  drew about {2.7 kW} at those times. To stay under it, let PELS control more of the
  load: add devices, or turn Power-limit control back on for a device.` The
  uncontrolled-load sentence is left out when that load averaged under 0.05 kW.
- Action: `Review devices`, opening the Devices page.
- It never suggests raising the peak demand target or names a cap figure to move to: the cap
  is the owner's tariff step (§ "Peak demand target is a capacity-period ceiling").
- Changing the peak demand target starts a new record, and the dismissal is kept per cap, so
  a later run of days under another cap shows it again. With Peak demand target off
  or a time-dependent tariff selected it does not show; this recommendation
  compares history against one ordinary target.

### Car battery recommendations

- The charger's Car section opens with `Select the cars that charge here. Once
  PELS matches one to this charger, it reads the battery level from the car, so
  Charge boost and Smart tasks know how full it is without a Flow.` Selecting a
  car alone gives no battery level; the reading follows the match.
- A supported car with no charger selection is **Optional**, not Recommended.
  Basic capacity control works without a car battery level, so `Select <car>
  on <charger>` must never imply that the setup is wrong. It is offered only
  for a car PELS has already matched to one of the home's chargers, names the
  charger it was matched to most recently, and its `Open charger` action opens
  that charger. The body names the match:
  `PELS has matched <car> to <charger>. Select the car in its Car section so PELS can read its battery level while it charges.`
  Selecting a car switches off the charger's other battery sources until a
  match, so recommending a car that has never matched would steer a working
  Flow-reported level into no level at all.
- An enabled **Report battery level for charger** Flow action becomes a real
  recommendation only when its target charger has a selected car. PELS ignores
  that action in this state, so the recommendation names the charger, names the
  single Flow when possible, and asks the owner to remove the action or disable
  the Flow if it is no longer needed. That removal advice needs a selected car
  that has been matched to this charger (now or in the retained history). Until
  then the recommendation is `<charger> has no battery level`: it explains
  that the selected car is why PELS ignores the Flow, and asks the owner to
  confirm the connected car in the charger's Car section. The advice is
  conditional on that car being connected; it does not assume a household car
  is present. "Yet" is dropped when every selected car has matched another
  current charger. When every selected car has been removed from Homey,
  the body says `The selected car was removed from Homey` and its only remedy is
  `Clear the “Removed car” selection in the charger’s Car section`, naming the
  picker's row label; it never asks to select a car that no longer exists. A
  removed car selected beside a car still in Homey adds `A selected “Removed
  car” was removed from Homey and can never match, so clear it too.`
  Action `Open charger`. Car and charger names in titles and bodies use the same
  display formatting as the car picker.
- Each car row in the charger's car picker carries a hint:
  `Last matched to this charger on 3 Oct`; `Not matched to this charger` when
  the car has matched a different charger that is still in the device list (no
  "yet": it is not about to match here); otherwise `Not matched to this charger
  yet`. Match history is kept for 90 days, so a match to a charger since
  removed or replaced does not count as charging elsewhere. No hint while the match
  history is unreadable or the list failed to refresh. No count: a session
  usually casts one vote on plug-in and another on unplug.
- With selected cars, a connected charger and no current match, the charger-page note reads:
  `Until a car is matched, this charger has no battery level. Confirm which
  selected car is connected to use its battery level for this connection.
  While a car is selected, PELS ignores the Flow card that reports the
  level. A smart task for an amount of energy
  needs no battery level.` The last sentence points at the page's Add smart
  task, which offers an energy task for a plugged-in charger with no battery
  level (see "Smart task goal for a charger with no battery level"). The
  **Confirm connected car** action
  applies to the current physical connection. Its status is
  `<car> · confirmed for this connection`; `Car app reports: <state>` separately
  describes the car app's telemetry, which can still report unplugged.
  Display the confirmed identity once and leave the percentage in the battery
  row. A confirmed car app outage says `Car app unavailable`; it does not ask
  the user to identify the car again. **Clear confirmation** ends the explicit
  identification for this connection without changing the selected cars.
  An unplugged charger shows `No car connected` without a confirmation warning.
- A charger with exactly one selected car offers the switch **Confirm at every
  plug-in**, hint `PELS confirms <car> each time this charger is plugged in,
  even before the car's app reports it. When another car is connected, clear
  the confirmation.` It is the owner saying it is always this car, for a car
  app that reports plug-ins late or not at all. Confirming that car by hand
  while the switch is off raises the toast `<car> confirmed. Confirm at every
  plug-in?` with the action `Yes`, which turns it on. A confirmation it makes
  reads like one made by hand: `<car> · confirmed for this connection`.
- Flow advice (removal or the no-battery-level warning) needs a car list that
  refreshed successfully and readable match history; otherwise Setup gives
  neither and reports that some checks could not be refreshed.
- A selected and matched car that has not reported a finite battery level is a
  local warning on the charger page. An unmatched car keeps the more specific
  `Waiting to identify the connected car` state in charger settings, Smart task
  previews and widgets. An unplugged charger instead says `No car connected`.
- On a device card, a connected charger that has not yet identified which selected
  car is plugged in says `no battery level` in the battery level's place on its fact
  line: `Charging · no battery level · level 16 A`, `Waiting for car · no battery
  level · Level 16 A`, `No battery level` while off, or `Plugged in · no battery
  level` on a charger without charging levels. When nothing else explains the card,
  its reason starts as `Waiting
  to identify the connected car`. While every selected car reports unplugged, no
  match can come until one reports a plug-in, so it says `No selected car reports
  a plug-in. Confirm the connected car in the charger’s Car section.` without
  waiting for the window. Once the 20-minute matching window from the plug-in has
  closed, it says `Could not identify the connected car. Confirm it in the
  charger’s Car section.` Any other reason on the card (a hold for power or
  cheaper hours, a level change not confirmed) stays, since identifying the car
  would not change it. In both confirm states the card also offers a quiet
  `Confirm car` link to the charger's Car section, whichever reason holds the
  line, because a hold does not end the wait for the car. The charger's Car
  section states the same wait, worded for the page that holds the button: `No
  selected car reports a plug-in. Confirm the connected car below.` or `Could not
  identify the connected car. Confirm it below.` The `Confirm connected car`
  button sits under each available selected car, ahead of its current limits.
  It disappears for the car PELS has matched or the owner has confirmed.
  Other selected cars remain available to correct the match.
  A charger linked to a car outside its selection, or whose
  selected cars have all been removed from Homey, shows none of this. Activity
  records the same reason. Matching or explicit confirmation ends this message.
- A charger held off for a missing battery level says `Waiting for battery
  level` in the matching window and offers `Confirm car` immediately. The
  selected-cars-unplugged and matching-timeout messages above take precedence.
  With a car selected and none to confirm, it adds `Check the car’s battery
  reading in Homey.` With no car selected, it adds `Use the Report battery
  level for charger Flow card.`

## Mode preparation

A mode schedule offers **Have devices ready by then** with the help text
`Heaters with a higher temperature in the new mode start early, so they reach
it by this time.` Its schedule row adds `Prepare devices` to the mode action and,
while the schedule is on, a **View plan** button that opens Smart tasks. A
schedule created by the **Prepare operating mode** Flow card is named after its
destination mode, such as `Home from Flow`; its row shows the date and time. While a
device is preparing, its thermostat or stepped water heater card can read
`Getting ready for Home at 08:00` or `May not be ready for Home at 08:00`. A power-limit
or hold reason takes precedence. The schedule's last result can read `Mode changed. 5 of 6
devices were ready.` A single device reads `The device was ready.` or `The device
was below its target.`

The Smart tasks panel is titled `Getting ready for Home`, with `Morning heat
changes the mode from Night to Home at Mon 23 Nov 06:00.` and the supporting line
`Start times are estimates. Power limits and the daily budget still apply.` Each
heater shows a status line and `Night 17.0 °C → Home 21.0 °C`:

- `Starts heating around 04:30` (a date is added when the start falls on an
  earlier day than the mode change)
- `Waiting for a heating plan`
- `Starts heating now`
- `Getting ready for Home`
- `Its temperature override comes first`, with **Open device**
- `Keeps its manual temperature for now`

A heater whose heating plan shows a risk adds the line `May not be ready for
Home` under its status. The panel ends with **View mode schedule**. Before a plan
is ready, the panel is titled `Getting ready for a mode` and states the waiting
reason.

With no participating heater the panel says `No heater needs to start early. A
heater starts early when its Home temperature is higher than its Night
temperature.` Waiting reasons: `Mode schedules are paused.`, `Turn on a mode
schedule that has devices ready to see its plan.`, `No mode schedule that has
devices ready runs in the current mode.` and `Plans once "Night mode" runs at
22:00.` When the next prepared schedule's mode is already the current mode, the panel
says `Home is already the mode. PELS plans again after the mode changes.` While
Smart tasks are paused, it says `Mode preparation waits until PELS can check its
Smart tasks.` rather than naming no heater.

## Schedule rows: the last occurrence

A schedule row names its last occurrence and what came of it on one line,
`Last: {occurrence} · {result}`, beside `Next: {occurrence}`
(`Last: Mon 2 Nov, 21:00 · Skipped because the ready-by time had already passed.`).
Never `Last run`: a skipped occurrence did not run. One colon per line, so a
result never adds its own: a skip reads `Skipped because …` and a failure
`Could not run. {reason}`. A result stored by an earlier version (`Skipped: …`,
`Could not run: …`, `Mode changed` without a full stop) is read in this wording.
The results come from `lib/schedules/scheduleService.ts` and `scheduleActions.ts`:

- `Mode changed.` and `Smart task created.` when the action went through.
- `Trigger recorded.` while the action is under way (PELS records the
  occurrence before it acts, so it never runs twice), and afterwards when PELS
  could not record how the action went.
- `Skipped because` `the ready-by time had already passed.`, `the ready-by time
  does not exist on this date.`,
  `this device is not available for a scheduled Smart task.`, `another schedule
  has the same time and target.`, or `the current mode did not match the
  schedule condition.`
- A schedule that could not run as saved records a past-tense skip, while the
  row's reason line says what to fix now (`This mode is no longer available.
  Edit the schedule.`): `Skipped because` `the mode was no longer available.`,
  `a mode in its condition was no longer available.`, `the device was not
  available for this Smart task.`, or `the target was outside the device’s
  range.`
- `Could not run. {reason}`, or `Could not run this schedule.` without one.

A scheduled creation replaces the device's existing task immediately, like its
deadline Flow card. The new task holds exactly the extra permissions enabled in
the schedule, whenever it is planned to run, and inherits none from the replaced
task. A deadline Flow card names no permissions, so it keeps the task's own. A
stored `Waiting for the device's current Smart task to end.` from an earlier
version reads as `Skipped because this device already has a Smart task.`;
current occurrences never wait for an existing task to end.

## Homey Energy device setup

A supported native on/off device can be listed and made Managed before power
information is configured. Limit remains unavailable while power support is
absent. Managed devices stay visible as Manual on Overview, without an invented
power figure or executable binary command.

Nothing asks for Homey Energy while Power-limit control is off: the card says
`Power-limit control is off`, and PELS leaves the device alone. With
Power-limit control on and a setup that offers last resort, the device is asked
for a Maximum power instead (the last-resort recommendation above).

Otherwise, with Power-limit control on, Devices shows a warning triangle beside
its name instead of the long Limit reason. Hover, keyboard focus or tap reveals
the Homey setup instruction and the `Set up power use in Homey` documentation
link. The link uses Homey's external-link bridge when hosted in its settings
view. The card's reason line is `Set “Energy used when on” in this device’s
Advanced settings in Homey`, and the device page's Setup hint gives the ways
forward in amber. Both the device page and Overview link to
`configuration#device-energy-settings` with `Set up power use in Homey`. Keep
the ordinary `No power reading from this device` reason for devices whose power
support is already configured. Source:
`packages/shared-domain/src/homeyEnergySetup.ts`.

## Report a problem: after sending

A sent problem report and a sent device support request end the same way:
`Reference: {reference}`, then `To hear back, post in the {forum thread}
(preferred) and quote the reference, or email {address}.` (in Norway the
Norwegian PELS thread comes first: `the Norwegian PELS thread or the PELS forum
thread`). Homey delivers the report with no reply address, so a forum post is
matched to it only by the reference it quotes; the email link carries the
description and the reference in its body, so that path asks for nothing more.
Source: `SupportContact` in `packages/settings-ui/src/ui/views/SupportReportView.tsx`.

## Mode label

The top of the Modes page renders one `Current mode` selector for the home the
page shows. With one home the card names it (**Main home**) above the
selector. With meter areas the page's `Showing` picker already names the home,
so the card shows only the selector for that home and follows the picker, as
Edit mode and the priority list do. Each selector uses that home's independent
catalog. Selected options remain untranslated user-authored names (Home, Away,
Night, or `Hjemme`). The card sits above `Edit mode`, which only chooses the
mode to edit, and says so: `PELS uses this mode now. Edit mode below changes a
mode without switching to it.`

The Settings hub's Modes row carries the active mode name as a muted chip
(`settings-nav-chip-modes`) only while it is one answer: one home, or every
home on the same mode, with every catalog read. Otherwise the row has no chip.
The row's `Modes` headline is its structural label, so the chip shows the bare
user-authored name (the `Mode: Hjemme` prefix below is for a summary that stands
alone). A long name ellipsizes, with the full name as its tooltip.

Every newly configured meter area starts with its own `Home` mode. While that
initial catalog is being committed, show the usable `Home` selector rather
than an unavailable message. Reserve `Modes couldn’t be loaded.` for a
partial, malformed, or failed catalog read.

Do not render `${name} mode`; that form was retired in PR9 (owner walk
2026-05-17) because it produced awkward mid-phrase code-switches at
non-English locales (e.g. `Hjemme mode`). If a non-selector summary is needed
again, use an English structural prefix before the user-authored name, e.g.
`Mode: Hjemme`, rather than appending `mode`.

The Overview hero does not chip the mode — see
`notes/overview-hero-spec.md` § "Chip row".

## Style rules

1. **Concrete action words.** `limited`, not `shed`. `resume`, not `restore`. `available power`, not `headroom`.
2. **Units in the field suffix, not the label.** `Target` with suffix `kW`, `Cheap-hour boost` with suffix `°C`.
3. **No abbreviations in visible labels.** No bare `Cap`, no `delta`.
4. **Chips are short; reason lines are longer.** Chip: `Limited`. Reason: `Waiting to resume — 0.8 kW more needed`.
5. **No internal planner terms in normal live status.** `backoff`, `invariant`, `shortfall`, `swap` belong in advanced diagnostics only.
6. **Don't rename established user-facing terms unless the change is clearly better.** Confusion from renaming has a cost too. `Budget`, `Managed`/`Unmanaged`, `Capacity`, `Priority`, `Mode` stay.
7. **No coloured leading edge** on a notice, card or hero (owner ruling 2026-12-28): it is a Material 2 idiom. A notice carries its tone in the state surface tokens with an even hairline (`.pels-notice-info`, `.pels-notice-warning`).

## Peak demand target is a capacity-period ceiling

The peak demand target is the user's grid tariff step or peak target: an average-power
ceiling over the configured capacity period. The default whole hour matches
Nordic hourly tariffs; the 15-minute option matches quarter-hour peak
measurement, which Belgium bills households on and other markets bill larger
consumers on. The option label names the period alone (`15-minute average`) and
never a country: the measurement is not Belgium-specific, and a country in the
label reads as "not for me" to everyone else on a quarter-hour tariff. Two rules follow:

1. **Instantaneous kW above the cap is never presented as a breach.** A
   momentary draw above the cap has zero tariff consequence and no control
   path treats it as a breach to correct directly (it only escalates
   plan-rebuild urgency and shortfall-detection timing — see
   `lib/plan/rebuildScheduler`); the dynamic safe pace legitimately exceeds
   the cap late in an under-used period. Every over-cap alarm (`Projected over target` chip,
   widget danger state, flow trigger) keys off the period's **trajectory** —
   projected energy past the period's allowance. Never pair the cap with
   "breaker trips" in copy: an average-power ceiling cannot prevent them (the
   main fuse is a separate physical limit; Grid import limit can reduce load
   against observed import but is not electrical protection).
2. **Not a tuning knob.** UI copy must not suggest users raise the peak demand target to
   relieve pressure. The recommended remedy when the daily budget runs out
   before a deadline is to **lower the daily budget** so future days reserve
   available power earlier — see `cannotMeetDailyBudgetExhausted` copy in
   `smartTaskCopy/deadlineLabels.ts`.
3. **A home not charged for measured peaks is told so, once, where the cap is
   set.** The Main home's **Peak demand target** switch lets an
   owner whose grid bills no measured peak (the Netherlands, Wallonia) turn it off. Never call that home one
   with "no capacity tariff": Dutch bills name the fixed connection-size charge a
   capacity tariff. The switch helper says `Use this if your grid tariff charges for measured peaks.`
   The target field explains what PELS aims to keep below the number.
   This is a setup-time instruction for a home the cap does not apply to, not
   rule 2's forbidden remedy: for a home WITH a tariff the cap stays a given.
   Meter areas still always run a cap. Do not repeat it in status copy, reason
   lines or remedies.
4. **Limit is not a hard-cap control.** It governs everything PELS commands on a
   device: staying under the grid import limit or peak demand target, keeping to the daily
   budget, and following solar surplus. Copy that describes the Limit toggle
   names all of them, so an owner who came for solar, or for the grid import
   limit alone, does not read it as somebody else's feature (owner ruling
   2026-09-20: never tell an owner to configure something that is not relevant
   to them).

## EV charger card states

What an EV charger's card may say about *why* it is idle is governed by
`notes/ev-charger-state-copy.md` — the matrix of the charger's command
capability, the charger's observed state, and the associated car's own state,
with the copy each combination earns. The rule it exists to enforce: **never
name a cause PELS cannot observe.** A plugged-in idle charger says `Waiting for
car` when the charger itself is switched on — with or without an associated car,
and whether or not PELS is the one controlling it. Commanded off it is
`Not charging` and nothing more.

### Temperature changes outside PELS

The per-device selector is labelled **When the temperature changes outside PELS**.
It uses **Return to mode target** (default), **Keep the new temperature** (the
former Disable temperature control toggle), **Save as current mode target**,
and **Keep until the next change**. Both of the last two options include changes
from the device, Homey, another app or Flow. Under **Save as current mode target**,
PELS applies the saved temperature without price or solar offsets.
**Power limiting stays as configured**, including limiting by
temperature — a temperature change made outside PELS *while PELS is limiting the
device's temperature* is not saved as the mode target (since 2026-09-14).

For **Save as current mode target**, keep per-mode target inputs editable. Show
price and solar controls as unavailable with saved values retained, with the explanation
**Not applied while PELS saves temperature changes as the current mode target.
Your saved settings are kept.** Explain
power control beside the selector: under Save as current mode target it is
**PELS still limits this device’s power as configured. While PELS is limiting its
temperature, a change made outside PELS is not saved as the mode target.**; under Keep
the new temperature it is what is left — binary on/off, power levels, or
**PELS cannot limit this device’s power without changing its temperature.**
**Keep until the next change** holds the outside setpoint until the mode or
applicable price level changes. This hold pauses Smart task control, and power
limiting stays as configured. The card states what is held, for example
**Kept at 23 °C until the price level or mode changes.** Keep the usual observed
and planned target line. A power limit takes priority in the reason line and the
hold is described separately. Include only the release events that can apply to
this device.

Temperature Smart tasks work with every choice except **Keep the new
temperature**. Users can switch between those choices during an active task; the
selector then explains **While this device has an active Smart task, Keep the
new temperature is not available.** Under **Save as current mode target** the
selector hint ends **While a Smart task controls this device, a change made
outside PELS is not saved.** Under **Keep the new temperature** it ends **With
this choice the device cannot take a Smart task.**
Existing task history stays visible under every choice.

Leaving **Return to mode target** or **Keep until the next change** asks for
confirmation when price or solar adjustments will become inactive; for Keep the new temperature, also when
configured temperature limiting becomes inactive or a temperature-only device
loses power limiting; for Save as current mode target with temperature limiting
configured, the bullet is **While PELS is limiting this device’s temperature, a change made
outside PELS is not saved as the mode target.** **Change how PELS
handles temperature?** names the device and lists the actual consequences. **Cancel** and dismissal leave the saved
selection unchanged; **Save choice** saves it. Selecting **Return to mode target**
or **Keep until the next change** skips the confirmation. A toast alone is
insufficient for approving a control change.

### Swedish electricity prices and peak hours

Under Electricity prices, use **Sweden (spot price)**, **Price area**,
**Include grid tariff**, **Grid company**, **Tariff** and **Supplier markup**
(SEK/kWh including VAT). Include place hints in the area picker. Setup offers the
area Homey Energy reports under `Suggested settings` with `Use this`, as Norway does,
and says `Choose your price area. Include your grid tariff to add its charges and find
its peak hours.`; outside setup offer `Use {area} from Homey Energy` while the area is
unset. With the switch off the hint reads `Spot price with VAT and your supplier
markup. Turn on to add grid charges and energy tax.`; with a company but no tariff,
`Until you choose a tariff, prices leave out grid charges and energy tax.` A
spot-only setup is summarised as `Sweden · {area} · spot price without grid tariff`. List tariffs identified in the catalogue as household tariffs
first. Explain that a company can appear once it publishes its tariff and offer
**Use Homey Energy** for prices, with a manually set **Peak demand target**.
Use **Retry grid companies** or **Retry tariffs** when the corresponding list
cannot be loaded. The tariff's energy charges include its published energy tax.
Uncovered periods have no combined price and lead to a recommendation to review
Electricity prices. Review setup names the selected source, price area and tariff.

Under Limits & safety, offer **Lower target in peak hours** when the selected
Swedish tariff has peak hours. In setup, show the tariff windows before any
target is saved. Offer **Turn on Peak demand target** to start setting both
targets and **Continue** to move on. **Peak hours target** applies during peak
hours, up to **Outside peak hours target**, which applies at other times. Show the
effective target and coverage once the peak-hours target is saved, and explain
that the lower target applies if the calendar runs out. When confirming a switch
away from the Swedish source, say `Your ordinary target then applies.`
