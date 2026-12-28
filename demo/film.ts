/**
 * Films the demo: drives a real browser through the whole story and writes `film/demo.mp4`.
 * Needs ffmpeg. `FILM_HEADLESS=1` hides the window. All patient data is invented.
 * `film fields` tells the second story: a page where the rules let some fields be recorded.
 * With Linear, Slack or GitHub settings present, it also sends one real report there.
 */
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Attachment, Destination } from '@safe-replay/server';
import { type Locator, type Page, chromium } from 'playwright';
import { configuredDestinations, startDemo } from './server.ts';

const WIDTH = 1280;
const HEIGHT = 720;
const SCALE = 1.5; // 1920 x 1080 output

// The app runs in a frame, so the captions and the pointer are not part of its recording.
const STAGE = `<!doctype html><meta charset="utf-8"><style>
  body { margin: 0; background: #0f1f30; color: #fff; font-family: system-ui, sans-serif; overflow: hidden; }
  iframe { position: absolute; inset: 0 0 auto; width: 100%; height: 640px; border: 0; background: #fff; }
  #caption { position: absolute; inset: 640px 0 0; display: grid; place-items: center; font-size: 25px; font-weight: 500; }
  #pointer { position: absolute; left: 0; top: 0; translate: 896px 558px; z-index: 9; width: 26px; pointer-events: none; }
  #pointer.down { scale: 0.82; }
  .card { position: absolute; inset: 0; z-index: 5; background: #0f1f30; display: grid; align-content: center; justify-items: center; gap: 28px; }
  .card h1 { font-size: 44px; margin: 0; } .card p { font-size: 25px; margin: 0; color: #c3d2e0; }
  .card pre { font-size: 23px; background: #1b334b; padding: 22px 30px; border-radius: 10px; margin: 0; }
  .pair { grid-template-columns: 1fr 1fr; padding: 0 20px; gap: 18px 20px; }
  .pair h2 { font-size: 25px; margin: 0; } .pair img { width: 100%; border-radius: 6px; }
</style>
<iframe id="app" src="/"></iframe><div id="caption"></div>
<svg id="pointer" viewBox="0 0 24 24"><path d="M4 2l15 12-7 1 4 7-3 1.500-4-7-5 5z" fill="#111" stroke="#fff" stroke-width="1.500"/></svg>`;

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

interface Story {
  path: string;
  file: string;
  /** Shown before the story starts. */
  opening?: { heading: string; code: string; text: string };
  chart: string;
  replay: string;
  masked: string;
  closing: { heading: string; code: string; text: string };
}

const DEFAULT_STORY: Story = {
  path: '/',
  file: 'demo.mp4',
  chart: 'A patient chart. Everything here is invented.',
  replay: 'Your team gets this file: the same session, already masked',
  masked: 'Masked in the browser, before anything was sent',
  closing: {
    heading: 'Bug reports with a replay, masked by default',
    code: "mountReportButton({ endpoint: '/api/report' });",
    text: 'Sends to Slack, Linear, GitHub Issues or your own API',
  },
};

const FIELDS_STORY: Story = {
  path: '/configured',
  file: 'demo-fields.mp4',
  opening: {
    heading: 'Choose what your team can see',
    code: "{\n  route: '/configured',\n  allow: ['.diagnosis', '.medications'],\n  mask: ['.started'],\n}",
    text: 'Everything else on the page stays masked',
  },
  chart: 'This page allows diagnosis and medications. Everything here is invented.',
  replay: 'Your team can read the diagnosis and medications',
  masked: 'Name, contacts, start dates and the typed note stay masked',
  closing: {
    heading: 'Masked by default. You choose the exceptions.',
    code: "allow: ['.diagnosis', '.medications'],\nmask: ['.started'],",
    text: 'Set per page. A mask always wins over an allow.',
  },
};

async function showCard(page: Page, card: Story['closing'], ms: number): Promise<void> {
  await page.evaluate(({ heading, code, text }) => {
    document.querySelector('.card')?.remove();
    const element = document.createElement('div');
    element.className = 'card';
    for (const [tag, content] of [['h1', heading], ['pre', code], ['p', text]] as const) {
      element.append(Object.assign(document.createElement(tag), { textContent: content }));
    }
    document.body.append(element);
  }, card);
  await pause(ms);
}

class Actor {
  private x = 900;
  private y = 560;
  private readonly page: Page;

  constructor(page: Page) {
    this.page = page;
  }

  async say(text: string): Promise<void> {
    await this.page.locator('#caption').evaluate((node, value) => {
      node.textContent = value;
    }, text);
  }

  async moveTo(target: Locator): Promise<void> {
    const box = await target.boundingBox();
    if (!box) throw new Error('Nothing to point at');
    const [fromX, fromY] = [this.x, this.y];
    const toX = box.x + Math.min(box.width / 2, 160);
    const toY = box.y + box.height / 2;
    const started = performance.now();
    for (let part = 0; part < 1; ) {
      part = Math.min(1, (performance.now() - started) / 750);
      const eased = part * part * (3 - 2 * part);
      this.x = fromX + (toX - fromX) * eased;
      this.y = fromY + (toY - fromY) * eased;
      await this.page.mouse.move(this.x, this.y);
      await this.page.locator('#pointer').evaluate(
        (node, [x, y]) => {
          node.setAttribute('style', `translate: ${x}px ${y}px`);
        },
        [this.x - 4, this.y - 2],
      );
    }
  }

  async click(target: Locator): Promise<void> {
    await this.moveTo(target);
    const pointer = this.page.locator('#pointer');
    await pointer.evaluate((node) => node.classList.add('down'));
    await this.page.mouse.down();
    await pause(110);
    await this.page.mouse.up();
    await pointer.evaluate((node) => node.classList.remove('down'));
    await pause(250);
  }

  async type(target: Locator, text: string): Promise<void> {
    await this.click(target);
    for (const letter of text) {
      await this.page.keyboard.type(letter);
      await pause(30 + Math.random() * 45);
    }
  }
}

/** Saves every painted frame with its time, which is sharper than Playwright's own video. */
async function startCamera(page: Page, folder: string): Promise<() => Promise<{ list: string; start: number; seconds: number }>> {
  const session = await page.context().newCDPSession(page);
  const frames: { file: string; at: number }[] = [];
  const writes: Promise<void>[] = [];
  session.on('Page.screencastFrame', ({ data, metadata, sessionId }) => {
    const file = join(folder, `${String(frames.length).padStart(5, '0')}.jpg`);
    frames.push({ file, at: metadata.timestamp ?? Date.now() / 1000 });
    writes.push(writeFile(file, Buffer.from(data, 'base64')));
    session.send('Page.screencastFrameAck', { sessionId }).catch(() => undefined);
  });
  await session.send('Page.startScreencast', {
    format: 'jpeg',
    quality: 95,
    maxWidth: WIDTH * SCALE,
    maxHeight: HEIGHT * SCALE,
  });
  return async () => {
    await session.send('Page.stopScreencast');
    const end = Date.now() / 1000;
    await Promise.all(writes);
    const lines = frames.map(({ file, at }, index) => {
      const next = frames[index + 1]?.at ?? end;
      return `file '${file}'\nduration ${Math.max(0.001, next - at).toFixed(4)}`;
    });
    const list = join(folder, 'frames.txt');
    await writeFile(list, `${lines.join('\n')}\nfile '${frames.at(-1)?.file}'\n`);
    const start = frames[0]?.at ?? end;
    return { list, start, seconds: end - start };
  };
}

const dataUrl = (png: Buffer): string => `data:image/png;base64,${png.toString('base64')}`;

async function film(story: Story): Promise<string> {
  let attached: Attachment | undefined;
  const services = configuredDestinations();
  const destination: Destination = {
    name: 'film',
    async deliver(report, replay: Attachment) {
      attached = replay;
      for (const service of services) {
        const { url } = await service.deliver(report, replay);
        console.log(`Report sent to ${service.name}${url ? `: ${url}` : ''}`);
      }
      return {};
    },
  };
  const executablePath = process.env['SAFE_REPLAY_CHROMIUM'];
  const demo = await startDemo(destination);
  const browser = await chromium.launch({
    headless: process.env['FILM_HEADLESS'] === '1',
    args: ['--hide-scrollbars', '--window-position=0,0', `--window-size=${WIDTH},${HEIGHT + 90}`],
    ...(executablePath ? { executablePath } : {}),
  });
  const folder = await mkdtemp(join(tmpdir(), 'safe-replay-film-'));
  try {
    const page = await browser.newPage({
      viewport: { width: WIDTH, height: HEIGHT },
      deviceScaleFactor: SCALE,
    });
    page.setDefaultTimeout(10_000);
    await page.route('**/stage', (route) =>
      route.fulfill({
        contentType: 'text/html',
        body: STAGE.replace('src="/"', `src="${story.path}"`),
      }),
    );
    await page.route('**/replay', (route) =>
      route.fulfill({
        contentType: 'text/html',
        body: Buffer.from(attached?.bytes ?? new Uint8Array()),
      }),
    );
    await page.goto(`${demo.url}/stage`);
    const actor = new Actor(page);
    const app = page.frameLocator('#app');
    await app.getByRole('button', { name: 'Report issue' }).waitFor();

    const stopCamera = await startCamera(page, folder);
    if (story.opening) {
      await showCard(page, story.opening, 6_000);
      // Start the app again, so the replay does not begin with the time this card was shown.
      await page.locator('#app').evaluate((node, path) => node.setAttribute('src', path), story.path);
      await pause(500);
      await app.getByRole('button', { name: 'Report issue' }).waitFor();
      await page.evaluate(() => document.querySelector('.card')?.remove());
    }
    await actor.say(story.chart);
    await pause(2_800);

    await actor.say('Someone types private details into a note');
    await actor.type(
      app.locator('#note'),
      'Marigold called from 415-555-0134. Rash on left arm since May 3. Doubling the Imaginazole.',
    );
    await pause(500);
    await actor.click(app.locator('#urgent'));
    await actor.say('Then saving fails');
    await actor.click(app.locator('#save'));
    await app.locator('#failure').waitFor();
    await pause(1_800);
    const original = await page.locator('#app').screenshot();

    await actor.say('They report it. What just happened is already recorded.');
    await actor.click(app.getByRole('button', { name: 'Report issue' }));
    await actor.type(app.getByLabel('What went wrong?'), 'Demo: Urgent notes will not save');
    await actor.type(app.getByLabel('Details'), 'Routine works. Urgent fails every time. (Invented data.)');
    await pause(500);
    await actor.click(app.getByRole('button', { name: 'Send report' }));
    await app.getByText('Report sent').waitFor();
    await pause(1_800);

    const ticketAt = Date.now() / 1000;
    await actor.say(story.replay);
    await page.locator('#app').evaluate((node) => node.setAttribute('src', '/replay'));
    const replayed = app.frameLocator('iframe');
    await replayed.getByText('Patient chart').waitFor();
    await pause(1_500);
    await actor.click(app.getByRole('button', { name: 'Play' }));
    await pause(4_000);
    await actor.say(story.masked);
    await app.getByRole('button', { name: 'Play' }).waitFor({ timeout: 30_000 });
    await replayed.getByText('Could not save the note').waitFor();
    await pause(1_500);
    const masked = await app.locator('iframe').screenshot();

    await page.evaluate(
      ([left, right]) => {
        document.querySelector('#pointer')?.remove();
        const card = document.createElement('div');
        card.className = 'card pair';
        card.innerHTML =
          '<h2>What the user saw</h2><h2>What your team sees</h2><img class="left"><img class="right">';
        card.querySelector('.left')?.setAttribute('src', left ?? '');
        card.querySelector('.right')?.setAttribute('src', right ?? '');
        document.body.append(card);
      },
      [dataUrl(original), dataUrl(masked)],
    );
    await pause(5_500);

    await showCard(page, story.closing, 5_000);

    const { list, start, seconds } = await stopCamera();
    console.log(`A ticket scene fits at ${(ticketAt - start).toFixed(1)} s`);
    const output = fileURLToPath(new URL(`./film/${story.file}`, import.meta.url));
    await mkdir(fileURLToPath(new URL('./film', import.meta.url)), { recursive: true });
    execFileSync('ffmpeg', [
      ...['-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', list],
      ...['-vf', `fps=30,scale=${WIDTH * SCALE}:${HEIGHT * SCALE}`],
      ...['-c:v', 'libx264', '-crf', '18', '-pix_fmt', 'yuv420p', '-movflags', '+faststart'],
      ...['-t', seconds.toFixed(2), output],
    ]);
    return output;
  } finally {
    await browser.close();
    demo.server.close();
    await rm(folder, { recursive: true, force: true });
  }
}

console.log(`Film saved: ${await film(process.argv[2] === 'fields' ? FIELDS_STORY : DEFAULT_STORY)}`);
