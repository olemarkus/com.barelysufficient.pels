import { render } from 'preact';
import { act } from 'preact/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SmartTaskCandidateDevice } from '../../contracts/src/smartTaskEdit.ts';
import type { SmartTaskCreateSnapshot } from '../src/ui/smartTaskCreate.ts';
import { renderSmartTaskCreate, type SmartTaskCreateActions } from '../src/ui/views/SmartTaskCreate.tsx';

const CHARGER: SmartTaskCandidateDevice = {
  deviceId: 'ev', deviceName: 'Garage charger', kind: 'ev_soc', group: 'ev_charger',
  unitSymbol: '%', goalMin: 1, goalMax: 100, goalStep: 1, defaultGoal: 80, currentValue: 40,
  carChargeLimitPercent: 70, supportsLimitLowerPriority: false, offersQuickTargets: false, otherGoals: [],
};
const actions: SmartTaskCreateActions = {
  onBack: vi.fn(), onRetry: vi.fn(), onSelectDevice: vi.fn(), onGoalInput: vi.fn(), onReadyByInput: vi.fn(),
  onPermissionToggle: vi.fn(), onPreview: vi.fn(), onCreate: vi.fn(), onChangeDeviceSettings: vi.fn(),
};
const composing = (goal: string): SmartTaskCreateSnapshot => ({
  origin: { kind: 'smart_tasks' },
  step: {
    kind: 'compose', device: CHARGER,
    draft: {
      goal, readyBy: '07:00',
      permissions: { exemptFromBudget: false, limitLowerPriorityDevices: false, pauseLowerPriorityDevices: false },
    },
  },
  busy: 'idle',
  errorLine: null,
});

const root = document.createElement('div');
const paint = (goal: string): Element | null => {
  act(() => renderSmartTaskCreate(root, {
    snapshot: composing(goal), afterTaskLine: null, solarNote: null, simulationNote: null, overrideNote: null, actions,
  }));
  return root.querySelector('[data-car-limit-note]');
};

afterEach(() => { act(() => render(null, root)); });

describe('New smart task goal field', () => {
  it('says the task stops at the car’s own limit while the goal sits above it', () => {
    expect(paint('80')?.textContent)
      .toBe('Your car is set to stop at 70%. PELS charges it to 70% and counts the task as done there.');
    expect(paint('70')).toBeNull();
  });
});
