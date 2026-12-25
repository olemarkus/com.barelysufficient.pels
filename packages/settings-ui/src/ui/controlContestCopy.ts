import type { ContestedControl } from '../../../contracts/src/controlContest.ts';
import { formatContestedValue } from '../../../shared-domain/src/contestedSetting.ts';
import { getHomeyTimezone } from './homey.ts';

const DAY_MS = 24 * 60 * 60 * 1000;

/** A clock time in the Homey's time zone: `18:42`. */
export const formatClock = (ms: number, timeZone: string): string => (
  new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(ms)
);

/** A day and clock time in the Homey's time zone: `24 Dec, 18:42`. */
export const formatDayAndClock = (ms: number, timeZone: string): string => (
  new Intl.DateTimeFormat('en-GB', {
    timeZone, day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).format(ms)
);

/**
 * When the contest ran, in the Homey's time zone. The runtime shows a contest
 * for a day after its last round, so two clock times read plainly; a contest
 * that ran a day or longer also dates its start.
 */
const contestSpan = ({ sinceMs, lastAtMs }: ContestedControl, timeZone: string): string => {
  const since = lastAtMs - sinceMs >= DAY_MS ? formatDayAndClock(sinceMs, timeZone) : formatClock(sinceMs, timeZone);
  return `Between ${since} and ${formatClock(lastAtMs, timeZone)}`;
};

/**
 * The warning for a device that keeps reporting another value after PELS sets
 * it. It says what PELS measured; Homey does not say who changed the value, so
 * the body names what can, starting with the device itself.
 */
export const controlContestNotice = (
  name: string,
  contest: ContestedControl,
): { title: string; body: string } => {
  const { setting, count } = contest;
  const span = contestSpan(contest, getHomeyTimezone());
  const commanded = formatContestedValue(setting, contest.commanded);
  const observed = formatContestedValue(setting, contest.observed);
  const title = `${name} doesn't keep PELS's changes`;
  if (setting === 'charging_phases') {
    return {
      title,
      body: `${span}, the charger reported another phase setting ${count} times after PELS changed `
        + `the charging phases of ${name}. `
        + 'Check the charger’s own phase control and any Flows that set it, '
        + 'or choose Leave to charger under Charging phases.',
    };
  }
  if (setting === 'charging_current') {
    return {
      title,
      body: `${span}, ${name} reported another charging current ${count} times after PELS set it to ${commanded}, `
        + `most recently ${observed}. Check for a Flow or another app that changes the car’s charging current.`,
    };
  }
  if (setting === 'temperature') {
    return {
      title,
      body: `${span}, ${name} reported another temperature ${count} times after PELS set it to ${commanded}, `
        + `most recently ${observed}. `
        + `The device may not accept ${commanded}, or a schedule, a Flow or another app may set it. `
        + 'If a schedule sets it, choose Keep until the next change under '
        + 'When the temperature changes outside PELS. '
        + `Otherwise change the temperature PELS uses for ${name}, turn off what sets it, `
        + 'or turn off Managed by PELS for it.',
    };
  }
  if (setting === 'on_off') {
    return {
      title,
      body: `${span}, ${name} turned ${observed} ${count} times after PELS turned it ${commanded}. `
        + `Check for a Flow, another app, a schedule or the device's own app that turns it ${observed}, `
        + 'or turn off Managed by PELS for it.',
    };
  }
  return {
    title,
    body: `${span}, ${name} reported another level ${count} times after PELS set its level. `
      + 'Check for a Flow, another app or the device\'s own app that sets it, or turn off Managed by PELS for it.',
  };
};
