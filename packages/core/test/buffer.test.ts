import type { eventWithTime } from '@rrweb/types';
import { describe, expect, it } from 'vitest';
import { ReplayBuffer, dropOldInteractions } from '../src/buffer';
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

describe('dropOldInteractions', () => {
  const change = (timestamp: number, data: object): MaskedEvent =>
    ({ type: 3, data, timestamp }) as eventWithTime as MaskedEvent;

  it('keeps only what rebuilds the page at the start of the window', () => {
    const events = [
      meta(0),
      change(1, { source: 1, positions: [] }),
      change(2, { source: 2, type: 2, id: 5 }),
      change(3, { source: 3, id: 7, x: 0, y: 10 }),
      change(4, { source: 3, id: 7, x: 0, y: 20 }),
      change(5, { source: 5, id: 8, text: '*', isChecked: false }),
      change(6, { source: 5, id: 8, text: '**', isChecked: false }),
      change(7, { source: 14, ranges: [] }),
      change(8, {
        source: 0,
        adds: [],
        removes: [],
        attributes: [],
        texts: [
          { id: 9, value: 'old' },
          { id: 10, value: 'other' },
        ],
      }),
      change(9, {
        source: 0,
        adds: [],
        removes: [],
        attributes: [],
        texts: [{ id: 9, value: 'new' }],
      }),
      change(20, { source: 1, positions: [] }),
      change(21, { source: 2, type: 2, id: 5 }),
    ];
    const kept = dropOldInteractions(events, 10);
    expect(kept.map((event) => event.timestamp)).toEqual([0, 4, 6, 8, 9, 20, 21]);
    expect(JSON.stringify(kept)).not.toContain('"old"');
    expect(JSON.stringify(kept)).toContain('"other"');
  });
});
