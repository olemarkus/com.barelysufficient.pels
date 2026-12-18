import {
  resolveEvCardStateLine,
} from '../../../shared-domain/src/smartTaskCopy/pendingReasons.ts';
import type { DeferredObjectiveSettingsEntry } from '../../../contracts/src/deferredObjectiveSettings.ts';
import { currentSmartTaskRoster, state } from './state.ts';
import { hoursWithPlannedEnergy, scheduledTaskIntervals } from '../../../shared-domain/src/deferredPlanBookedHours.ts';

const formatEvCardTime = (ms: number): string => (
  new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false })
);

const isCurrentEvTask = (objective: DeferredObjectiveSettingsEntry, nowMs: number): boolean => (
  objective.enabled && objective.kind === 'ev_soc'
    && Number.isFinite(objective.deadlineAtMs) && objective.deadlineAtMs > nowMs
);

/**
 * Each charger's EV smart-task line ("Charging planned until 06:30"), from the
 * battery-level tasks the UI already holds for the Smart task chip. Only devices
 * with a live task and a line that applies are present. The on/off charger card
 * shows the line when the device's own status carries no reason.
 */
export const resolveEvCardStateLines = (nowMs: number): ReadonlyMap<string, string> => {
  const lines = new Map<string, string>();
  const roster = currentSmartTaskRoster();
  const objectives = roster?.objectivesByDeviceId ?? {};
  for (const [deviceId, objective] of Object.entries(objectives)) {
    if (!isCurrentEvTask(objective, nowMs)) continue;
    const activePlan = state.deferredObjectiveActivePlans?.plansByDeviceId?.[deviceId];
    if (!activePlan) continue;
    const { pause, status, cause } = activePlan.report;
    if (pause !== null && pause !== 'invalid_session') continue;
    if (!pause && (cause || status === 'device_idle' || status === 'satisfied')) continue;
    const stateLine = resolveEvCardStateLine(
      hoursWithPlannedEnergy(scheduledTaskIntervals(activePlan.latest)),
      nowMs,
      pause === 'invalid_session',
      formatEvCardTime,
      activePlan.report.simulation,
    );
    if (stateLine.kind !== 'none') lines.set(deviceId, stateLine.text);
  }
  return lines;
};
