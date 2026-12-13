import { describe, expect, it } from 'vitest';
import { readStartupHeapSteps, startStartupHeapStep } from '../../lib/diagnostics/startupHeapSteps';

describe('startup heap steps', () => {
  it('records each step once, with its nesting, in the order steps end', () => {
    const stopOuter = startStartupHeapStep('outer');
    const stopInner = startStartupHeapStep('inner');
    stopInner();
    stopInner();
    stopOuter();

    expect(readStartupHeapSteps()).toEqual([
      expect.objectContaining({ step: 'inner', depth: 1 }),
      expect.objectContaining({ step: 'outer', depth: 0 }),
    ]);
    const [inner] = readStartupHeapSteps();
    expect(inner.durationMs).toBeGreaterThanOrEqual(0);
    expect(inner.heapUsedBeforeMb).toBeGreaterThan(0);
    expect(inner.heapUsedAfterMb).toBeGreaterThan(0);
  });

  it('stops keeping steps past its bound', () => {
    for (let index = 0; index < 100; index += 1) startStartupHeapStep(`step ${index}`)();

    expect(readStartupHeapSteps()).toHaveLength(64);
  });
});
