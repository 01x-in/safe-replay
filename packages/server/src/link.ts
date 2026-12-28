const encoder = new TextEncoder();

// The prefix keeps these signatures from being valid for any other use of the same key.
const message = (fileUrl: string): Uint8Array<ArrayBuffer> =>
  encoder.encode(`safe-replay viewer link:${fileUrl}`);

function importKey(secret: string): Promise<CryptoKey> {
  const algorithm = { name: 'HMAC', hash: 'SHA-256' };
  return crypto.subtle.importKey('raw', encoder.encode(secret), algorithm, false, [
    'sign',
    'verify',
  ]);
}

/** Adds the file's address and a signature to the viewer page's address. */
export async function signLink(
  viewerUrl: string,
  fileUrl: string,
  secret: string,
): Promise<string> {
  const signature = await crypto.subtle.sign('HMAC', await importKey(secret), message(fileUrl));
  const link = new URL(viewerUrl);
  link.searchParams.set('file', fileUrl);
  link.searchParams.set(
    'signature',
    Array.from(new Uint8Array(signature), (byte) => byte.toString(16).padStart(2, '0')).join(''),
  );
  // Parentheses are valid in a URL but would end a Markdown link.
  return link.href.replace(/\(/g, '%28').replace(/\)/g, '%29');
}

/** Returns the file's address, or null if this link was not made with the same secret. */
export async function readLink(link: string, secret: string): Promise<string | null> {
  const { searchParams } = new URL(link);
  const fileUrl = searchParams.get('file');
  const signature = searchParams.get('signature');
  if (!fileUrl || !signature || !/^[0-9a-f]{64}$/.test(signature)) return null;
  const bytes = Uint8Array.from({ length: 32 }, (_, index) =>
    Number.parseInt(signature.slice(index * 2, index * 2 + 2), 16),
  );
  const valid = await crypto.subtle.verify('HMAC', await importKey(secret), bytes, message(fileUrl));
  return valid ? fileUrl : null;
}
