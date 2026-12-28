import type { ResolvedConfig, RouteRule } from './schema';

const MASK = '[data-phi-mask]';
const ALLOW = '[data-phi-allow]';
const BLOCK = '[data-phi-block]';
const MEDIA = 'img,picture,video,audio,canvas,svg,embed,object'
  .split(',')
  .map((tag) => `${tag}:not(${ALLOW})`);

export interface Policy {
  /** Static for the whole session, because rrweb reads it once. */
  readonly blockSelector: string;
  isAllowed(element: Element | null): boolean;
  /** Whether the element or anything around it is blocked. Unlike rrweb, looks past shadow roots. */
  isBlocked(element: Element | null): boolean;
  currentRoute(): string;
}

export function routeToRegExp(route: string): RegExp {
  const source = route
    .split('/')
    .map((segment) =>
      segment === '**'
        ? '.*'
        : segment.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*'),
    )
    .join('/');
  return new RegExp(`^${source}/?$`);
}

const isElement = (value: unknown): value is Element =>
  typeof value === 'object' && value !== null && 'nodeType' in value && value.nodeType === 1;

/** Parent element, crossing shadow roots and same-origin iframes. */
function parentOf(element: Element): Element | null {
  if (element.parentElement) return element.parentElement;
  const root = element.getRootNode();
  if ('host' in root && isElement(root.host)) return root.host;
  return element.ownerDocument.defaultView?.frameElement ?? null;
}

export function createPolicy(config: ResolvedConfig): Policy {
  const compiled = config.rules.map((rule) => ({ rule, pattern: routeToRegExp(rule.route) }));
  const blockSelector = [BLOCK, ...MEDIA, ...config.rules.flatMap((r) => r.block ?? [])].join(',');

  // Report a bad selector at startup, instead of silently masking or missing things later.
  const probe = document.createElement('div');
  probe.matches(blockSelector);
  for (const { rule } of compiled) {
    for (const selector of [...(rule.allow ?? []), ...(rule.mask ?? [])]) probe.matches(selector);
  }

  let cachedPath: string | undefined;
  let active: RouteRule[] = [];
  let allow = ALLOW;
  let mask = MASK;
  const refresh = (): void => {
    if (location.pathname === cachedPath) return;
    cachedPath = location.pathname;
    active = compiled.filter((c) => c.pattern.test(location.pathname)).map((c) => c.rule);
    allow = [ALLOW, ...active.flatMap((r) => r.allow ?? [])].join(',');
    mask = [MASK, ...active.flatMap((r) => r.mask ?? [])].join(',');
  };

  return {
    blockSelector,
    isBlocked(element: Element | null): boolean {
      for (let node = element; node; node = parentOf(node)) {
        if (node.matches(blockSelector)) return true;
      }
      return false;
    },
    currentRoute(): string {
      refresh();
      return active[0]?.route ?? '/[unmatched]';
    },
    isAllowed(element: Element | null): boolean {
      try {
        refresh();
        let allowed = false;
        let insidePage = true;
        for (let node = element; node; node = parentOf(node)) {
          if (node.matches(mask) || node.matches(blockSelector)) return false;
          // When the app runs in a frame, the outer page may add masks but never allow anything.
          if (insidePage) allowed ||= node.matches(allow);
          if (node === document.documentElement) insidePage = false;
        }
        // A detached element may have had a masked ancestor, so it counts as masked.
        return allowed && !insidePage;
      } catch {
        return false;
      }
    },
  };
}
