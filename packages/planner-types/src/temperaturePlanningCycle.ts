import type { PlanInputDevice } from './planInputDevice.js';
import type { TemperatureHoldsByDevice, TemperatureSetpointsByDevice } from './temperatureSetpoints.js';

/** One accepted hold snapshot surrounds deferred admission in both plan modes. */
export type TemperaturePlanningCycle = {
  holds: TemperatureHoldsByDevice;
  resolveSetpoints: (admittedDevices: readonly PlanInputDevice[]) => TemperatureSetpointsByDevice;
};

export type PrepareTemperatureSetpoints = (devices: readonly PlanInputDevice[]) => TemperaturePlanningCycle;
