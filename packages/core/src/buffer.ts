import { EventType } from '@rrweb/types';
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
