import type { AppContext } from '../lib/app/appContext';
import type { DeferredObjectivePlanHistoryRecord } from '../packages/contracts/src/deferredObjectivePlanHistory';
import type { ResolvedDeferredObjectiveActivePlansV2 } from '../packages/contracts/src/deferredObjectiveActivePlans';
import type {
  SettingsUiDeferredObjectivePlanHistoryPayload,
} from '../packages/contracts/src/deferredObjectivePlanHistory';
import { toResolvedPlanHistoryEntry } from '../lib/objectives/deferredObjectives/deferredPlanHistoryResolvedView';
import { assembleActivePlansUiView } from '../lib/objectives/deferredObjectives/activePlansUiView';
import { requireDeferredObjectiveEnergyDelivery } from './appInit/deferredRecorders';
import { resolveDefaultSmartTaskKind } from '../packages/shared-domain/src/smartTaskDeviceKind';

/**
 * The `AppContext` members this projection reads. Narrowed on purpose: the
 * class needs nothing else, and the narrow type lets a test build a real
 * (non-cast) context.
 */
export type SmartTaskPayloadsContext = Pick<
  AppContext,
  | 'deferredObjectiveActivePlanRecorder'
  | 'deferredObjectivePlanHistoryRecorder'
  | 'deferredObjectiveEnergyDelivery'
  | 'getDeviceSurfaces'
  | 'deviceControlSettings'
>;

/**
 * Read-only smart-task payload assembly for the settings UI and the widgets:
 * the active-plans view and the finalized plan history. Strictly a projection
 * over the two recorders — no writes, no planner re-entry. The write/preview
 * lanes live next door in `appSmartTaskApi.ts`.
 */
export class AppSmartTaskPayloads {
  constructor(private readonly ctx: SmartTaskPayloadsContext) {}

  public getDeferredObjectiveActivePlansUiPayload(): ResolvedDeferredObjectiveActivePlansV2 | null {
    const snapshot = this.ctx.deferredObjectiveActivePlanRecorder?.getActivePlansSnapshot() ?? null;
    if (snapshot === null) return null;
    // UI-only view: never persisted (see `assembleActivePlansUiView`).
    return assembleActivePlansUiView(
      snapshot,
      this.ctx.deferredObjectivePlanHistoryRecorder,
      // Built right after the active-plan recorder (`appServiceWiring`).
      requireDeferredObjectiveEnergyDelivery(this.ctx).getActivePlanDeliveryKWh,
      (deviceId) => this.ctx.deviceControlSettings.getChargingContinuityPreference(deviceId),
    );
  }

  private buildPlanHistoryUiPayload(
    accept?: (entry: DeferredObjectivePlanHistoryRecord) => boolean,
  ): SettingsUiDeferredObjectivePlanHistoryPayload {
    const entries = this.ctx.deferredObjectivePlanHistoryRecorder?.getUserHistoryEntries();
    const entriesByDeviceId: SettingsUiDeferredObjectivePlanHistoryPayload['entriesByDeviceId'] = {};
    if (entries) {
      // Sort newest finalizedAtMs first within each device to match the UI expectation.
      const byDevice = new Map<string, DeferredObjectivePlanHistoryRecord[]>();
      for (const entry of entries) {
        if (accept && !accept(entry)) continue;
        const list = byDevice.get(entry.deviceId) ?? [];
        list.push(entry);
        byDevice.set(entry.deviceId, list);
      }
      // History labels need inventory identity (EV class) and the accepted
      // temperature facet. Read each owner once here; the planner snapshot
      // intentionally omits inventory class/type.
      const devices = this.ctx.getDeviceSurfaces();
      for (const [deviceId, list] of byDevice) {
        const device = devices.find((candidate) => candidate.id === deviceId);
        if (!device) continue;
        const objectiveKind = resolveDefaultSmartTaskKind({
          ...device,
          temperatureControlDisabled: undefined,
          temperatureAdjustmentsDisabled: undefined,
        });
        if (objectiveKind === null) continue;
        // Resolve kind-split °C/% pairs to unit-agnostic numbers at this producer boundary.
        entriesByDeviceId[deviceId] = list
          .sort((a, b) => b.finalizedAtMs - a.finalizedAtMs)
          .map((entry) => toResolvedPlanHistoryEntry(entry, { name: device.name, objectiveKind }));
      }
    }
    return { version: 1, entriesByDeviceId };
  }

  public getDeferredObjectivePlanHistoryUiPayload(): SettingsUiDeferredObjectivePlanHistoryPayload {
    return this.buildPlanHistoryUiPayload();
  }

  // Bounded variant for the smart-tasks widget: only entries finalized at/after
  // `sinceMs`. The widget refreshes every 60 s and only renders the last 24 h, so
  // serializing the full (unbounded, all-time) history each cycle is wasteful —
  // this keeps the payload proportional to recent activity.
  public getDeferredObjectivePlanHistoryRecentUiPayload(
    sinceMs: number,
  ): SettingsUiDeferredObjectivePlanHistoryPayload {
    return this.buildPlanHistoryUiPayload(
      (entry) => Number.isFinite(entry.finalizedAtMs) && entry.finalizedAtMs >= sinceMs,
    );
  }
}
