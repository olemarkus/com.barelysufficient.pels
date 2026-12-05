import { h, render } from 'preact';
import type { SupportReportRequest, SupportReportResponse } from '../../../contracts/src/supportReport.ts';
import type { SettingsUiHubMarketRead } from '../../../contracts/src/settingsUi/webApp.ts';
import { MAIN_HOME_ID, SETUP_MESSAGE_PENDING } from '../../../shared-domain/src/settings/settingsKeys.ts';
import { readSetupMessagePending } from '../../../shared-domain/src/settings/setupMessagePending.ts';
import { SUPPORT_REPORT_PROBLEM_MAX_LENGTH } from '../../../shared-domain/src/supportReport.ts';
import { callApi, getSetting, getSettingFresh, setSetting } from './homey.ts';
import { logSettingsError } from './logging.ts';
import { onSetupPathChange, readSetupMarket } from './setupPathFacts.ts';
import { showToast } from './toast.ts';
import { SetupMessageDialog, type SetupMessageState } from './views/SetupMessageDialog.tsx';

/**
 * The first-run question a new install outside Norway answers before anything
 * else: tell the developer what you want PELS to do, or skip. The line goes as
 * an app report through Homey's diagnostics channel, the same report the
 * Report a problem page sends, so the developer sees the home it is about.
 *
 * The runtime marks a new install (`setup_message_pending`); Send or Skip
 * clears the mark, so the question is asked once. Send clears it before the
 * report goes out and restores it only when Homey refuses the report, so a
 * message Homey may have delivered is never offered again.
 */

/** `unconfirmed`: Homey took the message but did not confirm it, so it is not offered again. */
export type SetupMessageOutcome = 'sent' | 'unconfirmed' | { error: string };

const REPORT_PATH = '/support-report';
const PREFIX = 'Setup message: ';
export const SETUP_MESSAGE_MAX_LENGTH = SUPPORT_REPORT_PROBLEM_MAX_LENGTH - PREFIX.length;

const SEND_FAILED = 'Could not send your message. Try again, or skip.';
const SERVICE_UNAVAILABLE = 'Homey’s reporting service is unavailable right now. Try again, or skip.';
const ERRORS: Partial<Record<string, string>> = {
  app_store_required: 'Sending needs PELS installed from the Homey App Store. Skip to continue.',
  sender_unavailable: SERVICE_UNAVAILABLE,
  unavailable: SERVICE_UNAVAILABLE,
  report_busy: 'A report was sent a moment ago. Wait a minute and try again, or skip.',
};

let pending = false;
let message: SetupMessageState = { text: '', busy: 'idle', error: null };
let mount: HTMLElement | null = null;

/** Asked outside Norway only, once Homey has said where the hub is. */
export const asksSetupMessage = (market: SettingsUiHubMarketRead): boolean => (
  market.state === 'resolved' && market.country !== 'NO'
);

export const buildSetupMessageRequest = (text: string, nowMs: number): SupportReportRequest => ({
  subject: { kind: 'app', homeId: MAIN_HOME_ID },
  problem: `${PREFIX}${text.trim()}`,
  expected: '',
  occurredAtMs: nowMs,
  historyWindow: 'incident',
});

const errorFor = (code: string): string => ERRORS[code] ?? SEND_FAILED;

// Homey may have delivered a report it did not confirm, so an unconfirmed send
// is not offered again: a second copy is worse than a lost line.
const dispatch = async (id: string): Promise<SetupMessageOutcome> => {
  let sent: SupportReportResponse;
  try {
    sent = await callApi<SupportReportResponse>(
      'POST', `${REPORT_PATH}/${encodeURIComponent(id)}/send`, { consent: true },
    );
  } catch {
    return 'unconfirmed';
  }
  // An API refusal comes before anything is sent.
  if (!sent.ok) return { error: errorFor(sent.code) };
  if (sent.report.submission.state === 'failed') return { error: SEND_FAILED };
  return sent.report.submission.state === 'sent' ? 'sent' : 'unconfirmed';
};

export const sendSetupMessageReport = async (text: string): Promise<SetupMessageOutcome> => {
  let prepared: SupportReportResponse;
  try {
    prepared = await callApi<SupportReportResponse>(
      'POST', `${REPORT_PATH}/prepare`, buildSetupMessageRequest(text, Date.now()),
    );
  } catch {
    return { error: SEND_FAILED };
  }
  if (!prepared.ok) return { error: errorFor(prepared.code) };
  if (prepared.report.availability !== 'available') return { error: errorFor(prepared.report.availability) };
  return dispatch(prepared.report.document.id);
};

const paint = (): void => {
  // A send in flight keeps the dialog open: its own cleared mark lands first.
  const open = (pending || message.busy === 'sending') && asksSetupMessage(readSetupMarket());
  if (!open) {
    if (mount) render(null, mount);
    return;
  }
  if (!mount) {
    mount = document.createElement('div');
    document.body.append(mount);
  }
  render(h(SetupMessageDialog, {
    message,
    maxLength: SETUP_MESSAGE_MAX_LENGTH,
    onEdit: (text: string) => update({ text, error: null }),
    onSend: () => { void send(); },
    onSkip: () => { void skip(); },
  }), mount);
};

const update = (next: Partial<SetupMessageState>): void => {
  message = { ...message, ...next };
  paint();
};

const writePending = async (value: boolean): Promise<boolean> => {
  try {
    await setSetting(SETUP_MESSAGE_PENDING, value);
    return true;
  } catch (error) {
    void logSettingsError('Failed to save the setup message answer', error, 'setup');
    return false;
  }
};

const send = async (): Promise<void> => {
  if (message.busy !== 'idle') return;
  const text = message.text.trim();
  if (!text) {
    update({ error: 'Write a line first, or skip.' });
    return;
  }
  update({ busy: 'sending', error: null });
  // Answered before anything goes out: a mark left set after a delivered
  // report would offer a second copy on the next visit.
  if (!await writePending(false)) {
    update({ busy: 'idle', error: SEND_FAILED });
    return;
  }
  pending = false;
  const outcome = await sendSetupMessageReport(text);
  if (typeof outcome === 'object') {
    // Refused before dispatch, so nothing arrived: ask again, here and on the next visit.
    pending = true;
    await writePending(true);
    update({ busy: 'idle', error: outcome.error });
    return;
  }
  update({ busy: 'idle' });
  void showToast(
    outcome === 'sent'
      ? 'Thanks, your message was sent to the PELS developer.'
      : 'Your message was handed to Homey, which did not confirm it arrived.',
    outcome === 'sent' ? 'ok' : 'warn',
  );
};

/** Skipped for this page whatever the write does; a failed write asks again on the next visit. */
const skip = async (): Promise<void> => {
  if (message.busy !== 'idle') return;
  update({ busy: 'skipping' });
  pending = false;
  paint();
  await writePending(false);
  update({ busy: 'idle' });
};

const refresh = (): void => {
  getSettingFresh(SETUP_MESSAGE_PENDING).then((raw) => {
    pending = readSetupMessagePending(raw);
    paint();
  }, (error: unknown) => {
    void logSettingsError('Failed to read the setup message mark', error, 'setup');
  });
};

/** Another settings page answered, or the runtime marked a new install: follow the stored mark. */
export const reloadSetupMessageIfChanged = (key: string): void => {
  if (key === SETUP_MESSAGE_PENDING) refresh();
};

export const initSetupMessage = (): void => {
  onSetupPathChange(paint);
  getSetting(SETUP_MESSAGE_PENDING).then((raw) => {
    pending = readSetupMessagePending(raw);
    paint();
  }, (error: unknown) => {
    // An unreadable mark asks nothing: the question never blocks on a guess.
    void logSettingsError('Failed to read the setup message mark', error, 'setup');
  });
};
