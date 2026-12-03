import type { StoragePlanInputKind } from '../../packages/planner-types/src/planInputDevice';

/** Narrow the storage cluster carried on a planner input without interpreting its evidence. */
export function hasStorageInput<T extends object>(device: T): device is T & StoragePlanInputKind {
  return 'storage' in device;
}
