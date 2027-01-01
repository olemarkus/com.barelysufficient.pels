import type { SettingsUiPhaseLoad, SettingsUiPowerStatusRead } from '../../packages/contracts/src/settingsUi/power';
import { projectPhaseLoadForUi } from '../power/phaseReading';
import { classifyLatchedPowerStatusRead, type PowerStatusBlobRead } from '../power/powerStatusRead';
import { MAIN_HOME_ID, type HomeId } from '../utils/settingsKeys';
import type { PelsHost } from './pelsHost';

// What the running app says about power, for the surfaces that show it: the
// settings UI's API and the Available power widget.

/**
 * One home's status out of the running app's registry. `absent` before the
 * home's first plan of this run and after its teardown — never a previous
 * run's blob.
 */
export const readPlanStatusForUi = (host: PelsHost, homeId: HomeId): PowerStatusBlobRead => {
  const read = host.planStatuses.read(homeId);
  return read.state === 'resolved' ? { state: 'resolved', status: read.status } : { state: 'absent' };
};

/**
 * The whole-home classification asks the LIVE tracker, never the persisted
 * rows. The live latch is itself restored across an ordinary restart
 * (`hydratePowerTracker`). The tracker may have a reading before this run has
 * published a plan. The status read still needs a status from this run.
 */
export const classifyMainPowerStatus = (host: PelsHost): SettingsUiPowerStatusRead => classifyLatchedPowerStatusRead(
  host.mainTracker.getState(),
  readPlanStatusForUi(host, MAIN_HOME_ID),
);

/** The Main home's phases against its main fuse. */
export const readMainPhaseLoad = ({ capacityGuard, capacitySettingsStore }: PelsHost): SettingsUiPhaseLoad => (
  projectPhaseLoadForUi(
    capacityGuard.phaseReadings.current(),
    capacitySettingsStore.mainFuse(),
    capacityGuard.phaseReadings.meterCapabilityIds(),
  )
);
