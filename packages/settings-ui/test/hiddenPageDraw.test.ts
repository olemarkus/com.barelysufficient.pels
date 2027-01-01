import { afterEach, describe, expect, it } from 'vitest';
import { drawHiddenPage } from '../src/ui/hiddenPageDraw.ts';

describe('drawHiddenPage', () => {
  afterEach(() => { document.body.innerHTML = ''; });

  const mount = (): HTMLElement => {
    document.body.innerHTML = '<section class="panel" id="shown"></section><section class="panel hidden" id="page"></section>';
    Object.defineProperty(document.getElementById('shown'), 'offsetWidth', { value: 344 });
    return document.getElementById('page')!;
  };

  it('lays the page out at the shown page\'s width while it is drawn, and it stays hidden', async () => {
    const page = mount();
    let during = '';
    await drawHiddenPage(page, () => {
      during = `${page.className} ${page.hasAttribute('data-preparing')} `
        + page.style.getPropertyValue('--panel-preparing-width');
    });
    expect(during).toBe('panel hidden true 344px');
    expect(page.hasAttribute('data-preparing')).toBe(false);
    expect(page.style.length).toBe(0);
  });

  it('puts the page back when the draw fails', async () => {
    const page = mount();
    await expect(drawHiddenPage(page, () => { throw new Error('no chart'); })).rejects.toThrow('no chart');
    expect(page.hasAttribute('data-preparing')).toBe(false);
  });
});
