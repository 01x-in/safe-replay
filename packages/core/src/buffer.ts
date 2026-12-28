import {
  EventType,
  IncrementalSource,
  type mutationData,
  NodeType,
  type serializedNodeWithId,
} from '@rrweb/types';
import type { MaskedEvent } from './sanitize';

/**
 * Rolling window of events. Playback must begin at a full snapshot, and rrweb emits a Meta event
 * right before each one, so events are kept and dropped in whole Meta-to-Meta segments.
 */
export class ReplayBuffer {
  private segments: MaskedEvent[][] = [];

  constructor(private readonly windowMs: number) {}

  push(event: MaskedEvent): void {
    if (event.type === EventType.Meta) {
      this.segments.push([]);
      this.trim(event.timestamp);
    }
    // Page-load events that arrive before the first snapshot cannot be played back.
    this.segments.at(-1)?.push(event);
  }

  read(now: number): MaskedEvent[] {
    this.trim(now);
    return this.segments.flat();
  }

  private trim(now: number): void {
    const cutoff = now - this.windowMs;
    // A segment is stale once the next one already covers the start of the window.
    while ((this.segments[1]?.[0]?.timestamp ?? Infinity) <= cutoff) this.segments.shift();
  }
}

const INTERACTIONS = new Set<IncrementalSource>([
  IncrementalSource.MouseMove,
  IncrementalSource.TouchMove,
  IncrementalSource.Drag,
  IncrementalSource.MouseInteraction,
  IncrementalSource.MediaInteraction,
  IncrementalSource.Selection,
]);

const CONTENT = ['value', 'checked', 'selected', 'title', 'alt', 'placeholder', 'aria-label', 'label'];

/** Follows the recorded page through time, to know what is on it at the start of the window. */
class PageModel {
  private readonly children = new Map<number, Set<number>>();
  private readonly parents = new Map<number, number>();
  private readonly tags = new Map<number, string>();
  private readonly values = new Map<number, string>();
  private readonly texts = new Map<number, string>();
  /** Lists where several options can be chosen. */
  private readonly multiple = new Set<number>();
  /** The chosen option of each `<select>`. */
  private readonly choices = new Map<number, number>();
  /** Null without a snapshot, because then nothing is known about the page. */
  private readonly attached: Set<number> | null;

  constructor(events: MaskedEvent[]) {
    let root: number | undefined;
    for (const event of events) {
      if (event.type === EventType.FullSnapshot) {
        this.children.clear();
        this.parents.clear();
        root = event.data.node.id;
        this.read(event.data.node);
      } else if (event.type !== EventType.IncrementalSnapshot) {
        continue;
      } else if (event.data.source === IncrementalSource.Mutation) {
        this.mutate(event.data);
      } else if (event.data.source === IncrementalSource.Input) {
        this.choose(event.data.id, event.data.text);
      }
    }
    this.attached = root === undefined ? null : new Set(this.below(root));
  }

  isAttached(id: number): boolean {
    return this.attached?.has(id) ?? true;
  }

  /** The value of a list at the start of the window, or null if the chosen option is gone. */
  listValue(id: number): string | null | undefined {
    const option = this.choices.get(id);
    if (option === undefined) return undefined;
    return this.isAttached(option) ? this.optionValue(option) : null;
  }

  ancestors(id: number): number[] {
    const found = new Set<number>();
    for (
      let node: number | undefined = id;
      node !== undefined && !found.has(node);
      node = this.parents.get(node)
    ) {
      found.add(node);
    }
    return [...found];
  }

  /** The node and everything inside it, in no useful order. */
  private below(id: number): number[] {
    // A set also visits what is added while it is being walked.
    const found = new Set([id]);
    for (const node of found) for (const child of this.children.get(node) ?? []) found.add(child);
    return [...found];
  }

  private optionValue(id: number): string {
    const text = (): string => this.below(id).map((child) => this.texts.get(child) ?? '').join('');
    return this.values.get(id) ?? text().replace(/\s+/g, ' ').trim();
  }

  private choose(id: number, value: string): void {
    if (this.tags.get(id) !== 'select') return;
    const option = this.below(id).find(
      (node) => this.tags.get(node) === 'option' && this.optionValue(node) === value,
    );
    if (option === undefined) this.choices.delete(id);
    else this.choices.set(id, option);
  }

  private noteMultiple(id: number, multiple: unknown): void {
    if (multiple === undefined) return;
    if (multiple === null || multiple === false) this.multiple.delete(id);
    else this.multiple.add(id);
  }

  /** The app can also choose an option, by marking it as selected. */
  private noteSelected(option: number, selected: unknown): void {
    if (selected === undefined || selected === null || selected === false) return;
    const list = this.ancestors(option).find((node) => this.tags.get(node) === 'select');
    // With several choices, a new one does not replace the choice of the user.
    if (list !== undefined && !this.multiple.has(list)) this.choices.set(list, option);
  }

  private mutate(data: mutationData): void {
    for (const { id } of data.removes) this.detach(id);
    for (const { node, parentId } of data.adds) {
      // An iframe that navigates gets a new document, and rrweb does not report the old one.
      if (node.type === NodeType.Document) this.forgetChildren(parentId);
      this.forget(node);
    }
    for (const { node, parentId } of data.adds) {
      this.attach(node.id, parentId);
      this.read(node);
    }
    for (const { id, attributes } of data.attributes) {
      if (typeof attributes.value === 'string') this.values.set(id, attributes.value);
      else if (attributes.value === null) this.values.delete(id);
      this.noteMultiple(id, attributes.multiple);
      this.noteSelected(id, attributes.selected);
    }
    for (const { id, value } of data.texts) this.texts.set(id, value ?? '');
  }

  private detach(id: number): void {
    const parent = this.parents.get(id);
    if (parent !== undefined) this.children.get(parent)?.delete(id);
    this.parents.delete(id);
  }

  private attach(id: number, parent: number): void {
    this.detach(id);
    this.parents.set(id, parent);
    this.children.set(parent, (this.children.get(parent) ?? new Set()).add(id));
  }

  private forgetChildren(id: number): void {
    for (const child of this.children.get(id) ?? []) this.parents.delete(child);
    this.children.delete(id);
  }

  /** rrweb records an added node anew, and lists its children again if they are still there. */
  private forget(node: serializedNodeWithId): void {
    this.forgetChildren(node.id);
    this.values.delete(node.id);
    this.choices.delete(node.id);
    if ('childNodes' in node) for (const child of node.childNodes) this.forget(child);
  }

  private read(node: serializedNodeWithId): void {
    if (node.type === NodeType.Text) this.texts.set(node.id, node.textContent);
    if (node.type === NodeType.Element) {
      this.tags.set(node.id, node.tagName);
      this.noteMultiple(node.id, node.attributes.multiple ?? null);
    }
    if ('childNodes' in node) {
      for (const child of node.childNodes) {
        this.attach(child.id, node.id);
        this.read(child);
      }
    }
    if (node.type !== NodeType.Element) return;
    if (node.tagName === 'option') this.noteSelected(node.id, node.attributes.selected);
    const { value } = node.attributes;
    if (typeof value !== 'string') return;
    this.values.set(node.id, value);
    this.choose(node.id, value);
  }
}

/**
 * Walks back in time and removes what a later change replaced, so that only the state at the start
 * of the window remains. Returns copies, because the buffer keeps the originals.
 */
class LatestState {
  private readonly seen = new Set<string>();
  private readonly recordedAgain = new Set<number>();

  constructor(private readonly page: PageModel) {}

  /** True the first time, which is the latest because this walks back in time. */
  isLatest(key: string): boolean {
    if (this.seen.has(key)) return false;
    this.seen.add(key);
    return true;
  }

  /** Whether the node was removed later, or was recorded again in full. */
  private isObsolete(id: number): boolean {
    return !this.page.isAttached(id) || this.recordedAgain.has(id);
  }

  /** The text of the field at the start of the window, or null if this input was replaced. */
  field(id: number, text: string): string | null {
    if (this.isObsolete(id)) return null;
    this.seen.add(`attribute:${id}:value`).add(`attribute:${id}:checked`);
    if (!this.isLatest(`field:${id}`)) return null;
    const value = this.page.listValue(id);
    return value === undefined ? text : value;
  }

  /** Whether the user chose an option later in the list that contains this node. */
  private isChosenLater(id: number): boolean {
    return this.page.ancestors(id).some((node) => this.seen.has(`field:${node}`));
  }

  mutation(data: mutationData): mutationData {
    // In the order opposite to playback, which removes, then adds, then changes nodes.
    const texts = data.texts.filter(
      ({ id }) => !this.isObsolete(id) && this.isLatest(`text:${id}`),
    );
    const attributes = data.attributes.map((change) => ({
      ...change,
      attributes: Object.fromEntries(
        Object.entries(change.attributes).filter(([name, value]) => {
          if (this.isObsolete(change.id) && CONTENT.includes(name)) return false;
          if (name === 'selected' && this.isChosenLater(change.id)) return false;
          const key = `attribute:${change.id}:${name}`;
          // A style object holds only the properties that changed, so it replaces nothing.
          if (value !== null && typeof value === 'object') return !this.seen.has(key);
          return this.isLatest(key);
        }),
      ),
    }));
    const adds = [...data.adds]
      .reverse()
      .map((add) => ({ ...add, node: this.node(add.node, this.isChosenLater(add.parentId)) }))
      .reverse();
    return { ...data, texts, attributes, adds };
  }

  node(input: serializedNodeWithId, unselected = false): serializedNodeWithId {
    const obsolete = this.isObsolete(input.id);
    this.recordedAgain.add(input.id);
    switch (input.type) {
      case NodeType.Text: {
        const latest = this.isLatest(`text:${input.id}`);
        return latest && !obsolete ? input : { ...input, textContent: '' };
      }
      case NodeType.Element: {
        const chosenLater = unselected || this.seen.has(`field:${input.id}`);
        const attributes = Object.fromEntries(
          Object.entries(input.attributes).filter(([name]) => {
            if (obsolete && CONTENT.includes(name)) return false;
            if (chosenLater && name === 'selected') return false;
            return this.isLatest(`attribute:${input.id}:${name}`);
          }),
        );
        // The value of a list is that of its option, which may have changed since.
        const value = this.page.listValue(input.id);
        if (value === null) delete attributes.value;
        else if (value !== undefined && 'value' in attributes) attributes.value = value;
        const childNodes = input.childNodes.map((child) => this.node(child, chosenLater));
        return { ...input, attributes, childNodes };
      }
      case NodeType.Document:
        return { ...input, childNodes: input.childNodes.map((child) => this.node(child)) };
      default:
        return input;
    }
  }
}

/**
 * Playback has to start at a snapshot that is older than the window. Of everything before `start`,
 * this keeps only what rebuilds the page: no pointer activity, and no values or texts that were
 * replaced or removed before the window began.
 */
export function dropOldInteractions(events: MaskedEvent[], start: number): MaskedEvent[] {
  const old = events.filter((event) => event.timestamp < start);
  const last = old.at(-1);
  if (!last) return [...events];
  const state = new LatestState(new PageModel(old));
  const kept: MaskedEvent[] = [];
  // Choices whose option changed later. They play last, when the option has its final value.
  const choices: MaskedEvent[] = [];
  for (const event of old.reverse()) {
    if (event.type === EventType.FullSnapshot) {
      kept.push({ ...event, data: { ...event.data, node: state.node(event.data.node) } });
    } else if (event.type !== EventType.IncrementalSnapshot) {
      kept.push(event);
    } else if (event.data.source === IncrementalSource.Input) {
      const text = state.field(event.data.id, event.data.text);
      if (text === event.data.text) kept.push(event);
      else if (text !== null) {
        choices.push({ ...event, timestamp: last.timestamp, data: { ...event.data, text } });
      }
    } else if (event.data.source === IncrementalSource.Scroll) {
      if (state.isLatest(`scroll:${event.data.id}`)) kept.push(event);
    } else if (event.data.source === IncrementalSource.Mutation) {
      kept.push({ ...event, data: { ...state.mutation(event.data), source: event.data.source } });
    } else if (!INTERACTIONS.has(event.data.source)) {
      kept.push(event);
    }
  }
  return [...kept.reverse(), ...choices, ...events.filter((event) => event.timestamp >= start)];
}
