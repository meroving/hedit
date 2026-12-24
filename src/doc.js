// Source-preserving HTML document model.
//
// The browser shows an *instrumented* copy of the file: every element that has a
// start tag in the source gets a `data-hedit-id` attribute. The client sends edits
// in terms of those ids, and the server writes them back by splicing the original
// source text, so untouched markup (formatting, entities, self-closing SVG tags,
// comments) stays byte-for-byte the same.

import { parse, parseFragment, serializeOuter } from 'parse5';

export const ID_ATTR = 'data-hedit-id';

const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr']);
const RAW = new Set(['script', 'style', 'textarea', 'title', 'xmp', 'iframe', 'noembed', 'noframes', 'noscript', 'plaintext']);
const LOCKED = new Set(['html', 'head', 'body']);

const isEl = (n) => n.tagName !== undefined;

// A 53-bit content hash (cyrb53): tells versions of the text apart, nothing more. Plain
// JavaScript, because the app runs this file in JavaScriptCore, without Node.
export function hash(s) {
  let a = 0xdeadbeef, b = 0x41c6ce57;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    a = Math.imul(a ^ c, 2654435761);
    b = Math.imul(b ^ c, 1597334677);
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return (4294967296 * (2097151 & b) + (a >>> 0)).toString(16).padStart(14, '0');
}

// Merge adjacent text items and drop empty ones, recursively, so the client's DOM
// (which may split or merge text nodes while editing) compares equal to the source.
export function normalize(items) {
  const out = [];
  for (const it of items || []) {
    if ('t' in it) {
      if (!it.t) continue;
      const last = out[out.length - 1];
      if (last && 't' in last) { out[out.length - 1] = { t: last.t + it.t }; continue; }
      out.push({ t: it.t });
    } else if ('id' in it) out.push({ id: it.id, k: normalize(it.k) });
    else if ('c' in it) out.push({ c: String(it.c) });
    else if ('h' in it) out.push({ h: String(it.h) });
  }
  return out;
}

const key = (items) => JSON.stringify(items);

const escapeText = (t, keepNbsp) =>
  t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\u00a0/g, keepNbsp ? '&nbsp;' : ' ');

const markup = (it, keepNbsp) => ('t' in it ? escapeText(it.t, keepNbsp) : 'c' in it ? `<!--${it.c}-->` : it.h);

// Source text cut into the smallest pieces that can be kept or dropped on their own: a
// character, an entity (`&mdash;` shows one character), a line break (CRLF shows "\n").
// `atoms` is what the piece shows, one UTF-16 unit each.
const entities = new Map();
function decodeEntity(s) {
  if (!entities.has(s)) entities.set(s, parseFragment(s).childNodes[0]?.value ?? '');
  return entities.get(s);
}
function textPieces(src) {
  const out = [];
  for (const [m] of src.matchAll(/&(?:#x?[0-9a-f]+|[a-z][a-z0-9]*);?|\r\n?|[^]/gi)) {
    if (m[0] === '\r') out.push({ src: m, atoms: ['\n'] });
    else if (m.length === 1) out.push({ src: m, atoms: [m] });
    else {
      const shown = decodeEntity(m);
      if (shown === m) for (const ch of m.split('')) out.push({ src: ch, atoms: [ch] });
      else out.push({ src: m, atoms: shown.split('') });
    }
  }
  return out;
}

// Whether source ending in `before` would swallow the start of `after` into an entity or a tag.
const joins = (before, after) =>
  (/&[#a-z0-9]*$/i.test(before) && /^[#a-z0-9;]/i.test(after)) || (/<\/?$/.test(before) && /^[a-z/!?]/i.test(after));

function segments(items) {
  const segs = [{ prev: null, prevItem: null, items: [] }];
  for (const it of items) {
    if ('id' in it) {
      segs[segs.length - 1].next = it.id;
      segs[segs.length - 1].nextItem = it;
      segs.push({ prev: it.id, prevItem: it, items: [] });
    } else segs[segs.length - 1].items.push(it);
  }
  segs[segs.length - 1].next = null;
  return segs;
}

export class Doc {
  constructor(src) {
    this.src = src;
    this.version = hash(src);
    // The browser parses <noscript> as text here, even with the page's scripts turned off: that
    // is done by a policy, which the parser doesn't look at.
    this.tree = parse(src, { sourceCodeLocationInfo: true, scriptingEnabled: true });
    const used = new Set();
    this.nodes = [];
    this.parent = new Map();
    const walk = (node) => {
      for (const ch of node.childNodes || []) {
        this.parent.set(ch, node);
        if (!isEl(ch)) continue;
        const st = ch.sourceCodeLocation?.startTag;
        // Only elements whose start tag really is in the source (not ones the parser
        // implied, like a missing <tbody>) get an id. The parser reopens an unclosed <b> in
        // the next paragraph with that paragraph's position, so the name is checked too.
        const name = st && src.slice(st.startOffset + 1, st.startOffset + 1 + ch.tagName.length);
        if (st && !used.has(st.startOffset) && name.toLowerCase() === ch.tagName.toLowerCase()
          && /[\s/>]/.test(src[st.startOffset + 1 + ch.tagName.length] ?? '')) {
          used.add(st.startOffset);
          ch.__id = this.nodes.length;
          this.nodes.push(ch);
        }
        walk(ch);
      }
    };
    walk(this.tree);
  }

  // The HTML served to the browser: source + id attributes + injected client script.
  instrumented(inject = '') {
    let out = '';
    let pos = 0;
    for (const n of this.nodes) {
      const at = n.sourceCodeLocation.startTag.startOffset + 1 + n.tagName.length;
      out += this.src.slice(pos, at) + ` ${ID_ATTR}="${n.__id}"`;
      pos = at;
    }
    out += this.src.slice(pos);
    const i = out.toLowerCase().lastIndexOf('</body');
    return i < 0 ? out + inject : out.slice(0, i) + inject + out.slice(i);
  }

  hasIdDescendant(node) {
    return (node.childNodes || []).some((c) => isEl(c) && (c.__id !== undefined || this.hasIdDescendant(c)));
  }

  // Children of an element in the same shape the client sends: {t}, {c}, {h}, {id, k}.
  // Elements the parser implied (no id) are transparent. Each item keeps a hidden
  // reference to its parse5 node in `n`.
  kids(node) {
    const out = [];
    const push = (it, n) => { Object.defineProperty(it, 'n', { value: n, enumerable: false }); out.push(it); };
    for (const ch of node.childNodes || []) {
      if (ch.nodeName === '#text') push({ t: ch.value }, ch);
      else if (ch.nodeName === '#comment') push({ c: ch.data }, ch);
      else if (isEl(ch)) {
        if (ch.__id !== undefined) push({ id: ch.__id, k: normalize(this.kids(ch)) }, ch);
        else if (this.hasIdDescendant(ch)) for (const it of this.kids(ch)) push(it, it.n);
        else push({ h: serializeOuter(ch) }, ch);
      }
    }
    // merge text but keep node refs on non-text items
    const merged = [];
    for (const it of out) {
      if ('t' in it) {
        if (!it.t) continue;
        const last = merged[merged.length - 1];
        if (last && 't' in last) { last.t += it.t; continue; }
        const copy = { t: it.t };
        merged.push(copy);
      } else merged.push(it);
    }
    return merged;
  }

  slice(node) {
    const { startOffset, endOffset } = node.sourceCodeLocation;
    return this.src.slice(startOffset, endOffset);
  }

  // Source for `node` with its children replaced by `k`; unchanged parts are copied
  // from the original source.
  render(node, k) {
    const loc = node.sourceCodeLocation;
    if (key(normalize(this.kids(node))) === key(k)) return this.slice(node);
    if (VOID.has(node.tagName) || RAW.has(node.tagName) || loc.startTag.selfClosing)
      throw new Error(`text inside <${node.tagName}> can't be edited here`);
    const innerEnd = loc.endTag ? loc.endTag.startOffset : loc.endOffset;
    return this.src.slice(loc.startOffset, loc.startTag.endOffset) + this.renderKids(node, k) + this.src.slice(innerEnd, loc.endOffset);
  }

  renderKids(node, k) {
    const loc = node.sourceCodeLocation;
    const innerStart = loc.startTag.endOffset;
    const innerEnd = loc.endTag ? loc.endTag.startOffset : loc.endOffset;
    const oldSegs = segments(this.kids(node)).map((s) => ({
      ...s,
      pre: !s.prevItem && (node.tagName === 'pre' || node.tagName === 'listing'),
      s: s.prevItem ? s.prevItem.n.sourceCodeLocation.endOffset : innerStart,
      e: s.nextItem ? s.nextItem.n.sourceCodeLocation.startOffset : innerEnd,
    }));
    let out = '';
    for (const seg of segments(k)) {
      if (seg.prevItem) {
        const n = this.nodes[seg.prevItem.id];
        if (!n) throw new Error(`unknown element ${seg.prevItem.id}`);
        out += this.render(n, seg.prevItem.k);
      }
      const old = oldSegs.find((o) => o.prev === seg.prev && o.next === seg.next);
      if (old && key(normalize(old.items)) === key(normalize(seg.items))) {
        out += this.src.slice(old.s, old.e);
      } else {
        const keepNbsp = old ? old.items.some((it) => 't' in it && it.t.includes('\u00a0')) : false;
        out += (old && this.patchSegment(old, seg.items, keepNbsp)) ?? seg.items.map((it) => markup(it, keepNbsp)).join('');
      }
    }
    return out;
  }

  // The segment's source in pieces, or null where the source doesn't line up with what the
  // parser made of it (a stray tag, text moved out of a table).
  pieces(old) {
    const out = [];
    let pos = old.s;
    let text = '';
    // The parser drops a line break right after <pre>.
    const dropped = old.pre && /^\r?\n/.exec(this.src.slice(pos, pos + 2));
    if (dropped) {
      out.push({ src: dropped[0], atoms: [] });
      pos += dropped[0].length;
    }
    const flush = (end) => {
      const cut = textPieces(this.src.slice(pos, end));
      if (cut.map((p) => p.atoms.join('')).join('') !== text) return false;
      for (const p of cut) out.push(p);
      text = '';
      return true;
    };
    for (const it of old.items) {
      if ('t' in it) { text += it.t; continue; }
      const loc = it.n.sourceCodeLocation;
      if (!loc || !flush(loc.startOffset)) return null;
      out.push({ src: this.src.slice(loc.startOffset, loc.endOffset), atoms: [key(it)] });
      pos = loc.endOffset;
    }
    return flush(old.e) ? out : null;
  }

  // Changed text between two elements: source pieces are kept from both ends up to where the
  // text differs, so entities and line endings around the change stay as they were written.
  patchSegment(old, items, keepNbsp) {
    const pieces = this.pieces(old);
    if (!pieces) return null;
    const next = [];
    for (const it of items) {
      if ('t' in it) for (let c = 0; c < it.t.length; c++) next.push({ a: it.t[c], it: { t: it.t[c] } });
      else next.push({ a: key(it), it });
    }
    const matches = (p, at) => p.atoms.every((a, i) => next[at + i]?.a === a);
    let i = 0, from = 0;
    while (i < pieces.length && from + pieces[i].atoms.length <= next.length && matches(pieces[i], from)) from += pieces[i++].atoms.length;
    let j = pieces.length, to = next.length;
    while (j > i && to - pieces[j - 1].atoms.length >= from && matches(pieces[j - 1], to - pieces[j - 1].atoms.length)) to -= pieces[--j].atoms.length;
    const tail = pieces.slice(j).map((p) => p.src).join('');
    for (;;) {
      const head = pieces.slice(0, i).map((p) => p.src).join('');
      const middle = normalize(next.slice(from, to).map((x) => x.it)).map((it) => markup(it, keepNbsp)).join('');
      if (!joins(head, middle + tail)) return head + middle + tail;
      from -= pieces[--i].atoms.length;
    }
  }

  lineInfo(s, e) {
    const ls = this.src.lastIndexOf('\n', s - 1) + 1;
    let le = this.src.indexOf('\n', e);
    if (le < 0) le = this.src.length;
    const indent = this.src.slice(ls, s);
    return {
      ls, le, indent,
      whole: /^[ \t]*$/.test(indent) && /^[ \t\r]*$/.test(this.src.slice(e, le)),
      eol: this.src.includes('\r\n') ? '\r\n' : '\n',
    };
  }

  // The element an operation is about, if the operation can be done to it.
  target(op, id) {
    const n = this.nodes[id];
    if (!n) throw new Error(`unknown element ${id}`);
    if (op.op !== 'edit' && LOCKED.has(n.tagName)) throw new Error(`can't ${op.op} <${n.tagName}>`);
    const loc = n.sourceCodeLocation;
    if (op.op !== 'edit' && op.op !== 'note' && !loc.endTag && !VOID.has(n.tagName) && !loc.startTag.selfClosing)
      throw new Error(`<${n.tagName}> has no closing tag in the source; ask the agent for this change`);
    return n;
  }

  // What a delete takes out: the whole line when the element is alone on it.
  cut(n) {
    const { startOffset: s, endOffset: e } = n.sourceCodeLocation;
    const L = this.lineInfo(s, e);
    return L.whole ? [L.ls, Math.min(L.le + 1, this.src.length)] : [s, e];
  }

  // Apply one operation; returns the new source. Delete, move and duplicate can take `ids`
  // instead of `id`. A delete takes them all out in one change, and an element inside another
  // one goes with it. Move and duplicate need a run of siblings, and do it to the run.
  apply(op) {
    const many = Array.isArray(op.ids);
    if (many && op.op === 'delete') return this.deleteAll(op);
    if (many || op.op === 'move' || op.op === 'duplicate') return this.applyRun(op);
    const n = this.target(op, op.id);
    const { startOffset: s, endOffset: e } = n.sourceCodeLocation;
    const src = this.src;
    const L = this.lineInfo(s, e);
    switch (op.op) {
      case 'edit':
        // `base` is what the browser showed when editing began. If it isn't what the source
        // says, a script changed it, and saving would write the script's text into the file.
        if (op.base && key(normalize(op.base)) !== key(normalize(this.kids(n))))
          throw new Error("this part of the page isn't what the file says (a script or an unclosed tag changed it), so it can't be edited here");
        return src.slice(0, s) + this.render(n, normalize(op.k)) + src.slice(e);
      case 'delete': {
        const [a, b] = this.cut(n);
        return src.slice(0, a) + src.slice(b);
      }
      case 'note': {
        const text = String(op.text || '').replace(/--+/g, '—').replace(/\s*\n\s*/g, ' ').trim();
        if (!text) throw new Error('empty note');
        const c = `<!-- TODO(agent): ${text} -->`;
        return L.whole ? src.slice(0, s) + c + L.eol + L.indent + src.slice(s) : src.slice(0, s) + c + src.slice(s);
      }
      default:
        throw new Error(`unknown op ${op.op}`);
    }
  }

  deleteAll(op) {
    if (!op.ids.length) throw new Error('nothing to delete');
    const nodes = [...new Set(op.ids)].map((id) => this.target(op, id));
    const inside = (n, m) => n !== m && m.sourceCodeLocation.startOffset <= n.sourceCodeLocation.startOffset
      && n.sourceCodeLocation.endOffset <= m.sourceCodeLocation.endOffset;
    const cuts = nodes.filter((n) => !nodes.some((m) => inside(n, m))).map((n) => this.cut(n)).sort((x, y) => x[0] - y[0]);
    let out = '', at = 0;
    for (const [a, b] of cuts) {
      if (a > at) out += this.src.slice(at, a);
      at = Math.max(at, b);
    }
    return out + this.src.slice(at);
  }

  // The elements of a move or duplicate, in source order: siblings, one after another.
  // `s` and `e` are where the run starts and ends in the source; `before` and `after` are the
  // siblings around it.
  run(op) {
    if (op.op !== 'move' && op.op !== 'duplicate') throw new Error(`can't ${op.op} several blocks at once`);
    const ids = Array.isArray(op.ids) ? [...new Set(op.ids)] : [op.id];
    if (!ids.length) throw new Error(`nothing to ${op.op}`);
    const nodes = ids.map((id) => this.target(op, id));
    const sibs = this.siblings(nodes[0]);
    const at = nodes.map((n) => sibs.indexOf(n)).sort((x, y) => x - y);
    if (at.some((i, k) => i < 0 || (k > 0 && i !== at[k - 1] + 1)))
      throw new Error(`only blocks next to each other in one place can be ${op.op === 'move' ? 'moved' : 'duplicated'} together`);
    const i = at[0], j = at.at(-1);
    return {
      nodes: sibs.slice(i, j + 1), before: sibs[i - 1], after: sibs[j + 1],
      s: sibs[i].sourceCodeLocation.startOffset, e: sibs[j].sourceCodeLocation.endOffset,
    };
  }

  applyRun(op) {
    const { s, e, before, after } = this.run(op);
    const src = this.src;
    if (op.op === 'duplicate') {
      const L = this.lineInfo(s, e);
      return src.slice(0, e) + (L.whole ? L.eol + L.indent : '') + src.slice(s, e) + src.slice(e);
    }
    const other = op.dir === 'up' ? before : after;
    if (!other) throw new Error(`already ${op.dir === 'up' ? 'first' : 'last'}`);
    const O = other.sourceCodeLocation;
    return op.dir === 'up'
      ? src.slice(0, O.startOffset) + src.slice(s, e) + src.slice(O.endOffset, s) + this.slice(other) + src.slice(e)
      : src.slice(0, s) + this.slice(other) + src.slice(e, O.startOffset) + src.slice(s, e) + src.slice(O.endOffset);
  }

  // The source ranges an operation is about.
  ranges(op) {
    return (Array.isArray(op.ids) ? op.ids : [op.id]).map((id) => this.nodes[id].sourceCodeLocation);
  }

  // Where the element an operation leaves selected starts in the new source, or, for
  // several (`ids`), where each of them does.
  focusAfter(op) {
    if (op.op === 'delete') return null;
    if (op.op === 'move' || op.op === 'duplicate') {
      const { nodes, s, e, before, after } = this.run(op);
      const L = this.lineInfo(s, e);
      const to = op.op === 'duplicate' ? e + (L.whole ? L.eol.length + L.indent.length : 0)
        : op.dir === 'up' ? before.sourceCodeLocation.startOffset : after.sourceCodeLocation.endOffset - (e - s);
      const all = nodes.map((n) => to + n.sourceCodeLocation.startOffset - s);
      return Array.isArray(op.ids) ? all : all[0];
    }
    const { startOffset: s } = this.nodes[op.id].sourceCodeLocation;
    if (op.op === 'edit') return s;
    if (op.op === 'note') return s + this.apply(op).length - this.src.length;
    return null;
  }

  siblings(n) {
    return this.parent.get(n).childNodes.filter((c) => isEl(c) && c.__id !== undefined);
  }
}

// Ids are positional, so they stay valid after an edit only if the element
// sequence didn't change.
export const sameShape = (a, b) =>
  a.nodes.length === b.nodes.length && a.nodes.every((n, i) => n.tagName === b.nodes[i].tagName);
