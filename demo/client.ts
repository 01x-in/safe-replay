import { mountReportButton } from '@safe-replay/widget';

mountReportButton({
  endpoint: '/api/report',
  recorder: {
    rules: [
      { route: '/' },
      // The same chart, on a page where some fields may be recorded.
      { route: '/configured', allow: ['.diagnosis', '.medications'], mask: ['.started'] },
    ],
  },
});

function find<T extends Element>(selector: string): T {
  const found = document.querySelector<T>(selector);
  if (!found) throw new Error(`The demo page is missing ${selector}`);
  return found;
}

const note = find<HTMLTextAreaElement>('#note');
const failure = find<HTMLElement>('#failure');
const choices = [find<HTMLButtonElement>('#routine'), find<HTMLButtonElement>('#urgent')];
let urgent = false;

for (const choice of choices) {
  choice.addEventListener('click', () => {
    urgent = choice.id === 'urgent';
    failure.hidden = true;
    for (const each of choices) {
      each.classList.toggle('selected', each === choice);
      each.setAttribute('aria-pressed', String(each === choice));
    }
  });
}

find('#save').addEventListener('click', () => {
  if (!note.value) return;
  // The bug to report: urgent notes never save.
  failure.hidden = !urgent;
  if (urgent) return;
  const item = document.createElement('li');
  item.textContent = note.value;
  find('#notes').append(item);
  note.value = '';
});

// A global shortcut, like many apps have. Typing in the report form must not trigger it.
document.addEventListener('keydown', (event) => {
  const typing = event.target instanceof HTMLTextAreaElement;
  if (event.key === 'x' && !typing) document.body.dataset['shortcut'] = 'fired';
});
