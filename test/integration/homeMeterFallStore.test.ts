import { describe, expect, it } from 'vitest';
import { createHomeMeterFallRepository } from '../../lib/device/homeMeterFallStore';
import { IN_MEMORY_DATABASE, openUserdataDatabase } from '../../lib/store/userdataDatabase';
import { captureLogger } from '../utils/loggerCapture';

const rawRows = (db: ReturnType<typeof openUserdataDatabase>): Array<{ device_id: string; falls_json: string }> => (
  db.prepare('SELECT device_id, falls_json FROM device_home_meter_falls ORDER BY device_id').all() as Array<{
    device_id: string; falls_json: string;
  }>
);

describe('home meter fall store', () => {
  it('round-trips falls with and without the device reading', () => {
    const db = openUserdataDatabase(IN_MEMORY_DATABASE);
    const repository = createHomeMeterFallRepository(db);
    const falls = new Map([['heater', [{ atMs: 1, fallKw: 2.1, deviceDrawBeforeKw: 2 }, { atMs: 2, fallKw: 1.4 }]]]);
    repository.write(falls);
    expect(createHomeMeterFallRepository(db).read()).toEqual(falls);
  });

  it('drops rows of falls recorded under earlier rules, without calling it damage', () => {
    const capture = captureLogger('info', []);
    try {
      const db = openUserdataDatabase(IN_MEMORY_DATABASE);
      createHomeMeterFallRepository(db);
      db.prepare('INSERT INTO device_home_meter_falls (device_id, falls_json) VALUES (?, ?)')
        .run('heater', JSON.stringify([{ atMs: 1, fallKw: 3.6 }]));
      db.prepare('INSERT INTO device_home_meter_falls (device_id, falls_json) VALUES (?, ?)')
        .run('lagging', JSON.stringify({ version: 2, falls: [{ atMs: 1, fallKw: 3.1, deviceDrawBeforeKw: 0.8 }] }));
      expect(createHomeMeterFallRepository(db).read()).toEqual(new Map());
      expect(rawRows(db)).toEqual([]);
      expect(capture.findEvents('userdata_row_quarantined')).toHaveLength(0);
    } finally {
      capture.restore();
    }
  });
});
