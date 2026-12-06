import { MAIN_HOME_ID } from '../../../shared-domain/src/settings/settingsKeys.ts';
import { getHomeIdForUiDevice } from './homeScopeMembership.ts';
import { isUnknownRecord } from '../../../shared-domain/src/recordGuards.ts';
import type { PlanSnapshot } from './planTypes.ts';
import { SETTINGS_UI_HOMES_PATH, SETTINGS_UI_HOMES_SAVE_PATH } from '../../../contracts/src/settingsUiHomes.ts';
import { callApi } from './homey.ts';

import type {
  HomeOperatingMode, HomeOperatingModeState, MeteredHandoffRefusal,
} from '../../../contracts/src/homeOperatingMode.ts';

export type MainOperatingMode = HomeOperatingMode;
export type OperatingModeSnapshot = HomeOperatingModeState;

let accepted: OperatingModeSnapshot | null = null;

export const readMainOperatingMode = (): OperatingModeSnapshot | null => accepted;
export const isMainPriceOnly = (): boolean => accepted?.mode === 'price_only';

export const isPriceOnlyDevice = (id: string): boolean => (
  isMainPriceOnly() && getHomeIdForUiDevice(id) === MAIN_HOME_ID
);

export const isOperatingModeGeneration = (value: unknown): value is number => (
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
);

export const parseOperatingMode = (payload: unknown): OperatingModeSnapshot | null => {
  if (!isUnknownRecord(payload) || payload.configDegraded !== false) return null;
  const value = payload.operatingMode;
  if (!isUnknownRecord(value) || (value.mode !== 'price_only' && value.mode !== 'metered')
    || !isOperatingModeGeneration(value.generation)) return null;
  return { mode: value.mode, generation: value.generation };
};

/** Called only for the newest completed scope read. Return whether its consumers need repainting. */
export const acceptOperatingMode = (mode: OperatingModeSnapshot | null): boolean => {
  if (accepted?.mode === mode?.mode && accepted?.generation === mode?.generation) return false;
  accepted = mode;
  return true;
};

/** Fence delayed decisions and preview reads across changes of operating mode. */
export const isCurrentMainPlan = (plan: PlanSnapshot): boolean => {
  const meta = plan.meta;
  const tagged = meta && 'operatingMode' in meta;
  if (tagged && meta.operatingMode === 'price_only') {
    return accepted?.mode === 'price_only' && 'generation' in meta && meta.generation === accepted.generation;
  }
  if (accepted?.mode === 'price_only') return false;
  if (tagged && 'generation' in meta) return meta.generation === accepted?.generation;
  return !accepted || accepted.generation === 0;
};

export const currentMainPlan = (plan: PlanSnapshot | null): PlanSnapshot | null => (
  plan && isCurrentMainPlan(plan) ? plan : null
);

export const checkOperatingMode = async (expected: OperatingModeSnapshot | null): Promise<void> => {
  if (!expected) throw new Error('Home control settings could not be read. Review your settings and try again.');
  const fresh = parseOperatingMode(await callApi<unknown>('GET', SETTINGS_UI_HOMES_PATH));
  if (!fresh || fresh.mode !== expected.mode || fresh.generation !== expected.generation) {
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
  if (isUnknownRecord(answer) && typeof answer.reason === 'string' && Object.hasOwn(HANDOFF_REASONS, answer.reason)) {
    throw new Error(HANDOFF_REASONS[answer.reason as MeteredHandoffRefusal]);
  }
  throw new Error('Could not change how PELS controls this home. Review your settings and try again.');
};
