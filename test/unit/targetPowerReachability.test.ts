import {
  buildEvTargetPowerCandidateProfile,
  resolveEvTargetPowerExactStepById,
  buildTargetPowerReachabilityState,
  resolveEvTargetPowerConfirmedProfile,
  resolveEvTargetPowerPlannerProfile,
  resolveSavedTargetPowerReachability,
  resolveValidTargetPowerReachability,
  type TargetPowerConfigWithReachability,
} from '../../lib/device/targetPowerReachability';
import { buildSyntheticTargetPowerCapabilityMap } from '../../lib/device/nativeSteppedLoadWiring';
import {
  resolveTargetPowerProbeRetryAtMs,
  resolveTargetPowerReachabilityTransition,
} from '../../lib/executor/targetPowerReachability';
import type { TargetPowerReachabilityState, TargetPowerSteppedLoadConfig } from '../../packages/contracts/src/types';
import { DeviceTargetPowerReachabilityOwner } from '../../lib/device/deviceTargetPowerReachabilityOwner';

const buildConfig = (maxReachedPowerW = 5_750): TargetPowerConfigWithReachability => {
  const base: TargetPowerSteppedLoadConfig = {
    enabled: true,
    preset: 'ev_charger_1_phase',
    min: 0,
    max: 7_360,
    step: 460,
    excludeMin: 1,
    excludeMax: 1_380,
  };
  return {
    ...base,
    reachability: buildTargetPowerReachabilityState({
      config: base,
      maxReachedPowerW,
    }),
  };
};

describe('targetPowerReachability', () => {
  it.each(['ev_charger_1_phase', 'ev_charger_3_phase'] as const)(
    'bounds candidate commands and probes by the matched car current range (%s)',
    (preset) => {
      const config: TargetPowerSteppedLoadConfig = {
        enabled: true, preset, currentLimits: { minA: 9, maxA: 25 },
      };
      const candidate = buildEvTargetPowerCandidateProfile(config);
      expect(candidate.steps.map((step) => step.id)).toEqual([
        'off', '9a', '10a', '12a', '14a', '16a', '20a', '24a', '25a',
      ]);
      const cold = resolveEvTargetPowerConfirmedProfile(config);
      expect(cold.steps.map((step) => step.id)).toEqual(['off', '9a']);
      expect(resolveEvTargetPowerExactStepById(config, '8a')).toBeUndefined();
      expect(resolveEvTargetPowerExactStepById(config, '28a')).toBeUndefined();
      const phaseCount = preset === 'ev_charger_3_phase' ? 3 : 1;
      const confirmed = resolveEvTargetPowerConfirmedProfile(config, 25 * 230 * phaseCount);
      expect(confirmed.steps.at(-1)?.id).toBe('25a');
      expect(resolveEvTargetPowerPlannerProfile({ config, confirmedProfile: confirmed, nowMs: 1_000 }))
        .toEqual(confirmed);
    },
  );

  it('supports a single allowed current while keeping the off step', () => {
    const config: TargetPowerSteppedLoadConfig = {
      preset: 'ev_charger_1_phase', currentLimits: { minA: 25, maxA: 25 },
    };
    expect(resolveEvTargetPowerConfirmedProfile(config).steps.map((step) => step.id)).toEqual(['off', '25a']);
  });

  // The owner writes the evidence it resolved against the held config without
  // resolving it again, so resolving it must not change it.
  it.each([
    ['the saved ladder', buildConfig()],
    ['a car range narrower than the charger ladder', { ...buildConfig(), currentLimits: { minA: 8, maxA: 25 } }],
    ['a car range that ends below the reached maximum', { ...buildConfig(), currentLimits: { minA: 6, maxA: 16 } }],
  ])('resolves saved evidence on %s to evidence that resolves to itself', (_label, config) => {
    const resolved = resolveSavedTargetPowerReachability(config);
    expect(resolved).toBeDefined();
    expect(resolveSavedTargetPowerReachability({ ...config, reachability: resolved })).toEqual(resolved);
  });

  it('reuses charger reachability within the matched car range', () => {
    const config = { ...buildConfig(), currentLimits: { minA: 8, maxA: 25 } };
    expect(resolveValidTargetPowerReachability(config)).toMatchObject({ maxReachedPowerW: 5750 });
  });

  describe('charger evidence on a ladder capped below the saved one', () => {
    const charger: TargetPowerSteppedLoadConfig = { enabled: true, preset: 'ev_charger_3_phase' };
    const saved = buildTargetPowerReachabilityState({ config: charger, maxReachedPowerW: 9_660 });
    // A car range of 6-16 A and a charger reporting 16 A as its maximum current.
    const capped: TargetPowerConfigWithReachability = {
      ...charger, currentLimits: { minA: 6, maxA: 16 }, max: 11_040, reachability: saved,
    };

    it('keeps the maximum the charger reached', () => {
      expect(resolveValidTargetPowerReachability(capped)).toEqual({
        profileFingerprint: 'ev_charger_3_phase:off=0,6a=4140,8a=5520,10a=6900,12a=8280,14a=9660,16a=11040',
        maxReachedPowerW: 9_660,
        probeFailureCount: 0,
      });
      expect(resolveEvTargetPowerConfirmedProfile(capped).steps.at(-1)?.id).toBe('14a');
    });

    it('caps a saved maximum above the capped ladder at its top rung', () => {
      const high = buildTargetPowerReachabilityState({ config: charger, maxReachedPowerW: 22_080 });
      expect(resolveValidTargetPowerReachability({ ...capped, reachability: high }))
        .toMatchObject({ maxReachedPowerW: 11_040 });
    });

    it('rejects evidence from a ladder with other rung watts', () => {
      const onePhase = buildTargetPowerReachabilityState({
        config: { enabled: true, preset: 'ev_charger_1_phase' }, maxReachedPowerW: 3_220,
      });
      expect(resolveValidTargetPowerReachability({ ...capped, reachability: onePhase })).toBeUndefined();
      const rewired = saved && { ...saved, profileFingerprint: saved.profileFingerprint.replace('6a=4140', '6a=4000') };
      expect(resolveValidTargetPowerReachability({ ...capped, reachability: rewired })).toBeUndefined();
    });

    it('does not replace the saved maximum with a lower charger report', () => {
      let stored = { ...charger, reachability: saved };
      const writes: TargetPowerReachabilityState[] = [];
      const owner = new DeviceTargetPowerReachabilityOwner(
        () => stored,
        () => ({ targetPowerConfig: { ...charger, currentLimits: { minA: 6, maxA: 16 }, max: 11_040 } }) as never,
        (_deviceId, reachability) => {
          writes.push(reachability);
          stored = { ...stored, reachability };
          return true;
        },
        () => {},
      );
      expect(owner.observeMaximum('charger', 5_520)).toEqual({ kind: 'not_above_maximum' });
      expect(owner.observeMaximum('charger', 11_040)).toEqual({ kind: 'raised', maxReachedPowerW: 11_040 });
      expect(owner.observeMaximum('charger', 11_040)).toEqual({ kind: 'not_above_maximum' });
      expect(writes.map((write) => write.maxReachedPowerW)).toEqual([11_040]);
    });
  });

  it('keeps the candidate ceiling while ending the confirmed ladder at an exact 25 A rung', () => {
    const config = buildConfig();
    const candidate = buildEvTargetPowerCandidateProfile(config);
    const confirmed = resolveEvTargetPowerConfirmedProfile(config);

    expect(candidate.steps.at(-1)).toMatchObject({ id: '32a', planningPowerW: 7_360 });
    expect(confirmed.steps.at(-1)).toMatchObject({
      id: '25a',
      planningPowerW: 5_750,
      planningCurrentA: 25,
    });
    expect(config.max).toBe(7_360);
  });

  it('stops the candidate ladder at the highest real rung below an off-ladder cap', () => {
    // A 25 A fuse leaves 24 A as the highest step. Minting a `25a` rung to sit
    // on the cap would invent a step no charger ever offered, and drop a 1 A
    // increment into a ladder whose rungs are 2-4 A apart.
    const config: TargetPowerSteppedLoadConfig = {
      enabled: true,
      preset: 'ev_charger_1_phase',
      min: 0,
      max: 25 * 230,
      step: 460,
      excludeMin: 1,
      excludeMax: 1_380,
    };

    const candidate = buildEvTargetPowerCandidateProfile(config);

    expect(candidate.steps.at(-1)).toMatchObject({ id: '24a', planningCurrentA: 24 });
    expect(candidate.steps.map((step) => step.id)).not.toContain('25a');
  });

  it('still ends the confirmed ladder on a rung the device reached but the cap excludes', () => {
    // The counterpart to the rule above, on the SAME off-ladder cap: PELS never
    // mints `25a` from the 25 A cap, but a charger that demonstrably reached
    // 5750 W keeps it. This pairing is where the two rules meet, so it is the
    // case a future simplification of either append would silently break.
    const config: TargetPowerSteppedLoadConfig = {
      enabled: true,
      preset: 'ev_charger_1_phase',
      max: 25 * 230,
    };

    expect(resolveEvTargetPowerConfirmedProfile(config, 5_750).steps.at(-1))
      .toMatchObject({ id: '25a', planningPowerW: 5_750 });
    expect(resolveEvTargetPowerConfirmedProfile(config, 5_520).steps.at(-1))
      .toMatchObject({ id: '24a', planningPowerW: 5_520 });
  });

  it('offers only the next candidate when a probe is due', () => {
    const config = buildConfig();
    const confirmedProfile = resolveEvTargetPowerConfirmedProfile(config);
    const due = resolveEvTargetPowerPlannerProfile({ config, confirmedProfile, nowMs: 1_000 });

    expect(due.steps.at(-1)).toMatchObject({ id: '28a', planningPowerW: 6_440 });
    expect(due.steps.some((step) => step.id === '32a')).toBe(false);
  });

  it('starts cold at the lowest safe rung and exposes only one planner probe', () => {
    const config: TargetPowerSteppedLoadConfig = {
      enabled: true,
      preset: 'ev_charger_1_phase',
      max: 7_360,
    };
    const confirmed = resolveEvTargetPowerConfirmedProfile(config);
    const planner = resolveEvTargetPowerPlannerProfile({ config, confirmedProfile: confirmed, nowMs: 1_000 });

    expect(confirmed.steps.map((step) => step.id)).toEqual(['off', '6a']);
    expect(planner.steps.map((step) => step.id)).toEqual(['off', '6a', '8a']);
  });

  it('retains an exact current rung below a higher persisted maximum', () => {
    const config = buildConfig(6_440);

    expect(resolveEvTargetPowerConfirmedProfile(config, 5_750).steps.map((step) => step.id))
      .toEqual(['off', '6a', '8a', '10a', '12a', '14a', '16a', '20a', '24a', '25a', '28a']);
  });

  it('rejects out-of-range exact evidence instead of clamping it into false proof', () => {
    const config: TargetPowerSteppedLoadConfig = {
      enabled: true,
      preset: 'ev_charger_1_phase',
      max: 7_360,
    };

    expect(resolveEvTargetPowerConfirmedProfile(config, 17_250).steps.at(-1)?.id).toBe('6a');
  });

  it('does not offer the next candidate before its persisted retry time', () => {
    const base = buildConfig();
    const config = {
      ...base,
      reachability: {
        ...base.reachability!,
        nextProbeAtMs: 2_000,
      },
    };
    const confirmedProfile = resolveEvTargetPowerConfirmedProfile(config);

    expect(resolveEvTargetPowerPlannerProfile({ config, confirmedProfile, nowMs: 1_999 }))
      .toBe(confirmedProfile);
    expect(resolveEvTargetPowerPlannerProfile({ config, confirmedProfile, nowMs: 2_000 }).steps.at(-1)?.id)
      .toBe('28a');
  });

  it('uses the confirmed maximum for synthetic target-power emulation', () => {
    const config = buildConfig();
    const capabilityObj = buildSyntheticTargetPowerCapabilityMap({
      capabilityObj: {},
      config,
      observedValue: 5_750,
    });

    expect(capabilityObj.target_power?.max).toBe(5_750);
    expect(capabilityObj.target_power?.value).toBe(5_750);
  });

  it('rejects stale reachability fingerprints and caps retry backoff at one hour', () => {
    const config = buildConfig();
    const stale = {
      ...config,
      reachability: {
        ...config.reachability!,
        profileFingerprint: 'old-profile',
      },
    };

    expect(resolveValidTargetPowerReachability(stale)).toBeUndefined();
    expect(resolveTargetPowerProbeRetryAtMs(1_000, 1)).toBe(901_000);
    expect(resolveTargetPowerProbeRetryAtMs(1_000, 2)).toBe(1_801_000);
    expect(resolveTargetPowerProbeRetryAtMs(1_000, 9)).toBe(3_601_000);
  });

  it('reports a post-command target unchanged at settlement without lowering the proven maximum', () => {
    const config = buildConfig();
    const transition = resolveTargetPowerReachabilityTransition(
      config.reachability!.profileFingerprint,
      config.reachability,
      {
        requestedPowerW: 6_440,
        confirmedMaxPowerW: 5_750,
        issuedAtMs: 1_000,
        settleWindowMs: 100,
      },
      { planningPowerW: 1_380, observedAtMs: 1_099 },
      1_100,
    );

    expect(transition).toMatchObject({
      kind: 'reported_below_request',
      observation: { planningPowerW: 1_380, observedAtMs: 1_099 },
      reachability: { maxReachedPowerW: 5_750, probeFailureCount: 1, nextProbeAtMs: 901_100 },
    });
  });

  it.each([
    undefined,
    { planningPowerW: 5_750, observedAtMs: 999 },
  ])('reports no post-command target at settlement for %j', (observation) => {
    const config = buildConfig();
    const transition = resolveTargetPowerReachabilityTransition(
      config.reachability!.profileFingerprint,
      config.reachability,
      {
        requestedPowerW: 6_440,
        confirmedMaxPowerW: 5_750,
        issuedAtMs: 1_000,
        settleWindowMs: 100,
      },
      observation,
      1_100,
    );

    expect(transition).toEqual({
      kind: 'no_post_command_report',
      reachability: {
        profileFingerprint: config.reachability!.profileFingerprint,
        maxReachedPowerW: 5_750,
        probeFailureCount: 1,
        nextProbeAtMs: 901_100,
      },
    });
  });

  it('retains backoff while advancing to an early intermediate clamp', () => {
    const config = buildConfig(5_520);
    const transition = resolveTargetPowerReachabilityTransition(
      config.reachability!.profileFingerprint,
      config.reachability,
      {
        requestedPowerW: 6_440,
        confirmedMaxPowerW: 5_520,
        issuedAtMs: 1_000,
        settleWindowMs: 100,
      },
      { planningPowerW: 5_750, observedAtMs: 1_050 },
      2_000,
    );

    expect(transition).toMatchObject({
      kind: 'reported_below_request',
      observation: { planningPowerW: 5_750, observedAtMs: 1_050 },
      reachability: {
        maxReachedPowerW: 5_750,
        probeFailureCount: 1,
        nextProbeAtMs: 902_000,
      },
    });
  });

  it('captures a settled exact intermediate rung without lowering prior proof', () => {
    const config = buildConfig(5_520);
    const transition = resolveTargetPowerReachabilityTransition(
      config.reachability!.profileFingerprint,
      config.reachability,
      {
        requestedPowerW: 6_440,
        confirmedMaxPowerW: 5_520,
        issuedAtMs: 1_000,
        settleWindowMs: 100,
      },
      { planningPowerW: 5_750, observedAtMs: 1_500 },
      2_000,
    );

    expect(transition).toMatchObject({
      kind: 'reported_below_request',
      observation: { planningPowerW: 5_750, observedAtMs: 1_500 },
      reachability: { maxReachedPowerW: 5_750, probeFailureCount: 1 },
    });
  });
});
