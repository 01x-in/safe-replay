import { describe, expect, it } from 'vitest';
import { maskText, redactPatterns, sanitizeCss } from '../src/redact';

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

describe('addresses in stylesheets', () => {
  it.each([
    ['a minified import', '@import"https://cdn.test/a.css?token=ZQT";'],
    ['a single-quoted import', "@import'https://cdn.test/a.css?token=ZQT';"],
    ['an image that mentions a font', '.a{background:url("data:image/svg+xml,<text>ZQT.woff2</text>")}'],
    ['a page that mentions a font type', '.a{background:url("data:text/html,ZQT data:font")}'],
    ['a path that only contains a font name', '.a{background:url(/a.woff2/ZQT.png)}'],
  ])('cleans %s', (_name, css) => {
    expect(sanitizeCss(css)).not.toContain('ZQT');
  });

  it.each(['data:font/woff2;base64,AAAA', 'data:application/x-font-ttf;base64,AAAA'])(
    'keeps an embedded font: %s',
    (url) => {
      expect(sanitizeCss(`@font-face{src:url(${url})}`)).toContain(url);
    },
  );
});
