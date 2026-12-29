import { createPortal, type ComponentChildren } from 'preact';
import { useRef, useState } from 'preact/hooks';
import { MdDialog, MdIconButton } from '../materialWebJSX.tsx';

const stopCardActivation = (event: Event): void => event.stopPropagation();

type CloseDialog = (action?: 'navigate') => void;

type OverviewCardDialogProps = {
  title: string;
  triggerLabel?: string;
  triggerClass?: string;
  dialogClass?: string;
  icon: ComponentChildren;
  children: (close: CloseDialog) => ComponentChildren;
};

export const OverviewCardDialog = ({
  title, triggerLabel = title, triggerClass, dialogClass, icon, children,
}: OverviewCardDialogProps) => {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLElement>(null);
  const close: CloseDialog = (action) => {
    setOpen(false);
    if (action !== 'navigate') queueMicrotask(() => trigger.current?.focus());
  };

  return (
    <span class="overview-card-dialog" onClick={stopCardActivation}
      onKeyDown={stopCardActivation} onKeyUp={stopCardActivation} onPointerDown={stopCardActivation}>
      <MdIconButton type="button" ref={trigger} class={triggerClass} aria-label={triggerLabel}
        aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(true)}>
        {icon}
      </MdIconButton>
      {/* A body-level portal keeps the scrim above every card. */}
      {open && createPortal(
        <MdDialog open class={dialogClass} aria-label={title} onClose={() => close()}>
          {children(close)}
        </MdDialog>,
        document.body,
      )}
    </span>
  );
};
