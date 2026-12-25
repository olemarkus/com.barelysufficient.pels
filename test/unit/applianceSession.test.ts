import { describe, expect, it } from 'vitest';
import {
  APPLIANCE_DEFAULT_PROGRAM_MINUTES, EMPTY_APPLIANCE_DEVICE_STATE, applyApplianceDelivery, decideApplianceTick,
  type ApplianceDeviceState, type ApplianceTickDecision, type ApplianceTickInput,
} from '../../lib/appliance/applianceSession';
import type {
  ApplianceAdmissionRequest, ApplianceAdmissionVerdict, ApplianceGridRead, ApplianceProgramState,
} from '../../lib/ports/appliance';
import {
  DEFAULT_APPLIANCE_SETTINGS, type ApplianceSettings,
} from '../../packages/shared-domain/src/settings/applianceSettings';
import type { PriceHorizonEntry } from '../../packages/planner-types/src/priceHorizon';

const HOUR = 3_600_000;
const MINUTE = 60_000;
const T0 = Date.UTC(2026, 0, 10, 20, 0);
const READY_BY = T0 + 11 * HOUR; // 07:00, so the latest start is 04:00.

const flatPrices: PriceHorizonEntry[] = Array.from({ length: 36 }, (_, index) => ({
  startMs: T0 - HOUR + index * HOUR, endMs: T0 + index * HOUR, price: 1, moneyPrice: 1,
}));
const noLimit: ApplianceGridRead = { room: { kind: 'no_limit' }, lastResortExhausted: false };
const exhausted: ApplianceGridRead = { room: { kind: 'unavailable' }, lastResortExhausted: true };
const unavailable: ApplianceGridRead = { room: { kind: 'unavailable' }, lastResortExhausted: false };
const judged = (...verdicts: ApplianceAdmissionVerdict[]): ApplianceGridRead => (
  { room: { kind: 'judged', verdicts }, lastResortExhausted: false }
);
const enabled: ApplianceSettings = {
  ...DEFAULT_APPLIANCE_SETTINGS, enabled: true, pauseEnabled: true, maximumW: 2000,
};

type Reading = {
  state: ApplianceProgramState; offered?: boolean; enabled?: boolean; mark?: string; pausable?: boolean;
  remaining?: number;
};

const input = (
  nowMs: number, reading: Reading | null, overrides: Partial<ApplianceTickInput> = {},
): ApplianceTickInput => ({
  nowMs,
  hourStartMs: Math.floor(nowMs / HOUR) * HOUR,
  device: {
    id: 'dw', name: 'Dishwasher', pausable: reading?.pausable ?? true, showsOwnerStop: true,
    observation: reading === null ? { kind: 'unreadable', capabilityId: 'operating_state' } : {
      kind: 'read', state: reading.state, remoteStartOffered: reading.offered ?? false,
      remoteStartEnabled: reading.enabled ?? reading.offered ?? false, remainingMinutes: reading.remaining ?? null,
      progressMark: reading.mark ?? reading.state,
    },
  },
  settings: enabled,
  readyByMs: READY_BY,
  prices: flatPrices,
  grid: noLimit,
  ...overrides,
});

const tick = (state: ApplianceDeviceState, tickInput: ApplianceTickInput) => decideApplianceTick(state, tickInput);
const commandOf = (decision: ApplianceTickDecision) => (decision.kind === 'send' ? decision.command : null);
const reasonOf = (decision: ApplianceTickDecision) => (decision.kind === 'send' ? decision.reason : null);
const sent = (decision: ApplianceTickDecision): Extract<ApplianceTickDecision, { kind: 'send' }> => {
  if (decision.kind !== 'send') throw new Error('expected a command');
  return decision;
};

/** A session PELS started that the machine confirmed running. */
function startedRun(pausable = true, from: ApplianceDeviceState = EMPTY_APPLIANCE_DEVICE_STATE): ApplianceDeviceState {
  const armed = tick(from, input(T0, { state: 'idle', offered: true, pausable })).state;
  const start = sent(tick(armed, input(T0 + MINUTE, { state: 'idle', offered: true, pausable })));
  expect(start.command).toBe('start');
  const delivered = applyApplianceDelivery(start.state, 'start', 'sent', T0 + MINUTE).state;
  return tick(delivered, input(T0 + 2 * MINUTE, { state: 'running', offered: true, mark: 'r1', pausable })).state;
}

/** A started run with PELS's pause confirmed: sent at `atMs`, read Paused five minutes later. */
function pausedRun(atMs = T0 + 10 * MINUTE): ApplianceDeviceState {
  const pause = sent(tick(startedRun(), input(atMs, { state: 'running', mark: 'r2' }, { grid: exhausted })));
  return tick(pause.state, input(atMs + 5 * MINUTE, { state: 'paused', mark: 'p' }, { grid: exhausted })).state;
}

describe('appliance session: arming and starting', () => {
  it('arms one run per remote-start offer, ready by the Ready by time', () => {
    const decision = tick(EMPTY_APPLIANCE_DEVICE_STATE, input(T0, { state: 'idle', offered: true }));
    expect(decision.state.session).toMatchObject({ phase: { kind: 'armed', readyByMs: READY_BY, armedAtMs: T0 } });
    expect(decision.state.episodeConsumed).toBe(true);
    expect(decision.events).toEqual([{ event: 'appliance_session_armed', origin: 'machine', readyByMs: READY_BY }]);
  });

  it('does not arm while the appliance is not enabled', () => {
    const decision = tick(EMPTY_APPLIANCE_DEVICE_STATE, input(T0, { state: 'idle', offered: true }, {
      settings: DEFAULT_APPLIANCE_SETTINGS,
    }));
    expect(decision.state).toEqual(EMPTY_APPLIANCE_DEVICE_STATE);
  });

  it('starts once, and a restart on the persisted state never sends it again', () => {
    const armed = tick(EMPTY_APPLIANCE_DEVICE_STATE, input(T0, { state: 'idle', offered: true })).state;
    const start = sent(tick(armed, input(T0 + MINUTE, { state: 'idle', offered: true })));
    expect(start.command).toBe('start');
    expect(start.state.session?.phase.kind).toBe('start_sent');
    const persisted: ApplianceDeviceState = JSON.parse(JSON.stringify(start.state));
    expect(commandOf(tick(persisted, input(T0 + 2 * MINUTE, { state: 'idle', offered: true })))).toBeNull();
    const unknown = applyApplianceDelivery(start.state, 'start', 'unknown', T0 + MINUTE).state;
    expect(commandOf(tick(unknown, input(T0 + 2 * MINUTE, { state: 'idle', offered: true })))).toBeNull();
  });

  it('does not re-arm while the offer stays on after the end of cycle', () => {
    const ended = tick(startedRun(), input(T0 + 2 * HOUR, { state: 'ended', offered: true }));
    expect(ended.state.session).toBeNull();
    expect(ended.events).toContainEqual(expect.objectContaining({ event: 'appliance_session_ended', reason: 'cycle_end' }));
    const later = tick(ended.state, input(T0 + 3 * HOUR, { state: 'idle', offered: true }));
    expect(later.state.session).toBeNull();
    // A reading without the offer opens the next episode.
    const withdrawn = tick(later.state, input(T0 + 4 * HOUR, { state: 'idle', offered: false })).state;
    expect(withdrawn.episodeConsumed).toBe(false);
    expect(tick(withdrawn, input(T0 + 5 * HOUR, { state: 'idle', offered: true })).state.session)
      .toMatchObject({ phase: { kind: 'armed' } });
  });

  it('arms one run per stretch of the remote-start switch, as the AEG app reads', () => {
    // Remote control stays Enabled through the program and after End Of Cycle.
    const ready = { state: 'idle' as const, offered: true, enabled: true };
    const armed = tick(EMPTY_APPLIANCE_DEVICE_STATE, input(T0, ready)).state;
    const start = sent(tick(armed, input(T0 + MINUTE, ready)));
    let state = applyApplianceDelivery(start.state, 'start', 'sent', T0 + MINUTE).state;
    state = tick(state, input(T0 + 5 * MINUTE, { state: 'running', enabled: true, mark: 'r1' })).state;
    state = tick(state, input(T0 + 2 * HOUR, { state: 'ended', enabled: true })).state;
    expect(state).toMatchObject({ session: null, episodeConsumed: true, lastEnd: { reason: 'cycle_end' } });
    const again = tick(state, input(T0 + 3 * HOUR, ready));
    expect(again.state.session).toBeNull();
    expect(commandOf(tick(again.state, input(T0 + 3 * HOUR + MINUTE, ready)))).toBeNull();
    // Remote control off, then on again: the next stretch arms the next run.
    const off = tick(again.state, input(T0 + 4 * HOUR, { state: 'idle', enabled: false })).state;
    expect(tick(off, input(T0 + 5 * HOUR, ready)).state.session).toMatchObject({ phase: { kind: 'armed' } });
  });

  it('lets a program the owner starts spend the switch, however PELS first sees it', () => {
    const handRun = tick(EMPTY_APPLIANCE_DEVICE_STATE, input(T0, { state: 'running', enabled: true, pausable: false }));
    expect(handRun.state).toMatchObject({ session: null, episodeConsumed: true });
    const ended = tick(handRun.state, input(T0 + 2 * HOUR, { state: 'ended', enabled: true, pausable: false }));
    expect(tick(ended.state, input(T0 + 3 * HOUR, { state: 'idle', offered: true, pausable: false })).state.session)
      .toBeNull();
    // Home Connect may show only the progress of a program started by hand.
    const progress = tick(EMPTY_APPLIANCE_DEVICE_STATE, input(T0, { state: 'progress', enabled: true, mark: '"3%"' }));
    expect(progress.state).toMatchObject({ session: null, episodeConsumed: true });
    expect(tick(progress.state, input(T0 + 2 * HOUR, { state: 'idle', offered: true })).state.session).toBeNull();
  });

  it('ends an armed run the owner starts at the machine, and spends the offer', () => {
    const armed = tick(EMPTY_APPLIANCE_DEVICE_STATE, input(T0, { state: 'idle', offered: true, pausable: false }));
    const started = tick(armed.state, input(T0 + MINUTE, { state: 'progress', offered: true, mark: '"3%"', pausable: false }));
    expect(started.state).toMatchObject({ session: null, episodeConsumed: true, lastEnd: { reason: 'owner_started' } });
  });

  it('waits for the cheapest hour and starts at the latest start when the gate never opens', () => {
    // Cheap from 23:00 to 02:00: the whole 180 min program fits there.
    const cheap = (startMs: number) => startMs >= T0 + 3 * HOUR && startMs < T0 + 6 * HOUR;
    const prices = flatPrices.map((entry) => ({ ...entry, price: cheap(entry.startMs) ? 0.2 : 1 }));
    const armed = tick(EMPTY_APPLIANCE_DEVICE_STATE, input(T0, { state: 'idle', offered: true }, { prices }));
    const waiting = tick(armed.state, input(T0 + MINUTE, { state: 'idle', offered: true }, { prices }));
    expect(waiting.kind).toBe('hold');
    expect(waiting.events).toEqual([{
      event: 'appliance_start_planned', reason: 'cheaper_later', plannedStartMs: T0 + 3 * HOUR, readyByMs: READY_BY,
    }]);
    // The same plan logs once.
    expect(tick(waiting.state, input(T0 + 2 * MINUTE, { state: 'idle', offered: true }, { prices })).events).toEqual([]);
    const held = tick(waiting.state, input(T0 + 3 * HOUR, { state: 'idle', offered: true }, { prices, grid: unavailable }));
    expect(held.kind).toBe('hold');
    expect(held.events).toContainEqual(expect.objectContaining({ event: 'appliance_start_planned', reason: 'capacity' }));
    const latest = tick(held.state, input(T0 + 8 * HOUR, { state: 'idle', offered: true }, { prices, grid: unavailable }));
    expect(commandOf(latest)).toBe('start');
  });

  it('starts at once a run armed after its latest start', () => {
    // Armed at 05:00 for 07:00: the latest start, 04:00, has passed.
    const ready = { state: 'idle' as const, offered: true };
    const armed = tick(EMPTY_APPLIANCE_DEVICE_STATE, input(T0 + 9 * HOUR, ready, { grid: unavailable })).state;
    const start = tick(armed, input(T0 + 9 * HOUR + 2 * MINUTE, ready, { grid: unavailable }));
    expect([commandOf(start), reasonOf(start)]).toEqual(['start', 'latest_start']);
    // Never started at all: the clock net ends it an hour after its arming.
    const late = tick(armed, input(T0 + 10 * HOUR + MINUTE, ready, { grid: unavailable }));
    expect(late.state.lastEnd?.reason).toBe('not_started');
  });

  it('moves an armed run when Ready by changes, and starts at once when its latest start has passed', () => {
    const ready = { state: 'idle' as const, offered: true };
    const armed = tick(EMPTY_APPLIANCE_DEVICE_STATE, input(T0, ready, { grid: unavailable })).state;
    const moved = tick(armed, input(T0 + MINUTE, ready, {
      grid: unavailable, settings: { ...enabled, readyBy: '05:00' }, readyByMs: T0 + 9 * HOUR,
    }));
    expect(moved.state.session?.phase).toMatchObject({ kind: 'armed', readyBy: '05:00', readyByMs: T0 + 9 * HOUR });
    expect(moved.events).toContainEqual({
      event: 'appliance_ready_by_changed', readyByMs: T0 + 9 * HOUR, previousReadyByMs: READY_BY,
    });
    // It logs once: the next tick on the same setting moves nothing.
    expect(tick(moved.state, input(T0 + 2 * MINUTE, ready, {
      grid: unavailable, settings: { ...enabled, readyBy: '05:00' }, readyByMs: T0 + 9 * HOUR,
    })).events).toEqual([]);
    const soon = tick(armed, input(T0 + MINUTE, ready, {
      grid: unavailable, settings: { ...enabled, readyBy: '22:00' }, readyByMs: T0 + 2 * HOUR,
    }));
    expect([commandOf(soon), reasonOf(soon)]).toEqual(['start', 'latest_start']);
  });

  it('says why a start goes out', () => {
    const armed = tick(EMPTY_APPLIANCE_DEVICE_STATE, input(T0, { state: 'idle', offered: true })).state;
    expect(reasonOf(tick(armed, input(T0 + MINUTE, { state: 'idle', offered: true })))).toBe('cheapest');
    const held = tick(armed, input(T0 + MINUTE, { state: 'idle', offered: true }, { grid: unavailable }));
    expect(held.kind).toBe('hold');
    expect(reasonOf(tick(held.state, input(T0 + 2 * MINUTE, { state: 'idle', offered: true })))).toBe('capacity_room');
    expect(reasonOf(tick(armed, input(T0 + 8 * HOUR, { state: 'idle', offered: true }, { grid: unavailable }))))
      .toBe('latest_start');
  });

  it('logs a capacity hold once while it lasts', () => {
    let state = tick(EMPTY_APPLIANCE_DEVICE_STATE, input(T0, { state: 'idle', offered: true })).state;
    const planned: unknown[] = [];
    const states = new Set<string>();
    for (let minute = 1; minute <= 26; minute += 1) {
      const decision = tick(state, input(T0 + minute * MINUTE, { state: 'idle', offered: true }, { grid: unavailable }));
      planned.push(...decision.events);
      states.add(JSON.stringify(decision.state));
      state = decision.state;
    }
    expect(planned).toEqual([
      { event: 'appliance_start_planned', reason: 'capacity', plannedStartMs: null, readyByMs: READY_BY },
    ]);
    expect(states.size).toBe(1);
  });

  it('starts at the cheapest time without a Maximum power, with no room check', () => {
    const noMaximum = { ...DEFAULT_APPLIANCE_SETTINGS, enabled: true, pauseEnabled: true };
    const ready = { state: 'idle' as const, offered: true };
    const armed = tick(EMPTY_APPLIANCE_DEVICE_STATE, input(T0, ready, { settings: noMaximum, grid: unavailable })).state;
    const start = sent(tick(armed, input(T0 + MINUTE, ready, { settings: noMaximum, grid: unavailable })));
    expect([start.command, start.reason, start.request]).toEqual(['start', 'cheapest', null]);
  });

  it('asks the planner to admit the start at its full Maximum power, and starts on that verdict alone', () => {
    const ready = { state: 'idle' as const, offered: true };
    const armed = tick(EMPTY_APPLIANCE_DEVICE_STATE, input(T0, ready, { grid: judged() })).state;
    const request: ApplianceAdmissionRequest = {
      deviceId: 'dw', name: 'Dishwasher', action: 'start', sinceMs: T0, maximumW: 2000, limitedAtMs: null,
    };
    // No plan has judged it yet.
    const unjudged = tick(armed, input(T0 + MINUTE, ready, { grid: judged() }));
    expect(unjudged).toMatchObject({ kind: 'hold', request });
    expect(unjudged.state.session?.phase).toMatchObject({ plan: { reason: 'room_check', plannedStartMs: null } });
    // A verdict on another session's request answers nothing.
    const other = { request: { ...request, sinceMs: T0 - HOUR }, admitted: true };
    expect(tick(armed, input(T0 + MINUTE, ready, { grid: judged(other) })).kind).toBe('hold');
    const refused = tick(armed, input(T0 + MINUTE, ready, { grid: judged({ request, admitted: false }) }));
    expect(refused).toMatchObject({ kind: 'hold', request });
    expect(refused.state.session?.phase).toMatchObject({ plan: { reason: 'capacity' } });
    const admitted = sent(tick(refused.state, input(T0 + 2 * MINUTE, ready, { grid: judged({ request, admitted: true }) })));
    expect([admitted.command, admitted.reason, admitted.request]).toEqual(['start', 'capacity_room', request]);
    // While a cheaper start lies ahead, nothing is asked.
    const cheap = (startMs: number) => startMs >= T0 + 3 * HOUR && startMs < T0 + 6 * HOUR;
    const prices = flatPrices.map((entry) => ({ ...entry, price: cheap(entry.startMs) ? 0.2 : 1 }));
    expect(tick(armed, input(T0 + MINUTE, ready, { prices, grid: judged() })).request).toBeNull();
    // The latest start goes regardless and asks for nothing.
    const latest = sent(tick(armed, input(T0 + 8 * HOUR, ready, { grid: judged({ request, admitted: false }) })));
    expect([latest.reason, latest.request]).toEqual(['latest_start', null]);
  });

  it('gives back a start nothing sent, and ends a refused or simulated one', () => {
    const armed = tick(EMPTY_APPLIANCE_DEVICE_STATE, input(T0, { state: 'idle', offered: true })).state;
    const start = sent(tick(armed, input(T0 + MINUTE, { state: 'idle', offered: true })));
    expect(start.unspent).toEqual(armed);
    expect(applyApplianceDelivery(start.state, 'start', 'refused', T0).state.lastEnd?.reason).toBe('start_refused');
    expect(applyApplianceDelivery(start.state, 'start', 'simulated', T0).state.lastEnd?.reason).toBe('simulated_start');
  });

  it('cancels an armed run when the owner switches PELS off, and keeps the stretch spent', () => {
    const armed = tick(EMPTY_APPLIANCE_DEVICE_STATE, input(T0, { state: 'idle', offered: true })).state;
    const off = tick(armed, input(T0 + MINUTE, { state: 'idle', offered: true }, {
      settings: { ...enabled, enabled: false },
    }));
    expect(off.kind).toBe('hold');
    expect(off.state).toMatchObject({
      session: null, episodeConsumed: true, leftToOwner: false, lastEnd: { reason: 'cancelled' },
    });
    expect(tick(off.state, input(T0 + 2 * MINUTE, { state: 'idle', offered: true })).state.session).toBeNull();
  });
});

describe('appliance session: last-resort pause', () => {
  it('pauses only when the last-resort lane is exhausted, and only on a pausable appliance', () => {
    expect(commandOf(tick(startedRun(), input(T0 + 10 * MINUTE, { state: 'running', mark: 'r2' })))).toBeNull();
    expect(commandOf(tick(startedRun(false), input(T0 + 10 * MINUTE, { state: 'running', mark: 'r2', pausable: false }, {
      grid: exhausted,
    })))).toBeNull();
    expect(commandOf(tick(startedRun(), input(T0 + 10 * MINUTE, { state: 'running', mark: 'r2' }, {
      grid: exhausted, settings: { ...enabled, pauseEnabled: false },
    })))).toBeNull();
    const pause = tick(startedRun(), input(T0 + 10 * MINUTE, { state: 'running', mark: 'r2' }, { grid: exhausted }));
    expect([commandOf(pause), reasonOf(pause)]).toEqual(['pause', 'last_resort']);
  });

  it('pauses at most once per clock hour and resumes when the gate has room again', () => {
    const confirmed = pausedRun();
    expect(commandOf(tick(confirmed, input(T0 + 16 * MINUTE, { state: 'paused', mark: 'p' }, { grid: exhausted }))))
      .toBeNull();
    const resume = sent(tick(confirmed, input(T0 + 20 * MINUTE, { state: 'paused', mark: 'p' })));
    expect([resume.command, resume.reason]).toEqual(['resume', 'room']);
    const delivered = applyApplianceDelivery(resume.state, 'resume', 'sent', T0 + 20 * MINUTE).state;
    const runningAgain = tick(delivered, input(T0 + 25 * MINUTE, { state: 'running', mark: 'r3' }, { grid: exhausted }));
    expect(runningAgain.state.session?.phase.kind).toBe('running');
    expect(runningAgain.kind).toBe('hold');
    expect(commandOf(tick(runningAgain.state, input(T0 + 59 * MINUTE, { state: 'running', mark: 'r4' }, {
      grid: exhausted,
    })))).toBeNull();
    expect(commandOf(tick(runningAgain.state, input(T0 + 61 * MINUTE, { state: 'running', mark: 'r4' }, {
      grid: exhausted,
    })))).toBe('pause');
  });

  it('confirms a pause from a Paused reading taken before the tick saw the pause go out', () => {
    const confirmed = pausedRun();
    expect(confirmed.session?.phase).toMatchObject({ kind: 'pause_sent', confirmed: true });
  });

  it('resumes by the end of the hour after the pause whatever the limit says, in the home\'s clock hour', () => {
    const confirmed = pausedRun();
    const at = (nowMs: number) => commandOf(tick(confirmed, input(nowMs, { state: 'paused', mark: 'p' }, { grid: exhausted })));
    expect(at(T0 + 119 * MINUTE)).toBeNull();
    expect(at(T0 + 120 * MINUTE)).toBe('resume');
    // A home whose clock hour starts at half past UTC: the pause hour began at 19:30 UTC.
    const halfHour = (nowMs: number) => input(nowMs, { state: 'running', mark: 'r2' }, {
      grid: exhausted, hourStartMs: Math.floor((nowMs - 30 * MINUTE) / HOUR) * HOUR + 30 * MINUTE,
    });
    const pause = sent(tick(startedRun(), halfHour(T0 + 10 * MINUTE)));
    expect(pause.state.lastPauseHourMs).toBe(T0 - 30 * MINUTE);
    const paused = tick(pause.state, { ...halfHour(T0 + 15 * MINUTE), device: input(0, { state: 'paused', mark: 'p' }).device });
    const pausedAt = (nowMs: number) => commandOf(tick(paused.state, {
      ...halfHour(nowMs), device: input(0, { state: 'paused', mark: 'p' }).device,
    }));
    expect(pausedAt(T0 + 89 * MINUTE)).toBeNull();
    expect(pausedAt(T0 + 90 * MINUTE)).toBe('resume');
  });

  it('reads Running after the pause as no answer yet, and judges a change only against the readings at the settle', () => {
    const pause = tick(startedRun(), input(T0 + 10 * MINUTE, { state: 'running', mark: 'r2' }, { grid: exhausted }));
    const stale = tick(pause.state, input(T0 + 14 * MINUTE, { state: 'running', mark: 'r2' }, { grid: exhausted }));
    expect(stale.state.session).toMatchObject({ control: 'full', phase: { kind: 'pause_sent', confirmed: false } });
    // A poll taken before the pause took: the remaining time moved, and it is still no answer.
    const early = tick(stale.state, input(T0 + 16 * MINUTE, { state: 'running', mark: 'r3' }, { grid: exhausted }));
    expect(early.state.session).toMatchObject({ control: 'full', phase: { kind: 'pause_sent', confirmed: false } });
    // Past the settle window the readings are marked afresh; a Paused reading after it is still PELS's pause.
    const settled = tick(early.state, input(T0 + 21 * MINUTE, { state: 'running', mark: 'r4' }, { grid: exhausted }));
    expect(settled.state.session).toMatchObject({
      control: 'full', phase: { kind: 'pause_sent', mark: 'r4', settled: true },
    });
    const paused = tick(settled.state, input(T0 + 22 * MINUTE, { state: 'paused', mark: 'p' }, { grid: exhausted }));
    expect(paused.state.session).toMatchObject({ control: 'full', phase: { kind: 'pause_sent', confirmed: true } });
    expect(commandOf(tick(paused.state, input(T0 + 23 * MINUTE, { state: 'paused', mark: 'p' })))).toBe('resume');
    // A change after the settle: the pause did not take. PELS pauses no more, but still sends this pause's resume.
    const ranOn = tick(settled.state, input(T0 + 25 * MINUTE, { state: 'running', mark: 'r5' }, { grid: exhausted }));
    expect(ranOn.state.session).toMatchObject({ control: 'observe', phase: { kind: 'pause_sent' } });
    expect(ranOn.events).toContainEqual(expect.objectContaining({ event: 'appliance_pause_not_applied' }));
    expect(commandOf(tick(ranOn.state, input(T0 + 70 * MINUTE, { state: 'running', mark: 'r6' }, { grid: exhausted }))))
      .toBeNull();
    const deadline = tick(ranOn.state, input(T0 + 120 * MINUTE, { state: 'running', mark: 'r7' }, { grid: exhausted }));
    expect([commandOf(deadline), reasonOf(deadline)]).toEqual(['resume', 'pause_unconfirmed']);
  });

  it('keeps its pause while the home is still past its last resort', () => {
    const confirmed = pausedRun();
    const stillOver: ApplianceGridRead = { room: { kind: 'no_limit' }, lastResortExhausted: true };
    expect(commandOf(tick(confirmed, input(T0 + 20 * MINUTE, { state: 'paused', mark: 'p' }, { grid: stillOver }))))
      .toBeNull();
    expect(commandOf(tick(confirmed, input(T0 + 20 * MINUTE, { state: 'paused', mark: 'p' })))).toBe('resume');
  });

  it('asks the planner to admit the resume of its confirmed pause, as limited at the pause', () => {
    const confirmed = pausedRun();
    const reading = { state: 'paused' as const, mark: 'p' };
    const request: ApplianceAdmissionRequest = {
      deviceId: 'dw', name: 'Dishwasher', action: 'resume', sinceMs: T0 + 10 * MINUTE, maximumW: 2000,
      limitedAtMs: T0 + 10 * MINUTE,
    };
    expect(tick(confirmed, input(T0 + 20 * MINUTE, reading, { grid: judged() }))).toMatchObject({ kind: 'hold', request });
    expect(tick(confirmed, input(T0 + 20 * MINUTE, reading, { grid: judged({ request, admitted: false }) })).kind)
      .toBe('hold');
    const resume = sent(tick(confirmed, input(T0 + 20 * MINUTE, reading, { grid: judged({ request, admitted: true }) })));
    expect([resume.command, resume.reason, resume.request]).toEqual(['resume', 'room', request]);
    // Still past the last resort: nothing is asked.
    const over = { ...judged({ request, admitted: true }), lastResortExhausted: true };
    expect(tick(confirmed, input(T0 + 20 * MINUTE, reading, { grid: over }))).toMatchObject({ kind: 'hold', request: null });
    // The hour limit resumes regardless and asks for nothing.
    const limit = sent(tick(confirmed, input(T0 + 120 * MINUTE, reading, { grid: judged({ request, admitted: false }) })));
    expect([limit.reason, limit.request]).toEqual(['hour_limit', null]);
  });

  it('resumes its pause while the machine cannot be read', () => {
    const confirmed = pausedRun();
    expect(commandOf(tick(confirmed, input(T0 + 20 * MINUTE, null, { grid: exhausted })))).toBeNull();
    expect(reasonOf(tick(confirmed, input(T0 + 20 * MINUTE, null)))).toBe('room');
    expect(reasonOf(tick(confirmed, input(T0 + 120 * MINUTE, null, { grid: exhausted })))).toBe('hour_limit');
  });

  it('resumes its pause before the clock net or a switch-off ends the session', () => {
    // A pause late in the program that never showed: the clock net falls before the hour limit.
    const pause = sent(tick(startedRun(), input(T0 + 300 * MINUTE, { state: 'running', mark: 'r2' }, { grid: exhausted })));
    const net = sent(tick(pause.state, input(T0 + 362 * MINUTE, { state: 'running', mark: 'r2' }, { grid: exhausted })));
    expect([net.command, net.reason]).toEqual(['resume', 'release']);
    expect(net.state.session).toMatchObject({ control: 'observe', phase: { kind: 'resume_sent' } });
    const after = tick(net.state, input(T0 + 363 * MINUTE, { state: 'running', mark: 'r2' }));
    expect(after.state).toMatchObject({ session: null, lastEnd: { reason: 'clock_limit' } });
    // Switched off mid-pause: the resume goes out first, then PELS lets the program go.
    const disabled = { ...enabled, enabled: false };
    const off = sent(tick(pausedRun(), input(T0 + 20 * MINUTE, { state: 'paused', mark: 'p' }, {
      grid: exhausted, settings: disabled,
    })));
    expect([off.command, off.reason]).toEqual(['resume', 'release']);
    const gone = tick(off.state, input(T0 + 21 * MINUTE, { state: 'running', mark: 'r3' }, { settings: disabled }));
    expect(gone.state).toMatchObject({ session: null, leftToOwner: true, lastEnd: { reason: 'disabled' } });
    // Unreadable as well.
    expect(reasonOf(tick(pausedRun(), input(T0 + 20 * MINUTE, null, { grid: exhausted, settings: disabled }))))
      .toBe('release');
  });

  it('resumes its own pause at once when the owner turns pause off, and runs on without pausing again', () => {
    const pauseOff = { ...enabled, pauseEnabled: false };
    const resume = sent(tick(pausedRun(), input(T0 + 20 * MINUTE, { state: 'paused', mark: 'p' }, {
      grid: exhausted, settings: pauseOff,
    })));
    expect([resume.command, resume.reason]).toEqual(['resume', 'release']);
    expect(resume.state.session).toMatchObject({ control: 'full', phase: { kind: 'resume_sent' } });
    const delivered = applyApplianceDelivery(resume.state, 'resume', 'sent', T0 + 20 * MINUTE).state;
    const runsOn = tick(delivered, input(T0 + 25 * MINUTE, { state: 'running', mark: 'r3' }, {
      grid: exhausted, settings: pauseOff,
    }));
    expect(runsOn.state.session).toMatchObject({ control: 'full', phase: { kind: 'running' } });
    expect(commandOf(tick(runsOn.state, input(T0 + 90 * MINUTE, { state: 'running', mark: 'r4' }, {
      grid: exhausted, settings: pauseOff,
    })))).toBeNull();
    // Unreadable, and a pause the machine has not shown yet, inside the settle window and past it.
    expect(reasonOf(tick(pausedRun(), input(T0 + 20 * MINUTE, null, { grid: exhausted, settings: pauseOff }))))
      .toBe('release');
    const unconfirmed = sent(tick(startedRun(), input(T0 + 10 * MINUTE, { state: 'running', mark: 'r2' }, {
      grid: exhausted,
    }))).state;
    for (const atMs of [T0 + 12 * MINUTE, T0 + 30 * MINUTE]) {
      expect(reasonOf(tick(unconfirmed, input(atMs, { state: 'running', mark: 'r2' }, {
        grid: exhausted, settings: pauseOff,
      })))).toBe('release');
    }
    // A program the owner started on a pausable appliance is resumed alike.
    const ended = tick(EMPTY_APPLIANCE_DEVICE_STATE, input(T0, { state: 'ended' })).state;
    const handRun = tick(ended, input(T0 + MINUTE, { state: 'running', mark: 'h1' })).state;
    const handPause = sent(tick(handRun, input(T0 + 10 * MINUTE, { state: 'running', mark: 'h2' }, {
      grid: exhausted,
    }))).state;
    const handPaused = tick(handPause, input(T0 + 15 * MINUTE, { state: 'paused', mark: 'p' }, { grid: exhausted })).state;
    expect(reasonOf(tick(handPaused, input(T0 + 16 * MINUTE, { state: 'paused', mark: 'p' }, {
      grid: exhausted, settings: pauseOff,
    })))).toBe('release');
  });

  it('ends PELS\'s control of a program it started when the owner switches PELS off', () => {
    const off = tick(startedRun(), input(T0 + 10 * MINUTE, { state: 'running', mark: 'r2' }, {
      grid: exhausted, settings: { ...enabled, enabled: false },
    }));
    expect(off.kind).toBe('hold');
    expect(off.state).toMatchObject({ session: null, leftToOwner: true, lastEnd: { reason: 'disabled' } });
  });

  it('leaves the program to the owner after a refused pause', () => {
    const pause = tick(startedRun(), input(T0 + 10 * MINUTE, { state: 'running', mark: 'r2' }, { grid: exhausted }));
    const refused = applyApplianceDelivery(pause.state, 'pause', 'refused', T0 + 10 * MINUTE).state;
    expect(refused.session).toMatchObject({ control: 'observe', phase: { kind: 'running' } });
    expect(commandOf(tick(refused, input(T0 + 70 * MINUTE, { state: 'running', mark: 'r3' }, { grid: exhausted }))))
      .toBeNull();
  });

  it('ends control when the owner pauses or stops the program', () => {
    const ownerPause = tick(startedRun(), input(T0 + 10 * MINUTE, { state: 'paused', mark: 'p' }, { grid: exhausted }));
    expect(ownerPause.state.lastEnd?.reason).toBe('owner_paused');
    const pause = tick(startedRun(), input(T0 + 10 * MINUTE, { state: 'running', mark: 'r2' }, { grid: exhausted }));
    expect(tick(pause.state, input(T0 + 15 * MINUTE, { state: 'idle' })).state.lastEnd?.reason).toBe('owner_stopped');
    // A running program that goes straight to idle was stopped; one that reaches its end of cycle finished.
    expect(tick(startedRun(), input(T0 + 10 * MINUTE, { state: 'idle' })).state.lastEnd?.reason).toBe('owner_stopped');
    expect(tick(startedRun(), input(T0 + 10 * MINUTE, { state: 'ended' })).state.lastEnd?.reason).toBe('cycle_end');
  });

  it('leaves a program the owner paused alone after the owner resumes it, until a new run', () => {
    const ownerPause = tick(startedRun(), input(T0 + 10 * MINUTE, { state: 'paused', mark: 'p' }, { grid: exhausted }));
    expect(ownerPause.state).toMatchObject({ session: null, leftToOwner: true });
    const resumed = tick(ownerPause.state, input(T0 + 20 * MINUTE, { state: 'running', mark: 'r3' }, { grid: exhausted }));
    expect(resumed.state).toMatchObject({ session: null, leftToOwner: true });
    expect(commandOf(tick(resumed.state, input(T0 + 80 * MINUTE, { state: 'running', mark: 'r4' }, {
      grid: exhausted,
    })))).toBeNull();
    const done = tick(resumed.state, input(T0 + 2 * HOUR, { state: 'ended' })).state;
    expect(done.leftToOwner).toBe(false);
    const next = tick(done, input(T0 + 3 * HOUR, { state: 'running', mark: 'n1' }, { grid: exhausted }));
    expect(next.state.session).toMatchObject({ phase: { kind: 'running', run: { start: { kind: 'joined' } } } });
  });

  it('pauses at most once per clock hour across sessions, a refused pause included', () => {
    const pause = sent(tick(startedRun(), input(T0 + 10 * MINUTE, { state: 'running', mark: 'r2' }, { grid: exhausted })));
    const refused = applyApplianceDelivery(pause.state, 'pause', 'refused', T0 + 10 * MINUTE);
    expect(refused.events).toContainEqual({ event: 'appliance_pause_not_applied', reason: 'refused', phase: 'pause_sent' });
    const ended = tick(refused.state, input(T0 + 20 * MINUTE, { state: 'ended' })).state;
    const handRun = tick(ended, input(T0 + 30 * MINUTE, { state: 'running', mark: 'h1' }, { grid: exhausted })).state;
    expect(handRun.session).toMatchObject({ control: 'full', phase: { run: { start: { kind: 'joined' } } } });
    expect(commandOf(tick(handRun, input(T0 + 40 * MINUTE, { state: 'running', mark: 'h2' }, { grid: exhausted }))))
      .toBeNull();
    expect(commandOf(tick(handRun, input(T0 + 61 * MINUTE, { state: 'running', mark: 'h2' }, { grid: exhausted }))))
      .toBe('pause');
    // A pause nothing sent gives the hour back.
    expect(pause.unspent.session).toEqual(startedRun().session);
    expect(commandOf(tick(pause.unspent, input(T0 + 11 * MINUTE, { state: 'running', mark: 'r3' }, {
      grid: exhausted,
    })))).toBe('pause');
  });

  it('opens a pause-only session on a program the owner started on a pausable appliance', () => {
    const opened = tick(EMPTY_APPLIANCE_DEVICE_STATE, input(T0, { state: 'running', mark: 'h1' }, {
      settings: { ...DEFAULT_APPLIANCE_SETTINGS, pauseEnabled: true },
    }));
    expect(opened.state.session).toMatchObject({ phase: { kind: 'running', run: { start: { kind: 'joined' } } } });
    expect(commandOf(tick(opened.state, input(T0 + MINUTE, { state: 'running', mark: 'h2' }, {
      grid: exhausted, settings: { ...DEFAULT_APPLIANCE_SETTINGS, pauseEnabled: true },
    })))).toBe('pause');
  });

  it('ends a session on the clock when readings stop confirming it, the pause PELS holds left out', () => {
    const late = T0 + (APPLIANCE_DEFAULT_PROGRAM_MINUTES + 182) * MINUTE;
    expect(tick(startedRun(), input(late, { state: 'running', mark: 'r9' })).state.lastEnd?.reason).toBe('clock_limit');
    // Paused from T0 + 300 min: the held hour moves the net with it, and the hour limit resumes first.
    const pause = sent(tick(startedRun(), input(T0 + 300 * MINUTE, { state: 'running', mark: 'r2' }, { grid: exhausted })));
    const held = tick(pause.state, input(T0 + 305 * MINUTE, { state: 'paused', mark: 'p' }, { grid: exhausted })).state;
    expect(tick(held, input(T0 + 362 * MINUTE, { state: 'paused', mark: 'p' }, { grid: exhausted })).kind).toBe('hold');
  });
});

describe('appliance session: program length', () => {
  const learnt = (minutes: number | null): ApplianceDeviceState => (
    { ...EMPTY_APPLIANCE_DEVICE_STATE, longestProgramMinutes: minutes }
  );
  const armedMinutes = (state: ApplianceDeviceState, remaining?: number) => tick(
    state, input(T0, { state: 'idle', offered: true, ...(remaining === undefined ? {} : { remaining }) }),
  ).state.session?.programMinutes;

  it('arms on the longer of the learnt length and the machine reading, else 180 minutes', () => {
    expect(armedMinutes(learnt(null))).toBe(180);
    expect(armedMinutes(learnt(null), 205)).toBe(205);
    expect(armedMinutes(learnt(240), 205)).toBe(240);
    expect(armedMinutes(learnt(150))).toBe(150);
  });

  it('starts by ready-by less the program length when the gate never opens', () => {
    const ready = { state: 'idle' as const, offered: true, remaining: 300 };
    const armed = tick(EMPTY_APPLIANCE_DEVICE_STATE, input(T0, ready, { grid: unavailable })).state;
    expect(commandOf(tick(armed, input(T0 + 6 * HOUR - MINUTE, ready, { grid: unavailable })))).toBeNull();
    expect(commandOf(tick(armed, input(T0 + 6 * HOUR, ready, { grid: unavailable })))).toBe('start');
  });

  it('learns the longest run only from an observed end of cycle', () => {
    // The start went out at T0 + 1 min.
    const endAt = (from: ApplianceDeviceState, minutes: number, state: ApplianceProgramState) => tick(
      startedRun(true, from), input(T0 + (1 + minutes) * MINUTE, { state, mark: state }),
    ).state.longestProgramMinutes;
    expect(endAt(EMPTY_APPLIANCE_DEVICE_STATE, 150, 'ended')).toBe(150);
    expect(endAt(learnt(150), 120, 'ended')).toBe(150);
    expect(endAt(learnt(150), 170, 'ended')).toBe(170);
    expect(endAt(learnt(150), 170, 'idle')).toBe(150);
    expect(endAt(learnt(150), 400, 'running')).toBe(150);
  });

  it('leaves the time PELS held a pause out of the length', () => {
    // Paused from T0 + 10 min until the resume at T0 + 20 min.
    const resume = sent(tick(pausedRun(), input(T0 + 20 * MINUTE, { state: 'paused', mark: 'p' })));
    const delivered = applyApplianceDelivery(resume.state, 'resume', 'sent', T0 + 20 * MINUTE).state;
    const running = tick(delivered, input(T0 + 25 * MINUTE, { state: 'running', mark: 'r3' })).state;
    expect(tick(running, input(T0 + 151 * MINUTE, { state: 'ended' })).state.longestProgramMinutes).toBe(140);
  });

  it('learns from a start PELS saw at the machine, never from a program first seen mid-run', () => {
    const armed = tick(EMPTY_APPLIANCE_DEVICE_STATE, input(T0, { state: 'idle', offered: true })).state;
    const seen = tick(armed, input(T0 + MINUTE, { state: 'running', offered: true, mark: 'h1' })).state;
    expect(seen.session).toMatchObject({ phase: { kind: 'running', run: { start: { kind: 'seen' } } } });
    expect(tick(seen, input(T0 + 121 * MINUTE, { state: 'ended' })).state.longestProgramMinutes).toBe(120);
    const joined = tick(EMPTY_APPLIANCE_DEVICE_STATE, input(T0, { state: 'running', mark: 'h1' })).state;
    expect(tick(joined, input(T0 + 121 * MINUTE, { state: 'ended' })).state.longestProgramMinutes).toBeNull();
  });
});
