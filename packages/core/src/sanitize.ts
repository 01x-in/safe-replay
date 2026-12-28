import {
  type attributeMutation,
  EventType,
  type eventWithTime,
  IncrementalSource,
  type incrementalData,
  type mutationData,
  NodeType,
  type serializedNodeWithId,
  type textMutation,
} from '@rrweb/types';
import { isSensitiveInput, isTextField, isTextVisible } from './fields';
import type { Policy } from './policy';
import { cleanUrl, maskText, redactPatterns, sanitizeCss, sanitizeCssValue } from './redact';
import { createRunRedactor } from './runs';

declare const masked: unique symbol;
/** An event that went through `createSanitizer`. The buffer accepts nothing else. */
export type MaskedEvent = eventWithTime & { readonly [masked]: true };

/** The part of rrweb's mirror that links its ids to the page. */
export interface NodeIds {
  getNode(id: number): Node | null;
  getId(node: Node): number;
}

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

export function createSanitizer(
  policy: Policy,
  ids: NodeIds,
): (event: eventWithTime) => MaskedEvent | null {
  const getNode = (id: number): Node | null => ids.getNode(id);
  const elementOf = (id: number): Element | null => {
    const node = getNode(id);
    return node?.nodeType === 1 ? (node as Element) : null;
  };

  const runs = createRunRedactor();

  /** The node itself if it is an element, or the element that a shadow root belongs to. */
  const elementFor = (node: Node | null | undefined): Element | null => {
    const owner = node && 'host' in node ? (node as ShadowRoot).host : node;
    return owner?.nodeType === 1 ? (owner as Element) : null;
  };

  /** rrweb skips our mask function for some text, such as text directly in a shadow root. */
  const pageText = (id: number, text: string): string => {
    const node = getNode(id);
    const element = elementFor(node?.parentNode);
    if (!isTextVisible(policy, element)) return maskText(text);
    // rrweb replaces the text of these on purpose, so the text on the page must not be used.
    const replaced = /^(?:script|noscript|textarea)$/i.test(element?.tagName ?? '');
    return node?.nodeType === 3 && !replaced ? runs.redact(node as Text) : redactPatterns(text);
  };

  const isStyle = (id: number): boolean =>
    elementFor(getNode(id)?.parentNode)?.tagName.toLowerCase() === 'style';

  /**
   * Texts that did not change themselves, but whose neighbour did: "jane" can be shown next to
   * " is ready", but not next to "@example.org". rrweb does not report these.
   */
  const neighbourTexts = (data: mutationData): textMutation[] => {
    const parents = new Set<Node>();
    const note = (node: Node | null | undefined): void => {
      const element = elementFor(node);
      // Skips masked areas, so that a busy page costs nothing extra.
      if (!node || !element) return;
      if (policy.isAllowed(element) || policy.isAllowed(element.parentElement)) parents.add(node);
    };
    for (const text of data.texts) note(getNode(text.id)?.parentNode);
    for (const change of [...data.adds, ...data.removes]) note(getNode(change.parentId));
    const reported = new Set(data.texts.map((text) => text.id));
    return [...parents]
      .flatMap((parent) => runs.affectedBy(parent))
      .filter((node) => isTextVisible(policy, elementFor(node.parentNode)))
      .map((node) => ({ id: ids.getId(node), value: node.data }))
      .filter((text) => text.id > 0 && !reported.has(text.id));
  };

  /** rrweb still reports changes inside a blocked element when they happen in its shadow root. */
  const insideBlocked = (id: number): boolean =>
    policy.isBlocked(elementFor(getNode(id)?.parentNode));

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
      return cleanUrl(value);
    }
    if (!element || isSensitiveInput(element)) return undefined;
    if (!policy.isAllowed(element)) {
      // Without this, typed text would vanish from the replay at every new snapshot.
      return key === 'value' && isTextField(element) ? maskText(String(value)) : undefined;
    }
    if (key === 'value' && isTextField(element) && !isTextVisible(policy, element)) {
      return maskText(String(value));
    }
    if (STATE.has(key)) return value;
    if (CONTENT.has(key)) return redactPatterns(String(value));
    // Allowed images keep their address but lose the query string, where tokens live.
    if (key === 'src' && tag === 'img' && typeof value === 'string') {
      return cleanUrl(value);
    }
    return undefined;
  };

  const node = (input: serializedNodeWithId): serializedNodeWithId => {
    switch (input.type) {
      case NodeType.Element: {
        const element = elementOf(input.id);
        // Notes password fields now, in case the page shows the password later.
        if (element) isSensitiveInput(element);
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
        return {
          ...input,
          textContent: input.isStyle || isStyle(input.id)
            ? sanitizeCss(input.textContent)
            : pageText(input.id, input.textContent),
        };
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
      case IncrementalSource.Mutation: {
        const adds = data.adds.filter(
          (add) => !policy.isBlocked(elementFor(getNode(add.parentId))),
        );
        const added = new Set<number>();
        const note = (input: serializedNodeWithId): void => {
          added.add(input.id);
          if ('childNodes' in input) input.childNodes.forEach(note);
        };
        for (const add of adds) note(add.node);
        const texts = [
          ...data.texts,
          ...neighbourTexts(data).filter((text) => !added.has(text.id)),
        ].filter((text) => !insideBlocked(text.id));
        return {
          ...data,
          adds: adds.map((add) => ({ ...add, node: node(add.node) })),
          attributes: data.attributes
            .filter((change) => !insideBlocked(change.id))
            .map(attributeChange),
          texts: texts.map(({ id, value }) => {
            if (value === null) return { id, value };
            return { id, value: isStyle(id) ? sanitizeCss(value) : pageText(id, value) };
          }),
        };
      }
      case IncrementalSource.Input: {
        if (policy.isBlocked(elementOf(data.id))) return null;
        return isTextVisible(policy, elementOf(data.id))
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
      runs.reset();
      return transform(event) as MaskedEvent | null;
    } catch {
      // Losing an event can spoil a replay. Passing it on unmasked could leak PHI.
      return null;
    }
  };
}
