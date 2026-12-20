import type { CapacityPeriodMinutes, HardCapSource } from '../../../contracts/src/capacitySettings.ts';
import { capacityPeriodNoun } from './capacityPeriodCopy.ts';
import type { SettingsUiPlanDeviceSnapshot } from '../../../contracts/src/settingsUi/plan.ts';
import { formatDisplayDeviceName } from '../../../shared-domain/src/displayDeviceName.ts';
import { MAIN_FUSE_OFFER } from './setupPathModel.ts';

/**
 * The hero's input, resolved. Every power figure is a plain number: the caller
 * has already established that this cycle was MEASURED, which is the one
 * thing that can be missing — the wire meta is a union on `powerIsMeasured`,
 * and only its measured variant satisfies this shape. Resolving that is the
 * view's job (unmeasured ⇒ it renders no hero at all); inward of that decision
 * there is no "maybe there is no power" case for a formatter to carry, and
 * this view helper sits inward of it.
 *
 * No `headroomKw`: the hero's above-safe-pace state and its overshoot come
 * from the two numbers it prints, `totalKw` against `softLimitKw`, so the
 * sentence can never contradict the figures beside it (owner ruling
 * 2026-09-02, `notes/overview-hero-spec.md` § "Power now").
 */
export type PlanHeroMetaInput = {
  totalKw: number;
  softLimitKw: number | null;
  hardCapLimitKw: number;
  controlledKw: number;
  uncontrolledKw: number;
};


// The headline deliberately carries NO instantaneous-vs-hard-cap judgement.
// The hard cap is an hourly-average (tariff-step) ceiling — instantaneous kW
// above it is not a breach and no runtime control path treats it as one
// (`notes/ui-terminology.md` § "Hard cap is an hourly ceiling"). The alert-tier
// hero state is derived from the projected this-hour energy vs the cap by the
// caller, which owns the projection.
export type HeroHeadline = {
  totalKw: number;
  softLimitKw: number | null;
  hardLimitKw: number;
  controlledKw: number;
  uncontrolledKw: number;
  overSoftLimit: boolean;
};

/**
 * TOTAL — a resolved input always yields a headline, so there is no "no
 * headline" branch for the caller to render around.
 *
 * It used to take `PlanHeroMetaInput | undefined`, re-check three fields for
 * `typeof === 'number'`, and return `null` if any failed. All three checks were
 * re-asking a question the producer had already answered — the planner writes
 * every one of them on every cycle — and the one genuine question underneath
 * ("is there a meter reading?") now gets asked once, by the view, before it
 * builds the input.
 */
export const formatHeroHeadline = (
  meta: PlanHeroMetaInput,
): HeroHeadline => ({
  totalKw: meta.totalKw,
  softLimitKw: meta.softLimitKw,
  hardLimitKw: meta.hardCapLimitKw,
  controlledKw: meta.controlledKw,
  uncontrolledKw: meta.uncontrolledKw,
  // From the printed pair, so the sentence can never contradict the figures
  // beside it — there is no headroom on the meta wire to read instead
  // (owner ruling 2026-09-02).
  overSoftLimit: meta.softLimitKw !== null && meta.totalKw > meta.softLimitKw,
});

/**
 * The "energy used this hour" headline shown on the Overview hero, split for
 * the hero's numeric-first layout: the used value leads as the dominant number
 * and the budget context trails as a quiet qualifier.
 *
 * Both halves are one-decimal so the pair reads consistently, and joining them
 * with a single space (`"<lead> <qualifier>"`) is the canonical wording —
 * `"4.2 of 11.0 kWh used"` — pinned verbatim by a test.
 *
 * There is no log breadcrumb for this sentence today, and no runtime module
 * imports this file at all. IF one is ever added it must compose these parts
 * rather than re-format the numbers, so the logged and on-screen wording cannot
 * drift (see `feedback_ui_text_shared_with_logs.md`). A second single-string
 * helper kept "for logging" is what this replaced — it outlived every caller it
 * ever had.
 */
export const formatEnergyUsedOfBudgetParts = (
  usedKWh: number,
  budgetKWh: number,
): { lead: string; qualifier: string } => ({
  lead: usedKWh.toFixed(1),
  qualifier: `of ${budgetKWh.toFixed(1)} kWh used`,
});

/**
 * Formats the "projected this hour" subline that sits beneath the energy-used
 * headline on the Overview hero. Two-decimal precision matches the energy-bar
 * projection-marker tooltip so the printed numbers line up. Returns `null`
 * when no projection is available so the caller can omit the row entirely.
 * No runtime module imports this file; a log breadcrumb added later must call
 * this helper rather than re-format the number (see
 * `feedback_ui_text_shared_with_logs.md`).
 *
 * The projected value is floored at zero: in a net-export hour the projection
 * (used + remaining net kW) can go negative, and "projected -1.42 kWh"
 * contradicts its own "used" framing and reads as broken — right where the
 * Solar-now line is celebrating export. Mirrors the plan_budget widget's clamp
 * (`planPriceWidgetCopy.ts`) so the two projected surfaces never diverge.
 */
/**
 * The line under the energy used. In Simulation mode (`withControlOnKWh` set)
 * the headline stays the measured energy, and this line gives the period as
 * live control would have it, which the projection follows.
 */
export const formatProjectedEnergySubline = (
  projectedKWh: number | null,
  withControlOnKWh: number | null,
): string | null => {
  const projected = projectedKWh === null ? null : `projected ${Math.max(0, projectedKWh).toFixed(2)} kWh`;
  if (withControlOnKWh === null) return projected;
  const about = `With control on: about ${Math.max(0, withControlOnKWh).toFixed(2)} kWh`;
  return projected === null ? about : `${about}, ${projected}`;
};

// ─── Hero meter marker labels ────────────────────────────────────────────────
// Source of truth for every "what is this dot on the bar?" label the Overview
// hero exposes — used both as `aria-label` (screen-reader) and as the visible
// legend row below the bar. Wording matches `notes/ui-terminology.md`
// § "Hero bar vocabulary" so the screen-reader text mirrors the visible chip /
// tooltip copy. No runtime module imports these helpers; hero-render
// diagnostics added later must read the labels from here rather than restate
// them, so the wording cannot drift between the UI and the logs (see
// `feedback_ui_text_shared_with_logs.md`).

export type HeroMeterMarkerLabels = {
  // Visible legend label. Power-bar markers include the numeric value
  // ("Reduction threshold 5.5 kW") because the legend is the only touch-reachable
  // home for those numbers (tippy tooltips need hover); energy-bar markers
  // stay value-free because their numbers already sit in the headline
  // directly above the bar. See `notes/ui-terminology.md` § "Hero legend".
  short: string;
  // Screen-reader label with the numeric value — e.g. "Reduction threshold 12.0 kW".
  aria: string;
};

const formatKw = (kw: number): string => `${kw.toFixed(1)} kW`;
const formatKWh = (kwh: number): string => `${kwh.toFixed(1)} kWh`;

export const formatSafePaceMeterMarkerLabels = (valueKw: number): HeroMeterMarkerLabels => {
  const label = `Reduction threshold ${formatKw(valueKw)}`;
  return { short: label, aria: label };
};

export const formatEnergyMeterMarkerLabels = (
  kind: 'target' | 'projected' | 'projected_with_control_on' | 'cap',
  valueKWh: number,
  periodMinutes: CapacityPeriodMinutes,
  hardCapSource: HardCapSource = 'configured',
): HeroMeterMarkerLabels => {
  const period = capacityPeriodNoun(periodMinutes);
  if (kind === 'projected') {
    return {
      short: `Projected this ${period}`,
      aria: `Projected this ${period} ${formatKWh(valueKWh)}`,
    };
  }
  if (kind === 'projected_with_control_on') {
    return {
      short: `Projected with control on`,
      aria: `Projected this ${period} with control on ${formatKWh(valueKWh)}`,
    };
  }
  // The cap marker carries its value visibly (unlike budget/projected, whose
  // numbers sit in the headline directly above the bar): the cap's hourly kWh
  // is the threshold that turns the projection red, and it is printed nowhere
  // else in kWh.
  // A cap held at this month's peak says so, in the same "set by" voice the
  // safe-pace line uses, because the number differs from the one the owner saved.
  if (kind === 'cap') {
    const cap = `Peak demand target this ${period} ${formatKWh(valueKWh)}`;
    const label = hardCapSource === 'month_peak' ? `${cap} · set by this month's peak` : cap;
    return { short: label, aria: label };
  }
  return { short: `Budget this ${period}`, aria: `Budget this ${period} ${formatKWh(valueKWh)}` };
};

// ─── Above-safe-pace subline ─────────────────────────────────────────────────
// The overshoot is `totalKw - safePaceKw`, the same two numbers the hero
// prints, so the sentence cannot claim more or less than the figures beside it.
// The subline copy matches `notes/overview-hero-spec.md` § "Power now". There
// is deliberately NO above-hard-cap subline: instantaneous kW above the cap is
// not a breach (the cap is an hourly-average ceiling), so the power subline
// only ever compares against the safe pace PELS actually reacts to.

// Keep the safe-pace numeric reference visible in the above-safe-pace state so
// the user can compare "how much over" against the actual target. Spec:
// `notes/overview-hero-spec.md` § "Power now".
//
// `sourceText` names the binding ceiling (`resolveSafePaceSourceText`), inside
// the existing parenthetical rather than as a third clause — at 320 px a second
// separator pushed the line to three rows. Omitted when the source is unknown.
export const formatAboveSafePaceSubline = (
  totalKw: number,
  safePaceKw: number,
  sourceText?: string | null,
): string => {
  const overshootKw = Math.max(0, totalKw - safePaceKw);
  const pace = sourceText ? `${formatKw(safePaceKw)} · ${sourceText}` : formatKw(safePaceKw);
  return `${formatKw(overshootKw)} above the reduction threshold (${pace})`;
};

// On-track sibling of the above. Same rule: the ceiling is named here because it
// is named nowhere else the owner can see.
export const formatSafePaceSubline = (
  safePaceKw: number,
  sourceText?: string | null,
): string => {
  const base = `PELS starts reducing loads near ${formatKw(safePaceKw)}`;
  return sourceText ? `${base} · ${sourceText}` : base;
};

// Energy-bar scale used by the Overview hero. When projected is at-or-below
// budget the budget marker sits at 100 % so the projected dot's visual position
// matches the printed `projected / budget` ratio; when projected overshoots,
// the scale tracks the projection (with 5 % headroom) so the overshoot is
// visible past the budget marker. Source: the 2026-05-17 fix.
export const computeEnergyBarScaleKWh = (
  budgetKWh: number,
  projectedKWh: number | null,
  usedKWh: number,
  // The selected capacity period's hard-cap ceiling in kWh. The hard cap is an
  // average constraint, so its energy equivalent belongs on the energy bar;
  // it is not an instantaneous threshold for the power bar.
  hardCapKWh?: number | null,
): number => {
  const overshoot = Math.max(projectedKWh ?? 0, usedKWh);
  const base = overshoot <= budgetKWh ? budgetKWh : overshoot * 1.05;
  const cap = typeof hardCapKWh === 'number' && Number.isFinite(hardCapKWh) && hardCapKWh > 0
    ? hardCapKWh
    : 0;
  return Math.max(base, cap);
};

// ─── Decision sentence (named-subject declarative voice) ─────────────────────
// Single plain-language conclusion at the bottom of the Overview hero. The
// builder lives in shared-domain so that any log breadcrumb added later emits
// wording byte-identical to the settings UI; nothing in the runtime imports it
// today (see `feedback_ui_text_shared_with_logs.md`).
// Priority ladder is mirrored in `notes/overview-hero-spec.md` § "Decision
// sentence" — keep both in sync.
//
// Voice: third-person observational. The house is the named subject; PELS is
// never "I". No exclamation marks (Nordic register). No em-dash diagnostic
// shape ("Doing X — because Y"). Reading order is the action first, then the
// constraint that motivates it.

/**
 * What PELS does for the Main home besides holding a limit, which the no-limit
 * sentence names (`countMainHomeJobs`). `uncounted` while the device list,
 * home membership or Respond to prices is still being read or could not be:
 * the sentence then names no jobs rather than claim none.
 */
export type MainHomeJobs =
  | { state: 'counted'; priceFollowingCount: number; smartTaskDeviceCount: number }
  | { state: 'uncounted' };

export type DutchSetupNextStep = 'setup' | 'goals' | 'fuse' | 'none';

export type HeroContext = {
  dryRun: boolean;
  dutchSetupNextStep?: DutchSetupNextStep;
  peakHoursTarget?: string;
  /** What PELS does for the home besides holding a limit. */
  jobs: MainHomeJobs;
};

export const resolveDutchHeroFacts = (
  devices: readonly SettingsUiPlanDeviceSnapshot[],
  context: HeroContext,
): Pick<DecisionSentenceInput, 'dutchSetupNextStep' | 'chargingBatteryCount'> => {
  if (context.dutchSetupNextStep === undefined) return {};
  return {
    dutchSetupNextStep: context.dutchSetupNextStep,
    ...(!context.dryRun ? {
      chargingBatteryCount: devices.filter(({ homeBattery }) => (
        homeBattery?.activity === 'charging' && homeBattery.power.kind === 'observed'
      )).length,
    } : {}),
  };
};

export type DecisionSentenceInput = {
  dutchSetupNextStep?: DutchSetupNextStep;
  chargingBatteryCount?: number;
  // Devices the plan carries, which are exactly the devices PELS manages (the
  // planner admits only managed devices). With none, the on-track rung must not
  // claim a calm hour PELS never assessed: it states that nothing is managed.
  managedDeviceCount: number;
  limitedCount: number;
  resumingCount: number;
  dryRun: boolean;
  // Projected this-hour energy exceeds the hard cap's hourly kWh — the
  // trajectory condition users read "Above hard cap" as. Never derived from
  // instantaneous kW vs the cap (that is not a breach; see
  // `notes/ui-terminology.md` § "Hard cap is an hourly ceiling").
  projectedOverHardCap: boolean;
  peakTargetOnTrackKw?: number;
  projectedOverBudget: boolean;
  // Measured import is above the grid import limit's working target. Unlike the
  // hard cap this IS an instantaneous limit, so the live reading is the trigger.
  gridImportHigh: boolean;
  /** A phase over its share of the main fuse with nothing left to limit on it. */
  unrelievedPhase?: 'L1' | 'L2' | 'L3';
  /** The phase holding back every limited device, when one phase does. */
  heldForPhase?: 'L1' | 'L2' | 'L3';
  /** A phase exporting past its target: PELS turns solar and battery output down. */
  exportPhase?: 'L1' | 'L2' | 'L3';
  // `null` when no limit is in force (no grid import limit, Capacity limit or
  // budget pace): the snapshot parser accepts a safe pace only with its source.
  // Then no hour is quiet against a limit, and the on-track rung says instead
  // what PELS does for the home, from `jobs`.
  safePaceKw: number | null;
  capacityPeriodMinutes: CapacityPeriodMinutes;
  jobs: MainHomeJobs;
  // Subset of `limitedCount` waiting on a smart task's schedule rather than
  // held by a household limit. Includes both price and departure scheduling.
  deferredObjectiveAvoidCount?: number;
  // Subset of `limitedCount` held by a smart task that reached its target, until
  // its ready-by time (reason code `deferredObjectiveSatisfied`). Task-owned like
  // the scheduled-times bucket, but never waiting for the task to start.
  smartTaskDoneCount?: number;
  // Subset of `limitedCount` held off by its own "on solar surplus" posture
  // (reason code `awaitingSolarSurplus`). No limit holds these: freeing grid
  // room would not start them, so they are never counted as held back.
  solarSurplusWaitingCount?: number;
  // Subset of `limitedCount` whose hold is attributed to today's daily budget
  // pacing (reason code `dailyBudget`). When the whole limited set falls into
  // this bucket and no smart-task waiting is in play, frame the hold as
  // budget pacing instead of generic capacity defense.
  dailyBudgetLimitedCount?: number;
  // Subset of `limitedCount` waiting their turn to resume (hold cause
  // `resume_wait`): PELS resumes one device at a time and waits for each to
  // show on the meter. Room is not what holds these right now.
  resumeWaitCount?: number;
  // Count of devices actually drawing power (not parked at 0 W) with Power-limit
  // control turned off (reason code `capacityControlOff`, `controllable ===
  // false`). PELS cannot ease these off, so when one is the source of the breach
  // the decision sentence names the user's recourse instead of promising action.
  capacityControlOffCount: number;
  // Count of controllable managed devices still running (`stateKind ===
  // 'active'`) that PELS could yet ease off. When this is zero while on pace
  // over the hard cap, the managed shed cascade is exhausted — the only
  // remaining draw is whatever PELS cannot touch.
  sheddableManagedRunningCount: number;
  // Home batteries PELS has discharging to hold the limit right now, with the
  // power each supplies. The battery's discharge is the limit holding without
  // a device limited, which the sentence names instead of a quiet hour.
  supplyingBatteries?: readonly SupplyingBattery[];
  // In Simulation mode, the batteries PELS would discharge to hold the limit,
  // with the power each would supply: the reason a device stays on there.
  wouldSupplyBatteries?: readonly SupplyingBattery[];
};

export type SupplyingBattery = { name: string; kw: number };

/** In Simulation mode, the batteries the hero names as what would hold the limit (`wouldSupplyKw`). */
export const resolveWouldSupplyBatteries = (
  devices: readonly Pick<SettingsUiPlanDeviceSnapshot, 'name' | 'homeBattery'>[],
): SupplyingBattery[] => devices.flatMap((device) => {
  const kw = device.homeBattery?.wouldSupplyKw;
  return kw === undefined ? [] : [{ name: formatDisplayDeviceName(device.name), kw }];
});

/**
 * The batteries the hero names as holding the limit: the producer's
 * `holdsLimit` (available, held for relief and supplying), with the power each
 * reports.
 */
export const resolveSupplyingBatteries = (
  devices: readonly Pick<SettingsUiPlanDeviceSnapshot, 'name' | 'homeBattery'>[],
): SupplyingBattery[] => devices.flatMap((device) => {
  const battery = device.homeBattery;
  if (battery?.holdsLimit !== true || battery.power.kind !== 'observed') return [];
  return [{ name: formatDisplayDeviceName(device.name), kw: battery.power.kw }];
});

export type DecisionSentenceResult = {
  text: string;
  positive: boolean;
};

const formatDevices = (n: number): string => `${n} ${n === 1 ? 'device' : 'devices'}`;

// Limited devices their own smart tasks hold: more room would not run them.
const countTaskHeld = (input: DecisionSentenceInput): number => (
  (input.deferredObjectiveAvoidCount ?? 0) + (input.smartTaskDoneCount ?? 0)
);

// Limited devices no power limit holds: their smart tasks, or their own wait
// for solar surplus. Grid room would not run them.
const countPostureHeld = (input: DecisionSentenceInput): number => (
  countTaskHeld(input) + (input.solarSurplusWaitingCount ?? 0)
);

const formatSolarWaitingSentence = (count: number): string => (
  `${formatDevices(count)} ${count === 1 ? 'is' : 'are'} waiting for solar surplus.`
);

const formatTaskHoldClauses = (avoidCount: number, doneCount: number): string => [
  ...(avoidCount > 0 ? [`${avoidCount} waiting for scheduled times`] : []),
  ...(doneCount > 0 ? [`${doneCount} held until a smart task’s ready-by time`] : []),
].join(', ');

// The devices beside the task holds, held for power: named by the constraint the
// hero states (today's budget, or the safe pace). Without a safe pace no limit
// holds them, and the clause stays out rather than guess one.
const formatPowerHoldClause = (input: DecisionSentenceInput): string => {
  const powerHeldCount = input.limitedCount - countPostureHeld(input) - (input.resumeWaitCount ?? 0);
  if (powerHeldCount <= 0) return '';
  if ((input.dailyBudgetLimitedCount ?? 0) === powerHeldCount) return `${powerHeldCount} to stay within today’s budget`;
  if (input.safePaceKw === null) return '';
  return `${powerHeldCount} so the house stays under ${formatKw(input.safePaceKw)}`;
};

const formatResumeWaitSentence = (count: number): string => `Bringing ${formatDevices(count)} back one at a time.`;

// The smart-task rungs of the ladder below: devices their own tasks hold, either
// waiting for scheduled times or done and held until the ready-by time. Devices
// waiting their turn to resume join them: no limit holds those either.
const resolveSmartTaskHoldSentence = (input: DecisionSentenceInput): DecisionSentenceResult | null => {
  const avoidCount = input.deferredObjectiveAvoidCount ?? 0;
  const doneCount = input.smartTaskDoneCount ?? 0;
  const solarCount = input.solarSurplusWaitingCount ?? 0;
  const resumeCount = input.resumeWaitCount ?? 0;
  if (avoidCount + doneCount + solarCount + resumeCount === 0) return null;
  const { limitedCount } = input;
  if (avoidCount + doneCount + solarCount + resumeCount < limitedCount) {
    const clauses = [
      formatTaskHoldClauses(avoidCount, doneCount),
      solarCount > 0 ? `${solarCount} waiting for solar surplus` : '',
      resumeCount > 0 ? `${resumeCount} waiting to resume one at a time` : '',
      formatPowerHoldClause(input),
    ].filter((clause) => clause !== '').join(', ');
    return { text: `Holding back ${formatDevices(limitedCount)}, ${clauses}.`, positive: false };
  }
  // Every limited device waits on its own posture or its turn, so nothing is held back.
  const taskSentence = resolveAllTaskHeldSentence(avoidCount, doneCount);
  const sentences = [
    solarCount > 0 ? formatSolarWaitingSentence(solarCount) : null,
    taskSentence,
    resumeCount > 0 ? formatResumeWaitSentence(resumeCount) : null,
  ].filter((sentence): sentence is string => sentence !== null);
  return { text: sentences.join(' '), positive: true };
};

// Every task-held device, when smart tasks hold them all (or all beside the
// solar waits): `null` with none.
const resolveAllTaskHeldSentence = (avoidCount: number, doneCount: number): string | null => {
  const taskCount = avoidCount + doneCount;
  if (taskCount === 0) return null;
  const devicesText = formatDevices(taskCount);
  if (doneCount === 0) return `Waiting for scheduled times before running ${devicesText}.`;
  if (avoidCount === 0) {
    const holder = taskCount === 1 ? 'its smart task’s ready-by time' : 'their smart tasks’ ready-by times';
    return `Holding ${devicesText} until ${holder}.`;
  }
  return `Smart tasks are holding ${devicesText}, ${formatTaskHoldClauses(avoidCount, doneCount)}.`;
};

// Pick the most-specific "actively limiting" decision sentence for rule 4 of
// `buildDecisionSentence`. Extracted so the rule ladder stays under the
// SonarJS / ESLint cognitive-complexity caps.
//
// Precedence (highest first):
//   - All limited devices are held by their smart tasks or wait for solar
//     surplus → calm framing ("1 device is waiting for solar surplus.",
//     "Waiting for scheduled times", the ready-by hold for a done task, or
//     several counted). positive: true. No limit holds these, so "Holding back"
//     never names them alone.
//   - Some limited devices are held that way → blended comma-join.
//   - All limited devices are daily-budget pacing → "to stay within today's
//     budget" framing.
//   - Otherwise → existing capacity-defense wording (safe-pace clause when
//     `safePaceKw !== null`).
const resolveLimitingDecisionSentence = (input: DecisionSentenceInput): DecisionSentenceResult => {
  const dailyCount = input.dailyBudgetLimitedCount ?? 0;
  const devicesText = formatDevices(input.limitedCount);

  const taskHoldSentence = resolveSmartTaskHoldSentence(input);
  if (taskHoldSentence) return taskHoldSentence;

  if (dailyCount > 0 && dailyCount === input.limitedCount) {
    return { text: `Holding back ${devicesText} to stay within today’s budget.`, positive: false };
  }

  if (input.heldForPhase !== undefined) {
    return {
      text: `Holding back ${devicesText} so ${input.heldForPhase} stays under your main fuse.`,
      positive: false,
    };
  }

  const safePaceText = input.safePaceKw !== null
    ? ` so the house stays under ${formatKw(input.safePaceKw)}`
    : '';
  return { text: `Holding back ${devicesText}${safePaceText}.`, positive: false };
};

// The batteries holding the limit, as one clause: one battery by name, several
// by count with their combined power.
const formatBatterySupply = (batteries: readonly SupplyingBattery[]): string => {
  const totalKw = batteries.reduce((sum, battery) => sum + battery.kw, 0);
  const [only] = batteries;
  if (batteries.length === 1 && only) return `${only.name} is supplying ${formatKw(totalKw)}`;
  return `${batteries.length} batteries are supplying ${formatKw(totalKw)}`;
};

// The same clause in Simulation mode, hypothetically: PELS sends nothing.
const formatBatteryWouldSupply = (batteries: readonly SupplyingBattery[]): string => {
  const totalKw = batteries.reduce((sum, battery) => sum + battery.kw, 0);
  const [only] = batteries;
  const subject = batteries.length === 1 && only ? only.name : `${batteries.length} batteries`;
  return `${subject} would supply ${formatKw(totalKw)} to hold your limit.`;
};

// Resolve the on-pace-over-hard-cap decision sentence (rule 2 of
// `buildDecisionSentence`). The trigger is trajectory (projected this-hour
// energy > the cap's hourly kWh), which mathematically implies draw is above
// safe pace — so shedding is genuinely engaged and "easing devices off" is an
// honest claim. When the managed shed cascade is exhausted (no controllable
// managed device left running to ease off) and the remaining breach is
// attributed to a device with Power-limit control turned off, PELS has
// finished mitigating: claiming it is still "easing devices off" overpromises
// action it cannot take. This is the producer-resolved flag — the honest story
// names the real control and the user's recourse (raising the hard cap is
// never offered as a remedy). Extracted so the rule ladder stays under the
// SonarJS / ESLint cognitive-complexity cap.
const resolveOverHardCapDecisionSentence = (
  input: DecisionSentenceInput,
): DecisionSentenceResult => {
  const period = capacityPeriodNoun(input.capacityPeriodMinutes);
  // Simulation mode: PELS is not acting, so neither "Easing devices off" nor
  // the recourse variant may render — state the trajectory alone (the banner
  // and status chip already name simulation; hypothetical-voice rule in
  // `notes/overview-hero-spec.md` § "Decision sentence").
  if (input.dryRun) {
    return { text: `Projected to exceed the peak demand target this ${period}.`, positive: false };
  }
  const { capacityControlOffCount, sheddableManagedRunningCount } = input;
  // "Easing devices off" only while a controllable managed device is actually
  // still drawing — the trajectory trigger alone does not imply PELS has load
  // left to act on (the hour may have banked the energy already, with every
  // managed device settled off and draw near zero).
  if (sheddableManagedRunningCount > 0) {
    return { text: `Projected to exceed the peak demand target this ${period}. Easing devices off.`, positive: false };
  }
  if (capacityControlOffCount === 0) {
    // Nothing left to ease off and no control-off culprit: state the
    // trajectory without claiming action PELS cannot take.
    return { text: `Projected to exceed the peak demand target this ${period}.`, positive: false };
  }
  // Any draw counts a control-off device here, so it is one source of the
  // remaining draw, not necessarily its cause: name it beside the other
  // appliances, as the grid rule does.
  return {
    text: `Managed devices are already eased off. ${formatControlOffDrawing(capacityControlOffCount)}`,
    positive: false,
  };
};

const OTHER_APPLIANCES_RECOURSE = 'Turn off other appliances to stay under your limit.';

// Control-off devices still drawing, with both recourses: PELS cannot ease them
// off, and they need not be the whole draw.
const formatControlOffDrawing = (count: number): string => {
  const devicesText = count === 1
    ? 'A device with Power-limit control turned off is'
    : `${count} devices with Power-limit control turned off are`;
  const toggle = count === 1 ? 'its' : 'their';
  return `${devicesText} still drawing power. `
    + `Turn ${toggle} Power-limit control back on, or turn off other appliances to stay under your limit.`;
};

// Rule 0 of `buildDecisionSentence`: import is above the grid import limit's
// working target. The grid is still supplying power, close to the limit; the
// sentence says what PELS is doing about it and, once it has nothing left to
// ease off, what the owner can do.
const resolveGridImportDecisionSentence = (input: DecisionSentenceInput): DecisionSentenceResult => {
  const { capacityControlOffCount, sheddableManagedRunningCount } = input;
  // Simulation keeps rule 3's voice: the devices are the subject, never PELS.
  if (input.dryRun) {
    return {
      text: sheddableManagedRunningCount > 0
        ? `Grid import is high. ${formatDevices(sheddableManagedRunningCount)} would be eased off.`
        : `Grid import is high. ${OTHER_APPLIANCES_RECOURSE}`,
      positive: false,
    };
  }
  if (sheddableManagedRunningCount > 0) return { text: 'Grid import is high. Easing devices off.', positive: false };
  // A control-off device drawing anything counts here, so it is one source of
  // the import, not necessarily the cause: name it beside the other appliances.
  if (capacityControlOffCount > 0) {
    return { text: `Grid import is high. ${formatControlOffDrawing(capacityControlOffCount)}`, positive: false };
  }
  // A device its own smart task or solar wait holds would stay off with room to
  // spare, so it is not held back for the grid.
  const gridHeldCount = input.limitedCount - countPostureHeld(input);
  if (gridHeldCount > 0) {
    return {
      text: `Grid import is high. Holding back ${formatDevices(gridHeldCount)}. ${OTHER_APPLIANCES_RECOURSE}`,
      positive: false,
    };
  }
  return {
    text: `Grid import is high and PELS has no more devices to ease off. ${OTHER_APPLIANCES_RECOURSE}`,
    positive: false,
  };
};

// A phase at the main fuse with nothing left to ease off, or exporting past it,
// leads: the net figure can look fine while one phase is the problem.
const resolvePhaseSentence = (input: DecisionSentenceInput): DecisionSentenceResult | null => {
  if (input.unrelievedPhase !== undefined) {
    return {
      text: `${input.unrelievedPhase} is close to your main fuse and PELS has no more devices to ease off. `
        + OTHER_APPLIANCES_RECOURSE,
      positive: false,
    };
  }
  if (input.exportPhase !== undefined) {
    return {
      text: `${input.exportPhase} is exporting close to your main fuse. PELS is easing back battery and solar output.`,
      positive: false,
    };
  }
  return null;
};

// Simulation would limit devices: named after the batteries that would supply first.
const resolveSimulatedLimitingSentence = (input: DecisionSentenceInput): DecisionSentenceResult => {
  const devicesText = `${formatDevices(input.limitedCount)} would be limited right now.`;
  const wouldSupply = input.wouldSupplyBatteries ?? [];
  return {
    text: wouldSupply.length > 0 ? `${formatBatteryWouldSupply(wouldSupply)} ${devicesText}` : devicesText,
    positive: false,
  };
};

// The batteries holding the limit with no device limited; in simulation, the ones that would.
const resolveBatteryHoldSentence = (input: DecisionSentenceInput): DecisionSentenceResult | null => {
  if (input.dryRun) {
    const wouldSupply = input.wouldSupplyBatteries ?? [];
    return wouldSupply.length > 0 ? { text: formatBatteryWouldSupply(wouldSupply), positive: true } : null;
  }
  const batteries = input.supplyingBatteries ?? [];
  if (batteries.length === 0) return null;
  return { text: `${formatBatterySupply(batteries)} to hold your limit.`, positive: true };
};

const buildQuietDecisionSentence = (dryRun: boolean): DecisionSentenceResult => ({
  text: dryRun ? 'No devices would be limited right now.' : 'No devices are being limited.',
  positive: true,
});

const resolveIdleDecisionSentence = (input: DecisionSentenceInput): DecisionSentenceResult => {
  // 7. A battery holds the limit, so no device needs to be limited; in
  // simulation, a battery would.
  const batteryHold = resolveBatteryHoldSentence(input);
  if (batteryHold !== null) return batteryHold;

  // 8. Nothing managed. "Quiet hour" would be a verdict on devices PELS does not
  // have; a brand-new owner reads it as an assessed-calm home. Not positive:
  // this is an unconfigured state, not reassurance.
  if (input.safePaceKw === null && input.dutchSetupNextStep !== undefined) {
    return resolveDutchNoLimitSentence(input);
  }
  if (input.managedDeviceCount === 0) {
    return { text: 'PELS is not managing any devices.', positive: false };
  }

  // 9. On track. With no limit in force there is no hour to keep quiet: the
  // sentence names what PELS does for the home. It states facts and never
  // nudges; Setup & recommendations is where PELS offers more.
  if (input.safePaceKw === null) return resolveNoLimitSentence(input.jobs);
  if (input.peakTargetOnTrackKw !== undefined) {
    const period = input.capacityPeriodMinutes === 60 ? 'hourly' : '15-minute';
    const target = `${formatKw(input.peakTargetOnTrackKw)} ${period} target`;
    const lead = input.dryRun ? 'With control on, on track' : 'On track';
    return { text: `${lead} for the ${target}.`, positive: true };
  }
  return buildQuietDecisionSentence(input.dryRun);
};

const resolveDutchNoLimitOpening = (input: DecisionSentenceInput): DecisionSentenceResult | null => {
  if (input.safePaceKw !== null || input.dutchSetupNextStep === undefined) return null;
  if (input.limitedCount === 0 || input.solarSurplusWaitingCount !== input.limitedCount) return null;
  return {
    text: input.dryRun
      ? `${formatDevices(input.limitedCount)} would wait for solar surplus.`
      : formatSolarWaitingSentence(input.limitedCount),
    positive: !input.dryRun,
  };
};

export const buildDecisionSentence = (
  input: DecisionSentenceInput,
): DecisionSentenceResult => {
  const phaseSentence = resolvePhaseSentence(input);
  if (phaseSentence !== null) return phaseSentence;

  // 0. Grid import is above the grid import limit's working target: the one
  // instantaneous limit, so it leads.
  if (input.gridImportHigh) return resolveGridImportDecisionSentence(input);

  // 1. On pace to exceed the hard cap this hour (trajectory, never
  // instantaneous kW vs the cap). (The old rule 1 — "Power readings have
  // dropped" — retired with the freshness label: staleness is the global
  // banner's fact now, owner ruling 2026-08-31.)
  if (input.projectedOverHardCap) return resolveOverHardCapDecisionSentence(input);

  const dutchOpening = resolveDutchNoLimitOpening(input);
  if (dutchOpening !== null) return dutchOpening;

  // 3. Simulation mode would act. The banner + `Simulation mode` status chip
  // already name simulation on the Overview; this conclusion drops the
  // redundant "if simulation mode were off" tail so simulation is stated at
  // most twice. It stays hypothetical (`would`) — never implying PELS acted.
  if (input.dryRun && input.limitedCount > 0) return resolveSimulatedLimitingSentence(input);

  const batteries = input.dryRun ? [] : input.supplyingBatteries ?? [];

  // 4. Actively limiting. Pick the most-specific framing that honestly
  // describes why the limited devices are being held, after the batteries
  // already supplying power toward the same limit.
  if (input.limitedCount > 0) {
    const limiting = resolveLimitingDecisionSentence(input);
    return batteries.length > 0
      ? { text: `${formatBatterySupply(batteries)} to hold your limit. ${limiting.text}`, positive: limiting.positive }
      : limiting;
  }

  // 5. Resuming.
  if (input.resumingCount > 0) {
    return {
      text: `Bringing ${formatDevices(input.resumingCount)} back online. `
        + 'Power has stayed below the reduction threshold.',
      positive: true,
    };
  }

  // 6. Projected over budget.
  if (input.projectedOverBudget) {
    const period = `${capacityPeriodNoun(input.capacityPeriodMinutes)}’s`;
    return {
      text: `On pace to overshoot this ${period} energy budget.`,
      positive: false,
    };
  }

  return resolveIdleDecisionSentence(input);
};

const resolveDutchNoLimitSentence = (input: DecisionSentenceInput): DecisionSentenceResult => {
  const charging = input.chargingBatteryCount ?? 0;
  if (!input.dryRun && charging > 0) {
    return {
      text: charging === 1 ? '1 home battery is charging.' : `${charging} home batteries are charging.`,
      positive: true,
    };
  }
  if (input.jobs.state === 'uncounted') return { text: 'No limit to hold.', positive: false };
  const { priceFollowingCount: prices, smartTaskDeviceCount: tasks } = input.jobs;
  const jobs = [
    prices > 0 ? `Price-based control is on for ${formatDevices(prices)}.` : null,
    tasks > 0 ? `${formatDevices(tasks)} ${tasks === 1 ? 'has a smart task' : 'have smart tasks'}.` : null,
  ].filter((job): job is string => job !== null);
  if (jobs.length > 0) return { text: jobs.join(' '), positive: !input.dryRun };

  const nextStep = input.dutchSetupNextStep;
  if (nextStep === 'setup') return { text: 'Continue with Set up PELS.', positive: false };
  if (nextStep === 'goals') return { text: 'Choose what PELS does with your devices.', positive: false };
  // Setup's own offer, so the Overview and Limits name the fuse the same way.
  if (nextStep === 'fuse') return { text: MAIN_FUSE_OFFER, positive: false };
  return resolveNoLimitSentence(input.jobs);
};

const resolveNoLimitSentence = (counts: MainHomeJobs): { text: string; positive: boolean } => {
  // Uncounted names no jobs rather than claim none.
  if (counts.state === 'uncounted') return { text: 'No limit to hold.', positive: false };
  const prices = counts.priceFollowingCount;
  const tasks = counts.smartTaskDeviceCount;
  const jobs = [
    prices > 0 ? `${formatDevices(prices)} ${prices === 1 ? 'follows' : 'follow'} prices` : null,
    tasks > 0 ? `${formatDevices(tasks)} ${tasks === 1 ? 'has a smart task' : 'have smart tasks'}` : null,
  ].filter((job): job is string => job !== null);
  // Not positive with nothing to do: a fact, not reassurance.
  if (jobs.length === 0) return { text: 'No limit to hold.', positive: false };
  return { text: `No limit to hold. ${jobs.join(', and ')}.`, positive: true };
};

// ─── Anticipation subline (next cheap window) ────────────────────────────────
// Surfaces the cheapest upcoming hour beneath the energy section so the user
// can anticipate a good moment for high-load appliances. Returns `null` when
// no upcoming price data exists. Staleness gating is the caller's
// responsibility — `PlanHero` compares the latest price entry's `startsAtMs`
// against its own 6 h staleness window before invoking this helper. The caller also decides
// further suppression rules (e.g. when the chip rail already shows a
// `Price low` chip — avoid doubling up).
//
// The unit label is supplied by the caller so this helper stays
// scheme-agnostic (Nordpool øre vs Flow/Homey neutral units).

export type CheapestUpcomingHourInput = {
  hours: ReadonlyArray<{ startsAtMs: number; price: number }>;
  nowMs: number;
  // How far ahead to look. Defaults to 18h so "tonight" and "tomorrow morning"
  // are both eligible without dragging in next-week noise.
  horizonMs?: number;
  unitLabel: string;
  // Divisor to scale a raw per-hour price into the display unit (øre → kr ÷ 100),
  // matching the CostDisplay the smart-task and Budget price surfaces use, so
  // the Overview subline reads `0.32 kr/kWh` — the same unit as those adjacent
  // tabs — instead of a lone `32 øre/kWh`. Defaults to 1 (Flow/Homey neutral
  // units, which are already in display scale).
  divisor?: number;
  // Locale-formatted clock time renderer (`02:00`). Pulled out for testability
  // — the production caller passes the settings-UI locale formatter.
  formatClockTime: (timestampMs: number) => string;
};

const DEFAULT_HORIZON_MS = 18 * 60 * 60 * 1000;

const formatPriceForSubline = (displayPrice: number, unitLabel: string): string => {
  // Whole-number øre stay integer-friendly; everything else (the scaled
  // "kr/kWh" the caller now passes for Nordpool, or a Flow/Homey unit) gets two
  // decimals to match the standard pricing convention used across the rest of
  // the UI — "0.32 kr/kWh". Takes the already-rounded display price from
  // `toDisplayPrice` so the rendered number is definitionally the one hour
  // selection compared — and a negative price that rounds to zero prints
  // "0.00", never "-0.00" (both template coercion and toFixed drop the sign
  // of -0).
  if (unitLabel.toLowerCase().startsWith('øre')) {
    return `${displayPrice} ${unitLabel}`;
  }
  return unitLabel ? `${displayPrice.toFixed(2)} ${unitLabel}` : displayPrice.toFixed(2);
};

// Rounds a raw per-hour price to the precision the subline actually displays
// (whole øre, or two decimals for scaled kr / Flow units). Hour selection
// compares at this precision so a sub-display difference — e.g. the 1e-14 øre
// float residue Norgespris adjustment arithmetic leaves on an otherwise flat
// band — can never make a later hour beat an earlier one that renders the
// same price.
const toDisplayPrice = (
  price: number,
  unitLabel: string,
  divisor: number,
): number => {
  const scaled = price / divisor;
  if (unitLabel.toLowerCase().startsWith('øre')) {
    return Math.round(scaled);
  }
  return Number(scaled.toFixed(2));
};

export const formatCheapestUpcomingHour = (
  input: CheapestUpcomingHourInput,
): string | null => {
  const horizonMs = input.horizonMs ?? DEFAULT_HORIZON_MS;
  const windowEnd = input.nowMs + horizonMs;
  const upcoming = input.hours.filter((hour) => (
    hour.startsAtMs > input.nowMs && hour.startsAtMs <= windowEnd
  ));
  if (upcoming.length === 0) return null;
  const divisor = Math.max(1, input.divisor ?? 1);
  const cheapest = upcoming.reduce((best, hour) => {
    const hourPrice = toDisplayPrice(hour.price, input.unitLabel, divisor);
    const bestPrice = toDisplayPrice(best.price, input.unitLabel, divisor);
    if (hourPrice < bestPrice) return hour;
    if (hourPrice === bestPrice && hour.startsAtMs < best.startsAtMs) return hour;
    return best;
  });
  const clockText = input.formatClockTime(cheapest.startsAtMs);
  const displayPrice = toDisplayPrice(cheapest.price, input.unitLabel, divisor);
  const priceText = formatPriceForSubline(displayPrice, input.unitLabel);
  return `Cheapest hour ahead: ${clockText}, ${priceText}.`;
};
