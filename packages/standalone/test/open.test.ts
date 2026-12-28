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
const open = { ...env, ALLOW_ANONYMOUS_REPORTS: 'true' };
const details = {
  title: 'Save fails',
  description: '',
  route: '/',
  capturedAt: 1,
  replayFrom: 0,
  userAgent: 'Test',
};

function send(from = origin): Request {
  const body = new FormData();
  body.set('report', JSON.stringify(details));
  body.set('replay', new Blob([gzipSync('[]')]), 'replay.json.gz');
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
    const handle = app(open);
    expect((await handle(send())).status).toBe(201);
    expect((await handle(send('https://evil.test'))).status).toBe(403);
    expect(calls).toEqual([]);
    expect(await store.list()).toHaveLength(1);
  });

  it('still needs the login for watching', async () => {
    const handle = app(open);
    await handle(send());
    const id = (await store.list())[0]?.id;
    for (const path of ['/', `/replays/${id}`]) {
      expect((await handle(new Request(`http://server${path}`))).status).toBe(401);
    }
  });

  it('accepts only so many a minute, then recovers', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: 1_000_000 });
    const handle = app({ ...open, REPORTS_PER_MINUTE: '2' });
    // Refused websites must not use up the limit.
    for (let i = 0; i < 5; i++) await handle(send('https://evil.test'));
    expect((await handle(send())).status).toBe(201);
    expect((await handle(send())).status).toBe(201);
    const refused = await handle(send());
    expect(refused.status).toBe(429);
    expect(refused.headers.get('retry-after')).toBe('60');
    expect(refused.headers.get('access-control-allow-origin')).toBe(origin);
    expect(await store.list()).toHaveLength(2);
    vi.setSystemTime(1_060_000);
    expect((await handle(send())).status).toBe(201);
  });

  it('does not limit reports that the backend checks', async () => {
    const handle = app({ ...env, REPORT_AUTH_URL: 'http://api.test/me' });
    for (let i = 0; i < 40; i++) expect((await handle(send())).status).toBe(201);
    expect(calls).toHaveLength(40);
  });
});

describe('storage limit', () => {
  const page = new Uint8Array(600);

  it('refuses to save past the limit, and never deletes a replay to make room', async () => {
    const small = await folderStore(folder, 1_500);
    const first = await small.save(details, page);
    await small.save(details, page);
    await expect(small.save(details, page)).rejects.toThrow('MAX_STORAGE_MB');
    expect(await small.list()).toHaveLength(2);
    await small.remove(first);
    await small.save(details, page);
    expect(await small.list()).toHaveLength(2);
  });

  it('holds when many reports arrive at once, and a refused one does not block the next', async () => {
    const small = await folderStore(folder, 1_500);
    const saves = await Promise.allSettled(Array.from({ length: 8 }, () => small.save(details, page)));
    expect(saves.filter(({ status }) => status === 'fulfilled')).toHaveLength(2);
    const [first] = await small.list();
    await small.remove(first?.id ?? '');
    await small.save(details, page);
    expect(await small.list()).toHaveLength(2);
  });

  it('counts the text of the report too', async () => {
    const small = await folderStore(folder, 1_500);
    const long = { ...details, description: 'x'.repeat(1_000) };
    await expect(small.save(long, page)).rejects.toThrow('MAX_STORAGE_MB');
  });

  it('tells the reporter that the report was not saved', async () => {
    expect((await app(open, await folderStore(folder, 10))(send())).status).toBe(502);
  });
});

describe('shared login', () => {
  const visit = (settings: Record<string, string>, user: string, secret: string) =>
    app(settings)(
      new Request('http://server/', {
        headers: { authorization: `Basic ${btoa(`${user}:${secret}`)}` },
      }),
    );

  it('checks the user name too when one is set', async () => {
    const named = { ...open, VIEWER_USER: 'admin' };
    expect((await visit(named, 'admin', password)).status).toBe(200);
    expect((await visit(named, 'other', password)).status).toBe(401);
    expect((await visit(named, 'admin', 'wrong')).status).toBe(401);
    expect((await visit(open, 'anyone', password)).status).toBe(200);
  });
});

describe('settings', () => {
  const checked = { ...env, REPORT_AUTH_URL: 'http://api.test/me' };
  const wrong: [Record<string, string>, string][] = [
    [env, 'ALLOW_ANONYMOUS_REPORTS'],
    [{ ...checked, ALLOW_ANONYMOUS_REPORTS: 'true' }, 'only one of REPORT_AUTH_URL'],
    [{ ...open, ALLOW_ANONYMOUS_REPORTS: 'yes' }, 'ALLOW_ANONYMOUS_REPORTS'],
    [{ ...open, REPORTS_PER_MINUTE: '0' }, 'REPORTS_PER_MINUTE'],
    [{ ...checked, REPORTS_PER_MINUTE: '5' }, 'REPORTS_PER_MINUTE'],
    [{ ...open, MAX_STORAGE_MB: 'big' }, 'MAX_STORAGE_MB'],
    [{ ...open, VIEWER_USER: 'a:b' }, 'VIEWER_USER'],
    [{ ...open, VIEWER_PASSWORD: '', VIEWER_USER: 'admin' }, 'VIEWER_PASSWORD'],
  ];
  it.each(wrong)('explains what is wrong %#', (settings, message) => {
    expect(() => readSettings(settings)).toThrow(message);
  });

  it('has safe defaults', () => {
    const { reports, maxStorageBytes } = readSettings(open);
    expect(reports).toEqual({ perMinute: 30 });
    expect(maxStorageBytes).toBe(1024 * 1024 * 1024);
    expect(readSettings({ ...open, MAX_STORAGE_MB: '0' }).maxStorageBytes).toBe(Infinity);
  });
});
