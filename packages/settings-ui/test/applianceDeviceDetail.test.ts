import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SettingsUiAppliance } from '../../contracts/src/settingsUi/appliances.ts';
import { createHomeyMock } from './helpers/homeyApiMock';
import { mockDeviceDetailCollaborators } from './helpers/deviceDetailCollaborators.ts';

const dishwasher: SettingsUiAppliance = {
  id: 'aeg', name: 'Kitchen dishwasher', canPause: true, need: 'none', status: { kind: 'idle' },
};

const flushPromises = () => new Promise<void>((resolve) => { setTimeout(resolve, 0); });

type DevicesRead = () => unknown;

const loadOverlay = async (readDevices: DevicesRead = () => ({ devices: [] })) => {
  document.body.innerHTML = `
    <div id="toast"></div>
    <div id="device-detail-overlay" hidden>
      <div id="device-detail-panel">
        <h2 id="device-detail-title"></h2>
        <div class="slide-panel__content">
          <section id="device-detail-appliance" hidden></section>
          <div id="device-detail-live-status" hidden></div>
        </div>
      </div>
    </div>`;
  mockDeviceDetailCollaborators();
  const homeyModule = await import('../src/ui/homey.ts');
  const client = createHomeyMock({
    settings: { appliance_settings: {} },
    apiHandlers: { 'GET /ui_devices': () => readDevices() },
  });
  homeyModule.setHomeyClient(client);
  const { initDeviceDetailHandlers, closeDeviceDetail } = await import('../src/ui/deviceDetail/index.ts');
  const appliances = await import('../src/ui/appliances.tsx');
  initDeviceDetailHandlers();
  return { appliances, client, closeDeviceDetail };
};

const openRequest = (deviceId: string) => document.dispatchEvent(
  new CustomEvent('open-device-detail', { detail: { deviceId, focus: 'top' } }),
);

const panel = () => document.getElementById('device-detail-panel') as HTMLElement;
const overlay = () => document.getElementById('device-detail-overlay') as HTMLElement;

describe('appliance page in the device overlay', () => {
  beforeEach(() => { vi.resetModules(); });
  afterEach(() => { vi.clearAllMocks(); });

  it('opens an appliance as its own page, and a deep link waits for the devices read', async () => {
    const { appliances, closeDeviceDetail } = await loadOverlay();
    openRequest('aeg');
    expect(overlay().hidden).toBe(true);

    await appliances.acceptAppliancesPayload({ devices: [], appliances: [dishwasher] });
    document.dispatchEvent(new CustomEvent('devices-updated', { detail: { devices: [] } }));
    await flushPromises();
    expect(overlay().hidden).toBe(false);
    expect(document.getElementById('device-detail-title')?.textContent).toBe('Kitchen dishwasher');
    expect(panel().hasAttribute('data-appliance-page')).toBe(true);
    expect(panel().querySelector('[data-appliance-status]')?.textContent).toBe('No run planned');

    closeDeviceDetail();
    expect(panel().hasAttribute('data-appliance-page')).toBe(false);
  });

  it('closes the page once its appliance is gone', async () => {
    const { appliances } = await loadOverlay();
    await appliances.acceptAppliancesPayload({ devices: [], appliances: [dishwasher] });
    openRequest('aeg');
    expect(overlay().hidden).toBe(false);
    await appliances.acceptAppliancesPayload({ devices: [], homeScope: { homeId: 'cabin' } });
    expect(overlay().hidden).toBe(true);
    expect(panel().hasAttribute('data-appliance-page')).toBe(false);
  });

  it('shows a saved switch at once, keeps it through a devices read, and puts it back when the write fails', async () => {
    const { appliances, client } = await loadOverlay();
    await appliances.acceptAppliancesPayload({ devices: [], appliances: [dishwasher] });
    openRequest('aeg');
    const enable = () => panel().querySelector('md-switch[data-appliance-field="enabled"]') as HTMLElement & {
      selected: boolean;
    };
    enable().selected = true;
    enable().dispatchEvent(new Event('change'));
    await vi.waitFor(() => expect(client.set).toHaveBeenCalledWith(
      'appliance_settings', { aeg: { enabled: true, readyBy: '07:00', pauseEnabled: false } }, expect.any(Function),
    ));
    await appliances.acceptAppliancesPayload({ devices: [], appliances: [dishwasher] });
    expect(enable().selected).toBe(true);

    client.set.mockImplementationOnce((_key: string, _value: unknown, cb?: (err: Error | null) => void) => {
      cb?.(new Error('offline'));
    });
    enable().selected = false;
    enable().dispatchEvent(new Event('change'));
    expect(enable().selected).toBe(false);
    await vi.waitFor(() => expect(enable().selected).toBe(true));
  });

});
