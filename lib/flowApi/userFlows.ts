/*
 * Pure normalizer for the Homey user-flow lists.
 *
 * PELS reads the owner's configured Homey Flows to detect when a user flow
 * already writes a device capability that PELS would otherwise own under
 * native wiring (the "flow conflict" signal — see notes/native-wiring/).
 *
 * This module is intentionally pure: it takes already-fetched flow-list
 * responses (shape `unknown`, straight off the Web API) and extracts the
 * raw signals — which device capabilities are written by a Flow action and
 * which chargers receive PELS battery reports. It does NOT know PELS'
 * per-device-class native-write sets or the owner's selected-car settings;
 * those facts are combined by their respective consumers.
 *
 * Two endpoints, two shapes, one extraction rule:
 *   - /api/manager/flow/flow/         → { [flowId]: { trigger, conditions, actions } }
 *       each action is { uri, id, args }
 *   - /api/manager/flow/advancedflow/ → { [flowId]: { cards: { [cardId]: { ownerUri, id, args, type } } } }
 *       a capability action card has type === 'action'
 *
 * In both shapes a direct device-capability action carries
 *   id === `homey:device:<deviceId>:<capabilityId>`
 * (capability ids may contain dots, e.g. `alarm_generic.car_connected`, but
 * never colons — so deviceId is the segment up to the first colon after the
 * `homey:device:` prefix, and capabilityId is the remainder).
 *
 * PELS-app bridge cards do not count as device-capability writes: a bridge
 * flow's native-control conflict surfaces through the vendor capability its
 * action writes. The one separately owned fact is PELS' battery-report action,
 * which is normalized by charger so the UI can detect when selecting a car has
 * made that Flow action redundant.
 */

import { isUnknownRecord } from '../../packages/shared-domain/src/recordGuards';

/**
 * deviceId → capabilityId → (flowId → flowName) for every device-capability
 * written by some user-flow action.
 *
 * The flow id is the identity (two different Flows can share a display name),
 * and the name is carried alongside so a later UI surface can name the single
 * Flow responsible for a conflict. The name may be `''` when the Flow has no
 * usable name; the conflict classifier treats that as "cannot name".
 */
export type FlowCapabilityWrites = Map<string, Map<string, Map<string, string>>>;

/**
 * Flow-inventory fact owned and normalized by `lib/flowApi`: one entry per
 * charger targeted by an enabled battery-report action. `flowName` is present
 * only when exactly one named Flow reports for that charger.
 * Governing contract: `notes/native-wiring/README.md`.
 */
export type EvSocFlowReporter = {
  chargerDeviceId: string;
  flowName?: string;
};

/**
 * Flow-inventory fact owned and normalized by `lib/flowApi`: the enabled Flows
 * whose actions run PELS's "Report power usage" card. `flowName` is present only
 * when exactly one named Flow runs it.
 */
export type PowerUsageFlowReporters = {
  flowCount: number;
  flowName?: string;
};

/** Clean result of normalizing both Homey Flow inventories. */
export type UserFlowFacts = {
  writes: FlowCapabilityWrites;
  evSocReporters: EvSocFlowReporter[];
  powerUsageReporters: PowerUsageFlowReporters;
  steppedLoadCards: SteppedLoadFlowCards;
};

/** Card roles found in enabled, valid Flows, by PELS device argument. */
export type SteppedLoadFlowCards = Readonly<Record<string, 'target' | 'report' | 'both'>>;

const STEPPED_TARGET_CARD_ID = 'homey:app:com.barelysufficient.pels:desired_stepped_load_changed';
const STEPPED_REPORT_CARD_IDS = new Set([
  'homey:app:com.barelysufficient.pels:report_stepped_load_actual_step',
  'homey:app:com.barelysufficient.pels:report_stepped_load_power',
]);

const DEVICE_CARD_ID_PREFIX = 'homey:device:';
export const EV_SOC_REPORT_CARD_ID = 'homey:app:com.barelysufficient.pels:report_evcharger_battery_level';
export const POWER_USAGE_REPORT_CARD_ID = 'homey:app:com.barelysufficient.pels:report_power_usage';

/**
 * Parse a flow card's `id` into a device-capability write, or null when the
 * card does not write a device capability (PELS-app card, manager card,
 * malformed id, missing capability segment).
 */
export function parseDeviceCapabilityWrite(
  cardId: unknown,
): { deviceId: string; capabilityId: string } | null {
  if (typeof cardId !== 'string' || !cardId.startsWith(DEVICE_CARD_ID_PREFIX)) return null;
  const rest = cardId.slice(DEVICE_CARD_ID_PREFIX.length);
  const separatorIndex = rest.indexOf(':');
  if (separatorIndex <= 0) return null;
  const deviceId = rest.slice(0, separatorIndex);
  const capabilityId = rest.slice(separatorIndex + 1);
  if (!deviceId || !capabilityId) return null;
  return { deviceId, capabilityId };
}

function readFlowDeviceId(value: unknown): string | null {
  if (typeof value === 'string') return value.trim() || null;
  if (!isUnknownRecord(value)) return null;
  if (typeof value.id === 'string') return value.id.trim() || null;
  return isUnknownRecord(value.data) && typeof value.data.id === 'string'
    ? value.data.id.trim() || null
    : null;
}

/**
 * `undefined` means this is not the PELS battery-report action; `null` means
 * it is that action but its charger argument is malformed.
 */
export function parseEvSocReportTarget(card: unknown): string | null | undefined {
  if (!isUnknownRecord(card) || card.id !== EV_SOC_REPORT_CARD_ID) return undefined;
  if (!isUnknownRecord(card.args)) return null;
  return readFlowDeviceId(card.args.device);
}

function recordWrite(
  writes: FlowCapabilityWrites,
  deviceId: string,
  capabilityId: string,
  flowId: string,
  flowName: string,
): void {
  let byCapability = writes.get(deviceId);
  if (!byCapability) {
    byCapability = new Map();
    writes.set(deviceId, byCapability);
  }
  let byFlow = byCapability.get(capabilityId);
  if (!byFlow) {
    byFlow = new Map();
    byCapability.set(capabilityId, byFlow);
  }
  byFlow.set(flowId, flowName);
}

/** App-owned action cards can address a device through an autocomplete argument. */
function parseAppDeviceWrite(card: Record<string, unknown>): { deviceId: string; capabilityId: string } | null {
  if (typeof card.id !== 'string' || !card.id.startsWith('homey:app:') || !isUnknownRecord(card.args)) return null;
  // PELS reports and bridge actions are facts about control, not vendor writes.
  if (card.id.startsWith('homey:app:com.barelysufficient.pels:')) return null;
  const deviceId = readFlowDeviceId(card.args.device);
  if (!deviceId) return null;
  const capabilityId = card.id.slice(card.id.lastIndexOf(':') + 1);
  return capabilityId ? { deviceId, capabilityId } : null;
}

/** What one scan of both inventories accumulates before it is projected to facts. */
export type FlowScan = {
  writes: FlowCapabilityWrites;
  evSocReports: Map<string, Map<string, string>>;
  /** flowId → flowName for each enabled Flow that runs "Report power usage". */
  powerUsageReports: Map<string, string>;
  steppedLoadCards: Map<string, SteppedLoadFlowCards[string]>;
};

function collectSteppedLoadCard(
  cards: FlowScan['steppedLoadCards'],
  card: unknown,
  role: 'target' | 'report',
): void {
  if (!isUnknownRecord(card) || typeof card.id !== 'string' || !isUnknownRecord(card.args)) return;
  if (role === 'target' ? card.id !== STEPPED_TARGET_CARD_ID : !STEPPED_REPORT_CARD_IDS.has(card.id)) return;
  const deviceId = readFlowDeviceId(card.args.device);
  if (!deviceId) return;
  const previous = cards.get(deviceId);
  cards.set(deviceId, previous !== undefined && previous !== role ? 'both' : role);
}

function collectFromCard(
  scan: FlowScan,
  card: unknown,
  flowId: string,
  flowName: string,
): void {
  if (!isUnknownRecord(card)) return;
  const { writes, evSocReports } = scan;
  if (card.id === POWER_USAGE_REPORT_CARD_ID) scan.powerUsageReports.set(flowId, flowName);
  const write = parseDeviceCapabilityWrite(card.id) ?? parseAppDeviceWrite(card);
  if (write) recordWrite(writes, write.deviceId, write.capabilityId, flowId, flowName);
  const chargerDeviceId = parseEvSocReportTarget(card);
  if (typeof chargerDeviceId === 'string') {
    let byFlow = evSocReports.get(chargerDeviceId);
    if (!byFlow) {
      byFlow = new Map();
      evSocReports.set(chargerDeviceId, byFlow);
    }
    byFlow.set(flowId, flowName);
  }
}

// A Flow's display name, or '' when it has no usable name (the classifier
// then cannot name it and falls back to the generic conflict copy).
function flowDisplayName(flow: Record<string, unknown>): string {
  return typeof flow.name === 'string' ? flow.name.trim() : '';
}

// A flow with `enabled === false` is returned by the Web API with its cards
// intact, but Homey never executes its actions — so it cannot conflict with
// native wiring. Skip it. A missing/true `enabled` is treated as active (the
// conflict-safe direction: when unsure, assume the flow can write).
function isDisabledFlow(flow: Record<string, unknown>): boolean {
  return flow.enabled === false;
}

export function collectFromFlatFlow(scan: FlowScan, flowId: string, flow: unknown): void {
  if (!isUnknownRecord(flow) || isDisabledFlow(flow) || !Array.isArray(flow.actions)) return;
  const flowName = flowDisplayName(flow);
  if (flow.broken !== true) collectSteppedLoadCard(scan.steppedLoadCards, flow.trigger, 'target');
  for (const action of flow.actions) {
    collectFromCard(scan, action, flowId, flowName);
    if (flow.broken !== true) collectSteppedLoadCard(scan.steppedLoadCards, action, 'report');
  }
}

export function collectFromAdvancedFlow(scan: FlowScan, flowId: string, flow: unknown): void {
  if (isUnknownRecord(flow) && !isDisabledFlow(flow)) collectAdvancedFlowCards(scan, flowId, flow);
}

function collectAdvancedFlowCards(scan: FlowScan, flowId: string, flow: Record<string, unknown>): void {
  if (!isUnknownRecord(flow.cards)) return;
  const flowName = flowDisplayName(flow);
  for (const card of Object.values(flow.cards)) {
    if (!isUnknownRecord(card)) continue;
    if (card.type === 'action') {
      collectFromCard(scan, card, flowId, flowName);
      if (flow.broken !== true) collectSteppedLoadCard(scan.steppedLoadCards, card, 'report');
    } else if (card.type === 'trigger' && flow.broken !== true) {
      collectSteppedLoadCard(scan.steppedLoadCards, card, 'target');
    }
  }
}

/**
 * Merge both endpoint responses into device-capability writes and the Flows
 * that run PELS report actions (battery level per charger, power usage).
 * Defensive against unexpected shapes: anything that is not a flow map / not
 * an action card / not a device-capability id is skipped rather than thrown.
 * An empty or fully-unrecognised input yields empty facts (the caller, not
 * this function, distinguishes "read failed" from "read OK, nothing found").
 */
export function normalizeUserFlowFacts(
  flatFlows: Record<string, unknown>,
  advancedFlows: Record<string, unknown>,
): UserFlowFacts {
  const scan = startFlowScan();
  for (const [id, flow] of Object.entries(flatFlows)) collectFromFlatFlow(scan, id, flow);
  for (const [id, flow] of Object.entries(advancedFlows)) collectFromAdvancedFlow(scan, id, flow);
  return finalizeFlowScan(scan);
}

export function startFlowScan(): FlowScan {
  return {
    writes: new Map(),
    evSocReports: new Map(),
    powerUsageReports: new Map(),
    steppedLoadCards: new Map(),
  };
}

export function finalizeFlowScan(scan: FlowScan): UserFlowFacts {
  const evSocReporters = [...scan.evSocReports.entries()].map(([chargerDeviceId, byFlow]) => {
    const flowName = singleFlowName(byFlow);
    return flowName === undefined ? { chargerDeviceId } : { chargerDeviceId, flowName };
  });
  const powerUsageFlowName = singleFlowName(scan.powerUsageReports);
  const powerUsageReporters = {
    flowCount: scan.powerUsageReports.size,
    ...(powerUsageFlowName === undefined ? {} : { flowName: powerUsageFlowName }),
  };
  return {
    writes: scan.writes,
    evSocReporters,
    powerUsageReporters,
    steppedLoadCards: Object.fromEntries(scan.steppedLoadCards),
  };
}

/** The Flow's name when exactly one named Flow is responsible, else none. */
function singleFlowName(byFlow: ReadonlyMap<string, string>): string | undefined {
  const [name] = [...byFlow.values()];
  return byFlow.size === 1 && name ? name : undefined;
}
