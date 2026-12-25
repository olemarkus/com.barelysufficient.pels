/**
 * When the device snapshot is refreshed: the single-flight refresh loop and the
 * clocks that drive it — the device poll, the twice-hourly status log, the
 * stuck-confirmation poll and the post-actuation refresh — with the latch that
 * stops them all.
 *
 * It lives here, not in `setup/`, because it is runtime state (`setup/AGENTS.md`
 * § "No state"), built the way `targetPowerProbeScheduler.ts` is. The refresh
 * cycle itself fans out across plan, power and home, so it stays in `setup/`
 * and is handed in as a function. So is the plan's answer to "was a target
 * command still awaiting confirmation last sent within this span?"; choosing
 * the span and refreshing on that answer is this scheduler's job.
 */
import { getComponentLogger, getDebugEmitter } from '../logging/logger';
import { runWithoutContext } from '../logging/alsContext';
import { normalizeError } from '../utils/errorUtils';
import { countRefreshCaller } from './transport/refreshWorkload';
import { createSingleFlightLoop } from '../utils/singleFlightLoop';
import type { TimerRegistry } from '../utils/timerRegistry';
import type { DeviceTransportPort } from './deviceTransport';

const PERIODIC_STATUS_MINUTE_INTERVALS = [25, 55];
// A target command no device has confirmed this long after PELS last sent it
// is stuck, and the scheduler asks the plan about stuck commands this often.
// One value for both, so a command is read again at most one poll after it
// becomes stuck. The fast poll stops after `TARGET_CONFIRMATION_FAST_POLL_SPAN_MS`
// (below).
const TARGET_CONFIRMATION_STUCK_POLL_MS = 60 * 1000;
const POST_ACTUATION_REFRESH_DELAY_MS = 5_000;
// The app's device poll. A Homey driver pushes a capability only on value
// CHANGE, so a device that keeps doing the same thing sends nothing — and the
// EV car-link probe's correlation pass runs over the FETCHED device list
// (`observeEvCarLinkAndResubscribe`), which is also where a class-`car` device,
// dropped at parse, becomes visible at all. Something has to ask.
//
// This is a poll, not a verdict about any device. It used to be gated on a
// 40-minute per-device "stale observation" window, which meant the app polled
// whenever some device happened to have been quiet for a while — an arbitrary
// trigger dressed up as a health signal, and one that produced a
// `stale_device_observation_refresh` log line per window per device for the
// entire uptime. In production that gate was open continuously, so the app in
// fact fetched every managed device roughly once a minute. The gate is gone and
// the cadence is now stated outright, at the slowest value nothing needs faster
// than: the tightest consumer is the EV car-link probe (a car's `measure_battery`
// only reaches PELS on a fetch), and a charging session tolerates 5 minutes.
//
// This is the app's ONLY device fetch loop. The `:25`/`:55` timer below used to
// fetch too; it now only writes the periodic status log, because a second
// fetcher on a coarser schedule adds nothing a 5-minute poll has not already
// done.
const DEVICE_POLL_INTERVAL_MS = 5 * 60 * 1000;
// How long after a target command's latest send the stuck poll keeps reading.
// The fast poll only confirms a recent write sooner than the device poll would.
// Once the latest send is one device-poll interval old, the device poll has in
// the normal course read the device since then, so a further fast read adds
// nothing. Without this bound, a device that accepts a setpoint and never
// reports it back is read every minute for as long as the command stays
// pending. Past the span the device poll alone confirms a late echo; a retry is
// a new send and opens the span again. With a 1-minute poll and a 5-minute
// span, one send gets at most four fast reads.
const TARGET_CONFIRMATION_FAST_POLL_SPAN_MS = DEVICE_POLL_INTERVAL_MS;

export type SnapshotRefreshOptions = {
  fast?: boolean;
  targeted?: boolean;
  /** A report refresh reads these views without taking the scheduled confirmation. */
  reportedDeviceIds?: readonly string[];
  recordHomeyEnergySample?: boolean;
  emitFlowBackedRefresh?: boolean;
  /** Read only the devices PELS wrote since the last read (`SnapshotRefreshService`). */
  writtenDevicesOnly?: boolean;
};

/** One pass of the refresh loop: the transport to read, and the intent. */
type SnapshotRefreshRequest = {
  transport: DeviceTransportPort;
  options: SnapshotRefreshOptions;
};

function widenReadScope(options: SnapshotRefreshOptions, other: SnapshotRefreshOptions): SnapshotRefreshOptions {
  const scoped = (request: SnapshotRefreshOptions) => request.writtenDevicesOnly || request.reportedDeviceIds;
  const narrow = Boolean(scoped(options) && scoped(other));
  const reports = narrow
    ? [...new Set([...(options.reportedDeviceIds ?? []), ...(other.reportedDeviceIds ?? [])])]
    : [];
  return {
    ...options,
    reportedDeviceIds: reports.length ? reports : undefined,
    targeted: options.targeted === true && other.targeted === true,
    writtenDevicesOnly: narrow && (options.writtenDevicesOnly === true || other.writtenDevicesOnly === true),
  };
}

const logger = getComponentLogger('snapshot');

export class SnapshotRefreshScheduler {
  private stopped = true;

  /**
   * One refresh at a time, with a single queued re-run. A caller arriving
   * mid-refresh awaits the loop, so `/ui_refresh_devices` sees the post-refresh
   * in-memory snapshot rather than returning while the refresh is still
   * running; a synchronously re-entrant caller queues and returns instead,
   * because awaiting there would be awaiting its own frame.
   *
   * Only queued requests share a read scope. Repeating the completed poll
   * for an early step report could take writes still awaiting confirmation.
   * Keep the cycle's sampling policy. A re-run clears
   * `emitFlowBackedRefresh` so the Flow-backed refresh is emitted once per drain.
   */
  private readonly loop = createSingleFlightLoop<SnapshotRefreshRequest>({
    run: (request) => this.runCycle(request.transport, request.options),
    mergeQueued: (existing, incoming) => ({
      ...incoming,
      options: widenReadScope(incoming.options, existing.options),
    }),
    nextRequest: (queued, ran) => ({
      ...ran,
      options: {
        ...ran.options,
        targeted: queued.options.targeted === true,
        reportedDeviceIds: queued.options.reportedDeviceIds,
        writtenDevicesOnly: queued.options.writtenDevicesOnly === true,
        emitFlowBackedRefresh: false,
      },
    }),
    mayContinue: () => !this.stopped,
    onRequest: ({ join }) => {
      if (join === 'started') return;
      getDebugEmitter('snapshot', 'devices')({
        event: 'snapshot_refresh_coalesced',
        mode: join === 'joined' ? 'awaiting_in_flight' : 'queued',
      });
    },
    onRerun: () => {},
  });

  constructor(
    private readonly timers: TimerRegistry,
    private readonly getNow: () => Date,
    /** The transport to refresh from; `undefined` before device management starts. */
    private readonly getTransport: () => DeviceTransportPort | undefined,
    /** One refresh cycle over `transport`, owned by the wiring that fans it out. */
    private readonly runCycle: (transport: DeviceTransportPort, options: SnapshotRefreshOptions) => Promise<void>,
    private readonly logPeriodicStatus: (options: { includeDeviceHealth: boolean }) => void,
    /**
     * The plan's answer: was a target command still awaiting confirmation last
     * sent at least `minAgeMs` and less than `maxAgeMs` ago?
     */
    private readonly hasPendingTargetCommandSentBetween: (minAgeMs: number, maxAgeMs: number) => boolean,
  ) {}

  start(): void {
    this.stopped = false;
    this.schedulePeriodicStatusLog();
    this.scheduleNextDevicePoll();
    this.timers.registerInterval(
      'targetConfirmationPoll',
      setInterval(() => {
        this.pollStuckTargetConfirmations()
          .catch((error) => logger.error({
            event: 'stuck_target_confirmation_poll_failed',
            err: normalizeError(error),
          }));
      }, TARGET_CONFIRMATION_STUCK_POLL_MS),
    );
  }

  stop(): void {
    this.stopped = true;
    this.timers.clear('periodicStatus');
    this.timers.clear('devicePoll');
    this.timers.clear('targetConfirmationPoll');
    this.timers.clear('postActuationRefresh');
  }

  async refresh(options: SnapshotRefreshOptions = {}): Promise<void> {
    const transport = this.getTransport();
    if (!transport) return;
    // Every snapshot cycle; the poll, post-actuation and stuck-confirmation
    // counters above say which of them the scheduler started itself.
    countRefreshCaller('snapshot_cycle');
    await this.loop.request({
      transport,
      // Normalized here so the re-run policy above only has to clear it.
      options: { ...options, emitFlowBackedRefresh: options.emitFlowBackedRefresh !== false },
    });
  }

  /**
   * Whether a post-actuation refresh is already armed. The timer registry owns
   * the handle, and "is one pending?" is the only question any caller ever asked
   * of it — so it answers that, rather than handing out a handle for a caller to
   * null-check.
   */
  hasPendingPostActuationRefresh(): boolean {
    return this.timers.has('postActuationRefresh');
  }

  /**
   * Read the devices a command needs confirmed. A switch or setpoint write is
   * confirmed by Homey's echo, which arrives before the write returns, so the
   * read runs only for what an echo did not settle: a command a Flow card or a
   * battery app carried out, a write a vendor adapter routed elsewhere, or a
   * write with no echo (`DeviceTransport.hasCommandAwaitingRead`).
   */
  schedulePostActuationRefresh(): void {
    if (this.timers.has('postActuationRefresh')) {
      getDebugEmitter('snapshot', 'plan')({
        event: 'post_actuation_refresh_skipped',
        reason: 'already_scheduled',
      });
      return;
    }
    if (this.getTransport()?.hasCommandAwaitingRead() !== true) {
      countRefreshCaller('post_actuation_settled_by_echo');
      getDebugEmitter('snapshot', 'plan')({
        event: 'post_actuation_refresh_skipped',
        reason: 'settled_by_echo',
      });
      return;
    }

    getDebugEmitter('snapshot', 'plan')({
      event: 'post_actuation_refresh_scheduled',
      delayMs: POST_ACTUATION_REFRESH_DELAY_MS,
    });
    runWithoutContext(() => (
      this.timers.registerTimeout('postActuationRefresh', setTimeout(async () => {
        this.timers.clear('postActuationRefresh');
        getDebugEmitter('snapshot', 'plan')({
          event: 'post_actuation_refresh_running',
        });
        try {
          countRefreshCaller('post_actuation');
          // Confirming the writes needs only the written devices (`writtenDevicesOnly`).
          await this.refresh({ targeted: true, recordHomeyEnergySample: false, writtenDevicesOnly: true });
        } catch (error) {
          logger.error({
            event: 'post_actuation_snapshot_refresh_failed',
            err: normalizeError(error),
          });
        }
      }, POST_ACTUATION_REFRESH_DELAY_MS))
    ));
  }

  /**
   * The twice-hourly status log. It used to fetch every device first and report
   * device health only if that fetch succeeded; the device poll owns fetching
   * now, so this reports on the committed snapshot — which is the device health,
   * never more than `DEVICE_POLL_INTERVAL_MS` old.
   */
  schedulePeriodicStatusLog(): void {
    const now = this.getNow();
    const currentMinute = now.getMinutes();
    const nextMinute = PERIODIC_STATUS_MINUTE_INTERVALS.find((minute) => minute > currentMinute);

    const next = new Date(now);
    if (nextMinute !== undefined) {
      next.setMinutes(nextMinute, 0, 0);
    } else {
      next.setHours(now.getHours() + 1, PERIODIC_STATUS_MINUTE_INTERVALS[0], 0, 0);
    }

    this.timers.registerTimeout('periodicStatus', setTimeout(() => {
      this.timers.clear('periodicStatus');
      try {
        this.logPeriodicStatus({ includeDeviceHealth: true });
      } finally {
        if (!this.stopped) this.schedulePeriodicStatusLog();
      }
    }, next.getTime() - now.getTime()));
  }

  /**
   * Refresh when the plan holds a target command no device has confirmed in
   * time, while its latest send is still recent enough for a fast read to help.
   */
  private async pollStuckTargetConfirmations(): Promise<void> {
    if (!this.hasPendingTargetCommandSentBetween(
      TARGET_CONFIRMATION_STUCK_POLL_MS,
      TARGET_CONFIRMATION_FAST_POLL_SPAN_MS,
    )) return;
    getDebugEmitter('snapshot', 'devices')({
      event: 'stuck_target_confirmation_poll',
      thresholdMs: TARGET_CONFIRMATION_STUCK_POLL_MS,
      spanMs: TARGET_CONFIRMATION_FAST_POLL_SPAN_MS,
    });
    countRefreshCaller('stuck_confirmation');
    await this.refresh({ targeted: true });
  }

  /**
   * Self-rescheduling rather than an interval so a slow refresh cannot stack
   * polls on top of itself. `refresh` already coalesces a concurrent caller,
   * but not queueing in the first place is cheaper.
   *
   * The registry owns the handle: `registerTimeout` clears any timer already
   * under this key, so re-arming needs no local copy to check first.
   */
  private scheduleNextDevicePoll(): void {
    if (this.stopped) return;
    this.timers.registerTimeout(
      'devicePoll',
      setTimeout(async () => {
        this.timers.clear('devicePoll');
        try {
          countRefreshCaller('device_poll');
          await this.refresh({ targeted: true });
        } catch (error) {
          logger.error({
            event: 'device_poll_failed',
            err: normalizeError(error),
          });
        } finally {
          this.scheduleNextDevicePoll();
        }
      }, DEVICE_POLL_INTERVAL_MS),
    );
  }
}
