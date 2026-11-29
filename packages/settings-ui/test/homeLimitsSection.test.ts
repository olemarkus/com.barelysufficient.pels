import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  renderHomeLimitsSection,
  type HomeLimitsEditorView,
  type HomeLimitsSectionProps,
} from '../src/ui/views/HomeLimitsSection.tsx';
import { resolveHomeLimitsStatus } from '../src/ui/homeLimitsStatus.ts';
import { MONTH_PEAK_ABOVE_HARD_CAP_NOTE } from '../src/ui/monthPeakHoldCopy.ts';

/* -------------------------------------------------------------------------- *
 * Per-home Limits section render tests: progressive-disclosure visibility, the
 * simulation activation notice (dry-run only), and the status card sourced from
 * the resolved pels_status blob. Which home is selected belongs to the shell's
 * scope bar (`homeScope.test.ts`), not this surface.
 * -------------------------------------------------------------------------- */

const noop = (): void => {};

const baseEditor = (overrides: Partial<HomeLimitsEditorView> = {}): HomeLimitsEditorView => ({
  areaName: 'Utleie',
  hardCapValue: '7',
  marginValue: '0.3',
  periodMinutes: 60,
  periodBusy: false,
  dryRun: true,
  controlBusy: false,
  marginError: null,
  reactionKw: '6.7 kW',
  capacityPeak: { state: 'no_completed_quarter' },
  monthPeak: { hold: null, stateLine: null },
  followMonthPeak: false,
  followMonthPeakBusy: false,
  status: resolveHomeLimitsStatus(
    { controlledKw: 2, uncontrolledKw: 1, powerNowKw: 3, hasLivePowerSample: true, devicesOff: 1, limitReason: 'hourly' },
    { dryRun: true, hardCapKw: 7 },
  ),
  onHardCapInput: noop,
  onHardCapChange: noop,
  onMarginInput: noop,
  onMarginChange: noop,
  onPeriodChange: noop,
  onControlToggle: noop,
  onFollowMonthPeakToggle: noop,
  ...overrides,
});

const baseProps = (overrides: Partial<HomeLimitsSectionProps> = {}): HomeLimitsSectionProps => ({
  editor: null,
  ...overrides,
});

const mountWith = (props: HomeLimitsSectionProps): HTMLElement => {
  const surface = document.createElement('div');
  document.body.append(surface);
  renderHomeLimitsSection(surface, props);
  return surface;
};

afterEach(() => {
  document.body.innerHTML = '';
});

describe('progressive disclosure', () => {
  it('renders nothing while the Main home is the selected scope', () => {
    // The Main home's editor is the static form outside this mount, and a
    // single-meter home never selects anything else — so this surface stays
    // empty and the panel keeps its single-meter layout.
    const surface = mountWith(baseProps());
    expect(surface.textContent).toBe('');
    expect(surface.querySelector('#home-limits-hard-cap')).toBeNull();
    expect(surface.querySelector('#home-limits-status')).toBeNull();
  });
});

describe('meter-area editor', () => {
  it('renders the cap + margin fields and the reaction readout', () => {
    const surface = mountWith(baseProps({ editor: baseEditor() }));
    expect(surface.querySelector<HTMLInputElement>('#home-limits-hard-cap')?.value).toBe('7');
    expect(surface.querySelector<HTMLInputElement>('#home-limits-margin')?.value).toBe('0.3');
    expect(surface.querySelector('#home-limits-reaction')?.textContent).toBe('6.7 kW');
  });

  it('shows the tracked monthly peak only for the Belgian quarter-hour period', () => {
    const quarter = mountWith(baseProps({
      editor: baseEditor({ periodMinutes: 15, capacityPeak: { state: 'recorded', peakKw: 6.24, source: 'tracked' } }),
    }));
    expect(quarter.querySelector('#home-limits-monthly-peak')?.textContent).toBe('6.24 kW');
    expect(quarter.querySelector('#home-limits-monthly-peak-note')?.textContent).toContain('Tracked estimate');

    document.body.innerHTML = '';
    const hourly = mountWith(baseProps({ editor: baseEditor({ periodMinutes: 60 }) }));
    expect(hourly.querySelector('#home-limits-monthly-peak')).toBeNull();
  });

  it('says the meter reported the peak when its own value is in use', () => {
    const surface = mountWith(baseProps({
      editor: baseEditor({ periodMinutes: 15, capacityPeak: { state: 'recorded', peakKw: 6.8, source: 'meter' } }),
    }));
    expect(surface.querySelector('#home-limits-monthly-peak')?.textContent).toBe('6.80 kW');
    expect(surface.querySelector('#home-limits-monthly-peak-note')?.textContent).toBe('Reported by your meter.');
  });

  it('offers following this month\'s peak only for the quarter-hour period', () => {
    const quarter = mountWith(baseProps({ editor: baseEditor({ periodMinutes: 15, followMonthPeak: true }) }));
    const sw = quarter.querySelector('#home-limits-follow-month-peak') as HTMLElement & { selected?: boolean };
    expect(sw).not.toBeNull();
    expect(sw.selected).toBe(true);
    expect(quarter.textContent).toContain('Follow this month’s peak');

    document.body.innerHTML = '';
    const hourly = mountWith(baseProps({ editor: baseEditor({ periodMinutes: 60, followMonthPeak: true }) }));
    expect(hourly.querySelector('#home-limits-follow-month-peak')).toBeNull();
  });

  it('drives the month-peak callback and disables the switch while its write is in flight', () => {
    const onFollowMonthPeakToggle = vi.fn();
    const surface = mountWith(baseProps({
      editor: baseEditor({ periodMinutes: 15, onFollowMonthPeakToggle }),
    }));
    const sw = surface.querySelector('#home-limits-follow-month-peak') as HTMLElement & { selected: boolean };
    sw.selected = true;
    sw.dispatchEvent(new Event('change'));
    expect(onFollowMonthPeakToggle).toHaveBeenCalledWith(true);

    document.body.innerHTML = '';
    const busy = mountWith(baseProps({ editor: baseEditor({ periodMinutes: 15, followMonthPeakBusy: true }) }));
    expect(busy.querySelector('#home-limits-follow-month-peak')!.hasAttribute('disabled')).toBe(true);
  });

  it('says what the area holds while this month\'s peak stands in for its peak demand target', () => {
    const surface = mountWith(baseProps({
      editor: baseEditor({
        periodMinutes: 15,
        followMonthPeak: true,
        reactionKw: '6.2 kW',
        monthPeak: { hold: { heldKw: 6.4, hardCapKw: 4 }, stateLine: null },
      }),
    }));
    expect(surface.querySelector('#home-limits-reaction-label')?.textContent)
      .toBe('This month PELS holds 6.4 kW, your highest completed quarter so far. The reduction threshold starts each period at');
    expect(surface.querySelector('#home-limits-reaction')?.textContent).toBe('6.2 kW');
    expect(surface.querySelector('#home-limits-reaction-note')?.textContent)
      .toBe('(that peak minus the safety margin). Your peak demand target of 4 kW applies again from the 1st of next month.');
    expect(surface.querySelector('#home-limits-monthly-peak-state')).toBeNull();
  });

  it('shows the month peak state line under the readout only when there is one', () => {
    const surface = mountWith(baseProps({
      editor: baseEditor({ periodMinutes: 15, monthPeak: { hold: null, stateLine: MONTH_PEAK_ABOVE_HARD_CAP_NOTE } }),
    }));
    expect(surface.querySelector('#home-limits-monthly-peak-state')?.textContent)
      .toBe('Above your peak demand target. Turn on Follow this month’s peak to let devices use it.');
  });

  it('distinguishes an unavailable peak from a month with no completed quarter', () => {
    const unavailable = mountWith(baseProps({
      editor: baseEditor({ periodMinutes: 15, capacityPeak: { state: 'unavailable' } }),
    }));
    expect(unavailable.textContent).toContain('Peak unavailable');

    document.body.innerHTML = '';
    const empty = mountWith(baseProps({
      editor: baseEditor({ periodMinutes: 15, capacityPeak: { state: 'no_completed_quarter' } }),
    }));
    expect(empty.textContent).toContain('No completed quarter yet');
  });

  it('passes the selected capacity period to the controller', () => {
    const onPeriodChange = vi.fn();
    const surface = mountWith(baseProps({ editor: baseEditor({ onPeriodChange }) }));
    const select = surface.querySelector('#home-limits-period') as HTMLElement & { value: string };
    select.value = '15';
    select.dispatchEvent(new Event('change'));
    expect(onPeriodChange).toHaveBeenCalledWith(15);
  });

  it('shows the activation notice ONLY while the area is OFF (simulating)', () => {
    const withSim = mountWith(baseProps({ editor: baseEditor({ dryRun: true }) }));
    expect(withSim.querySelector('#home-limits-sim-notice')).not.toBeNull();
    expect(withSim.textContent).toContain('only simulating “Utleie”');
    // Positive toggle: OFF (simulating) means the switch is NOT selected.
    const offSwitch = withSim.querySelector('#home-limits-simulation-switch') as HTMLElement & { selected: boolean };
    expect(offSwitch.selected).toBe(false);
    document.body.innerHTML = '';
    const active = mountWith(baseProps({
      editor: baseEditor({
        dryRun: false,
        status: resolveHomeLimitsStatus({ limitReason: 'none', devicesOff: 0 }, { dryRun: false, hardCapKw: 7 }),
      }),
    }));
    expect(active.querySelector('#home-limits-sim-notice')).toBeNull();
    // Control ON ⇒ the switch is selected (green matches the "Active" chip).
    const onSwitch = active.querySelector('#home-limits-simulation-switch') as HTMLElement & { selected: boolean };
    expect(onSwitch.selected).toBe(true);
  });

  it('shows the margin-vs-cap alert when present', () => {
    const surface = mountWith(baseProps({
      editor: baseEditor({ marginError: 'Safety margin must be less than the peak demand target. Lower the margin to continue.' }),
    }));
    expect(surface.querySelector('#home-limits-margin-alert')?.textContent)
      .toContain('Safety margin must be less than the peak demand target');
  });

  it('renders the status card from the resolved blob (power now, cap, posture, state line)', () => {
    const surface = mountWith(baseProps({ editor: baseEditor({ dryRun: true }) }));
    expect(surface.querySelector('#home-limits-status-power')?.textContent).toBe('3.0 kW');
    expect(surface.querySelector('#home-limits-status-cap')?.textContent).toBe('7.0 kW');
    expect(surface.querySelector('#home-limits-status-chip')?.textContent).toBe('Simulating');
    expect(surface.querySelector('#home-limits-status-line')?.textContent).toBe('Simulating — would limit 1 device.');
  });

  it('drives the control toggle callback with the switch selected state', () => {
    const onControlToggle = vi.fn();
    const surface = mountWith(baseProps({
      editor: baseEditor({ onControlToggle }),
    }));
    const sw = surface.querySelector('#home-limits-simulation-switch') as HTMLElement & { selected: boolean };
    // Turning the switch ON = enabling control.
    sw.selected = true;
    sw.dispatchEvent(new Event('change'));
    expect(onControlToggle).toHaveBeenCalledWith(true);
  });

  it('disables the control toggle while a write is in flight', () => {
    const busy = mountWith(baseProps({
      editor: baseEditor({ controlBusy: true }),
    }));
    expect(busy.querySelector('#home-limits-simulation-switch')!.hasAttribute('disabled')).toBe(true);
    document.body.innerHTML = '';
    const idle = mountWith(baseProps({
      editor: baseEditor({ controlBusy: false }),
    }));
    expect(idle.querySelector('#home-limits-simulation-switch')!.hasAttribute('disabled')).toBe(false);
  });
});
