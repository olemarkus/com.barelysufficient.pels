import type { PhaseReading } from '../power/phaseReading';
import type { CapacityScalarSettings } from '../../packages/contracts/src/capacitySettings';
import type { DailyBudgetDayPayload } from '../../packages/contracts/src/dailyBudgetTypes';
import type {
  SettingsUiPlanSnapshot,
  SettingsUiPlanDeviceSnapshot,
} from '../../packages/contracts/src/settingsUi/plan';
import type { SupportReportSection, SupportReportValue } from '../../packages/contracts/src/supportReport';
import type {
  ChargerPhaseCurrentsObservedProbe, DeviceDescriptor, EvObservedProbe, MeasuredPowerObservedProbe,
  ObservedDeviceState, StateOfChargeObservedProbe, SteppedLoadDescriptorProbe, TemperatureObservedProbe,
} from '../../packages/contracts/src/types';
import type { EvChargingSessionSmoothingPreference }
  from '../../packages/shared-domain/src/settings/evChargingSessionSmoothing';
import { currentLadderSteps } from '../../packages/shared-domain/src/deviceControlProfiles';
import { hasObservedMeasuredPower } from '../../packages/shared-domain/src/measuredPowerObservedState';
import { hasObservedTemperature } from '../../packages/shared-domain/src/temperatureObservedState';
import { hasObservedStateOfCharge } from '../../packages/shared-domain/src/stateOfChargeObservedState';
import { isSteppedLoadSnapshot } from '../../packages/shared-domain/src/steppedLoadObservedState';
import { isEvObserved } from '../../packages/shared-domain/src/evObservedState';
import { isTemperaturePlanDevice } from '../plan/planTemperatureDevice';
import type { DevicePlan, DevicePlanDevice } from '../plan/planTypes';
import type { CarLinkCarStatus, CarLinkDiagnostics } from '../ports/carLinkDiagnostics';
import type { EvChargingCurrentDiagnostics } from '../ports/evChargingCurrentDiagnostics';
import type { TargetPowerReachabilityState } from '../../packages/contracts/src/types';
import type { TargetPowerReachabilityDescription } from '../ports/targetPowerReachabilityOwner';

export const present = (key: string, value: SupportReportValue | undefined): Record<string, SupportReportValue> => (
  value === undefined ? {} : { [key]: value }
);

export const reportEvChargingCurrent = (current: EvChargingCurrentDiagnostics): SupportReportSection => ({
  title: 'Current EV charging range',
  values: {
    policy: current.kind,
    source: current.source,
    ...('cause' in current ? { holdCause: current.cause } : {}),
    ...('selectedLimits' in current ? {
      selectedLimits: { ...current.selectedLimits }, effectiveLimits: { ...current.effectiveLimits },
    } : {}),
    ...('plannerSteps' in current ? {
      plannerSteps: current.plannerSteps.map((step) => ({
        id: step.id, planningPowerW: step.planningPowerW, ...present('planningCurrentA', step.planningCurrentA),
      })),
    } : {}),
  },
});

/** Semantic snapshot facets read by the report, without transport routing or write metadata. */
export type SupportReportDeviceSnapshot = Pick<DeviceDescriptor,
  'id' | 'name' | 'deviceClass' | 'deviceType' | 'managed' | 'binaryControllable' | 'isEvCharger'
  | 'expectedPowerKw' | 'expectedPowerSource' | 'controlModel' | 'flowBacked' | 'budgetExempt'
  | 'controlAdapter'>
  & Pick<ObservedDeviceState, 'available' | 'lastUpdated' | 'binaryControl' | 'targets'>
  & EvObservedProbe & ChargerPhaseCurrentsObservedProbe
  & MeasuredPowerObservedProbe & StateOfChargeObservedProbe & SteppedLoadDescriptorProbe & TemperatureObservedProbe;

const reportDeviceMeasurements = (device: SupportReportDeviceSnapshot): Record<string, SupportReportValue> => ({
  ...(hasObservedMeasuredPower(device) ? {
    measuredPowerKw: device.measuredPowerKw,
    ...present('measuredPowerObservedAtMs', device.measuredPowerObservedAtMs),
  } : {}),
  ...(hasObservedTemperature(device) ? {
    temperatureC: device.temperature.currentTemperature,
    targetTemperatureC: device.temperature.target.value,
  } : {}),
  ...(isEvObserved(device) ? { evChargingState: device.evChargingState } : {}),
  ...(hasObservedStateOfCharge(device) && device.stateOfCharge.level.kind === 'known' ? {
    stateOfChargePercent: device.stateOfCharge.level.percent,
    stateOfChargeObservedAtMs: device.stateOfCharge.level.observedAtMs,
  } : {}),
});

export const reportDeviceSnapshot = (device: SupportReportDeviceSnapshot): SupportReportSection => ({
  title: 'Current device observation and configuration',
  values: {
    id: device.id, name: device.name, deviceClass: device.deviceClass, deviceType: device.deviceType,
    managed: device.managed, available: device.available, binaryControllable: device.binaryControllable,
    expectedPowerKw: device.expectedPowerKw, expectedPowerSource: device.expectedPowerSource,
    ...present('controlModel', device.controlModel),
    ...present('flowBacked', device.flowBacked),
    ...present('budgetExempt', device.budgetExempt),
    ...present('lastUpdatedMs', device.lastUpdated),
    ...(device.binaryControl ? { binaryOn: device.binaryControl.on } : {}),
    targets: device.targets.map((target) => ({ id: target.id, unit: target.unit, ...present('value', target.value) })),
    ...(device.controlAdapter ? {
      controlAdapter: {
        activationEnabled: device.controlAdapter.activationEnabled,
        ...present('currentControl', device.controlAdapter.currentControl),
        ...present('activationAvailable', device.controlAdapter.activationAvailable),
      },
    } : {}),
    ...reportDeviceMeasurements(device),
    ...(isSteppedLoadSnapshot(device) ? {
      steps: device.steppedLoadProfile.steps.map((step) => ({
        id: step.id, planningPowerW: step.planningPowerW, ...present('planningCurrentA', step.planningCurrentA),
      })),
    } : {}),
  },
});

const reportReachabilityState = (state: TargetPowerReachabilityState): SupportReportValue => ({
  profileFingerprint: state.profileFingerprint,
  maxReachedPowerW: state.maxReachedPowerW,
  probeFailureCount: state.probeFailureCount,
  ...present('nextProbeAtMs', state.nextProbeAtMs),
});

/**
 * The highest charging power PELS has seen the charger reach, which caps the
 * steps it plans with. `saved` is the evidence kept for the saved
 * configuration and `proven` what the active profile accepts of it, so a
 * maximum the active profile rejects shows as `saved` without `proven`.
 */
const reportLearnedPower = (description: TargetPowerReachabilityDescription): SupportReportValue => ({
  state: description.kind,
  savedConfig: description.savedConfig,
  ...(description.kind === 'configured' ? {
    profileFingerprint: description.profileFingerprint,
    ...(description.saved ? { saved: reportReachabilityState(description.saved) } : {}),
    ...(description.proven ? { proven: reportReachabilityState(description.proven) } : {}),
  } : {}),
});

/** Watts PELS plans per amp, from the lowest charging step of the profile it plans with. */
const plannedWattsPerAmp = (device: SupportReportDeviceSnapshot): number | undefined => {
  if (!isSteppedLoadSnapshot(device)) return undefined;
  const [step] = currentLadderSteps(device.steppedLoadProfile);
  return step ? Math.round(step.planningPowerW / step.planningCurrentA) : undefined;
};

const reportChargingBreaks = (preference: EvChargingSessionSmoothingPreference | false): SupportReportValue => {
  if (preference === false) return 'off';
  if (preference === true) return 'automatic';
  return {
    maxExtraCostPerBreak: preference.maxExtraCostPerBreak, ...present('priceUnit', preference.priceUnit),
  };
};

/**
 * Main's chargers as solar charging sees them: whether "Charge on solar
 * surplus" is on, the watts PELS plans per amp and its current step, beside
 * the draw and per-phase currents the charger reports. A charger that draws on
 * fewer phases than PELS plans for shows here as planned watts well above the
 * draw. The activity rows hold the same draw at each change in the day.
 *
 * Each charger also states its control facts as the adapter holds them and the
 * switch and plug state PELS reads. No single flag says who owns the switch or
 * the current across integrations, so the report gives the facts the gates
 * read: whether activation is offered and on, and whether the charging current
 * goes through the built-in route. Its learned power says how high PELS will
 * plan it. Its "Avoid charging breaks" choice says whether a new task plan joins its
 * charging runs, and at what extra cost. A plan without chargers lists none: a
 * home without one is not a failed read.
 */
export const reportEvChargers = (
  plan: DevicePlan,
  snapshotOf: (deviceId: string) => SupportReportDeviceSnapshot | undefined,
  learnedPowerOf: (deviceId: string) => TargetPowerReachabilityDescription,
  chargingBreaksOf: (deviceId: string) => EvChargingSessionSmoothingPreference | false,
): SupportReportSection => {
  const chargers = plan.devices.filter((device) => device.isEvCharger);
  return {
    title: 'Current EV chargers',
    values: {
      chargers: chargers.map((device) => {
        const snapshot = snapshotOf(device.id);
        return {
          id: device.id,
          name: device.name,
          chargeOnSolarSurplus: device.surplusTracking,
          avoidChargingBreaks: reportChargingBreaks(chargingBreaksOf(device.id)),
          ...present('reportedStepId', device.reportedStepId),
          learnedPower: reportLearnedPower(learnedPowerOf(device.id)),
          ...(snapshot ? {
            ...present('plannedWattsPerAmp', plannedWattsPerAmp(snapshot)),
            ...(snapshot.controlAdapter ? { control: {
              activationEnabled: snapshot.controlAdapter.activationEnabled,
              ...present('activationAvailable', snapshot.controlAdapter.activationAvailable),
              ...present('currentControl', snapshot.controlAdapter.currentControl),
            } } : {}),
            ...(snapshot.binaryControl ? { switchOn: snapshot.binaryControl.on } : {}),
            ...(isEvObserved(snapshot) ? { evChargingState: snapshot.evChargingState } : {}),
            ...(hasObservedMeasuredPower(snapshot) ? { measuredPowerKw: snapshot.measuredPowerKw } : {}),
            ...(snapshot.chargerPhaseCurrentsA ? { phaseCurrentsA: [...snapshot.chargerPhaseCurrentsA] } : {}),
          } : {}),
        };
      }),
    },
  };
};

export const reportDeviceDecision = (device: DevicePlanDevice): SupportReportSection => ({
  title: 'Current device plan',
  values: {
    plannedState: device.plannedState,
    currentState: device.currentState,
    reasonCode: device.reason.code,
    reasonDetails: { ...device.reason },
    // A plan rank is over its active roster; configured ranks are captured separately.
    priority: device.priority,
    // Whether PELS may command it this cycle, and which standing hold keeps it
    // off: without these a held charger reads the same as a broken one.
    commandAuthority: device.control.commandAuthority,
    ...present('startPolicyHoldActive', device.startPolicyHoldActive),
    ...present('externalOffHoldActive', device.externalOffHoldActive),
    ...present('plannedShedTargetKind', device.plannedShedTargetKind),
    ...present('chargeTargetHeld', device.chargeTargetHeld?.kind),
    ...present('desiredStepId', device.desiredStepId),
    ...present('lastDesiredStepId', device.lastDesiredStepId),
    ...present('reportedStepId', device.reportedStepId),
    ...present('lastStepCommandIssuedAtMs', device.lastStepCommandIssuedAt),
    ...present('stepCommandStatus', device.stepCommandStatus),
    ...(isTemperaturePlanDevice(device) ? {
      currentTemperatureC: device.currentTemperature,
      currentTargetC: device.currentTarget,
      plannedTargetC: device.plannedTarget,
    } : {}),
  },
});

export const reportDevicePresentation = (device: SettingsUiPlanDeviceSnapshot): SupportReportSection => ({
  title: 'Current device status',
  values: {
    state: device.status.kind, label: device.status.label, power: device.status.powerText,
    fact: device.status.factText, reason: device.status.reason?.text ?? null,
    limited: device.status.limited, wouldLimit: device.status.wouldLimit,
  },
});

const homePlanEvidence = (meta: SettingsUiPlanSnapshot['meta']): SupportReportSection['values'] => {
  if (!meta) return {};
  if (meta.operatingMode === 'price_only') {
    return { operatingMode: meta.operatingMode, generation: meta.generation, powerIsMeasured: false };
  }
  return {
    powerKw: meta.totalKw,
    powerIsMeasured: meta.powerIsMeasured,
    ...(!meta.powerIsMeasured ? { silentMeterDirective: meta.silentMeterDirective } : {}),
    powerObservedAtMs: meta.lastPowerUpdateMs,
    capacityPaceKw: meta.capacitySoftLimitKw,
    budgetPaceKw: meta.budgetPaceKw,
    gridImportCeiling: meta.gridImportCeiling,
    gridImportTargetKw: meta.gridImportTargetKw,
    limitingConstraint: meta.softLimitSource,
    usedKWh: meta.usedKWh,
    hourBudgetKWh: meta.hourBudgetKWh,
    capacityPeriodMinutes: meta.capacityPeriodMinutes,
  };
};

export const reportHomePlan = (plan: SettingsUiPlanSnapshot): SupportReportSection => ({
  title: 'Current home plan',
  values: { ...present('planGeneratedAtMs', plan.generatedAtMs), ...homePlanEvidence(plan.meta) },
});

export const reportCapacitySettings = (settings: CapacityScalarSettings): SupportReportSection => ({
  title: 'Current limits settings',
  values: {
    capacityEnabled: settings.capacityEnabled, hardCapKw: settings.limitKw,
    safetyMarginKw: settings.marginKw, capacityPeriodMinutes: settings.periodMinutes,
    gridImportLimitKw: settings.gridImportLimitKw, gridImportCeiling: settings.gridImportCeiling,
    simulation: settings.dryRun,
  },
});

export type PhaseReadingEvidence = {
  reading: PhaseReading;
  meterCapabilityIds: readonly string[];
};

export const reportPhaseReading = (evidence: PhaseReadingEvidence): SupportReportSection => ({
  title: 'Current meter phases',
  values: {
    state: evidence.reading.kind,
    meterCapabilities: evidence.meterCapabilityIds.join(', '),
    ...(evidence.reading.kind === 'healthy' ? {
      signed: evidence.reading.signed,
      phases: evidence.reading.phases.map((phase) => `${phase.phase} ${phase.kw.toFixed(2)} kW`).join(', '),
    } : {}),
  },
});

export const reportDailyBudget = (day: DailyBudgetDayPayload): SupportReportSection => ({
  title: 'Current daily budget',
  values: {
    date: day.dateKey, timeZone: day.timeZone, updatedAt: day.nowUtc,
    enabled: day.budget.enabled, dailyBudgetKWh: day.budget.dailyBudgetKWh,
    priceShapingEnabled: day.budget.priceShapingEnabled,
    usedKWh: day.state.usedNowKWh, allowedKWh: day.state.allowedNowKWh,
    remainingKWh: day.state.remainingKWh, exceeded: day.state.exceeded,
  },
});

const reportCarStatus = (car: CarLinkCarStatus): Record<string, SupportReportValue> => {
  switch (car.availability) {
    case 'observed': return {
      availability: car.availability, carId: car.carId, carName: car.carName, state: car.state,
      stateReportedAtMs: car.stateReportedAtMs, pastMatches: car.pastMatches,
    };
    case 'outage':
    case 'unread': return {
      availability: car.availability, carId: car.carId, carName: car.carName, pastMatches: car.pastMatches,
    };
    case 'unknown': return { availability: car.availability, carId: car.carId, pastMatches: car.pastMatches };
    default: return car satisfies never;
  }
};

export const reportCarLink = (link: CarLinkDiagnostics): SupportReportSection => ({
  title: 'Current car link',
  values: link.role === 'charger' ? {
    role: 'charger',
    selection: link.selection,
    cars: link.cars.map(reportCarStatus),
    ...present('connection', link.connection && { atMs: link.connection.atMs, seen: link.connection.seen }),
    ...present('associatedCar', link.associatedCar
      && { carId: link.associatedCar.carId, carName: link.associatedCar.carName }),
    ...present('confirmedCar', link.confirmedCar
      && { carId: link.confirmedCar.carId, carName: link.confirmedCar.carName }),
    ...present('waitingSinceMs', link.waitingSinceMs),
  } : {
    role: 'car',
    chargerIds: [...link.chargerIds],
    ...present('associatedChargerId', link.associatedChargerId),
  },
});
