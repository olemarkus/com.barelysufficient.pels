import { allocatedTaskPlan } from './taskEvaluation';
import { resolveLiveCompletion, sameLiveCompletion } from './activePlanDiagnosticReason';
import {
  hoursWithPlannedEnergy,
} from '../../../packages/shared-domain/src/deferredPlanBookedHours';
import { plannedDurationHours } from './plannedDuration';
/**
 * Persisted record-keeper for deferred-objective active plans — the slow clock
 * in this module's two-clock design (governed by
 * `lib/objectives/deferredObjectives/AGENTS.md`; read it before changing
 * anything here). The recorder owns WHEN the persisted record may change:
 * replan revisions settle at most once per clock hour, at/after the `:58`
 * mark shared with the build-time gate via `settleWindow.ts` (a user
 * objective edit bypasses the gate). Between settles the committed record is
 * frozen — a lifecycle queue turn authorizes delayed settle writes,
 * and the mid-hour frozen read is served elsewhere (`frozenHorizonPlan.ts`),
 * not by this file. The recorder also owns the commitment envelope, the
 * bounded revision history, and the pending-record lifecycle that the
 * settings UI and the public Flow status read.
 *
 * Persistence caveat: the plans persist to the userdata store
 * (`./activePlanStore.ts`), and a store that cannot be read seeds zero plans,
 * while a plan cycle can transiently produce no diagnostic for a device, so a
 * persisted plan is never dropped on a single cycle without its diagnostic —
 * `dropExpiredAndAbandoned` waits `ABANDON_GRACE_MS` (one hour) since the
 * device was last seen, and `lastSeenAtMs` is seeded to construction time on
 * reload so a miss right after restart cannot delete persisted plans.
 * Preserve that property when changing load/drop paths.
 */
import type {
  DeferredObjectivePlanInterval,
  DeferredObjectiveActivePlanRevisionReason,
  DeferredObjectiveActivePlanRevisionV1,
  DeferredObjectiveActivePlanV1,
  DeferredObjectiveActivePlansV2,
} from '../../../packages/contracts/src/deferredObjectiveActivePlans';
import {
  resolvePlanLevelDurationSnapshot,
  toPersistedPlanLevelDurationFields,
} from './activePlanDuration';
import { DEFERRED_OBJECTIVE_ACTIVE_PLANS_VERSION } from './activePlanSettings';
import {
  resolveDiagnosticReasonCode,
  resolveCarChargeLimitOverlay,
  sameCarChargeLimit,
  withCarChargeLimit,
  withDiagnosticReasonCode,
} from './activePlanDiagnosticReason';
import { isSmartTaskPricePaused } from '../../../packages/shared-domain/src/smartTaskCopy/pendingReasons';
import { resolveEffectivePlanStatus } from '../../../packages/shared-domain/src/smartTaskCopy/listStatus';
import { effectivePlanStatusOf, publishOverlayOnlyStatusChange } from './effectivePlanStatusEvents';
import type {
  DeferredObjectiveReportedStatus,
} from '../../../packages/contracts/src/deferredObjectiveActivePlans';
import {
  hasPartialPriceHorizonAdvanced,
  hasPriceHorizonAdvanced,
  resolveReplanReason,
} from './replanReason';
import { getDebugEmitter } from '../../logging/logger';
import { buildActivePlanLifecycleFields } from './activePlanLifecycleFields';
import type { DeferredObjectiveDiagnostic } from './diagnosticsBridge';
import {
  buildHoursFromHorizonPlan,
  resolveCoordinatedScheduleUpdate,
  shouldFireNotification,
  stampCheaperHourAhead,
  stampUnitMilestones,
} from './activePlanSchedule';
import { SCHEDULE_SETTLE_OFFSET_MS } from './settleWindow';
import {
  buildObjectiveSignature,
  compareObjectiveSignatures,
  samePreparationOrigin,
} from './activePlanSignature';
import {
  buildRevision, departureTailField, resolveInitialDepartureFallback, withDepartureTailOverlay,
  buildSignatureFromDiagnostic,
  createPlanFromDiagnostic,
  createPlanFromSeed,
  hasImmediateRevisionTrigger,
  hasLearnedRateDeviated,
  hasMetadataDriftedWithinSchedule,
  isFrozenServedDiagnostic,
  preserveLowerPriorityContext,
  withBackfilledAllocationRank,
  withDiagnosticOverlay,
  MAX_HISTORY_REVISIONS,
  reportedPlanStatus,
  resolveCommitment,
  resolveFirstPublicRevisionEvent,
  resolveInitialKwhPerUnit,
  resolveLearnedRateKwh,
  resolvePendingReason,
  resolvePublicRevisionWrittenEvent,
  resolveProvenance,
  resolveSourceTransition,
  shouldWriteReplanRevision,
  toInitialKwhPerUnitField,
} from './activePlanRevisionBuild';

// Public types re-exported so importers keep their `./activePlanRecorder` path
// (the definitions moved verbatim into `./activePlanRevisionBuild`).
export type { ActivePlanFlowCardSeed, ActivePlanPersistDeps } from './activePlanRevisionBuild';
import type { ActivePlanFlowCardSeed, ActivePlanPersistDeps } from './activePlanRevisionBuild';

const emitDeferredDebug = getDebugEmitter('deferred_objectives', 'deferred_objectives');

// Price pause has no public Flow status. Compare recovery against its captured
// last public status; older records fall back to the retained verdict/overlays.
const previousEffectivePlanStatusOf = (
  plan: DeferredObjectiveActivePlanV1,
): DeferredObjectiveReportedStatus | null => {
  if (plan.preparation || !isSmartTaskPricePaused(plan) || plan.latest === null) return effectivePlanStatusOf(plan);
  return plan.pricePausePreviousStatus === undefined
    ? resolveEffectivePlanStatus(plan.latest.planStatus, plan)
    : plan.pricePausePreviousStatus;
};

// Mirror `planHistory.ts` ABANDON_GRACE_MS. Homey settings reads can transiently
// return empty/malformed data; if a plan cycle ever produces an empty
// diagnostic stream we must not drop persisted plans on the first miss. Wait
// at least an hour without seeing the diagnostic before declaring the
// objective abandoned.
const ABANDON_GRACE_MS = 60 * 60 * 1000;

const ONE_HOUR_MS = 60 * 60 * 1000;

// Replan revisions settle once per clock hour, near the end (the `:58` mark), not
// on every plan cycle. By `:58` the elapsed hour's outcome is known and the
// upcoming hour can be scheduled in; settling earlier would churn the persisted
// record on the current hour's capacity trimming (the device may still climb to
// deliver before the hour ends — "we don't know until the end of the hour").
// Mid-hour the diagnostics build serves a FROZEN read of this commitment (no
// allocator — see `frozenHorizonPlan.ts`), so the executor's per-cycle control
// still reacts to live measured power while the plan itself is fixed until the
// next settle. A user objective edit (`objectiveChanged`) is an external event
// and revises immediately (a signature change also forces a fresh build-time
// plan). The `:58` mark is shared with the build-time gate via `./settleWindow`
// so the two clocks agree. See
// notes/deferred-load-objectives/execution-adaptation.md.

export class DeferredObjectiveActivePlanRecorder {
  private plans: Record<string, DeferredObjectiveActivePlanV1>;

  // In-memory only. Records the last cycle that emitted a diagnostic for the
  // device so abandon-grace works after settings reads. Initialized to
  // recorder construction time on reload so a transient SDK miss right after
  // restart does not delete persisted plans.
  private lastSeenAtMs: Map<string, number>;

  // In-memory only. Records the clock hour (floored ms) in which each device last
  // settled a replan revision, so the `:58` settle fires at most once per hour.
  // Not persisted: after a restart the first observe past `:58` simply re-settles,
  // which is a legitimate re-evaluation point.
  private lastScheduleSettledHourMs = new Map<string, number>();

  private dirty = false;

  constructor(private readonly deps: ActivePlanPersistDeps) {
    const loaded = deps.load();
    this.plans = loaded ? { ...loaded.plansByDeviceId } : {};
    const constructedAtMs = Date.now();
    this.lastSeenAtMs = new Map(Object.keys(this.plans).map((id) => [id, constructedAtMs]));
  }

  // Called from the flow card handler so the UI shows a pending hero immediately,
  // before the next plan cycle has a chance to compute a horizon.
  markPending(seed: ActivePlanFlowCardSeed, nowMs: number): void {
    const existing = this.plans[seed.deviceId];
    const signature = buildObjectiveSignature({ ...seed, progressDirection: 'unknown' });
    if (existing
      && existing.deadlineAtMs === seed.deadlineAtMs
      && !compareObjectiveSignatures(existing.objectiveSignature, signature).changed) {
      if (existing.deviceName !== seed.deviceName) {
        this.plans[seed.deviceId] = { ...existing, deviceName: seed.deviceName };
        this.dirty = true;
      }
      return;
    }
    const previousPlanStatus = existing !== undefined && existing.deadlineAtMs > nowMs
      ? previousEffectivePlanStatusOf(existing)
      : null;
    this.plans[seed.deviceId] = createPlanFromSeed(seed, nowMs);
    this.lastSeenAtMs.set(seed.deviceId, nowMs);
    // Fresh plan (different deadline/signature): drop the prior settle marker so
    // the replacement is not wrongly treated as "already settled this hour".
    this.lastScheduleSettledHourMs.delete(seed.deviceId);
    this.dirty = true;
    if (!seed.preparation && previousPlanStatus !== null) {
      this.deps.onRevisionWritten?.({
        eventType: 'pending_written',
        deviceId: seed.deviceId,
        deviceName: seed.deviceName,
        objectiveKind: seed.objectiveKind,
        revision: null,
        reason: 'pending',
        previousPlanStatus,
        previousWasPending: false,
        allocationChanged: false,
        projectedFinishAtMs: null,
      });
    }
  }

  // Called from the flow card handler when the objective is cleared.
  clearForDevice(deviceId: string): void {
    if (this.plans[deviceId] === undefined) return;
    delete this.plans[deviceId];
    this.lastSeenAtMs.delete(deviceId);
    this.lastScheduleSettledHourMs.delete(deviceId);
    this.dirty = true;
  }

  // Per-cycle observation. Reads `horizonPlan` from each diagnostic and updates
  // the persisted plan iff a replan trigger fires.
  observe(diagnostics: readonly DeferredObjectiveDiagnostic[], nowMs: number): void {
    for (const diag of diagnostics) {
      if (diag.deadlineAtMs === null) continue;
      if (diag.deadlineAtMs <= nowMs) {
        this.dropPlanForRuntimeReason(diag.deviceId, 'deadline_passed');
        continue;
      }
      this.lastSeenAtMs.set(diag.deviceId, nowMs);
      this.observeDiagnostic(diag, nowMs);
    }
    this.dropExpiredAndAbandoned(nowMs);
  }

  private observeDiagnostic(diag: DeferredObjectiveDiagnostic, nowMs: number): void {
    const signature = buildSignatureFromDiagnostic(diag);
    if (signature === null) return;
    const existing = this.plans[diag.deviceId];
    // A different occurrence or a user takeover starts a new run, even at the same deadline.
    if (existing && (existing.deadlineAtMs !== diag.deadlineAtMs
      || !samePreparationOrigin(existing.preparation, diag.preparation))) {
      delete this.plans[diag.deviceId];
      this.lastScheduleSettledHourMs.delete(diag.deviceId);
    }
    const candidateHours = buildHoursFromHorizonPlan(diag.evaluation);
    if (candidateHours === null) {
      // Diagnostic without horizonPlan (e.g. prices missing): can't compute a
      // revision. Auto-create a pending record so the UI knows the objective
      // is being tracked. Unit milestones are stamped downstream — in
      // `writeFirstRevision` (no merge) and `maybeWriteReplanRevision` (on the
      // MERGED hours) — never on these pre-merge candidate hours, which the merge
      // would then preserve at the wrong (pre-floor / live-anchored) value.
      this.ensurePendingRecord(diag, signature, nowMs);
      return;
    }
    const current = this.plans[diag.deviceId];
    if (!current) {
      // No prior record; the recorder discovered the objective via the
      // diagnostic itself (e.g. objective enabled before this code shipped, or
      // app restarted without persisted state). Treat the original cause as
      // the flow card.
      this.writeFirstRevision(diag, signature, candidateHours, 'flow_card', nowMs);
      return;
    }
    if (current.pending || current.latest === null) {
      // Was waiting for prices (or freshly seeded); now we have an allocation.
      const reason: DeferredObjectiveActivePlanRevisionReason = current.pending && current.startedAtMs < nowMs
        ? 'prices_arrived'
        : 'flow_card';
      this.writeFirstRevision(diag, signature, candidateHours, reason, nowMs);
      return;
    }
    // Capture before refreshing live causes. A price-paused task compares
    // recovery against its retained verdict because pause has no public token.
    const previousEffective = previousEffectivePlanStatusOf(current);
    const committed = this.backfillCommitmentIfMissing(current, signature, nowMs);
    const withTail = withDepartureTailOverlay(committed, diag);
    const backfilled = this.storeOverlay(committed, withDiagnosticOverlay(withTail, diag));
    // End-of-hour settle gate: a replan revision settles at most once per clock
    // hour (at/after :58); a user objective edit bypasses it. The planner's
    // per-cycle admission is unaffected — only the persisted RECORD is
    // gated, so the device stays controlled while the record waits for the hour's
    // outcome. The hour's settle slot is consumed only when a revision is actually
    // written (`markReplanSettled` after a truthy write), so a no-op `:58` cycle
    // doesn't starve a real change later in the same `:58` window.
    if (!this.isReplanDueThisCycle(
      diag, hasImmediateRevisionTrigger(backfilled, diag, signature), nowMs,
    )) {
      publishOverlayOnlyStatusChange(this.deps, this.plans[diag.deviceId] ?? backfilled, previousEffective);
      return;
    }
    if (this.maybeWriteReplanRevision(diag, signature, candidateHours, backfilled, nowMs, previousEffective)) {
      this.markReplanSettled(diag.deviceId, nowMs);
      return;
    }
    publishOverlayOnlyStatusChange(this.deps, this.plans[diag.deviceId] ?? backfilled, previousEffective);
  }

  // Plans persisted before the stable-schedule commitment shipped (v2.7.3 and
  // earlier) carry `latest.hours` but no `commitment`, which causes
  // `maybeWriteReplanRevision` and `resolveCommittedHours` to keep treating the
  // allocation as advisory — the executor re-optimises every cycle. Quietly
  // adopt the existing `latest.hours` as the committed envelope so the
  // post-upgrade behaviour matches new plans. No revision is emitted: this is
  // a data-shape migration, not a user-visible replan.
  //
  // Caller has already ensured `!current.pending` and `current.latest !== null`.
  // Skipping when `latest.hours` is empty preserves the "no hours scheduled"
  // shape rather than committing to an empty envelope. We do not race with
  // `markPending` / `clearForDevice`: both run synchronously from flow card
  // handlers, and any plan with `latest !== null` has already left the pending
  // state — so by the time we reach this path the legacy record is stable
  // enough to commit.
  //
  // We also gate the backfill on the persisted `objectiveSignature` matching
  // the current diagnostic's resolved signature. When they differ (e.g. the
  // user changed the target/enforcement before the upgrade was observed), the
  // persisted `latest.hours` correspond to the OLD objective — committing to
  // them would lock in stale hours for the new target. In that case we skip;
  // `maybeWriteReplanRevision` will then detect the signature change and
  // write a fresh revision with the correct commitment via the first-revision
  // path.
  private backfillCommitmentIfMissing(
    current: DeferredObjectiveActivePlanV1,
    currentSignature: string,
    nowMs: number,
  ): DeferredObjectiveActivePlanV1 {
    if (current.commitment) return current;
    if (compareObjectiveSignatures(current.objectiveSignature, currentSignature).changed) return current;
    const latest = current.latest as DeferredObjectiveActivePlanRevisionV1;
    if (latest.hours.length === 0) return current;
    const backfilled: DeferredObjectiveActivePlanV1 = {
      ...current,
      commitment: {
        committedAtMs: nowMs,
        hours: latest.hours,
      },
    };
    this.plans[current.deviceId] = backfilled;
    this.dirty = true;
    return backfilled;
  }

  private storeOverlay(
    current: DeferredObjectiveActivePlanV1,
    refreshed: DeferredObjectiveActivePlanV1,
  ): DeferredObjectiveActivePlanV1 {
    if (refreshed === current) return current;
    this.plans[current.deviceId] = refreshed;
    this.dirty = true;
    return refreshed;
  }

  private ensurePendingRecord(
    diag: DeferredObjectiveDiagnostic,
    signature: string,
    nowMs: number,
  ): void {
    const existing = this.plans[diag.deviceId];
    if (existing !== undefined) {
      // Settled records refresh live facts; pendingReason only applies before commitment.
      // A live fact can move the public status here too (an unplugged car no
      // longer reports a limit it had not reached), and a horizon-less cycle
      // writes no revision, so it announces that change itself.
      if (!existing.pending) {
        const previousEffective = previousEffectivePlanStatusOf(existing);
        const refreshed = this.storeOverlay(existing, withDiagnosticOverlay(existing, diag));
        publishOverlayOnlyStatusChange(this.deps, refreshed, previousEffective);
        return;
      }
      // Pending records refresh both `pendingReason` and `diagnosticReasonCode`.
      const pendingReason = resolvePendingReason(diag);
      const diagnosticReasonCode = resolveDiagnosticReasonCode(diag, existing.diagnosticReasonCode);
      const carChargeLimit = resolveCarChargeLimitOverlay(diag, existing.carChargeLimit);
      const liveCompletion = resolveLiveCompletion(diag);
      const departureTail = existing.departureTail ?? resolveInitialDepartureFallback(diag);
      if (departureTail !== existing.departureTail
        || existing.pendingReason !== pendingReason
        || existing.diagnosticReasonCode !== diagnosticReasonCode
        || !sameCarChargeLimit(existing.carChargeLimit, carChargeLimit)
        || !sameLiveCompletion(existing.liveCompletion, liveCompletion)
      ) {
        this.plans[diag.deviceId] = withCarChargeLimit(
          withDiagnosticReasonCode({ ...existing, pendingReason, liveCompletion,
            ...departureTailField(departureTail),
          }, diagnosticReasonCode),
          carChargeLimit,
        );
        this.dirty = true;
      }
      return;
    }
    const departureTail = resolveInitialDepartureFallback(diag);
    const created = { ...createPlanFromDiagnostic(diag, signature, nowMs),
      ...departureTailField(departureTail),
    };
    this.plans[diag.deviceId] = created;
    this.dirty = true;
    this.emit({
      event: 'active_plan_revision_pending',
      deviceId: diag.deviceId,
      reason: 'awaiting_horizon_plan',
      ...buildActivePlanLifecycleFields(diag, created.startedAtMs),
    });
  }

  private writeFirstRevision(
    diag: DeferredObjectiveDiagnostic,
    signature: string,
    rawHours: DeferredObjectivePlanInterval[],
    reason: DeferredObjectiveActivePlanRevisionReason,
    nowMs: number,
  ): void {
    // First commit: no prior commitment to merge, so stamp the live hours directly
    // (the first hour seeds at the measured anchor; cumulative is correct). Stamp
    // the frozen `cheaperHourAhead` flag here too so the first committed hours
    // carry it from the start.
    const hours = stampCheaperHourAhead(stampUnitMilestones(rawHours, diag, nowMs, []), diag);
    const revision = buildRevision(diag, hours, 1, reason, nowMs);
    const firstDiagnosticReasonCode = resolveDiagnosticReasonCode(diag);
    const previous = this.plans[diag.deviceId];
    const startedAtMs = previous?.startedAtMs ?? nowMs;
    const provenance = resolveProvenance(diag);
    const initialKwhPerUnit = resolveLearnedRateKwh(diag);
    // Freeze the plan-level total duration here so the hero meta line stays
    // stable across revisions. See `resolvePlanLevelDurationSnapshot` for the
    // preservation/reset rules applied during subsequent revisions.
    const firstRecord: DeferredObjectiveActivePlanV1 = {
      deviceId: diag.deviceId,
      deviceName: diag.deviceName ?? null,
      objectiveKind: diag.objectiveKind,
      ...(diag.preparation ? { preparation: diag.preparation } : {}),
      targetValue: diag.targetValue,
      deadlineAtMs: diag.deadlineAtMs as number,
      startedAtMs,
      pending: false,
      liveCompletion: resolveLiveCompletion(diag),
      objectiveSignature: signature,
      ...departureTailField(diag.horizonPlan?.departureTail),
      commitment: {
        committedAtMs: nowMs,
        hours,
      },
      ...(provenance ? { kwhPerUnitProvenance: provenance } : {}),
      // Freeze the committed learned-rate baseline for `measured_deviation`.
      // Omitted when the first revision is still on the bootstrap fallback (no
      // learned rate yet) — the baseline backfills on the first later cycle
      // whose source is `learned` (see `resolveInitialKwhPerUnit`).
      ...toInitialKwhPerUnitField(initialKwhPerUnit ?? undefined),
      ...(revision.planningSpeedKw !== undefined ? { initialPlanningSpeedKw: revision.planningSpeedKw } : {}),
      ...(revision.estimatedDurationText !== undefined
        ? { initialEstimatedDurationText: revision.estimatedDurationText }
        : {}),
      original: revision,
      latest: revision,
    };
    // The live cause survives the reconstruction. Dropping it would publish an
    // ordinary `on_track` first revision for a task whose device has already
    // stopped taking power — the Flow would report Waiting -> On track, the UI would show
    // that false status until the next cycle, and that cycle would then fire a
    // second transition to At risk.
    const written = withCarChargeLimit(
      withDiagnosticReasonCode(firstRecord, firstDiagnosticReasonCode),
      resolveCarChargeLimitOverlay(diag, firstRecord.carChargeLimit),
    );
    this.plans[diag.deviceId] = written;
    this.dirty = true;
    this.emit({
      event: 'active_plan_revision_written',
      deviceId: diag.deviceId,
      revision: 1,
      reason,
      intervalCount: hoursWithPlannedEnergy(hours).length,
      ...buildActivePlanLifecycleFields(diag, startedAtMs),
    });
    const event = resolveFirstPublicRevisionEvent(diag, previous, written, revision);
    if (event) this.deps.onRevisionWritten?.(event);
  }

  // The once-per-hour `:58` settle gate (see SCHEDULE_SETTLE_OFFSET_MS). True when
  // a replan revision MAY be written this cycle: an external objective edit
  // (immediate) OR the first cycle at/after `:58` of this clock hour that has not
  // yet settled a write. NEVER on a frozen-served diagnostic — it is a projection
  // of this record's own persisted commitment with nothing new to settle, and its
  // placeholder detail / stamp-less hours must not overwrite the authoritative
  // revision (see `isFrozenServedDiagnostic`; checked before the objective-edit
  // bypass as belt-and-braces — a signature change cannot ride a frozen serve).
  // PURE — the settle marker is advanced by
  // `markReplanSettled` only after a revision is ACTUALLY written, so a no-op
  // `:58` cycle (no schedule/metadata/source drift) does not consume the hour's
  // slot and a real change later in the `:58` window still lands. Within the hour
  // the persisted plan is otherwise frozen; the planner's per-cycle live
  // allocation still reacts (device stays controlled) — only the RECORD waits.
  private isReplanDueThisCycle(
    diag: DeferredObjectiveDiagnostic,
    objectiveChanged: boolean,
    nowMs: number,
  ): boolean {
    if (isFrozenServedDiagnostic(diag)) return false;
    if (objectiveChanged || diag.scheduledReplan) return true;
    const currentHourMs = Math.floor(nowMs / ONE_HOUR_MS) * ONE_HOUR_MS;
    const pastSettleMark = nowMs - currentHourMs >= SCHEDULE_SETTLE_OFFSET_MS;
    return pastSettleMark && this.lastScheduleSettledHourMs.get(diag.deviceId) !== currentHourMs;
  }

  // Advance the settle marker after an actual `:58` write so the next cycle in the
  // same hour is frozen. Objective-edit writes that land mid-hour (before the
  // mark) do NOT consume the hour's settle slot — the end-of-hour settle still
  // runs to record the hour's outcome.
  private markReplanSettled(deviceId: string, nowMs: number): void {
    const currentHourMs = Math.floor(nowMs / ONE_HOUR_MS) * ONE_HOUR_MS;
    if (nowMs - currentHourMs >= SCHEDULE_SETTLE_OFFSET_MS) {
      this.lastScheduleSettledHourMs.set(deviceId, currentHourMs);
    }
  }

  private maybeWriteReplanRevision(
    diag: DeferredObjectiveDiagnostic,
    signature: string,
    hours: DeferredObjectivePlanInterval[],
    current: DeferredObjectiveActivePlanV1,
    nowMs: number,
    previousEffective: DeferredObjectiveReportedStatus | null,
  ): boolean {
    // Caller (`observeDiagnostic`) already returns early when `current.latest`
    // is null, so we can dereference it directly here.
    const latest = current.latest as DeferredObjectiveActivePlanRevisionV1;
    const horizonPlan = allocatedTaskPlan(diag.evaluation);
    // `rescueOnly` routes to `flow_permission_changed` below so the history detail
    // names the Flow permission change, not a generic objective edit.
    const sigDiff = compareObjectiveSignatures(current.objectiveSignature, signature);
    const objectiveChanged = sigDiff.changed;
    // Coordination changes replace the commitment with the live residual schedule. Otherwise we
    // merge live into commitment so per-cycle growth (within-hour drift
    // or phase-2 expansion) extends the commitment while the existing
    // committed kWh is preserved as a floor against transient shrinkage —
    // see `mergeHoursPreservingCommitment` for the merge rules.
    // Stamp the unit-trajectory milestones AND the frozen `cheaperHourAhead` flag
    // on the MERGED hours (not the pre-merge live plan): the Math.max floor can
    // raise an earlier hour's kWh, and the milestone cumulative must include that
    // or downstream milestones understate the target and the gate mis-releases.
    // Both stamps freeze per hour at the booking revision and carry through later
    // merges via `{ ...c }`. See `stampUnitMilestones` / `stampCheaperHourAhead`.
    const scheduleUpdate = resolveCoordinatedScheduleUpdate(
      diag,
      objectiveChanged,
      current.commitment?.hours ?? [],
      latest,
      hours,
      nowMs,
      hasMetadataDriftedWithinSchedule(latest, horizonPlan, diag),
    );
    const { replaceCommitment, effectiveHours, scheduleChanged, metadataDriftedWithinSchedule } = scheduleUpdate;
    // Same charging hours but consumer-visible status fields drifted — see
    // `hasMetadataDriftedWithinSchedule` for the field list. Covers
    // `planStatus` transitions (drives the "Can't fully meet" chip) and
    // `floorShortfallCause` (drives hero recourse routing). Per-cycle drift in
    // `plannedKWh` / `energyNeededKWh` is
    // intentionally excluded to keep settings I/O budget in check on actively
    // charging EVs.
    // Any kwhPerUnitSource change is a replan trigger so persisted metadata
    // (`kwhPerUnitSource`, `energyNeededKWh`, `planStatus`) cannot go stale
    // when the bucket allocation happens to be byte-identical across a source
    // flip. The reason is only `rate_refined` for the bootstrap→learned
    // direction; the rarer learned→bootstrap regression (profile pruned at
    // retention or device removed) falls through to `prices_revised`.
    //
    // `null` means the resolver did not consult a profile (e.g. target is
    // already satisfied so `energyNeededKWh = 0`). Treat that as "no source
    // change" rather than coercing it to `'learned'` — otherwise a bootstrap
    // revision followed by a satisfied diagnostic would spuriously fire
    // `rate_refined` even though nothing was learned.
    const { sourceChanged, sourceRefined } = resolveSourceTransition({ latest, diag });
    // The live learned per-unit energy rate (kWh/°C or kWh/%) drifted away from
    // the rate the committed plan was built against (`current.initialKwhPerUnit`)
    // — the device needs materially more/less energy per unit of progress than
    // planned, so the committed bucket allocation's energy assumption is stale.
    // Gated on a learned rate both sides (see `hasLearnedRateDeviated`), so
    // bootstrap/cold-start and idle live-power readings never reach it.
    // A `device_unavailable` trigger belongs alongside this one, but it cannot
    // be wired until device-level metering distinguishes "unreachable" from a
    // slow reading.
    const measuredDeviation = hasLearnedRateDeviated(current, diag, objectiveChanged);
    if (!shouldWriteReplanRevision(
      objectiveChanged,
      scheduleChanged,
      metadataDriftedWithinSchedule || hasPartialPriceHorizonAdvanced(latest, diag.evaluation),
      sourceChanged,
      measuredDeviation,
    )) {
      this.storeOverlay(current, withBackfilledAllocationRank(current, diag.allocationRank));
      return false;
    }
    const reason = resolveReplanReason(
      objectiveChanged,
      sigDiff.directionOnly,
      sigDiff.rescueOnly,
      sourceRefined,
      measuredDeviation,
      hasPriceHorizonAdvanced(latest, diag.evaluation),
    );
    const revision = preserveLowerPriorityContext(diag, buildRevision(
      diag,
      effectiveHours,
      latest.revision + 1,
      reason,
      nowMs,
      latest.computedFromPricesUpTo,
      replaceCommitment ? undefined : latest.reservationSegments,
    ), latest);
    const provenance = resolveProvenance(diag);
    // Provenance updates are best-effort; preserve the existing snapshot when
    // the new diagnostic didn't resolve a profile so we don't clobber useful
    // accepted-sample counts with a transient `null`. Don't carry the
    // snapshot across an objective-kind change on the same device id —
    // accepted-sample counts and confidence are kind-specific.
    const nextProvenance = provenance
      ?? (current.objectiveKind === diag.objectiveKind ? current.kwhPerUnitProvenance : undefined);
    const snapshot = resolvePlanLevelDurationSnapshot(current, revision, reason);
    // Drop the prior snapshot fields from `...current` so the
    // `objective_changed` reset path can genuinely omit them when the new
    // revision has no usable planning speed. `toPersistedPlanLevelDurationFields`
    // then re-adds the keys only when the resolved snapshot has a value, so
    // the persisted JSON.stringify output stays identical to the prior
    // explicit-undefined idiom while the in-memory shape no longer exposes
    // `undefined` keys that violate `exactOptionalPropertyTypes`-style
    // contracts.
    const nextInitialKwhPerUnit = resolveInitialKwhPerUnit(current, diag, objectiveChanged, measuredDeviation);
    const {
      initialPlanningSpeedKw: _droppedSnapshotSpeed,
      initialEstimatedDurationText: _droppedSnapshotDurationText,
      initialKwhPerUnit: _droppedInitialRate,
      departureTail: _droppedDepartureTail,
      ...currentWithoutSnapshot
    } = current;
    this.plans[diag.deviceId] = {
      ...currentWithoutSnapshot,
      deviceName: diag.deviceName ?? current.deviceName,
      objectiveKind: diag.objectiveKind,
      targetValue: diag.targetValue,
      objectiveSignature: signature,
      ...departureTailField(horizonPlan.departureTail),
      // Persist the merged `effectiveHours` as the commitment when the
      // schedule has changed (i.e. expansion added one or more new hours).
      // `committedAtMs` advances to nowMs on each grow so consumers can
      // reason about "when did this hour join the plan". When the schedule
      // is unchanged, preserve the existing commitment (including its
      // original `committedAtMs`) so within-schedule metadata drift doesn't
      // visibly reshape the commitment timestamp.
      commitment: resolveCommitment(replaceCommitment, scheduleChanged, effectiveHours, current.commitment, nowMs),
      ...(nextProvenance ? { kwhPerUnitProvenance: nextProvenance } : {}),
      ...toPersistedPlanLevelDurationFields(snapshot),
      ...toInitialKwhPerUnitField(nextInitialKwhPerUnit),
      latest: revision,
      // Prepend the prior `latest` onto the history log, FIFO-pruned to the
      // cap so the persisted blob stays bounded. The head of the array is
      // always "the revision immediately before the current `latest`."
      //
      // Exception: when the smart-task settings themselves changed
      // (`reason === 'objective_changed'`), the prior history belongs to a
      // different objective (target, deadline, or device). Carrying it
      // forward would interleave pre-change revisions with the new
      // objective's revisions in the smart-task detail page revision panel
      // until 20 fresh entries rolled over. Clear instead — the new `latest`
      // revision carries reason `'objective_changed'` ("Smart task settings
      // changed"), which is itself the natural separator the user sees.
      //
      // Rescue-permission-only toggles (`reason === 'flow_permission_changed'`)
      // intentionally do NOT clear history: the target / deadline / device
      // are unchanged, and the user benefits from continuity of the prior
      // schedule's revisions across a permission edit.
      history: reason === 'objective_changed'
        ? []
        : [latest, ...(current.history ?? [])].slice(0, MAX_HISTORY_REVISIONS),
    };
    this.dirty = true;
    this.emit({
      event: 'active_plan_revision_written',
      deviceId: diag.deviceId,
      revision: revision.revision,
      reason,
      intervalCount: hoursWithPlannedEnergy(effectiveHours).length,
      ...buildActivePlanLifecycleFields(diag, current.startedAtMs),
    });
    // Measures the duration the device is planned to run: a 0 kWh booking entering or
    // leaving the plan changes nothing an automation should hear about.
    const allocationChanged = shouldFireNotification(
      plannedDurationHours(latest.hours),
      plannedDurationHours(effectiveHours),
      reportedPlanStatus(diag, horizonPlan),
    );
    const event = resolvePublicRevisionWrittenEvent(
      diag,
      current,
      revision,
      reason,
      allocationChanged,
      previousEffective,
      // The overlay is refreshed before the settle, so the plan on record already
      // carries this cycle's live causes. Read the plan just WRITTEN, not
      // `current`: an objective edit changes `targetValue`, and the car-limit
      // overlay compares the car's limit against it, so the pre-edit plan would
      // publish a status the list, the hero and the Flow condition never show.
      resolveEffectivePlanStatus(revision.planStatus, this.plans[diag.deviceId] ?? current),
    );
    if (event) this.deps.onRevisionWritten?.(event);
    return true;
  }

  private dropExpiredAndAbandoned(nowMs: number): void {
    for (const [deviceId, plan] of Object.entries(this.plans)) {
      if (plan.deadlineAtMs <= nowMs) {
        this.dropPlanForRuntimeReason(deviceId, 'deadline_passed');
        continue;
      }
      // Diagnostic stopped appearing while the deadline is still in the
      // future. This could be objective disabled, device unavailable, or a
      // failed read of the task. Wait for the abandon grace
      // before dropping so a single bad cycle does not delete persisted
      // state. A re-enabled objective produces a fresh objectiveSignature
      // which observe() picks up via objective_changed before grace expires.
      const lastSeen = this.lastSeenAtMs.get(deviceId) ?? nowMs;
      if (nowMs - lastSeen >= ABANDON_GRACE_MS) {
        this.dropPlanForRuntimeReason(deviceId, 'objective_inactive');
      }
    }
  }

  private dropPlanForRuntimeReason(
    deviceId: string,
    reason: 'deadline_passed' | 'objective_inactive',
  ): void {
    if (this.plans[deviceId] === undefined) return;
    delete this.plans[deviceId];
    this.lastSeenAtMs.delete(deviceId);
    this.lastScheduleSettledHourMs.delete(deviceId);
    this.dirty = true;
    this.emit({ event: 'active_plan_dropped', deviceId, reason });
  }

  flushIfDirty(): boolean {
    if (!this.dirty) return false;
    this.deps.save({
      version: DEFERRED_OBJECTIVE_ACTIVE_PLANS_VERSION,
      plansByDeviceId: { ...this.plans },
    });
    this.dirty = false;
    return true;
  }

  /** One device's recorded plan, without copying the others. */
  getActivePlan(deviceId: string): DeferredObjectiveActivePlanV1 | undefined {
    return this.plans[deviceId];
  }

  getActivePlansSnapshot(): DeferredObjectiveActivePlansV2 {
    return {
      version: DEFERRED_OBJECTIVE_ACTIVE_PLANS_VERSION,
      plansByDeviceId: { ...this.plans },
    };
  }

  private emit(payload: Record<string, unknown>): void {
    emitDeferredDebug(payload);
  }
}
