import {
  type MaskedBundle,
  type RecorderConfig,
  redactPatterns,
  startRecorder,
  submitReport,
} from '@safe-replay/core';
import { STYLES } from './styles';

export interface ReportButtonOptions {
  /** Your backend route that runs `createReportHandler`. */
  endpoint: string;
  /** Masking rules and window length. */
  recorder?: RecorderConfig;
  /** Read at send time, so a refreshed token is picked up. */
  headers?: () => Record<string, string>;
  label?: string;
  position?: 'bottom-right' | 'bottom-left';
  /** Hide the button when your app opens the form itself, through `open()`. */
  hideButton?: boolean;
}

export interface ReportButton {
  open(): void;
  /** Stops recording and removes the button. */
  destroy(): void;
}

const TEMPLATE = `
  <button class="launch" type="button"></button>
  <dialog aria-labelledby="heading">
    <form>
      <h2 id="heading">Report an issue</h2>
      <label for="title">What went wrong?</label>
      <input id="title" required maxlength="300" autocomplete="off">
      <label for="details">Details <span class="optional">(optional)</span></label>
      <textarea id="details" rows="4" maxlength="10000"></textarea>
      <p class="note">Do not include patient names. The last <span class="window"></span> seconds of
        this page are attached. Text is masked unless your team has chosen to show it.</p>
      <p class="notice" role="status" hidden>Numbers, dates or emails that look personal will be
        removed before sending.</p>
      <p class="error" role="alert" hidden></p>
      <div class="actions">
        <button class="cancel" type="button">Cancel</button>
        <button class="send" type="submit">Send report</button>
      </div>
    </form>
    <div class="done" hidden>
      <h2 tabindex="-1">Report sent</h2>
      <p class="thanks">Thank you. The team can now see what happened.</p>
      <p class="partial" hidden>It did not reach every tool it should go to. Please tell your
        team.</p>
      <div class="actions"><button class="close" type="button">Close</button></div>
    </div>
  </dialog>`;

/** Starts recording and adds a "Report issue" button. Call it once, as early as possible. */
export function mountReportButton(options: ReportButtonOptions): ReportButton {
  const recorder = startRecorder(options.recorder);
  const host = document.createElement('div');
  // Keeps the button and everything typed in the form out of the recording.
  host.setAttribute('data-phi-block', '');
  const root = host.attachShadow({ mode: 'open' });
  root.innerHTML = TEMPLATE;
  // Unlike a <style> tag, this works under a strict Content-Security-Policy.
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(STYLES);
  root.adoptedStyleSheets = [sheet];

  const find = <T extends Element>(selector: string): T => {
    const found = root.querySelector<T>(selector);
    if (!found) throw new Error(`Report form is missing ${selector}`);
    return found;
  };
  const launch = find<HTMLButtonElement>('.launch');
  const dialog = find<HTMLDialogElement>('dialog');
  const form = find<HTMLFormElement>('form');
  const title = find<HTMLInputElement>('#title');
  const details = find<HTMLTextAreaElement>('#details');
  const notice = find<HTMLElement>('.notice');
  const error = find<HTMLElement>('.error');
  const send = find<HTMLButtonElement>('.send');
  const done = find<HTMLElement>('.done');
  const partial = find<HTMLElement>('.partial');

  launch.textContent = options.label ?? 'Report issue';
  launch.classList.add(options.position ?? 'bottom-right');
  launch.hidden = options.hideButton ?? false;
  find('.window').textContent = String(Math.round((options.recorder?.windowMs ?? 30_000) / 1000));

  // The body does not exist yet when this runs from a script in the page's head.
  const attach = (): void => {
    if (!host.isConnected) document.body?.append(host);
  };

  let bundle: MaskedBundle | undefined;

  const checkText = (): void => {
    notice.hidden = [title.value, details.value].every((text) => redactPatterns(text) === text);
  };
  const open = (): void => {
    attach();
    if (dialog.open || !host.isConnected) return;
    // Taken now, so filling in the form does not push the problem out of the window.
    bundle = recorder.capture();
    form.reset();
    checkText();
    error.hidden = true;
    form.hidden = false;
    done.hidden = true;
    dialog.showModal();
    title.focus();
  };
  const submit = async (): Promise<void> => {
    if (!bundle || send.disabled) return;
    const current = bundle;
    send.disabled = true;
    send.textContent = 'Sending…';
    error.hidden = true;
    try {
      const { complete } = await submitReport({
        endpoint: options.endpoint,
        bundle: current,
        title: title.value,
        description: details.value,
        headers: options.headers?.() ?? {},
      });
      // The user may have closed this form and opened a new one in the meantime.
      if (bundle !== current) return;
      bundle = undefined;
      partial.hidden = complete;
      form.hidden = true;
      done.hidden = false;
      find<HTMLElement>('.done h2').focus();
    } catch {
      if (bundle !== current) return;
      error.textContent = 'The report was not sent. Check your connection and try again.';
      error.hidden = false;
    } finally {
      send.disabled = false;
      send.textContent = 'Send report';
    }
  };

  launch.addEventListener('click', open);
  form.addEventListener('input', checkText);
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    void submit();
  });
  find('.cancel').addEventListener('click', () => dialog.close());
  find('.close').addEventListener('click', () => dialog.close());
  // The host app sees these events as coming from a <div>, so its shortcuts would fire.
  for (const type of ['keydown', 'keypress', 'keyup'] as const) {
    dialog.addEventListener(type, (event) => event.stopPropagation());
  }

  attach();
  document.addEventListener('DOMContentLoaded', attach);
  return {
    open,
    destroy(): void {
      recorder.stop();
      document.removeEventListener('DOMContentLoaded', attach);
      host.remove();
    },
  };
}
