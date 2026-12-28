import type { Policy } from './policy';

const SECRET_AUTOCOMPLETE =
  /(?:^|\s)(?:current-password|new-password|one-time-code|cc-[a-z-]+)(?:\s|$)/i;

const wasPassword = new WeakSet<Element>();

/** Never recorded, even when allowed. A password stays one after a "show password" button. */
export function isSensitiveInput(element: Element): boolean {
  const type = element.getAttribute('type')?.toLowerCase();
  if (type === 'password') wasPassword.add(element);
  return (
    type === 'hidden' ||
    wasPassword.has(element) ||
    element.hasAttribute('data-rr-is-password') ||
    SECRET_AUTOCOMPLETE.test(element.getAttribute('autocomplete') ?? '')
  );
}

/** Fields where the value is text. For a checkbox or radio button, the value is an answer. */
export function isTextField(element: Element): element is HTMLInputElement | HTMLTextAreaElement {
  if (element.tagName === 'TEXTAREA') return true;
  const type = element.getAttribute('type')?.toLowerCase();
  return element.tagName === 'INPUT' && type !== 'checkbox' && type !== 'radio';
}

const committed = new WeakMap<Element, string>();

/** Notes the value of a field when the user finishes it. Must start before rrweb listens. */
export function watchCommittedValues(): () => void {
  const onChange = (event: Event): void => {
    const target = event.composedPath()[0];
    if (target instanceof Element && isTextField(target)) committed.set(target, target.value);
  };
  window.addEventListener('change', onChange, true);
  return () => window.removeEventListener('change', onChange, true);
}

/**
 * Redaction cannot recognise half an email address or phone number, so text counts as unfinished
 * until the user leaves the field. Frames and shadow roots need no listener: they stay masked.
 */
function isBeingTyped(element: Element): boolean {
  const root = element.getRootNode();
  // No `instanceof` here: elements inside a frame have their own classes.
  const active =
    'host' in root ? (root as ShadowRoot).activeElement : element.ownerDocument.activeElement;
  if (!active) return false;
  if (isTextField(active)) return active === element && committed.get(active) !== active.value;
  return (
    'isContentEditable' in active && active.isContentEditable === true && active.contains(element)
  );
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
