import type { MdFilledSelectElement } from './dom.ts';
import { createSelectOption } from './materialSelectOption.ts';

type Option = { value: string; label: string };

const PLACEHOLDER = '__pels_tariff_unchosen__';
const signatures = new WeakMap<MdFilledSelectElement, string>();
const deferred = new WeakSet<MdFilledSelectElement>();

export const readTariffSelectValue = (select: MdFilledSelectElement | null): string => (
  select?.value && select.value !== PLACEHOLDER ? select.value : ''
);

/** Stable options, keeping the selected identity visible even when no fresh list contains it. */
export const paintTariffOptions = (
  select: MdFilledSelectElement | null,
  options: readonly Option[],
  selected: Option,
  placeholderLabel: string,
  repaint: () => void,
): void => {
  if (!select) return;
  const selectedValue = selected.value || PLACEHOLDER;
  const entries: Option[] = [{ value: PLACEHOLDER, label: placeholderLabel }, ...options];
  if (selected.value && !options.some((option) => option.value === selected.value)) entries.push(selected);
  const signature = JSON.stringify([entries, selectedValue]);
  if (signatures.get(select) === signature) return;
  if (select.open) {
    if (!deferred.has(select)) {
      deferred.add(select);
      select.addEventListener('closed', () => {
        deferred.delete(select);
        repaint();
      }, { once: true });
    }
    return;
  }
  signatures.set(select, signature);
  select.replaceChildren(...entries.map((entry) => {
    const option = createSelectOption(entry.value, entry.label, entry.value === selectedValue);
    option.disabled = entry.value === PLACEHOLDER;
    return option;
  }));
  const rendered = select;
  rendered.value = selectedValue;
};
