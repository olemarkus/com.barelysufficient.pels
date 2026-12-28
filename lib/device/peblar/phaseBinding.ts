import type { ChargingPhaseBinding } from '../deviceAdapter';
import type { HomeyDeviceLike } from '../../utils/types';
import { toCapabilityTimestampMs } from '../managerControl';
import type { ChargingPhasePower } from '../../ports/chargingPhases';
import type { ChargingPhaseReading } from '../../../packages/contracts/src/chargingPhases';

const APP_URI = 'homey:app:com.KyleMichiels.Peblar';
const CURRENT = 'peblar_charge_limit';
export const PEBLAR_PHASE_POWER_IDS = ['peblar_power_l1', 'peblar_power_l2', 'peblar_power_l3'] as const;
export const PEBLAR_PHASE_VOLTAGE_IDS = ['peblar_voltage_l1', 'peblar_voltage_l2', 'peblar_voltage_l3'] as const;
// Peblar's default overvoltage threshold is 110% of its 230 V phase rating.
const MAX_PHASE_VOLTAGE_V = 253;

const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
export const isPeblarPhaseVoltage = (value: unknown): value is number => (
  finite(value) && value >= 0 && value <= MAX_PHASE_VOLTAGE_V
);

function power(device: HomeyDeviceLike, id: string): ChargingPhasePower | undefined {
  const reading = device.capabilitiesObj[id];
  const stamp = toCapabilityTimestampMs(reading?.lastUpdated);
  return finite(reading?.value) && reading.value >= 0 && stamp !== undefined
    ? { watts: reading.value, observedAtMs: stamp } : undefined;
}

function voltage(device: HomeyDeviceLike, id: string): number | null {
  const reading = device.capabilitiesObj[id];
  return isPeblarPhaseVoltage(reading?.value) && toCapabilityTimestampMs(reading.lastUpdated) !== undefined
    ? reading.value : null;
}

type PhaseObservations =
  | { kind: 'observed'; value: NonNullable<ReturnType<ChargingPhaseBinding['read']>> }
  | { kind: 'unavailable'; missing: readonly ChargingPhaseReading[] };

function readPhaseSetting(device: HomeyDeviceLike) {
  const phase = device.capabilitiesObj.peblar_force_1_phase;
  const forceSinglePhase = phase?.value;
  const forceSinglePhaseObservedAtMs = toCapabilityTimestampMs(phase?.lastUpdated);
  return typeof forceSinglePhase === 'boolean' && forceSinglePhaseObservedAtMs !== undefined
    ? { forceSinglePhase, forceSinglePhaseObservedAtMs } : undefined;
}

function readCurrentLimits(device: HomeyDeviceLike) {
  const current = device.capabilitiesObj[CURRENT];
  const currentLimitA = current?.value;
  const maximumCurrentA = current?.max;
  return finite(currentLimitA) && currentLimitA >= 0 && finite(maximumCurrentA) && maximumCurrentA >= 6
    ? { currentLimitA, minimumCurrentA: 6, maximumCurrentA: Math.floor(maximumCurrentA) } : undefined;
}

function readPhaseObservations(device: HomeyDeviceLike): PhaseObservations {
  const phaseSetting = readPhaseSetting(device);
  const currentLimits = readCurrentLimits(device);
  const [a, b, c] = PEBLAR_PHASE_POWER_IDS.map((id) => power(device, id));
  const totalPower = power(device, 'measure_power');
  const hasPhasePower = a !== undefined && b !== undefined && c !== undefined;
  if (!phaseSetting || !currentLimits || !hasPhasePower || !totalPower) {
    const readings = [
      ['phase_setting', phaseSetting === undefined],
      ['current_limit', currentLimits === undefined],
      ['phase_power', !hasPhasePower],
      ['total_power', totalPower === undefined],
    ] as const;
    return { kind: 'unavailable', missing: readings.flatMap(([label, missing]) => missing ? [label] : []) };
  }
  const [l1, l2, l3] = PEBLAR_PHASE_VOLTAGE_IDS;
  return { kind: 'observed', value: { ...phaseSetting, ...currentLimits, powers: [a, b, c],
    phaseVoltagesV: [voltage(device, l1), voltage(device, l2), voltage(device, l3)], totalPower } };
}

/** These published settings acknowledge a command. Only the per-phase watts describe physical draw. */
export const peblarPhaseBinding: ChargingPhaseBinding = {
  appUri: APP_URI,
  read(device) {
    const read = readPhaseObservations(device);
    return read.kind === 'observed' ? read.value : undefined;
  },
  missingReadings(device) {
    const read = readPhaseObservations(device);
    return read.kind === 'unavailable' ? read.missing : [];
  },
  profile(device, phases) {
    const current = device.capabilitiesObj[CURRENT];
    if (current?.setable !== true || !finite(current.max)) return undefined;
    const maximum = Math.floor(current.max);
    if (maximum < 6 || maximum > 48) return undefined;
    return { steps: [
      { id: 'off', planningCurrentA: 0, planningPowerW: 0 },
      ...Array.from({ length: maximum - 5 }, (_, index) => {
        const amps = index + 6;
        return { id: `${amps}a`, planningCurrentA: amps, planningPowerW: amps * phases * 230 };
      }),
    ] };
  },
  command(device, command) {
    if (command.kind === 'charging_phase_prepare') {
      return device.capabilitiesObj[CURRENT]?.setable === true
        ? { kind: 'capabilities', writes: [{ capabilityId: CURRENT, value: command.currentA }] }
        : { kind: 'app_action', step: { deviceId: command.deviceId, actionId: 'peblar_set_charge_current',
          args: { amps: command.currentA } } };
    }
    if (device.capabilitiesObj[CURRENT]?.setable === true
      && device.capabilitiesObj.peblar_force_1_phase?.setable === true) {
      return { kind: 'capabilities', writes: command.kind === 'charging_phase'
        ? [{ capabilityId: CURRENT, value: command.currentA },
          { capabilityId: 'peblar_force_1_phase', value: command.phases === 1 }]
        : [{ capabilityId: 'peblar_force_1_phase', value: command.forceSinglePhase }] };
    }
    return { kind: 'app_action', step: command.kind === 'charging_phase'
      ? { deviceId: command.deviceId, actionId: 'set_charge_limit_with_phase',
        args: { amps: command.currentA, phase_mode: command.phases === 1 ? '1f' : '3f' } }
      : { deviceId: command.deviceId, actionId: 'set_force_1_phase',
        args: { enabled: command.forceSinglePhase } } };
  },
};
