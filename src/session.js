// One open file: its text, the page made from it, and undo.
//
// The file belongs to the agent as much as to the person editing, so every change is kept as
// a patch against the text instead of as a whole-file snapshot. When the file changes outside,
// saved undo steps (and an edit still being typed) are carried over to the new text, unless
// the outside change touched the same place.

import { Doc, sameShape } from './doc.js';

// ---------- patches: { at, del, ins }, `del` and `ins` are strings ----------

export const applyPatch = (s, p) => s.slice(0, p.at) + p.ins + s.slice(p.at + p.del.length);
const inverse = (p) => ({ at: p.at, del: p.ins, ins: p.del });
const grow = (p) => p.ins.length - p.del.length;

// The smallest single replacement that turns `a` into `b`.
export function diffOne(a, b, at = 0) {
  let i = 0;
  const max = Math.min(a.length, b.length);
  while (i < max && a.charCodeAt(i) === b.charCodeAt(i)) i++;
  let j = 0;
  while (j < max - i && a.charCodeAt(a.length - 1 - j) === b.charCodeAt(b.length - 1 - j)) j++;
  return { at: at + i, del: a.slice(i, a.length - j), ins: b.slice(i, b.length - j) };
}

const MAX_EDITS = 1000;

// The separate places where `b` differs from `a`, in order, positions in `a`.
export function diff(a, b) {
  if (a === b) return [];
  const A = a.match(/[^\n]*\n|[^\n]+$/g) || [];
  const B = b.match(/[^\n]*\n|[^\n]+$/g) || [];
  let s = 0;
  while (s < A.length && s < B.length && A[s] === B[s]) s++;
  let ea = A.length, eb = B.length;
  while (ea > s && eb > s && A[ea - 1] === B[eb - 1]) { ea--; eb--; }
  const pairs = matchLines(A.slice(s, ea), B.slice(s, eb));
  if (!pairs) return [diffOne(a, b)];
  const out = [];
  let at = 0;
  for (let i = 0; i < s; i++) at += A[i].length;
  let x = s, y = s;
  for (const [px, py] of [...pairs.map(([p, q]) => [p + s, q + s]), [ea, eb]]) {
    if (px > x || py > y) {
      const del = A.slice(x, px).join('');
      out.push(diffOne(del, B.slice(y, py).join(''), at));
      at += del.length;
    }
    if (px < ea) at += A[px].length;
    x = px + 1;
    y = py + 1;
  }
  return out;
}

// Myers' shortest edit script over lines: the pairs of lines both sides keep, or null when
// they differ in more than MAX_EDITS lines.
function matchLines(A, B) {
  const n = A.length, m = B.length;
  const off = MAX_EDITS + 1;
  const v = new Int32Array(2 * off + 1);
  const trace = [];
  for (let d = 0; d <= Math.min(n + m, MAX_EDITS); d++) {
    trace.push(v.slice(off - d - 1, off + d + 2));
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[off + k - 1] < v[off + k + 1]) ? v[off + k + 1] : v[off + k - 1] + 1;
      while (x < n && x - k < m && A[x] === B[x - k]) x++;
      v[off + k] = x;
      if (x >= n && x - k >= m) return walkBack(trace, n, m, d);
    }
  }
  return null;
}
function walkBack(trace, n, m, D) {
  const pairs = [];
  let x = n, y = m;
  for (let d = D; d >= 0; d--) {
    const v = trace[d];
    const get = (k) => v[k + d + 1];
    const k = x - y;
    const pk = k === -d || (k !== d && get(k - 1) < get(k + 1)) ? k + 1 : k - 1;
    const px = d === 0 ? 0 : get(pk);
    const py = d === 0 ? 0 : px - pk;
    while (x > px && y > py) pairs.push([--x, --y]);
    x = px;
    y = py;
  }
  return pairs.reverse();
}

// Whether `p` ends where `q` begins or earlier. Two insertions at one point have no order.
const before = (p, q) => p.at + p.del.length <= q.at && !(p.at === q.at && !p.del && !q.del);

// Patch `p` as it applies after `hunks` (both made against the same text), or null where
// they touch the same place.
function carry(p, hunks) {
  let at = p.at;
  for (const h of hunks) {
    if (before(h, p)) at += grow(h);
    else if (!before(p, h)) return null;
  }
  return { ...p, at };
}

// A stack of patches, each made against the text the one above it leaves, carried over
// `hunks`. What can't be carried goes, with everything below it.
function carryStack(stack, hunks) {
  const out = [];
  for (let i = stack.length - 1; i >= 0; i--) {
    const p = stack[i];
    const moved = carry(p, hunks);
    if (!moved) break;
    out.push(moved);
    hunks = hunks.map((h) => carry(h, [p]));
  }
  return out.reverse();
}

// ---------- the session ----------

export class Session {
  constructor(text) {
    this.text = text;
    this.undo = [];
    this.redo = [];
    this.page = null; // the Doc the browser shows; its text may be older than `this.text`
    this.pending = null;
  }

  // The page for the current text; ids in later operations refer to it.
  open(inject = '') {
    if (!this.page || this.page.src !== this.text) this.page = this.parse(this.text);
    return { version: this.page.version, html: this.page.instrumented(inject) };
  }

  parse(text) {
    return new Doc(text);
  }

  // The file changed outside.
  external(text) {
    if (text === this.text) return false;
    const hunks = diff(this.text, text);
    this.undo = carryStack(this.undo, hunks);
    this.redo = carryStack(this.redo, hunks);
    this.text = text;
    this.pending = null;
    return true;
  }

  // Works out an operation without applying it: the host writes `text` to the file, then
  // calls commit. Returns { text, changed } or { error, code? }; code 'stale' means the page
  // is out of date, 'conflict' that the file changed in the place being edited.
  prepare(op) {
    this.pending = null;
    if (op.op === 'undo' || op.op === 'redo') {
      const patch = this[op.op].at(-1);
      if (!patch) return { error: `nothing to ${op.op}` };
      this.pending = { op: op.op, text: applyPatch(this.text, patch), focus: null };
    } else {
      if (!this.page || op.version !== this.page.version) return { error: 'the page is out of date', code: 'stale' };
      let next, focus;
      try {
        next = this.page.apply(op);
        if (next === this.page.src) return { text: this.text, changed: false, version: this.page.version, stable: true };
        focus = this.page.focusAfter(op);
      } catch (e) {
        return { error: e.message };
      }
      if (this.page.src !== this.text) {
        const hunks = diff(this.page.src, this.text);
        const patch = carry(diffOne(this.page.src, next), hunks);
        // An outside change anywhere in the element counts, not only where the letters differ.
        const touched = this.page.ranges(op).some(({ startOffset, endOffset }) =>
          hunks.some((h) => h.at < endOffset && h.at + h.del.length > startOffset));
        if (!patch || touched) return { error: 'this place also changed in the file', code: 'conflict' };
        const after = hunks.map((h) => carry(h, [diffOne(this.page.src, next)]));
        const move = (at) => carry({ at, del: '', ins: '' }, after)?.at ?? null;
        if (Array.isArray(focus)) focus = focus.map(move).filter((at) => at !== null);
        else if (focus !== null) focus = move(focus);
        next = applyPatch(this.text, patch);
      }
      this.pending = { op: op.op, text: next, focus };
    }
    return { text: this.pending.text, changed: true };
  }

  // The prepared text is in the file. `text` is what was really written: a character the
  // file's encoding doesn't have becomes an entity.
  commit(text = this.pending.text) {
    const { op, focus } = this.pending;
    this.pending = null;
    const step = inverse(diffOne(this.text, text));
    if (op === 'undo' || op === 'redo') {
      this[op].pop();
      this[op === 'undo' ? 'redo' : 'undo'].push(step);
    } else {
      this.undo.push(step);
      if (this.undo.length > 500) this.undo.shift();
      this.redo = [];
    }
    const shown = this.page?.src === this.text ? this.page : null;
    this.text = text;
    const doc = this.parse(text);
    // Ids are positional: the shown page can stay only if it still has the same elements.
    const stable = op === 'edit' && !!shown && sameShape(shown, doc);
    if (stable) this.page = doc;
    const find = (at) => {
      const i = doc.nodes.findIndex((n) => n.sourceCodeLocation.startTag.startOffset === at);
      return i < 0 ? null : i;
    };
    // Several elements (a run moved or duplicated) come back as a list.
    const select = focus === null ? null : Array.isArray(focus) ? focus.map(find).filter((i) => i !== null) : find(focus);
    return { changed: true, stable, version: doc.version, select };
  }
}
