import type { AppContext } from '../../lib/app/appContext';
import { InverterCurtailmentPlanner } from '../../lib/plan/inverterCurtailment';
import { readInverterPlanInputs } from '../../lib/planInput/inverterPlanInput';
import type { InverterControlPolicy, InverterExecutionRead, InverterPlanner } from '../../lib/ports/inverterControl';
import { requireDeviceManager, requireHomeMembership, requirePriceCoordinator } from './contextGuards';

/** Bind owner reads to the integration projection, then to the pure planner. */
export function createInverterPlanner(
  ctx: AppContext, policy: InverterControlPolicy, execution: InverterExecutionRead, simulation: () => boolean,
): InverterPlanner {
  const source = {
    configurations: () => ctx.deviceConfiguration.getAll(),
    observed: (id: string) => ctx.observer.getObservedRecord(id),
    selected: () => policy.read(),
    membership: () => requireHomeMembership(ctx),
    simulation,
    execution,
    zeroExportRunnable: (id: string) => requireDeviceManager(ctx).inverterAppActions.canRun(id, 'zero_export_start'),
  };
  return new InverterCurtailmentPlanner({
    inputs: () => readInverterPlanInputs(source),
    exportCost: (nowMs) => requirePriceCoordinator(ctx).readExportCost(nowMs),
  });
}
