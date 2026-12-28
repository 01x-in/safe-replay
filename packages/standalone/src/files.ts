import { randomBytes } from 'node:crypto';
import { access, constants, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Report } from '@safe-replay/server';
import * as z from 'zod/mini';

const ID = /^[0-9a-f]{32}$/;
const EntrySchema = z.object({
  title: z.string(),
  description: z.string(),
  route: z.string(),
  savedAt: z.number(),
});

export interface Saved extends z.infer<typeof EntrySchema> {
  id: string;
}

/** Where replays are kept. Another kind of storage only has to implement this. */
export interface Store {
  save(report: Report, html: Uint8Array, savedAt?: number): Promise<string>;
  /** Newest first. */
  list(): Promise<Saved[]>;
  open(id: string): Promise<Uint8Array<ArrayBuffer> | null>;
  remove(id: string): Promise<void>;
  removeOlderThan(time: number): Promise<number>;
}

const isMissing = (error: unknown): boolean =>
  error instanceof Error && 'code' in error && error.code === 'ENOENT';

/** One folder per replay, readable only by this server's user. */
export async function folderStore(folder: string, maxBytes = Infinity): Promise<Store> {
  try {
    await mkdir(folder, { recursive: true, mode: 0o700 });
    await readdir(folder);
    await access(folder, constants.W_OK);
  } catch (error) {
    throw new Error(`Settings:\n- DATA_DIR ${folder} cannot be written to`, { cause: error });
  }

  async function read(id: string): Promise<Saved | null> {
    try {
      const entry = JSON.parse(await readFile(join(folder, id, 'report.json'), 'utf8'));
      return { id, ...EntrySchema.parse(entry) };
    } catch {
      return null; // Deleted a moment ago, or damaged. One bad entry must not hide the others.
    }
  }

  async function usedBytes(): Promise<number> {
    const entries = await readdir(folder, { recursive: true, withFileTypes: true });
    const sizes = entries
      .filter((entry) => entry.isFile())
      .map(async ({ parentPath, name }) => {
        try {
          return (await stat(join(parentPath, name))).size;
        } catch {
          return 0; // Deleted a moment ago.
        }
      });
    return (await Promise.all(sizes)).reduce((sum, size) => sum + size, 0);
  }

  async function write(report: Report, html: Uint8Array, savedAt: number): Promise<string> {
    const { title, description, route } = report;
    const entry = Buffer.from(JSON.stringify({ title, description, route, savedAt }));
    if (
      maxBytes < Infinity &&
      (await usedBytes()) + html.byteLength + entry.byteLength > maxBytes
    ) {
      throw new Error('Storage is full. Delete replays, or raise MAX_STORAGE_MB');
    }
    const id = randomBytes(16).toString('hex');
    const draft = join(folder, `.new-${id}`);
    await mkdir(draft, { mode: 0o700 });
    try {
      await writeFile(join(draft, 'replay.html'), html, { mode: 0o600 });
      await writeFile(join(draft, 'report.json'), entry, { mode: 0o600 });
      // Renamed last, so a replay is never listed half-written.
      await rename(draft, join(folder, id));
    } catch (error) {
      await rm(draft, { recursive: true, force: true });
      throw error;
    }
    return id;
  }

  let lastSave: Promise<unknown> = Promise.resolve();
  const store: Store = {
    save(report, html, savedAt = Date.now()) {
      // One at a time, so reports that arrive together cannot all pass the storage check.
      const saved = lastSave.then(() => write(report, html, savedAt));
      lastSave = saved.catch(() => undefined);
      return saved;
    },
    async list() {
      const ids = (await readdir(folder)).filter((name) => ID.test(name));
      const saved = (await Promise.all(ids.map(read))).filter((entry) => entry !== null);
      return saved.sort((a, b) => b.savedAt - a.savedAt);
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
      if (ID.test(id)) await rm(join(folder, id), { recursive: true, force: true });
    },
    async removeOlderThan(time) {
      const old = (await store.list()).filter(({ savedAt }) => savedAt < time);
      for (const { id } of old) await store.remove(id);
      return old.length;
    },
  };
  return store;
}
