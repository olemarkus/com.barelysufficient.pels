import { render } from 'preact';
import { act } from 'preact/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SmartTaskCandidateDevice } from '../../contracts/src/smartTaskEdit.ts';
import type { EverydayTarget } from '../../shared-domain/src/everydayTarget.ts';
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
const paint = (
  goal: string, device = CHARGER, everydayTarget: EverydayTarget = { kind: 'none' },
): Element | null => {
  act(() => renderSmartTaskCreate(root, {
    snapshot: composing(goal, device), afterTaskLine: null, solarNote: null, simulationNote: null, overrideNote: null,
    runTimeNote: null, everydayTarget, actions,
  }));
  return root.querySelector('[data-car-limit-note]');
};

afterEach(() => { act(() => render(null, root)); });

describe('New smart task goal field', () => {
  it('compares valid battery goals with the everyday level independently of the car’s own limit', () => {
    const everyday = { kind: 'ev_soc', targetPercent: 80 } as const;
    const note = () => root.querySelector('[data-everyday-target-note]');
    const warning = () => note()?.textContent;
    expect(paint('80', CHARGER, everyday)).not.toBeNull();
    expect(warning()).toBe('This goal matches your everyday charge target of 80%.');
    expect(note()?.className).toBe('field__hint');
    expect(paint('60', CHARGER, everyday)).toBeNull();
    expect(warning()).toBe('This goal is below your everyday charge target of 80%.');
    expect(note()?.className).toBe('pels-notice-warning');
    for (const goal of ['85', '', '0']) {
      paint(goal, CHARGER, everyday);
      expect(warning()).toBeUndefined();
    }
    paint('10', { ...CHARGER, kind: 'energy', unitSymbol: 'kWh' }, everyday);
    expect(warning()).toBeUndefined();
    paint('60');
    expect(warning()).toBeUndefined();
  });

  it('says the task stops at the car’s own limit while the goal sits above it', () => {
    expect(paint('80')?.textContent)
      .toBe('Your car is set to stop at 70%. PELS charges it to 70%. Raise the car’s charge limit to reach this target.');
    expect(paint('70')).toBeNull();
  });
});

describe('EV charging time choices', () => {
  const options = () => Array.from(
    root.querySelectorAll<HTMLElement & { value: string; disabled: boolean }>('md-select-option'),
  );

  it('shows the final charge option and explains what an unsupported charger needs', () => {
    paint('80');
    expect(options().map((option) => option.value)).toEqual(['ordinary', 'latest', 'preheat']);
    expect(options().find((option) => option.value === 'preheat')?.disabled).toBe(true);
    expect(options().find((option) => option.value === 'preheat')?.textContent)
      .toContain('Needs built-in current control from 6 A');
    expect(root.querySelector('.field__hint')?.textContent ?? '').not.toContain('built-in current control');

    paint('80', { ...CHARGER, supportsDeparturePreheat: true });
    expect(options().find((option) => option.value === 'preheat')?.disabled).toBe(false);
    expect(root.textContent).not.toContain('built-in current control');
  });

  it('does not offer the battery-level scheduling modes for an energy goal', () => {
    paint('10', { ...CHARGER, kind: 'energy', unitSymbol: 'kWh' });
    expect(root.querySelector('md-filled-select[label="When to charge"]')).toBeNull();
  });
});
