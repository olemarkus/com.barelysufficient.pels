import type { ChargingAccessStatus } from '../../../contracts/src/chargingControl.ts';
import { CHARGING_ACCESS_CHECK_PATH, CHARGING_ACCESS_PATH } from '../../../contracts/src/chargingControl.ts';
import { callApi } from './homey.ts';
import { formatSettingsError } from './toast.ts';

export type HomeyApiKeyAccessProps = {
  /** `null` until the key's state has been read. */
  access: ChargingAccessStatus | null;
  busy: boolean;
  error: string;
  onLoad(): void;
  onCheck(): void;
  onSave(key: string): Promise<boolean>;
  onRemove(): Promise<boolean>;
};

/**
 * Reads and changes the owner's one Homey API key for the pages whose devices
 * run on it. A saved or removed key changes what PELS can do with them, so the
 * device list is read again after each change (`homey-api-key-changed`, which
 * `realtime.ts` answers); the key is shared, so the charging pages are told too
 * (`charging-control-changed`).
 */
export class HomeyApiKeyAccessController {
  private access: ChargingAccessStatus | null = null;
  private busy = false;
  private error = '';

  constructor(private readonly changed: () => void) {}

  props(): HomeyApiKeyAccessProps {
    return {
      access: this.access, busy: this.busy, error: this.error,
      onLoad: () => { void this.load(); },
      onCheck: () => { void this.perform(() => callApi('POST', CHARGING_ACCESS_CHECK_PATH)); },
      onSave: (key) => this.perform(() => callApi('PUT', CHARGING_ACCESS_PATH, { key })),
      onRemove: () => this.perform(() => callApi('DELETE', CHARGING_ACCESS_PATH)),
    };
  }

  async load(): Promise<void> {
    this.busy = true;
    this.changed();
    try { await this.read(); } catch { /* The retry view says so. */ }
    finally { this.busy = false; this.changed(); }
  }

  private async read(): Promise<void> {
    this.access = await callApi<ChargingAccessStatus>('GET', CHARGING_ACCESS_PATH);
  }

  private async perform(operation: () => Promise<unknown>): Promise<boolean> {
    this.busy = true;
    this.error = '';
    this.changed();
    try {
      await operation();
      await this.read();
      return true;
    } catch (failure) {
      try { await this.read(); } catch { /* Keep the last loaded state if refresh also fails. */ }
      this.error = formatSettingsError(failure, 'The Homey API key could not be saved. Try again.');
      return false;
    } finally {
      this.busy = false;
      this.changed();
      document.dispatchEvent(new Event('homey-api-key-changed'));
      document.dispatchEvent(new Event('charging-control-changed'));
    }
  }
}
