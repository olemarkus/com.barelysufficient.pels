import { SWEDEN_PRICE_AREAS } from '../../../../shared-domain/src/settings/swedenPrice.ts';
import type { SwedenPriceSectionProps } from '../swedenPriceSettings.ts';
import { swedenPriceStatusText } from '../priceSetupStatus.ts';
import { MdDecimalField, MdFilledSelect, MdOutlinedButton, MdSelectOption, MdTextButton } from './materialWebJSX.tsx';

const UNCHOSEN = '__sweden_unchosen__';
const readValue = (event: Event): string => (event.currentTarget as HTMLElement & { value: string }).value;

type OptionProps = { value: string; label: string; disabled?: boolean };
const Option = ({ value, label, disabled = false }: OptionProps) => (
  <MdSelectOption value={value} displayText={label} typeaheadText={label} disabled={disabled}>
    <div slot="headline">{label}</div>
  </MdSelectOption>
);

const catalogueHint = (state: string | undefined, labels: number, subject: 'grid companies' | 'tariffs'): string => {
  if (state === 'loading' || state === 'idle') return `Loading ${subject}…`;
  if (state !== 'ready') return `Could not load ${subject}.`;
  return labels ? '' : `No supported ${subject} are listed.`;
};

const AreaField = ({ setup, areaOffer, busy, onArea }: SwedenPriceSectionProps) => (
  <div class="field">
    <span class="field__label pels-text-settings-label">Price area</span>
    <MdFilledSelect id="sweden-price-area" aria-label="Price area" disabled={busy}
      value={setup?.priceArea ?? UNCHOSEN} onChange={(event) => onArea(readValue(event))}>
      <Option value={UNCHOSEN} label="Choose a price area" disabled />
      {SWEDEN_PRICE_AREAS.map((area) => <Option key={area} value={area} label={area} />)}
    </MdFilledSelect>
    {!setup?.priceArea && areaOffer?.kind === 'from_homey_energy' && (
      <div class="form__actions">
        <MdOutlinedButton type="button" disabled={busy} onClick={() => onArea(areaOffer.area)}>
          Use {areaOffer.area} from Homey Energy
        </MdOutlinedButton>
      </div>
    )}
    {!setup?.priceArea && areaOffer?.kind === 'conflict' && (
      <small class="field__hint field__hint--alert">
        Homey Energy shows {areaOffer.homeyEnergyArea} and Homey’s location shows {areaOffer.locationArea}.
        Choose your price area above.
      </small>
    )}
  </div>
);

const CompanyField = ({ setup, directory, busy, onCompany, onRetryDirectory }: SwedenPriceSectionProps) => {
  const selected = setup?.tariff?.companyOrgNo;
  const choices = directory.value?.companies ?? [];
  const hint = catalogueHint(directory.state, choices.length, 'grid companies');
  return <div class="field">
    <span class="field__label pels-text-settings-label">Grid company</span>
    <MdFilledSelect id="sweden-grid-company" aria-label="Grid company" value={selected ?? UNCHOSEN}
      disabled={busy || directory.state !== 'ready' || choices.length === 0} onChange={(event) => onCompany(readValue(event))}>
      <Option value={UNCHOSEN} label="Choose a grid company" disabled />
      {selected && !choices.some((entry) => entry.companyOrgNo === selected) && (
        <Option value={selected} label={`Saved grid company (${selected})`} />
      )}
      {choices.map((entry) => <Option key={entry.companyOrgNo} value={entry.companyOrgNo} label={entry.companyName} />)}
    </MdFilledSelect>
    {hint && <small class="field__hint" role="status">{hint}</small>}
    {directory.state === 'unavailable' && (
      <div class="form__actions">
        <MdTextButton type="button" disabled={busy} onClick={onRetryDirectory}>Retry grid companies</MdTextButton>
      </div>
    )}
  </div>;
};

type CatalogueFeedbackProps = { hint: string; unavailable: boolean; busy: boolean; onRetry: () => void };
const TariffCatalogueFeedback = ({ hint, unavailable, busy, onRetry }: CatalogueFeedbackProps) => <>
  {hint && <small class="field__hint" role="status">{hint}</small>}
  {unavailable && (
    <div class="form__actions">
      <MdTextButton type="button" disabled={busy} onClick={onRetry}>Retry tariffs</MdTextButton>
    </div>
  )}
</>;

const companyTariffs = (company: SwedenPriceSectionProps['company']) => company?.value?.tariffs ?? [];

const TariffField = ({ setup, company, busy, onTariff, onRetryCompany }: SwedenPriceSectionProps) => {
  if (!setup?.tariff) return null;
  const selected = setup.tariff.tariffName;
  const choices = companyTariffs(company);
  const hint = catalogueHint(company?.state ?? 'idle', choices.length, 'tariffs');
  const peakHours = choices.find((choice) => choice.tariffName === selected)?.hasPeakHours === true;
  return <div class="field">
    <span class="field__label pels-text-settings-label">Tariff</span>
    <MdFilledSelect id="sweden-grid-tariff" aria-label="Tariff" value={selected ?? UNCHOSEN}
      disabled={busy || company?.state !== 'ready' || choices.length === 0} onChange={(event) => onTariff(readValue(event))}>
      <Option value={UNCHOSEN} label="Choose a tariff" disabled />
      {selected && !choices.some((entry) => entry.tariffName === selected) && <Option value={selected} label={selected} />}
      {choices.map((entry) => <Option key={entry.tariffName} value={entry.tariffName} label={entry.tariffName} />)}
    </MdFilledSelect>
    <TariffCatalogueFeedback hint={hint} unavailable={company?.state === 'unavailable'}
      busy={busy} onRetry={onRetryCompany} />
    {peakHours && <small class="field__hint">Set a lower target during peak hours in Limits &amp; safety.</small>}
  </div>;
};

export const SwedenPriceSection = (props: SwedenPriceSectionProps) => {
  const { setup, busy, onSurcharge } = props;
  if (!setup) return <p class="pels-card-supporting" role="status">Loading Swedish price settings…</p>;
  const status = swedenPriceStatusText(setup);
  return <>
    <AreaField {...props} />
    <CompanyField {...props} />
    <TariffField {...props} />
    <label class="field">
      <span class="field__label pels-text-settings-label" id="sweden-supplier-markup-label">Supplier markup</span>
      <MdDecimalField value={setup.providerSurcharge === null ? '' : String(setup.providerSurcharge)} disabled={busy} suffix-text="SEK/kWh"
        aria-labelledby="sweden-supplier-markup-label" onChange={(event) => onSurcharge(readValue(event))} />
      <small class="field__hint">Enter your supplier’s markup per kWh including VAT.</small>
    </label>
    {status && <p class="pels-card-supporting" role="status">{status}</p>}
  </>;
};
