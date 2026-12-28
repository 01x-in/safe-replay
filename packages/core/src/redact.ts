const REDACTED = '[redacted]';

const MONTH =
  '(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|June?|July?|Aug(?:ust)?|Sept?(?:ember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)';

const PATTERNS: readonly RegExp[] = [
  /[\w.+%-]+@[\w-]+(?:\.[\w-]+)+/g,
  /\b(?:MRN|SSN|DOB|(?:member|patient|account|policy)\s+(?:id|no|number))\b\s*[:#]?\s*(?=[\w-]*\d)[\w-]+/gi,
  /\b(?:\d{1,3}\.){3}\d{1,3}\b/g,
  // Seven or more digits, however grouped: SSN, phone, card, ZIP+4, record numbers.
  /\+?\(?\d(?:[\s().-]{0,2}\d){6,}/g,
  /\b\d{4}[/-]\d{1,2}[/-]\d{1,2}\b/g,
  /\b\d{1,2}[/-]\d{1,2}[/-]\d{2,4}\b/g,
  /\b\d{1,2}\.\d{1,2}\.\d{4}\b/g,
  new RegExp(`\\b${MONTH}\\.?\\s+\\d{1,2}(?:st|nd|rd|th)?(?:,?\\s+\\d{4})?\\b`, 'gi'),
  new RegExp(`\\b\\d{1,2}(?:st|nd|rd|th)?\\s+${MONTH}\\.?(?:,?\\s+\\d{4})?\\b`, 'gi'),
];

/** Removes identifiers with a recognisable format. It cannot find names. */
export function redactPatterns(text: string): string {
  return redactPieces([text])[0] ?? '';
}

interface Range {
  start: number;
  end: number;
}

// Where texts touch, a word can start or end in the middle of the joined text.
const UNBOUNDED = PATTERNS.map(
  (pattern) => new RegExp(pattern.source.replaceAll('\\b', ''), pattern.flags),
);

const findIdentifiers = (text: string, offset: number, patterns = PATTERNS): Range[] =>
  patterns.flatMap((pattern) =>
    [...text.matchAll(pattern)].map(({ index, 0: match }) => ({
      start: offset + index,
      end: offset + index + match.length,
    })),
  );

function mergeRanges(ranges: Range[]): Range[] {
  const merged: Range[] = [];
  for (const range of ranges.sort((a, b) => a.start - b.start)) {
    const last = merged.at(-1);
    if (last && range.start < last.end) last.end = Math.max(last.end, range.end);
    else merged.push(range);
  }
  return merged;
}

/** Redacts texts that read as one, so an identifier split between them is found too. */
export function redactPieces(pieces: readonly string[]): string[] {
  const joined = pieces.join('');
  let found: Range[] = [];
  if (pieces.length > 1) {
    found = findIdentifiers(joined, 0).concat(findIdentifiers(joined, 0, UNBOUNDED));
  }
  let offset = 0;
  for (const piece of pieces) {
    for (const range of findIdentifiers(piece, offset)) found.push(range);
    offset += piece.length;
  }
  const ranges = mergeRanges(found);
  if (ranges.length === 0) return [...pieces];
  offset = 0;
  let next = 0;
  return pieces.map((piece) => {
    const from = offset;
    offset += piece.length;
    let result = '';
    let done = 0;
    for (let range = ranges[next]; range && range.start < offset; range = ranges[next]) {
      const end = Math.min(range.end - from, piece.length);
      if (end > done) {
        result += piece.slice(done, Math.max(range.start - from, 0)) + REDACTED;
        done = end;
      }
      // A range that continues in the next piece is still needed there.
      if (range.end > offset) break;
      next += 1;
    }
    return result + piece.slice(done);
  });
}

/** Drops the parts of an address where credentials live. */
export function cleanUrl(url: string): string {
  const address = url.replace(/[?#].*$/s, '');
  return redactPatterns(address.replace(/^([a-z][a-z\d+.-]*:)?\/\/[^/@]*@/i, '$1//'));
}

/** Replaces every visible character, keeping whitespace so the layout survives. */
export function maskText(text: string): string {
  return text.replace(/\S/g, '*');
}

// Text that never ends counts up to the end of the input, so that nothing is left unmasked.
const ESCAPE = String.raw`\\(?:[\s\S]|$)`;
const STRING = `"(?:${ESCAPE}|[^"\\\\])*(?:"|$)|'(?:${ESCAPE}|[^'\\\\])*(?:'|$)`;
const URL_FUNCTION = `url\\(\\s*(?:(?:${STRING})[^)]*|(?:${ESCAPE}|[^)\\\\])*)(?:\\)|$)`;

const URL_TOKEN = new RegExp(URL_FUNCTION, 'gi');
const STRING_OR_ESCAPE = new RegExp(`${STRING}|${ESCAPE}`, 'g');
// Strings and addresses can hold comment marks, so they are matched first.
const COMMENT = new RegExp(`${STRING}|${URL_FUNCTION}|${ESCAPE}|/\\*[\\s\\S]*?(?:\\*/|$)`, 'gi');
const TEXT_DECLARATION = new RegExp(
  `((?:content|--[\\w-]+)\\s*:)((?:${STRING}|${ESCAPE}|[^;}"'\\\\])*)`,
  'gi',
);
const IMPORT = new RegExp(`(@import\\s*)(${STRING})`, 'gi');
const ICON_ESCAPE = /^["']\\[0-9a-f]{1,6}\s?["']$/i;
const FONT_FILE = /\.(?:woff2?|ttf|otf)$/i;
const FONT_DATA = /^data:(?:font\/|application\/(?:x-)?font)/i;

const stripComments = (css: string): string =>
  css.replace(COMMENT, (token) => (token.startsWith('/*') ? '' : token));

const stripUrls = (css: string): string =>
  css
    .replace(URL_TOKEN, (token) => {
      const url = token
        .replace(/^url\(|\)$/gi, '')
        .trim()
        .replace(/^["']|["']$/g, '');
      if (FONT_DATA.test(url)) return `url("${url.replaceAll('"', '%22')}")`;
      const address = /^data:/i.test(url) ? '' : cleanUrl(url);
      if (!FONT_FILE.test(address)) return 'url("data:,")';
      return `url("${address.replaceAll('"', '%22')}")`;
    })
    .replace(
      IMPORT,
      (_match, start: string, url: string) => `${start}"${cleanUrl(url.slice(1, -1)).replaceAll('"', '%22')}"`,
    );

const maskStrings = (css: string): string =>
  css.replace(STRING_OR_ESCAPE, (value) =>
    value.startsWith('\\') || ICON_ESCAPE.test(value)
      ? value
      : `"${'*'.repeat(Math.max(0, value.length - 2))}"`,
  );

/** Stylesheets: drop image URLs, and mask text that CSS puts on the page. */
export function sanitizeCss(css: string): string {
  return stripUrls(stripComments(css)).replace(
    TEXT_DECLARATION,
    (_match, property: string, value: string) => property + maskStrings(value),
  );
}

/** Inline styles and single values, which are more likely to hold live data. */
export function sanitizeCssValue(value: string): string {
  return maskStrings(stripUrls(stripComments(value)));
}
