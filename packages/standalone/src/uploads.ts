/** `dropped`: made room for newer uploads. `broken`: the connection was lost. */
export type Upload = Blob | 'large' | 'dropped' | 'broken';

interface Arriving {
  size: number;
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
    if (arriving.delete(upload)) total -= upload.size;
  }

  function makeRoom(): void {
    for (const upload of arriving) {
      if (total <= maxTogether) return;
      forget(upload);
      upload.dropped = true;
      upload.cancel();
    }
  }

  return async (request) => {
    if (Number(request.headers.get('content-length') ?? 0) > maxBytes) return 'large';
    const reader = request.body?.getReader();
    if (!reader) return new Blob([]);
    const cancel = (): void => void reader.cancel().catch(() => undefined);
    const upload: Arriving = { size: 0, dropped: false, cancel };
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    arriving.add(upload);
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (upload.dropped) return 'dropped';
        if (done) return new Blob(chunks);
        upload.size += value.byteLength;
        total += value.byteLength;
        if (upload.size > maxBytes) {
          cancel();
          return 'large';
        }
        chunks.push(value);
        makeRoom();
      }
    } catch {
      return 'broken';
    } finally {
      forget(upload);
    }
  };
}
