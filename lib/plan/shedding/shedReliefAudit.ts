/**
 * What a shed decision was credited, laid beside what the meter then did.
 *
 * `pendingRelief.ts` credits each shed with the relief it banked and retires
 * that credit once the whole-home reading has shown half of it: control
 * bookkeeping, tuned to stop over-shedding. This answers a different question
 * for the logs: once a decision has had time to land, how far did the
 * whole-home reading and the device's own meter actually move? One
 * `shed_relief_observed` line per decision, `SHED_RELIEF_AUDIT_HORIZON_MS`
 * after it was decided, on the first measured build at or past that point.
 *
 * A single line says little: other load moves the whole-home sum in the
 * same minute. `soleDecision` marks the lines where no other shed was decided
 * within a horizon either side and nothing was restored before the line was
 * written. `otherDevicesSteady` marks the lines where no other device with a
 * power reading moved by more than {@link OTHER_DEVICE_STEADY_KW} between the
 * decision and the line, or lost its reading: a thermostat that reaches its
 * setpoint or a charger that changes its own current moves the sum with no
 * decision of PELS's. Only a line that is both can be this device's fall or
 * load PELS cannot see. Those, taken together, show whether a device's
 * credited relief matches the meter.
 *
 * Observation only: nothing here feeds a control decision. The lone
 * switch-offs are also handed back to the caller, which records them as the
 * home meter's witness of the device's draw (`lib/ports/soleSwitchOffFalls.ts`).
 * In-memory, like the latch it reads; a restart drops the open audits.
 */
import { getLogger } from '../../logging/logger';
import type { ShedLatchDecision, ShedPlanLatch } from '../planState';
import type { PlanInputDevice } from '../planTypes';
import { isMeteredPlanDevice } from '../planMeteredDevice';
import { isSteppedLoadDevice } from '../planSteppedLoad';
import type { SoleSwitchOffFall } from '../../ports/soleSwitchOffFalls';

const logger = getLogger('plan/shed-relief-audit');

/**
 * How long after a decision its effect is read. The pending-relief window is
 * 30 s; a floor-heating relay at one install confirmed 0 kW 10-71 s after its
 * shed (2026-11-09), so a minute lets slow devices land.
 */
export const SHED_RELIEF_AUDIT_HORIZON_MS = 60 * 1000;

/**
 * The latest a lone switch-off's fall still counts as the device's draw. Audits
 * close on measured builds only, so one opened before a silent meter or a spell
 * of simulation can close hours later, and the fall across those hours is the
 * home's, not the device's.
 */
const SOLE_FALL_MAX_AGE_MS = 2 * SHED_RELIEF_AUDIT_HORIZON_MS;

/** A metered device drawing less than this before its switch-off was not running: the fall cannot be its draw. */
const SOLE_FALL_MIN_DEVICE_DRAW_KW = 0.05;

/**
 * How far another device's own reading may move across the audit before the
 * fall is no longer this device's alone: above a reading's jitter, below the
 * smallest heater whose draw would skew the fall.
 */
export const OTHER_DEVICE_STEADY_KW = 0.2;

type OpenAudit = {
  readonly deviceId: string;
  readonly deviceName: string;
  readonly decidedAtMs: number;
  readonly reliefKind: 'electrical' | 'demand';
  creditedKw: number;
  readonly wholeHomeBeforeKw: number;
  readonly deviceDrawBeforeKw: number | null;
  /** Every other device's name and own reading at the decision, by id; a device without one is not watched. */
  readonly otherDrawsBefore: ReadonlyMap<string, WatchedDraw>;
  /** The device was switched off, not stepped down or asked to want less: its whole draw left the home. */
  readonly switchOff: boolean;
  sole: boolean;
};

const roundKw = (kw: number): number => Math.round(kw * 1000) / 1000;

const readDrawKw = (device: PlanInputDevice | undefined): number | null => (
  device !== undefined && isMeteredPlanDevice(device) ? device.currentDrawKw : null
);

/** Another device's own reading at a decision, with the name to report it by. */
type WatchedDraw = { readonly name: string; readonly drawKw: number };

const readOtherDraws = (
  deviceId: string, devicesById: ReadonlyMap<string, PlanInputDevice>,
): Map<string, WatchedDraw> => {
  const draws = new Map<string, WatchedDraw>();
  for (const [id, device] of devicesById) {
    const drawKw = id === deviceId ? null : readDrawKw(device);
    if (drawKw !== null) draws.set(id, { name: device.name, drawKw });
  }
  return draws;
};

/** What the other watched devices did across the audit, as their own readings show it. */
type OtherDevicesMove = {
  /** The sum of their changes, after minus before; a device that lost its reading adds nothing. */
  changeKw: number;
  /** No device moved past {@link OTHER_DEVICE_STEADY_KW} and none lost its reading. */
  steady: boolean;
  /** The device that moved most, or lost its reading, when they were not steady. */
  movedDeviceName: string | null;
};

const resolveOtherDevicesMove = (
  audit: OpenAudit, devicesById: ReadonlyMap<string, PlanInputDevice>,
): OtherDevicesMove => {
  let changeKw = 0;
  let moved: { name: string; sizeKw: number } | null = null;
  for (const [id, { name, drawKw: beforeKw }] of audit.otherDrawsBefore) {
    const afterKw = readDrawKw(devicesById.get(id));
    const sizeKw = afterKw === null ? Number.POSITIVE_INFINITY : Math.abs(afterKw - beforeKw);
    if (afterKw !== null) changeKw += afterKw - beforeKw;
    if (sizeKw > OTHER_DEVICE_STEADY_KW && (moved === null || sizeKw > moved.sizeKw)) {
      moved = { name, sizeKw };
    }
  }
  return { changeKw, steady: moved === null, movedDeviceName: moved?.name ?? null };
};

function buildObservedLine(
  audit: OpenAudit,
  wholeHomeKw: number,
  deviceDrawAfterKw: number | null,
  others: OtherDevicesMove,
  nowTs: number,
): Record<string, unknown> {
  return {
    event: 'shed_relief_observed',
    deviceId: audit.deviceId,
    deviceName: audit.deviceName,
    reliefKind: audit.reliefKind,
    creditedKw: roundKw(audit.creditedKw),
    wholeHomeBeforeKw: roundKw(audit.wholeHomeBeforeKw),
    wholeHomeAfterKw: roundKw(wholeHomeKw),
    observedFallKw: roundKw(audit.wholeHomeBeforeKw - wholeHomeKw),
    ...(audit.deviceDrawBeforeKw === null ? {} : { deviceDrawBeforeKw: roundKw(audit.deviceDrawBeforeKw) }),
    ...(deviceDrawAfterKw === null ? {} : { deviceDrawAfterKw: roundKw(deviceDrawAfterKw) }),
    elapsedMs: nowTs - audit.decidedAtMs,
    soleDecision: audit.sole,
    otherDevicesChangeKw: roundKw(others.changeKw),
    otherDevicesSteady: others.steady,
    ...(others.movedDeviceName === null ? {} : { otherDeviceMovedName: others.movedDeviceName }),
  };
}

/**
 * A lone switch-off whose fall the home meter showed in time, of a device that
 * was drawing, while every other device it could see held steady.
 */
const isWitnessedSwitchOff = (audit: OpenAudit, others: OtherDevicesMove, nowTs: number): boolean => (
  audit.sole
  && others.steady
  && audit.switchOff
  && nowTs - audit.decidedAtMs <= SOLE_FALL_MAX_AGE_MS
  && (audit.deviceDrawBeforeKw === null || audit.deviceDrawBeforeKw >= SOLE_FALL_MIN_DEVICE_DRAW_KW)
);

export class ShedReliefAudit {
  private readonly open = new Map<string, OpenAudit>();
  /** When recent decisions were taken, to judge overlap for later ones. */
  private recentDecisionsAtMs: number[] = [];

  /**
   * One measured build: the latch it committed (decisions stamped `nowTs` were
   * taken now), the draw it was decided on, and the devices it restored, whose
   * rise would read as a smaller fall. Answers the lone switch-offs whose fall
   * this build read.
   */
  observe(
    latch: ShedPlanLatch | null,
    devices: readonly PlanInputDevice[],
    wholeHomeKw: number,
    restoredIds: ReadonlySet<string>,
    nowTs: number,
  ): SoleSwitchOffFall[] {
    const devicesById = new Map(devices.map((device) => [device.id, device]));
    if (restoredIds.size > 0) for (const audit of this.open.values()) audit.sole = false;
    this.openNewDecisions(latch, wholeHomeKw, devicesById, nowTs);
    const soleSwitchOffs: SoleSwitchOffFall[] = [];
    for (const [key, audit] of this.open) {
      if (nowTs - audit.decidedAtMs < SHED_RELIEF_AUDIT_HORIZON_MS) continue;
      this.open.delete(key);
      const others = resolveOtherDevicesMove(audit, devicesById);
      const deviceDrawAfterKw = readDrawKw(devicesById.get(audit.deviceId));
      logger.info(buildObservedLine(audit, wholeHomeKw, deviceDrawAfterKw, others, nowTs));
      if (isWitnessedSwitchOff(audit, others, nowTs)) {
        soleSwitchOffs.push({
          deviceId: audit.deviceId,
          decidedAtMs: audit.decidedAtMs,
          fallKw: roundKw(audit.wholeHomeBeforeKw - wholeHomeKw),
          deviceDrawBeforeKw: audit.deviceDrawBeforeKw ?? undefined,
          deviceDrawAfterKw: deviceDrawAfterKw ?? undefined,
        });
      }
    }
    this.recentDecisionsAtMs = this.recentDecisionsAtMs
      .filter((atMs) => nowTs - atMs < SHED_RELIEF_AUDIT_HORIZON_MS);
    return soleSwitchOffs;
  }

  private openNewDecisions(
    latch: ShedPlanLatch | null,
    wholeHomeKw: number,
    devicesById: ReadonlyMap<string, PlanInputDevice>,
    nowTs: number,
  ): void {
    if (latch === null) return;
    for (const [deviceId, decisions] of latch.decisions) {
      for (const decision of decisions) {
        const { kind } = decision;
        if (kind === 'demand' || kind === 'electrical') {
          this.noteDecision(deviceId, decision, kind, devicesById, wholeHomeKw, nowTs);
        }
      }
    }
  }

  private noteDecision(
    deviceId: string,
    decision: ShedLatchDecision,
    reliefKind: 'electrical' | 'demand',
    devicesById: ReadonlyMap<string, PlanInputDevice>,
    wholeHomeKw: number,
    nowTs: number,
  ): void {
    const key = `${deviceId}:${decision.decidedAtMs}`;
    const existing = this.open.get(key);
    // Relief added to a device's newest decision keeps that decision's stamp.
    if (existing) {
      existing.creditedKw = Math.max(existing.creditedKw, decision.creditedKw);
      return;
    }
    // A decision is taken on a device in this build's snapshot; without it there is nothing to read.
    const device = devicesById.get(deviceId);
    if (decision.decidedAtMs !== nowTs || device === undefined) return;
    const overlapping = this.recentDecisionsAtMs.length > 0 || this.open.size > 0;
    for (const audit of this.open.values()) audit.sole = false;
    this.open.set(key, {
      deviceId,
      deviceName: device.name,
      decidedAtMs: decision.decidedAtMs,
      reliefKind,
      creditedKw: decision.creditedKw,
      wholeHomeBeforeKw: wholeHomeKw,
      deviceDrawBeforeKw: readDrawKw(device),
      otherDrawsBefore: readOtherDraws(deviceId, devicesById),
      switchOff: reliefKind === 'electrical' && !isSteppedLoadDevice(device),
      sole: !overlapping,
    });
    this.recentDecisionsAtMs.push(nowTs);
  }
}
