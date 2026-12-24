import { describe, expect, it, vi } from 'vitest';
import { SolarForecastDiagnostics } from '../../lib/diagnostics/solarForecastDiagnostics';
import type { SolarForecastDayRead } from '../../lib/solar/homeyEnergySolarForecast';
import { IN_MEMORY_DATABASE, openUserdataDatabase } from '../../lib/store/userdataDatabase';
import type { PvGenerationHistory } from '../../packages/shared-domain/src/solar/pvGenerationHistory';

const HOUR = 3_600_000;
const EVENING = Date.parse('2026-10-24T18:00:00Z');
const DAY_START = Date.parse('2026-10-24T22:00:00Z');
const DAY_END = Date.parse('2026-10-25T23:00:00Z');
const daylight = DAY_START + 12 * HOUR;
const measuredZero = daylight + HOUR;
const outage = daylight + 2 * HOUR;
const tainted = daylight + 3 * HOUR;
const point = (at: number, watts: number) => ({ t: new Date(at).toISOString(), watts });

describe('solar forecast diagnostics', () => {
  it('keeps independent evening captures across a restart and matches a DST day by UTC hour', async () => {
    const db = openUserdataDatabase(IN_MEMORY_DATABASE);
    try {
      let now = EVENING;
      const readLearned = vi.fn((hours: readonly number[]) => hours
        .map((hourStartMs) => ({ hourStartMs, generationKwh: 2 })));
      const fetchHomey = vi.fn<(date: string) => Promise<SolarForecastDayRead>>()
        .mockResolvedValueOnce({ kind: 'failed' })
        .mockResolvedValueOnce({ kind: 'resolved', body: { points: [
          point(DAY_START - HOUR, 5000), point(daylight, 3000), point(measuredZero, 0), point(outage, 1000),
        ] } });
      const generation: PvGenerationHistory = {
        lastSampleMs: DAY_END,
        hourly: {
          [daylight]: { kwh: 1.5, coveredMs: HOUR, netMs: HOUR },
          [measuredZero]: { kwh: 0, coveredMs: HOUR },
          [outage]: { kwh: 1, coveredMs: HOUR / 2 },
          [tainted]: { kwh: 1, coveredMs: HOUR },
        },
        taintedHourStarts: { [tainted]: true },
      };
      const inputs = {
        enabled: () => true,
        canReadHomey: () => true,
        hasGenerationHistory: () => true,
        now: () => now,
        timeZone: () => 'Europe/Oslo',
        readLearned,
        fetchHomey,
        readGeneration: () => generation,
      };
      const first = new SolarForecastDiagnostics(db, inputs);
      await first.captureEvening();
      expect(readLearned.mock.calls[0]?.[0]).toHaveLength(25);
      first.stop();

      const restarted = new SolarForecastDiagnostics(db, inputs);
      now += HOUR;
      await restarted.captureEvening();
      await restarted.captureEvening();
      expect(readLearned).toHaveBeenCalledTimes(1);
      expect(fetchHomey.mock.calls).toEqual([['2026-10-25'], ['2026-10-25']]);
      expect(restarted.readDaily(DAY_START, DAY_END - 1)).toBeUndefined();
      expect(restarted.readDaily(DAY_END, DAY_END + HOUR)).toBeUndefined();
      expect(restarted.readDaily(DAY_START, DAY_END)?.values.days).toEqual([
        expect.objectContaining({
          date: '2026-10-25',
          learned: {
            capturedAtMs: EVENING, matchedHours: 2, matchedActualKwh: 1.5, matchedForecastKwh: 4,
            matchedMeanAbsoluteErrorKwh: 1.25, dayErrorKwh: null,
          },
          homeyEnergy: {
            capturedAtMs: EVENING + HOUR, matchedHours: 2, matchedActualKwh: 1.5, matchedForecastKwh: 3,
            matchedMeanAbsoluteErrorKwh: 0.75, dayErrorKwh: null,
          },
          hours: expect.arrayContaining([
            { hourStartMs: daylight, actualKwh: 1.5, actualCoverageMs: HOUR, netEvidence: 'suspect',
              learnedKwh: 2, homeyEnergyKwh: 3 },
            expect.objectContaining({ hourStartMs: measuredZero, actualKwh: 0, homeyEnergyKwh: 0 }),
            expect.objectContaining({ hourStartMs: outage, actualKwh: null, homeyEnergyKwh: 1 }),
            expect.objectContaining({ hourStartMs: tainted, actualKwh: null, homeyEnergyKwh: null }),
          ]),
        }),
      ]);
    } finally {
      db.close();
    }
  });

  it('reports the signed daily error for a complete Homey-only forecast and measured day', async () => {
    const db = openUserdataDatabase(IN_MEMORY_DATABASE);
    try {
      const hours = Array.from({ length: 25 }, (_, index) => DAY_START + index * HOUR);
      const diagnostics = new SolarForecastDiagnostics(db, {
        enabled: () => true,
        canReadHomey: () => true,
        hasGenerationHistory: () => false,
        now: () => EVENING,
        timeZone: () => 'Europe/Oslo',
        readLearned: () => [],
        fetchHomey: async () => ({
          kind: 'resolved',
          body: { points: hours.map((at) => point(at, at === daylight ? 2000 : 0)) },
        }),
        readGeneration: () => ({
          lastSampleMs: DAY_END,
          hourly: Object.fromEntries(hours.map((at) => [at, { kwh: at === daylight ? 3 : 0, coveredMs: HOUR }])),
        }),
      });

      await diagnostics.captureEvening();
      expect(diagnostics.readDaily(DAY_START, DAY_END)?.values.days).toMatchObject([{
        learned: null,
        homeyEnergy: { matchedHours: 25, matchedMeanAbsoluteErrorKwh: 1 / 25, dayErrorKwh: -1 },
      }]);
    } finally {
      db.close();
    }
  });

  it('expires retained days while diagnostics are off and omits the section after shutdown', async () => {
    const db = openUserdataDatabase(IN_MEMORY_DATABASE);
    try {
      let enabled = true;
      let now = EVENING;
      const inputs = {
        enabled: () => enabled,
        canReadHomey: () => false,
        hasGenerationHistory: () => true,
        now: () => now,
        timeZone: () => 'Europe/Oslo',
        readLearned: () => [{ hourStartMs: daylight, generationKwh: 2 }],
        fetchHomey: async (): Promise<SolarForecastDayRead> => ({ kind: 'unavailable' }),
        readGeneration: () => ({ hourly: {} }),
      };
      const diagnostics = new SolarForecastDiagnostics(db, inputs);
      await diagnostics.captureEvening();
      expect(diagnostics.readDaily(DAY_START, DAY_END)).toBeDefined();
      diagnostics.stop();
      expect(diagnostics.readDaily(DAY_START, DAY_END)).toBeUndefined();

      const restarted = new SolarForecastDiagnostics(db, inputs);
      enabled = false;
      now += 8 * 24 * HOUR;
      await restarted.captureEvening();
      enabled = true;
      expect(restarted.readDaily(DAY_START, DAY_END)).toBeUndefined();
    } finally {
      db.close();
    }
  });

  it('skips daytime and discards a Homey capture if consent is withdrawn during the read', async () => {
    const db = openUserdataDatabase(IN_MEMORY_DATABASE);
    try {
      let enabled = false;
      let now = EVENING;
      const fetchHomey = vi.fn(async (): Promise<SolarForecastDayRead> => {
        enabled = false;
        return { kind: 'resolved', body: { points: [point(daylight, 3000)] } };
      });
      const diagnostics = new SolarForecastDiagnostics(db, {
        enabled: () => enabled,
        canReadHomey: () => true,
        hasGenerationHistory: () => false,
        now: () => now,
        timeZone: () => 'Europe/Oslo',
        readLearned: () => [],
        fetchHomey,
        readGeneration: () => ({ hourly: {} }),
      });

      await diagnostics.captureEvening();
      enabled = true;
      now -= HOUR;
      await diagnostics.captureEvening();
      expect(fetchHomey).not.toHaveBeenCalled();
      now = EVENING;
      await diagnostics.captureEvening();
      expect(fetchHomey).toHaveBeenCalledOnce();
      enabled = true;
      expect(diagnostics.readDaily(DAY_START, DAY_END)).toBeUndefined();
    } finally {
      db.close();
    }
  });
});
