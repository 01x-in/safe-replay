import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { gzipSync } from 'node:zlib';
import { replayToHtml } from '@safe-replay/viewer';
import { beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app';
import { readSettings } from '../src/settings';
import { type Store, openStore } from '../src/store';

const password = 'correct horse battery';
const login = { authorization: `Basic ${btoa(`team:${password}`)}` };
const report = {
  title: '<img src=x onerror=alert(1)> fails',
  description: '',
  route: '/patients/*',
  capturedAt: Date.UTC(2026, 0, 2),
  replayFrom: 0,
  userAgent: 'Test',
};
const recording = new Uint8Array(gzipSync('[]'));

let folder: string;
let store: Store;
beforeEach(async () => {
  folder = join(await mkdtemp(join(tmpdir(), 'safe-replay-')), 'data');
  store = await openStore(folder);
});

describe('pages', () => {
  const env = {
    ALLOWED_ORIGINS: 'https://app.test',
    REPORT_AUTH_URL: 'http://api.test/can-report',
    PUBLIC_URL: 'https://replays.test/base',
    VIEWER_PASSWORD: password,
    DATA_DIR: '/data',
  };
  const app = (): ((request: Request) => Promise<Response>) =>
    createApp(readSettings(env), {
      fetch: async () => new Response(null, { status: 204 }),
      log: () => undefined,
      store,
    });
  const get = (path: string, headers: Record<string, string> = login): Promise<Response> =>
    app()(new Request(`http://server${path}`, { headers }));
  const remove = (id: string, headers: Record<string, string>): Promise<Response> =>
    app()(new Request(`http://server/replays/${id}/delete`, { method: 'POST', headers }));

  it('works without any tracker: a report shows up in the list and plays', async () => {
    const body = new FormData();
    body.set('report', JSON.stringify({ ...report, title: 'From the button' }));
    body.set('replay', new Blob([gzipSync('[]')]));
    const headers = { origin: 'https://app.test' };
    const sent = await app()(
      new Request('http://server/report', { method: 'POST', body, headers }),
    );
    expect(sent.status).toBe(201);

    const list = await (await get('/replays/')).text();
    expect(list).toContain('From the button');
    const path = /href="https:\/\/replays\.test\/base(\/replays\/[0-9a-f]{32})"/.exec(list)?.[1];
    const player = await get(path ?? '');
    expect(player.status).toBe(200);
    expect(player.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(await player.text()).toContain('replay-data');
  });

  it('tells the reporter when nothing could be saved', async () => {
    store = { ...store, save: () => Promise.reject(new Error('disk full')) };
    const body = new FormData();
    body.set('report', JSON.stringify(report));
    body.set('replay', new Blob([gzipSync('[]')]));
    const headers = { origin: 'https://app.test' };
    const sent = await app()(
      new Request('http://server/report', { method: 'POST', body, headers }),
    );
    expect(sent.status).toBe(502);
  });

  it('shows typed text literally and allows no scripts', async () => {
    await store.save(report, recording, 1);
    const response = await get('/replays/');
    expect(await response.text()).toContain('&lt;img src=x onerror=alert(1)&gt; fails');
    const policy = response.headers.get('content-security-policy');
    expect(policy).toContain("default-src 'none'");
    expect(policy).not.toContain('script-src');
  });

  it('asks before deleting, without scripts', async () => {
    const id = await store.save(report, recording, Date.UTC(2026, 11, 28, 9, 5));
    const list = await (await get('/replays/')).text();
    expect(list).toContain(`popovertarget="delete-${id}"`);
    // The form that deletes sits inside the question, not in the row.
    const question = list.slice(list.indexOf(`<div popover id="delete-${id}"`));
    expect(question).toContain(`action="https://replays.test/base/replays/${id}/delete"`);
    expect(list.match(/<form/g)).toHaveLength(1);
    expect(list).toContain('28 Dec 2026, 09:05 UTC');
    expect(list).toContain('1 replay on this server');
  });

  it('builds the player from the saved parts, with a way back to the list', async () => {
    const saved = { ...report, title: '$& <body>' };
    const id = await store.save(saved, recording, 1);
    const html = await (await get(`/replays/${id}`)).text();
    const back = /<a href="\.\/"[^>]*>[^<]*All replays<\/a>/.exec(html)?.[0] ?? 'missing';
    expect(html).toContain(`<body>${back}`);
    // Apart from that link, it is the same file that trackers receive.
    expect(html.replace(back, () => '')).toBe(replayToHtml(saved, recording));
  });

  it('says that the list is not complete when a replay cannot be read', async () => {
    const id = await store.save(report, recording, 1);
    const database = new DatabaseSync(join(folder, 'replays.db'));
    database.exec('UPDATE replays SET format = 99');
    database.close();
    const alone = await (await get('/replays/')).text();
    expect(alone).toContain('1 replay could not be read');
    expect(alone).not.toContain('No reports yet');
    await store.save(report, recording, 1);
    const list = await (await get('/replays/')).text();
    expect(list).toContain('1 replay could not be read');
    expect(list).toContain('1 replay on this server');
    await expect(get(`/replays/${id}`)).rejects.toThrow(id);
  });

  it('needs the password everywhere', async () => {
    const id = await store.save(report, recording, 1);
    for (const path of ['/replays/', `/replays/${id}`])
      expect((await get(path, {})).status).toBe(401);
    expect((await remove(id, { origin: 'https://replays.test' })).status).toBe(401);
    expect((await store.list()).replays).toHaveLength(1);
  });

  it('deletes only from its own page, not from another website', async () => {
    const id = await store.save(report, recording, 1);
    for (const from of ['https://evil.test', 'null', undefined]) {
      const headers: Record<string, string> = { ...login, ...(from ? { origin: from } : {}) };
      expect((await remove(id, headers)).status).toBe(403);
    }
    expect((await get(`/replays/${id}/delete`)).status).toBe(404);
    expect((await store.list()).replays).toHaveLength(1);

    const done = await remove(id, { ...login, origin: 'https://replays.test' });
    expect(done.status).toBe(303);
    expect(done.headers.get('location')).toBe('https://replays.test/base/replays/');
    expect((await store.list()).replays).toHaveLength(0);
  });

  it('asks for the password only below /replays/, so browsers send it nowhere else', async () => {
    for (const path of ['/', '/replays']) {
      const response = await get(path, {});
      expect(response.status).toBe(302);
      expect(response.headers.get('location')).toBe('https://replays.test/base/replays/');
      expect(response.headers.has('www-authenticate')).toBe(false);
    }
  });

  it('answers 404 for a replay that is gone', async () => {
    expect((await get(`/replays/${'a'.repeat(32)}`)).status).toBe(404);
  });

  it('keeps the replay off the tracker with LINK_ONLY', async () => {
    const sent: { url: string; body: string }[] = [];
    const settings = readSettings({
      ...env,
      LINK_ONLY: 'true',
      GITHUB_REPLAY_TOKEN: 'token',
      GITHUB_ISSUE_REPO: 'a/b',
    });
    const handle = createApp(settings, {
      async fetch(url, init) {
        if (url.startsWith('http://api.test/')) return new Response(null, { status: 204 });
        sent.push({ url, body: String(init.body) });
        return Response.json({ html_url: 'https://github.com/a/b/issues/1' });
      },
      log: () => undefined,
      store,
    });
    const body = new FormData();
    body.set('report', JSON.stringify(report));
    body.set('replay', new Blob([gzipSync('[]')]));
    const headers = { origin: 'https://app.test' };
    const response = await handle(
      new Request('http://server/report', { method: 'POST', body, headers }),
    );
    expect(response.status).toBe(201);
    expect(sent.map(({ url }) => url)).toEqual(['https://api.github.com/repos/a/b/issues']);
    const [saved] = (await store.list()).replays;
    expect(sent[0]?.body).toContain(`https://replays.test/base/replays/${saved?.id}`);
  });

  it('checks the LINK_ONLY setting', () => {
    expect(readSettings(env).linkOnly).toBe(false);
    expect(readSettings({ ...env, LINK_ONLY: 'false' }).linkOnly).toBe(false);
    // A typing mistake must not silently send files.
    expect(() => readSettings({ ...env, LINK_ONLY: 'yes' })).toThrow('LINK_ONLY');
    const linear = { ...env, LINEAR_API_KEY: 'key', LINK_ONLY: 'true' };
    expect(() => readSettings({ ...linear, DATA_DIR: '' })).toThrow('DATA_DIR');
    const github = { GITHUB_REPLAY_TOKEN: 't', GITHUB_ISSUE_REPO: 'a/b' };
    expect(() => readSettings({ ...env, ...github })).toThrow('GITHUB_REPLAY_REPO');
  });

  it('checks the settings', () => {
    expect(readSettings(env).files).toEqual({ folder: '/data', keepDays: 30 });
    expect(readSettings({ ...env, RETENTION_DAYS: '0' }).files?.keepDays).toBe(0);
    expect(() => readSettings({ ...env, RETENTION_DAYS: 'x' })).toThrow('RETENTION_DAYS');
    expect(() => readSettings({ ...env, PUBLIC_URL: '', VIEWER_PASSWORD: '' })).toThrow(
      'PUBLIC_URL',
    );
  });
});
