import type {
  ApplianceCommandOutcome, ApplianceCommandReadiness, ApplianceDeviceRead, ApplianceProgramAction,
  ApplianceProgramCommand, ApplianceSource,
} from '../ports/appliance';
import { DeviceWriteSuperseded } from '../utils/deviceWriteFence';
import { HomeyRequestInFlightError } from '../utils/homeyRequestInFlightError';
import type { HomeyDeviceLike } from '../utils/types';
import type { ApplianceBinding, DeviceActionStep } from './deviceAdapter';
import { getDeviceAdapter } from './deviceAdapterRegistry';
import type { FlowActionCardInventory } from './flowActionCardInventory';
import { resolveDeviceActionCard, type FlowActionCardIds } from './flowActionCards';
import type { HomeyActionAccess, HomeyFlowAction } from './transport/homeyActionAccess';
import { HomeyActionAccessError } from './transport/homeyActionAccessError';
import { HomeyActionRunError, type ActionRunFailure } from './transport/homeyActionRunError';

type BoundAppliance = Extract<ApplianceBinding, { kind: 'appliance' }>;

/**
 * The host of every appliance whose own app starts, pauses and resumes its
 * program through Flow action cards. The integration reads the program and
 * names the cards (`DeviceAdapter.applianceBinding`); this owns the reads of
 * the last accepted raw devices (an appliance is not admitted as a managed
 * device), and the runs, through the one owner of the Homey API key and the
 * shared card inventory. When to send, and how often, is `lib/appliance/`'s.
 */
export class ApplianceAppActions implements ApplianceSource {
  constructor(
    private readonly access: Pick<HomeyActionAccess, 'status' | 'runAction' | 'retryDeniedAccess'>,
    private readonly cardInventory: Pick<
      FlowActionCardInventory, 'last' | 'isDue' | 'refresh' | 'resolve' | 'retrySoon'
    >,
    private readonly getDevices: () => readonly HomeyDeviceLike[],
  ) {}

  /** A full device read: read the card inventory when an appliance there needs it and it is due. */
  observeDevices(devices: readonly HomeyDeviceLike[], nowMs: number): void {
    if (!devices.some((device) => bindingOf(device) !== null)) return;
    void this.access.retryDeniedAccess(nowMs);
    if (this.cardInventory.isDue(nowMs)) void this.cardInventory.refresh();
  }

  /**
   * The Homey devices PELS reads as appliances, for the per-device capability
   * feed: they are not admitted as managed devices, so without it their program
   * would be seen only on a full read.
   */
  deviceIds(): string[] {
    return this.getDevices().filter((device) => bindingOf(device) !== null).map(({ id }) => id);
  }

  devices(): readonly ApplianceDeviceRead[] {
    return this.getDevices().flatMap((device): ApplianceDeviceRead[] => {
      const binding = bindingOf(device);
      if (binding === null) return [];
      return [{
        id: device.id,
        name: device.name,
        pausable: binding.pauseResume.kind === 'cards',
        showsOwnerStop: binding.showsOwnerStop,
        observation: binding.readProgram(device),
      }];
    });
  }

  readiness(deviceId: string, action: ApplianceProgramAction): ApplianceCommandReadiness {
    const resolved = this.resolve(deviceId, action);
    return typeof resolved === 'string' ? resolved : 'ready';
  }

  /**
   * Run one command, never twice and never thrown: `unsent` for any failure
   * before the request reached this Homey, a key refusal included; `refused`
   * when the app answered with an error; `unknown` when no answer says what
   * came of it. `sent` once the app accepted the run, which is not the
   * appliance's confirmation.
   */
  async run(command: ApplianceProgramCommand): Promise<Exclude<ApplianceCommandOutcome, 'simulated'>> {
    const resolved = this.resolve(command.deviceId, command.action);
    if (typeof resolved === 'string') return 'unsent';
    try {
      await this.access.runAction(command.deviceId, resolved, 'appliance', () => undefined);
      return 'sent';
    } catch (error) {
      const outcome = runFailureOutcome(error);
      if (outcome === 'unknown') this.cardInventory.retrySoon();
      return outcome;
    }
  }

  /**
   * The card a command runs, or what the owner has to set up first. A card
   * missing from the last inventory read has the inventory read again (its
   * own `resolve`, at most once per `CARD_INVENTORY_RETRY_MS`): an app
   * installed or updated since registers its cards after PELS last looked.
   * Until that read lands, and once it confirms the miss, it is `app_action`.
   */
  private resolve(
    deviceId: string, action: ApplianceProgramAction,
  ): Exclude<ApplianceCommandReadiness, 'ready'> | HomeyFlowAction {
    const { state } = this.access.status();
    if (state === 'not_configured') return 'homey_api_key';
    if (state === 'permission_denied') return 'flow_permission';
    const device = this.getDevices().find(({ id }) => id === deviceId);
    const binding = device === undefined ? null : bindingOf(device);
    if (device === undefined || binding === null || !device.available) return 'unavailable';
    const step = stepOf(binding, action);
    if (step === undefined) return 'app_action';
    const pick = (cards: FlowActionCardIds) => resolveDeviceActionCard(cards, binding.appUri, step);
    const inventory = this.cardInventory.last();
    const card = inventory === undefined ? undefined : pick(inventory.cards);
    if (card !== undefined) return card;
    // A failed read is logged by the inventory, and leaves the miss standing.
    this.cardInventory.resolve(pick).catch(() => undefined);
    return 'app_action';
  }
}

/** Every run failure PELS knows, by whether the request reached this Homey's app. */
const RUN_FAILURE_OUTCOME: Readonly<Record<ActionRunFailure, 'unsent' | 'refused' | 'unknown'>> = {
  homey_address_unavailable: 'unsent',
  wrong_homey: 'unsent',
  action_error: 'refused',
  request_failed: 'unknown',
  no_answer: 'unknown',
  http_status: 'unknown',
  unreadable_answer: 'unknown',
};

function runFailureOutcome(error: unknown): 'unsent' | 'refused' | 'unknown' {
  // Busy, a key that was not ready or that Homey refused, or a write fence: nothing ran.
  if (error instanceof HomeyRequestInFlightError || error instanceof HomeyActionAccessError
    || error instanceof DeviceWriteSuperseded) return 'unsent';
  return error instanceof HomeyActionRunError ? RUN_FAILURE_OUTCOME[error.failure] : 'unknown';
}

function bindingOf(device: HomeyDeviceLike): BoundAppliance | null {
  const binding = getDeviceAdapter(device).applianceBinding(device);
  return binding.kind === 'appliance' ? binding : null;
}

function stepOf(binding: BoundAppliance, action: ApplianceProgramAction): DeviceActionStep | undefined {
  if (action === 'start') return binding.start;
  if (binding.pauseResume.kind === 'none') return undefined;
  return action === 'pause' ? binding.pauseResume.pause : binding.pauseResume.resume;
}
