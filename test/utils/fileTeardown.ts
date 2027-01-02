/**
 * Teardown that runs once after every spec file. Spec files of a lane with
 * `isolate: false` share their modules, so a shared test double that a spec
 * changes registers here how it goes back to the state it loaded in, and the
 * next file starts from that state.
 */
const teardowns = new Set<() => void>();

export const afterEachSpecFile = (teardown: () => void): void => {
  teardowns.add(teardown);
};

export const runFileTeardown = (): void => {
  // A spy goes back first, so a teardown sees the double's own members again.
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  for (const teardown of teardowns) teardown();
};
