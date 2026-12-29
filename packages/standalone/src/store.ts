import { randomBytes } from 'node:crypto';
import { chmod, mkdir, open } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Report } from '@safe-replay/server';
import { desc, eq, lt } from 'drizzle-orm';
import { blob, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { type SqliteRemoteDatabase, drizzle } from 'drizzle-orm/sqlite-proxy';
import * as z from 'zod/mini';
import type { Log } from './access';

const FILE = 'replays.db';
/** Increase this when a recording can no longer be passed to the player as it was saved. */
const FORMAT = 1;
const SQLITE_FULL = 13;

const replays = sqliteTable('replays', {
  id: text().primaryKey(),
  savedAt: integer('saved_at').notNull(),
  format: integer().notNull(),
  report: text().notNull(),
  // Last, so that the list does not have to read past it.
  recording: blob({ mode: 'buffer' }).notNull(),
});

// Drizzle has no calls for these. The table must match the one above.
const SETUP = `
  PRAGMA auto_vacuum = FULL;    -- The file shrinks after a deletion. Only works before the table exists.
  PRAGMA secure_delete = ON;    -- Deleted replays are overwritten, not only forgotten.
  PRAGMA journal_mode = DELETE; -- No second file that could still hold a deleted replay.
  CREATE TABLE IF NOT EXISTS replays (
    id TEXT PRIMARY KEY,
    saved_at INTEGER NOT NULL,
    format INTEGER NOT NULL,
    report TEXT NOT NULL,
    recording BLOB NOT NULL
  ) STRICT;
`;

const ReportSchema = z.object({
  title: z.string(),
  description: z.string(),
  route: z.string(),
  capturedAt: z.number(),
  replayFrom: z.number(),
  userAgent: z.string(),
});

export interface Saved {
  id: string;
  title: string;
  description: string;
  route: string;
  savedAt: number;
}

export interface Listing {
  /** Newest first. */
  replays: Saved[];
  /** How many more are kept here, but could not be read. */
  unreadable: number;
}

/** The two parts that the player is built from. `recording` is gzipped. */
export interface Recorded {
  report: Report;
  recording: Uint8Array;
}

/** Where replays are kept. Another kind of storage only has to implement this. */
export interface Store {
  save(report: Report, recording: Uint8Array, savedAt?: number): Promise<string>;
  list(): Promise<Listing>;
  open(id: string): Promise<Recorded | null>;
  remove(id: string): Promise<void>;
  removeOlderThan(time: number): Promise<number>;
}

/** Drizzle has no stable driver for Node's own SQLite yet, but accepts a function that runs queries. */
function connect(database: DatabaseSync): SqliteRemoteDatabase {
  return drizzle(async (query, params, method) => {
    const statement = database.prepare(query);
    if (method === 'run') {
      statement.run(...params);
      return { rows: [] };
    }
    statement.setReturnArrays(true);
    // `rows` is a single row for `get`, and undefined if there is none. The types do not say so.
    const rows: unknown = method === 'get' ? statement.get(...params) : statement.all(...params);
    return { rows: rows as unknown[] };
  });
}

function parseReport(format: number, value: string): Report | null {
  if (format !== FORMAT) return null;
  try {
    return ReportSchema.parse(JSON.parse(value));
  } catch {
    return null;
  }
}

/** Follows the causes, because Drizzle wraps the error from SQLite. */
function isFull(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return ('errcode' in error && error.errcode === SQLITE_FULL) || isFull(error.cause);
}

async function openDatabase(folder: string): Promise<DatabaseSync> {
  const path = join(folder, FILE);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  // Created here, because SQLite would let other users read it. Its journal gets the same mode.
  await (await open(path, 'a', 0o600)).close();
  await chmod(path, 0o600);
  const database = new DatabaseSync(path, { timeout: 2_000 });
  database.exec(SETUP);
  return database;
}

/** One SQLite file, readable only by this server's user. */
export async function openStore(
  folder: string,
  maxBytes = Infinity,
  log: Log = () => undefined,
): Promise<Store> {
  const database = await openDatabase(folder).catch((error: unknown) => {
    throw new Error(
      `Settings:\n- DATA_DIR ${folder} cannot be used. It must be writable, and ${FILE} in it must not be damaged`,
      { cause: error },
    );
  });
  const db = connect(database);
  const pageSize = Number(database.prepare('PRAGMA page_size').get()?.['page_size']);

  return {
    async save(report, recording, savedAt = Date.now()) {
      const id = randomBytes(16).toString('hex');
      const row = { id, savedAt, format: FORMAT, report: JSON.stringify(report) };
      // SQLite itself refuses to grow past this. Repeated for each save, because it never sets a
      // limit below the current size, which matters after MAX_STORAGE_MB was lowered.
      if (maxBytes < Infinity) {
        database.exec(`PRAGMA max_page_count = ${Math.max(1, Math.floor(maxBytes / pageSize))}`);
      }
      try {
        await db.insert(replays).values({ ...row, recording: Buffer.from(recording) });
      } catch (error) {
        // Not passed on as it is: Drizzle puts the values into the message, so also what was typed.
        if (isFull(error)) {
          throw new Error('Storage is full. Delete replays, or raise MAX_STORAGE_MB');
        }
        throw new Error('The database refused the replay', {
          cause: error instanceof Error ? error.cause : undefined,
        });
      }
      return id;
    },
    async list() {
      const { id, savedAt, format, report } = replays;
      const rows = await db
        .select({ id, savedAt, format, report })
        .from(replays)
        .orderBy(desc(savedAt));
      const listed = rows.flatMap((row): Saved[] => {
        const parsed = parseReport(row.format, row.report);
        if (!parsed) {
          // Not thrown, because one bad entry must not hide the others.
          log(`Replay ${row.id} is damaged, or was saved by a newer version`);
          return [];
        }
        const { title, description, route } = parsed;
        return [{ id: row.id, title, description, route, savedAt: row.savedAt }];
      });
      return { replays: listed, unreadable: rows.length - listed.length };
    },
    async open(id) {
      const row = await db.select().from(replays).where(eq(replays.id, id)).get();
      if (!row) return null;
      const report = parseReport(row.format, row.report);
      if (!report) throw new Error(`Replay ${id} is damaged, or was saved by a newer version`);
      return { report, recording: new Uint8Array(row.recording) };
    },
    async remove(id) {
      await db.delete(replays).where(eq(replays.id, id));
    },
    async removeOlderThan(time) {
      const removed = await db
        .delete(replays)
        .where(lt(replays.savedAt, time))
        .returning({ id: replays.id });
      return removed.length;
    },
  };
}
