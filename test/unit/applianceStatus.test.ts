import { describe, expect, it } from 'vitest';
import {
  EMPTY_APPLIANCE_DEVICE_STATE, type ApplianceDeviceState, type ApplianceRun, type ApplianceSession,
  type ApplianceSessionEndReason, type ApplianceSessionPhase,
} from '../../lib/appliance/applianceSession';
import { APPLIANCE_DONE_SHOWN_MS, describeApplianceForUi } from '../../lib/appliance/applianceStatus';
import type { ApplianceDeviceRead } from '../../lib/ports/appliance';

const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 0, 10, 22, 0);
const READY_BY = NOW + 9 * HOUR;

const device = (remoteStartEnabled = true, pausable = true, showsOwnerStop = true): ApplianceDeviceRead => ({
  id: 'dw', name: 'Dishwasher', pausable, showsOwnerStop,
  observation: {
    kind: 'read', state: 'idle', remoteStartEnabled, remoteStartOffered: remoteStartEnabled,
    remainingMinutes: null, progressMark: 'idle',
  },
});

const withPhase = (phase: ApplianceSessionPhase): ApplianceDeviceState => {
  const session: ApplianceSession = { programMinutes: 180, control: 'full', phase };
  return { ...EMPTY_APPLIANCE_DEVICE_STATE, episodeConsumed: true, session };
};

const status = (state: ApplianceDeviceState, read: ApplianceDeviceRead = device(), nowMs = NOW) => (
  describeApplianceForUi(read, { kind: 'resolved', state }, 'ready', nowMs).status
);
const target = { atMs: READY_BY, mayFinishLate: false };
const run: ApplianceRun = { startedAtMs: NOW - HOUR, start: { kind: 'sent', readyByMs: READY_BY }, pausedMinutes: 0 };
const armedAt = { armedAtMs: NOW - HOUR, readyBy: '07:00', readyByMs: READY_BY, mark: 'idle' } as const;

describe('appliance status for the settings UI', () => {
  it('maps each session phase to the status the owner sees', () => {
    const planned = withPhase({
      kind: 'armed', ...armedAt, plan: { kind: 'wait', plannedStartMs: NOW + 4 * HOUR, reason: 'cheaper_later' },
    });
    expect(status(planned)).toEqual({ kind: 'armed', readyByMs: READY_BY, start: { kind: 'planned', atMs: NOW + 4 * HOUR } });
    expect(status(withPhase({ kind: 'armed', ...armedAt, plan: null })))
      .toMatchObject({ kind: 'armed', start: { kind: 'choosing' } });
    expect(status(withPhase({
      kind: 'armed', ...armedAt, plan: { kind: 'wait', plannedStartMs: null, reason: 'prices_incomplete' },
    }))).toMatchObject({ start: { kind: 'waiting_for_prices' } });
    expect(status(withPhase({
      kind: 'armed', ...armedAt, plan: { kind: 'wait', plannedStartMs: NOW, reason: 'capacity' },
    }))).toMatchObject({ start: { kind: 'waiting_for_room' } });
    // No plan has judged its room yet: it waits for room all the same.
    expect(status(withPhase({
      kind: 'armed', ...armedAt, plan: { kind: 'wait', plannedStartMs: null, reason: 'room_check' },
    }))).toMatchObject({ start: { kind: 'waiting_for_room' } });
    expect(status(withPhase({ kind: 'start_sent', run, mark: 'idle' }))).toEqual({ kind: 'starting', target });
    expect(status(withPhase({ kind: 'running', run }))).toEqual({ kind: 'running', target });
    // A pause shows once the machine confirms it, and while PELS's resume is on its way.
    expect(status(withPhase({ kind: 'pause_sent', run, atMs: NOW, hourMs: NOW, mark: 'm', confirmed: false, settled: false })))
      .toEqual({ kind: 'running', target });
    expect(status(withPhase({ kind: 'pause_sent', run, atMs: NOW, hourMs: NOW, mark: 'm', confirmed: true, settled: false })))
      .toEqual({ kind: 'paused', by: 'pels' });
    expect(status(withPhase({ kind: 'resume_sent', run, atMs: NOW, mark: 'm' })))
      .toEqual({ kind: 'paused', by: 'pels' });
  });

  it('shows the start time on a machine that cannot report an owner stop', () => {
    expect(status(withPhase({ kind: 'running', run }), device(true, true, false)))
      .toEqual({ kind: 'running', startedAtMs: NOW - HOUR, target });
    const joined: ApplianceRun = { ...run, start: { kind: 'joined' } };
    expect(status(withPhase({ kind: 'running', run: joined }), device(true, true, false))).toEqual({ kind: 'running' });
  });

  it('warns from the planned duration, confirmed pauses, or a target that has passed', () => {
    const tooLate = { ...run, startedAtMs: READY_BY - 30 * 60_000 };
    const lateTarget = { atMs: READY_BY, mayFinishLate: true };
    expect(status(withPhase({ kind: 'start_sent', run: tooLate, mark: 'idle' })))
      .toEqual({ kind: 'starting', target: lateTarget });
    expect(status(withPhase({ kind: 'running', run: tooLate }), device(true, false, false)))
      .toEqual({ kind: 'running', startedAtMs: tooLate.startedAtMs, target: lateTarget });
    const onTime = { ...run, startedAtMs: READY_BY - 3 * HOUR };
    expect(status(withPhase({ kind: 'running', run: onTime }))).toEqual({ kind: 'running', target });
    const nextTick = { ...onTime, startedAtMs: onTime.startedAtMs + 30_000 };
    expect(status(withPhase({ kind: 'running', run: nextTick }))).toEqual({ kind: 'running', target });
    expect(status(withPhase({ kind: 'running', run: { ...onTime, pausedMinutes: 10 } })))
      .toEqual({ kind: 'running', target: lateTarget });
    expect(status(withPhase({ kind: 'running', run }), device(), READY_BY))
      .toEqual({ kind: 'running', target: lateTarget });
  });

  it('shows a run done, or why it never ran, for a while after its end, then idle', () => {
    const ended = (atMs: number, reason: ApplianceSessionEndReason = 'cycle_end'): ApplianceDeviceState => (
      { ...EMPTY_APPLIANCE_DEVICE_STATE, lastEnd: { atMs, reason } }
    );
    expect(status(ended(NOW - HOUR))).toEqual({ kind: 'done', endedAtMs: NOW - HOUR });
    expect(status(ended(NOW - APPLIANCE_DONE_SHOWN_MS))).toEqual({ kind: 'idle' });
    expect(status(ended(NOW - HOUR, 'start_refused')))
      .toEqual({ kind: 'idle', unstarted: { reason: 'start_refused', atMs: NOW - HOUR } });
    expect(status(ended(NOW - HOUR, 'not_started'))).toMatchObject({ unstarted: { reason: 'not_started' } });
    expect(status(ended(NOW - HOUR, 'simulated_start')))
      .toEqual({ kind: 'idle', unstarted: { reason: 'simulated_start', atMs: NOW - HOUR } });
    expect(status(ended(NOW - HOUR, 'cancelled'))).toMatchObject({ unstarted: { reason: 'cancelled' } });
    // Switched off while it ran: the program ran, so no reason it never did.
    expect(status(ended(NOW - HOUR, 'disabled'))).toEqual({ kind: 'idle' });
    expect(status(ended(NOW - HOUR, 'remote_start_withdrawn'))).toMatchObject({ unstarted: { reason: 'cancelled' } });
    expect(status(ended(NOW - HOUR, 'owner_stopped'))).toEqual({ kind: 'idle' });
    expect(status(ended(NOW - APPLIANCE_DONE_SHOWN_MS, 'not_started'))).toEqual({ kind: 'idle' });
  });

  it('shows a program PELS holds no session for as running, or paused at the machine, over the last outcome', () => {
    const reading = (
      state: 'running' | 'progress' | 'paused', remoteStartEnabled: boolean, remoteStartOffered = false,
    ): ApplianceDeviceRead => ({
      ...device(), observation: {
        kind: 'read', state, remoteStartEnabled, remoteStartOffered, remainingMinutes: 90, progressMark: state,
      },
    });
    const done = { ...EMPTY_APPLIANCE_DEVICE_STATE, lastEnd: { atMs: NOW - HOUR, reason: 'cycle_end' as const } };
    const cancelled = { ...EMPTY_APPLIANCE_DEVICE_STATE, lastEnd: { atMs: NOW - HOUR, reason: 'cancelled' as const } };
    const ownerPaused = {
      ...EMPTY_APPLIANCE_DEVICE_STATE, leftToOwner: true, lastEnd: { atMs: NOW - HOUR, reason: 'owner_paused' as const },
    };
    // A hand-run or hand-continued program, whatever the remote-start switch reads.
    expect(status(ownerPaused, reading('running', true))).toEqual({ kind: 'running' });
    expect(status(done, reading('running', false))).toEqual({ kind: 'running' });
    expect(status(cancelled, reading('running', true))).toEqual({ kind: 'running' });
    // Home Connect progress the machine offers no start on, while remote start is on.
    expect(status(done, reading('progress', true))).toEqual({ kind: 'running' });
    // A selected program waiting for its start is no program in progress, and still asks for remote start.
    expect(status(done, reading('progress', true, true))).toEqual({ kind: 'done', endedAtMs: NOW - HOUR });
    const parked = describeApplianceForUi(reading('progress', false), { kind: 'resolved', state: done }, 'ready', NOW);
    expect(parked).toMatchObject({ status: { kind: 'done' }, need: 'remote_start' });
    // A program paused at the machine, not by PELS, shows paused, and asks for nothing at the machine.
    for (const remoteStartEnabled of [true, false]) {
      expect(describeApplianceForUi(reading('paused', remoteStartEnabled), { kind: 'resolved', state: done }, 'ready', NOW))
        .toMatchObject({ status: { kind: 'paused', by: 'machine' }, need: 'none' });
    }
    expect(status(ownerPaused, reading('paused', true))).toEqual({ kind: 'paused', by: 'machine' });
    expect(describeApplianceForUi(reading('running', true), { kind: 'resolved', state: done }, 'ready', NOW).need)
      .toBe('none');
  });

  it('says what the owner must set up, the Homey first and the machine next', () => {
    const idle = { kind: 'resolved' as const, state: EMPTY_APPLIANCE_DEVICE_STATE };
    expect(describeApplianceForUi(device(false), idle, 'homey_api_key', NOW).need).toBe('homey_api_key');
    expect(describeApplianceForUi(device(false), idle, 'ready', NOW).need).toBe('remote_start');
    expect(describeApplianceForUi(device(true), idle, 'ready', NOW).need).toBe('none');
    // The offer is on, but this stretch of it already armed a run.
    const consumed = { kind: 'resolved' as const, state: { ...EMPTY_APPLIANCE_DEVICE_STATE, episodeConsumed: true } };
    expect(describeApplianceForUi(device(true), consumed, 'ready', NOW).need).toBe('rearm_remote_start');
    const armedRead = { kind: 'resolved' as const, state: withPhase({ kind: 'armed', ...armedAt, plan: null }) };
    expect(describeApplianceForUi(device(true), armedRead, 'ready', NOW).need).toBe('none');
    const notReady: ApplianceDeviceRead = {
      ...device(), observation: { ...device().observation, remoteStartOffered: false } as ApplianceDeviceRead['observation'],
    };
    expect(describeApplianceForUi(notReady, idle, 'ready', NOW).need).toBe('machine_not_ready');
    const handRun: ApplianceDeviceRead = {
      ...notReady, observation: { ...notReady.observation, state: 'running' } as ApplianceDeviceRead['observation'],
    };
    expect(describeApplianceForUi(handRun, idle, 'ready', NOW).need).toBe('none');
    // While a program runs the switch at the machine has no bearing.
    const running = { kind: 'resolved' as const, state: withPhase({ kind: 'running', run }) };
    expect(describeApplianceForUi(device(false), running, 'ready', NOW).need).toBe('none');
    const unreadable: ApplianceDeviceRead = { ...device(), observation: { kind: 'unreadable', capabilityId: 'x' } };
    expect(describeApplianceForUi(unreadable, idle, 'ready', NOW).need).toBe('unavailable');
  });

  it('carries whether the machine can pause, and an unreadable record as unavailable', () => {
    const read = describeApplianceForUi(device(true, false), { kind: 'unavailable' }, 'ready', NOW);
    expect(read).toEqual({ id: 'dw', name: 'Dishwasher', canPause: false, need: 'none', status: { kind: 'unavailable' } });
  });
});
