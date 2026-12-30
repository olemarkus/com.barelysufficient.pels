import type { InitializedAppContext } from '../../lib/app/appContext';
import { ApplianceController } from '../../lib/appliance/applianceController';
import { readApplianceGrid } from '../../lib/plan/applianceGridRead';
import { APPLIANCE_TICK_INTERVAL_MS, type ApplianceAdmission, type AppliancePrograms } from '../../lib/ports/appliance';
import type { TimerRegistry } from '../../lib/utils/timerRegistry';
import { emitSettingsUiDevicesUpdatedForApp } from '../settingsUiAppRuntime';
import { buildApplianceCommandSink } from './buildDeviceActuator';
import { traceRuntimeWork } from '../../lib/utils/runtimeTrace';

/**
 * Construct the appliance owner over the live context and tick it on a clock
 * (`notes/appliance-programs.md`). Post-startup, so the plan, the price
 * horizon and the device transport it reads all exist. It reaches Main's
 * planner for the room verdicts, its start and resume requests and the starts
 * that left PELS. A device observation never ticks it; an
 * `appliance_settings` write does, through the app's runtime handles, which
 * get the owner's settings-UI read and tick. A tick that changes what the
 * settings UI shows sends the existing `devices_updated` push.
 */
export function wireAppliancePrograms(ctx: InitializedAppContext, timers: TimerRegistry): AppliancePrograms {
  const { applianceAppActions } = ctx.deviceManager;
  const admission: ApplianceAdmission = {
    read: (nowMs) => readApplianceGrid(ctx.planService.getLatestPlanSnapshot(), nowMs),
    submit: (requests, nowMs) => ctx.planEngine.submitApplianceRequests(requests, nowMs),
    recordStart: (start) => ctx.planEngine.recordApplianceStart(start),
  };
  const controller = new ApplianceController(
    applianceAppActions,
    ctx.homey.settings,
    admission,
    (startMs, endMs) => ctx.priceCoordinator.buildPriceHorizon(startMs, endMs, 'planning'),
    buildApplianceCommandSink(ctx),
    ctx.capacity.isSimulationOn,
    () => ctx.getTimeZone(),
    () => emitSettingsUiDevicesUpdatedForApp(ctx.homey, ctx.error.bind(ctx)),
  );
  timers.registerInterval('applianceProgramTick', setInterval(() => {
    void traceRuntimeWork('appliance_tick', () => controller.tick(Date.now()));
  }, APPLIANCE_TICK_INTERVAL_MS));
  return controller;
}
