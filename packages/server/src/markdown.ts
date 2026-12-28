/** Keeps typed text literal, so a report cannot add images, links or HTML to an issue. */
export function escapeMarkdown(text: string): string {
  return text.replace(/[\\`*_[\]<>~|]/g, '\\$&');
}
