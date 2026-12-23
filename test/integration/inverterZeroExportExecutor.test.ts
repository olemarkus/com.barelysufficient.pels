import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  InverterZeroExportObservation, InverterZeroExportSurface, ZeroExportSetting,
} from '../../packages/contracts/src/inverterControl';
import type { Actuator } from '../../lib/actuator/deviceActuator';
import { InverterClaimStore, INVERTER_CLAIM_PREFIX } from '../../lib/executor/inverterClaimStore';
import { InverterExecutor, type InverterExecutionSource } from '../../lib/executor/inverterExecutor';
import type { SettingsPort } from '../../lib/ports/homeyRuntime';
import type { InverterDecision } from '../../lib/planContract/inverterDecision';
import { partialDouble } from '../helpers/partialDouble';

const NOW = 1_800_000_000_000;
const MINUTE = 60_000;
const KEY = `${INVERTER_CLAIM_PREFIX}pv`;
const HOLD: InverterDecision[] = [{ kind: 'zero_export', deviceId: 'pv' }];
const RELEASE: InverterDecision[] = [{ kind: 'release', deviceId: 'pv' }];
const LIMIT = { kind: 'export_limit', limitW: 5000 } as const;
const BEFORE: ZeroExportSetting = { kind: 'restorable', restore: LIMIT };
const ZERO: ZeroExportSetting = { kind: 'zero_export' };
const REPORTED: InverterZeroExportSurface = { kind: 'zero_export', confirmation: { kind: 'reported' } };
const ACCEPTED: InverterZeroExportSurface = {
  kind: 'zero_export', confirmation: { kind: 'accepted_command', renewEveryMs: 30 * MINUTE },
};

describe('zero-export convergence and durable hand-back', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(NOW); });
  afterEach(() => { vi.useRealTimers(); });

  function setup(control = REPORTED, saved = new Map<string, unknown>(), setting: ZeroExportSetting = BEFORE) {
    const settings: SettingsPort = {
      get: (key) => saved.get(key), getKeys: () => [...saved.keys()],
      set: (key, value) => { saved.set(key, value); }, unset: (key) => { saved.delete(key); },
    };
    const h = { observed: { kind: 'zero_export', setting, observedAtMs: NOW } as InverterZeroExportObservation | undefined };
    const apply = vi.fn<Actuator['apply']>().mockResolvedValue({ requested: true, kind: 'zero_export_start' });
    const source: InverterExecutionSource = {
      exists: () => true, confirmedRemoved: () => false, control: () => control, observation: () => h.observed,
      simulation: () => false, canLimit: () => true, available: () => true, zeroExportRunnable: () => true,
      onExternalControl: vi.fn(),
    };
    const executor = new InverterExecutor(new InverterClaimStore(settings), partialDouble<Actuator>({ apply }), source);
    executor.ready('pv');
    return {
      executor, saved, apply, source,
      report: (next: ZeroExportSetting) => { h.observed = { kind: 'zero_export', setting: next, observedAtMs: Date.now() }; },
      unread: () => { h.observed = undefined; },
      commands: () => apply.mock.calls.map(([command]) => command.kind),
      run: async (decisions: InverterDecision[], afterMs = 0) => {
        vi.setSystemTime(Date.now() + afterMs);
        return executor.apply(decisions);
      },
    };
  }

  /** Started and confirmed. */
  async function engaged() {
    const h = setup();
    await h.run(HOLD);
    h.report(ZERO);
    await h.run(HOLD, MINUTE);
    return h;
  }

  it('saves the earlier setting before the first command and waits for the report', async () => {
    const h = setup();
    h.apply.mockImplementation(async () => {
      expect(h.saved.get(KEY)).toEqual({ kind: 'zero_export', restore: LIMIT, phase: 'engaging', claimedAtMs: NOW });
      return { requested: true, kind: 'zero_export_start' };
    });
    await h.run(HOLD);
    expect(h.commands()).toEqual(['zero_export_start']);
    h.report(ZERO);
    expect(h.executor.hasWork(HOLD)).toBe(true);
    await h.run(HOLD, MINUTE);
    expect(h.saved.get(KEY)).toMatchObject({ phase: 'engaged' });
    expect(h.executor.hasWork(HOLD)).toBe(false);
    for (let i = 0; i < 20; i += 1) await h.run(HOLD, 30 * MINUTE);
    expect(h.commands()).toEqual(['zero_export_start']);
  });

  it('restores the saved setting and keeps the claim until the inverter reports it', async () => {
    const h = await engaged();
    expect((await h.run(RELEASE)).pendingInverterReleaseCount).toBe(1);
    expect(h.apply).toHaveBeenLastCalledWith({ kind: 'zero_export_stop', deviceId: 'pv', restore: LIMIT });
    expect(h.saved.get(KEY)).toMatchObject({ phase: 'releasing', restore: LIMIT });
    h.report(BEFORE);
    await h.run(RELEASE, 10_000);
    expect(h.saved.has(KEY)).toBe(true);
    await h.run(RELEASE, 30_000);
    expect(h.saved.has(KEY)).toBe(false);
    expect(h.commands()).toEqual(['zero_export_start', 'zero_export_stop']);
    expect(h.source.onExternalControl).not.toHaveBeenCalled();
  });

  it('finishes a hand-back under way before it starts again', async () => {
    const h = await engaged();
    await h.run(RELEASE);
    h.report(BEFORE);
    await h.run(HOLD, MINUTE);
    expect(h.saved.has(KEY)).toBe(false);
    await h.run(HOLD, MINUTE);
    expect(h.commands()).toEqual(['zero_export_start', 'zero_export_stop', 'zero_export_start']);
  });

  it('stops retrying an unconfirmed start after three tries, then still hands back', async () => {
    const h = setup();
    h.apply.mockRejectedValue(new Error('timeout'));
    await h.run(HOLD);
    await h.run(HOLD, MINUTE);
    expect(h.commands()).toHaveLength(1);
    for (let i = 0; i < 40; i += 1) await h.run(HOLD, 30 * MINUTE);
    expect(h.commands()).toEqual(Array(3).fill('zero_export_start'));
    expect(h.executor.hasWork(HOLD)).toBe(false);
    await h.run(RELEASE);
    expect(h.commands().at(-1)).toBe('zero_export_stop');
    expect(h.saved.has(KEY)).toBe(true);
  });

  it('backs off a hand-back that keeps failing, without ending it or holding up a meter outage', async () => {
    const h = await engaged();
    h.apply.mockRejectedValue(new Error('offline'));
    let pending = 0;
    for (let i = 0; i < 24 * 60; i += 1) pending = (await h.run(RELEASE, MINUTE)).pendingInverterReleaseCount;
    const stops = h.commands().filter((kind) => kind === 'zero_export_stop').length;
    expect(stops).toBeGreaterThan(8);
    expect(stops).toBeLessThan(20);
    expect(pending).toBe(0);
    expect(h.saved.get(KEY)).toMatchObject({ phase: 'releasing' });
  });

  it('gives an accepted start time to be reported before it tries again', async () => {
    const h = setup();
    await h.run(HOLD);
    await h.run(HOLD, 9 * MINUTE);
    expect(h.commands()).toHaveLength(1);
    await h.run(HOLD, MINUTE);
    expect(h.commands()).toHaveLength(2);
  });

  it('drops the claim and the opt-in when the owner changes the setting while held', async () => {
    const h = await engaged();
    h.report({ kind: 'other_limit' });
    await h.run(HOLD, MINUTE);
    expect(h.source.onExternalControl).toHaveBeenCalledWith('pv');
    expect(h.saved.has(KEY)).toBe(false);
    expect(h.commands()).toEqual(['zero_export_start']);
  });

  it('leaves a limit the owner chose while a start or a hand-back was unconfirmed', async () => {
    const starting = setup();
    await starting.run(HOLD);
    starting.report({ kind: 'restorable', restore: { kind: 'export_limit', limitW: 2000 } });
    await starting.run(HOLD, 5 * MINUTE);
    expect(starting.source.onExternalControl).toHaveBeenCalledWith('pv');
    const stopping = await engaged();
    await stopping.run(RELEASE);
    stopping.report({ kind: 'restorable', restore: { kind: 'export_limit', limitW: 2000 } });
    await stopping.run(RELEASE, 5 * MINUTE);
    expect(stopping.source.onExternalControl).toHaveBeenCalledWith('pv');
    expect(stopping.commands()).toEqual(['zero_export_start', 'zero_export_stop']);
  });

  it('keeps holding after a restart without another write, and can still hand back', async () => {
    const saved = new Map<string, unknown>([[KEY, {
      kind: 'zero_export', restore: LIMIT, phase: 'engaged', claimedAtMs: NOW - MINUTE,
    }]]);
    const h = setup(REPORTED, saved, ZERO);
    h.unread();
    expect(h.executor.ownership('pv')).toMatchObject({ kind: 'held', claim: { kind: 'zero_export' } });
    await h.run(HOLD, MINUTE);
    h.report(ZERO);
    await h.run(HOLD, MINUTE);
    expect(h.commands()).toEqual([]);
    await h.run(RELEASE);
    expect(h.apply).toHaveBeenCalledWith({ kind: 'zero_export_stop', deviceId: 'pv', restore: LIMIT });
  });

  it('renews a mode nothing reports, at once after a restart, and ends it on an accepted stop', async () => {
    const h = setup(ACCEPTED);
    await h.run(HOLD);
    expect(h.saved.get(KEY)).toMatchObject({ phase: 'engaged' });
    h.report({ kind: 'other_limit' });
    await h.run(HOLD, 29 * MINUTE);
    expect(h.commands()).toHaveLength(1);
    await h.run(HOLD, MINUTE);
    expect(h.commands()).toHaveLength(2);
    const restarted = setup(ACCEPTED, h.saved, { kind: 'other_limit' });
    await restarted.run(HOLD, MINUTE);
    expect(restarted.commands()).toEqual(['zero_export_start']);
    await restarted.run(RELEASE);
    expect(restarted.commands()).toEqual(['zero_export_start', 'zero_export_stop']);
    expect(restarted.source.onExternalControl).not.toHaveBeenCalled();
    expect(restarted.saved.has(KEY)).toBe(false);
  });

  it.each(['simulation', 'opt-out', 'no card or key', 'offline', 'limited setting', 'superseded plan'] as const)(
    'starts nothing and claims nothing: %s', async (reason) => {
      const h = setup();
      if (reason === 'simulation') h.source.simulation = () => true;
      if (reason === 'opt-out') h.source.canLimit = () => false;
      if (reason === 'no card or key') h.source.zeroExportRunnable = () => false;
      if (reason === 'offline') h.source.available = () => false;
      if (reason === 'limited setting') h.report({ kind: 'other_limit' });
      await h.executor.apply(HOLD, () => reason !== 'superseded plan');
      expect(h.commands()).toEqual([]);
      expect(h.saved.has(KEY)).toBe(false);
    },
  );

  it('waits with a hand-back it cannot run, spending no try on it', async () => {
    const h = await engaged();
    h.source.zeroExportRunnable = () => false;
    expect((await h.run(RELEASE)).pendingInverterReleaseCount).toBe(0);
    expect(h.saved.get(KEY)).toMatchObject({ phase: 'engaged' });
    h.source.zeroExportRunnable = () => true;
    await h.run(RELEASE);
    expect(h.commands()).toEqual(['zero_export_start', 'zero_export_stop']);
  });

  it('reads records from before zero export as watt claims, and blocks unreadable ones', () => {
    const watt = { previousLimitW: 6000, previousMode: { kind: 'direct' }, claimedAtMs: NOW,
      restoration: { kind: 'native', binding: { maxW: 6000, stepW: 1, mode: 'direct' } } };
    const h = setup(REPORTED, new Map<string, unknown>([
      [`${INVERTER_CLAIM_PREFIX}old`, watt],
      [`${INVERTER_CLAIM_PREFIX}bad`, { kind: 'zero_export', restore: { kind: 'export_limit', limitW: 0 }, phase: 'engaged', claimedAtMs: NOW }],
      [`${INVERTER_CLAIM_PREFIX}later`, { ...watt, kind: 'unknown' }],
    ]));
    expect(h.executor.ownership('old')).toEqual({ kind: 'held', recovering: true, claim: { kind: 'watts', ...watt } });
    expect(h.executor.ready('bad')).toBe(false);
    expect(h.executor.ready('later')).toBe(false);
  });
});
