import { foldChargingInstallations } from '../../lib/planInput/chargingInstallationFold';
import type { PlanInputSnapshotDevice } from '../../lib/planInput/runtimeDeviceRead';

const adapterOf = (id: string) => ({
  activationEnabled: false,
  chargingInstallation: {
    id: 'inst', role: id === 'main' ? 'main' : 'secondary', mainId: 'main', memberIds: ['main', 'second', 'third'],
  },
});
const member = (id: string, drawKw: number, on: boolean, evChargingState = drawKw > 0 ? 'plugged_in_charging' : 'plugged_in_paused') => ({
  id, available: true, controlModel: 'binary_power', measuredPowerKw: drawKw, measuredPowerIsDirectMeasurement: true,
  evChargingState, binaryControl: { on }, controlAdapter: adapterOf(id),
}) as unknown as PlanInputSnapshotDevice;
const noLevel = { readChargingInstallationLevelW: () => undefined };

describe('foldChargingInstallations', () => {
  it('plans the installation as one entry with the summed draw, leaving each member\'s own reading', () => {
    const devices = [
      member('main', 1.5, true), member('second', 4, true),
      member('third', 0, false), { id: 'heater', measuredPowerKw: 2 } as PlanInputSnapshotDevice,
    ];
    const folded = foldChargingInstallations(devices, noLevel);
    expect(folded.map((device) => [device.id, device.measuredPowerKw])).toEqual([
      ['main', 1.5], ['second', 4], ['third', 0], ['heater', 2],
    ]);
    expect(folded[0]?.chargingInstallationLoad).toEqual({
      control: 'switch_only', currentDrawKw: 5.5, eligibleMemberIds: ['main', 'second', 'third'], running: true, charging: true,
    });
    expect(folded[1]?.chargingInstallationLoad).toBeUndefined();
  });

  it('reads the installation on while any member is on', () => {
    const [main] = foldChargingInstallations(
      [member('main', 0, false), member('second', 4, true)], noLevel,
    );
    expect(main?.binaryControl).toEqual({ on: false });
    expect(main?.chargingInstallationLoad?.running).toBe(true);
  });

  it('can prepare a step with the chargers off and the shared level unreadable', () => {
    const devices = [member('main', 0, false), member('second', 0, false)];
    const [main] = foldChargingInstallations(devices, noLevel);
    expect(main?.chargingInstallationLoad).toEqual({
      control: 'step', currentDrawKw: 0, eligibleMemberIds: ['main', 'second'], running: false, charging: false,
    });
  });

  it.each(['plugged_in_finished', 'plugged_in_car_stopped', 'plugged_out'])(
    'does not read the installation on for a charger left on with its car %s', (state) => {
      const [main] = foldChargingInstallations(
        [member('main', 0, false, 'plugged_in_awaiting_start'), member('second', 0, true, state)], noLevel,
      );
      expect(main?.chargingInstallationLoad).toMatchObject({ eligibleMemberIds: ['main'], running: false, charging: false });
    },
  );

  it('reads the installation on while a finished car still draws', () => {
    const [main] = foldChargingInstallations(
      [member('main', 0, false, 'plugged_in_awaiting_start'), member('second', 2, true, 'plugged_in_finished')], noLevel,
    );
    expect(main?.chargingInstallationLoad).toMatchObject({ eligibleMemberIds: ['main', 'second'], running: true, currentDrawKw: 2 });
  });

  it('reads the installation on, with no car charging, while a paused car may still start', () => {
    const [main] = foldChargingInstallations(
      [member('main', 0, false, 'plugged_in_finished'), member('second', 0, true)], noLevel,
    );
    expect(main?.chargingInstallationLoad).toMatchObject({ running: true, charging: false });
  });

  it('leaves a list without a charging installation as it is', () => {
    const devices = [{ id: 'heater', measuredPowerKw: 2 } as PlanInputSnapshotDevice];
    expect(foldChargingInstallations(devices, noLevel)).toEqual(devices);
  });
});
