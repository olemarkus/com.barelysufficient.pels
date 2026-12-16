import { CarWakeHost } from '../../lib/device/carWakeHost';
import { homeyDevice } from '../helpers/homeyDevicePayload';

const START = { chargerId: 'charger', carId: 'car', idleSinceMs: 1 };
const car = (driverId: string, available = true) => homeyDevice({
  id: 'car', name: 'Car', class: 'car', driverId, ownerUri: driverId.split(':').slice(0, 3).join(':'),
  available, ready: true,
}, { measure_battery: 40 }, new Date(0).toISOString());

function setup(device: ReturnType<typeof car>, { cards = [] as string[], configured = true } = {}) {
  const runAction = vi.fn(async () => undefined);
  const host = new CarWakeHost(
    { unansweredPelsStarts: () => [START] },
    { status: () => ({ configured, state: configured ? 'ready' : 'not_configured' }), runAction },
    { resolve: async (pick) => pick(new Set(cards)) },
    () => [device],
  );
  return { host, runAction };
}

describe('CarWakeHost', () => {
  it.each([
    ['homey:app:com.tesla.car', 'car', 'car_wake_up', { wait: 'continue' }],
    ['homey:app:com.adamnoren.tessie', 'car', 'wake', {}],
    ['homey:app:com.martech.stellantisvehicles', 'MyCitroen', 'wakeup_mycitroen', {}],
    ['homey:app:com.martech.stellantisvehicles', 'MyDS', 'wakeup_myds', {}],
    ['homey:app:com.martech.stellantisvehicles', 'MyOpel', 'wakeup_myopel', {}],
    ['homey:app:com.martech.stellantisvehicles', 'MyPeugeot', 'wakeup_mypeugeot', {}],
  ])('wakes a car of %s driver %s with %s', async (ownerUri, driver, card, args) => {
    const cardId = `${ownerUri}:${card}`;
    const { host, runAction } = setup(car(`${ownerUri}:${driver}`), { cards: [cardId] });
    expect(host.unansweredStarts()).toEqual([START]);
    await expect(host.request('car')).resolves.toBe(true);
    expect(runAction).toHaveBeenCalledWith(
      'car', { ownerUri, cardId, args: { device: { id: 'car' }, ...args } }, 'car_wake', expect.any(Function),
    );
  });

  it('offers no car whose app has no wake card, that Homey reports unavailable, or without an API key', () => {
    expect(setup(car('homey:app:com.volvocars:cvehicle')).host.unansweredStarts()).toEqual([]);
    expect(setup(car('homey:app:com.adamnoren.tessie:car', false)).host.unansweredStarts()).toEqual([]);
    expect(setup(car('homey:app:com.adamnoren.tessie:car'), { configured: false }).host.unansweredStarts()).toEqual([]);
  });

  it('sends nothing when the installed app does not list its wake card', async () => {
    const { host, runAction } = setup(car('homey:app:com.adamnoren.tessie:car'));
    await expect(host.request('car')).resolves.toBe(false);
    expect(runAction).not.toHaveBeenCalled();
  });
});
