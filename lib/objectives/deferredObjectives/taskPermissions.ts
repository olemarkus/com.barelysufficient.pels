import type {
  DeferredObjectiveRescueMode,
  DeferredObjectiveRescuePermissions,
} from '../../../packages/contracts/src/deferredObjectiveSettings';

type Permission = keyof DeferredObjectiveRescuePermissions;
type PermissionChange = DeferredObjectiveRescueMode | 'revoke' | 'keep_or_grant';
type PermissionChanges = Readonly<Partial<Record<Permission, PermissionChange>>>;

export const TASK_PERMISSIONS = [
  'exemptFromBudget', 'limitLowerPriorityDevices', 'pauseLowerPriorityDevices',
] as const satisfies readonly Permission[];

const nextMode = (
  standing: DeferredObjectiveRescueMode | undefined,
  change: PermissionChange | undefined,
): DeferredObjectiveRescueMode | undefined => {
  if (change === undefined) return standing;
  if (change === 'revoke') return undefined;
  return change === 'keep_or_grant' ? standing ?? 'always' : change;
};

export const applyTaskPermissionChanges = (
  standing: DeferredObjectiveRescuePermissions | undefined,
  changes: PermissionChanges,
): DeferredObjectiveRescuePermissions | undefined => {
  const resolved = TASK_PERMISSIONS.flatMap((permission) => {
    const mode = nextMode(standing?.[permission], changes[permission]);
    return mode === undefined ? [] : [[permission, mode] as const];
  });
  return resolved.length === 0 ? undefined : Object.fromEntries(resolved);
};
