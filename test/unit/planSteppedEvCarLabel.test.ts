import { resolveSteppedEvExceptionLabel } from '../../packages/shared-domain/src/evChargingStateLabel';

/**
 * The card must not assert a cause it cannot observe. Matrix of record:
 * `notes/ev-charger-state-copy.md`.
 *
 * `currentState` reports whether current is on offer: `off` when the
 * binary command is off or the reported step is 0 W. `on` is the precondition
 * for anything being able to wait on the car.
 */

type EvCard = Parameters<typeof resolveSteppedEvExceptionLabel>[0];

const card = (overrides: Partial<EvCard> = {}): EvCard => ({
  isEvCharger: true,
  evChargingState: 'plugged_in',
  currentState: 'on',
  ...overrides,
});

describe('EV card label for a session that names its own holdout', () => {
  it.each(['on', 'off'] as const)('states a finished session whatever the switch reads (%s)', (currentState) => {
    expect(resolveSteppedEvExceptionLabel(card({ evChargingState: 'plugged_in_finished', currentState })))
      .toBe('Charging finished');
  });

  it('states a session the charger has not started, with or without a car', () => {
    expect(resolveSteppedEvExceptionLabel(card({ evChargingState: 'plugged_in_waiting_for_charger' })))
      .toBe('Waiting for charger');
    expect(resolveSteppedEvExceptionLabel(card({
      evChargingState: 'plugged_in_waiting_for_charger', carChargingState: 'plugged_in',
    }))).toBe('Waiting for charger');
  });

  it('reads a session that waits for a start as the idle plug it is', () => {
    expect(resolveSteppedEvExceptionLabel(card({ evChargingState: 'plugged_in_awaiting_start' })))
      .toBe('Waiting for car');
    expect(resolveSteppedEvExceptionLabel(card({ evChargingState: 'plugged_in_awaiting_start', currentState: 'off' })))
      .toBe('Not charging');
  });

  it('keeps naming the car when its own plug reads finished', () => {
    expect(resolveSteppedEvExceptionLabel(card({ carChargingState: 'plugged_in_finished' })))
      .toBe('Waiting for car');
  });
});

describe('EV card label with an associated car', () => {
  it('names the car as the holdout when the charger is on and no car is associated', () => {
    // The charger was told to charge and no current flows. With no car to ask,
    // that is still the strongest available statement; the association upgrades
    // the GRADE of the claim from inference to observation.
    expect(resolveSteppedEvExceptionLabel(card())).toBe('Waiting for car');
  });

  it('names the car as the holdout when the car itself says it is not charging', () => {
    expect(resolveSteppedEvExceptionLabel(card({ carChargingState: 'plugged_in' })))
      .toBe('Waiting for car');
    expect(resolveSteppedEvExceptionLabel(card({ carChargingState: 'plugged_in_paused' })))
      .toBe('Waiting for car');
  });

  it('reports a contradiction rather than picking a side', () => {
    // Both observe the same plug: the charger sees no current, the car believes
    // it is charging. A lagging car app or a wrong association — either way it
    // is a fault, and smoothing it over hides it.
    expect(resolveSteppedEvExceptionLabel(card({ carChargingState: 'plugged_in_charging' })))
      .toBe('Car and charger disagree');
  });

  it('falls back to the plain fact when the car says it is not plugged in', () => {
    // The association is suspect; claiming the car is the holdout would compound
    // one wrong inference with another.
    expect(resolveSteppedEvExceptionLabel(card({ carChargingState: 'plugged_out' })))
      .toBe('Not charging');
  });

  it('reports a contradiction when the charger halted but the car says charging', () => {
    expect(resolveSteppedEvExceptionLabel(card({
      evChargingState: 'plugged_in_paused', carChargingState: 'plugged_in_charging',
    }))).toBe('Car and charger disagree');
  });

  it('keeps a paused charger neutral while the car lags behind an off command', () => {
    expect(resolveSteppedEvExceptionLabel(card({
      currentState: 'off',
      evChargingState: 'plugged_in_paused',
      carChargingState: 'plugged_in_charging',
    }))).toBe('Paused');
  });

  it('attributes a pause to the car when both agree on it', () => {
    expect(resolveSteppedEvExceptionLabel(card({
      evChargingState: 'plugged_in_paused', carChargingState: 'plugged_in_paused',
    }))).toBe('Paused by the car');
  });

  it('does not blame the car for a pause PELS made', () => {
    // A car reports itself paused once the charger stops offering current, so
    // agreement on a pause names the car only while current is on offer.
    expect(resolveSteppedEvExceptionLabel(card({
      currentState: 'off', evChargingState: 'plugged_in_paused', carChargingState: 'plugged_in_paused',
    }))).toBe('Paused');
  });

  it('leaves a charger-side pause alone when the car is merely idle', () => {
    expect(resolveSteppedEvExceptionLabel(card({
      evChargingState: 'plugged_in_paused', carChargingState: 'plugged_in',
    }))).toBe('Paused');
  });

  it('blames nobody while the charger is switched off', () => {
    // Prod 2026-08-04, `Elbillader`: Power-limit control off, charger commanded
    // off, both charger and car plugged in and idle. The card read "Waiting for
    // car" off PELS's keep-path target step — a command PELS never sent. Nothing
    // waits on a car that has been offered no current.
    expect(resolveSteppedEvExceptionLabel(card({
      currentState: 'off', carChargingState: 'plugged_in',
    }))).toBe('Not charging');
  });

  it('does not call a switched-off charger a contradiction when the car lags behind', () => {
    // A car still reporting `plugged_in_charging` right after an off command is
    // the expected lag, not a fault — reporting it would print the contradiction
    // on every shed until the car app catches up.
    expect(resolveSteppedEvExceptionLabel(card({
      currentState: 'off', carChargingState: 'plugged_in_charging',
    }))).toBe('Not charging');
  });
});
