import type { DevicePowerSetupEntry } from '../../../contracts/src/settingsUi/devices.ts';
import { isLastResortMaximumW } from '../../../shared-domain/src/settings/lastResortDevices.ts';
import { hasUsableSwitch } from './devicePowerSetupChoices.ts';
import type { SetupFields } from './devicePowerSetupMarkup.ts';
import type { SetupDraft } from './devicePowerSetupWrites.ts';
import { isPriceOnlyDevice } from './operatingMode.ts';
import { state } from './state.ts';

// The last-resort part of a device setup form: the Power-limit control of a
// device without a power reading, with its Maximum power
// (`notes/device-power-sources.md`).

/** How every surface describes last resort. */
export const LAST_RESORT_SENTENCE = 'Last resort: PELS turns it off only when limiting other devices isn’t enough '
  + 'or the household meter stops reporting, and turns it back on when there is room.';

/** Whether a device can be set up as a last resort. A home without a meter has no power limit to hold. */
export const isLastResortOpen = (entry: DevicePowerSetupEntry | undefined): boolean => (
  entry?.lastResortAvailable === true && !isPriceOnlyDevice(entry.id)
);

export function canEnableLastResort(entry: DevicePowerSetupEntry | undefined, switchId: string): boolean {
  return entry?.lastResortAvailable === true && hasUsableSwitch(entry, switchId);
}

/** Whether a device's last-resort setup applies: an unmetered relay without a socket. */
export const offersLastResort = (entry: DevicePowerSetupEntry | undefined, draft: SetupDraft): boolean => (
  (isLastResortOpen(entry) || entry?.lastResortMaximumW !== undefined) && !draft.source
);

/** A last-resort relay that has since gained a power reading: ordinary limiting now applies. */
export const isNowMeasured = (entry: DevicePowerSetupEntry | undefined): boolean => (
  entry?.lastResortMaximumW !== undefined && entry.lastResortAvailable === false && !entry.sourceId
  && (entry.ownPowerW !== undefined || entry.homeyEnergyW !== undefined)
);

/** A figure typed in “Power when running” before this relay became last resort, offered as the maximum. */
export const typedPowerFigure = (deviceId: string): string => {
  const figure = state.deviceExpectedPowerOverrides[deviceId];
  const watts = figure && figure.origin !== 'flow' ? Math.round(figure.kw * 1000) : undefined;
  return watts !== undefined && isLastResortMaximumW(watts) ? watts.toString() : '';
};

export function syncLastResort(
  fields: NonNullable<SetupFields['lastResort']>, entry: DevicePowerSetupEntry | undefined, draft: SetupDraft,
  devicePage: boolean,
): boolean {
  const { section, toggle, maximum, help, maximumHelp, nowMeasured } = fields;
  const usableSwitch = hasUsableSwitch(entry, draft.switchId);
  const canEnable = canEnableLastResort(entry, draft.switchId);
  const maximumIsValid = isLastResortMaximumW(Number(draft.maximum));
  const displayed = offersLastResort(entry, draft);
  section.hidden = !displayed;
  toggle.disabled = !canEnable && !draft.lastResort;
  (maximum.closest<HTMLElement>('.md-field-row') ?? maximum).hidden = !draft.lastResort;
  maximum.disabled = !canEnable;
  nowMeasured.hidden = !devicePage || !isNowMeasured(entry);
  const action = fields.nowMeasuredAction;
  action.disabled = false;
  help.textContent = nowMeasured.hidden ? resolveLastResortHelp(usableSwitch, canEnable, draft) : '';
  maximumHelp.textContent = draft.maximum !== '' && !maximumIsValid
    ? 'Enter the maximum power in whole watts.'
    : 'Enter the highest total draw of everything this switch powers. '
      + 'PELS makes room for that amount before turning it back on.';
  return displayed && draft.lastResort && (!canEnable || !maximumIsValid);
}

function resolveLastResortHelp(usableSwitch: boolean, canEnable: boolean, draft: SetupDraft): string {
  if (!usableSwitch) return 'Choose an available on/off control to use last-resort control.';
  if (!canEnable) return 'Last-resort control is unavailable.';
  if (draft.lastResort && draft.maximum === '') return 'Enter Maximum power so PELS can limit it as a last resort.';
  return LAST_RESORT_SENTENCE;
}

/** A device page shows Power-limit control On for an unmetered relay that has it on and no Maximum power yet. */
export const withPowerLimitIntent = (entry: DevicePowerSetupEntry | undefined, draft: SetupDraft): SetupDraft => (
  entry && !draft.lastResort && !draft.source && isLastResortOpen(entry) && state.controllableMap[entry.id] === true
    ? { ...draft, lastResort: true } : draft
);
