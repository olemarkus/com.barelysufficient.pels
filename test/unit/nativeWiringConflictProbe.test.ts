import { classifyNativeWiringConflicts, nativeWritesDiffer } from '../../lib/device/nativeWiringConflictProbe';
import { normalizeUserFlowFacts } from '../../lib/flowApi/userFlows';
import type { TargetDeviceSnapshot } from '../../packages/contracts/src/types';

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

const advancedWrite = (deviceId: string, capabilityId: string, name?: string) => ({
  adv: { ...(name === undefined ? {} : { name }), cards: { c1: { id: `homey:device:${deviceId}:${capabilityId}`, type: 'action' } } },
});

const advancedFacts = (advanced: Record<string, unknown>) => normalizeUserFlowFacts({}, advanced);
const noFlows = () => normalizeUserFlowFacts({}, {});

describe('classifyNativeWiringConflicts', () => {
  it('reports both Easee and Høiax conflicts despite graph blocks in unrelated Flows', () => {
    const result = classifyNativeWiringConflicts(
      advancedFacts({
        easee: {
          name: 'Elbillader',
          cards: { set: { type: 'action', id: `homey:device:${easeeId}:setDynamicChargerCurrent` } },
        },
        hoiax: {
          name: 'Water heater',
          cards: { set: { type: 'action', id: `homey:device:${hoiaxId}:max_power_3000` } },
        },
        unrelated: { cards: { start: { type: 'start' }, any: { type: 'any' }, note: { type: 'note' } } },
      }),
      [candidateDevice(easeeId, easeeNativeWrites), candidateDevice(hoiaxId, ['max_power_3000', 'onoff'])],
      {},
      silent,
    );
    expect(result).toEqual({
      autoEnableDeviceIds: [],
      conflicts: [
        { deviceId: easeeId, conflictingCapabilities: ['setDynamicChargerCurrent'], flowName: 'Elbillader' },
        { deviceId: hoiaxId, conflictingCapabilities: ['max_power_3000'], flowName: 'Water heater' },
      ],
    });
  });

  it('auto-enables a Hoiax candidate with no conflicting Flow and logs the outcome line', () => {
    const events: Array<Record<string, unknown>> = [];
    const result = classifyNativeWiringConflicts(
      noFlows(), [candidateDevice(hoiaxId, ['max_power_3000', 'onoff'])], {}, { info: (e) => { events.push(e); } },
    );

    expect(result).toEqual({ autoEnableDeviceIds: [hoiaxId], conflicts: [] });
    expect(events).toEqual([{
      event: 'flow_conflict_detection', outcome: 'ok', candidateCount: 1, gatedCandidateCount: 1,
      conflictCount: 0, autoEnableCount: 1, conflicts: [],
    }]);
  });

  it('excludes a Hoiax device whose owned capability a Flow writes, and reports the conflict', () => {
    const result = classifyNativeWiringConflicts(
      advancedFacts(advancedWrite(hoiaxId, 'max_power_3000')),
      [candidateDevice(hoiaxId, ['max_power_3000', 'onoff'])], {}, silent,
    );
    expect(result).toEqual({
      autoEnableDeviceIds: [],
      conflicts: [{ deviceId: hoiaxId, conflictingCapabilities: ['max_power_3000'] }],
    });
  });

  it('keeps auto-enabling when the Flow only writes a non-owned capability (bridge pattern)', () => {
    const result = classifyNativeWiringConflicts(
      advancedFacts(advancedWrite(hoiaxId, 'installation_current_control')),
      [candidateDevice(hoiaxId, ['max_power_3000', 'onoff'])], {}, silent,
    );
    expect(result).toEqual({ autoEnableDeviceIds: [hoiaxId], conflicts: [] });
  });

  it('auto-enables an Easee charger with no Flow setting its current', () => {
    const result = classifyNativeWiringConflicts(noFlows(), [candidateDevice(easeeId, easeeNativeWrites)], {}, silent);
    expect(result).toEqual({ autoEnableDeviceIds: [easeeId], conflicts: [] });
  });

  it('holds an Easee charger on the Flow when a Flow uses the app\'s dynamic current card', () => {
    // The production bridge Flow: PELS' stepped-load trigger drives Easee's
    // "Set dynamic charger current" card, which is the same write as the
    // capability, so it is a conflict and names the Flow.
    const result = classifyNativeWiringConflicts(
      advancedFacts({
        adv: {
          name: 'Elbillader',
          cards: {
            trigger: { id: 'homey:app:com.barelysufficient.pels:desired_stepped_load_changed', type: 'trigger' },
            readback: { id: `homey:device:${easeeId}:target_charger_current_changed`, type: 'trigger' },
            set: { id: `homey:device:${easeeId}:setDynamicChargerCurrent`, type: 'action' },
            report: { id: 'homey:app:com.barelysufficient.pels:report_stepped_load_power', type: 'action' },
          },
        },
      }),
      [candidateDevice(easeeId, easeeNativeWrites)], {}, silent,
    );
    expect(result).toEqual({
      autoEnableDeviceIds: [],
      conflicts: [{ deviceId: easeeId, conflictingCapabilities: ['setDynamicChargerCurrent'], flowName: 'Elbillader' }],
    });
  });

  it('does not auto-enable target_power steppers (already default-on, out of scope)', () => {
    const result = classifyNativeWiringConflicts(noFlows(), [candidateDevice(targetPowerId, ['target_power'])], {}, silent);
    expect(result).toEqual({ autoEnableDeviceIds: [], conflicts: [] });
  });

  it('does not surface a conflict for an always-on target_power device (no false banner)', () => {
    // target_power is default-on with its toggle hidden, so a conflict there
    // must not be surfaced: the banner would otherwise claim control was
    // "left off" with a switch that does not exist.
    const result = classifyNativeWiringConflicts(
      advancedFacts(advancedWrite(targetPowerId, 'target_power')),
      [candidateDevice(targetPowerId, ['target_power'])], {}, silent,
    );
    expect(result).toEqual({ autoEnableDeviceIds: [], conflicts: [] });
  });

  it('returns no decisions when the snapshot has no candidates', () => {
    expect(classifyNativeWiringConflicts(noFlows(), [], {}, silent)).toEqual({ autoEnableDeviceIds: [], conflicts: [] });
  });

  it('keeps a device with a verified stepped Flow pair on its Flow instead of auto-enabling it', () => {
    const args = { device: { id: hoiaxId } };
    const facts = normalizeUserFlowFacts({
      bridge: {
        trigger: { id: 'homey:app:com.barelysufficient.pels:desired_stepped_load_changed', args },
        actions: [{ id: 'homey:app:com.barelysufficient.pels:report_stepped_load_actual_step', args }],
      },
    }, {});
    expect(facts.steppedLoadCards).toEqual({ [hoiaxId]: 'both' });
    const events: Array<Record<string, unknown>> = [];
    const result = classifyNativeWiringConflicts(
      facts, [candidateDevice(hoiaxId, ['max_power_3000', 'onoff'])], {}, { info: (e) => { events.push(e); } },
    );
    expect(result).toEqual({ autoEnableDeviceIds: [], conflicts: [] });
    expect(events).toMatchObject([{ gatedCandidateCount: 1, autoEnableCount: 0 }]);
  });

  describe('a saved conflict of a device no classification has seen', () => {
    const saved = { [easeeId]: { conflictingCapabilities: ['setDynamicChargerCurrent'], flowName: 'Old name' } };

    it('holds while a Flow still writes the setting, named as the Flows are now, with no decision', () => {
      const events: Array<Record<string, unknown>> = [];
      const result = classifyNativeWiringConflicts(
        advancedFacts(advancedWrite(easeeId, 'setDynamicChargerCurrent', 'Elbillader')),
        [candidateDevice(hoiaxId, ['max_power_3000', 'onoff'])], saved, { info: (e) => { events.push(e); } },
      );
      expect(result).toEqual({
        autoEnableDeviceIds: [hoiaxId],
        conflicts: [{ deviceId: easeeId, conflictingCapabilities: ['setDynamicChargerCurrent'], flowName: 'Elbillader' }],
      });
      expect(events).toMatchObject([{ candidateCount: 1, conflictCount: 1, autoEnableCount: 1 }]);
    });

    it('is released once no Flow writes any of its settings', () => {
      const result = classifyNativeWiringConflicts(
        advancedFacts(advancedWrite(easeeId, 'target_charger_current')), [], saved, silent,
      );
      expect(result).toEqual({ autoEnableDeviceIds: [], conflicts: [] });
    });

    it('does not pass the toggle gate again', () => {
      const result = classifyNativeWiringConflicts(
        advancedFacts(advancedWrite(targetPowerId, 'target_power')), [],
        { [targetPowerId]: { conflictingCapabilities: ['target_power'] } }, silent,
      );
      expect(result.conflicts).toEqual([{ deviceId: targetPowerId, conflictingCapabilities: ['target_power'] }]);
    });
  });
});

describe('nativeWritesDiffer', () => {
  it('compares declared write sets by content, treating an undeclared set as empty', () => {
    expect(nativeWritesDiffer(undefined, [])).toBe(false);
    expect(nativeWritesDiffer(['a', 'b'], ['b', 'a'])).toBe(false);
    expect(nativeWritesDiffer(['a'], ['a', 'b'])).toBe(true);
    expect(nativeWritesDiffer(undefined, ['a'])).toBe(true);
    expect(nativeWritesDiffer(['a', 'b'], ['a', 'c'])).toBe(true);
  });
});
