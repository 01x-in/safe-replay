import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app';
import { type Store, folderStore } from '../src/files';
import { readSettings } from '../src/settings';

const origin = 'https://app.test';
const password = 'correct horse battery';
const env = {
  ALLOWED_ORIGINS: origin,
  PUBLIC_URL: 'https://replays.test',
  VIEWER_PASSWORD: password,
  DATA_DIR: '/data',
};
const details = {
  title: 'Save fails',
  description: '',
  route: '/',
  capturedAt: 1,
  replayFrom: 0,
  userAgent: 'Test',
};

function send(from = origin, replay = gzipSync('[]')): Request {
  const body = new FormData();
  body.set('report', JSON.stringify(details));
  body.set('replay', new Blob([replay]), 'replay.json.gz');
  return new Request('http://server/report', { method: 'POST', body, headers: { origin: from } });
}

let folder: string;
let store: Store;
let calls: string[];
beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'safe-replay-'));
  store = await folderStore(folder);
  calls = [];
});
afterEach(() => {
  vi.useRealTimers();
});

const app = (settings: Record<string, string>, kept = store) =>
  createApp(readSettings(settings), {
    fetch: async (url) => {
      calls.push(url);
      return new Response(null, { status: 204 });
    },
    log: () => undefined,
    store: kept,
  });

describe('reports without a login check', () => {
  it('accepts a report without asking any backend, but not from other websites', async () => {
    const handle = app(env);
    expect((await handle(send())).status).toBe(201);
    expect((await handle(send('https://evil.test'))).status).toBe(403);
    expect(calls).toEqual([]);
    expect((await store.list()).replays).toHaveLength(1);
  });

  it('still needs the login for watching', async () => {
    const handle = app(env);
    await handle(send());
    const id = (await store.list()).replays[0]?.id;
    for (const path of ['/replays/', `/replays/${id}`]) {
      expect((await handle(new Request(`http://server${path}`))).status).toBe(401);
    }
  });

  it('accepts only so many a minute, then recovers', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: 1_000_000 });
    const handle = app({ ...env, REPORTS_PER_MINUTE: '2' });
    // Refused websites and empty requests must not use up the limit.
    for (let i = 0; i < 5; i++) {
      await handle(send('https://evil.test'));
      const empty = new Request('http://server/report', { method: 'POST', headers: { origin } });
      expect((await handle(empty)).status).toBe(400);
    }
    expect((await handle(send())).status).toBe(201);
    expect((await handle(send())).status).toBe(201);
    const refused = await handle(send());
    expect(refused.status).toBe(429);
    expect(refused.headers.get('retry-after')).toBe('60');
    expect(refused.headers.get('access-control-allow-origin')).toBe(origin);
    expect((await store.list()).replays).toHaveLength(2);
    vi.setSystemTime(1_060_000);
    expect((await handle(send())).status).toBe(201);
  });

  it('does not limit reports that the backend checks', async () => {
    const handle = app({ ...env, REPORT_AUTH_URL: 'http://api.test/me' });
    for (let i = 0; i < 40; i++) expect((await handle(send())).status).toBe(201);
    expect(calls).toHaveLength(40);
  });
});

describe('many reports at once', () => {
  /** A store that waits with saving until `release` is called. */
  function heldStore(): { slow: Store; saving: () => number; release: () => void } {
    let release: () => void = () => undefined;
    let saving = 0;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slow: Store = {
      ...store,
      async save(...args) {
        saving += 1;
        await held;
        return store.save(...args);
      },
    };
    return { slow, saving: () => saving, release: () => release() };
  }

  it('handles only so many, then accepts again', async () => {
    const { slow, saving, release } = heldStore();
    const handle = app(env, slow);
    const first = Array.from({ length: 10 }, () => handle(send()));
    await expect.poll(saving).toBe(10);
    expect((await handle(send())).status).toBe(503);
    release();
    for (const response of await Promise.all(first)) expect(response.status).toBe(201);
    expect((await handle(send())).status).toBe(201);
  });

  it('is not blocked by uploads that never finish', async () => {
    const handle = app(env);
    for (let i = 0; i < 50; i++) {
      const init: RequestInit & { duplex: 'half' } = {
        method: 'POST',
        headers: { origin },
        body: new ReadableStream(),
        duplex: 'half',
      };
      void handle(new Request('http://server/report', init));
    }
    expect((await handle(send())).status).toBe(201);
  });

  it('is not blocked by requests that wait for a slow login check', async () => {
    let asked = 0;
    const settings = readSettings({ ...env, REPORT_AUTH_URL: 'http://api.test/me' });
    const handle = createApp(settings, {
      fetch: () => {
        asked += 1;
        return asked <= 50
          ? new Promise<Response>(() => undefined)
          : Promise.resolve(new Response(null, { status: 204 }));
      },
      log: () => undefined,
      store,
    });
    for (let i = 0; i < 50; i++) void handle(send());
    expect((await handle(send())).status).toBe(201);
  });

  it('asks the backend about only so many at once, then accepts again', async () => {
    let asked = 0;
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const settings = readSettings({ ...env, REPORT_AUTH_URL: 'http://api.test/me' });
    const handle = createApp(settings, {
      async fetch() {
        asked += 1;
        await held;
        return new Response(null, { status: 401 });
      },
      log: () => undefined,
      store,
    });
    const answers = Array.from({ length: 150 }, () => handle(send()));
    const refused = await handle(send());
    expect(refused.status).toBe(503);
    expect(refused.headers.get('retry-after')).toBe('10');
    expect(asked).toBe(100);
    release();
    const statuses = (await Promise.all(answers)).map(({ status }) => status);
    expect(statuses.filter((status) => status === 401)).toHaveLength(100);
    expect((await handle(send())).status).toBe(401);
  });

  it('stops login checks when their clients leave, without a log line', async () => {
    const lines: string[] = [];
    let asked = 0;
    const settings = readSettings({ ...env, REPORT_AUTH_URL: 'http://api.test/me' });
    const handle = createApp(settings, {
      fetch: (_url, { signal }) => {
        asked += 1;
        if (asked > 100) return Promise.resolve(new Response(null, { status: 204 }));
        return new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason));
        });
      },
      log: (line) => lines.push(line),
      store,
    });
    const leaving = new AbortController();
    const left = Array.from({ length: 100 }, () =>
      handle(new Request(send(), { signal: leaving.signal })),
    );
    expect((await handle(send())).status).toBe(503);
    leaving.abort();
    await Promise.all(left);
    expect((await handle(send())).status).toBe(201);
    expect(lines).toEqual([]);
  });

  it('never goes over the limit per minute', async () => {
    const handle = app({ ...env, REPORTS_PER_MINUTE: '3' });
    const answers = await Promise.all(Array.from({ length: 9 }, () => handle(send())));
    expect(answers.filter(({ status }) => status === 201)).toHaveLength(3);
    expect(answers.filter(({ status }) => status === 429)).toHaveLength(6);
    expect((await store.list()).replays).toHaveLength(3);
  });

  it('counts refused reports that were costly to unpack', async () => {
    const handle = app({ ...env, REPORTS_PER_MINUTE: '1' });
    const huge = gzipSync(Buffer.alloc(101 * 1024 * 1024));
    expect((await handle(send(origin, huge))).status).toBe(413);
    expect((await handle(send())).status).toBe(429);
  });
});

describe('storage limit', () => {
  const page = new Uint8Array(600);

  it('refuses to save past the limit, and never deletes a replay to make room', async () => {
    const small = await folderStore(folder, 1_500);
    const first = await small.save(details, page);
    await small.save(details, page);
    await expect(small.save(details, page)).rejects.toThrow('MAX_STORAGE_MB');
    expect((await small.list()).replays).toHaveLength(2);
    await small.remove(first);
    await small.save(details, page);
    expect((await small.list()).replays).toHaveLength(2);
  });

  it('holds when many reports arrive at once, and a refused one does not block the next', async () => {
    const small = await folderStore(folder, 1_500);
    const saves = await Promise.allSettled(
      Array.from({ length: 8 }, () => small.save(details, page)),
    );
    expect(saves.filter(({ status }) => status === 'fulfilled')).toHaveLength(2);
    const [first] = (await small.list()).replays;
    await small.remove(first?.id ?? '');
    await small.save(details, page);
    expect((await small.list()).replays).toHaveLength(2);
  });

  it('counts the text of the report too', async () => {
    const small = await folderStore(folder, 1_500);
    const long = { ...details, description: 'x'.repeat(1_000) };
    await expect(small.save(long, page)).rejects.toThrow('MAX_STORAGE_MB');
  });

  it('tells the reporter that the report was not saved', async () => {
    expect((await app(env, await folderStore(folder, 10))(send())).status).toBe(502);
  });
});

describe('shared login', () => {
  const visit = (settings: Record<string, string>, user: string, secret: string) =>
    app(settings)(
      new Request('http://server/replays/', {
        headers: { authorization: `Basic ${btoa(`${user}:${secret}`)}` },
      }),
    );

  it('checks the user name too when one is set', async () => {
    const named = { ...env, VIEWER_USER: 'admin' };
    expect((await visit(named, 'admin', password)).status).toBe(200);
    expect((await visit(named, 'other', password)).status).toBe(401);
    expect((await visit(named, 'admin', 'wrong')).status).toBe(401);
    expect((await visit(env, 'anyone', password)).status).toBe(200);
  });
});

describe('settings', () => {
  const checked = { ...env, REPORT_AUTH_URL: 'http://api.test/me' };
  const wrong: [Record<string, string>, string][] = [
    [{ ...env, REPORT_AUTH_URL: ' ' }, 'REPORT_AUTH_URL is empty'],
    [{ ...env, LINK_ONLY: '' }, 'LINK_ONLY is empty'],
    [{ ...env, PUBLIC_URL: 'http://replays.test' }, 'PUBLIC_URL must start with https://'],
    [{ ...env, REPORTS_PER_MINUTE: '0' }, 'REPORTS_PER_MINUTE'],
    [{ ...checked, REPORTS_PER_MINUTE: '5' }, 'REPORTS_PER_MINUTE'],
    [{ ...env, MAX_STORAGE_MB: 'big' }, 'MAX_STORAGE_MB'],
    [{ ...env, VIEWER_USER: 'a:b' }, 'VIEWER_USER'],
    [{ ...env, VIEWER_PASSWORD: '', VIEWER_USER: 'admin' }, 'VIEWER_PASSWORD'],
  ];
  it.each(wrong)('explains what is wrong %#', (settings, message) => {
    expect(() => readSettings(settings)).toThrow(message);
  });

  it('writes PUBLIC_URL in the form that links and redirects need', async () => {
    const settings = { ...env, PUBLIC_URL: 'https://bücher.test/回放/' };
    expect(readSettings(settings).viewer?.publicUrl).toBe(
      'https://xn--bcher-kva.test/%E5%9B%9E%E6%94%BE',
    );
    expect((await app(settings)(new Request('http://server/'))).status).toBe(302);
  });

  it('has safe defaults', () => {
    const { reports, maxStorageBytes } = readSettings(env);
    expect(reports).toEqual({ perMinute: 30 });
    expect(maxStorageBytes).toBe(1024 * 1024 * 1024);
    expect(readSettings({ ...env, MAX_STORAGE_MB: '0' }).maxStorageBytes).toBe(Infinity);
  });
});
