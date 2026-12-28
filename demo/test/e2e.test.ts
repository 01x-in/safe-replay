import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';
import {
  type Attachment,
  type Destination,
  type Report,
  linear,
  replayPage,
} from '@safe-replay/server';
import { replayToHtml } from '@safe-replay/viewer';
import { type Browser, type Page, chromium } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Demo, startDemo } from '../server.ts';

const SECRETS = ['Marigold', 'Imaginary', 'Private thought', 'Form secret'];
const shots = process.env['SAFE_REPLAY_SHOTS'];

let browser: Browser;
let demo: Demo;
let app: Page;
let failNext = true;
const received: { report: Report; replay: Attachment }[] = [];
const destination: Destination = {
  name: 'test',
  async deliver(report, replay) {
    if (failNext) {
      failNext = false;
      throw new Error('first delivery fails on purpose');
    }
    received.push({ report, replay });
    return {};
  },
};

const shoot = async (page: Page, name: string): Promise<void> => {
  if (shots) await page.screenshot({ path: join(shots, `${name}.png`) });
};

beforeAll(async () => {
  const executablePath = process.env['SAFE_REPLAY_CHROMIUM'];
  [browser, demo] = await Promise.all([
    chromium.launch(executablePath ? { executablePath } : {}),
    startDemo(destination),
  ]);
  app = await browser.newPage({ viewport: { width: 1100, height: 720 } });
  app.setDefaultTimeout(5_000);
  await app.goto(demo.url);
}, 30_000);

afterAll(async () => {
  await browser?.close();
  demo?.server.close();
});

describe('from the report button to playback', () => {
  it('opens a labelled dialog and keeps app shortcuts from firing', async () => {
    await app.locator('#note').pressSequentially('Private thought', { delay: 30 });
    await app.locator('#save').click();
    await app.waitForTimeout(200);

    await app.getByRole('button', { name: 'Report issue' }).click();
    const dialog = app.getByRole('dialog', { name: 'Report an issue' });
    await expect.poll(() => dialog.isVisible()).toBe(true);
    await app.getByLabel('What went wrong?').pressSequentially('Form secret x');
    expect(await app.evaluate(() => document.body.dataset['shortcut'])).toBeUndefined();
  });

  it('says when identifiers will be removed', async () => {
    await app.getByLabel('Details').fill('Call 415-555-0134');
    await expect.poll(() => app.getByText('will be removed before sending').isVisible()).toBe(true);
    await shoot(app, 'form');
  });

  it('keeps the text after a failure, then sends on retry', async () => {
    await app.getByRole('button', { name: 'Send report' }).click();
    await expect.poll(() => app.getByRole('alert').textContent()).toContain('not sent');
    expect(await app.getByLabel('Details').inputValue()).toBe('Call 415-555-0134');
    await app.getByRole('button', { name: 'Send report' }).click();
    await expect.poll(() => app.getByText('Report sent').isVisible()).toBe(true);
    expect(received).toHaveLength(1);
    expect(received[0]?.report.description).toBe('Call [redacted]');
    expect(received[0]?.replay).toMatchObject({
      filename: 'replay.html',
      contentType: 'text/html',
    });
  });

  it('plays the attached file offline, without leaking anything', async () => {
    const file = join(await mkdtemp(join(tmpdir(), 'safe-replay-')), 'replay.html');
    await writeFile(file, received[0]?.replay.bytes ?? new Uint8Array());
    const context = await browser.newContext({
      offline: true,
      viewport: { width: 1100, height: 720 },
    });
    const viewer = await context.newPage();
    viewer.setDefaultTimeout(5_000);
    const problems: string[] = [];
    viewer.on('pageerror', (error) => problems.push(error.message));
    viewer.on('console', (m) => void (m.type() === 'error' && problems.push(m.text())));
    await viewer.goto(pathToFileURL(file).href);

    const frame = viewer.frameLocator('iframe');
    await expect.poll(() => frame.getByText('Patient chart').isVisible()).toBe(true);
    expect(await frame.locator('#notes li').count()).toBe(0);
    await shoot(viewer, 'viewer-start');

    await viewer.getByLabel('Speed').selectOption('4');
    await viewer.getByRole('button', { name: 'Play' }).click();
    await expect.poll(() => frame.locator('#notes li').count(), { timeout: 5_000 }).toBe(1);
    await expect
      .poll(() => viewer.getByRole('button', { name: 'Play' }).isVisible(), { timeout: 5_000 })
      .toBe(true);
    await shoot(viewer, 'viewer-end');

    await viewer.getByLabel('Position').fill('0');
    await expect.poll(() => frame.locator('#notes li').count()).toBe(0);

    const text =
      (await viewer.locator('body').innerText()) + (await frame.locator('body').innerHTML());
    for (const secret of SECRETS.slice(0, 3)) expect(text).not.toContain(secret);
    // What the user typed in the form is the report title, but must not be in the replay.
    expect(await frame.locator('body').innerHTML()).not.toContain('Form secret');
    expect(problems).toEqual([]);
    await context.close();
  }, 20_000);

  it('records only the fields that the rules of that page allow', async () => {
    const chart = await browser.newPage({ viewport: { width: 1100, height: 720 } });
    chart.setDefaultTimeout(5_000);
    await chart.goto(`${demo.url}/configured`);
    await chart.locator('#note').pressSequentially('Private thought');
    await chart.getByRole('button', { name: 'Report issue' }).click();
    await chart.getByLabel('What went wrong?').fill('Rules');
    await chart.getByRole('button', { name: 'Send report' }).click();
    await expect.poll(() => received.length).toBe(2);

    const viewer = await browser.newPage();
    await viewer.setContent(new TextDecoder().decode(received[1]?.replay.bytes));
    const frame = viewer.frameLocator('iframe');
    await expect.poll(() => frame.getByText('Patient chart').isVisible()).toBe(true);
    const text = await frame.locator('body').innerHTML();
    for (const shown of ['Imaginary fever', 'Imaginazole', '20 mg daily']) {
      expect(text).toContain(shown);
    }
    for (const hidden of ['Marigold', '03/14/1962', '00418827', '05/03/2026', 'Private thought']) {
      expect(text).not.toContain(hidden);
    }
    await Promise.all([chart.close(), viewer.close()]);
  }, 20_000);

  it('plays from the link in a Linear issue, without access to the app', async () => {
    const { report, replay } = received[0] ?? {};
    if (!report || !replay) throw new Error('No report to show');
    const watchUrl = `${demo.url}/replays/1`;
    let description = '';
    const uploadFile = {
      uploadUrl: 'https://storage.test/put',
      assetUrl: 'https://uploads.linear.app/a/b/c',
      headers: [],
    };
    await linear({
      apiKey: 'key',
      teamId: '9cfb482a-81e3-4154-b5b9-2c805e70a02d',
      async fetch(url, init) {
        if (url === uploadFile.uploadUrl) return new Response(null);
        const { query, variables } = JSON.parse(String(init.body));
        if (query.includes('fileUpload')) {
          return Response.json({ data: { fileUpload: { success: true, uploadFile } } });
        }
        description = variables.input.description;
        return Response.json({ data: { issueCreate: { success: true, issue: { url: '' } } } });
      },
    }).deliver(report, { ...replay, watchUrl });
    const link = /\[Watch replay\]\(([^)]+)\)/.exec(description)?.[1] ?? '';

    const viewer = await browser.newPage({ viewport: { width: 1100, height: 720 } });
    // Plays the part of the team's own route.
    await viewer.route(watchUrl, async (route) => {
      const page = replayPage(new Uint8Array(replay.bytes));
      await route.fulfill({
        body: Buffer.from(await page.arrayBuffer()),
        headers: Object.fromEntries(page.headers),
      });
    });
    viewer.setDefaultTimeout(5_000);
    const problems: string[] = [];
    viewer.on('pageerror', (error) => problems.push(error.message));
    viewer.on('console', (m) => void (m.type() === 'error' && problems.push(m.text())));
    await viewer.goto(link);
    const frame = viewer.frameLocator('iframe');
    await expect.poll(() => frame.getByText('Patient chart').isVisible()).toBe(true);
    await viewer.getByLabel('Speed').selectOption('4');
    await viewer.getByRole('button', { name: 'Play' }).click();
    await expect.poll(() => frame.locator('#notes li').count(), { timeout: 5_000 }).toBe(1);
    expect(problems).toEqual([]);
    await shoot(viewer, 'viewer-link');

    // The page shares the app's address, so it must not be able to call the app.
    const call = await viewer.evaluate(() =>
      fetch('/').then(
        () => 'allowed',
        () => 'blocked',
      ),
    );
    expect(call).toBe('blocked');
    await viewer.close();
  }, 20_000);

  it('loads nothing from the web for a forged replay', async () => {
    const { report } = received[0] ?? {};
    if (!report) throw new Error('No report to show');
    const element = (id: number, tagName: string, attributes = {}, childNodes: unknown[] = []) => ({
      type: 2,
      id,
      tagName,
      attributes,
      childNodes,
    });
    const target = 'https://app.test/forged';
    const body = element(4, 'body', {}, [
      element(5, 'img', { src: `${target}.png` }),
      element(6, 'link', { rel: 'stylesheet', href: `${target}.css` }),
      element(7, 'iframe', { src: `${target}.html` }),
      element(8, 'p', { style: `background: url(${target}.png)` }),
    ]);
    const node = {
      type: 0,
      id: 1,
      childNodes: [element(2, 'html', {}, [element(3, 'head'), body])],
    };
    const events = [
      { type: 4, timestamp: 1, data: { href: demo.url, width: 800, height: 600 } },
      { type: 2, timestamp: 2, data: { node, initialOffset: { top: 0, left: 0 } } },
      { type: 5, timestamp: 1000, data: { tag: 'end', payload: {} } },
    ];
    const html = replayToHtml(report, new Uint8Array(gzipSync(JSON.stringify(events))));

    const viewer = await browser.newPage();
    const loaded: string[] = [];
    await viewer.route('**/forged*', async (route) => {
      loaded.push(route.request().url());
      await route.fulfill({ body: '' });
    });
    await viewer.route(`${demo.url}/replays/2`, async (route) => {
      const { headers } = replayPage(null);
      await route.fulfill({ body: html, headers: Object.fromEntries(headers) });
    });
    await viewer.goto(`${demo.url}/replays/2`);
    await expect.poll(() => viewer.frameLocator('iframe').first().locator('img').count()).toBe(1);
    await viewer.waitForTimeout(500);
    expect(loaded).toEqual([]);
    await viewer.close();
  }, 20_000);

  it('says when the replay may contain readable text', async () => {
    const page = await browser.newPage();
    await page.goto(`${demo.url}/configured`);
    await page.getByRole('button', { name: 'Report issue' }).click();
    await expect
      .poll(() => page.getByRole('dialog').innerText())
      .toContain('unless your team has chosen to show it');
    await page.close();
  });

  it('says when the report did not reach every tool', async () => {
    const page = await browser.newPage();
    await page.route('**/api/report', (route) =>
      route.fulfill({ status: 207, json: { delivered: [{ name: 'a' }], failed: [{ name: 'b' }] } }),
    );
    await page.goto(demo.url);
    await page.getByRole('button', { name: 'Report issue' }).click();
    await page.getByLabel('What went wrong?').fill('Partly sent');
    await page.getByRole('button', { name: 'Send report' }).click();
    await expect.poll(() => page.getByText('did not reach every tool').isVisible()).toBe(true);
    await page.close();
  });

  it('can be mounted before the page has a body', async () => {
    const page = await browser.newPage();
    await page.route('**/early', (route) =>
      route.fulfill({
        contentType: 'text/html',
        body: '<head><script src="/client.js"></script></head><body><p>Page</p></body>',
      }),
    );
    await page.goto(`${demo.url}/early`);
    await expect
      .poll(() => page.getByRole('button', { name: 'Report issue' }).isVisible())
      .toBe(true);
    await page.close();
  });

  it.each([['https://evil.test'], [undefined]])(
    'refuses a report posted from another site (%s)',
    async (origin) => {
      const before = received.length;
      const response = await fetch(`${demo.url}/api/report`, {
        method: 'POST',
        body: new FormData(),
        headers: origin ? { origin } : {},
      });
      expect(response.status).toBe(403);
      expect(received).toHaveLength(before);
    },
  );
});
