import type { CapacityPeriodMinutes } from '../../packages/contracts/src/capacitySettings';
import type {
  SettingsUiPlanDeviceSnapshot,
  SettingsUiPlanMetaMeasuredFields,
  SettingsUiPlanMetaSnapshot,
  SettingsUiPlanMetaUnmeasuredFields,
  SettingsUiPlanDeviceStarvation,
  SettingsUiPlanSnapshot,
} from '../../packages/contracts/src/settingsUi/plan';
import { normalizePlanMeta } from './planStatusHelpers';
import type { DevicePlan, PlanMeta } from './planTypes';
import type {
  ObservedStateOfCharge,
  EvChargingState,
  SteppedLoadProfile,
} from '../../packages/contracts/src/types';
import { buildOverviewSteppedLoad } from './planOverviewSteppedState';
import { isBinaryPlanDevice } from './planBinaryDevice';
import { isMeteredPlanDevice } from './planMeteredDevice';
import {
  resolveOverviewTemperatureFacet,
} from './planOverviewTemperatureState';
import { formatDeviceStatusReason } from '../../packages/shared-domain/src/deviceStatusText';
import type { DeviceExecutionState } from '../planContract/deviceExecutionState';
import { resolveChargingStartChecks } from './chargingStartChecks';
import { buildDeviceStatus } from './deviceStatusReadModel';
import type { ChargingInstallationCard } from './deviceStatusInput';
import { withChargingInstallation } from './chargingInstallationCardText';
import {
  buildHomeBatteryStatus,
  buildSettingsUiPlanHomeBattery,
  resolveMainExportEvidence,
  type MainExportEvidence,
  readHomeBatteryCardForHome,
  type HomeBatteryCard,
} from './batteryStatusReadModel';
import type { PlanServiceDeps } from './planServiceDeps';

/**
 * The read model's deps: the plan service's own observer-owned reads, each
 * documented on `PlanServiceDeps` and passed through unchanged (the planner
 * carries none of these readings — the observer is their canonical source),
 * with the home whose battery card it may show, plus this publication's
 * execution, posture and clock.
 *
 * `getSteppedLoadProfileById` is the observational ladder map, built once per
 * serialize from the raw, undecorated snapshot so there is no re-decoration
 * side effect. Stepped-ness is NOT resolved from it: it is the plan device's own
 * ladder (`buildOverviewSteppedLoad`).
 */
export type SettingsOverviewReadModelDeps = Pick<PlanServiceDeps,
  | 'homeId' | 'observed' | 'getAssociatedCarChargingState' | 'getCarIdentificationState'
  | 'getCarAssociationCarIds' | 'isCarNotTakingPower' | 'isCarDrawingBelowOffer'
  | 'getHomeBatteryCard' | 'getDeviceControlAdapter' | 'getUnusedBuiltInControl' | 'isTargetPowerControlRefused'
  | 'isLastResortAvailable'
  | 'hasStandingCommandGrant'
  | 'isCapacityControlEnabled'
  | 'getDevicePowerSetupRequirement'
  | 'getSteppedLoadProfileById'
  | 'readStarvationRescuableDeviceIds'> & {
  getDeviceExecutionState: (deviceId: string) => DeviceExecutionState;
  dryRun: boolean;
  priceOnly?: true;
  nowMs: number;
  getOverviewStarvation: (deviceId: string) => SettingsUiPlanDeviceStarvation | null | undefined;
  getIdleClassification: (deviceId: string) => 'near_target_idle' | 'unresponsive' | 'capped_idle' | undefined;
};

/**
 * TOTAL — it always has an answer, so the hero never has to render "no budget".
 *
 * The capacity budget is required on the plan meta (`resolveUsableCapacityKw`
 * of the configured limit, computed every cycle), so the only genuinely
 * optional input is the daily allocation, which is absent when the daily budget
 * is off or the bucket index is out of range. "No daily budget" means the
 * capacity budget binds — not that there is no budget.
 *
 * This used to collect both into an array, filter the numbers out and return
 * `undefined` for an empty list. That empty case was unreachable, and modelling
 * it forced the wire type to declare the field optional, which pushed a
 * `typeof budgetKWh !== 'number'` guard into the hero.
 */
function resolveHourBudgetKWh(
  capacityHourBudgetKWh: number,
  dailyBudgetHourKWh: number | undefined,
  capacityPeriodMinutes: CapacityPeriodMinutes,
): number {
  // Daily-budget allocations remain hourly. Dividing one into four equal
  // quarters would invent a constraint the daily planner never decided.
  if (capacityPeriodMinutes === 15) return capacityHourBudgetKWh;
  return dailyBudgetHourKWh === undefined
    ? capacityHourBudgetKWh
    : Math.min(capacityHourBudgetKWh, dailyBudgetHourKWh);
}

/**
 * The wire's measured figures, or the bare signal: the one branch on
 * `powerIsMeasured` the read model makes. The settings UI narrows on the same
 * discriminant once, at the hero's mount, and renders nothing computed when it
 * is false (owner ruling 2026-09-02).
 */
function resolveWireMeasuredFields(
  meta: Exclude<PlanMeta, { operatingMode: 'price_only' }>,
  plan: DevicePlan,
): SettingsUiPlanMetaMeasuredFields | SettingsUiPlanMetaUnmeasuredFields {
  if (!meta.powerIsMeasured) return { powerIsMeasured: false, silentMeterDirective: meta.silentMeterDirective };
  return {
    powerIsMeasured: true,
    controlledKw: meta.controlledKw,
    uncontrolledKw: meta.uncontrolledKw,
    capacityPeriodProjection: meta.capacityPeriodProjection,
    ...(meta.unrelievedPhase === null ? {} : { unrelievedPhase: meta.unrelievedPhase }),
    ...(meta.exportPhase ? { exportPhase: meta.exportPhase } : {}),
    ...(meta.exportPhase && isEasingExport(plan) ? { easingExport: true as const } : {}),
    ...(meta.reliefExhausted ? { reliefExhausted: true as const } : {}),
  };
}

/** Export is eased by a battery discharging less for the phase, or by an inverter held down. */
const isEasingExport = ({ devices, inverterDecisions }: DevicePlan): boolean => (
  inverterDecisions.some(({ kind }) => kind !== 'release')
  || devices.some(({ storageHold: hold }) => (
    (hold.kind === 'relief' || hold.kind === 'charge_limit') && hold.exportPhase !== undefined
  ))
);

/**
 * Projects the planner's meta onto the settings-UI wire shape.
 *
 * FIELD-BY-FIELD, deliberately — this used to `...spread` the normalized planner
 * meta, which is why half the wire payload was fields no consumer read. A spread
 * bypasses excess-property checking, so every field the planner grew arrived on
 * the wire whether or not anything wanted it, and removing one from the DTO did
 * not stop it being emitted. Listing them makes the wire an actual decision:
 * adding a field here is deliberate, and a planner-side addition stays off the
 * wire until someone puts it here.
 *
 * `capacityHourBudgetKWh` and `dailyBudgetHourKWh` stay local. They are the two
 * inputs to the effective hour budget and nothing renders them; only the
 * resolved `hourBudgetKWh` crosses.
 */
function buildSettingsOverviewMetaReadModel(plan: DevicePlan): SettingsUiPlanMetaSnapshot {
  const normalizedMeta = normalizePlanMeta(plan.meta);
  if (normalizedMeta.operatingMode === 'price_only') return normalizedMeta;
  return {
    ...(normalizedMeta.operatingMode
      ? { operatingMode: normalizedMeta.operatingMode, generation: normalizedMeta.generation } : {}),
    totalKw: normalizedMeta.totalKw,
    softLimitKw: normalizedMeta.softLimitKw,
    capacitySoftLimitKw: normalizedMeta.capacitySoftLimitKw,
    gridImportCeiling: normalizedMeta.gridImportCeiling,
    gridImportTargetKw: normalizedMeta.gridImportTargetKw,
    budgetPaceKw: normalizedMeta.budgetPaceKw,
    projectedExemptKw: normalizedMeta.projectedExemptKw,
    softLimitSource: normalizedMeta.softLimitSource,
    hardCapLimitKw: normalizedMeta.hardCapLimitKw,
    hardCapSource: normalizedMeta.hardCapSource,
    configuredHardCapLimitKw: normalizedMeta.configuredHardCapLimitKw,
    capacityPeriodMinutes: normalizedMeta.capacityPeriodMinutes,
    capacityPeriodCoverageComplete: normalizedMeta.capacityPeriodCoverageComplete,
    usedKWh: normalizedMeta.usedKWh,
    hourBudgetKWh: resolveHourBudgetKWh(
      normalizedMeta.budgetKWh,
      normalizedMeta.dailyBudgetHourKWh,
      normalizedMeta.capacityPeriodMinutes,
    ),
    minutesRemaining: normalizedMeta.minutesRemaining,
    hourControlledKWh: normalizedMeta.hourControlledKWh,
    hourUncontrolledKWh: normalizedMeta.hourUncontrolledKWh,
    lastPowerUpdateMs: normalizedMeta.lastPowerUpdateMs,
    ...(normalizedMeta.withControlOn === undefined ? {} : { withControlOn: normalizedMeta.withControlOn }),
    ...resolveWireMeasuredFields(normalizedMeta, plan),
  };
}

/**
 * The card's battery level. The observer already projected away its own
 * session/invalidation bookkeeping, so this reads the semantic result and
 * re-shapes nothing: `absent` is "this device reports no state of charge",
 * distinct from a present reading whose `level` says there is none
 * (`notes/ev-soc-layering.md`).
 */
function resolveOverviewStateOfCharge(
  deviceId: string,
  deps: SettingsOverviewReadModelDeps,
): ObservedStateOfCharge | undefined {
  const read = deps.observed.getObservedStateOfCharge(deviceId);
  return read.kind === 'observed' ? read.value : undefined;
}

/**
 * The plug-state for the card, or nothing. `absent` is the observer having no
 * reading — not a statement that the device is not a charger, which is what
 * reading presence used to be pressed into meaning.
 */
function resolveOverviewEvChargingState(
  deviceId: string,
  deps: SettingsOverviewReadModelDeps,
): EvChargingState | undefined {
  const read = deps.observed.getObservedEvChargingState(deviceId);
  return read.kind === 'observed' ? read.value : undefined;
}

/** A home battery's card: its own status, never a load's (`batteryStatusReadModel.ts`). */
function buildHomeBatteryOverviewDevice(
  device: DevicePlan['devices'][number],
  battery: HomeBatteryCard,
  mainExport: MainExportEvidence,
  deps: SettingsOverviewReadModelDeps,
): SettingsUiPlanDeviceSnapshot {
  const { available } = deps.getDeviceExecutionState(device.id);
  return {
    id: device.id,
    name: device.name,
    controllable: device.control.commandAuthority,
    available,
    status: buildHomeBatteryStatus(battery, device.storageHold, available, deps.dryRun, mainExport),
    isEvCharger: false,
    budgetExempt: device.budgetExempt,
    boostActive: false,
    homeBattery: buildSettingsUiPlanHomeBattery(battery, device.storageHold, available, mainExport, deps.dryRun),
  };
}

/**
 * What a charger's card says about its charging installation: the main shows
 * the members' total observed draw beside its own, a secondary names the
 * charger its current is set through. Each card keeps its own draw.
 */
function resolveChargingInstallationCard(
  deviceId: string,
  deps: SettingsOverviewReadModelDeps,
  nameById: ReadonlyMap<string, string>,
  observing = false,
): ChargingInstallationCard | undefined {
  if (observing) return undefined;
  const installation = deps.getDeviceControlAdapter(deviceId)?.chargingInstallation;
  if (!installation) return undefined;
  if (installation.role === 'secondary') {
    return { role: 'secondary', mainName: nameById.get(installation.mainId) };
  }
  const draws = installation.memberIds.flatMap((id) => {
    const drawKw = deps.getDeviceExecutionState(id).currentDrawKw;
    return drawKw === undefined ? [] : [drawKw];
  });
  return {
    role: 'main',
    totalKw: draws.length > 0 ? draws.reduce((sum, kw) => sum + kw, 0) : undefined,
  };
}

function overviewTemperature(
  device: DevicePlan['devices'][number], deps: SettingsOverviewReadModelDeps, observing = false,
) {
  const facet = resolveOverviewTemperatureFacet(device, deps.observed.getObservedTemperature(device.id),
    deps.observed.getThermalDirection(device.id));
  if (facet.kind === 'absent') return {};
  return { temperature: observing ? { ...facet.value, plannedTarget: facet.value.currentTarget } : facet.value };
}

function enrolledPriceJob(device: DevicePlan['devices'][number], deps: SettingsOverviewReadModelDeps) {
  const job = device.priceOnlyControl;
  if (deps.priceOnly && (job === 'temperature' || job === 'task' || job === 'solar')) return { priceOnlyJob: job };
  return {};
}

/** Every device's card but a home battery's. */
function buildLoadOverviewDevice(
  device: DevicePlan['devices'][number],
  deps: SettingsOverviewReadModelDeps,
  reasonAnchorMs: number,
  nameById: ReadonlyMap<string, string>,
  confirmedSteppedLoadProfile?: SteppedLoadProfile,
): SettingsUiPlanDeviceSnapshot {
  // The battery level comes from the seam that owns it
  // (`getObservedStateOfCharge`), and the raw `evChargingState` from the
  // observer — its canonical owner. Neither rides the plan device: there is no
  // EV cluster on the plan types (owner ruling 2026-08-15, `lib/plan/AGENTS.md`).
  // The owner's configured boost THRESHOLDS reach the settings UI from the
  // settings store directly and are not on this wire at all.
  const observing = deps.priceOnly && device.priceOnlyControl === undefined;
  // The stepped discriminant, from the device's own ladder. This site used to
  // reconstruct a `controlModel` setting producer-map-first, which made its
  // stepped rung unreachable — the map is built from the RAW snapshot and cannot
  // see a STORED ladder, so a device the owner had configured as a stepped load
  // was demoted to a generic card.
  const execution = deps.getDeviceExecutionState(device.id);
  const steppedLoad = buildOverviewSteppedLoad(device, execution, confirmedSteppedLoadProfile);
  const starvation = deps.getOverviewStarvation(device.id) ?? undefined;
  const idleClassification = deps.getIdleClassification(device.id);
  const stateOfCharge = resolveOverviewStateOfCharge(device.id, deps);
  const overviewShape = {
    ...device,
    adapterUnavailableStatus: deps.getDeviceControlAdapter(device.id)?.unavailableStatus,
    chargingInstallation: resolveChargingInstallationCard(device.id, deps, nameById, observing),
    observing,
    unusedBuiltInControl: deps.getUnusedBuiltInControl(device.id),
    targetPowerControlRefused: deps.isTargetPowerControlRefused(device.id),
    standingCommandGrant: deps.hasStandingCommandGrant(device.id),
    powerLimitControlEnabled: deps.isCapacityControlEnabled(device.id),
    hasPowerReading: isMeteredPlanDevice(device),
    powerSetupRequirement: deps.getDevicePowerSetupRequirement(device.id),
    lastResortAvailable: deps.isLastResortAvailable(device.id),
    controllable: device.control.commandAuthority,
    ...overviewTemperature(device, deps, observing),
    steppedLoad,
    currentState: execution.physicalState,
    available: execution.available,
    currentDrawKw: execution.currentDrawKw,
    powerBeforeSwitchOffKw: deps.observed.getPowerBeforeSwitchOffKw(device.id),
    binaryCommandPending: execution.binaryProgress === 'pending',
    pendingTargetCommand: execution.targetProgress === 'pending' ? true : undefined,
    execution, starvation, idleClassification, stateOfCharge,
    binaryControllable: isBinaryPlanDevice(device),
    evChargingState: resolveOverviewEvChargingState(device.id, deps),
    carChargingState: deps.getAssociatedCarChargingState(device.id),
    carIdentificationState: deps.getCarIdentificationState(device.id, deps.nowMs),
    carNotTakingPower: deps.isCarNotTakingPower(device.id),
    carDrawingBelowOffer: deps.isCarDrawingBelowOffer(device.id),
    hasSelectedCars: device.isEvCharger && deps.getCarAssociationCarIds(device.id).length > 0,
  };
  const presentation = withChargingInstallation(
    overviewShape, buildDeviceStatus(overviewShape, deps.dryRun, reasonAnchorMs),
  );
  const chargingStartChecks = deps.priceOnly || deps.dryRun || overviewShape.chargingInstallation?.role === 'secondary'
    ? undefined : resolveChargingStartChecks(device, presentation, overviewShape.evChargingState);
  const reason = presentation.reason;
  const status = reason !== null && (reason.countdown || chargingStartChecks)
    ? { ...presentation, reason: { ...reason,
      text: formatDeviceStatusReason(presentation, deps.nowMs)!,
      ...(chargingStartChecks && { chargingStartChecks }),
    } } : presentation;
  return {
    id: device.id,
    name: device.name,
    controllable: device.control.commandAuthority,
    available: execution.available,
    status,
    ...enrolledPriceJob(device, deps),
    isEvCharger: device.isEvCharger,
    ...(execution.currentDrawKw !== undefined ? { currentDrawKw: execution.currentDrawKw } : {}),
    budgetExempt: device.budgetExempt,
    boostActive: device.boostActive,
    stateOfCharge,
    starvation,
  };
}

export function buildSettingsOverviewReadModel(
  plan: DevicePlan | null,
  deps: SettingsOverviewReadModelDeps,
): SettingsUiPlanSnapshot | null {
  if (!plan) return null;
  // Built once per serialize (not per device) so the raw-snapshot scan stays O(n).
  const steppedLoadProfileById = deps.getSteppedLoadProfileById();
  const loadDeps = plan.meta.operatingMode === 'price_only'
    ? { ...deps, priceOnly: true as const, isCapacityControlEnabled: () => false,
      getDevicePowerSetupRequirement: () => null, getOverviewStarvation: () => null } : deps;
  const mainExport = resolveMainExportEvidence(plan.meta);
  const nameById = new Map(plan.devices.map((device) => [device.id, device.name]));
  return {
    generatedAtMs: plan.generatedAtMs,
    meta: buildSettingsOverviewMetaReadModel(plan),
    // A managed home battery has its own card. A solar device rides the plan
    // internally but is never shown as a device; the device-list endpoint drops
    // it too (`getSettingsUiDevicesPayload`, `setup/settingsUiApi.ts`). A battery
    // the owner does not manage is not in the plan at all, and one in a meter
    // area reads as no battery card (`readHomeBatteryCardForHome`).
    devices: plan.devices.flatMap((device) => {
      const homeBattery = readHomeBatteryCardForHome(deps.homeId, deps.getHomeBatteryCard, device.id);
      if (homeBattery.kind === 'battery') {
        return [buildHomeBatteryOverviewDevice(device, homeBattery, mainExport, deps)];
      }
      if (device.isBatteryOrSolar) return [];
      return [buildLoadOverviewDevice(
        device,
        loadDeps,
        plan.generatedAtMs ?? deps.nowMs,
        nameById,
        steppedLoadProfileById.get(device.id),
      )];
    }),
    rescuableDeviceIds: plan.meta.operatingMode === 'price_only' ? [] : deps.readStarvationRescuableDeviceIds(),
  };
}
