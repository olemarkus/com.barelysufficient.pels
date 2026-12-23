/**
 * The Flow scan behind built-in device control, and what PELS does with its
 * answer (notes/native-wiring/README.md).
 *
 * A scan reads the owner's Homey Flows (`detectNativeWiringConflicts`) and
 * decides which Hoiax or Easee devices native wiring
 * auto-enables, which of them a Flow conflicts with, and the Flow list the
 * charging-current routes (Tesla, Zaptec, Futurehome) are held back by
 * (`ChargingCurrentControl.acceptFlowFacts`). The same scan finds the Flow
 * cards that admit saved manual stepped-load profiles. An accepted change
 * re-reads the affected device views and rebuilds the plan. A failure restores
 * the previous decisions, so the next scan is not taken as "no change"
 * and retries.
 *
 * Every scan runs through one `FlowConflictRefreshCoordinator`: background
 * scans are dropped while one is pending, and an explicit check queues behind
 * it, so no two applies overlap and a rollback restores what was in effect
 * before its own scan. Ordinary charging-current reads use accepted facts.
 *
 * A device whose app restarts leaves the inventory for a few seconds. A scan in
 * that gap checks the Flows against the writes the device last declared, so its
 * decision and its conflict hold instead of lapsing until the next scan.
 *
 * The auto-enable decisions are in memory only, recomputed by the first scan
 * after a boot; an owner's explicit entry in `native_ev_wiring_devices`
 * always takes precedence over them. The conflicts are kept across a restart
 * (`NativeFlowConflictState`).
 */
import type {
  DeviceDescriptorRead, TargetDeviceSnapshot, PendingSteppedLoad,
} from '../../packages/contracts/src/types';
import type { ChargingCurrentRead } from '../../packages/contracts/src/chargingControl';
import type { PlanRebuildOutcome } from '../planContract/planActuationResult';
import type { AcceptedFlowConflictSlice, NativeFlowConflicts } from '../flowApi/acceptedFlowConflictStore';
import {
  FlowConflictRefreshCoordinator,
  type FlowConflictRefreshResult,
} from '../flowApi/flowConflictRefreshCoordinator';
import type { FlowReadResult } from '../flowApi/readUserFlows';
import type { SteppedLoadFlowCards, UserFlowFacts } from '../flowApi/userFlows';
import { getLogger } from '../logging/logger';
import { normalizeError } from '../utils/errorUtils';
import type { ShutdownLatch } from '../utils/shutdownLatch';
import { resolveNativeWiringEnabled } from './builtInControlFlowGate';
import type { ChargingCurrentControl } from './chargingCurrentControl';
import type { DeviceControlSettings } from './deviceControlSettings';
import { NativeFlowConflictState } from './nativeFlowConflictState';
import {
  detectNativeWiringConflicts, type FlowConflictDescriptor, type NativeWiringConflictDetection,
} from './nativeWiringConflictProbe';
import { getRawFromHomeyApi, readKeyedFromHomeyApi } from './transport/managerHomeyApi';
import { RouteViewReadFailedError } from './transport/snapshotRouteRefresh';

const DETECTION_MAX_ATTEMPTS = 3;
const DETECTION_RETRY_DELAY_MS = 2000;

const logger = getLogger('flow_conflict');
type BackgroundScanSource = 'startup' | 'scheduled';
type FlowScanSource = BackgroundScanSource | 'settings' | 'stepped_load_card_update';

/** How an accepted change takes effect: the snapshot is re-projected, then the plan rebuilt. */
export type FlowConflictPlanRuntime = {
  awaitSnapshotWarmup(): Promise<void>;
  reprojectRouteViews(ids: ReadonlySet<string>): Promise<void>;
  requestInventoryRefresh(): void;
  rebuildPlan(): Promise<Pick<PlanRebuildOutcome, 'failed'>>;
};

function conflictKey(conflict: NativeFlowConflicts[string] | undefined): string | undefined {
  if (!conflict) return undefined;
  return JSON.stringify([[...(conflict.conflictingCapabilities ?? [])].sort(), conflict.flowName]);
}

export class BuiltInControlFlowConflicts {
  private readonly conflicts: NativeFlowConflictState;
  private readonly coordinator = new FlowConflictRefreshCoordinator();
  private autoDecisions: Readonly<Record<string, boolean>> = {};
  /** Each device's native writes as last read, for a scan that finds it missing from the inventory. */
  private readonly lastNativeWrites = new Map<string, FlowConflictDescriptor>();
  private steppedLoadCards: SteppedLoadFlowCards | undefined;
  private readonly steppedSetupProjectionPending = new Set<string>();
  private steppedUpdateScanQueued = false;

  constructor(
    private readonly shutdown: ShutdownLatch,
    store: AcceptedFlowConflictSlice<NativeFlowConflicts>,
    private readonly ownerChoices: DeviceControlSettings,
    private readonly getDeviceDescriptors: () => readonly DeviceDescriptorRead[],
    private readonly getChargingCurrentControl: () => ChargingCurrentControl,
    private readonly planRuntime: FlowConflictPlanRuntime,
    private readonly steppedLoadCardsStore: AcceptedFlowConflictSlice<SteppedLoadFlowCards | undefined>,
  ) {
    this.conflicts = new NativeFlowConflictState(store);
  }

  /** Runs when the userdata database opens, before the transport's first parse. */
  restoreSaved(): void {
    this.conflicts.restoreSaved();
    try {
      this.steppedLoadCards = this.steppedLoadCardsStore.read();
    } catch (error) {
      logger.warn({ event: 'stepped_load_flow_cards_restore_failed', err: normalizeError(error) });
    }
  }

  steppedLoadFlowSetup(deviceId: string): PendingSteppedLoad['reason'] | 'ready' {
    if (this.steppedLoadCards === undefined) return 'unverified';
    switch (this.steppedLoadCards[deviceId]) {
      case 'both': return 'ready';
      case 'target': return 'missing_report';
      case 'report': return 'missing_trigger';
      default: return 'missing_both';
    }
  }

  /** The owner's explicit choice, else the auto-enable decision, held back while a Flow conflicts. */
  resolveNativeWiringEnabled(deviceId: string): boolean {
    return resolveNativeWiringEnabled(
      deviceId, this.ownerChoices.nativeEvWiringDevices, this.autoDecisions, this.conflicts.all,
    );
  }

  /** The accepted route for a device whose built-in level control needs activation. */
  resolveGatedStepRoute(device: Pick<TargetDeviceSnapshot, 'id' | 'controlAdapter'>):
    'native' | 'flow' | 'waiting' | undefined {
    if (device.controlAdapter?.activationAvailable !== true) return undefined;
    if (this.resolveNativeWiringEnabled(device.id)) return 'native';
    const flow = this.steppedLoadCards?.[device.id];
    if (flow === 'both') return 'flow';
    const flowChosen = this.ownerChoices.nativeEvWiringDevices[device.id] === false
      || this.conflicts.get(device.id) !== undefined;
    return flowChosen && (flow === 'target' || this.steppedLoadCards === undefined)
      ? 'flow' : 'waiting';
  }

  /** The native-write capabilities a user Flow drives on this device, for the device-detail notice. */
  getFlowConflict(deviceId: string): NativeFlowConflicts[string] | undefined {
    return this.conflicts.get(deviceId);
  }

  /** The startup scan and the periodic re-query: best-effort, and never blocks startup. */
  runBackgroundScan(source: BackgroundScanSource): void {
    if (this.shutdown.isStopped()) return;
    void this.applyBackgroundScan(source).catch((error: unknown) => {
      // The next scan re-reads the Flows, so a failed apply self-heals. Not
      // logged once tearing down, where it would hit a closing worker rpc.
      if (this.shutdown.isStopped()) return;
      logger.error({ event: 'flow_conflict_detection_failed', err: normalizeError(error) });
    });
  }

  /** A saved Flow may complete setup while another scan is already running. */
  runSteppedLoadCardUpdateScan(): void {
    if (this.shutdown.isStopped() || this.steppedUpdateScanQueued) return;
    this.steppedUpdateScanQueued = true;
    void this.coordinator.requestExplicit(() => {
      this.steppedUpdateScanQueued = false;
      return this.scanAndApply('stepped_load_card_update');
    }).catch((error: unknown) => {
      if (!this.shutdown.isStopped()) {
        logger.warn({ event: 'stepped_load_flow_card_update_scan_failed', err: normalizeError(error) });
      }
    });
  }

  applyBackgroundScan(source: BackgroundScanSource): Promise<void> {
    return this.coordinator.requestBackground(() => this.scanAndApply(source));
  }

  /** The owner's "Check again": queued behind older work, so it reads the Flows as they are now. */
  refreshForUi(): Promise<FlowConflictRefreshResult> {
    return this.coordinator.requestExplicit(() => this.scanAndApply('settings'));
  }

  /** Ordinary UI reads report the accepted route; only a scan refreshes Flow evidence. */
  readChargingCurrent(): ChargingCurrentRead[] {
    return this.getChargingCurrentControl().describeAccepted();
  }

  /** The save waits for earlier scans and uses one inventory read for both routing and validation. */
  async saveChargingCurrent(deviceId: string, body: unknown): Promise<void> {
    await this.coordinator.requestExplicit(async () => {
      if (this.shutdown.isStopped()) throw new Error('PELS is stopping. Try again.');
      const charging = this.getChargingCurrentControl();
      let flows: FlowReadResult = await charging.readFlows();
      if (this.shutdown.isStopped()) throw new Error('PELS is stopping. Try again.');
      if (flows.status === 'ok') {
        try {
          await this.apply(this.autoDecisions, this.conflicts.all, flows.facts);
        } catch (error) {
          if (!this.shutdown.isStopped()) {
            logger.warn({ event: 'charging_flow_list_apply_failed', err: normalizeError(error) });
          }
          flows = { status: 'unknown', reason: 'Flow route apply failed' };
        }
      }
      if (this.shutdown.isStopped()) throw new Error('PELS is stopping. Try again.');
      charging.save(deviceId, body, flows);
      return flows.status === 'ok' ? { state: 'resolved', flowFacts: flows.facts } : { state: 'unavailable' };
    });
  }

  delayMs(ms: number): Promise<void> {
    // A detection retry can be pending when the app tears down; resolve at once
    // so the fire-and-forget scan settles promptly instead of holding a timer.
    if (this.shutdown.isStopped()) return Promise.resolve();
    return new Promise((resolve) => { setTimeout(resolve, ms); });
  }

  private async scanAndApply(source: FlowScanSource): Promise<FlowConflictRefreshResult> {
    // The warm-up gate releases on its own timeout bound, so this never hangs
    // startup; detection then runs against a populated snapshot.
    await this.planRuntime.awaitSnapshotWarmup();
    const detection = await this.detectWithSnapshotRetry(source);
    // The read can resolve after teardown began; never refresh the snapshot or
    // rebuild the plan against a half-torn-down app.
    if (this.shutdown.isStopped() || detection.status !== 'ok') return { state: 'unavailable' };

    const decisions = Object.fromEntries(detection.autoEnableDeviceIds
      .filter((deviceId) => detection.flowFacts.steppedLoadCards[deviceId] !== 'both')
      .map((deviceId) => [deviceId, true]));
    const conflicts: NativeFlowConflicts = Object.fromEntries(
      detection.conflicts.map(({ deviceId, ...conflict }) => [deviceId, conflict]),
    );
    await this.apply(decisions, conflicts, detection.flowFacts);
    return { state: 'resolved', flowFacts: detection.flowFacts };
  }

  // Retries while the device snapshot is still empty. The warm-up gate can
  // release via its timeout bound with the snapshot not yet populated; taking
  // that empty result as final would leave conflict-free Hoiax devices
  // native-off until the next restart. A populated snapshot with no candidates
  // is final.
  //
  // An empty snapshot that survives every retry resolves to `unknown`, never an
  // empty `ok`: on a periodic re-query a transient empty snapshot would
  // otherwise clear existing auto decisions until the next tick. With genuinely
  // zero devices there is nothing to auto-enable, so nothing is lost.
  private async detectWithSnapshotRetry(source: FlowScanSource): Promise<NativeWiringConflictDetection> {
    const log = {
      // The outcome line can arrive after teardown; drop it then.
      info: (obj: Record<string, unknown>) => {
        if (!this.shutdown.isStopped()) logger.info({ ...obj, scanSource: source });
      },
    };
    for (let attempt = 1; attempt <= DETECTION_MAX_ATTEMPTS; attempt += 1) {
      if (this.shutdown.isStopped()) return { status: 'unknown' };
      const descriptors = this.getDeviceDescriptors();
      if (descriptors.length > 0) {
        return detectNativeWiringConflicts(
          { get: getRawFromHomeyApi, readKeyed: readKeyedFromHomeyApi }, this.withMissingDevices(descriptors), log,
        );
      }
      if (attempt < DETECTION_MAX_ATTEMPTS) await this.delayMs(DETECTION_RETRY_DELAY_MS);
    }
    return { status: 'unknown' };
  }

  /** A listed device answers for itself; one missing from the list keeps what it last declared. */
  private withMissingDevices(descriptors: readonly FlowConflictDescriptor[]): FlowConflictDescriptor[] {
    for (const { id, nativeWriteCapabilities } of descriptors) {
      this.lastNativeWrites.set(id, { id, nativeWriteCapabilities });
    }
    return [...this.lastNativeWrites.values()];
  }

  private async apply(
    decisions: Readonly<Record<string, boolean>>,
    conflicts: NativeFlowConflicts,
    flowFacts: UserFlowFacts,
  ): Promise<void> {
    const charging = this.getChargingCurrentControl();
    const previousFlowWrites = charging.acceptedFlowWrites;
    const affected = charging.acceptFlowFacts(flowFacts);
    this.acceptSteppedLoadCards(flowFacts.steppedLoadCards);
    for (const id of this.steppedSetupProjectionPending) affected.add(id);
    const previousDecisions = this.autoDecisions;
    const previousConflicts = this.conflicts.all;
    this.addNativeRouteChanges(affected, decisions, conflicts);
    this.autoDecisions = decisions;
    this.conflicts.accept(conflicts);
    if (affected.size === 0) return;
    try {
      await this.planRuntime.reprojectRouteViews(affected);
      const rebuild = await this.planRuntime.rebuildPlan();
      if (rebuild.failed) throw new Error('Plan rebuild failed after a Flow-conflict change');
      this.steppedSetupProjectionPending.clear();
    } catch (error) {
      this.autoDecisions = previousDecisions;
      this.conflicts.accept(previousConflicts);
      const restored = charging.restoreFlowWrites(previousFlowWrites);
      // A failed read committed nothing. Restoring the Flow list still marks
      // its readiness unknown, so any moved charging routes must converge.
      // A later failure may also have left the original projection committed.
      if (!(error instanceof RouteViewReadFailedError)) {
        for (const id of affected) restored.add(id);
      }
      if (!this.shutdown.isStopped()) {
        await this.reprojectAfterRollback(
          restored, error instanceof RouteViewReadFailedError && error.needsInventoryRefresh,
        );
      }
      throw error;
    }
  }

  private addNativeRouteChanges(
    affected: Set<string>, decisions: Readonly<Record<string, boolean>>, conflicts: NativeFlowConflicts,
  ): void {
    const ids = new Set([
      ...Object.keys(this.autoDecisions), ...Object.keys(decisions),
      ...Object.keys(this.conflicts.all), ...Object.keys(conflicts),
    ]);
    for (const id of ids) {
      if ((this.autoDecisions[id] === true) !== (decisions[id] === true)
          || conflictKey(this.conflicts.get(id)) !== conflictKey(conflicts[id])) affected.add(id);
    }
  }

  private acceptSteppedLoadCards(cards: SteppedLoadFlowCards): void {
    const previous = this.steppedLoadCards;
    // A previously withdrawn profiled device may no longer have a descriptor.
    // Card IDs still name it if its Flow was added or removed.
    const ids = new Set([
      ...this.getDeviceDescriptors().map(({ id }) => id),
      ...Object.keys(previous ?? {}), ...Object.keys(cards),
    ]);
    for (const id of ids) {
      if (this.ownerChoices.getDeviceControlProfile(id) !== undefined
          && (previous === undefined || previous[id] !== cards[id])) this.steppedSetupProjectionPending.add(id);
    }
    this.steppedLoadCards = cards;
    this.saveSteppedLoadCards(cards);
  }

  private saveSteppedLoadCards(cards: SteppedLoadFlowCards): void {
    try {
      this.steppedLoadCardsStore.write(cards);
    } catch (error) {
      logger.warn({ event: 'stepped_load_flow_cards_save_failed', err: normalizeError(error) });
    }
  }

  private async reprojectAfterRollback(affected: ReadonlySet<string>, inventoryRefreshNeeded: boolean): Promise<void> {
    let recoverInventory = inventoryRefreshNeeded;
    try {
      if (affected.size > 0) await this.planRuntime.reprojectRouteViews(affected);
    } catch (error) {
      if (this.shutdown.isStopped()) return;
      logger.error({ event: 'flow_conflict_rollback_refresh_failed', err: normalizeError(error) });
      recoverInventory = true;
    }
    if (recoverInventory && !this.shutdown.isStopped()) this.planRuntime.requestInventoryRefresh();
  }
}
