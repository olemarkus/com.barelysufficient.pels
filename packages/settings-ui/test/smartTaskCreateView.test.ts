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
  onDepartureModeChange: vi.fn(), onPermissionToggle: vi.fn(), onPreview: vi.fn(), onCreate: vi.fn(), onChangeDeviceSettings: vi.fn(),
};
const composing = (goal: string, device = CHARGER): SmartTaskCreateSnapshot => ({
  origin: { kind: 'smart_tasks' },
  step: {
    kind: 'compose', device,
    draft: {
      goal, readyBy: '07:00',
      permissions: { exemptFromBudget: false, limitLowerPriorityDevices: false, pauseLowerPriorityDevices: false },
    },
  },
  busy: 'idle',
  errorLine: null,
});

const root = document.createElement('div');
const paint = (goal: string, device = CHARGER): Element | null => {
  act(() => renderSmartTaskCreate(root, {
    snapshot: composing(goal, device), afterTaskLine: null, solarNote: null, simulationNote: null, overrideNote: null,
    runTimeNote: null, actions,
  }));
  return root.querySelector('[data-car-limit-note]');
};

afterEach(() => { act(() => render(null, root)); });

describe('New smart task goal field', () => {
  it('says the task stops at the car’s own limit while the goal sits above it', () => {
    expect(paint('80')?.textContent)
      .toBe('Your car is set to stop at 70%. PELS charges it to 70%. Raise the car’s charge limit to reach this target.');
    expect(paint('70')).toBeNull();
  });
});

describe('EV charging time choices', () => {
  const modes = () => Array.from(root.querySelectorAll<HTMLElement & { value: string }>('md-select-option'),
    (option) => option.value);

  it('offers later charging for binary chargers and reserves preheating for supported chargers', () => {
    paint('80');
    expect(modes()).toEqual(['ordinary', 'latest']);
    paint('80', { ...CHARGER, supportsDeparturePreheat: true });
    expect(modes()).toEqual(['ordinary', 'latest', 'preheat']);
  });

  it('does not offer the battery-level scheduling modes for an energy goal', () => {
    paint('10', { ...CHARGER, kind: 'energy', unitSymbol: 'kWh' });
    expect(root.querySelector('md-filled-select[label="When to charge"]')).toBeNull();
  });
});
