import { STRUCTURAL } from './attributes';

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

const ESCAPE = String.raw`\\(?:\r\n|[\s\S]|$)`;
const STRING = `"(?:${ESCAPE}|[^"\\\\\\n\\r\\f])*"|'(?:${ESCAPE}|[^'\\\\\\n\\r\\f])*'`;

// A string without an end on its line.
const OPEN_STRING = `"(?:${ESCAPE}|[^"\\\\\\n\\r\\f])*|'(?:${ESCAPE}|[^'\\\\\\n\\r\\f])*`;
const COMMENT = String.raw`/\*(?:[^*]|\*(?!/))*(?:\*/|$)`;
// Names can be written with escapes: "u\72l" is "url".
const URL_START = String.raw`(?:\\0{0,4}[57]5[ \t\n]?|\\?u)(?:\\0{0,4}[57]2[ \t\n]?|\\?r)(?:\\0{0,4}[46]c[ \t\n]?|\\?l)\(\s*`;
const URL_REST = `(?:(?:${STRING})[^)]*|(?:${ESCAPE}|[^)\\\\])*)`;
const URL_END = String.raw`(?:\)|$)`;
// A space after an escaped number belongs to the name: "\63 ontent" is "content".
const LETTER = `(?:[\\w-]|[^\\x00-\\x7f]|${ESCAPE}|(?<=\\\\[0-9a-f]{1,6})[ \\t\\n])`;
// Names with escapes or letters outside ASCII are rare, so they all count as text.
const TEXT_NAME = `(?:content|--${LETTER}+|[\\w-]*(?:[^\\x00-\\x7f]|${ESCAPE})${LETTER}*)`;

const GAP = `(?:[ \\t\\n]|${COMMENT})*`;

/** Everything in a stylesheet that can hold text or addresses, or decides how to read them. */
const CSS_TOKEN = new RegExp(
  [
    `(?<comment>${COMMENT})`,
    `(?<rule>@import\\s*)(?<imported>${STRING})`,
    `${URL_START}(?<url>${URL_REST})${URL_END}`,
    `(?<selector>\\[${GAP}(?<attribute>(?:${LETTER}|[|*])+)${GAP}[~|^$*]?=${GAP})(?<value>${STRING}|${LETTER}+(?!${LETTER}|\\())`,
    `(?<=[.#])(?<name>${LETTER}+)`,
    `(?<string>${STRING})`,
    // Browsers skip the rest of the declaration after an open string, so this does too.
    `(?<broken>(?:${OPEN_STRING})(?:${COMMENT}|${URL_START}${URL_REST}${URL_END}|${STRING}|${OPEN_STRING}|${ESCAPE}|[^;}"'\\\\])*)`,
    `(?<text>(?<![\\w.#-]|[^\\x00-\\x7f]|\\\\[\\s\\S]|\\\\[0-9a-f]{1,6}[ \\t\\n])${TEXT_NAME}${GAP}:)`,
    ESCAPE,
    '(?<end>[;}])',
  ].join('|'),
  'gi',
);
const COMMENTS = new RegExp(COMMENT, 'g');
const ICON_ESCAPE = /^["']\\[0-9a-f]{1,6}\s?["']$/i;
const FONT_FILE = /\.(?:woff2?|ttf|otf)$/i;
const FONT_DATA = /^data:(?:font\/|application\/(?:x-)?font)/i;

/** Turns `\40` and `\@` into the character they stand for. */
const decodeEscapes = (css: string): string =>
  css.replace(/\\(?:([0-9a-f]{1,6})[ \t\n]?|([\s\S]))/gi, (_match, hex?: string, char = '') => {
    if (hex === undefined) return char === '\n' ? '' : char;
    const code = Number.parseInt(hex, 16);
    return code > 0x10ffff ? '\ufffd' : String.fromCodePoint(code);
  });

function hasIdentifier(css: string): boolean {
  const text = decodeEscapes(css);
  return redactPatterns(text) !== text;
}

const quote = (text: string): string => `"${text.replaceAll('"', '%22')}"`;

/** Only fonts keep their address, because icons need them. */
function cleanCssUrl(token: string): string {
  const url = token.trim().replace(/^["']|["']$/g, '');
  if (FONT_DATA.test(url)) return `url(${quote(url)})`;
  const address = /^data:/i.test(url) ? '' : cleanUrl(url);
  return `url(${quote(FONT_FILE.test(address) ? address : 'data:,')})`;
}

/** Reads the CSS once from start to end, so that every part is seen as what the browser sees. */
function cleanCss(css: string, isValue: boolean): string {
  let isText = isValue;
  // Browsers also start by turning every kind of line end into the same one.
  const input = css.replace(/\r\n?|\f/g, '\n');
  return input.replace(CSS_TOKEN, (token: string, ...rest: unknown[]) => {
    const groups = rest.at(-1) as Partial<Record<string, string>>;
    if (groups.comment !== undefined) return '';
    if (groups.imported !== undefined) {
      return `${groups.rule ?? ''}${quote(cleanUrl(groups.imported.slice(1, -1)))}`;
    }
    if (groups.url !== undefined) return cleanCssUrl(groups.url);
    if (groups.broken !== undefined) return '""';
    if (groups.selector !== undefined) {
      const { selector, attribute = '', value = '' } = groups;
      // Other attributes are not recorded, so their selectors cannot match in the replay anyway.
      const name = attribute.replace(/[|*]+$/, '').toLowerCase();
      const isKept = !isText && STRUCTURAL.has(name) && !hasIdentifier(value);
      return selector.replace(COMMENTS, '') + (isKept ? value : '""');
    }
    if (groups.name !== undefined) return hasIdentifier(token) ? 'redacted' : token;
    if (groups.string !== undefined) {
      if (isText) return ICON_ESCAPE.test(token) ? token : `"${'*'.repeat(token.length - 2)}"`;
      // An address can also be a plain string, as in `image-set("a.png" 1x)`.
      return /[/?]/.test(token) ? '""' : token;
    }
    if (groups.text !== undefined) {
      isText = true;
      return token.replace(COMMENTS, '');
    }
    if (groups.end !== undefined) isText = isValue;
    return token;
  });
}

/** Stylesheets: drop image URLs, and mask text that CSS puts on the page. */
export function sanitizeCss(css: string): string {
  return cleanCss(css, false);
}

/** Inline styles and single values, which are more likely to hold live data. */
export function sanitizeCssValue(value: string): string {
  return cleanCss(value, true);
}
