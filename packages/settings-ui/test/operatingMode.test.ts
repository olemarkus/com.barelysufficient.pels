import type { PlanSnapshot } from '../src/ui/planTypes.ts';

const { callApi } = vi.hoisted(() => ({ callApi: vi.fn() }));
vi.mock('../src/ui/homey.ts', () => ({ callApi }));
import { acceptOperatingMode, isCurrentMainPlan, parseOperatingMode, saveOperatingMode } from '../src/ui/operatingMode.ts';

const supported = { mode: 'metered' as const, generation: 0 };
const elected = { mode: 'price_only' as const, generation: 1 };

beforeEach(() => { callApi.mockReset(); acceptOperatingMode(null); });

it('requires a vouched-for operating mode and generation before a change', () => {
  expect(parseOperatingMode({ configDegraded: false, operatingMode: elected })).toEqual(elected);
  expect(parseOperatingMode({ configDegraded: true, operatingMode: elected })).toBeNull();
  expect(parseOperatingMode({ configDegraded: false, operatingMode: { ...elected, generation: -1 } })).toBeNull();
  expect(parseOperatingMode({ configDegraded: false })).toBeNull();
});

it('refuses a stale review before writing, and keeps the reviewed generation in the command', async () => {
  callApi.mockResolvedValueOnce({ configDegraded: false, operatingMode: elected });
  await expect(saveOperatingMode(supported, 'price_only')).rejects.toThrow('Review your settings');
  expect(callApi).toHaveBeenCalledTimes(1);
  callApi.mockResolvedValueOnce({ configDegraded: false, operatingMode: supported }).mockResolvedValueOnce({ ok: true });
  await saveOperatingMode(supported, 'price_only');
  expect(callApi).toHaveBeenLastCalledWith('POST', '/ui_homes_save', {
    op: 'set_operating_mode', mode: 'price_only', expectedGeneration: 0,
  });
});

it('gives an actionable explanation when switching to metered control requires a reading', async () => {
  callApi.mockResolvedValueOnce({ configDegraded: false, operatingMode: elected })
    .mockResolvedValueOnce({ ok: false, reason: 'fresh_meter_required' });
  await expect(saveOperatingMode(elected, 'metered')).rejects.toThrow('current reading');
});

it.each([
  ['solar_control_active', 'solar control to release it'],
  ['metered_load_limited', 'Wait for it to resume'],
  ['metered_command_pending', 'Wait for it to finish'],
  ['live_metered_plan_required', 'fresh whole-home reading'],
])('explains why measured control cannot end yet for %s', async (reason, expected) => {
  callApi.mockResolvedValueOnce({ configDegraded: false, operatingMode: supported })
    .mockResolvedValueOnce({ ok: false, reason });
  await expect(saveOperatingMode(supported, 'price_only')).rejects.toThrow(expected);
});

it('excludes delayed metered and price-only decisions after a change', () => {
  const plan = (meta: unknown) => ({ meta }) as PlanSnapshot;
  acceptOperatingMode(elected);
  expect(isCurrentMainPlan(plan({ operatingMode: 'price_only', generation: 1 }))).toBe(true);
  expect(isCurrentMainPlan(plan({ powerIsMeasured: true }))).toBe(false);
  acceptOperatingMode({ mode: 'metered', generation: 2 });
  expect(isCurrentMainPlan(plan({ operatingMode: 'price_only', generation: 1 }))).toBe(false);
});
