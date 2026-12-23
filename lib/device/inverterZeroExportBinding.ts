import type {
  InverterZeroExportSurface, ZeroExportRestore, ZeroExportSetting,
} from '../../packages/contracts/src/inverterControl';

type ZeroExportCard = { actionId: string; args: Readonly<Record<string, unknown>> };

/**
 * How an inverter's own app holds export at zero. The integration states what
 * its setting reads as and which actions switch it; `InverterAppActions` owns
 * the I/O.
 */
export type InverterZeroExportActionBinding = {
  kind: 'app_actions';
  appUri: string;
  surface: InverterZeroExportSurface;
  /** The capability that reports the setting zero export replaces. */
  settingCapabilityId: string;
  /** `undefined` for a value that says nothing about the setting. */
  readSetting(value: unknown): ZeroExportSetting | undefined;
  /** The app's card that starts zero export, with its arguments besides the device. */
  start: ZeroExportCard;
  /** The card that puts the setting recorded before the start back. */
  stop: { actionId: string; args(restore: ZeroExportRestore): ZeroExportCard['args'] };
};

export type InverterZeroExportBinding = { kind: 'none' } | InverterZeroExportActionBinding;
