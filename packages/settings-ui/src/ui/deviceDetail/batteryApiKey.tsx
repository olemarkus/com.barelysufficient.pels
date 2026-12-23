import { render } from 'preact';
import { HomeyApiKeyAccessController } from '../homeyApiKeyAccess.ts';
import type { HomeyApiKeyCopy } from '../views/HomeyApiKeySetup.tsx';
import { HOMEY_API_KEY_HINT, HomeyApiKeyBlock } from '../views/HomeyApiKeyBlock.tsx';
import type { SettingsUiDeviceDetailItem } from '../deviceUtils.ts';

const CONTAINER_ID = 'device-detail-battery-api-key';

const KEY_COPY: HomeyApiKeyCopy = {
  states: {
    not_configured: 'A Homey API key is needed for PELS to control this battery.',
    not_checked: 'Check the saved key to let PELS control this battery.',
    ready: 'API key verified.',
    permission_denied: 'The key needs Flow permission. Replace it with a key that has this permission.',
    unavailable: 'Homey access is unavailable. Check the key and try again.',
  },
  hint: HOMEY_API_KEY_HINT,
};

let selectedDeviceId = '';
let loadVersion = 0;

/**
 * The Homey API key block on the device page of a battery PELS drives through
 * its app's Flow actions (`batteryUsesHomeyApiKey`), on the same routes and
 * key as charger current. Hidden for every other device.
 */
export function setBatteryApiKeyDevice(device: SettingsUiDeviceDetailItem | null): void {
  const deviceId = device?.batteryUsesHomeyApiKey === true ? device.id : '';
  if (deviceId === selectedDeviceId) return;
  selectedDeviceId = deviceId;
  const version = ++loadVersion;
  const container = document.getElementById(CONTAINER_ID);
  if (!container) return;
  render(null, container);
  if (!deviceId) return;
  const keyAccess = new HomeyApiKeyAccessController(() => {
    if (version === loadVersion) render(<HomeyApiKeyBlock keyAccess={keyAccess.props()} copy={KEY_COPY} />, container);
  });
  void keyAccess.load();
}
