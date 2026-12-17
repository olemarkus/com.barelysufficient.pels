/** Why a Flow action PELS sent with a usable key did not succeed. */
export type ActionRunFailure =
  | 'homey_address_unavailable'
  | 'wrong_homey'
  | 'request_failed'
  | 'no_answer'
  | 'http_status'
  | 'unreadable_answer'
  | 'action_error';

const RUN_FAILURE_MESSAGE: Record<Exclude<ActionRunFailure, 'http_status'>, string> = {
  homey_address_unavailable: 'Homey did not give its local address for the Flow action.',
  wrong_homey: 'A different Homey answered the Flow action.',
  request_failed: 'The Flow action request to Homey failed.',
  no_answer: 'Homey did not answer the Flow action.',
  unreadable_answer: "Homey's answer to the Flow action was unreadable.",
  action_error: 'The device app reported an error for the Flow action.',
};

/**
 * A Flow action that failed for a reason other than the key. Names the kind of
 * failure and any HTTP status, never the response body: a device app's error
 * text is its own and may carry anything.
 */
export class HomeyActionRunError extends Error {
  constructor(readonly failure: ActionRunFailure, readonly statusCode?: number) {
    super(failure === 'http_status'
      ? `Homey refused the Flow action (HTTP ${statusCode ?? 'error'}).`
      : RUN_FAILURE_MESSAGE[failure]);
    this.name = 'HomeyActionRunError';
  }
}
