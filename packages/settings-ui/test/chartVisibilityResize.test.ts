import { afterEach, describe, expect, it, vi } from 'vitest';
import { attachChartResize } from '../src/ui/chartVisibilityResize.ts';

// Resizing draws the whole chart again, so a page that is only hidden and shown
// must not cost one draw per chart.
describe('attachChartResize', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it('resizes only to a changed size, and never to a hidden container', () => {
    let notify = (): void => {};
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: () => void) { notify = callback; }
      observe(): void { notify(); }
      disconnect(): void { notify = () => {}; }
    });
    const container = document.createElement('div');
    let width = 320;
    Object.defineProperty(container, 'offsetWidth', { get: () => width });
    let drawn = { width: 320, height: 200 };
    const resize = vi.fn((size?: { width?: number; height?: number }) => { drawn = { ...drawn, ...size }; });
    const chart = { resize, getWidth: () => drawn.width, getHeight: () => drawn.height };

    const detach = attachChartResize(container, chart, () => ({ width, height: 200 }));
    expect(resize).not.toHaveBeenCalled();

    width = 0;
    notify();
    width = 320;
    notify();
    expect(resize).not.toHaveBeenCalled();

    width = 480;
    notify();
    expect(resize).toHaveBeenCalledExactlyOnceWith({ width: 480, height: 200 });
    detach();
  });
});
