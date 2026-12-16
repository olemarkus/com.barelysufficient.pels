import type { Actuator } from '../actuator/deviceActuator';
import { getLogger } from '../logging/logger';
import type { CarWakeSource } from '../ports/carWake';

const logger = getLogger('executor/car-wake');

/**
 * Wakes per stretch without charging. A car that stays idle after two is full,
 * on its own schedule or out of reach, and each wake costs it 12 V battery and
 * may cost its owner a paid or rate-limited request.
 */
export const CAR_WAKE_MAX_ATTEMPTS = 2;
export const CAR_WAKE_RETRY_MS = 10 * 60 * 1000;

type WakeBudget = { carId: string; idleSinceMs: number; attempts: number; lastAttemptAtMs: number };

/**
 * Wakes a car that has not answered a start PELS sent. The source decides which
 * starts those are; this owns the budget, which outlives PELS pausing and
 * starting the charger again and ends only when the car charges or is unplugged.
 */
export class CarWakeExecutor {
  private readonly budgets = new Map<string, WakeBudget>();

  constructor(
    private readonly source: CarWakeSource,
    private readonly actuator: Pick<Actuator, 'apply'>,
    private readonly isSimulation: () => boolean,
  ) {}

  async tick(nowMs: number): Promise<void> {
    if (this.isSimulation()) return;
    await Promise.all(this.source.unansweredStarts().map(({ chargerId, carId, idleSinceMs }) => {
      const spent = this.budgets.get(chargerId);
      const current = spent?.carId === carId && spent.idleSinceMs === idleSinceMs ? spent : undefined;
      if (current && (current.attempts >= CAR_WAKE_MAX_ATTEMPTS
        || nowMs - current.lastAttemptAtMs < CAR_WAKE_RETRY_MS)) return undefined;
      const attempt = (current?.attempts ?? 0) + 1;
      // Spent before the request: one that fails or gets no answer may still have reached the car.
      this.budgets.set(chargerId, { carId, idleSinceMs, attempts: attempt, lastAttemptAtMs: nowMs });
      return this.wake(chargerId, carId, attempt);
    }));
  }

  private async wake(chargerId: string, carId: string, attempt: number): Promise<void> {
    try {
      const { requested } = await this.actuator.apply({ kind: 'car_wake', deviceId: carId });
      const event = requested ? 'ev_car_wake_requested' : 'ev_car_wake_unavailable';
      logger.info({ event, chargerId, carId, attempt });
    } catch (err) {
      logger.warn({ event: 'ev_car_wake_failed', chargerId, carId, attempt, err });
    }
  }
}
