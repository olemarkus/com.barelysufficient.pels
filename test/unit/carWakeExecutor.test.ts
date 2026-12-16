import { CAR_WAKE_RETRY_MS, CarWakeExecutor } from '../../lib/executor/carWakeExecutor';
import type { ActuatorOutcome } from '../../lib/actuator/deviceCommand';
import type { UnansweredCarStart } from '../../lib/ports/carWake';

const START: UnansweredCarStart = { chargerId: 'charger', carId: 'car', idleSinceMs: 1_000 };
const NOW = 10_000_000;

function setup() {
  const state = { starts: [START] as UnansweredCarStart[], simulation: false };
  const apply = vi.fn(async (): Promise<ActuatorOutcome> => ({ requested: true, kind: 'car_wake' }));
  const executor = new CarWakeExecutor({ unansweredStarts: () => state.starts }, { apply }, () => state.simulation);
  return { state, apply, executor };
}

describe('CarWakeExecutor', () => {
  it('wakes twice, ten minutes apart, and then leaves the car alone', async () => {
    const { apply, executor } = setup();
    await executor.tick(NOW);
    expect(apply).toHaveBeenCalledWith({ kind: 'car_wake', deviceId: 'car' });
    await executor.tick(NOW + CAR_WAKE_RETRY_MS - 1);
    expect(apply).toHaveBeenCalledTimes(1);
    await executor.tick(NOW + CAR_WAKE_RETRY_MS);
    await executor.tick(NOW + 10 * CAR_WAKE_RETRY_MS);
    expect(apply).toHaveBeenCalledTimes(2);
  });

  it('keeps the budget across a pause, and renews it once the car has charged', async () => {
    const { state, apply, executor } = setup();
    await executor.tick(NOW);
    await executor.tick(NOW + CAR_WAKE_RETRY_MS);
    state.starts = [];
    await executor.tick(NOW + 2 * CAR_WAKE_RETRY_MS);
    state.starts = [START];
    await executor.tick(NOW + 3 * CAR_WAKE_RETRY_MS);
    expect(apply).toHaveBeenCalledTimes(2);

    state.starts = [{ ...START, idleSinceMs: NOW }];
    await executor.tick(NOW + 4 * CAR_WAKE_RETRY_MS);
    expect(apply).toHaveBeenCalledTimes(3);
  });

  it('spends the budget on a wake that fails', async () => {
    const { apply, executor } = setup();
    apply.mockRejectedValue(new Error('no answer'));
    await executor.tick(NOW);
    await executor.tick(NOW + 30_000);
    expect(apply).toHaveBeenCalledTimes(1);
  });

  it('wakes nothing in simulation', async () => {
    const { state, apply, executor } = setup();
    state.simulation = true;
    await executor.tick(NOW);
    expect(apply).not.toHaveBeenCalled();
  });
});
