// The engine as the Mac app runs it: one Session in a JavaScriptCore context, strings in and
// JSON out. `npm run build` bundles this file with parse5 into app/assets/engine.js.
import { Session } from './session.js';

let session = null;

globalThis.hedit = {
  load: (text) => { session = new Session(text); },
  open: () => JSON.stringify(session.open()),
  shown: () => JSON.stringify({ version: session.page?.version, current: session.page?.src === session.text }),
  external: (text) => session.external(text),
  prepare: (op) => JSON.stringify(session.prepare(JSON.parse(op))),
  commit: (text) => JSON.stringify(session.commit(text)),
  history: () => JSON.stringify({ undo: session.undo.length, redo: session.redo.length }),
};
