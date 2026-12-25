import { isUnknownRecord } from '../../packages/shared-domain/src/recordGuards';

/**
 * HTTP error status (>= 400, or a response with no status code) from the Homey
 * local Web API transport (`lib/device/transport/managerHomeyApi.ts`). Carries
 * the status as data so consumers classify on `statusCode`, never by parsing
 * the message. Own file next to `errorUtils.ts` (max-classes-per-file).
 */
export class HomeyHttpStatusError extends Error {
  /** Homey's structured error fields from the full response, independent of the bounded log message. */
  readonly errorFields: readonly string[];

  constructor(readonly statusCode: number | undefined, body: string) {
    super(`HTTP ${statusCode}: ${body.slice(0, 200)}`);
    this.name = 'HomeyHttpStatusError';
    this.errorFields = readHomeyErrorFields(body);
  }
}

function readHomeyErrorFields(body: string): string[] {
  try {
    const payload: unknown = JSON.parse(body);
    if (isUnknownRecord(payload)) {
      return [payload.error, payload.error_description].filter((value): value is string => typeof value === 'string');
    }
  } catch { /* Homey can also return an HTML or plain-text HTTP error. */ }
  return [];
}

/** Name-based as well as `instanceof` so the classification survives a realm
 *  boundary or a re-thrown copy — the same rationale as `isHomeyRequestTimeout`. */
export const resolveHomeyHttpStatusCode = (value: unknown): number | undefined => {
  if (!(value instanceof Error) || value.name !== 'HomeyHttpStatusError') return undefined;
  const statusCode = (value as HomeyHttpStatusError).statusCode;
  return typeof statusCode === 'number' && Number.isFinite(statusCode) ? statusCode : undefined;
};

const ZWAVE_NO_ACK = 'TRANSMIT_COMPLETE_NO_ACK';
const ZWAVE_TRANSMIT_FAIL = 'TRANSMIT_COMPLETE_FAIL';

const reportsHomeyErrorToken = (value: unknown, token: string): boolean => (
  resolveHomeyHttpStatusCode(value) !== undefined
  && (value as HomeyHttpStatusError).errorFields
    .some((field) => field === token || field.endsWith(`(${token})`))
);

/** Homey reports that a Z-Wave node sent no acknowledgement: the write may still have landed. */
export const reportsZwaveNoAck = (value: unknown): boolean => reportsHomeyErrorToken(value, ZWAVE_NO_ACK);

/**
 * Homey reports that its Z-Wave controller could not send the command, for
 * example because of too much Z-Wave traffic: the device never received it.
 * Unlike a missing acknowledgement, nothing can have landed, so the recovery
 * for an unacknowledged relay OFF (`reportsZwaveNoAck`) does not apply.
 */
const reportsZwaveTransmitFail = (value: unknown): boolean => reportsHomeyErrorToken(value, ZWAVE_TRANSMIT_FAIL);

// Answers that say nothing about the device: PELS's own access (401, 403), a
// device Homey no longer has (404), a timeout (408), rate limiting (429) and
// a gateway or Homey that is unavailable (502-504).
const NOT_A_DEVICE_ANSWER = new Set([401, 403, 404, 408, 429, 502, 503, 504]);

/**
 * Homey answered the write with an error from the device or its app, such as
 * "This device cannot be turned off" or "Device is locked". A PELS-side guard
 * that threw before writing, a transport failure, a Z-Wave node that sent no
 * acknowledgement and a Z-Wave command Homey could not send are not refusals.
 */
export const isDeviceRefusal = (value: unknown): boolean => {
  const statusCode = resolveHomeyHttpStatusCode(value);
  return statusCode !== undefined && statusCode >= 400 && statusCode < 600
    && !NOT_A_DEVICE_ANSWER.has(statusCode)
    && !reportsZwaveNoAck(value) && !reportsZwaveTransmitFail(value);
};
