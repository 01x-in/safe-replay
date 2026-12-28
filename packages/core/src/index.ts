import { record } from '@rrweb/record';
import { EventType, type eventWithTime, IncrementalSource } from '@rrweb/types';
import { gzipSync, strToU8 } from 'fflate';
import { ReplayBuffer, dropOldInteractions } from './buffer';
import { isTextVisible, watchCommittedValues } from './fields';
import { createPolicy } from './policy';
import { maskText, redactPatterns } from './redact';
import { createSanitizer } from './sanitize';
import { type RecorderConfig, RecorderConfigSchema, type Report } from './schema';

export type { RecorderConfig, Report, RouteRule } from './schema';
export { redactPatterns } from './redact';

export interface MaskedBundle {
  /** Gzipped JSON array of rrweb events. */
  replay: Uint8Array;
  context: Pick<Report, 'route' | 'capturedAt' | 'replayFrom' | 'userAgent'>;
}

export interface Recorder {
  /** Packages the last `windowMs`. Recording continues. */
  capture(): MaskedBundle;
  stop(): void;
}

/** Starts recording now. Throws if the config or a selector is invalid. */
export function startRecorder(config: RecorderConfig = {}): Recorder {
  const resolved = RecorderConfigSchema.parse(config);
  const policy = createPolicy(resolved);
  const buffer = new ReplayBuffer(resolved.windowMs);
  const sanitize = createSanitizer(policy, record.mirror);

  const mask = (text: string, element: Element | null): string =>
    isTextVisible(policy, element) ? redactPatterns(text) : maskText(text);

  const keep = (event: eventWithTime): void => {
    const safe = sanitize(event);
    if (safe) buffer.push(safe);
  };

  const watcher = watchCommittedValues((editor) => {
    const walker = editor.ownerDocument.createTreeWalker(editor, NodeFilter.SHOW_TEXT);
    const texts: { id: number; value: string | null }[] = [];
    while (walker.nextNode()) {
      const id = record.mirror.getId(walker.currentNode);
      if (id > 0) texts.push({ id, value: walker.currentNode.nodeValue });
    }
    if (texts.length === 0) return;
    keep({
      type: EventType.IncrementalSnapshot,
      data: { source: IncrementalSource.Mutation, texts, attributes: [], removes: [], adds: [] },
      timestamp: Date.now(),
    });
  });
  const stop = record({
    emit: keep,
    // The default waits for every image, so problems on a slow page would be missed.
    recordAfter: 'DOMContentLoaded',
    checkoutEveryNms: resolved.windowMs / 2,
    blockSelector: policy.blockSelector,
    maskTextSelector: '*',
    maskTextFn: mask,
    maskAllInputs: true,
    maskInputFn: mask,
    slimDOMOptions: 'all',
    recordCanvas: false,
    recordCrossOriginIframes: false,
    collectFonts: false,
    inlineImages: false,
  });

  return {
    capture(): MaskedBundle {
      watcher.settle();
      const capturedAt = Date.now();
      const events = dropOldInteractions(
        buffer.read(capturedAt),
        capturedAt - resolved.windowMs,
      );
      return {
        replay: gzipSync(strToU8(JSON.stringify(events))),
        context: {
          route: policy.currentRoute(),
          capturedAt,
          replayFrom: Math.max(
            capturedAt - resolved.windowMs,
            events[0]?.timestamp ?? capturedAt,
          ),
          userAgent: navigator.userAgent,
        },
      };
    },
    stop(): void {
      stop?.();
      watcher.stop();
    },
  };
}

export interface SubmitResult {
  /** False when your backend could deliver the report to only some of its destinations. */
  complete: boolean;
}

export interface SubmitOptions {
  endpoint: string;
  bundle: MaskedBundle;
  title: string;
  description?: string;
  headers?: Record<string, string>;
}

/** Sends the report to your own backend, where `createReportHandler` receives it. */
export async function submitReport(options: SubmitOptions): Promise<SubmitResult> {
  const report: Report = {
    ...options.bundle.context,
    title: redactPatterns(options.title),
    description: redactPatterns(options.description ?? ''),
  };
  const body = new FormData();
  body.set('report', JSON.stringify(report));
  body.set(
    'replay',
    new Blob([new Uint8Array(options.bundle.replay)], { type: 'application/gzip' }),
    'replay.json.gz',
  );
  const response = await fetch(options.endpoint, {
    method: 'POST',
    body,
    headers: options.headers ?? {},
  });
  if (!response.ok) throw new Error(`Report was not accepted (HTTP ${response.status})`);
  return { complete: response.status !== 207 };
}
