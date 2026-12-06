import type { PlanSnapshot } from '../src/ui/planTypes.ts';

const { callApi } = vi.hoisted(() => ({ callApi: vi.fn() }));
vi.mock('../src/ui/homey.ts', () => ({ callApi }));
import { acceptOperatingMode, isCurrentMainPlan, saveOperatingMode } from '../src/ui/operatingMode.ts';

import { readHomesEnvelope } from '../src/ui/homesEnvelope.ts';

const healthy = (operatingMode: unknown) => ({ homes: [], membershipByDeviceId: {}, configDegraded: false, operatingMode });
const supported = { mode: 'metered' as const, generation: 0 };
const elected = { mode: 'price_only' as const, generation: 1 };

beforeEach(() => { callApi.mockReset(); acceptOperatingMode(null); });

it('reads Main control independently of membership and revokes an unreadable mode', () => {
  expect(readHomesEnvelope(healthy(elected))?.mode).toEqual(elected);
  expect(readHomesEnvelope({ configDegraded: true, operatingMode: elected })).toEqual({
    mode: elected, roster: { status: 'unavailable' },
  });
  expect(readHomesEnvelope(healthy({ ...elected, generation: -1 }))?.mode).toBeNull();
  expect(readHomesEnvelope({ configDegraded: true })?.mode).toBeNull();
  expect(readHomesEnvelope(null)).toBeNull();
});

it.each([
  { ...healthy(elected), configDegraded: true },
  { ...healthy(elected), membershipByDeviceId: { heater: { homeId: 'unknown' } } },
])('refuses a mode change when membership cannot be verified', async (payload) => {
  callApi.mockResolvedValueOnce(payload);
  await expect(saveOperatingMode(elected, 'metered')).rejects.toThrow('could not be read');
  expect(callApi).toHaveBeenCalledTimes(1);
});

it('refuses a stale review before writing, and keeps the reviewed generation in the command', async () => {
  callApi.mockResolvedValueOnce(healthy(elected));
  await expect(saveOperatingMode(supported, 'price_only')).rejects.toThrow('Review your settings');
  expect(callApi).toHaveBeenCalledTimes(1);
  callApi.mockResolvedValueOnce(healthy(supported)).mockResolvedValueOnce({ ok: true });
  await saveOperatingMode(supported, 'price_only');
  expect(callApi).toHaveBeenLastCalledWith('POST', '/ui_homes_save', {
    op: 'set_operating_mode', mode: 'price_only', expectedGeneration: 0,
  });
});

it('gives an actionable explanation when switching to metered control requires a reading', async () => {
  callApi.mockResolvedValueOnce(healthy(elected))
    .mockResolvedValueOnce({ ok: false, reason: 'fresh_meter_required' });
  await expect(saveOperatingMode(elected, 'metered')).rejects.toThrow('current reading');
});

it.each([
  ['solar_control_active', 'solar control to release it'],
  ['metered_load_limited', 'Wait for it to resume'],
  ['metered_command_pending', 'Wait for it to finish'],
  ['live_metered_plan_required', 'fresh whole-home reading'],
])('explains why measured control cannot end yet for %s', async (reason, expected) => {
  callApi.mockResolvedValueOnce(healthy(supported))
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

it('shows no Main decision without an accepted mode, including legacy plans', () => {
  const plan = (meta: unknown) => ({ meta }) as PlanSnapshot;
  const legacy = plan({ powerIsMeasured: true });
  expect(isCurrentMainPlan(legacy)).toBe(false);
  expect(isCurrentMainPlan(plan({ operatingMode: 'metered', generation: 0 }))).toBe(false);
  expect(isCurrentMainPlan(plan({ operatingMode: 'price_only', generation: 1 }))).toBe(false);
  acceptOperatingMode(supported);
  expect(isCurrentMainPlan(legacy)).toBe(true);
  acceptOperatingMode({ ...supported, generation: 2 });
  expect(isCurrentMainPlan(legacy)).toBe(false);
});
