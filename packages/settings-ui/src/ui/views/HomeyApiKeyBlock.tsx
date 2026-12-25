import type { HomeyApiKeyAccessProps } from '../homeyApiKeyAccess.ts';
import { HomeyApiKeySetup, resolveHomeyApiKeySaveLabel, type HomeyApiKeyCopy } from './HomeyApiKeySetup.tsx';
import { MdOutlinedButton } from './materialWebJSX.tsx';

/** How to create the key, on every page that offers it on its own. */
export const HOMEY_API_KEY_HINT = 'In the Homey Web App → Settings → API Keys, create a key with Flow permission. One key works for all supported batteries, inverters, cars, chargers and appliances.';

/** The Homey API key with its loading, failure and check states, for a page whose devices need nothing else set up. */
export function HomeyApiKeyBlock({ keyAccess, copy }: { keyAccess: HomeyApiKeyAccessProps; copy: HomeyApiKeyCopy }) {
  const { access, busy, error } = keyAccess;
  if (access === null) {
    return <div>
      <p class="field__hint" role={busy ? 'status' : 'alert'}>{busy
        ? 'Loading the Homey API key…' : 'The Homey API key could not be loaded. Try again.'}</p>
      {!busy && <MdOutlinedButton onClick={keyAccess.onLoad}>Try again</MdOutlinedButton>}
    </div>;
  }
  return <div class="battery-api-key">
    {error && <p class="field__hint" role="alert">{error}</p>}
    <HomeyApiKeySetup access={access} busy={busy} copy={copy}
      saveLabel={resolveHomeyApiKeySaveLabel(access)} saveBlocked={false}
      onSave={keyAccess.onSave} onRemove={keyAccess.onRemove} />
    {access.configured && access.state !== 'ready' && <div class="form__actions">
      <MdOutlinedButton disabled={busy} onClick={keyAccess.onCheck}>Check again</MdOutlinedButton>
    </div>}
  </div>;
}
