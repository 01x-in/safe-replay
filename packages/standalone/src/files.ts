import { randomBytes } from 'node:crypto';
import {
  access,
  constants,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import type { Report } from '@safe-replay/server';
import * as z from 'zod/mini';
import type { Log } from './access';

const ID = /^[0-9a-f]{32}$/;
const DRAFT = /^\.new-[0-9a-f]{32}$/;
const BATCH = 32;
const EntrySchema = z.object({
  title: z.string(),
  description: z.string(),
  route: z.string(),
  savedAt: z.number(),
});

export interface Saved extends z.infer<typeof EntrySchema> {
  id: string;
}

export interface Listing {
  /** Newest first. */
  replays: Saved[];
  /** How many more are kept here, but could not be read. */
  unreadable: number;
}

/** Where replays are kept. Another kind of storage only has to implement this. */
export interface Store {
  save(report: Report, html: Uint8Array, savedAt?: number): Promise<string>;
  list(): Promise<Listing>;
  open(id: string): Promise<Uint8Array<ArrayBuffer> | null>;
  remove(id: string): Promise<void>;
  removeOlderThan(time: number): Promise<number>;
}

const isMissing = (error: unknown): boolean =>
  error instanceof Error &&
  'code' in error &&
  (error.code === 'ENOENT' || error.code === 'ENOTDIR');

/** Opens a few files at a time, because a process may only have so many open. */
async function inBatches<T, R>(items: T[], work: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  for (let start = 0; start < items.length; start += BATCH) {
    results.push(...(await Promise.all(items.slice(start, start + BATCH).map(work))));
  }
  return results;
}

/** One folder per replay, readable only by this server's user. Only one server may use it. */
export async function folderStore(
  folder: string,
  maxBytes = Infinity,
  log: Log = () => undefined,
): Promise<Store> {
  try {
    await mkdir(folder, { recursive: true, mode: 0o700 });
    await access(folder, constants.W_OK);
    // Left behind if the server was stopped while saving. They would never be listed or deleted.
    const drafts = (await readdir(folder)).filter((name) => DRAFT.test(name));
    await inBatches(drafts, (name) => rm(join(folder, name), { recursive: true, force: true }));
  } catch (error) {
    throw new Error(`Settings:\n- DATA_DIR ${folder} cannot be written to`, { cause: error });
  }

  const savedIds = async (): Promise<string[]> =>
    (await readdir(folder)).filter((name) => ID.test(name));

  async function hasReplay(id: string): Promise<boolean> {
    try {
      await stat(join(folder, id, 'replay.html'));
      return true;
    } catch (error) {
      return !isMissing(error);
    }
  }

  async function read(id: string): Promise<Saved | 'missing' | 'unreadable'> {
    let text: string;
    try {
      text = await readFile(join(folder, id, 'report.json'), 'utf8');
    } catch (error) {
      if (isMissing(error) && !(await hasReplay(id))) return 'missing'; // Deleted a moment ago.
      // Not thrown, because one bad entry must not hide the others.
      log(`Replay ${id} cannot be read`, error);
      return 'unreadable';
    }
    try {
      return { id, ...EntrySchema.parse(JSON.parse(text)) };
    } catch {
      log(`Replay ${id} has a damaged report.json`);
      return 'unreadable';
    }
  }

  /** Falls back to the age of the folder, so an unreadable replay is not kept forever. */
  async function isOlderThan(id: string, time: number): Promise<boolean> {
    const saved = await read(id);
    const age = typeof saved === 'string' ? (await stat(join(folder, id))).mtimeMs : saved.savedAt;
    return age < time;
  }

  async function sizeOf(path: string): Promise<number> {
    try {
      return (await stat(path)).size;
    } catch (error) {
      if (isMissing(error)) return 0;
      throw error;
    }
  }

  async function measure(): Promise<number> {
    const paths = (await savedIds()).flatMap((id) => [
      join(folder, id, 'replay.html'),
      join(folder, id, 'report.json'),
    ]);
    return (await inBatches(paths, sizeOf)).reduce((sum, size) => sum + size, 0);
  }

  // Remembered, so that not every save has to look at every file. Unknown after a deletion.
  let usedBytes: number | undefined;

  async function makeSureItFits(size: number): Promise<void> {
    usedBytes ??= await measure();
    if (usedBytes + size > maxBytes) usedBytes = await measure();
    if (usedBytes + size > maxBytes) {
      throw new Error('Storage is full. Delete replays, or raise MAX_STORAGE_MB');
    }
  }

  async function write(report: Report, html: Uint8Array, savedAt: number): Promise<string> {
    const { title, description, route } = report;
    const entry = Buffer.from(JSON.stringify({ title, description, route, savedAt }));
    const size = html.byteLength + entry.byteLength;
    if (maxBytes < Infinity) await makeSureItFits(size);
    const id = randomBytes(16).toString('hex');
    const draft = join(folder, `.new-${id}`);
    await mkdir(draft, { mode: 0o700 });
    try {
      await writeFile(join(draft, 'replay.html'), html, { mode: 0o600 });
      await writeFile(join(draft, 'report.json'), entry, { mode: 0o600 });
      // Renamed last, so a replay is never listed half-written.
      await rename(draft, join(folder, id));
      if (usedBytes !== undefined) usedBytes += size;
    } catch (error) {
      await rm(draft, { recursive: true, force: true });
      throw error;
    }
    return id;
  }

  let lastSave: Promise<unknown> = Promise.resolve();
  const store: Store = {
    save(report, html, savedAt = Date.now()) {
      if (maxBytes === Infinity) return write(report, html, savedAt);
      // One at a time, so reports that arrive together cannot all pass the storage check.
      const saved = lastSave.then(() => write(report, html, savedAt));
      lastSave = saved.catch(() => undefined);
      return saved;
    },
    async list() {
      const entries = await inBatches(await savedIds(), read);
      return {
        replays: entries
          .filter((entry) => typeof entry !== 'string')
          .sort((a, b) => b.savedAt - a.savedAt),
        unreadable: entries.filter((entry) => entry === 'unreadable').length,
      };
    },
    async open(id) {
      if (!ID.test(id)) return null;
      try {
        return new Uint8Array(await readFile(join(folder, id, 'replay.html')));
      } catch (error) {
        if (isMissing(error)) return null;
        throw error;
      }
    },
    async remove(id) {
      if (!ID.test(id)) return;
      // The replay goes first: one without a report.json would be listed as unreadable.
      await rm(join(folder, id, 'replay.html'), { recursive: true, force: true });
      await rm(join(folder, id), { recursive: true, force: true });
      usedBytes = undefined;
    },
    async removeOlderThan(time) {
      const removed = await inBatches(await savedIds(), async (id) => {
        try {
          if (!(await isOlderThan(id, time))) return false;
          await store.remove(id);
          return true;
        } catch (error) {
          // The others must still be deleted on time.
          if (!isMissing(error)) log(`Replay ${id} could not be deleted`, error);
          return false;
        }
      });
      return removed.filter(Boolean).length;
    },
  };
  return store;
}
