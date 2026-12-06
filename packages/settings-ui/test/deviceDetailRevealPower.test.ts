// A power recommendation opens the device on its Power section, expanded,
// rather than on Setup.
describe('revealing the Power section', () => {
  beforeEach(() => {
    vi.resetModules();
    document.body.innerHTML = `
      <details id="device-detail-setup-disclosure"><summary></summary></details>
      <section class="detail-section" id="device-detail-shedding-section">
        <details class="settings-collapse detail-collapse" id="device-detail-shedding-disclosure">
          <summary></summary>
          <div class="md-field-row" id="device-detail-power-source"></div>
        </details>
      </section>
    `;
    Element.prototype.scrollIntoView = vi.fn();
  });

  it('expands the Power section, not Setup', async () => {
    const { revealDeviceDetailFocus } = await import('../src/ui/deviceDetail/startPolicy.ts');

    revealDeviceDetailFocus('power');

    const power = document.getElementById('device-detail-shedding-disclosure') as HTMLDetailsElement;
    const setup = document.getElementById('device-detail-setup-disclosure') as HTMLDetailsElement;
    expect(power.open).toBe(true);
    expect(setup.open).toBe(false);
  });
});
