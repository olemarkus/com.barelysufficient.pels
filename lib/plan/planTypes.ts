import type { ChargerCurrentHandoff } from '../../packages/planner-types/src/chargerCurrentHandoff';
import type { BatteryPriceScheduleState } from '../../packages/contracts/src/batteryPriceSchedule';
import type { PhasePower } from './phase/phasePower';
import type { PhaseName } from '../../packages/planner-types/src/phaseFootprint';
import type { PlannedTargetCommand } from '../planContract/targetCommand';
import type { StepDownRetirement } from '../planContract/executionPlan';
import type { PlannedReleaseIntent } from '../planContract/releaseIntent';
import type {
  CapacityPeriodMinutes, GridImportCeiling, HardCapSource,
} from '../../packages/contracts/src/capacitySettings';
import type { CapacityPeriodProjection, SoftLimitSource } from '../../packages/contracts/src/settingsUi/plan';
import type { SilentMeterDirective } from '../../packages/contracts/src/meterOutage';
import type { DeviceReason } from '../../packages/shared-domain/src/planReasonSemantics';
import { isSteppedLoadSnapshot } from '../../packages/shared-domain/src/steppedLoadObservedState';
import { isTemperatureControlDevice } from '../../packages/shared-domain/src/temperatureDeviceKind';
import type { PlannedTemperatureState } from '../../packages/shared-domain/src/plannedTemperatureState';
import type {
  ManualTemperatureHold, PreparedModeTarget, PriceTargetShift,
} from '../../packages/planner-types/src/temperatureSetpoints';
import type {
  HeldChargeTarget,
  MeteredPlanInputKind,
  PlanInputDevice,
  PlanInputDeviceBase,
} from '../../packages/planner-types/src/planInputDevice';
import type {
  PlannedDeviceState,
  SteppedLoadProfile,
} from '../../packages/contracts/src/types';
export type ShedAction = 'turn_off' | 'set_temperature' | 'set_step';

/**
 * Where this cycle's shed decision leaves a device — the END STATE, not the
 * policy that picked it:
 *
 * - `binary_off` — off on its binary axis.
 * - `step` — parked at a step of its own ladder.
 * - `target_value` — at the setpoint the plan carries as `plannedTarget`, so
 *   that write is the whole of this device's contribution.
 *
 * Absent when the device is not shed this cycle. Resolved by the planner (see
 * `resolvePlannedShedTargetKind`) so consumers downstream never have to read
 * `shedAction` — a device's configured shed behaviour is a FLOOR, the deepest
 * the planner may go, so it is not something a consumer can correctly re-read
 * as this cycle's decision.
 */
export type PlannedShedTargetKind = 'binary_off' | 'step' | 'target_value';

/**
 * The other limited devices whose resumption lifts the stepped fairness hold.
 * The live card names this device's reported level separately.
 */
export type SteppedFairnessHold = { limitedDeviceCount: number };

import type { PendingTargetObservationSource, PendingTargetCommandStatus } from '../ports/pendingTargetCommand';
export type { PendingTargetObservationSource, PendingTargetCommandStatus } from '../ports/pendingTargetCommand';

export type PendingTargetCommandSummary = {
  desired: number;
  retryCount: number;
  nextRetryAtMs: number;
  status: PendingTargetCommandStatus;
  lastObservedValue?: unknown;
  lastObservedSource?: PendingTargetObservationSource;
};

export type { ShedBehavior } from '../../packages/planner-types/src/shedBehavior';

/**
 * Control-kind discriminant slices of the discriminated-types refactor.
 *
 * "Stepped load" is a yes/no capability = presence of a valid
 * `steppedLoadProfile`. `controlModel` is a producer-only setting carried on the
 * snapshot (`TargetDeviceSnapshot`) and is NOT a planner field — the planner
 * discriminates purely on profile presence. These intersection helpers pin the
 * profile (guaranteed present once the discriminant holds) to REQUIRED, without
 * changing the flat base types (`DevicePlanDevice` keeps every other field
 * optional). The narrowing happens only at the kind type-guards in
 * `lib/plan/planSteppedLoad.ts`; consumers that branch through a guard then read
 * the profile without optional-chaining or a null-assert.
 *
 * Field-level variant discrimination (moving fields off the base type so the
 * compiler forbids reading e.g. `currentTemperature` on a stepped device) is a
 * later slice and is deliberately NOT done here. `TargetDeviceSnapshot` is also
 * out of scope for this slice.
 */
export type SteppedLoadKind = {
  // The stepped guard's predicate is profile PRESENCE (`isSteppedLoadSnapshot`),
  // which proves the profile is there, so it is required on the narrowed shape.
  steppedLoadProfile: SteppedLoadProfile;
  /**
   * Producer-resolved EFFECTIVE step (`reportedStepId` ?? planning fallback) —
   * a fact about a step ladder, so it belongs on the variant that has one, and
   * REQUIRED for the same reason `steppedLoadProfile` is: the producer chain
   * (usable-ladder admission ⇒ lowest-active fallback ⇒ the effective step
   * always resolves) guarantees it for every stepped device. NOTE: the EV
   * target-power substitution can leave this naming a rung the CAPPED planner
   * profile lacks, so `getSteppedLoadStep(profile, selectedStepId)` membership
   * checks downstream are real domain questions, not presence hedges.
   */
  selectedStepId: string;
  /**
   * The draw the currently selected step is expected to pull — a fact about a
   * step ladder, so it belongs on the variant that has one, and REQUIRED for
   * the same reason `steppedLoadProfile` is. See the twin docblock on
   * `SteppedPlanInputKind` for why the producer always has an answer.
   */
  planningPowerKw: number;
};

/**
 * Non-stepped control-kind discriminant. The discriminant field
 * `steppedLoadProfile` is split across the two variants: the stepped variant
 * requires it (`SteppedLoadKind`), the non-stepped variant omits it. This makes
 * the compiler reject un-narrowed `device.steppedLoadProfile` reads on a
 * `DevicePlanDevice` / `PlanInputDevice` union — consumers must pass through the
 * `isSteppedLoadDevice` guard (or hold an already-narrowed `Stepped*` value)
 * before touching the profile.
 *
 * The non-stepped variant OMITS `steppedLoadProfile` entirely (rather than
 * `?: never`) so an un-narrowed read on the union is a hard compile error
 * (TS2339) — `?: never` would still type the read as `SteppedLoadProfile |
 * undefined` and silently permit it. It carries no other discriminant field, so
 * it stays `{}`-shaped (no index signature, so the base fields it is
 * intersected with survive); the discriminant is profile presence alone.
 */
export type NonSteppedLoadKind = Record<never, never>;

/**
 * Temperature field cluster (temperature-variant slice of the
 * discriminated-types refactor).
 *
 * ORTHOGONAL to the stepped axis (an air-treatment unit
 * can be both temperature- and stepped-controlled), so it is NOT a union member
 * alongside `Stepped|NonStepped`; it is the intersection the
 * `isTemperaturePlanDevice` type-guard (`lib/plan/planTemperatureDevice.ts`)
 * adds onto whichever stepped variant the device already is. The fields are
 * OMITTED from `DevicePlanDeviceBase`, so a `device.currentTarget` /
 * `.currentTemperature` read on a bare `DevicePlanDevice` is a hard compile
 * error (TS2339); consumers must pass through `isTemperaturePlanDevice` (or hold
 * an already-narrowed value) first.
 *
 * ALL THREE fields are REQUIRED on the narrowed shape. The observer admits the
 * temperature facet atomically — a finite sensor reading AND a finite exact
 * target snapshot, or no facet at all (`deviceType` flips to `'onoff'` and the
 * device leaves the temperature branch entirely) — so once the temperature
 * discriminant holds:
 *
 * - `currentTarget` is a plain `number`: the facet's target value, stamped by
 *   the producer at `toPlanDevice`. There is no transient-read `null` — a
 *   failed read removes the whole facet upstream, it never produces a partial
 *   temperature device.
 * - `currentTemperature` is a plain `number`: the facet's sensor reading,
 *   guaranteed alongside the target.
 * - `plannedTarget` is a plain `number`: the planner ALWAYS resolves a
 *   commanded setpoint for a temperature device (mode target, else the
 *   device's own current target as a no-op seed). "No decision this cycle"
 *   materializes as `plannedTarget === currentTarget`, which the executor's
 *   no-op fence skips — never as absence.
 *
 * Boost is NOT here and is not a temperature fact: the plan device carries one
 * kind-free `boostActive` decision on its base (`lib/plan/planBoost.ts`).
 */
// One definition, aliased rather than restated: the trio is the same fact the
// overview card renders, so a rename must not be able to drift between the two
// ends of the seam. It is defined under a consumer-neutral name in shared-domain
// (the lowest layer both sides may import) precisely so the planner's control
// cluster is not defined by a type named for the UI — read the ownership rules
// on `PlannedTemperatureState` before adding a field to either side.
export type TemperatureKind = PlannedTemperatureState;

/**
 * Binary-control field cluster (binary-variant slice of the discriminated-types
 * refactor).
 *
 * Like `TemperatureKind`, binary control is ORTHOGONAL to the stepped
 * axis (a stepped device also has an onoff control), so this is NOT a union
 * member; it is the intersection the `isBinaryPlanDevice` type-guard
 * (`lib/plan/planBinaryDevice.ts`) adds onto whichever stepped variant the
 * device is. `currentOn` is OMITTED from `DevicePlanDeviceBase`, so an
 * un-narrowed `device.currentOn` read is a hard compile error (TS2339);
 * consumers must pass through `isBinaryPlanDevice` first.
 *
 * `currentOn` is REQUIRED on the narrowed shape: a binary device's on-state is
 * always resolved to a concrete boolean by the producer. The guard's runtime
 * discriminant is producer-resolved `currentOn !== undefined`; transport
 * capability presence is resolved before this boundary.
 */
export type BinaryControlKind = {
  // The single public on/off truth for a binary device: a strict boolean the
  // producer resolves once (`resolveCurrentOn` — binary axis AND stepped-off fold,
  // no staleness gate). Consumers narrow via `isBinaryPlanDevice` and read this
  // directly; the on/off question is meaningful ONLY for binary devices, so there
  // is no kind-agnostic wrapper. The raw observed `binaryControl` no longer rides
  // on the plan kinds — it stays transport/observer-internal; the producer folds
  // it into `currentState`/`currentOn` once at `toPlanDevice`.
  currentOn: boolean;
};

/**
 * Power-axis field cluster: the output twin of `MeteredPlanInputKind`
 * (`packages/planner-types`) — read that docblock for what the field means and
 * when it is present. Like `BinaryControlKind` it is ORTHOGONAL to the stepped
 * axis, so it is the intersection the `isMeteredPlanDevice` type-guard
 * (`lib/plan/planMeteredDevice.ts`) adds onto whichever stepped variant the
 * device is. `currentDrawKw` is OMITTED from `DevicePlanDeviceBase`, so an
 * un-narrowed read is a hard compile error: a device without a power reading
 * cannot reach the power-limiting logic, and does not pretend to draw 0.
 */
export type MeteredKind = {
  currentDrawKw: number;
};

/**
 * The shape a producer builds BEFORE the four discriminant wrappers re-tie the
 * orthogonal clusters: the base plus all three probes, every cluster field a
 * plain optional. Named so a producer can fill one object and set the cluster
 * fields the device actually has, rather than spreading a literal per cluster
 * into a final one — the wrappers key on key PRESENCE, so an unset field and an
 * omitted one are the same to them.
 *
 * PRODUCER-SIDE ONLY. Two rules come with it, and neither is type-enforceable:
 *
 * 1. Never a consumer's parameter type. Every `DevicePlanDevice` is assignable
 *    to this, so a consumer typed on it reads `currentOn`, `plannedTarget`,
 *    `planningPowerKw` and the rest ungated as `T | undefined` — exactly the
 *    TS2339 the kind split exists to force.
 * 2. The only legal exit is through all three wrappers. A value of this type is
 *    assignable to `DevicePlanDevice`'s non-stepped member, so returning one
 *    directly compiles and ships an un-regrouped `steppedLoadProfile` — the
 *    stale-key survival the wrappers exist to strip.
 *
 * It does NOT loosen the cluster rule: a producer filling one of these still
 * writes each cluster as a unit (`satisfies SteppedLoadKind` /
 * `satisfies TemperatureKind`), because the optionals here prove nothing.
 */
export type LooseDevicePlanDevice = DevicePlanDeviceBase
  & MeteredDiscriminantProbe
  & BinaryControlDiscriminantProbe
  & TemperatureDiscriminantProbe
  & SteppedDiscriminantProbe;

export type SteppedPlanDevice = DevicePlanDeviceBase & SteppedLoadKind;
export type NonSteppedPlanDevice = DevicePlanDeviceBase & NonSteppedLoadKind;
/** The reason for a managed battery's current target or lack of control. */
export type StorageHold =
  | { kind: 'price_schedule'; state: BatteryPriceScheduleState; controlled: boolean }
  | { kind: 'none' }
  | { kind: 'power_limit_off' }
  /** `supplyKw`: the discharge PELS holds it at, kW (what it would supply, in simulation). */
  | { kind: 'relief'; supplyKw: number; exportPhase?: PhaseName }
  | { kind: 'charge_limit'; heldBackKw: number; exportPhase?: PhaseName }
  | { kind: 'plan_charge' }
  | { kind: 'plan_solar' }
  | { kind: 'plan_supply' }
  | { kind: 'plan_export' }
  | { kind: 'plan_wait' }
  | { kind: 'plan_hold_for_ev' }
  | { kind: 'cover_house' };

export type DevicePlanDevice = SteppedPlanDevice | NonSteppedPlanDevice;

/**
 * A "might be stepped" device probe: the stepped discriminant
 * (`steppedLoadProfile` presence) as a plain optional. Used by step helpers that
 * accept a device before it is narrowed through `isSteppedLoadDevice`, and by
 * `withSteppedDiscriminant` to re-tie the discriminant.
 */
export type SteppedDiscriminantProbe = {
  steppedLoadProfile?: SteppedLoadProfile;
  selectedStepId?: string;
  planningPowerKw?: number;
};

/**
 * The stepped cluster as a UNIT: either both fields or neither. This is what
 * makes `SteppedLoadKind.planningPowerKw` being required mean something.
 *
 * With the probe alone, a producer could hand `withSteppedDiscriminant` a bare
 * `steppedLoadProfile` and no power, and it type-checked — the returned object
 * satisfied the NON-stepped member of the result union, so nothing ever
 * required the number. Verified by deleting the field from `toPlanDevice`: tsc
 * stayed silent. That is precisely the "compiles clean, reads `undefined`"
 * shape this whole change exists to remove.
 *
 * Producers build the trio as a unit, so supplying a profile without its step
 * or its planning power is a compile error at the producer, where the ladder
 * invariant actually lives. Two spellings, same guarantee: a conditional that
 * returns this type or `{}` (`toPlanDevice`), or one
 * literal `satisfies SteppedLoadKind` written onto an already-narrowed loose
 * device (`buildBasePlanDevice`).
 */
export type SteppedClusterFields =
  | SteppedLoadKind
  // NOT `Record<never, never>`: `{}` accepts every object, so the union never
  // discriminated and a half-cluster type-checked against it. Forbidding every
  // field on the empty member is what makes "profile without its step or its
  // power" a compile error at the producer.
  | { steppedLoadProfile?: never; selectedStepId?: never; planningPowerKw?: never };

/**
 * Rebuild a discriminated plan device from a loose bag whose `steppedLoadProfile`
 * is still a plain optional (e.g. the result of a `{ ...current, ...updates }`
 * merge, or a `...snapshot` spread). Strips the discriminant field off the base
 * and re-attaches it as a single variant-shaped result
 * (`SteppedLoadKind | NonSteppedLoadKind`), so the result lands cleanly in one
 * union member.
 *
 * Stripping is essential: an object spread can never *remove* a key, so a stale
 * `steppedLoadProfile` would otherwise survive onto a non-stepped result. The
 * runtime predicate is `isSteppedLoadSnapshot` — the same one `isSteppedLoadDevice`
 * delegates to, so the regrouper and the guard cannot drift; anything it rejects
 * resolves to the non-stepped discriminant, which omits the whole stepped cluster
 * (`steppedLoadProfile` and its `planningPowerKw`) entirely.
 */
export function withSteppedDiscriminant<TBase extends object>(
  loose: TBase & SteppedDiscriminantProbe,
):
  | (Omit<TBase, keyof SteppedDiscriminantProbe> & SteppedLoadKind)
  | (Omit<TBase, keyof SteppedDiscriminantProbe> & NonSteppedLoadKind) {
  // The discriminant stays the shared profile-presence predicate ALONE. It is
  // tempting to require the whole cluster here — but this helper cannot be the
  // enforcement point, and trying makes it dangerous: its result type is a union
  // whose non-stepped member accepts anything, so a half-cluster type-checks
  // either way, and refusing one at runtime would silently un-step a device
  // instead of failing loudly. Enforcement belongs at the producers, which build
  // the trio as a unit — see `SteppedClusterFields`.
  if (isSteppedLoadSnapshot(loose)) {
    // The cast here is the seam's honest shape: the probe types the fields as
    // independent optionals, so nothing here PROVES they co-vary. Making the
    // parameter a co-presence union does prove it, but the resulting errors at
    // the call sites are unreadable (`Omit` chains over intersections resolve
    // to "two different types with this name exist"), which buys enforcement at
    // the cost of anyone being able to act on it. Enforcement lives at the
    // producers instead: each builds the trio as a unit, through
    // `SteppedClusterFields` or `satisfies SteppedLoadKind`, where a partial
    // cluster is a plain, local compile error. The
    // object itself is returned as is — a stepped device keeps every field
    // (see `withBinaryDiscriminant` on why a copy here is not free).
    return loose;
  }
  if (!('steppedLoadProfile' in loose) && !('selectedStepId' in loose) && !('planningPowerKw' in loose)) {
    return loose;
  }
  const {
    steppedLoadProfile: _stripped,
    selectedStepId: _strippedSelectedStep,
    planningPowerKw: _strippedPlanningPower,
    ...base
  } = loose;
  return { ...base };
}

/**
 * Temperature field cluster as plain independent optionals: the "might be
 * temperature" loose shape a construction/merge site carries before the cluster
 * is regrouped onto the orthogonal `TemperatureKind` intersection. Used by
 * `withTemperatureDiscriminant`.
 */
export type TemperatureDiscriminantProbe = {
  currentTarget?: number;
  currentTemperature?: number;
  plannedTarget?: number;
};

/**
 * Regroup the temperature field cluster off a loose bag (whose temperature
 * fields are independent optionals on the base, e.g. the result of a
 * `{ ...current, ...updates }` merge or a `...snapshot` spread) onto the
 * orthogonal `TemperatureKind` intersection — or strip it entirely when the
 * device is not a temperature device.
 *
 * DISCRIMINATED like `withBinaryDiscriminant`: the runtime predicate is the
 * browser-safe `isTemperatureControlDevice` (`deviceType === 'temperature'`) —
 * the exact predicate `isTemperaturePlanDevice` delegates to, so the regrouper
 * and the guard cannot drift. The transport co-produces `deviceType` with the
 * atomic temperature facet (both set together, both removed together), so for a
 * temperature device the full trio is present on the loose bag by producer
 * invariant; for anything else the fields are stripped so a stale cluster a
 * spread dragged in cannot survive onto a non-temperature result.
 *
 * The cast mirrors `withSteppedDiscriminant`'s: the probe types the fields as
 * independent optionals, so nothing HERE proves the trio co-varies — that proof
 * lives at the producers, which build the cluster as a unit with one literal
 * `satisfies TemperatureKind`, where a partial trio is a plain, local compile
 * error.
 */
export function withTemperatureDiscriminant<TBase extends object>(
  loose: TBase & TemperatureDiscriminantProbe,
):
  | (Omit<TBase, keyof TemperatureDiscriminantProbe> & TemperatureKind)
  | Omit<TBase, keyof TemperatureDiscriminantProbe> {
  // A temperature device keeps its cluster, and a non-temperature object that
  // carries none of it has nothing to strip: both are returned as is (see
  // `withBinaryDiscriminant` on why a copy here is not free).
  if (isTemperatureControlDevice(loose)) {
    return loose;
  }
  if (!('currentTarget' in loose) && !('currentTemperature' in loose) && !('plannedTarget' in loose)) {
    return loose;
  }
  const { currentTarget: _t, currentTemperature: _c, plannedTarget: _p, ...base } = loose;
  return { ...base };
}

/**
 * Binary-control field as a plain optional: the "might be binary" loose shape a
 * construction/merge site carries before the field is regrouped onto the
 * orthogonal `BinaryControlKind` intersection. Used by `withBinaryDiscriminant`.
 */
export type BinaryControlDiscriminantProbe = {
  binaryControl?: { on: boolean };
  currentOn?: boolean;
};

/**
 * Regroup the binary-control field off a loose bag onto a single
 * `BinaryControlKind` intersection — or omit it when the device is non-binary.
 *
 * Like the temperature and stepped regroupers, this DISCRIMINATES rather than
 * always re-attaching: the discriminant is the producer-resolved `currentOn`
 * alone (`resolveCurrentOn` runs once at `toPlanDevice`), so a device with no
 * binary axis this cycle is regrouped WITHOUT the cluster — and so is a loose
 * bag carrying only the RAW `binaryControl`, which means it skipped its
 * producer. The regrouper deliberately does not re-resolve the on-state from
 * raw evidence; resolution belongs to the producer.
 *
 * Stripping is essential either way: an object spread can never remove a key,
 * so the raw `binaryControl` (transport/observer-internal) would otherwise
 * survive onto the plan kinds.
 */
export function withBinaryDiscriminant<TBase>(
  loose: TBase & BinaryControlDiscriminantProbe,
):
  | (Omit<TBase, keyof BinaryControlDiscriminantProbe> & BinaryControlKind)
  | Omit<TBase, keyof BinaryControlDiscriminantProbe> {
  // Nothing to strip: the object already has the shape the return type names,
  // so it is returned as is. These three wrappers used to copy every device they
  // were handed — a full copy per wrapper per device per plan build, 11% of the
  // build's allocation — for a regrouping that is type-level only. The checks
  // are on KEY presence, not value: a probe key present with `undefined` is
  // still stripped, exactly as the copy path below removes it, so the key set a
  // consumer sees (`'currentOn' in dev`) is the same either way.
  // Read once, as a local: this wrapper is where the cluster is keyed on the
  // resolved boolean, so the test lives here and consumers ask
  // `isBinaryPlanDevice` instead (`scripts/check-device-kind-vocab.mjs`).
  const { currentOn } = loose;
  if (!('binaryControl' in loose) && (!('currentOn' in loose) || currentOn !== undefined)) {
    return loose;
  }
  const { binaryControl: _strippedBinaryControl, currentOn: _strippedCurrentOn, ...base } = loose;
  // The discriminant is the producer-resolved `currentOn` ALONE: the producer
  // resolves the strict boolean once (`resolveCurrentOn` at `toPlanDevice` /
  // the fixture builders' mirror), so a bag carrying only the raw
  // `binaryControl` has skipped its producer and is regrouped WITHOUT the
  // cluster rather than re-resolved here. The raw `binaryControl` is still
  // STRIPPED off the result either way (it stays transport/observer-internal
  // and a spread can never remove a key).
  if (currentOn !== undefined) {
    return { ...base, currentOn };
  }
  return { ...base };
}

/**
 * The power-axis field as a plain optional: the "might be metered" loose shape a
 * construction/merge site carries before the field is regrouped onto the
 * orthogonal `MeteredKind` intersection. Used by `withMeteredDiscriminant`.
 */
export type MeteredDiscriminantProbe = {
  currentDrawKw?: number;
};

/**
 * Regroup the power-axis field off a loose bag onto the `MeteredKind`
 * intersection. A type regroup only: like the other regroupers it keys on the
 * producer-resolved field alone, and its one producer (`buildBasePlanDevice`)
 * writes `currentDrawKw` only for a device with a real reading, so there is
 * never a key present with `undefined` to strip.
 */
export function withMeteredDiscriminant<TBase>(
  loose: TBase & MeteredDiscriminantProbe,
):
  | (Omit<TBase, keyof MeteredDiscriminantProbe> & MeteredKind)
  | Omit<TBase, keyof MeteredDiscriminantProbe> {
  return loose;
}

export type SteppedPlanInputDevice = PlanInputDeviceBase & SteppedLoadKind;

/**
 * The input facts a plan device carries unchanged from its `PlanInputDevice`,
 * each with its contract and docblock on the input. Copied by the one producer
 * (`buildBasePlanDevice`); no later stage rewrites them.
 *
 * Why the output carries them, where the input docs do not say:
 * - `deviceType` and `isEvCharger` ride flat so the `isTemperaturePlanDevice`
 *   guard's runtime predicate (`deviceType === 'temperature'`) reads
 *   identically on the output as on the input, and so the settings-overview
 *   read model forwards identity rather than re-deriving it from whether a
 *   plug-state reading existed.
 * - `isBatteryOrSolar`: never a load the shed/restore lanes command. The
 *   overview shows a managed battery with its own card, never a solar device.
 * - `commandableNow` MUST be carried. It was optional through the dual-read
 *   transition, and the consequence was concrete: the plan device does not
 *   carry `evChargingState`, so every plan-device `isCommandableNow` call fell
 *   into the raw-field fallback, found nothing, and returned "charger state
 *   unknown" — leaving `hasStableBinaryReleaseActuation` dead in production.
 * - `control` is what PELS is permitted to do with this device
 *   (`DeviceControlPosture`), so the planner's decision and the executor's
 *   actuation read one answer. Read the member that matches the question:
 *   `managed` for whether PELS may touch the device at all, `commandAuthority`
 *   for whether it may command it this cycle. They were a single
 *   `controllable` boolean until the split, which is why "managed but not
 *   power-limited" was indistinguishable from "ignore this device".
 * - `surplusOnly` and `surplusTracking`: the `shedDecisions.surplusOnlyByDevice`
 *   stamp is built from the INPUT devices; these copies ride the plan for the
 *   readers that have only the plan — the reason-pair validator, which pairs
 *   `awaiting_solar_surplus` with the posture that earned it, and the settings UI.
 * - `externalOffHoldActive`: the planner makes the device inactive and never
 *   asks why it is off.
 * - `available` means "not known to be unavailable": the transport resolves a
 *   non-boolean read OPTIMISTICALLY to `true` (`managerHelpers.getIsAvailable`),
 *   and every reader spells it `!== false`. That optimism is the capacity-UNSAFE
 *   direction (`planHeadroomDevice` zeroes headroom only on
 *   `available === false`, so an unreadable device stays sheddable and its
 *   expected relief may never materialize). Do not read it as proof Homey said yes.
 * - `residualKw` is read by `lib/plan/planRemainingSheddableLoad.ts` and
 *   `lib/plan/restore/accounting.ts` after the flat plan-cycle gates.
 * - There is intentionally no device-observation freshness field: the plan
 *   trusts the producer-resolved `currentOn`/`currentState`. Nothing anywhere
 *   ages a device observation out — a Homey driver only republishes a
 *   capability on value CHANGE, so silence means "unchanged", not "unknown".
 *
 * Deliberately NOT carried:
 * - `confirmedNotDrawing`: an input to the one boost decision
 *   (`resolveBoostActive`), and that decision's result — `boostActive` — is what
 *   the plan carries. Propagating the evidence as well is how the restore path
 *   came to re-ask the same question with its own answer.
 * - `stepPowerCalibration`: the planner prices every rung at its nameplate
 *   (`resolveStepChangeKw`) and does not read the learned figure. Smart tasks
 *   read it off `PlanInputDevice`, which is where it stays.
 * - The boost configs and `stateOfCharge`: a boost threshold is configuration
 *   and a battery level is an observation. The plan carries the DECISION they
 *   produced (`boostActive`), resolved once by the producer. The battery level
 *   reaches the settings UI from the seam that owns it
 *   (`PlanServiceDeps.observed`); the configured
 *   thresholds never cross the plan wire at all.
 * - The start-policy settings: the DECISION travels (`startPolicyHoldActive`).
 * - The charge target (`chargeTargetHold`) and its smart-task lift: the DECISION
 *   travels (`chargeTargetHeld`).
 */
type CarriedInputKey =
  | 'id' | 'name' | 'deviceType' | 'isEvCharger' | 'isBatteryOrSolar' | 'currentState'
  | 'reportedStepId' | 'previousStepId' | 'lastStepCommandIssuedAt'
  | 'nextStepCommandRetryAtMs' | 'stepCommandStatus' | 'controlAdapter'
  | 'commandableNow' | 'commandabilityReason' | 'objectiveKind' | 'hasStandingDemand'
  | 'priority' | 'expectedPowerSource' | 'control' | 'budgetExempt' | 'available'
  | 'maximumStepId' | 'maximumStepPowerW' | 'surplusOnly' | 'surplusTracking' | 'externalOffHoldActive'
  | 'targetPowerClaimNeeded' | 'residualKw' | 'chargerCurrentHandoff' | 'stepUpSparePowerOnly'
  | 'phaseFootprint' | 'binarySwitchGeneration' | 'lastResort' | 'usesAvailablePower';

type DevicePlanDeviceBase = Pick<PlanInputDeviceBase, CarriedInputKey> & {
  /** Non-safety writes in this decision depend on a thermal goal staying in control. */
  temperatureGoalControl?: 'standing' | 'borrowed';
  /** A measured physical shed made under standing device authority. */
  independentCapacityReduction?: true;
  admittedChargerCurrentHandoff?: ChargerCurrentHandoff;
  lastResortCommand?: 'off' | 'on';
  lastResortOwnedOffAtMs?: number;
  relayShedDecision?: import('../planContract/executionPlan').RelayShedDecision;
  /** This member's own switch decision, independent of the installation's current. */
  chargingInstallationSwitch?: import('../planContract/executionPlan').PlannedBinaryCommand;
  // Why PELS holds a home battery this cycle (`StorageHold`). `none` while it
  // runs its own mode, and on every device that is not a battery. Stamped by
  // the storage stages (`attachStorageDecisions`).
  storageHold: StorageHold;
  // `binaryControl` is split off onto the orthogonal `BinaryControlKind` cluster;
  // reach it through the `isBinaryPlanDevice` guard (`lib/plan/planBinaryDevice.ts`).
  // Present iff the producer resolved a binary `currentOn` value.
  plannedState: PlannedDeviceState;
  // `currentTarget`, `currentTemperature`, and `plannedTarget` (planner output)
  // are split off onto the orthogonal `TemperatureKind` cluster; reach them
  // through the `isTemperaturePlanDevice` guard
  // (`lib/plan/planTemperatureDevice.ts`). The boost configs and readings are
  // off the plan device entirely — it carries the resolved `boostActive`
  // decision and nothing behind it.
  // `selectedStepId` is NOT here: it is a fact about a step ladder and lives on
  // `SteppedLoadKind`, reached through `isSteppedLoadDevice`.
  /**
   * The step this cycle decided the device should be on: the keep rung capped by
   * boost and the surplus ceiling, revised by the restore and hold stages. The
   * one field for that decision — the executor and its step feedback read it.
   */
  desiredStepId?: string;
  /** The step the device was last commanded to, as the plan input reported it. */
  lastDesiredStepId?: string;
  stepDownToRetire?: StepDownRetirement;
  // One-shot intent emitted by deferred-objective admission when a cap-off device's smart task
  // transitions out of a plannable status (or the device is in an idle bucket). Binary-controlled
  // devices map to 'binary_restore'/'binary_release' and use the dedicated binary executor path;
  // everything else maps to 'shed_release' with its resolved posture, gated by
  // observed-state idempotency at execution.
  deferredReleaseIntent?: PlannedReleaseIntent;
  /** Draw when running, in kW. REQUIRED — see the twin docblock on `PlanInputDevice`. */
  expectedPowerKw: number;
  // `planningPowerKw` is NOT here: it is a stepped-ladder fact and lives on
  // `SteppedLoadKind`, reached through `isSteppedLoadDevice`.
  // `currentDrawKw` is split off onto the orthogonal `MeteredKind` cluster;
  // reach it through the `isMeteredPlanDevice` guard (`lib/plan/planMeteredDevice.ts`).
  // Present iff the device has a real per-device power reading this cycle.
  // Formal planner decision contract. UI/log text must be rendered from this structured reason.
  reason: DeviceReason;
  /**
   * Is the "Only PELS starts this device" policy holding this device off THIS
   * CYCLE — the owner opted in and no smart task is driving it. Producer-resolved
   * by `isStartPolicyHeldDevice` and stamped once in `buildBasePlanDevice`,
   * exactly as `externalOffHoldActive` below forwards its own standing posture.
   *
   * The DECISION travels, not the setting. The policy in force
   * (`startPolicyInForce`) stays on the plan input, where the shed record reads
   * it to keep a baseline-off shed out of the ones PELS undoes
   * (`ShedDecisions.recordPlannedShed`, `releaseAbandonedSurplusPosture`), and
   * the owner's stored `startPolicy` beside it for the one question that needs
   * the setting: did the owner withdraw it. Carrying the raw enum here instead made
   * both output-side readers re-derive the hold from half its terms — they could
   * not see the smart-task lift, so a task's planned hour never started a device
   * the hold had already taken off.
   *
   * The two readers:
   *
   * - `getInactiveReason` (`lib/plan/restore/devices.ts`) flips a held device to
   *   `inactive` once it is observed off, which is what makes its card read `Off`
   *   rather than `Limited — Waiting to resume`.
   * - `resolveEligibleForStarvation` (`lib/plan/planDiagnostics.ts`) excludes it,
   *   the way it already excludes `externalOffHold`: a standing baseline-off
   *   posture holds the device below target forever, so a latched starvation
   *   episode could never clear.
   *
   * Both are questions about the device's POSTURE that only the plan output can
   * answer, and neither can be derived from the reason code: they run before
   * reason normalization has stamped one.
   */
  startPolicyHoldActive?: true;
  /**
   * The charge target holding this device off THIS CYCLE, if one is: the car is
   * at its target, or the charger waits for a battery level its owner wants
   * before charging, and no smart task is driving it. Stamped once in
   * `buildBasePlanDevice` from `resolveHeldChargeTarget`
   * (`lib/plan/shedding/chargeTargetHold.ts`), the twin of
   * `startPolicyHoldActive` above: the DECISION travels, never the setting or
   * the level. It carries the held target rather than a bare flag because its
   * one output-side reader, `getInactiveReason`, names the target in the reason
   * it writes once the charger is off. Absent when nothing holds.
   */
  chargeTargetHeld?: HeldChargeTarget;
  /** This cycle keeps the charger off because its identified car has no permitted charging level. */
  carCurrentRangeHeld?: true;
  /**
   * The device's own smart task holds it off THIS CYCLE: it released this hour,
   * typically for a cheaper one (`PlanInputDevice.deferredHold`). Stamped once in
   * `buildBasePlanDevice`, whatever else holds the device, so the one output-side
   * reader can tell whose hold explains an off device: `getInactiveReason` leaves
   * such a device shed under its task, with the task's reason, rather than
   * parking it `inactive` with the start policy's.
   */
  deferredHoldActive?: true;
  /** The task is waiting to replan. Only independent limiting decisions can command the device. */
  waitingForTaskPlan?: true;
  /**
   * This cycle's reduction is NOT capacity pressure: "Only PELS starts this
   * device", a smart task's deferred hour, a solar hold, or a keep step lowered
   * solely by its solar-tracking ceiling, with no fresh capacity reason. A device
   * capacity also took down is pressure and does not carry it. Stamped initially
   * in `buildBasePlanDevice`, from the same predicates the keep-invariant exclusion
   * reads (`planDevices.ts`); final keep fairness clears it if that rule lowers the
   * device further after restore admission.
   *
   * Read by the two other readers of the stepped fairness invariant, so all
   * three answer alike: `countShedDevices` (`lib/plan/restore/coordination.ts`,
   * which runs before reason normalization, so it cannot key on a reason code)
   * and the executor's `hasExecutableShedDevices`. Non-capacity holds may not
   * clamp unrelated stepped loads, and their reductions must not stamp capacity
   * actuation clocks used by shared recovery timing and admission.
   *
   * Distinct from `startPolicyHoldActive` above, which answers "is the policy
   * holding this device" whatever capacity does — the question for starvation
   * and the `inactive` reason, where a device the hold keeps off is not waiting
   * for power even when capacity also wanted it off.
   */
  nonCapacityHoldShed?: true;
  /**
   * The stepped fairness rule keeps this device at its lowest active step while
   * other devices are limited. Stamped from the final plan by
   * `stampSteppedFairnessHolds` (`planSteppedFairnessHold.ts`); absent when the
   * rule does not hold it. Presentation only: the card states it for as long as
   * it is true, whatever reason the cycle wrote.
   */
  steppedFairnessHold?: SteppedFairnessHold;
  /**
   * A running stepped device PELS put below its top step waits there for room to
   * step up, its reason the plain `keep` or `insufficientHeadroom`. Stamped from the
   * final plan by `stampSteppedStepUpHolds` (`planSteppedStepUpHold.ts`), after the
   * fairness hold, which it joins on a device settled at the held step; absent
   * otherwise. Presentation only: the card reads the device as held (`Limited · Low`,
   * with `Waiting to increase` or the fairness line).
   */
  steppedStepUpHold?: true;
  /**
   * The device's boost decision this cycle, and the planner's whole boost
   * vocabulary. REQUIRED: `resolveBoostActive` (`lib/plan/planBoost.ts`) answers
   * it for every device from the producer's two kind-free bits plus the runnable
   * gate, so absence is never a state — it would only ever be a fixture that
   * forgot, read by a consumer as "not boosting".
   *
   * There are no per-axis twins any more, here or on the wire. `temperatureBoostActive`
   * and `evBoostActive` used to ride beside this bit; nothing in the planner
   * could tell them apart (every decision site read the OR), and the settings
   * snapshot could not answer "which axis" correctly either — it guessed from
   * which observer seams happened to return a value. Naming the axis is a copy
   * concern, so the view names it, from the device's own facets.
   */
  boostActive: boolean;
  // Producer-resolved: `true` when a surplus-absorb lift is the binding cause of this
  // cycle's planned target (raised the setpoint to self-consume solar, not overridden by a
  // deadline floor). Drives the device card's "Raised to use your solar power" reason line.
  surplusAbsorbActive?: boolean;
  /**
   * Producer-resolved: how this hour's price level moved the planned target, when the kept
   * setpoint is what the plan commands. `none` for every other device and outcome, a surplus
   * lift included. Drives the card's "Raised while power is cheap" reason line.
   */
  priceTargetShift: PriceTargetShift;
  /**
   * Producer-resolved: a temperature override is in force on the device, whether the plan
   * keeps it there or limits it below. `false` otherwise, absent on a device with no
   * temperature target. Drives the card's Override chip.
   */
  temporaryTemperatureActive?: boolean;
  /** The outside setpoint PELS is keeping, including when power limiting takes precedence. */
  manualTemperatureHold?: ManualTemperatureHold;
  modePreparation?: PreparedModeTarget;
  // Forwarded flat from `PlanInputDevice.reservesStartupPower` (see its doc block): this device
  // may hold back its lowest-active-step power from lower-priority devices' admission until it
  // has started. Read only by `lib/plan/admission/headroomReserve.ts`.
  reservesStartupPower?: true;
  binaryCommandPending: boolean;
  // The shed triple, materialized as a unit by `materializeShedSnapshotFields`
  // (`lib/plan/planActionMaterialization.ts`) at both producers
  // (`lib/plan/planDevicesBase.ts`, `lib/plan/restore/marking.ts`), so in
  // practice all three are always present together. They stay optional anyway:
  // every consumer gates on `typeof x === 'number'` / a `shedAction` equality,
  // so `undefined` and `null` are indistinguishable here and requiring them
  // would delete no branch — and requiring only one of the three would make the
  // triple less coherent, not more. Tighten all three together or not at all.
  shedAction?: ShedAction;
  shedTemperature?: number | null;
  releaseShedStepId?: string | null;
  /**
   * The step THIS cycle's shed decision parks a stepped device at — the rung the
   * shedding planner priced the shed at (`SheddingPlan.shedStepTargets`), or the
   * configured behaviour's floor when no rung was chosen.
   *
   * Planner bookkeeping, and the input `resolvePlannedShedTargetKind` needs to
   * tell a `turn_off` device left running at an intermediate rung (`step`) from
   * one taken to its off step (`binary_off`). Absent means "this cycle's shed
   * was not decided with a step", which is exactly the state of a device a LATER
   * stage flipped to `shed` (a rejected restore) — its `desiredStepId` was
   * resolved on the keep path and says nothing about a shed destination, which
   * is why this field exists instead of reading that one.
   *
   * Executor code reads `plannedShedTargetKind` and `desiredStepId`, not this.
   */
  plannedShedStepId?: string;
  /**
   * This cycle's shed END STATE — see `PlannedShedTargetKind`. Stamped once, by
   * `finalizePlanDevices`, from the device's FINAL `plannedState` + shed
   * triple: the restore, swap, and hold stages each revise `plannedState`
   * through their own paths, so anything derived earlier would go stale at the
   * next revision.
   *
   * It is what consumers outside the planner read instead of `shedAction`. The
   * `step` rung is deliberately NOT carried here: the executor resolves its own
   * command step (transition step ?? planned step), which can differ from
   * `desiredStepId`, and pairs it with this kind.
   */
  plannedShedTargetKind?: PlannedShedTargetKind;
  /** The axes delegated to this device by a price-only decision. */
  priceOnlyControl?: 'temperature' | 'task' | 'solar' | 'shared_current' | 'start_policy';
  /** The resolved target command, present only when this plan drives the temperature axis. */
  targetCommand?: PlannedTargetCommand;
  pendingTargetCommand?: PendingTargetCommandSummary;
};

/**
 * The fields every plan meta carries, measured or not: the limits the cycle
 * was decided against, the hour's energy bookkeeping, the guard's shortfall
 * state, and the reading's stamp.
 *
 * REQUIRED means the producer always writes it. `buildPlanMeta` copies most of
 * this straight off `PlanContext`, where these are already non-optional — so
 * an optional here was the guarantee being discarded one layer below the wire,
 * and the wire then discarded it again. A consumer that hedges on one of these
 * is defending against a state the planner cannot produce.
 *
 * OPTIONAL is reserved for genuine absence, and each one below says why.
 */
export type PlanMetaBase = {
  /**
   * The meter total behind this cycle. A plan exists only behind the
   * measurement gate, so a reading always exists — on the one unmeasured build
   * it is the CARRIED reading. What the number cannot say is whether the meter
   * still confirms it; that is `powerIsMeasured`'s job, and every figure
   * derived from this total lives behind that flag (`PlanMeasuredMetaFields`).
   */
  totalKw: number;
  softLimitKw: number | null;
  capacitySoftLimitKw: number | null;
  /** The whole-home grid import ceiling this cycle held, and which setting set it. */
  gridImportCeiling: GridImportCeiling;
  gridImportTargetKw: number | null;
  // `null` = no daily budget configured. Always written (`?? null`).
  dailySoftLimitKw: number | null;
  budgetPaceKw: number | null;
  projectedExemptKw: number | null;
  // One binding source (`SoftLimitSource`, shared with the wire), and no
  // `'both'`: `resolveLimitBinding` (`planContext.ts`) binds to `'grid'` on
  // an exact tie with the grid target, and `'capacity'` when the capacity and
  // daily paces coincide within `SOFT_LIMIT_EPSILON` — never a "they meet
  // here" state. A `'both'` member was once declared here and on the wire with
  // nothing able to produce it, which bought a dead branch in every consumer
  // that switched on it.
  softLimitSource: SoftLimitSource;
  capacityShortfall: boolean;
  // Always written, by both meta writers (`buildPlanMetaBase`). `null` when
  // Capacity limit is off: with no capacity period in force there is no
  // hard-cap breach to project, so no threshold exists
  // (`resolveShortfallThresholdKw`, its one owner).
  shortfallBudgetThresholdKw: number | null;
  // The held hard cap (`HeldPowerLimitSettings.limitKw`, `lib/power/heldCapacityLimit.ts`):
  // The configured target, scheduled tariff target, or followed monthly peak.
  // A plain required `number` passed straight through.
  hardCapLimitKw: number;
  /** Which hard cap `hardCapLimitKw` is; the softLimitSource precedent (`docs/architecture.md`). */
  hardCapSource: HardCapSource;
  /** The owner's ordinary target (`HeldPowerLimitSettings.configuredLimitKw`). */
  configuredHardCapLimitKw: number;
  capacityPeriodMinutes: CapacityPeriodMinutes;
  /** False while a 15-minute period's elapsed energy is only partially observed. */
  capacityPeriodCoverageComplete: boolean;
  hourlyBudgetExhausted: boolean;
  /** Whole-clock-hour usage retained for the legacy Insights capability. */
  hourUsedKWh: number;
  usedKWh: number;
  budgetKWh: number;
  capacityLimitKw: number;
  minutesRemaining: number;
  // Genuinely absent when the hour has no bucket data yet
  // (`resolveHourlyUsageSplit` returns `{}`).
  hourControlledKWh?: number;
  hourUncontrolledKWh?: number;
  dailyBudgetRemainingKWh: number;
  dailyBudgetExceeded: boolean;
  // Genuinely absent when the daily budget is disabled or the bucket index is
  // out of range (`extractDailyBudgetHourKWh`).
  dailyBudgetHourKWh?: number;
  lastPowerUpdateMs: number;
  /**
   * In Simulation mode, the capacity period as live control would have it:
   * its energy so far less what the simulated decisions kept off the meter,
   * and the reading less what the plan holds (`simulatedPeriodEnergy.ts`).
   * `usedKWh` above stays measured. Absent under live control.
   */
  withControlOn?: PeriodWithControlOn;
};

export type PeriodWithControlOn = { usedKWh: number; drawKw: number };

/**
 * The power-derived figures exist ONLY on a measured cycle.
 *
 * On the one unmeasured build — the silent-meter fail-closed pass — there is
 * no headroom, no managed/background split and no cap distance to publish. A
 * number computed against a reading the meter stopped confirming is not a
 * measurement, and publishing one as if it were is how the Overview hero came
 * to say "Above safe pace" beside a bar drawn under the tick: the pass used to
 * write a sentinel `-1` headroom here, and every consumer did arithmetic on it.
 * Owner ruling 2026-09-02: never encode "unmeasured" as a magic number; carry
 * the signal, and let each consumer seam branch on it exactly once. Inward of
 * that branch a consumer holds a measured meta and reads it without hedging.
 */
export type PlanMeasuredMetaFields = {
  powerIsMeasured: true;
  /**
   * The draw is above an enabled physical limit — the capacity pace or the grid
   * import target — resolved once (`MeasuredPower.physicalLimitBreached`) and
   * published so a reader of the plan never re-derives it from the figures
   * (`resolvePlanRemainingSheddableContext`).
   */
  physicalLimitBreached: boolean;
  /** Each phase against the main fuse this cycle (`MeasuredPower.phase`). */
  phase: PhasePower;
  /** The worst phase still breached with nothing left to limit on it. */
  unrelievedPhase: PhaseName | null;
  /** The worst phase exporting past its target this cycle. */
  exportPhase?: PhaseName | null;
  /**
   * The house is over the peak demand target's trajectory or the grid import
   * target, with nothing left to turn down or wait for (`shedding/shortfallVerdict.ts`).
   */
  reliefExhausted?: true;
  /** Planned solar allocation to managed loads. Absent when there are no candidates. */
  solarSurplusKw?: number;
  headroomKw: number | null;
  shortfallBudgetHeadroomKw: number | null;
  hardCapHeadroomKw: number | null;
  controlledKw: number;
  uncontrolledKw: number;
  /**
   * Where the capacity period is on pace to land and whether that is past the
   * hard cap, resolved once from this build's unrounded figures
   * (`capacityPeriodProjection.ts`). The status blob and the settings snapshot
   * both read it.
   */
  capacityPeriodProjection: CapacityPeriodProjection;
};

export type PlanUnmeasuredMetaFields = {
  powerIsMeasured: false;
  /** What the silent-meter pass did: limited every device, or left them as they are. */
  silentMeterDirective: SilentMeterDirective;
};

export type MeteredPlanMeta = PlanMetaBase & (PlanMeasuredMetaFields | PlanUnmeasuredMetaFields) & {
  operatingMode?: 'metered'; generation?: number;
};

export type PriceOnlyPlanMeta = {
  operatingMode: 'price_only'; generation: number; powerIsMeasured: false;
} & { [K in keyof PlanMetaBase | 'silentMeterDirective']?: never };

export type PlanMeta = MeteredPlanMeta | PriceOnlyPlanMeta;

export type DevicePlan = {
  generatedAtMs?: number;
  authorityValidUntilMs?: number;
  meta: PlanMeta;
  devices: DevicePlanDevice[];
  /** A last-resort relay has the next turn, including against binary keep intents. */
  ordinaryStartsHeld?: true;
  /**
   * The last-resort lane could escalate this build and no configured relay
   * was left to cut (`LastResortVerdict` `exhausted`): the condition an
   * appliance's last-resort pause answers to (`applianceGridRead.ts`).
   */
  lastResortExhausted?: true;
  /**
   * What the restore pass decided on each appliance start or resume request
   * it saw (`ApplianceRestoreTurns`), read back by the appliance owner
   * (`applianceGridRead.ts`). Absent when there was none.
   */
  applianceVerdicts?: readonly import('../ports/appliance').ApplianceAdmissionVerdict[];
  /** Production caps and hand-backs, separate from consumption-device decisions. */
  inverterDecisions: import('../planContract/inverterDecision').InverterDecision[];
  chargingPhaseDecisions: import('../planContract/chargingPhaseDecision').ChargingPhaseDecision[];
  /** The hand-backs with no surviving plan device to carry them; empty when there are none. */
  storageReleases: import('../planContract/storageDecision').StorageReleaseIntent[];
};

export type PlanChangeSet = {
  /**
   * `PlanChangeTracker`'s count of builds that changed the plan's actions,
   * details or meta. Two builds with the same value decided the same plan
   * content, which is what the status writer's cache keys on.
   */
  changeGeneration: number;
  actionChanged: boolean;
  detailChanged: boolean;
  metaChanged: boolean;
};

export type PelsStatusWriteReason = 'initial' | 'action_changed' | 'posture_flip' | 'shortfall_changed' | 'throttle';

export type StatusPlanChanges = Pick<PlanChangeSet, 'actionChanged' | 'changeGeneration'>;

// `PlanInputDevice` (the planner's input contract) now lives in the
// `@pels/planner-types` workspace, below the domain peer layer alongside
// `@pels/contracts`. It is re-exported here so the existing consumers that
// import it from `lib/plan/planTypes` keep working, while producer modules
// outside `lib/plan` (the smart-task controller in `lib/objectives`) can import
// it downward without inverting the peer DAG.
// See notes/state-management/deferred-objective-lifecycle-carveout.md.
export type { PlanInputDevice };

/**
 * A plan input device with a power axis — the only kind the power-limiting logic
 * (shedding, restore, swaps, overshoot, headroom, usage) accepts. Narrow through
 * `isMeteredPlanDevice` (`lib/plan/planMeteredDevice.ts`).
 */
export type MeteredPlanInputDevice = PlanInputDevice & MeteredPlanInputKind;

/** The output twin of `MeteredPlanInputDevice`. */
export type MeteredDevicePlanDevice = DevicePlanDevice & MeteredKind;
