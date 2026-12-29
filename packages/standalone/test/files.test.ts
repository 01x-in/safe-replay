import { chmod, mkdir, mkdtemp, readdir, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app';
import { type Store, folderStore } from '../src/files';
import { readSettings } from '../src/settings';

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
const page = (html = '<p>replay</p>'): Uint8Array => new TextEncoder().encode(html);

let folder: string;
let store: Store;
beforeEach(async () => {
  folder = join(await mkdtemp(join(tmpdir(), 'safe-replay-')), 'data');
  store = await folderStore(folder);
});

describe('folderStore', () => {
  it('saves, lists newest first, opens and removes', async () => {
    const first = await store.save(report, page(), 1_000);
    const second = await store.save({ ...report, title: 'Second' }, page('<p>two</p>'), 2_000);
    expect((await store.list()).replays.map(({ id }) => id)).toEqual([second, first]);
    expect((await store.list()).replays[0]).toMatchObject({ title: 'Second', savedAt: 2_000 });
    expect(new TextDecoder().decode((await store.open(second)) ?? undefined)).toBe('<p>two</p>');
    await store.remove(second);
    expect(await store.open(second)).toBeNull();
    expect((await store.list()).replays).toHaveLength(1);
  });

  it('never leaves its folder', async () => {
    await writeFile(join(folder, '..', 'replay.html'), 'outside');
    for (const id of ['..', '../data', '', '.', 'a'.repeat(31), '%2e%2e']) {
      expect(await store.open(id)).toBeNull();
      await store.remove(id);
    }
    expect(await readdir(join(folder, '..'))).toContain('replay.html');
  });

  it('skips damaged and foreign entries', async () => {
    await mkdir(join(folder, 'lost+found'));
    await mkdir(join(folder, 'b'.repeat(32)));
    await writeFile(join(folder, 'b'.repeat(32), 'report.json'), '{');
    await store.save(report, page(), 1);
    expect((await store.list()).replays).toHaveLength(1);
  });

  it('works next to a folder that it may not read', async () => {
    const limited = await folderStore(folder, 10_000);
    await mkdir(join(folder, 'lost+found'));
    await chmod(join(folder, 'lost+found'), 0);
    await limited.save(report, page(), 1);
    expect((await limited.list()).replays).toHaveLength(1);
    await chmod(join(folder, 'lost+found'), 0o700);
  });

  it('removes half-written replays at startup, and nothing else', async () => {
    const id = await store.save(report, page(), 1);
    await mkdir(join(folder, `.new-${'c'.repeat(32)}`));
    await writeFile(join(folder, `.new-${'c'.repeat(32)}`, 'replay.html'), 'half');
    await mkdir(join(folder, '.new-notes'));
    await folderStore(folder);
    expect((await readdir(folder)).sort()).toEqual(['.new-notes', id]);
  });

  describe('with a replay that cannot be read', () => {
    const broken = 'd'.repeat(32);
    let lines: unknown[][];
    beforeEach(async () => {
      lines = [];
      store = await folderStore(folder, Infinity, (...line) => lines.push(line));
      // A folder in place of the file cannot be read by anyone, not even by root.
      await mkdir(join(folder, broken, 'report.json'), { recursive: true });
    });

    it('says on the page that the list is not complete', async () => {
      const settings = {
        ALLOWED_ORIGINS: 'https://app.test',
        PUBLIC_URL: 'https://replays.test',
        VIEWER_PASSWORD: password,
        DATA_DIR: '/data',
      };
      const handle = createApp(readSettings(settings), { fetch, log: () => undefined, store });
      const show = async (): Promise<string> =>
        (await handle(new Request('http://server/replays/', { headers: login }))).text();
      const alone = await show();
      expect(alone).toContain('1 replay could not be read');
      expect(alone).not.toContain('No reports yet');

      await store.save(report, page(), 1);
      await mkdir(join(folder, 'e'.repeat(32)));
      await writeFile(join(folder, 'e'.repeat(32), 'report.json'), '{');
      const list = await show();
      expect(list).toContain('2 replays could not be read');
      expect(list).toContain('1 replay on this server');
    });

    it('lists the others and logs the problem', async () => {
      const id = await store.save(report, page(), 1);
      expect((await store.list()).replays.map((saved) => saved.id)).toEqual([id]);
      expect(String(lines[0]?.[0])).toContain(broken);
    });

    it('still deletes old replays, and the unreadable one by the age of its folder', async () => {
      await store.save(report, page(), 1);
      const fresh = await store.save(report, page(), Date.now() + 60_000);
      const now = Date.now();
      expect(await store.removeOlderThan(now - 60_000)).toBe(1);
      expect((await readdir(folder)).sort()).toEqual([broken, fresh].sort());
      await utimes(join(folder, broken), 1, 1);
      expect(await store.removeOlderThan(now - 60_000)).toBe(1);
      expect(await readdir(folder)).toEqual([fresh]);
    });
  });

  describe('with a replay that lost its report.json', () => {
    const partial = 'f'.repeat(32);
    let lines: string[];
    beforeEach(async () => {
      lines = [];
      store = await folderStore(folder, Infinity, (line) => lines.push(line));
      await mkdir(join(folder, partial));
      await writeFile(join(folder, partial, 'replay.html'), 'restored');
    });

    it('counts and logs it, but not a folder without a replay', async () => {
      await mkdir(join(folder, 'a'.repeat(32)));
      expect(await store.list()).toEqual({ replays: [], unreadable: 1 });
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain(partial);
    });

    it('still deletes it by the age of its folder', async () => {
      await utimes(join(folder, partial), 1, 1);
      expect(await store.removeOlderThan(Date.now() - 60_000)).toBe(1);
      expect(await readdir(folder)).toEqual([]);
    });
  });

  it('does not call replays unreadable while they are being deleted', async () => {
    const lines: string[] = [];
    store = await folderStore(folder, Infinity, (line) => lines.push(line));
    const ids = await Promise.all(Array.from({ length: 60 }, () => store.save(report, page(), 1)));
    const deleting = Promise.all(ids.map((id) => store.remove(id)));
    for (let i = 0; i < 10; i++) expect((await store.list()).unreadable).toBe(0);
    await deleting;
    expect(lines).toEqual([]);
  });

  it('removes only what is older than the limit', async () => {
    await store.save({ ...report, title: 'Old' }, page(), 1_000);
    await store.save({ ...report, title: 'New' }, page(), 5_000);
    expect(await store.removeOlderThan(5_000)).toBe(1);
    expect((await store.list()).replays.map(({ title }) => title)).toEqual(['New']);
  });

  it('removes many old replays in one go', async () => {
    await Promise.all(Array.from({ length: 80 }, (_, i) => store.save(report, page(), i)));
    expect(await store.removeOlderThan(70)).toBe(70);
    expect((await store.list()).replays).toHaveLength(10);
  });

  it('stops at startup if the folder cannot be used', async () => {
    const file = join(folder, 'file');
    await writeFile(file, '');
    await expect(folderStore(file)).rejects.toThrow('DATA_DIR');
  });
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
    await store.save(report, page(), 1);
    const response = await get('/replays/');
    expect(await response.text()).toContain('&lt;img src=x onerror=alert(1)&gt; fails');
    const policy = response.headers.get('content-security-policy');
    expect(policy).toContain("default-src 'none'");
    expect(policy).not.toContain('script-src');
  });

  it('asks before deleting, without scripts', async () => {
    const id = await store.save(report, page(), Date.UTC(2026, 11, 28, 9, 5));
    const list = await (await get('/replays/')).text();
    expect(list).toContain(`popovertarget="delete-${id}"`);
    // The form that deletes sits inside the question, not in the row.
    const question = list.slice(list.indexOf(`<div popover id="delete-${id}"`));
    expect(question).toContain(`action="https://replays.test/base/replays/${id}/delete"`);
    expect(list.match(/<form/g)).toHaveLength(1);
    expect(list).toContain('28 Dec 2026, 09:05 UTC');
    expect(list).toContain('1 replay on this server');
  });

  it('adds a way back to the list, without changing the saved file', async () => {
    const id = await store.save(report, page('<html><body><p>$& play</p></body></html>'), 1);
    const html = await (await get(`/replays/${id}`)).text();
    expect(html).toMatch(/<body><a href="\.\/"[^>]*>[^<]*All replays<\/a><p>\$& play<\/p>/);
    expect(new TextDecoder().decode((await store.open(id)) ?? undefined)).not.toContain('All');
  });

  it('needs the password everywhere', async () => {
    const id = await store.save(report, page(), 1);
    for (const path of ['/replays/', `/replays/${id}`])
      expect((await get(path, {})).status).toBe(401);
    expect((await remove(id, { origin: 'https://replays.test' })).status).toBe(401);
    expect((await store.list()).replays).toHaveLength(1);
  });

  it('deletes only from its own page, not from another website', async () => {
    const id = await store.save(report, page(), 1);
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
