import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import type { Log } from '../src/access';
import { createHttpServer } from '../src/http';

type App = (request: Request) => Promise<Response>;

let close: () => void = () => undefined;
afterEach(() => close());

async function start(app: App, log: Log = () => undefined): Promise<number> {
  const server = createHttpServer(app, log);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  close = () => {
    server.closeAllConnections();
    server.close();
  };
  return (server.address() as AddressInfo).port;
}

/** Sends chunks without a size header, and keeps sending after the server has answered. */
function upload(port: number, chunks: number, size = 64 * 1024): Promise<number> {
  return new Promise((resolve, reject) => {
    const outgoing = httpRequest({ port, host: '127.0.0.1', method: 'POST', path: '/report' });
    let status = 0;
    outgoing.on('response', (response) => {
      status = response.statusCode ?? 0;
      response.resume();
      response.on('end', () => resolve(status));
    });
    outgoing.on('error', reject);
    const chunk = Buffer.alloc(size);
    const next = (left: number): void => {
      if (left === 0) outgoing.end();
      else outgoing.write(chunk, () => next(left - 1));
    };
    next(chunks);
  });
}

describe('createHttpServer', () => {
  it('passes the whole body on', async () => {
    const port = await start(async (request) =>
      Response.json((await request.arrayBuffer()).byteLength),
    );
    const response = await fetch(`http://127.0.0.1:${port}/`, {
      method: 'POST',
      body: new Uint8Array(300_000),
    });
    expect(await response.json()).toBe(300_000);
  });

  it('still answers when the app stops reading a large upload', async () => {
    const port = await start(async (request) => {
      const reader = request.body?.getReader();
      await reader?.read();
      await reader?.cancel();
      return new Response(null, { status: 413 });
    });
    expect(await upload(port, 100)).toBe(413);
  });

  it('still answers, again and again, when the app never reads the upload', async () => {
    const port = await start(async () => new Response(null, { status: 429 }));
    for (let i = 0; i < 3; i++) expect(await upload(port, 100)).toBe(429);
  });

  it('does not fill the log when clients leave before the answer', async () => {
    const lines: string[] = [];
    let answered = 0;
    const app: App = async (request) => {
      await request.arrayBuffer().catch(() => undefined);
      answered += 1;
      return new Response('too late', { status: 400 });
    };
    const port = await start(app, (line) => lines.push(line));
    const leaving = httpRequest({ port, host: '127.0.0.1', method: 'POST' });
    leaving.on('error', () => undefined);
    leaving.write('half', () => setTimeout(() => leaving.destroy(), 50));
    await expect.poll(() => answered).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(lines).toEqual([]);
  });

  it('tells the app when a client leaves, but not after a normal answer', async () => {
    const signals: AbortSignal[] = [];
    const port = await start((request) => {
      signals.push(request.signal);
      return request.url.endsWith('/wait')
        ? new Promise<Response>(() => undefined)
        : Promise.resolve(new Response('ok'));
    });
    await (await fetch(`http://127.0.0.1:${port}/`)).text();
    const leaving = httpRequest({ port, host: '127.0.0.1', method: 'POST', path: '/wait' });
    leaving.on('error', () => undefined);
    leaving.end('small');
    await expect.poll(() => signals.length).toBe(2);
    expect(signals[1]?.aborted).toBe(false);
    leaving.destroy();
    await expect.poll(() => signals[1]?.aborted).toBe(true);
    expect(signals[0]?.aborted).toBe(false);
  });

  it('answers 500 when the app fails', async () => {
    const port = await start(() => Promise.reject(new Error('broken')));
    expect((await fetch(`http://127.0.0.1:${port}/`)).status).toBe(500);
  });
});
