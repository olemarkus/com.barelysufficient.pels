import v8 from 'node:v8';

const MB = 1024 * 1024;

/**
 * Answers PELS's own memory and CPU measurements with fixed values. Every plan
 * build and power sample takes several, and a runtime e2e spec simulates hours
 * of them, so the real reads cost time without bearing on what the spec checks.
 *
 * Plain assignments, not spies: a spy would keep a record of each call. Nothing
 * restores them, because a runtime e2e file has a worker process to itself.
 */
export const fixResourceReadings = (): void => {
  const memory = { rss: 150 * MB, heapTotal: 80 * MB, heapUsed: 60 * MB, external: 5 * MB, arrayBuffers: MB };
  process.memoryUsage = Object.assign(() => memory, { rss: () => memory.rss });
  process.cpuUsage = () => ({ user: 0, system: 0 });
  const code = v8.getHeapCodeStatistics();
  v8.getHeapCodeStatistics = () => code;
};
