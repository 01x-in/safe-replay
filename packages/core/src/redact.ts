import { STRUCTURAL } from './attributes';

const REDACTED = '[redacted]';

const MONTH =
  '(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|June?|July?|Aug(?:ust)?|Sept?(?:ember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)';

const PATTERNS: readonly RegExp[] = [
  // Starts only where a word starts: trying every letter of a long text would freeze the page.
  // The last part finds an address that touches the one before it.
  /(?<![\w.+%-])[\w.+%-]+@[\w-]+(?:\.[\w-]+)+(?:[\w.+%-]+@[\w-]+(?:\.[\w-]+)+)*/g,
  /\b(?:\d{1,3}\.){3}\d{1,3}\b/g,
  // Seven or more digits, however grouped: SSN, phone, card, ZIP+4, record numbers.
  /\+?\(?\d(?:[\s().-]{0,2}\d){6,}/g,
  /\b\d{4}[/-]\d{1,2}[/-]\d{1,2}\b/g,
  /\b\d{1,2}[/-]\d{1,2}[/-]\d{2,4}\b/g,
  /\b\d{1,2}\.\d{1,2}\.\d{4}\b/g,
  new RegExp(`\\b${MONTH}\\.?\\s+\\d{1,2}(?:st|nd|rd|th)?(?:,?\\s+\\d{4})?\\b`, 'gi'),
  new RegExp(`\\b\\d{1,2}(?:st|nd|rd|th)?\\s+${MONTH}\\.?(?:,?\\s+\\d{4})?\\b`, 'gi'),
];

const LABEL =
  /\b(?:MRN|SSN|DOB|(?:member|patient|account|policy)\s+(?:id|no|number))\b\s*(?:[:#]\s*)?/gi;

/** Removes identifiers with a recognisable format. It cannot find names. */
export function redactPatterns(text: string): string {
  return redactPieces([text])[0] ?? '';
}

interface Range {
  start: number;
  end: number;
}

// Where texts touch, a word can start or end in the middle of the joined text.
const withoutBounds = (pattern: RegExp): RegExp =>
  new RegExp(pattern.source.replaceAll('\\b', ''), pattern.flags);
const UNBOUNDED = PATTERNS.map(withoutBounds);
const UNBOUNDED_LABEL = withoutBounds(LABEL);

/** Finds labels followed by a value with a digit, and reads each value only once. */
function findLabelled(text: string, label: RegExp): Range[] {
  const ranges: Range[] = [];
  const word = /[\w-]+/y;
  let end = 0;
  let lastDigit = -1;
  let done = 0;
  for (const match of text.matchAll(label)) {
    const valueStart = match.index + match[0].length;
    if (match.index < done) continue;
    if (valueStart >= end) {
      word.lastIndex = valueStart;
      end = valueStart + (word.exec(text)?.[0].length ?? 0);
      lastDigit = end - 1;
      while (lastDigit >= valueStart && !/\d/.test(text.charAt(lastDigit))) lastDigit--;
    }
    if (lastDigit < valueStart) continue;
    ranges.push({ start: match.index, end });
    done = end;
  }
  return ranges;
}

const findIdentifiers = (text: string, patterns = PATTERNS, label = LABEL): Range[] =>
  patterns
    .flatMap((pattern) =>
      [...text.matchAll(pattern)].map(({ index, 0: match }) => ({
        start: index,
        end: index + match.length,
      })),
    )
    .concat(findLabelled(text, label));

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
    found = findIdentifiers(joined).concat(findIdentifiers(joined, UNBOUNDED, UNBOUNDED_LABEL));
  }
  let offset = 0;
  for (const piece of pieces) {
    for (const { start, end } of findIdentifiers(piece)) {
      found.push({ start: offset + start, end: offset + end });
    }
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
    `(?<escape>${ESCAPE})`,
    '(?<condition>@(?:supports|container)(?![\\w-]))',
    '(?<nested>selector\\()',
    '(?<end>[{;}])',
  ].join('|'),
  'gi',
);
const COMMENTS = new RegExp(COMMENT, 'g');
const ICON_ESCAPE = /^["']\\[0-9a-f]{1,6}\s?["']$/i;
const HEX_COLOR = /^(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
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

// An empty value would match elements where the attribute is empty.
const REMOVED_NAME = 'safe-replay-removed';

const quote = (text: string): string => `"${text.replaceAll('"', '%22')}"`;

/** Only fonts keep their address, because icons need them. */
function cleanCssUrl(token: string): string {
  const url = token.trim().replace(/^["']|["']$/g, '');
  if (FONT_DATA.test(url)) return `url(${quote(url)})`;
  const address = /^data:/i.test(url) ? '' : cleanUrl(url);
  return `url(${quote(FONT_FILE.test(address) ? address : 'data:,')})`;
}

/** Whether a name with an identifier could also be a color, as in `#12345678`, or a number. */
function isLikeValue(name: string, before: string): boolean {
  if (before === '#') return HEX_COLOR.test(name);
  return /^\d+(?:e-?\d+)?[a-z]*$/i.test(name);
}

/** Reads the CSS once from start to end, so that every part is seen as what the browser sees. */
function cleanCss(css: string, isValue: boolean): string {
  let isText = isValue;
  // Browsers also start by turning every kind of line end into the same one.
  const input = css.replace(/\r\n?|\f/g, '\n');
  const output: string[] = [];
  // In `a{color:#12345678}` the digits are a color, in `#a1234567{}` they are a name. Only the
  // next `{`, `}` or `;` tells, so until then these places in the output wait.
  let waiting: number[] = [];
  let isCondition = false;
  let hasNames = false;
  let hasOpenString = false;
  const settle = (areValues: boolean): void => {
    if (!areValues) for (const index of waiting) output[index] = REMOVED_NAME;
    waiting = [];
    isCondition = false;
    hasNames = false;
    hasOpenString = false;
  };

  const clean = (token: string, start: number, groups: Partial<Record<string, string>>): string => {
    if (groups.comment !== undefined) return '';
    if (groups.imported !== undefined) {
      return `${groups.rule ?? ''}${quote(cleanUrl(groups.imported.slice(1, -1)))}`;
    }
    if (groups.url !== undefined) return cleanCssUrl(groups.url);
    if (groups.broken !== undefined) {
      hasOpenString = true;
      return '""';
    }
    if (groups.selector !== undefined) {
      const { selector, attribute = '', value = '' } = groups;
      // Other attributes are not recorded, so their selectors cannot match in the replay anyway.
      const name = attribute.replace(/[|*]+$/, '').toLowerCase();
      const isEmpty = value === '""' || value === "''";
      const isKept = isEmpty || (!isText && STRUCTURAL.has(name) && !hasIdentifier(value));
      return selector.replace(COMMENTS, '') + (isKept ? value : `"${REMOVED_NAME}"`);
    }
    if (groups.name !== undefined) {
      if (!hasIdentifier(token)) return token;
      const isPartOfNumber = /\d\.$/.test(input.slice(Math.max(0, start - 2), start));
      const isPercentage = input[start - 1] === '.' && input[start + token.length] === '%';
      if (!isLikeValue(token, input.charAt(start - 1))) return REMOVED_NAME;
      if (!isPartOfNumber && !isPercentage) waiting.push(output.length);
      return token;
    }
    if (groups.string !== undefined) {
      if (isText) return ICON_ESCAPE.test(token) ? token : `"${'*'.repeat(token.length - 2)}"`;
      // An address can also be a plain string, as in `image-set("a.png" 1x)`.
      return /[/?]/.test(token) ? '""' : token;
    }
    if (groups.text !== undefined) {
      isText = true;
      return token.replace(COMMENTS, '');
    }
    if (groups.condition !== undefined && waiting.length === 0) isCondition = !hasNames;
    // Names inside `selector()` are names again. It can be written with escapes too.
    if (groups.nested !== undefined || groups.escape !== undefined) {
      hasNames = true;
      isCondition = false;
    }
    if (groups.end !== undefined) {
      settle(token === '{' ? isCondition : isValue || !hasOpenString);
      if (token !== '{') isText = isValue;
    }
    return token;
  };

  let done = 0;
  for (const match of input.matchAll(CSS_TOKEN)) {
    output.push(input.slice(done, match.index));
    output.push(clean(match[0], match.index, match.groups ?? {}));
    done = match.index + match[0].length;
  }
  output.push(input.slice(done));
  // A stylesheet can arrive in pieces, so the `{` may still follow.
  settle(isValue);
  return output.join('');
}

/** Stylesheets: drop image URLs, and mask text that CSS puts on the page. */
export function sanitizeCss(css: string): string {
  return cleanCss(css, false);
}

/** Inline styles and single values, which are more likely to hold live data. */
export function sanitizeCssValue(value: string): string {
  return cleanCss(value, true);
}
