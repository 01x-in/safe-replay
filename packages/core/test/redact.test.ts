import { describe, expect, it } from 'vitest';
import { maskText, redactPatterns, redactPieces, sanitizeCss, sanitizeCssValue } from '../src/redact';

describe('redactPatterns', () => {
  it.each([
    ['SSN', 'SSN 123-45-6789 on file', '123-45-6789'],
    ['email', 'mail jane.doe@example.org now', 'jane.doe@example.org'],
    ['phone', 'call (415) 555-0134 today', '555-0134'],
    ['international phone', 'call +1 415 555 0134', '555 0134'],
    ['US date', 'born 04/12/1961', '04/12/1961'],
    ['ISO date', 'born 1961-04-12', '1961-04-12'],
    ['long date', 'born April 12, 1961', 'April 12, 1961'],
    ['labelled MRN', 'MRN: A12-994', 'A12-994'],
    ['bare id', 'record 88401273', '88401273'],
    ['card', 'card 4111 1111 1111 1111', '4111 1111'],
    ['IPv4', 'from 203.0.113.42', '203.0.113.42'],
    ['ZIP+4', 'zip 94110-1234', '94110-1234'],
  ])('removes %s', (_name, input, secret) => {
    const output = redactPatterns(input);
    expect(output).not.toContain(secret);
    expect(output).toContain('[redacted]');
    expect(redactPatterns(output)).toBe(output);
  });

  it('leaves ordinary interface text alone', () => {
    const text = 'Save changes (3 of 12) - version 2.4.1';
    expect(redactPatterns(text)).toBe(text);
  });
});

describe('maskText', () => {
  it('keeps layout but no characters', () => {
    expect(maskText('Jane Doe\n 42')).toBe('**** ***\n **');
  });
});

describe('redactPieces', () => {
  it.each([
    ['a split date', ['Visit2', '03/14', '/1962', 'Room'], ['03/14', '/1962']],
    ['a split written date', ['Room', 'May', ' 3, 1962'], ['May', '3, 1962']],
    ['a split record number', ['Chart', 'MRN ', 'A12', 'ok'], ['A12']],
    ['a split IP address', ['v2', '10.0', '.0.1', 'x'], ['10.0', '.0.1']],
  ])('finds %s that touches other text', (_name, pieces, hidden) => {
    const result = redactPieces(pieces);
    expect(result).toHaveLength(pieces.length);
    for (const part of hidden) expect(result.join('|')).not.toContain(part);
  });

  it('stays fast on a long text with many identifiers', () => {
    const pieces = Array.from({ length: 60_000 }, () => 'on 05/03/2026 ');
    const started = performance.now();
    expect(redactPieces(pieces)[59_999]).toBe('on [redacted] ');
    expect(performance.now() - started).toBeLessThan(1_500);
  });

  it('leaves ordinary text alone', () => {
    const pieces = ['Take ', '2', ' tablets, ', '20 mg', ' each'];
    expect(redactPieces(pieces)).toEqual(pieces);
  });
});

describe('addresses in stylesheets', () => {
  it.each([
    ['a minified import', '@import"https://cdn.test/a.css?token=ZQT";'],
    ['a single-quoted import', "@import'https://cdn.test/a.css?token=ZQT';"],
    ['an image that mentions a font', '.a{background:url("data:image/svg+xml,<text>ZQT.woff2</text>")}'],
    ['a page that mentions a font type', '.a{background:url("data:text/html,ZQT data:font")}'],
    ['a path that only contains a font name', '.a{background:url(/a.woff2/ZQT.png)}'],
    ['a string that holds a comment start', '.a::after{content:"ZQT /* ward"} .b{color:red}'],
    ['a string between comment marks', '.a::after{content:"ZQT /*"} .b::after{content:"*/ ZQT"}'],
    ['a string that never ends', '.a::after{content:"ZQT ward'],
    ['a string after an escaped quote', '.a{--x:a\\"b;content:"ZQT"}'],
    ['an address that never ends', '.a{background:url(https://cdn.test/ZQT'],
    ['an address with an escaped quote', '.a{background:url("/a\\")?token=ZQT")}'],
    ['an import that never ends', '@import "https://cdn.test/a.css?token=ZQT'],
    ['a comment after a broken string', '.a{content:"x\n}/* ZQT " */.b{color:red}'],
    ['a string after a broken string', '.a{content:"x\n}.b::after{content:"ZQT"}'],
    ['the second line of a broken string', '.a{content:"x\nZQT ward"} .b{color:red}'],
    ['a broken string with another inside', '.a{content:"x\n "a}ZQT" ZQT;color:red}'],
    ['a broken string with a semicolon', '.a{content:"x; ZQT'],
    ['a broken string with a brace', '.a{content:"x} ZQT\n;color:red}'],
    ['a second broken string', '.a{content:"x\n "y; ZQT\n;color:red}'],
    ['a comment after a broken line', '.a{content:"x\n /* a; ZQT */;color:red}'],
    ['an address after a broken line', '.a{content:"x\n url(a;ZQT);color:red}'],
    ['a string after a comment', '.a{content/* ZQT */ /**/:/* c */"ZQT"}'],
    ['a spaced address after a broken line', '.a{content:"x\n url( "a)b; ZQT");color:red}'],
    ['a property name with an escape', '.a{c\\6fntent:"ZQT"}'],
    ['a property name with an escaped first letter', '.a{\\63 ontent:"ZQT"}'],
    ['a custom property with other letters', '.a{--größe:"ZQT"}'],
    ['a custom property with an escape', '.a{--a\\:b:"ZQT"}'],
    ['an address with an escaped capital U', '.a{background:\\55 rl(https://cdn.test/?t=ZQT)}'],
    ['an address with an escaped capital R', '.a{background:u\\52l(https://cdn.test/?t=ZQT)}'],
    ['an address with an escaped capital L', '.a{background:ur\\4c(https://cdn.test/?t=ZQT)}'],
    ['a name with a Windows line end after an escape', '.a{\\63\r\nontent:"ZQT"}'],
    ['an address with a Windows line end after an escape', '.a{b:\\75\r\nrl(/?t=ZQT)}'],
    ['an address with an escaped name', '.a{background:u\\72l(https://cdn.test/?t=ZQT)}'],
    ['a string that holds an address', '.a::after{content:"see url(" attr(x) "ZQT) ZQT"}'],
    ['a string that holds an import', `.a::after{content:"@import 'ZQT' ZQT"}`],
    ['a string that ends in a backslash', '.a::after{content:"ZQT\\'],
    ['an address given as a string', '.a{background:image-set("https://cdn.test/ZQT.png" 1x)}'],
    ['a comment', '.a{color:red}/* ZQT */.b{color:red}/* ZQT'],
  ])('cleans %s', (_name, css) => {
    expect(sanitizeCss(css)).not.toContain('ZQT');
  });

  it('keeps the rules after a string or address that holds a comment start', () => {
    const css = '.a::after{content:"/*"}.b{src:url(https://cdn.test/*/a.woff2)}.c{color:red}';
    const clean = sanitizeCss(css);
    expect(clean).toContain('.c{color:red}');
    expect(clean).toContain('https://cdn.test/*/a.woff2');
  });

  it('keeps strings that are not text on the page', () => {
    const css = `.a[class="w-1/2"]{font-family:"Open Sans";grid-template-areas:"a b"}
      @font-face{src:url("https://cdn.test/a.woff2") format("woff2")}.b{content:"\\f101"}`;
    expect(sanitizeCss(css)).toBe(css);
  });

  it.each([
    ['dashes', '-'],
    ['escapes', '\\{'],
    ['escaped numbers', '\\63 '],
    ['open addresses', 'url('],
    ['escapes before wide spaces', '\\6\u00a0'],
    ['wide spaces after a letter', '\u00a0'],
  ])('stays fast on a long run of %s', (_name, part) => {
    const started = performance.now();
    sanitizeCss(part.repeat(100_000));
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it('keeps attribute selectors, however they are spaced', () => {
    const css = '[class *= "bg-red-500/50"]{color:red}[type=\n"a/b"][role=tab]{color:red}';
    expect(sanitizeCss(css)).toBe(css);
    expect(sanitizeCss('[class=/* c */"a/b"]{color:red}')).toBe('[class="a/b"]{color:red}');
  });

  it.each([
    ['an address', '[href = "/patients/ZQT?token=ZQT"]'],
    ['an address without spaces', 'a[href^="/patients/ZQT"]'],
    ['a name', '[data-patient="ZQT"]'],
    ['a name without quotes', '[ data-patient /* ZQT */ ~= ZQT i]'],
    ['a label', "[aria-label*='ZQT' i]"],
    ['a namespace', '[svg|href="ZQT"]'],
    ['an escaped name', '[hre\\66="ZQT"]'],
    ['an identifier in a class', '[class="mrn-123-45-6789"]'],
    ['an identifier with escapes', '[id=ZQT\\@example\\.org]'],
    ['an identifier with escaped digits', '[id="12\\33 -45-6789"]'],
    ['an address as a value', '[class=url(/p?token=ZQT)]'],
  ])('removes %s from an attribute selector', (_name, selector) => {
    const clean = sanitizeCss(`${selector}{color:red}`);
    expect(clean).not.toMatch(/ZQT|6789/);
    expect(clean).toContain('{color:red}');
  });

  it.each(['#ZQT\\@example\\.org', '.mrn-123-45-6789', 'a.x#p-12\\33 -45-6789:hover'])(
    'removes an identifier from the selector %s',
    (selector) => {
      const clean = sanitizeCss(`${selector}{color:red}.w-1\\/2{color:#fff}`);
      expect(clean).not.toMatch(/ZQT|6789/);
      expect(clean).toContain('{color:red}.w-1\\/2{color:#fff}');
    },
  );

  it('removes an address from a custom property that looks like a selector', () => {
    const css = '--x:[src=url(/p?token=ZQT)]';
    expect(sanitizeCss(`.a{${css}}`)).not.toContain('ZQT');
    expect(sanitizeCssValue(css)).not.toContain('ZQT');
  });

  it.each(['input[value="N/A"]', '[title=ZQT]', '[class="mrn-123-45-6789"]', '.mrn-123-45-6789'])(
    'does not make %s match other elements',
    (selector) => {
      const clean = sanitizeCss(`${selector}{color:red}`);
      expect(clean).toContain('safe-replay-removed');
      expect(clean).not.toMatch(/""|N\/A|ZQT|6789/);
    },
  );

  it.each([
    '.a{color:#00000000;background:linear-gradient(#12345678,#a1234567 50%)}',
    '.a{--shade:#00000000}.b{color:#1234567f}',
    '.a{border-color:#a1234567;font-family:"{"}',
    '.a{background:#a1234567 var(--b, "{");color:red}',
    '.a{width:33.33333333%;opacity:.12345678;margin:-.12345678em 1.12345678e-7px}',
    '@keyframes x{14.28571429%{color:red}.28571429%{color:red}}',
    '@supports (color:#00000000){.a{color:red}}',
    '@container style(--shade:#00000000) and (width>.12345678em){.a{color:red}}',
    '@media (min-width:47.99999999em){.a{color:#00000000}}',
  ])('keeps the colors and numbers in %s', (css) => {
    expect(sanitizeCss(css)).toBe(css);
  });

  it('keeps colors in a condition that also has an address', () => {
    const css =
      '@supports (color:#00000000) and (background-image:url(data:image/png;base64,AAAA)){.a{color:red}}';
    expect(sanitizeCss(css)).toBe(css.replace('data:image/png;base64,AAAA', '"data:,"'));
  });

  it('keeps colors and numbers in inline styles', () => {
    const css = 'color:#00000000;width:33.33333333%';
    expect(sanitizeCssValue(css)).toBe(css);
  });

  it.each([
    '#a1234567{color:red}',
    '#a1234567 .b,.c{color:red}',
    '.a{#a1234567 &{color:red}}',
    '#a1234567[class="a;b"]{color:red}',
    "#a1234567[class='a}b']{color:red}",
    '#a1234567/*;*/{color:red}',
    '#a1234567 .x\\;y{color:red}',
    '.a{color:red}#a1234567 ',
    '.a{color:#00000000 .url(foo;}#a1234567{color:red})}',
    '@supports selector(#a1234567){.a{color:red}}',
    '@supports selector(a:hover #a1234567) and (color:red){.a{color:red}}',
    '@supports s\\65lector(#a1234567){.a{color:red}}',
    '@scope (#a1234567){.a{color:red}}',
    '@supports selector(#a1234567) and at-rule(@container){.a{color:red}}',
    '@supports at-rule(@container) and selector(#a1234567){.a{color:red}}',
    '#a1234567 @supports (color:red){.a{color:red}}',
    '@supports (color:red){#a1234567{color:red}}',
    '.a{background:#00000000 url(/assets/*/x.png)}#a1234567{color:red/*x*/;}',
    '#a1234567[title="bad\n"]{}.x{content:"hi"}',
    '#a1234567[title="bad\n"]{}.x{content:"hi"}\n}',
    "#a1234567[title='bad\n]{}.x{content:'hi'};",
    '.a{background:#00000000 url(/*.png)}#a1234567{color:red}.b{background:url(*/x);}',
    '.a{color:#00000000 "/*\n}#a1234567{color:red}.b{margin:0 */;}',
  ])(
    'removes an identifier that looks like a color from the selectors in %s',
    (css) => {
      expect(sanitizeCss(css)).not.toContain('1234567');
    },
  );

  it('keeps selectors for empty values', () => {
    const css = `input[value=""]{color:red}[title='']{color:red}`;
    expect(sanitizeCss(css)).toBe(css);
  });

  it('keeps font names in rules for classes with escapes', () => {
    const css = `.sm\\:heading:hover{font-family:"Open Sans"}
      .a>.\\32xl\\:p:hover,.content:hover,#content:hover{font-family:"Open Sans"}`;
    expect(sanitizeCss(css)).toBe(css);
  });

  it('continues after a broken string', () => {
    expect(sanitizeCss('.a{content:"x\n;color:red}.b{color:blue}')).toBe(
      '.a{content:"";color:red}.b{color:blue}',
    );
  });

  it('removes comments from inline styles', () => {
    expect(sanitizeCssValue('color: red /* ZQT */; width: 1px')).toBe('color: red ; width: 1px');
  });

  it.each(['data:font/woff2;base64,AAAA', 'data:application/x-font-ttf;base64,AAAA'])(
    'keeps an embedded font: %s',
    (url) => {
      expect(sanitizeCss(`@font-face{src:url(${url})}`)).toContain(url);
    },
  );
});

describe('long texts', () => {
  it.each(['a', '1', 'a.', '+', 'mrn-', 'mrn ', 'a@b.c+'])('reads many %j without freezing', (unit) => {
    const text = unit.repeat(60_000 / unit.length);
    const start = performance.now();
    redactPatterns(text);
    sanitizeCss(`.${'\\61 '.repeat(15_000)}{color:red}`);
    expect(performance.now() - start).toBeLessThan(1000);
  });

  it('finds emails that touch each other, and labels before a value with a digit', () => {
    expect(redactPatterns('to a@b.co+x@y.com now')).toBe('to [redacted] now');
    expect(redactPatterns('mrn-mrn 5, MRN: ab-7, mrn none')).toBe('mrn-[redacted], [redacted], mrn none');
  });
});
