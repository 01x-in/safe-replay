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
  /** Texts recorded earlier that must now be recorded differently, because of a change in `parent`. */
  affectedBy(parent: Node): Text[];
  /** Call before each event, because the page may have changed. */
  reset(): void;
}

/** Redacts text nodes, including identifiers that continue in the elements next to them. */
export function createRunRedactor(): RunRedactor {
  let known = new Map<Text, string>();
  let containers = new Set<Node>();
  const recorded = new WeakMap<Text, string>();
  /** Every node around a recorded text, because styles can change which one is the container. */
  const recordedIn = new WeakSet<Node>();

  /** The nearest node around the text that starts on its own line. */
  const findContainer = (parent: Node | null): Node | null => {
    let container = parent;
    while (isElement(container) && container.parentNode && isInline(container)) {
      container = container.parentNode;
    }
    return container;
  };

  /** Redacts everything in the container, and returns its texts the first time. */
  const compute = (container: Node | null): Text[] => {
    if (!container || containers.has(container)) return [];
    containers.add(container);
    const runs = collectRuns(container);
    for (const run of runs) {
      const pieces = redactPieces(run.map((text) => text.data));
      for (const [index, text] of run.entries()) known.set(text, pieces[index] ?? '');
    }
    return runs.flat();
  };

  return {
    reset(): void {
      known = new Map();
      containers = new Set();
    },
    redact(node): string {
      for (let around = node.parentNode; around; around = around.parentNode) {
        recordedIn.add(around);
      }
      if (!known.has(node)) compute(findContainer(node.parentNode));
      const result = known.get(node) ?? redactPatterns(node.data);
      recorded.set(node, result);
      return result;
    },
    affectedBy(parent): Text[] {
      const container = findContainer(parent);
      // Skips areas where all text is masked, so that a busy page costs little extra.
      if (!container || !recordedIn.has(container)) return [];
      return compute(container).filter(
        (text) => recorded.has(text) && recorded.get(text) !== known.get(text),
      );
    },
  };
}
