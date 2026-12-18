import type { SettingsPort } from '../ports/homeyRuntime';
import { MODE_TARGET_OWNERSHIP_STATE, type HomeId } from '../utils/settingsKeys';
import { isPlausibleDeviceHomeAssignmentsBlob, normalizeDeviceHomeAssignments } from './homeConfig';
import { classifyListedRead } from './homeRegistryStore';
import type { ModeTargetOwnershipRead, ModeTargetOwnershipStore } from './modeOwnershipTransfer';

const isPlainRecord = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
};

const isPlausibleLedger = (value: unknown): value is Record<string, HomeId> => (
  isPlainRecord(value) && isPlausibleDeviceHomeAssignmentsBlob(value)
);

/**
 * The `mode_target_ownership_state` key: the last owner whose mode target
 * transfer completed, per thermostat. The key list decides absence
 * (`classifyListedRead`): only a key never written reads `unwritten`, the one
 * state that lets the transfer seed the ledger from current membership. A
 * listed key that reads empty, junk or any entry the normaliser would drop
 * reads `suspect` as a whole, never a quietly shrunken ledger.
 */
export class HomeModeOwnershipStore implements ModeTargetOwnershipStore {
  constructor(private readonly settings: SettingsPort) {}

  read(): ModeTargetOwnershipRead {
    const read = classifyListedRead(
      this.settings, MODE_TARGET_OWNERSHIP_STATE, isPlausibleLedger, normalizeDeviceHomeAssignments,
    );
    return read.state === 'present' ? { state: 'present', owners: read.value } : read;
  }

  write(owners: ReadonlyMap<string, HomeId>): boolean {
    const value = Object.fromEntries(owners);
    if (!isPlausibleLedger(value)) return false;
    try {
      this.settings.set(MODE_TARGET_OWNERSHIP_STATE, value);
      return true;
    } catch {
      return false;
    }
  }
}
