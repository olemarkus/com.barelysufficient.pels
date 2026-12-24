# Safe pace is two constraints, not one

Contributor-facing note on the safe-pace model. The naming table and the
"what ships today" sections are design-of-record; the "proposed model" and
"Overview hero" sections are forward design with a revisit trigger at the end.

Code: `lib/plan/planBudget.ts`, `lib/plan/planBuilder.ts`, `lib/plan/planContext.ts`,
`lib/power/capacityModel.ts`, `lib/power/lastTotalPower.ts`.
Sibling note: `notes/end-of-hour-mode.md` (the capacity pace's drain ceiling).
User-facing description: `docs/technical.md` ("Dynamic Capacity Safe Pace").

## Independent grid import control

Grid import adds an observed-power constraint alongside the two pacing axes
described here. Its target is 95% of the whole-home ceiling (`GridImportCeiling`:
the lower of the Grid import limit and the main fuse total, see `notes/main-fuse.md`),
and `bindingPaceKw` is the minimum of the enabled capacity pace, daily pace and
grid target. Disabled axes contribute no ceiling. Budget exemptions
bypass only the daily axis; every admission still spends grid and capacity
room. Grid-only control does not create a period energy allowance or shortfall
incident. The Main home supports grid control in the MVP; meter areas retain
capacity control. See `docs/technical.md` for the shared telemetry, shedding,
and restoration policies.

Forward-looking plans use `planningCeiling` instead of `sustainableRateKw`: the
daily budget's hourly caps and allocation warning, smart-task reserved headroom,
budget-pressure eligibility and the weather budget suggestion. It is
`sustainableRateKw` while Capacity limit is on, the grid target while a whole-home
ceiling is set, and the lower of the two with both; with neither it is absent,
and those plans apply no power-limit cap; a fully reserved smart task then
commits its top rung, since nothing is left to verify. Because the grid limit is
instantaneous, a smart task in a home with no solar production never books a rung
above the grid import target while grid control is on (`DeferredObjectivePowerLimit`);
a home with solar production keeps the whole ladder, since export can let such a
rung run and live admission decides. A capacity-only home plans
exactly as before. The planning-price appetite reads the configured ceiling (hard
cap or grid import limit as configured) instead; with neither limit on it keeps
the saved hard cap value, because it only sizes the solar blend and limits
nothing (`lib/price/budgetPrice.ts`). The plan preview's at-limit note measures
draw against 98% of the hard cap and against the grid import target. The live
capacity pace is unchanged: it stays on `sustainableRateKw`.

## Canonical names

The governing rule for this area: **one concept, one canonical name throughout the
code, one owner of the data point.** Everything below is written in these terms.

| Concept | Canonical name | Axis | Owner | Scope |
|---|---|---|---|---|
| Configured grid-tariff ceiling | `hardCapKw` | fixed | capacity settings | per home |
| Buffer below the ceiling | `safetyMarginKw` | fixed | capacity settings | per home |
| `hardCapKw - safetyMarginKw`, scaled to the selected period's energy allowance | `capacityPeriodAllowanceKWh` | import | capacity settings | per home |
| The same value as the steady rate that spends it | `sustainableRateKw` | import | capacity settings | per home |
| Lower enabled working rate (`sustainableRateKw` with Capacity limit on, the grid target with a whole-home ceiling set); absent with neither | `planningCeiling` | import | `lib/power/capacityModel.ts` | per home |
| Dynamic selected-period threshold derived from the allowance and the time left | `capacityPaceKw` | import | `lib/plan/planBudget.ts` | per home |
| Exempt draw including projected power for observed-off devices | `projectedExemptKw` | import | `lib/plan/planUsage.ts` | per home |
| Exempt draw from measured readings only | `measuredExemptKw` | import | `lib/power/usageAttribution.ts` | per home |
| Daily-budget threshold on the load that counts toward the budget | `budgetPaceKw` | **non-exempt** | `lib/plan/planBudget.ts` | **main only** |
| `budgetPaceKw` re-expressed on the import axis by adding exempt draw | `budgetPaceImportKw` | import | `lib/plan/planBuilder.ts` | **main only** |
| Minimum enabled capacity pace, budget pace and grid import target: the threshold the planner acts on | `bindingPaceKw` | import | `lib/plan/planBuilder.ts` | per home |

### Arriving here from a code comment

This note is the definition of record for the names above, and the producers point
at it. Most of them still use a local name, so find your row here before reading
the table above — otherwise a reader landing from `allowedKw` has to guess which
quantity they are holding.

This table is **transitional and is the convergence checklist**. A row loses its
"name in code" entry when that rename lands; when the column is empty, the
canonical names are the names in the code and this subsection can be deleted. Do
not coin a new local name for a quantity that already has a canonical one — rename
toward the table instead, and where a rename is too large for the change in hand,
leave the local name and add the pointer.

Rows are anchored on **symbol names, not line numbers**, deliberately: this file's
line-number citations went stale twice in one week, so anything meant to stay
followable is keyed to something `grep` can still find after the next refactor.

| Canonical name | Name in code today | Producer |
|---|---|---|
| `hardCapKw` | `limitKw`, `capacitySettings.limitKw` | capacity settings |
| `safetyMarginKw` | `marginKw` | capacity settings |
| `capacityPeriodAllowanceKWh` | `netBudgetKWh`, `hourBudgetKWh`, `budgetKWh` | `resolveUsableCapacityKWh` |
| Capacity-period allowance exhausted | `hourlyBudgetExhausted` *(legacy local name)* | `computeDynamicSoftLimit` |
| Capacity-period allowance remaining | `hourlyRemainingKWh` *(legacy local name)* | `computeDynamicSoftLimit` |
| `sustainableRateKw` | *(a local inside `computeDynamicSoftLimit`; smart tasks plan against `planningCeiling` instead)* | `resolveUsableCapacityKw` |
| `planningCeiling` | *(landed; `planningCeilingKw` where only the rate is read, in `lib/objectives/deferredObjectives/**`)* | `resolvePlanningPowerCeiling` |
| `capacityPaceKw` | `allowedKw`, `capacitySoftLimit`; *(landed at the consumers and in every log field; the rebuild scheduler reads the physical limit instead, as `powerLimitKw`)* | `computeDynamicSoftLimit` |
| `projectedExemptKw` | *(landed)* | `sumBudgetExemptProjectedUsageKw` |
| `measuredExemptKw` | *(landed as a sum, not yet as a published scalar)* | `sumBudgetExemptMeasuredUsageKw` |
| `budgetPaceKw` | *(landed)* | `computeDailyUsageSoftLimit` |
| `budgetPaceImportKw` | `dailySoftLimitKw`, `dailySoftLimit` | `PlanBuilder.computeDailySoftLimit` |
| `bindingPaceKw` | `softLimit` (context), `softLimitKw` (meta/contract) | `PlanBuilder` |

**The overload is closed.** `softLimit` used to name two quantities at once:
`capacityPaceKw` wherever a consumer logged it as `softLimitKw`, and `bindingPaceKw` on
`PlanContext` and `plan.meta`. The first set is renamed — `periodicStatus` now logs
`capacityPaceKw`/`capacityHeadroomKw`, the rebuild scheduler threads `capacityPaceKw`
(the throttle's queued signal carries `capacityPaceKw`), and
`headroom_for_device_checked` names the field it always carried. What is left of
`softLimit` — `PlanContext.softLimit` and `plan.meta.softLimitKw` — means
`bindingPaceKw` and nothing else, so the name is now merely *unconverged*, not
ambiguous. Renaming it is a wire-and-fixture rename with no defect behind it; do it
when something else is already touching those fields, not on its own.

One qualification on the table above, since the admission-scoped slice of § "Proposed
model" has now shipped: `bindingPaceKw` is described there as "the threshold the
planner acts on", which is no longer the whole story. It still drives shedding and the
display tick, but **restore admission is per-axis**: an exempt candidate spends
`capacityHeadroom` and `gridHeadroom`, a non-exempt one spends those and `budgetHeadroom`,
where the budget axis is built from the measured exempt sum so an off exempt device
reserves nothing on it. The
should-plan-restores gate is per-axis-aware too: `bindingPaceKw` still gates the full
restore pass (via the shedding latch), but a budget-driven latch no longer blocks
exempt candidates — `shouldPlanBudgetExemptRestores` opens a restricted lane
(`applyBudgetExemptRestorePass`, capacity-axis only, no swap, no batching) so a
boosted exempt charger is not pinned at its lowest step by background draw exceeding
an exhausted daily pace (prod 2026-08-03). Deliberate tradeoff: an admitted exempt
device's draw can make capacity the binding axis and keep the latch — and the
non-exempt holds — alive longer; that is the boost/exemption priority working as
intended, not a spiral (the lane closes as soon as the source flips to `capacity`).
Inside the hourly end-of-hour drain the capacity axis an admission spends is cut to
the room under the lower of the pace and `sustainableRateKw`
(`resolveCapacityAdmissionHeadroom`): a device turned on then runs into the next
hour, while shedding keeps reading the falling pace.

`hardCapKw` is a partial exception: the name is already in wide use across the
settings UI, so adopting it in the capacity and plan paths is a rename onto a
name the codebase already carries rather than a new coinage. It used to be in
equally wide use across `lib/objectives/deferredObjectives/**`, where it named the
ceiling the feasibility probes
paced against — but that ceiling was the raw `limitKw` while the guard sheds
against `limitKw - marginKw`, so the probes ran one safety margin optimistic.
Both the value and the name were corrected to `sustainableRateKw`.
`safetyMarginKw` is **not** in the same position — it appears only in the settings
UI, so that half is a genuinely new name everywhere else.

### The rest of the model

`hourlyAllowanceKWh` and `sustainableRateKw` are the same number with different
dimensions: kWh over the hour, and the kW that spends it evenly. One owner, two
named readings, because `computeDynamicSoftLimit` subtracts it as energy
(`remainingKWh = allowance - usedKWh`) while it multiplies the same value as a rate
(`drainCeilingKw = sustainableRateKw + excess * share`, falling to `sustainableRateKw` at :00). A single `...KWh` name that gets
multiplied as kW is exactly the ambiguity this table exists to remove. Note that
`notes/units.md` prefers integer watts internally with kW only at the UI boundary;
this family is float kW today, and moving it is a wider change than this note
scopes, so the names above describe the current dimension honestly rather than
pre-empting that migration.

`hourlyAllowanceKWh` is settings all the way down: a pure function of two settings
values with no runtime state. It belongs to whoever owns `capacitySettings` and
should be handed out as a resolved value, exactly like `resolveUsableCapacityKw`
(`lib/power/capacityModel.ts`) already does for `sustainableRateKw`. No consumer should ever perform the subtraction, including
the settings UI, which should receive it through the contract rather than
recomputing it in the browser.

**"One owner" means one per scope, not one process-wide.** Every home bundle
constructs its own `planEngine`, and that engine's `PlanBuilder` (`stampCapacityPace`
for the build, `computeCapacityPace` for every other reader) is the home's only
`capacityPaceKw` producer
(`setup/homeRuntime/createHomeCapacityBundle.ts`), so the per-home rows above
have one owner *within a home scope* and N instances across a multi-home install.
The budget rows are different: sub-home bundles are constructed with
`getDailyBudgetSnapshot: () => null` (`createHomeCapacityBundle.ts`), matching
`notes/multi-home-model.md` § "Per-home runtime bundles (R7b)", which makes the daily budget deliberately
main-only. So a sub-home has no `budgetPaceKw` at all.

Two consequences worth stating, because they are invisible from the table alone:

- On a sub-home, `computeDailySoftLimit` returns null, so
  `bindingPaceKw == capacityPaceKw` always and `softLimitSource` can never be
  `'daily'`. Everything below about the argmin, the `'both'` value, and the
  budget-vs-capacity tension is **main-only**.
- Nothing mixes a per-home quantity with a global one. `min(capacityPaceKw,
  budgetPaceImportKw)` is only ever evaluated on main, where both operands are
  main's. That is worth preserving explicitly if the budget ever becomes
  per-meter.

Two axes, named so no expression silently mixes them:

- **`P_import`** is net grid import. It is what the meter reads, what the tariff
  bills, and what every import-axis threshold above is compared against.
- **`P_nonExemptControl = P_import - projectedExemptKw`** is what control compares
  against `budgetPaceKw`.
- **`P_nonExemptMeasured = P_import - measuredExemptKw`** is what the Overview
  renders.

There are two exempt sums and therefore two non-exempt quantities, and they must
carry distinct names down to the contract field. `sumBudgetExemptProjectedUsageKw`
returns the **projected** value: an observed-off device that PELS is not holding
off contributes the step it restarts at (its lowest active step) when it has
power steps, and `getHighestKnownPowerKw` otherwise
(`resolveBudgetExemptProjectedKw`, `lib/plan/planUsage.ts`). A device the previous
plan shed (`ShedDecisions.lastPlannedShedIds`) contributes only its draw. That projection is correct for the
control threshold and wrong for anything rendering current load, and the two can
differ by several kW. A single `exemptKw` or a single `P_nonExempt` that "lands
twice with different inputs" would rebuild exactly the ambiguity this table
exists to remove: a `plan.meta` consumer could not tell whether the field includes
hypothetical off-device load. Where this note says `P_nonExempt` without a suffix,
the statement holds for both.

**`P_nonExempt` is signed, for the same reason `P_import` is.** `P_import` is not
floored anywhere on the power path (`recordPowerSample` latches whatever finite value
arrives on `PowerTrackerState.lastPowerW`, and `resolveLastTotalPowerKw` hands it out
signed and unfloored), so it
goes negative while exporting and `headroom = bindingPaceKw - P_import` correctly
grows. `P_nonExempt` is the exact analogue on the budget axis and gets the same
treatment. Substituting `P_import = grossConsumption - solar` and
`grossConsumption = measuredExemptKw + nonExemptGross`:

```text
P_nonExempt = P_import - <exempt sum> = nonExemptGross - solar
```

Negative means solar more than covers the non-exempt load, which is real
information, not an error state. Whatever the surfaces do with a negative
`P_import` they should do with a negative `P_nonExempt`.

Do **not** clamp it at zero. A floor here would be locally plausible and would
break the deficit identity in § "Proposed model": with `capacityPaceKw = 20`,
`budgetPaceKw = 5`, exempt draw 7 kW, `P_import = 2`, today's `bindingPaceKw` is 12
and headroom is 10 kW, but a clamped `P_nonExempt` yields a deficit of `-5` and so
only 5 kW of headroom, delaying restores that need 6 to 10 kW. Unclamped, the two
agree at 10 kW.

The subtraction encodes that **solar is allocated to non-exempt load first**. That
is a choice (pro-rata is the alternative) and it is the one generous to the budget,
consistent with what an exemption is for: an exempt device must not cause the
budget to shed other things.

The *energy* axis performs the same subtraction but does floor it.
`resolveDailySoftLimitBucket` (`lib/plan/planDailyBudgetWindow.ts`) reduces
to `max(0, meteredUsedKWh - exemptUsedKWh)`. That asymmetry is deliberate rather
than drift: instantaneous power is a signed rate and can legitimately point
backwards, while cumulative billed usage cannot, which is the same reason
`getCurrentHourContext` (`lib/plan/planHourContext.ts`) floors the hourly bucket ("Billed usage can't be
negative"). Keep the floor on the kWh axis and off the kW axis.

The user-facing labels are governed by `notes/ui-terminology.md`: **Safe pace
now** marks `bindingPaceKw` on the Power-now gauge, and the Overview **Hard cap**
is rendered as the selected period's kWh ceiling on the energy bar. The Limits
page's "safe pace starts each period at" renders the capacity allowance read
as a rate. Those labels map to different quantities, which is why the internal
names have to be unambiguous.

### Why the table is a change, not a description

The names above are the target. Today the code still violates two legs of the rule, and one of those only in part.

**One name, four concepts — resolved.** `softLimit` used to mean `bindingPaceKw` in
`planContext` and `capacityPaceKw` almost everywhere else. Both halves are now closed:
the silent substitution first (no site can return a *different quantity* because
something was unwired), and then the overload (every site that carried
`capacityPaceKw` now says so).

`capacityGuard.getSoftLimit()` used to return `capacityPaceKw` with a provider wired
and `hourlyAllowanceKWh` without one, and `lib/executor/shortfallExecutor.ts` fell back
to `hardCapKw` when it could not obtain a guard at all. Both conditions are now
unreachable: the guard holds no limits and no providers, `AppContext.capacityGuard` is
non-optional, and each site below is handed a producer-resolved `capacityPaceKw` from
`computeDynamicSoftLimit`.

| Site | What it receives today |
|---|---|
| `lib/executor/shortfallExecutor.ts` | `capacityPaceKw` (`getCapacityPaceKw`) |
| `lib/diagnostics/periodicStatus.ts` | `capacityPaceKw` (`capacityPaceKw` param) |
| `lib/plan/rebuildScheduler/throttle.ts` | `capacityPaceKw` (`AdmittedPowerReading.capacityPaceKw`) |
| `flowCards/headroomAndEvSocCards.ts` | `capacityPaceKw` (`deps.getCapacityPaceKw`) |

This satisfies the root `AGENTS.md` rule — unavailability must surface as an explicit
state, not as a plausible default — by removing the unavailability rather than
modelling it, so the fail-closed caller contract this section used to specify was never
needed. Keep it that way: do not reintroduce a pace accessor that can answer with a
substitute.

The consumers take the parameter as `capacityPaceKw` and now log it under that name
too. `PlanContext.softLimit` and `plan.meta.softLimitKw` still spell `bindingPaceKw`
the old way, but they are the only survivors and they agree with each other, so no
reader can be handed the wrong quantity by trusting the name.

**One concept, one implementation — resolved.** `hardCapKw - safetyMarginKw` was
recomputed inline at up to six sites besides the nominal owner. The subtraction now
exists exactly once, in `packages/shared-domain/src/capacityAllowance.ts`
(`usableCapacityKw`); `resolveUsableCapacityKw` (`lib/power/capacityModel.ts`) is still
the runtime owner and delegates to it, and `lib/power/sampleIngest.ts` asks the owner
instead of recomputing `hourBudgetKWh`.

An earlier draft of this section said the settings UI should simply receive the
resolved value through the contract, "because only one side computes". That is wrong for
**two of the three** settings-UI sites, and it is the reason the arithmetic sits in
shared-domain rather than in `lib/power`. Those two render the pace from values the
runtime owner has never seen; the third reads saved settings:

| Site | Reads |
|---|---|
| `reactionKwLabel` (`homeLimits.ts`) | `editor.hardCapValue` — unsaved meter-area form text, parsed mid-keystroke |
| `BudgetAdjustView` (`views/BudgetOverview.tsx`) | `adjust.powerLimitForm.limitKw`/`marginKw`, built by `readPowerLimitFormView()` (`powerLimitControls.ts`) from the live DOM inputs, `null` when an input is not a finite number |
| `renderSafePaceSummary` (`powerLimitControls.ts`) | the saved Main capacity scalars, the current tariff target or the held month peak |

No contract scalar can answer the first two, because the number exists nowhere but in the
input box. Everything derived from *persisted* settings still goes through the runtime
owner — that half of the rule stands — but "the UI never computes" was too strong, and a
rule stated too strongly is how a duplicate gets re-added later with a good excuse.

That is not hypothetical: the first pass at this converted `homeLimits.ts` and
`BudgetOverview.tsx`, declared the subtraction to exist "exactly once", and left
the capacity form's reaction hint inline (then in `capacity.ts`, now
`renderSafePaceSummary` in `powerLimitControls.ts`) — a site whose sweep the grep missed because it spells its operands
`limit`/`margin`. Three surfaces render one sentence; all three now go through the
helper.

`BudgetOverview.tsx`'s local was renamed `hourStartPaceKw` to match the sentence it
renders ("safe pace starts each period at") rather than restating the helper's name.

**One concept, two names — resolved.** `resolveCapacitySoftLimitKw` was an alias of
`resolveUsableCapacityKw` that returned `hourlyAllowanceKWh` while its name promised
`capacityPaceKw`. It is deleted; `resolveUsableCapacityKw` is the only name for the
quantity, and the mismatch it enabled — `lib/diagnostics/periodicStatus.ts` filing
`capacityPaceKw` under `softLimitKw` — is renamed away with the overload leg above.

**No name at all — resolved.** `budgetPaceKw` used to be an unnamed intermediate
inside `computeDailySoftLimit`, with only the rebased `budgetPaceImportKw` reaching
`PlanContext` and `plan.meta` as `dailySoftLimitKw`, so nothing downstream could
obtain the pace that applies to the non-exempt house. It is now returned by name
alongside `projectedExemptKw` and published on both `PlanContext` and `plan.meta`.

All four legs of the naming rule are now closed. What the sections below still describe
as open is a different thing: the *model* — one rebased `min()` where two predicates
belong — not the names it is written in.

## Two constraints with different subjects

PELS paces against two independent things, and they do not measure the same load:

| Constraint | Subject (what counts) | Window | End-of-period drain | Computed by |
|---|---|---|---|---|
| `capacityPaceKw` | All of `P_import`, with no per-device carve-out: managed devices, budget-exempt devices, and background usage all count, but only to the extent they are drawn from the grid | the selected capacity period (clock hour or quarter-hour) | **yes** for an hour; a quarter is capped at the sustainable rate instead | `computeDynamicSoftLimit` (`lib/plan/planBudget.ts`), off the period energy resolved by `planHourContext.ts` |
| `budgetPaceKw` | `P_nonExempt`: everything *except* budget-exempt devices | the current bucket of the daily plan, not the whole day | **no**, deliberately | `computeDailyUsageSoftLimit` (`lib/plan/planBudget.ts`), off `resolveDailySoftLimitBucket` (`resolveDailySoftLimitBucket`) |

### Only one of the two paces drains at the selected-period boundary

For an hour, `capacityPaceKw` is `burstRate` until ten minutes remain, then
`min(burstRate, ceiling)` where the ceiling falls from the house's draw at `:50`
to `sustainableRateKw` at `:00` (`computeDynamicSoftLimit`,
`notes/end-of-hour-mode.md`). For a quarter it is
`min(burstRate, sustainableRateKw)` from the first minute, so it never decays at
the boundary and the hand-over below applies to hourly control only
(`notes/capacity-periods.md` § "Control rule"). `budgetPaceKw` applies no
such ceiling, on purpose: "Daily budget is a soft constraint, never apply
end-of-period capping. Only the capacity hard cap needs boundary protection"
(`computeDailyUsageSoftLimit`). See `notes/end-of-hour-mode.md` for why the drain exists.

**"Safe pace now" does account for the drain**, because `bindingPaceKw` is a
`min()` and the drained `capacityPaceKw` is one of its operands. The budget side
lacking a drain can only ever make the binding pace *lower*, never bypass the
ceiling. That is the reassuring half of the answer. Three consequences are less
obvious:

- **The source can hand over to `'capacity'` near `:00`, but only sometimes.**
  `capacityPaceKw` decays toward `sustainableRateKw` while `budgetPaceImportKw`
  holds its level, so a hand-over happens exactly when `budgetPaceImportKw` sits
  *above* the decaying capacity pace near the boundary. It does not happen when the
  daily pace is well below the sustainable rate: a 2 kW daily pace against an 8 kW
  sustainable rate stays daily-bound straight through `:00`. So this is a
  conditional transition on tight-capacity hours, not a guaranteed hourly one. It
  is still worth designing for, because when it does fire it moves everything
  downstream of `softLimitSource` at once (the reason copy, `resolveLimitReason`,
  the starvation cause attribution, and the startup stabilization gate in
  `resolveEffectiveTiming`, `lib/plan/restore/index.ts`), and unlike the open hysteresis item it is a real
  transition rather than epsilon jitter.
- **The drain is why the fallbacks had to go rather than be tidied.** `capacityGuard.ts`,
  the power-sample rebuild seam (now `throttle.ts`) and `periodicStatus.ts` used to fall back to `sustainableRateKw` and
  `shortfallExecutor.ts` to `hardCapKw`; neither decays, so an unwired provider did not
  merely substitute a different quantity, it substituted one that could never wind down
  at the boundary — defeating exactly what the drain is for. All four sites now receive a
  producer-resolved `capacityPaceKw`, which carries the drain by construction. Any future
  accessor that can answer with a non-decaying substitute reintroduces this.
- **The drain is only applied when a plan is rebuilt, and a reading is what rebuilds.**
  There is no hour-boundary tick in `lib/plan/rebuildScheduler/**`. Under
  `power_source = homey_energy` the 10 s poll (`HOMEY_ENERGY_POLL_INTERVAL_MS`, `lib/power/sources/homeyEnergyPoll.ts`)
  drives rebuilds, so the wind-down is recomputed every poll. Under
  `power_source = flow` it is recomputed when the owner's Flow reports power, and
  not between reports: a home whose Flow falls silent near the boundary holds the
  last decision until the next report or the 10-minute silence escalation. A 10 s
  Flow-source heartbeat was meant to cover that window, but its rebuild request
  never came due in production and it was removed. Covering it again is a new
  rebuild source, and it has to go through the throttle's gates.

**`capacityPaceKw` is not `hardCapKw`.** It budgets `hourlyAllowanceKWh` over the
time left in the hour, so its instantaneous value legitimately exceeds the
configured ceiling in an under-used hour (`notes/ui-terminology.md` § "Safe pace,
hard cap, and safety margin"). Crossing it is not crossing the tariff ceiling.
Keep the two apart in any control or UI work that follows this note; the predicate
below is named `overCapacityPace` for the same reason.

The capacity constraint is physical in origin: it protects the grid tariff step,
so a device exempted from the daily budget is still subject to it. That asymmetry
is deliberate and correct. "Get power now" buys a device relief from *today's
budget*, never from the capacity side.

**`P_import` is net grid import, not appliance draw.** This matters on solar homes
and is easy to get wrong. `recordPowerSampleForApp` derives `grossConsumptionW =
net + generation`, but that gross value "feeds ONLY the managed/unmanaged split
attribution, never the hard-cap import path or the billed-kWh total bucket, which
both stay on the net `currentPowerW`" (`recordPowerSampleForApp`, `lib/power/sampleIngest.ts`,
restated in `recordPowerSample`, `lib/power/tracker.ts`). So the hourly bucket and the capacity
guard are net import, which is right: the tariff meters the grid, and self-consumed
PV is not billed.

Per-device power (`controlledKw`, and both exempt sums) is gross draw at the appliance,
bounded by `grossConsumptionW`. Under solar self-consumption the device sums can
exceed `P_import`, which is exactly when `P_nonExempt` goes negative. That is the
axis behaving correctly, not mixing.

Note the window on the second row. `resolveDailySoftLimitWindow`
(`lib/plan/planDailyBudgetWindow.ts`) spans `bucketStartIso` to
`nextBucketStartIso` (defaulting to one hour), so `remainingKWh / remainingHours`
in `computeDailyUsageSoftLimit` paces the *current bucket's* share of the daily
plan. It is not a whole-day burst rate. Both paces run on roughly hourly windows;
the difference that matters is which load each one counts, not the horizon.

A bucket that has ended paces nothing. A rebuild no reading drove, such as a
settings change, runs against the snapshot the last reading computed, which in
the first moments of a new bucket still names the one just ended. Until the
first reading in the new bucket recomputes it, capacity alone binds.

Exempt netting happens in `resolveDailySoftLimitBucket` (`lib/plan/planDailyBudgetWindow.ts`): the bucket's
`usedKWh` is the budget-counted energy from `EnergyAccounting` (`lib/power/energyAccounting.ts`, metered
less exempt), the same accounting the daily budget reads.

The two axes read different sums over different device sets. The power term at
`lib/plan/planBuilder.ts` reads the PROJECTED sum
(`sumBudgetExemptProjectedUsageKw`, `lib/plan/planUsage.ts`) over plan devices,
which include a smart task's `exemptFromBudget` grant. The energy accrual at
`lib/power/sampleIngest.ts` reads the MEASURED sum
(`sumBudgetExemptMeasuredUsageKw`, `lib/power/usageAttribution.ts`) over the raw
snapshot plus the smart-task exemption windows the decoration controller serves
(`readBudgetExemptions`), so a task's exempt draw accrues as exempt energy only
inside its accepted interval. The accrual must never read the projection: it would book an off exempt device's configured
power into a persisted kWh bucket, and because each sample's exempt power is only
bounded by the whole home's draw, a large parked charger would book the entire
house as exempt and the budget would count almost nothing as used.

The gap is that the energy side materialises `P_nonExempt`'s kWh equivalent as the
bucket's `usedKWh`, while the power side never materialises `P_nonExempt` at all.
It computes only the rebased *threshold* `budgetPaceKw + exemptKw`, and
`P_import > budgetPaceKw + exemptKw` is exactly `P_nonExempt > budgetPaceKw`, so
the control comparison is correct today. What is missing is the quantity itself,
which is why nothing downstream, including the hero, can show the user what is
actually being measured against their budget.

This is where `projectedExemptKw` and `measuredExemptKw` diverge (see § "Canonical
names"). The threshold must use the projected sum; anything rendering current load
must use the measured one. Materialising a single `P_nonExempt` for both would
reintroduce the ambiguity.

## What ships today: one scalar via a rebase

`PlanBuilder.computeDailySoftLimit` (`lib/plan/planBuilder.ts`) rebases the
budget pace onto `P_import`, and `buildPlanLimits` (`lib/plan/planContext.ts`)
collapses the two constraints into a single threshold:

```text
budgetPaceImportKw = budgetPaceKw + exemptKw          // dailySoftLimitKw, computeDailySoftLimit
bindingPaceKw      = min(capacityPaceKw, budgetPaceImportKw)  // buildPlanLimits
```

The `+ exemptKw` term moves the budget pace from the `P_nonExempt` axis to the
`P_import` axis, so `min()` compares like with like and
`headroom = bindingPaceKw - P_import` is a valid shedding deficit. The arithmetic
is sound. What it costs is that `bindingPaceKw` is the number every display
surface shows, and it now moves with exempt draw.

`capacityPaceKw` is genuinely un-rebased, so `capacityBreached` (evaluated against
it) is an honest capacity-pace predicate, and `physicalLimitBreached` (it, or the
grid import target) an honest physical-limit one. Only the budget side goes
through the rebase.

## Where the rebase costs us

**1. The displayed number moves for a non-budget reason.** `plan.meta.softLimitKw`
carries `bindingPaceKw` and is what every display surface reads (settings UI hero
via `softLimitKw`, widget and insights device via the status's `powerLimitKw`). When a 7 kW
exempt load starts, "Safe pace now" jumps by 7 kW while the budget did not
get looser. The tooltip now acknowledges that this marker may include power
allowed beyond today's budget (`packages/settings-ui/src/ui/planHeroTooltips.ts`),
but the changing number still needs that explanation to avoid looking like a
looser budget.

**2. Exempt draw is coupled to every other device's shed threshold.**
`projectedExemptKw` tracks the live reading while the device is on, so as an exempt
EV tapers from 7 kW to 2 kW the
effective pace for the rest of the house tightens by 5 kW over a few minutes with
no budget change behind it. Against the 60 s shed cooldown that is a control
question, not only a display one.

**3. Unresolved exempt draw silently became zero exempt draw (resolved).**
`sumBudgetExemptProjectedUsageKw` used to return `null` when exempt devices existed
but none reported power, and the planner coerced that with `?? 0`, shedding
non-exempt devices for a missing reading. Every metered plan device now carries a
resolved draw and a device without a reading has no power axis to sum, so the sum
is a plain number and the coercion is gone (`lib/plan/planBuilder.ts`).

**4. The rebase steers `softLimitSource`, which is load-bearing elsewhere.**
`resolveLimitBinding` (`lib/plan/planContext.ts`) compares
`capacityPaceKw` against `budgetPaceImportKw`, so a large exempt load pushes the
budget number up and biases the source toward `'capacity'`.

It is tempting to conclude that this strips the exemption's shedding protection,
since `'capacity'` satisfies the `limitSource !== 'daily'` clause at
`allowedByLimitPolicy` (`lib/plan/shedding/candidates.ts`) and `lib/plan/planRemainingSheddableLoad.ts`.
In the ordinary case it does not, and the reasoning is worth recording so nobody
"fixes" it twice: whenever the source is `'capacity'`, `bindingPaceKw ==
capacityPaceKw`, so `headroom < 0` implies `P_import > capacityPaceKw`, which makes
`physicalLimitBreached` true and admits the exempt device by that clause anyway (a
grid breach makes it true the same way, and sheds under the `'grid'` source).

**But the two clauses are not equivalent in general.** The exhausted hour sheds
while `P_import > capacityPaceKw` is false, so shedding runs with
`overCapacityPace` false and the predicate has to carry it explicitly:

- **Exhausted hour.** `resolveCycleLimitSource` (`lib/plan/shedding/candidates.ts`)
  deliberately overrides the source to `'daily'` when the hour is exhausted
  (`shed_everything` or `import_target`) precisely so exempt devices stay
  protected, and `test/integration/planShedding.test.ts` ("sheds all eligible
  non-exempt devices through the shedding planner when hourly budget is
  exhausted") pins that only
  non-exempt devices are selected even when the context source is capacity. Adding
  this branch to a forced-breach term would let `shedAllCandidates` shed "Get power
  now" devices, which is a behaviour change, not a preservation.

So the rule is: carry the exhausted-hour term into the predicate, and leave the
override in `resolveCycleLimitSource` exactly where it is. Note what the rule may NOT
be written as any more — "carry `stale_fail_closed` into the predicate", its
original wording. That name does not exist inside `lib/plan`, by design: a
planner branch on a freshness label is the provenance branch the root
`AGENTS.md` forbids, and it was how four control paths came to re-derive
"is power observable" for themselves, each slightly differently.

What the rebase does steer is everything else `softLimitSource` feeds: the reason
copy (`lib/plan/planReasons.ts`), the hero tick's source label and tooltip,
`resolveLimitReason`, and the starvation cause attribution. Those read a source
string whose value depends on an exempt device's instantaneous draw. That is a
legibility and stability problem, not a shedding-safety one.

## Proposed model: separate the control predicates from the display threshold

Evaluate each constraint on its own axis:

```text
overCapacityPace = P_import     > capacityPaceKw
overBudgetPace   = P_nonExempt  > budgetPaceKw
deficitKw        = max(P_import - capacityPaceKw, P_nonExempt - budgetPaceKw)
```

**`deficitKw` is not an available name.** It already means the shortfall deficit
across `lib/executor` and `lib/plan/rebuildScheduler` (`handleShortfall(deficitKw)`,
`LimitBreach.deficitKw`), so introducing a second meaning in the same layer would
recreate the exact `softLimit` failure this note exists to remove. Pick a distinct
name for the two-predicate quantity — or rename the shortfall one first — before
writing the identifier anywhere. The admission-scoped slice that shipped avoided
this by naming its axes `capacityHeadroom` and `budgetHeadroom`.

`deficitKw` is algebraically identical to today's `P_import - bindingPaceKw`: the
subtraction distributes over `min`, and neither form clamps. It is a re-expression,
not a behaviour change.

**Be precise about what it buys, because it is less than it looks.** It does not
make control exempt-independent. `P_nonExemptControl` contains `projectedExemptKw`, the two forms
are identical, and when an exempt EV tapers, `P_import` falls by the same amount
and the subtraction cancels in both. What the re-expression buys is **provenance**:
the planner can say which constraint bound and by how much, instead of deriving
that from a source string that was itself computed from a collapsed scalar. That
is worth having, for the reason copy and the starvation attribution in particular,
but it is a legibility win, not a decoupling one.

The identity covers the deficit only. One forcing sits on top of the collapsed
scalar and a re-expression has to carry it: an exhausted hour still sheds when the
meter reads ~0. It is MEASURED — it used to test the raw cached total, which
survives a dropout. (The unmeasured cycle is not a second one: since 2026-09-02
that pass never enters this pipeline at all.)

### The display threshold stays rebased, and that is not fixable by renaming

This is the sharpest limit on what the re-expression buys, so state it plainly.
`bindingPaceKw` is a single tick on a `P_import` axis, and any such tick is
`min(capacityPaceKw, budgetPaceKw + exemptKw)` **by construction**. Its value and
its source label therefore move with exempt draw no matter how they are computed.

A raw `argmin` over the two paces is not an alternative, because they are on
different axes: with `capacityPaceKw = 8`, `budgetPaceKw = 5`, `exemptKw = 7`, the
raw argmin says `daily`, but `budgetPaceImportKw` is 12, so the 8 kW tick actually
drawn is capacity-derived. The only correct comparison is the common-axis one,
which is what `resolveLimitBinding` already does.

So the split is:

- **Control** (shed sizing, exempt candidacy) reads `overCapacityPace` /
  `overBudgetPace`. This is *not* exempt-independent: `P_nonExemptControl` contains
  `projectedExemptKw`, so a resolved exempt draw stays a required control input. What
  changes is that each constraint is evaluated on its own axis and reports its own
  deficit, so the planner knows which one bound.
- **Display source** (`softLimitSource`) stays the common-axis argmin over
  `capacityPaceKw` and `budgetPaceImportKw`, and stays exempt-coupled. It answers
  "which pace is setting the tick", which is always defined, including when
  neither predicate has fired. The safe-pace tick must not grow a `'none'` variant:
  below both paces the hero still draws a tick and still owes the user a source for
  it. (`null` on the wire means no limit is on at all, and then no tick is drawn.)
- **Consumers that want "is the non-exempt house over budget"** must read
  `overBudgetPace` rather than infer it from the source string. A restore blocked
  on headroom no longer does: whether the budget alone holds it is judged per
  device on its own admission axes (`resolveBudgetHeldDeviceIds`,
  `lib/plan/planReasonShortfall.ts`), for the reason fold and the starvation cause
  alike. The fold of a carried `capacity` reason and the starvation attribution of
  other budget-family holds still infer it from the source string.
- **The hero** is where the coupling gets *shown* rather than removed. That is the
  carve-out geometry below, and it is the real fix for symptom 1.

Given the argmin stays common-axis, let `'both'` mean the two common-axis
thresholds agree within `SOFT_LIMIT_EPSILON`.

**Introducing `'both'` is not a display-only change.** `softLimitSource` is read as
a control input in at least one place: `resolveEffectiveTiming`
(`lib/plan/restore/index.ts`) gates startup stabilization on
`context.softLimitSource === 'capacity'` (or a grid import limit), so a `'both'` value in
the epsilon band would disable that gate and permit restores during the startup
window. Either update every source consumer, or keep a `capacityActive` predicate
separate from the display source and let the runtime gates read that. Audit the
consumers before adding the third value; the reason copy, `resolveLimitReason`, and
the starvation attribution are the others.

`'both'` also does **not** dissolve the open hysteresis item on
`resolveLimitBinding`: the resolver is still stateless, so a difference
oscillating across the epsilon boundary still alternates `capacity` / `both` /
`daily` between rebuilds, and every source-dependent surface (tooltip, reason line,
the "Let it run now" rescue affordance) still flickers. Real hysteresis needs
retained state or separate enter/exit thresholds. That item stays open and
orthogonal.

The existing `'both'` tooltip copy ("both capacity and daily pacing are
constraining PELS right now", `SAFE_PACE_TOOLTIP_BY_SOURCE`) reads in the *breach*
sense, so adopting the argmin reading means rewording it. Take that through
`notes/ui-terminology.md`.

Two further consequences:

- `softLimitSource` could emit `'both'`. It cannot today, and reviving it is a
  separate decision: the member was deleted on 2026-08-15 for having no producer at
  any layer. The contract (`SoftLimitSource`, `packages/contracts/src/settingsUi/plan.ts`)
  carries `'capacity' | 'daily' | 'grid' | null` (`null` when no limit is on); the
  safe-pace tooltip map (`SAFE_PACE_TOOLTIP_BY_SOURCE`,
  `packages/settings-ui/src/ui/planHeroTooltips.ts`) is two-member. `notes/ui-terminology.md` rules there are exactly two, never a third.

  Do not build a second fold for it. `resolveLimitReason`
  (`lib/plan/pelsStatus.ts`) already computes
  `'none' | 'hourly' | 'daily' | 'grid' | 'both'` (`PelsLimitReason`) for the separate `limitReason` field on
  PelsStatus, the insights device, and `packages/settings-ui/src/ui/homeLimitsStatus.ts`,
  and it does return `'both'`. It derives that from `softLimitSource` plus shed
  state and headroom sign, which is a downstream proxy for exactly the breach
  predicates above. Feed it the real predicates rather than leaving it to
  re-derive them, and re-check its `'none'` handling once `softLimitSource` carries
  `'both'` in the argmin sense.
- Exempt shed candidacy could key off `overCapacityPace` instead of the
  `limitSource !== 'daily' || physicalLimitBreached` pair, but only with the caveat in
  item 4: the two are equivalent in the ordinary case and **not** in the exhausted
  hour, where `overCapacityPace` is false while shedding must still run. The predicate
  has to be `overCapacityPace || hourlyBudgetExhausted`, with the exhausted hour carried
  explicitly. (The other forced branch — the silent meter — is gone since 2026-09-02:
  that pass no longer runs this predicate at all, it is its own path that sheds every
  candidate, `lib/plan/planBuilderSilentMeter.ts`.)

Item 3 is now a producer invariant, independent of the two-predicate work.
`deviceReadContract.ts` resolves each power field before classification: a cold
unreadable field is withheld, while a transient bad read retains the last accepted
observation at its original timestamp. `toMeteredUsageDevices` then admits only
plan devices with a resolved power axis, so `sumBudgetExemptProjectedUsageKw`
returns a number and the planner has no "exempt draw unresolved" branch. Keep
absence at those producers; do not make the sum nullable again.

## What this means for the Overview hero

The hero power bar's x-axis is `P_import`, and it carries one pace tick
(`bindingPaceKw`). That is the instantaneous threshold PELS reacts to. The hard
cap is an average over the selected capacity period and is shown on the energy
bar in its period-equivalent kWh value, not on the Power-now gauge. As
established above, a single pace tick on that axis is necessarily the rebased
expression, so the hero cannot show an exempt-independent budget pace by
computing it differently. The shipped first slice therefore explains the
rebase textually; any later geometry has to show the projected/measured
difference explicitly.

Deferred direction: **make the rebase visible as geometry.** The bar already
renders `[managed][background][free]` (`notes/overview-hero-spec.md`). A future
treatment could pull budget-exempt devices out as a leading sub-segment of
managed:

```text
[ exempt ][ managed ][ background ][ free .......... ]
          ^                     ^
   budget pace measured    Safe pace now
   from this edge
```

If control and display used the same exempt sum, drawing the budget tick at
`exemptKw + budgetPaceKw` would make the segment to the right of the exempt slab
read directly against `budgetPaceKw`. They do not reliably use the same sum:
control may reserve projected power for an observed-off device while the bar
shows measured load. The geometry is therefore deferred rather than treated as a
direct rendering of `overBudgetPace`.

**Feed the slab `measuredExemptKw`, not `projectedExemptKw`.** The value
`computeDailySoftLimit` uses is the projected one: an observed-off device PELS is
not holding off contributes power it is not drawing (its restart step, or
`getHighestKnownPowerKw` without power steps). The hero's managed and background segments are defined as
current load (`notes/overview-hero-spec.md` § "Power bar"), so painting a slab from the
projected value would show kilowatts the device is not drawing, and in the solar
case could paint the entire bar as exempt. The geometry needs a measured-only
exempt sum carried alongside the projected one; control keeps the projection.

**Negative `P_nonExempt` needs a treatment, not a clamp.** When solar more than
covers the non-exempt load the segment right of the slab goes negative, the same
way `P_import` does on export. The hero has to answer both cases consistently, and
the honest reading is a genuinely good thing to tell someone: nothing is counting
against today's budget right now. Whatever the bar does with export it should do
here. Take wording through `notes/ui-terminology.md`, and check what the bar
currently does at negative `P_import` first, since that treatment may not exist
yet either.

Two supporting changes:

- **The first slice is textual composition.** When the budget constraint binds
  and the projected allowance is non-zero, the hero names both the raw
  `budgetPaceKw` and the exact `projectedExemptKw` add-back already used by
  control. This makes the rebased marker explainable without claiming that a
  projected reservation is measured load. The plan payload carries both values;
  `meta.dailySoftLimitKw` remains their rebased sum.
- **Do not present "available power" as capacity-only for an exempt device.** The
  exemption buys immunity from daily-budget *shedding* (`shedding/candidates.ts`),
  and — since the per-axis restore-admission change (2026-08-01,
  `lib/plan/restore/headroomLedger.ts`) — an exempt restore candidate is admitted
  against the CAPACITY axis, so it is no longer held by the budget-derived
  binding pace. Non-exempt candidates must additionally fit the budget pace with
  a MEASURED exempt sum, so they cannot spend headroom that exists only as an off
  exempt device's projection.

  **But do not repeat that comment's stated reason.** It says the add-back is the
  exempt device's live draw, "zero while it is off". That is not what the code
  does. An observed-off exempt device that PELS is not holding off is projected
  by `resolveBudgetExemptProjectedKw`: at its restart step when it has power
  steps, otherwise at `getHighestKnownPowerKw`, the highest of measured /
  expected / planning / configured power. So `budgetPaceImportKw` **already
  projects an off exempt device's expected draw**. Only a device the previous
  plan shed contributes its actual draw instead.

  The practical consequence: a proposal to "project the candidate's expected draw
  into the exempt add-back" so exempt devices become capacity-bound for restore
  would **double-count**, because the projection is already there. This is the same
  fallback the open P1 item on observed-off usage attribution is about.

Rejected: two permanently visible pace ticks. A second threshold on the power
bar would add another scale to compare at 320 px for a state most homes never
enter.

Deferred: carve-out geometry. The visible bar remains measured whole-home load,
while `projectedExemptKw` can include expected power for an observed-off device.
A measured slab therefore cannot honestly encode the current control predicate.
Keep the first slice textual until the projected/measured delta has an explicit
visual treatment.

## What remains: materialise `P_nonExempt`, in `lib/power`

`P_nonExempt = P_import - exemptKw`, unclamped, is settled (see § "Canonical
names"). The open work is that nothing computes it as a value — only as an
implicit term inside the rebased threshold. Until it exists as a named quantity:

- No surface can show the user what is being measured against their budget, so
  the textual composition can explain the "Safe pace now" jump but cannot render
  the current non-exempt load.
- The fold of a carried `capacity` reason and the starvation attribution of
  budget-family holds other than a headroom-blocked restore keep inferring budget
  pressure from `softLimitSource` instead of reading `overBudgetPace`.
- The negative case (solar more than covering the non-exempt load) is invisible
  everywhere, despite being a good thing to tell someone.

**It belongs to `lib/power`, not to the planner** — this was tried the other way
first and the attempt is what settled it. A draft published
`plan.meta.nonExemptMeasuredKw`, resolved in `planBuilderMeta` as
`power.measuredTotalKw === null ? null : measuredTotalKw - measuredExemptKw`.
That `=== null` is the planner deciding what a doubtful meter reading means,
which is exactly what this file's own § "Canonical names" and the `PlanContext`
doc forbid: *`lib/power` owns the meter, so it decides what a doubtful reading
means and answers in kW.* The nullable was the symptom; the layering was the
defect. Two further facts point the same way:

- Both ingredients already live in `lib/power`. `sampleIngest` computes the
  measured exempt sum and records `exemptPowerW` into the tracker's
  `exemptBuckets`. The planner subtracting a
  device-list sum from a meter reading is a re-derivation.
- The settings UI already has a power-owned channel, `SettingsUiPowerPayload`
  (read via `getPowerReadModel()`, the same one the capacity scalars use). A
  meter-derived figure belongs there, next to the freshness a consumer needs to
  interpret it — not on the plan snapshot, where its absence would encode
  freshness a second time and implicitly.

That last point matters more than it looks. `measured` is true only inside the
60 s `fresh` band (`POWER_SAMPLE_STALE_THRESHOLD_MS`), and the measurement gate
is a once-ever latch, not a freshness gate — so plans keep building on the held
reading between readings. Under `power_source = flow`, where a gap between events is ordinary
cadence rather than a fault, a plan-side nullable would be absent most of the
time while `totalKw` showed a held value beside it.

It needs to land twice, with different exempt sums: the daily-pace add-back uses
the projected `sumBudgetExemptProjectedUsageKw`, while the measured-only
`sumBudgetExemptMeasuredUsageKw` feeds the restore-admission budget axis
(`PlanContext.budgetHeadroom`, a control input, so a non-exempt restore cannot
spend an off exempt device's projection), the exempt kWh integrated at
`lib/power/sampleIngest.ts`, and, eventually, the hero's display value
(§ "Overview hero").

On the sample path a device is exempt when its own flag says so or the
smart-task owner holds an effective exemption. The decoration controller
serves its resolved admission decision directly through
`readBudgetExemptions`, a per-device exemption window; accounting does not infer permission from a
published plan. The claim lasts only through its native scheduling interval
and task deadline, and a disabled, cleared or edited task invalidates it before
the next decoration. Reading this decision does not evaluate or allocate tasks.
After a meter sample accrues the previously held reading and its triggered
decision finishes, accounting refreshes the new held reading's exemption from
that decision. It reuses the captured measured draw without accruing energy
again, so a claim renewed at a native interval boundary applies to the next
sample interval. Tracker changes made during planning remain intact.

`lib/power/energyAccounting.ts` owns the historical accounting views consumed
by daily-budget pacing, learning, observed reserves, planner usage and weather
history. `exemptBuckets` records total measured exemption independently of
Power-limit control; `uncontrolledExemptBuckets` records its background share.
The latter is zero for legacy buckets, whose recorded exemptions were all
managed. Actual attribution retains both groups in full. Learning (`learned`,
`learnedGross`) splits the whole metered energy by control authority, so a
Power-limit-off exempt task is background and managed plus background equals
the meter; exemption never moves energy between them. Net budget usage
(`counted`, `budgetCountedKwh`) subtracts total exempt energy, bounded by net
import for each hour. Consumers do not repeat these calculations. The weather
fit uses whole-home daily totals; budget-counted days feed only the
budget-pressure loop.

The alternative policy, allocating solar pro-rata across exempt and non-exempt
load instead of to non-exempt first, was considered and rejected: it would let an
exempt device consume solar that then pushes the budget down on everything else,
which is the opposite of what an exemption is for. Record that here so it is not
relitigated.

## Unresolved consequences of the projected/measured split

Splitting `projectedExemptKw` from `measuredExemptKw` removed one ambiguity and
exposed three questions it had been hiding. The first two are not settled; do not treat the
sections above as answering them.

- **The physical reading of a negative value holds only for the measured
  quantity.** `P_nonExemptMeasured < 0` genuinely means solar covers the
  non-exempt load. `P_nonExemptControl < 0` does not: with no solar, 2 kW import
  and an off charger projected at 7 kW, control computes -5 kW purely from
  reserved hypothetical power. The interpretation earlier in this note applies to
  the measured value; the projected one is only the algebraic term that preserves
  current control behaviour.
- **The hero cannot render the control predicate with a measured slab.** With an
  off charger configured at 7 kW, zero measured draw, 6 kW import and a 5 kW
  budget pace, control rebases its threshold to 12 kW and is not over budget,
  while a measured slab with the tick at 5 kW says the opposite. Putting the
  projected 7 kW into the tick instead disconnects the tick from the visible slab
  edge. So the carve-out geometry does *not* directly render `overBudgetPace` once
  the slab is measured-only. Either the display needs its own stated semantics or
  the projected/measured delta has to be visualised.
- **Observed-off attribution (owner, 2026-11-01).** An exempt device PELS is
  holding off claims only its draw, and an off device with power steps claims
  its restart step, not its learned peak. Before this, a boosted charger held
  off for the hard cap kept its 7 kW peak on the daily axis, which suppressed
  daily shedding of every other device while it waited. An off device without
  power steps that PELS is not holding off still claims its configured demand,
  so a thermostat's duty cycle keeps its reservation. Attributing zero with a
  separate restore reservation remains the alternative if that last case
  misbehaves.

## Revisit trigger

Revisit when any of these lands or is reported:

- A support report that the textual composition still does not explain a
  "Safe pace now" jump without a settings or budget change.
- Work on the deferred-objective rescue or "Get power now" surface, which is what
  makes exempt load common enough for the hero treatment to pay for itself.
- Any change to `resolveLimitBinding`, since the argmin reading of `'both'` and
  the hysteresis item both land there.
- Any new accessor that hands out a capacity pace with a fallback of its own. Deleting
  `capacityGuard.getSoftLimit()` is what closed the two-quantities defect; a
  reintroduced one reopens it.
