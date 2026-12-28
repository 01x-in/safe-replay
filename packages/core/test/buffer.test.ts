import type { eventWithTime } from '@rrweb/types';
import { describe, expect, it } from 'vitest';
import { ReplayBuffer } from '../src/buffer';
import type { MaskedEvent } from '../src/sanitize';

const meta = (timestamp: number): MaskedEvent =>
  ({ type: 4, data: { href: '', width: 1, height: 1 }, timestamp }) as eventWithTime as MaskedEvent;
const load = (timestamp: number): MaskedEvent =>
  ({ type: 1, data: {}, timestamp }) as eventWithTime as MaskedEvent;

describe('ReplayBuffer', () => {
  it('keeps the snapshot that precedes the window and drops older ones', () => {
    const buffer = new ReplayBuffer(30_000);
    for (const t of [0, 15_000, 30_000, 45_000, 60_000]) {
      buffer.push(meta(t));
      buffer.push(load(t + 1_000));
    }
    const events = buffer.read(70_000);
    expect(events[0]?.timestamp).toBe(30_000);
    expect(events.at(-1)?.timestamp).toBe(61_000);
  });

  it('never drops the only snapshot of an idle page', () => {
    const buffer = new ReplayBuffer(30_000);
    buffer.push(meta(0));
    expect(buffer.read(600_000)).toHaveLength(1);
  });
});
