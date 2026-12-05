import { MdDialog, MdFilledButton, MdFilledTextField, MdTextButton } from './materialWebJSX.tsx';

export type SetupMessageState = {
  text: string;
  busy: 'idle' | 'sending' | 'skipping';
  error: string | null;
};

type SetupMessageDialogProps = {
  message: SetupMessageState;
  maxLength: number;
  onEdit: (text: string) => void;
  onSend: () => void;
  onSkip: () => void;
};

const fieldValue = (event: Event): string => (event.currentTarget as HTMLElement & { value: string }).value;

// Escape and a tap outside cancel a Material dialog; this one closes only on
// Send or Skip, so every new owner answers it.
const keepOpen = (event: Event): void => event.preventDefault();

/** A new install's first question, before setup: one line to the developer, or Skip. */
export const SetupMessageDialog = ({ message, maxLength, onEdit, onSend, onSkip }: SetupMessageDialogProps) => {
  const busy = message.busy !== 'idle';
  return (
    <MdDialog open class="setup-message-dialog" aria-labelledby="setup-message-title" onCancel={keepOpen}>
      <div slot="headline" id="setup-message-title">What do you want PELS to do?</div>
      <form slot="content" class="setup-message-dialog__content"
        onSubmit={(event) => {
          event.preventDefault();
          onSend();
        }}>
        <p class="pels-card-supporting">
          Tell the developer in a line or two. It helps make PELS work for homes like yours.
        </p>
        {/* No maxlength: its counter would sit inside the field's border. The length is capped here. */}
        <MdFilledTextField type="textarea" rows="3" label="Your message" value={message.text}
          disabled={busy} data-setup-message-field="text"
          onInput={(event: Event) => onEdit(fieldValue(event).slice(0, maxLength))} />
        {message.error && <p role="alert" class="pels-notice-warning">{message.error}</p>}
        <p class="pels-text-supporting muted">Sent through Homey with a diagnostics report of this home.</p>
      </form>
      <div slot="actions">
        <MdTextButton type="button" disabled={busy} onClick={onSkip} data-setup-message-action="skip">
          Skip
        </MdTextButton>
        <MdFilledButton type="button" onClick={onSend} disabled={busy || !message.text.trim()}
          data-setup-message-action="send">
          {message.busy === 'sending' ? 'Sending…' : 'Send'}
        </MdFilledButton>
      </div>
    </MdDialog>
  );
};
