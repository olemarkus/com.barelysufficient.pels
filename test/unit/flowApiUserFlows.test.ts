import {
  normalizeUserFlowFacts,
  parseDeviceCapabilityWrite,
  parseEvSocReportTarget,
} from '../../lib/flowApi/userFlows';
import {
  readFlowCapabilityWrites,
  FLOW_API_PATH,
  ADVANCED_FLOW_API_PATH,
  type FlowApiGet,
} from '../../lib/flowApi/readUserFlows';

// Homey Flow response shapes:
//  - flat flows  → { [flowId]: { trigger, conditions, actions } }
//  - advanced    → { [flowId]: { cards: { [cardId]: { ownerUri, id, args, type } } } }

const zaptecId = '00000001-0000-4000-8000-000000000001';
const easeeId = '00000002-0000-4000-8000-000000000002';
const lampId = '00000003-0000-4000-8000-000000000003';

// The write map is deviceId → capabilityId → (flowId → flowName). Most tests
// only care which capabilities a device carries; this collapses to that set.
const writtenCapabilities = (
  writes: ReturnType<typeof normalizeUserFlowFacts>['writes'],
  deviceId: string,
): Set<string> => new Set(writes.get(deviceId)?.keys());

const flatFlowsFixture = {
  'flow-cozy': {
    trigger: { uri: 'homey:flowcardtrigger:homey:manager:flow:programmatic_trigger', id: 'homey:manager:flow:programmatic_trigger', args: {} },
    conditions: [],
    actions: [
      { uri: `homey:flowcardaction:homey:device:${lampId}:dim`, id: `homey:device:${lampId}:dim`, args: { dim: 0.1 } },
      { uri: 'homey:flowcardaction:homey:manager:mobile:push_text', id: 'homey:manager:mobile:push_text', args: {} },
    ],
  },
};

// "Zaptec stepped load": a PELS bridge trigger driving a Zaptec device action.
// "Easee stepped load": a Hoiax-style direct max_power write would look the
// same shape; here Easee gets a direct charging_button-equivalent write plus
// a PELS report action that must NOT count as a device-capability write.
const advancedFlowsFixture = {
  'adv-zaptec': {
    name: 'Zaptec stepped load',
    cards: {
      'card-trigger': {
        ownerUri: 'homey:app:com.barelysufficient.pels',
        id: 'homey:app:com.barelysufficient.pels:desired_stepped_load_changed',
        args: { device: { id: zaptecId, name: 'My Zaptec Charger' } },
        type: 'trigger',
      },
      'card-action': {
        ownerUri: `homey:device:${zaptecId}`,
        id: `homey:device:${zaptecId}:installation_current_control`,
        args: { current1: '[[x]]' },
        type: 'action',
      },
      'card-pels-report': {
        ownerUri: 'homey:app:com.barelysufficient.pels',
        id: 'homey:app:com.barelysufficient.pels:report_evcharger_battery_level',
        args: { device: { id: zaptecId, name: 'My Zaptec Charger' } },
        type: 'action',
      },
    },
  },
  'adv-easee': {
    name: 'Easee stepped load',
    cards: {
      'card-trigger': {
        ownerUri: 'homey:app:com.barelysufficient.pels',
        id: 'homey:app:com.barelysufficient.pels:desired_stepped_load_changed',
        args: { device: { id: easeeId, name: 'My Easee Charger' } },
        type: 'trigger',
      },
      'card-write': {
        ownerUri: `homey:device:${easeeId}`,
        id: `homey:device:${easeeId}:max_power_3000`,
        args: { value: '2' },
        type: 'action',
      },
    },
  },
};

describe('stepped-load Flow inventory', () => {
  it('requires the trigger and either report action for the same device across enabled Flows', () => {
    const trigger = (device: string) => ({
      id: 'homey:app:com.barelysufficient.pels:desired_stepped_load_changed',
      args: { device: { id: device } },
    });
    const reportAsStep = {
      id: 'homey:app:com.barelysufficient.pels:report_stepped_load_actual_step',
      args: { device: { data: { id: lampId } } },
    };
    const reportByPower = {
      id: 'homey:app:com.barelysufficient.pels:report_stepped_load_power',
      args: { device: zaptecId },
    };

    const facts = normalizeUserFlowFacts({
      target: { trigger: trigger(zaptecId), actions: [] },
      step: { actions: [reportAsStep] },
      disabled: { enabled: false, trigger: trigger(lampId), actions: [] },
      broken: { broken: true, actions: [{ ...reportByPower, args: { device: easeeId } }] },
    }, {
      advanced: {
        cards: {
          matching: { ...reportByPower, type: 'action' },
          unmatched: { ...trigger(easeeId), type: 'trigger' },
          wrongRole: { ...trigger(lampId), type: 'action' },
          noDevice: { ...reportAsStep, type: 'action', args: {} },
        },
      },
    });

    expect(facts.steppedLoadCards).toEqual({ [zaptecId]: 'both', [lampId]: 'report', [easeeId]: 'target' });
  });
});

describe('parseDeviceCapabilityWrite', () => {
  it('extracts deviceId + capabilityId from a device card id', () => {
    expect(parseDeviceCapabilityWrite(`homey:device:${zaptecId}:charging_button`)).toEqual({
      deviceId: zaptecId,
      capabilityId: 'charging_button',
    });
  });

  it('keeps dotted capability ids intact', () => {
    expect(parseDeviceCapabilityWrite(`homey:device:${zaptecId}:alarm_generic.car_connected`)).toEqual({
      deviceId: zaptecId,
      capabilityId: 'alarm_generic.car_connected',
    });
  });

  it('ignores PELS-app, manager, malformed, and non-string ids', () => {
    expect(parseDeviceCapabilityWrite('homey:app:com.barelysufficient.pels:desired_stepped_load_changed')).toBeNull();
    expect(parseDeviceCapabilityWrite('homey:manager:mobile:push_text')).toBeNull();
    expect(parseDeviceCapabilityWrite(`homey:device:${zaptecId}`)).toBeNull();
    expect(parseDeviceCapabilityWrite('homey:device::onoff')).toBeNull();
    expect(parseDeviceCapabilityWrite(undefined)).toBeNull();
    expect(parseDeviceCapabilityWrite(42)).toBeNull();
  });
});

describe('parseEvSocReportTarget', () => {
  it('extracts string, autocomplete, and legacy charger arguments', () => {
    const card = (device: unknown) => ({
      id: 'homey:app:com.barelysufficient.pels:report_evcharger_battery_level',
      args: { device },
    });
    expect(parseEvSocReportTarget(card(easeeId))).toBe(easeeId);
    expect(parseEvSocReportTarget(card({ id: easeeId, name: 'Easee' }))).toBe(easeeId);
    expect(parseEvSocReportTarget(card({ data: { id: easeeId } }))).toBe(easeeId);
  });

  it('distinguishes unrelated cards from a malformed reporting action', () => {
    expect(parseEvSocReportTarget({ id: 'homey:manager:mobile:push_text' })).toBeUndefined();
    expect(parseEvSocReportTarget({
      id: 'homey:app:com.barelysufficient.pels:report_evcharger_battery_level',
      args: {},
    })).toBeNull();
  });
});

describe('normalizeUserFlowFacts capability writes', () => {
  it('collects vendor app actions addressed through a device argument in both Flow shapes', () => {
    const card = { id: 'homey:app:com.tesla.car:charge_current', args: { device: { id: 'tesla' }, current: 6 } };
    const writes = normalizeUserFlowFacts(
      { flat: { name: 'Flat current', actions: [card] } },
      { advanced: { name: 'Advanced current', cards: { command: { ...card, type: 'action' } } } },
    ).writes;
    expect(writes.get('tesla')?.get('charge_current')).toEqual(
      new Map([['flat', 'Flat current'], ['advanced', 'Advanced current']]),
    );
  });

  it('collects device-capability writes from both flat and advanced flows', () => {
    const writes = normalizeUserFlowFacts(flatFlowsFixture, advancedFlowsFixture).writes;

    expect(writtenCapabilities(writes, lampId)).toEqual(new Set(['dim']));
    expect(writtenCapabilities(writes, zaptecId)).toEqual(new Set(['installation_current_control']));
    expect(writtenCapabilities(writes, easeeId)).toEqual(new Set(['max_power_3000']));
  });

  it('records the writing flow id and name per capability', () => {
    const writes = normalizeUserFlowFacts(flatFlowsFixture, advancedFlowsFixture).writes;

    // Advanced flow carries a name; the flat flow ('flow-cozy') has none → ''.
    expect(writes.get(easeeId)?.get('max_power_3000')).toEqual(new Map([['adv-easee', 'Easee stepped load']]));
    expect(writes.get(zaptecId)?.get('installation_current_control'))
      .toEqual(new Map([['adv-zaptec', 'Zaptec stepped load']]));
    expect(writes.get(lampId)?.get('dim')).toEqual(new Map([['flow-cozy', '']]));
  });

  it('ignores triggers, conditions, PELS-app actions, and manager actions', () => {
    const writes = normalizeUserFlowFacts(flatFlowsFixture, advancedFlowsFixture).writes;
    // The PELS report_evcharger_battery_level action and the bridge triggers
    // are not device-capability writes, so zaptec must only carry the one
    // real device write.
    expect(writtenCapabilities(writes, zaptecId)).toEqual(new Set(['installation_current_control']));
    // The manager push_text action contributes no device.
    expect([...writes.keys()].sort()).toEqual([lampId, easeeId, zaptecId].sort());
  });

  it('merges multiple writes to the same device across flows', () => {
    const writes = normalizeUserFlowFacts(
      {},
      {
        a: { name: 'Flow A', cards: { c1: { id: `homey:device:${easeeId}:max_power_3000`, type: 'action' } } },
        b: { name: 'Flow B', cards: { c2: { id: `homey:device:${easeeId}:onoff`, type: 'action' } } },
      },
    ).writes;
    expect(writtenCapabilities(writes, easeeId)).toEqual(new Set(['max_power_3000', 'onoff']));
    // Each capability records its own writing flow.
    expect(writes.get(easeeId)?.get('max_power_3000')).toEqual(new Map([['a', 'Flow A']]));
    expect(writes.get(easeeId)?.get('onoff')).toEqual(new Map([['b', 'Flow B']]));
  });

  it('returns an empty map for empty inputs', () => {
    expect(normalizeUserFlowFacts({}, {}).writes.size).toBe(0);
  });

  it('ignores disabled flows (enabled === false) in both shapes', () => {
    const disabledFlat = {
      'flow-off': {
        enabled: false,
        actions: [{ id: `homey:device:${easeeId}:max_power_3000` }],
      },
    };
    const disabledAdvanced = {
      'adv-off': {
        enabled: false,
        cards: { c1: { id: `homey:device:${zaptecId}:max_power_3000`, type: 'action' } },
      },
    };
    expect(normalizeUserFlowFacts(disabledFlat, disabledAdvanced).writes.size).toBe(0);
  });

  it('treats a missing enabled field as active (conflict-safe default)', () => {
    const writes = normalizeUserFlowFacts(
      { 'flow-x': { actions: [{ id: `homey:device:${easeeId}:onoff` }] } },
      {},
    ).writes;
    expect(writtenCapabilities(writes, easeeId)).toEqual(new Set(['onoff']));
  });

  it('keeps the pure normalizer tolerant of malformed entries', () => {
    const writes = normalizeUserFlowFacts(
      { bad: null, worse: { actions: 'nope' } } as unknown as Record<string, unknown>,
      { bad: { cards: null }, worse: 7 } as unknown as Record<string, unknown>,
    ).writes;
    expect(writes.size).toBe(0);
  });
});

describe('normalizeUserFlowFacts', () => {
  it('reports an enabled battery-level action with its single Flow name', () => {
    const facts = normalizeUserFlowFacts(flatFlowsFixture, advancedFlowsFixture);

    expect(facts.evSocReporters).toEqual([{
      chargerDeviceId: zaptecId,
      flowName: 'Zaptec stepped load',
    }]);
  });

  it('supports flat Flows and omits the name when several Flows report for one charger', () => {
    const report = {
      id: 'homey:app:com.barelysufficient.pels:report_evcharger_battery_level',
      args: { device: { id: easeeId } },
    };
    const facts = normalizeUserFlowFacts(
      {
        first: { name: 'First', actions: [report] },
        second: { name: 'Second', actions: [report] },
        disabled: { enabled: false, actions: [report] },
      },
      {},
    );

    expect(facts.evSocReporters).toEqual([{ chargerDeviceId: easeeId }]);
  });

  it('normalizes the single Flow name before exposing it to the UI', () => {
    const facts = normalizeUserFlowFacts({
      report: {
        name: '  Report car battery  ',
        actions: [{
          id: 'homey:app:com.barelysufficient.pels:report_evcharger_battery_level',
          args: { device: easeeId },
        }],
      },
    }, {});

    expect(facts.evSocReporters).toEqual([{
      chargerDeviceId: easeeId,
      flowName: 'Report car battery',
    }]);
  });
});

describe('normalizeUserFlowFacts power usage reporters', () => {
  const reportPower = {
    id: 'homey:app:com.barelysufficient.pels:report_power_usage',
    args: { power: '[[trigger::meter::measure_power]]' },
  };

  it('names the one enabled Advanced Flow that runs Report power usage', () => {
    const facts = normalizeUserFlowFacts({}, {
      meter: {
        name: ' Strømforbruk ',
        cards: {
          trigger: { id: 'homey:device:meter:measure_power_changed', type: 'trigger' },
          report: { ...reportPower, type: 'action' },
        },
      },
    });

    expect(facts.powerUsageReporters).toEqual({ flowCount: 1, flowName: 'Strømforbruk' });
  });

  it('counts enabled Flows of both shapes, skips disabled ones and names none of several', () => {
    const facts = normalizeUserFlowFacts(
      {
        flat: { name: 'Flat meter', actions: [reportPower] },
        off: { name: 'Disabled', enabled: false, actions: [reportPower] },
      },
      { advanced: { name: 'Advanced meter', cards: { report: { ...reportPower, type: 'action' } } } },
    );

    expect(facts.powerUsageReporters).toEqual({ flowCount: 2 });
  });

  it('reports no Flows when none runs the card', () => {
    expect(normalizeUserFlowFacts(flatFlowsFixture, advancedFlowsFixture).powerUsageReporters)
      .toEqual({ flowCount: 0 });
  });
});

describe('readFlowCapabilityWrites (fail-closed)', () => {
  const okGet = (responses: Record<string, unknown>): FlowApiGet => async (path) => {
    if (path in responses) return responses[path];
    throw new Error(`unexpected path ${path}`);
  };

  it.each(['start', 'delay', 'any', 'all', 'note'])(
    'retains device writes when an unrelated Advanced Flow contains a %s block', async (type) => {
      const result = await readFlowCapabilityWrites({
        get: okGet({
          [FLOW_API_PATH]: {},
          [ADVANCED_FLOW_API_PATH]: {
            ...advancedFlowsFixture,
            unrelated: { cards: { block: { type } } },
          },
        }),
      });

      expect(result.status).toBe('ok');
      if (result.status !== 'ok') throw new Error('expected readable Advanced Flows');
      expect(writtenCapabilities(result.facts.writes, easeeId)).toEqual(new Set(['max_power_3000']));
    },
  );

  it('still refuses a malformed action beside a valid graph block', async () => {
    const result = await readFlowCapabilityWrites({
      get: okGet({
        [FLOW_API_PATH]: {},
        [ADVANCED_FLOW_API_PATH]: {
          broken: { cards: { start: { type: 'start' }, write: { type: 'action' } } },
        },
      }),
    });
    expect(result.status).toBe('unknown');
  });

  it('returns status ok with the merged write map when both endpoints read', async () => {
    const result = await readFlowCapabilityWrites({
      get: okGet({ [FLOW_API_PATH]: flatFlowsFixture, [ADVANCED_FLOW_API_PATH]: advancedFlowsFixture }),
    });
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('expected ok');
    expect(new Set(result.facts.writes.get(zaptecId)?.keys())).toEqual(new Set(['installation_current_control']));
    expect(result.facts.evSocReporters).toEqual([{
      chargerDeviceId: zaptecId,
      flowName: 'Zaptec stepped load',
    }]);
  });

  it('distinguishes read-ok-but-empty from unknown', async () => {
    const result = await readFlowCapabilityWrites({
      get: okGet({ [FLOW_API_PATH]: {}, [ADVANCED_FLOW_API_PATH]: {} }),
    });
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('expected ok');
    expect(result.facts.writes.size).toBe(0);
  });

  it('reports each endpoint independently when only one map is trustworthy', async () => {
    const onMetrics = vi.fn();
    const result = await readFlowCapabilityWrites({
      get: async (path, onBodyBytes) => {
        if (path === FLOW_API_PATH) {
          onBodyBytes?.(51);
          return { disabled: { enabled: false } };
        }
        onBodyBytes?.(80);
        return { broken: { cards: { action: null } } };
      },
      onMetrics,
    });

    expect(result.status).toBe('unknown');
    expect(onMetrics).toHaveBeenCalledExactlyOnceWith({
      flat: {
        outcome: 'ok', bodyBytes: 51, flowCount: 1, readMs: expect.any(Number), validationMs: expect.any(Number),
      },
      advanced: {
        outcome: 'untrusted_map', bodyBytes: 80, flowCount: 1,
        readMs: expect.any(Number), validationMs: expect.any(Number),
      },
    });
  });

  it('returns unknown when the flat endpoint throws (e.g. 403 / transport error)', async () => {
    const result = await readFlowCapabilityWrites({
      get: async (path) => {
        if (path === FLOW_API_PATH) throw new Error('403 Forbidden');
        return {};
      },
    });
    expect(result.status).toBe('unknown');
    if (result.status !== 'unknown') throw new Error('expected unknown');
    expect(result.reason).toContain('403');
  });

  it('fails closed when a battery-reporting action has no usable charger', async () => {
    const result = await readFlowCapabilityWrites({
      get: okGet({
        [FLOW_API_PATH]: {
          broken: {
            actions: [{
              id: 'homey:app:com.barelysufficient.pels:report_evcharger_battery_level',
              args: {},
            }],
          },
        },
        [ADVANCED_FLOW_API_PATH]: {},
      }),
    });

    expect(result.status).toBe('unknown');
  });

  it('returns unknown when the advanced endpoint throws even if flat read', async () => {
    const result = await readFlowCapabilityWrites({
      get: async (path) => {
        if (path === ADVANCED_FLOW_API_PATH) throw new Error('socket hang up');
        return {};
      },
    });
    expect(result.status).toBe('unknown');
  });

  it('returns unknown when an endpoint returns a non-object body', async () => {
    const result = await readFlowCapabilityWrites({
      get: okGet({ [FLOW_API_PATH]: 'not json', [ADVANCED_FLOW_API_PATH]: {} }),
    });
    expect(result.status).toBe('unknown');
  });

  it('returns unknown when an active standard Flow has an untrustworthy action container', async () => {
    const result = await readFlowCapabilityWrites({
      get: okGet({
        [FLOW_API_PATH]: { broken: { actions: 'not-an-array' } },
        [ADVANCED_FLOW_API_PATH]: {},
      }),
    });

    expect(result.status).toBe('unknown');
  });

  it('returns unknown when an active Advanced Flow has an untrustworthy card', async () => {
    const result = await readFlowCapabilityWrites({
      get: okGet({
        [FLOW_API_PATH]: {},
        [ADVANCED_FLOW_API_PATH]: { broken: { cards: { action: null } } },
      }),
    });

    expect(result.status).toBe('unknown');
  });

  it('returns unknown when an active Advanced Flow uses an unknown card type', async () => {
    const result = await readFlowCapabilityWrites({
      get: okGet({
        [FLOW_API_PATH]: {},
        [ADVANCED_FLOW_API_PATH]: {
          broken: { cards: { action: { type: 'ACTION', id: easeeId } } },
        },
      }),
    });

    expect(result.status).toBe('unknown');
  });

  it('accepts disabled malformed Flows because they cannot write', async () => {
    const result = await readFlowCapabilityWrites({
      get: okGet({
        [FLOW_API_PATH]: { disabled: { enabled: false, actions: 'not-an-array' } },
        [ADVANCED_FLOW_API_PATH]: { disabled: { enabled: false, cards: null } },
      }),
    });

    expect(result.status).toBe('ok');
  });
});
