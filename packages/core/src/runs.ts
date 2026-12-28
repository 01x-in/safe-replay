import { redactPatterns, redactPieces } from './redact';

/** Whether the element's text continues on the same line as the text around it. */
function isInline(element: Element): boolean {
  const view = element.ownerDocument.defaultView;
  if (!view) return true;
  const { display } = view.getComputedStyle(element);
  if (display.startsWith('inline') || display === 'contents') return true;
  if (display === 'none' || !element.parentElement) return false;
  const parent = view.getComputedStyle(element.parentElement);
  return parent.display.endsWith('flex') && parent.flexDirection.startsWith('row');
}

const isElement = (node: Node | null): node is Element => node?.nodeType === 1;
const isText = (node: Node): node is Text => node.nodeType === 3;

/** Groups the text below `container` that reads as one piece, such as `<b>415</b>-555-0134`. */
function collectRuns(container: Node): Text[][] {
  const runs: Text[][] = [[]];
  const walk = (parent: Node): void => {
    for (const child of parent.childNodes) {
      if (isText(child)) runs.at(-1)?.push(child);
      else if (isElement(child)) {
        if (child.tagName !== 'BR' && isInline(child)) walk(child);
        else runs.push([]);
      }
    }
  };
  walk(container);
  return runs;
}

export interface RunRedactor {
  redact(node: Text): string;
  /** Call before each event, because the page may have changed. */
  reset(): void;
}

/** Redacts text nodes, including identifiers that continue in the elements next to them. */
export function createRunRedactor(): RunRedactor {
  let known = new Map<Text, string>();
  return {
    reset(): void {
      known = new Map();
    },
    redact(node): string {
      if (!known.has(node)) {
        let container = node.parentNode;
        while (isElement(container) && container.parentNode && isInline(container)) {
          container = container.parentNode;
        }
        for (const run of container ? collectRuns(container) : []) {
          const pieces = redactPieces(run.map((text) => text.data));
          for (const [index, text] of run.entries()) known.set(text, pieces[index] ?? '');
        }
      }
      return known.get(node) ?? redactPatterns(node.data);
    },
  };
}
