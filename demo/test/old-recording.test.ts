import { replayToHtml } from '@safe-replay/viewer';
import { type Browser, chromium } from 'playwright';
import { afterAll, beforeAll, expect, it } from 'vitest';
import saved from './fixtures/recording-format-1.json' with { type: 'json' };

let browser: Browser;
beforeAll(async () => {
  const executablePath = process.env['SAFE_REPLAY_CHROMIUM'];
  browser = await chromium.launch(executablePath ? { executablePath } : {});
}, 30_000);
afterAll(() => browser?.close());

// Servers keep recordings and add the current player when someone watches. Do not record this file
// again to make the test pass: a failure means that replays which teams already saved stop working.
it('plays a recording that was saved by an earlier version', async () => {
  const viewer = await browser.newPage({ viewport: { width: 1100, height: 720 } });
  viewer.setDefaultTimeout(5_000);
  const problems: string[] = [];
  viewer.on('pageerror', (error) => problems.push(error.message));
  await viewer.setContent(
    replayToHtml(saved.report, new Uint8Array(Buffer.from(saved.replay, 'base64'))),
  );
  await expect.poll(() => viewer.getByText('Saved in December 2026').isVisible()).toBe(true);
  const frame = viewer.frameLocator('iframe');
  await expect.poll(() => frame.getByText('Patient chart').isVisible()).toBe(true);
  expect(await frame.locator('#notes li').count()).toBe(0);

  await viewer.getByLabel('Speed').selectOption('4');
  await viewer.getByRole('button', { name: 'Play' }).click();
  await expect.poll(() => frame.locator('#notes li').count(), { timeout: 5_000 }).toBe(1);
  expect(problems).toEqual([]);
}, 20_000);
