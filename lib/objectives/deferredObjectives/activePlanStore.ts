/**
 * The smart-task active plans' rows in the userdata database, behind the
 * load/save seam the active-plan recorder persists through.
 *
 * An active plan is re-plannable state, not configuration, so it lives in the
 * userdata store by ruling (`notes/settings-key-ownership.md` § "Which store a
 * key lives in"): in `homey.settings` every save of the plans shipped the whole
 * settings object to Homey core, and every write of any other key paid for the
 * plans. Each device's plan is one row keyed by its device id, diffed against
 * what the store holds, so a revision writes that device's row and nothing
 * else. Every row re-entering from disk passes the recorder's own normaliser
 * (`normalizeDeferredObjectiveActivePlans`); a row it refuses is the store's
 * own damage and is deleted as read (`lib/store/jsonRowTable.ts`).
 */
import type {
  DeferredObjectiveActivePlanV1,
} from '../../../packages/contracts/src/deferredObjectiveActivePlans';
import { isUnknownRecord } from '../../../packages/shared-domain/src/recordGuards';
import { getLogger } from '../../logging/logger';
import { createJsonRowTable } from '../../store/jsonRowTable';
import type { UserdataDatabase } from '../../store/userdataDatabase';
import { normalizeError } from '../../utils/errorUtils';
import { readDeviceAuthority } from './activePlanAuthority';
import { publicDevicePlan, type DevicePlanAuthority, type RecordedDevicePlans,
  type RecordedDevicePlan } from './deviceCommitment';
import type { DeferredObjectivePlanRevisionEvent } from './planRevisionBus';
import {
  DEFERRED_OBJECTIVE_ACTIVE_PLANS_VERSION,
  normalizeDeferredObjectiveActivePlans,
} from './activePlanSettings';

/** The recorder's load/save seam, and where a written revision is announced. */
export type ActivePlanPersistDeps = {
  load: () => RecordedDevicePlans | null;
  save: (plans: RecordedDevicePlans) => void;
  onRevisionWritten?: (event: DeferredObjectivePlanRevisionEvent) => void;
};

const storeLogger = getLogger('deferred-objectives/active-plan-store');

export type ActivePlanStore = {
  /** The stored plans, or `null` when the store holds none. Throws only on I/O. */
  read(): RecordedDevicePlans | null;
  /** Make the store hold exactly `plans`, touching only the devices whose plan differs. */
  write(plans: RecordedDevicePlans): void;
};

type StoredActivePlan = {
  version: typeof DEFERRED_OBJECTIVE_ACTIVE_PLANS_VERSION;
  plan: DeferredObjectiveActivePlanV1;
  authority?: DevicePlanAuthority;
};

const envelopeOf = (
  plansByDeviceId: Record<string, RecordedDevicePlan>,
): RecordedDevicePlans => ({
  version: DEFERRED_OBJECTIVE_ACTIVE_PLANS_VERSION,
  plansByDeviceId,
});

/** One row's plan, through the recorder's normaliser; `undefined` when it holds none for its key. */
const acceptRow = (value: unknown, deviceId: string): StoredActivePlan | undefined => {
  if (!isUnknownRecord(value) || value.version !== DEFERRED_OBJECTIVE_ACTIVE_PLANS_VERSION) return undefined;
  const plan = normalizeDeferredObjectiveActivePlans({
    version: DEFERRED_OBJECTIVE_ACTIVE_PLANS_VERSION,
    plansByDeviceId: { [deviceId]: value.plan },
  }).plansByDeviceId[deviceId];
  if (!plan || plan.deviceId !== deviceId) return undefined;
  const authority = readDeviceAuthority(value.authority, plan);
  return { version: DEFERRED_OBJECTIVE_ACTIVE_PLANS_VERSION, plan, ...(authority ? { authority } : {}) };
};

export const createActivePlanStore = (db: UserdataDatabase): ActivePlanStore => {
  const table = createJsonRowTable(db, 'deferred_objective_active_plans', ['device_id', 'plan_json'], acceptRow);
  const write = (plans: RecordedDevicePlans): void => {
    table.write(new Map(Object.entries(plans.plansByDeviceId).map(([deviceId, plan]): [string, StoredActivePlan] => (
      [deviceId, { version: DEFERRED_OBJECTIVE_ACTIVE_PLANS_VERSION, plan: publicDevicePlan(plan),
        ...(plan.authority ? { authority: plan.authority } : {}) }]
    ))));
  };
  return {
    read: () => db.transaction(() => {
      const rows = table.read();
      return rows.size === 0 ? null : envelopeOf(Object.fromEntries(
        [...rows].map(([deviceId, row]) => [
          deviceId, row.authority ? { ...row.plan, authority: row.authority } : row.plan,
        ]),
      ));
    }),
    write: (plans) => db.transaction(() => write(plans)),
  };
};

/**
 * The recorder's load/save through `store`. A load that cannot read the store
 * seeds zero plans (the next plan cycle re-derives the live ones from
 * diagnostics); a save that cannot write is said and the recorder carries on.
 */
export const createActivePlanPersistence = (
  store: ActivePlanStore,
): Pick<ActivePlanPersistDeps, 'load' | 'save'> => ({
  load: () => {
    try {
      return store.read();
    } catch (error) {
      storeLogger.warn({ event: 'deferred_objective_active_plans_load_unavailable', err: normalizeError(error) });
      return null;
    }
  },
  save: (plans) => {
    try {
      store.write(plans);
    } catch (error) {
      storeLogger.error({ event: 'deferred_objective_active_plans_persist_failed', err: normalizeError(error) });
    }
  },
});
