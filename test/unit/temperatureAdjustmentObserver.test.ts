import { describe, expect, it } from 'vitest';
import { TemperatureAdjustmentObserver } from '../../lib/device/temperatureAdjustmentObserver';
import { resolveTemperatureReportGrid } from '../../lib/device/transport/temperatureObservation';
import { captureLogger } from '../utils/loggerCapture';
import { CONTROL_COMMAND_CONFIRMATION_MS } from '../../lib/ports/controlCommandConfirmation';

const deviceId = 'heater';
const capabilityId = 'target_temperature';

function send(
  observer: TemperatureAdjustmentObserver, value: number, sentAtMs: number,
  transactionId = `tx-${sentAtMs}`, previousTarget?: number,
) {
  return observer.recordCommand(deviceId, value, { transactionId, deviceId, writtenCapabilityId: capabilityId, sentAtMs }, previousTarget);
}

function report(value: number, reportedAtMs: number, step?: number, changed = true) {
  const target = { id: capabilityId, value, unit: '°C', step } as const;
  return { target, reportedAtMs, changed, grid: resolveTemperatureReportGrid(target, undefined) };
}

describe('external temperature attribution', () => {
  it('adopts a return to the command after its first report', () => {
    const observer = new TemperatureAdjustmentObserver();
    send(observer, 18, 0);
    expect(observer.observe(deviceId, report(18, 15_000), 15_000)).toBeUndefined();
    expect(observer.observe(deviceId, report(22, 16_000), 16_000)?.temperature).toBe(22);
    expect(observer.observe(deviceId, report(18, 17_000), 17_000)?.temperature).toBe(18);
  });

  it('expires fallback at the confirmation deadline, even for a source-dated report', () => {
    const observer = new TemperatureAdjustmentObserver();
    send(observer, 18, 0);
    expect(observer.observe(deviceId, report(18, 10), CONTROL_COMMAND_CONFIRMATION_MS)?.temperature).toBe(18);
  });

  it('allows an adjacent whole-degree answer only for the first off-grid command report', () => {
    const observer = new TemperatureAdjustmentObserver();
    send(observer, 20.5, 0);
    expect(observer.observe(deviceId, report(21, 1_000, 1), 1_000)).toBeUndefined();
    expect(observer.observe(deviceId, report(20, 2_000, 1), 2_000)?.temperature).toBe(20);
  });

  it('treats a repeated rounded value as a new change after an intervening echo', () => {
    const observer = new TemperatureAdjustmentObserver();
    send(observer, 20.5, 0, 'write');
    expect(observer.observe(deviceId, report(21, 1_000, 1), 1_000)).toBeUndefined();
    observer.observeEcho(deviceId, 'write', 2_000);
    expect(observer.observe(deviceId, report(21, 3_000, 1), 3_000)?.temperature).toBe(21);
  });

  it.each([21, 20])('attributes the rounded answer %s to the write Homey already echoed, once', (rounded) => {
    const observer = new TemperatureAdjustmentObserver();
    send(observer, 20.5, 0, 'write');
    observer.observeEcho(deviceId, 'write', 100);
    expect(observer.observe(deviceId, report(20.5, 100, 1, false), 100)).toBeUndefined();
    expect(observer.observe(deviceId, report(rounded, 1_000, 1), 1_000)).toBeUndefined();
    expect(observer.observe(deviceId, report(41 - rounded, 2_000, 1), 2_000)?.temperature).toBe(41 - rounded);
    expect(observer.observe(deviceId, report(rounded, 3_000, 1), 3_000)?.temperature).toBe(rounded);
  });

  it.each([
    ['an unrelated change', 24, 2_000],
    ['the confirmation window', 20.5, CONTROL_COMMAND_CONFIRMATION_MS],
  ])('adopts a value the echoed write could round to after %s', (_name, value, atMs) => {
    const observer = new TemperatureAdjustmentObserver();
    send(observer, 20.5, 0, 'write');
    observer.observeEcho(deviceId, 'write', 100);
    observer.observe(deviceId, report(value, 1_000, 1, value !== 20.5), 1_000);
    expect(observer.observe(deviceId, report(21, atMs, 1), atMs)?.temperature).toBe(21);
  });

  it('adopts a nudge after the echo of a write the device can hold', () => {
    const observer = new TemperatureAdjustmentObserver();
    send(observer, 20, 0, 'write');
    observer.observeEcho(deviceId, 'write', 100);
    expect(observer.observe(deviceId, report(21, 1_000, 1), 1_000)?.temperature).toBe(21);
  });

  it('adopts a half-degree nudge on a half-step device, even as the first report', () => {
    const observer = new TemperatureAdjustmentObserver();
    send(observer, 25, 0);
    expect(observer.observe(deviceId, report(24.5, 1_000, 0.5), 1_000)?.temperature).toBe(24.5);
    expect(observer.observe(deviceId, report(25, 2_000, 0.5), 2_000)?.temperature).toBe(25);
  });

  it('does not spend fallback on a source report older than the write', () => {
    const observer = new TemperatureAdjustmentObserver();
    send(observer, 25, 1_000);
    expect(observer.observe(deviceId, report(24, 900, 0.5, false), 1_100)).toBeUndefined();
    expect(observer.observe(deviceId, report(25, 1_200, 0.5), 1_300)).toBeUndefined();
  });

  it('retires only the earlier fallback when its exact transaction echo follows a newer write', () => {
    const observer = new TemperatureAdjustmentObserver();
    send(observer, 18, 0, 'earlier');
    send(observer, 23, 1_000, 'latest');
    observer.observeEcho(deviceId, 'earlier', 2_000);
    expect(observer.observe(deviceId, report(23, 2_100), 2_100)).toBeUndefined();
    expect(observer.observe(deviceId, report(18, 2_200), 2_200)?.temperature).toBe(18);
  });

  it.each(['echo', 'report'] as const)('leaves an older write pending when the latest is answered by %s', (source) => {
    const observer = new TemperatureAdjustmentObserver();
    send(observer, 18, 0, 'earlier');
    send(observer, 23, 1_000, 'latest');
    if (source === 'echo') observer.observeEcho(deviceId, 'latest', 2_000);
    else expect(observer.observe(deviceId, report(23, 2_000), 2_000)).toBeUndefined();

    expect(observer.observe(deviceId, report(18, 2_100), 2_100)).toBeUndefined();
    expect(observer.observe(deviceId, report(24, 2_200), 2_200)?.temperature).toBe(24);
    expect(observer.observe(deviceId, report(18, 2_300), 2_300)?.temperature).toBe(18);
  });

  it('attributes a shared rounded answer to the newest eligible command only', () => {
    const observer = new TemperatureAdjustmentObserver();
    send(observer, 20.4, 0);
    send(observer, 20.6, 1_000);
    expect(observer.observe(deviceId, report(21, 2_000, 1), 2_000)).toBeUndefined();
    expect(observer.observe(deviceId, report(20.4, 2_100), 2_100)).toBeUndefined();
  });

  it('consumes an untagged superseded reply while it is still pending', () => {
    const observer = new TemperatureAdjustmentObserver();
    send(observer, 18, 0);
    send(observer, 23, 1_000);
    expect(observer.observe(deviceId, report(18, 2_000), 2_000)).toBeUndefined();
    expect(observer.observe(deviceId, report(23, 2_100), 2_100)).toBeUndefined();
    expect(observer.observe(deviceId, report(18, 2_200), 2_200)?.temperature).toBe(18);
  });

  it('attributes both answers when a write to the observed value reverses a pending write', () => {
    const observer = new TemperatureAdjustmentObserver();
    send(observer, 18, 0);
    send(observer, 25, 20, 'unchanged', 25);
    expect(observer.observe(deviceId, report(18, 250), 250)).toBeUndefined();
    expect(observer.observe(deviceId, report(25, 275), 275)).toBeUndefined();
  });

  it('does not arm fallback for an already observed value without a conflicting pending command', () => {
    const observer = new TemperatureAdjustmentObserver();
    send(observer, 25, 20, 'unchanged', 25);
    expect(observer.observe(deviceId, report(25, 250), 250)?.temperature).toBe(25);
  });

  it('closes all eligible fallbacks after an unrelated report', () => {
    const observer = new TemperatureAdjustmentObserver();
    send(observer, 18, 0);
    send(observer, 23, 10);
    send(observer, 25, 20, 'unchanged', 25);
    expect(observer.observe(deviceId, report(24, 200), 200)?.temperature).toBe(24);
    expect(observer.observe(deviceId, report(18, 250), 250)?.temperature).toBe(18);
  });
});

describe('timed-out temperature command evidence', () => {
  it.each(['superseded', 'removed', 'expired'] as const)('does not correlate a %s attempt', (caseName) => {
    const logs = captureLogger('info', []);
    try {
      const observer = new TemperatureAdjustmentObserver();
      const attempt = send(observer, 18, 0, 'tx-1');
      observer.recordTimeout('heater', attempt, 'attempt', 15_000, true);
      if (caseName === 'superseded') {
        send(observer, 18, 20_000);
      }
      if (caseName === 'removed') observer.retainDevices(new Set());
      observer.observeTimedOutCommand({
        deviceId: 'heater',
        setting: 'temperature',
        value: 18,
        reportedAtMs: caseName === 'expired' ? CONTROL_COMMAND_CONFIRMATION_MS : 22_000,
      });
      expect(logs.findEvent('target_command_observed_after_timeout')).toBeUndefined();
    } finally {
      logs.restore();
    }
  });

  it('matches an exact late echo after a newer command times out', () => {
    const logs = captureLogger('info', []);
    try {
      const observer = new TemperatureAdjustmentObserver();
      const first = send(observer, 18, 0, 'tx-1');
      observer.recordTimeout('heater', first, 'first', 15_000, true);
      const retry = send(observer, 18, 30_000, 'tx-2');
      observer.recordTimeout('heater', retry, 'retry', 45_000, true);

      observer.observeEcho('heater', 'tx-1', 46_000);
      expect(logs.findEvent('target_command_echoed_after_timeout')).toMatchObject({
        targetCommandId: 'first', transactionId: 'tx-1',
      });
      observer.observeEcho('heater', 'tx-1', CONTROL_COMMAND_CONFIRMATION_MS);
      expect(logs.findEvents('target_command_echoed_after_timeout')).toHaveLength(1);
    } finally {
      logs.restore();
    }
  });
});
