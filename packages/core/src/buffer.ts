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

/** The ids of the nodes that are on the page after these events, or null without a snapshot. */
function findAttached(events: MaskedEvent[]): Set<number> | null {
  const children = new Map<number, Set<number>>();
  const parents = new Map<number, number>();
  let root: number | undefined;

  const detach = (id: number): void => {
    const parent = parents.get(id);
    if (parent !== undefined) children.get(parent)?.delete(id);
    parents.delete(id);
  };
  const attach = (id: number, parent: number): void => {
    detach(id);
    parents.set(id, parent);
    const siblings = children.get(parent) ?? new Set();
    children.set(parent, siblings.add(id));
  };
  /** rrweb records an added node anew, and lists its children again if they are still there. */
  const forgetChildren = (node: serializedNodeWithId): void => {
    for (const id of children.get(node.id) ?? []) parents.delete(id);
    children.delete(node.id);
    if ('childNodes' in node) node.childNodes.forEach(forgetChildren);
  };
  const attachChildren = (node: serializedNodeWithId): void => {
    if (!('childNodes' in node)) return;
    for (const child of node.childNodes) {
      attach(child.id, node.id);
      attachChildren(child);
    }
  };

  for (const event of events) {
    if (event.type === EventType.FullSnapshot) {
      children.clear();
      parents.clear();
      root = event.data.node.id;
      attachChildren(event.data.node);
    } else if (
      event.type === EventType.IncrementalSnapshot &&
      event.data.source === IncrementalSource.Mutation
    ) {
      for (const { id } of event.data.removes) detach(id);
      for (const { node } of event.data.adds) forgetChildren(node);
      for (const { node, parentId } of event.data.adds) {
        attach(node.id, parentId);
        attachChildren(node);
      }
    }
  }

  if (root === undefined) return null;
  // A set also visits what is added while it is being walked.
  const attached = new Set([root]);
  for (const id of attached) for (const child of children.get(id) ?? []) attached.add(child);
  return attached;
}

/**
 * Walks back in time and removes what a later change replaced, so that only the state at the start
 * of the window remains. Returns copies, because the buffer keeps the originals.
 */
class LatestState {
  private readonly seen = new Set<string>();
  private readonly recordedAgain = new Set<number>();

  /** `attached` holds the nodes that are still on the page at the start of the window. */
  constructor(private readonly attached: Set<number> | null) {}

  /** True the first time, which is the latest because this walks back in time. */
  isLatest(key: string): boolean {
    if (this.seen.has(key)) return false;
    this.seen.add(key);
    return true;
  }

  /** Whether the node was removed later, or was recorded again in full. */
  private isObsolete(id: number): boolean {
    return this.attached?.has(id) === false || this.recordedAgain.has(id);
  }

  field(id: number): boolean {
    if (this.isObsolete(id)) return false;
    this.seen.add(`attribute:${id}:value`).add(`attribute:${id}:checked`);
    return this.isLatest(`field:${id}`);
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
          const key = `attribute:${change.id}:${name}`;
          // A style object holds only the properties that changed, so it replaces nothing.
          if (value !== null && typeof value === 'object') return !this.seen.has(key);
          return this.isLatest(key);
        }),
      ),
    }));
    const adds = [...data.adds]
      .reverse()
      .map((add) => ({
        ...add,
        node: this.node(add.node, this.seen.has(`field:${add.parentId}`)),
      }))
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
  const state = new LatestState(findAttached(old));
  const kept: MaskedEvent[] = [];
  for (const event of [...events].reverse()) {
    if (event.timestamp >= start) {
      kept.push(event);
    } else if (event.type === EventType.FullSnapshot) {
      kept.push({ ...event, data: { ...event.data, node: state.node(event.data.node) } });
    } else if (event.type !== EventType.IncrementalSnapshot) {
      kept.push(event);
    } else if (event.data.source === IncrementalSource.Input) {
      if (state.field(event.data.id)) kept.push(event);
    } else if (event.data.source === IncrementalSource.Scroll) {
      if (state.isLatest(`scroll:${event.data.id}`)) kept.push(event);
    } else if (event.data.source === IncrementalSource.Mutation) {
      kept.push({ ...event, data: { ...state.mutation(event.data), source: event.data.source } });
    } else if (!INTERACTIONS.has(event.data.source)) {
      kept.push(event);
    }
  }
  return kept.reverse();
}
