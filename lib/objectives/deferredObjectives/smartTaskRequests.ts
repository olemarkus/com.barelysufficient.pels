import type { DailyBudgetUiPayload } from '../../../packages/contracts/src/dailyBudgetTypes';
import type {
  DeferredObjectivePlanPreviewCandidate, SmartTaskCandidatePreview, SmartTaskQuickTargetsRead,
} from '../../../packages/contracts/src/deferredObjectivePlanPreview';
import type {
  DeferredObjectiveSettingsEntry, DeferredObjectiveSettingsKind,
} from '../../../packages/contracts/src/deferredObjectiveSettings';
import type {
  NewSmartTaskWriteResult, SmartTaskCancelResult,
} from '../../../packages/contracts/src/smartTaskEdit';
import type { StarvationRescuePlanPreview } from '../../../packages/contracts/src/starvationRescue';
import type { MeasuredPowerObservedFields } from '../../../packages/contracts/src/types';
import type {
  CreateSmartTaskCandidateDevicesRead, WidgetObjectiveWriteResult,
} from '../../../packages/contracts/src/widgetHostApi';
import { asMeteredSnapshot } from '../../ports/meteredSnapshots';
import type { ObjectiveDeviceSource } from '../types';
import { hasOpenDeferredObjective, isUserObjective, type UserObjectiveReader } from './objectiveStore';
import {
  cancelUserObjectiveForDevice, writeObjective,
  type CreateObjectiveWriteOutcome, type DeferredObjectiveDeviceWriteDeps, type ObjectiveWriteOutcome,
} from './objectiveWrite';
import {
  buildUnavailableDeferredObjectivePlanEstimate, previewDeferredObjectivePlan, withMeasuredPowerLimit,
} from './planPreview';
import { previewSmartTaskQuickTargetsForDevice, type SmartTaskQuickTargetPreview } from './smartTaskQuickTargets';
import {
  type SmartTaskWriteDevice, validateSmartTaskWrite,
} from './smartTaskWriteValidation';
import {
  normalizeDeferredObjectiveSettingsEntry,
} from '../../../packages/shared-domain/src/settings/deferredObjectiveSettings';
import type { TaskEvaluationSource } from './taskEvaluationCoordinator';
import { captureTaskInputs, readTaskEvaluationSnapshot } from './taskEvaluationSnapshot';

/** Live owner ports for a read-only preview. Unwired services are a startup error,
 * distinct from their legitimate empty snapshots. No planner state is mutated. */
export type SmartTaskPreviewSource<Device extends SmartTaskWriteDevice> = {
  getDailyBudget(): { getSnapshot(): DailyBudgetUiPayload | null; isEnabled(): boolean } | undefined;
  getPrice(): { getPriceUnitLabel(): string } | undefined;
  getPlan(): { getPlanDevices(): ObjectiveDeviceSource[] } | undefined;
  projectDevice(device: Device & MeasuredPowerObservedFields): ObjectiveDeviceSource;
};

/** Persistence and runtime-device reads for every request lane. */
export type SmartTaskRequestSource<Device extends SmartTaskWriteDevice> = {
  readCandidates(): CreateSmartTaskCandidateDevicesRead;
  isRuntimePlanned(device: Device & MeasuredPowerObservedFields): boolean;
  findPlanInputDevice(deviceId: string): Device | undefined;
  store: UserObjectiveReader;
  getNow(): Date;
  getActivePlanRecorder(): DeferredObjectiveDeviceWriteDeps['activePlanRecorder'] | undefined;
  getPlanHistoryRecorder(): DeferredObjectiveDeviceWriteDeps['planHistoryRecorder'] | undefined;
  openWrite(nowMs: number): DeferredObjectiveDeviceWriteDeps;
  getDeviceConfiguration(): { get(deviceId: string): { name: string } | undefined };
};

type PreviewSession<Device> = {
  state: 'ready';
  device: (Device & MeasuredPowerObservedFields) | undefined;
  storedEntry: DeferredObjectiveSettingsEntry | undefined;
  preview: SmartTaskQuickTargetPreview;
} | { state: 'unavailable' };

type WriteMode = 'fresh' | 'rescue' | 'submit';

/** Durable scope failures remain specific; unreadable ownership or settings retry. */
const mapWriteRefusal = (
  reason: Extract<ObjectiveWriteOutcome, { persisted: false }>['reason'],
): Extract<WidgetObjectiveWriteResult, { ok: false }>['reason'] => {
  if (reason === 'untrusted_absence' || reason === 'ownership_unavailable') return 'write_refused';
  return reason === 'device_unavailable' ? 'device_not_planned' : reason;
};

function taskWriteResult(outcome: CreateObjectiveWriteOutcome, mode: WriteMode): NewSmartTaskWriteResult {
  if (outcome.persisted) return { ok: true };
  if (outcome.reason === 'open_task_exists') {
    return { ok: false, reason: mode === 'rescue' ? 'device_not_eligible' : 'task_exists' };
  }
  return { ok: false, reason: mapWriteRefusal(outcome.reason) };
}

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
      estimate: this.previewDeferredObjectivePlan(deviceId, candidate, operating),
      deadlineAtMs: candidate.deadlineAtMs,
      hasExistingObjective: false,
      dailyBudgetEnabled: operating !== null && operating.mode !== 'price_only'
        && this.requireDailyBudget().isEnabled(),
    };
  }

  public previewDeferredObjectivePlan(
    deviceId: string, candidate: DeferredObjectivePlanPreviewCandidate,
    operating = this.evaluation.getOperatingMode(),
  ): SmartTaskCandidatePreview {
    const session = this.openPreviewSession(deviceId, operating);
    if (!operating || session.state === 'unavailable') {
      return buildUnavailableDeferredObjectivePlanEstimate('settings_unavailable');
    }
    const { device, storedEntry } = session;
    if (!device) return buildUnavailableDeferredObjectivePlanEstimate('missing_device');
    if (!this.source.isRuntimePlanned(device)) return { status: 'rejected', reason: 'device_not_planned' };
    const accepted = validateSmartTaskWrite(
      device, { ...candidate, enabled: true }, isUserObjective(storedEntry) ? storedEntry.rescue : undefined, operating,
    );
    return accepted.ok ? session.preview(accepted.entry) : { status: 'rejected', reason: accepted.reason };
  }

  public previewSmartTaskQuickTargets(
    deviceId: string, kind: DeferredObjectiveSettingsKind,
  ): SmartTaskQuickTargetsRead {
    const session = this.openPreviewSession(deviceId);
    if (session.state === 'unavailable') return { state: 'unavailable', reason: 'settings_unavailable' };
    // The candidate list supplies managed, metered devices. The probe builds
    // bounded targets for their supported kind and never requests grants.
    return previewSmartTaskQuickTargetsForDevice(
      this.source.readCandidates(), deviceId, kind, session.preview, this.source.getNow().getTime(),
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
    const roster = this.source.store.readRoster();
    if (roster.status === 'unavailable') return { state: 'unavailable' };
    const device = this.source.findPlanInputDevice(deviceId);
    const meteredDevice = device && asMeteredSnapshot(device);
    const candidateDevice = meteredDevice ? this.previewSource.projectDevice(meteredDevice) : undefined;
    const planDevices = plan.getPlanDevices();
    const previewDevices = candidateDevice && !planDevices.some((entry) => entry.id === candidateDevice.id)
      ? [...planDevices, candidateDevice] : planDevices;
    const priorities = this.evaluation.getPrioritiesForDevices(previewDevices.map((entry) => entry.id));
    const devices = previewDevices.map((entry) => ({ ...entry, priority: priorities.getPriority(entry.id) }));
    const inputs = captureTaskInputs(
      this.evaluation, this.source.getNow().getTime(), devices, roster.settings, dailyBudgetSnapshot,
      operating,
    );
    const snapshot = readTaskEvaluationSnapshot(this.evaluation.state.allocationRoster, inputs);
    const priceRateLabel = price.getPriceUnitLabel();
    const { lastPowerW } = this.evaluation.getPowerTracker();
    return {
      state: 'ready', device: meteredDevice, storedEntry: roster.settings.objectivesByDeviceId[deviceId],
      preview: (candidate) => withMeasuredPowerLimit(
        previewDeferredObjectivePlan(
          snapshot, this.evaluation, deviceId, candidate, priceRateLabel,
        ),
        snapshot, lastPowerW,
      ),
    };
  }

  public createDeferredObjective(
    deviceId: string, candidate: DeferredObjectivePlanPreviewCandidate,
  ): WidgetObjectiveWriteResult {
    return this.writeObjective(deviceId, candidate, 'submit');
  }

  public createNewDeferredObjective(
    deviceId: string, candidate: DeferredObjectivePlanPreviewCandidate,
  ): NewSmartTaskWriteResult {
    return this.writeObjective(deviceId, candidate, 'fresh');
  }

  private writeObjective(
    deviceId: string, candidate: DeferredObjectivePlanPreviewCandidate,
    mode: 'fresh',
  ): NewSmartTaskWriteResult;
  private writeObjective(
    deviceId: string, candidate: DeferredObjectivePlanPreviewCandidate,
    mode: 'rescue' | 'submit',
  ): WidgetObjectiveWriteResult;
  private writeObjective(
    deviceId: string,
    candidate: DeferredObjectivePlanPreviewCandidate,
    mode: WriteMode,
  ): NewSmartTaskWriteResult {
    if (!this.source.getPlanHistoryRecorder() || !this.source.getActivePlanRecorder()) {
      return { ok: false, reason: 'unavailable' };
    }
    const operating = this.evaluation.getOperatingMode();
    if (operating === null) return { ok: false, reason: 'unavailable' };
    if (mode === 'rescue' && operating.mode === 'price_only') {
      return { ok: false, reason: 'invalid_candidate' };
    }
    const entry = normalizeDeferredObjectiveSettingsEntry({ ...candidate, enabled: true });
    if (entry === null) return { ok: false, reason: 'invalid_candidate' };
    const write = this.source.openWrite(this.source.getNow().getTime());
    const deviceName = this.source.getDeviceConfiguration().get(deviceId)?.name ?? null;
    const outcome = writeObjective(write, {
      deviceId, deviceName, entry, intent: mode === 'rescue' ? 'fresh' : mode,
    });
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
    return { ok: true };
  }

  public rescueDeviceWithBudgetExemption(
    deviceId: string, candidate: DeferredObjectivePlanPreviewCandidate,
  ): WidgetObjectiveWriteResult {
    if (candidate.rescue?.exemptFromBudget !== 'always') return { ok: false, reason: 'invalid_candidate' };
    // The persistence operation checks the open task on its own read. A rescue
    // cannot replace a task created since the widget listed this device.
    return this.writeObjective(deviceId, candidate, 'rescue');
  }
}
