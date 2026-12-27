import type { SetupDevice, SetupJob } from './setupJobs.ts';

export type SetupGuidance =
  | { kind: 'unchecked' | 'configured' | 'goals' | 'no-actions' }
  | { kind: 'blocked'; deviceId: string; name: string; action: Extract<SetupJob, { kind: 'blocked' }> };

// One configured device is enough to start. Individual prerequisites on other
// devices stay on their rows. An unread device must not become a claim that
// the home has nothing to control.
export const resolveSetupGuidance = (devices: readonly SetupDevice[], hasGoalActions: boolean): SetupGuidance => {
  if (devices.some(device => device.job.kind === 'configured')) return { kind: 'configured' };
  if (!devices.length || devices.some(device => device.job.kind === 'unchecked')) return { kind: 'unchecked' };
  for (const { id, name, job } of devices) {
    if (job.kind === 'blocked') return { kind: 'blocked', deviceId: id, name, action: job };
  }
  return { kind: hasGoalActions ? 'goals' : 'no-actions' };
};
