import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MdFilledSelect } from '@material/web/select/filled-select.js';
import type { MdFilledTextField } from '@material/web/textfield/filled-text-field.js';
import type { MdSwitch } from '@material/web/switch/switch.js';

// Controls on hidden pages wait to be drawn, so startup gets to the page on
// screen. What they are set to meanwhile has to be there once they are drawn.
const byId = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
const isDrawn = (id: string): boolean => (byId(id).shadowRoot?.childElementCount ?? 0) > 0;
const settle = () => new Promise((resolve) => { setTimeout(resolve, 0); });

describe('Material controls on hidden pages', () => {
  // The elements can be defined once per document, so the module is loaded once.
  let controls: typeof import('../src/ui/hiddenControls.ts');

  beforeEach(async () => {
    document.body.innerHTML = `
      <section class="panel" id="shown"><md-switch id="shown-switch"></md-switch></section>
      <section class="panel hidden" id="page">
        <md-switch id="hidden-switch"></md-switch>
        <md-filled-text-field id="hidden-field"></md-filled-text-field>
        <md-filled-select id="hidden-select">
          <md-select-option value="flow"><div slot="headline">Flow</div></md-select-option>
          <md-select-option value="homey_energy"><div slot="headline">Homey Energy</div></md-select-option>
        </md-filled-select>
      </section>
      <section class="panel hidden" id="other"><md-switch id="other-switch"></md-switch></section>
    `;
    controls = await import('../src/ui/hiddenControls.ts');
    await import('../src/ui/materialWeb.ts');
    await settle();
  });

  afterEach(() => { document.body.innerHTML = ''; });

  it('draws them when their page opens, with the values set meanwhile, and the rest after startup', async () => {
    expect(isDrawn('shown-switch')).toBe(true);
    expect(isDrawn('hidden-switch')).toBe(false);

    byId<MdSwitch>('hidden-switch').selected = true;
    byId<MdFilledTextField>('hidden-field').value = '7.5';
    byId<MdFilledSelect>('hidden-select').value = 'homey_energy';
    // A dropdown answers from what it has drawn, so it never waits.
    await settle();
    expect(byId<MdFilledSelect>('hidden-select').value).toBe('homey_energy');

    byId('page').classList.remove('hidden');
    controls.drawShownControls();
    await settle();
    expect(byId('hidden-switch').shadowRoot?.querySelector('input')?.checked).toBe(true);
    expect(byId('hidden-field').shadowRoot?.querySelector('input')?.value).toBe('7.5');
    expect(isDrawn('other-switch')).toBe(false);

    await controls.drawHiddenControls();
    await vi.waitFor(() => expect(isDrawn('other-switch')).toBe(true));
  });
});
