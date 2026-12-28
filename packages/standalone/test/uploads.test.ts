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
    const read = uploadReader(100, 1_000);
    const body = await read(whole(100));
    expect(body instanceof Blob && body.size).toBe(100);
    expect(await read(whole(101))).toBe('large');
    expect(await read(open(101).request)).toBe('large');
    const declared = new Request('http://server/', {
      method: 'POST',
      headers: { 'content-length': '101' },
    });
    expect(await read(declared)).toBe('large');
  });

  it('is not blocked by any number of uploads that send nothing', async () => {
    const read = uploadReader(100, 200);
    for (let i = 0; i < 500; i++) void read(open(0).request);
    expect(await read(whole(100))).toBeInstanceOf(Blob);
  });

  it('drops the oldest unfinished upload when memory runs out, not the new one', async () => {
    const read = uploadReader(100, 200);
    const oldest = read(open(90).request);
    const newer = open(90);
    const second = read(newer.request);
    await settle();
    expect(await read(whole(90))).toBeInstanceOf(Blob);
    expect(await oldest).toBe('dropped');
    newer.finish();
    expect(await second).toBeInstanceOf(Blob);
  });

  it('frees the memory of finished, refused and broken uploads', async () => {
    const read = uploadReader(100, 200);
    const waiting = open(90);
    const first = read(waiting.request);
    await settle();
    for (let i = 0; i < 10; i++) {
      expect(await read(whole(100))).toBeInstanceOf(Blob);
      expect(await read(open(101).request)).toBe('large');
      const body = new ReadableStream<Uint8Array>({
        start: (controller) => controller.enqueue(new Uint8Array(50)),
        pull: (controller) => controller.error(new Error('connection lost')),
      });
      const init: RequestInit & { duplex: 'half' } = { method: 'POST', body, duplex: 'half' };
      expect(await read(new Request('http://server/', init))).toBe('broken');
    }
    waiting.finish();
    expect(await first).toBeInstanceOf(Blob);
  });
});
