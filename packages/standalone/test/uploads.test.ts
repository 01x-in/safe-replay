import { describe, expect, it } from 'vitest';
import { uploadReader } from '../src/uploads';

/** An upload that sends `size` bytes and then stays open, like a client that stalls. */
function open(size: number): { request: Request; finish(): void } {
  let finish: () => void = () => undefined;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      if (size > 0) controller.enqueue(new Uint8Array(size));
      finish = () => controller.close();
    },
  });
  const init: RequestInit & { duplex: 'half' } = { method: 'POST', body, duplex: 'half' };
  return { request: new Request('http://server/report', init), finish: () => finish() };
}
const whole = (size: number): Request =>
  new Request('http://server/report', { method: 'POST', body: new Uint8Array(size) });
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 10));

describe('uploadReader', () => {
  it('returns the whole upload, and stops at the limit', async () => {
    const read = uploadReader(100_000, 1_000_000);
    const body = await read(whole(100_000));
    expect(body instanceof Blob && body.size).toBe(100_000);
    expect(await read(whole(101_000))).toBe('large');
    expect(await read(open(101_000).request)).toBe('large');
    const declared = new Request('http://server/', {
      method: 'POST',
      headers: { 'content-length': '101000' },
    });
    expect(await read(declared)).toBe('large');
  });

  it('is not blocked by any number of uploads that send nothing', async () => {
    const read = uploadReader(100_000, 250_000);
    for (let i = 0; i < 500; i++) void read(open(0).request);
    expect(await read(whole(100_000))).toBeInstanceOf(Blob);
  });

  it('drops the oldest unfinished upload when memory runs out, not the new one', async () => {
    const read = uploadReader(100_000, 250_000);
    const oldest = read(open(90_000).request);
    const newer = open(90_000);
    const second = read(newer.request);
    await settle();
    expect(await read(whole(90_000))).toBeInstanceOf(Blob);
    expect(await oldest).toBe('dropped');
    newer.finish();
    expect(await second).toBeInstanceOf(Blob);
  });

  it('lets no single upload push out the others, even in tiny pieces', async () => {
    const read = uploadReader(100_000, 250_000);
    const other = open(90_000);
    const waiting = read(other.request);
    await settle();
    let sent = 0;
    const init: RequestInit & { duplex: 'half' } = {
      method: 'POST',
      body: new ReadableStream<Uint8Array>({
        pull(controller) {
          sent += 1;
          if (sent > 50_000) controller.close();
          else controller.enqueue(new Uint8Array([sent % 251]));
        },
      }),
      duplex: 'half',
    };
    const body = await read(new Request('http://server/', init));
    if (!(body instanceof Blob)) throw new Error(`The upload was ${body}`);
    const expected = Uint8Array.from({ length: 50_000 }, (_, index) => (index + 1) % 251);
    expect(Buffer.from(await body.arrayBuffer()).equals(expected)).toBe(true);
    other.finish();
    expect(await waiting).toBeInstanceOf(Blob);
  });

  it('counts open connections too', async () => {
    const read = uploadReader(100_000, 250_000);
    const first = read(open(0).request);
    for (let i = 0; i < 50; i++) void read(open(0).request);
    expect(await first).toBe('dropped');
  });

  it('frees the memory of finished, refused and broken uploads', async () => {
    const read = uploadReader(100_000, 250_000);
    const waiting = open(90_000);
    const first = read(waiting.request);
    await settle();
    for (let i = 0; i < 10; i++) {
      expect(await read(whole(100_000))).toBeInstanceOf(Blob);
      expect(await read(open(101_000).request)).toBe('large');
      const body = new ReadableStream<Uint8Array>({
        start: (controller) => controller.enqueue(new Uint8Array(50_000)),
        pull: (controller) => controller.error(new Error('connection lost')),
      });
      const init: RequestInit & { duplex: 'half' } = { method: 'POST', body, duplex: 'half' };
      expect(await read(new Request('http://server/', init))).toBe('broken');
    }
    waiting.finish();
    expect(await first).toBeInstanceOf(Blob);
  });
});
