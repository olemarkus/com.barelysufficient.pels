import { formatDisplayDeviceName } from '../../../shared-domain/src/displayDeviceName.ts';
import type { PlanDeviceSnapshot } from './planTypes.ts';

export type HeroBattery = { name: string; kw: number };

/**
 * The plan's devices sorted by what the hero says about them. In Simulation mode
 * the groups hold what live control would do; the wording makes that hypothetical.
 */
export type HeroDevices = {
  /** Held by a limit or today's budget. The only devices the hero calls held back. */
  held: PlanDeviceSnapshot[];
  /** On their way back, or waiting their turn to resume one at a time. */
  returning: PlanDeviceSnapshot[];
  waitingForTask: PlanDeviceSnapshot[];
  /** Their smart task is done and holds them until its ready-by time. */
  doneWithTask: PlanDeviceSnapshot[];
  waitingForSolar: PlanDeviceSnapshot[];
  /**
   * Drawing power with Power-limit control off: PELS cannot ease these off. Not a
   * last-resort device, whose card asks for its reading to be used first.
   */
  controlOff: PlanDeviceSnapshot[];
  /** The batteries holding the limit, or in Simulation mode the ones that would. */
  batteries: HeroBattery[];
};

const resolveBattery = ({ name, homeBattery }: PlanDeviceSnapshot, dryRun: boolean): HeroBattery[] => {
  if (homeBattery === undefined) return [];
  const displayName = formatDisplayDeviceName(name);
  if (dryRun) {
    return homeBattery.wouldSupplyKw === undefined ? [] : [{ name: displayName, kw: homeBattery.wouldSupplyKw }];
  }
  return homeBattery.holdsLimit && homeBattery.power.kind === 'observed'
    ? [{ name: displayName, kw: homeBattery.power.kw }] : [];
};

export const groupHeroDevices = (devices: readonly PlanDeviceSnapshot[], dryRun: boolean): HeroDevices => {
  const limited = devices.filter(({ status }) => status.limited);
  const heldBy = (...causes: PlanDeviceSnapshot['status']['holdCause'][]) => (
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
