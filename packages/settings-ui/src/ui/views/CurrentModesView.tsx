import { render } from 'preact';
import { useLayoutEffect, useRef } from 'preact/hooks';
import { MAIN_HOME_ID } from '../../../../shared-domain/src/settings/settingsKeys.ts';
import { MdFilledSelect, MdSelectOption } from './materialWebJSX.tsx';

export type CurrentModeRow = {
  homeId: string;
  homeName: string;
  mode: string;
  modes: readonly string[];
  unavailable: boolean;
};

type MaterialSelectElement = HTMLElement & { value: string };
type MaterialOptionElement = HTMLElement & {
  displayText: string;
  typeaheadText: string;
};

const ModeOption = ({ mode }: { mode: string }) => {
  const ref = useRef<MaterialOptionElement>(null);
  useLayoutEffect(() => {
    if (!ref.current) return;
    ref.current.displayText = mode;
    ref.current.typeaheadText = mode;
  }, [mode]);
  return (
    <MdSelectOption ref={ref} value={mode}>
      <div slot="headline">{mode}</div>
    </MdSelectOption>
  );
};

// One home's current mode, as the card shows it.
type CurrentModeCardProps = {
  row: CurrentModeRow;
  showHomeName: boolean;
  onChange: (homeId: string, mode: string) => void;
};

const ModeSelect = (props: CurrentModeCardProps) => {
  const { row, showHomeName, onChange } = props;
  const ref = useRef<MaterialSelectElement>(null);
  useLayoutEffect(() => {
    if (ref.current) ref.current.value = row.mode;
  }, [row.mode, row.modes]);
  return (
    <div class="settings-current-mode__row">
      {showHomeName && (
        <span class="field__label settings-current-mode__home-name">{row.homeName}</span>
      )}
      <MdFilledSelect
        id={row.homeId === MAIN_HOME_ID ? 'active-mode-select' : undefined}
        ref={ref}
        aria-label={`Current mode for ${row.homeName}`}
        disabled={row.unavailable}
        value={row.mode}
        onChange={(event: Event) => {
          const mode = (event.currentTarget as MaterialSelectElement).value.trim();
          if (mode) onChange(row.homeId, mode);
        }}
      >
        {row.modes.map((mode) => <ModeOption key={mode} mode={mode} />)}
      </MdFilledSelect>
      {row.unavailable && <span class="muted">Modes couldn’t be loaded.</span>}
    </div>
  );
};

/**
 * The mode PELS uses now for the home the Modes page shows. With meter areas
 * the page's home picker already names that home, so the card does not repeat
 * it; with one home the card names it. Until the shown home's row is read the
 * card renders nothing rather than another home's mode.
 */
const CurrentModesView = (
  props: Omit<CurrentModeCardProps, 'row'> & { row: CurrentModeRow | null },
) => (props.row === null ? null : (
  <section class="settings-form-card settings-current-mode">
    <h3
      class="field__label pels-text-settings-label settings-current-mode__heading"
      id="settings-active-mode-summary"
    >
      Current mode
    </h3>
    <div class="settings-current-mode__rows">
      <ModeSelect
        key={props.row.homeId}
        row={props.row}
        showHomeName={props.showHomeName}
        onChange={props.onChange}
      />
    </div>
    <small class="field__hint settings-current-mode__hint">
      PELS uses this mode now. Edit mode below changes a mode without switching to it.
    </small>
  </section>
));

export const renderCurrentModesView = (
  surface: HTMLElement,
  props: Parameters<typeof CurrentModesView>[0],
): void => {
  render(<CurrentModesView {...props} />, surface);
};
