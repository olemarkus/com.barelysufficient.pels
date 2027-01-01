# Overview Hero Spec

The sketches use the 60-minute capacity period; with 15 minutes the words say
`quarter` and the figures follow (`notes/capacity-periods.md`).

## Purpose

The hero answers one question: **is everything all right, or does PELS need
me?** It gives one answer for the whole home, whichever limits are on.

| Answer | Looks | Says |
|---|---|---|
| All is well | calm | `On track this hour`, `Within your main fuse` |
| PELS is handling it | calm | what PELS does, and for which limit |
| The owner is needed | alarming: red heading, rim and the part of the bar past the limit | what is wrong, and what the owner can do |

Only the last is alarming (owner ruling 2027-01-01). A limit being approached,
devices held back or a battery supplying is PELS doing its job. Simulation
alarms when the home is over a limit, because PELS then does nothing about it.

## Card structure

```
┌──────────────────────────────────────────────┐
│ Holding back 2 devices                    ⓘ  │  heading
│ To stay under your peak demand target        │  reason, or what to do
│                                              │
│ 8.9 kW now               Reduces near 7.4 kW │  one gauge
│ [===============================|====      ] │
│ This hour          Heading for 9.8 of 10 kWh │  the period, when it can be judged
│ [=================-------------------      ] │
│──────────────────────────────────────────────│
│ Details                                    ⌄ │
└──────────────────────────────────────────────┘
```

Where each kind of information goes (owner ruling 2027-01-01):

- **On the card:** the answer, its reason, and anything the owner can act on.
- **Details:** live values behind the answer.
- **ⓘ:** help text that is true on any day (`formatHeroHelp` in
  `packages/settings-ui/src/ui/overviewHeroHelp.ts`). Never live state.

The hero has no chips. The mode is page chrome, the price level belongs to
Budget, and missing readings are the banner's fact (`notes/ui-terminology.md`
§ "The no-readings banner").

**An unmeasured cycle draws no hero at all** (owner ruling 2026-09-02). The plan
meta is a union on `powerIsMeasured`; past the 12-minute shed timeout it carries
only the bare signal, and nothing derived from a reading the meter stopped
confirming is honest to draw. The banner above is the whole surface and the
device cards stay. Until that timeout the last reading carries forward as
measured. Price-only Main has no measured power either and renders
`PriceOnlyOverview` instead.

## The answer

`resolvePressingSituation`
(`packages/shared-domain/src/powerSituation/situation.ts`) asks one resolver per
situation, in this order. The first **alarm** leads; without one, the first
answer does. The **Available power** widget prints the same heading and gauge, so
the two cannot disagree. With nothing pressing, `resolveOverviewHero`
(`packages/settings-ui/src/ui/overviewHero.ts`) gives the page's quiet line and
the widget says how much power is available, against the reduction threshold that
figure runs to (`thresholdGauge`).

| Situation | Calm | The owner is needed |
|---|---|---|
| A phase nothing managed can relieve (`unrelievedPhase`) | `L1 is close to your main fuse` · `Turn off appliances on L1.` | `L1 is over your main fuse` · `Turn off appliances on L1.` |
| Import above the working target of the main fuse or grid import limit | `Holding back 2 devices` · `To stay under your main fuse` (`To get back under …` once over); with nothing left to turn down and still under the limit, `Close to your main fuse` · `Turn off other appliances.` | `Over your main fuse` · `Turn off other appliances.` |
| The period heads over the peak demand target (the planner's `overHardCap`) | `Holding back 2 devices` · `To stay under your peak demand target` | `Heading over your target` · `Turn off other appliances.` |
| The period has used more than the peak demand target | `Over your target this hour` · `Keeping the rest of the hour low` | `Over your target this hour` · `Turn off other appliances.` |
| A phase exporting past its share (`exportPhase`) | With a battery or inverter asked to ease it (`easingExport`), `Easing back export` · `To keep L2 under your main fuse` (`To get L2 back under …` once over); without one, `L2 is exporting close to your main fuse` · `Turn on appliances on L2.` | Without one: `L2 is exporting over your main fuse` · `Turn on appliances on L2.` |
| Devices held back | `Holding back 2 devices` · the limit, `To keep L1 under your main fuse`, or `To stay within today’s budget` when the budget holds every one | |
| A battery holding the limit | `Sessy battery is supplying 2.4 kW` / `2 batteries are supplying 4.2 kW` · the limit | |
| Devices coming back | `Bringing 2 devices back` · `One at a time` | |
| Nothing to do | see "Quiet" below | |

Rules behind the table:

- **The owner is needed only when PELS has nothing left, and the planner says
  when that is** (`meta.reliefExhausted`, from the candidates shedding chooses
  between: `lib/plan/shedding/shortfallVerdict.ts`). A device that is on proves
  nothing: it may draw no power, or already be at its limited temperature. An
  active hard-cap incident always counts, so the card is never calm while the
  alert is out.
- **"Over" is read from the printed figures**: tenths of a kW, whole amperes.
  The heading can never contradict the numbers beside it. A phase whose current
  is missing from the power payload is not called over.
- **The peak demand target is an average.** kW above it is no breach, so it is
  judged only by the planner's projection, and its gauge is the period's energy
  (`notes/ui-terminology.md` § "Peak demand target is a capacity-period ceiling").
- **Control-off devices are offered, not blamed.** With one still drawing, the
  action reads `Turn off other appliances, or turn Power-limit control back on
  for Boiler.` (`… for 2 devices.`). It is one source of the draw, not
  necessarily the cause. Left out for one phase, which the device may not be on,
  and for a last-resort device, whose card asks for its reading first. Raising a limit is never offered as a remedy.
- **Held back means held by a limit or today's budget.** A device that its own
  smart task, a finished smart task, solar surplus or the resume queue holds is
  not counted; Details names it.
- **Simulation is hypothetical**: `Would hold back 2 devices`, `Sessy battery
  would supply 2.4 kW`, `Would bring 1 device back`. The plan with control on
  (`withControlOn`) is what gets judged, until the home really is over. An alarm
  then says `Simulation is on, so PELS changes nothing.`, any phase over the fuse
  included, since nothing relieves it. `Would head over your target` is the
  exception: that holds with control on too, so it asks for the owner's action.
- The house and PELS are never first person, and no line has an exclamation
  mark or an em-dash.

### Quiet

- `On track this hour`, when the period's projection supports a verdict;
  otherwise `No limit is holding devices back` (`No limit would hold devices
  back`). `Within your main fuse` when the whole-home ceiling is the only limit.
- `Heading over this hour’s budget`, calm, when today's budget paces the hour
  and the printed projection passes it. PELS corrects it over the day. Never for
  a quarter, which has no share of the budget, or with a device allowed beyond
  the budget running, which the projection includes.
- `PELS is not managing any devices` with an empty plan.
- `No limit is on` with every limit off. The second line then says what PELS
  does for the home: the setup job, devices waiting for solar surplus, in a
  Dutch home a charging battery, `2 devices follow prices, and 1 device has a
  smart task.`, or a Dutch home's next setup step. Jobs that are not counted
  yet, or under a meter area, are left out rather than claimed to be none.

When nothing fills the second line, the cheapest hour ahead does:
`Cheapest ahead: 02:00, 0.18 kr/kWh` (`cheapestUpcomingHour.ts`; absent without
fresh prices). The hour running now may be cheaper still, hence "ahead".

## The gauge

One gauge, for the limit the answer is about (`packages/shared-domain/src/powerSituation/gauge.ts`):

| Gauge | Figure | Limit |
|---|---|---|
| Power against the whole-home ceiling | `16.2 kW now` | `Main fuse 17.3 kW` / `Grid import limit 11.0 kW` |
| Power against the reduction threshold | `8.9 kW now` | `Reduces near 7.4 kW` |
| One phase | `24 A on L1` / `24 A exported on L2` | `Main fuse 25 A` |
| The period, when it heads over the target | `12.0 kWh expected` | `Target 10.0 kWh` |
| The period, once it has passed the target | `10.4 kWh used` | `Target 10.0 kWh` |

- The bar is one colour. Only an alarm turns the part past the limit red.
- An exporting home reads `2.1 kW exported now`, with no limit and no bar.
- The reduction threshold moves as the hour goes. Never phrase it as an
  allowance for the rest of the hour. It can be zero, and the bar still draws.
- Per-phase current comes with the power payload, not the plan. Without it the
  power gauge stands in.

Under it, **This hour** shows where the period lands: `Heading for 4.7 of 10.0
kWh` (`Would head for` in Simulation), against the peak demand target, or
against the hour's share of today's budget while the budget is what paces and
judges it. A quarter's energy takes two decimals. It is not drawn without a
projection. The
projection is the planner's `meta.capacityPeriodProjection`; the UI never
computes one.

## Details

`overviewHeroDetails.ts` builds the rows, leaving out what the card already
shows: devices by what holds them, batteries, energy used and power now when the
gauge shows something else, every phase, managed and background power, solar now,
the threshold and ceiling the gauge is not drawn against, room allowed beyond
today's budget, this month's peak, a peak-hours tariff, and the cheapest hour.

- Managed and background add up to the printed total. A known zero is shown; a
  home with no controllable device, or one that exports, has no split.
- **Closed by default. It opens by itself only when the owner is needed**, and
  that is decided once, from the first plan after the Overview is opened. From
  then on only a tap changes it, because plans arrive every few seconds and the
  page must not move under the reader. A phase near its limit does not open it:
  there is nothing for the owner to do.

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

Cooldown details and per-device status belong in the per-device cards below the hero, not in the hero itself. The hero counts devices; its Details name them.

### Device card grammar (2026-07 legibility pass)

One anatomy for all three card variants (`PlanTemperatureCard`, `PlanSteppedCard`, `PlanGenericCard`). The backend resolves `DeviceStatus` in `lib/plan/deviceStatusReadModel.ts`, using executor-owned execution facts and the shared card grammar. Cards, device detail, and activity logs consume that presentation:

1. **Title row + at most ONE status chip** (ladder: "Let it run now" rescue action → held-back badge `Held back` (warn), only while the card reads held → `Boost` → `Budget exempt`). The **Smart task** badge is an identity/route badge, not a status — it may coexist with the one status chip. The `Override` and `Last resort` mark chips also coexist with it. The generic card's cooldown countdown ring still anchors on a transient state chip while a countdown runs.
2. **State row**: the bold canonical state label (`Running` / `Idle` / `Off` / `Limited` / `Resuming` / `Manual` / `Unavailable` — the `notes/ui-terminology.md` device vocabulary) + the right-aligned power fact (`1.2 kW`, `≈ 1.0 kW when active`, `Reported 2.1 kW`). A limited device's label also names its observed physical fact when available: `Limited · Off` or `Limited · Low`; retained targets do not supply that fact. `Off` is shared across card types when the observer-resolved output state is off (binary off or a reported stepped-load off step). A running device without step feedback has no rail position; unavailable observation renders `Unavailable`, with no `Unknown` status variant.
   - A hold/wait reason **upgrades `idle` to `held` for display** — `Idle` beside a "waiting to resume" reason would contradict the canon (Idle = PELS is not holding it back).
   - **Simulation renders the factual device state**: `held`/`resuming` are PELS-acted claims, so under simulation the bold word shows what the device is actually doing and the hypothetical action lives only in the reason line ("Would be limited …"). The rescue action chip is suppressed under simulation (nothing to release).
3. **One modality fact line**: temperature `20.3 °C · target 22 °C` (arrow `→` reserved for a target *change*, e.g. a solar/boost lift); stepped `Charging · 64 % · level 6 A` when the EV battery reading is known, `Charging · level 6 A` otherwise, or `Level 6 A`, plus the observed step rail; generic none.
4. **At most ONE reason line**, exception-only: the backend selects one explanation from the decision, observed EV state, or idle classification. The UI renders `status.reason`; it does not reconstruct the reason from runtime inputs. Quiet states (Running normally, Idle) render no reason — the old "Maintaining level" filler and the duplicated unresponsive chip+line are gone.
   - **The line says what THIS device needs, never which ceiling limits the house** (2026-08-02). The binding ceiling is one house-level fact; the hero states it once under its heading, and repeating it per card printed the same sentence N times while answering nobody. Held-on-power cards read `Waiting to resume — 0.8 kW more needed` (the admission-accurate gap, reserves folded in); holds that power cannot lift — smart task, solar surplus, external off, stepped fairness, countdowns — keep their own cause. One resolver for all three variants: `resolveHeldCardReasonLine` in `planCardReasonLine.ts`. Retired-string list in `notes/ui-terminology.md`.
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

All live state comes through API endpoints, never settings reads. The hero reads
`OverviewHeroInput` (`packages/settings-ui/src/ui/overviewHeroInput.ts`): the
measured plan meta, the plan's devices with their resolved `DeviceStatus`, the
power payload's per-phase load, and the home's jobs and setup step.

---

## Debug logging

The hero has no render logging. Per-device overview transitions log under the `overview` debug topic (`DEBUG_LOGGING_TOPICS` in `packages/shared-domain/src/utils/debugLogging.ts`).

---

## Design principles (apply to all overview work)

1. **API endpoints only** for frontend–backend communication. Never read a setting to display live state. Settings are for persisting user configuration; API responses carry live state.
2. **One card, one question.** Hero = is everything all right, or does PELS need me? Summary card = what is each device doing?
3. **Simulation mode is hypothetical.** If PELS did not send a command, the UI must not imply it did.
4. **Colour never carries meaning alone.** The heading must be readable without colour context.
5. **Safe pace is dynamic.** Never phrase it as a fixed allowance for the rest of the hour.
