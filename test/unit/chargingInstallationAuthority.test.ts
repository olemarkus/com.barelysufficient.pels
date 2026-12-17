import { describe, expect, it } from 'vitest';
import { ChargingInstallationPlan } from '../../lib/plan/chargingInstallationPlan';
import { buildIdentityDecorationBundle } from '../../lib/plan/planBuilderDecoration';
import { buildPlanInputDevice } from '../utils/planTestUtils';

const adapter = {
  kind: 'capability_adapter' as const, activationRequired: false, activationEnabled: false,
  chargingInstallation: { id: 'installation', mainId: 'main', memberIds: ['main', 'second'] },
};

const main = buildPlanInputDevice({
  id: 'main', isEvCharger: true, controllable: true, currentDrawKw: 1.5, budgetExempt: true,
  controlAdapter: adapter, chargingInstallationLoad: {
    level: { stepId: 'steady', watts: 3000 }, control: 'switch_only', currentDrawKw: 3, running: true,
  },
});

describe('shared charging current authority', () => {
  it('does not combine an exemption and boost from distinct members', () => {
    const second = buildPlanInputDevice({
      id: 'second', isEvCharger: true, controllable: true, currentDrawKw: 1.5, forceBoostActive: true,
      controlAdapter: adapter, reservesStartupPower: true,
    });
    const installation = new ChargingInstallationPlan(buildIdentityDecorationBundle([main, second]));
    const shared = installation.forCapacity().admittedDevices.find(({ id }) => id === 'main');
    expect(shared).toMatchObject({ budgetExempt: false, forceBoostActive: false, reservesStartupPower: false });
    expect(installation.usageDevices).toEqual([main, second]);
  });

  it('withholds a lone member exemption if another configured member cannot be observed', () => {
    const installation = new ChargingInstallationPlan(buildIdentityDecorationBundle([main]));
    expect(installation.forCapacity().admittedDevices[0]?.budgetExempt).toBe(false);
  });
});
