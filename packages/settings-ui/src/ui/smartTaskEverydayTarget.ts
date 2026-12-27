import type { SmartTaskCandidateDevice } from '../../../contracts/src/smartTaskEdit.ts';
import {
  everydayChargeTarget, everydayTemperatureTarget, type EverydayTarget,
} from '../../../shared-domain/src/everydayTarget.ts';
import { resolveActiveEvChargeTarget } from '../../../shared-domain/src/settings/evChargeTarget.ts';
import { getPrimaryTargetCapability } from '../../../shared-domain/src/targetCapabilities.ts';
import { getHomeIdForUiDevice } from './homeScopeMembership.ts';
import { state, type SettingsUiDeviceView } from './state.ts';

export const resolveSmartTaskEverydayTarget = (
  goal: Pick<SmartTaskCandidateDevice, 'deviceId' | 'kind'>,
  devices: readonly Pick<SettingsUiDeviceView, 'id' | 'activeModeTemperature' | 'targets'>[],
): EverydayTarget => {
  const { deviceId, kind } = goal;
  if (kind === 'ev_soc') {
    return everydayChargeTarget(resolveActiveEvChargeTarget(state.evChargeTargetSettings[deviceId]));
  }
  if (kind !== 'temperature') return { kind: 'none' };
  const device = devices.find((candidate) => candidate.id === deviceId);
  if (!device?.activeModeTemperature) return { kind: 'none' };
  const mode = device.activeModeTemperature;
  // The loaded catalog reflects local edits before the next device refresh.
  // For a different home only the device's own mode read applies.
  const targetC = state.loadedModeHomeId === getHomeIdForUiDevice(deviceId)
    ? state.modeTargets[state.activeMode]?.[deviceId] : mode.targetC;
  return everydayTemperatureTarget(targetC, mode.direction, getPrimaryTargetCapability(device.targets));
};
