import { EventType, IncrementalSource } from '@rrweb/types';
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

/**
 * Playback has to start at a snapshot that is older than the window. Of everything before `start`,
 * this keeps only what rebuilds the page: no pointer activity, and only the last value of each
 * field, scroll position and text.
 */
export function dropOldInteractions(events: MaskedEvent[], start: number): MaskedEvent[] {
  const seen = new Set<string>();
  const isLatest = (key: string): boolean => {
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  };
  const kept: MaskedEvent[] = [];
  for (const event of [...events].reverse()) {
    if (event.timestamp >= start || event.type !== EventType.IncrementalSnapshot) {
      kept.push(event);
      continue;
    }
    const { data } = event;
    if (INTERACTIONS.has(data.source)) continue;
    if (data.source === IncrementalSource.Input || data.source === IncrementalSource.Scroll) {
      if (isLatest(`${data.source}:${data.id}`)) kept.push(event);
    } else if (data.source === IncrementalSource.Mutation) {
      const texts = data.texts.filter((text) => isLatest(`text:${text.id}`));
      kept.push({ ...event, data: { ...data, texts } });
    } else {
      kept.push(event);
    }
  }
  return kept.reverse();
}
