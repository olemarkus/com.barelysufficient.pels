import type { PriceSchemeSetting } from '../../../../contracts/src/settingsUi/prices.ts';
import { SWEDEN_PRICE_AREAS } from '../../../../shared-domain/src/settings/swedenPrice.ts';
import type { SwedenPriceSectionProps } from '../swedenPriceSettings.ts';
import { PriceSetupOfferBlock } from './PriceSetupOfferBlock.tsx';
import { swedenPriceStatusText, type PriceSourceAssumption } from '../priceSetupStatus.ts';
import {
  MdDecimalField, MdFilledButton, MdFilledSelect, MdOutlinedButton, MdSelectOption, MdSwitch, MdTextButton,
  readSwitchSelected,
} from './materialWebJSX.tsx';

/** A Swedish home PELS put on another source: one that ran before the Swedish source was its default. */
export const offersSwedishSource = (assumption: PriceSourceAssumption, scheme: PriceSchemeSetting): boolean => (
  assumption.kind === 'assumed' && assumption.reason === 'in_sweden' && scheme !== 'sweden'
);

type SourceOfferProps = {
  powerhourAssumed: boolean;
  onSchemeChange: (scheme: PriceSchemeSetting) => void;
  onKeepSource: () => void;
};

export const SwedishPriceSourceOffer = ({ powerhourAssumed, onSchemeChange, onKeepSource }: SourceOfferProps) => (
  <>
    <p class="pels-card-supporting">
      Swedish spot prices need only your price area. Include your grid tariff to add its charges and find its peak hours.
    </p>
    <div class="form__actions">
      <MdFilledButton type="button" onClick={() => onSchemeChange('sweden')}>
        Use Swedish spot prices
      </MdFilledButton>
      <MdOutlinedButton type="button" onClick={() => onSchemeChange('homey')}>Use Homey Energy</MdOutlinedButton>
      {powerhourAssumed && <MdOutlinedButton type="button" onClick={onKeepSource}>Keep Power by the Hour</MdOutlinedButton>}
    </div>
  </>
);

const UNCHOSEN = '__sweden_unchosen__';
const AREA_NAMES = {
  SE1: 'SE1 · Luleå / North Sweden',
  SE2: 'SE2 · Sundsvall',
  SE3: 'SE3 · Stockholm / Göteborg',
  SE4: 'SE4 · Malmö / South Sweden',
};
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

type AreaFieldProps = SwedenPriceSectionProps & { offerInline: boolean };

const AreaField = ({ setup, areaOffer, offerInline, busy, onArea }: AreaFieldProps) => (
  <div class="field">
    <span class="field__label pels-text-settings-label">Price area</span>
    <MdFilledSelect id="sweden-price-area" aria-label="Price area" disabled={busy}
      value={setup?.priceArea ?? UNCHOSEN} onChange={(event) => onArea(readValue(event))}>
      <Option value={UNCHOSEN} label="Choose a price area" disabled />
      {SWEDEN_PRICE_AREAS.map((area) => <Option key={area} value={area} label={AREA_NAMES[area]} />)}
    </MdFilledSelect>
    {offerInline && !setup?.priceArea && areaOffer?.kind === 'from_homey_energy' && (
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

/** `offerInline`: outside setup the area offer sits under the field; setup shows it as Suggested settings. */
type SectionProps = SwedenPriceSectionProps & { onUseHomeyEnergy: () => void; offerInline: boolean };

const CompanyField = ({ setup, directory, busy, onCompany, onRetryDirectory, onUseHomeyEnergy }: SectionProps) => {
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
    {directory.state === 'ready' && (
      <small class="field__hint">
        Grid company not listed? Its tariff is unavailable in the catalogue.
        Use Homey Energy for prices and set your Peak demand target in Limits &amp; safety.
      </small>
    )}
    {(directory.state === 'ready' || directory.state === 'unavailable') && (
      <div class="form__actions">
        <MdOutlinedButton type="button" disabled={busy} onClick={onUseHomeyEnergy}>Use Homey Energy</MdOutlinedButton>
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

const IncludeTariffSwitch = ({ includesTariff, busy, onIncludeTariff }: SwedenPriceSectionProps) => (
  <label class="md-switch-row">
    <MdSwitch id="sweden-include-grid-tariff" aria-label="Include grid tariff"
      {...(includesTariff ? { selected: true } : {})}
      {...(busy ? { disabled: true } : {})}
      onChange={(event: Event) => onIncludeTariff(readSwitchSelected(event))} />
    <span class="md-switch-row__content">
      <span class="md-switch-row__label pels-text-settings-label">Include grid tariff</span>
      <small class="field__hint">
        {includesTariff
          ? 'Adds your grid company’s per-kWh charges and energy tax, and finds its peak hours.'
          : 'Spot price with VAT and your supplier markup. Turn on to add grid charges and energy tax.'}
      </small>
    </span>
  </label>
);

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
    {!selected && <small class="field__hint">Until you choose a tariff, prices leave out grid charges and energy tax.</small>}
    {peakHours && <small class="field__hint">Set a lower target during peak hours in Limits &amp; safety.</small>}
  </div>;
};

export const SwedenPriceSection = (props: SectionProps) => {
  const { setup, busy, onSurcharge } = props;
  if (!setup) return <p class="pels-card-supporting" role="status">Loading Swedish price settings…</p>;
  const status = swedenPriceStatusText(setup);
  return <>
    <AreaField {...props} />
    <IncludeTariffSwitch {...props} />
    {props.includesTariff && <>
      <CompanyField {...props} />
      <TariffField {...props} />
    </>}
    <label class="field">
      <span class="field__label pels-text-settings-label" id="sweden-supplier-markup-label">Supplier markup</span>
      <MdDecimalField value={setup.providerSurcharge === null ? '' : String(setup.providerSurcharge)} disabled={busy} suffix-text="SEK/kWh"
        aria-labelledby="sweden-supplier-markup-label" onChange={(event) => onSurcharge(readValue(event))} />
      <small class="field__hint">Enter your supplier’s markup per kWh including VAT.</small>
    </label>
    {status && <p class="pels-card-supporting" role="status">{status}</p>}
  </>;
};

type SetupIntroProps = SwedenPriceSectionProps & { suggestionPending: boolean };

/** Setup's Swedish counterpart of the Norway intro: the area Homey Energy reports, offered to confirm. */
export const SwedenSetupIntro = ({ setup, areaOffer, onArea, suggestionPending }: SetupIntroProps) => {
  const offer = setup?.priceArea === null ? areaOffer : undefined;
  return <>
    {suggestionPending && <p class="pels-card-supporting">Finding settings for your Homey’s location…</p>}
    {offer?.kind === 'from_homey_energy' && (
      <PriceSetupOfferBlock offer={{ kind: 'price_area', priceArea: offer.area }} onUse={() => onArea(offer.area)} />
    )}
    <p class="pels-card-supporting">
      Choose your price area. Include your grid tariff to add its charges and find its peak hours. You can adjust
      supplier fees and price thresholds later in Settings.
    </p>
  </>;
};
