import type { CapacityPeriodMinutes, GridImportCeiling, HardCapSource } from '../capacitySettings.js';
import type { DeviceOverviewSnapshot } from '../deviceOverview.js';
import type { DeviceStatus } from '../deviceStatus.js';
import type { SettingsUiHomeScope } from '../homeScopedRead.js';
import type { SilentMeterDirective } from '../meterOutage.js';

// One starved state, no cause bucket. The flat `capacity | budget` split was
// removed 2026-08-04: it was a momentary snapshot of whichever constraint bound
// on the last accumulation tick, so it flipped mid-hold, and every surface that
// branched on it (badge, widget chip, row copy, and the rescue gate) flipped with
// it. The granular `DeviceDiagnosticsStarvationCountingCause` — which does carry
// real diagnostic value — is unaffected and still reaches device detail and the
// `device_starvation_*` logs.
// `startedAtMs` was removed 2026-08-07: nothing in `lib/`, `setup/` or
// `packages/` ever read it. The surfaces that show a hold's age render
// `accumulatedMs` (the time actually spent starved), which is not the same
// quantity — an episode start says nothing about how much of it counted.
export type SettingsUiPlanDeviceStarvation = {
  isStarved: boolean;
  accumulatedMs: number;
};

/**
 * The limit binding this plan cycle: the lowest of the enabled capacity pace,
 * daily budget pace and grid import target, `null` when none is enabled. One
 * source, never a "both": the grid wins an exact tie, and capacity wins a near
 * tie with daily pacing (`resolveLimitBinding`, `lib/plan/planContext.ts`).
 */
export type SoftLimitSource = 'capacity' | 'daily' | 'grid' | null;

/**
 * NO `[key: string]: unknown` index signature — same reasoning as
 * `SettingsUiPlanDeviceSnapshot` below, which carries the full rationale. This
 * shape lost several fixture-only fields (`hardLimitKw`, a duplicate of
 * `hardCapLimitKw`; `powerKnown`) that only compiled because the signature
 * accepted anything.
 */
export type SettingsUiPlanMetaSnapshotBase = {
  /**
   * Always a number: a plan exists only behind the measurement gate, so the
   * cycle behind every snapshot carries a reading (on the one unmeasured
   * build — the fail-closed pass — it is the carried reading). Whether the
   * meter still confirms it is `powerIsMeasured`'s fact, and the figures
   * derived from the total exist only behind it. Staleness short of that is
   * not a plan-meta state at all; the power payload's own read carries it for
   * the banner.
   */
  totalKw: number;
  softLimitKw: number | null;
  capacitySoftLimitKw: number | null;
  /**
   * The whole-home grid import ceiling the plan held: the lower of the Grid
   * import limit and the Main fuse total, and which setting sets it, so a
   * reader names the right one. Off while neither is set.
   */
  gridImportCeiling: GridImportCeiling;
  gridImportTargetKw: number | null;
  /** `null` = no daily budget axis this cycle. Always emitted. */
  budgetPaceKw: number | null;
  projectedExemptKw: number | null;
  softLimitSource: SoftLimitSource;
  /**
   * The hard cap live control holds (`lib/power/heldCapacityLimit.ts`): the
   * configured target, scheduled tariff target, or followed monthly peak.
   * A plain number, never absent or null.
   */
  hardCapLimitKw: number;
  /** Which hard cap `hardCapLimitKw` is, so a reader can say why without comparing settings. */
  hardCapSource: HardCapSource;
  /** The owner's ordinary target, before the tariff calendar or monthly peak is applied. */
  configuredHardCapLimitKw: number;
  capacityPeriodMinutes: CapacityPeriodMinutes;
  /** Whether usedKWh covers the whole elapsed part of this capacity period. */
  capacityPeriodCoverageComplete: boolean;
  usedKWh: number;
  hourBudgetKWh: number;
  minutesRemaining: number;
  /** Genuinely absent until the hour has bucket data. */
  hourControlledKWh?: number;
  hourUncontrolledKWh?: number;
  /**
   * The meter evidence stamp this cycle planned against — always present (see
   * `totalKw`): the latest sample's own stamp, or, once the reading is judged
   * frozen, when it took its value. The no-readings banner ages the readings
   * fact instead, which moves back earlier, as soon as the reading is suspect.
   */
  lastPowerUpdateMs: number;
  /**
   * In Simulation mode, the capacity period as live control would have it:
   * energy so far and the house draw, less what PELS would be keeping off the
   * meter. `usedKWh` stays measured. Absent under live control.
   */
  withControlOn?: { usedKWh: number; drawKw: number };
};

/**
 * Where the capacity period lands if the current draw holds, resolved once by
 * the planner from its unrounded figures (`lib/plan/capacityPeriodProjection.ts`)
 * and read as is by the `pels_status` blob and the Overview hero, so the two
 * cannot disagree. In Simulation mode it follows the period as live control
 * would have it (`withControlOn`).
 *
 * `none`: Capacity limit is off, or the period's elapsed energy is only partly
 * observed, so there is no trajectory to judge.
 * `projected`: `projectedKWh` is the period's projected import (floored at
 * zero); `overHardCap` is whether it lands past the hard cap's period energy,
 * the one "above the peak demand target" verdict.
 */
export type CapacityPeriodProjection =
  | { kind: 'none' }
  | { kind: 'projected'; projectedKWh: number; overHardCap: boolean };

/**
 * The power-derived figures the hero draws, present ONLY when the cycle had a
 * measurement. On the one unmeasured cycle (the silent-meter fail-closed pass)
 * the wire carries the bare signal and no headroom or managed/background
 * split at all — never a stand-in number the view could compare or subtract
 * (owner ruling 2026-09-02). The view branches on the discriminant once, at
 * the hero's mount, and renders nothing computed when it is false.
 *
 * No `headroomKw`: the hero prints `totalKw` against a limit, so a headroom on
 * the wire would be a second truth nothing renders.
 */
export type SettingsUiPlanMetaMeasuredFields = {
  powerIsMeasured: true;
  controlledKw: number;
  uncontrolledKw: number;
  /** Where this capacity period is on pace to land, resolved once by the planner. */
  capacityPeriodProjection: CapacityPeriodProjection;
  /** The worst phase still breached with nothing left to limit on it; absent otherwise. */
  unrelievedPhase?: 'L1' | 'L2' | 'L3';
  /** The worst phase exporting past its target; absent otherwise. */
  exportPhase?: 'L1' | 'L2' | 'L3';
  /** PELS has asked a battery or an inverter to ease that export. */
  easingExport?: true;
  /**
   * The home is over its peak demand target's trajectory or its whole-home import
   * ceiling, and PELS has nothing left to turn down or wait for.
   */
  reliefExhausted?: true;
};

export type SettingsUiPlanMetaUnmeasuredFields = {
  powerIsMeasured: false;
  /** What the silent-meter pass did: limited every device, or left them as they are. */
  silentMeterDirective: SilentMeterDirective;
};

export type SettingsUiMeteredPlanMetaSnapshot = SettingsUiPlanMetaSnapshotBase
  & (SettingsUiPlanMetaMeasuredFields | SettingsUiPlanMetaUnmeasuredFields)
  & { operatingMode?: 'metered'; generation?: number };
/** The meta of a measured cycle: the only one a surface draws power figures from. */
export type SettingsUiMeasuredPlanMetaSnapshot = Extract<SettingsUiMeteredPlanMetaSnapshot, { powerIsMeasured: true }>;
export type SettingsUiPriceOnlyPlanMetaSnapshot = {
  operatingMode: 'price_only'; generation: number; powerIsMeasured: false;
} & { [K in keyof SettingsUiPlanMetaSnapshotBase | 'silentMeterDirective']?: never };
export type SettingsUiPlanMetaSnapshot = SettingsUiMeteredPlanMetaSnapshot | SettingsUiPriceOnlyPlanMetaSnapshot;

/**
 * A home battery on the overview, beyond its resolved card status: what it is
 * doing, for the hero line that names a battery holding the limit. `power` is
 * the battery's own reading, unsigned (the activity gives the direction).
 * `holdsLimit`: PELS holds it to hold the limit, it is available and it
 * reports supplying, the one case the hero names; resolved by the producer
 * (`lib/plan/batteryStatusReadModel.ts`).
 */
export type SettingsUiPlanHomeBattery = {
  activity: 'supplying' | 'selling' | 'charging' | 'own_mode' | 'waiting';
  power: { kind: 'observed'; kw: number } | { kind: 'absent' };
  holdsLimit: boolean;
  /**
   * In Simulation mode, the discharge PELS would hold it at to hold the limit,
   * kW; absent when it would not, and always under live control.
   */
  wouldSupplyKw?: number;
};

/**
 * NO `[key: string]: unknown` index signature, deliberately. It used to carry
 * one, and that made every field removal on this wire type unenforceable: a
 * consumer kept compiling against a field the producer no longer emits, so a
 * dead read survived a passing typecheck (the atomic-temperature-facet
 * migration left exactly such a read behind in `PlanOverview.tsx`). It also hid
 * the reverse — `carChargingState` travelled on the wire and was READ by the
 * EV card text while this contract never declared it. Every field the producer
 * emits is declared here; a new one is a deliberate edit, not an accident.
 * Resolved presentation plus measurements and identity cross this seam;
 * control axes stay with their runtime owners.
 */
export type SettingsUiPlanDeviceSnapshot = Pick<DeviceOverviewSnapshot,
  'controllable' | 'available' | 'isEvCharger' | 'stateOfCharge'
  | 'currentDrawKw'> & {
  status: DeviceStatus;
  /** The enrolled price job the planner actually decided for this device in Main price-only mode. */
  priceOnlyJob?: 'temperature' | 'task' | 'solar';
  id: string;
  name: string;
  budgetExempt?: boolean;
  boostActive: boolean;
  starvation?: SettingsUiPlanDeviceStarvation;
  /** Present on a home battery's card, and only there. */
  homeBattery?: SettingsUiPlanHomeBattery;
};

export type SettingsUiPlanDevice = SettingsUiPlanDeviceSnapshot;

export type SettingsUiPlanSnapshot = {
  generatedAtMs?: number;
  meta?: SettingsUiPlanMetaSnapshot;
  devices?: SettingsUiPlanDeviceSnapshot[];
  /**
   * The held-back devices the Overview's "Let it run now" chip may offer the
   * rescue on: task-free, with a known target, by the rule the rescue's preview
   * and create re-check against the live list (`selectRescuableDeviceIds`). It
   * rides the plan so an open Overview reads nothing extra per plan push. A
   * snapshot: a chip shown from it can still come back `not_rescuable` or
   * `no_target`. A meter area's plan lists none, since the rescue lane is the
   * Main home's.
   */
  rescuableDeviceIds: string[];
};

export type SettingsUiPlanPayload = {
  plan: SettingsUiPlanSnapshot | null;
  // Present only on a `?homeId=` read; absent keeps the whole-home payload
  // byte-identical. `unavailable` means `plan: null` carries NO information
  // about that home — it is the empty shape, not "this home has no plan".
  homeScope?: SettingsUiHomeScope;
};
