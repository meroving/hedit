// The way between the editing script (src/client.js) and the Windows and Linux app.
//
// There, unlike in the Mac app, the editing script shares its world with the page's own scripts
// (when they are on), and the page could post to wry's IPC handler too. So this runs at document
// start, before any of them: it keeps its own reference to the IPC function and signs every
// message with a token the app made for this window, which no page script can read. The app
// refuses messages without it, and messages from any other page. The app puts client.js in
// `start` below, where it finds `heditChannel`, and fills in the page's address and the token.
(() => {
  'use strict';
  const MAIN = /*MAIN*/;
  if (window.top !== window || location.href.split('#')[0] !== MAIN) return;
  const native = window.chrome?.webview ?? window.webkit?.messageHandlers?.ipc;
  if (!native) return;
  const post = native.postMessage.bind(native);
  const { stringify } = JSON;
  const define = Object.defineProperty;
  const resolved = Promise.resolve();
  const signed = '{"t":' + stringify(/*TOKEN*/) + ',';
  const waiting = Object.create(null);
  let next = 0;

  const heditChannel = Object.freeze({
    // Answers with the app's reply, as text.
    postMessage(body) {
      const id = ++next;
      return new Promise((resolve) => {
        waiting[id] = resolve;
        post(signed + '"id":' + id + ',"b":' + stringify(body) + '}');
      });
    },
  });
  // The app's replies, and its questions: `__heditAsk(n, async () => …)` answers whether the
  // function returned true.
  define(window, '__heditReply', {
    value: (id, text) => {
      const done = waiting[id];
      delete waiting[id];
      if (done) done(text);
    },
  });
  define(window, '__heditAsk', {
    value: (id, run) => {
      resolved.then(run).then((value) => value === true, () => false)
        .then((value) => post(signed + '"b":' + stringify({ op: 'answer', id, value }) + '}'));
    },
  });

  const start = () => {
/*CLIENT*/
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
  else start();
})();
