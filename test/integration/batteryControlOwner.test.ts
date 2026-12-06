// The battery control owner as one layer: claim admission, the durable claim
// record and every hand-back lane. Its outward seams — the settings store, the
// actuator's storage intents, the battery and membership reads, and the clock —
// are doubles. The same owner over the real transport is covered in
// homeBatteryClaimLifecycle.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HomeBatteryControlOwner } from '../../lib/battery/batteryControlOwner';
import { BATTERY_RELEASE_RETRY_BACKOFF_MS } from '../../lib/battery/pendingHandBacks';
import { BatteryManagedSettings } from '../../lib/battery/batteryControlSettings';
import type { BatteryCommandKeepAlive, BatteryControlRead, LegacyBatteryTargetRead } from '../../lib/ports/batteryControlOwner';
import type { SettingsPort } from '../../lib/ports/homeyRuntime';
import type { StorageCommand, StorageControlBinding } from '../../lib/ports/storageCommand';
import { POWER_SAMPLE_STALE_SHED_TIMEOUT_MS } from '../../lib/power/sampleFreshness';
import type { ObservedDeviceStateRefreshPayload } from '../../packages/contracts/src/observedDeviceState';
import type { ObservedDeviceState } from '../../packages/contracts/src/types';
import { BATTERY_CONTROL_DEVICES, PER_DEVICE_BATTERY_CLAIM_KEY_PREFIX } from '../../lib/utils/settingsKeys';
import { CONTROL_COMMAND_CONFIRMATION_MS } from '../../lib/ports/controlCommandConfirmation';
import { captureLogger } from '../utils/loggerCapture';

const BATTERY = 'battery-1';
const OTHER = 'battery-2';
const CLAIM_KEY = `${PER_DEVICE_BATTERY_CLAIM_KEY_PREFIX}${BATTERY}`;
const T0 = Date.UTC(2026, 9, 5, 12, 0, 0);
/** The confirmation window after a claim at T0 is over: another claim value then is a takeover. */
const WINDOW_OVER = T0 + CONTROL_COMMAND_CONFIRMATION_MS;

const settingsStore = (initial: Record<string, unknown> = {}): SettingsPort => {
  const values = new Map<string, unknown>([['capacity_limit_kw', 10], ...Object.entries(initial)]);
  return {
    get: (key) => (values.has(key) ? values.get(key) : null),
    set: (key, value) => { values.set(key, value); },
    unset: (key) => { values.delete(key); },
    getKeys: () => [...values.keys()],
  };
};

/** A setpoint surface holds each setpoint until the next. */
const HOLDS_UNTIL_NEXT = (): BatteryCommandKeepAlive => ({ kind: 'none' });

const setpointBattery = (claimValue: string, observedAtMs = T0 - 60_000): BatteryControlRead => ({
  kind: 'setpoint',
  surface: {
    kind: 'setpoint',
    response: { kind: 'delivers_setpoint', claimValue: 'homey' },
    claim: {
      capabilityId: 'target_power_mode',
      values: ['homey', 'anti_feed', 'manual'],
      rejection: 'unanswered',
    },
    range: { minW: -2500, maxW: 2500, stepW: 1, excludeMinW: 0, excludeMaxW: 0 },
  },
  claim: { value: claimValue, observedAtMs },
  keepAliveFor: HOLDS_UNTIL_NEXT, pacing: { kind: 'unpaced' },
});

const record = (previousValue: string, claimedAtMs = T0 - 3_600_000) => ({
  capabilityId: 'target_power_mode',
  previousValue,
  claimedAtMs,
});

const refresh = (...deviceIds: string[]): ObservedDeviceStateRefreshPayload => ({
  entries: deviceIds.map((id) => ({ observationSeq: 1, observedAtMs: T0, observed: { id } as ObservedDeviceState })),
});

const buildOwner = (params: {
  settings?: SettingsPort;
  batteries?: Record<string, BatteryControlRead>;
  mainMember?: boolean;
  unsettledMembership?: boolean;
  powerLimitEnabled?: boolean;
  fenced?: boolean;
  dryRun?: boolean;
  readLegacyTarget?: (deviceId: string) => LegacyBatteryTargetRead;
  apply?: (command: StorageCommand) => Promise<{ requested: boolean }>;
} = {}) => {
  const settings = params.settings ?? settingsStore();
  const batteries: Record<string, BatteryControlRead> = params.batteries ?? { [BATTERY]: setpointBattery('anti_feed') };
  const commands: StorageCommand[] = [];
  const owner = new HomeBatteryControlOwner(
    settings,
    new BatteryManagedSettings(settings),
    {
      apply: async (command: StorageCommand) => {
        commands.push(command);
        return params.apply ? params.apply(command) : { requested: true };
      },
    },
    {
      readBatteryControl: (deviceId) => batteries[deviceId] ?? { kind: 'unobserved', cause: 'unknown' },
      batteryAppActions: {
        readLegacyTarget: params.readLegacyTarget ?? ((deviceId) => {
          const battery = batteries[deviceId];
          return battery?.kind === 'app_actions' ? { kind: 'resolved', target: battery.target }
            : { kind: 'unavailable', reasonCode: 'battery_unread' };
        }),
      },
    },
    {
      readMembership: () => {
        if (params.unsettledMembership) return 'unsettled';
        return params.mainMember === false ? 'other' : 'main';
      },
      isPowerLimitEnabled: () => params.powerLimitEnabled ?? true,
    },
    () => params.fenced ?? false,
    () => params.dryRun ?? false,
  );
  return { owner, settings, commands, batteries };
};

/** Let the owner's hand-back promises run. */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('HomeBatteryControlOwner admission', () => {
  it('writes no claim over another value inside the confirmation window, and respects it as a takeover after', async () => {
    const { owner, batteries, settings, commands } = buildOwner();
    owner.admitClaim(BATTERY);
    batteries[BATTERY] = setpointBattery('manual', T0 + 1000);
    vi.setSystemTime(T0 + 2000);

    expect(owner.admitClaim(BATTERY)).toEqual({ status: 'refused', reason: 'claim_contested' });
    expect(owner.readControl(BATTERY)).toMatchObject({ admissible: true, handBackDeferred: false });
    expect(owner.isManaged(BATTERY)).toBe(true);

    vi.setSystemTime(WINDOW_OVER);
    expect(owner.admitClaim(BATTERY)).toEqual({ status: 'refused', reason: 'control_disabled' });
    await owner.releaseClaim(BATTERY, 'not_admissible');
    expect(commands).toEqual([]);
    expect(settings.get(BATTERY_CONTROL_DEVICES)).toEqual({ [BATTERY]: false });
    vi.setSystemTime(T0 + 4 * 60 * 60_000);
    expect(buildOwner({ settings, batteries }).owner.admitClaim(BATTERY))
      .toEqual({ status: 'refused', reason: 'control_disabled' });
  });

  it('logs a takeover once, though turning Managed off hands the battery back in the same turn', async () => {
    const { owner, batteries } = buildOwner();
    owner.admitClaim(BATTERY);
    batteries[BATTERY] = setpointBattery('manual', T0 + 1000);
    vi.setSystemTime(WINDOW_OVER);
    const logs = captureLogger('info');
    owner.admitClaim(BATTERY);
    await settle();

    expect(logs.findEvents('battery_control_claim_lost')).toHaveLength(1);
    expect(logs.findEvents('battery_control_claim_superseded')).toHaveLength(1);
    logs.restore();
  });

  it('turns Managed off after a takeover and adopts the battery\'s new mode when the owner turns it back on', async () => {
    const { owner, batteries, settings } = buildOwner();
    owner.admitClaim(BATTERY);
    batteries[BATTERY] = setpointBattery('manual', T0 + 1000);
    vi.setSystemTime(WINDOW_OVER);
    owner.admitClaim(BATTERY);
    await settle();
    expect(owner.isManaged(BATTERY)).toBe(false);
    expect(owner.wasTakenOver(BATTERY)).toBe(true);

    // The owner's Managed toggle: a plain settings write, applied by the owner.
    settings.set(BATTERY_CONTROL_DEVICES, { [BATTERY]: true });
    owner.applyControlSettings();

    expect(owner.isManaged(BATTERY)).toBe(true);
    expect(owner.wasTakenOver(BATTERY)).toBe(false);
    expect(owner.admitClaim(BATTERY)).toEqual({ status: 'admitted' });
    expect(settings.get(CLAIM_KEY)).toMatchObject({ previousValue: 'manual' });
  });

  it('keeps the last Managed map when a later read of it fails', async () => {
    const { owner, settings, commands } = buildOwner();
    expect(owner.admitClaim(BATTERY)).toEqual({ status: 'admitted' });

    settings.set(BATTERY_CONTROL_DEVICES, 'junk');
    owner.applyControlSettings();
    await settle();

    expect(owner.isManaged(BATTERY)).toBe(true);
    expect(commands).toEqual([]);
  });

  it('applies a stored re-enable instead of overwriting it when a takeover is seen before its settings event', () => {
    // A takeover turned Managed off and its record is still kept.
    const settings = settingsStore({ [CLAIM_KEY]: record('anti_feed'), [BATTERY_CONTROL_DEVICES]: { [BATTERY]: false } });
    const { owner } = buildOwner({ settings, batteries: { [BATTERY]: setpointBattery('manual', T0 - 1000) } });
    expect(owner.isManaged(BATTERY)).toBe(false);

    // The owner turns Managed back on; a snapshot commits before the settings event is applied.
    settings.set(BATTERY_CONTROL_DEVICES, { [BATTERY]: true });
    owner.onSnapshotCommitted(refresh(BATTERY));

    expect(settings.get(BATTERY_CONTROL_DEVICES)).toEqual({ [BATTERY]: true });
    expect(owner.isManaged(BATTERY)).toBe(true);
    expect(settings.get(CLAIM_KEY)).toBeNull();
  });

  it('warns when the takeover record of a battery turned back on cannot be removed', () => {
    // A previous run's record, with the owner's mode change after it: the
    // takeover that turned Managed off.
    const base = settingsStore({ [CLAIM_KEY]: record('anti_feed'), [BATTERY_CONTROL_DEVICES]: { [BATTERY]: false } });
    const settings: SettingsPort = {
      ...base,
      unset: (key) => {
        if (key === CLAIM_KEY) throw new Error('settings write failed');
        base.unset(key);
      },
    };
    const { owner } = buildOwner({ settings, batteries: { [BATTERY]: setpointBattery('manual', T0 - 1000) } });

    const logs = captureLogger('info');
    settings.set(BATTERY_CONTROL_DEVICES, { [BATTERY]: true });
    owner.applyControlSettings();
    expect(logs.findEvent('battery_control_takeover_record_remove_failed')).toMatchObject({ deviceId: BATTERY });
    expect(logs.findEvent('battery_control_reenabled_after_takeover')).toBeUndefined();
    logs.restore();
  });

  it('does not adopt a leftover record after another controller took over', () => {
    const { owner, settings } = buildOwner({
      settings: settingsStore({ [CLAIM_KEY]: record('anti_feed') }),
      batteries: { [BATTERY]: setpointBattery('manual', T0 - 1000) },
    });
    expect(owner.admitClaim(BATTERY)).toEqual({ status: 'refused', reason: 'control_disabled' });
    expect(settings.get(BATTERY_CONTROL_DEVICES)).toEqual({ [BATTERY]: false });
  });

  it('recovers a boot record after its transient value read succeeds', async () => {
    const settings = settingsStore({ [CLAIM_KEY]: record('anti_feed') });
    const get = settings.get.bind(settings);
    let unreadable = true;
    settings.get = (key) => {
      if (key === CLAIM_KEY && unreadable) throw new Error('temporary read failure');
      return get(key);
    };
    const { owner, commands } = buildOwner({
      settings, batteries: { [BATTERY]: setpointBattery('homey') }, powerLimitEnabled: false,
    });
    owner.onSnapshotCommitted(refresh(BATTERY));
    await settle();
    expect(commands).toEqual([]);
    unreadable = false;
    owner.onSnapshotCommitted(refresh(BATTERY));
    await settle();
    expect(commands).toEqual([{ kind: 'storage_release', deviceId: BATTERY, handBack: 'claim_capability', restoreClaimValue: 'anti_feed' }]);
    expect(settings.get(CLAIM_KEY)).toBeNull();
  });

  it('keeps an accepted active record when retrying a different unreadable battery', async () => {
    const otherKey = `${PER_DEVICE_BATTERY_CLAIM_KEY_PREFIX}${OTHER}`;
    const settings = settingsStore({ [otherKey]: 'unreadable' });
    const { owner, commands, batteries } = buildOwner({ settings });
    owner.admitClaim(BATTERY);
    batteries[BATTERY] = setpointBattery('homey', T0 + 1000);
    const get = settings.get.bind(settings);
    let unreadable = true;
    settings.get = (key) => {
      if (key === CLAIM_KEY && unreadable) throw new Error('temporary read failure');
      return get(key);
    };
    owner.onSnapshotCommitted(refresh(BATTERY, OTHER));
    await settle();
    unreadable = false;
    owner.onSnapshotCommitted(refresh(BATTERY, OTHER));
    await settle();
    expect(commands).toEqual([]);
    expect(settings.get(CLAIM_KEY)).toEqual(record('anti_feed', T0));
  });

  it('records the observed claim value and the claim time before admitting, and only once', () => {
    const { owner, settings } = buildOwner();

    expect(owner.admitClaim(BATTERY)).toEqual({ status: 'admitted' });
    expect(settings.get(CLAIM_KEY)).toEqual(record('anti_feed', T0));

    vi.setSystemTime(T0 + 10_000);
    expect(owner.admitClaim(BATTERY)).toEqual({ status: 'admitted' });
    expect(settings.get(CLAIM_KEY)).toEqual(record('anti_feed', T0));
  });

  it.each([
    { name: 'a battery PELS can only observe', params: {
      batteries: { [BATTERY]: { kind: 'observe_only', cause: 'other' } },
    }, reason: 'not_drivable' },
    { name: 'a battery that is not observed', params: { batteries: {} }, reason: 'not_drivable' },
    { name: 'an opted-out battery', params: {
      settings: settingsStore({ [BATTERY_CONTROL_DEVICES]: { [BATTERY]: false } }),
    }, reason: 'control_disabled' },
    { name: 'an unreadable opt-out', params: {
      settings: settingsStore({ [BATTERY_CONTROL_DEVICES]: 'junk' }),
    }, reason: 'control_setting_unreadable' },
    { name: 'a meter-area battery', params: { mainMember: false }, reason: 'not_main_home' },
    { name: 'a fenced Main', params: { fenced: true }, reason: 'actuation_fenced' },
    { name: 'capacity simulation', params: { dryRun: true }, reason: 'dry_run' },
    { name: 'a battery already under Homey\'s claim with no record', params: {
      batteries: { [BATTERY]: setpointBattery('homey') },
    }, reason: 'held_by_other' },
    { name: 'a pre-claim value the battery does not declare', params: {
      batteries: { [BATTERY]: setpointBattery('device') },
    }, reason: 'claim_value_undeclared' },
    { name: 'a battery that has not reported its claim', params: {
      batteries: { [BATTERY]: { ...setpointBattery('anti_feed'), claim: { kind: 'unreported' } } },
    }, reason: 'claim_unobserved' },
    { name: 'its own unreadable record', params: {
      settings: settingsStore({ [CLAIM_KEY]: { capabilityId: 'target_power_mode' } }),
    }, reason: 'claim_record_unreadable' },
  ] as const)('refuses $name without recording anything', ({ params, reason }) => {
    const { owner, settings } = buildOwner(params as Parameters<typeof buildOwner>[0]);
    const before = settings.get(CLAIM_KEY);
    expect(owner.admitClaim(BATTERY)).toEqual({ status: 'refused', reason });
    expect(settings.get(CLAIM_KEY)).toEqual(before);
  });

  it('reads an opt-out that did not read cleanly again at the next admission', () => {
    const settings = settingsStore({ [BATTERY_CONTROL_DEVICES]: 'junk' });
    const { owner } = buildOwner({ settings });
    expect(owner.admitClaim(BATTERY)).toEqual({ status: 'refused', reason: 'control_setting_unreadable' });

    settings.set(BATTERY_CONTROL_DEVICES, { [BATTERY]: true });
    expect(owner.admitClaim(BATTERY)).toEqual({ status: 'admitted' });
  });

  it('keeps a junk record to its own battery: another battery is still admitted and handed back', async () => {
    const { owner, settings, commands } = buildOwner({
      settings: settingsStore({ [CLAIM_KEY]: 'junk' }),
      batteries: { [BATTERY]: setpointBattery('homey'), [OTHER]: setpointBattery('manual') },
    });

    expect(owner.admitClaim(OTHER)).toEqual({ status: 'admitted' });
    settings.set(BATTERY_CONTROL_DEVICES, { [OTHER]: false });
    owner.applyControlSettings();
    await settle();

    expect(commands).toEqual([{ kind: 'storage_release', deviceId: OTHER, handBack: 'claim_capability', restoreClaimValue: 'manual' }]);
    expect(settings.get(CLAIM_KEY)).toBe('junk');
  });
});

describe('HomeBatteryControlOwner hand-back', () => {
  it('hands back an opted-out battery and drops its record', async () => {
    const { owner, settings, commands, batteries } = buildOwner();
    owner.admitClaim(BATTERY);
    batteries[BATTERY] = setpointBattery('homey', T0 + 1_000);

    settings.set(BATTERY_CONTROL_DEVICES, { [BATTERY]: false });
    owner.applyControlSettings();
    await settle();

    expect(commands).toEqual([{ kind: 'storage_release', deviceId: BATTERY, handBack: 'claim_capability', restoreClaimValue: 'anti_feed' }]);
    expect(settings.get(CLAIM_KEY)).toBeNull();
  });

  it('hands back a battery whose snapshot still shows the pre-claim value from before the claim', async () => {
    const { owner, settings, commands } = buildOwner();
    owner.admitClaim(BATTERY);

    settings.set(BATTERY_CONTROL_DEVICES, { [BATTERY]: false });
    owner.applyControlSettings();
    await settle();

    expect(commands).toEqual([{ kind: 'storage_release', deviceId: BATTERY, handBack: 'claim_capability', restoreClaimValue: 'anti_feed' }]);
    expect(settings.get(CLAIM_KEY)).toBeNull();
  });

  it('drops the record without writing when someone else took the battery over after the claim', async () => {
    const { owner, settings, commands, batteries } = buildOwner();
    owner.admitClaim(BATTERY);
    batteries[BATTERY] = setpointBattery('manual', T0 + 5_000);
    vi.setSystemTime(WINDOW_OVER);

    settings.set(BATTERY_CONTROL_DEVICES, { [BATTERY]: false });
    owner.applyControlSettings();
    await settle();

    expect(commands).toEqual([]);
    expect(settings.get(CLAIM_KEY)).toBeNull();
  });

  it('retries a failed opt-out hand-back on committed snapshots, with backoff', async () => {
    let accept = false;
    const { owner, settings, commands } = buildOwner({
      apply: async () => {
        if (!accept) throw new Error('Mock capability write rejected');
        return { requested: true };
      },
    });
    owner.admitClaim(BATTERY);
    settings.set(BATTERY_CONTROL_DEVICES, { [BATTERY]: false });
    owner.applyControlSettings();
    await settle();
    expect(commands).toHaveLength(1);

    // Not due yet: the first retry waits a minute.
    owner.onSnapshotCommitted(refresh(BATTERY));
    await settle();
    expect(commands).toHaveLength(1);

    vi.setSystemTime(T0 + BATTERY_RELEASE_RETRY_BACKOFF_MS[0]);
    owner.onSnapshotCommitted(refresh(BATTERY));
    await settle();
    expect(commands).toHaveLength(2);

    // The second failure backs off further.
    vi.setSystemTime(T0 + BATTERY_RELEASE_RETRY_BACKOFF_MS[0] * 2);
    owner.onSnapshotCommitted(refresh(BATTERY));
    await settle();
    expect(commands).toHaveLength(2);

    accept = true;
    vi.setSystemTime(T0 + BATTERY_RELEASE_RETRY_BACKOFF_MS[0] + BATTERY_RELEASE_RETRY_BACKOFF_MS[1]);
    owner.onSnapshotCommitted(refresh(BATTERY));
    await settle();
    expect(commands).toHaveLength(3);
    expect(settings.get(CLAIM_KEY)).toBeNull();
  });

  it('recovers a claim a previous run left once the battery is observed', async () => {
    const batteries: Record<string, BatteryControlRead> = {};
    const { owner, settings, commands } = buildOwner({
      settings: settingsStore({ [CLAIM_KEY]: record('manual') }),
      batteries,
      powerLimitEnabled: false,
    });

    owner.onSnapshotCommitted(refresh(OTHER));
    await settle();
    expect(commands).toEqual([]);

    batteries[BATTERY] = setpointBattery('homey');
    owner.onSnapshotCommitted(refresh(BATTERY, OTHER));
    await settle();
    expect(commands).toEqual([{ kind: 'storage_release', deviceId: BATTERY, handBack: 'claim_capability', restoreClaimValue: 'manual' }]);
    expect(settings.get(CLAIM_KEY)).toBeNull();
  });

  it('stops on a terminal failure: no write, one log, the record kept', async () => {
    const logs = captureLogger('info');
    const { owner, settings, commands } = buildOwner({
      // Recorded against a value this battery does not declare.
      settings: settingsStore({ [CLAIM_KEY]: record('device') }),
      batteries: { [BATTERY]: setpointBattery('homey') },
    });

    for (let hour = 0; hour < 3; hour += 1) {
      vi.setSystemTime(T0 + hour * 3_600_000);
      owner.onSnapshotCommitted(refresh(BATTERY));
      await settle();
    }

    expect(commands).toEqual([]);
    expect(settings.get(CLAIM_KEY)).toEqual(record('device'));
    expect(logs.findEvents('battery_control_release_failed')).toEqual([expect.objectContaining({
      deviceId: BATTERY, failure: 'restore_value_undeclared', terminal: true,
    })]);
    logs.restore();
  });

  it('reads a battery that already shows the restore value at boot as handed back, Managed left on', async () => {
    // A previous run handed the battery back, but the record's delete failed.
    const { owner, settings, commands } = buildOwner({
      settings: settingsStore({ [CLAIM_KEY]: record('anti_feed') }),
      batteries: { [BATTERY]: setpointBattery('anti_feed', T0 - 60_000) },
    });

    owner.onSnapshotCommitted(refresh(BATTERY));
    await settle();

    expect(commands).toEqual([]);
    expect(owner.isManaged(BATTERY)).toBe(true);
    expect(owner.wasTakenOver(BATTERY)).toBe(false);
    expect(settings.get(CLAIM_KEY)).toBeNull();
  });

  it('reads a boot record the battery already shows handed back as such on a first admission too', () => {
    const { owner, settings } = buildOwner({
      settings: settingsStore({ [CLAIM_KEY]: record('anti_feed') }),
      batteries: { [BATTERY]: setpointBattery('anti_feed', T0 - 60_000) },
    });

    expect(owner.admitClaim(BATTERY)).toEqual({ status: 'admitted' });
    expect(owner.isManaged(BATTERY)).toBe(true);
    expect(settings.get(CLAIM_KEY)).toEqual(record('anti_feed', T0));
  });

  it('keeps the record of a battery whose hand-back was asked for while its claim was contested', async () => {
    const { owner, settings, commands, batteries } = buildOwner();
    owner.admitClaim(BATTERY);
    // The battery app's stale echo of its own mode, which is the value PELS would restore.
    batteries[BATTERY] = setpointBattery('anti_feed', T0 + 2_000);
    vi.setSystemTime(T0 + 3_000);

    expect(await owner.releaseClaim(BATTERY, 'idle')).toBe('not_released');
    owner.onSnapshotCommitted(refresh(BATTERY));
    await settle();
    expect(commands).toEqual([]);
    expect(settings.get(CLAIM_KEY)).toEqual(record('anti_feed', T0));
    expect(owner.isManaged(BATTERY)).toBe(true);

    // Its next poll reports PELS's claim; the retry hands the battery back.
    batteries[BATTERY] = setpointBattery('homey', T0 + 8_000);
    vi.setSystemTime(T0 + 3_000 + BATTERY_RELEASE_RETRY_BACKOFF_MS[0]);
    owner.onSnapshotCommitted(refresh(BATTERY));
    await settle();
    expect(commands).toEqual([{ kind: 'storage_release', deviceId: BATTERY, handBack: 'claim_capability', restoreClaimValue: 'anti_feed' }]);
    expect(settings.get(CLAIM_KEY)).toBeNull();
  });

  it('tries a terminal hand-back again once the battery\'s control surface no longer stops it', async () => {
    const batteries: Record<string, BatteryControlRead> = { [BATTERY]: { kind: 'observe_only', cause: 'other' } };
    const { owner, settings, commands } = buildOwner({
      settings: settingsStore({ [CLAIM_KEY]: record('anti_feed') }),
      batteries,
    });
    owner.onSnapshotCommitted(refresh(BATTERY));
    await settle();
    expect(commands).toEqual([]);

    // Its app exposes the setpoint again.
    batteries[BATTERY] = setpointBattery('homey');
    owner.onSnapshotCommitted(refresh(BATTERY));
    await settle();

    expect(commands).toEqual([{ kind: 'storage_release', deviceId: BATTERY, handBack: 'claim_capability', restoreClaimValue: 'anti_feed' }]);
    expect(settings.get(CLAIM_KEY)).toBeNull();
  });

  it('adopts a previous run\'s claim on admission instead of handing it back', async () => {
    const { owner, settings, commands } = buildOwner({
      settings: settingsStore({ [CLAIM_KEY]: record('manual') }),
      batteries: { [BATTERY]: setpointBattery('homey') },
    });

    owner.onSnapshotCommitted(refresh(BATTERY));
    await settle();
    expect(commands).toEqual([]);
    expect(owner.readControl(BATTERY)).toMatchObject({ needsAdoption: true, claimHeld: true });

    expect(owner.admitClaim(BATTERY)).toEqual({ status: 'admitted' });
    owner.onSnapshotCommitted(refresh(BATTERY));
    await settle();

    expect(commands).toEqual([]);
    expect(settings.get(CLAIM_KEY)).toEqual(record('manual'));
  });

  it('keeps a claim through a long downtime while the home is still settling, until the adoption deadline', async () => {
    const { owner, settings, commands } = buildOwner({
      settings: settingsStore({ [CLAIM_KEY]: record('manual') }),
      batteries: { [BATTERY]: setpointBattery('homey') },
      unsettledMembership: true,
    });

    owner.onSnapshotCommitted(refresh(BATTERY));
    await settle();
    expect(commands).toEqual([]);
    expect(owner.admitClaim(BATTERY)).toEqual({ status: 'refused', reason: 'not_main_home' });

    vi.setSystemTime(T0 + POWER_SAMPLE_STALE_SHED_TIMEOUT_MS);
    owner.onSnapshotCommitted(refresh(BATTERY));
    await settle();
    expect(commands).toEqual([{ kind: 'storage_release', deviceId: BATTERY, handBack: 'claim_capability', restoreClaimValue: 'manual' }]);
    expect(settings.get(CLAIM_KEY)).toBeNull();
  });

  it('expires an unadopted boot claim even while the whole-home meter keeps reporting', async () => {
    const { owner, settings, commands } = buildOwner({
      settings: settingsStore({ [CLAIM_KEY]: record('manual') }),
      batteries: { [BATTERY]: setpointBattery('homey') },
    });

    vi.setSystemTime(T0 + POWER_SAMPLE_STALE_SHED_TIMEOUT_MS - 1);
    owner.onSnapshotCommitted(refresh(BATTERY));
    await settle();
    expect(commands).toEqual([]);
    expect(owner.readControl(BATTERY)).toMatchObject({ admissible: true, needsAdoption: true });

    vi.setSystemTime(T0 + POWER_SAMPLE_STALE_SHED_TIMEOUT_MS);
    expect(owner.admitClaim(BATTERY)).toEqual({ status: 'refused', reason: 'release_in_flight' });
    owner.onSnapshotCommitted(refresh(BATTERY));
    await settle();
    expect(commands).toEqual([{ kind: 'storage_release', deviceId: BATTERY, handBack: 'claim_capability', restoreClaimValue: 'manual' }]);
    expect(settings.get(CLAIM_KEY)).toBeNull();
  });

  it.each([
    { reason: 'settled meter area', mainMember: false },
    { reason: 'disabled power-limit control', powerLimitEnabled: false },
  ])('hands back a claim at boot with $reason', async ({ reason: _reason, ...scope }) => {
    const { owner, settings, commands } = buildOwner({
      settings: settingsStore({ [CLAIM_KEY]: record('manual') }),
      batteries: { [BATTERY]: setpointBattery('homey') },
      ...scope,
    });

    owner.onSnapshotCommitted(refresh(BATTERY));
    await settle();
    expect(commands).toEqual([{ kind: 'storage_release', deviceId: BATTERY, handBack: 'claim_capability', restoreClaimValue: 'manual' }]);
    expect(settings.get(CLAIM_KEY)).toBeNull();
  });

  it('preserves an attempted hand-back through restart', async () => {
    const settings = settingsStore();
    const failed = buildOwner({
      settings,
      apply: async () => {
        expect(settings.get(CLAIM_KEY)).toEqual({ ...record('anti_feed', T0), releasePending: true });
        throw new Error('lost connection mid-write');
      },
    });
    expect(failed.owner.admitClaim(BATTERY)).toEqual({ status: 'admitted' });
    await expect(failed.owner.releaseClaim(BATTERY, 'meter_silent')).resolves.toBe('not_released');
    expect(failed.commands).toHaveLength(1);

    const { owner, commands } = buildOwner({
      settings,
      batteries: { [BATTERY]: setpointBattery('homey') },
    });
    expect(owner.admitClaim(BATTERY)).toEqual({ status: 'refused', reason: 'release_in_flight' });
    owner.onSnapshotCommitted(refresh(BATTERY));
    await settle();
    expect(commands).toEqual([{ kind: 'storage_release', deviceId: BATTERY, handBack: 'claim_capability', restoreClaimValue: 'anti_feed' }]);
    expect(settings.get(CLAIM_KEY)).toBeNull();
  });

  it('hands back on meter silence even if it cannot mark the record as releasing', async () => {
    const settings = settingsStore();
    const { owner, commands } = buildOwner({
      settings,
      apply: async () => {
        expect(settings.get(CLAIM_KEY)).toEqual(record('anti_feed', T0));
        return { requested: true };
      },
    });
    expect(owner.admitClaim(BATTERY)).toEqual({ status: 'admitted' });
    settings.set = () => { throw new Error('settings unavailable'); };

    await expect(owner.releaseClaim(BATTERY, 'meter_silent')).resolves.toBe('released');
    expect(commands).toEqual([{ kind: 'storage_release', deviceId: BATTERY, handBack: 'claim_capability', restoreClaimValue: 'anti_feed' }]);
    expect(settings.get(CLAIM_KEY)).toBeNull();
  });

  it('prunes the record of a battery missing from two complete refreshes in a row, never on an empty one', async () => {
    const { owner, settings } = buildOwner({
      settings: settingsStore({ [CLAIM_KEY]: record('manual') }),
      batteries: {},
    });

    owner.onSnapshotCommitted(refresh(OTHER));
    owner.onSnapshotCommitted(refresh());
    owner.onSnapshotCommitted(refresh());
    expect(settings.get(CLAIM_KEY)).not.toBeNull();
    // Seen again: the count starts over.
    owner.onSnapshotCommitted(refresh(BATTERY));
    owner.onSnapshotCommitted(refresh(OTHER));
    expect(settings.get(CLAIM_KEY)).not.toBeNull();

    const logs = captureLogger('info');
    owner.onSnapshotCommitted(refresh(OTHER));
    expect(settings.get(CLAIM_KEY)).toBeNull();
    expect(logs.findEvent('battery_control_claim_pruned')).toMatchObject({ deviceId: BATTERY, reason: 'device_removed' });
    logs.restore();
  });

});

describe('HomeBatteryControlOwner lever read and plan hand-back', () => {
  it('reads durable hand-back ownership even when the battery or its claim cannot be read', () => {
    const settings = settingsStore({ [CLAIM_KEY]: record('anti_feed', T0) });
    const { owner } = buildOwner({ settings, batteries: {} });
    expect(owner.readStorageClaimHeld(BATTERY)).toBe(true);
    expect(owner.readStorageClaimHeld(OTHER)).toBe(false);

    const unreadable = buildOwner({ settings: settingsStore({ [CLAIM_KEY]: {} }) }).owner;
    expect(unreadable.readStorageClaimHeld(BATTERY)).toBeNull();
    expect(unreadable.readStorageClaimHeld(OTHER)).toBe(false);
    settings.getKeys = () => { throw new Error('offline'); };
    expect(buildOwner({ settings }).owner.readStorageClaimHeld(OTHER)).toBeNull();
  });

  it('reads a setpoint battery as admissible and unclaimed without recording anything', () => {
    const { owner, settings } = buildOwner();

    expect(owner.readControl(BATTERY)).toEqual({
      kind: 'setpoint',
      range: { minW: -2500, maxW: 2500, stepW: 1, excludeMinW: 0, excludeMaxW: 0 },
      deliveryCeilingW: 2500,
      chargeCeiling: { everyLevelW: 2500, taper: [], planningTaper: [] },
      claimHeld: false,
      handBackDeferred: false,
      claimEngaged: false,
      keepAliveFor: HOLDS_UNTIL_NEXT, pacing: { kind: 'unpaced' },
      // A setpoint battery is judged by the power it delivers, as before.
      response: { kind: 'delivers_setpoint' },
      // And its plan may charge it from the grid at any power, as before.
      gridCharge: { kind: 'any' },
      // Its own mode's grid charge is judged from its power, as before.
      ownModeGridCharge: { kind: 'observed' },
      admissible: true,
      verdict: 'unverified',
      sent: { kind: 'none' },
    });
    expect(settings.get(CLAIM_KEY)).toBeNull();
  });

  it('reads a fenced battery as still admissible: the fence holds writes, it is no reason to hand back', () => {
    const { owner } = buildOwner({ fenced: true });

    expect(owner.readControl(BATTERY)).toMatchObject({ admissible: true });
    expect(owner.admitClaim(BATTERY)).toEqual({ status: 'refused', reason: 'actuation_fenced' });
  });

  it('reads a battery someone else holds as not admissible, and one PELS holds as held', () => {
    expect(buildOwner({ batteries: { [BATTERY]: setpointBattery('homey') } }).owner.readControl(BATTERY))
      .toMatchObject({ admissible: false, claimHeld: false, claimEngaged: true });

    const settings = settingsStore({ [CLAIM_KEY]: record('anti_feed') });
    const { owner } = buildOwner({ settings, batteries: { [BATTERY]: setpointBattery('homey') } });
    expect(owner.readControl(BATTERY)).toMatchObject({ admissible: true, claimHeld: true, claimEngaged: true });
  });

  it('carries the verdict the storage lane recorded', () => {
    const { owner } = buildOwner();
    owner.verification.recordDeliveryCeiling(BATTERY, 900, T0);

    expect(owner.readControl(BATTERY)).toMatchObject({ verdict: 'responding', deliveryCeilingW: 900 });

    owner.verification.recordChargeCeiling(BATTERY, { signedW: 0, toleranceW: 150, level: undefined }, T0);
    expect(owner.readControl(BATTERY)).toMatchObject({
      verdict: 'responding', chargeCeiling: { everyLevelW: 0, taper: [], planningTaper: [] },
    });
  });

  it('hands the battery back when the plan releases it', async () => {
    const { owner, settings, commands } = buildOwner();
    owner.admitClaim(BATTERY);

    expect(await owner.releaseClaim(BATTERY, 'idle')).toBe('released');

    expect(commands).toEqual([{ kind: 'storage_release', deviceId: BATTERY, handBack: 'claim_capability', restoreClaimValue: 'anti_feed' }]);
    expect(settings.get(CLAIM_KEY)).toBeNull();
  });

  it('honours a failed hand-back\'s back-off instead of retrying it on every plan release', async () => {
    let fail = true;
    const { owner, commands, settings } = buildOwner({
      apply: async () => {
        if (fail) throw new Error('battery unreachable');
        return { requested: true };
      },
    });
    owner.admitClaim(BATTERY);

    expect(await owner.releaseClaim(BATTERY, 'idle')).toBe('not_released');
    expect(owner.readControl(BATTERY)).toMatchObject({ handBackDeferred: true });
    fail = false;
    expect(await owner.releaseClaim(BATTERY, 'idle')).toBe('not_released');
    expect(commands).toHaveLength(1);

    vi.setSystemTime(T0 + BATTERY_RELEASE_RETRY_BACKOFF_MS[0]);
    expect(owner.readControl(BATTERY)).toMatchObject({ handBackDeferred: false });
    expect(await owner.releaseClaim(BATTERY, 'idle')).toBe('released');
    expect(settings.get(CLAIM_KEY)).toBeNull();
  });

  // Simulation holds only a write back: the planner decides for the battery as
  // live control would, while the owner still refuses every claim.
  it('in simulation, reads a battery live control could claim as admissible, and refuses the claim', () => {
    const { owner, settings } = buildOwner({ dryRun: true });
    expect(owner.readControl(BATTERY)).toMatchObject({ kind: 'setpoint', admissible: true, claimHeld: false });
    expect(owner.admitClaim(BATTERY)).toEqual({ status: 'refused', reason: 'dry_run' });
    expect(settings.get(CLAIM_KEY)).toBeNull();
  });

  it.each([
    { name: 'an opted-out battery', params: {
      settings: settingsStore({ [BATTERY_CONTROL_DEVICES]: { [BATTERY]: false } }),
    } },
    { name: 'an unreadable opt-out', params: { settings: settingsStore({ [BATTERY_CONTROL_DEVICES]: 'junk' }) } },
    { name: 'a meter-area battery', params: { mainMember: false } },
    { name: 'a battery already under Homey\'s claim with no record', params: {
      batteries: { [BATTERY]: setpointBattery('homey') },
    } },
    { name: 'a pre-claim value the battery does not declare', params: {
      batteries: { [BATTERY]: setpointBattery('device') },
    } },
    { name: 'its own unreadable record', params: {
      settings: settingsStore({ [CLAIM_KEY]: { capabilityId: 'target_power_mode' } }),
    } },
  ] as const)('in simulation, still keeps $name out of the plan', ({ params }) => {
    const { owner } = buildOwner({ ...params, dryRun: true } as Parameters<typeof buildOwner>[0]);
    expect(owner.readControl(BATTERY)).toMatchObject({ admissible: false });
  });

  it('hands a claimed battery back itself once capacity simulation is switched on', async () => {
    let dryRun = false;
    const settings = settingsStore();
    const commands: StorageCommand[] = [];
    const owner = new HomeBatteryControlOwner(
      settings,
      new BatteryManagedSettings(settings),
      { apply: async (command: StorageCommand) => { commands.push(command); return { requested: true }; } },
      {
        readBatteryControl: () => setpointBattery('anti_feed'),
        batteryAppActions: { readLegacyTarget: () => ({ kind: 'unavailable', reasonCode: 'not_app_actions' }) },
      },
      { readMembership: () => 'main', isPowerLimitEnabled: () => true },
      () => false,
      () => dryRun,
    );
    owner.admitClaim(BATTERY);

    dryRun = true;
    owner.onSnapshotCommitted(refresh(BATTERY));
    await settle();

    expect(commands).toEqual([{ kind: 'storage_release', deviceId: BATTERY, handBack: 'claim_capability', restoreClaimValue: 'anti_feed' }]);
    expect(settings.get(CLAIM_KEY)).toBeNull();
  });
});

describe('HomeBatteryControlOwner claim-less battery (app actions)', () => {
  const TARGET = { appUri: 'homey:app:com.niewold.marstek', deviceId: BATTERY };
  const RANGE = { minW: -2500, maxW: 2500, stepW: 1, excludeMinW: 0, excludeMaxW: 0 };
  const resendsEvery150s = (): BatteryCommandKeepAlive => ({ kind: 'resend', everyMs: 150_000 });
  const appActions = (): BatteryControlRead => ({ kind: 'app_actions', target: TARGET, range: RANGE, keepAliveFor: resendsEvery150s, pacing: { kind: 'unpaced' }, controlMode: { kind: 'unreported' } });

  it('reads not following from an unanswered setpoint until one is answered, with the mode its app reports', () => {
    const battery = { ...appActions(), controlMode: { kind: 'own', mode: 'AI mode' } } as const;
    const { owner } = buildOwner({ batteries: { [BATTERY]: battery } });
    expect(owner.readDelivery(BATTERY)).toEqual({ kind: 'following' });
    owner.verification.recordNotResponding(BATTERY, Date.now());
    expect(owner.readDelivery(BATTERY)).toEqual({ kind: 'not_following', controlMode: { kind: 'own', mode: 'AI mode' } });
    owner.verification.recordResponding(BATTERY, { signedW: -1000, toleranceW: 100, level: undefined }, Date.now());
    expect(owner.readDelivery(BATTERY)).toEqual({ kind: 'following' });
  });

  it('records a claim of its own before the first command, and holds it from that record alone', async () => {
    const { owner, settings } = buildOwner({ batteries: { [BATTERY]: appActions() } });
    expect(owner.readControlCapability(BATTERY)).toBe('drivable');
    expect(owner.readControl(BATTERY)).toMatchObject({
      kind: 'setpoint', range: RANGE, claimHeld: false, claimEngaged: false, admissible: true,
      keepAliveFor: resendsEvery150s, pacing: { kind: 'unpaced' },
    });

    await expect(owner.dispatchSetpoint(BATTERY, async () => 1200))
      .resolves.toEqual({ status: 'dispatched', setpointW: 1200 });

    expect(settings.get(CLAIM_KEY)).toEqual({ handBack: 'app_actions', target: TARGET, claimedAtMs: T0 });
    // Long after the confirmation window nothing can read as a takeover: there is no claim to observe.
    vi.setSystemTime(WINDOW_OVER + 60 * 60_000);
    owner.onSnapshotCommitted(refresh(BATTERY));
    expect(owner.readControl(BATTERY)).toMatchObject({ claimHeld: true, claimEngaged: true, handBackDeferred: false });
    expect(owner.admitClaim(BATTERY)).toEqual({ status: 'admitted' });
    expect(owner.isManaged(BATTERY)).toBe(true);
  });

  it('persists the target before calling the writer and refuses a later target replacement', async () => {
    const batteries: Record<string, BatteryControlRead> = { [BATTERY]: appActions() };
    const { owner, settings } = buildOwner({ batteries });
    const write = vi.fn(async (control: StorageControlBinding) => {
      expect(settings.get(CLAIM_KEY)).toEqual({ handBack: 'app_actions', target: TARGET, claimedAtMs: T0 });
      expect(control).toEqual({ kind: 'app_actions', target: TARGET });
      return 500;
    });
    await owner.dispatchSetpoint(BATTERY, write);
    batteries[BATTERY] = { kind: 'app_actions', target: { ...TARGET, deviceId: 'replacement' },
      range: RANGE, keepAliveFor: resendsEvery150s, pacing: { kind: 'unpaced' }, controlMode: { kind: 'unreported' } };
    await expect(owner.dispatchSetpoint(BATTERY, write))
      .resolves.toEqual({ status: 'refused', reason: 'claim_record_mismatch' });
    expect(write).toHaveBeenCalledTimes(1);
  });

  it('does not call an app-action writer if its target cannot be persisted', async () => {
    const settings = settingsStore();
    settings.set = () => { throw new Error('settings unavailable'); };
    const { owner } = buildOwner({ settings, batteries: { [BATTERY]: appActions() } });
    const write = vi.fn(async () => 500);
    await expect(owner.dispatchSetpoint(BATTERY, write))
      .resolves.toEqual({ status: 'refused', reason: 'claim_record_unwritable' });
    expect(write).not.toHaveBeenCalled();
  });

  it('keeps the stored target through restart and failed hand-back retries despite a replacement', async () => {
    const settings = settingsStore({ [CLAIM_KEY]: { handBack: 'app_actions', target: TARGET, claimedAtMs: T0 - 60_000 } });
    const replacement: BatteryControlRead = {
      kind: 'app_actions', target: { ...TARGET, deviceId: 'replacement' }, range: RANGE, keepAliveFor: resendsEvery150s,
      pacing: { kind: 'unpaced' }, controlMode: { kind: 'unreported' },
    };
    const { owner, commands } = buildOwner({ settings, batteries: { [BATTERY]: replacement },
      apply: async () => { throw new Error('original target unavailable'); } });
    owner.onSnapshotCommitted(refresh(BATTERY));
    await settle();
    vi.setSystemTime(T0 + BATTERY_RELEASE_RETRY_BACKOFF_MS[0]);
    owner.onSnapshotCommitted(refresh(BATTERY));
    await settle();
    expect(commands).toEqual([
      { kind: 'storage_release', deviceId: BATTERY, handBack: 'app_actions', target: TARGET },
      { kind: 'storage_release', deviceId: BATTERY, handBack: 'app_actions', target: TARGET },
    ]);
    expect(settings.get(CLAIM_KEY)).toMatchObject({ target: TARGET });
  });

  it('reads the setpoint it last sent, keeping its time through a re-send, until the hand-back', async () => {
    const { owner } = buildOwner({ batteries: { [BATTERY]: appActions() } });
    await owner.dispatchSetpoint(BATTERY, async () => -800);
    expect(owner.readControl(BATTERY)).toMatchObject({ sent: { kind: 'sent', setpointW: -800, sentAtMs: T0 } });
    vi.setSystemTime(T0 + 150_000);
    await owner.dispatchSetpoint(BATTERY, async () => -800);
    await owner.dispatchSetpoint(BATTERY, async () => 'skipped');
    expect(owner.readControl(BATTERY)).toMatchObject({ sent: { kind: 'sent', setpointW: -800, sentAtMs: T0 } });
    await owner.dispatchSetpoint(BATTERY, async () => -1200);
    expect(owner.readControl(BATTERY)).toMatchObject({ sent: { setpointW: -1200, sentAtMs: T0 + 150_000 } });

    await owner.releaseClaim(BATTERY, 'idle');
    expect(owner.readControl(BATTERY)).toMatchObject({ sent: { kind: 'none' } });
  });

  it('hands back through its app\'s hand-back actions and drops the record', async () => {
    const { owner, settings, commands } = buildOwner({ batteries: { [BATTERY]: appActions() } });
    await owner.dispatchSetpoint(BATTERY, async () => -800);

    await expect(owner.releaseClaim(BATTERY, 'idle')).resolves.toBe('released');

    expect(commands).toEqual([{ kind: 'storage_release', deviceId: BATTERY, handBack: 'app_actions', target: TARGET }]);
    expect(settings.get(CLAIM_KEY)).toBeNull();
  });

  it('recovers a record a previous run left with the hand-back actions', async () => {
    const settings = settingsStore({ [CLAIM_KEY]: { handBack: 'app_actions', target: TARGET, claimedAtMs: T0 - 60_000 } });
    const { owner, commands } = buildOwner({ settings, batteries: { [BATTERY]: appActions() }, powerLimitEnabled: false });

    owner.onSnapshotCommitted(refresh(BATTERY));
    await settle();

    expect(commands).toEqual([{ kind: 'storage_release', deviceId: BATTERY, handBack: 'app_actions', target: TARGET }]);
    expect(settings.get(CLAIM_KEY)).toBeNull();
  });

  it('only watches it without a usable Homey API key, and hands back once a key is saved', async () => {
    const batteries: Record<string, BatteryControlRead> = { [BATTERY]: appActions() };
    const { owner, settings, commands } = buildOwner({ batteries });
    await owner.dispatchSetpoint(BATTERY, async () => 500);
    batteries[BATTERY] = { kind: 'homey_api_key_missing' };

    expect(owner.readControlCapability(BATTERY)).toBe('needs_homey_api_key');
    expect(owner.readControl(BATTERY)).toEqual({ kind: 'none' });
    expect(owner.admitClaim(BATTERY)).toEqual({ status: 'refused', reason: 'not_drivable' });
    await expect(owner.releaseClaim(BATTERY, 'not_admissible')).resolves.toBe('not_released');
    expect(commands).toEqual([]);
    expect(settings.get(CLAIM_KEY)).toEqual({ handBack: 'app_actions', target: TARGET, claimedAtMs: T0 });

    batteries[BATTERY] = appActions();
    owner.onSnapshotCommitted(refresh(BATTERY));
    await settle();

    expect(commands).toEqual([{ kind: 'storage_release', deviceId: BATTERY, handBack: 'app_actions', target: TARGET }]);
    expect(settings.get(CLAIM_KEY)).toBeNull();
  });

  it('refuses a record that names a claim capability the battery no longer claims through', () => {
    const settings = settingsStore({ [CLAIM_KEY]: record('anti_feed', T0 - 60_000) });
    const { owner } = buildOwner({ settings, batteries: { [BATTERY]: appActions() } });

    expect(owner.admitClaim(BATTERY)).toEqual({ status: 'refused', reason: 'claim_record_mismatch' });
  });

  it('hands it back before the Homey API key goes, and claims it no more while the hand-back runs', async () => {
    let finish!: () => void;
    const order: string[] = [];
    const { owner, settings, commands } = buildOwner({
      batteries: { [BATTERY]: appActions() },
      apply: async () => {
        order.push('hand_back');
        await new Promise<void>((resolve) => { finish = resolve; });
        return { requested: true };
      },
    });
    await owner.dispatchSetpoint(BATTERY, async () => 900);

    const removal = owner.handBackBeforeHomeyApiKeyRemoval(() => { order.push('key_removed'); });
    await settle();
    expect(owner.admitClaim(BATTERY)).toEqual({ status: 'refused', reason: 'not_drivable' });
    finish();

    await expect(removal).resolves.toBe('removed');
    expect(order).toEqual(['hand_back', 'key_removed']);
    expect(commands).toEqual([{ kind: 'storage_release', deviceId: BATTERY, handBack: 'app_actions', target: TARGET }]);
    expect(settings.get(CLAIM_KEY)).toBeNull();
  });

  it('keeps the Homey API key while a battery it could hand back is still held', async () => {
    const removeKey = vi.fn();
    const { owner, settings } = buildOwner({
      batteries: { [BATTERY]: appActions() },
      apply: async () => { throw new Error('battery offline'); },
    });
    await owner.dispatchSetpoint(BATTERY, async () => 900);

    await expect(owner.handBackBeforeHomeyApiKeyRemoval(removeKey)).resolves.toBe('battery_held');

    expect(removeKey).not.toHaveBeenCalled();
    expect(settings.get(CLAIM_KEY)).toEqual({
      handBack: 'app_actions', target: TARGET, claimedAtMs: T0, releasePending: true,
    });
    // The hand-back is still owed, and retried as any failed one.
    expect(owner.admitClaim(BATTERY)).toEqual({ status: 'refused', reason: 'release_in_flight' });
  });

  it('keeps the key while a recorded app target is unresolved by the current inventory', async () => {
    const settings = settingsStore({ [CLAIM_KEY]: { handBack: 'app_actions', target: TARGET, claimedAtMs: T0 - 60_000 } });
    const removeKey = vi.fn();
    const { owner } = buildOwner({ settings, batteries: { [BATTERY]: { kind: 'observe_only', cause: 'other' } } });
    await expect(owner.handBackBeforeHomeyApiKeyRemoval(removeKey)).resolves.toBe('battery_held');
    expect(removeKey).not.toHaveBeenCalled();
    expect(settings.get(CLAIM_KEY)).toMatchObject({ target: TARGET });
  });

  it('keeps the key at boot until a legacy held battery is observed and handed back', async () => {
    const removeKey = vi.fn();
    const settings = settingsStore({ [CLAIM_KEY]: { handBack: 'app_actions', claimedAtMs: T0 - 60_000 } });
    const { owner, batteries, commands } = buildOwner({ settings, batteries: {} });

    await expect(owner.handBackBeforeHomeyApiKeyRemoval(removeKey)).resolves.toBe('battery_held');
    expect(removeKey).not.toHaveBeenCalled();
    expect(commands).toEqual([]);
    expect(settings.get(CLAIM_KEY)).toMatchObject({ handBack: 'app_actions' });

    batteries[BATTERY] = appActions();
    await expect(owner.handBackBeforeHomeyApiKeyRemoval(removeKey)).resolves.toBe('removed');
    expect(commands).toEqual([{ kind: 'storage_release', deviceId: BATTERY, handBack: 'legacy_app_actions' }]);
    expect(removeKey).toHaveBeenCalledTimes(1);
  });

  it('backs off an unavailable legacy target and retries hand-back when due', async () => {
    const settings = settingsStore({ [CLAIM_KEY]: { handBack: 'app_actions', claimedAtMs: T0 - 60_000 } });
    const readLegacyTarget = vi.fn<() => LegacyBatteryTargetRead>()
      .mockReturnValue({ kind: 'unavailable', reasonCode: 'target_unavailable' });
    const { owner, commands } = buildOwner({ settings, batteries: { [BATTERY]: appActions() }, readLegacyTarget });

    owner.onSnapshotCommitted(refresh(BATTERY));
    await settle();
    expect(readLegacyTarget).toHaveBeenCalledOnce();
    expect(commands).toEqual([]);
    expect(settings.get(CLAIM_KEY)).not.toBeNull();

    readLegacyTarget.mockReturnValue({ kind: 'resolved', target: TARGET });
    expect(await owner.releaseClaim(BATTERY, 'idle')).toBe('not_released');
    vi.setSystemTime(T0 + BATTERY_RELEASE_RETRY_BACKOFF_MS[0] - 1);
    owner.onSnapshotCommitted(refresh(BATTERY));
    await settle();
    expect(readLegacyTarget).toHaveBeenCalledOnce();

    vi.setSystemTime(T0 + BATTERY_RELEASE_RETRY_BACKOFF_MS[0]);
    owner.onSnapshotCommitted(refresh(BATTERY));
    await settle();
    expect(commands).toEqual([{ kind: 'storage_release', deviceId: BATTERY, handBack: 'legacy_app_actions' }]);
    expect(settings.get(CLAIM_KEY)).toBeNull();
  });

  it('reports an unreadable claim list without claiming an EV-only home holds a battery', async () => {
    const removeKey = vi.fn();
    const settings = settingsStore();
    const getKeys = settings.getKeys;
    settings.getKeys = () => { throw new Error('settings temporarily unavailable'); };
    const { owner } = buildOwner({ settings, batteries: {} });

    await expect(owner.handBackBeforeHomeyApiKeyRemoval(removeKey)).resolves.toBe('claim_records_unreadable');
    expect(removeKey).not.toHaveBeenCalled();

    settings.getKeys = getKeys;
    await expect(owner.handBackBeforeHomeyApiKeyRemoval(removeKey)).resolves.toBe('removed');
    expect(removeKey).toHaveBeenCalledTimes(1);
  });

  it('keeps the key while an individual claim is unreadable and retries that record on removal', async () => {
    const removeKey = vi.fn();
    const settings = settingsStore({ [CLAIM_KEY]: 'unreadable' });
    const { owner, commands } = buildOwner({ settings, batteries: { [BATTERY]: appActions() } });

    await expect(owner.handBackBeforeHomeyApiKeyRemoval(removeKey)).resolves.toBe('claim_records_unreadable');
    expect(removeKey).not.toHaveBeenCalled();
    expect(commands).toEqual([]);

    settings.set(CLAIM_KEY, { handBack: 'app_actions', target: TARGET, claimedAtMs: T0 - 60_000 });
    await expect(owner.handBackBeforeHomeyApiKeyRemoval(removeKey)).resolves.toBe('removed');
    expect(commands).toEqual([{ kind: 'storage_release', deviceId: BATTERY, handBack: 'app_actions', target: TARGET }]);
    expect(removeKey).toHaveBeenCalledTimes(1);
  });

  it('removes the key at once when no battery runs on it, or none could be handed back on it anyway', async () => {
    const removeKey = vi.fn();
    const claimed = buildOwner();
    await claimed.owner.dispatchSetpoint(BATTERY, async () => 900);
    await expect(claimed.owner.handBackBeforeHomeyApiKeyRemoval(removeKey)).resolves.toBe('removed');
    expect(claimed.commands).toEqual([]);

    const settings = settingsStore({ [CLAIM_KEY]: { handBack: 'app_actions', target: TARGET, claimedAtMs: T0 - 60_000 } });
    const refused = buildOwner({ settings, batteries: { [BATTERY]: { kind: 'homey_api_key_missing' } } });
    await expect(refused.owner.handBackBeforeHomeyApiKeyRemoval(removeKey)).resolves.toBe('removed');
    expect(refused.commands).toEqual([]);
    expect(removeKey).toHaveBeenCalledTimes(2);
  });

  it('tells a battery whose app reports no readings from one not observed yet, and drives neither', () => {
    const batteries: Record<string, BatteryControlRead> = { [BATTERY]: { kind: 'unobserved', cause: 'no_readings' } };
    const { owner } = buildOwner({ batteries });

    expect(owner.readControlCapability(BATTERY)).toBe('not_reporting');
    expect(owner.admitClaim(BATTERY)).toEqual({ status: 'refused', reason: 'not_drivable' });
    batteries[BATTERY] = { kind: 'unobserved', cause: 'local_api_off' };
    expect(owner.readControlCapability(BATTERY)).toBe('needs_local_api');
    expect(owner.admitClaim(BATTERY)).toEqual({ status: 'refused', reason: 'not_drivable' });
    batteries[BATTERY] = { kind: 'unobserved', cause: 'unknown' };
    expect(owner.readControlCapability(BATTERY)).toBe('observe_only');
  });

  it('says where a battery is controlled when this device of it only reports', () => {
    const batteries: Record<string, BatteryControlRead> = {
      [BATTERY]: { kind: 'observe_only', cause: 'controlled_through_local_device' },
    };
    const { owner } = buildOwner({ batteries });

    expect(owner.readControlCapability(BATTERY)).toBe('controlled_through_local_device');
    expect(owner.admitClaim(BATTERY)).toEqual({ status: 'refused', reason: 'not_drivable' });
  });

  it('still hands back a battery whose command actions are gone but whose hand-back actions are not', async () => {
    const batteries: Record<string, BatteryControlRead> = { [BATTERY]: appActions() };
    const { owner, settings, commands } = buildOwner({ batteries });
    await owner.dispatchSetpoint(BATTERY, async () => 900);
    batteries[BATTERY] = { kind: 'hand_back_only' };

    expect(owner.readControlCapability(BATTERY)).toBe('observe_only');
    expect(owner.admitClaim(BATTERY)).toEqual({ status: 'refused', reason: 'not_drivable' });
    await expect(owner.releaseClaim(BATTERY, 'not_admissible')).resolves.toBe('released');

    expect(commands).toEqual([{ kind: 'storage_release', deviceId: BATTERY, handBack: 'app_actions', target: TARGET }]);
    expect(settings.get(CLAIM_KEY)).toBeNull();
  });
});
