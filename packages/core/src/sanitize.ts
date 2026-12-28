import {
  type attributeMutation,
  EventType,
  type eventWithTime,
  IncrementalSource,
  type incrementalData,
  NodeType,
  type serializedNodeWithId,
} from '@rrweb/types';
import type { Policy } from './policy';
import { maskText, redactPatterns, sanitizeCss, sanitizeCssValue } from './redact';

declare const masked: unique symbol;
/** An event that went through `createSanitizer`. The buffer accepts nothing else. */
export type MaskedEvent = eventWithTime & { readonly [masked]: true };

export type GetNode = (id: number) => Node | null;

type AttributeValue = string | number | true | null;

// Attributes that shape the page but do not carry content. All others are dropped.
const STRUCTURAL = new Set(
  (
    'class id type role dir lang width height colspan rowspan rel media rows cols size disabled ' +
    'readonly open hidden multiple tabindex aria-hidden aria-expanded aria-disabled ' +
    'viewbox d fill stroke stroke-width stroke-linecap stroke-linejoin fill-rule clip-rule ' +
    'cx cy r rx ry x y x1 y1 x2 y2 points transform preserveaspectratio xmlns'
  ).split(' '),
);
const RRWEB_LAYOUT = /^rr_(?:width|height|scroll|media)/;
// Attributes people can read, or that reveal an answer. Kept only on allowed elements.
const CONTENT = new Set(['title', 'alt', 'placeholder', 'aria-label', 'label', 'value']);
const STATE = new Set(['checked', 'selected']);

export function isSensitiveInput(element: Element): boolean {
  const type = element.getAttribute('type')?.toLowerCase();
  return type === 'password' || type === 'hidden';
}

/** Fields where the value is text. For a checkbox or radio button, the value is an answer. */
function isTextField(element: Element): boolean {
  if (element.tagName === 'TEXTAREA') return true;
  const type = element.getAttribute('type')?.toLowerCase();
  return element.tagName === 'INPUT' && type !== 'checkbox' && type !== 'radio';
}

export function createSanitizer(
  policy: Policy,
  getNode: GetNode,
): (event: eventWithTime) => MaskedEvent | null {
  const elementOf = (id: number): Element | null => {
    const node = getNode(id);
    return node?.nodeType === 1 ? (node as Element) : null;
  };

  const attribute = (
    tag: string,
    element: Element | null,
    name: string,
    value: AttributeValue,
    rel: unknown,
  ): AttributeValue | undefined => {
    const key = name.toLowerCase();
    if (value === null) return null;
    if (key === '_csstext') return typeof value === 'string' ? sanitizeCss(value) : undefined;
    if (key === 'style') return typeof value === 'string' ? sanitizeCssValue(value) : undefined;
    if (STRUCTURAL.has(key) || RRWEB_LAYOUT.test(key)) {
      return typeof value === 'string' ? redactPatterns(value) : value;
    }
    if (key === 'href' && tag === 'link' && rel === 'stylesheet' && typeof value === 'string') {
      return redactPatterns(value);
    }
    if (!element || isSensitiveInput(element)) return undefined;
    if (!policy.isAllowed(element)) {
      // Without this, typed text would vanish from the replay at every new snapshot.
      return key === 'value' && isTextField(element) ? maskText(String(value)) : undefined;
    }
    if (STATE.has(key)) return value;
    if (CONTENT.has(key)) return redactPatterns(String(value));
    // Allowed images keep their address but lose the query string, where tokens live.
    if (key === 'src' && tag === 'img' && typeof value === 'string') {
      return redactPatterns(value.replace(/[?#].*$/, ''));
    }
    return undefined;
  };

  const node = (input: serializedNodeWithId): serializedNodeWithId => {
    switch (input.type) {
      case NodeType.Element: {
        const element = elementOf(input.id);
        const attributes: typeof input.attributes = {};
        for (const [name, value] of Object.entries(input.attributes)) {
          const safe = attribute(input.tagName, element, name, value, input.attributes['rel']);
          if (safe !== undefined) attributes[name] = safe;
        }
        return { ...input, attributes, childNodes: input.childNodes.map(node) };
      }
      case NodeType.Document:
        return { ...input, childNodes: input.childNodes.map(node) };
      case NodeType.Text:
        // Other text was already handled by rrweb calling our maskTextFn.
        return input.isStyle ? { ...input, textContent: sanitizeCss(input.textContent) } : input;
      case NodeType.Comment:
        return { ...input, textContent: '' };
      default:
        return input;
    }
  };

  const attributeChange = (change: attributeMutation): attributeMutation => {
    const element = elementOf(change.id);
    const tag = element?.tagName.toLowerCase() ?? '';
    const attributes: attributeMutation['attributes'] = {};
    for (const [name, value] of Object.entries(change.attributes)) {
      if (value !== null && typeof value === 'object') {
        attributes[name] = Object.fromEntries(
          Object.entries(value).map(([property, entry]) => {
            if (typeof entry === 'string') return [property, sanitizeCssValue(entry)];
            if (Array.isArray(entry)) return [property, [sanitizeCssValue(entry[0]), entry[1]]];
            return [property, entry];
          }),
        );
        continue;
      }
      const safe = attribute(tag, element, name, value, element?.getAttribute('rel'));
      if (safe !== undefined) attributes[name] = safe === null ? null : String(safe);
    }
    return { ...change, attributes };
  };

  const incremental = (data: incrementalData): incrementalData | null => {
    switch (data.source) {
      case IncrementalSource.Mutation:
        return {
          ...data,
          adds: data.adds.map((add) => ({ ...add, node: node(add.node) })),
          attributes: data.attributes.map(attributeChange),
          texts: data.texts.map((text) =>
            getNode(text.id)?.parentElement?.tagName === 'STYLE'
              ? { ...text, value: sanitizeCss(text.value ?? '') }
              : text,
          ),
        };
      case IncrementalSource.Input: {
        const element = elementOf(data.id);
        const visible = element && policy.isAllowed(element) && !isSensitiveInput(element);
        return visible
          ? { ...data, text: redactPatterns(data.text) }
          : { ...data, text: maskText(data.text), isChecked: false };
      }
      case IncrementalSource.StyleSheetRule: {
        const result = { ...data };
        if (data.adds) {
          result.adds = data.adds.map((add) => ({ ...add, rule: sanitizeCss(add.rule) }));
        }
        if (data.replace) result.replace = sanitizeCss(data.replace);
        if (data.replaceSync) result.replaceSync = sanitizeCss(data.replaceSync);
        return result;
      }
      case IncrementalSource.StyleDeclaration:
        return data.set
          ? { ...data, set: { ...data.set, value: sanitizeCssValue(data.set.value ?? '') } }
          : data;
      case IncrementalSource.AdoptedStyleSheet:
        return data.styles
          ? {
              ...data,
              styles: data.styles.map((style) => ({
                ...style,
                rules: style.rules.map((rule) => ({ ...rule, rule: sanitizeCss(rule.rule) })),
              })),
            }
          : data;
      case IncrementalSource.MouseMove:
      case IncrementalSource.TouchMove:
      case IncrementalSource.Drag:
      case IncrementalSource.MouseInteraction:
      case IncrementalSource.Scroll:
      case IncrementalSource.ViewportResize:
      case IncrementalSource.MediaInteraction:
      case IncrementalSource.Selection:
        return data;
      default:
        // Canvas, fonts, logs and anything a future rrweb adds are dropped until reviewed.
        return null;
    }
  };

  const transform = (event: eventWithTime): eventWithTime | null => {
    switch (event.type) {
      case EventType.DomContentLoaded:
      case EventType.Load:
        return event;
      case EventType.Meta:
        return {
          ...event,
          data: { ...event.data, href: location.origin + policy.currentRoute() },
        };
      case EventType.FullSnapshot:
        return { ...event, data: { ...event.data, node: node(event.data.node) } };
      case EventType.IncrementalSnapshot: {
        const data = incremental(event.data);
        return data && { ...event, data };
      }
      default:
        return null;
    }
  };

  return (event) => {
    try {
      return transform(event) as MaskedEvent | null;
    } catch {
      // Losing an event can spoil a replay. Passing it on unmasked could leak PHI.
      return null;
    }
  };
}
