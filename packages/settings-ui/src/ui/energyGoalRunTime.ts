import { parseSmartTaskGoal } from './smartTaskDraft.ts';
import { findLatestDevice } from './state.ts';

const formatRunTime = (hours: number): string => {
  const minutes = Math.max(5, Math.round((hours * 60) / 5) * 5);
  const wholeHours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return [wholeHours > 0 ? `${wholeHours} h` : null, rest > 0 ? `${rest} min` : null]
    .filter((part) => part !== null).join(' ');
};

/**
 * An energy goal as the time an on/off device runs for it: how an owner who
 * thinks in hours picks the kWh. Null for a charger, whose power varies, and
 * while PELS does not know the device's running power.
 */
export const formatEnergyGoalRunTime = (deviceId: string, goal: string): string | null => {
  const device = findLatestDevice(deviceId);
  const kWh = parseSmartTaskGoal(goal);
  if (!device || device.isEvCharger || device.expectedPowerSource === 'default') return null;
  if (kWh === null || kWh <= 0) return null;
  const watts = Math.round(device.expectedPowerKw * 1000);
  return `About ${formatRunTime(kWh / device.expectedPowerKw)} at ${watts.toLocaleString()} W.`;
};
