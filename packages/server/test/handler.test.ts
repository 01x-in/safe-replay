import { gzipSync, strToU8 } from 'fflate';
import { describe, expect, it, vi } from 'vitest';
import { type Destination, createReportHandler, webhook } from '../src/index';

const replay = gzipSync(strToU8('[]'));
const report = {
  title: 'Save fails',
  description: 'Call 415-555-0134',
  route: '/patients/*',
  capturedAt: 1,
  replayFrom: 0,
  userAgent: 'test',
};

function request(json: string = JSON.stringify(report), file: Uint8Array = replay): Request {
  const body = new FormData();
  body.set('report', json);
  body.set('replay', new Blob([new Uint8Array(file)]), 'replay.json.gz');
  return new Request('https://app.test/report', { method: 'POST', body });
}

const ok = (): Destination => ({
  name: 'ok',
  deliver: vi.fn(async () => ({ url: 'https://t.test/1' })),
});
const broken: Destination = {
  name: 'broken',
  deliver: async () => {
    throw new Error('token abc123');
  },
};

describe('createReportHandler', () => {
  it('delivers a report and redacts typed text again', async () => {
    const destination = ok();
    const handler = createReportHandler({ destinations: [destination], authorize: () => true });
    const response = await handler(request());
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({
      delivered: [{ name: 'ok', url: 'https://t.test/1' }],
      failed: [],
    });
    expect(destination.deliver).toHaveBeenCalledWith(
      expect.objectContaining({ description: 'Call [redacted]' }),
      expect.objectContaining({ filename: 'replay.json.gz' }),
    );
  });

  it.each([
    ['unauthorized', () => false, request(), 401],
    ['invalid JSON', () => true, request('{'), 400],
    ['missing field', () => true, request('{}'), 400],
    ['not gzip', () => true, request(undefined, strToU8('plain text')), 400],
    ['wrong method', () => true, new Request('https://app.test/report'), 405],
  ])('rejects %s with problem details', async (_name, authorize, input, status) => {
    const destination = ok();
    const response = await createReportHandler({ destinations: [destination], authorize })(input);
    expect(response.status).toBe(status);
    expect(response.headers.get('content-type')).toBe('application/problem+json');
    expect(await response.json()).toMatchObject({
      type: expect.any(String),
      title: expect.any(String),
      status,
      detail: expect.any(String),
    });
    expect(destination.deliver).not.toHaveBeenCalled();
  });

  it('rejects oversized replays', async () => {
    const handler = createReportHandler({
      destinations: [ok()],
      authorize: () => true,
      maxReplayBytes: 5,
    });
    expect((await handler(request())).status).toBe(413);
  });

  it('stops reading an oversized upload that does not declare its size', async () => {
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller): void {
        sent += 64 * 1024;
        if (sent > 20 * 1024 * 1024) controller.close();
        else controller.enqueue(new Uint8Array(64 * 1024));
      },
    });
    const init: RequestInit & { duplex: 'half' } = {
      method: 'POST',
      body,
      duplex: 'half',
      headers: { 'content-type': 'multipart/form-data; boundary=x' },
    };
    const handler = createReportHandler({
      destinations: [ok()],
      authorize: () => true,
      maxReplayBytes: 1024,
    });
    const response = await handler(new Request('https://app.test/report', init));
    expect(response.status).toBe(413);
    expect(sent).toBeLessThan(1024 * 1024);
  });

  it('rejects a small file that expands to a huge one, and broken gzip data', async () => {
    const destination = ok();
    const handler = createReportHandler({
      destinations: [destination],
      authorize: () => true,
      maxExpandedBytes: 1024 * 1024,
    });
    const bomb = gzipSync(new Uint8Array(4 * 1024 * 1024));
    expect((await handler(request(undefined, bomb))).status).toBe(413);
    expect((await handler(request(undefined, replay.slice(0, 12)))).status).toBe(400);
    expect(destination.deliver).not.toHaveBeenCalled();
  });

  it('reports partial failure without exposing the error', async () => {
    const handler = createReportHandler({ destinations: [ok(), broken], authorize: () => true });
    const response = await handler(request());
    expect(response.status).toBe(207);
    const text = await response.text();
    expect(text).toContain('broken');
    expect(text).not.toContain('abc123');
  });

  it('returns 502 when every destination fails', async () => {
    const handler = createReportHandler({ destinations: [broken], authorize: () => true });
    expect((await handler(request())).status).toBe(502);
  });
});

describe('webhook', () => {
  const attachment = {
    filename: 'replay.json.gz',
    contentType: 'application/gzip',
    bytes: replay,
  };

  it('posts JSON plus the file', async () => {
    const send = vi.fn(
      async (_url: string, _init: RequestInit) => new Response('{}', { status: 200 }),
    );
    const destination = webhook({ url: 'https://hooks.test/in', fetch: send });
    await destination.deliver(report, attachment);
    const [url, init] = send.mock.calls[0] ?? [];
    expect(url).toBe('https://hooks.test/in');
    const body = init?.body;
    if (!(body instanceof FormData)) throw new Error('expected FormData');
    expect(JSON.parse(String(body.get('report')))).toEqual(report);
    const file = body.get('replay');
    if (!(file instanceof Blob)) throw new Error('expected a file');
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(new Uint8Array(replay));
  });

  it('throws on an error status', async () => {
    const destination = webhook({
      url: 'https://hooks.test/in',
      fetch: async () => new Response('', { status: 500 }),
    });
    await expect(destination.deliver(report, attachment)).rejects.toThrow('500');
  });
});
