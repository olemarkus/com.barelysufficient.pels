import type { SettingsUiPlanDeviceSnapshot } from '../../../contracts/src/settingsUi/plan';
import { formatDisplayDeviceName } from '../displayDeviceName';

export type SupplyingBattery = { name: string; kw: number };

/**
 * The plan's devices sorted by what the Overview hero and the Available power widget say about them. In Simulation mode
 * the groups hold what live control would do; the wording makes that hypothetical.
 */
export type PlanDeviceGroups = {
  /** Held by a limit or today's budget. The only devices called held back. */
  held: SettingsUiPlanDeviceSnapshot[];
  /** On their way back, or waiting their turn to resume one at a time. */
  returning: SettingsUiPlanDeviceSnapshot[];
  waitingForTask: SettingsUiPlanDeviceSnapshot[];
  /** Their smart task is done and holds them until its ready-by time. */
  doneWithTask: SettingsUiPlanDeviceSnapshot[];
  waitingForSolar: SettingsUiPlanDeviceSnapshot[];
  /**
   * Drawing power with Power-limit control off: PELS cannot ease these off. Not a
   * last-resort device, whose card asks for its reading to be used first.
   */
  controlOff: SettingsUiPlanDeviceSnapshot[];
  /** The batteries holding the limit, or in Simulation mode the ones that would. */
  batteries: SupplyingBattery[];
};

const resolveBattery = ({ name, homeBattery }: SettingsUiPlanDeviceSnapshot, dryRun: boolean): SupplyingBattery[] => {
  if (homeBattery === undefined) return [];
  const displayName = formatDisplayDeviceName(name);
  if (dryRun) {
    return homeBattery.wouldSupplyKw === undefined ? [] : [{ name: displayName, kw: homeBattery.wouldSupplyKw }];
  }
  return homeBattery.holdsLimit && homeBattery.power.kind === 'observed'
    ? [{ name: displayName, kw: homeBattery.power.kw }] : [];
};

export const groupPlanDevices = (
  devices: readonly SettingsUiPlanDeviceSnapshot[], dryRun: boolean,
): PlanDeviceGroups => {
  const limited = devices.filter(({ status }) => status.limited);
  const heldBy = (...causes: SettingsUiPlanDeviceSnapshot['status']['holdCause'][]) => (
    limited.filter(({ status }) => causes.includes(status.holdCause))
  );
  return {
    held: heldBy(null, 'daily_budget'),
    returning: [
      ...heldBy('resume_wait'),
      ...devices.filter(({ status }) => status.kind === 'resuming' && !status.limited),
    ],
    waitingForTask: heldBy('smart_task'),
    doneWithTask: heldBy('smart_task_done'),
    waitingForSolar: heldBy('solar_surplus'),
    controlOff: devices.filter(({ status }) => status.controlOffDrawing && !status.lastResort),
    batteries: devices.flatMap((device) => resolveBattery(device, dryRun)),
  };
};

export const formatDeviceCount = (count: number): string => `${count} ${count === 1 ? 'device' : 'devices'}`;
