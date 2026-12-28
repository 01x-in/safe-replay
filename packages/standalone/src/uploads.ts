/** `dropped`: made room for newer uploads. `broken`: the connection was lost. */
export type Upload = Blob | 'large' | 'dropped' | 'broken';

/** Roughly what an open connection and each received piece cost, besides their bytes. */
const CONNECTION_COST = 16 * 1024;
const PIECE_COST = 256;

interface Arriving {
  /** Memory in use, which is more than the bytes received. */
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
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    arriving.add(upload);
    charge(upload, CONNECTION_COST);
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (upload.dropped) return 'dropped';
        if (done) return new Blob(chunks);
        size += value.byteLength;
        if (size > maxBytes) {
          cancel();
          return 'large';
        }
        chunks.push(value);
        charge(upload, value.byteLength + PIECE_COST);
      }
    } catch {
      return 'broken';
    } finally {
      forget(upload);
    }
  };
}
