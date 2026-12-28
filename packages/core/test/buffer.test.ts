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

  it('removes values and texts that were replaced before the window', () => {
    const text = (id: number, textContent: string): object => ({ type: 3, id, textContent });
    const element = (id: number, tagName: string, attributes: object, ...childNodes: object[]) => ({
      type: 2,
      id,
      tagName,
      attributes,
      childNodes,
    });
    const mutation = (parts: object): object => ({
      source: 0,
      adds: [],
      removes: [],
      attributes: [],
      texts: [],
      ...parts,
    });
    const snapshot = {
      type: 2,
      timestamp: 1,
      data: {
        initialOffset: { top: 0, left: 0 },
        node: element(
          1,
          'body',
          {},
          element(2, 'input', { class: 'kept', value: 'OLD typed' }),
          element(3, 'p', { title: 'OLD title' }, text(4, 'OLD text')),
          element(5, 'p', {}, text(6, 'OLD removed')),
          element(7, 'select', { value: 'OLD' }, element(8, 'option', { selected: true })),
          element(9, 'input', { value: 'untouched' }),
        ),
      },
    } as object as MaskedEvent;
    const events = [
      meta(0),
      snapshot,
      change(2, mutation({ attributes: [{ id: 2, attributes: { value: 'OLD attribute' } }] })),
      change(3, { source: 5, id: 2, text: 'new', isChecked: false }),
      change(4, { source: 5, id: 7, text: 'new', isChecked: false }),
      change(5, mutation({ texts: [{ id: 4, value: 'new text' }] })),
      change(6, mutation({ attributes: [{ id: 3, attributes: { title: 'new title' } }] })),
      change(7, mutation({ removes: [{ parentId: 1, id: 5 }] })),
      change(20, { source: 1, positions: [] }),
    ];
    const before = JSON.stringify(events);
    const kept = JSON.stringify(dropOldInteractions(events, 10));
    expect(kept).not.toMatch(/OLD|"selected"/);
    for (const part of ['untouched', 'kept', 'new text', 'new title', '"text":"new"']) {
      expect(kept).toContain(part);
    }
    // The buffer keeps using these events, for example for a second report.
    expect(JSON.stringify(events)).toBe(before);
  });

  describe('content that was removed before the window', () => {
    const text = (id: number, textContent: string): object => ({ type: 3, id, textContent });
    const element = (id: number, attributes: object, ...childNodes: object[]): object => ({
      type: 2,
      id,
      tagName: 'div',
      attributes,
      childNodes,
    });
    const mutation = (parts: object): object => ({
      source: 0,
      adds: [],
      removes: [],
      attributes: [],
      texts: [],
      ...parts,
    });
    const add = (parentId: number, node: object): object =>
      mutation({ adds: [{ parentId, nextId: null, node }] });
    const remove = (parentId: number, id: number): object =>
      mutation({ removes: [{ parentId, id }] });
    const snapshot = {
      type: 2,
      timestamp: 1,
      data: {
        initialOffset: { top: 0, left: 0 },
        node: element(1, {}, element(2, {}, element(3, {}, text(4, 'start'))), element(9, {})),
      },
    } as object as MaskedEvent;
    const keep = (...changes: object[]): string =>
      JSON.stringify(
        dropOldInteractions(
          [meta(0), snapshot, ...changes.map((data, index) => change(index + 2, data))],
          50,
        ),
      );

    it.each([
      ['text changed inside it', mutation({ texts: [{ id: 4, value: 'OLD' }] })],
      ['a value typed inside it', { source: 5, id: 3, text: 'OLD', isChecked: false }],
      ['a title set inside it', mutation({ attributes: [{ id: 3, attributes: { title: 'OLD' } }] })],
      ['an element added inside it', add(3, element(7, { title: 'OLD' }, text(8, 'OLD')))],
    ])('drops %s', (_name, data) => {
      expect(keep(data, remove(1, 2))).not.toContain('OLD');
      expect(keep(data)).toContain('OLD');
    });

    it('drops what an element held before it was removed and added again', () => {
      const kept = keep(
        { source: 5, id: 3, text: 'OLD', isChecked: false },
        mutation({ attributes: [{ id: 3, attributes: { title: 'OLD' } }] }),
        remove(2, 3),
        add(9, element(3, { value: 'new value' })),
        add(3, text(4, 'new text')),
      );
      expect(kept).not.toContain('OLD');
      expect(kept).toContain('new value');
      expect(kept).toContain('new text');
    });

    it('drops a child that was gone when its parent was added again', () => {
      const change = mutation({ texts: [{ id: 4, value: 'OLD' }] });
      const again = element(3, {});
      expect(keep(change, remove(2, 3), add(9, again))).not.toMatch(/OLD|start/);
      const nested = add(9, element(20, {}, again));
      expect(keep(change, remove(2, 3), nested)).not.toMatch(/OLD|start/);
    });

    it('keeps children in whatever order a mutation lists them', () => {
      const adds = [
        { parentId: 3, nextId: null, node: text(4, 'moved') },
        { parentId: 9, nextId: null, node: element(3, {}) },
      ];
      expect(keep(mutation({ removes: [{ parentId: 2, id: 3 }], adds }))).toContain('moved');
    });

    it('keeps content that only moved to another place', () => {
      const kept = keep(
        mutation({
          removes: [{ parentId: 2, id: 3 }],
          adds: [
            { parentId: 9, nextId: null, node: element(3, {}) },
            { parentId: 3, nextId: null, node: text(4, 'moved') },
          ],
        }),
        remove(1, 2),
      );
      expect(kept).toContain('moved');
    });

    it('drops the document that an iframe showed before', () => {
      const page = (id: number, value: string): object => ({
        type: 0,
        id,
        childNodes: [element(id + 1, { title: value }, text(id + 2, value))],
      });
      const kept = keep(add(9, page(20, 'OLD')), add(9, page(30, 'current')));
      expect(kept).not.toContain('OLD');
      expect(kept).toContain('current');
    });
  });

  describe('a choice in a list', () => {
    const node = (id: number, tagName: string, attributes: object, ...childNodes: object[]) => ({
      type: 2,
      id,
      tagName,
      attributes,
      childNodes,
    });
    const mutation = (parts: object): object => ({
      source: 0,
      adds: [],
      removes: [],
      attributes: [],
      texts: [],
      ...parts,
    });
    const setAttribute = (id: number, attributes: object): object =>
      mutation({ attributes: [{ id, attributes }] });
    const choose = (text: string): object => ({ source: 5, id: 2, text, isChecked: false });
    const snapshot = {
      type: 2,
      timestamp: 1,
      data: {
        initialOffset: { top: 0, left: 0 },
        node: node(
          1,
          'body',
          {},
          node(
            2,
            'select',
            { value: 'a' },
            node(3, 'optgroup', {}, node(4, 'option', { value: 'a', selected: true })),
            node(5, 'option', { value: 'b' }),
            node(6, 'option', {}, { type: 3, id: 7, textContent: 'plain' }),
          ),
        ),
      },
    } as object as MaskedEvent;
    const keep = (...changes: object[]): MaskedEvent[] =>
      dropOldInteractions(
        [meta(0), snapshot, ...changes.map((data, index) => change(index + 2, data)), meta(60)],
        50,
      );
    const inputs = (events: MaskedEvent[]): unknown[] =>
      events.flatMap((event) =>
        event.type === 3 && event.data.source === 5 ? [event.data.text] : [],
      );

    it('drops earlier marks on options once the user chose another one', () => {
      const added = mutation({
        adds: [{ parentId: 3, nextId: null, node: node(8, 'option', { selected: true }) }],
      });
      const kept = keep(setAttribute(5, { selected: true }), added, choose('plain'));
      expect(JSON.stringify(kept)).not.toContain('"selected"');
      expect(inputs(kept)).toEqual(['plain']);
      expect(JSON.stringify(keep(choose('plain'), added))).toContain('"selected"');
    });

    it.each([
      ['value', 'b', setAttribute(5, { value: 'renamed' })],
      ['text', 'plain', mutation({ texts: [{ id: 7, value: 'renamed' }] })],
    ])('keeps the choice when the %s of the option changes later', (_name, old, rename) => {
      const kept = keep(choose(old), rename);
      expect(inputs(kept)).toEqual(['renamed']);
      // It has to be played after the change, or playback cannot find the option.
      expect(kept.map((event) => event.timestamp)).toEqual([0, 1, 3, 3, 60]);
      expect(JSON.stringify(kept)).not.toContain(`"${old}"`);
    });

    it.each([
      ['marked', setAttribute(4, { selected: true })],
      [
        'added',
        mutation({
          adds: [{ parentId: 3, nextId: null, node: node(8, 'option', { value: 'a', selected: true }) }],
        }),
      ],
    ])('follows an option that the app %s as selected later', (_name, select) => {
      const kept = keep(choose('b'), setAttribute(5, { value: 'renamed' }), select);
      expect(inputs(kept)).toEqual(['a']);
      expect(inputs(keep(choose('b'), select))).toEqual(['a']);
      expect(inputs(keep(select, choose('b')))).toEqual(['b']);
    });

    it('keeps the choice of the user in a list that allows several', () => {
      const kept = keep(
        setAttribute(2, { multiple: '' }),
        choose('b'),
        setAttribute(4, { selected: true }),
      );
      expect(inputs(kept)).toEqual(['b']);
      expect(kept.map((event) => event.timestamp)).toEqual([0, 1, 2, 3, 4, 60]);
      expect(JSON.stringify(kept.at(-2))).toContain('"selected":true');
    });

    it('updates the value of the list itself when nothing was chosen', () => {
      const kept = JSON.stringify(keep(setAttribute(4, { value: 'renamed' })));
      expect(kept).not.toContain('"a"');
      expect(kept).toContain('"selected":true');
    });

    it('drops a choice whose option was removed', () => {
      const kept = keep(choose('b'), mutation({ removes: [{ parentId: 2, id: 5 }] }));
      expect(inputs(kept)).toEqual([]);
    });
  });
});
