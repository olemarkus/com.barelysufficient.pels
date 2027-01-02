/**
 * Teardown that runs once after every spec file. Spec files of a lane with
 * `isolate: false` share their modules, so a shared test double that a spec
 * changes registers here how it goes back to the state it loaded in, and the
 * next file starts from that state.
 */
const teardowns = new Set<() => void>();

/** The process's own clock functions, read before any spec can fake them. */
const realClock = ([
  ...(['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'setImmediate', 'clearImmediate'] as const)
    .map((name) => [globalThis, name] as const),
  [performance, 'now'] as const,
]).map(([owner, name]) => ({ owner, name, descriptor: Object.getOwnPropertyDescriptor(owner, name) }));

const restoreRealClock = (): void => {
  for (const { owner, name, descriptor } of realClock) {
    if (descriptor) Object.defineProperty(owner, name, descriptor);
    else Reflect.deleteProperty(owner, name);
  }
};

export const afterEachSpecFile = (teardown: () => void): void => {
  teardowns.add(teardown);
};

export const runFileTeardown = (): void => {
  // A spy goes back first, so a teardown sees the double's own members again.
  vi.restoreAllMocks();
  // Vitest restores a spy again even when its spec already did. A spy on a timer
  // of a fake clock would leave that stopped clock's timer behind, which never fires.
  vi.useRealTimers();
  restoreRealClock();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  for (const teardown of teardowns) teardown();
};
