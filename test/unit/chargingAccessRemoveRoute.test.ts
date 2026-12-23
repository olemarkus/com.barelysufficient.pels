// The settings UI's key removal: PELS stops driving every battery that runs on
// the owner's Homey API key before the key goes, and an unreadable claim list
// keeps the key and says why.
import {
  HOMEY_API_KEY_CLAIMS_UNREADABLE_MESSAGE, HOMEY_API_KEY_INVERTER_HELD_MESSAGE, chargingControlRoutes,
} from '../../setup/api/chargingControlRoutes';
import type { ApiContext } from '../../setup/api/defineRoutes';

const buildHomey = (removal: 'removed' | 'claim_records_unreadable', saved: Record<string, unknown> = {}) => {
  const order: string[] = [];
  const access = {
    remove: vi.fn(() => { order.push('key_removed'); }),
    status: vi.fn(() => ({ configured: false, state: 'not_configured' as const })),
  };
  const batteryControl = {
    stopBeforeHomeyApiKeyRemoval: vi.fn(async (removeKey: () => void) => {
      order.push('stop');
      if (removal === 'removed') removeKey();
      return removal;
    }),
  };
  const logger = { error: vi.fn(), warn: vi.fn(), info: vi.fn() };
  const app = { deviceManager: { chargingAccess: access }, batteryControl, getApiStructuredLogger: () => logger };
  const settings = { getKeys: () => Object.keys(saved), get: (key: string) => saved[key] ?? null };
  return { homey: { app, settings } as unknown as ApiContext['homey'], access, order };
};

describe('ui_charging_access_remove', () => {
  it('removes the key only after PELS stopped driving the batteries that run on it', async () => {
    const { homey, access, order } = buildHomey('removed');

    await expect(chargingControlRoutes.ui_charging_access_remove({ homey }))
      .resolves.toEqual({ configured: false, state: 'not_configured' });

    expect(order).toEqual(['stop', 'key_removed']);
    expect(access.remove).toHaveBeenCalledTimes(1);
  });

  it('keeps the key and says why when the battery claims cannot be read', async () => {
    const { homey, access } = buildHomey('claim_records_unreadable');

    await expect(chargingControlRoutes.ui_charging_access_remove({ homey }))
      .rejects.toThrow(HOMEY_API_KEY_CLAIMS_UNREADABLE_MESSAGE);

    expect(access.remove).not.toHaveBeenCalled();
  });

  it('keeps the key while an inverter PELS holds at zero export needs it, before any battery stops', async () => {
    const { homey, access, order } = buildHomey('removed', { 'inverter_curtailment_claim.pv': {
      kind: 'zero_export', restore: { kind: 'app' }, phase: 'engaged', claimedAtMs: 1000,
    } });

    await expect(chargingControlRoutes.ui_charging_access_remove({ homey }))
      .rejects.toThrow(HOMEY_API_KEY_INVERTER_HELD_MESSAGE);

    expect(order).toEqual([]);
    expect(access.remove).not.toHaveBeenCalled();
  });
});

describe('Deye discharge hold access', () => {
  it('routes Deye changes through explicit provider actions without removing the Homey key', async () => {
    const { homey: base, access } = buildHomey('removed');
    const systemStatus = { enabled: false, state: 'disabled' };
    const deyeDischargeHold = {
      status: vi.fn(() => systemStatus),
      save: vi.fn(async () => systemStatus),
      disable: vi.fn(async () => systemStatus),
      acknowledge: vi.fn(async () => systemStatus),
    };
    const homey = { app: { ...base.app, deyeDischargeHold } } as unknown as ApiContext['homey'];
    const query = { provider: 'deye' };
    const setup = { region: 'eu' };

    await expect(chargingControlRoutes.ui_charging_access({ homey, query })).resolves.toEqual(systemStatus);
    await chargingControlRoutes.ui_charging_access_save({ homey, query, body: setup });
    await chargingControlRoutes.ui_charging_access_check({ homey, query, body: { provider: 'deye', action: 'disable' } });
    const recovery = { provider: 'deye', action: 'acknowledge', confirmedOrderSettled: true };
    await chargingControlRoutes.ui_charging_access_check({ homey, query, body: recovery });

    expect(deyeDischargeHold.save).toHaveBeenCalledWith(setup);
    expect(deyeDischargeHold.disable).toHaveBeenCalledTimes(1);
    expect(deyeDischargeHold.acknowledge).toHaveBeenCalledWith(recovery);
    expect(access.remove).not.toHaveBeenCalled();
  });
});
