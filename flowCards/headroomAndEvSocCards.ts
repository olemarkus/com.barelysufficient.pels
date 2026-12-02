import { withHeadroomCurrentOn } from '../lib/plan/planHeadroomSupport';
import type {
  StateOfChargeObservedProbe,
  TargetDeviceSnapshot,
} from '../packages/contracts/src/types';
import type { HeadroomForDeviceDecision } from '../lib/plan/planHeadroomDevice';
import type { HeadroomWithReading } from '../lib/power/lastTotalPower';
import { normalizeError } from '../lib/utils/errorUtils';
import { getDebugEmitter } from '../lib/logging/logger';
import { buildDeviceAutocompleteOptions } from './deviceArgs';
import {
  readFlowDeviceArg,
  readFlowNumberArg,
  readFlowRawArg,
} from './flowArgParsers';
import type { FlowCardDeps } from './registerFlowCards';

const emitFlowDebug = getDebugEmitter('flow', 'settings');

const EV_SOC_CARD_ID = 'report_evcharger_battery_level';
const EV_CAR_CHARGE_LIMIT_CARD_ID = 'report_evcharger_car_charge_limit';

export function registerHeadroomForDeviceCard(deps: FlowCardDeps): void {
  const hasHeadroomForDeviceCond = deps.homey.flow.getConditionCard('has_headroom_for_device');
  hasHeadroomForDeviceCond.registerRunListener(async (args: unknown) => (
    checkHeadroomForDevice({
      deviceId: readFlowDeviceArg(args),
      requiredKw: readFlowNumberArg(args, 'required_kw'),
    }, deps)
  ));
  hasHeadroomForDeviceCond.registerArgumentAutocompleteListener('device', async (query: string) => {
    const snapshot = await deps.getSnapshot();
    return buildDeviceAutocompleteOptions(
      // A configured `settings.load` no longer excludes a device. This card is a
      // READ — "is there available power for this device" — and a device that
      // declares its load is precisely one PELS has a good estimate for. The
      // exclusion mirrored the expected-power card's old refusal, which was
      // removed when a manual value came to outrank the declared load.
      snapshot.filter((d) => d.controllable !== false),
      query,
    );
  });
}

async function checkHeadroomForDevice(
  args: { deviceId: string; requiredKw: number | null },
  deps: FlowCardDeps,
): Promise<boolean> {
  const { deviceId, requiredKw } = args;
  if (!deviceId || requiredKw === null || requiredKw < 0) return false;

  const headroom = deps.getHeadroom();
  if (headroom.kind === 'unmeasured') return false;

  const snapshot = await deps.getSnapshot();
  const deviceSnap = snapshot.find((d) => d.id === deviceId);
  if (!deviceSnap) return false;

  const decision = deps.evaluateHeadroomForDevice({
    // Stamp the whole array, not just the target: the activation in/active reads
    // run over every element and need each one's producer-resolved `currentOn`.
    devices: snapshot.map(withHeadroomCurrentOn),
    device: withHeadroomCurrentOn(deviceSnap),
    headroom,
    requiredKw,
  });
  logHeadroomCheck(deviceSnap, requiredKw, headroom, decision);

  return decision.allowed;
}

function logHeadroomCheck(
  deviceSnap: TargetDeviceSnapshot,
  requiredKw: number,
  /** The reading the decision was made on; the line logs its figures, not a second read. */
  headroom: HeadroomWithReading,
  decision: HeadroomForDeviceDecision,
): void {
  emitFlowDebug({
    event: 'headroom_for_device_checked',
    deviceId: deviceSnap.id,
    deviceName: deviceSnap.name,
    // `null`: no power limit enabled (`unlimited`), the log's spelling of no ceiling.
    powerLimitKw: headroom.kind === 'measured' ? headroom.limitKw : null,
    currentPowerKw: headroom.totalKw,
    deviceConsumptionKw: decision.observedKw,
    expectedPowerKw: deviceSnap.expectedPowerKw,
    expectedPowerSource: deviceSnap.expectedPowerSource,
    requiredKw,
    effectiveRequiredKw: decision.requiredKwWithPenalty,
    headroomForDeviceKw: decision.calculatedHeadroomForDeviceKw,
    cooldownSource: decision.cooldownSource ?? null,
    cooldownRemainingSec: decision.cooldownRemainingSec ?? null,
    penaltyLevel: decision.penaltyLevel,
    clearRemainingSec: decision.clearRemainingSec ?? null,
    allowed: decision.allowed,
  });
}

export function registerEvSocCard(deps: FlowCardDeps): void {
  const card = deps.homey.flow.getActionCard(EV_SOC_CARD_ID);
  card.registerRunListener(async (args: unknown) => handleEvSocCardRun(deps, args));
  card.registerArgumentAutocompleteListener('device', async (query: string) => (
    getEvChargerDeviceOptions(deps, query)
  ));
}

export function registerEvCarChargeLimitCard(deps: FlowCardDeps): void {
  const card = deps.homey.flow.getActionCard(EV_CAR_CHARGE_LIMIT_CARD_ID);
  card.registerRunListener(async (args: unknown) => {
    const chargerId = readFlowDeviceArg(args);
    if (!chargerId) throw new Error('Charger device must be provided.');
    const percent = readFlowNumberArg(args, 'charge_limit_percent');
    if (percent === null || percent < 0 || percent > 100) {
      throw new Error('Car charge limit must be a number between 0 and 100.');
    }
    await requireEvChargerSnapshot(deps, chargerId);
    deps.reportEvCarChargeLimit(chargerId, Math.round(percent * 10) / 10);
    return true;
  });
  card.registerArgumentAutocompleteListener('device', async (query: string) => (
    getEvChargerDeviceOptions(deps, query)
  ));
}

async function handleEvSocCardRun(deps: FlowCardDeps, args: unknown): Promise<boolean> {
  const { chargerDeviceId, percent } = parseEvSocCardArgs(args);
  const charger = await requireEvChargerSnapshot(deps, chargerDeviceId);
  const observedAtMs = Date.now();
  const reportOutcome = deps.reportFlowBackedCapability(chargerDeviceId, 'measure_battery', percent);

  if (reportOutcome.refreshSnapshot) {
    await deps.refreshSnapshot({ emitFlowBackedRefresh: false });
  }

  const updatedCharger = await getBestEffortEvChargerSnapshot(deps, chargerDeviceId);
  deps.getStructuredLogger('devices').info(buildEvSocLogPayload(charger, updatedCharger, percent, observedAtMs));

  return true;
}

async function getBestEffortEvChargerSnapshot(
  deps: FlowCardDeps,
  chargerDeviceId: string,
): Promise<TargetDeviceSnapshot | undefined> {
  try {
    return await getDeviceSnapshotById(deps, chargerDeviceId);
  } catch (error: unknown) {
    const normalizedError = normalizeError(error);
    emitFlowDebug({
      event: 'ev_charger_snapshot_reload_failed',
      deviceId: chargerDeviceId,
      error: normalizedError.message,
    });
    return undefined;
  }
}

function parseEvSocCardArgs(args: unknown): {
  chargerDeviceId: string;
  percent: number;
} {
  const chargerDeviceId = readFlowDeviceArg(args);
  if (!chargerDeviceId) {
    throw new Error('Charger device must be provided.');
  }
  return {
    chargerDeviceId,
    percent: parseEvSocPercent(readFlowRawArg(args, 'battery_percent')),
  };
}

function buildEvSocLogPayload(
  charger: TargetDeviceSnapshot,
  updatedCharger: (TargetDeviceSnapshot & StateOfChargeObservedProbe) | undefined,
  percent: number,
  observedAtMs: number,
) {
  return {
    event: 'ev_soc_reported',
    chargerDeviceId: charger.id,
    chargerName: updatedCharger?.name ?? charger.name,
    percent,
    observedAtMs: updatedCharger?.stateOfCharge?.report.observedAtMs ?? observedAtMs,
    // `null`, not a fabricated `unavailable`: when the post-report snapshot read
    // failed there is no charger to resolve a level from, and the flow report
    // itself may well have succeeded. Asserting `not_reported` here would put a
    // domain claim in the canonical event that nothing established. The read
    // failure is reported separately as `ev_charger_snapshot_reload_failed`.
    batteryLevel: updatedCharger?.stateOfCharge?.level ?? null,
  };
}

async function getEvChargerDeviceOptions(
  deps: FlowCardDeps,
  query: string,
): Promise<Array<{ id: string; name: string }>> {
  const snapshot = await deps.getSnapshot();
  return buildDeviceAutocompleteOptions(
    snapshot.filter((device) => device.isEvCharger),
    query,
  );
}

async function getDeviceSnapshotById(
  deps: FlowCardDeps,
  deviceId: string,
): Promise<TargetDeviceSnapshot | undefined> {
  const snapshot = await deps.getSnapshot();
  return snapshot.find((entry) => entry.id === deviceId);
}

async function requireEvChargerSnapshot(
  deps: FlowCardDeps,
  chargerDeviceId: string,
): Promise<TargetDeviceSnapshot> {
  const snapshot = await deps.getSnapshot();
  const charger = snapshot.find((entry) => entry.id === chargerDeviceId);
  if (!charger) {
    throw new Error(`Charger '${chargerDeviceId}' was not found in the snapshot.`);
  }
  if (!charger.isEvCharger) {
    throw new Error(`Device '${charger.name.trim()}' is not an EV charger.`);
  }
  return charger;
}

function parseEvSocPercent(rawValue: unknown): number {
  if (typeof rawValue === 'string' && rawValue.trim() === '') {
    throw new Error('Battery level must be a number between 0 and 100.');
  }
  const percent = typeof rawValue === 'number' ? rawValue : Number(rawValue);
  if (!Number.isFinite(percent)) {
    throw new Error('Battery level must be a number between 0 and 100.');
  }
  if (percent < 0 || percent > 100) {
    throw new Error('Battery level must be between 0 and 100.');
  }
  return Math.round(percent * 10) / 10;
}
