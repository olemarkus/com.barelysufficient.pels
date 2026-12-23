import type { InverterControlOption, InverterSetupNeed } from '../../packages/contracts/src/inverterControl';
import type { InverterZeroExportCommand } from '../ports/inverterControl';
import type { HomeyDeviceLike } from '../utils/types';
import { getDeviceAdapter } from './deviceAdapterRegistry';
import type { FlowActionCardInventory } from './flowActionCardInventory';
import { resolveDeviceActionCard, type FlowActionCardIds } from './flowActionCards';
import type { InverterZeroExportActionBinding } from './inverterZeroExportBinding';
import type { TransportDeviceSnapshot } from './transportDeviceSnapshot';
import type { HomeyActionAccess, HomeyFlowAction } from './transport/homeyActionAccess';

/**
 * The host of every inverter whose own app holds export at zero through its
 * Flow action cards. The integration states the cards
 * (`InverterZeroExportActionBinding`); this owns the reads and runs, through the
 * one owner of the Homey API key and the shared card inventory. It names no
 * app and never reports a run as the inverter's state.
 */
export class InverterAppActions {
  /** When each inverter was first seen missing a card, until a later inventory read confirms the miss. */
  private readonly cardMissSinceMs = new Map<string, number>();

  constructor(
    private readonly access: HomeyActionAccess,
    private readonly cardInventory: FlowActionCardInventory,
    private readonly getDevice: (deviceId: string) => HomeyDeviceLike | undefined,
  ) {}

  /** A full device read: read the card inventory when an inverter there needs it and it is due. */
  observeDevices(devices: readonly HomeyDeviceLike[], nowMs: number): void {
    if (!devices.some((device) => bindingOf(device) !== null)) return;
    void this.access.retryDeniedAccess(nowMs);
    if (this.cardInventory.isDue(nowMs)) void this.cardInventory.refresh();
  }

  /** Every inverter PELS can control for negative export prices, whichever way it is controlled. */
  controlOptions(devices: readonly TransportDeviceSnapshot[]): InverterControlOption[] {
    return devices.flatMap(({ id, name, inverterControl }): InverterControlOption[] => {
      if (inverterControl?.kind === 'zero_export') {
        return [{ id, name, usesHomeyApiKey: true, setupNeed: this.setupNeed(id) }];
      }
      return inverterControl?.authority === 'limit_and_release'
        ? [{ id, name, usesHomeyApiKey: false, setupNeed: 'none' }] : [];
    });
  }

  /** What the owner has to do before PELS can switch this inverter. */
  private setupNeed(deviceId: string): InverterSetupNeed {
    const { state } = this.access.status();
    if (state === 'not_configured') return 'homey_api_key';
    if (state === 'permission_denied') return 'flow_permission';
    return this.isCardMissing(deviceId) ? 'app_action' : 'none';
  }

  /**
   * Whether the command can run now. A start also needs the card that ends it,
   * so PELS never takes an inverter it could not hand back.
   */
  canRun(deviceId: string, kind: InverterZeroExportCommand['kind']): boolean {
    const { state } = this.access.status();
    if (state === 'not_configured' || state === 'permission_denied') return false;
    const target = this.resolve(deviceId);
    if (target === null) return false;
    const { binding, cards } = target;
    return this.offers(deviceId, binding.stop.actionId, binding, cards)
      && (kind === 'zero_export_stop' || this.offers(deviceId, binding.start.actionId, binding, cards));
  }

  /** Run one command. Resolves once the app accepted it, which is not the inverter's confirmation. */
  async run(command: InverterZeroExportCommand): Promise<void> {
    const { deviceId } = command;
    if (!this.canRun(deviceId, command.kind)) throw new Error('The inverter app action cannot run now.');
    const action = this.resolveAction(command);
    try {
      await this.access.runAction(deviceId, action, 'inverter', () => { this.resolveAction(command); });
    } catch (error) {
      // A card that went missing after the inventory was read fails its run.
      this.cardInventory.retrySoon();
      throw error;
    }
  }

  private resolveAction(command: InverterZeroExportCommand): HomeyFlowAction {
    const { deviceId } = command;
    const target = this.resolve(deviceId);
    if (target === null) throw new Error('The inverter app actions are unread.');
    const { binding, cards } = target;
    const card = command.kind === 'zero_export_start' ? binding.start
      : { actionId: binding.stop.actionId, args: binding.stop.args(command.restore) };
    const action = resolveDeviceActionCard(cards, binding.appUri, { deviceId, ...card });
    if (action === undefined) throw new Error(`The inverter app's action ${card.actionId} is unavailable in Homey.`);
    return action;
  }

  private resolve(deviceId: string): { binding: InverterZeroExportActionBinding; cards: FlowActionCardIds } | null {
    const device = this.getDevice(deviceId);
    const binding = device === undefined ? null : bindingOf(device);
    const inventory = this.cardInventory.last();
    return binding === null || inventory === undefined ? null : { binding, cards: inventory.cards };
  }

  private offers(
    deviceId: string, actionId: string, binding: InverterZeroExportActionBinding, cards: FlowActionCardIds,
  ): boolean {
    return resolveDeviceActionCard(cards, binding.appUri, { deviceId, actionId, args: {} }) !== undefined;
  }

  /** An app that just started or updated registers its cards a moment later, so a miss needs a second read. */
  private isCardMissing(deviceId: string): boolean {
    const available = this.getDevice(deviceId)?.available === true;
    const inventory = this.cardInventory.last();
    if (!available || inventory === undefined || this.resolve(deviceId) === null
      || this.canRun(deviceId, 'zero_export_start')) {
      this.cardMissSinceMs.delete(deviceId);
      return false;
    }
    const sinceMs = this.cardMissSinceMs.get(deviceId);
    if (sinceMs === undefined) this.cardMissSinceMs.set(deviceId, Date.now());
    this.cardInventory.retrySoon();
    return sinceMs !== undefined && inventory.startedAtMs > sinceMs;
  }
}

function bindingOf(device: HomeyDeviceLike): InverterZeroExportActionBinding | null {
  const binding = getDeviceAdapter(device).inverterZeroExportBinding(device);
  return binding.kind === 'app_actions' ? binding : null;
}
