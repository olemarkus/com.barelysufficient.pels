# Diagnostics

`lib/diagnostics/` records device health, starvation, and app resource telemetry. It observes decisions and device state; diagnostics do not feed planner choices. The detailed starvation model is in `notes/starvation/README.md`.

## Device starvation

- Count starvation only for managed devices that PELS holds below their intended target: a temperature device below its mode target, or a charger below its target battery level. Use the producer-resolved `pelsHoldsBelowTarget` fact from `lib/plan/planDiagnostics.ts`; physical temperature alone does not establish a PELS hold. A charger counts only with a target battery level and a known level (`PlanInputDevice.chargeTargetHold` is `below_target`, `target_reached` or `at_full_target`); the planner never reads the level itself. Starvation is metadata, not an automatic change to shed order or priority. A user-requested rescue is a separate action.
- Entry requires 15 minutes of continuous counting suppression. Clearing requires 10 minutes continuously commanded at the full target. Capacity control being disabled clears the episode. Track accumulated counting time, not a single start timestamp.
- PELS-imposed off periods, cooldowns, restore throttles, and reservations count. Owner-controlled or non-counting holds pause a latched episode and cannot start one. A silent device observation does not pause the clock; a gap over ten minutes in PELS's own plan samples does.
- Keep the cumulative `budgetDeniedKwh` diagnostic counter separate from budget learning. Learning uses `budgetUnservedKwh`: daily-budget-attributed heater holds while physically short of the intended target, cleared by observed temperature recovery within that local day. A restore command is not recovery. Non-temperature demand is learned from finalized budget-caused task misses. See the governing note for cause and day-boundary details.

Resource telemetry and memory-reclaim tasks remain observational and must not influence planning.

## Passive heating evidence

`heatingShadowIngest.ts` resolves eligibility from accepted device observations;
the collector (`heatingShadowCollector.ts`) retains bounded chronological
evidence independently of objective learning and of the power tracker, in its
own store (`heatingShadowStore.ts`), and only while the daily report is on
(`isDailyReportOn` in `dailyReportSchedule.ts` is the one read of that switch).
Persistence and delayed-hydration merges preserve real timestamps and gaps. `heatingShadowReport.ts` projects whole device-days within its budget; the
support-report owner gates inclusion on the actual daily trigger and existing
consent. No fitting, planning or control consumes shadow evidence. See
`notes/heating-shadow-diagnostics.md` for limits and source semantics.
