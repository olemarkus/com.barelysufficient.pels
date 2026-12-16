import type { CarWakeSource, UnansweredCarStart } from '../ports/carWake';
import type { HomeyDeviceLike } from '../utils/types';
import type { CarWakeAction } from './deviceAdapter';
import { getDeviceAdapter } from './deviceAdapterRegistry';
import type { EvNoDrawWatch } from './evNoDrawWatch';
import { resolveDeviceActionCard } from './flowActionCards';
import type { FlowActionCardInventory } from './flowActionCardInventory';
import type { HomeyActionAccess } from './transport/homeyActionAccess';

/**
 * Wakes a car through its app's own Flow action card, run with the owner's
 * Homey API key (`HomeyActionAccess`). The integration names the card
 * (`DeviceAdapter.carWakeAction`). When to wake, and how often, is the
 * executor's (`lib/executor/carWakeExecutor.ts`).
 */
export class CarWakeHost implements CarWakeSource {
  constructor(
    private readonly watch: Pick<EvNoDrawWatch, 'unansweredPelsStarts'>,
    private readonly access: Pick<HomeyActionAccess, 'status' | 'runAction'>,
    private readonly cards: Pick<FlowActionCardInventory, 'resolve'>,
    private readonly getDevices: () => readonly HomeyDeviceLike[],
  ) {}

  unansweredStarts(): readonly UnansweredCarStart[] {
    const starts = this.watch.unansweredPelsStarts();
    if (starts.length === 0 || !this.access.status().configured) return [];
    return starts.filter(({ carId }) => this.actionOf(carId).kind === 'app_action');
  }

  /** Run the car's wake card; false when its app does not offer one now. */
  async request(carId: string): Promise<boolean> {
    const wake = this.actionOf(carId);
    if (wake.kind === 'none') return false;
    const action = await this.cards.resolve((cards) => resolveDeviceActionCard(cards, wake.appUri, wake.step));
    if (action === undefined) return false;
    await this.access.runAction(carId, action, 'car_wake', () => undefined);
    return true;
  }

  private actionOf(carId: string): CarWakeAction {
    const car = this.getDevices().find(({ id }) => id === carId);
    return car?.available ? getDeviceAdapter(car).carWakeAction(car) : { kind: 'none' };
  }
}
