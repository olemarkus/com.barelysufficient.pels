import { optionalLimitsComeNext, setSwedishTariffFallbackChosen, setupContinueLabel } from '../src/ui/setupOptionalVisits.ts';
import {
  formatSetupProgress,
  isSetupStepOpen,
  resolveOptionalMainFuseOffer,
  resolveSetupPath,
  resolveSetupSteps,
  type SetupPathFacts,
} from '../src/ui/setupPathModel.ts';

const FUSE_3X20 = { kind: 'on', supply: 'three_phase_neutral', amps: 20 } as const;

const NEVER = {
  state: 'never' as const,
  remedy: 'No power readings yet. Pick a whole-home meter under Limits & safety, or set up a Flow '
    + 'with the Report power usage action.',
};

// A brand-new install: no reading ever received, the built-in 10 kW running,
// nothing managed, simulation on (the boot defaults).
const freshInstall: SetupPathFacts = {
  power: NEVER,
  hardCap: { state: 'unset', runningLimitKw: 10, periodMinutes: 60 },
  mainFuse: { kind: 'off' },
  mainFuseUnit: 'amps',
  actionableDeviceCount: 0,
  unchosenBesideBatteryCount: 0,
  limitableDeviceCount: 0,
  simulating: true,
  market: { state: 'unavailable' },
  prices: { state: 'unused' },
  swedishPriceSetup: 'not_applicable',
  swedishCatalogueUnavailable: false,
};

// Everything the path asks for, with simulation still on: a cautious owner who
// has finished setting up and is watching before going live.
const configuredAndSimulating: SetupPathFacts = {
  power: { state: 'received' },
  hardCap: { state: 'saved', limitKw: 8, marginKw: 0.4, periodMinutes: 60 },
  mainFuse: { kind: 'off' },
  mainFuseUnit: 'amps',
  actionableDeviceCount: 3,
  unchosenBesideBatteryCount: 0,
  limitableDeviceCount: 1,
  simulating: true,
  market: { state: 'unavailable' },
  prices: { state: 'unused' },
  swedishPriceSetup: 'not_applicable',
  swedishCatalogueUnavailable: false,
};

// An owner who manages thermostats for their price response and nothing else:
// readings arriving, devices managed, none PELS may limit, no hard cap saved.
const priceOnlyOwner: SetupPathFacts = {
  power: { state: 'received' },
  hardCap: { state: 'unset', runningLimitKw: 10, periodMinutes: 60 },
  mainFuse: { kind: 'off' },
  mainFuseUnit: 'amps',
  actionableDeviceCount: 2,
  unchosenBesideBatteryCount: 0,
  limitableDeviceCount: 0,
  simulating: false,
  market: { state: 'unavailable' },
  prices: { state: 'unused' },
  swedishPriceSetup: 'not_applicable',
  swedishCatalogueUnavailable: false,
};

const statuses = (facts: SetupPathFacts) => (
  pathOf(facts)?.steps.map((step) => `${step.id}:${step.status}`)
);

const detailOf = (facts: SetupPathFacts, id: 'power' | 'hardCap' | 'devices' | 'priority') => (
  pathOf(facts)?.steps.find((step) => step.id === id)?.detail
);

const pathOf = (facts: SetupPathFacts) => {
  const resolved = resolveSetupPath(facts);
  return resolved.state === 'open' ? resolved.path : undefined;
};

describe('setup path', () => {

  it('offers Swedish peak-hours setup and reviews both targets', () => {
    const facts: SetupPathFacts = {
      ...configuredAndSimulating,
      market: { state: 'resolved', country: 'SE' },
      swedishPriceSetup: 'configured',
      peakHoursTariffAvailable: true,
      hardCap: { state: 'disabled' },
    };
    const setup = resolveSetupSteps(facts);
    expect(setup.offersPeakHours).toBe(true);
    expect(setup.steps.map(({ id }) => id)).toEqual(['power', 'devices', 'prices', 'hardCap']);
    expect(setup.steps.find(({ id }) => id === 'hardCap')?.detail).toContain('turn on Peak demand target');
    const scheduled: SetupPathFacts = {
      ...facts,
      peakHoursTariffAvailable: false,
      hardCap: {
        state: 'grid', limitKw: 7,
        capacity: { state: 'saved', limitKw: 9, marginKw: 0.2, periodMinutes: 60,
          peakHoursTargetKw: 3 },
      },
    };
    const review = resolveSetupSteps(scheduled);
    expect(review.offersPeakHours).toBeUndefined();
    expect(review.steps.find(({ id }) => id === 'hardCap')?.detail).toEqual(
      '7 kW grid import limit, Peak demand target · 3 kW during peak hours · 9 kW outside peak hours'
      + ' · hourly averages · 0.2 kW safety margin',
    );
  });

  it('offers Swedish prices during metered setup without requiring a peak-power setup intent', () => {
    const sweden: SetupPathFacts = {
      ...configuredAndSimulating,
      market: { state: 'resolved', country: 'SE' },
      swedishPriceSetup: 'offered',
      prices: { state: 'unused', summary: 'Choose prices and your Swedish grid tariff' },
    };
    expect(resolveSetupSteps(sweden).offersSwedishPrices).toBe('source');
    expect(resolveSetupSteps({ ...sweden, peakPowerGoal: true }).offersSwedishPrices).toBe('peakHours');
    expect(resolveSetupSteps({ ...sweden, swedishPriceSetup: 'not_applicable' }).offersSwedishPrices).toBeUndefined();
  });

  it('uses Continue on Prices in every market and names the ordinary target during a catalogue failure', () => {
    const ordinary = resolveSetupSteps(configuredAndSimulating);
    const swedish = resolveSetupSteps({
      ...configuredAndSimulating, market: { state: 'resolved', country: 'SE' }, swedishPriceSetup: 'incomplete',
    });
    expect(setupContinueLabel(ordinary, undefined, 'prices', false)).toBe('Continue');
    expect(setupContinueLabel(swedish, undefined, 'prices', false)).toBe('Continue');
    expect(setupContinueLabel({ ...swedish, swedishCatalogueUnavailable: true }, undefined, 'prices', false))
      .toBe('Continue with ordinary target');
  });

  it('offers Limits directly after using Homey Energy instead of an unlisted tariff', () => {
    // Main fuse already on, so only the tariff fallback leads to Limits.
    const path = resolveSetupSteps({
      ...configuredAndSimulating, market: { state: 'resolved', country: 'SE' }, hardCap: { state: 'disabled' },
      mainFuse: FUSE_3X20,
    });
    expect(optionalLimitsComeNext(path, 'prices')).toBe(false);
    setSwedishTariffFallbackChosen(true);
    expect(optionalLimitsComeNext(path, 'prices')).toBe(true);
    setSwedishTariffFallbackChosen(false);
  });

  it('completes Limits with grid control or an explicit choice to turn both off', () => {
    const configured = { ...freshInstall, power: { state: 'received' as const }, actionableDeviceCount: 1, limitableDeviceCount: 1 };
    expect(resolveSetupPath({ ...configured, hardCap: { state: 'grid', limitKw: 3.3, capacity: { state: 'off' } } })).toEqual({ state: 'complete' });
    expect(resolveSetupPath({ ...configured, hardCap: { state: 'disabled' } })).toEqual({ state: 'complete' });
  });
  it('shows all four stages before device choices make limits and prices applicable', () => {
    // Later stages keep their place while the owner chooses devices.
    expect(statuses(freshInstall)).toEqual(['power:next', 'devices:later', 'hardCap:later', 'prices:later']);
    const path = pathOf(freshInstall);
    expect(path && formatSetupProgress(path)).toBe('0 of 4');
  });

  describe('a stage only asks for settings that apply', () => {
    it('completes the limits stage for an owner PELS may not limit anything for', () => {
      // Asking them to set a capacity cap would be asking for something that
      // never touches their home. Their setup is complete.
      expect(resolveSetupPath(priceOnlyOwner)).toEqual({ state: 'complete' });
    });

    it('never keeps the path open over an unsaved cap that is not in force', () => {
      expect(statuses({ ...priceOnlyOwner, power: NEVER })).toEqual(['power:next', 'devices:done', 'hardCap:done', 'prices:done']);
    });

    it('shows the peak demand target once a device may be limited, naming the number it is running on', () => {
      // Now the cap IS in force, tariff or no tariff: every home runs one, and
      // this device will be held to 10 kW until the owner says otherwise.
      const facts = { ...priceOnlyOwner, limitableDeviceCount: 1 };
      expect(statuses(facts)).toEqual(['power:done', 'devices:done', 'hardCap:next', 'prices:done']);
      expect(detailOf(facts, 'hardCap')).toContain('Peak demand target · 10 kW hourly average until you set yours');
    });

    it('puts Devices before Peak demand target: what may be limited, then to what', () => {
      const path = pathOf({ ...freshInstall, actionableDeviceCount: 1, limitableDeviceCount: 1 });
      expect(path?.steps.map((step) => step.id)).toEqual(['power', 'devices', 'hardCap', 'prices']);
      expect(path && formatSetupProgress(path)).toBe('2 of 4');
    });
  });

  it('says the no-readings banner\'s own sentence while no reading has ever arrived', () => {
    // The step stands in for that banner where the card is on screen, so it
    // must lose nothing the banner said: both remedies, and the names to look for.
    expect(detailOf(freshInstall, 'power')).toBe(NEVER.remedy);
    expect(detailOf({ ...freshInstall, power: { state: 'received' } }, 'power')).toBe('Meter connected');
  });

  it('names the capacity period, so a quarter-hour tariff on the hourly default is visible', () => {
    // Flanders bills the 15-minute peak. An owner who saves a kW value and
    // leaves the default period gets the wrong control, and only the period
    // named beside the number shows it.
    const saved = (periodMinutes: 15 | 60): SetupPathFacts => ({
      ...freshInstall,
      actionableDeviceCount: 1,
      limitableDeviceCount: 1,
      hardCap: { state: 'saved', limitKw: 2.5, marginKw: 0.2, periodMinutes },
    });
    expect(detailOf(saved(15), 'hardCap')).toBe('Peak demand target · 2.5 kW 15-minute average, 0.2 kW safety margin');
    expect(detailOf(saved(60), 'hardCap')).toBe('Peak demand target · 2.5 kW hourly average, 0.2 kW safety margin');
  });

  it.each(['BE', 'SE', 'DE'])('asks about measured peaks in %s without choosing a target', (country) => {
    const facts = { ...freshInstall, actionableDeviceCount: 1, limitableDeviceCount: 1,
      market: { state: 'resolved' as const, country } };
    expect(detailOf(facts, 'hardCap')).toContain('Charged for your highest hourly or 15-minute average grid import?');
    expect(detailOf(facts, 'hardCap')).toContain('Peak demand target · 10 kW hourly average until you set yours');
    expect(statuses(facts)).toContain('hardCap:later');
  });

  it('names the running default in Norway without asking, since every household pays for measured peaks', () => {
    const facts: SetupPathFacts = { ...freshInstall, actionableDeviceCount: 1, limitableDeviceCount: 1,
      market: { state: 'resolved', country: 'NO' } };
    expect(detailOf(facts, 'hardCap')).toBe('Peak demand target · 10 kW hourly average until you set yours');
    expect(statuses(facts)).toContain('hardCap:later');
  });

  it('asks about measured peaks while the market is unknown', () => {
    const facts: SetupPathFacts = { ...freshInstall, actionableDeviceCount: 1, limitableDeviceCount: 1,
      market: { state: 'unavailable' } };
    expect(detailOf(facts, 'hardCap')).toContain('Charged for your highest hourly or 15-minute average grid import?');
  });

  it('explains the Dutch connection tariff while preserving the explicit limits choice', () => {
    const facts: SetupPathFacts = { ...freshInstall, actionableDeviceCount: 1, limitableDeviceCount: 1,
      market: { state: 'resolved', country: 'NL' } };
    expect(detailOf(facts, 'hardCap')).toContain('Dutch household grid charges depend on connection size');
    expect(detailOf(facts, 'hardCap')).toContain('turn off Peak demand target and still use prices and solar');
    expect(detailOf(facts, 'hardCap')).toContain('Peak demand target · 10 kW hourly average until you set yours');
    expect(statuses(facts)).toContain('hardCap:later');
    expect(detailOf({ ...facts, hardCap: { state: 'saved', limitKw: 4, marginKw: 0.2, periodMinutes: 60 } },
      'hardCap')).toBe('Peak demand target · 4 kW hourly average, 0.2 kW safety margin');
    expect(statuses({ ...facts, hardCap: { state: 'disabled' } })).toContain('hardCap:done');
  });

  it('offers Main fuse in Dutch setup without reopening the completed Limits step', () => {
    const facts: SetupPathFacts = {
      ...configuredAndSimulating,
      market: { state: 'resolved', country: 'NL' },
      hardCap: { state: 'disabled' },
    };
    expect(resolveSetupSteps(facts).offersMainFuse).toBe(true);
    expect(resolveSetupPath(facts)).toEqual({ state: 'complete' });
    expect(resolveSetupSteps({ ...facts, mainFuse: FUSE_3X20 }).offersMainFuse).toBe(false);
    expect(resolveSetupSteps({ ...facts, mainFuse: null }).offersMainFuse).toBe(false);
    expect(resolveSetupSteps({ ...facts, limitableDeviceCount: 0 }).offersMainFuse).toBe(false);
    expect(resolveSetupSteps({ ...facts, simulating: false }).offersMainFuse).toBe(false);
  });

  it.each(['SE', 'DE', 'FR'])('offers Main fuse wherever Peak demand target starts off, here %s', (country) => {
    const facts: SetupPathFacts = {
      ...configuredAndSimulating, market: { state: 'resolved', country }, hardCap: { state: 'disabled' },
    };
    expect(resolveSetupSteps(facts).offersMainFuse).toBe(true);
    expect(resolveSetupPath(facts)).toEqual({ state: 'complete' });
    expect(resolveSetupSteps({ ...facts, mainFuse: FUSE_3X20 }).offersMainFuse).toBe(false);
    expect(resolveSetupSteps({ ...facts, limitableDeviceCount: 0 }).offersMainFuse).toBe(false);
    expect(resolveSetupSteps(facts).mainFuseOfferBesideLimit).toBeUndefined();
    // Turning on a target there keeps the offer, after the step's own detail.
    const withTarget = resolveSetupSteps({
      ...facts, hardCap: { state: 'saved', limitKw: 8, marginKw: 0.4, periodMinutes: 60 },
    });
    expect(withTarget.offersMainFuse).toBe(true);
    expect(withTarget.mainFuseOfferBesideLimit).toBe(true);
    expect(resolveOptionalMainFuseOffer({ state: 'resolved', country: 'SE' }, withTarget))
      .toBe('You can also set your main fuse so PELS keeps your home under it by lowering or pausing managed devices.');
  });

  it('leaves the fuse to the detail of an open Dutch or French step that already offers it', () => {
    const facts: SetupPathFacts = { ...configuredAndSimulating, market: { state: 'resolved', country: 'NL' },
      hardCap: { state: 'unset', runningLimitKw: 10, periodMinutes: 60 } };
    expect(resolveSetupSteps(facts).offersMainFuse).toBe(false);
  });

  it.each(['NO', 'BE'])('leaves Main fuse out of setup in %s, where Peak demand target starts on', (country) => {
    const facts: SetupPathFacts = {
      ...configuredAndSimulating, market: { state: 'resolved', country }, hardCap: { state: 'disabled' },
    };
    expect(resolveSetupSteps(facts).offersMainFuse).toBe(false);
    expect(resolveSetupSteps({ ...facts, market: { state: 'unavailable' } }).offersMainFuse).toBe(false);
  });

  it('visits Main fuse after Prices where prices come before limits, and after Devices elsewhere', () => {
    const facts: SetupPathFacts = {
      ...configuredAndSimulating, market: { state: 'resolved', country: 'SE' }, hardCap: { state: 'disabled' },
    };
    const sweden = resolveSetupSteps(facts);
    expect(sweden.pricesBeforeLimits).toBe(true);
    expect(sweden.steps.map(({ id }) => id)).toEqual(['power', 'devices', 'prices', 'hardCap']);
    expect(optionalLimitsComeNext(sweden, 'prices')).toBe(true);
    expect(optionalLimitsComeNext(sweden, 'devices')).toBe(true);
    expect(optionalLimitsComeNext(sweden, 'goals')).toBe(false);
    expect(setupContinueLabel(sweden, undefined, 'prices', false)).toBe('Continue');
    const germany = resolveSetupSteps({ ...facts, market: { state: 'resolved', country: 'DE' } });
    expect(germany.pricesBeforeLimits).toBeUndefined();
    expect(optionalLimitsComeNext(germany, 'devices')).toBe(true);
    expect(optionalLimitsComeNext(germany, 'prices')).toBe(false);
  });

  it('names Main fuse by its size with the other limits in force once it is on', () => {
    const facts: SetupPathFacts = {
      ...configuredAndSimulating, hardCap: { state: 'disabled' }, mainFuse: FUSE_3X20,
    };
    // The step is done, so read it from the steps kept for the review.
    const limits = (read: SetupPathFacts) => resolveSetupSteps(read).steps.find(({ id }) => id === 'hardCap')?.detail;
    for (const country of ['SE', 'NL', 'FR', 'NO']) {
      expect(limits({ ...facts, market: { state: 'resolved', country } })).toBe('Main fuse 3×20 A');
    }
    expect(limits({ ...facts, mainFuse: { kind: 'on', supply: 'one_phase', amps: 25 } })).toBe('Main fuse 1×25 A');
    // The size reads in the unit the owner entered it in, whatever the market.
    const subscription = { kind: 'on' as const, supply: 'one_phase' as const, amps: 9000 / 230 };
    for (const country of ['FR', 'SE']) {
      const market = { state: 'resolved' as const, country };
      expect(limits({ ...facts, market, mainFuse: subscription, mainFuseUnit: 'kva' })).toBe('Main fuse 9 kVA');
      expect(limits({ ...facts, market, mainFuse: subscription, mainFuseUnit: 'amps' })).toBe('Main fuse 1×39.1 A');
    }
    // A kVA form whose subscription was never picked names the fuse it still holds.
    expect(limits({ ...facts, mainFuse: FUSE_3X20, mainFuseUnit: 'kva' })).toBe('Main fuse 3×20 A');
    expect(limits({ ...facts, market: { state: 'resolved', country: 'SE' }, mainFuse: { kind: 'off' } }))
      .toContain('Set your main fuse so PELS can keep charging and heating from tripping it.');
    expect(limits({ ...facts, hardCap: { state: 'grid', limitKw: 7, capacity: { state: 'off' } } }))
      .toBe('Main fuse 3×20 A, 7 kW grid import limit');
    const peakHours = resolveSetupSteps({
      ...facts, market: { state: 'resolved', country: 'SE' }, swedishPriceSetup: 'configured',
      peakHoursTariffAvailable: true,
    });
    expect(peakHours.steps.find(({ id }) => id === 'hardCap')?.detail).toBe('Main fuse 3×20 A. Your tariff has peak hours. '
      + 'You can turn on Peak demand target, then set a target for peak hours and one for outside peak hours.');
  });

  it('leads the optional Main fuse visit with one offer in every market', () => {
    const path = resolveSetupSteps({
      ...configuredAndSimulating, market: { state: 'resolved', country: 'SE' }, hardCap: { state: 'disabled' },
    });
    const lead = 'Set your main fuse so PELS can keep charging and heating at the same time from tripping it. '
      + 'PELS lowers or pauses managed devices to stay under it.';
    expect(resolveOptionalMainFuseOffer({ state: 'resolved', country: 'SE' }, path)).toBe(lead);
    expect(resolveOptionalMainFuseOffer({ state: 'resolved', country: 'NL' }, path)).toBe(lead);
    expect(resolveOptionalMainFuseOffer({ state: 'resolved', country: 'FR' }, path))
      .toBe(`${lead} Enter it as your subscribed power in kVA.`);
    expect(resolveOptionalMainFuseOffer({ state: 'resolved', country: 'SE' }, { ...path, mainFuseOfferBesideLimit: true }))
      .toBe('You can also set your main fuse so PELS keeps your home under it by lowering or pausing managed devices.');
  });

  it('offers a French home its subscribed power under Main fuse instead of a measured-peak question', () => {
    const facts: SetupPathFacts = { ...freshInstall, actionableDeviceCount: 1, limitableDeviceCount: 1,
      market: { state: 'resolved', country: 'FR' } };
    expect(detailOf(facts, 'hardCap')).toContain('Set your main fuse so PELS can keep charging and heating '
      + 'from tripping it. Enter it as your subscribed power in kVA.');
    expect(detailOf(facts, 'hardCap')).toContain('French household grid charges depend on your subscribed power');
    expect(detailOf(facts, 'hardCap')).not.toContain('Charged for your highest hourly');
    const off: SetupPathFacts = { ...facts, hardCap: { state: 'disabled' } };
    expect(detailOf(off, 'hardCap')).toBe('Power limits off. Set your main fuse so PELS can keep charging and '
      + 'heating from tripping it. Enter it as your subscribed power in kVA.');
    expect(detailOf({ ...off, market: { state: 'resolved', country: 'NL' } }, 'hardCap')).toBe('Power limits off. '
      + 'Set your main fuse so PELS can keep charging and heating from tripping it.');
    expect(resolveSetupSteps(off).steps.find((step) => step.id === 'hardCap')?.target)
      .toEqual({ panel: 'limits', anchor: '#settings-main-fuse-enabled' });
  });

  it('sells no single market in its lede', () => {
    // The first setup supports either solar use or measured-peak control.
    expect(pathOf(freshInstall)?.lede).toBe(
      'Connect your meter, choose a device, then review your settings.',
    );
  });

  it('asks for prices last, only once something uses them, naming what PELS prices with meanwhile', () => {
    const summary = 'Homey Energy has no prices for your Homey.';
    const usingPrices: SetupPathFacts = {
      ...configuredAndSimulating,
      prices: { state: 'used', complete: false, summary },
    };

    expect(statuses(usingPrices)).toEqual(['power:done', 'devices:done', 'hardCap:done', 'prices:next']);
    expect(pathOf(usingPrices)?.steps.find((step) => step.id === 'prices')?.detail).toBe(summary);
    // Prices are a step of their own here, so the lede does not promise them.
    expect(pathOf(usingPrices)?.lede).toBe(
      'Connect your meter, choose a device, then review your settings.',
    );
    expect(resolveSetupPath({ ...usingPrices, prices: { state: 'used', complete: true, summary: 'Homey Energy' } }))
      .toEqual({ state: 'complete' });
    expect(resolveSetupPath(configuredAndSimulating)).toEqual({ state: 'complete' });
  });

  it('keeps the denominator fixed as devices activate limits and prices', () => {
    const choices = [freshInstall,
      { ...freshInstall, actionableDeviceCount: 1, limitableDeviceCount: 1 },
      { ...configuredAndSimulating, prices: { state: 'used' as const, complete: false, summary: 'Choose prices' } },
    ];
    for (const facts of choices) {
      expect(resolveSetupSteps(facts).steps.map((step) => step.id)).toEqual(['power', 'devices', 'hardCap', 'prices']);
    }
  });

  it('distinguishes an unread price setup from one the devices do not use', () => {
    const path = resolveSetupSteps({ ...configuredAndSimulating, prices: { state: 'unread' } });
    expect(path.doneCount).toBe(3);
    expect(resolveSetupPath({ ...configuredAndSimulating, prices: { state: 'unread' } })).toEqual({ state: 'complete' });
    expect(path.steps[3]).toMatchObject({ status: 'unchecked', detail: 'Price settings could not be read. Check Electricity prices.' });
    expect(resolveSetupSteps(configuredAndSimulating).steps[3].detail).toBe('Not needed for your devices');
  });

  it('moves the next step past whatever is already done, in any order', () => {
    // Devices chosen before the meter is connected: the meter still leads.
    expect(statuses({ ...freshInstall, actionableDeviceCount: 2 })).toEqual(['power:next', 'devices:done', 'hardCap:done', 'prices:done']);
  });

  it('keeps the power step done once a reading has ever arrived', () => {
    // A meter that has since gone quiet is the no-readings banner's alert, not
    // a setup step to redo.
    expect(statuses({ ...freshInstall, power: { state: 'received' } })?.[0]).toBe('power:done');
  });

  it('states the devices as a fact and never tells the owner to turn Limit on', () => {
    // Devices that cannot be limited, or that the owner chose not to limit, are
    // a finished choice.
    expect(detailOf(freshInstall, 'devices')).toBe('Choose one device to start');
    expect(detailOf({ ...priceOnlyOwner, power: NEVER }, 'devices')).toBe('2 devices managed');
    expect(detailOf({ ...configuredAndSimulating, power: NEVER }, 'devices')).toBe('1 device PELS may limit');
  });

  it('says simulation is on while the path is open, and nothing once PELS is live', () => {
    expect(pathOf(freshInstall)?.simulating).toBe(true);
    expect(pathOf({ ...freshInstall, simulating: false })?.simulating).toBe(false);
  });

  it('closes on a configured home that is still simulating', () => {
    // Simulation is not a step: the simulation banner speaks for this home, and
    // a card that waited for go-live would sit on its Overview for weeks.
    expect(resolveSetupPath(configuredAndSimulating)).toEqual({ state: 'complete' });
  });

  it('comes back when a returning owner unmanages their last device', () => {
    const resolved = resolveSetupPath({
      ...configuredAndSimulating, actionableDeviceCount: 0, limitableDeviceCount: 0, simulating: false,
    });
    expect(resolved.state === 'open'
      ? resolved.path.steps.map((step) => `${step.id}:${step.status}`)
      : []).toEqual(['power:done', 'devices:next', 'hardCap:later', 'prices:later']);
    expect(isSetupStepOpen(resolved, 'devices')).toBe(true);
    expect(isSetupStepOpen(resolved, 'power')).toBe(false);
    expect(isSetupStepOpen({ state: 'complete' }, 'devices')).toBe(false);
  });
});
