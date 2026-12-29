import { mkdir, mkdtemp, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it } from 'vitest';
import { type Store, openStore } from '../src/store';

const report = {
  title: 'Save fails',
  description: 'Details',
  route: '/patients/*',
  capturedAt: Date.UTC(2026, 0, 2),
  replayFrom: 5,
  userAgent: 'Test',
};
const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

let folder: string;
let store: Store;
let lines: string[];
const reopen = (maxBytes?: number): Promise<Store> =>
  openStore(folder, maxBytes, (line) => lines.push(line));
beforeEach(async () => {
  folder = join(await mkdtemp(join(tmpdir(), 'safe-replay-')), 'data');
  lines = [];
  store = await reopen();
});

/** Changes the file behind the store's back, as a damaged disk or a newer version would. */
function change(statement: string): void {
  const database = new DatabaseSync(join(folder, 'replays.db'));
  database.exec(statement);
  database.close();
}

const onDisk = async (): Promise<string> => {
  const names = await readdir(folder);
  return (await Promise.all(names.map((name) => readFile(join(folder, name), 'latin1')))).join('');
};

describe('openStore', () => {
  it('saves, lists newest first, opens and removes', async () => {
    const first = await store.save(report, bytes('one'), 1_000);
    const second = await store.save({ ...report, title: 'Second' }, bytes('two'), 2_000);
    expect(second).toMatch(/^[0-9a-f]{32}$/);
    const { replays, unreadable } = await store.list();
    expect(replays.map(({ id }) => id)).toEqual([second, first]);
    expect(replays[0]).toMatchObject({ title: 'Second', savedAt: 2_000 });
    expect(unreadable).toBe(0);
    // The player needs the whole report, not only what the list shows.
    expect(await store.open(first)).toEqual({ report, recording: bytes('one') });
    await store.remove(second);
    expect(await store.open(second)).toBeNull();
    expect((await store.list()).replays).toHaveLength(1);
  });

  it('keeps everything after a restart', async () => {
    const id = await store.save(report, bytes('one'), 1);
    expect(await (await reopen()).open(id)).toEqual({ report, recording: bytes('one') });
  });

  it('uses only its own file, readable only by this user', async () => {
    await mkdir(join(folder, 'lost+found'));
    await writeFile(join(folder, 'notes.txt'), 'mine');
    await store.save(report, bytes('one'));
    await (await reopen()).save(report, bytes('two'));
    expect((await readdir(folder)).sort()).toEqual(['lost+found', 'notes.txt', 'replays.db']);
    expect((await stat(folder)).mode & 0o777).toBe(0o700);
    expect((await stat(join(folder, 'replays.db'))).mode & 0o777).toBe(0o600);
  });

  it('leaves nothing of a deleted replay in the file', async () => {
    const texts = ['KEEP-1', 'GONE', 'KEEP-2'];
    const ids: string[] = [];
    for (const [index, text] of texts.entries()) {
      const recording = bytes(`${text}-RECORDING `.repeat(2_000));
      ids.push(await store.save({ ...report, title: `${text}-TITLE` }, recording, index));
    }
    expect(await onDisk()).toContain('GONE-RECORDING');
    await store.remove(ids[1] ?? '');
    const left = await onDisk();
    expect(left).not.toContain('GONE');
    expect(left).toContain('KEEP-1-RECORDING');
    expect(left).toContain('KEEP-2-TITLE');

    expect(await store.removeOlderThan(1)).toBe(1);
    expect(await onDisk()).not.toContain('KEEP-1');
  });

  it('gives the space of deleted replays back to the disk', async () => {
    const size = async (): Promise<number> => (await stat(join(folder, 'replays.db'))).size;
    const empty = await size();
    const id = await store.save(report, new Uint8Array(500_000));
    expect(await size()).toBeGreaterThan(500_000);
    await store.remove(id);
    expect(await size()).toBeLessThanOrEqual(empty + 4096);
  });

  it('removes only what is older than the limit', async () => {
    for (let time = 0; time < 80; time++) await store.save(report, bytes('x'), time);
    expect(await store.removeOlderThan(70)).toBe(70);
    const { replays } = await store.list();
    expect(replays.map(({ savedAt }) => savedAt)).toEqual([79, 78, 77, 76, 75, 74, 73, 72, 71, 70]);
  });

  it('stops at startup if the folder or the file cannot be used', async () => {
    await writeFile(join(folder, 'file'), '');
    await expect(openStore(join(folder, 'file'))).rejects.toThrow('DATA_DIR');
    const other = await mkdtemp(join(tmpdir(), 'safe-replay-'));
    await writeFile(
      join(other, 'replays.db'),
      'not a database, but long enough to look at'.repeat(99),
    );
    await expect(openStore(other)).rejects.toThrow('DATA_DIR');
  });
});

describe('a replay that cannot be read', () => {
  const damage = [
    ['a damaged report', `UPDATE replays SET report = '{'`],
    ['a report without its title', `UPDATE replays SET report = '{}'`],
    ['the format of a newer version', 'UPDATE replays SET format = 99'],
  ];

  it.each(damage)('is counted and logged, next to the others: %s', async (_name, statement) => {
    const broken = await store.save({ ...report, title: 'SECRET' }, bytes('x'), 1);
    change(statement ?? '');
    const fine = await store.save(report, bytes('y'), 2);
    const { replays, unreadable } = await store.list();
    expect(replays.map(({ id }) => id)).toEqual([fine]);
    expect(unreadable).toBe(1);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(broken);
    expect(lines[0]).not.toContain('SECRET');
    // "It may have been deleted" would be wrong here.
    await expect(store.open(broken)).rejects.toThrow(broken);
  });

  it('is still deleted on time', async () => {
    await store.save(report, bytes('x'), 1);
    change('UPDATE replays SET format = 99');
    expect(await store.removeOlderThan(2)).toBe(1);
    expect(await store.list()).toEqual({ replays: [], unreadable: 0 });
  });
});

describe('storage limit', () => {
  const recording = new Uint8Array(40_000);

  it('refuses to save past the limit, and never deletes a replay to make room', async () => {
    const small = await reopen(100_000);
    const first = await small.save(report, recording);
    await small.save(report, recording);
    await expect(small.save(report, recording)).rejects.toThrow('MAX_STORAGE_MB');
    expect((await small.list()).replays).toHaveLength(2);
    expect((await stat(join(folder, 'replays.db'))).size).toBeLessThanOrEqual(100_000);
    await small.remove(first);
    await small.save(report, recording);
    expect((await small.list()).replays).toHaveLength(2);
  });

  it('holds when many reports arrive at once, and a refused one does not block the next', async () => {
    const small = await reopen(100_000);
    const saves = await Promise.allSettled(
      Array.from({ length: 8 }, () => small.save(report, recording)),
    );
    expect(saves.filter(({ status }) => status === 'fulfilled')).toHaveLength(2);
    await small.save({ ...report, title: 'Small' }, bytes('x'));
    expect((await small.list()).replays).toHaveLength(3);
  });

  it('counts the text of the report too', async () => {
    const small = await reopen(100_000);
    const long = { ...report, description: 'x'.repeat(100_000) };
    await expect(small.save(long, bytes('x'))).rejects.toThrow('MAX_STORAGE_MB');
  });

  it('can be lowered below what is already stored, without losing anything', async () => {
    const kept = [await store.save(report, recording), await store.save(report, recording)];
    const small = await reopen(60_000);
    await expect(small.save(report, recording)).rejects.toThrow('MAX_STORAGE_MB');
    expect((await small.list()).replays).toHaveLength(2);
    await small.remove(kept[0] ?? '');
    await expect(small.save(report, recording)).rejects.toThrow('MAX_STORAGE_MB');
    await small.save(report, bytes('x'));
  });
});
