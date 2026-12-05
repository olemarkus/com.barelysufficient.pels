const write = vi.hoisted(() => vi.fn<() => Promise<void>>());
vi.mock('../src/ui/priceConfigSettingsIo.ts', () => ({ writePriceOptimizationSettings: write }));
vi.mock('../src/ui/homey.ts', () => ({ invalidateApiCache: vi.fn() }));
vi.mock('../src/ui/recommendations.ts', () => ({ refreshAfterSetupRecommendations: vi.fn().mockResolvedValue(undefined) }));

describe('Price-based control default', () => {
  it('turns on a device with no saved entry at 3 degrees warmer in cheap hours and 1 cooler in expensive ones', async () => {
    write.mockResolvedValue(undefined);
    const { state } = await import('../src/ui/state.ts');
    const { saveDevicePriceEnabled } = await import('../src/ui/priceOptimization.ts');
    state.priceOptimizationSettings = {};
    await saveDevicePriceEnabled('heater', true);
    expect(state.priceOptimizationSettings.heater).toMatchObject({
      enabled: true, priceConfigured: true, cheapDelta: 3, expensiveDelta: -1,
    });
    expect(write).toHaveBeenCalledTimes(1);
  });
});
