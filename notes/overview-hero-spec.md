# Overview Hero Spec

The sketches below use the 60-minute capacity period. In 15-minute mode, the
current UI uses quarter labels and the quarter's kWh ceiling; the behavior is
defined by `notes/capacity-periods.md` and the period-aware formatters in
`packages/settings-ui/src/ui/planHeroTooltips.ts`.

## Purpose

The hero answers three questions at a glance:

1. Are we on track?
2. How much power is being used right now?
3. Is this hour heading toward the hourly energy limit?

Mental model: **kW is speed. kWh is distance.**

Do not present both as identical `x / y` progress bars. The power bar is a threshold gauge; the energy bar is a progress bar.

---

## Card structure

One elevated Material 3 card with tonal background that shifts with state.

```
┌──────────────────────────────────────────────┐
│                                           ⓘ  │
│                                              │
│ Power now                                    │
│ 7.0 kW                                      │
│ PELS starts reducing loads near 12.0 kW      │
│ · set by this hour's pace                    │
│                                              │
│ [managed][other][free.................]      │
│                  ↑ safe pace                 │
│ ▮ Reduction threshold 12.0 kW                │
│ Managed 3.2 kW · Background 3.8 kW          │
│                                              │
│ Energy used this hour                        │
│ 1.0 of 5.0 kWh used                          │
│ projected 4.40 kWh                           │
│ [====used====|projected|...............]     │
│                                              │
│ On track for the 10.0 kW hourly target.      │
└──────────────────────────────────────────────┘
```

---

## Chip row

The hero answers "am I OK right now?". The chip rail carries only signals that
change that answer: the status chip.

Why: owner walk 2026-05-17. The mode chip and price-level chip were demoted
out of the hero in PR9. Mode is a stable filter (page chrome), not a status
signal — restating it on the hero adds noise without changing the user's
"am I OK now" answer. Price level is a Budget-page concern; the Budget page
still surfaces it. The old freshness chip ('Delayed'/'No data') retired with
the freshness wire fields (owner ruling 2026-08-31): staleness is the global
no-readings banner's fact, rendered above the hero — one surface, one truth.

**An unmeasured cycle draws no hero at all** (owner ruling 2026-09-02). The
plan meta is a union on `powerIsMeasured`; the metered unmeasured build, the
silent-meter fail-closed pass past the 12-minute shed timeout, carries the
bare signal and no headroom or managed/background split. Nothing derived from
a reading the meter stopped confirming is honest to draw, so the hero returns
nothing (no chip, no subline, no bar, no decision sentence) and the no-readings
banner above it is the whole surface; the device cards below keep rendering.
Price-only Main also has no measured power; its Overview renders
`PriceOnlyOverview` in place of the hero.
Between the 60 s banner threshold and the shed timeout the last reading carries
forward as measured and the hero shows those real numbers under the banner.
The planner used to publish a sentinel `-1` headroom for the unmeasured pass,
and the hero did arithmetic on it: `Above safe pace · 1.0 kW above safe pace`
beside `Power now 1.5 kW` under a `2.3 kW` tick, for the whole outage. Never
again: the hero's above-safe-pace state and its overshoot come from the two
numbers it prints, `totalKw` against `softLimitKw` (see "Power now" below).

### Status chip

| Condition | Label | Tone |
|---|---|---|
| Power above safe pace | `Above reduction threshold` | warn |
| Power above the grid import limit's working target while that target binds | `Grid import pressure` | warn |
| Projected hour above budget (but not past the cap) | `Above budget` | warn |
| Projected hour above the peak demand target's kWh | `Projected over target` | alert |
| Simulation mode enabled and PELS would act | `Simulation mode` | warn |

When power is below safe pace and the projected hour is below budget, no chip
renders.

`Projected over target` is a **trajectory** judgement (projection tone `critical`),
never instantaneous kW vs the cap: the cap is an hourly-average tariff-step
ceiling, a momentary excursion above it is not a breach, and the dynamic safe
pace legitimately exceeds the cap late in an under-used hour (see
`notes/ui-terminology.md` § "Peak demand target is a capacity-period ceiling").

### Mode (page chrome, not hero chip)

The current operating mode is surfaced on the Settings page as the `Current
mode` selector and in the modes editor, not on the Overview hero. The selected
option is the untranslated user-authored mode name; do not append `mode` to it.

### Info button

Small Material icon button (`info`) at top-right. Its current copy is supplied
by `formatHeroInfoTooltip` in `packages/settings-ui/src/ui/planHeroTooltips.ts`:
it explains power, period energy, safe pace, and the grid-tariff cap using the
selected capacity period's terminology, adds the grid import limit's explanation
when that limit is on, and with Peak demand target off drops the period energy and
peak demand target and says where safe pace comes from instead.

---

## Section 1: Power now

### Text

Normal / on track:
```
Power now
7.0 kW
PELS starts reducing loads near 12.0 kW · set by this hour's pace
```

Above safe pace:
```
Power now
13.5 kW
1.5 kW above the reduction threshold (12.0 kW · set by today's budget)
```

The above-safe-pace state and the overshoot figure are derived from the two
printed numbers — `totalKw - softLimitKw` — never from a planner-side headroom,
so the sentence can never contradict the figures beside it.

The trailing clause names the binding ceiling (`SAFE_PACE_SOURCE_BY_SOURCE` in
`planHeroTooltips.ts`; `capacity` → `set by this hour's pace`, `daily` → `set by
today's budget`). `meta.softLimitSource` is required on the wire. It also answers
`grid`, when the grid import limit's working target binds, and `null`, when no
limit is on; neither renders a safe-pace clause (see below).

This clause is load-bearing as of 2026-08-02: device cards no longer name the
ceiling (`notes/ui-terminology.md` § "Device cards say what a device needs"), so
this is the only place the owner reads it. It is visible text and not the marker
tooltip for the same reason the legend row exists — tooltips are unreachable on
touch. Above safe pace it rides inside the existing parenthetical rather than
adding a second separator, which pushed the line to three rows at 320 px.

Two more sublines cover the other sources. When the grid target binds:
`Grid import limit 11.0 kW · PELS starts reducing loads near 10.4 kW` (the target
rounded down to 0.1 kW, as the Main fuse hint and device lines name it). With no
limit on: `Power limits off`. There is deliberately NO above-hard-cap subline:
instantaneous kW above the cap is not a breach, so the subline only ever compares
against the safe pace or the grid import limit, the one instantaneous limit.

The reduction threshold describes the current moment — it changes as the hour progresses and energy accumulates. Do not say "OK up to X kW for the rest of this hour", which implies stability.

### Solar now subline (solar homes only)

Directly under the Power now subline, a muted one-liner shows where live
production is going (`packages/settings-ui/src/ui/solarNow.ts`, gates:
fresh sample within 60 s, production ≥ 50 W):

```
Solar now 3.2 kW · 1.1 kW at home, 2.1 kW exported
```

or, when export is under 50 W:

```
Solar now 3.2 kW · all used at home
```

One line, terse noun phrases (never verb-y clauses that wrap mid-thought).
The line is structurally absent in non-solar homes, on stale samples, and
while panels produce under 50 W — the hero never explains why it's missing.
Note: while a home exports, "Power now" (net grid power) is legitimately
negative — the subline is what makes that reading make sense.
Vocabulary registered in `notes/ui-terminology.md` § Solar.

### Power bar

Threshold gauge, not a progress bar. It shows the safe pace where PELS starts
reacting to current draw. Scale tracks `max(safe pace × 1.2, grid import limit × 1.2 when set, draw × 1.05)` so
the pace tick stays on-scale. The peak demand target is an average over the selected
capacity period, so it is not a threshold on this instantaneous-power gauge;
its kWh equivalent belongs on the energy bar.

```
[ managed ][ background ][ free ........... ]
                          ↑ safe pace
```

Segments:

| Segment | Meaning |
|---|---|
| Managed | Load PELS controls |
| Background | Household load PELS cannot control |
| Free | Remaining room before safe pace |
| Overflow | Amount above safe pace (warn tone) |

A zero safe pace (a spent capacity period, an exhausted daily budget) is a real
state: the bar still renders, with the tick at zero and all draw as overflow,
and the split line stays.

The power bar's overflow tone only compares current draw with safe pace. The
hard-cap story is the trajectory chip plus the energy bar's projection marker
and kWh cap tick.

The safe-pace tick and its value (`Reduction threshold 12.0 kW`) live in the legend
row below the bar because tippy tooltips are not discoverable on touch; the
tooltip adds the source explanation on hover.

Supporting text:
```
Managed 3.2 kW · Background 3.8 kW
```

The supporting line renders whenever the runtime resolved a split — a known
zero included (`Managed 0.0 kW · Background 5.2 kW`). It was originally hidden
when managed draw was 0, but that made the line come and go as managed devices
idled, which owners read as breakage rather than "managed is currently 0"
(owner decision 2026-08-02, PR #1970). An unmeasured cycle draws no hero at
all (§ "Chip row"), so the line never has to decide what to print for a split
the meta does not carry; it is omitted only for background-only households (no
controllable device at all, e.g. battery/PV, never a managed load), where the known 0
is permanent and the line would be noise rather than reassurance. Those homes
see the gauge segments without an underline, as before.

Motion (v2.7.3): the managed segment of the power bar carries a single live
moment while PELS is actively limiting — a 3.5s opacity oscillation
(0.85 ↔ 1.0). Accent green at rest, no hue shift, no scale change. The
animation honours `prefers-reduced-motion: reduce`. Driven by a
`data-limiting` attribute on `.pels-meter-segments__seg--managed`.

---

## Section 2: Energy this hour

### Text

Normal:
```
Energy used this hour
1.0 of 5.0 kWh used
projected 4.40 kWh
[ bar ]
Cheapest hour ahead: 02:00, 0.18 kr/kWh.
```

Projected over budget:
```
Energy used this hour
1.0 of 5.0 kWh used
projected 5.40 kWh        (warn tone on the subline)
[ bar with projection marker in warn tone ]
```

In Simulation mode the subline reads `With control on: about 1.20 kWh, projected 4.40 kWh`.

Projection tones: `warning` = projected past the hourly budget (usually cap −
safety margin, but the tighter daily-pacing allocation when that binds — the
budget exists to absorb exactly this); `critical` = projected past the hard
cap's kWh, the planner's verdict published on the plan snapshot as
`capacityPeriodProjection` (checked before the warn tolerance; the same verdict
the `pels_status` blob carries as `projectedOverHardCap`). Critical is what drives the `Projected over target`
chip and decision-sentence rule 1. The subline keeps a single warn rung
(critical falls through to neutral text) so the red story stays one voice:
chip + projection marker + cap tick.

The energy bar renders a cap tick at `hardCapKWh` in the selected capacity
period's kWh. Its legend reads `Peak demand target this hour N kWh` in hourly mode or
`Peak demand target this quarter N kWh` in quarter-hour mode — the threshold that turns
the projection red, printed in the unit where the judgement lives. **The tick
renders in every capacity period, calm or not** (2026-07-25): the scale includes
the cap so it cannot fall off-scale. It used to appear only when a projection
overshoot stretched the scale past the budget, which hid it in exactly the
healthy periods where "over the budget, comfortably under the cap" is the
reassuring reading.

No projection available (Capacity limit off, or the period only partly observed), or a zero hourly budget: the energy section is not drawn, including the cheapest-hour line.

Subtractions (v2.7.3 loveable batch):
- The ⚠ glyph on the projected-overshoot subline was removed. The
  projection marker on the bar plus the `Above budget` chip already carry
  the tone — the glyph read as a Windows-toolbar artifact.
- The `38 min left` subline was removed. The projection marker on the bar
  implies the time axis already; the line was tautological.

Additions (v2.7.3 loveable batch):
- An *anticipation subline* renders beneath the energy bar surfacing the
  cheapest upcoming hour from the price horizon, e.g.
  `Cheapest hour ahead: 02:00, 0.18 kr/kWh.`. The magnitude is rendered via the
  shared `CostDisplay` divisor (øre → kr, ÷100), matching the smart-task and
  Budget surfaces so the same price never reads as øre on one tab and kr on the
  next. It is suppressed when no
  upcoming price data exists or when the payload is stale (latest entry
  more than 6h in the past). The helper
  (`formatCheapestUpcomingHour`) lives in
  `packages/settings-ui/src/ui/planHeroSummary.ts`.

The projection is the planner's `meta.capacityPeriodProjection.projectedKWh` (`lib/plan/capacityPeriodProjection.ts`); the hero does not compute it.

### Energy bar

Standard Material linear progress bar with a projected-end marker.

```
                ↓ projected end        ↓ peak demand target
[ used ====== ][ remaining budget ........ ]
```

- Filled = kWh used
- Empty = remaining budget
- Projected marker: warning tone if beyond budget
- Hard-cap marker: the selected capacity period's kWh ceiling. **This is the
  bar that owns the cap's value.** The peak demand target is an average-power tariff
  ceiling, so its period-equivalent kWh value belongs here, not as a kW tick on
  the instantaneous power bar. Scale is
  `max(budget or overshoot × 1.05, peak demand target)`; the cap term keeps the marker
  visible because the cap normally sits ABOVE the budget (budget = cap − safety
  margin, or a tighter daily allocation) and would otherwise fall off-scale in
  healthy hours.
- The `used of N kWh` denominator names the BINDING allocation (the hourly
  budget), not the cap; the cap is the marker, not the denominator.
- The projected-end label sits *above* the bar so the eye reads "projection
  → bar" top-down, matching the Normal/Projected-over-budget text sketches
  in § "Section 2: Energy this hour" (`projected 4.40 kWh` above `[ bar ]`).

---

## Decision sentence

Required. One plain-language conclusion at the bottom of the card.

Source of truth in code: `packages/settings-ui/src/ui/planHeroSummary.ts`
(`buildDecisionSentence`). The settings-UI hero (`PlanHero.tsx`) is a thin
adapter that maps device arrays + projection tone to the helper's counts and
booleans. Keep this ladder in sync — the code comment cross-links back to
this section.

Voice (v2.7.3): named-subject declarative copy. The *house* is the subject;
PELS is never first-person. No em-dash diagnostic shape ("Doing X — because
Y"). No exclamation marks (Nordic register). Action first, then the
constraint that motivates it. Nothing in the runtime imports `planHeroSummary.ts`;
the settings-UI hero is its only consumer, so the helper lives with that browser
consumer. The period projection and the over-cap verdict are the planner's
(`lib/plan/capacityPeriodProjection.ts`): resolved once from unrounded figures
and published on the snapshot, so the hero renders them and never recomputes.

Priority order (first matching condition wins):

Before rule 0, a phase at the main fuse with nothing left to ease off, or
exporting past it, leads, because the net figure can look fine while one phase
is the problem: `L1 is close to your main fuse and PELS has no more devices to
ease off. Turn off other appliances to stay under your limit.` / `L1 is
exporting close to your main fuse. PELS is easing back battery and solar
output.`

0. Grid import is high (live import above the grid import limit's working
   target, 95% of the limit; the one instantaneous limit, so it leads):
   `Grid import is high. Easing devices off.` while a controllable managed
   device is still drawing (in simulation, rule 2's voice: `Grid import is
   high. 2 devices would be eased off.`, or `Grid import is high. Turn off
   other appliances to stay under your limit.` with none left to ease off).
   Once nothing is left to ease off it names control-off devices that are still
   drawing beside the other-appliances recourse (they are one source of the
   import, not necessarily its cause), else `Holding back N devices.` when
   devices are held for power (a device its own smart task holds is not
   counted: grid room would not run it), and ends `Turn off other appliances to stay under your
   limit.` With nothing held either: `Grid import is high and PELS has no more
   devices to ease off. Turn off other appliances to stay under your limit.`
   Never say the grid has no power: it is still supplying it.
1. Projected over target (projected period energy exceeds the target in kWh)
   `Projected to exceed the peak demand target this hour. Easing devices off.`
   The action clause renders only while a controllable managed device is
   still drawing — the trajectory alone does not imply PELS has load left to
   act on (an hour that already banked the energy with everything settled off
   drops to the bare `Projected to exceed the peak demand target this hour.`). Under
   Simulation mode the action clause is likewise dropped, because PELS is not
   acting (rule 2's hypothetical-voice principle applies here too).
   When the managed shed cascade is exhausted (no controllable managed device
   is still running to ease off) and a device with Power-limit control turned
   off is still drawing, the copy stops promising mitigation PELS has finished
   and names the user's recourses instead, as rule 0 does: `Managed devices
   are already eased off. A device with Power-limit control turned off is
   still drawing power. Turn its Power-limit control back on, or turn off
   other appliances to stay under your limit.` Any draw counts the device, so
   it is one source of the remaining draw, not necessarily its cause: a 3 kW
   control-off tank beside 20 kW of background once read `The remaining draw
   is from a device that has Power-limit control turned off`, and turning its
   control back on still left the hour over the cap. The recourse pluralises
   when several control-off devices draw; the peak demand target is never offered as a
   remedy (see `notes/ui-terminology.md` § "Peak demand target is a capacity-period
   ceiling").
2. Simulation mode would act: `2 devices would be limited right now.`
   The slim simulation banner and the `Simulation mode` status chip already
   name simulation on the Overview, so this conclusion drops the redundant
   "if simulation mode were off" tail — simulation is stated at most twice on
   the first viewport. It stays hypothetical (`would`), never implying PELS
   acted.
3. Actively limiting: `Holding back 2 devices so the house stays under 12.0 kW.`
   Devices held so one phase stays under the main fuse read `Holding back 2
   devices so L1 stays under your main fuse.` While a battery supplies power
   toward the same limit, its sentence comes first: `Sessy battery is supplying
   2.4 kW to hold your limit. Holding back 2 devices…`. In simulation, rule 2
   names the batteries that would supply first: `Sessy battery would supply
   2.4 kW to hold your limit. 2 devices would be limited right now.`
   The safe pace is always available on a measured cycle (`meta.softLimitKw` is
   required), so this variant always names it. Two more-specific variants win over the
   safe-pace clause when they describe the whole limited set: all limited
   devices smart-task waiting → `Waiting for scheduled times before running
   2 devices.` (blended comma-join when only some are). A device held by a
   smart task that reached its target is never counted as waiting for scheduled
   times: alone it reads `Holding 1 device until its smart task’s ready-by
   time.`, and beside other scheduled holds the counts are joined (`Smart tasks
   are holding 2 devices, 1 waiting for scheduled times, 1 held until a smart
   task’s ready-by time.`). When devices held for power sit beside task holds,
   the blend names their constraint too: `Holding back 4 devices, 1 held until
   a smart task’s ready-by time, 3 to stay within today’s budget.` when today's
   budget holds all of them, else `… 2 so the house stays under 9.5 kW.`; with
   no safe pace (limits off) the power clause stays out. All limited devices
   budget-paced (reason code `dailyBudget`) → `Holding back 2 devices to stay
   within today's budget.` — the budget variant names the constraint instead
   of a kW number, because under budget pacing the kW tick is not the thing
   holding devices back.
   A device waiting for solar surplus on its own posture (hold cause
   `solar_surplus`) is never held back by a limit: freeing room would not start
   it. Alone it reads `1 device is waiting for solar surplus.` (positive),
   joined with an all-task sentence when smart tasks hold the rest, and beside
   devices a limit holds the blend names it: `Holding back 3 devices, 1 waiting
   for solar surplus, 2 so the house stays under 12.0 kW.` Rule 0 does not
   count it as held back for the grid either.
   A device waiting its turn to resume (hold cause `resume_wait`: the resume
   cooldown's countdown, the queue behind it, or the wait for a home reading
   after the last resume) is not held back by a limit either. Alone those read
   `Bringing 4 devices back one at a time.` (positive), joined with an all-task
   sentence when smart tasks hold the rest, and beside devices a limit holds
   the blend names them: `Holding back 4 devices, 1 waiting to resume one at a
   time, 3 so the house stays under 12.0 kW.`
4. Restoring: `Bringing 1 device back online. Power has stayed below the reduction threshold.`
5. Projected over budget: `On pace to overshoot this hour’s energy budget.`
   Fires when no devices are being limited or resumed but the projected hour
   energy trips the `warning` projection tone (the `critical` tone — past the
   cap — is rule 1), so the conclusion stays consistent with the
   `Above budget` status chip surfaced by `resolveHeroStatus`.

   Between rules 5 and 6, with no device limited or resuming, a battery that
   holds the limit leads: `Sessy battery is supplying 2.4 kW to
   hold your limit.`, or in simulation `Sessy battery would supply 2.4 kW to
   hold your limit.`
6. Nothing managed: `PELS is not managing any devices.` The plan carries only
   managed devices, so an empty plan means PELS manages nothing; `Quiet hour`
   there would be a calm verdict on devices PELS does not have, rendered above
   the `No managed devices` empty state. Not positive: it is an unconfigured
   state, not reassurance. Every rung above it still wins, because those state
   measured facts about the house.
7. On track: `On track for the 10.0 kW hourly target.` In simulation,
   `With control on, on track for the 10.0 kW hourly target.` Complete period
   coverage and a projection below the target minus the safety margin support
   this verdict. Use the effective target and period in force. When the verdict
   is unavailable, retain `No devices are being limited.` or, in simulation,
   `No devices would be limited right now.` Device cards describe ordinary
   mode temperature changes separately.
   With no limit in force (the power
   subline reads `Power limits off`) no hour is quiet against one, so the
   sentence says what PELS does for the home instead (added 2026-10-29 after
   the NL/DE first-run walk): `No limit to hold. 1 device follows prices,
   and 1 device has a smart task.`, naming each that applies: devices whose
   Price-based control acts, and devices with an open Smart task. With neither
   it reads `No limit to hold.`, not positive: a fact, never a nudge, since
   `Choose what PELS does` and its one suggestion are where PELS offers more.
   In Simulation after setup, a metered Main home with neither count can
   name the first saved job in priority order, e.g. `Saved for Family car ·
   Charge on solar surplus`. The plan still determines live activity and
   waiting. The Overview banner owns the direct setup action in Simulation.
   A Dutch home with no limit in force reads, in order: a
   charging home battery (`1 home battery is charging.`), its Price-based
   control and Smart task counts (`Price-based control is on for 2 devices.`),
   else the next setup step (`Continue with Set up PELS.`, `Choose what PELS
   does with your devices.`, or `Set your main fuse so PELS can keep charging
   and heating from tripping it.`), and otherwise the no-limit sentence above. When every limited device there waits for
   solar surplus, that leads before rule 2: `1 device is waiting for solar
   surplus.`
   The counts are the Main home's. While the device list, home membership or
   Respond to prices is not read yet, or under a meter area, nothing is
   counted and it reads `No limit to hold.` rather than claim no jobs.

Simulation mode wording must be hypothetical throughout. The subject is the
device count, not PELS:
- `2 devices would be limited right now.`
- Not: `Limiting 2 devices` (implies PELS acted when it did not).
- Not: `… if simulation mode were off.` — a third naming of simulation on a
  viewport that already carries the banner + status chip (signal-diet: state
  simulation at most twice).

---

## Smart-task row (between the hero and the device cards)

One slim tappable pointer row (tap → the Smart tasks tab via the shell's
`[data-settings-target]` delegate). The failing-recovering visitor lands on
Overview, so the persona P0 (failure renders differently, first sentence,
one-tap recourse) needs a smart-task signal here. Ladder + copy live in
`packages/settings-ui/src/ui/overviewSmartTaskRow.ts`; at most ONE row ever:

1. live `Cannot finish` (`{Device} — Cannot finish · Due HH:MM`, alert) — a
   failure the owner can still prevent outranks post-hoc diagnosis;
2. recent-miss rollup (`{Device} — 3 of last 4 runs missed`, alert — the
   Smart-tasks archive's `formatMissStreakAggregateLine` verbatim), over the
   runs that ended inside the `Last 7 days` strip's window only
   (`filterSevenDayWindowEntries`): a streak from weeks ago is history, not a
   live alert, and it used to outrank paused tasks the owner could act on;
3. live `At risk` (`{Device} — At risk · Ready by HH:MM`, warn);
4. paused (compressed widget words `Unplugged` / `Not managed` /
   `Temperature hold`, warn);
5. `{Device} — Device idle` (muted), a task whose device stopped short of
   its target on its own while PELS allowed it to run;
6. steady: `N smart tasks · on track` (muted), counting only genuinely
   on-track tasks (`on_track`/`queued`) — the row is a fixture, not an
   apparition: rendering only in crisis would make the owner meet an
   unfamiliar element for the first time under stress;
7. nothing at all when no on-track tasks and no recent misses (a set that is
   only building-plan or satisfied renders nothing — claiming "on track"
   there would overclaim).

The leading status dot reinforces the tone but never carries it alone; the
device name ellipsizes at 320 px, the status text never truncates. Statuses
derive from the SAME `resolveSmartTaskListStatus` the Smart-tasks list uses
(the Overview active-plans pick was widened to carry `pending`/
`pendingReason`), so the two surfaces can never disagree.

## Device cards (separate from hero)

Cooldown details and per-device status belong in the per-device cards below the hero, not in the hero itself. The hero only shows aggregate counts in the decision sentence.

### Device card grammar (2026-07 legibility pass)

One anatomy for all three card variants (`PlanTemperatureCard`, `PlanSteppedCard`, `PlanGenericCard`). The backend resolves `DeviceStatus` in `lib/plan/deviceStatusReadModel.ts`, using executor-owned execution facts and the shared card grammar. Cards, device detail, and activity logs consume that presentation:

1. **Title row + at most ONE status chip** (ladder: "Let it run now" rescue action → held-back badge `Held back` (warn), only while the card reads held → `Boost` → `Budget exempt`). The **Smart task** badge is an identity/route badge, not a status — it may coexist with the one status chip. The `Override` and `Last resort` mark chips also coexist with it. The generic card's cooldown countdown ring still anchors on a transient state chip while a countdown runs.
2. **State row**: the bold canonical state label (`Running` / `Idle` / `Off` / `Limited` / `Resuming` / `Manual` / `Unavailable` — the `notes/ui-terminology.md` device vocabulary) + the right-aligned power fact (`1.2 kW`, `≈ 1.0 kW when active`, `Reported 2.1 kW`). A limited device's label also names its observed physical fact when available: `Limited · Off` or `Limited · Low`; retained targets do not supply that fact. `Off` is shared across card types when the observer-resolved output state is off (binary off or a reported stepped-load off step). A running device without step feedback has no rail position; unavailable observation renders `Unavailable`, with no `Unknown` status variant.
   - A hold/wait reason **upgrades `idle` to `held` for display** — `Idle` beside a "waiting to resume" reason would contradict the canon (Idle = PELS is not holding it back).
   - **Simulation renders the factual device state**: `held`/`resuming` are PELS-acted claims, so under simulation the bold word shows what the device is actually doing and the hypothetical action lives only in the reason line ("Would be limited …"). The rescue action chip is suppressed under simulation (nothing to release).
3. **One modality fact line**: temperature `20.3 °C · target 22 °C` (arrow `→` reserved for a target *change*, e.g. a solar/boost lift); stepped `Charging · 64 % · level 6 A` when the EV battery reading is known, `Charging · level 6 A` otherwise, or `Level 6 A`, plus the observed step rail; generic none.
4. **At most ONE reason line**, exception-only: the backend selects one explanation from the decision, observed EV state, or idle classification. The UI renders `status.reason`; it does not reconstruct the reason from runtime inputs. Quiet states (Running normally, Idle) render no reason — the old "Maintaining level" filler and the duplicated unresponsive chip+line are gone.
   - **The line says what THIS device needs, never which ceiling limits the house** (2026-08-02). The binding ceiling is one house-level fact; the hero states it once on the Power-now subline, and repeating it per card printed the same sentence N times while answering nobody. Held-on-power cards read `Waiting to resume — 0.8 kW more needed` (the admission-accurate gap, reserves folded in); holds that power cannot lift — smart task, solar surplus, external off, stepped fairness, countdowns — keep their own cause. One resolver for all three variants: `resolveHeldCardReasonLine` in `planCardReasonLine.ts`. Retired-string list in `notes/ui-terminology.md`.
   - In simulation, a device with its output on, or controlled by target alone, names a decided power-limiting action first: `Would turn off (simulation)`, `Would set target to 15 °C (simulation)`, or `Would set level to 6 A (simulation)`. The backend takes this from the executor's resolved intent; it carries no resume shortfall or countdown. The power fact remains the real reading, without the `Reported` label used after a live limit. Smart-task, solar and fairness holds keep their own reason. For the remaining holds, the backend applies simulation mood via `toSimulationReasonLine`: `Waiting to resume — 0.8 kW more needed` reads `Would be waiting to resume — 0.8 kW more needed (simulation)`, and `Holding at 6 A — …` reads `Would be holding at 6 A — … (simulation)`. All three card variants render the resulting text without applying another mood transform.
   - A supplied countdown may decay in the browser to `0s`. Expiry hides its progress ring but leaves the authoritative state and reason in place until a new backend status arrives.

### Device card state styling (plain neutral surface)

Device cards are plain neutral surfaces — **no tonal-container background, no left state-rail, no per-state leading chip** (an earlier tonal-container model was tried and reverted; see the `.plan-card` comments in `packages/settings-ui/public/style.css`). State reads through:

- the bold state word (text carries the meaning),
- role-toned status text — the state word and the reason line take `--color-state-warning-text` (held) / `--color-state-positive-text` (resuming) / `--color-state-negative-text` (unavailable),
- opacity fades: `unavailable` 0.78; `idle`/`off`/`manual` `.plan-card--dim` 0.74.

Colour never carries meaning alone: the toned text IS the meaning-bearing word.

---

## Data requirements

All live state must come through API endpoints, not settings reads. Settings are only for persisting user configuration.

Values needed for the hero:

```
powerIsMeasured         meta.powerIsMeasured  (false ⇒ no hero is drawn; the rest below exist only when true)
currentPowerKw          meta.totalKw
managedPowerKw          meta.controlledKw
backgroundPowerKw       meta.uncontrolledKw
safePaceKw              meta.softLimitKw
softLimitSource         meta.softLimitSource  (capacity | daily | grid | null)
hardCapKw               meta.hardCapLimitKw
hourUsedKWh             meta.usedKWh
hourBudgetKWh           meta.hourBudgetKWh
projectedHourKWh        meta.capacityPeriodProjection.projectedKWh (planner-resolved)
dryRunEnabled           bootstrap setting `capacity_dry_run`; show as `Simulation mode` in UI copy
limitedDeviceCount      count devices where status.limited
resumingDeviceCount     count devices where status.kind=resuming
wouldLimitCount         count devices where status.wouldLimit (resolved by the backend for simulation)
canEaseOffCount         count devices where status.canEaseOff
controlOffDrawingCount  count devices where status.controlOffDrawing
smartTaskHoldCount      count limited devices where status.holdCause=smart_task
dailyBudgetHoldCount    count limited devices where status.holdCause=daily_budget
```

---

## Debug logging

The hero has no render logging. Per-device overview transitions log under the `overview` debug topic (`DEBUG_LOGGING_TOPICS` in `packages/shared-domain/src/utils/debugLogging.ts`).

---

## Design principles (apply to all overview work)

1. **API endpoints only** for frontend–backend communication. Never read a setting to display live state. Settings are for persisting user configuration; API responses carry live state.
2. **One card, one question.** Hero = are we on track? Summary card = what is each device doing?
3. **Simulation mode is hypothetical.** If PELS did not send a command, the UI must not imply it did.
4. **Colour never carries meaning alone.** Chip label and decision sentence must be readable without colour context.
5. **Safe pace is dynamic.** Never phrase it as a fixed allowance for the rest of the hour.
