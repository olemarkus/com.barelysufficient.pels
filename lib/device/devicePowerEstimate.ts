import { roundLogValue, shouldEmitOnChange } from '../logging/logDedupe';
import { learnedPeakForSource, resolveLearnedPeakKw, type LearnedPeaksByDeviceId } from './devicePowerPeak';
import type {
  BinaryControlCapabilityId, DeviceExpectedPowerOverrides, ExpectedPowerSource,
} from '../../packages/contracts/src/types';
import type { HomeyDeviceLike } from '../utils/types';
import { getDebugEmitter } from '../logging/logger';
import { isDevicePowerCapability, resolveSettingsEnergyWatts } from './managerEnergy';
import { isUnknownRecord } from '../../packages/shared-domain/src/recordGuards';

const emitDeviceDebug = getDebugEmitter('devices', 'devices');

/**
 * What PELS assumes a device draws while running when no source describes it.
 *
 * This is an answer, not a placeholder. `expectedPowerKw` is REQUIRED on every
 * contract it crosses, because every consumer — restore admission, the startup
 * reserve, smart-task step sizing, the card's `≈ … kW when active` line — needs a
 * number to size against, and each one used to invent its own when the field was
 * absent. Resolving it once here is what lets all of them stop.
 *
 * `EV_DEFAULT_EXPECTED_POWER_KW` is the typical single-phase charging start. It
 * lived in `getRestoreDrawKw` as a restore-axis fallback until this axis stopped
 * being optional; with expected power always positive that fallback was
 * unreachable, so the value moved to the rung that actually decides it.
 */
const DEFAULT_EXPECTED_POWER_KW = 1;
const EV_DEFAULT_EXPECTED_POWER_KW = 1.38;

export type PowerEstimateState = {
  expectedPowerKwOverrides: DeviceExpectedPowerOverrides;
  lastKnownPowerKw: LearnedPeaksByDeviceId;
  lastEstimateDecisionLogByDevice: Map<string, { signature: string; emittedAt: number }>;
  lastPeakPowerLogByDevice: Map<string, { signature: string; emittedAt: number }>;
};

/**
 * What the estimator PUBLISHES. Only the resolved answer and the rung that
 * produced it.
 *
 * The raw candidates it weighed — the live reading, the declared
 * `settings.load` — are deliberately absent. They are inputs to a decision this
 * type reports the OUTPUT of, and republishing them hands consumers a second
 * answer to a question already answered here. Where they are genuinely needed:
 * the live reading has its own producer seam (`resolveMeasuredPowerKw`, whose
 * result the parse path already holds), and both are recorded against the
 * decision by `emitEstimateDecisionLog` below — at the point the decision is
 * made, rather than by exporting them for someone else to log.
 */
export type PowerEstimateResult = {
  expectedPowerKw: number;
  expectedPowerSource: ExpectedPowerSource;
};

export function estimatePower(params: {
  device: HomeyDeviceLike;
  deviceId: string;
  sourceDeviceId?: string;
  deviceLabel: string;
  binaryCapabilityId?: BinaryControlCapabilityId;
  measuredPowerKw?: number;
  now: number;
  state: PowerEstimateState;
}): PowerEstimateResult {
  const {
    device,
    deviceId,
    sourceDeviceId = deviceId,
    deviceLabel,
    binaryCapabilityId,
    measuredPowerKw,
    now,
    state,
  } = params;

  const loadW = getLoadSettingWatts(device);
  const peak = learnedPeakForSource(state.lastKnownPowerKw[deviceId], deviceId, sourceDeviceId);
  const result: PowerEstimateResult = resolveExpectedPower({
    override: readExpectedPowerOverride(state.expectedPowerKwOverrides, deviceId, {
      binaryControl: binaryCapabilityId !== undefined,
      powerReading: device.capabilities.some(isDevicePowerCapability) || sourceDeviceId !== deviceId
        || getHomeyEnergyEstimateWatts(device) !== null,
    }),
    loadW,
    peakKw: resolveLearnedPeakKw(peak, now),
    energyEstimateW: getHomeyEnergyEstimateWatts(device),
    binaryCapabilityId,
  });

  // The losing candidates are passed to the log, not returned. They are what
  // makes the event diagnostic — `source: 'default', estimatedKw: 1,
  // measuredPowerKw: 2.1` states in one line that PELS invented a figure while
  // the meter was reading 2.1 kW — and that is a reason to record them here, at
  // the decision, not a reason to publish them.
  emitEstimateDecisionLog({
    deviceId,
    deviceLabel,
    result,
    measuredPowerKw,
    loadKw: loadW === null ? undefined : loadW / 1000,
    state,
    now,
  });
  return result;
}

/**
 * The expected-power figure set for a device. A Flow-set figure always counts.
 * A figure typed in the settings UI ("Power when running") counts only for a
 * device without on/off control that has a power reading: there it corrects
 * the running power PELS learns from that reading. An on/off device takes its
 * power from its reading, or is a last-resort relay with a Maximum power
 * (`notes/device-power-sources.md`), so its typed figure is ignored. The stored
 * entries stay, so a downgrade reads them again, and the device owner converts
 * the ones on unmetered relays (`typedPowerFigureConversion.ts`).
 */
function readExpectedPowerOverride(
  overrides: DeviceExpectedPowerOverrides, deviceId: string,
  device: { binaryControl: boolean; powerReading: boolean },
): { kw: number; ts: number } | undefined {
  const override = overrides[deviceId];
  if (override?.origin === 'flow') return override;
  return override && !device.binaryControl && device.powerReading ? override : undefined;
}

/**
 * The one expected-power ladder.
 *
 * Order is the agreed precedence, and it is deliberately not a max: a manual
 * value is an INSTRUCTION and outranks everything, including a higher
 * measurement. Under-declaring is safe on the axis that matters, because restore
 * sizing takes `max(currentDraw, expected, planning)` — a device really pulling
 * more than its declared figure still reserves what it is drawing.
 *
 * `settings.load` sits above the learned peak by decision: a declared load is
 * what the owner's device says about itself, and the escape hatch for a wrong one
 * is the manual override on the rung above.
 *
 * There is no branch split. The load rung used to short-circuit the whole ladder,
 * so a metered device declaring a load never consulted its own meter and no
 * single order existed to agree on.
 */
function resolveExpectedPower(params: {
  override?: { kw: number; ts: number };
  loadW: number | null;
  peakKw: number | null;
  energyEstimateW: number | null;
  binaryCapabilityId?: BinaryControlCapabilityId;
}): PowerEstimateResult {
  const { override, loadW, peakKw, energyEstimateW, binaryCapabilityId } = params;

  // Gated like every other rung. The two writers of the override map validate
  // before storing, so this is defence in depth rather than a known hole — but
  // this contract's whole promise is that `expectedPowerKw` is finite and
  // positive, and a rung that forwards an external number unchecked leaves that
  // promise resting on writers it does not control. A junk override falls
  // through to the next rung instead of resolving.
  const overrideKw = toFiniteNumber(override?.kw);
  if (overrideKw !== null && overrideKw > 0) {
    return { expectedPowerKw: overrideKw, expectedPowerSource: 'manual' };
  }
  if (loadW !== null) return { expectedPowerKw: loadW / 1000, expectedPowerSource: 'load-setting' };
  if (peakKw !== null && peakKw > 0) {
    return { expectedPowerKw: peakKw, expectedPowerSource: 'measured-peak' };
  }
  if (energyEstimateW !== null) {
    return {
      expectedPowerKw: energyEstimateW / 1000,
      expectedPowerSource: 'homey-energy',
    };
  }
  return {
    expectedPowerKw: binaryCapabilityId === 'evcharger_charging'
      ? EV_DEFAULT_EXPECTED_POWER_KW
      : DEFAULT_EXPECTED_POWER_KW,
    expectedPowerSource: 'default',
  };
}

function toFiniteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function resolveCurrentOnState(device: HomeyDeviceLike): boolean | null {
  const raw = device.capabilitiesObj.onoff?.value;
  return typeof raw === 'boolean' ? raw : null;
}

function resolveEnergyContainer(device: HomeyDeviceLike): Record<string, unknown> | null {
  if (isUnknownRecord(device.energyObj)) return device.energyObj;
  if (isUnknownRecord(device.energy)) return device.energy;
  return null;
}

function resolveApproximationWatts(energy: Record<string, unknown>): number | null {
  const approx = isUnknownRecord(energy.approximation) ? energy.approximation : null;
  if (!approx) return null;

  const usageOnW = toFiniteNumber(approx.usageOn);
  const usageOffW = toFiniteNumber(approx.usageOff);

  if (usageOnW !== null && usageOffW !== null) {
    const controllableDeltaW = Math.max(0, usageOnW - usageOffW);
    if (controllableDeltaW > 0) return controllableDeltaW;
  }

  if (usageOnW !== null && usageOnW > 0) return usageOnW;
  return null;
}

function resolveEnergyWattFallback(
  energy: Record<string, unknown>,
  currentOn: boolean | null,
): number | null {
  const energyW = toFiniteNumber(energy.W);
  if (energyW === null || energyW <= 0 || currentOn === false) return null;
  return energyW;
}

/** What Homey Energy says the device draws while on, or `null` when it says nothing. */
export function getHomeyEnergyEstimateWatts(device: HomeyDeviceLike): number | null {
  const settingsEnergyW = resolveSettingsEnergyWatts(device);
  if (settingsEnergyW !== null) return settingsEnergyW;

  const energy = resolveEnergyContainer(device);
  if (!energy) return null;

  const approximationW = resolveApproximationWatts(energy);
  if (approximationW !== null) return approximationW;

  return resolveEnergyWattFallback(energy, resolveCurrentOnState(device));
}

function getLoadSettingWatts(device: HomeyDeviceLike): number | null {
  // `toFiniteNumber` (not a bare `typeof === 'number'`) so a non-finite settings
  // value is dropped at the boundary: a raw `Infinity` would pass the old
  // `loadW && loadW > 0` guard and propagate as an infinite power estimate.
  const loadW = toFiniteNumber(device.settings.load);
  return loadW !== null && loadW > 0 ? loadW : null;
}

function emitEstimateDecisionLog(params: {
  deviceId: string;
  deviceLabel: string;
  result: PowerEstimateResult;
  measuredPowerKw?: number;
  loadKw?: number;
  state: PowerEstimateState;
  now: number;
}): void {
  const { deviceId, deviceLabel, state, now } = params;
  const decision = buildEstimateDecisionLogFields(params);
  // The live reading rides in the payload but not the signature: it moves on
  // every sample, and keying on it logged each 10 W wobble as an estimate change.
  const signature = JSON.stringify({
    source: decision.source,
    estimatedKw: decision.estimatedKw,
    loadKw: decision.loadKw,
    peakMeasuredKw: decision.peakMeasuredKw,
  });
  if (!shouldEmitOnChange({
    state: state.lastEstimateDecisionLogByDevice,
    key: deviceId,
    signature,
    now,
  })) {
    return;
  }
  emitDeviceDebug({
    event: 'power_estimate_source_changed',
    deviceId,
    deviceName: deviceLabel,
    source: decision.source,
    estimatedKw: decision.estimatedKw,
    measuredPowerKw: decision.measuredPowerKw ?? undefined,
    loadKw: decision.loadKw ?? undefined,
    peakMeasuredKw: decision.peakMeasuredKw ?? undefined,
  });
}

// `source: 'default'` is the whole fallback story now, so the separate
// `fallbackReason` field is gone: `default_1kw` restated the source (and would
// have lied about an EV charger's 1.38 kW), and `override_exceeded` described a
// promotion that no longer exists — a measurement above a manual override does
// not supersede it.
function buildEstimateDecisionLogFields(params: {
  result: PowerEstimateResult;
  measuredPowerKw?: number;
  loadKw?: number;
}): {
  source: ExpectedPowerSource;
  estimatedKw: number;
  measuredPowerKw: number | null;
  loadKw: number | null;
  peakMeasuredKw: number | null;
} {
  const { result } = params;
  return {
    source: result.expectedPowerSource,
    estimatedKw: roundLogValue(result.expectedPowerKw, 2),
    measuredPowerKw: roundMaybeKw(params.measuredPowerKw),
    loadKw: roundMaybeKw(params.loadKw),
    peakMeasuredKw: result.expectedPowerSource === 'measured-peak' ? roundMaybeKw(result.expectedPowerKw) : null,
  };
}

function roundMaybeKw(value: number | undefined): number | null {
  return typeof value === 'number' ? roundLogValue(value, 2) : null;
}
