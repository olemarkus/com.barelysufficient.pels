/*
 * Defensive reader for the Homey user-flow lists.
 *
 * Fail-closed contract (see notes/native-wiring/): the result is a typed
 * two-arm result. A consumer must be able to tell "read OK, no conflicting
 * writes found" apart from "could not read" — otherwise a later auto-enable
 * step could flip native wiring on during a transient Web API failure, the
 * exact bug this contract exists to prevent.
 *
 *   { status: 'ok', facts }         → both endpoints returned a flow map.
 *                                     `facts.writes` may be empty (genuinely none).
 *   { status: 'unknown', reason }   → a read threw, returned a non-object,
 *                                     or otherwise could not be trusted.
 *
 * If EITHER endpoint cannot be read we return 'unknown': we cannot prove the
 * absence of a conflicting flow in an endpoint we never saw.
 *
 * The HTTP capability is injected (`get`) so this module stays pure and free
 * of any cross-layer dependency on the device transport's REST client. The
 * `get` contract: resolve the JSON body for a Homey Web API path (no `/api/`
 * prefix), reject on non-2xx or transport error.
 */
import { normalizeError } from '../utils/errorUtils';
import {
  collectFromAdvancedFlow,
  collectFromFlatFlow,
  finalizeFlowScan,
  normalizeUserFlowFacts,
  startFlowScan,
  type FlowScan,
  parseEvSocReportTarget,
  type UserFlowFacts,
} from './userFlows';
import { isUnknownRecord } from '../../packages/shared-domain/src/recordGuards';

export const FLOW_API_PATH = 'manager/flow/flow/';
export const ADVANCED_FLOW_API_PATH = 'manager/flow/advancedflow/';

export type FlowReadResult =
  | { status: 'ok'; facts: UserFlowFacts }
  | { status: 'unknown'; reason: string };

export type FlowApiGet = (path: string, onBodyBytes?: (bytes: number) => void) => Promise<unknown>;

type FlowKeyFallback = 'duplicate_key' | 'index_key';

type FlowApiReadKeyed = (
  path: string,
  visit: (key: string, value: unknown) => void,
  onBodyBytes?: (bytes: number) => void,
) => Promise<'keyed' | 'non_object' | FlowKeyFallback>;

/** The native reader streams first and uses the buffered GET for unusual key ordering. */
export type FlowInventoryReader = { get: FlowApiGet; readKeyed: FlowApiReadKeyed };

type FlowEndpointOutcome = 'ok' | 'request_failed' | 'invalid_map' | 'untrusted_map' | FlowKeyFallback;

type FlowEndpointMetrics = {
  outcome: FlowEndpointOutcome;
  bodyBytes: number | null;
  flowCount: number | null;
  readMs: number;
  validationMs: number | null;
  projectionMs?: number | null;
};

type FlowInventoryMetrics = {
  flat: FlowEndpointMetrics;
  advanced: FlowEndpointMetrics;
  streamed?: true;
  fallback?: {
    reason: FlowKeyFallback;
    flatBodyBytes: number | null;
    advancedBodyBytes: number | null;
  };
};

type FlowMetricsObserver = (metrics: FlowInventoryMetrics) => void;

// Advanced Flow includes graph-control and annotation blocks without card ids.
// Verified against the production API; these blocks cannot themselves write a device.
const ADVANCED_FLOW_NON_ACTION_TYPES: ReadonlySet<string> = new Set([
  'trigger', 'condition', 'start', 'delay', 'any', 'all', 'note',
]);

function isTrustedFlatFlow(flow: unknown): boolean {
  if (!isUnknownRecord(flow)) return false;
  if (flow.enabled === false) return true;
  return Array.isArray(flow.actions)
    && flow.actions.every((action) => (
      isUnknownRecord(action)
      && typeof action.id === 'string'
      && parseEvSocReportTarget(action) !== null
    ));
}

function isTrustedAdvancedFlow(flow: unknown): boolean {
  if (!isUnknownRecord(flow)) return false;
  if (flow.enabled === false) return true;
  if (!isUnknownRecord(flow.cards)) return false;
  return Object.values(flow.cards).every((card) => (
    isUnknownRecord(card)
    && (card.type === 'action'
      ? typeof card.id === 'string' && parseEvSocReportTarget(card) !== null
      : typeof card.type === 'string' && ADVANCED_FLOW_NON_ACTION_TYPES.has(card.type))
  ));
}

type FlowEndpointRead = (
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; reason: string }
) & { metrics: FlowEndpointMetrics | null };

async function readEndpoint(get: FlowApiGet, path: string, measure: boolean): Promise<FlowEndpointRead> {
  const startedAt = measure ? performance.now() : 0;
  let bodyBytes: number | null = null;
  let raw: unknown;
  try {
    raw = measure ? await get(path, (bytes) => { bodyBytes = bytes; }) : await get(path);
  } catch (error) {
    return {
      ok: false, reason: `read ${path} failed: ${normalizeError(error).message}`,
      metrics: measure ? {
        outcome: 'request_failed', bodyBytes, flowCount: null,
        readMs: Math.round(performance.now() - startedAt), validationMs: null,
      } : null,
    };
  }
  const readAt = measure ? performance.now() : 0;
  const metrics = (outcome: FlowEndpointOutcome, flowCount: number | null): FlowEndpointMetrics | null => (
    measure ? {
      outcome, bodyBytes, flowCount, readMs: Math.round(readAt - startedAt),
      validationMs: Math.round(performance.now() - readAt),
    } : null
  );
  if (!isUnknownRecord(raw)) {
    return { ok: false, reason: `read ${path} returned a non-object response`, metrics: metrics('invalid_map', null) };
  }
  const flows = Object.values(raw);
  const trusted = flows.every(path === FLOW_API_PATH ? isTrustedFlatFlow : isTrustedAdvancedFlow);
  if (!trusted) {
    return {
      ok: false, reason: `read ${path} returned an untrustworthy flow map`,
      metrics: metrics('untrusted_map', flows.length),
    };
  }
  return { ok: true, value: raw, metrics: metrics('ok', flows.length) };
}

/**
 * Read both Flow endpoints and resolve the producer-owned user-Flow facts.
 * Fails closed: any unreadable / untrusted endpoint yields `status: 'unknown'`.
 */
export async function readFlowCapabilityWrites(deps: {
  get: FlowApiGet;
  onMetrics?: FlowMetricsObserver;
}): Promise<FlowReadResult> {
  const measure = deps.onMetrics !== undefined;
  // The two endpoint reads are independent; run them concurrently.
  // `readEndpoint` never rejects (it captures failures as `{ ok: false }`),
  // so the fail-closed precedence is applied after both settle.
  const [flat, advanced] = await Promise.all([
    readEndpoint(deps.get, FLOW_API_PATH, measure),
    readEndpoint(deps.get, ADVANCED_FLOW_API_PATH, measure),
  ]);

  if (flat.metrics && advanced.metrics) {
    emitFlowMetrics(deps.onMetrics, { flat: flat.metrics, advanced: advanced.metrics });
  }
  if (!flat.ok) return { status: 'unknown', reason: flat.reason };
  if (!advanced.ok) return { status: 'unknown', reason: advanced.reason };

  return { status: 'ok', facts: normalizeUserFlowFacts(flat.value, advanced.value) };
}

function emitFlowMetrics(observer: FlowMetricsObserver | undefined, metrics: FlowInventoryMetrics): void {
  try {
    observer?.(metrics);
  } catch {
    // Advisory telemetry must not change the Flow read result.
  }
}

type StreamedEndpointRead = {
  metrics: FlowEndpointMetrics;
  failure?: string;
  fallback?: FlowKeyFallback;
};

async function streamFlowEndpoint(
  readKeyed: FlowApiReadKeyed, path: string, scan: FlowScan,
): Promise<StreamedEndpointRead> {
  const isFlat = path === FLOW_API_PATH;
  const validate = isFlat ? isTrustedFlatFlow : isTrustedAdvancedFlow;
  const collect = isFlat ? collectFromFlatFlow : collectFromAdvancedFlow;
  const startedAt = performance.now();
  let bodyBytes: number | null = null;
  let flowCount = 0;
  let validationMs = 0;
  let projectionMs = 0;
  let trusted = true;
  const visit = (key: string, row: unknown): void => {
    flowCount += 1;
    if (!trusted) return;
    const validationStartedAt = performance.now();
    trusted = validate(row);
    const validatedAt = performance.now();
    validationMs += validatedAt - validationStartedAt;
    if (!trusted) return;
    collect(scan, key, row);
    projectionMs += performance.now() - validatedAt;
  };
  function result(outcome: FlowEndpointOutcome, failure?: string): StreamedEndpointRead {
    return {
      failure,
      metrics: {
        outcome,
        bodyBytes,
        flowCount: outcome === 'ok' || outcome === 'untrusted_map' ? flowCount : null,
        // The buffered reader measures reading/decoding before validation and projection.
        // The streamed reader does all three in one pass, so remove each measured subset.
        readMs: Math.round(performance.now() - startedAt - validationMs - projectionMs),
        validationMs: outcome === 'request_failed' ? null : Math.round(validationMs),
        projectionMs: outcome === 'request_failed' ? null : Math.round(projectionMs),
      },
    };
  }

  try {
    const outcome = await readKeyed(path, visit, (bytes) => { bodyBytes = bytes; });
    if (outcome === 'duplicate_key' || outcome === 'index_key') {
      return { ...result(outcome), fallback: outcome };
    }
    if (outcome === 'non_object') return result('invalid_map', `read ${path} returned a non-object response`);
    if (!trusted) return result('untrusted_map', `read ${path} returned an untrustworthy flow map`);
    return result('ok');
  } catch (error) {
    return result('request_failed', `read ${path} failed: ${normalizeError(error).message}`);
  }
}

function readBufferedFallback(
  reader: FlowInventoryReader,
  onMetrics: FlowMetricsObserver,
  fallback: NonNullable<FlowInventoryMetrics['fallback']>,
): Promise<FlowReadResult> {
  // Re-read a complete pair and discard the provisional facts. Numeric keys need
  // object enumeration order, and duplicate keys need last-value semantics.
  return readFlowCapabilityWrites({
    get: reader.get,
    onMetrics: (metrics) => onMetrics({ ...metrics, fallback }),
  });
}

/** Resolve the native scan a row at a time; no fact escapes before both complete replies pass validation. */
export async function readStreamedFlowCapabilityWrites(
  reader: FlowInventoryReader, onMetrics: FlowMetricsObserver,
): Promise<FlowReadResult> {
  const scan = startFlowScan();
  const flat = await streamFlowEndpoint(reader.readKeyed, FLOW_API_PATH, scan);
  if (flat.fallback !== undefined) {
    return readBufferedFallback(reader, onMetrics, {
      reason: flat.fallback, flatBodyBytes: flat.metrics.bodyBytes, advancedBodyBytes: null,
    });
  }

  const advanced = await streamFlowEndpoint(reader.readKeyed, ADVANCED_FLOW_API_PATH, scan);
  if (advanced.fallback !== undefined && flat.failure === undefined) {
    return readBufferedFallback(reader, onMetrics, {
      reason: advanced.fallback,
      flatBodyBytes: flat.metrics.bodyBytes,
      advancedBodyBytes: advanced.metrics.bodyBytes,
    });
  }

  emitFlowMetrics(onMetrics, { flat: flat.metrics, advanced: advanced.metrics, streamed: true });
  const failure = flat.failure ?? advanced.failure;
  return failure === undefined
    ? { status: 'ok', facts: finalizeFlowScan(scan) }
    : { status: 'unknown', reason: failure };
}
