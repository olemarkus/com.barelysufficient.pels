// The transport half of an appliance whose own app starts, pauses and resumes
// its program: what PELS reads of it, what it needs from the owner, the cards
// it runs, and that its program reports reach PELS live although it is not a
// managed device. The SDK seam is simulated; the key owner's runner is
// observed, so no HTTP leaves the test.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type Homey from 'homey';
import { HOMEY_FLOW_API_KEY } from '../../lib/device/transport/homeyActionAccess';
import { HomeyActionAccessError } from '../../lib/device/transport/homeyActionAccessError';
import { HomeyActionRunError } from '../../lib/device/transport/homeyActionRunError';
import { HomeyRequestTimeoutError } from '../../lib/utils/errorUtils';
import type { ApplianceProgramCommand } from '../../lib/ports/appliance';
import type { HomeyDeviceLike, Logger } from '../../lib/utils/types';
import { createTestDeviceTransport, initWithLiveFeed, seedTransportDevices } from '../helpers/deviceTransportHarness';
import { HOMEY_DEVICE_FIELDS, homeyDevice } from '../helpers/homeyDevicePayload';
import { emitCapability } from '../helpers/liveFeedSocketHarness';
import { mockHomeyInstance } from '../mocks/homey';

const noop = (): void => undefined;
const logger: Logger = {
  log: noop, error: noop,
  structuredLog: { info: noop, error: noop, debug: noop, warn: noop } as unknown as Logger['structuredLog'],
};
const READ_AT = '2026-12-01T10:00:00.000Z';
const AEG = 'homey:app:com.electrolux-aeg.ocp';
const HOME_CONNECT = 'homey:app:com.home-connect';
const AEG_CARD = `${AEG}:execute_dishwasher_command`;
const HOME_CONNECT_CARD = `${HOME_CONNECT}:remote_start`;

const entry = <T,>(value: T, setable = false) => ({ value, setable, lastUpdated: READ_AT });

const aeg = (state = 'Ready To Start'): HomeyDeviceLike => ({ ...HOMEY_DEVICE_FIELDS,
  id: 'aeg', name: 'Dishwasher', class: 'washer_and_dryer', driverId: `${AEG}:dishwasher`, ownerUri: AEG,
  capabilities: ['onoff', 'measure_applianceState', 'measure_remoteControl', 'measure_timeToEnd'],
  capabilitiesObj: {
    onoff: entry(false, true), measure_applianceState: entry(state),
    measure_remoteControl: entry('Enabled'), measure_timeToEnd: entry(135),
  },
  available: true, ready: true,
});

const homeConnect = (): HomeyDeviceLike => ({ ...HOMEY_DEVICE_FIELDS,
  id: 'hc', name: 'Dishwasher', class: 'other', driverId: `${HOME_CONNECT}:dishwasher`, ownerUri: HOME_CONNECT,
  capabilities: ['onoff', 'remote_control_start_allowed', 'bshc_string.progress', 'bshc_string.remaining_time'],
  capabilitiesObj: {
    onoff: entry(true, true), remote_control_start_allowed: entry(true),
    'bshc_string.progress': entry('0%'), 'bshc_string.remaining_time': entry('120:00'),
  },
  available: true, ready: true,
});

const setup = async (devices: HomeyDeviceLike[], cards: string[], liveFeed = false) => {
  const original = mockHomeyInstance.api.get.bind(mockHomeyInstance.api);
  vi.spyOn(mockHomeyInstance.api, 'get').mockImplementation(async (path: string) => (
    path === 'manager/flow/flowcardaction' ? cards.map((id) => ({ id })) : original(path)
  ));
  const transport = createTestDeviceTransport(mockHomeyInstance as unknown as Homey.App, logger);
  if (liveFeed) await initWithLiveFeed(transport);
  await seedTransportDevices(transport, devices);
  await transport.batteryAppActions.refreshCards();
  const run = vi.spyOn(transport.chargingAccess, 'runAction').mockResolvedValue(undefined);
  return { transport, run, hosts: transport.applianceAppActions };
};

const command = (deviceId: string, action: ApplianceProgramCommand['action']): ApplianceProgramCommand => (
  { deviceId, action }
);

describe('appliances run through their own app', () => {
  beforeEach(() => { mockHomeyInstance.settings.set(HOMEY_FLOW_API_KEY, 'saved-key'); });
  afterEach(() => {
    vi.restoreAllMocks();
    mockHomeyInstance.settings.unset(HOMEY_FLOW_API_KEY);
  });

  it('reads an unmanaged appliance from the raw read and admits neither machine as a device', async () => {
    const socket = homeyDevice({ id: 'socket', name: 'Socket', class: 'socket' }, {
      onoff: { value: true, setable: true, lastUpdated: READ_AT }, measure_power: { value: 40, lastUpdated: READ_AT },
    });
    const h = await setup([aeg(), homeConnect(), socket], [AEG_CARD, HOME_CONNECT_CARD]);
    expect(h.hosts.devices()).toEqual([
      { id: 'aeg', name: 'Dishwasher', pausable: true, showsOwnerStop: true, observation: {
        kind: 'read', state: 'idle', remoteStartEnabled: true, remoteStartOffered: true, remainingMinutes: 135,
        progressMark: JSON.stringify(['READY_TO_START', 135]),
      } },
      { id: 'hc', name: 'Dishwasher', pausable: false, showsOwnerStop: false, observation: {
        kind: 'read', state: 'progress', remoteStartEnabled: true, remoteStartOffered: true, remainingMinutes: 120,
        progressMark: JSON.stringify('0%'),
      } },
    ]);
    // Without its withheld onoff an appliance has no facet to admit; a plain socket beside it does.
    expect(h.transport.getSnapshot().map(({ id }) => id)).toEqual(['socket']);
  });

  it('starts, pauses and resumes an AEG program on its command card', async () => {
    const h = await setup([aeg()], [AEG_CARD]);
    for (const action of ['start', 'pause', 'resume'] as const) {
      expect(h.hosts.readiness('aeg', action)).toBe('ready');
      expect(await h.hosts.run(command('aeg', action))).toBe('sent');
      expect(h.run).toHaveBeenLastCalledWith('aeg', {
        ownerUri: AEG, cardId: AEG_CARD, args: { device: { id: 'aeg' }, what: action.toUpperCase() },
      }, 'appliance', expect.any(Function));
    }
  });

  it('starts a Home Connect program on its remote start card and offers no pause', async () => {
    const h = await setup([homeConnect()], [HOME_CONNECT_CARD]);
    expect(await h.hosts.run(command('hc', 'start'))).toBe('sent');
    expect(h.run).toHaveBeenLastCalledWith('hc', {
      ownerUri: HOME_CONNECT, cardId: HOME_CONNECT_CARD, args: { device: { id: 'hc' } },
    }, 'appliance', expect.any(Function));
    expect(h.hosts.readiness('hc', 'pause')).toBe('app_action');
    expect(await h.hosts.run(command('hc', 'pause'))).toBe('unsent');
    expect(h.run).toHaveBeenCalledTimes(1);
  });

  it('sends nothing when the app does not offer the card', async () => {
    const h = await setup([aeg()], []);
    expect(h.hosts.readiness('aeg', 'start')).toBe('app_action');
    expect(await h.hosts.run(command('aeg', 'start'))).toBe('unsent');
    expect(h.run).not.toHaveBeenCalled();
  });

  it('reads the cards again on a miss, so an app added since the last read is ready, at most once a minute', async () => {
    const cards: string[] = [];
    const h = await setup([homeConnect()], cards);
    const cardReads = () => vi.mocked(mockHomeyInstance.api.get).mock.calls
      .filter(([path]) => path === 'manager/flow/flowcardaction').length;
    const before = cardReads();
    const reads = () => cardReads() - before;
    // Let a read under way land before the clock moves on.
    const settle = () => new Promise((resolve) => { setTimeout(resolve, 10); });
    const startedAtMs = Date.now();
    const clock = vi.spyOn(Date, 'now');
    // A read under a minute old is not read again, however often the card is asked for.
    clock.mockReturnValue(startedAtMs + 30_000);
    expect(h.hosts.readiness('hc', 'start')).toBe('app_action');
    expect(h.hosts.readiness('hc', 'start')).toBe('app_action');
    expect(reads()).toBe(0);
    // Still missing a minute on: one read, and the miss stands until a minute after it.
    clock.mockReturnValue(startedAtMs + 61_000);
    expect(h.hosts.readiness('hc', 'start')).toBe('app_action');
    await vi.waitFor(() => { expect(reads()).toBe(1); });
    await settle();
    clock.mockReturnValue(startedAtMs + 100_000);
    expect(h.hosts.readiness('hc', 'start')).toBe('app_action');
    expect(reads()).toBe(1);
    // A read that fails counts too: the miss is not read again within the minute after it.
    vi.mocked(mockHomeyInstance.api.get).mockRejectedValueOnce(new Error('Homey is busy'));
    clock.mockReturnValue(startedAtMs + 122_000);
    expect(h.hosts.readiness('hc', 'start')).toBe('app_action');
    await vi.waitFor(() => { expect(reads()).toBe(2); });
    await settle();
    clock.mockReturnValue(startedAtMs + 150_000);
    expect(h.hosts.readiness('hc', 'start')).toBe('app_action');
    expect(reads()).toBe(2);
    // The app is installed: the next read past the minute finds its card.
    cards.push(HOME_CONNECT_CARD);
    clock.mockReturnValue(startedAtMs + 183_000);
    expect(h.hosts.readiness('hc', 'start')).toBe('app_action');
    await vi.waitFor(() => { expect(h.hosts.readiness('hc', 'start')).toBe('ready'); });
    expect(reads()).toBe(3);
    expect(await h.hosts.run(command('hc', 'start'))).toBe('sent');
  });

  it('says the appliance needs a Homey API key and sends nothing without one', async () => {
    mockHomeyInstance.settings.unset(HOMEY_FLOW_API_KEY);
    const h = await setup([aeg()], [AEG_CARD]);
    expect(h.hosts.readiness('aeg', 'start')).toBe('homey_api_key');
    expect(await h.hosts.run(command('aeg', 'start'))).toBe('unsent');
    expect(h.run).not.toHaveBeenCalled();
  });

  it('asks for Flow permission when Homey refuses the key', async () => {
    const h = await setup([aeg()], [AEG_CARD]);
    vi.spyOn(h.transport.chargingAccess, 'status').mockReturnValue({ configured: true, state: 'permission_denied' });
    expect(h.hosts.readiness('aeg', 'start')).toBe('flow_permission');
    expect(await h.hosts.run(command('aeg', 'start'))).toBe('unsent');
  });

  it('reports a run the app answered with an error as refused', async () => {
    const h = await setup([aeg()], [AEG_CARD]);
    h.run.mockRejectedValueOnce(new HomeyActionRunError('action_error'));
    expect(await h.hosts.run(command('aeg', 'pause'))).toBe('refused');
  });

  it('reports a run with no answer as unknown, and one that never left PELS as unsent', async () => {
    const h = await setup([aeg()], [AEG_CARD]);
    h.run.mockRejectedValueOnce(new HomeyRequestTimeoutError('POST', 'run'));
    expect(await h.hosts.run(command('aeg', 'start'))).toBe('unknown');
    h.run.mockRejectedValueOnce(new HomeyActionRunError('http_status', 500));
    expect(await h.hosts.run(command('aeg', 'start'))).toBe('unknown');
    // Homey refused the key (401 or 403), the key was not ready, or this Homey's address is unknown: nothing ran.
    h.run.mockRejectedValueOnce(new HomeyActionAccessError('permission_denied'));
    expect(await h.hosts.run(command('aeg', 'start'))).toBe('unsent');
    h.run.mockRejectedValueOnce(new HomeyActionRunError('homey_address_unavailable'));
    expect(await h.hosts.run(command('aeg', 'start'))).toBe('unsent');
    h.run.mockRejectedValueOnce(new HomeyActionRunError('wrong_homey'));
    expect(await h.hosts.run(command('aeg', 'start'))).toBe('unsent');
  });

  it('hears an unmanaged appliance live on its own capability feed', async () => {
    const h = await setup([aeg()], [AEG_CARD], true);
    await emitCapability('aeg', 'measure_applianceState', 'Running');
    expect(h.hosts.devices()[0]?.observation).toMatchObject({ state: 'running', remoteStartOffered: false });
    await emitCapability('aeg', 'measure_applianceState', 'Washing');
    expect(h.hosts.devices()[0]?.observation).toMatchObject({ state: 'running' });
  });
});
