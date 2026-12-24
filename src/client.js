// hedit page client: selection, in-place text editing, block operations.
// Injected into the shown page only; never written to the file.
//
// It runs in three places:
// - the Mac app, where it lives in a script world of its own that the page's scripts can't see
//   and talks to the app through `webkit.messageHandlers.hedit`;
// - the Windows and Linux app, which wraps it with `heditChannel` (app/src/shell/channel.js),
//   taken before any of the page's scripts run; there it keeps its own pill for the status;
// - the command-line server, where it is an ordinary script that uses fetch.
(() => {
  const ID = 'data-hedit-id';
  // eslint-disable-next-line no-undef
  const channel = typeof heditChannel === 'object' ? heditChannel : null;
  const app = window.webkit?.messageHandlers?.hedit ?? channel;
  // The window around the page has no bar of its own: the pill shows the status.
  const pill = !app || !!channel;
  const script = document.currentScript;
  let version = script?.dataset.version;
  script?.remove();

  let enabled = true;
  let hoverEl = null;
  let selected = null; // the element the toolbar is for: the last one picked
  let selection = []; // every selected element, when more than one was picked
  let anchor = null; // where a Shift+click range starts
  let down = null; // the press a lasso may start from: { x, y, add, base } in page coordinates
  let lassoing = false;
  let lassoed = false; // the click that ends a lasso selects nothing
  let editing = null;
  let snapshot = null; // { html, k, key }
  let stale = false; // the file changed while text is being edited
  let pending = 0;
  let epoch = 0;

  // ---------- UI in a shadow root, isolated from the page's CSS ----------
  const host = document.createElement('hedit-ui');
  host.setAttribute('data-hedit-ui', '');
  host.style.cssText = 'all:initial;position:fixed;inset:0;pointer-events:none;z-index:2147483647';
  const root = host.attachShadow({ mode: 'open' });
  root.innerHTML = `
<style>
  * { box-sizing: border-box; font: 12px/1.3 -apple-system, system-ui, "Segoe UI", sans-serif; }
  .box { position: fixed; pointer-events: none; display: none; border-radius: 3px; }
  .hover { outline: 1px dashed #3b82f6; outline-offset: 2px; }
  .sel { outline: 2px solid #3b82f6; outline-offset: 2px; }
  .sel.editing { outline-color: #16a34a; }
  .bar, .pill, .note { position: fixed; pointer-events: auto; display: flex; gap: 2px; align-items: center;
    background: #1f2937; color: #f9fafb; border-radius: 6px; padding: 3px; box-shadow: 0 4px 14px rgba(0,0,0,.25); }
  .bar[hidden], .note[hidden] { display: none; }
  button { all: unset; cursor: pointer; padding: 4px 7px; border-radius: 4px; color: #f9fafb; white-space: nowrap; }
  button:hover { background: #374151; }
  button:disabled { opacity: .4; cursor: default; background: none; }
  .tag { color: #9ca3af; padding: 0 6px; max-width: 180px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .pill { right: 12px; bottom: 12px; padding: 3px 3px 3px 10px; }
  .st { color: #d1d5db; padding-right: 6px; max-width: 320px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .st.err { color: #fca5a5; }
  .lasso { position: fixed; pointer-events: none; display: none; border: 1px solid #3b82f6; background: rgba(59,130,246,.08); }
  .note input { all: unset; width: 320px; padding: 4px 8px; background: #111827; border-radius: 4px; color: #f9fafb; }
</style>
<div class="box hover"></div>
<div class="box sel"></div>
<div class="lasso"></div>
<div class="bar" hidden>
  <span class="tag"></span>
  <button data-a="edit" title="Edit text (Enter)">Edit</button>
  <button data-a="up" title="Move up (Alt+↑)">↑</button>
  <button data-a="down" title="Move down (Alt+↓)">↓</button>
  <button data-a="duplicate" title="Duplicate (Cmd/Ctrl+D)">Duplicate</button>
  <button data-a="delete" title="Delete (Del)">Delete</button>
  <button data-a="parent" title="Select parent (Shift+Enter)">Parent</button>
  <button data-a="note" title="Leave a note for the AI agent (N)">Note for AI</button>
</div>
<form class="note" hidden><input placeholder="Note for the agent: what to change here…"><button type="submit">Add</button></form>
<div class="pill"><b>hedit</b>&nbsp;<span class="st">click any text to edit</span>
  <button data-a="undo" title="Undo (Cmd/Ctrl+Z)">Undo</button>
  <button data-a="redo" title="Redo (Cmd/Ctrl+Shift+Z)">Redo</button>
  <button data-a="scripts" title="Run the page's own scripts" hidden>Scripts: off</button>
  <button data-a="toggle" title="Switch between editing and normal page (Cmd/Ctrl+E)">Preview</button>
</div>`;
  document.documentElement.appendChild(host);
  const $ = (s) => root.querySelector(s);
  const hoverBox = $('.hover'), lassoBox = $('.lasso'), selBoxes = [$('.sel')], bar = $('.bar'), tag = $('.tag'), noteForm = $('.note'), st = $('.st');

  // The Mac app has this toolbar in its own window.
  if (!pill) $('.pill').remove();
  if (channel) $('[data-a="scripts"]').hidden = false;
  const status = (text, err) => {
    if (!pill) return void app.postMessage({ op: 'status', text, err: !!err });
    st.textContent = text; st.title = text; st.classList.toggle('err', !!err);
  };

  // ---------- element picking ----------
  const isOurs = (e) => e.composedPath().includes(host);
  const inPage = (el) => el && el !== document.body && el !== document.documentElement && el.hasAttribute(ID);

  // The block a click refers to: walk up from inline elements and SVG internals to
  // the nearest block-level element that exists in the source.
  function pick(t) {
    if (t && t.nodeType !== 1) t = t.parentElement;
    let el = t && t.closest(`[${ID}]`);
    while (el) {
      const parent = el.parentElement && el.parentElement.closest(`[${ID}]`);
      const d = getComputedStyle(el).display;
      const goUp = el.ownerSVGElement || d === 'inline' || d === 'contents';
      if (goUp && inPage(parent)) el = parent;
      else break;
    }
    return inPage(el) ? el : null;
  }

  function editable(el) {
    if (!el || el instanceof SVGElement || !el.textContent.trim()) return false;
    for (const ch of el.childNodes) if (ch.nodeType === 3 && ch.data.trim()) return true;
    return [...el.children].every((c) => c instanceof SVGElement || c.tagName === 'BR' || getComputedStyle(c).display.startsWith('inline'));
  }

  const describe = (el) => {
    const cls = typeof el.className === 'string' && el.className.trim() ? '.' + el.className.trim().split(/\s+/).join('.') : '';
    return el.tagName.toLowerCase() + cls;
  };

  // ---------- serialization (mirrors Doc.kids on the server) ----------
  function clean(el) {
    const c = el.cloneNode(true);
    c.removeAttribute(ID);
    c.removeAttribute('contenteditable');
    c.querySelectorAll(`[${ID}]`).forEach((x) => x.removeAttribute(ID));
    return c.outerHTML;
  }
  function kidsOf(node, top) {
    const out = [];
    for (const ch of node.childNodes) {
      if (ch.nodeType === 3) { if (ch.data) out.push({ t: ch.data }); }
      else if (ch.nodeType === 8) out.push({ c: ch.data });
      else if (ch.nodeType === 1) {
        if (ch.hasAttribute('data-hedit-ui')) continue;
        const id = ch.getAttribute(ID);
        if (id !== null) out.push({ id: +id, k: kidsOf(ch) });
        else if (ch.querySelector(`[${ID}]`)) out.push(...kidsOf(ch));
        else out.push({ h: clean(ch) });
      }
    }
    if (top) while (out.length && out[out.length - 1].h && /^<br\s*\/?>$/i.test(out[out.length - 1].h)) out.pop();
    // merge adjacent text
    const merged = [];
    for (const it of out) {
      const last = merged[merged.length - 1];
      if ('t' in it && last && 't' in last) last.t += it.t; else merged.push('t' in it ? { t: it.t } : it);
    }
    return merged;
  }

  // ---------- saving ----------
  // Sends an operation; answers { version, stable, changed, select } or { error, code? }.
  async function send(body) {
    if (app) return JSON.parse(await app.postMessage(body));
    const r = await fetch('/__hedit/op', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const j = await r.json().catch(() => ({}));
    if (r.status === 409 && !j.code) j.code = 'stale';
    if (!r.ok && !j.error) j.error = `error ${r.status}`;
    return j;
  }
  let chain = Promise.resolve();
  function op(body, onConflict) {
    pending++;
    chain = chain.then(async () => {
      status('saving…');
      try {
        const j = await send({ ...body, version });
        if (j.code === 'conflict' && onConflict) return onConflict();
        if (j.code) { status('The file changed on disk, reloading…', true); return reload(); }
        if (j.error) return status(j.error, true);
        if (!j.changed) return status('No changes');
        status('Saved');
        if (j.stable) version = j.version;
        else reload(j.select);
      } catch (err) {
        status(app ? `Can't save: ${err.message}` : `can't reach hedit server: ${err.message}`, true);
      } finally {
        pending--;
        epoch++;
      }
    });
  }
  function reload(select = null) {
    const at = { scroll: scrollY, select };
    if (app) return void app.postMessage({ op: 'reload', ...at });
    try { sessionStorage.setItem('hedit-at', JSON.stringify(at)); } catch {}
    location.reload();
  }
  function restore(at) {
    if (!at) return;
    scrollTo(0, at.scroll);
    // A run that was moved or duplicated comes back as a list.
    const find = (id) => document.querySelector(`[${ID}="${id}"]`);
    if (Array.isArray(at.select)) {
      const els = at.select.map(find).filter(Boolean);
      if (els.length) { select(els[0]); if (els.length > 1) setSelection(els); }
    } else {
      const el = at.select !== null && at.select !== undefined && find(at.select);
      if (el) select(el);
    }
  }

  // Pick up outside changes (e.g. the agent edited the file).
  function changedOutside() {
    if (!editing) return reload();
    stale = true;
    status('The file changed on disk; your edit will be added to it');
  }
  if (!app) setInterval(async () => {
    if (document.hidden || pending) return;
    const e0 = epoch;
    const j = await fetch('/__hedit/version').then((r) => r.json()).catch(() => null);
    if (!j || e0 !== epoch || pending || j.version === version || (editing && stale)) return;
    changedOutside();
  }, 1500);

  // ---------- selection & editing ----------
  function select(el) {
    noteForm.hidden = true;
    selected = el;
    selection = el ? [el] : [];
    anchor = el;
    place();
  }

  // Several elements; the toolbar is for the last one.
  function setSelection(list) {
    noteForm.hidden = true;
    selection = list;
    selected = list.at(-1) ?? null;
    status(list.length > 1 ? `${list.length} blocks selected` : selected ? describe(selected) + ' selected' : 'Click any text to edit');
    place();
  }

  // `base` with `more` added. An element inside one of them (or around it) gives way, as
  // deleting both would be deleting one.
  const merge = (base, more) => [...base.filter((x) => !more.some((m) => m.contains(x) || x.contains(m))), ...more];

  // Cmd/Ctrl+click: adds the element to the selection, or takes it out.
  function toggleSelect(el) {
    if (selection.includes(el)) return setSelection(selection.filter((x) => x !== el));
    anchor = el;
    setSelection(merge(selection, [el]));
  }

  // The blocks right inside `node`: what a click would pick, with a box on the page (not
  // <script> or <style>). Elements the file doesn't have, and display: contents, are looked into.
  function blocksIn(node) {
    const out = [];
    for (const ch of node.children) {
      if (ch === host) continue;
      if (inPage(ch) && pick(ch) === ch) { if (ch.getClientRects().length) out.push(ch); }
      else if (!ch.hasAttribute(ID) || getComputedStyle(ch).display === 'contents') out.push(...blocksIn(ch));
    }
    return out;
  }
  // Whether the elements are siblings one after another, as the file has them.
  function isRun(list) {
    const parent = list[0].parentElement;
    if (!parent || list.some((el) => el.parentElement !== parent)) return false;
    const at = list.map((el) => [...parent.children].filter((c) => c.hasAttribute(ID)).indexOf(el)).sort((x, y) => x - y);
    return at.every((i, k) => k === 0 || i === at[k - 1] + 1);
  }
  const holder = (list, el) => list.findIndex((x) => x === el || x.contains(el));

  // Shift+click: the blocks from the anchor to `el`, at the level where both are, e.g. every
  // item of a list from one to the other. With Cmd/Ctrl too, added to the selection.
  function selectRange(el, add) {
    const from = anchor?.isConnected && selection.includes(anchor) ? anchor : null;
    if (!from || from.contains(el) || el.contains(from)) return add ? toggleSelect(el) : (select(el), status(describe(el) + ' selected'));
    let common = from.parentElement;
    while (!common.contains(el)) common = common.parentElement;
    const blocks = blocksIn(common);
    const i = holder(blocks, from), j = holder(blocks, el);
    if (i < 0 || j < 0) return toggleSelect(el);
    const run = blocks.slice(Math.min(i, j), Math.max(i, j) + 1);
    setSelection(add ? merge(selection, run) : run);
  }

  // The blocks a lasso touches, at the level where it touches more than one: across three
  // items of a list that is the items, not the list or the page around it.
  function lassoHits(R) {
    const touches = (el) => {
      const r = el.getBoundingClientRect();
      return r.left < R.right && r.right > R.left && r.top < R.bottom && r.bottom > R.top;
    };
    let hits = blocksIn(document.body).filter(touches);
    while (hits.length === 1) {
      const kids = blocksIn(hits[0]);
      const inner = kids.filter(touches);
      if (inner.length) { hits = inner; continue; }
      // Inside a block that has blocks, but on none of them: nothing.
      const r = hits[0].getBoundingClientRect();
      if (kids.length && r.left <= R.left && r.right >= R.right && r.top <= R.top && r.bottom >= R.bottom) hits = [];
      break;
    }
    return hits;
  }

  function startEdit(el, x, y) {
    if (!editable(el)) { status('No editable text here; use the toolbar or a note for AI'); return; }
    select(el);
    editing = el;
    const k = kidsOf(el, true);
    snapshot = { html: el.innerHTML, k, key: JSON.stringify(k) };
    focusText(el, x, y);
  }

  function focusText(el, x, y) {
    el.setAttribute('contenteditable', 'true');
    el.style.outline = 'none'; // the selection box is drawn over it; styles aren't saved
    el.focus({ preventScroll: true });
    const sel = getSelection();
    const r = x !== undefined && document.caretRangeFromPoint ? document.caretRangeFromPoint(x, y) : null;
    sel.removeAllRanges();
    if (r && el.contains(r.startContainer)) sel.addRange(r);
    else { const rr = document.createRange(); rr.selectNodeContents(el); rr.collapse(false); sel.addRange(rr); }
    status('Enter saves, Esc cancels, Shift+Enter breaks the line');
    place();
    report();
  }

  function endEdit() {
    if (!editing) return null;
    const el = editing;
    editing = null;
    el.removeAttribute('contenteditable');
    el.style.outline = '';
    place();
    report();
    return el;
  }

  function commit() {
    const el = endEdit();
    if (!el) return;
    const k = kidsOf(el, true);
    const was = snapshot;
    if (JSON.stringify(k) === was.key) {
      status('No changes');
      if (stale) reload();
      return;
    }
    op({ op: 'edit', id: +el.getAttribute(ID), k, base: was.k }, () => {
      // Someone else wrote in the same place: keep the typed text on screen to be copied.
      if (!editing) {
        select(el);
        editing = el;
        snapshot = was;
        focusText(el);
      }
      stale = true;
      status('This text also changed on disk. Copy yours, then Esc loads the new version', true);
    });
  }

  function cancel() {
    if (!editing) return;
    editing.innerHTML = snapshot.html;
    endEdit();
    status('Edit cancelled');
    if (stale) reload();
  }

  function action(a) {
    if (a === 'scripts') return void app.postMessage({ op: 'scripts' });
    if (a === 'undo' || a === 'redo') { if (editing) commit(); return op({ op: a }); }
    if (a === 'toggle') return toggle();
    if (!selected) return;
    if (selection.length > 1) {
      const ids = selection.map((el) => +el.getAttribute(ID));
      if (a === 'delete') return op({ op: 'delete', ids });
      if (!['up', 'down', 'duplicate'].includes(a)) return status(`${a[0].toUpperCase() + a.slice(1)} works on one block; click one`);
      if (!isRun(selection)) return status('Only blocks next to each other in one place can be moved or duplicated together');
      if (editing) commit();
      return op(a === 'duplicate' ? { op: a, ids } : { op: 'move', ids, dir: a });
    }
    const id = +selected.getAttribute(ID);
    if (a === 'edit') return startEdit(selected);
    if (editing) commit();
    if (a === 'up' || a === 'down') return op({ op: 'move', id, dir: a });
    if (a === 'duplicate' || a === 'delete') return op({ op: a, id });
    if (a === 'parent') {
      const p = selected.parentElement && selected.parentElement.closest(`[${ID}]`);
      if (inPage(p)) select(p);
      return;
    }
    if (a === 'note') {
      noteForm.hidden = false;
      place();
      noteForm.querySelector('input').focus();
    }
  }

  function toggle(on = !enabled) {
    if (on === enabled) return;
    if (editing) commit();
    enabled = on;
    hoverEl = null;
    if (!enabled) select(null);
    if (pill) $('[data-a="toggle"]').textContent = enabled ? 'Preview' : 'Edit';
    status(enabled ? 'Click any text to edit' : 'Preview: the page works normally');
    place();
    report();
  }

  // The app's toolbar and menus follow these.
  function report() {
    app?.postMessage({ op: 'state', editing: !!editing, enabled });
  }

  // ---------- positioning ----------
  function setBox(box, el) {
    if (!el || !el.isConnected) { box.style.display = 'none'; return null; }
    const r = el.getBoundingClientRect();
    Object.assign(box.style, { display: 'block', left: r.left + 'px', top: r.top + 'px', width: r.width + 'px', height: r.height + 'px' });
    return r;
  }
  function place() {
    setBox(hoverBox, enabled && !selection.includes(hoverEl) ? hoverEl : null);
    const shown = enabled ? selection.filter((el) => el.isConnected) : [];
    while (selBoxes.length < shown.length) selBoxes.push(root.insertBefore(Object.assign(document.createElement('div'), { className: 'box sel' }), bar));
    // The toolbar goes by all of them, so it covers none.
    const rects = selBoxes.map((box, i) => setBox(box, shown[i])).filter(Boolean);
    selBoxes[0].classList.toggle('editing', !!editing);
    const r = rects.length ? {
      top: Math.min(...rects.map((x) => x.top)), bottom: Math.max(...rects.map((x) => x.bottom)), left: Math.min(...rects.map((x) => x.left)),
    } : null;
    bar.hidden = !r;
    if (!r) { noteForm.hidden = true; return; }
    const many = shown.length > 1;
    tag.textContent = many ? `${shown.length} blocks` : describe(selected);
    const works = many && (isRun(shown) ? ['delete', 'up', 'down', 'duplicate'] : ['delete']);
    for (const b of bar.querySelectorAll('button')) b.disabled = many && !works.includes(b.dataset.a);
    if (!many) bar.querySelector('[data-a="edit"]').disabled = !editable(selected) || !!editing;
    if (many) noteForm.hidden = true;
    const bw = bar.offsetWidth, bh = bar.offsetHeight;
    let top = r.top - bh - 8;
    if (top < 4) top = Math.min(r.bottom + 8, innerHeight - bh - 4);
    const left = Math.max(4, Math.min(r.left, innerWidth - bw - 4));
    Object.assign(bar.style, { top: top + 'px', left: left + 'px' });
    if (!noteForm.hidden) {
      // open away from the selected element so it stays visible
      const nh = noteForm.offsetHeight;
      let nt = top < r.top ? top - nh - 4 : top + bh + 4;
      if (nt < 4 || nt + nh > innerHeight) nt = top < r.top ? top + bh + 4 : top - nh - 4;
      Object.assign(noteForm.style, { top: nt + 'px', left: left + 'px' });
    }
  }
  addEventListener('scroll', place, { capture: true, passive: true });
  addEventListener('resize', place);

  // ---------- events ----------
  root.addEventListener('click', (e) => {
    if (!e.isTrusted) return;
    const b = e.target.closest('button[data-a]');
    if (b && !b.disabled) action(b.dataset.a);
  });
  root.addEventListener('mousedown', (e) => { if (e.target.closest('button')) e.preventDefault(); }); // keep text focus
  noteForm.addEventListener('submit', (e) => {
    e.preventDefault();
    if (!e.isTrusted) return;
    const input = noteForm.querySelector('input');
    if (input.value.trim() && selected) op({ op: 'note', id: +selected.getAttribute(ID), text: input.value });
    input.value = '';
    noteForm.hidden = true;
  });
  noteForm.addEventListener('keydown', (e) => { if (e.key === 'Escape') { noteForm.hidden = true; e.stopPropagation(); } });

  // A press outside the text being edited selects no text and focuses nothing (the page's own
  // controls don't work while editing anyway), so that dragging can draw a lasso.
  document.addEventListener('mousedown', (e) => {
    lassoed = false;
    if (!e.isTrusted || !enabled || isOurs(e) || e.button !== 0 || (editing && editing.contains(e.target))) return;
    const t = e.target;
    if (t.clientWidth && (e.offsetX > t.clientWidth || e.offsetY > t.clientHeight)) return; // a scroll bar
    e.preventDefault();
    const add = e.shiftKey || e.metaKey || e.ctrlKey;
    down = { x: e.clientX + scrollX, y: e.clientY + scrollY, base: add ? selection : [] };
  }, true);
  document.addEventListener('mousemove', (e) => {
    if (!down) return; // (e.buttons is not checked: WebKit reads it from the hardware, not the event)
    const x = e.clientX + scrollX, y = e.clientY + scrollY;
    if (!lassoing && Math.hypot(x - down.x, y - down.y) < 5) return;
    if (!lassoing) {
      if (editing) commit();
      lassoing = true;
      hoverEl = null;
    }
    const R = { left: Math.min(x, down.x) - scrollX, top: Math.min(y, down.y) - scrollY, right: Math.max(x, down.x) - scrollX, bottom: Math.max(y, down.y) - scrollY };
    Object.assign(lassoBox.style, { display: 'block', left: R.left + 'px', top: R.top + 'px', width: R.right - R.left + 'px', height: R.bottom - R.top + 'px' });
    const hits = lassoHits(R);
    anchor = hits[0] ?? anchor;
    setSelection(merge(down.base, hits));
  }, true);
  function endLasso() {
    lassoed = lassoing;
    down = null;
    lassoing = false;
    lassoBox.style.display = 'none';
  }
  document.addEventListener('mouseup', () => { if (down) endLasso(); }, true);
  addEventListener('blur', () => { if (down) endLasso(); });

  document.addEventListener('mousemove', (e) => {
    if (!enabled || isOurs(e) || lassoing) return;
    const el = editing && editing.contains(e.target) ? null : pick(e.target);
    if (el !== hoverEl) { hoverEl = el; place(); }
  }, true);

  document.addEventListener('click', (e) => {
    // The page's own scripts may not click for the person.
    if (!e.isTrusted) return;
    if (!enabled) return void (channel && follow(e));
    if (isOurs(e)) return;
    if (editing && editing.contains(e.target)) return; // moving the caret
    e.preventDefault();
    e.stopPropagation();
    if (lassoed) { lassoed = false; return; }
    if (editing) commit();
    const el = pick(e.target);
    if (el && e.shiftKey) return selectRange(el, e.metaKey || e.ctrlKey);
    if (el && (e.metaKey || e.ctrlKey)) return toggleSelect(el);
    if (!el) return select(null);
    if (editable(el)) startEdit(el, e.clientX, e.clientY);
    else { select(el); status(describe(el) + ' selected'); }
  }, true);
  // In the Windows and Linux app, a link clicked in Preview opens through the app: another HTML
  // file in a window of its own, a web address in the browser. Links within the page still work.
  function follow(e) {
    const a = e.target.closest?.('a[href]');
    if (!a || e.defaultPrevented || e.button !== 0) return;
    const url = new URL(a.href, location.href);
    if (url.href.split('#')[0] === location.href.split('#')[0] && url.hash) return;
    e.preventDefault();
    app.postMessage({ op: 'link', href: url.href }).then((answer) => {
      const j = JSON.parse(answer || 'null');
      if (j?.error) status(j.error, true);
    });
  }
  // The window's own keys there, which the page has first.
  function appKey(e, mod) {
    const key = e.key.toLowerCase();
    const ask = mod && !e.altKey && { o: 'open', w: 'close', q: 'quit', r: 'reload' }[key];
    const which = ask || (e.key === 'F5' && 'reload');
    if (!which || (editing && which === 'reload')) return false;
    e.preventDefault();
    e.stopPropagation();
    if (which === 'reload') reload(selected ? +selected.getAttribute(ID) : null);
    else app.postMessage({ op: which });
    return true;
  }

  // Don't let page controls react while editing (links, details, buttons).
  for (const type of ['mousedown', 'mouseup', 'dblclick', 'auxclick']) {
    document.addEventListener(type, (e) => {
      if (enabled && !isOurs(e) && !(editing && editing.contains(e.target)) && type !== 'mousedown') e.preventDefault();
    }, true);
  }

  document.addEventListener('focusout', (e) => {
    if (editing && e.target === editing && document.hasFocus()) setTimeout(() => { if (editing && document.activeElement !== editing) commit(); }, 0);
  }, true);

  document.addEventListener('paste', (e) => {
    if (!editing) return;
    e.preventDefault();
    document.execCommand('insertText', false, e.clipboardData.getData('text/plain'));
  }, true);
  document.addEventListener('drop', (e) => { if (editing) e.preventDefault(); }, true);
  document.addEventListener('input', () => { if (editing) place(); }, true);

  document.addEventListener('keydown', (e) => {
    if (!e.isTrusted || isOurs(e)) return;
    const mod = e.metaKey || e.ctrlKey;
    if (channel && appKey(e, mod)) return;
    if (mod && e.key.toLowerCase() === 's') { e.preventDefault(); if (editing) commit(); return; }
    if (mod && e.key.toLowerCase() === 'e') { e.preventDefault(); toggle(); return; }
    if (!enabled) return;
    if (editing) {
      if (e.key === 'Escape') { e.preventDefault(); cancel(); }
      else if (e.key === 'Enter' && e.shiftKey) { e.preventDefault(); document.execCommand('insertLineBreak'); }
      else if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); commit(); }
      return;
    }
    if (mod && e.key.toLowerCase() === 'z') { e.preventDefault(); action(e.shiftKey ? 'redo' : 'undo'); return; }
    if (!selected) return;
    if (e.key === 'Escape') select(null);
    else if (e.key === 'Delete' || e.key === 'Backspace') action('delete');
    else if (e.altKey && e.key === 'ArrowUp') action('up');
    else if (e.altKey && e.key === 'ArrowDown') action('down');
    else if (mod && e.key.toLowerCase() === 'd') action('duplicate');
    else if (e.key === 'Enter' && e.shiftKey) action('parent');
    else if (e.key === 'Enter') action('edit');
    else if (e.key.toLowerCase() === 'n' && !mod) action('note');
    else return;
    e.preventDefault();
  }, true);

  // ---------- start ----------
  if (app) {
    // Called by the app; the page's own scripts can't reach this world.
    const calls = Object.freeze({
      action,
      changedOutside,
      kids: (id) => kidsOf(document.querySelector(`[${ID}="${id}"]`), true),
      setEnabled: toggle,
      finish: async () => { if (editing) commit(); await chain; return !editing; },
    });
    // In the page's own world there, so that its scripts can't put their own in its place.
    if (channel) Object.defineProperty(window, 'hedit', { value: calls });
    else window.hedit = calls;
    chain = send({ op: 'hello' }).then((j) => {
      version = j.version;
      if (channel) $('[data-a="scripts"]').textContent = j.scripts ? 'Scripts: on' : 'Scripts: off';
      if (j.stale) return reload();
      if (!j.enabled) toggle(false);
      restore(j.at);
    });
  } else {
    try {
      const at = sessionStorage.getItem('hedit-at');
      sessionStorage.removeItem('hedit-at');
      restore(JSON.parse(at));
    } catch {}
  }
})();
