import type { ExternalTemperatureAdjustment } from '../../packages/contracts/src/temperatureAdjustment';
import type { OwnCapabilityWrite } from './transport/ownCapabilityWrites';
import type { TemperatureTargetReport } from './transport/temperatureObservation';
import type { ControlReported } from '../ports/controlContest';
import { CONTROL_COMMAND_CONFIRMATION_MS } from '../ports/controlCommandConfirmation';
import { getLogger } from '../logging/logger';

// A transaction echo identifies the exact write. A driver report may carry its
// own transaction, so an unanswered command can also match its first setpoint
// report within the confirmation window. Each match is used once. Homey echoes
// the value it was sent, before the device answers, so an echoed command can
// still be answered by the value the device rounded it to.
type TemperatureCommand = { value: number; write: OwnCapabilityWrite };
type TemperatureCommands = {
  latest: TemperatureCommand;
  awaiting: readonly TemperatureCommand[];
  /** The latest command once Homey echoed it, while a rounded answer may follow. */
  echoed?: TemperatureCommand;
};
type TimedOutCommand = {
  command: TemperatureCommand;
  targetCommandId: string;
  timedOutAtMs: number;
  awaitingSetpointReport: boolean;
};
const logger = getLogger('device/temperature');

/** Observation-side attribution; knows no modes, policy, plans or settings. */
export class TemperatureAdjustmentObserver {
  private readonly commands = new Map<string, TemperatureCommands>();
  private readonly timedOutCommands = new Map<string, TimedOutCommand[]>();

  recordCommand(
    deviceId: string, value: number, write: OwnCapabilityWrite, previousTarget: number | undefined,
  ): TemperatureCommand {
    const command = { value, write };
    const awaiting = (this.commands.get(deviceId)?.awaiting ?? []).filter(
      (pending) => isWithinConfirmation(pending, write.sentAtMs),
    );
    // A write of the current value can still reverse an unanswered command.
    const needsReport = previousTarget !== value || awaiting.length > 0;
    this.commands.set(deviceId, { latest: command, awaiting: needsReport ? [command, ...awaiting] : awaiting });
    this.recentTimeouts(deviceId, write.sentAtMs);
    return command;
  }

  recordTimeout(
    deviceId: string,
    command: TemperatureCommand,
    targetCommandId: string,
    timedOutAtMs: number,
    awaitingSetpointReport: boolean,
  ): void {
    if (timedOutAtMs >= command.write.sentAtMs + CONTROL_COMMAND_CONFIRMATION_MS) return;
    const attempts = this.recentTimeouts(deviceId, timedOutAtMs);
    this.timedOutCommands.set(deviceId, [
      ...attempts, { command, targetCommandId, timedOutAtMs, awaitingSetpointReport },
    ]);
  }

  /** Correlate later device telemetry for diagnostics, independently of adoption. */
  observeTimedOutCommand(report: ControlReported): void {
    if (report.setting !== 'temperature') return;
    const { deviceId, reportedAtMs: observedAtMs, value } = report;
    const latest = this.commands.get(deviceId)?.latest;
    const attempt = this.recentTimeouts(deviceId, observedAtMs).find((entry) => entry.command === latest);
    if (!attempt?.awaitingSetpointReport
      || observedAtMs < attempt.timedOutAtMs || value !== attempt.command.value) return;
    attempt.awaitingSetpointReport = false;
    logger.info({
      event: 'target_command_observed_after_timeout',
      targetCommandId: attempt.targetCommandId,
      transactionId: attempt.command.write.transactionId,
      deviceId,
      targetValue: value,
      observedAtMs,
      elapsedSinceTimeoutMs: observedAtMs - attempt.timedOutAtMs,
    });
  }

  /** Homey's own-write echo provides acknowledgement, separate from a device report. */
  observeEcho(deviceId: string, transactionId: string, atMs: number): void {
    const commands = this.commands.get(deviceId);
    if (commands) {
      const answered = commands.awaiting.find((command) => command.write.transactionId === transactionId);
      this.commands.set(deviceId, {
        latest: commands.latest,
        awaiting: commands.awaiting.filter((command) => command !== answered),
        echoed: answered && answered === commands.latest ? answered : commands.echoed,
      });
    }
    const attempt = this.recentTimeouts(deviceId, atMs).find(
      (entry) => entry.command.write.transactionId === transactionId,
    );
    if (!attempt || atMs < attempt.timedOutAtMs) return;
    logger.info({
      event: 'target_command_echoed_after_timeout',
      targetCommandId: attempt.targetCommandId,
      transactionId,
      deviceId,
      elapsedSinceTimeoutMs: atMs - attempt.timedOutAtMs,
    });
  }

  private recentTimeouts(deviceId: string, nowMs: number): TimedOutCommand[] {
    const attempts = this.timedOutCommands.get(deviceId) ?? [];
    const recent = attempts.filter(({ command }) => nowMs < command.write.sentAtMs + CONTROL_COMMAND_CONFIRMATION_MS);
    if (recent.length === 0) this.timedOutCommands.delete(deviceId);
    else if (recent.length < attempts.length) this.timedOutCommands.set(deviceId, recent);
    return recent;
  }

  forgetDevice(deviceId: string): void {
    this.commands.delete(deviceId);
    this.timedOutCommands.delete(deviceId);
  }

  observe(
    deviceId: string, report: TemperatureTargetReport, observedAtMs: number,
  ): ExternalTemperatureAdjustment | undefined {
    const commands = this.commands.get(deviceId);
    if (commands) {
      const answer = findAnswer(commands, report, observedAtMs);
      this.commands.set(deviceId, afterReport(commands, answer, report, observedAtMs));
      if (answer) return undefined;
    }
    return report.changed ? { deviceId, temperature: report.target.value, observedAtMs } : undefined;
  }

  retainDevices(deviceIds: ReadonlySet<string>): void {
    for (const id of this.commands.keys()) {
      if (!deviceIds.has(id)) this.commands.delete(id);
    }
    for (const id of this.timedOutCommands.keys()) {
      if (!deviceIds.has(id)) this.timedOutCommands.delete(id);
    }
  }
}

function isWithinConfirmation(command: TemperatureCommand, nowMs: number): boolean {
  return nowMs < command.write.sentAtMs + CONTROL_COMMAND_CONFIRMATION_MS;
}

function findAnswer(
  { latest, awaiting, echoed }: TemperatureCommands, report: TemperatureTargetReport, observedAtMs: number,
): TemperatureCommand | undefined {
  const canAnswer = (command: TemperatureCommand): boolean => (
    isWithinConfirmation(command, observedAtMs) && command.write.sentAtMs <= report.reportedAtMs
  );
  const eligible = awaiting.filter(canAnswer);
  const exact = eligible.find((command) => command.value === report.target.value);
  if (exact) return exact;
  const mayRound = canAnswer(latest) && (latest === eligible[0] || latest === echoed);
  return mayRound && isRoundedAnswer(latest.value, report) ? latest : undefined;
}

/** An answer settles one write. An unrelated change ends fallback for the commands it could have answered. */
function afterReport(
  { latest, awaiting, echoed }: TemperatureCommands, answer: TemperatureCommand | undefined,
  report: TemperatureTargetReport, observedAtMs: number,
): TemperatureCommands {
  const remains = (command: TemperatureCommand): boolean => isWithinConfirmation(command, observedAtMs)
    && command !== answer && (answer !== undefined || command.write.sentAtMs > report.reportedAtMs);
  // A report repeating the echoed value does not say how the device rounds it.
  const echoedRemains = echoed !== undefined && (remains(echoed) || echoed.value === report.target.value);
  return { latest, awaiting: awaiting.filter(remains), echoed: echoedRemains ? echoed : undefined };
}

function isRoundedAnswer(value: number, report: TemperatureTargetReport): boolean {
  const { grid, target } = report;
  if (!grid) return false;
  const requested = (value - grid.origin) / grid.step;
  const observed = (target.value - grid.origin) / grid.step;
  const isOnGrid = (index: number): boolean => Math.abs(index - Math.round(index)) < 1e-8;
  return !isOnGrid(requested) && isOnGrid(observed)
    && (Math.round(observed) === Math.floor(requested) || Math.round(observed) === Math.ceil(requested));
}
