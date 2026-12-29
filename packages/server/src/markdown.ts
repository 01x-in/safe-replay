/** Keeps typed text literal, so a report cannot add images, links or HTML to an issue. */
export function escapeMarkdown(text: string): string {
  return text.replace(/[\\`*_[\]<>~|]/g, '\\$&');
}

/** Encodes the characters that would end a link early in Markdown or in Slack. */
export function escapeUrl(url: string): string {
  return url.replace(/[()<>|\s]/g, (character) =>
    character === '(' ? '%28' : character === ')' ? '%29' : encodeURIComponent(character),
  );
}
