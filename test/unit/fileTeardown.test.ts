import { expect, it, vi } from 'vitest';
import { runFileTeardown } from '../utils/fileTeardown';

it('leaves the real timers in place after a spec spied on a timer of a fake clock', () => {
  const realClock = () => [globalThis.setTimeout, performance.now];
  const before = realClock();
  vi.useFakeTimers();
  vi.spyOn(globalThis, 'setTimeout').mockRestore();
  vi.spyOn(performance, 'now').mockRestore();
  vi.useRealTimers();
  expect(realClock()).toEqual(before);

  runFileTeardown();

  expect(realClock()).toEqual(before);
});
