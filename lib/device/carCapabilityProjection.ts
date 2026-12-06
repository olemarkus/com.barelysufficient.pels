import type { HomeyDeviceLike } from '../utils/types';
import type { CapabilityRoute } from './deviceAdapter';

/**
 * One car fact an app keeps under its own capability, read under a PELS-owned
 * one. `toValue` is the value PELS reads, or `undefined` for one it cannot read,
 * which the read contract then rejects for that field alone.
 */
export type CarCapabilityBinding = {
  sourceId: string;
  targetId: string;
  toValue: (value: unknown) => unknown;
};

/** A car integration's projection of its app's capabilities onto PELS's (`DeviceAdapter.projectRead`). */
export type CarCapabilityProjection = {
  project(device: HomeyDeviceLike): HomeyDeviceLike;
  route(device: HomeyDeviceLike, capabilityId: string, value: unknown): CapabilityRoute;
};

export function bindCarCapabilities(bindings: readonly CarCapabilityBinding[]): CarCapabilityProjection {
  return {
    project(device) {
      const declared = bindings.filter((binding) => device.capabilities.includes(binding.sourceId));
      if (declared.length === 0) return device;
      return {
        ...device,
        capabilities: [...device.capabilities, ...declared.map((binding) => binding.targetId)],
        capabilitiesObj: {
          ...device.capabilitiesObj,
          ...Object.fromEntries(declared.map((binding) => {
            const entry = device.capabilitiesObj[binding.sourceId];
            return [binding.targetId, entry && { ...entry, setable: false, value: binding.toValue(entry.value) }];
          })),
        },
      };
    },
    route(device, capabilityId, value) {
      const binding = bindings.find((candidate) => candidate.sourceId === capabilityId);
      return binding
        ? { deviceId: device.id, capabilityId: binding.targetId, value: binding.toValue(value) }
        : { deviceId: device.id, capabilityId, value };
    },
  };
}
