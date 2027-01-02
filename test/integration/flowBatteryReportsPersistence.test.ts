import { mockHomeyInstance, resetMockHomey } from '../mocks/homey';
import { FlowBatteryReports } from '../../lib/device/flowBatteryReports';
import { FLOW_REPORTED_DEVICE_CAPABILITIES } from '../../lib/utils/settingsKeys';

const REPORTED_AT = 1_700_000_000_000;
const stored = (percent: number, reportedAt = REPORTED_AT) => (
  { measure_battery: { value: percent, reportedAt, source: 'flow' } }
);

describe('Flow battery report persistence', () => {
  const { settings } = mockHomeyInstance;
  const buildReports = () => new FlowBatteryReports(settings);

  beforeEach(() => {
    resetMockHomey();
    settings.set('unrelated_key', true);
  });

  afterEach(() => { vi.restoreAllMocks(); });

  it('holds nothing when nothing was ever reported, and writes nothing', () => {
    const set = vi.spyOn(settings, 'set');
    expect(buildReports().lastReport('charger')).toBeUndefined();
    expect(set).not.toHaveBeenCalled();
  });

  it('reads a report back after a restart', () => {
    buildReports().report('charger', 42, REPORTED_AT);
    expect(settings.get(FLOW_REPORTED_DEVICE_CAPABILITIES)).toEqual({ charger: stored(42) });
    expect(buildReports().lastReport('charger')).toEqual({ percent: 42, reportedAt: REPORTED_AT });
  });

  it('never dates a report before the one it replaces', () => {
    const reports = buildReports();
    reports.report('charger', 42, REPORTED_AT);
    expect(reports.report('charger', 43, REPORTED_AT - 1_000)).toEqual({ percent: 43, reportedAt: REPORTED_AT });
  });

  it('takes a report in when it cannot be saved', () => {
    const reports = buildReports();
    vi.spyOn(settings, 'set').mockImplementation(() => { throw new Error('SDK unavailable'); });
    reports.report('charger', 42, REPORTED_AT);
    expect(reports.lastReport('charger')).toEqual({ percent: 42, reportedAt: REPORTED_AT });
  });

  it.each([
    ['a listed key reads as null', () => (
      vi.spyOn(settings, 'get').mockReturnValue(null)
    )],
    ['a listed key reads as something else', () => (
      vi.spyOn(settings, 'get').mockReturnValue('bad read')
    )],
    ['the read fails', () => (
      vi.spyOn(settings, 'get').mockImplementation(() => { throw new Error('SDK unavailable'); })
    )],
  ])('keeps the stored reports when %s, and takes them in once it reads', (_label, breakRead) => {
    settings.set(FLOW_REPORTED_DEVICE_CAPABILITIES, { charger: stored(42), other: stored(70) });
    const reports = buildReports();
    const broken = breakRead();

    expect(reports.lastReport('charger')).toBeUndefined();
    reports.report('charger', 43, REPORTED_AT + 1_000);
    broken.mockRestore();
    expect(settings.get(FLOW_REPORTED_DEVICE_CAPABILITIES)).toEqual({ charger: stored(42), other: stored(70) });

    expect(reports.lastReport('charger')).toEqual({ percent: 43, reportedAt: REPORTED_AT + 1_000 });
    expect(reports.lastReport('other')).toEqual({ percent: 70, reportedAt: REPORTED_AT });
    reports.report('charger', 44, REPORTED_AT + 2_000);
    expect(settings.get(FLOW_REPORTED_DEVICE_CAPABILITIES)).toEqual({
      charger: stored(44, REPORTED_AT + 2_000), other: stored(70),
    });
  });
});
