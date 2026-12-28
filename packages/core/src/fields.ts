import type { Policy } from './policy';

const SECRET_AUTOCOMPLETE =
  /(?:^|\s)(?:current-password|new-password|one-time-code|cc-[a-z-]+)(?:\s|$)/i;

// Many code and password fields carry no other sign than their name.
const SECRET_NAME =
  /(?:^|[^a-z])(?:otp|totp|mfa|2[^a-z]{0,3}fa|pin|cvv|cvc|csc|ssn|pass[^a-z]{0,3}(?:code|word)|passwd|pwd|one[^a-z]{0,3}time|(?:security|verification|auth|access|login|sms)[^a-z]{0,3}code|card[^a-z]{0,3}(?:number|no))(?:[^a-z]|$)/i;
const NAMING = ['name', 'id', 'placeholder', 'aria-label'];

/** The text of `<label>` elements and of the elements that `aria-labelledby` points to. */
function labelTexts(element: HTMLInputElement | HTMLTextAreaElement): string[] {
  const root = element.getRootNode();
  const scope = 'getElementById' in root ? (root as Document | ShadowRoot) : null;
  const ids = (element.getAttribute('aria-labelledby') ?? '').split(/\s+/).filter(Boolean);
  const read = (label: Element | null | undefined): string => label?.textContent ?? '';
  // The elements that `aria-labelledby` lists are read out as one label.
  const listed = ids.map((id) => read(scope?.getElementById(id))).join(' ');
  return [...(element.labels ?? [])].map(read).concat(listed);
}

function hasSecretName(element: HTMLInputElement | HTMLTextAreaElement): boolean {
  const names = NAMING.map((name) => element.getAttribute(name) ?? '');
  return [...names, ...labelTexts(element)].some((name) => {
    const value = name.replace(/\s+/g, ' ');
    // Splits names into words: "userPIN" and "OTPCode" become "user-PIN" and "OTP-Code".
    const words = value
      .replace(/([A-Z]+)([A-Z][a-z])/g, '$1-$2')
      .replace(/([a-z\d])([A-Z])/g, '$1-$2')
      .replace(/([a-z])(\d)/gi, '$1-$2');
    return SECRET_NAME.test(value) || SECRET_NAME.test(words);
  });
}

const wasPassword = new WeakSet<Element>();

/** Never recorded, even when allowed. A password stays one after a "show password" button. */
export function isSensitiveInput(element: Element): boolean {
  const type = element.getAttribute('type')?.toLowerCase();
  if (type === 'password') wasPassword.add(element);
  return (
    type === 'hidden' ||
    wasPassword.has(element) ||
    element.hasAttribute('data-rr-is-password') ||
    SECRET_AUTOCOMPLETE.test(element.getAttribute('autocomplete') ?? '') ||
    (isTextField(element) && hasSecretName(element))
  );
}

/** Fields where the value is text. For a checkbox or radio button, the value is an answer. */
export function isTextField(element: Element): element is HTMLInputElement | HTMLTextAreaElement {
  if (element.tagName === 'TEXTAREA') return true;
  const type = element.getAttribute('type')?.toLowerCase();
  return element.tagName === 'INPUT' && type !== 'checkbox' && type !== 'radio';
}

const committed = new WeakMap<Element, string>();

/** The outermost rich-text editor that contains the element, or is the element. */
function editorAround(element: Element): Element | null {
  let editor: Element | null = null;
  let node: Element | null = element;
  while (node) {
    if ('isContentEditable' in node && node.isContentEditable === true) editor = node;
    const root: Node = node.getRootNode();
    node = node.parentElement ?? ('host' in root ? (root as ShadowRoot).host : null);
  }
  return editor;
}

export interface FieldWatcher {
  /** Reports the editors that the user has left. Call before reading the recording. */
  settle(): void;
  stop(): void;
}

/**
 * Notes the value of a field when the user finishes it. Must start before rrweb listens.
 * `onEditorLeft` gets each rich-text editor the user leaves, because rrweb reports nothing then.
 */
export function watchCommittedValues(onEditorLeft: (editor: Element) => void): FieldWatcher {
  const leaving = new Set<Element>();
  const settle = (): void => {
    const editors = [...leaving];
    leaving.clear();
    for (const editor of editors) if (!isBeingTyped(editor)) onEditorLeft(editor);
  };
  const onChange = (event: Event): void => {
    const target = event.composedPath()[0];
    if (target instanceof Element && isTextField(target)) committed.set(target, target.value);
  };
  const onFocusOut = (event: Event): void => {
    const target = event.composedPath()[0];
    const editor = target instanceof Element ? editorAround(target) : null;
    if (!editor) return;
    // Focus may be moving to a button inside the editor. Browsers do not always say so, so this
    // looks again once focus has settled: at the next `focusin`, or soon if nothing gets focus.
    leaving.add(editor);
    setTimeout(settle);
  };
  window.addEventListener('change', onChange, true);
  window.addEventListener('focusout', onFocusOut, true);
  window.addEventListener('focusin', settle, true);
  return {
    settle,
    stop(): void {
      leaving.clear();
      window.removeEventListener('change', onChange, true);
      window.removeEventListener('focusout', onFocusOut, true);
      window.removeEventListener('focusin', settle, true);
    },
  };
}

/**
 * Redaction cannot recognise half an email address or phone number, so text counts as unfinished
 * until the user leaves the field. Frames and shadow roots need no listener: they stay masked.
 */
function isBeingTyped(element: Element): boolean {
  // Each shadow root around the element has a focused element of its own.
  let scope: Element | null = element;
  while (scope) {
    const root: Node = scope.getRootNode();
    // No `instanceof` here: elements inside a frame have their own classes.
    const shadow: ShadowRoot | null = 'host' in root ? (root as ShadowRoot) : null;
    const active = shadow ? shadow.activeElement : scope.ownerDocument.activeElement;
    if (active === element && isTextField(active)) return committed.get(active) !== active.value;
    // A field can also sit inside an editor, whose text is then still unfinished.
    const editor = active && editorAround(active);
    if (editor && editorAround(element) === editor) return true;
    scope = shadow?.host ?? null;
  }
  return false;
}

/** Whether text on the page, or the value of a field, may be recorded after redaction. */
export function isTextVisible(policy: Policy, element: Element | null): boolean {
  return (
    element !== null &&
    policy.isAllowed(element) &&
    !isSensitiveInput(element) &&
    !isBeingTyped(element)
  );
}
