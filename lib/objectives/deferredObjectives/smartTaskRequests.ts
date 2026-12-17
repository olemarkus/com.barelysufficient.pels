import type { DailyBudgetUiPayload } from '../../../packages/contracts/src/dailyBudgetTypes';
import type {
  DeferredObjectivePlanPreviewCandidate, DeferredObjectivePlanPreviewEstimate, SmartTaskQuickTargetsRead,
} from '../../../packages/contracts/src/deferredObjectivePlanPreview';
import type {
  DeferredObjectiveSettingsEntry, DeferredObjectiveSettingsKind,
} from '../../../packages/contracts/src/deferredObjectiveSettings';
import type {
  NewSmartTaskWriteResult, SmartTaskCancelResult,
} from '../../../packages/contracts/src/smartTaskEdit';
import type { StarvationRescuePlanPreview } from '../../../packages/contracts/src/starvationRescue';
import type { SmartTaskHomeScope } from '../../../packages/contracts/src/smartTaskHomeScope';
import type { MeasuredPowerObservedFields } from '../../../packages/contracts/src/types';
import type {
  CreateSmartTaskCandidateDevicesRead, WidgetObjectiveWriteResult,
} from '../../../packages/contracts/src/widgetHostApi';
import { asMeteredSnapshot } from '../../ports/meteredSnapshots';
import type { ObjectiveDeviceSource } from '../types';
import { gateCandidateExtraPermissions } from './limitGrantGate';
import {
  hasOpenDeferredObjective, readDeferredObjectiveRoster, readObjectiveForDeviceState, type ObjectiveSettingsStore,
} from './objectiveStore';
import {
  cancelUserObjectiveForDevice, createObjectiveForDevice, upsertObjectiveForDevice,
  type CreateObjectiveWriteOutcome, type DeferredObjectiveDeviceWriteDeps, type ObjectiveWriteOutcome,
} from './objectiveWrite';
import { buildUnavailableDeferredObjectivePlanEstimate, previewDeferredObjectivePlan } from './planPreview';
import { previewSmartTaskQuickTargetsForDevice, type SmartTaskQuickTargetPreview } from './smartTaskQuickTargets';
import {
  validateSmartTaskWrite, type SmartTaskWriteDevice,
} from './smartTaskWriteValidation';
import { buildTaskEvaluationSnapshot, type TaskEvaluationSource } from './taskEvaluationCoordinator';

/** Live owner ports for a read-only preview. Unwired services are a startup error,
 * distinct from their legitimate empty snapshots. No planner state is mutated. */
export type SmartTaskPreviewSource<Device extends SmartTaskWriteDevice> = {
  getDailyBudget(): { getSnapshot(): DailyBudgetUiPayload | null; isEnabled(): boolean } | undefined;
  getPrice(): { getPriceUnitLabel(): string } | undefined;
  getPlan(): { getPlanDevices(): ObjectiveDeviceSource[] } | undefined;
  projectDevice(device: Device & MeasuredPowerObservedFields): ObjectiveDeviceSource;
};

/**
 * The owner reads the check runs on, resolved by their owners and bound by
 * `setup/`. Read lazily and in order, so a refused device never costs the
 * later reads.
 */
type SmartTaskWriteReads<Device extends SmartTaskWriteDevice> = {
  /** The device in the runtime plan input, or `undefined` when it is not there. */
  findPlanInputDevice(deviceId: string): Device | undefined;
  /** The planner's own planned-set rule, so the write and the planner agree on which devices it plans. */
  isRuntimePlanned(device: Device & MeasuredPowerObservedFields): boolean;
  /** Whether the settings-UI device picker lists the device. */
  isPickerDevice(deviceId: string): boolean;
  /** The device's Main-home scope from the membership owner. */
  resolveHomeScope(deviceId: string): SmartTaskHomeScope;
};

/** Persistence and runtime-device reads for every request lane. */
export type SmartTaskRequestSource<Device extends SmartTaskWriteDevice> = SmartTaskWriteReads<Device> & {
  store: ObjectiveSettingsStore;
  getNow(): Date;
  getActivePlanRecorder(): DeferredObjectiveDeviceWriteDeps['activePlanRecorder'] | undefined;
  getPlanHistoryRecorder(): DeferredObjectiveDeviceWriteDeps['planHistoryRecorder'] | undefined;
  openWrite(nowMs: number): DeferredObjectiveDeviceWriteDeps;
  getDeviceConfiguration(): { get(deviceId: string): { name: string } | undefined };
  hoursRemaining: { forgetDevice(deviceId: string): void };
};

type PreviewSession<Device> = {
  state: 'ready';
  device: Device | undefined;
  storedEntry: DeferredObjectiveSettingsEntry | undefined;
  preview: SmartTaskQuickTargetPreview;
} | { state: 'unavailable' };

function previewCandidate<Device extends SmartTaskWriteDevice>(
  session: PreviewSession<Device>, candidate: DeferredObjectivePlanPreviewCandidate,
): DeferredObjectivePlanPreviewEstimate {
  if (session.state === 'unavailable') return buildUnavailableDeferredObjectivePlanEstimate('settings_unavailable');
  return session.preview(gateCandidateExtraPermissions(session.device, candidate, session.storedEntry));
}

type WriteMode = 'fresh' | 'rescue' | 'replace_existing';

/** Durable scope failures remain specific; unreadable ownership or settings retry. */
const mapWriteRefusal = (
  reason: Extract<ObjectiveWriteOutcome, { persisted: false }>['reason'],
): 'device_in_sub_home' | 'device_not_planned' | 'write_refused' => (
  reason === 'device_in_sub_home' || reason === 'device_not_planned' ? reason : 'write_refused'
);

function taskWriteResult(outcome: CreateObjectiveWriteOutcome, mode: WriteMode): NewSmartTaskWriteResult {
  if (outcome.persisted) return { ok: true };
  if (outcome.reason === 'open_task_exists') {
    return { ok: false, reason: mode === 'rescue' ? 'device_not_eligible' : 'task_exists' };
  }
  return { ok: false, reason: mapWriteRefusal(outcome.reason) };
}

const resolveWriteDevice = <Device extends SmartTaskWriteDevice>(
  reads: SmartTaskWriteReads<Device>,
  deviceId: string,
): { ok: true; device: Device & MeasuredPowerObservedFields }
  | Extract<WidgetObjectiveWriteResult, { ok: false }> => {
  // Persist ONLY against the runtime-planned snapshot — see PLANNED-SET
  // HONESTY in the request service. A device that exists
  // in the picker but not here, OR that is in the runtime snapshot but
  // `managed: false` (so the planner's `isRuntimePlannedDevice` filter drops
  // it — possible when the managed filter is inactive), is reported as
  // `device_not_planned`, not silently persisted. Uses the SAME predicate the
  // plan service and the candidate listing use so the three never diverge.
  const device = reads.findPlanInputDevice(deviceId);
  const meteredDevice = device && asMeteredSnapshot(device);
  if (!meteredDevice || !reads.isRuntimePlanned(meteredDevice)) {
    const inPickerOrSnapshot = device !== undefined || reads.isPickerDevice(deviceId);
    return { ok: false, reason: inPickerOrSnapshot ? 'device_not_planned' : 'device_not_found' };
  }
  // Multi-home v1 scope: a sub-home device is rejected with its own honest
  // reason BEFORE kind/bounds validation — the admission math is main-only,
  // so the task would be planned against the wrong meter's budget. Mirrors
  // the candidate-list exclusion and the write-op gate so the three can
  // never disagree.
  const homeScope = reads.resolveHomeScope(deviceId);
  if (homeScope === 'sub_home') return { ok: false, reason: 'device_in_sub_home' };
  if (homeScope === 'source_device') return { ok: false, reason: 'device_not_planned' };
  if (homeScope === 'unavailable') return { ok: false, reason: 'write_refused' };
  return { ok: true, device: meteredDevice };
};

/** Owns preview assembly and validated persistence for create, edit, clear and rescue.
 * Request adapters bind owners; this service decides which operation may run. */
export class SmartTaskRequests<Device extends SmartTaskWriteDevice> {
  constructor(
    private readonly source: SmartTaskRequestSource<Device>,
    private readonly previewSource: SmartTaskPreviewSource<Device>,
    private readonly evaluation: TaskEvaluationSource,
  ) {}

  public hasDeferredObjectiveForDevice(deviceId: string): boolean {
    return hasOpenDeferredObjective(this.source.store, deviceId, this.source.getNow().getTime());
  }

  private requireDailyBudget(): NonNullable<ReturnType<SmartTaskPreviewSource<Device>['getDailyBudget']>> {
    const service = this.previewSource.getDailyBudget();
    if (!service) throw new Error('DailyBudgetService must be initialized before previewing a smart task.');
    return service;
  }

  public previewStarvationRescuePlan(
    deviceId: string, candidate: DeferredObjectivePlanPreviewCandidate,
  ): StarvationRescuePlanPreview {
    const operating = this.evaluation.getOperatingMode();
    return {
      estimate: previewCandidate(this.openPreviewSession(deviceId, operating), candidate),
      deadlineAtMs: candidate.deadlineAtMs,
      hasExistingObjective: false,
      dailyBudgetEnabled: operating !== null && operating.mode !== 'price_only'
        && this.requireDailyBudget().isEnabled(),
    };
  }

  public previewDeferredObjectivePlan(
    deviceId: string, candidate: DeferredObjectivePlanPreviewCandidate,
  ): DeferredObjectivePlanPreviewEstimate {
    return previewCandidate(this.openPreviewSession(deviceId), candidate);
  }

  public previewSmartTaskQuickTargets(
    deviceId: string, kind: DeferredObjectiveSettingsKind, candidates: CreateSmartTaskCandidateDevicesRead,
  ): SmartTaskQuickTargetsRead {
    const session = this.openPreviewSession(deviceId);
    if (session.state === 'unavailable') return { state: 'unavailable', reason: 'settings_unavailable' };
    return previewSmartTaskQuickTargetsForDevice(
      candidates, deviceId, kind, session.preview, this.source.getNow().getTime(),
    );
  }

  private openPreviewSession(
    deviceId: string, operating = this.evaluation.getOperatingMode(),
  ): PreviewSession<Device> {
    if (operating === null) return { state: 'unavailable' };
    const priceOnly = operating.mode === 'price_only';
    const dailyBudgetSnapshot = priceOnly ? null : this.requireDailyBudget().getSnapshot();
    const price = this.previewSource.getPrice();
    if (!price) throw new Error('PriceCoordinator must be initialized before previewing a smart task.');
    const plan = this.previewSource.getPlan();
    if (!plan) throw new Error('PlanService must be initialized before previewing a smart task.');
    if (!this.source.getActivePlanRecorder()) {
      throw new Error('DeferredObjectiveActivePlanRecorder must be initialized before previewing a smart task.');
    }
    const roster = readDeferredObjectiveRoster(this.source.store);
    if (roster.status === 'unavailable') return { state: 'unavailable' };
    const device = this.source.findPlanInputDevice(deviceId);
    const meteredDevice = device && asMeteredSnapshot(device);
    const candidateDevice = meteredDevice ? this.previewSource.projectDevice(meteredDevice) : undefined;
    const planDevices = plan.getPlanDevices();
    const previewDevices = candidateDevice && !planDevices.some((entry) => entry.id === candidateDevice.id)
      ? [...planDevices, candidateDevice] : planDevices;
    const priorities = this.evaluation.getPrioritiesForDevices(previewDevices.map((entry) => entry.id));
    const devices = previewDevices.map((entry) => ({ ...entry, priority: priorities.getPriority(entry.id) }));
    const snapshot = buildTaskEvaluationSnapshot(
      this.evaluation, this.source.getNow().getTime(), devices, roster.settings, dailyBudgetSnapshot,
      { kind: 'preview', candidateDeviceId: deviceId }, operating,
    );
    const priceRateLabel = price.getPriceUnitLabel();
    return {
      state: 'ready', device, storedEntry: roster.settings.objectivesByDeviceId[deviceId],
      preview: (candidate) => previewDeferredObjectivePlan(
        snapshot, this.evaluation, deviceId,
        priceOnly ? { ...candidate, rescue: undefined } : candidate,
        priceRateLabel,
      ),
    };
  }

  public createDeferredObjective(
    deviceId: string, candidate: DeferredObjectivePlanPreviewCandidate, rescuePolicy: 'preserve' | 'replace',
  ): WidgetObjectiveWriteResult {
    return this.writeObjective(deviceId, candidate, rescuePolicy, 'replace_existing');
  }

  public createNewDeferredObjective(
    deviceId: string, candidate: DeferredObjectivePlanPreviewCandidate,
  ): NewSmartTaskWriteResult {
    return this.writeObjective(deviceId, candidate, 'replace', 'fresh');
  }

  private writeObjective(
    deviceId: string, candidate: DeferredObjectivePlanPreviewCandidate,
    rescuePolicy: 'preserve' | 'replace', mode: 'fresh',
  ): NewSmartTaskWriteResult;
  private writeObjective(
    deviceId: string, candidate: DeferredObjectivePlanPreviewCandidate,
    rescuePolicy: 'preserve' | 'replace', mode: 'rescue' | 'replace_existing',
  ): WidgetObjectiveWriteResult;
  private writeObjective(
    deviceId: string,
    candidate: DeferredObjectivePlanPreviewCandidate,
    rescuePolicy: 'preserve' | 'replace',
    mode: WriteMode,
  ): NewSmartTaskWriteResult {
    if (!this.source.getPlanHistoryRecorder() || !this.source.getActivePlanRecorder()) {
      return { ok: false, reason: 'unavailable' };
    }
    const operating = this.evaluation.getOperatingMode();
    if (operating === null) return { ok: false, reason: 'unavailable' };
    const priceOnly = operating.mode === 'price_only';
    if (priceOnly && candidate.rescue) return { ok: false, reason: 'invalid_candidate' };
    const resolvedDevice = resolveWriteDevice(this.source, deviceId);
    if (!resolvedDevice.ok) return resolvedDevice;
    const stored = readObjectiveForDeviceState(this.source.store, deviceId);
    if (stored.state === 'unavailable') return { ok: false, reason: 'write_refused' };
    const previous = stored.state === 'present' ? stored.entry : undefined;
    const validated = validateSmartTaskWrite(resolvedDevice.device, candidate, previous);
    if (!validated.ok) return validated;
    const { device } = resolvedDevice;
    const { entry } = validated;
    const write = this.source.openWrite(this.source.getNow().getTime());
    const effectivePolicy = priceOnly && mode === 'replace_existing' ? 'preserve' : rescuePolicy;
    const outcome = mode === 'replace_existing'
      ? upsertObjectiveForDevice(write, deviceId, device.name ?? null, entry, effectivePolicy)
      : createObjectiveForDevice(write, deviceId, device.name ?? null, entry, rescuePolicy);
    return taskWriteResult(outcome, mode);
  }

  public cancelDeferredObjective(deviceId: string): SmartTaskCancelResult {
    if (!this.source.getPlanHistoryRecorder() || !this.source.getActivePlanRecorder()) {
      return { ok: false, reason: 'unavailable' };
    }
    const result = cancelUserObjectiveForDevice(this.source.openWrite(this.source.getNow().getTime()), {
      deviceId, deviceName: this.source.getDeviceConfiguration().get(deviceId)?.name ?? null,
    });
    if (result === 'unavailable') return { ok: false, reason: 'unavailable' };
    if (result === 'not_found') return { ok: false, reason: 'task_not_found' };
    this.source.hoursRemaining.forgetDevice(deviceId);
    return { ok: true };
  }

  public rescueDeviceWithBudgetExemption(
    deviceId: string, candidate: DeferredObjectivePlanPreviewCandidate,
  ): WidgetObjectiveWriteResult {
    if (candidate.rescue?.exemptFromBudget !== 'always') return { ok: false, reason: 'invalid_candidate' };
    // The persistence operation checks the open task on its own read. A rescue
    // cannot replace a task created since the widget listed this device.
    return this.writeObjective(deviceId, candidate, 'preserve', 'rescue');
  }
}
