import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SettingsUiPlanPayload } from '../../contracts/src/settingsUi/plan.ts';
import { acceptOperatingMode } from '../src/ui/operatingMode.ts';
import { state } from '../src/ui/state.ts';
import { uiDeviceFixture } from './helpers/deviceStatusFixture.ts';
// @vitest-environment jsdom


const getApiReadModelMock = vi.fn<() => Promise<SettingsUiPlanPayload>>();

vi.mock('../src/ui/homey.ts', () => ({
  getApiReadModel: () => getApiReadModelMock(),
}));

const { renderDeviceDetailLiveStatus } = await import('../src/ui/deviceDetail/liveStatus.ts');

const installHero = () => {
  document.body.innerHTML = `
    <div id="device-detail-live-status" hidden>
      <span id="device-detail-live-state"></span>
      <span id="device-detail-live-power"></span>
      <span id="device-detail-live-fact" hidden></span>
      <span id="device-detail-live-reason" hidden></span>
    </div>
  `;
};

const planWithReason = (reason: { code: 'cooldown_restore'; remainingSec: number }
  | { code: 'waiting_for_other_devices' }): SettingsUiPlanPayload => ({
  plan: {
    generatedAtMs: Date.now(),
    devices: [uiDeviceFixture({
      id: 'charger',
      name: 'Charger',
      // Required on `SettingsUiPlanDeviceSnapshot` and always written by the
      // producer. They were missing here and the `as SettingsUiPlanPayload`
      // cast hid it; the fixture only "worked" because this surface used to
      // cast the payload instead of parsing it.
      controllable: true,
      available: true,
      currentState: 'on',
      plannedState: 'keep',
      currentDrawKw: 1.2,
      // Every stepped fact on the cluster — there are no flat copies to keep in
      // step with it any more.
      steppedLoad: {
        profile: {
          steps: [{ id: 'step_0', planningPowerW: 0 }, { id: 'low', planningPowerW: 1_000 }],
        },
        reportedStepId: 'low',
        targetStepId: 'medium',
        selectedStepId: 'medium',
        planningPowerKw: 1,
        commandPending: false,
      },
      reason,
    })],
  },
} as SettingsUiPlanPayload);

describe('device-detail live status restore waits', () => {
  beforeEach(() => {
    acceptOperatingMode({ mode: 'metered', generation: 0 });
    installHero();
    state.dryRun = false;
    getApiReadModelMock.mockReset();
  });

  it('shows an active stepped device waiting to increase during its cooldown', async () => {
    getApiReadModelMock.mockResolvedValue(planWithReason({
      code: 'cooldown_restore',
      remainingSec: 18,
    }));

    await renderDeviceDetailLiveStatus('charger');

    expect(document.getElementById('device-detail-live-reason')?.textContent)
      .toBe('Waiting to increase — 18s');
  });

  it('shows an active stepped device queued behind another device', async () => {
    // No `currentState: 'not_applicable'` override any more. It made the device
    // stepped-with-a-known-rung AND not-applicable at once, which the producer
    // cannot emit — a stepped device with a known rung resolves to on/off. The
    // card branch that combination reached is gone; the contract is pinned in
    // `test/unit/observedState.test.ts` (`resolveObservedCurrentState`).
    const payload = planWithReason({ code: 'waiting_for_other_devices' });
    getApiReadModelMock.mockResolvedValue(payload);

    await renderDeviceDetailLiveStatus('charger');

    expect(document.getElementById('device-detail-live-reason')?.textContent)
      .toBe('Waiting to increase — other devices are ahead');
  });

  it('hides a retained action-wait reason when the device is unavailable', async () => {
    const payload = planWithReason({ code: 'cooldown_restore', remainingSec: 18 });
    const device = payload.plan?.devices?.[0];
    if (device) device.status = { ...device.status, kind: 'unavailable', tone: 'warning',
      label: 'Unavailable', reason: null };
    getApiReadModelMock.mockResolvedValue(payload);

    await renderDeviceDetailLiveStatus('charger');

    expect(document.getElementById('device-detail-live-state')?.textContent).toBe('Unavailable');
    expect(document.getElementById('device-detail-live-reason')?.hidden).toBe(true);
  });

  it('keeps a power setup warning visible and clears its warning tone when the reason changes', async () => {
    const payload = planWithReason({ code: 'waiting_for_other_devices' });
    const device = payload.plan?.devices?.[0];
    if (!device) throw new Error('Expected plan device');
    device.status = { ...device.status, kind: 'manual', label: 'Manual', reason: {
      text: 'Set up power use in Homey', tone: 'warning', offersHomeyEnergySetup: true,
    } };
    getApiReadModelMock.mockResolvedValue(payload);
    await renderDeviceDetailLiveStatus('charger');
    const reason = document.getElementById('device-detail-live-reason');
    expect(reason?.textContent).toBe('Set up power use in Homey');
    expect(reason?.dataset.tone).toBe('warning');
    expect(reason?.hidden).toBe(false);

    device.status = { ...device.status, reason: null };
    await renderDeviceDetailLiveStatus('charger');
    expect(reason?.hidden).toBe(true);
    expect(reason?.dataset.tone).toBe('neutral');
  });
});
