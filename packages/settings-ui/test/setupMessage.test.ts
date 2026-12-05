const callApi = vi.fn();
const getSetting = vi.fn();
const setSetting = vi.fn();
const showToast = vi.fn().mockResolvedValue(undefined);

vi.mock('../src/ui/homey.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/ui/homey.ts')>()),
  callApi: (...args: unknown[]) => callApi(...args),
  getSetting: (...args: unknown[]) => getSetting(...args),
  getSettingFresh: (...args: unknown[]) => getSetting(...args),
  setSetting: (...args: unknown[]) => setSetting(...args),
}));
vi.mock('../src/ui/toast.ts', () => ({
  showToast: (...args: unknown[]) => showToast(...args),
}));
vi.mock('../src/ui/logging.ts', () => ({
  logSettingsError: vi.fn().mockResolvedValue(undefined),
}));

const dialog = () => document.querySelector<HTMLElement>('.setup-message-dialog');
const action = (name: string) => document.querySelector<HTMLElement>(`[data-setup-message-action="${name}"]`)!;
const flush = async () => {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
};

const prepared = (availability = 'available') => ({
  ok: true,
  report: {
    document: { id: 'r1', request: {}, subjectName: 'PELS' },
    message: '',
    expiresAtMs: 0,
    availability,
    submission: { state: 'draft' },
  },
});
const submitted = (state: string) => ({ ...prepared(), report: { ...prepared().report, submission: { state } } });

const type = async (text: string) => {
  const field = document.querySelector<HTMLElement & { value: string }>('[data-setup-message-field="text"]')!;
  field.value = text;
  field.dispatchEvent(new Event('input', { bubbles: true }));
  await flush();
};

describe('first-run message to the developer', () => {
  afterEach(() => vi.restoreAllMocks());
  beforeEach(() => {
    // jsdom has no native dialog.showModal; the test follows the mounted dialog instead.
    vi.spyOn(customElements.get('md-dialog')!.prototype, 'show').mockResolvedValue(undefined);
    vi.resetModules();
    document.body.innerHTML = '';
    callApi.mockReset();
    setSetting.mockReset().mockResolvedValue(undefined);
    getSetting.mockReset().mockResolvedValue(true);
    showToast.mockClear();
  });

  const open = async (country: string) => {
    const facts = await import('../src/ui/setupPathFacts.ts');
    const message = await import('../src/ui/setupMessage.ts');
    message.initSetupMessage();
    facts.publishSetupMarket({ state: 'resolved', country });
    await flush();
  };

  it('asks a new install outside Norway and closes only on Skip', async () => {
    await open('SE');
    expect(dialog()).not.toBeNull();

    const cancel = new Event('cancel', { cancelable: true });
    dialog()!.dispatchEvent(cancel);
    expect(cancel.defaultPrevented).toBe(true);
    expect(dialog()).not.toBeNull();

    action('skip').click();
    await flush();
    expect(setSetting).toHaveBeenCalledWith('setup_message_pending', false);
    expect(dialog()).toBeNull();
    expect(callApi).not.toHaveBeenCalled();
  });

  it('does not ask in Norway, before the market is known, or once answered', async () => {
    await open('NO');
    expect(dialog()).toBeNull();

    vi.resetModules();
    const message = await import('../src/ui/setupMessage.ts');
    message.initSetupMessage();
    await flush();
    expect(dialog()).toBeNull();

    vi.resetModules();
    getSetting.mockResolvedValue(false);
    await open('NL');
    expect(dialog()).toBeNull();
  });

  it('sends the line as an app report and clears the question', async () => {
    callApi.mockResolvedValueOnce(prepared()).mockResolvedValueOnce(submitted('sent'));
    await open('NL');
    await type('  Run the heat pump on solar  ');
    action('send').click();
    await flush();

    expect(callApi).toHaveBeenNthCalledWith(1, 'POST', '/support-report/prepare', expect.objectContaining({
      subject: { kind: 'app', homeId: 'main' },
      problem: 'Setup message: Run the heat pump on solar',
      expected: '',
    }));
    expect(callApi).toHaveBeenNthCalledWith(2, 'POST', '/support-report/r1/send', { consent: true });
    expect(setSetting).toHaveBeenCalledWith('setup_message_pending', false);
    expect(dialog()).toBeNull();
    expect(showToast).toHaveBeenCalledWith(expect.stringContaining('sent'), 'ok');
  });

  it('keeps asking when Homey cannot take the report', async () => {
    callApi.mockResolvedValueOnce(prepared('app_store_required'));
    await open('BE');
    await type('Keep my quarter-hour peak down');
    action('send').click();
    await flush();

    expect(callApi).toHaveBeenCalledTimes(1);
    // Cleared before the report went out, restored once Homey refused it.
    expect(setSetting.mock.calls).toEqual([['setup_message_pending', false], ['setup_message_pending', true]]);
    expect(dialog()?.querySelector('[role="alert"]')?.textContent).toContain('App Store');
  });

  it('sends nothing until the answer is saved', async () => {
    setSetting.mockRejectedValueOnce(new Error('offline'));
    await open('NL');
    await type('Use my solar for the car');
    action('send').click();
    await flush();

    expect(callApi).not.toHaveBeenCalled();
    expect(dialog()?.querySelector('[role="alert"]')?.textContent).toContain('Could not send');
  });

  it('closes when another settings page answers', async () => {
    const message = await import('../src/ui/setupMessage.ts');
    await open('NL');
    expect(dialog()).not.toBeNull();

    getSetting.mockResolvedValue(false);
    message.reloadSetupMessageIfChanged('setup_message_pending');
    await flush();
    expect(dialog()).toBeNull();
  });

  it('does not offer a second copy of a report Homey may have delivered', async () => {
    callApi.mockResolvedValueOnce(prepared()).mockRejectedValueOnce(new Error('timeout'));
    await open('DE');
    await type('Charge the car when prices are low');
    action('send').click();
    await flush();

    expect(dialog()).toBeNull();
    expect(setSetting).toHaveBeenCalledWith('setup_message_pending', false);
    expect(showToast).toHaveBeenCalledWith(expect.any(String), 'warn');
  });
});
