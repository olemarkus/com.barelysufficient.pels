import { describe, expect, it } from 'vitest';
import {
  shouldDropAfterControlState,
  type ManagedFilterDecision,
} from '../../lib/device/transport/managerManagedFilter';

// A home battery is a FORCE-MANAGED observe-only device (no on/off control, so
// `currentOn` is undefined). It must be KEPT in the runtime snapshot but DROPPED from
// the settings-UI device picker, so it renders exactly once in the settings UI (the
// managed list), never twice.
const managedDecision: ManagedFilterDecision = { filterActive: true, isManaged: true };

describe('shouldDropAfterControlState — home battery', () => {
  it('KEEPS a battery on the runtime path despite undefined currentOn', () => {
    expect(shouldDropAfterControlState('runtime', managedDecision, undefined, 'battery')).toBe(false);
  });

  it('DROPS a battery from the ui_picker (its "manage" toggle is a no-op)', () => {
    expect(shouldDropAfterControlState('ui_picker', managedDecision, undefined, 'battery')).toBe(true);
  });

  it('still drops a NON-battery with undefined currentOn on the runtime path (unchanged)', () => {
    expect(shouldDropAfterControlState(
      'runtime',
      { filterActive: true, isManaged: true },
      undefined,
      'heater',
    )).toBe(true);
  });
});
