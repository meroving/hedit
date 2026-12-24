import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Session, diff, applyPatch } from '../src/session.js';

const PAGE = '<body>\n<h1>Title</h1>\n<p>one</p>\n<p>two</p>\n<p>three</p>\n</body>\n';

function start(text, opts) {
  const s = new Session(text, opts);
  let { version } = s.open();
  const id = (tag, words) => s.page.nodes.findIndex((n) => n.tagName === tag && s.page.slice(n).includes(words));
  const run = (op) => {
    const r = s.prepare({ version, ...op });
    if (r.error || !r.changed) return r;
    const done = s.commit();
    if (done.stable) version = done.version;
    return done;
  };
  return {
    s, id, run,
    write: (from, to) => run({ op: 'edit', id: id('p', from), base: [{ t: from }], k: [{ t: to }] }),
    reload: () => { version = s.open().version; },
  };
}

test('undo and redo walk through every edit', () => {
  const { s, write, run } = start(PAGE);
  write('one', '1');
  write('two', '2');
  const last = s.text;
  run({ op: 'undo' });
  run({ op: 'undo' });
  assert.equal(s.text, PAGE);
  assert.match(run({ op: 'undo' }).error, /nothing to undo/);
  run({ op: 'redo' });
  run({ op: 'redo' });
  assert.equal(s.text, last);
});

test("undo after the agent's edit keeps the agent's edit", () => {
  const { s, write, run } = start(PAGE);
  write('one', 'mine');
  s.external(s.text.replace('Title', 'A longer title').replace('three', 'AGENT'));
  run({ op: 'undo' });
  assert.equal(s.text, PAGE.replace('Title', 'A longer title').replace('three', 'AGENT'));
  run({ op: 'redo' });
  assert.ok(s.text.includes('mine') && s.text.includes('AGENT'));
});

test('an undo step the agent wrote over is dropped, later ones stay', () => {
  const { s, write, run } = start(PAGE);
  write('one', 'mine');
  write('three', '3');
  s.external(s.text.replace('mine', 'agent'));
  run({ op: 'undo' });
  assert.equal(s.text, PAGE.replace('one', 'agent'));
  assert.match(run({ op: 'undo' }).error, /nothing to undo/);
});

test('an edit in progress survives an outside change elsewhere', () => {
  const { s, write } = start(PAGE);
  s.external(s.text.replace('Title', 'New title').replace('three', 'AGENT'));
  const r = write('two', 'mine');
  assert.equal(r.stable, false);
  assert.equal(s.text, PAGE.replace('Title', 'New title').replace('three', 'AGENT').replace('two', 'mine'));
});

test('an edit in progress where the agent also wrote is refused, and nothing is lost', () => {
  const { s, write } = start(PAGE);
  s.external(PAGE.replace('two', 'agent'));
  assert.equal(write('two', 'mine').code, 'conflict');
  assert.equal(s.text, PAGE.replace('two', 'agent'));
});

test('an edit beside words the agent wrote in the same paragraph is refused', () => {
  const { s, write } = start(PAGE.replace('two', 'The courier. Mine.'));
  s.external(s.text.replace('The courier. Mine.', 'Rewritten.'));
  assert.equal(write('The courier. Mine.', 'The courier. Mine.X').code, 'conflict');
});

test('an operation from a page of another version is refused', () => {
  const { s } = start(PAGE);
  assert.equal(s.prepare({ op: 'delete', id: 2, version: 'x' }).code, 'stale');
});

test('nothing changes until commit', () => {
  const { s } = start(PAGE);
  s.prepare({ op: 'delete', id: 2, version: s.page.version });
  assert.equal(s.text, PAGE);
  assert.equal(s.undo.length, 0);
});

test('commit takes the text that was really written', () => {
  const { s, id, run } = start(PAGE);
  s.prepare({ op: 'edit', id: id('p', 'one'), k: [{ t: '😀' }], version: s.page.version });
  s.commit(PAGE.replace('one', '&#128512;'));
  assert.ok(s.text.includes('&#128512;'));
  run({ op: 'undo' });
  assert.equal(s.text, PAGE);
});

test('the moved, duplicated or annotated element stays selected', () => {
  const shown = (r, s) => { s.open(); return s.page.slice(s.page.nodes[r.select]); };
  for (const [op, expected] of [[{ op: 'move', dir: 'up' }, '<p>two</p>'], [{ op: 'move', dir: 'down' }, '<p>two</p>'], [{ op: 'duplicate' }, '<p>two</p>'], [{ op: 'note', text: 'x' }, '<p>two</p>']]) {
    for (const outside of [false, true]) {
      const { s, id, run } = start(PAGE);
      if (outside) s.external('<!-- agent -->\n' + PAGE.replace('</body>', '<p>more</p>\n</body>'));
      assert.equal(shown(run({ ...op, id: id('p', 'two') }), s), expected, `${op.op} ${outside}`);
    }
  }
  const { run, id } = start(PAGE);
  assert.equal(run({ op: 'delete', id: id('p', 'two') }).select, null);
});

test('several blocks deleted at once are one undo step', () => {
  const { s, id, run } = start(PAGE);
  const r = run({ op: 'delete', ids: [id('p', 'one'), id('p', 'three')] });
  assert.equal(r.select, null);
  assert.equal(s.text, PAGE.replace('<p>one</p>\n', '').replace('<p>three</p>\n', ''));
  run({ op: 'undo' });
  assert.equal(s.text, PAGE);
});

test('several blocks deleted after an outside change elsewhere', () => {
  const { s, id, run } = start(PAGE);
  s.external(PAGE.replace('<h1>Title</h1>', '<h1>New title</h1>'));
  run({ op: 'delete', ids: [id('p', 'one'), id('p', 'three')] });
  assert.equal(s.text, '<body>\n<h1>New title</h1>\n<p>two</p>\n</body>\n');
});

test('several blocks are not deleted when the agent changed one of them', () => {
  const { s, id, run } = start(PAGE);
  s.external(PAGE.replace('three', 'THREE'));
  assert.equal(run({ op: 'delete', ids: [id('p', 'one'), id('p', 'three')] }).code, 'conflict');
});

test('a moved or duplicated run stays selected, all of it', () => {
  const texts = (r, s) => { s.open(); return r.select.map((i) => s.page.slice(s.page.nodes[i])); };
  for (const [op, expected] of [[{ op: 'move', dir: 'up' }, ['<p>one</p>', '<p>two</p>']], [{ op: 'move', dir: 'down' }, ['<p>one</p>', '<p>two</p>']], [{ op: 'duplicate' }, ['<p>one</p>', '<p>two</p>']]]) {
    for (const outside of [false, true]) {
      const { s, id, run } = start(PAGE);
      if (outside) s.external('<!-- agent -->\n' + PAGE.replace('</body>', '<p>more</p>\n</body>'));
      const ids = op.dir === 'up' ? [id('p', 'two'), id('p', 'three')] : [id('p', 'one'), id('p', 'two')];
      const r = run({ ...op, ids });
      assert.deepEqual(texts(r, s), op.dir === 'up' ? ['<p>two</p>', '<p>three</p>'] : expected, `${op.op} ${op.dir} ${outside}`);
    }
  }
});

// A small repeatable random generator, so a failure can be run again.
const random = (seed) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const scramble = (rnd, text) => {
  let lines = text.split('\n');
  for (let i = Math.floor(rnd() * 5); i >= 0; i--) {
    const at = Math.floor(rnd() * (lines.length + 1));
    const kind = rnd();
    if (kind < 0.35) lines.splice(at, 0, `new ${Math.floor(rnd() * 4)}`);
    else if (kind < 0.7) lines.splice(at, 1);
    else if (at < lines.length) lines[at] = lines[at].slice(0, Math.floor(rnd() * 5)) + 'z' + lines[at].slice(Math.floor(rnd() * 5));
  }
  return lines.join('\n');
};

test('random: diff turns one text into the other, in separate ordered places', () => {
  for (let seed = 0; seed < 3000; seed++) {
    const rnd = random(seed);
    const a = Array.from({ length: Math.floor(rnd() * 12) }, () => `line ${Math.floor(rnd() * 5)}`).join('\n');
    const b = scramble(rnd, a);
    const hunks = diff(a, b);
    assert.equal(hunks.reduceRight(applyPatch, a), b, `seed ${seed}`);
    hunks.forEach((h, i) => { assert.equal(a.slice(h.at, h.at + h.del.length), h.del); if (i) assert.ok(hunks[i - 1].at + hunks[i - 1].del.length <= h.at); });
  }
});

test('random: undoing everything after outside changes leaves exactly the outside changes', () => {
  let carried = 0;
  for (let seed = 0; seed < 1500; seed++) {
    const rnd = random(seed);
    const words = Array.from({ length: 12 }, (_, i) => `w${i}`);
    const text = (mine, agent) => words.map((w, i) => `<p>${mine.has(i) ? 'mine' + i : agent.has(i) ? 'agent' + i : w}</p>\n${agent.has(i) && i % 2 ? '<hr>\n' : ''}`).join('');
    const mine = new Set(), agent = new Set();
    const { s, run, id, reload } = start(text(mine, agent));
    for (let step = 0; step < 8; step++) {
      const i = Math.floor(rnd() * 12);
      if (mine.has(i) || agent.has(i)) continue;
      if (rnd() < 0.6) {
        run({ op: 'edit', id: id('p', `>w${i}<`), k: [{ t: `mine${i}` }] });
        mine.add(i);
      } else {
        agent.add(i);
        s.external(text(mine, agent));
        if (rnd() < 0.5) reload();
      }
      assert.equal(s.text, text(mine, agent), `seed ${seed}`);
      reload();
    }
    const all = s.text;
    let n = 0;
    while (!run({ op: 'undo' }).error) n++;
    assert.equal(n, mine.size, `seed ${seed}: kept ${n} of ${mine.size} steps`);
    assert.equal(s.text, text(new Set(), agent), `seed ${seed}`);
    while (!run({ op: 'redo' }).error);
    assert.equal(s.text, all, `seed ${seed}`);
    carried += n;
  }
  assert.ok(carried > 1000);
});
