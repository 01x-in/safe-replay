/** Teams can theme the form by setting `--safe-replay-accent` on `:root`. */
export const STYLES = `
:host { all: initial; }
* { box-sizing: border-box; }
[hidden] { display: none !important; }
button, input, textarea { font: inherit; }
.launch, dialog { font: 15px/1.45 system-ui, sans-serif; }
.launch, .send, .close {
  background: var(--safe-replay-accent, #1f4e79); color: #fff; border: 0; cursor: pointer;
}
.launch {
  position: fixed; bottom: 20px; z-index: 2147483000; padding: 10px 16px; border-radius: 8px;
  box-shadow: 0 2px 8px rgb(0 0 0 / .25);
}
.bottom-right { right: 20px; }
.bottom-left { left: 20px; }
dialog {
  width: min(440px, calc(100vw - 32px)); padding: 22px 24px; border: 0; border-radius: 10px;
  background: #fff; color: #1a222b; box-shadow: 0 12px 40px rgb(0 0 0 / .3);
}
dialog::backdrop { background: rgb(15 23 32 / .45); }
h2 { margin: 0 0 14px; font-size: 18px; outline: none; }
label { display: block; margin: 12px 0 4px; font-weight: 600; }
.optional { font-weight: 400; color: #56616d; }
input, textarea {
  width: 100%; padding: 8px 10px; border: 1px solid #8a96a3; border-radius: 6px;
  background: #fff; color: inherit;
}
textarea { resize: vertical; }
p { margin: 10px 0 0; }
.note { font-size: 13px; color: #56616d; }
.notice { padding: 8px 10px; border-radius: 6px; font-size: 13px; background: #fff4d6; color: #5c4300; }
.error { color: #a3201a; }
.actions { display: flex; justify-content: flex-end; gap: 10px; margin-top: 18px; }
.actions button { padding: 8px 16px; border-radius: 6px; cursor: pointer; }
.cancel { border: 1px solid #8a96a3; background: #fff; color: inherit; }
.send:disabled { opacity: .6; cursor: default; }
:focus-visible { outline: 3px solid #6aa5dc; outline-offset: 2px; }
`;
