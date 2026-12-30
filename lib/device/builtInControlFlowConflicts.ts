/**
 * The Flow scan behind built-in device control, and what PELS does with its
 * answer (notes/native-wiring/README.md).
 *
 * A scan reads the owner's Homey Flows (`readNativeWiringFlowFacts`), then
 * applies them in one order: it hands the Flow list to the charging-current
 * routes (Tesla, Zaptec, Futurehome) and the Flow cards that admit saved
 * manual stepped-load profiles, re-reads the device views that list changes,
 * and only then classifies the Flows against the devices
 * (`classifyNativeWiringConflicts`): which Hoiax or Easee devices native wiring
 * auto-enables and which of them a Flow conflicts with. A charger whose
 * built-in control waits on a verified Flow list is therefore a candidate in
 * the same scan that verifies it. A change re-reads the affected device views
 * and rebuilds the plan once. A failure restores the previous decisions and
 * Flow list, so the next scan is not taken as "no change" and retries.
 *
 * The last accepted Flow facts stay in memory. After each committed device
 * list, `recheckAfterDeviceListChange` classifies them again, without a Homey
 * read, when a device's declared native writes differ from what the last
 * classification saw; a device that loads after the scan gets its decision
 * then instead of at the next scan.
 *
 * Every scan and re-check runs through one `FlowConflictRefreshCoordinator`:
 * background scans are dropped while one is pending, and an explicit check or
 * a re-check queues behind it, so no two applies overlap and a rollback
 * restores what was in effect before its own apply. Ordinary charging-current
 * reads use accepted facts.
 *
 * A device whose app restarts leaves the inventory for a few seconds. A scan in
 * that gap checks the Flows against the writes the device last declared, so its
 * decision and its conflict hold instead of lapsing until the next scan.
 *
 * The auto-enable decisions are in memory only, recomputed by the first scan
 * after a boot; an owner's explicit entry in `native_ev_wiring_devices`
 * always takes precedence over them. The conflicts are kept across a restart
 * (`NativeFlowConflictState`). A device no classification has seen since the
 * restart keeps its saved conflict while a Flow still writes one of those
 * settings, so a partial device list never releases an owner's held-back
 * choice; once the device is listed, it answers for itself.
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
import { traceRuntimeWork } from '../utils/runtimeTrace';
import type { ShutdownLatch } from '../utils/shutdownLatch';
import { resolveNativeWiringEnabled } from './builtInControlFlowGate';
import type { ChargingCurrentControl } from './chargingCurrentControl';
import type { DeviceControlSettings } from './deviceControlSettings';
import { NativeFlowConflictState } from './nativeFlowConflictState';
import {
  classifyNativeWiringConflicts, nativeWritesDiffer, readNativeWiringFlowFacts,
  type FlowConflictDescriptor, type FlowConflictLog,
} from './nativeWiringConflictProbe';
import { getRawFromHomeyApi, readKeyedFromHomeyApi } from './transport/managerHomeyApi';
import { RouteViewReadFailedError } from './transport/snapshotRouteRefresh';

const DETECTION_MAX_ATTEMPTS = 3;
const DETECTION_RETRY_DELAY_MS = 2000;

const logger = getLogger('flow_conflict');
type BackgroundScanSource = 'startup' | 'scheduled';
type FlowScanSource = BackgroundScanSource | 'settings' | 'stepped_load_card_update'
  | 'charging_current_save' | 'device_list';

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
  private lastNativeWrites: ReadonlyMap<string, FlowConflictDescriptor> = new Map();
  private steppedLoadCards: SteppedLoadFlowCards | undefined;
  private readonly steppedSetupProjectionPending = new Set<string>();
  private steppedUpdateScanQueued = false;
  /** The Flow facts of the last accepted apply, classified again when the devices change. */
  private retainedFlowFacts: UserFlowFacts | undefined;
  private deviceListRecheckQueued = false;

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

  /**
   * Runs after each committed device list. Classifies the retained Flow facts
   * again, with no Flow read, when the devices the classification covers have
   * changed; queued behind any scan in flight rather than dropped.
   */
  recheckAfterDeviceListChange(): void {
    if (this.shutdown.isStopped() || this.retainedFlowFacts === undefined || this.deviceListRecheckQueued) return;
    try {
      if (!this.classificationInputChanged()) return;
    } catch (error) {
      logger.warn({ event: 'flow_conflict_device_list_recheck_failed', err: normalizeError(error) });
      return;
    }
    this.deviceListRecheckQueued = true;
    void this.coordinator.requestExplicit(() => {
      this.deviceListRecheckQueued = false;
      return this.reclassifyRetainedFacts();
    }).catch((error: unknown) => {
      if (!this.shutdown.isStopped()) {
        logger.warn({ event: 'flow_conflict_device_list_recheck_failed', err: normalizeError(error) });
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
          await this.acceptAndClassify(flows.facts, 'charging_current_save');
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
    const flows = await traceRuntimeWork(`flow_scan_read(${source})`, () => this.readFlowsOnceListed(source));
    // The read can resolve after teardown began; never refresh the snapshot or
    // rebuild the plan against a half-torn-down app.
    if (this.shutdown.isStopped() || flows.status !== 'ok') return { state: 'unavailable' };
    await traceRuntimeWork(`flow_scan_apply(${source})`, () => this.acceptAndClassify(flows.facts, source));
    return { state: 'resolved', flowFacts: flows.facts };
  }

  private async reclassifyRetainedFacts(): Promise<FlowConflictRefreshResult> {
    const flowFacts = this.retainedFlowFacts;
    if (this.shutdown.isStopped() || flowFacts === undefined) return { state: 'unavailable' };
    await traceRuntimeWork('flow_scan_apply(device_list)', () => this.acceptAndClassify(flowFacts, 'device_list'));
    return { state: 'resolved', flowFacts };
  }

  // Reads the Flows once the device snapshot lists a device. The warm-up gate
  // can release via its timeout bound with the snapshot not yet populated;
  // taking that empty result as final would leave conflict-free Hoiax devices
  // native-off until the next scan. A populated snapshot with no candidates
  // is final.
  //
  // An empty snapshot that survives every retry resolves to `unknown`, never an
  // empty `ok`: on a periodic re-query a transient empty snapshot would
  // otherwise clear existing auto decisions until the next tick. With genuinely
  // zero devices there is nothing to auto-enable, so nothing is lost.
  private async readFlowsOnceListed(source: FlowScanSource): Promise<FlowReadResult> {
    for (let attempt = 1; attempt <= DETECTION_MAX_ATTEMPTS; attempt += 1) {
      if (this.shutdown.isStopped()) break;
      if (this.getDeviceDescriptors().length > 0) {
        return readNativeWiringFlowFacts(
          { get: getRawFromHomeyApi, readKeyed: readKeyedFromHomeyApi }, this.scanLog(source),
        );
      }
      if (attempt < DETECTION_MAX_ATTEMPTS) await this.delayMs(DETECTION_RETRY_DELAY_MS);
    }
    return { status: 'unknown', reason: 'The device list is empty' };
  }

  private scanLog(source: FlowScanSource): FlowConflictLog {
    return {
      // A line can arrive after teardown; drop it then.
      info: (obj: Record<string, unknown>) => {
        if (!this.shutdown.isStopped()) logger.info({ ...obj, scanSource: source });
      },
    };
  }

  /** A listed device answers for itself; one missing from the list keeps what it last declared. */
  private withMissingDevices(descriptors: readonly FlowConflictDescriptor[]): FlowConflictDescriptor[] {
    const writes = new Map(this.lastNativeWrites);
    for (const { id, nativeWriteCapabilities } of descriptors) writes.set(id, { id, nativeWriteCapabilities });
    this.lastNativeWrites = writes;
    return [...writes.values()];
  }

  /** Whether a listed device declares other writes than the last classification saw. Reads only. */
  private classificationInputChanged(): boolean {
    return this.getDeviceDescriptors().some(({ id, nativeWriteCapabilities }) => {
      const seen = this.lastNativeWrites.get(id);
      if (seen === undefined && this.conflicts.get(id) !== undefined) return true;
      return nativeWritesDiffer(seen?.nativeWriteCapabilities, nativeWriteCapabilities);
    });
  }

  /** Saved conflicts of devices no classification has seen, such as ones restored at boot. */
  private unseenConflicts(): NativeFlowConflicts {
    return Object.fromEntries(Object.entries(this.conflicts.all).filter(([id]) => !this.lastNativeWrites.has(id)));
  }

  /**
   * The one apply path: accepts the Flow facts, re-reads the device views they
   * change, then classifies them against the devices listed now. A failure
   * restores what was in effect before. A failed scan also forgets the facts,
   * so only a real scan retries; a failed re-check applied the list already
   * accepted, which stays accepted, and the next committed device list tries
   * again.
   */
  private async acceptAndClassify(flowFacts: UserFlowFacts, source: FlowScanSource): Promise<void> {
    const charging = this.getChargingCurrentControl();
    const previousFlowWrites = charging.acceptedFlowWrites;
    const previousDecisions = this.autoDecisions;
    const previousConflicts = this.conflicts.all;
    const previousNativeWrites = this.lastNativeWrites;
    const alreadyAccepted = flowFacts === this.retainedFlowFacts;
    const affected = charging.acceptFlowFacts(flowFacts);
    this.acceptSteppedLoadCards(flowFacts.steppedLoadCards);
    for (const id of this.steppedSetupProjectionPending) affected.add(id);
    // The views a re-projection in this apply committed, or may have.
    const projected = new Set<string>();
    try {
      await this.classifyAccepted(flowFacts, source, affected, projected);
      this.retainedFlowFacts = flowFacts;
      // A device list committed while this apply ran found no facts to classify.
      this.recheckAfterDeviceListChange();
    } catch (error) {
      this.autoDecisions = previousDecisions;
      this.conflicts.accept(previousConflicts);
      // The devices this apply classified have no decision from it, so the
      // next committed device list finds them unclassified again.
      this.lastNativeWrites = previousNativeWrites;
      // Every view already committed must converge on the restored decisions.
      const restored = new Set(projected);
      if (!alreadyAccepted) {
        this.retainedFlowFacts = undefined;
        // Restoring the Flow list marks its readiness unknown, so any moved
        // charging routes must converge as well.
        for (const id of charging.restoreFlowWrites(previousFlowWrites)) restored.add(id);
      }
      if (!this.shutdown.isStopped()) {
        await this.reprojectAfterRollback(
          restored, error instanceof RouteViewReadFailedError && error.needsInventoryRefresh,
        );
      }
      throw error;
    }
  }

  private async classifyAccepted(
    flowFacts: UserFlowFacts, source: FlowScanSource, affected: ReadonlySet<string>, projected: Set<string>,
  ): Promise<void> {
    // The views take the accepted Flow list first, so a charger whose built-in
    // control waited on a verified list is a candidate in this classification.
    if (affected.size > 0) await this.reproject(affected, projected);
    const changed = this.classify(flowFacts, source);
    if (changed.size > 0) await this.reproject(changed, projected);
    if (affected.size === 0 && changed.size === 0) return;
    const rebuild = await this.planRuntime.rebuildPlan();
    if (rebuild.failed) throw new Error('Plan rebuild failed after a Flow-conflict change');
    this.steppedSetupProjectionPending.clear();
  }

  /** A failed read committed nothing; any other failure may have left the new views committed. */
  private async reproject(ids: ReadonlySet<string>, projected: Set<string>): Promise<void> {
    try {
      await this.planRuntime.reprojectRouteViews(ids);
    } catch (error) {
      if (!(error instanceof RouteViewReadFailedError)) for (const id of ids) projected.add(id);
      throw error;
    }
    for (const id of ids) projected.add(id);
  }

  /** Takes the classification of the facts against the devices listed now; returns the ids it changed. */
  private classify(flowFacts: UserFlowFacts, source: FlowScanSource): Set<string> {
    const descriptors = this.withMissingDevices(this.getDeviceDescriptors());
    const classification = classifyNativeWiringConflicts(
      flowFacts, descriptors, this.unseenConflicts(), this.scanLog(source),
    );
    const decisions = Object.fromEntries(classification.autoEnableDeviceIds.map((id) => [id, true]));
    const conflicts: NativeFlowConflicts = Object.fromEntries(
      classification.conflicts.map(({ deviceId, ...conflict }) => [deviceId, conflict]),
    );
    const changed = new Set<string>();
    this.addNativeRouteChanges(changed, decisions, conflicts);
    this.autoDecisions = decisions;
    this.conflicts.accept(conflicts);
    return changed;
  }

  private addNativeRouteChanges(
    changed: Set<string>, decisions: Readonly<Record<string, boolean>>, conflicts: NativeFlowConflicts,
  ): void {
    const ids = new Set([
      ...Object.keys(this.autoDecisions), ...Object.keys(decisions),
      ...Object.keys(this.conflicts.all), ...Object.keys(conflicts),
    ]);
    for (const id of ids) {
      if ((this.autoDecisions[id] === true) !== (decisions[id] === true)
          || conflictKey(this.conflicts.get(id)) !== conflictKey(conflicts[id])) changed.add(id);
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
