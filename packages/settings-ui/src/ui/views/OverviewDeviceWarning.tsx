import { useState } from 'preact/hooks';
import { CloseIcon, WarningIcon } from './icons.tsx';
import { AwcButton, AwcIconButton } from './components/AwcButton.tsx';
import { OverviewCardDialog } from './components/OverviewCardDialog.tsx';

type OverviewDeviceWarningProps = {
  title: string;
  body: string;
  onOpenDevice: () => void;
  acknowledgement?: { onDismiss?: () => Promise<void> };
};

/** Shared amber Overview warning button and explanation dialog for a device. */
export const OverviewDeviceWarningIcon = ({
  title, body, onOpenDevice, acknowledgement,
}: OverviewDeviceWarningProps) => {
  const [busy, setBusy] = useState(false);
  const onDismiss = acknowledgement?.onDismiss;
  const hide = (): void => {
    if (!onDismiss || busy) return;
    setBusy(true);
    void onDismiss().finally(() => setBusy(false));
  };
  return (
    <OverviewCardDialog title={title} triggerClass="plan-card__control-warning-icon"
      dialogClass="plan-card__control-warning-dialog" icon={<WarningIcon />}>
      {(close) => (
        <>
          <div slot="headline" class="plan-card__control-warning-headline">
            <span class="plan-card__control-warning-title">{title}</span>
            <AwcIconButton class="plan-card__control-warning-close" aria-label="Close" onClick={() => close()}>
              <CloseIcon />
            </AwcIconButton>
          </div>
          <div slot="content">
            <p class="plan-card__control-warning-body">{body}</p>
            {acknowledgement && (
              <p class="pels-card-supporting plan-card__control-warning-hint">
                Hide warning removes this icon until it happens again.
              </p>
            )}
          </div>
          <div slot="actions">
            {acknowledgement && (
              <AwcButton variant="text" disabled={busy || !onDismiss} onClick={hide}>
                {busy ? 'Hiding…' : 'Hide warning'}
              </AwcButton>
            )}
            <AwcButton variant="text" onClick={() => {
              close('navigate');
              onOpenDevice();
            }}>Open device</AwcButton>
          </div>
        </>
      )}
    </OverviewCardDialog>
  );
};
