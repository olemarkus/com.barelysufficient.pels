import { act } from 'preact/test-utils';

const callApi = vi.fn();
vi.mock('../src/ui/homey.ts', () => ({ callApi: (...args: unknown[]) => callApi(...args) }));
const { mountDeyeDischargeHold } = await import('../src/ui/deyeDischargeHold.tsx');

test('renders nothing when the Deye hold is not offered', async () => {
  document.body.innerHTML = '<div id="deye-discharge-hold-root"></div>';
  callApi.mockResolvedValueOnce({ connection: 'none', enabled: false, offered: false, state: 'disabled' });
  await act(async () => mountDeyeDischargeHold());
  await vi.waitFor(() => expect(callApi).toHaveBeenCalledTimes(1));
  await act(async () => {});
  expect(document.getElementById('deye-discharge-hold-root')?.innerHTML).toBe('');
});

test('shows the saved limit and requires confirmation to acknowledge manual Deye recovery', async () => {
  document.body.innerHTML = '<div id="deye-discharge-hold-root"></div>';
  callApi.mockResolvedValueOnce({
    connection: 'connected', region: 'eu', enabled: true, offered: true, state: 'recovery_required', originalLimitA: 60, orderId: '123',
    deviceSn: 'example-inverter',
  }).mockResolvedValueOnce({ connection: 'none', enabled: false, offered: true, state: 'disabled' });

  await act(async () => mountDeyeDischargeHold());
  const root = document.getElementById('deye-discharge-hold-root');
  await vi.waitFor(() => expect(root?.querySelector('summary')?.textContent).toContain('Check discharge limit'));
  expect(root?.textContent).toContain('60 A');
  expect(root?.textContent).toContain('123');
  const button = [...(root?.querySelectorAll<HTMLElement & { disabled: boolean }>('md-filled-button') ?? [])]
    .find((node) => node.textContent === 'Verify restored limit');
  const checkbox = root?.querySelector<HTMLElement & { checked: boolean }>('md-checkbox');
  if (!button || !checkbox) throw new Error('Missing Deye recovery controls');
  expect(button.disabled).toBe(true);

  await act(async () => {
    checkbox.checked = true;
    checkbox.dispatchEvent(new Event('change'));
  });
  expect(button.disabled).toBe(false);
  await act(async () => button.click());
  expect(callApi).toHaveBeenLastCalledWith('POST', '/ui_charging_access/check?provider=deye', {
    provider: 'deye', action: 'acknowledge', confirmedOrderSettled: true,
  });
});

test.each([
  { region: undefined },
  { deviceSn: undefined },
  { originalLimitA: undefined },
  { originalLimitA: 0 },
  { orderId: 42 },
  { connection: 'none', enabled: false, state: 'disabled' },
])('rejects a malformed recovery status (%j)', async (malformed) => {
  document.body.innerHTML = '<div id="deye-discharge-hold-root"></div>';
  callApi.mockResolvedValueOnce({
    connection: 'connected', enabled: true, offered: true, state: 'ready',
    region: 'eu', deviceSn: 'example-inverter',
  }).mockResolvedValueOnce({
    connection: 'connected', enabled: true, offered: true, state: 'recovery_required',
    region: 'eu', deviceSn: 'example-inverter', originalLimitA: 60, ...malformed,
  });
  await act(async () => mountDeyeDischargeHold());
  const root = document.getElementById('deye-discharge-hold-root');
  await vi.waitFor(() => expect(root?.textContent).toContain('Connected.'));
  const refresh = [...(root?.querySelectorAll<HTMLElement>('md-outlined-button') ?? [])]
    .find(node => node.textContent === 'Refresh status');
  if (!refresh) throw new Error('Missing refresh button');
  await act(async () => refresh.click());
  await vi.waitFor(() => expect(root?.textContent).toContain('Could not load Deye battery status.'));
  expect(root?.textContent).not.toContain('Verify restored limit');
});
