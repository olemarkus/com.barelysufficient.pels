import type { PriceSetupOffer } from '../priceSetupOffer.ts';
import type { StatusTone } from '../priceConfigTypes.ts';
import { COUNTIES } from '../gridCompanies.ts';
import { MdOutlinedButton } from './materialWebJSX.tsx';

type StatusRowProps = { label: string; value: string; tone?: StatusTone };

export const StatusRow = ({ label, value, tone }: StatusRowProps) => (
  <div class="price-config-status-row">
    <span class="price-config-status-label">{label}</span>
    <span class={['price-config-status-value', tone === 'neutral' ? undefined : tone].filter(Boolean).join(' ')}>{value}</span>
  </div>
);

const countyName = (code: string): string => COUNTIES.find((county) => county.code === code)?.name ?? code;

/**
 * Compatible suggestions the owner can confirm in one tap.
 */
type PriceSetupOfferBlockProps = {
  offer: PriceSetupOffer;
  onUse: (offer: PriceSetupOffer) => void;
};

export const PriceSetupOfferBlock = ({ offer, onUse }: PriceSetupOfferBlockProps) => {
  if (offer.kind === 'none') return null;
  const rows: Array<{ label: string; value: string }> = [];
  if (offer.kind !== 'price_area') {
    const { name, county } = offer.gridCompany;
    rows.push({ label: 'Grid company', value: name });
    if (county.kind === 'set') rows.push({ label: 'County', value: countyName(county.code) });
  }
  // The code alone, as the mock-up has it: the dropdown's longer label crowds
  // the row on a narrow phone.
  if (offer.kind !== 'grid_company') rows.push({ label: 'Price area', value: offer.priceArea });
  return (
    <>
      <p class="pels-card-supporting">Suggested settings</p>
      <div class="price-config-source-status" id="electricity-prices-location-suggestion">
        {rows.map((row) => <StatusRow key={row.label} label={row.label} value={row.value} />)}
      </div>
      {/* Attribution both map sources' licences ask for (NLOD, CC BY 4.0). */}
      {offer.kind !== 'price_area' && (
        <small class="field__hint">
          Grid company and county based on your Homey’s location, using NVE and Kartverket map data.
        </small>
      )}
      {offer.kind !== 'grid_company' && <small class="field__hint">Price area from Homey Energy.</small>}
      <div class="form__actions">
        <MdOutlinedButton type="button" onClick={() => onUse(offer)}>
          {rows.length > 1 ? 'Use these' : 'Use this'}
        </MdOutlinedButton>
      </div>
    </>
  );
};
