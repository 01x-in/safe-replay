import { type IncomingMessage, type ServerResponse, createServer } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream } from 'node:stream/web';
import { createApp } from './app';
import { folderStore } from './files';
import { type Settings, readSettings } from './settings';

const DAY_MS = 24 * 60 * 60 * 1000;

function log(message: string, error?: unknown): void {
  console.error(message, ...(error === undefined ? [] : [error]));
}

function toRequest(incoming: IncomingMessage): Request {
  const headers = new Headers();
  for (const [name, value] of Object.entries(incoming.headers)) {
    if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(', ') : value);
  }
  const method = incoming.method ?? 'GET';
  const init: RequestInit & { duplex: 'half' } = { method, headers, duplex: 'half' };
  // Streamed, so an oversized upload is refused before it fills the memory.
  if (method === 'POST') init.body = Readable.toWeb(incoming) as RequestInit['body'] & {};
  return new Request(`http://server${incoming.url ?? '/'}`, init);
}

async function reply(response: Response, outgoing: ServerResponse): Promise<void> {
  outgoing.writeHead(response.status, Object.fromEntries(response.headers));
  if (!response.body) {
    outgoing.end();
    return;
  }
  await pipeline(Readable.fromWeb(response.body as ReadableStream<Uint8Array>), outgoing);
}

async function start(settings: Settings): Promise<void> {
  const { files } = settings;
  const store = files ? await folderStore(files.folder, settings.maxStorageBytes) : undefined;
  if (store && files && files.keepDays > 0) {
    const clean = (): void => {
      store.removeOlderThan(Date.now() - files.keepDays * DAY_MS).then(
        (count) => count > 0 && console.log(`Deleted ${count} replays older than the limit`),
        (error: unknown) => log('Old replays could not be deleted', error),
      );
    };
    clean();
    setInterval(clean, 60 * 60 * 1000).unref();
  }
  const app = createApp(settings, { fetch, log, ...(store ? { store } : {}) });
  const server = createServer(async (incoming, outgoing) => {
    try {
      await reply(await app(toRequest(incoming)), outgoing);
    } catch (error) {
      log('Request failed', error);
      if (!outgoing.headersSent) outgoing.writeHead(500);
      outgoing.end();
    }
  });
  server.listen(settings.port, () => {
    console.log(`safe-replay is listening on port ${settings.port}`);
    if (!settings.viewer) console.log('No PUBLIC_URL, so tickets get no "Watch replay" link');
  });
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => {
      server.close(() => process.exit(0));
      server.closeIdleConnections();
    });
  }
}

try {
  await start(readSettings(process.env));
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}
