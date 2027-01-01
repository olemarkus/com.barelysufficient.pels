import { ReactiveElement } from '@lit/reactive-element';
import { sleep } from './homey.ts';

/*
 * Startup would otherwise draw every Material control of every page before the
 * page on screen can answer a tap. A control on a hidden page is therefore not
 * drawn until its page opens, or until startup is over. It takes values
 * meanwhile: a switch's `selected` and a text field's `value` are plain
 * properties.
 *
 * A dropdown is the exception, with its options: it works out its `value` from
 * the menu it has drawn, and answers with an empty one before that.
 *
 * Imported by `materialWeb.ts` ahead of the components, since the page's markup
 * is connected the moment they are defined.
 */
const HIDDEN_PAGE = '.panel.hidden, .overlay[hidden]';
const DRAWN_AT_ONCE = new Set(['MD-FILLED-SELECT', 'MD-SELECT-OPTION']);
const CONTROLS_PER_TURN = 5;

const waiting = new Set<ReactiveElement>();
let startingUp = true;

const connect = ReactiveElement.prototype.connectedCallback;
// Without this call a Lit element never draws by itself.
ReactiveElement.prototype.connectedCallback = function connectedCallback(this: ReactiveElement): void {
  if (startingUp && !this.hasUpdated && !DRAWN_AT_ONCE.has(this.tagName) && this.closest(HIDDEN_PAGE) !== null) {
    waiting.add(this);
    return;
  }
  connect.call(this);
};

const draw = (control: ReactiveElement): void => {
  waiting.delete(control);
  if (control.isConnected) connect.call(control);
};

/** Draws the controls that wait on a page which has just been shown. */
export const drawShownControls = (): void => {
  for (const control of waiting) {
    if (control.closest(HIDDEN_PAGE) === null) draw(control);
  }
};

/** Draws the rest once startup is over, a few at a time so that a tap gets in between. */
export const drawHiddenControls = async (): Promise<void> => {
  startingUp = false;
  while (waiting.size > 0) {
    [...waiting].slice(0, CONTROLS_PER_TURN).forEach(draw);
    await sleep(0);
  }
};
