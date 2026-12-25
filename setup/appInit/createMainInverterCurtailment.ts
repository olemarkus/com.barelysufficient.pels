import type { AppContext } from '../../lib/app/appContext';
import type { InverterCurtailmentLane } from '../../lib/ports/inverterControl';
import type { HomeScope } from '../homeRuntime/homeScope';
import { buildDeviceActuator } from './buildDeviceActuator';
import { requireDeviceManager } from './contextGuards';
import { createFencedActuator } from './createPlanEngine';
import { createInverterControlPolicy } from './createInverterControlPolicy';
import { createInverterExecutor } from './createInverterExecutor';
import { createInverterPlanner } from './createInverterPlanner';

/**
 * Main's price-driven inverter lane; meter areas remain capacity-only. It
 * writes through the device actuator behind `isActuationFenced`, Main's write
 * fence, the same one Main's plan actuator reads.
 */
export function createMainInverterCurtailment(
  ctx: AppContext, scope: HomeScope, isActuationFenced: () => boolean,
): InverterCurtailmentLane {
  // The device manager first, so its absence surfaces the canonical error.
  requireDeviceManager(ctx);
  const baseActuator = buildDeviceActuator(ctx);
  if (!baseActuator) throw new Error('Device actuator must be initialized before inverter curtailment setup.');
  const actuator = createFencedActuator(baseActuator, isActuationFenced);
  const policy = createInverterControlPolicy(ctx.homey.settings);
  const executor = createInverterExecutor(ctx, actuator, policy, scope.capacity.isSimulationOn);
  return { executor, planner: createInverterPlanner(ctx, policy, executor, scope.capacity.isSimulationOn) };
}
