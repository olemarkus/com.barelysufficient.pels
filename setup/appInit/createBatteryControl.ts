import { readHomeOperatingMode } from '../../lib/app/mainControlMode';
import { mayControlScheduledBattery } from '../../lib/battery/continuousBatteryPlanSettings';
import type { AppContext } from '../../lib/app/appContext';
import type { ObservedDeviceStateRefreshPayload } from '../../packages/contracts/src/observedDeviceState';
import type { TeardownRegistry } from '../../lib/utils/teardownRegistry';
import { ContinuousBatteryEvHold } from '../../lib/battery/continuousBatteryEvHold';
import { HomeBatteryControlOwner } from '../../lib/battery/batteryControlOwner';
import type { BatteryControlOwner, StorageLaneBinding } from '../../lib/ports/batteryControlOwner';
import { buildDeviceActuator } from './buildDeviceActuator';
import { requireBatteryControl, requireDeviceManager } from './contextGuards';
import { bindMainHomeMembership } from './mainHomeMembership';

/**
 * The Main home's battery control owner, constructed with the reads it owns
 * policy over. Main only in v1: the owner refuses a claim for any battery
 * that is not a Main-home member on settled membership
 * (`readMainHomeMembership`, bound in `mainHomeMembership.ts`). Membership is
 * published by its own startup step and cleared at app stop, so it is read per
 * call, like Main's write fence reads it.
 *
 * Hand-backs go through the device actuator without Main's fence, which the
 * owner applies to claims only (see its header for why hand-back is exempt).
 * `isActuationFenced` is Main's write fence, the same one its plan actuator
 * reads.
 */
export const createMainBatteryControl = (
  ctx: AppContext,
  isActuationFenced: () => boolean,
): BatteryControlOwner => {
  const deviceManager = requireDeviceManager(ctx);
  const actuator = buildDeviceActuator(ctx);
  if (!actuator) throw new Error('Device actuator must be initialized before battery control setup.');
  return new HomeBatteryControlOwner(
    ctx.homey.settings,
    ctx.batteryManaged,
    actuator,
    deviceManager,
    {
      readMembership: bindMainHomeMembership(ctx),
      isPowerLimitEnabled: (id) => mayControlScheduledBattery(
        ctx.homey.settings, readHomeOperatingMode(ctx.homey.settings)?.mode, id,
        deviceId => ctx.deviceControlSettings.isBatteryPowerLimitEnabled(deviceId),
      ),
    },
    isActuationFenced,
    ctx.capacity.isSimulationOn,
  );
};

/** Held in the teardown registry; `runUninit` clears it to detach the snapshot feed. */
export const BATTERY_CONTROL_TEARDOWN_KEY = 'batteryControl';

/** The committed-snapshot feed the battery control step subscribes the owner to. */
type ObservedStateRefreshFeed = {
  onObservedStateRefresh(listener: (refresh: ObservedDeviceStateRefreshPayload) => void): () => void;
};

/**
 * Startup step: build Main's battery control owner, publish it on `ctx`, and
 * feed it every committed device snapshot (its prune and retry pass, boot
 * recovery included). The feed's detach is registered for `runUninit`; there
 * is no hand-back at app stop (the owner's header says why).
 */
export const initMainBatteryControl = (
  ctx: AppContext,
  teardown: TeardownRegistry,
  observedState: ObservedStateRefreshFeed,
  isActuationFenced: () => boolean,
): void => {
  const owner = createMainBatteryControl(ctx, isActuationFenced);
  // eslint-disable-next-line functional/immutable-data, no-param-reassign -- shared AppContext write
  ctx.batteryControl = owner;
  teardown.register(BATTERY_CONTROL_TEARDOWN_KEY, observedState.onObservedStateRefresh(
    (refresh) => owner.onSnapshotCommitted(refresh),
  ));
};

/**
 * Main's storage lane over its battery control owner. `initMainBatteryControl`
 * runs before the plan stack, so the owner is a required dependency here.
 */
export const mainStorageLane = (ctx: AppContext): StorageLaneBinding => (
  { kind: 'battery_control', owner: requireBatteryControl(ctx) }
);

/** The Main battery strategy is fed by the same owner read as its economic schedule. */
export const createMainBatteryEvHold = (ctx: AppContext): ContinuousBatteryEvHold => (
  new ContinuousBatteryEvHold((deviceId) => ctx.readContinuousBatteryPlan(deviceId))
);
