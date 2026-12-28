import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { gunzipSync, strFromU8 } from 'fflate';
import { type Browser, type Page, chromium } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type {} from './browser-entry';

const here = (path: string): string => fileURLToPath(new URL(path, import.meta.url));
const ORIGIN = 'https://app.test';

let browser: Browser;
let page: Page;
let masked = '';
let raw = '';
let script = '';

async function mutate(target: Page): Promise<void> {
  await target.evaluate(async () => {
    const wait = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 60));
    const byId = (id: string): HTMLElement => {
      const element = document.getElementById(id);
      if (!element) throw new Error(`missing #${id}`);
      return element;
    };
    const added = document.createElement('section');
    added.innerHTML =
      '<b title="ZQDYNATTR">ZQDYNTEXT</b><i data-phi-allow>Dynamic label</i><img src="/ZQDYNIMG.png">';
    document.body.append(added);
    byId('plain').textContent = 'ZQCHANGEDTEXT';
    await wait();
    const node = byId('plain').firstChild;
    if (node) node.nodeValue = 'ZQCHARDATA';
    byId('plain').setAttribute('title', 'ZQATTRMUTATION');
    byId('plain').setAttribute('data-late', 'ZQLATEDATA');
    byId('plain').style.setProperty('background-image', 'url("/ZQLATESTYLE.png")');
    await wait();
    const sheet = document.styleSheets[0];
    sheet?.insertRule('.r::before { content: "ZQRULE"; background: url("/ZQRULEURL.png") }');
    const rule = sheet?.cssRules[1];
    if (rule instanceof CSSStyleRule) rule.style.setProperty('background', 'url("/ZQDECL.png")');
    const adopted = new CSSStyleSheet();
    adopted.replaceSync('.a::before { content: "ZQADOPTED" }');
    document.adoptedStyleSheets = [adopted];
    // An allow marker inside a shadow root must not override a mask marker outside it.
    byId('host').attachShadow({ mode: 'open' }).innerHTML = '<p data-phi-allow>ZQSHADOW</p>';
    history.pushState({}, '', '/patients/ZQPUSHSTATE?mrn=ZQPUSHQUERY');
    await wait();
  });
  await target.locator('#name').fill('ZQTYPED');
  await target.locator('#pw').fill('ZQTYPEDPW');
  await target.locator('#notes').fill('ZQTYPEDNOTES');
  await target.locator('#hiv').uncheck();
  await target.waitForTimeout(100);
}

async function open(): Promise<Page> {
  const target = await browser.newPage();
  const html = await readFile(here('./fixture.html'), 'utf8');
  await target.route('**/*', (route) =>
    route.request().isNavigationRequest()
      ? route.fulfill({ contentType: 'text/html', body: html })
      : route.fulfill({ status: 404, body: '' }),
  );
  await target.goto(`${ORIGIN}/patients/ZQPATH?mrn=ZQSEARCH#ZQHASH`);
  return target;
}

beforeAll(async () => {
  const bundled = await build({
    entryPoints: [here('./browser-entry.ts')],
    bundle: true,
    format: 'iife',
    write: false,
  });
  script = bundled.outputFiles[0]?.text ?? '';
  const executablePath = process.env['SAFE_REPLAY_CHROMIUM'];
  browser = await chromium.launch(executablePath ? { executablePath } : {});

  const control = await open();
  await control.addScriptTag({ content: script });
  await control.evaluate(() => window.harness.startRaw());
  await mutate(control);
  raw = await control.evaluate(() => window.harness.readRaw());
  await control.close();

  page = await open();
  await page.addScriptTag({ content: script });
  await page.evaluate(() => window.harness.startMasked());
  await mutate(page);
  const bytes = await page.evaluate(() => window.harness.readMasked());
  masked = strFromU8(gunzipSync(Uint8Array.from(bytes)));
}, 60_000);

afterAll(async () => {
  await browser?.close();
});

const canaries = (text: string): string[] => [...new Set(text.match(/ZQ[A-Z]+/g) ?? [])].sort();

describe('PHI leak test in a real browser', () => {
  it('control: plain rrweb leaks the planted values, so the scan works', () => {
    expect(canaries(raw).length).toBeGreaterThan(25);
  });

  it('control: every planted value is exercised, except passwords', () => {
    const planted = [
      ...canaries(readFileSync(here('./fixture.html'), 'utf8')),
      ...canaries(mutate.toString()),
    ];
    const seen = new Set(canaries(raw));
    // Plain rrweb always masks password fields, so the control cannot show these two.
    const unseen = [...new Set(planted)].filter((value) => !seen.has(value)).sort();
    expect(unseen).toEqual(['ZQPASSWORD', 'ZQTYPEDPW']);
  });

  it('contains none of the planted values', () => {
    expect(canaries(masked)).toEqual([]);
  });

  it('redacts identifiers inside allowed text', () => {
    expect(masked).not.toContain('123-45-6789');
    expect(masked).not.toContain('zq.allowed@example.org');
    expect(masked).toContain('Contact [redacted] [redacted]');
  });

  it('keeps allowed labels, from markup and from route rules', () => {
    expect(masked).toContain('Patient chart');
    expect(masked).toContain('Dynamic label');
    expect(masked).toContain('Medications');
  });

  it('reports the route pattern instead of the real URL', () => {
    expect(masked).toContain(`${ORIGIN}/patients/*`);
  });

  it('keeps typed text as mask characters in later snapshots, except passwords', () => {
    const events: { type: number }[] = JSON.parse(masked);
    const snapshot = JSON.stringify(events.filter((event) => event.type === 2).at(-1));
    const valueOf = (id: string): string | undefined => {
      const attributes = snapshot.match(new RegExp(`\\{[^{}]*"id":"${id}"[^{}]*\\}`))?.[0];
      const parsed: { value?: string } = JSON.parse(attributes ?? 'null');
      return parsed.value;
    };
    expect(valueOf('name')).toBe('*'.repeat('ZQTYPED'.length));
    expect(valueOf('notes')).toBe('*'.repeat('ZQTYPEDNOTES'.length));
    expect(valueOf('pw')).toBeUndefined();
    expect(valueOf('hiv')).toBeUndefined();
  });

  it('does not reveal checkbox state', () => {
    expect(masked).not.toMatch(/"(checked|selected|isChecked)":true/);
  });

  it('keeps about 30 seconds on a page that stays open for minutes', async () => {
    const target = await browser.newPage();
    await target.clock.install({ time: 1_700_000_000_000 });
    await target.route('**/*', (route) =>
      route.fulfill({ contentType: 'text/html', body: '<p id="tick">0</p>' }),
    );
    await target.goto(ORIGIN);
    await target.addScriptTag({ content: script });
    await target.evaluate(() => window.harness.startMasked());
    for (let second = 0; second < 180; second += 5) {
      await target.clock.runFor(5_000);
      await target.evaluate((n) => {
        const tick = document.getElementById('tick');
        if (tick) tick.textContent = String(n);
      }, second);
    }
    const now = await target.evaluate(() => Date.now());
    const bytes = await target.evaluate(() => window.harness.readMasked());
    const events: { type: number; timestamp: number }[] = JSON.parse(
      strFromU8(gunzipSync(Uint8Array.from(bytes))),
    );
    expect(events.slice(0, 2).map((event) => event.type)).toEqual([4, 2]);
    const age = now - (events[0]?.timestamp ?? 0);
    expect(age).toBeGreaterThanOrEqual(30_000);
    expect(age).toBeLessThanOrEqual(55_000);
    await target.close();
  });

  it.each([
    ['keeps allowed labels', '', true],
    ['ignores an allow marker on the outer page', 'data-phi-allow', true],
    ['obeys a mask marker on the outer page', 'data-phi-mask', false],
  ])('inside a frame: %s', async (_name, marker, labelKept) => {
    const target = await browser.newPage();
    await target.route('**/*', (route) =>
      route.fulfill({
        contentType: 'text/html',
        body: route.request().url().endsWith('/app')
          ? '<p data-phi-allow>Frame label</p><p>ZQFRAMED</p>'
          : `<div ${marker}><iframe src="/app"></iframe></div>`,
      }),
    );
    await target.goto(ORIGIN);
    const frame = target.frame({ url: /\/app$/ });
    if (!frame) throw new Error('The frame did not load');
    await frame.addScriptTag({ content: script });
    await frame.evaluate(() => window.harness.startMasked());
    const bytes = await frame.evaluate(() => window.harness.readMasked());
    const text = strFromU8(gunzipSync(Uint8Array.from(bytes)));
    expect(text.includes('Frame label')).toBe(labelKept);
    expect(canaries(text)).toEqual([]);
    await target.close();
  });

  /** Records a small page while `act` uses it, and returns everything that was captured. */
  async function recordPage(
    body: string,
    act: (target: Page) => Promise<void>,
    read: 'readMasked' | 'readNow' = 'readMasked',
  ): Promise<string> {
    const target = await browser.newPage();
    await target.route('**/*', (route) => route.fulfill({ contentType: 'text/html', body }));
    await target.goto(ORIGIN);
    await target.addScriptTag({ content: script });
    await target.evaluate(() => window.harness.startMasked());
    await act(target);
    await target.waitForTimeout(100);
    const bytes = await target.evaluate((name) => window.harness[name](), read);
    await target.close();
    return strFromU8(gunzipSync(Uint8Array.from(bytes)));
  }

  it('masks text placed directly in a shadow root, when added and when changed', async () => {
    const text = await recordPage('<div id="host"></div>', async (target) => {
      await target.evaluate(async () => {
        const root = document.getElementById('host')?.attachShadow({ mode: 'open' });
        const node = document.createTextNode('ZQSHADOWADDED');
        root?.append(node);
        await new Promise((resolve) => setTimeout(resolve, 60));
        node.nodeValue = 'ZQSHADOWCHANGED';
      });
    });
    expect(canaries(text)).toEqual([]);
  });

  it('keeps an allowed password field masked after "show password"', async () => {
    const text = await recordPage(
      '<input id="pw" type="password" data-phi-allow>',
      async (target) => {
        await target.locator('#pw').pressSequentially('ZQHIDDENPW');
        await target.evaluate(() => document.getElementById('pw')?.setAttribute('type', 'text'));
        await target.locator('#pw').pressSequentially('ZQSHOWNPW');
        await target.locator('#pw').blur();
      },
    );
    expect(canaries(text)).toEqual([]);
  });

  it.each(['new-password', 'one-time-code', 'section-pay cc-number'])(
    'never records an allowed field with autocomplete="%s"',
    async (autocomplete) => {
      const text = await recordPage(
        `<input id="field" autocomplete="${autocomplete}" data-phi-allow>`,
        async (target) => {
          await target.locator('#field').fill('ZQSECRET');
          await target.locator('#field').blur();
        },
      );
      expect(canaries(text)).toEqual([]);
    },
  );

  it.each([
    ['input', '<input id="field" data-phi-allow><button>Next</button>'],
    ['textarea', '<textarea id="field" data-phi-allow></textarea><button>Next</button>'],
    ['editable', '<div id="field" contenteditable data-phi-allow></div><button>Next</button>'],
  ])('does not record a half-typed identifier in an allowed %s', async (_name, body) => {
    const text = await recordPage(body, async (target) => {
      await target.locator('#field').pressSequentially('zqperson@example.org');
      await target.getByRole('button').focus();
    });
    expect(text).not.toContain('zqp');
    expect(text).toContain('[redacted]');
  });

  it('does not record a half-typed identifier when a snapshot is taken while typing', async () => {
    const text = await recordPage('<input id="field" data-phi-allow>', async (target) => {
      await target.locator('#field').pressSequentially('zqperson@exam');
    });
    expect(text).not.toContain('zqp');
  });

  it('does not record a half-typed identifier in a field inside a frame', async () => {
    const text = await recordPage('<p>Outer page</p>', async (target) => {
      await target.evaluate(async () => {
        const frame = document.createElement('iframe');
        frame.srcdoc = '<input id="field" data-phi-allow>';
        const loaded = new Promise((resolve) => frame.addEventListener('load', resolve));
        document.documentElement.setAttribute('data-phi-allow', '');
        document.body.append(frame);
        await loaded;
      });
      await target.waitForTimeout(100);
      await target.frameLocator('iframe').locator('#field').pressSequentially('zqperson@exam');
    });
    expect(text).not.toContain('zqp');
    expect(text).toContain('*'.repeat('zqperson@exam'.length));
  });

  it('records the text of an allowed field once the user leaves it', async () => {
    const text = await recordPage(
      '<input id="field" data-phi-allow><button>Next</button>',
      async (target) => {
        await target.locator('#field').pressSequentially('Blue form');
        await target.getByRole('button').focus();
      },
    );
    const inputs: { data: { source?: number; text?: string } }[] = JSON.parse(text);
    const typed = inputs.filter((event) => event.data.source === 5).map((event) => event.data.text);
    expect(typed.at(-1)).toBe('Blue form');
    expect(typed.slice(0, -1).join('')).toMatch(/^[*\s]+$/);
  });

  it('redacts an identifier that is split over several elements', async () => {
    const text = await recordPage(
      `<p data-phi-allow><span>zqjane</span>@example.org</p>
       <p data-phi-allow>Call <b>415</b>-<b>555</b>-0134 now</p>
       <div data-phi-allow style="display:flex"><div>987-65</div><div>-4321</div></div>
       <table data-phi-allow><tr><td>12345</td><td>67890</td></tr></table>
       <p id="late" data-phi-allow></p>`,
      async (target) => {
        await target.evaluate(() => {
          const late = document.getElementById('late');
          if (late) late.innerHTML = '<i>zqlate</i>@example.org';
        });
      },
    );
    for (const part of ['zqjane', 'zqlate', '@example.org', '"415"', '0134', '987-65', '4321']) {
      expect(text).not.toContain(part);
    }
    expect(text).toContain('Call ');
    // Separate table cells are separate values, so they are not read as one long number.
    expect(text).toContain('12345');
    expect(text).toContain('67890');
  });

  it('still redacts an identifier when the text next to it touches it', async () => {
    const text = await recordPage(
      `<div data-phi-allow style="display:flex"><span>Visit2</span><span>03/14/1962</span></div>
       <p data-phi-allow><b>Room</b><i>May 3, 1962</i></p>
       <p data-phi-allow><b>Chart</b><i>MRN A12</i></p>
       <p data-phi-allow><i>14 March 1962</i><b>th</b></p>`,
      async () => undefined,
    );
    for (const part of ['03/14/1962', 'May 3', 'A12', '14 March']) expect(text).not.toContain(part);
    expect(text).toContain('Room');
  });

  it('never records the raw text of a stylesheet inside an allowed element', async () => {
    const css = (name: string): string =>
      `.a { background: url("https://phi.test/${name}.png") } .b::after { content: "${name}" }`;
    const text = await recordPage(
      `<div id="box" data-phi-allow><style>${css('ZQSTYLETEXT')}</style><p>Shown</p></div>`,
      async (target) => {
        await target.evaluate(async (added) => {
          const style = document.createElement('style');
          style.textContent = added;
          document.getElementById('box')?.append(style);
          await new Promise((resolve) => setTimeout(resolve, 60));
          const node = style.firstChild;
          if (node) node.nodeValue = added.replaceAll('ZQSTYLEADDED', 'ZQSTYLECHANGED');
        }, css('ZQSTYLEADDED'));
      },
    );
    expect(canaries(text)).toEqual([]);
    expect(text).toContain('Shown');
  });

  it.each([
    ['for', '<label for="c">Verification code</label><input id="c" class="field" data-phi-allow>'],
    ['around', '<label>Your PIN <input class="field" data-phi-allow></label>'],
    ['by id', '<b id="l">Security code</b><input aria-labelledby="l" class="field" data-phi-allow>'],
    [
      'in two parts',
      '<b id="l">Verification</b><i id="k">code</i><input aria-labelledby="l k" class="field" data-phi-allow>',
    ],
    ['over two lines', '<label>Verification\n      code <input class="field" data-phi-allow></label>'],
  ])('never records an allowed field whose label names a code: %s', async (_name, body) => {
    const text = await recordPage(`${body}<button>Next</button>`, async (target) => {
      await target.locator('.field').pressSequentially('482913');
      await target.getByRole('button').focus();
    });
    expect(text).not.toContain('482913');
  });

  it.each(['readNow', 'readMasked'] as const)(
    'keeps an editor masked while focus moves inside it (%s)',
    async (read) => {
      const text = await recordPage(
        '<div id="field" contenteditable data-phi-allow><p id="line">x</p><button>Bold</button></div>',
        async (target) => {
          await target.locator('#line').click();
          await target.keyboard.type('zqperson@exam');
          await target.getByRole('button').focus();
        },
        read,
      );
      expect(text).not.toContain('zqp');
    },
  );

  it('keeps an editor masked while a field inside it has focus', async () => {
    const text = await recordPage(
      '<div id="field" contenteditable data-phi-allow><p id="line">x</p><input id="inner"></div>',
      async (target) => {
        await target.locator('#line').click();
        await target.keyboard.type('zqperson@exam');
        await target.locator('#inner').focus();
      },
    );
    expect(text).not.toContain('zqp');
  });

  it('updates allowed text when the masked text next to it changes what is redacted', async () => {
    const text = await recordPage(
      `<p><span data-phi-allow>zqjane</span><b><i id="a">@example.org</i></b></p>
       <p><span data-phi-allow>zqmary</span><b><i id="b"> is ready</i></b></p>`,
      async (target) => {
        await target.evaluate(() => {
          const set = (id: string, value: string): void => {
            const node = document.getElementById(id)?.firstChild;
            if (node) node.nodeValue = value;
          };
          set('a', ' is ready');
          set('b', '@example.org');
        });
      },
      'readNow',
    );
    const events: { data: { texts?: { value: string }[] } }[] = JSON.parse(text);
    const changed = events.flatMap((event) => event.data.texts ?? []).map((entry) => entry.value);
    expect(changed).toContain('zqjane');
    expect(changed).toContain('[redacted]');
    expect(changed.join()).not.toContain('example');
  });

  it('updates text next to a change after a paragraph became inline', async () => {
    const text = await recordPage(
      `<div><p id="p" data-phi-allow><span>zqjane</span><i id="a">@example.org</i></p></div>`,
      async (target) => {
        await target.evaluate(async () => {
          const paragraph = document.getElementById('p');
          if (paragraph) paragraph.style.display = 'inline';
          await new Promise((resolve) => setTimeout(resolve, 60));
          const node = document.getElementById('a')?.firstChild;
          if (node) node.nodeValue = ' is ready';
        });
      },
      'readNow',
    );
    expect(text).toContain('zqjane');
  });

  it('masks a style element that does not hold CSS', async () => {
    const text = await recordPage(
      `<style type="text/less">@patient: ZQLESSONE Doe;</style>
       <style id="less" type="text/less">@patient: x;</style>`,
      async (target) => {
        await target.evaluate(() => {
          const node = document.getElementById('less')?.firstChild;
          if (node) node.nodeValue = '@patient: ZQLESSTWO Doe;';
        });
      },
    );
    expect(canaries(text)).toEqual([]);
  });

  it.each([
    ['while typing', []],
    ['after moving to the outer editor', ['#line']],
  ])('keeps an editor in the shadow root of another editor masked %s', async (_name, next) => {
    const text = await recordPage(
      '<div id="field" contenteditable data-phi-allow><p id="line">x</p><div id="host"></div></div>',
      async (target) => {
        await target.evaluate(() => {
          const root = document.getElementById('host')?.attachShadow({ mode: 'open' });
          const inner = document.createElement('div');
          inner.id = 'inner';
          inner.contentEditable = 'true';
          inner.textContent = 'x';
          root?.append(inner);
        });
        await target.locator('#inner').click();
        await target.keyboard.type('zqperson@exam');
        for (const place of next) await target.locator(place).click();
      },
    );
    expect(text).not.toMatch(/zqp/);
  });

  it('records an editor that the user leaves from a control in a shadow root', async () => {
    const text = await recordPage(
      `<div id="field" contenteditable data-phi-allow><p id="line">x</p><span id="host"></span></div>
       <button>Next</button>`,
      async (target) => {
        await target.evaluate(() => {
          const root = document.getElementById('host')?.attachShadow({ mode: 'open' });
          root?.append(document.createElement('input'));
        });
        await target.locator('#line').click();
        await target.keyboard.type(' Blue form');
        await target.locator('#host input').focus();
        await target.getByRole('button').focus();
      },
      'readNow',
    );
    expect(text).toContain('Blue form');
  });

  it('updates unchanged text when the text next to it changes what is redacted', async () => {
    const text = await recordPage(
      `<p data-phi-allow><span>zqjane</span><i id="a">@example.org</i></p>
       <p data-phi-allow><span>zqmary</span><i id="b"> is ready</i></p>
       <p data-phi-allow><span>zqlucy</span><i id="c">@example.org</i></p>`,
      async (target) => {
        await target.evaluate(() => {
          const set = (id: string, value: string): void => {
            const node = document.getElementById(id)?.firstChild;
            if (node) node.nodeValue = value;
          };
          set('a', ' is ready');
          set('b', '@example.org');
          document.getElementById('c')?.remove();
        });
      },
      'readNow',
    );
    const events: { data: { texts?: { value: string }[] } }[] = JSON.parse(text);
    const changed = events.flatMap((event) => event.data.texts ?? []).map((entry) => entry.value);
    expect(changed.sort()).toEqual([' is ready', '[redacted]', '[redacted]', 'zqjane', 'zqlucy']);
  });

  it('removes tokens from the addresses of stylesheets and fonts', async () => {
    const text = await recordPage(
      `<link rel="stylesheet" href="https://zquser:ZQPASS@cdn.test/theme.css?token=ZQLINKTOKEN">
       <style>
         @import "https://cdn.test/more.css?token=ZQIMPORTTOKEN";
         @font-face { font-family: a; src: url("https://cdn.test/a.woff2?token=ZQFONTTOKEN") }
         @font-face { font-family: b; src: url(https://cdn.test/get?file=b.woff2&t=ZQQUERYFONT) }
       </style>`,
      async () => undefined,
    );
    expect(canaries(text)).toEqual([]);
    expect(text).not.toContain('zquser');
    expect(text).toContain('cdn.test/theme.css');
    expect(text).toContain('cdn.test/a.woff2');
  });

  it('records nothing that is added inside a blocked shadow host', async () => {
    const text = await recordPage('<div id="host" data-phi-block></div>', async (target) => {
      await target.evaluate(async () => {
        const root = document.getElementById('host')?.attachShadow({ mode: 'open' });
        const wait = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 60));
        await wait();
        const added = document.createElement('p');
        added.setAttribute('data-phi-allow', '');
        added.className = 'zqclass';
        added.textContent = 'ZQBLOCKEDSHADOW';
        root?.append(added);
        await wait();
        added.className = 'zqlater';
        added.firstChild?.replaceWith('ZQBLOCKEDLATER');
      });
    });
    expect(canaries(text)).toEqual([]);
    expect(text).not.toMatch(/zqclass|zqlater/);
  });

  it.each([
    'name="otp"',
    'id="mfaCode"',
    'name="user_pin"',
    'placeholder="Verification code"',
    'name="OTPCode"',
    'id="PINCode"',
    'name="userSSNInput"',
    'name="2FA"',
    'name="user2FACode"',
    'name="userPassCode"',
    'name="loginPassWord"',
  ])(
    'never records an allowed field that looks like a code: %s',
    async (attribute) => {
      const text = await recordPage(
        `<input class="field" type="text" ${attribute} data-phi-allow><button>Next</button>`,
        async (target) => {
          await target.locator('.field').pressSequentially('482913');
          await target.getByRole('button').focus();
        },
      );
      expect(text).not.toContain('482913');
    },
  );

  it('records the text of an allowed editor as soon as the user leaves it', async () => {
    const target = await browser.newPage();
    await target.route('**/*', (route) =>
      route.fulfill({
        contentType: 'text/html',
        body: '<div id="field" contenteditable data-phi-allow></div><button>Next</button>',
      }),
    );
    await target.goto(ORIGIN);
    await target.addScriptTag({ content: script });
    await target.evaluate(() => window.harness.startMasked());
    await target.locator('#field').pressSequentially('Blue form zqa@example.org');
    await target.getByRole('button').focus();
    const bytes = await target.evaluate(() => window.harness.readNow());
    const text = strFromU8(gunzipSync(Uint8Array.from(bytes)));
    expect(text).toContain('Blue form [redacted]');
    expect(text).not.toContain('zqa');
    await target.close();
  });

  it('records before slow images have loaded', async () => {
    const target = await browser.newPage();
    await target.route('**/*', (route) => {
      const { pathname } = new URL(route.request().url());
      if (pathname === '/slow.png') return undefined; // Never answers, so `load` never fires.
      if (pathname === '/recorder.js') {
        return route.fulfill({ contentType: 'text/javascript', body: script });
      }
      return route.fulfill({
        contentType: 'text/html',
        body: `<head><script src="/recorder.js"></script><script>harness.startMasked()</script></head>
          <body><p data-phi-allow>Early page</p><img src="/slow.png"></body>`,
      });
    });
    await target.goto(ORIGIN, { waitUntil: 'domcontentloaded' });
    const bytes = await target.evaluate(() => window.harness.readNow());
    expect(strFromU8(gunzipSync(Uint8Array.from(bytes)))).toContain('Early page');
    await target.close();
  });

  it('still plays back', async () => {
    const text = await page.evaluate((json) => window.harness.replay(json), masked);
    expect(text).toContain('Patient chart');
    expect(text).toContain('Dynamic label');
    expect(text).toContain('*');
    expect(canaries(text)).toEqual([]);
  });
});
