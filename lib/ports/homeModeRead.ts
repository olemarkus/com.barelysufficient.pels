import type { ModePriorityOrder } from '../../packages/shared-domain/src/settings/modePriorities';

/**
 * One home's mode read, owned by its mode catalog (`lib/home/homeModeCatalog.ts`):
 * the active operating mode, the mode-to-device target map and the active
 * mode's device order. All three answer the catalog's last good snapshot.
 */
export type HomeModeRead = {
  getOperatingMode(): string;
  getModeDeviceTargets(): Record<string, Record<string, number>>;
  /** The active mode's total order over `deviceIds`, with `isLastResort` marking the last-resort devices. */
  getPrioritiesForDevices(deviceIds: readonly string[], isLastResort?: (id: string) => boolean): ModePriorityOrder;
};
