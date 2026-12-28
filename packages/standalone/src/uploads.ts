/** `dropped`: made room for newer uploads. `broken`: the connection was lost. */
export type Upload = Blob | 'large' | 'dropped' | 'broken';

/** Roughly what an open connection costs, besides the bytes received. */
const CONNECTION_COST = 16 * 1024;
const FIRST_BUFFER_BYTES = 4 * 1024;

interface Arriving {
  /** Memory in use, never more than `maxBytes` and the cost of the connection. */
  cost: number;
  dropped: boolean;
  cancel(): void;
}

/**
 * Receives uploads into memory, `maxBytes` each and `maxTogether` for all that are still arriving.
 * Past that, the oldest is dropped: a client that stalls on purpose loses its place, and a new
 * report still gets through.
 */
export function uploadReader(
  maxBytes: number,
  maxTogether: number,
): (request: Request) => Promise<Upload> {
  const arriving = new Set<Arriving>(); // Oldest first.
  let total = 0;

  function forget(upload: Arriving): void {
    if (arriving.delete(upload)) total -= upload.cost;
  }

  function makeRoom(): void {
    for (const upload of arriving) {
      if (total <= maxTogether) return;
      forget(upload);
      upload.dropped = true;
      upload.cancel();
    }
  }

  function charge(upload: Arriving, cost: number): void {
    upload.cost += cost;
    total += cost;
    makeRoom();
  }

  return async (request) => {
    if (Number(request.headers.get('content-length') ?? 0) > maxBytes) return 'large';
    const reader = request.body?.getReader();
    if (!reader) return new Blob([]);
    const cancel = (): void => void reader.cancel().catch(() => undefined);
    const upload: Arriving = { cost: 0, dropped: false, cancel };
    let size = 0;
    // One buffer, because keeping many tiny pieces would take far more memory than their bytes.
    let buffer = new Uint8Array(0);
    arriving.add(upload);
    charge(upload, CONNECTION_COST);
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (upload.dropped) return 'dropped';
        if (done) return new Blob([buffer.subarray(0, size)]);
        const end = size + value.byteLength;
        if (end > maxBytes) {
          cancel();
          return 'large';
        }
        if (end > buffer.byteLength) {
          const doubled = Math.max(end, buffer.byteLength * 2, FIRST_BUFFER_BYTES);
          const larger = new Uint8Array(Math.min(doubled, maxBytes));
          larger.set(buffer);
          charge(upload, larger.byteLength - buffer.byteLength);
          buffer = larger;
        }
        buffer.set(value, size);
        size = end;
      }
    } catch {
      return 'broken';
    } finally {
      forget(upload);
    }
  };
}
