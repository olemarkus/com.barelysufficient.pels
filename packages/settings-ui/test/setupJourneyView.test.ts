import { resolveSetupGuidance } from '../src/ui/setupGuidance.ts';
import type { SetupJob } from '../src/ui/setupJobs.ts';
import { h, render } from 'preact';
import { act } from 'preact/test-utils';
import {
  resolveReviewNoJobNote, SetupDevicePicker, SetupGoalPicker, SetupJourneyHeader, SetupReview,
  type SetupJourneyHeaderProps,
} from '../src/ui/views/SetupJourney.tsx';
import type { SetupGoalChoice } from '../src/ui/setupGoals.ts';

type Field = HTMLElement & { value: string; error?: boolean };
type Switch = HTMLElement & { selected: boolean; disabled: boolean };

const mount = (): HTMLElement => {
  const root = document.createElement('div');
  document.body.appendChild(root);
  return root;
};

afterEach(() => {
  document.body.replaceChildren();
});

const battery = (overrides: Partial<SetupGoalChoice> = {}): SetupGoalChoice => ({
  id: 'battery',
  name: 'Thuisbatterij',
  price: null,
  smartTask: null,
  solar: null,
  battery: { state: 'ready', enabled: false, capacityKWh: null, simulating: true, othersPlanned: false },
  powerReadingWays: null,
  ...overrides,
});

const renderPicker = (devices: SetupGoalChoice[], onBatteryPlan = vi.fn(async () => {})) => {
  const root = mount();
  const onOpen = vi.fn();
  act(() => {
    render(h(() => SetupGoalPicker({
      choices: { state: 'ready', priceSource: null, devices, hasActions: true },
      busy: false,
      onPrice: vi.fn(),
      onNewSmartTask: vi.fn(),
      onOpenSmartTask: vi.fn(),
      onBatteryPlan,
      onOpen,
      onRetry: vi.fn(),
    }), {}), root);
  });
  return { root, onBatteryPlan, onOpen };
};

it('explains why a managed relay has no action and links to its device settings', () => {
  const { root, onOpen } = renderPicker([{
    id: 'relay', name: 'Relay', price: null, smartTask: null, solar: null, battery: null,
    powerReadingWays: 'Set “Energy used when on” in Homey.',
  }]);
  expect(root.textContent).toContain(
    'A smart task can run it in the cheapest hours once PELS knows its power. Set “Energy used when on” in Homey.',
  );
  expect(root.textContent).not.toContain('New smart task');
  expect(root.querySelector('md-switch')).toBeNull();
  const settings = root.querySelector<HTMLElement>('[aria-label="Device settings for Relay"]');
  act(() => settings?.click());
  expect(onOpen).toHaveBeenCalledWith('relay', 'power');
});

describe('Choose what PELS does, battery row', () => {
  it('opens the battery price scheduler from setup and never offers the measured home plan switch', () => {
    const { root, onOpen } = renderPicker([battery({
      battery: { state: 'price_schedule', summary: 'Charge to 80% by 07:00 daily' },
    })]);
    expect(root.textContent).toContain('Charge to 80% by 07:00 daily');
    expect(root.querySelector('md-switch')).toBeNull();
    const schedule = [...root.querySelectorAll<HTMLElement>('md-text-button')]
      .find((button) => button.textContent?.trim() === 'Battery price scheduling');
    expect(schedule).toBeDefined();
    act(() => schedule!.click());
    expect(onOpen).toHaveBeenCalledWith('battery', 'battery-price-schedule');
  });

  it('keeps Plan charging with PELS off until a usable capacity is entered', () => {
    const { root, onBatteryPlan } = renderPicker([battery()]);
    const toggle = root.querySelector<Switch>('md-switch')!;
    const field = root.querySelector<Field>('md-filled-text-field')!;
    expect(root.textContent).toContain('Plan charging with PELS');
    expect(field.value).toBe('');
    expect(toggle.disabled).toBe(true);

    act(() => {
      field.value = '5.12';
      field.dispatchEvent(new Event('input'));
    });
    expect(root.querySelector<Switch>('md-switch')!.disabled).toBe(false);

    act(() => {
      const current = root.querySelector<Switch>('md-switch')!;
      current.selected = true;
      current.dispatchEvent(new Event('change'));
    });
    expect(onBatteryPlan).toHaveBeenCalledWith('battery', true, 5.12);
  });

  it.each([
    ['Waiting for electricity prices.', 'Waiting for electricity prices.'],
    ['', 'Battery plan could not be saved. Try again.'],
  ])('restores the accepted switch and keeps the save error and price action visible (%s)', async (message, expected) => {
    const onBatteryPlan = vi.fn(async () => { throw new Error(message); });
    const { root } = renderPicker([battery({
      battery: { state: 'ready', enabled: false, capacityKWh: 10, simulating: true, othersPlanned: false },
    })], onBatteryPlan);
    await act(async () => {
      const toggle = root.querySelector<Switch>('md-switch')!;
      toggle.selected = true;
      toggle.dispatchEvent(new Event('change'));
    });
    expect(root.querySelector<Switch>('md-switch')!.selected).toBe(false);
    expect(root.querySelector('[role="alert"]')?.textContent).toContain(expected);
    const prices = Array.from(root.querySelectorAll<HTMLElement>('md-text-button'))
      .find((button) => button.textContent === 'Electricity prices')!;
    expect(prices.dataset.settingsTarget).toBe('electricity-prices');
    expect(prices.dataset.setupJourney).toBe('prices');
  });

  it('flags a capacity out of range and keeps the switch off', () => {
    const { root } = renderPicker([battery()]);
    act(() => {
      const field = root.querySelector<Field>('md-filled-text-field')!;
      field.value = '900';
      field.dispatchEvent(new Event('input'));
    });
    expect(root.querySelector<Field>('md-filled-text-field')!.error).toBe(true);
    expect(root.querySelector<Switch>('md-switch')!.disabled).toBe(true);
  });

  it('fills in a saved capacity, and names it once the plan is on', () => {
    const { root } = renderPicker([battery({
      battery: { state: 'ready', enabled: false, capacityKWh: 9.6, simulating: false, othersPlanned: false },
    })]);
    expect(root.querySelector<Field>('md-filled-text-field')!.value).toBe('9.6');

    const on = renderPicker([battery({
      id: 'other',
      battery: { state: 'ready', enabled: true, capacityKWh: 9.6, simulating: true, othersPlanned: false },
    })]);
    expect(on.root.querySelector('md-filled-text-field')).toBeNull();
    expect(on.root.textContent).toContain('Planned for 9.6 kWh usable capacity. The plan runs once you start managing.');
  });

  it('explains scheduled battery priority only while another battery also plans', () => {
    const alone = renderPicker([battery({
      battery: { state: 'ready', enabled: true, capacityKWh: 9.6, simulating: false, othersPlanned: false },
    })]);
    expect(alone.root.textContent).not.toContain('highest in your priority list plans first');
    const together = renderPicker([battery({
      id: 'other',
      battery: { state: 'ready', enabled: true, capacityKWh: 9.6, simulating: false, othersPlanned: true },
    })]);
    expect(together.root.textContent).toContain('highest in your priority list plans first');
  });

  it('says why PELS cannot plan the battery instead of offering the switch', () => {
    const { root } = renderPicker([battery({
      battery: {
        state: 'blocked', reason: 'Let PELS control this battery so it can run the battery plan.', focus: 'power-limit',
      },
    })]);
    expect(root.querySelector('md-switch')).toBeNull();
    expect(root.textContent).toContain('Let PELS control this battery so it can run the battery plan.');
  });
});

const headerProps = (overrides: Partial<SetupJourneyHeaderProps> = {}): SetupJourneyHeaderProps => ({
  title: 'Choose what PELS does',
  progress: null,
  detail: null,
  busy: false,
  canContinue: true,
  error: null,
  meterHelp: false,
  fluviusHelp: false,
  continueLabel: 'Review setup',
  journeyActions: true,
  onContinue: vi.fn(),
  onCheckMeter: vi.fn(),
  quarterHourAdvice: null,
  onQuarterHour: vi.fn(),
  onDismissQuarterHour: vi.fn(),
  capacityOffAction: false,
  onCapacityOff: vi.fn(),
  onEnablePeakHours: null,
  hardCapChoice: null,
  mainFuseOffer: null,
  simulationExitStep: null,
  onOpenSimulation: vi.fn(),
  ...overrides,
});

describe('setup journey header', () => {
  it('makes enabling Peak demand target the primary action and Continue secondary', () => {
    const root = mount();
    const onEnablePeakHours = vi.fn();
    const onContinue = vi.fn();
    act(() => {
      render(h(SetupJourneyHeader, headerProps({ onEnablePeakHours, onContinue, continueLabel: 'Continue' })), root);
    });

    const primary = root.querySelector<HTMLElement>('md-filled-button');
    expect(primary?.textContent?.trim()).toBe('Turn on Peak demand target');
    const secondary = Array.from(root.querySelectorAll<HTMLElement>('md-text-button'))
      .find((button) => button.textContent?.trim() === 'Continue');
    expect(secondary).toBeDefined();
    primary?.click();
    secondary?.click();
    expect(onEnablePeakHours).toHaveBeenCalledOnce();
    expect(onContinue).toHaveBeenCalledOnce();
  });
  it('offers Set main fuse as a tonal action on its own row below any peak action', () => {
    const root = mount();
    const onSet = vi.fn();
    const offer = { text: 'You can also set your main fuse.', onSet };
    act(() => {
      render(h(SetupJourneyHeader, headerProps({
        detail: 'Power limits off.', mainFuseOffer: offer, onEnablePeakHours: vi.fn(), continueLabel: 'Continue',
      })), root);
    });
    const lines = [...root.querySelectorAll('p.pels-card-supporting')].map((line) => line.textContent);
    expect(lines).toEqual(['Power limits off.', 'You can also set your main fuse.']);
    const rows = [...root.querySelectorAll('.setup-recommendation-card__actions')].map((row) => [...row.children]
      .map((button) => `${button.tagName.toLowerCase()}:${button.textContent?.trim()}`));
    expect(rows).toEqual([
      ['md-text-button:Back to setup', 'md-text-button:Continue', 'md-filled-button:Turn on Peak demand target'],
      ['md-filled-tonal-button:Set main fuse'],
    ]);
    act(() => { root.querySelector<HTMLElement>('md-filled-tonal-button')?.click(); });
    expect(onSet).toHaveBeenCalledOnce();
  });

  it('keeps the fuse offer but drops Set main fuse while the Main fuse switch is on', () => {
    const root = mount();
    act(() => {
      render(h(SetupJourneyHeader, headerProps({
        detail: 'Power limits off.', mainFuseOffer: { text: 'You can also set your main fuse.', onSet: null },
      })), root);
    });
    expect(root.querySelector('[data-setup-main-fuse-offer]')?.textContent).toBe('You can also set your main fuse.');
    expect(root.querySelector('md-filled-tonal-button')).toBeNull();
  });

  it('offers Back to setup and the next step while the journey is open', () => {
    const root = mount();
    act(() => { render(h(SetupJourneyHeader, headerProps()), root); });
    expect(root.textContent).toContain('Back to setup');
    expect(root.textContent).toContain('Review setup');
  });

  it('drops them once setup is finished: there is no journey to go back to', () => {
    const root = mount();
    act(() => { render(h(SetupJourneyHeader, headerProps({ journeyActions: false })), root); });
    expect(root.textContent).not.toContain('Back to setup');
    expect(root.textContent).not.toContain('Review setup');
    expect(root.textContent).toContain('Choose what PELS does');
  });

  it('keeps the way out of simulation away from guided setup', () => {
    const root = mount();
    act(() => { render(h(SetupJourneyHeader, headerProps()), root); });
    expect(root.textContent).not.toContain('Open Simulation mode');
  });

  it('names the open step and offers Simulation mode when the banner sent someone here', () => {
    const root = mount();
    const onOpenSimulation = vi.fn();
    act(() => { render(h(SetupJourneyHeader, headerProps({ simulationExitStep: 'Limits', onOpenSimulation })), root); });
    expect(root.textContent).toContain('Continue setup with Limits before you start managing, or turn off simulation now.');
    const button = [...root.querySelectorAll('md-text-button')].find((el) => el.textContent === 'Open Simulation mode');
    act(() => { (button as HTMLElement).click(); });
    expect(onOpenSimulation).toHaveBeenCalledOnce();
  });
});


describe('Setup device picker', () => {
  it('shows identifying metadata beside each device', () => {
    const root = mount();
    act(() => render(h(SetupDevicePicker, {
      choices: { state: 'ready', devices: [{
        id: 'heater', name: 'Mill', detail: 'Heater · Living room · 0 kW',
        managed: false, canManage: true, busy: false, hint: 'PELS may lower or pause this device.',
        chargingBreaks: null, hasDevicePage: true,
      }] },
      onManaged: vi.fn(), onChargingBreaks: vi.fn(), onOpen: vi.fn(), onRetry: vi.fn(),
    }), root));
    expect(root.textContent).toContain('Heater · Living room · 0 kW');
    expect(root.querySelector('md-switch')?.getAttribute('aria-label')).toBe('Manage Mill');
  });
});

describe('setup review', () => {
  const device = (id: string, job: SetupJob = { kind: 'none' }) => ({ id, name: id, job, status: null, configuration: [], watchOnly: false });
  const idle = [device('charger'), device('heater')];

  it('offers a useful next step only when no device has a job', () => {
    expect(resolveReviewNoJobNote(resolveSetupGuidance(idle, true))).toContain('Choose what PELS does');
    expect(resolveReviewNoJobNote(resolveSetupGuidance(idle, false))).toContain('Turn on a power limit');
    expect(resolveReviewNoJobNote(resolveSetupGuidance([], true))).toBeNull();
    expect(resolveReviewNoJobNote(resolveSetupGuidance([device('heater', { kind: 'unchecked' })], true))).toBeNull();
  });

  it('promotes goals without losing either Simulation choice, then promotes starting for a mixed home', () => {
    const root = mount();
    const onChooseGoals = vi.fn();
    const onStart = vi.fn();
    const props = {
      path: { steps: [], doneCount: 0, offersEvCharger: false, offersMainFuse: false, lede: '', simulating: true },
      activeMode: null, priorityFraming: 'none' as const, meterSummary: null, busy: false, error: null, solarNote: null,
      onStart, onContinue: vi.fn(), onChooseGoals, hasGoalActions: true,
    };
    act(() => render(h(SetupReview, { ...props, devices: idle }), root));
    const primary = () => root.querySelector<HTMLElement>('md-filled-button');
    expect(primary()?.textContent?.trim()).toBe('Choose what PELS does');
    act(() => primary()?.click());
    expect(onChooseGoals).toHaveBeenCalledOnce();
    expect(onStart).not.toHaveBeenCalled();
    expect(root.textContent).toContain('Keep simulating');
    const start = [...root.querySelectorAll<HTMLElement>('md-text-button')].find(el => el.textContent === 'Start managing');
    act(() => start?.click());
    expect(onStart).toHaveBeenCalledOnce();

    const configured = device('heater', { kind: 'configured', description: 'Price-based control on' });
    act(() => render(h(SetupReview, { ...props, devices: [...idle, configured] }), root));
    expect(primary()?.textContent).toBe('Start managing');
    expect(root.querySelector('[data-setup-review="no-job"]')).toBeNull();
  });

  it('names what the order decides, and leaves a watch-only battery to its status', () => {
    const root = mount();
    const battery = { ...device('battery'), status: 'PELS can only watch it', watchOnly: true };
    const paint = (priorityFraming: 'limit' | 'solar' | 'none') => act(() => render(h(SetupReview, {
      path: { steps: [], doneCount: 0, offersEvCharger: false, offersMainFuse: false, lede: '', simulating: true },
      activeMode: 'Home', priorityFraming, meterSummary: null, busy: false, error: null, solarNote: null,
      devices: [battery, device('heater')],
      onStart: vi.fn(), onContinue: vi.fn(), onChooseGoals: null, hasGoalActions: false,
    }), root));
    paint('solar');
    expect(root.textContent).toContain('Higher-priority devices get spare solar first.');
    expect(root.querySelector('[data-device-id="battery"]')?.textContent).not.toContain('Nothing for PELS to do yet');
    expect(root.querySelector('[data-device-id="heater"]')?.textContent).toContain('Nothing for PELS to do yet');
    paint('limit');
    expect(root.textContent).toContain('Higher-priority devices keep running longest.');
    paint('none');
    expect(root.textContent).not.toContain('Higher-priority devices');
  });

  it('offers the remaining charging setup at the exact device control', () => {
    const root = mount();
    const onOpenDevice = vi.fn();
    act(() => render(h(SetupReview, {
      path: { steps: [], doneCount: 0, offersEvCharger: false, offersMainFuse: false, lede: '', simulating: true },
      activeMode: null, priorityFraming: 'none' as const, meterSummary: null, busy: false, error: null, solarNote: null,
      devices: [{
        ...device('car'),
        job: { kind: 'blocked', label: 'Finish charging setup', focus: 'charging-control',
          hint: 'Turn on “Control charging through this car” in Setup.' },
      }],
      onStart: vi.fn(), onContinue: vi.fn(), onChooseGoals: null, hasGoalActions: false, onOpenDevice,
    }), root));
    expect(root.textContent).toContain('Turn on “Control charging through this car” in Setup.');
    expect(root.querySelector('[data-setup-review="no-job"]')?.textContent)
      .toContain('No device has a job PELS can act on yet.');
    const action = root.querySelector<HTMLElement>('md-filled-button');
    expect(action?.textContent).toBe('Finish charging setup');
    act(() => action?.click());
    expect(onOpenDevice).toHaveBeenCalledWith('car', 'charging-control');
  });
});
