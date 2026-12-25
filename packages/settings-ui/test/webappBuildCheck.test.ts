import { createBuildCheck, decideBuildCheck } from '../src/remote/remoteBuildCheck.ts';
import type { HomeyVersionRead } from '../src/remote/launchDecision.ts';

// An open web app page outlives PELS updates; it goes back to the launcher
// once the Homey runs another version than this build.

const BUILD = '3.57.8';
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const runs = (version: string): HomeyVersionRead => (
  { state: 'version', version, timeZone: 'Europe/Oslo', localUrl: null, cloudHost: null, webPush: false }
);

const setup = (first: HomeyVersionRead) => {
  let read = first;
  const readVersion = vi.fn(async () => read);
  const leave = vi.fn();
  const check = createBuildCheck(readVersion, BUILD, leave);
  return { check, readVersion, leave, answer: (next: HomeyVersionRead) => { read = next; } };
};

describe('decideBuildCheck', () => {
  it.each<[HomeyVersionRead, string]>([
    [runs(BUILD), 'stay'],
    [runs('3.57.9'), 'launcher'],
    [{ state: 'unreachable', detail: 'offline' }, 'stay'],
    [{ state: 'pels-not-running' }, 'stay'],
    [{ state: 'key-refused' }, 'reauth'],
    [{ state: 'pels-missing' }, 'launcher'],
    [{ state: 'predates-web-app' }, 'launcher'],
  ])('decides %j as %s', (read, expected) => {
    expect(decideBuildCheck(read, BUILD)).toBe(expected);
  });
});

describe('build check on an open page', () => {
  it('goes back to the launcher when the page is shown again after PELS updated', async () => {
    const { check, leave, answer } = setup(runs(BUILD));
    check.onVisible();
    await flush();
    expect(leave).not.toHaveBeenCalled();

    answer(runs('3.57.9'));
    check.onVisible();
    await flush();
    expect(leave).toHaveBeenCalledExactlyOnceWith('launcher');
  });

  it('asks again on a reconnect, but not on the first live status after load', async () => {
    const { check, readVersion, leave, answer } = setup(runs(BUILD));
    check.onStatus('connecting');
    check.onStatus('live');
    await flush();
    expect(readVersion).not.toHaveBeenCalled();

    answer(runs('3.57.9'));
    check.onStatus('offline');
    check.onStatus('connecting');
    check.onStatus('live');
    await flush();
    expect(leave).toHaveBeenCalledExactlyOnceWith('launcher');
  });

  it('stays while PELS restarts for its update and leaves once it runs the new version', async () => {
    const { check, leave, answer } = setup({ state: 'pels-not-running' });
    check.onVisible();
    await flush();
    expect(leave).not.toHaveBeenCalled();

    answer(runs('3.57.9'));
    check.onVisible();
    await flush();
    expect(leave).toHaveBeenCalledExactlyOnceWith('launcher');
  });

  it('asks again for the key when the Homey refuses it', async () => {
    const { check, leave } = setup({ state: 'key-refused' });
    check.onVisible();
    await flush();
    expect(leave).toHaveBeenCalledExactlyOnceWith('reauth');
  });

  it('runs one check at a time and stops once it has left', async () => {
    const { check, readVersion } = setup(runs('3.57.9'));
    check.onVisible();
    check.onVisible();
    await flush();
    check.onVisible();
    await flush();
    expect(readVersion).toHaveBeenCalledTimes(1);
  });
});
