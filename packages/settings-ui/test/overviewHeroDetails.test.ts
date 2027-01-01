import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { emitHomeyEvent, installHomeyMock, type MockHomeyClient } from './helpers/homeyApiMock.ts';
import { setHomeyClient } from '../src/ui/homey.ts';
import { refreshHomeScope } from '../src/ui/homeScope.ts';
import { initRealtimeListeners } from '../src/ui/realtime.ts';
import { beginOverviewVisit } from '../src/ui/planRedesign.ts';
import { state } from '../src/ui/state.ts';
import { buildPlanMeta, projectedPeriod } from './helpers/planMetaFixture.ts';
import { uiDeviceFixture } from './helpers/deviceStatusFixture.ts';

// Whether the hero's Details start open is decided once per visit to the
// Overview. Plans arrive every few seconds, and the page must not move under
// the owner, so after that only a tap opens or closes them.

const devices = [uiDeviceFixture({ id: 'heater', currentState: 'off', plannedState: 'shed', currentDrawKw: 0 })];
const CALM = { meta: buildPlanMeta(), devices };
const ALARMING = {
  meta: buildPlanMeta({ capacityPeriodProjection: projectedPeriod(13, true), reliefExhausted: true }), devices,
};

let homey: MockHomeyClient;

const hero = (): HTMLElement => document.querySelector<HTMLElement>('.plan-hero')!;
const details = (): HTMLDetailsElement => hero().querySelector('details')!;
const isAlarming = (): boolean => hero().hasAttribute('data-alarming');

const pushPlan = async (plan: unknown): Promise<void> => {
  emitHomeyEvent(homey, 'plan_updated', plan);
  await new Promise((resolve) => { setTimeout(resolve, 0); });
};
const visitOverview = async (plan: unknown): Promise<void> => {
  beginOverviewVisit();
  await pushPlan(plan);
};

describe('the Overview hero\'s Details', () => {
  // One mount for the file: the Overview looks its surface up once.
  beforeAll(async () => {
    document.body.innerHTML = '<section id="overview-panel"><div id="plan-redesign-surface"></div></section>';
    homey = installHomeyMock();
    setHomeyClient(homey as never);
    await refreshHomeScope();
    state.devicesLoaded = true;
    initRealtimeListeners();
  });

  beforeEach(() => visitOverview(CALM));

  afterAll(() => {
    setHomeyClient(null);
    document.body.innerHTML = '';
  });

  it('stay closed when the owner becomes needed mid-visit, and open on the next visit', async () => {
    expect(details().open).toBe(false);
    await pushPlan(ALARMING);
    expect(isAlarming()).toBe(true);
    expect(details().open).toBe(false);

    await visitOverview(ALARMING);
    expect(details().open).toBe(true);
  });

  it('stay open when calm returns, and closed once the owner closed them', async () => {
    await visitOverview(ALARMING);
    await pushPlan(CALM);
    expect(isAlarming()).toBe(false);
    expect(details().open).toBe(true);

    details().open = false;
    await pushPlan(ALARMING);
    expect(details().open).toBe(false);
  });

  it('remember the owner’s choice through a plan with nothing to list', async () => {
    details().open = true;
    // No limit, no managed device and no price: there is nothing behind the answer.
    await pushPlan({ meta: buildPlanMeta({
      capacitySoftLimitKw: null, softLimitKw: null, softLimitSource: null, capacityPeriodProjection: { kind: 'none' },
    }), devices: [] });
    expect(details().hidden).toBe(true);
    await pushPlan(CALM);
    expect(details().hidden).toBe(false);
    expect(details().open).toBe(true);
  });

  it('wait for the first plan of the visit rather than judge the one left from last time', async () => {
    beginOverviewVisit();
    expect(details().open).toBe(false);
    await pushPlan(ALARMING);
    expect(details().open).toBe(true);
  });
});
