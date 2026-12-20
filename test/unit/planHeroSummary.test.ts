import {
  buildDecisionSentence,
  computeEnergyBarScaleKWh,
  formatAboveSafePaceSubline,
  formatCheapestUpcomingHour,
  formatEnergyMeterMarkerLabels,
  formatEnergyUsedOfBudgetParts,
  formatHeroHeadline,
  formatProjectedEnergySubline,
  formatSafePaceMeterMarkerLabels,
  resolveSupplyingBatteries,
  resolveWouldSupplyBatteries,
  type DecisionSentenceInput,
  type PlanHeroMetaInput,
} from '../../packages/settings-ui/src/ui/planHeroSummary';
import { buildHomeBatteryStatus, buildSettingsUiPlanHomeBattery, type HomeBatteryCard } from '../../lib/plan/batteryStatusReadModel';
import type { DevicePlanDevice } from '../../lib/plan/planTypes';


const meta = (overrides: Partial<PlanHeroMetaInput> = {}): PlanHeroMetaInput => ({
  totalKw: 5.2,
  softLimitKw: 11.0,
  hardCapLimitKw: 14,
  controlledKw: 3.1,
  uncontrolledKw: 2.1,
  ...overrides,
});

describe('formatHeroHeadline', () => {
  it('formats an under-budget state', () => {
    const headline = formatHeroHeadline(meta());
    expect(headline.totalKw).toBeCloseTo(5.2);
    expect(headline.softLimitKw).toBeCloseTo(11.0);
    expect(headline.overSoftLimit).toBe(false);
    expect(headline.hardLimitKw).toBeCloseTo(14);
  });

  it('flags over-soft-limit state from the printed pair, total against safe pace', () => {
    const headline = formatHeroHeadline(meta({
      totalKw: 12,
      softLimitKw: 11,
    }));
    expect(headline.overSoftLimit).toBe(true);
  });

  it('never claims above-safe-pace while the total prints under the tick', () => {
    // Regression (2026-09-02): the state used to come from a planner-side
    // headroom, which could disagree with `softLimitKw - totalKw` — the hero
    // then said "Above safe pace" over a bar drawn under the tick.
    const headline = formatHeroHeadline(meta({ totalKw: 1.5, softLimitKw: 2.3 }));
    expect(headline.overSoftLimit).toBe(false);
  });

  it('carries the cap for period-energy decisions without an instantaneous over-cap judgement', () => {
    // Regression: instantaneous kW above the cap is NOT a breach (the cap is
    // an hourly-average tariff-step ceiling). The headline must not derive any
    // over-cap state from power vs cap; the alert-tier hero state comes from
    // the projected-energy trajectory in the caller.
    const headline = formatHeroHeadline(meta({
      totalKw: 15,
      hardCapLimitKw: 14,
    }));
    expect(headline.hardLimitKw).toBe(14);
    expect(headline && 'overHardLimit' in headline).toBe(false);
  });


});

describe('formatEnergyUsedOfBudgetParts', () => {
  it('splits into a leading value and a trailing budget qualifier', () => {
    expect(formatEnergyUsedOfBudgetParts(0, 4.5)).toEqual({
      lead: '0.0',
      qualifier: 'of 4.5 kWh used',
    });
  });

  it('joins to the canonical one-decimal wording with a single space', () => {
    // Invariant: the hero's rendered text and any log breadcrumb composed from
    // these parts are the SAME sentence (feedback_ui_text_shared_with_logs), so
    // the joined form is pinned against literal copy rather than against a
    // second implementation of it.
    const joined = (used: number, budget: number): string => {
      const { lead, qualifier } = formatEnergyUsedOfBudgetParts(used, budget);
      return `${lead} ${qualifier}`;
    };
    expect(joined(4.2, 11)).toBe('4.2 of 11.0 kWh used');
    expect(joined(0, 4.5)).toBe('0.0 of 4.5 kWh used');
    expect(joined(1.25, 0.9)).toBe('1.3 of 0.9 kWh used');
  });
});

describe('formatProjectedEnergySubline', () => {
  it('returns null when no projection is available', () => {
    expect(formatProjectedEnergySubline(null, null)).toBeNull();
  });

  it('renders "projected X.XX kWh" with two-decimal precision', () => {
    expect(formatProjectedEnergySubline(2.347, null)).toBe('projected 2.35 kWh');
    expect(formatProjectedEnergySubline(5, null)).toBe('projected 5.00 kWh');
    expect(formatProjectedEnergySubline(0, null)).toBe('projected 0.00 kWh');
  });

  it('floors a negative projection at zero (net-export hour) — never prints a minus', () => {
    expect(formatProjectedEnergySubline(-1.42, null)).toBe('projected 0.00 kWh');
    expect(formatProjectedEnergySubline(-0.01, null)).toBe('projected 0.00 kWh');
  });

  it('in simulation, gives the period as live control would have it, which the projection follows', () => {
    expect(formatProjectedEnergySubline(2.9, 2.4)).toBe('With control on: about 2.40 kWh, projected 2.90 kWh');
    expect(formatProjectedEnergySubline(null, 2.4)).toBe('With control on: about 2.40 kWh');
    expect(formatEnergyMeterMarkerLabels('projected_with_control_on', 2.9, 60)).toEqual({
      short: 'Projected with control on',
      aria: 'Projected this hour with control on 2.9 kWh',
    });
  });
});

describe('hero meter marker labels', () => {
  it('formats the safe-pace marker with its numeric value in the visible legend label', () => {
    // The legend is the only touch-reachable home for these numbers (tippy
    // tooltips need hover), so the visible label carries the value.
    expect(formatSafePaceMeterMarkerLabels(11)).toEqual({
      short: 'Reduction threshold 11.0 kW',
      aria: 'Reduction threshold 11.0 kW',
    });
  });

  it('formats energy markers with short legend + screen-reader labels', () => {
    expect(formatEnergyMeterMarkerLabels('target', 5, 60)).toEqual({
      short: 'Budget this hour',
      aria: 'Budget this hour 5.0 kWh',
    });
    expect(formatEnergyMeterMarkerLabels('projected', 4.4, 60)).toEqual({
      short: 'Projected this hour',
      aria: 'Projected this hour 4.4 kWh',
    });
  });

  it('carries the value in the energy cap label — the kWh threshold appears nowhere else', () => {
    expect(formatEnergyMeterMarkerLabels('cap', 8, 60)).toEqual({
      short: 'Peak demand target this hour 8.0 kWh',
      aria: 'Peak demand target this hour 8.0 kWh',
    });
  });

  it('says when the cap marker is this month\'s peak rather than the configured hard cap', () => {
    expect(formatEnergyMeterMarkerLabels('cap', 1.9, 15, 'month_peak')).toEqual({
      short: 'Peak demand target this quarter 1.9 kWh · set by this month\'s peak',
      aria: 'Peak demand target this quarter 1.9 kWh · set by this month\'s peak',
    });
    expect(formatEnergyMeterMarkerLabels('cap', 1.2, 15, 'configured').short).toBe('Peak demand target this quarter 1.2 kWh');
  });
});

describe('buildDecisionSentence', () => {
  const baseline = (overrides: Partial<DecisionSentenceInput> = {}): DecisionSentenceInput => ({
    managedDeviceCount: 1,
    limitedCount: 0,
    resumingCount: 0,
    dryRun: false,
    projectedOverHardCap: false,
    projectedOverBudget: false,
    gridImportHigh: false,
    capacityControlOffCount: 0,
    sheddableManagedRunningCount: 0,
    capacityPeriodMinutes: 60,
    safePaceKw: 12,
    jobs: { state: 'counted', priceFollowingCount: 0, smartTaskDeviceCount: 0 },
    ...overrides,
  });

  describe('when grid import is above the grid import limit target', () => {
    const grid = (overrides: Partial<DecisionSentenceInput> = {}) => buildDecisionSentence(baseline({
      gridImportHigh: true, ...overrides,
    }));

    it('says PELS is easing devices off while it still can', () => {
      expect(grid({ sheddableManagedRunningCount: 2, limitedCount: 1 })).toEqual({
        text: 'Grid import is high. Easing devices off.', positive: false,
      });
    });

    it('stays hypothetical in simulation', () => {
      expect(grid({ dryRun: true, sheddableManagedRunningCount: 2 }).text)
        .toBe('Grid import is high. 2 devices would be eased off.');
      expect(grid({ dryRun: true }).text)
        .toBe('Grid import is high. Turn off other appliances to stay under your limit.');
    });

    it('names control-off devices beside the other appliances, never as the whole cause', () => {
      expect(grid({ capacityControlOffCount: 1, limitedCount: 2 }).text).toBe(
        'Grid import is high. A device with Power-limit control turned off is still drawing power. '
          + 'Turn its Power-limit control back on, or turn off other appliances to stay under your limit.',
      );
      expect(grid({ capacityControlOffCount: 2 }).text).toContain(
        '2 devices with Power-limit control turned off are still drawing power. Turn their Power-limit control',
      );
    });

    it('tells the owner what is left once every managed device is held back', () => {
      expect(grid({ limitedCount: 2 }).text)
        .toBe('Grid import is high. Holding back 2 devices. Turn off other appliances to stay under your limit.');
    });

    it('does not count devices their own smart tasks hold as held back for the grid', () => {
      expect(grid({ limitedCount: 4, deferredObjectiveAvoidCount: 1, smartTaskDoneCount: 1 }).text)
        .toBe('Grid import is high. Holding back 2 devices. Turn off other appliances to stay under your limit.');
      expect(grid({ limitedCount: 2, deferredObjectiveAvoidCount: 1, smartTaskDoneCount: 1 }).text).toBe(
        'Grid import is high and PELS has no more devices to ease off. Turn off other appliances to stay under your limit.',
      );
    });

    it('never says the grid has no power', () => {
      const { text } = grid();
      expect(text).toBe(
        'Grid import is high and PELS has no more devices to ease off. Turn off other appliances to stay under your limit.',
      );
      expect(text).not.toMatch(/no grid power/i);
    });

    it('leads over the hard-cap trajectory', () => {
      expect(grid({ projectedOverHardCap: true, sheddableManagedRunningCount: 1 }).text)
        .toBe('Grid import is high. Easing devices off.');
    });
  });

  describe('the batteries it names as holding the limit', () => {
    const card = (signedW: number): HomeBatteryCard => ({
      kind: 'battery', control: 'drivable', delivery: { kind: 'following' },
      power: { kind: 'observed', signedW },
      level: { kind: 'observed', percent: 60 },
    });
    const named = (hold: DevicePlanDevice['storageHold'], signedW: number, available = true) => {
      const devices = [{ name: 'Sessy battery', homeBattery: buildSettingsUiPlanHomeBattery(card(signedW), hold, available, { exporting: false }, false) }];
      return resolveSupplyingBatteries(devices);
    };

    it('names a battery PELS holds for relief that is supplying', () => {
      expect(named({ kind: 'relief', supplyKw: 2.4 }, -2400)).toEqual([{ name: 'Sessy battery', kw: 2.4 }]);
    });

    it('does not name an unavailable battery, whose card says Unavailable', () => {
      expect(named({ kind: 'relief', supplyKw: 2.4 }, -2400, false)).toEqual([]);
    });

    it('does not name a battery whose charge PELS caps', () => {
      expect(named({ kind: 'charge_limit', heldBackKw: 2 }, -2400)).toEqual([]);
    });

    it('does not name a battery held for surplus that is discharging', () => {
      expect(named({ kind: 'plan_solar' }, -2400)).toEqual([]);
    });

    it('explains the EV hold while still showing observed discharge', () => {
      const hold = { kind: 'plan_hold_for_ev' } as const;
      expect(buildHomeBatteryStatus(card(-1200), hold, true, false, { exporting: true })).toMatchObject({
        label: 'Supplying', powerText: '1.2 kW', reason: { text: 'Pausing scheduled discharge for EV charging' },
      });
      expect(buildHomeBatteryStatus(card(0), hold, true, false, { exporting: false })).toMatchObject({
        label: 'Waiting', powerText: null, reason: { text: 'Pausing scheduled discharge for EV charging' },
      });
      expect(named(hold, -1200)).toEqual([]);
    });

    it('does not name a battery in its own mode that is discharging', () => {
      expect(named({ kind: 'none' }, -2400)).toEqual([]);
    });

    // In Simulation mode PELS sends nothing: the battery is not supplying for
    // the limit, so the hero names what it would do, hypothetically.
    describe('in simulation', () => {
      const wouldSupply = (hold: DevicePlanDevice['storageHold'], signedW = 0) => resolveWouldSupplyBatteries([
        { name: 'Sessy battery', homeBattery: buildSettingsUiPlanHomeBattery(card(signedW), hold, true, { exporting: false }, true) },
      ]);

      it('names what a battery would supply, never that it supplies', () => {
        expect(wouldSupply({ kind: 'relief', supplyKw: 2.4 })).toEqual([{ name: 'Sessy battery', kw: 2.4 }]);
        expect(named({ kind: 'relief', supplyKw: 2.4 }, -2400)).toEqual([{ name: 'Sessy battery', kw: 2.4 }]);
        expect(wouldSupply({ kind: 'charge_limit', heldBackKw: 2 })).toEqual([]);
        expect(wouldSupply({ kind: 'relief', supplyKw: 1, exportPhase: 'L1' })).toEqual([]);
      });

      it('says the battery would hold the limit, alone or before the devices it would still limit', () => {
        const batteries = [{ name: 'Sessy battery', kw: 2.4 }];
        expect(buildDecisionSentence(baseline({ dryRun: true, wouldSupplyBatteries: batteries })))
          .toEqual({ text: 'Sessy battery would supply 2.4 kW to hold your limit.', positive: true });
        expect(buildDecisionSentence(baseline({ dryRun: true, limitedCount: 2, wouldSupplyBatteries: batteries })).text)
          .toBe('Sessy battery would supply 2.4 kW to hold your limit. 2 devices would be limited right now.');
        expect(buildDecisionSentence(baseline({ dryRun: false, wouldSupplyBatteries: batteries })).text)
          .not.toContain('would supply');
      });
    });
  });

  it('names a battery holding the limit instead of a quiet hour', () => {
    expect(buildDecisionSentence(baseline({
      supplyingBatteries: [{ name: 'Sessy battery', kw: 2.4 }],
    }))).toEqual({ text: 'Sessy battery is supplying 2.4 kW to hold your limit.', positive: true });
    expect(buildDecisionSentence(baseline({
      supplyingBatteries: [{ name: 'A', kw: 2.4 }, { name: 'B', kw: 1.8 }],
    })).text).toBe('2 batteries are supplying 4.2 kW to hold your limit.');
  });

  it('names a battery at full output ahead of the devices still limited', () => {
    expect(buildDecisionSentence(baseline({
      limitedCount: 1,
      supplyingBatteries: [{ name: 'Sessy battery', kw: 3.6 }],
    })).text).toBe(
      'Sessy battery is supplying 3.6 kW to hold your limit. Holding back 1 device so the house stays under 12.0 kW.',
    );
  });

  it('names no battery in simulation, where PELS drives none', () => {
    expect(buildDecisionSentence(baseline({
      dryRun: true,
      supplyingBatteries: [{ name: 'Sessy battery', kw: 2.4 }],
    })).text).toBe('No devices would be limited right now.');
  });

  it('returns the quiet-hour copy when nothing is happening', () => {
    expect(buildDecisionSentence(baseline())).toEqual({
      text: 'No devices are being limited.',
      positive: true,
    });
  });

  it('states that nothing is managed instead of a quiet hour when the plan carries no devices', () => {
    expect(buildDecisionSentence(baseline({ managedDeviceCount: 0 }))).toEqual({
      text: 'PELS is not managing any devices.',
      positive: false,
    });
  });

  it('keeps a measured trajectory verdict ahead of the nothing-managed line', () => {
    expect(buildDecisionSentence(baseline({ managedDeviceCount: 0, projectedOverBudget: true })).text)
      .toBe('On pace to overshoot this hour’s energy budget.');
  });


  it('reports the on-pace-over-cap trajectory before active limiting', () => {
    expect(buildDecisionSentence(baseline({
      projectedOverHardCap: true,
      limitedCount: 2,
      sheddableManagedRunningCount: 1,
    })).text).toBe('Projected to exceed the peak demand target this hour. Easing devices off.');
  });

  it('drops the action clause when nothing is left to ease off and no control-off device draws', () => {
    // Codex review (PR #1844): the trajectory can stay over the cap after the
    // hour has already banked the energy — every managed device settled off,
    // draw near zero. Claiming "Easing devices off." then is false.
    expect(buildDecisionSentence(baseline({
      projectedOverHardCap: true,
      capacityControlOffCount: 0,
      sheddableManagedRunningCount: 0,
    })).text).toBe('Projected to exceed the peak demand target this hour.');
  });

  it('drops the action clause under simulation — PELS is not easing anything off', () => {
    // Simulation homes routinely project past the cap (nothing is being shed),
    // and the banner already says "devices stay as-is" — the sentence must not
    // claim action (hypothetical-voice rule, notes/overview-hero-spec.md).
    const result = buildDecisionSentence(baseline({
      projectedOverHardCap: true,
      dryRun: true,
      limitedCount: 2,
      capacityControlOffCount: 1,
      sheddableManagedRunningCount: 0,
    }));
    expect(result.text).toBe('Projected to exceed the peak demand target this hour.');
    expect(result.text).not.toContain('Easing');
  });

  it('keeps the "easing off" copy on the over-cap trajectory while a managed device can still be shed', () => {
    // A controllable managed device is still running, so the cascade is not
    // exhausted even though a control-off device is also breaching.
    expect(buildDecisionSentence(baseline({
      projectedOverHardCap: true,
      limitedCount: 1,
      capacityControlOffCount: 1,
      sheddableManagedRunningCount: 1,
    })).text).toBe('Projected to exceed the peak demand target this hour. Easing devices off.');
  });

  it('keeps the "easing off" copy on the over-cap trajectory while a managed device still draws', () => {
    expect(buildDecisionSentence(baseline({
      projectedOverHardCap: true,
      capacityControlOffCount: 0,
      sheddableManagedRunningCount: 2,
    })).text).toBe('Projected to exceed the peak demand target this hour. Easing devices off.');
  });

  it('names a control-off device as one source of the remaining draw, beside the other appliances', () => {
    // A 3 kW control-off tank beside 20 kW of background read "The remaining
    // draw is from a device that has Power-limit control turned off", and
    // turning its control back on still left the hour over the cap.
    expect(buildDecisionSentence(baseline({
      projectedOverHardCap: true,
      capacityControlOffCount: 1,
      sheddableManagedRunningCount: 0,
    }))).toEqual({
      text: 'Managed devices are already eased off. A device with Power-limit control turned off is still drawing power. '
        + 'Turn its Power-limit control back on, or turn off other appliances to stay under your limit.',
      positive: false,
    });
  });

  it('pluralises the control-off recourse when several devices are uncontrolled', () => {
    expect(buildDecisionSentence(baseline({
      projectedOverHardCap: true,
      capacityControlOffCount: 2,
      sheddableManagedRunningCount: 0,
    })).text).toBe(
      'Managed devices are already eased off. 2 devices with Power-limit control turned off are still drawing power. '
      + 'Turn their Power-limit control back on, or turn off other appliances to stay under your limit.',
    );
  });

  it('uses hypothetical voice in simulation mode without re-naming simulation', () => {
    // The banner + `Simulation mode` status chip already name simulation on the
    // Overview; the decision sentence drops the "if simulation mode were off"
    // tail so simulation is stated at most twice on the first viewport. It stays
    // hypothetical (`would`) so it never implies PELS acted.
    const text = buildDecisionSentence(baseline({
      dryRun: true,
      limitedCount: 2,
    })).text;
    expect(text).toBe('2 devices would be limited right now.');
    expect(text.toLowerCase()).not.toContain('simulation');
  });

  it('names the house and the safe-pace target when actively limiting', () => {
    expect(buildDecisionSentence(baseline({
      limitedCount: 4,
      safePaceKw: 12.0,
    })).text).toBe('Holding back 4 devices so the house stays under 12.0 kW.');
  });

  it('singular-form devices when only one is held', () => {
    expect(buildDecisionSentence(baseline({
      limitedCount: 1,
    })).text).toBe('Holding back 1 device so the house stays under 12.0 kW.');
  });

  describe('with no limit in the Dutch Main home', () => {
    const noLimit = (overrides: Partial<DecisionSentenceInput> = {}) => buildDecisionSentence(baseline({
      safePaceKw: null, dutchSetupNextStep: 'goals', ...overrides,
    }));

    it('names the simulated solar wait without claiming to limit a device', () => {
      expect(noLimit({ dryRun: true, limitedCount: 1, solarSurplusWaitingCount: 1 }))
        .toEqual({ text: '1 device would wait for solar surplus.', positive: false });
      expect(noLimit({ limitedCount: 2, solarSurplusWaitingCount: 2 }).text)
        .toBe('2 devices are waiting for solar surplus.');
    });

    it('says the battery is charging only when its activity was observed during live control', () => {
      expect(noLimit({ chargingBatteryCount: 1 }).text).toBe('1 home battery is charging.');
      expect(noLimit({ chargingBatteryCount: 1, dryRun: true }).text)
        .toBe('Choose what PELS does with your devices.');
    });

    it('names configured work ahead of a setup step', () => {
      expect(noLimit({
        dryRun: true, jobs: { state: 'counted', priceFollowingCount: 1, smartTaskDeviceCount: 1 },
      })).toEqual({ text: 'Price-based control is on for 1 device. 1 device has a smart task.', positive: false });
    });

    it('names one available setup action and stays neutral while jobs are unknown', () => {
      expect(noLimit()).toEqual({ text: 'Choose what PELS does with your devices.', positive: false });
      expect(noLimit({ jobs: { state: 'uncounted' } }).text).toBe('No limit to hold.');
    });

    it('offers Main fuse in the words setup uses for it', () => {
      expect(noLimit({ dutchSetupNextStep: 'fuse' })).toEqual({
        text: 'Set your main fuse so PELS can keep charging and heating from tripping it.',
        positive: false,
      });
    });
  });

  describe('with no limit in force', () => {
    const counted = (priceFollowingCount: number, smartTaskDeviceCount: number): DecisionSentenceInput['jobs'] => (
      { state: 'counted', priceFollowingCount, smartTaskDeviceCount }
    );
    const noLimit = (overrides: Partial<DecisionSentenceInput> = {}) => buildDecisionSentence(baseline({
      safePaceKw: null, ...overrides,
    }));

    it('names what PELS does for the home instead of a quiet hour', () => {
      expect(noLimit({ jobs: counted(1, 0) })).toEqual({
        text: 'No limit to hold. 1 device follows prices.', positive: true,
      });
      expect(noLimit({ jobs: counted(2, 1) })).toEqual({
        text: 'No limit to hold. 2 devices follow prices, and 1 device has a smart task.', positive: true,
      });
      expect(noLimit({ jobs: counted(0, 2) }).text).toBe('No limit to hold. 2 devices have smart tasks.');
    });

    it('states only the fact when nothing asks PELS to act, and does not call it reassurance', () => {
      expect(noLimit()).toEqual({ text: 'No limit to hold.', positive: false });
    });

    it('names no jobs while they are not counted, rather than claim none', () => {
      expect(noLimit({ jobs: { state: 'uncounted' } })).toEqual({ text: 'No limit to hold.', positive: false });
    });

    it('lets every measured rung above it win', () => {
      expect(noLimit({ resumingCount: 1, jobs: counted(1, 0) }).text)
        .toBe('Bringing 1 device back online. Power has stayed below the reduction threshold.');
    });

    it('keeps the quiet hour while a limit is in force', () => {
      expect(buildDecisionSentence(baseline({ jobs: counted(3, 0) })).text).toBe('No devices are being limited.');
    });
  });

  it('omits the safe-pace clause when the value is unavailable', () => {
    expect(buildDecisionSentence(baseline({
      limitedCount: 2,
      safePaceKw: null,
    })).text).toBe('Holding back 2 devices.');
  });

  it('describes resuming with a positive tone', () => {
    expect(buildDecisionSentence(baseline({
      resumingCount: 1,
    }))).toEqual({
      text: 'Bringing 1 device back online. Power has stayed below the reduction threshold.',
      positive: true,
    });
  });

  it('warns about projected overshoot without an em-dash', () => {
    expect(buildDecisionSentence(baseline({
      projectedOverBudget: true,
    })).text).toBe('On pace to overshoot this hour’s energy budget.');
  });

  it('frames every-device-waiting as the smart-task calm signal', () => {
    expect(buildDecisionSentence(baseline({
      limitedCount: 1,
      deferredObjectiveAvoidCount: 1,
    }))).toEqual({
      text: 'Waiting for scheduled times before running 1 device.',
      positive: true,
    });
  });

  it('blends the smart-task subset into the wider holding-back sentence', () => {
    expect(buildDecisionSentence(baseline({
      limitedCount: 3,
      deferredObjectiveAvoidCount: 1,
    })).text).toBe('Holding back 3 devices, 1 waiting for scheduled times, 2 so the house stays under 12.0 kW.');
  });

  it('never says a done smart task is waiting for scheduled times', () => {
    expect(buildDecisionSentence(baseline({
      limitedCount: 1,
      smartTaskDoneCount: 1,
    }))).toEqual({
      text: 'Holding 1 device until its smart task’s ready-by time.',
      positive: true,
    });
    expect(buildDecisionSentence(baseline({
      limitedCount: 2,
      deferredObjectiveAvoidCount: 1,
      smartTaskDoneCount: 1,
    }))).toEqual({
      text: 'Smart tasks are holding 2 devices, 1 waiting for scheduled times, 1 held until a smart task’s ready-by time.',
      positive: true,
    });
    expect(buildDecisionSentence(baseline({
      limitedCount: 3,
      smartTaskDoneCount: 1,
    })).text).toBe('Holding back 3 devices, 1 held until a smart task’s ready-by time, 2 so the house stays under 12.0 kW.');
  });

  it('names today’s budget for the devices beside the task holds when it holds all of them', () => {
    expect(buildDecisionSentence(baseline({
      limitedCount: 4,
      smartTaskDoneCount: 1,
      dailyBudgetLimitedCount: 3,
      safePaceKw: 2.2,
    })).text).toBe('Holding back 4 devices, 1 held until a smart task’s ready-by time, 3 to stay within today’s budget.');
  });

  it('leaves the power clause out when no limit sets a safe pace', () => {
    expect(buildDecisionSentence(baseline({
      limitedCount: 3,
      deferredObjectiveAvoidCount: 1,
      smartTaskDoneCount: 1,
      safePaceKw: null,
    })).text).toBe('Holding back 3 devices, 1 waiting for scheduled times, 1 held until a smart task’s ready-by time.');
  });

  it('says a device waiting for solar surplus is waiting, never held back, when no limit is in force', () => {
    expect(buildDecisionSentence(baseline({
      limitedCount: 1,
      solarSurplusWaitingCount: 1,
      safePaceKw: null,
    }))).toEqual({ text: '1 device is waiting for solar surplus.', positive: true });
    expect(buildDecisionSentence(baseline({
      limitedCount: 3,
      solarSurplusWaitingCount: 2,
      deferredObjectiveAvoidCount: 1,
      safePaceKw: null,
    }))).toEqual({
      text: '2 devices are waiting for solar surplus. Waiting for scheduled times before running 1 device.',
      positive: true,
    });
  });

  it('keeps Holding back for the devices a limit holds beside a solar wait', () => {
    expect(buildDecisionSentence(baseline({
      limitedCount: 3,
      solarSurplusWaitingCount: 1,
    })).text).toBe('Holding back 3 devices, 1 waiting for solar surplus, 2 so the house stays under 12.0 kW.');
  });

  it('does not count a solar wait as held back for the grid', () => {
    expect(buildDecisionSentence(baseline({
      gridImportHigh: true,
      sheddableManagedRunningCount: 0,
      limitedCount: 1,
      solarSurplusWaitingCount: 1,
    })).text).toBe(
      'Grid import is high and PELS has no more devices to ease off. Turn off other appliances to stay under your limit.',
    );
  });

  it('says devices waiting their turn to resume are being brought back, not held back', () => {
    expect(buildDecisionSentence(baseline({ limitedCount: 4, resumeWaitCount: 4 })))
      .toEqual({ text: 'Bringing 4 devices back one at a time.', positive: true });
    expect(buildDecisionSentence(baseline({ limitedCount: 4, resumeWaitCount: 3, smartTaskDoneCount: 1 })))
      .toEqual({
        text: 'Holding 1 device until its smart task’s ready-by time. Bringing 3 devices back one at a time.',
        positive: true,
      });
    expect(buildDecisionSentence(baseline({ limitedCount: 4, resumeWaitCount: 1 })).text)
      .toBe('Holding back 4 devices, 1 waiting to resume one at a time, 3 so the house stays under 12.0 kW.');
  });

  it('names today’s budget when every held device is on daily-budget pacing', () => {
    expect(buildDecisionSentence(baseline({
      limitedCount: 2,
      dailyBudgetLimitedCount: 2,
    })).text).toBe('Holding back 2 devices to stay within today’s budget.');
  });

  it('falls through to capacity defense when no smart-task / daily-budget signal is present', () => {
    expect(buildDecisionSentence(baseline({
      limitedCount: 2,
      deferredObjectiveAvoidCount: 0,
      dailyBudgetLimitedCount: 0,
    })).text).toBe('Holding back 2 devices so the house stays under 12.0 kW.');
  });

  it('prefers the smart-task framing over the daily-budget framing when both subsets fully overlap', () => {
    // Both `deferredObjectiveAvoidCount` and `dailyBudgetLimitedCount` can be
    // equal to `limitedCount` if a device's reason flipped between the two
    // mid-cycle in some future change. The smart-task framing wins because
    // it reflects the user's opt-in price-aware plan; daily-budget pacing is
    // the mechanism, not the intent.
    expect(buildDecisionSentence(baseline({
      limitedCount: 1,
      deferredObjectiveAvoidCount: 1,
      dailyBudgetLimitedCount: 1,
    })).text).toBe('Waiting for scheduled times before running 1 device.');
  });
});

describe('formatCheapestUpcomingHour', () => {
  const clock = (timestampMs: number): string => {
    const d = new Date(timestampMs);
    return `${d.getUTCHours().toString().padStart(2, '0')}:00`;
  };

  const HOUR = 60 * 60 * 1000;
  const NOW_MS = Date.UTC(2026, 4, 17, 20, 0, 0);

  it('returns null when no hours are upcoming', () => {
    expect(formatCheapestUpcomingHour({
      hours: [{ startsAtMs: NOW_MS - HOUR, price: 5 }],
      nowMs: NOW_MS,
      unitLabel: 'øre/kWh',
      formatClockTime: clock,
    })).toBeNull();
  });

  it('picks the cheapest upcoming hour within the default horizon', () => {
    expect(formatCheapestUpcomingHour({
      hours: [
        { startsAtMs: NOW_MS + HOUR, price: 40 },
        { startsAtMs: NOW_MS + 6 * HOUR, price: 18 },
        { startsAtMs: NOW_MS + 12 * HOUR, price: 35 },
      ],
      nowMs: NOW_MS,
      unitLabel: 'øre/kWh',
      formatClockTime: clock,
    })).toBe('Cheapest hour ahead: 02:00, 18 øre/kWh.');
  });

  it('drops hours past the horizon window', () => {
    expect(formatCheapestUpcomingHour({
      hours: [
        { startsAtMs: NOW_MS + HOUR, price: 50 },
        { startsAtMs: NOW_MS + 30 * HOUR, price: 2 }, // outside default 18h horizon
      ],
      nowMs: NOW_MS,
      unitLabel: 'øre/kWh',
      formatClockTime: clock,
    })).toBe('Cheapest hour ahead: 21:00, 50 øre/kWh.');
  });

  it('formats non-øre units with two decimals', () => {
    expect(formatCheapestUpcomingHour({
      hours: [{ startsAtMs: NOW_MS + HOUR, price: 1.25 }],
      nowMs: NOW_MS,
      unitLabel: 'kr/kWh',
      formatClockTime: clock,
    })).toBe('Cheapest hour ahead: 21:00, 1.25 kr/kWh.');
  });

  it('prints the bare number when the prices have no unit', () => {
    // Flow prices carry no unit; the axis fallback `Price` after a number read as one.
    expect(formatCheapestUpcomingHour({
      hours: [{ startsAtMs: NOW_MS + HOUR, price: 0.2 }],
      nowMs: NOW_MS,
      unitLabel: '',
      formatClockTime: clock,
    })).toBe('Cheapest hour ahead: 21:00, 0.20.');
  });

  it('prefers the earlier hour when prices differ only below display precision', () => {
    // Exact production values (Norgespris flat band, 2026-08-02): the 23:00
    // hour carried a 1e-14 øre float residue that beat 22:00 on a raw `<`
    // compare, so the hero named the later hour of two visually identical ones.
    expect(formatCheapestUpcomingHour({
      hours: [
        { startsAtMs: NOW_MS + HOUR, price: 86.0875 },
        { startsAtMs: NOW_MS + 2 * HOUR, price: 72.9625 },
        { startsAtMs: NOW_MS + 3 * HOUR, price: 72.962_499_999_999_99 },
      ],
      nowMs: NOW_MS,
      unitLabel: 'kr/kWh',
      divisor: 100,
      formatClockTime: clock,
    })).toBe('Cheapest hour ahead: 22:00, 0.73 kr/kWh.');
  });

  it('still picks a later hour that is genuinely cheaper at display precision', () => {
    expect(formatCheapestUpcomingHour({
      hours: [
        { startsAtMs: NOW_MS + HOUR, price: 72.9 },
        { startsAtMs: NOW_MS + 2 * HOUR, price: 71 },
      ],
      nowMs: NOW_MS,
      unitLabel: 'kr/kWh',
      divisor: 100,
      formatClockTime: clock,
    })).toBe('Cheapest hour ahead: 22:00, 0.71 kr/kWh.');
  });

  it('treats prices straddling zero inside the display bucket as a tie and never prints -0.00', () => {
    // +0.4 øre and -0.4 øre both display as 0.00 kr/kWh, so the earlier hour
    // wins; rendering from the display-rounded value keeps the sign of -0 out
    // of the subline.
    expect(formatCheapestUpcomingHour({
      hours: [
        { startsAtMs: NOW_MS + HOUR, price: 0.4 },
        { startsAtMs: NOW_MS + 2 * HOUR, price: -0.4 },
      ],
      nowMs: NOW_MS,
      unitLabel: 'kr/kWh',
      divisor: 100,
      formatClockTime: clock,
    })).toBe('Cheapest hour ahead: 21:00, 0.00 kr/kWh.');
  });

  it('breaks a display-price tie by earliest start even when hours arrive unsorted', () => {
    expect(formatCheapestUpcomingHour({
      hours: [
        { startsAtMs: NOW_MS + 3 * HOUR, price: 18.2 },
        { startsAtMs: NOW_MS + HOUR, price: 18.4 }, // both round to 18 øre
        { startsAtMs: NOW_MS + 2 * HOUR, price: 40 },
      ],
      nowMs: NOW_MS,
      unitLabel: 'øre/kWh',
      formatClockTime: clock,
    })).toBe('Cheapest hour ahead: 21:00, 18 øre/kWh.');
  });
});

describe('above-threshold subline formatters', () => {
  it('renders the overshoot as total minus safe pace, with the safe pace reference', () => {
    expect(formatAboveSafePaceSubline(6.5, 5.0)).toBe('1.5 kW above the reduction threshold (5.0 kW)');
  });

  it('clamps overshoot to zero when the total is under the pace but still surfaces the reference', () => {
    expect(formatAboveSafePaceSubline(3.0, 5.0)).toBe('0.0 kW above the reduction threshold (5.0 kW)');
  });
});

describe('computeEnergyBarScaleKWh — projected marker alignment', () => {
  // Regression for the 2026-05-16 fix: when projected is below budget, the
  // marker's visual position must match the printed `projected / budget`
  // ratio. Earlier behaviour multiplied the scale by 1.05 even in the
  // under-budget branch, so the dot sat ~5 % low.
  it('uses budget as the upper bound when projected is at or below budget', () => {
    expect(computeEnergyBarScaleKWh(2.3, 1.95, 1.0)).toBe(2.3);
    // Projection / scale lines up with printed ratio (1.95 / 2.3 ≈ 0.848).
    expect(1.95 / computeEnergyBarScaleKWh(2.3, 1.95, 1.0)).toBeCloseTo(0.848, 2);
  });

  it('opens headroom past budget when projected overshoots so the overshoot is visible', () => {
    expect(computeEnergyBarScaleKWh(2.3, 2.6, 1.0)).toBeCloseTo(2.6 * 1.05, 5);
  });

  it('uses budget when projected is null and used is below budget', () => {
    expect(computeEnergyBarScaleKWh(2.3, null, 1.0)).toBe(2.3);
  });

  it('opens headroom past budget when used alone overshoots without a projection', () => {
    expect(computeEnergyBarScaleKWh(2.3, null, 2.5)).toBeCloseTo(2.5 * 1.05, 5);
  });

  // Regression: prod 2026-07-25. The energy bar's hard-cap marker only renders
  // while the cap is on-scale, and the cap normally sits ABOVE the budget
  // (budget = cap − safety margin). Including it in the scale keeps the cap
  // visible in the selected period's kWh even in a healthy hour.
  it('keeps the hard cap on-scale when it sits above the budget', () => {
    // The reported case: budget 3.2, used 1.1, projected 1.97, cap 5.0.
    expect(computeEnergyBarScaleKWh(3.2, 1.97, 1.1, 5.0)).toBe(5.0);
  });

  it('does not shrink the scale when the cap is below the overshoot', () => {
    expect(computeEnergyBarScaleKWh(2.3, 2.6, 1.0, 2.4)).toBeCloseTo(2.6 * 1.05, 5);
  });

  it('ignores a missing or non-finite cap', () => {
    expect(computeEnergyBarScaleKWh(2.3, 1.95, 1.0, null)).toBe(2.3);
    expect(computeEnergyBarScaleKWh(2.3, 1.95, 1.0, Number.NaN)).toBe(2.3);
    // An infinite cap would otherwise become the scale and collapse the bar to
    // a sliver — the finiteness gate is what keeps the budget tick readable.
    expect(computeEnergyBarScaleKWh(2.3, 1.95, 1.0, Number.POSITIVE_INFINITY)).toBe(2.3);
    expect(computeEnergyBarScaleKWh(2.3, 1.95, 1.0, Number.NEGATIVE_INFINITY)).toBe(2.3);
    expect(computeEnergyBarScaleKWh(2.3, 1.95, 1.0)).toBe(2.3);
  });
});
