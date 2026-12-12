import { detectNativeWiringConflicts } from '../../lib/device/nativeWiringConflictProbe';
import { FLOW_API_PATH, ADVANCED_FLOW_API_PATH, type FlowInventoryReader } from '../../lib/flowApi/readUserFlows';
import type { TargetDeviceSnapshot } from '../../packages/contracts/src/types';
import type { Logger as PinoLogger } from 'pino';

const hoiaxId = 'hoiax-1';
const targetPowerId = 'tp-1';
const easeeId = 'easee-1';
const easeeNativeWrites = ['target_charger_current', 'setDynamicChargerCurrent'];

const candidateDevice = (id: string, nativeWriteCapabilities: string[]): TargetDeviceSnapshot => ({
  id,
  name: id,
  nativeWriteCapabilities,
} as unknown as TargetDeviceSnapshot);

const silent = { info: () => {} };

const captureLog = () => {
  const events: Array<Record<string, unknown>> = [];
  const logger = { info: (e: Record<string, unknown>) => { events.push(e); } } as unknown as PinoLogger;
  return { logger, events };
};

const getReturning = (responses: Record<string, Record<string, unknown>>): FlowInventoryReader => ({
  get: async (path) => responses[path],
  readKeyed: async (path, visit) => {
    for (const [key, row] of Object.entries(responses[path])) visit(key, row);
    return 'keyed';
  },
});

const advancedWrite = (deviceId: string, capabilityId: string) => ({
  adv: { cards: { c1: { id: `homey:device:${deviceId}:${capabilityId}`, type: 'action' } } },
});

describe('detectNativeWiringConflicts', () => {
  it('reports both Easee and Høiax conflicts despite graph blocks in unrelated Flows', async () => {
    const result = await detectNativeWiringConflicts(
      getReturning({
        [FLOW_API_PATH]: {},
        [ADVANCED_FLOW_API_PATH]: {
          easee: {
            name: 'Elbillader',
            cards: { set: { type: 'action', id: `homey:device:${easeeId}:setDynamicChargerCurrent` } },
          },
          hoiax: {
            name: 'Water heater',
            cards: { set: { type: 'action', id: `homey:device:${hoiaxId}:max_power_3000` } },
          },
          unrelated: { cards: { start: { type: 'start' }, any: { type: 'any' }, note: { type: 'note' } } },
        },
      }),
      [
        candidateDevice(easeeId, easeeNativeWrites),
        candidateDevice(hoiaxId, ['max_power_3000', 'onoff']),
      ],
      silent,
    );
    expect(result).toMatchObject({
      status: 'ok', autoEnableDeviceIds: [],
      conflicts: [
        { deviceId: easeeId, conflictingCapabilities: ['setDynamicChargerCurrent'], flowName: 'Elbillader' },
        { deviceId: hoiaxId, conflictingCapabilities: ['max_power_3000'], flowName: 'Water heater' },
      ],
    });
  });

  it('auto-enables a Hoiax candidate with no conflicting Flow', async () => {
    const { logger, events } = captureLog();
    const result = await detectNativeWiringConflicts(
      getReturning({ [FLOW_API_PATH]: {}, [ADVANCED_FLOW_API_PATH]: {} }),
      [candidateDevice(hoiaxId, ['max_power_3000', 'onoff'])],
      logger,
    );

    expect(result).toMatchObject({
      status: 'ok', autoEnableDeviceIds: [hoiaxId], conflicts: [],
    });
    expect(events).toMatchObject([
      {
        event: 'flow_inventory_read',
        flat: { outcome: 'ok', bodyBytes: null, flowCount: 0, readMs: expect.any(Number) },
        advanced: { outcome: 'ok', bodyBytes: null, flowCount: 0, readMs: expect.any(Number) },
      },
      { event: 'flow_conflict_detection', outcome: 'ok', candidateCount: 1, conflictCount: 0, autoEnableCount: 1 },
    ]);
  });

  it('excludes a Hoiax device whose owned capability a Flow writes, and reports the conflict', async () => {
    const result = await detectNativeWiringConflicts(
      getReturning({ [FLOW_API_PATH]: {}, [ADVANCED_FLOW_API_PATH]: advancedWrite(hoiaxId, 'max_power_3000') }),
      [candidateDevice(hoiaxId, ['max_power_3000', 'onoff'])],
      silent,
    );
    expect(result).toMatchObject({
      status: 'ok',
      autoEnableDeviceIds: [],
      conflicts: [{ deviceId: hoiaxId, conflictingCapabilities: ['max_power_3000'] }],
    });
  });

  it('keeps auto-enabling when the Flow only writes a non-owned capability (bridge pattern)', async () => {
    const result = await detectNativeWiringConflicts(
      getReturning({
        [FLOW_API_PATH]: {},
        [ADVANCED_FLOW_API_PATH]: advancedWrite(hoiaxId, 'installation_current_control'),
      }),
      [candidateDevice(hoiaxId, ['max_power_3000', 'onoff'])],
      silent,
    );
    expect(result).toMatchObject({
      status: 'ok', autoEnableDeviceIds: [hoiaxId], conflicts: [],
    });
  });

  it('auto-enables an Easee charger with no Flow setting its current', async () => {
    const result = await detectNativeWiringConflicts(
      getReturning({ [FLOW_API_PATH]: {}, [ADVANCED_FLOW_API_PATH]: {} }),
      [candidateDevice(easeeId, easeeNativeWrites)],
      silent,
    );
    expect(result).toMatchObject({
      status: 'ok', autoEnableDeviceIds: [easeeId], conflicts: [],
    });
  });

  it('holds an Easee charger on the Flow when a Flow uses the app\'s dynamic current card', async () => {
    // The production bridge Flow: PELS' stepped-load trigger drives Easee's
    // "Set dynamic charger current" card, which is the same write as the
    // capability, so it is a conflict and names the Flow.
    const result = await detectNativeWiringConflicts(
      getReturning({
        [FLOW_API_PATH]: {},
        [ADVANCED_FLOW_API_PATH]: {
          adv: {
            name: 'Elbillader',
            cards: {
              trigger: { id: 'homey:app:com.barelysufficient.pels:desired_stepped_load_changed', type: 'trigger' },
              readback: { id: `homey:device:${easeeId}:target_charger_current_changed`, type: 'trigger' },
              set: { id: `homey:device:${easeeId}:setDynamicChargerCurrent`, type: 'action' },
              report: { id: 'homey:app:com.barelysufficient.pels:report_stepped_load_power', type: 'action' },
            },
          },
        },
      }),
      [candidateDevice(easeeId, easeeNativeWrites)],
      silent,
    );
    expect(result).toMatchObject({
      status: 'ok',
      autoEnableDeviceIds: [],
      conflicts: [{ deviceId: easeeId, conflictingCapabilities: ['setDynamicChargerCurrent'], flowName: 'Elbillader' }],
    });
  });

  it('does not auto-enable target_power steppers (already default-on, out of scope)', async () => {
    const result = await detectNativeWiringConflicts(
      getReturning({ [FLOW_API_PATH]: {}, [ADVANCED_FLOW_API_PATH]: {} }),
      [candidateDevice(targetPowerId, ['target_power'])],
      silent,
    );
    expect(result).toMatchObject({ status: 'ok', autoEnableDeviceIds: [], conflicts: [] });
  });

  it('does not surface a conflict for an always-on target_power device (no false banner)', async () => {
    // target_power is default-on with its toggle hidden, so a conflict there
    // must not be surfaced — the banner would otherwise claim control was
    // "left off" with a switch that does not exist.
    const result = await detectNativeWiringConflicts(
      getReturning({ [FLOW_API_PATH]: {}, [ADVANCED_FLOW_API_PATH]: advancedWrite(targetPowerId, 'target_power') }),
      [candidateDevice(targetPowerId, ['target_power'])],
      silent,
    );
    expect(result).toMatchObject({ status: 'ok', autoEnableDeviceIds: [], conflicts: [] });
  });

  it('returns unknown and no decisions when the flow read fails closed', async () => {
    const { logger, events } = captureLog();
    const result = await detectNativeWiringConflicts(
      {
        get: async () => { throw new Error('Unexpected buffered request'); },
        readKeyed: async () => { throw new Error('403 Forbidden'); },
      },
      [candidateDevice(hoiaxId, ['max_power_3000'])],
      logger,
    );
    expect(result).toEqual({ status: 'unknown' });
    expect(events).toMatchObject([
      {
        event: 'flow_inventory_read',
        flat: { outcome: 'request_failed', flowCount: null, validationMs: null },
        advanced: { outcome: 'request_failed', flowCount: null, validationMs: null },
      },
      { event: 'flow_conflict_detection', outcome: 'unknown' },
    ]);
  });

  it('returns no Easee decision when an object-shaped Flow response is malformed', async () => {
    const result = await detectNativeWiringConflicts(
      getReturning({
        [FLOW_API_PATH]: {},
        [ADVANCED_FLOW_API_PATH]: { partial: { cards: null } },
      }),
      [candidateDevice(easeeId, easeeNativeWrites)],
      silent,
    );

    expect(result).toEqual({ status: 'unknown' });
  });

  it('returns no decisions when the snapshot has no candidates', async () => {
    const result = await detectNativeWiringConflicts(
      getReturning({ [FLOW_API_PATH]: {}, [ADVANCED_FLOW_API_PATH]: {} }),
      [],
      silent,
    );
    expect(result).toMatchObject({ status: 'ok', autoEnableDeviceIds: [], conflicts: [] });
  });

  it('reports enabled battery-level Flow actions separately from native-control conflicts', async () => {
    const result = await detectNativeWiringConflicts(
      getReturning({
        [FLOW_API_PATH]: {},
        [ADVANCED_FLOW_API_PATH]: {
          battery: {
            name: 'Report car battery',
            cards: {
              report: {
                id: 'homey:app:com.barelysufficient.pels:report_evcharger_battery_level',
                type: 'action',
                args: { device: { id: easeeId } },
              },
            },
          },
        },
      }),
      [candidateDevice(easeeId, easeeNativeWrites)],
      silent,
    );

    expect(result).toMatchObject({
      status: 'ok',
      autoEnableDeviceIds: [easeeId],
      conflicts: [],
      flowFacts: {
        evSocReporters: [{ chargerDeviceId: easeeId, flowName: 'Report car battery' }],
      },
    });
  });
});
