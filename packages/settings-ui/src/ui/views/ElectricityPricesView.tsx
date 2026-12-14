import { render, type ComponentChildren } from 'preact';
import { useState } from 'preact/hooks';
import { NORGESPRIS_METER_REQUIRED, priceRequiresMonthlyUsage } from '../priceSetupStatus.ts';
import type {
  PriceConfigState,
  PriceScheme,
  NorwayPriceModel,
  FlowStatus,
  HomeyStatus,
  PowerhourStatus,
  StatusTone,
  StatusValue,
  GridCompanyOption,
  PvForecastSourceSetting,
} from '../priceConfigTypes.ts';
import { normalizeNorwayPriceModel, normalizePriceSchemeSelection } from '../priceSettingsPersistence.ts';
import type {
  PowerhourDeviceUiOption,
  PowerhourSourceUiStatus,
  PriceSetupSuggestion,
} from '../../../../contracts/src/settingsUi/prices.ts';
import type { SettingsUiHubMarketRead } from '../../../../contracts/src/settingsUi/webApp.ts';
import { resolvePriceLevelChip } from '../../../../shared-domain/src/priceLevelChips.ts';
import { resolvePvForecastStatusLine } from '../../../../shared-domain/src/solar/pvForecastSourceStatus.ts';
import { isPvForecastSourceSetting } from '../../../../shared-domain/src/settings/pvForecastSource.ts';
import { EXPORT_PRICE_LABEL, IMPORT_PRICE_LABEL } from '../../../../shared-domain/src/price/planningPrice.ts';
import {
  MdDecimalField,
  MdFilledSelect,
  MdFilledTextField,
  MdOutlinedButton,
  MdSelectOption,
  MdSwitch,
} from './materialWebJSX.tsx';
import { InverterCurtailmentSettings, type InverterCurtailmentSettingsProps } from './InverterCurtailmentSettings.tsx';
import { SOURCE_NAMES, orderedPriceSources } from '../priceSourcePresentation.ts';
import { offersSwedishSource, SwedishPriceSourceOffer, SwedenPriceSection } from './SwedenPriceSection.tsx';
import type { SwedenPriceSectionProps } from '../swedenPriceSettings.ts';
import { hasNativeSpot } from '../../../../shared-domain/src/settings/exportPriceSchemeChange.ts';
import { AppBar } from './AppBar.tsx';
import { ExpandMoreIcon } from './icons.tsx';
import {
  NORWAY_PRICE_MODEL_NAMES, norgesprisTargetText,
  type NorwayChoices,
  type PriceSourceAssumption,
} from '../priceSetupStatus.ts';
import type { PriceAreaConflict, PriceSetupOffer } from '../priceSetupOffer.ts';
import { COUNTIES } from '../gridCompanies.ts';
import {
  EXPORT_FIXED_LIMIT,
  EXPORT_SPOT_FACTOR_MAX,
  EXPORT_SPOT_FACTOR_MIN,
} from '../exportPriceSettings.ts';
import type { ExportPriceSourceSetting } from '../../../../shared-domain/src/settings/exportPriceSource.ts';
import {
  formatPriceWidgetPrice,
  formatPriceWidgetSubline,
  resolvePriceWidgetAmountUnit,
  resolvePriceWidgetAxisUnit,
} from '../../../../shared-domain/src/priceWidgetCopy.ts';
import type {
  PriceLevelSummaryRead,
  PriceThresholdSuggestion,
} from '../../../../contracts/src/settingsUi/prices.ts';

type ValueElement = HTMLElement & { value: string };
type SwitchElement = HTMLElement & { selected: boolean };

const readValue = (event: Event): string => (event.currentTarget as ValueElement).value;

// md-select treats an empty `value` as "no selection" and renders nothing in the
// closed field (Material expects a floating label to fill that space, but PELS
// renders the field label outside the control) — so a `value=""` placeholder
// option shows a blank box. Routing the "nothing chosen" state through a
// non-empty sentinel makes md-select display the placeholder option's text the
// same way it does for every real option. The sentinel never leaves this view:
// it is mapped back to `''` on change and from `''` on render.
const GRID_COMPANY_NONE = '__none__';
// The same for a pricing model or price area the owner never chose. Showing
// PELS's default in the field would leave nothing to pick for an owner whose
// answer IS the default: selecting the value already shown fires no change.
const NOT_CHOSEN = '__not_chosen__';

const readFiniteNumber = (event: Event): number | null => {
  const value = Number.parseFloat(readValue(event));
  return Number.isFinite(value) ? value : null;
};

/** The page's callbacks into its controller (`priceConfig.ts`), one per control. */
export type ElectricityPricesHandlers = {
  onSchemeChange: (scheme: PriceScheme) => void;
  /** Save the assumed source as the owner's choice. */
  onKeepSource: () => void;
  onPowerhourDeviceChange: (deviceId: string) => void;
  onNorwayModelChange: (model: NorwayPriceModel) => void;
  onPriceAreaChange: (area: string) => void;
  onProviderSurchargeChange: (val: number) => void;
  onThresholdChange: (val: number) => void;
  onMinDiffChange: (val: number) => void;
  onCountyChange: (code: string) => void;
  onOrganizationChange: (orgNumber: string) => void;
  onTariffGroupChange: (group: string) => void;
  /** Save everything in the bulk offer, as the owner's choice. */
  onUsePriceSetupOffer: (offer: PriceSetupOffer) => void;
  onRefreshPrices: () => void;
  onRefreshGridTariff: () => void;
  onPvForecastSourceChange: (source: PvForecastSourceSetting) => void;
  onExportEnabledChange: (enabled: boolean) => void;
  onExportSourceChange: (source: ExportPriceSourceSetting) => void;
  /** Switch the price source to Power by the Hour and price export from its feed-in price. */
  onUsePowerhourForExport: () => void;
  // Numeric export handlers also receive the field element so a rejected or
  // unsaved value can be snapped back to the stored one (see ExportPriceForm).
  onExportSpotFactorChange: (val: number, field: { value: string }) => void;
  onExportFixedChange: (val: number, field: { value: string }) => void;
};

export type ElectricityPricesViewProps = {
  inverterControl: InverterCurtailmentSettingsProps;
  /** Show the focused Prices setup step, with a return to device choices. */
  showSetupGoals: boolean;
  priceOnly?: boolean;
  /** Advisory location lookup; manual settings remain available while it runs. */
  priceSetupSuggestionPending?: boolean;
  /** Remount local disclosure state when the owner opens this page again. */
  priceSetupVisit?: number;
  market: SettingsUiHubMarketRead;
  sweden?: SwedenPriceSectionProps;
  config: PriceConfigState;
  handlers: ElectricityPricesHandlers;
  gridCompanyOptions: GridCompanyOption[];
  /** Whether PELS assumed the source the page shows, and why. */
  sourceAssumption: PriceSourceAssumption;
  /** Which Norway settings the owner chose, so the page never presents a default as theirs. */
  norwayChoices: NorwayChoices;
  /** The Norway settings the owner can confirm together. */
  priceSetupOffer: PriceSetupOffer;
  priceAreaConflict: PriceAreaConflict | null;
  // Export (feed-in) price section. Prosumer-gated by the orchestrator: shown
  // when the home has a managed solar device OR export pricing is already on
  // (never strand an enabled user behind the gate).
  showExportSection: boolean;
  // Solar forecast source section. Solar-gated like the export section, plus
  // shown whenever a non-default source is already stored (never strand it).
  showSolarForecastSection: boolean;
};

const Header = () => (
  <AppBar
    back={{ target: 'settings', label: 'Back to Settings' }}
    title="Electricity prices"
    lede="Choose where prices come from and what counts as cheap or expensive. PELS uses these to heat more in cheap hours and to plan Smart tasks."
  />
);

const StatusRow = ({ label, value, tone }: { label: string; value: string; tone?: StatusTone }) => (
  <div class="price-config-status-row">
    <span class="price-config-status-label">{label}</span>
    <span class={['price-config-status-value', tone === 'neutral' ? undefined : tone].filter(Boolean).join(' ')}>{value}</span>
  </div>
);

// Compact live summary of the current price signal at the top of the panel.
// The tier chip reuses the canonical `resolvePriceLevelChip` pair ("Price low"
// / "Price high") so it never disagrees with the budget hero or the runtime
// logs; `normal` / unknown levels return null, in which case we carry the calm
// state as toned text rather than inventing a third chip (the M3 chip rail
// stays quiet when there is nothing exceptional to say).
const LiveSummaryCard = ({ config }: { config: PriceConfigState }) => {
  if (config.priceScheme === 'norway' && priceRequiresMonthlyUsage(config.priceSetup)) {
    return <section class="settings-form-card"><h3 class="pels-text-card-title">Right now</h3>
      <p class="pels-card-supporting">{NORGESPRIS_METER_REQUIRED}</p></section>;
  }
  const { currentPriceLevel, liveSummary } = config;
  // Gate the live export signal on the CURRENT enabled setting, not the cached
  // prices: `combined_prices` keeps carrying exportPrice for up to an hour after
  // the user turns export pricing off (the prices only drop it on the next
  // rebuild), and `onEnabledChange` repaints without recomputing `liveSummary`.
  // Reading the live flag here suppresses the export row the instant the toggle
  // flips — an enabled user is byte-identical.
  //
  // Current-hour export (feed-in) price, pre-formatted and scaled through the
  // CostDisplay divisor (e.g. `0.34 kr/kWh`), or null when no export price
  // covers this hour. A non-prosumer never has one, so the row never renders.
  const currentExportPriceText = config.exportPriceEnabled ? liveSummary.exportText : null;
  const chip = resolvePriceLevelChip(currentPriceLevel);
  const chipToneCls = chip ? (chip.tone === 'warn' ? 'plan-chip--warn' : 'plan-chip--info') : '';
  // No chip → calm wording. Only the recognised, actionable-but-quiet level
  // ("normal") earns "Normal"; "unknown" / null / anything else means prices
  // have not arrived yet, so we say so rather than implying an all-clear.
  const calmValue = currentPriceLevel === 'normal' ? 'Normal' : 'Awaiting prices';
  // A usable current price means there are prices covering this hour (a chip or
  // the "normal" level). When we're still "Awaiting prices" the last-fetched
  // timestamp refers to a fetch that does not cover now, so showing it next to
  // "Awaiting prices" reads as a contradiction ("fetched at 06:31" yet "no
  // price"). Suppress the row until a current price exists.
  const hasUsablePriceLevel = chip !== null || currentPriceLevel === 'normal';
  // The price now and the parts it adds up from, on the Norway source.
  const isNorway = config.priceScheme === 'norway';
  return (
    <section class="settings-form-card electricity-prices-live-summary">
      {/* "Right now" is the row's own heading — the former separate
          "Current price" label doubled it, so it was dropped (legibility
          item: every caption must add information its label doesn't). */}
      <div class="price-config-status-row">
        <h3 class="pels-text-card-title">Right now</h3>
        {chip ? (
          <span class={`plan-chip ${chipToneCls}`} data-price-level={chip.priceLevel}>
            {chip.label}
          </span>
        ) : (
          <span class="price-config-status-value">{calmValue}</span>
        )}
      </div>
      {liveSummary.priceText !== null ? (
        // `Import price` only beside an export price, as the price glossary has it.
        <StatusRow
          label={currentExportPriceText !== null ? IMPORT_PRICE_LABEL : 'Price'}
          value={liveSummary.priceText}
        />
      ) : null}
      {isNorway && liveSummary.breakdownText !== null ? (
        <p class="pels-card-supporting electricity-prices-breakdown">{liveSummary.breakdownText}</p>
      ) : null}
      {isNorway && liveSummary.priceText !== null && config.organizationNumber === '' ? (
        <small class="field__hint field__hint--alert">Grid tariff not included. Choose your grid company below.</small>
      ) : null}
      {isNorway && config.organizationNumber !== '' && liveSummary.gridTariffMissing ? (
        <small class="field__hint field__hint--alert">
          Grid tariff not included yet. If it stays missing, press Refresh tariffs below.
        </small>
      ) : null}
      {currentExportPriceText !== null ? (
        <StatusRow label={EXPORT_PRICE_LABEL} value={currentExportPriceText} />
      ) : null}
      {hasUsablePriceLevel ? (
        <StatusRow label="Last fetched" value={liveSummary.lastFetchedShort ?? '—'} />
      ) : null}
    </section>
  );
};

const FlowStatusBlock = ({ status }: { status: FlowStatus }) => (
  <div class="price-config-source-status">
    <StatusRow label="Flow prices" value="Enabled" tone="ok" />
    <StatusRow label="Today" value={status.today.text} tone={status.today.tone} />
    <StatusRow label="Tomorrow" value={status.tomorrow.text} tone={status.tomorrow.tone} />
  </div>
);

const HomeyStatusBlock = ({ status }: { status: HomeyStatus }) => (
  <div class="price-config-source-status">
    <StatusRow
      label="Homey Energy"
      value={status.hasPrices ? 'Prices found' : 'No prices'}
      tone={status.hasPrices ? 'ok' : 'warn'}
    />
    <StatusRow label="Currency" value={status.currency} tone={status.currencyTone} />
    <StatusRow label="Today" value={status.today.text} tone={status.today.tone} />
    <StatusRow label="Tomorrow" value={status.tomorrow.text} tone={status.tomorrow.tone} />
    {status.priceSetupIssue && (
      <>
        <StatusRow
          label="Price setup"
          value={status.priceSetupIssue.value.text}
          tone={status.priceSetupIssue.value.tone}
        />
        <p class="muted" id="electricity-prices-setup-issue">{status.priceSetupIssue.detail}</p>
      </>
    )}
  </div>
);

/**
 * How the owner reads one of the app's price devices: the name they gave it in
 * Power by the Hour, then how often it prices.
 *
 * Not the bidding zone. That field is the raw ENTSO-E code
 * (`10YNO-2--------T`) — the least readable string that could go on this page,
 * and at ~16 characters the one most likely to wrap the status row at 320 px.
 * The owner's own device name already says which zone it is, because Power by
 * the Hour names these devices after the zone.
 */
const powerhourDeviceLabel = (device: PowerhourDeviceUiOption): string => {
  const cadence = device.priceIntervalMinutes < 60
    ? `${device.priceIntervalMinutes}-minute prices`
    : 'hourly prices';
  return `${device.deviceName} (${cadence})`;
};

/**
 * The sentinel the "nothing chosen" row carries, for the same md-select reason
 * as `GRID_COMPANY_NONE`: an empty value renders a blank closed field.
 */
const POWERHOUR_DEVICE_NONE = '__none__';

type PowerhourDeviceSelectProps = {
  status: PowerhourSourceUiStatus;
  /**
   * The choice as the page has it, which is ahead of `status` for as long as
   * the runtime's own re-read of the app is in flight. Used only to keep the
   * field showing what the owner just picked; the resolved state is `status`.
   */
  pendingDeviceId: string | null;
  onChange: (deviceId: string) => void;
};

/**
 * The devices on offer, and whether the owner is being asked to choose between
 * them.
 *
 * One device is not a choice while the source is reading it — a select with a
 * single option is a question the owner cannot answer wrongly or usefully. It
 * IS a choice once the device they picked has gone: PELS will not adopt the
 * survivor on their behalf, so without the picker the source stays dead with no
 * way back (`powerhour_device_id` has no other writer).
 */
const powerhourPickerDevices = (status: PowerhourSourceUiStatus): PowerhourDeviceUiOption[] => {
  const devices = status.kind === 'reading' || status.kind === 'device_missing' ? status.devices : [];
  if (devices.length === 0) return [];
  return devices.length < 2 && status.kind !== 'device_missing' ? [] : devices;
};

const PowerhourDeviceSelect = ({
  status, pendingDeviceId, onChange,
}: PowerhourDeviceSelectProps) => {
  const devices = powerhourPickerDevices(status);
  if (devices.length === 0) return null;
  // md-select ignores a `value` no option carries and leaves the closed field
  // blank, so the id can only ever be used when an option actually holds it —
  // which is exactly what a stale stored id does not. The sentinel is the one
  // `GRID_COMPANY_NONE` exists for, and this is its second absent state:
  // chosen, but gone. A pending choice is shown so the field does not snap back
  // to the placeholder while the runtime is still re-reading the app.
  const pending = devices.some((device) => device.deviceId === pendingDeviceId)
    ? pendingDeviceId
    : null;
  const value = status.kind === 'reading'
    ? status.selected.deviceId
    : pending ?? POWERHOUR_DEVICE_NONE;
  return (
    <div class="field">
      <span class="field__label pels-text-settings-label">Price device</span>
      <MdFilledSelect
        id="powerhour-device-select"
        aria-label="Price device"
        value={value}
        onChange={(e) => {
          const selected = readValue(e);
          onChange(selected === POWERHOUR_DEVICE_NONE ? '' : selected);
        }}
      >
        {/* Only while nothing is in force: re-picking it once prices are flowing
            would silently stop the price source with no warning. */}
        {status.kind !== 'reading' && (
          <MdSelectOption value={POWERHOUR_DEVICE_NONE}>
            <div slot="headline">Choose a price device</div>
          </MdSelectOption>
        )}
        {devices.map((device) => (
          <MdSelectOption key={device.deviceId} value={device.deviceId}>
            <div slot="headline">{powerhourDeviceLabel(device)}</div>
          </MdSelectOption>
        ))}
      </MdFilledSelect>
      <small class="field__hint">
        PELS takes your prices from the device you pick here. The same zone paired twice
        works either way. The 15-minute one follows prices four times an hour.
      </small>
    </div>
  );
};

/**
 * What the owner is told about the Power by the Hour source, and what they can
 * do about it. Each unavailable state names the place the fix is — which is
 * Homey or the other app, never this page.
 */
const powerhourSourceRow = (
  status: PowerhourSourceUiStatus,
): { value: StatusValue; detail: string | null } => {
  if (status.kind === 'reading') {
    return { value: { text: powerhourDeviceLabel(status.selected), tone: 'ok' }, detail: null };
  }
  if (status.kind === 'unknown') {
    return {
      value: { text: 'Not read yet', tone: 'warn' },
      detail: 'PELS hasn’t asked Power by the Hour for prices yet. It tries again '
        + 'every few hours, or press Refresh prices.',
    };
  }
  if (status.kind === 'not_permitted') {
    // Not "this needs a Homey Pro": PELS ships local-only, so it is never
    // installed anywhere app-to-app calls are unavailable. What is left is the
    // permission, which a PELS update grants.
    return {
      value: { text: 'No access to the app', tone: 'warn' },
      detail: 'Homey hasn’t given PELS access to Power by the Hour. Update PELS and '
        + 'allow the access it asks for.',
    };
  }
  if (status.kind === 'app_unavailable') {
    // Three causes reach this arm — the app is absent, it is not running, or it
    // answered with something PELS cannot read (an install older than the
    // version that added the route). PELS cannot tell them apart from here, so
    // the copy claims none of them and names the one place all three are fixed.
    return {
      value: { text: 'No prices from the app', tone: 'warn' },
      detail: 'PELS can’t read prices from Power by the Hour. Check in Homey that the '
        + 'app is installed, running and up to date, then press Refresh prices.',
    };
  }
  if (status.kind === 'no_devices') {
    return {
      value: { text: 'No price devices', tone: 'warn' },
      detail: 'Power by the Hour is running but has no electricity price device. '
        + 'Add one for your bidding zone in that app, then press Refresh prices.',
    };
  }
  // One arm, two different facts about the owner: they never chose, or the
  // device they DID choose has gone. Saying "No device chosen" to the second
  // contradicts the sentence directly under it.
  return status.deviceId
    ? {
      value: { text: 'Price device is gone', tone: 'warn' },
      detail: 'The price device PELS was using is gone from Power by the Hour. '
        + 'Pick another one below.',
    }
    : {
      value: { text: 'No device chosen', tone: 'warn' },
      detail: 'Power by the Hour has more than one price device. Pick the one '
        + 'that prices this home below.',
    };
};

type PowerhourStatusBlockProps = {
  status: PowerhourStatus;
  pendingDeviceId: string | null;
  onDeviceChange: (deviceId: string) => void;
};

const PowerhourStatusBlock = ({ status, pendingDeviceId, onDeviceChange }: PowerhourStatusBlockProps) => {
  const source = powerhourSourceRow(status.source);
  const hasPicker = powerhourPickerDevices(status.source).length > 0;
  return (
    <>
      <div class="price-config-source-status">
        {/* When the picker renders, its closed field already reads the device's
            name — two adjacent renderings of one long label is the doubling this
            page retired once already. Without a picker the row is the only place
            the device is named, so it names it. */}
        <StatusRow
          label="Price source"
          value={hasPicker && status.source.kind === 'reading' ? 'Reading prices' : source.value.text}
          tone={source.value.tone}
        />
        {source.detail && <p class="muted" id="electricity-prices-powerhour-issue">{source.detail}</p>}
        {/* Shown whenever days are STORED, not only while the source is reading:
            a failed read is a no-op, so PELS keeps planning against these
            prices, and hiding them would leave the owner unable to tell whether
            they have prices for tonight — the one thing this block is for. Each
            row carries its own "updated N min ago". */}
        {status.hasStoredDays && (
          <>
            <StatusRow label="Currency" value={status.currency} tone={status.currencyTone} />
            <StatusRow label="Today" value={status.today.text} tone={status.today.tone} />
            <StatusRow label="Tomorrow" value={status.tomorrow.text} tone={status.tomorrow.tone} />
          </>
        )}
      </div>
      {/* A form control, in the form grid where the page's other selects live —
          not wedged into the readout strip, whose 4px rhythm is for rows. */}
      <PowerhourDeviceSelect
        status={status.source}
        pendingDeviceId={pendingDeviceId}
        onChange={onDeviceChange}
      />
    </>
  );
};

const schemeNote = (scheme: PriceScheme, hasGridCompany: boolean): string | null => {
  if (scheme === 'norway') {
    // With no grid company PELS leaves the grid tariff out of every price, so
    // the note must not claim it is in.
    return hasGridCompany
      ? 'Norway combines spot prices, grid tariff, provider surcharge, '
        + 'taxes, and electricity support into a single total price.'
      : 'PELS adds up spot price, taxes, your provider surcharge and Strømstøtte or Norgespris, '
        + 'plus your grid tariff once you choose a grid company.';
  }
  if (scheme === 'flow') {
    return 'Flow source uses values as provided (currency/tax may vary). '
      + 'Use this outside Norway when your prices come from somewhere PELS has no '
      + 'source for; feed today and tomorrow prices via PELS flow actions. If they '
      + 'come from Power by the Hour, pick that source instead. It needs no Flow.';
  }
  if (scheme === 'homey') return 'Uses the prices Homey Energy shows, including any fees you added there.';
  if (scheme === 'powerhour') {
    return 'Power by the Hour supplies prices straight from that app, with the '
      + 'markups you set there (currency/tax may vary). No flow needed. Grid tariff '
      + 'is not included unless you added it there yourself.';
  }
  return null;
};

/** What PELS prices with in place of a setting the owner never chose. */
const NotChosenHint = ({ text }: { text: string }) => (
  <small class="field__hint field__hint--alert">{text}</small>
);

const PRICE_AREAS: ReadonlyArray<{ code: string; label: string }> = [
  { code: 'NO1', label: 'NO1: Oslo / East Norway' },
  { code: 'NO2', label: 'NO2: Kristiansand / South Norway' },
  { code: 'NO3', label: 'NO3: Trondheim / Central Norway' },
  { code: 'NO4', label: 'NO4: Tromsø / North Norway (no VAT)' },
  { code: 'NO5', label: 'NO5: Bergen / West Norway' },
];

const countyName = (code: string): string => COUNTIES.find((county) => county.code === code)?.name ?? code;

/**
 * Compatible suggestions the owner can confirm in one tap.
 */
const PriceSetupOfferBlock = ({ offer, onUse }: {
  offer: PriceSetupOffer;
  onUse: (offer: PriceSetupOffer) => void;
}) => {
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

const renderNorwayPriceAreaField = (
  props: ElectricityPricesViewProps, assumedArea: string | null, areaConflictText: string | null,
) => (
  <div class="field">
    <span class="field__label pels-text-settings-label" id="electricity-prices-price-area-label">Price area</span>
    <MdFilledSelect
      value={assumedArea === null ? props.config.priceArea : NOT_CHOSEN}
      aria-labelledby="electricity-prices-price-area-label"
      onChange={(e) => {
        const next = readValue(e);
        if (next !== NOT_CHOSEN) props.handlers.onPriceAreaChange(next);
      }}
    >
      {assumedArea !== null && (
        <MdSelectOption value={NOT_CHOSEN} displayText="Select price area" typeaheadText="Select price area">
          <div slot="headline">Select price area</div>
        </MdSelectOption>
      )}
      {PRICE_AREAS.map((area) => (
        <MdSelectOption key={area.code} value={area.code} displayText={area.label} typeaheadText={area.label}>
          <div slot="headline">{area.label}</div>
        </MdSelectOption>
      ))}
    </MdFilledSelect>
    {!props.showSetupGoals && areaConflictText && <NotChosenHint text={areaConflictText} />}
    {!props.showSetupGoals && assumedArea !== null && <NotChosenHint text={`Not chosen yet. PELS uses ${assumedArea}.`} />}
    <small class="field__hint">
      {'Your electricity price area ('}
      <a href="https://www.hvakosterstrommen.no/" target="_blank" rel="noopener noreferrer">hvakosterstrommen.no</a>
      {').'}
    </small>
  </div>
);

const NorwaySection = (props: ElectricityPricesViewProps) => {
  const {
    config, handlers, gridCompanyOptions, norwayChoices, priceSetupOffer, priceAreaConflict,
    showSetupGoals, priceSetupSuggestionPending,
  } = props;
  // What PELS prices with in place of each setting the owner never chose.
  const choices = norwayChoices.kind === 'resolved' ? norwayChoices.choices : null;
  const assumedCounty = choices && !choices.county.chosen ? choices.county.value : null;
  const assumedModel = choices && !choices.pricingModel.chosen ? choices.pricingModel.value : null;
  const assumedArea = choices && !choices.priceArea.chosen ? choices.priceArea.value : null;
  const offeredGrid = priceSetupOffer.kind === 'grid_company' || priceSetupOffer.kind === 'grid_company_and_area'
    ? priceSetupOffer.gridCompany : null;
  const offeredArea = priceSetupOffer.kind === 'price_area' || priceSetupOffer.kind === 'grid_company_and_area'
    ? priceSetupOffer.priceArea : null;
  const locationComplete = (choices?.county.chosen === true || offeredGrid !== null)
    && (config.organizationNumber !== '' || offeredGrid !== null)
    && (choices?.priceArea.chosen === true || offeredArea !== null);
  // An untouched panel follows the initial lookup. Native user toggles and
  // field edits take ownership of its open state for the rest of this visit.
  const [locationOpenChoice, setLocationOpenChoice] = useState<boolean | null>(null);
  const locationOpen = locationOpenChoice ?? (!priceSetupSuggestionPending && !locationComplete);
  const company = config.organizationNumber !== ''
    ? gridCompanyOptions.find((option) => option.organizationNumber === config.organizationNumber)?.name ?? 'Grid company chosen'
    : offeredGrid?.name;
  const county = choices?.county.chosen
    ? countyName(choices.county.value)
    : offeredGrid ? countyName(offeredGrid.county.kind === 'set' ? offeredGrid.county.code : config.countyCode) : null;
  const area = choices?.priceArea.chosen ? choices.priceArea.value : offeredArea;
  const locationSummary = [company, county, area].filter(Boolean).join(' · ')
    || 'Choose your county, grid company and price area';
  const gridFields = <>
      <div class="field">
        <span class="field__label pels-text-settings-label" id="electricity-prices-county-label">County</span>
        <MdFilledSelect
          value={config.countyCode}
          aria-labelledby="electricity-prices-county-label"
          onChange={(e) => handlers.onCountyChange(readValue(e))}
        >
          {COUNTIES.map((county) => (
            <MdSelectOption key={county.code} value={county.code} displayText={county.name} typeaheadText={county.name}>
              <div slot="headline">{county.name}</div>
            </MdSelectOption>
          ))}
        </MdFilledSelect>
        {/* Only while there is no grid company: once there is one, the county is
            simply where that company operates. Plain, not alert: on its own the
            county changes no price. */}
        {!showSetupGoals && !config.organizationNumber && assumedCounty !== null && (
          <small class="field__hint">
            {`Not chosen yet. Showing grid companies in ${countyName(assumedCounty)}.`}
          </small>
        )}
      </div>
      <div class="field">
        <span class="field__label pels-text-settings-label" id="electricity-prices-grid-company-label">Grid company</span>
        <MdFilledSelect
          value={config.organizationNumber || GRID_COMPANY_NONE}
          aria-labelledby="electricity-prices-grid-company-label"
          onChange={(e) => {
            const next = readValue(e);
            handlers.onOrganizationChange(next === GRID_COMPANY_NONE ? '' : next);
          }}
        >
          <MdSelectOption value={GRID_COMPANY_NONE} displayText="Select grid company" typeaheadText="Select grid company">
            <div slot="headline">Select grid company</div>
          </MdSelectOption>
          {/* The list is rebuilt when the saved county arrives, while the select
              already holds the saved company, and md-select reads a new option's
              label before the option has rendered it: given up front, the field
              names the company instead of going blank. */}
          {gridCompanyOptions.map((c) => (
            <MdSelectOption
              key={c.organizationNumber}
              value={c.organizationNumber}
              displayText={c.name}
              typeaheadText={c.name}
            >
              <div slot="headline">{c.name}</div>
            </MdSelectOption>
          ))}
        </MdFilledSelect>
        {!showSetupGoals && !config.organizationNumber && (
          <NotChosenHint text="Not chosen yet, so your prices leave out the grid tariff." />
        )}
        {/* Dependency hint, not a label restatement: the list only shows the
            companies in the county selected above. */}
        <small class="field__hint">Filtered by county.</small>
      </div>
      <div class="field">
        <span class="field__label pels-text-settings-label" id="electricity-prices-tariff-group-label">Tariff group</span>
        <MdFilledSelect
          value={config.tariffGroup}
          aria-labelledby="electricity-prices-tariff-group-label"
          onChange={(e) => handlers.onTariffGroupChange(readValue(e))}
        >
          <MdSelectOption value="Husholdning"><div slot="headline">Household</div></MdSelectOption>
          <MdSelectOption value="Hytter og fritidshus">
            <div slot="headline">Cabin and holiday home</div>
          </MdSelectOption>
        </MdFilledSelect>
      </div>
      <div class="form__actions">
        <MdOutlinedButton type="button" onClick={handlers.onRefreshGridTariff}>
          Refresh tariffs
        </MdOutlinedButton>
      </div>
  </>;
  const modelFields = <>
      <div class="field">
        <span class="field__label pels-text-settings-label" id="electricity-prices-norway-model-label">Norway pricing model</span>
        <MdFilledSelect
          value={assumedModel === null ? config.norwayPriceModel : NOT_CHOSEN}
          aria-labelledby="electricity-prices-norway-model-label"
          onChange={(e) => {
            const next = readValue(e);
            if (next !== NOT_CHOSEN) handlers.onNorwayModelChange(normalizeNorwayPriceModel(next));
          }}
        >
          {assumedModel !== null && (
            <MdSelectOption value={NOT_CHOSEN} displayText="Select pricing model" typeaheadText="Select pricing model">
              <div slot="headline">Select pricing model</div>
            </MdSelectOption>
          )}
          <MdSelectOption value="stromstotte" displayText="Strømstøtte" typeaheadText="Strømstøtte">
            <div slot="headline">Electricity Subsidy Scheme (Strømstøtte)</div>
          </MdSelectOption>
          <MdSelectOption value="norgespris" displayText="Norgespris" typeaheadText="Norgespris">
            <div slot="headline">Norway Price (Norgespris)</div>
          </MdSelectOption>
        </MdFilledSelect>
        {!showSetupGoals && assumedModel !== null && (
          <NotChosenHint text={`Not chosen yet. PELS uses ${NORWAY_PRICE_MODEL_NAMES[assumedModel]}.`} />
        )}
        {/* The consequence of the choice, not the option names again. */}
        <small class="field__hint">
          With Norgespris your electricity price is fixed, so only the grid tariff makes some hours cheaper.
        </small>
      </div>
      {config.norwayPriceModel === 'norgespris' && (
        <p class="muted">
          {norgesprisTargetText(norwayChoices)}{' '}
          Monthly cap: household 5000 kWh, cabin 1000 kWh.
        </p>
      )}

  </>;
  const areaConflictText = priceAreaConflict === null ? null
    : `Homey Energy uses ${priceAreaConflict.homeyEnergyArea}. `
      + `Your Homey’s location suggests ${priceAreaConflict.locationArea}. Choose your price area.`;
  const areaFields = renderNorwayPriceAreaField(props, assumedArea, areaConflictText);
  const surchargeField = (
      <label class="field">
        <span class="field__label pels-text-settings-label" id="electricity-prices-provider-surcharge-label">Provider surcharge</span>
        <MdDecimalField
          value={String(config.providerSurcharge)}
          step="0.1"
          min="-100"
          max="100"
          suffix-text="øre/kWh"
          aria-labelledby="electricity-prices-provider-surcharge-label"
          onChange={(e) => {
            const val = readFiniteNumber(e);
            if (val !== null) handlers.onProviderSurchargeChange(val);
          }}
        />
        <small class="field__hint">Provider surcharge on top of spot price, incl. VAT. Can be negative.</small>
      </label>
  );
  if (showSetupGoals) return <>
    {modelFields}
    <details class="settings-collapse" open={locationOpen}
      onToggle={(event) => {
        const open = (event.currentTarget as HTMLDetailsElement).open;
        if (open !== locationOpen) setLocationOpenChoice(open);
      }}
      onChange={() => setLocationOpenChoice(true)}>
      <summary class="smart-task-edit__permissions-summary">
        <div>
          <span class="plan-card__title">Location and grid tariff</span>
          <p class="pels-card-supporting">{areaConflictText ?? locationSummary}</p>
        </div>
        <ExpandMoreIcon class="disclosure-chevron" />
      </summary>
      <div class="collapse-content form-grid">
        {gridFields}
        {areaFields}
      </div>
    </details>
  </>;
  return <>
    <p class="eyebrow eyebrow--inline">Grid tariff</p>
    {priceSetupOffer.kind !== 'price_area' && (
      <PriceSetupOfferBlock offer={priceSetupOffer} onUse={handlers.onUsePriceSetupOffer} />
    )}
    {gridFields}
    <p class="eyebrow eyebrow--inline">Spot price</p>
    {priceSetupOffer.kind === 'price_area' && (
      <PriceSetupOfferBlock offer={priceSetupOffer} onUse={handlers.onUsePriceSetupOffer} />
    )}
    {modelFields}
    {areaFields}
    {surchargeField}
  </>;
};

type AssumptionReason = Extract<PriceSourceAssumption, { kind: 'assumed' }>['reason'];

// Without the hub's location PELS stays on the source every home had before
// it could read one, and says so: an owner outside Norway must not take the
// Norway prices for a guess about where they live. Outside Norway, PELS takes
// Power by the Hour over Homey Energy when it has a price device, so the hint
// names the markups the owner set there, or why PELS uses Homey Energy instead.
const assumedSourceHint = (
  reason: AssumptionReason,
  scheme: PriceScheme,
  powerhour: PriceSetupSuggestion['powerhour'],
): string => {
  const name = SOURCE_NAMES[scheme];
  const inCountry = { in_norway: 'Norway', in_sweden: 'Sweden' }[reason as string];
  if (inCountry) return `Not chosen yet. Your Homey is in ${inCountry}, so PELS uses ${name.inSentence}.`;
  if (reason === 'outside_norway') {
    if (scheme === 'powerhour') return 'Not chosen yet. PELS uses Power by the Hour, with the markups you set there.';
    if (scheme === 'homey' && powerhour.kind === 'no_price_device') {
      return 'Not chosen yet. Power by the Hour has no price device, so PELS uses Homey Energy.';
    }
    return `Not chosen yet. Your Homey is outside Norway, so PELS uses ${name.inSentence}.`;
  }
  return 'Not chosen yet. PELS couldn’t tell where your Homey is, so it uses Norway’s prices. '
    + 'Outside Norway, choose where your prices come from above.';
};

type SourceStatusLines = { hint: ComponentChildren; followUp: ComponentChildren };

// Homey's store page for Power by the Hour, in the owner's own store locale.
const POWERHOUR_STORE_URL = 'https://homey.app/a/com.gruijter.powerhour';

// Neither feed covers every country or contract. Offer an existing price
// device, or explain the coverage before asking the owner to get another app.
const POWERHOUR_INSTEAD_OF_HOMEY: Record<PriceSetupSuggestion['powerhour']['kind'], string> = {
  has_price_device: ' Or use Power by the Hour, which already has a price device.',
  no_price_device: ' Power by the Hour offers European market prices. Add a price device only if it can represent your tariff.',
  app_unavailable: ' Power by the Hour offers European market prices with your own markups. Check that it covers your tariff before adding it.',
  none: ' You can also supply prices from another source with a Flow.',
};

/**
 * What the owner needs to know about the source in force: a hint under the
 * select and, below the field, what to do about it. A source with no prices
 * says so first, whoever chose it. A source PELS assumed says so, with a button
 * to keep it: picking the value the select already shows fires no change, so
 * without one an owner happy with the assumption could never make it theirs.
 */
const resolveSourceStatusLines = (props: ElectricityPricesViewProps): SourceStatusLines => {
  const { config, handlers, sourceAssumption: assumption } = props;
  const name = SOURCE_NAMES[config.priceScheme];
  if (offersSwedishSource(assumption, config.priceScheme)) {
    return {
      hint: <small class="field__hint">Choose where PELS gets your electricity prices.</small>,
      followUp: <SwedishPriceSourceOffer powerhourAssumed={config.priceScheme === 'powerhour'}
        onSchemeChange={handlers.onSchemeChange} onKeepSource={handlers.onKeepSource} />,
    };
  }
  // Power by the Hour, installed with a price device, can price a Homey Energy
  // home now: one with no prices, or one whose devices already followed Homey
  // Energy's prices when PELS assumed it, so PELS left the move to the owner.
  const powerhourReady = config.priceScheme === 'homey'
    && config.priceSetupSuggestion.powerhour.kind === 'has_price_device';
  if (config.priceScheme === 'homey' && config.homeyStatus?.hasPrices === false) {
    const powerhour = config.priceSetupSuggestion.powerhour.kind;
    return {
      hint: <small class="field__hint field__hint--alert">Homey Energy has no prices for your Homey.</small>,
      followUp: (
        <>
          <p class="pels-card-supporting">
            If Homey Energy covers your country, turn on dynamic prices in the Homey app under
            Energy &gt; Electricity.
            {POWERHOUR_INSTEAD_OF_HOMEY[powerhour]}
          </p>
          <p class="pels-card-supporting">
            For another tariff, use a Flow to send today’s or tomorrow’s hourly prices to PELS.
            Send both days when available to plan further ahead.
            You need to supply the prices for your own contract.
          </p>
          <div class="form__actions">
            <MdOutlinedButton type="button" onClick={() => handlers.onSchemeChange('flow')}>
              Use Flow prices
            </MdOutlinedButton>
            <MdOutlinedButton href="https://pels.barelysufficient.org/configuration#settings-electricity-prices" target="_blank">
              Set up Flow prices
            </MdOutlinedButton>
          </div>
          {powerhourReady && (
            <div class="form__actions">
              <MdOutlinedButton type="button" onClick={() => handlers.onSchemeChange('powerhour')}>
                Use Power by the Hour
              </MdOutlinedButton>
            </div>
          )}
          {powerhour === 'app_unavailable' && (
            <div class="form__actions">
              <MdOutlinedButton href={POWERHOUR_STORE_URL} target="_blank">
                Get Power by the Hour
              </MdOutlinedButton>
            </div>
          )}
        </>
      ),
    };
  }
  if (assumption.kind === 'none') {
    return { hint: <small class="field__hint">Where PELS fetches price data.</small>, followUp: null };
  }
  return {
    hint: (
      <small class="field__hint field__hint--alert">
        {assumedSourceHint(assumption.reason, config.priceScheme, config.priceSetupSuggestion.powerhour)}
      </small>
    ),
    followUp: (
      <div class="form__actions">
        <MdOutlinedButton type="button" onClick={handlers.onKeepSource}>
          {`${assumption.reason === 'location_unknown' ? 'Use' : 'Keep'} ${name.short}`}
        </MdOutlinedButton>
        {powerhourReady && (
          <MdOutlinedButton type="button" onClick={() => handlers.onSchemeChange('powerhour')}>
            Use Power by the Hour
          </MdOutlinedButton>
        )}
      </div>
    ),
  };
};

const SourceForm = (props: ElectricityPricesViewProps) => {
  const { config, handlers } = props;
  const note = schemeNote(config.priceScheme, config.organizationNumber !== '');
  const sourceStatus = resolveSourceStatusLines(props);
  const isNorway = config.priceScheme === 'norway';
  const isFlow = config.priceScheme === 'flow';
  const isHomey = config.priceScheme === 'homey';
  const isPowerhour = config.priceScheme === 'powerhour';

  return (
    <form class="form-grid settings-form-card" onSubmit={(e) => e.preventDefault()}>
      {props.showSetupGoals && isNorway && <>
        {props.priceSetupSuggestionPending && <p class="pels-card-supporting">Finding settings for your Homey’s location…</p>}
        <PriceSetupOfferBlock offer={props.priceSetupOffer} onUse={handlers.onUsePriceSetupOffer} />
        <p class="pels-card-supporting">
          Choose your grid company, price area and pricing model. You can adjust supplier fees and price thresholds later in Settings.
        </p>
      </>}
      <h3 class="pels-text-card-title">Price source</h3>
      <div class="field">
        <MdFilledSelect
          id="price-source-select"
          aria-label="Price source"
          value={config.priceScheme}
          onChange={(event) => {
            const next = normalizePriceSchemeSelection(readValue(event));
            if (config.priceScheme === 'sweden') (event.currentTarget as HTMLInputElement).value = config.priceScheme;
            handlers.onSchemeChange(next);
          }}
        >
          {orderedPriceSources(props.market).map((source) => (
            <MdSelectOption key={source.value} value={source.value} displayText={source.label} typeaheadText={source.label}>
              <div slot="headline">{source.label}</div>
            </MdSelectOption>
          ))}
        </MdFilledSelect>
        {!(props.showSetupGoals && isNorway) && sourceStatus.hint}
      </div>
      {sourceStatus.followUp}
      {props.showSetupGoals && !props.priceOnly && config.priceScheme !== 'sweden'
        && !offersSwedishSource(props.sourceAssumption, config.priceScheme) && (
        <>
          <p class="pels-card-supporting">
            You can use power limits and solar control without prices. Return to your device choices
            to turn off price-based features while you set up a price source.
          </p>
          <div class="form__actions">
            <MdOutlinedButton type="button" data-settings-target="devices" data-setup-journey="goals">
              Choose what PELS does
            </MdOutlinedButton>
          </div>
        </>
      )}

      {note && !(props.showSetupGoals && isNorway) && <p class="muted">{note}</p>}
      {isFlow && config.flowStatus && <FlowStatusBlock status={config.flowStatus} />}
      {isHomey && config.homeyStatus && <HomeyStatusBlock status={config.homeyStatus} />}
      {isPowerhour && config.powerhourStatus && (
        <PowerhourStatusBlock
          status={config.powerhourStatus}
          pendingDeviceId={config.powerhourDeviceId}
          onDeviceChange={handlers.onPowerhourDeviceChange}
        />
      )}

      {isNorway && <NorwaySection key={props.priceSetupVisit} {...props} />}
      {config.priceScheme === 'sweden' && props.sweden && (
        <SwedenPriceSection {...props.sweden} onUseHomeyEnergy={() => handlers.onSchemeChange('homey')} />
      )}

      {!isFlow && (
        <div class="form__actions">
          <MdOutlinedButton type="button" onClick={handlers.onRefreshPrices}>
            Refresh prices
          </MdOutlinedButton>
        </div>
      )}
    </form>
  );
};

// Where the forecast of the home's solar production comes from. Lives on the
// Electricity prices view because its output IS the planning price's surplus
// input; labels follow
// `notes/ui-terminology.md` — say what happens, no internal jargon.
const SolarForecastForm = ({ config, handlers }: {
  config: PriceConfigState;
  handlers: ElectricityPricesHandlers;
}) => (
  <form class="form-grid settings-form-card" onSubmit={(e) => e.preventDefault()}>
    <h3 class="pels-text-card-title">Solar forecast</h3>
    <div class="field">
      <MdFilledSelect
        id="solar-forecast-source-select"
        aria-label="Solar forecast source"
        value={config.pvForecastSource}
        onChange={(e) => {
          const next = readValue(e);
          // The options below ARE the union, so a value outside it can only be a
          // malformed DOM read: a no-op, never a silent rewrite of the choice.
          if (isPvForecastSourceSetting(next)) handlers.onPvForecastSourceChange(next);
        }}
      >
        <MdSelectOption value="auto">
          <div slot="headline">Automatic</div>
        </MdSelectOption>
        <MdSelectOption value="homey_energy">
          <div slot="headline">Homey&rsquo;s solar forecast</div>
        </MdSelectOption>
        <MdSelectOption value="learned">
          <div slot="headline">Learned from your solar production</div>
        </MdSelectOption>
      </MdFilledSelect>
      <small class="field__hint">
        PELS plans cheap hours and solar surplus around this forecast of your
        solar production. Automatic uses Homey&rsquo;s forecast when Homey has
        forecast data, and the forecast PELS learns from your solar production
        otherwise.
      </small>
    </div>
    {config.pvForecastStatus.kind === 'selected'
      && <p class="muted">{resolvePvForecastStatusLine(config.pvForecastStatus)}</p>}
  </form>
);

// Spot-share hint, three-way:
//   • Norway: the percentage multiplies the VAT-INCLUSIVE spot (the same
//     grossed spot the import price uses — lib/price/exportPrice.ts), but
//     contracts typically quote a share of the raw ex-VAT spot. State the
//     basis and give the conversion recipe: 100% of raw spot = 100 / 1.25 =
//     80% of the incl-VAT spot.
//   • Spot-less scheme with a stored non-zero share: nothing applies until
//     the share is 0 — name the repair.
//   • Spot-less scheme, share settled at 0: the fixed amount is the whole
//     export price.
// Where a spot-linked share would come from: the Norway source, or on Homey
// Energy, Power by the Hour when it has a price device (its feed-in price
// follows the market price, and the section offers it above).
const spotShareHint = (hasSpotPrice: boolean, staleSpotShare: boolean, powerhourOffered: boolean): string => {
  if (hasSpotPrice) {
    return 'Share of the hourly spot price (incl. VAT) you’re paid per exported kWh. '
      + 'If your contract pays the raw spot price, enter 80. 0 means the fixed amount only.';
  }
  const source = powerhourOffered
    ? 'Needs a spot price. For an export price that follows the market price, use Power by the Hour above.'
    : 'Needs a spot price, which only the Norway price source provides.';
  return staleSpotShare
    ? `${source} Set the share to 0 to use the fixed amount only.`
    : `${source} Only the fixed amount applies.`;
};

/**
 * The feed-in price a price source publishes of its own, as the selector offers
 * it: Homey Energy's export terms and Power by the Hour's feed-in price. The
 * Norway and Flow sources publish none, so their owners have nothing to choose.
 */
const resolveSourceExportOption = (scheme: PriceConfigState['priceScheme']): {
  value: ExportPriceSourceSetting; label: string; hint: string;
} | null => {
  if (scheme === 'homey') {
    return {
      value: 'homey_energy',
      label: 'Homey Energy',
      hint: 'PELS uses the feed-in price set up in Homey under Energy > Electricity.',
    };
  }
  if (scheme === 'powerhour') {
    return {
      value: 'power_by_the_hour',
      label: 'Power by the Hour',
      hint: 'PELS uses the feed-in price Power by the Hour publishes, after the export markups you set '
        + 'in that app. Without any, it equals the import price.',
    };
  }
  return null;
};

// Export (feed-in) price — a distinct section, deliberately separate from the
// import-price config above it: the export price is built from the wholesale
// spot plus the user's feed-in contract terms, never from the import price
// (`lib/price/exportPrice.ts`). Labels follow `notes/ui-terminology.md`
// § "Solar and export price vocabulary".
const ExportPriceForm = ({ config, handlers, inverterControl }: ElectricityPricesViewProps) => {
  const {
    priceScheme, exportPriceEnabled, exportPriceSource, exportSpotFactor, exportFixed,
  } = config;
  // A spot-linked share is only meaningful where an hourly spot price is
  // isolatable, which only the Norway source provides. On the flow / Homey
  // sources a share settled at 0 renders disabled with the fixed-only note.
  // A stored NON-ZERO share there (CLI-configured, or a failed normalization
  // write) yields NO export price at all (lib/price/exportPrice.ts) — never
  // mask it as a working 0: surface the real value, keep the field editable,
  // and tell the user the repair (set it to 0 — an explicit user write).
  const hasSpotPrice = hasNativeSpot(priceScheme);
  const staleSpotShare = !hasSpotPrice && exportSpotFactor !== 0;
  const shareEditable = hasSpotPrice || staleSpotShare;
  // A choice exists only on a price source that publishes a feed-in price of
  // its own. A stored choice of another source's price reads as the owner's
  // amounts here, as it does in the runtime, and is kept for a return.
  const sourceOption = resolveSourceExportOption(priceScheme);
  const usesSourcePrice = sourceOption !== null && exportPriceSource === sourceOption.value;
  // On Homey Energy, with no export price or only fixed amounts, Power by the
  // Hour (installed, with a price device) can price export from the market
  // price. Homey Energy's own export terms may already be dynamic, so a home
  // using them is not offered the move.
  const powerhourOffered = priceScheme === 'homey'
    && config.priceSetupSuggestion.powerhour.kind === 'has_price_device'
    && (!exportPriceEnabled || !usesSourcePrice);
  return (
    <form
      id="electricity-prices-export-section"
      class="form-grid settings-form-card"
      onSubmit={(e) => e.preventDefault()}
    >
      <h3 class="pels-text-card-title">{EXPORT_PRICE_LABEL}</h3>
      <p class="muted">
        What you’re paid for power you send to the grid. Check what your power company pays you.
        PELS uses it to plan your solar and battery, and the Budget tab shows it while this is on.
      </p>
      {powerhourOffered && (
        <>
          <p class="pels-card-supporting" id="electricity-prices-export-powerhour">
            Power by the Hour can give PELS an export price that follows the market price, after the export
            markups you set in that app. Using it makes Power by the Hour your price source for import and export.
          </p>
          <div class="form__actions">
            <MdOutlinedButton type="button" aria-label="Use Power by the Hour for import and export"
              onClick={handlers.onUsePowerhourForExport}>
              Use for import and export
            </MdOutlinedButton>
          </div>
        </>
      )}
      <label class="md-switch-row">
        <MdSwitch
          id="electricity-prices-export-enabled"
          aria-label="Use an export price"
          {...(exportPriceEnabled ? { selected: true } : {})}
          onChange={(e) => handlers.onExportEnabledChange((e.currentTarget as SwitchElement).selected)}
        />
        <span class="md-switch-row__content">
          <span class="md-switch-row__label pels-text-settings-label">Use an export price</span>
        </span>
      </label>
      {exportPriceEnabled && sourceOption !== null && (
        <div class="field">
          <span class="field__label pels-text-settings-label" id="electricity-prices-export-source-label">
            Where the price comes from
          </span>
          <MdFilledSelect
            id="electricity-prices-export-source"
            aria-labelledby="electricity-prices-export-source-label"
            value={usesSourcePrice ? sourceOption.value : 'manual'}
            onChange={(e) => handlers.onExportSourceChange(readValue(e) as ExportPriceSourceSetting)}
          >
            <MdSelectOption value="manual">
              <div slot="headline">Amounts I enter here</div>
            </MdSelectOption>
            <MdSelectOption value={sourceOption.value}>
              <div slot="headline">{sourceOption.label}</div>
            </MdSelectOption>
          </MdFilledSelect>
          <small class="field__hint">
            {usesSourcePrice ? sourceOption.hint : 'PELS uses the amounts below.'}
          </small>
        </div>
      )}
      {exportPriceEnabled && !usesSourcePrice && (
        <>
          <label class="field">
            <span class="field__label pels-text-settings-label" id="electricity-prices-export-spot-factor-label">
              Share of spot price
            </span>
            <MdDecimalField
              id="electricity-prices-export-spot-factor"
              value={String(exportSpotFactor)}
              min={String(EXPORT_SPOT_FACTOR_MIN)}
              max={String(EXPORT_SPOT_FACTOR_MAX)}
              step="1"
              suffix-text="%"
              {...(shareEditable ? {} : { disabled: true })}
              aria-labelledby="electricity-prices-export-spot-factor-label"
              onChange={(e) => {
                const val = readFiniteNumber(e);
                // Pass the element so a rejected value can be snapped back:
                // Preact's retained VDOM won't rewrite a value prop that
                // didn't change, so the handler resets it imperatively.
                if (val !== null) handlers.onExportSpotFactorChange(val, e.currentTarget as ValueElement);
              }}
            />
            <small class="field__hint">
              {spotShareHint(hasSpotPrice, staleSpotShare, powerhourOffered)}
            </small>
          </label>
          <label class="field">
            <span class="field__label pels-text-settings-label" id="electricity-prices-export-fixed-label">
              Fixed amount
            </span>
            <MdDecimalField
              id="electricity-prices-export-fixed"
              value={String(exportFixed)}
              min={String(-EXPORT_FIXED_LIMIT)}
              max={String(EXPORT_FIXED_LIMIT)}
              step="0.1"
              {...(hasSpotPrice ? { 'suffix-text': 'øre/kWh' } : {})}
              aria-labelledby="electricity-prices-export-fixed-label"
              onChange={(e) => {
                const val = readFiniteNumber(e);
                // Same snap-back contract as the spot-share field above.
                if (val !== null) handlers.onExportFixedChange(val, e.currentTarget as ValueElement);
              }}
            />
            <small class="field__hint">
              {hasSpotPrice
                ? 'Added for every exported kWh, incl. VAT. Negative means you pay to export.'
                : 'Added for every exported kWh, in the same unit as your prices. Negative means you pay to export.'}
            </small>
          </label>
        </>
      )}
      {exportPriceEnabled && <InverterCurtailmentSettings {...inverterControl} />}
    </form>
  );
};

/** A minimum price difference as the owner types it: `9 øre`, `0.05 EUR`. */
const formatMinDifference = (value: number, amountUnit: string): string => (
  // No-break space, as in the shared price formatter, so the unit stays on the number's line.
  amountUnit === '' ? String(value) : `${value}\u00a0${amountUnit}`
);

/** What one suggested change says and saves, from the runtime's suggestion. */
const resolveSuggestedChange = (
  suggestion: Exclude<PriceThresholdSuggestion, { kind: 'none' }>,
  amountUnit: string,
  handlers: Pick<ElectricityPricesHandlers, 'onThresholdChange' | 'onMinDiffChange'>,
): { value: string; save: () => void } => (suggestion.kind === 'lower_threshold'
  ? { value: `${suggestion.percent} %`, save: () => handlers.onThresholdChange(suggestion.percent) }
  : {
    value: formatMinDifference(suggestion.minDifference, amountUnit),
    save: () => handlers.onMinDiffChange(suggestion.minDifference),
  });

/** The suggested change, said in the form's own words, with its button. */
const renderSuggestedChange = (
  suggestion: Exclude<PriceThresholdSuggestion, { kind: 'none' }>,
  amountUnit: string,
  handlers: Pick<ElectricityPricesHandlers, 'onThresholdChange' | 'onMinDiffChange'>,
) => {
  const change = resolveSuggestedChange(suggestion, amountUnit, handlers);
  return (
    <>
      <p class="pels-card-supporting">
        {`At ${change.value}, the cheapest quarter of these prices, up to `
          + `${formatPriceWidgetPrice(suggestion.cheapUpTo, amountUnit)}, counts as cheap.`}
      </p>
      <div class="form__actions">
        <MdOutlinedButton type="button" onClick={change.save}>
          {`Use ${change.value}`}
        </MdOutlinedButton>
      </div>
    </>
  );
};

/**
 * Where the owner's band puts the lines over the known prices, in the price
 * widget's own words, so the form shows what its two numbers do. When nothing
 * is cheap or expensive and one change would mark the cheapest hours cheap (a
 * lower threshold, or a lower minimum difference), it offers that change.
 */
const PriceLevelLines = ({ summary, handlers }: {
  summary: PriceLevelSummaryRead;
  handlers: Pick<ElectricityPricesHandlers, 'onThresholdChange' | 'onMinDiffChange'>;
}) => {
  if (summary.state !== 'ready') return null;
  const amountUnit = resolvePriceWidgetAmountUnit(summary.priceUnit);
  const { suggestion } = summary;
  return (
    <>
      <p class="pels-card-supporting" id="electricity-prices-level-lines">
        {formatPriceWidgetSubline({ ...summary.lines, ...summary, amountUnit })}
      </p>
      {suggestion.kind !== 'none' && renderSuggestedChange(suggestion, amountUnit, handlers)}
    </>
  );
};

// The minimum difference is in the source's own unit: the one its known prices
// carry, or øre on the Norway source. The prices read describes the source in
// force, so right after the owner picks another one it names no unit until it
// is read again, rather than the old source's.
const minDiffUnitProps = (config: PriceConfigState): { 'suffix-text'?: string } => {
  const summary = config.priceLevelSummary;
  const describesShownSource = config.priceSetup.state === 'resolved'
    && config.priceSetup.setup.source.scheme === config.priceScheme;
  let unit = '';
  if (config.priceScheme === 'norway') unit = 'øre/kWh';
  else if (config.priceScheme === 'sweden') unit = 'SEK/kWh';
  else if (summary.state === 'ready' && describesShownSource) unit = resolvePriceWidgetAxisUnit(summary.priceUnit);
  return unit === '' ? {} : { 'suffix-text': unit };
};

const ThresholdForm = ({ config, handlers }: {
  config: PriceConfigState;
  handlers: ElectricityPricesHandlers;
}) => (
  <form class="form-grid settings-form-card" onSubmit={(e) => e.preventDefault()}>
    <h3 class="pels-text-card-title">Cheap and expensive prices</h3>
    <p class="muted">Defines what counts as cheap or expensive.</p>
    <PriceLevelLines summary={config.priceLevelSummary} handlers={handlers} />
    <label class="field">
      <span class="field__label pels-text-settings-label" id="electricity-prices-threshold-label">Price threshold</span>
      <MdFilledTextField
        type="number"
        value={String(config.thresholdPercent)}
        min="5"
        max="50"
        step="1"
        suffix-text="%"
        aria-labelledby="electricity-prices-threshold-label"
        onChange={(e) => {
          const val = readFiniteNumber(e);
          if (val !== null) handlers.onThresholdChange(val);
        }}
      />
      <small class="field__hint">Hours this % below or above average are marked cheap or expensive.</small>
    </label>
    <label class="field">
      <span class="field__label pels-text-settings-label" id="electricity-prices-min-diff-label">
        Minimum price difference
      </span>
      <MdDecimalField
        value={String(config.minDiffOre)}
        min="0"
        max="1000"
        step="any"
        {...minDiffUnitProps(config)}
        aria-labelledby="electricity-prices-min-diff-label"
        onChange={(e) => {
          const val = readFiniteNumber(e);
          if (val !== null) handlers.onMinDiffChange(val);
        }}
      />
      <small class="field__hint">Prices closer to the average than this stay normal.</small>
    </label>
  </form>
);

const PriceAwareDevicesLink = () => (
  <div class="form__actions">
    <MdOutlinedButton data-settings-target="price-aware-devices">
      Manage price-aware devices →
    </MdOutlinedButton>
  </div>
);

const ElectricityPricesRoot = (props: ElectricityPricesViewProps) => {
  const setup = props.showSetupGoals;
  // A fresh Norway install prices with NO1 until an area is chosen. Keep that
  // unrelated total out of setup, even while another area is being offered.
  const showSetupPrice = props.config.priceScheme !== 'norway'
    || (props.norwayChoices.kind === 'resolved' && props.norwayChoices.choices.priceArea.chosen);
  // The power read can still carry the previous area's level during a fetch.
  const setupPriceConfig = props.config.liveSummary.priceText === null
    ? { ...props.config, currentPriceLevel: null } : props.config;
  return <>
    {!setup && <Header />}
    {!setup && <LiveSummaryCard config={props.config} />}
    <SourceForm {...props} />
    {setup && showSetupPrice && <LiveSummaryCard config={setupPriceConfig} />}
    {!setup && <>
      {props.showSolarForecastSection && <SolarForecastForm config={props.config} handlers={props.handlers} />}
      {props.showExportSection && <ExportPriceForm {...props} />}
      <ThresholdForm config={props.config} handlers={props.handlers} />
      <PriceAwareDevicesLink />
    </>}
  </>;
};

export const renderElectricityPricesView = (
  surface: HTMLElement,
  props: ElectricityPricesViewProps,
): void => {
  render(<ElectricityPricesRoot {...props} />, surface);
};
