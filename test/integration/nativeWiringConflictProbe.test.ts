import { readNativeWiringFlowFacts } from '../../lib/device/nativeWiringConflictProbe';
import { FLOW_API_PATH, ADVANCED_FLOW_API_PATH, type FlowInventoryReader } from '../../lib/flowApi/readUserFlows';

const easeeId = 'easee-1';

const silent = { info: () => {} };

const captureLog = () => {
  const events: Array<Record<string, unknown>> = [];
  return { log: { info: (e: Record<string, unknown>) => { events.push(e); } }, events };
};

const getReturning = (responses: Record<string, Record<string, unknown>>): FlowInventoryReader => ({
  get: async (path) => responses[path],
  readKeyed: async (path, visit) => {
    for (const [key, row] of Object.entries(responses[path])) visit(key, row);
    return 'keyed';
  },
});

describe('readNativeWiringFlowFacts', () => {
  it('logs the inventory read and no outcome line when the Flows are readable', async () => {
    const { log, events } = captureLog();
    const result = await readNativeWiringFlowFacts(
      getReturning({ [FLOW_API_PATH]: {}, [ADVANCED_FLOW_API_PATH]: {} }), log,
    );

    expect(result).toEqual({
      status: 'ok',
      facts: { writes: new Map(), evSocReporters: [], powerUsageReporters: { flowCount: 0 }, steppedLoadCards: {} },
    });
    expect(events).toMatchObject([
      {
        event: 'flow_inventory_read',
        flat: { outcome: 'ok', bodyBytes: null, flowCount: 0, readMs: expect.any(Number) },
        advanced: { outcome: 'ok', bodyBytes: null, flowCount: 0, readMs: expect.any(Number) },
      },
    ]);
  });

  it('returns unknown and logs the unknown outcome when the flow read fails closed', async () => {
    const { log, events } = captureLog();
    const result = await readNativeWiringFlowFacts(
      {
        get: async () => { throw new Error('Unexpected buffered request'); },
        readKeyed: async () => { throw new Error('403 Forbidden'); },
      },
      log,
    );
    expect(result).toMatchObject({ status: 'unknown' });
    expect(events).toMatchObject([
      {
        event: 'flow_inventory_read',
        flat: { outcome: 'request_failed', flowCount: null, validationMs: null },
        advanced: { outcome: 'request_failed', flowCount: null, validationMs: null },
      },
      { event: 'flow_conflict_detection', outcome: 'unknown', reason: expect.any(String) },
    ]);
  });

  it('returns unknown when an object-shaped Flow response is malformed', async () => {
    const result = await readNativeWiringFlowFacts(
      getReturning({
        [FLOW_API_PATH]: {},
        [ADVANCED_FLOW_API_PATH]: { partial: { cards: null } },
      }),
      silent,
    );

    expect(result).toMatchObject({ status: 'unknown' });
  });

  it('reports enabled battery-level Flow actions in the facts', async () => {
    const result = await readNativeWiringFlowFacts(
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
      silent,
    );

    expect(result).toMatchObject({
      status: 'ok',
      facts: { evSocReporters: [{ chargerDeviceId: easeeId, flowName: 'Report car battery' }] },
    });
  });
});
