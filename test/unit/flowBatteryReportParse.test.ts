import { parseFlowBatteryReports } from '../../lib/device/transport/flowBatteryReport';

const report = (value: unknown, fields: Record<string, unknown> = {}) => (
  { measure_battery: { value, reportedAt: 5, source: 'flow', ...fields } }
);

describe('parseFlowBatteryReports', () => {
  it('keeps dated percentages from 0 to 100', () => {
    expect(parseFlowBatteryReports({ empty: report(0), full: report(100) })).toEqual({
      empty: { percent: 0, reportedAt: 5 },
      full: { percent: 100, reportedAt: 5 },
    });
  });

  it.each([
    ['a percentage above 100', report(101)],
    ['a negative percentage', report(-1)],
    ['a value that is no number', report('42')],
    ['a report without a date', report(42, { reportedAt: 0 })],
    ['a report from another source', report(42, { source: 'native' })],
    ['a device entry that is no record', 'nope'],
    ['a device entry without a battery level', { onoff: { value: true, reportedAt: 5, source: 'flow' } }],
  ])('leaves out %s', (_label, entry) => {
    expect(parseFlowBatteryReports({ charger: entry, other: report(42) })).toEqual({
      other: { percent: 42, reportedAt: 5 },
    });
  });
});
