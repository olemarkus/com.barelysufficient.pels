/* eslint-disable functional/immutable-data -- One bounded per-process list, appended only here. */
import v8 from 'node:v8';

/**
 * One startup step of this process: how long it ran and the V8 heap in use
 * before and after it. The difference is what the step allocated less what
 * collections freed meanwhile, so it shows where startup memory goes, not
 * what each step keeps.
 */
export type StartupHeapStep = {
  step: string;
  /** How many enclosing steps were open when it started. */
  depth: number;
  durationMs: number;
  heapUsedBeforeMb: number;
  heapUsedAfterMb: number;
};

const MAX_STEPS = 64;
const MB = 1024 * 1024;
const roundMb = (bytes: number): number => Math.round(bytes / MB * 10) / 10;

const steps: StartupHeapStep[] = [];
let openSteps = 0;

/**
 * Start measuring a startup step; call the result when it ends. Steps past
 * the first {@link MAX_STEPS} are not kept, so a step that runs again later
 * costs nothing.
 */
export const startStartupHeapStep = (step: string): (() => void) => {
  if (steps.length >= MAX_STEPS) return () => undefined;
  const depth = openSteps;
  openSteps += 1;
  const startedAtMs = Date.now();
  const heapUsedBefore = v8.getHeapStatistics().used_heap_size;
  let done = false;
  return () => {
    if (done) return;
    done = true;
    openSteps = Math.max(0, openSteps - 1);
    if (steps.length >= MAX_STEPS) return;
    steps.push({
      step,
      depth,
      durationMs: Math.max(0, Date.now() - startedAtMs),
      heapUsedBeforeMb: roundMb(heapUsedBefore),
      heapUsedAfterMb: roundMb(v8.getHeapStatistics().used_heap_size),
    });
  };
};

/** This process's measured startup steps, in the order they ended. */
export const readStartupHeapSteps = (): readonly StartupHeapStep[] => steps.slice();
