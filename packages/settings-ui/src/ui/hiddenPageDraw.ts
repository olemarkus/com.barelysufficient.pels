const WIDTH_PROPERTY = '--panel-preparing-width';
const IDLE_TIMEOUT_MS = 2000;
const NO_IDLE_CALLBACK_DELAY_MS = 200;

/**
 * Resolves when the browser has nothing more urgent to do. iOS WebViews have no
 * idle callback and wait a moment instead.
 */
export const whenIdle = (): Promise<void> => new Promise((resolve) => {
  if ('requestIdleCallback' in window) window.requestIdleCallback(() => resolve(), { timeout: IDLE_TIMEOUT_MS });
  else setTimeout(resolve, NO_IDLE_CALLBACK_DELAY_MS);
});

/**
 * Draws a hidden page so that it is ready when it opens. The page is laid out
 * out of sight at the shown page's width meanwhile: a chart in a page without
 * layout gets a guessed width and is drawn again on opening.
 *
 * The page keeps its `hidden` class, so everything else still takes it as hidden.
 */
export const drawHiddenPage = async (panel: HTMLElement, draw: () => Promise<void> | void): Promise<void> => {
  const shownWidth = document.querySelector<HTMLElement>('.panel:not(.hidden)')?.offsetWidth ?? 0;
  if (shownWidth > 0) {
    panel.style.setProperty(WIDTH_PROPERTY, `${shownWidth}px`);
    panel.toggleAttribute('data-preparing', true);
  }
  try {
    await draw();
  } finally {
    panel.removeAttribute('data-preparing');
    panel.style.removeProperty(WIDTH_PROPERTY);
  }
};
