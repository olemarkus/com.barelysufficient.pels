import { getMainDecisionMode, requireDeviceManager } from './contextGuards';
import type { AppContext } from '../../lib/app/appContext';
import type { PlanInputProjectionSource } from '../../lib/planInput/projectPlanInputDevice';
import { resolveExternalOffHoldActive } from '../../lib/planInput/externalOffHoldProjection';

/**
 * Bind the planner-input producer to its domain reads. This is wiring only:
 * each source remains owned by its domain, and the producer receives this
 * required, named read surface instead of the app-wide context.
 */
export function createPlanInputProjectionSource(ctx: AppContext): PlanInputProjectionSource {
  return {
    getNow: () => ctx.getNow(),
    isWaitingForCarAssociation: (deviceId) => requireDeviceManager(ctx).isWaitingForCarAssociation(deviceId),
    readChargerCurrentHandoff: (deviceId) => requireDeviceManager(ctx).chargerHandoffs.read(deviceId),
    isCarNotTakingPower: (deviceId) => requireDeviceManager(ctx).isCarNotTakingPower(deviceId),
    doesCarFollowOffer: (deviceId) => requireDeviceManager(ctx).evCarOfferLimits.followsOffer(deviceId),
    readCarOfferTrial: (deviceId) => (
      requireDeviceManager(ctx).evCarOfferLimits.readCarOfferTrial(deviceId, ctx.getNow().getTime())
    ),
    readChargerConnectedAtMs: (deviceId) => requireDeviceManager(ctx).readChargerConnection(deviceId)?.atMs,
    readStateOfChargeSessionHigh: (deviceId) => requireDeviceManager(ctx).readStateOfChargeSessionHigh(deviceId),
    getTargetPowerControlClaim: (deviceId) => requireDeviceManager(ctx).getTargetPowerControlClaim(deviceId),
    readChargingInstallationLevelW: (deviceId) => (
      requireDeviceManager(ctx).chargingCurrentControl.installationLevelW(deviceId)
    ),
    getPowerCalibrationSnapshot: () => ctx.getPowerCalibrationSnapshot(),
    deviceControl: ctx.deviceControlSettings,
    getPriceOptimizationSettings: (deviceId) => ctx.priceOptimizationSettings[deviceId],
    isPriceOnly: () => getMainDecisionMode(ctx)?.mode === 'price_only',
    isSurplusPoolReachable: () => ctx.surplusPool.isReachable(),
    havePanelsStopped: () => ctx.surplusPool.havePanelsStopped(),
    getShedBehavior: (deviceId) => ctx.getShedBehavior(deviceId),
    isCapacityControlEnabled: (deviceId) => ctx.isCapacityControlEnabled(deviceId),
    readContinuousBatteryPlan: (deviceId) => ctx.readContinuousBatteryPlan(deviceId),
    resolveManagedState: (deviceId) => ctx.resolveManagedState(deviceId),
    getLearnedPhaseFootprint: (deviceId) => ctx.capacityGuard?.phaseLearner.learnedFootprint(deviceId),
    isExternalOffHoldActive: (deviceId, device) => (
      resolveExternalOffHoldActive(() => ctx.externalOffHold?.isHeld(deviceId) === true, device)
    ),
  };
}
