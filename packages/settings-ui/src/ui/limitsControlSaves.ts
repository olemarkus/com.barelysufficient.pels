import {
  readAcceptedCapacityScalars, saveCapacityEnabledSettings, saveCapacityFieldCommand,
} from './capacity.ts';
import { settingsCapacityEnabledInput } from './dom.ts';
import { allowLimitsSave } from './limitUsageAlerts.ts';
import { logSettingsError } from './logging.ts';
import { readMainFuseForm, readSavedMainFuse } from './mainFuseControls.ts';
import {
  isGridImportLimitIncomplete,
  readCapacityMarginForm,
  readCapacityTargetForm,
  readGridImportLimitForm,
  readPowerLimitFormView,
  refreshPowerLimitControls,
} from './powerLimitControls.ts';
import { showToastError } from './toast.ts';

/**
 * The Limits controls that save their own setting alone: Main fuse, the Grid
 * import limit switch and field, the Peak demand target switch and the safety
 * margin. A margin correction can also save an edited peak demand target.
 * An untouched built-in target still needs an answer to setup's `Keep` /
 * `Change target` question. Each save asks before lowering a limit below the
 * home's usage (`allowLimitsSave`).
 */

const LIMITS_SAVED = 'Limits & safety saved.';
const LIMITS_SAVE_FAILED = 'Failed to save limits and safety settings.';

const reportFailedSave = async (error: unknown, message: string, context: string): Promise<void> => {
  await logSettingsError(message, error, context);
  await showToastError(error, LIMITS_SAVE_FAILED);
};

export const autoSaveMainFuse = async (): Promise<void> => {
  try {
    const mainFuse = readMainFuseForm();
    const stored = readAcceptedCapacityScalars();
    if (!(await allowLimitsSave({ ...stored, mainFuse }, stored))) return;
    await saveCapacityFieldCommand({ kind: 'main-fuse', mainFuse }, LIMITS_SAVED);
  } catch (error) {
    await reportFailedSave(error, 'Failed to save the main fuse', 'autoSaveMainFuse');
  }
};

export const autoSaveGridImportLimit = async (): Promise<void> => {
  // The field's own hint says what is missing; a save now would only fail.
  if (isGridImportLimitIncomplete()) { refreshPowerLimitControls(); return; }
  try {
    const gridImportLimitKw = readGridImportLimitForm();
    const stored = readAcceptedCapacityScalars();
    if (!(await allowLimitsSave({ ...stored, gridImportLimitKw, mainFuse: readSavedMainFuse() }, stored))) return;
    await saveCapacityFieldCommand({ kind: 'grid-import-limit', gridImportLimitKw }, LIMITS_SAVED);
  } catch (error) {
    await reportFailedSave(error, 'Failed to save the grid import limit', 'autoSaveGridImportLimit');
  }
};

export const autoSaveCapacityEnabled = async (): Promise<void> => {
  try {
    const capacityEnabled = settingsCapacityEnabledInput?.selected === true;
    const stored = readAcceptedCapacityScalars();
    if (!(await allowLimitsSave({ ...stored, capacityEnabled, mainFuse: readSavedMainFuse() }, stored))) return;
    await saveCapacityEnabledSettings(capacityEnabled);
  } catch (error) {
    await reportFailedSave(error, 'Failed to save the peak demand target switch', 'autoSaveCapacityEnabled');
  }
};

const savePeakDemandFields = async (changed: 'target' | 'margin'): Promise<void> => {
  try {
    const stored = readAcceptedCapacityScalars();
    const form = readPowerLimitFormView();
    const saveTarget = changed === 'target' || (form?.capacityEnabled === true
      && form.limitKw !== null && form.limitKw !== stored.limitKw);
    const limitKw = saveTarget ? readCapacityTargetForm() : stored.limitKw;
    const marginKw = readCapacityMarginForm();
    await saveCapacityFieldCommand(
      saveTarget ? { kind: 'peak-target', limitKw, marginKw } : { kind: 'margin', marginKw }, LIMITS_SAVED,
    );
  } catch (error) {
    await reportFailedSave(error, 'Failed to save peak demand settings', 'savePeakDemandFields');
  }
};

export const autoSaveCapacityTarget = (): Promise<void> => savePeakDemandFields('target');
export const autoSaveCapacityMargin = (): Promise<void> => savePeakDemandFields('margin');
