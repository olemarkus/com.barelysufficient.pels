import { buildDeyeDischargeLimitActuator } from './buildDeviceActuator';
import { DeyeDischargeHold } from '../../lib/actuator/deyeDischargeHold';
import type { AppContext } from '../../lib/app/appContext';

export const createDeyeDischargeHold = (settings: AppContext['homey']['settings']): DeyeDischargeHold => (
  new DeyeDischargeHold(settings, buildDeyeDischargeLimitActuator())
);
