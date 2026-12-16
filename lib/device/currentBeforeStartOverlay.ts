import type { DeviceEvOverlay } from './deviceAdapter';
import type { DeviceCapabilityMap } from './managerControl';

/** These chargers retain their limit across a stop. Set the planned current before enabling the switch. */
export function currentBeforeStartOverlay(
  capabilities: readonly string[], capabilityObj: DeviceCapabilityMap, writeCapabilityId: string,
): DeviceEvOverlay {
  const derived = ['evcharger_charging', 'evcharger_charging_state'].filter((id) => capabilityObj[id] !== undefined);
  return {
    kind: 'adapted',
    capabilities: [...new Set([...capabilities, ...derived])],
    capabilityObj,
    controlAdapter: {
      kind: 'capability_adapter', activationRequired: false, activationEnabled: true,
      activationOrder: 'current_before_start',
    },
    binaryTarget: { kind: 'capability', writeCapabilityId, observationCapabilityId: 'evcharger_charging' },
  };
}
