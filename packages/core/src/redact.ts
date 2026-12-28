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
  return PATTERNS.reduce((result, pattern) => result.replace(pattern, REDACTED), text);
}

/** Replaces every visible character, keeping whitespace so the layout survives. */
export function maskText(text: string): string {
  return text.replace(/\S/g, '*');
}

const QUOTED = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g;
const URL_TOKEN = /url\(\s*(?:"[^"]*"|'[^']*'|[^)]*)\s*\)/gi;
const TEXT_DECLARATION =
  /((?:content|--[\w-]+)\s*:)((?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^;}"'])*)/gi;
const ICON_ESCAPE = /^["']\\[0-9a-f]{1,6}\s?["']$/i;
const FONT_URL = /\.(?:woff2?|ttf|otf)\b|data:(?:application\/)?(?:x-)?font/i;

const stripUrls = (css: string): string =>
  css.replace(URL_TOKEN, (token) =>
    FONT_URL.test(token) ? redactPatterns(token) : 'url("data:,")',
  );

const maskStrings = (css: string): string =>
  css.replace(QUOTED, (value) =>
    ICON_ESCAPE.test(value) ? value : `"${'*'.repeat(Math.max(0, value.length - 2))}"`,
  );

/** Stylesheets: drop image URLs, and mask text that CSS puts on the page. */
export function sanitizeCss(css: string): string {
  return stripUrls(css.replace(/\/\*[\s\S]*?\*\//g, '')).replace(
    TEXT_DECLARATION,
    (_match, property: string, value: string) => property + maskStrings(value),
  );
}

/** Inline styles and single values, which are more likely to hold live data. */
export function sanitizeCssValue(value: string): string {
  return maskStrings(stripUrls(value));
}
