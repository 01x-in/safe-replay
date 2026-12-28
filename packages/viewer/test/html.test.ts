import { gzipSync, strToU8 } from 'fflate';
import { describe, expect, it } from 'vitest';
import { replayToHtml } from '../src/index';

const report = {
  title: '</script><script>alert(1)</script>',
  description: '<img src=x onerror=alert(1)>',
  route: '/patients/*',
  capturedAt: 2,
  replayFrom: 1,
  userAgent: 'test',
};

describe('replayToHtml', () => {
  it('does not let report text become markup', () => {
    const html = replayToHtml(report, gzipSync(strToU8('[]')));
    expect(html).not.toContain('alert(1)</script>');
    expect(html).not.toContain('<img src=x');
    expect(html.match(/<script/g)).toHaveLength(2);
    expect(html.match(/<\/script/g)).toHaveLength(2);
  });

  it('only allows its own script, and no outgoing requests from it', () => {
    const html = replayToHtml(report, gzipSync(strToU8('[]')));
    expect(html).toMatch(/script-src 'sha256-[\w+/=]+'/);
    expect(html).toContain("default-src 'none'");
    expect(html).not.toContain('connect-src');
  });

  it('handles replays larger than one encoding chunk', () => {
    const bytes = new Uint8Array(100_000).map((_, index) => index % 251);
    const data = /"replay":"([^"]+)"/.exec(replayToHtml(report, bytes))?.[1] ?? '';
    expect(new Uint8Array(Buffer.from(data, 'base64'))).toEqual(bytes);
  });
});
