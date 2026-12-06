import { boundedBatteryLeaseMs } from '../ports/batteryCommandLease';
/**
 * The common host of every home battery whose integration drives it through
 * its app's own Flow action cards (`HomeBatteryActionBinding`,
 * `notes/battery-vendor-bindings.md`). The integration states which cards
 * carry out each command and each hand-back; this host owns all of the I/O:
 * the installed card inventory, the device reads an integration resolves
 * against, and the runs, through the one owner of the owner's Homey API key
 * (`HomeyActionAccess`, shared with charger current). It names no app.
 *
 * - **Fail closed.** A battery is drivable only while every card any of its
 *   commands or its hand-back would run is in the last inventory read, and
 *   its integration resolved its actions from the device reads. A card that
 *   is missing or renamed, or actions the integration cannot resolve, leave
 *   the battery one PELS can only observe, logged once per reason. A hand-back
 *   is judged by its own cards alone: a battery whose command cards are gone
 *   but whose hand-back cards are not reads `hand_back_only`, so a hand-back
 *   PELS owes it still runs. Before the first inventory read, and while the
 *   battery's own read carries no value (its app still starting after a Homey
 *   restart, or the battery offline), the battery reads as not observed yet.
 *   A missing card is logged only once an inventory read started after the
 *   miss still lacks it, so an app that registers its cards a moment after
 *   PELS looked is not reported. Nothing is guessed and nothing crashes.
 * - **The key.** The actions need the owner's Homey API key with Flow
 *   permission. With none saved the battery reads `homey_api_key_missing`.
 *   Refused permission blocks new commands but leaves hand-back retryable. A saved key
 *   not checked yet, or one whose last check could not reach Homey, is not a
 *   missing key: the runner checks it again before its next action.
 * - **The inventory** is the transport's shared `FlowActionCardInventory`. It
 *   is read when a full device read shows a battery bound to app actions and the
 *   inventory is due, and is due again sooner after a run failed, or while a
 *   bound battery misses a card (an app still starting, or just updated). A
 *   command runs against the inventory last read, never a fresh read per
 *   command: a battery setpoint can change every few seconds.
 *
 * Commands are sequences: the steps run one at a time in order, and a step
 * that fails stops the sequence and throws, as any refused write does.
 */
import type { HomeBatterySetpointRange } from '../../packages/contracts/src/types';
import type { AppActionControlTarget, ConfirmedStoragePower } from '../ports/storageCommand';
import type {
  BatteryCommandKeepAlive, BatteryControlRead, BatteryUnobservedCause, HomeBatteryControlMode, LegacyBatteryTargetRead,
} from '../ports/batteryControlOwner';
import type { HomeyDeviceLike, Logger } from '../utils/types';
import { toTargetPowerCapabilityValue } from '../utils/storageSetpoint';
import type {
  HomeBatteryActionBinding, HomeBatteryActions, HomeBatteryActionsResolution, HomeBatteryCommandLifetime,
} from './deviceAdapter';
import { getDeviceAdapter } from './deviceAdapterRegistry';
import type { FlowActionCardInventory } from './flowActionCardInventory';
import { resolveDeviceActionCard, type DeviceActionStep, type FlowActionCardIds } from './flowActionCards';
import type { HomeyActionAccess, HomeyFlowAction } from './transport/homeyActionAccess';

const UNREPORTED_CONTROL_MODE: HomeBatteryControlMode = { kind: 'unreported' };

/**
 * The battery as the owner reads it when its binding is app actions:
 * `unobserved` until the card inventory has been read (nothing is known about
 * its actions yet, so a hand-back owed waits rather than failing), then
 * `observe_only`, `homey_api_key_missing`, `hand_back_only` or `app_actions`.
 */
export type AppActionBatteryControl = Extract<BatteryControlRead, {
  kind: 'unobserved' | 'observe_only' | 'homey_api_key_missing' | 'hand_back_only' | 'app_actions';
}>;

/**
 * A battery's actions against the installed cards. Hand-back can start even
 * when a later cleanup card is missing; new commands require every step.
 */
type ActionCards = { binding: HomeBatteryActionBinding; cards: FlowActionCardIds };

type ResolvedActions = ActionCards & {
  commands: { kind: 'ready'; actions: HomeBatteryActions } | { kind: 'blocked'; reasonCode: string };
};

type Resolution =
  | { kind: 'resolved'; resolved: ResolvedActions }
  | { kind: 'unobserved'; cause: BatteryUnobservedCause }
  | { kind: 'unavailable'; reasonCode: string };

/**
 * How a command is kept in force: an expiring one is sent again at a third of
 * its lifetime, so a re-send that fails, retried after the executor's short
 * keep-alive retry, still lands before the app's countdown runs out.
 */
const toKeepAlive = (lifetime: HomeBatteryCommandLifetime): BatteryCommandKeepAlive => (
  lifetime.kind === 'persistent' ? { kind: 'none' } : { kind: 'resend', everyMs: Math.floor(lifetime.lifetimeMs / 3) }
);

/** Every step a battery's commands could run: a full charge, a full discharge and a 0 W hold. */
const everyCommandStep = (actions: HomeBatteryActions): readonly DeviceActionStep[] => [
  ...actions.command(actions.range.maxW),
  ...actions.command(actions.range.minW),
  ...actions.command(0),
];

const CARD_MISSING_PREFIX = 'action_card_missing:';

/**
 * Whether the battery's own read carries anything: Homey lists every device
 * with its capability entries missing or empty while its app starts.
 */
const isReporting = (device: HomeyDeviceLike): boolean => device.available
  && device.capabilities.some((id) => {
    const value = device.capabilitiesObj[id]?.value;
    return value !== null && value !== undefined;
  });

/**
 * Its app lists the battery's readings and has none: Homey reports it
 * available, every capability it declares has an entry, and none holds a
 * value. An app still starting has no entries yet, so it never reads so.
 */
const reportsNoReadings = (device: HomeyDeviceLike): boolean => device.available
  && device.capabilities.length > 0
  && device.capabilities.every((id) => {
    const entry = device.capabilitiesObj[id];
    return entry !== undefined && (entry.value === null || entry.value === undefined);
  });

/** No saved key can run a hand-back. A configured key is rechecked by the runner. */
const isKeyMissing = (access: HomeyActionAccess): boolean => {
  const { state } = access.status();
  return state === 'not_configured';
};

export class HomeBatteryAppActions {
  /** The reason each battery was last logged unavailable, so each change is logged once. */
  private readonly unavailable = new Map<string, string>();
  /** When each battery was first seen missing a card, until an inventory read started after it confirms the miss. */
  private readonly cardMissSinceMs = new Map<string, number>();
  /** The control mode each battery's app last reported, so each change is logged once. */
  private readonly controlModes = new Map<string, string>();

  /**
   * @param access The owner's Homey API key and the one action runner.
   * @param getBattery The battery's last accepted raw read (a home battery is always tracked).
   * @param getDevices Every device of the last full read, managed or not: what
   *   an integration may resolve a sibling device from.
   */
  constructor(
    private readonly access: HomeyActionAccess,
    private readonly cardInventory: FlowActionCardInventory,
    private readonly getBattery: (deviceId: string) => HomeyDeviceLike | undefined,
    private readonly getDevices: () => readonly HomeyDeviceLike[],
    private readonly logger: Pick<Logger, 'structuredLog'>,
  ) {}

  /** A full device read: read the card inventory when a battery there needs it and it is due. */
  observeDevices(devices: readonly HomeyDeviceLike[], nowMs: number): void {
    if (!devices.some((device) => this.bindingOf(device) !== undefined)) return;
    void this.access.retryDeniedAccess(nowMs);
    if (this.cardInventory.isDue(nowMs)) void this.refreshCards();
  }

  /** Read the card inventory now, joining a read already running. Never rejects. */
  refreshCards(): Promise<void> {
    return this.cardInventory.refresh();
  }

  /** The battery as the owner reads it (`BatteryControlRead`). */
  readControl(deviceId: string): AppActionBatteryControl {
    const resolution = this.resolve(deviceId);
    if (resolution.kind === 'unobserved') return resolution;
    if (resolution.kind === 'unavailable') {
      this.noteUnavailable(deviceId, resolution.reasonCode);
      return { kind: 'observe_only', cause: 'other' };
    }
    const { binding, commands } = resolution.resolved;
    if (commands.kind === 'ready') this.unavailable.delete(deviceId);
    else this.noteUnavailable(deviceId, commands.reasonCode);
    if (isKeyMissing(this.access)) return { kind: 'homey_api_key_missing' };
    if (commands.kind === 'blocked' || this.access.status().state === 'permission_denied') {
      return { kind: 'hand_back_only' };
    }
    const { actions } = commands;
    return {
      kind: 'app_actions',
      target: actions.target,
      range: actions.range,
      ...(actions.forcedLeases ? { forcedLeases: actions.forcedLeases } : {}),
      keepAliveFor: (setpointW) => toKeepAlive(
        binding.commandLifetime(toTargetPowerCapabilityValue(setpointW, actions.range)),
      ),
      pacing: binding.commandPacing,
      controlMode: this.readControlMode(deviceId, binding, actions.target),
    };
  }

  /**
   * The control mode the battery's app reports (`HomeBatteryControlMode`),
   * logged once per change so a diagnostics timeline shows who ran the
   * battery when a setpoint went unanswered.
   */
  private readControlMode(
    deviceId: string,
    binding: HomeBatteryActionBinding,
    target: HomeBatteryActions['target'],
  ): HomeBatteryControlMode {
    const controlMode = binding.readControlMode?.(target, this.getDevices()) ?? UNREPORTED_CONTROL_MODE;
    const label = controlMode.kind === 'own' ? controlMode.mode : controlMode.kind;
    if (this.controlModes.get(deviceId) !== label) {
      if (this.controlModes.has(deviceId) || controlMode.kind !== 'unreported') {
        this.logger.structuredLog.info({
          event: 'home_battery_control_mode_changed', deviceId, controlMode: label,
          previousControlMode: this.controlModes.get(deviceId) ?? null,
        });
      }
      this.controlModes.set(deviceId, label);
    }
    return controlMode;
  }

  /**
   * Command `setpointW` (PELS's sign), mapped onto the battery's range. Returns
   * the watts commanded. Throws when the battery's commands cannot run, or a
   * step failed.
   */
  async command(
    deviceId: string, setpointW: number, target: AppActionControlTarget, validUntilMs?: number,
  ): Promise<ConfirmedStoragePower> {
    const resolved = this.requireRunnable(deviceId);
    if (resolved.commands.kind !== 'ready') throw new Error(resolved.commands.reasonCode);
    const commandedW = toTargetPowerCapabilityValue(setpointW, resolved.commands.actions.range);
    const { actions } = resolved.commands;
    let leaseMs: number | undefined;
    if (validUntilMs !== undefined && commandedW !== 0) {
      const range = commandedW > 0 ? actions.forcedLeases?.charge : actions.forcedLeases?.discharge;
      if (!range) throw new Error('Battery has no device-enforced timer for this direction.');
      // Leave time for the authenticated action dispatch. Recheck after a queued action obtains its turn.
      leaseMs = boundedBatteryLeaseMs(range, validUntilMs - Date.now() - 2000);
      if (leaseMs <= 0) throw new Error('Battery schedule window ended.');
    }
    const authorize = (): void => {
      this.assertTarget(deviceId, target);
      if (validUntilMs !== undefined && Date.now() + (leaseMs ?? 0) > validUntilMs) {
        throw new Error('Battery schedule window ended.');
      }
    };
    authorize();
    const leaseEndsAtMs = leaseMs === undefined ? undefined : Date.now() + leaseMs;
    await this.runSteps(deviceId, resolved, actions.command(commandedW, leaseMs), authorize);
    return { kind: 'written', setpointW: commandedW, ...(leaseEndsAtMs === undefined ? {} : { leaseEndsAtMs }) };
  }

  /**
   * Hand the battery back to its own mode, on its hand-back cards alone.
   * Throws when its hand-back cannot run, or a step failed.
   */
  async handBack(deviceId: string, target: AppActionControlTarget): Promise<void> {
    const binding = this.requireBinding(deviceId);
    if (binding.appUri !== target.appUri) throw new Error('Home battery hand-back app does not match recorded target.');
    const inventory = this.cardInventory.last();
    if (inventory === undefined) throw new Error('Home battery action cards are unread.');
    if (isKeyMissing(this.access)) throw new Error('Home battery Homey API key is missing.');
    const { cards } = inventory;
    const steps = binding.handBack(target, this.getDevices());
    // Bind each step only when it runs: an available first release step must
    // still land when a later cleanup card disappeared. The owed claim stays.
    await this.runSteps(deviceId, { binding, cards }, steps, () => undefined);
  }

  readLegacyTarget(deviceId: string): LegacyBatteryTargetRead {
    const device = this.getBattery(deviceId);
    if (device === undefined) return { kind: 'unavailable', reasonCode: 'battery_unread' };
    const binding = this.bindingOf(device);
    if (binding === undefined) return { kind: 'unavailable', reasonCode: 'binding_unavailable' };
    const devices = this.getDevices();
    const recovery = binding.resolveLegacyTarget(device, devices);
    if (recovery.kind !== 'confirmation_required') return recovery;
    const inventory = this.cardInventory.last();
    if (!inventory || isKeyMissing(this.access) || this.access.status().state === 'permission_denied') {
      return { kind: 'confirmation_required', candidates: [] };
    }
    return {
      kind: 'confirmation_required',
      candidates: recovery.candidates.filter(({ id }) => {
        const steps = binding.handBack({ appUri: binding.appUri, deviceId: id }, devices);
        return steps.length > 0 && missingCard(inventory.cards, binding.appUri, steps.slice(0, 1)) === undefined;
      }),
    };
  }

  async handBackLegacy(deviceId: string): Promise<void> {
    const target = this.readLegacyTarget(deviceId);
    if (target.kind === 'unavailable') throw new Error(`Home battery hand-back unavailable (${target.reasonCode}).`);
    if (target.kind === 'confirmation_required') {
      throw new Error('The original battery hand-back target is unconfirmed.');
    }
    await this.handBack(deviceId, target.target);
  }

  async handBackConfirmedLegacy(deviceId: string, targetId: string): Promise<void> {
    const recovery = this.readLegacyTarget(deviceId);
    if (recovery.kind !== 'confirmation_required' || !recovery.candidates.some(({ id }) => id === targetId)) {
      throw new Error('The selected battery hand-back target is unavailable.');
    }
    await this.handBack(deviceId, { appUri: this.requireBinding(deviceId).appUri, deviceId: targetId });
  }

  private requireBinding(deviceId: string): HomeBatteryActionBinding {
    const device = this.getBattery(deviceId);
    const binding = device === undefined ? undefined : this.bindingOf(device);
    if (binding === undefined) throw new Error('Home battery app-action binding is unavailable.');
    return binding;
  }

  private assertTarget(deviceId: string, target: AppActionControlTarget): void {
    const device = this.getBattery(deviceId);
    if (device === undefined) throw new Error('Home battery is unread.');
    const current = this.requireBinding(deviceId).resolveTarget(device, this.getDevices());
    if (current.kind !== 'resolved' || current.target.appUri !== target.appUri
      || current.target.deviceId !== target.deviceId) throw new Error('Home battery control target changed.');
  }

  /**
   * Run a sequence resolved once for all of its steps. The runner checks the
   * key again just before each POST; the battery's actions are not resolved
   * again between steps, so a sequence is never left half-run for a read that
   * changed meanwhile.
   */
  private async runSteps(
    deviceId: string,
    resolved: ActionCards,
    steps: readonly DeviceActionStep[],
    assertAuthorized: () => void,
  ): Promise<void> {
    for (const step of steps) {
      try {
        const action = this.bindStep(resolved, step);
        await this.access.runAction(deviceId, action, 'home_battery', assertAuthorized);
      } catch (error) {
        // A card that went missing after the inventory was read fails its run:
        // read the inventory again soon rather than wait out its age.
        this.cardInventory.retrySoon();
        throw error;
      }
    }
  }

  private bindStep(resolved: ActionCards, step: DeviceActionStep): HomeyFlowAction {
    const action = resolveDeviceActionCard(resolved.cards, resolved.binding.appUri, step);
    if (action === undefined) throw new Error(`The battery app's action ${step.actionId} is unavailable in Homey.`);
    return action;
  }

  /** The battery's runnable commands, or an error naming why they cannot run now. */
  private requireRunnable(deviceId: string): ResolvedActions {
    const unavailable = (reasonCode: string): Error => (
      new Error(`Home battery ${deviceId} app actions are unavailable (${reasonCode}).`)
    );
    const resolution = this.resolve(deviceId);
    if (resolution.kind === 'unobserved') throw unavailable('actions_unobserved');
    if (resolution.kind === 'unavailable') throw unavailable(resolution.reasonCode);
    const { commands } = resolution.resolved;
    if (commands.kind === 'blocked') throw unavailable(commands.reasonCode);
    if (isKeyMissing(this.access)) throw unavailable('homey_api_key_missing');
    return resolution.resolved;
  }

  private bindingOf(device: HomeyDeviceLike): HomeBatteryActionBinding | undefined {
    const binding = getDeviceAdapter(device).homeBatteryBinding(device);
    return binding.kind === 'app_actions' ? binding : undefined;
  }

  private resolve(deviceId: string): Resolution {
    const device = this.getBattery(deviceId);
    // Its snapshot can be restored at boot before its first read: nothing
    // about it is known yet, and it is no battery PELS cannot drive.
    if (device === undefined) return { kind: 'unobserved', cause: 'unknown' };
    const binding = this.bindingOf(device);
    if (binding === undefined) return { kind: 'unavailable', reasonCode: 'not_app_actions' };
    // Its app is still starting (every device after a Homey restart), it is
    // offline, or its app reads nothing from the battery: its cards may not be
    // registered yet, so nothing about them is known.
    if (!isReporting(device)) {
      this.cardMissSinceMs.delete(deviceId);
      return { kind: 'unobserved', cause: reportsNoReadings(device) ? binding.noReadingsCause : 'unknown' };
    }
    const inventory = this.cardInventory.last();
    if (inventory === undefined) return { kind: 'unobserved', cause: 'unknown' };
    const devices = this.getDevices();
    const target = binding.resolveTarget(device, devices);
    if (target.kind === 'unavailable') {
      this.noteUnavailable(deviceId, target.reasonCode);
      return { kind: 'unobserved', cause: 'unknown' };
    }
    const handBack = binding.handBack(target.target, devices);
    const { cards } = inventory;
    const handBackMissing = missingCard(cards, binding.appUri, handBack);
    if (handBackMissing !== undefined) {
      this.noteCardMiss(deviceId);
      if (missingCard(cards, binding.appUri, handBack.slice(0, 1)) !== undefined) {
        return { kind: 'unavailable', reasonCode: handBackMissing };
      }
      const commands: ResolvedActions['commands'] = { kind: 'blocked', reasonCode: handBackMissing };
      return { kind: 'resolved', resolved: { binding, commands, cards } };
    }
    const commands = resolveCommands(binding.resolve(device, devices), cards, binding.appUri);
    if (commands.kind === 'blocked' && commands.reasonCode.startsWith(CARD_MISSING_PREFIX)) this.noteCardMiss(deviceId);
    else this.cardMissSinceMs.delete(deviceId);
    return { kind: 'resolved', resolved: { binding, commands, cards } };
  }

  /** A missing card is retried soon, and reported only once a read started after the miss still lacks it. */
  private noteCardMiss(deviceId: string): void {
    if (!this.cardMissSinceMs.has(deviceId)) this.cardMissSinceMs.set(deviceId, Date.now());
    this.cardInventory.retrySoon();
  }

  private isCardMissConfirmed(deviceId: string): boolean {
    const sinceMs = this.cardMissSinceMs.get(deviceId);
    const inventory = this.cardInventory.last();
    return sinceMs !== undefined && inventory !== undefined && inventory.startedAtMs > sinceMs;
  }

  private noteUnavailable(deviceId: string, reasonCode: string): void {
    // An app that just started or updated registers its cards a moment later.
    if (reasonCode.startsWith(CARD_MISSING_PREFIX) && !this.isCardMissConfirmed(deviceId)) return;
    if (this.unavailable.get(deviceId) === reasonCode) return;
    this.unavailable.set(deviceId, reasonCode);
    this.logger.structuredLog.warn({ event: 'home_battery_actions_unavailable', deviceId, reasonCode });
  }
}

/** A range PELS can command both ways: `minW < 0 < maxW`, a positive step, an exclude band around 0. */
const isUsableRange = (range: HomeBatterySetpointRange): boolean => (
  Number.isFinite(range.minW) && Number.isFinite(range.maxW) && Number.isFinite(range.stepW)
  && range.minW < 0 && range.maxW > 0 && range.stepW > 0
  && range.excludeMinW <= 0 && range.excludeMaxW >= 0
);

const missingCard = (
  cards: FlowActionCardIds,
  appUri: string,
  steps: readonly DeviceActionStep[],
): string | undefined => {
  const missing = steps.find((step) => resolveDeviceActionCard(cards, appUri, step) === undefined);
  return missing === undefined ? undefined : `${CARD_MISSING_PREFIX}${missing.actionId}`;
};

const resolveCommands = (
  resolution: HomeBatteryActionsResolution,
  cards: FlowActionCardIds,
  appUri: string,
): ResolvedActions['commands'] => {
  if (resolution.kind === 'unavailable') return { kind: 'blocked', reasonCode: resolution.reasonCode };
  const { actions } = resolution;
  const missing = missingCard(cards, appUri, everyCommandStep(actions));
  if (missing !== undefined) return { kind: 'blocked', reasonCode: missing };
  if (!isUsableRange(actions.range)) return { kind: 'blocked', reasonCode: 'not_signed_range' };
  return { kind: 'ready', actions };
};
