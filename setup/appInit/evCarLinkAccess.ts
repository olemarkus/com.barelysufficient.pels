import type { AppContext } from '../../lib/app/appContext';
import type { EvCarLinkSnapshotAccess } from '../../lib/device/evCarLinkWiring';
import { createEvCarLinkRepository, createPersistedEvCarLinkAccess } from '../../lib/device/evCarLinkStore';

/**
 * The EV car-link probe's repository on the app's userdata database, handed
 * to the device layer as the port it declares ({@link EvCarLinkSnapshotAccess}).
 * Built where the transport is wired: a domain's wiring owns its repository
 * (`setup/appInit/planHistoryStore.ts` is the pattern).
 */
export const createEvCarLinkAccessForApp = (
  ctx: Pick<AppContext, 'getUserdataDatabase'>,
): EvCarLinkSnapshotAccess => (
  createPersistedEvCarLinkAccess(createEvCarLinkRepository(ctx.getUserdataDatabase()), Date.now)
);
