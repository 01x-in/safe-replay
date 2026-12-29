import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as NodeStream } from 'node:stream/web';
import type { Log } from './access';

const MAX_REQUEST_MS = 120_000;

/**
 * The upload as a web stream. `Readable.toWeb` closes the connection when reading stops early, so
 * the browser would never see the answer. Here the rest is received and thrown away instead.
 */
function readBody(incoming: IncomingMessage): { body: ReadableStream; discard: () => void } {
  let done = false;
  const discard = (): void => {
    done = true;
    incoming.resume();
  };
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      incoming.on('data', (chunk: Buffer) => {
        if (done) return;
        controller.enqueue(new Uint8Array(chunk));
        // Streamed, so an oversized upload is refused before it fills the memory.
        if ((controller.desiredSize ?? 0) <= 0) incoming.pause();
      });
      incoming.once('end', () => {
        if (!done) controller.close();
        done = true;
      });
      incoming.once('error', (error) => {
        if (!done) controller.error(error);
        done = true;
      });
    },
    pull() {
      incoming.resume();
    },
    cancel: discard,
  });
  return { body, discard };
}

function readHeaders(incoming: IncomingMessage): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(incoming.headers)) {
    if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(', ') : value);
  }
  return headers;
}

async function reply(response: Response, outgoing: ServerResponse): Promise<void> {
  if (outgoing.destroyed) return; // The client left, so nobody is waiting for the answer.
  outgoing.writeHead(response.status, Object.fromEntries(response.headers));
  if (!response.body) {
    outgoing.end();
    return;
  }
  await pipeline(Readable.fromWeb(response.body as NodeStream<Uint8Array>), outgoing);
}

/** Connects Node's server to the app, which only knows web requests and responses. */
export function createHttpServer(app: (request: Request) => Promise<Response>, log: Log): Server {
  const server = createServer(async (incoming, outgoing) => {
    const method = incoming.method ?? 'GET';
    const upload = method === 'POST' ? readBody(incoming) : null;
    const left = new AbortController();
    outgoing.once('close', () => {
      if (!outgoing.writableFinished) left.abort();
    });
    try {
      const init: RequestInit & { duplex: 'half' } = {
        method,
        headers: readHeaders(incoming),
        duplex: 'half',
        signal: left.signal,
        ...(upload ? { body: upload.body } : {}),
      };
      await reply(await app(new Request(`http://server${incoming.url ?? '/'}`, init)), outgoing);
    } catch (error) {
      log('Request failed', error);
      if (!outgoing.headersSent) outgoing.writeHead(500);
      outgoing.end();
    } finally {
      upload?.discard();
    }
  });
  server.requestTimeout = MAX_REQUEST_MS;
  return server;
}
