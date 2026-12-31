let limitsInForce: boolean | null = null;
vi.mock('../src/ui/setupPathFacts.ts', () => ({ readSetupLimitsInForce: () => limitsInForce }));

const { resolveBatteryManagedHint } = await import('../src/ui/deviceDetail/batterySection.ts');
const { state } = await import('../src/ui/state.ts');

describe('battery Managed hint', () => {
  beforeEach(() => {
    state.controllableMap = {};
  });

  it('names the limit while one is in force, or while the limits are still being read', () => {
    limitsInForce = true;
    expect(resolveBatteryManagedHint('battery'))
      .toBe('Lets PELS control charging and discharging to store spare solar and hold your limit.');
    limitsInForce = null;
    expect(resolveBatteryManagedHint('battery')).toContain('hold your limit');
  });

  it('names only the solar job with Power limits off: there is no limit to hold', () => {
    limitsInForce = false;
    expect(resolveBatteryManagedHint('battery'))
      .toBe('Lets PELS control charging to store spare solar in priority order.');
  });

  it('claims no control where the owner has not let PELS control the battery', () => {
    state.controllableMap = { battery: false };
    expect(resolveBatteryManagedHint('battery')).toBe('Shows its power and charge level on the Overview.');
  });
});
