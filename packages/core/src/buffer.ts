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

/**
 * Walks back in time and removes what a later change replaced, so that only the state at the start
 * of the window remains. Returns copies, because the buffer keeps the originals.
 */
class LatestState {
  private readonly seen = new Set<string>();

  /** True the first time, which is the latest because this walks back in time. */
  isLatest(key: string): boolean {
    if (this.seen.has(key)) return false;
    this.seen.add(key);
    return true;
  }

  field(id: number): boolean {
    this.seen.add(`attribute:${id}:value`).add(`attribute:${id}:checked`);
    return this.isLatest(`field:${id}`);
  }

  mutation(data: mutationData): mutationData {
    // In the order opposite to playback, which removes, then adds, then changes nodes.
    const texts = data.texts.filter((text) => this.isLatest(`text:${text.id}`));
    const attributes = data.attributes.map((change) => ({
      ...change,
      attributes: Object.fromEntries(
        Object.entries(change.attributes).filter(([name, value]) => {
          const key = `attribute:${change.id}:${name}`;
          // A style object holds only the properties that changed, so it replaces nothing.
          if (value !== null && typeof value === 'object') return !this.seen.has(key);
          return this.isLatest(key);
        }),
      ),
    }));
    const adds = [...data.adds]
      .reverse()
      .map((add) => ({ ...add, node: this.node(add.node) }))
      .reverse();
    for (const { id } of data.removes) this.seen.add(`removed:${id}`);
    return { ...data, texts, attributes, adds };
  }

  node(input: serializedNodeWithId, gone = false, unselected = false): serializedNodeWithId {
    const removed = gone || this.seen.has(`removed:${input.id}`);
    switch (input.type) {
      case NodeType.Text: {
        const latest = this.isLatest(`text:${input.id}`);
        return latest && !removed ? input : { ...input, textContent: '' };
      }
      case NodeType.Element: {
        const chosenLater = unselected || this.seen.has(`field:${input.id}`);
        const attributes = Object.fromEntries(
          Object.entries(input.attributes).filter(([name]) => {
            if (removed && CONTENT.includes(name)) return false;
            if (chosenLater && name === 'selected') return false;
            return this.isLatest(`attribute:${input.id}:${name}`);
          }),
        );
        const childNodes = input.childNodes.map((child) => this.node(child, removed, chosenLater));
        return { ...input, attributes, childNodes };
      }
      case NodeType.Document:
        return { ...input, childNodes: input.childNodes.map((child) => this.node(child, removed)) };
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
  const state = new LatestState();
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
