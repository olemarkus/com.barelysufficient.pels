import type { AppContext } from '../../lib/app/appContext';
import { CarWakeExecutor } from '../../lib/executor/carWakeExecutor';
import type { CarWakeSource } from '../../lib/ports/carWake';
import { buildDeviceActuator } from './buildDeviceActuator';

/** The app's car waker over the published device transport (`lib/executor/carWakeExecutor.ts`). */
export const createCarWake = (ctx: AppContext, source: CarWakeSource): CarWakeExecutor => {
  const actuator = buildDeviceActuator(ctx);
  if (!actuator) throw new Error('Device actuator must be initialized before car wake setup.');
  return new CarWakeExecutor(source, actuator, ctx.capacity.isSimulationOn);
};
