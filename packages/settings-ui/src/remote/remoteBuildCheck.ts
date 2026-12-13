import type { HomeyVersionRead } from './launchDecision.ts';
import type { RealtimeStatus } from './remoteRealtime.ts';

// A build of the web app is the settings UI of exactly one PELS version, and
// the page checks that version only when it loads. A tab or home-screen app
// left open while PELS updates would keep this build against a newer runtime,
// whose settings contract it may no longer read. So the page asks the Homey
// again whenever it may have missed an update: when it is shown again, when
// Homey's live events come back, and on a slow timer while it is shown.

export type BuildCheckOutcome = 'stay' | 'launcher' | 'reauth';

// While PELS restarts for its update it is briefly not running, and a Homey
// that does not answer says nothing about the version: both stay, and a later
// check decides. Any other answer than this build's version goes back to the
// launcher, as the load check does.
export const decideBuildCheck = (read: HomeyVersionRead, buildVersion: string): BuildCheckOutcome => {
  if (read.state === 'version') return read.version === buildVersion ? 'stay' : 'launcher';
  if (read.state === 'unreachable' || read.state === 'pels-not-running') return 'stay';
  return read.state === 'key-refused' ? 'reauth' : 'launcher';
};

export const createBuildCheck = (
  readVersion: () => Promise<HomeyVersionRead>,
  buildVersion: string,
  leave: (outcome: Exclude<BuildCheckOutcome, 'stay'>) => void,
) => {
  let running: Promise<void> | null = null;
  let left = false;
  // The first live status follows the load check; only later ones are reconnects.
  let wasLive = false;
  let live = false;

  const check = (): void => {
    if (running || left) return;
    running = readVersion()
      .then((read) => {
        const outcome = decideBuildCheck(read, buildVersion);
        if (outcome === 'stay') return;
        left = true;
        leave(outcome);
      })
      .catch(() => undefined)
      .finally(() => { running = null; });
  };

  return {
    onStatus: (status: RealtimeStatus): void => {
      if (status !== 'live') {
        live = false;
        return;
      }
      if (live) return;
      live = true;
      if (wasLive) check();
      wasLive = true;
    },
    // The page is shown again, or the timer fired while it is shown.
    onVisible: check,
  };
};
