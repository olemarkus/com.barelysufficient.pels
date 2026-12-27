import type { PlanInputDevice } from './planInputDevice.js';
import type { TemperatureHoldsByDevice, TemperatureSetpointsByDevice } from './temperatureSetpoints.js';

/** One accepted hold snapshot surrounds deferred admission in both plan modes. */
export type TemperaturePlanningCycle = {
  holds: TemperatureHoldsByDevice;
  /** Compare a task to the active mode before any booked goal changes the setpoint. */
  taskAddsModeDemand: (device: PlanInputDevice, targetC: number) => boolean;
  resolveSetpoints: (admittedDevices: readonly PlanInputDevice[]) => TemperatureSetpointsByDevice;
};

export type PrepareTemperatureSetpoints = (devices: readonly PlanInputDevice[]) => TemperaturePlanningCycle;
