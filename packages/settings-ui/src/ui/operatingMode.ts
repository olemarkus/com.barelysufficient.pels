import { MAIN_HOME_ID } from '../../../shared-domain/src/settings/settingsKeys.ts';
import { getHomeIdForUiDevice, homeScopeMembership } from './homeScopeMembership.ts';
import { isUnknownRecord } from '../../../shared-domain/src/recordGuards.ts';
import type { PlanSnapshot } from './planTypes.ts';
import { SETTINGS_UI_HOMES_PATH, SETTINGS_UI_HOMES_SAVE_PATH } from '../../../contracts/src/settingsUiHomes.ts';
import { callApi } from './homey.ts';
import { readHomesEnvelope } from './homesEnvelope.ts';

import type {
  HomeOperatingMode, HomeOperatingModeState, MeteredHandoffRefusal,
} from '../../../contracts/src/homeOperatingMode.ts';

export type MainOperatingMode = HomeOperatingMode;
export type OperatingModeSnapshot = HomeOperatingModeState;

let accepted: OperatingModeSnapshot | null = null;

export const readMainOperatingMode = (): OperatingModeSnapshot | null => accepted;
export const isMainPriceOnly = (): boolean => accepted?.mode === 'price_only';

export const isPriceOnlyDevice = (id: string): boolean => (
  isMainPriceOnly() && homeScopeMembership.state === 'resolved' && getHomeIdForUiDevice(id) === MAIN_HOME_ID
);

/** Called only for the newest completed scope read. Return whether its consumers need repainting. */
export const acceptOperatingMode = (mode: OperatingModeSnapshot | null): boolean => {
  if (accepted?.mode === mode?.mode && accepted?.generation === mode?.generation) return false;
  accepted = mode;
  return true;
};

/** Fence delayed decisions and preview reads across changes of operating mode. */
export const isCurrentMainPlan = (plan: PlanSnapshot): boolean => {
  if (!accepted) return false;
  const meta = plan.meta;
  if (meta?.operatingMode) return meta.operatingMode === accepted.mode && meta.generation === accepted.generation;
  return accepted.mode === 'metered' && accepted.generation === 0;
};

export const currentMainPlan = (plan: PlanSnapshot | null): PlanSnapshot | null => (
  plan && isCurrentMainPlan(plan) ? plan : null
);

export const checkOperatingMode = async (expected: OperatingModeSnapshot | null): Promise<void> => {
  if (!expected) throw new Error('Home control settings could not be read. Review your settings and try again.');
  const fresh = readHomesEnvelope(await callApi<unknown>('GET', SETTINGS_UI_HOMES_PATH));
  if (fresh?.roster.status !== 'resolved' || fresh.mode?.mode !== expected.mode
    || fresh.mode.generation !== expected.generation) {
    throw new Error('Home control settings changed or could not be read. Review your settings and try again.');
  }
};

const HANDOFF_REASONS: Record<MeteredHandoffRefusal, string> = {
  solar_control_active: 'A device is using solar surplus. Wait for solar control to release it, then try again.',
  metered_load_limited: 'PELS is limiting a device. Wait for it to resume, then try changing home control again.',
  metered_command_pending: 'A device change is still in progress. Wait for it to finish, then try again.',
  live_metered_plan_required: 'PELS needs a fresh whole-home reading to check that its devices have resumed.',
};

/** expected is the generation the owner reviewed. A fresher answer must never replace it in the write. */
export const saveOperatingMode = async (expected: OperatingModeSnapshot, mode: MainOperatingMode): Promise<void> => {
  await checkOperatingMode(expected);
  const answer = await callApi<unknown>('POST', SETTINGS_UI_HOMES_SAVE_PATH, {
    op: 'set_operating_mode', mode, expectedGeneration: expected.generation,
  });
  if (isUnknownRecord(answer) && answer.ok === true) return;
  if (isUnknownRecord(answer) && answer.reason === 'fresh_meter_required') {
    throw new Error('Connect your whole-home meter and wait for a current reading, then try again.');
  }
  if (isUnknownRecord(answer) && answer.reason === 'operating_mode_changed') {
    throw new Error('Home control settings changed. Review the current setting and try again.');
  }
  if (isUnknownRecord(answer) && typeof answer.reason === 'string'
    && Object.prototype.hasOwnProperty.call(HANDOFF_REASONS, answer.reason)) {
    throw new Error(HANDOFF_REASONS[answer.reason as MeteredHandoffRefusal]);
  }
  throw new Error('Could not change how PELS controls this home. Review your settings and try again.');
};
