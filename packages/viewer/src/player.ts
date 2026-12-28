// Runs inside the generated HTML file, not in the app that uses this package.
import '@rrweb/replay/dist/style.css';
import './player.css';
import { Replayer } from '@rrweb/replay';
import { EventType, type eventWithTime } from '@rrweb/types';
import { ReportSchema } from '@safe-replay/core/schema';
import { gunzipSync, strFromU8 } from 'fflate';

function element<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  properties: Partial<HTMLElementTagNameMap[K]> = {},
  ...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const node = Object.assign(document.createElement(tag), properties);
  node.append(...children);
  return node;
}

const clock = (ms: number): string => {
  const seconds = Math.floor(ms / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
};

function start(): void {
  const data: { report: unknown; replay: string } = JSON.parse(
    document.getElementById('replay-data')?.textContent ?? '',
  );
  const report = ReportSchema.parse(data.report);
  const bytes = Uint8Array.from(atob(data.replay), (char) => char.charCodeAt(0));
  const events: eventWithTime[] = JSON.parse(strFromU8(gunzipSync(bytes)));
  // rrweb rebuilds the page from the last Meta event before the seek point, but its snapshot follows
  // a few milliseconds later. Without this, seeking between the two shows an outdated page.
  for (const [index, event] of events.entries()) {
    const next = events[index + 1];
    if (event.type === EventType.Meta && next?.type === EventType.FullSnapshot) {
      event.timestamp = next.timestamp;
    }
  }
  // Extends the timeline to the moment of the click, even if the page was idle before it.
  events.push({
    type: EventType.Custom,
    data: { tag: 'captured', payload: {} },
    timestamp: Math.max(report.capturedAt, events.at(-1)?.timestamp ?? 0),
  });

  const captured = new Date(report.capturedAt).toLocaleString();
  const stage = element('main', { className: 'stage' });
  const toggle = element('button', { type: 'button', textContent: 'Play' });
  const position = element('input', { type: 'range', min: '0', step: '10', value: '0' });
  position.setAttribute('aria-label', 'Position');
  const time = element('output');
  const speed = element(
    'select',
    {},
    ...['0.5', '1', '2', '4'].map((value) =>
      element('option', { value, textContent: `${value}x`, selected: value === '1' }),
    ),
  );
  document.body.append(
    element(
      'header',
      { className: 'report' },
      element('h1', { textContent: report.title }),
      element('p', { textContent: report.description, hidden: !report.description }),
      element('p', {
        className: 'context',
        textContent: `${report.route} · ${captured} · ${report.userAgent}`,
      }),
    ),
    stage,
    element(
      'footer',
      { className: 'controls' },
      toggle,
      position,
      time,
      element('label', {}, 'Speed', speed),
    ),
  );

  const replayer = new Replayer(events, { root: stage, mouseTail: false, showWarning: false });
  const { startTime, totalTime } = replayer.getMetaData();
  // Events before this point only rebuild the page.
  const offset = Math.min(Math.max(0, report.replayFrom - startTime), totalTime);
  const length = totalTime - offset;
  position.max = String(length);

  let playing = false;
  const show = (at: number): void => {
    position.value = String(at);
    position.setAttribute('aria-valuetext', clock(at));
    time.textContent = `${clock(at)} / ${clock(length)}`;
  };
  const setPlaying = (value: boolean): void => {
    playing = value;
    toggle.textContent = value ? 'Pause' : 'Play';
  };
  const seek = (at: number): void => {
    // rrweb applies only events strictly before the target, so aim just past whole milliseconds.
    const target = offset + at + 0.5;
    if (playing) replayer.play(target);
    else replayer.pause(target);
    show(at);
  };
  const tick = (): void => {
    if (!playing) return;
    show(Math.min(length, Math.max(0, replayer.getCurrentTime() - offset)));
    requestAnimationFrame(tick);
  };

  toggle.addEventListener('click', () => {
    if (playing) {
      setPlaying(false);
      replayer.pause();
      return;
    }
    const at = Number(position.value);
    setPlaying(true);
    seek(at >= length - 10 ? 0 : at);
    tick();
  });
  position.addEventListener('input', () => seek(Number(position.value)));
  speed.addEventListener('change', () => replayer.setConfig({ speed: Number(speed.value) }));
  replayer.on('finish', () => {
    setPlaying(false);
    show(length);
  });

  const fit = (): void => {
    const { offsetWidth: width, offsetHeight: height } = replayer.iframe;
    if (!width || !height) return;
    const scale = Math.min(1, stage.clientWidth / width, stage.clientHeight / height);
    replayer.wrapper.style.transform = `scale(${scale}) translate(-50%, -50%)`;
  };
  replayer.on('resize', fit);
  new ResizeObserver(fit).observe(stage);

  seek(0);
  fit();
}

function run(): void {
  try {
    start();
  } catch {
    document.body.replaceChildren(
      element('p', {
        className: 'error',
        textContent: 'This replay cannot be played. The file may be damaged or incomplete.',
      }),
    );
  }
}

// Rebuilding the recorded page while this one is still loading leaves both loading forever.
if (document.readyState === 'complete') run();
else window.addEventListener('load', run, { once: true });
