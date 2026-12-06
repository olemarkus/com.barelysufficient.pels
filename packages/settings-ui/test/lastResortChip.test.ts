import { h, render } from 'preact';
import { act } from 'preact/test-utils';
import { afterEach, describe, expect, it } from 'vitest';
import { PlanGenericCard, PlanTemperatureCard } from '../src/ui/views/PlanDeviceCards.tsx';
import { uiDeviceFixture } from './helpers/deviceStatusFixture.ts';

const mount = document.createElement('div');
afterEach(() => act(() => render(null, mount)));

const relay = (lastResort: boolean) => {
  const dev = uiDeviceFixture({ id: 'relay', name: 'Floor heating', currentState: 'off', plannedState: 'shed' });
  return { ...dev, status: { ...dev.status, ...(lastResort ? { lastResort: true as const } : {}) } };
};

describe('Last resort chip', () => {
  it.each(['generic', 'temperature'])('marks a last-resort %s card and no other', (kind) => {
    for (const lastResort of [true, false]) {
      const props = { dev: relay(lastResort), dryRun: false, nowMs: 1000 };
      act(() => render(kind === 'generic'
        ? h(PlanGenericCard, { ...props, evStateLine: null }) : h(PlanTemperatureCard, props), mount));
      const chip = mount.querySelector('.plan-card__chips [data-last-resort-chip]');
      expect(chip?.textContent ?? null).toBe(lastResort ? 'Last resort' : null);
    }
  });
});
