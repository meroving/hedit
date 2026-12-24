import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { parse, serializeOuter } from 'parse5';
import { Doc, ID_ATTR } from '../src/doc.js';

// Emulates the browser client: parse the instrumented page (browsers and parse5
// share the HTML parsing algorithm) and serialize an element's children the way
// client.js does.
function clientView(doc) {
  const tree = parse(doc.instrumented());
  const byId = new Map();
  const walk = (n) => {
    for (const c of n.childNodes || []) {
      const a = c.attrs?.find((x) => x.name === ID_ATTR);
      if (a) byId.set(+a.value, c);
      walk(c);
    }
  };
  walk(tree);
  const hasId = (n) => (n.childNodes || []).some((c) => c.attrs?.some((x) => x.name === ID_ATTR) || hasId(c));
  const kidsOf = (node) => {
    const out = [];
    for (const ch of node.childNodes) {
      if (ch.nodeName === '#text') out.push({ t: ch.value });
      else if (ch.nodeName === '#comment') out.push({ c: ch.data });
      else if (ch.tagName) {
        const a = ch.attrs.find((x) => x.name === ID_ATTR);
        if (a) out.push({ id: +a.value, k: kidsOf(ch) });
        else if (hasId(ch)) out.push(...kidsOf(ch));
        else out.push({ h: serializeOuter(ch) });
      }
    }
    return out;
  };
  return { byId, kidsOf: (id) => kidsOf(byId.get(id)) };
}

const findId = (doc, pred) => doc.nodes.findIndex(pred);
const byText = (doc, tag, text) => findId(doc, (n) => n.tagName === tag && doc.slice(n).includes(text));

// Replace text inside an element's client form (deep), like a user typing.
function replaceText(k, from, to) {
  let done = false;
  const walk = (items) => items.map((it) => {
    if (done) return it;
    if ('t' in it && it.t.includes(from)) { done = true; return { t: it.t.replace(from, to) }; }
    if ('id' in it) return { ...it, k: walk(it.k) };
    return it;
  });
  const out = walk(k);
  assert.ok(done, `text "${from}" not found`);
  return out;
}

function editText(src, tag, containing, from, to) {
  const doc = new Doc(src);
  const id = byText(doc, tag, containing);
  assert.ok(id >= 0, `<${tag}> with "${containing}" not found`);
  return doc.apply({ op: 'edit', id, k: replaceText(clientView(doc).kidsOf(id), from, to) });
}

function changedLines(a, b) {
  const A = a.split('\n'), B = b.split('\n');
  let i = 0;
  while (i < A.length && i < B.length && A[i] === B[i]) i++;
  let j = 0;
  while (j < A.length - i && j < B.length - i && A[A.length - 1 - j] === B[B.length - 1 - j]) j++;
  return { removed: A.slice(i, A.length - j), added: B.slice(i, B.length - j) };
}

const FIX = `<!doctype html>
<html lang="ru"><head><meta charset="utf-8"><title>T</title><style>p{color:red}</style></head>
<body>
<main>
  <!-- agent note -->
  <h1>Title&nbsp;here</h1>
  <p>Hello <b>world</b> &mdash; and more 🙂 тут.</p>
  <ul>
    <li>One</li>
    <li>Two</li>
    <li>Three</li>
  </ul>
  <div class="card"><svg><use href="#i"/></svg>Label text</div>
  <table>
    <tr><td>a</td><td>b</td></tr>
  </table>
</main>
</body></html>
`;

test('instrumented page = source + id attributes + injected script', () => {
  const doc = new Doc(FIX);
  const html = doc.instrumented('<script>X</script>');
  assert.equal(html.replace(/ data-hedit-id="\d+"/g, '').replace('<script>X</script>', ''), FIX);
  assert.ok(html.includes('<script>X</script></body>'));
});

function assertNoopForAll(src) {
  const doc = new Doc(src);
  const view = clientView(doc);
  doc.nodes.forEach((n, id) => {
    assert.equal(doc.apply({ op: 'edit', id, k: view.kidsOf(id) }), src, `no-op edit of #${id} <${n.tagName}> changed the file`);
  });
}

test('unchanged content round-trips byte-for-byte for every element', () => assertNoopForAll(FIX));

test('editing text keeps entities and markup elsewhere in the element', () => {
  const out = editText(FIX, 'p', 'Hello', 'Hello ', 'Hi ');
  assert.deepEqual(changedLines(FIX, out), {
    removed: ['  <p>Hello <b>world</b> &mdash; and more 🙂 тут.</p>'],
    added: ['  <p>Hi <b>world</b> &mdash; and more 🙂 тут.</p>'],
  });
});

test('editing text after an emoji and Cyrillic (offsets are UTF-16 safe)', () => {
  const out = editText(FIX, 'p', 'Hello', 'тут', 'там');
  assert.ok(out.includes('<p>Hello <b>world</b> &mdash; and more 🙂 там.</p>'));
});

test('editing nested inline text only touches that element', () => {
  const out = editText(FIX, 'p', 'Hello', 'world', 'planet');
  assert.ok(out.includes('<p>Hello <b>planet</b> &mdash; and more'));
});

test('editing label next to SVG keeps the self-closing SVG markup', () => {
  const out = editText(FIX, 'div', 'Label', 'Label text', 'New label');
  assert.ok(out.includes('<div class="card"><svg><use href="#i"/></svg>New label</div>'));
});

test('nbsp is kept as &nbsp; where the source had one, otherwise becomes a space', () => {
  assert.ok(editText(FIX, 'h1', 'Title', 'here', 'there').includes('<h1>Title&nbsp;there</h1>'));
  assert.ok(editText(FIX, 'li', 'Two', 'Two', 'Two\u00a0and').includes('<li>Two and</li>'));
});

test('table without <tbody> in source (parser-implied) edits correctly', () => {
  const doc = new Doc(FIX);
  const table = findId(doc, (n) => n.tagName === 'table');
  const k = replaceText(clientView(doc).kidsOf(table), 'b', 'B');
  const out = doc.apply({ op: 'edit', id: table, k });
  assert.ok(out.includes('<tr><td>a</td><td>B</td></tr>'));
  assert.ok(!out.includes('tbody'));
});

test('new inline markup (e.g. Cmd+B) is written as HTML', () => {
  const doc = new Doc(FIX);
  const id = byText(doc, 'li', 'One');
  const out = doc.apply({ op: 'edit', id, k: [{ t: 'O' }, { h: '<b>n</b>' }, { t: 'e & <x>' }] });
  assert.ok(out.includes('<li>O<b>n</b>e &amp; &lt;x&gt;</li>'));
});

test('delete removes the whole line', () => {
  const doc = new Doc(FIX);
  const out = doc.apply({ op: 'delete', id: byText(doc, 'li', 'Two') });
  assert.deepEqual(changedLines(FIX, out), { removed: ['    <li>Two</li>'], added: [] });
});

test('delete with ids removes every line in one change', () => {
  const doc = new Doc(FIX);
  const out = doc.apply({ op: 'delete', ids: [byText(doc, 'li', 'Three'), byText(doc, 'li', 'One')] });
  assert.equal(out, FIX.replace('    <li>One</li>\n', '').replace('    <li>Three</li>\n', ''));
});

test('delete with ids drops an element inside another one and repeated ids', () => {
  const doc = new Doc(FIX);
  const ul = findId(doc, (n) => n.tagName === 'ul');
  const two = byText(doc, 'li', 'Two');
  assert.equal(doc.apply({ op: 'delete', ids: [two, ul, two] }), doc.apply({ op: 'delete', id: ul }));
});

test('delete with ids on one line keeps what is between them', () => {
  const src = '<p><span>a</span> and <span>b</span>!</p>';
  const doc = new Doc(src);
  const ids = doc.nodes.map((n, i) => (n.tagName === 'span' ? i : -1)).filter((i) => i >= 0);
  assert.equal(doc.apply({ op: 'delete', ids }), '<p> and !</p>');
});

test('delete with ids refuses when one of them can not go', () => {
  const doc = new Doc(FIX);
  assert.throws(() => doc.apply({ op: 'delete', ids: [byText(doc, 'li', 'One'), findId(doc, (n) => n.tagName === 'body')] }), /can't delete/);
  assert.throws(() => doc.apply({ op: 'delete', ids: [] }), /nothing to delete/);
});

test('duplicate inserts a copy on the next line with the same indent', () => {
  const doc = new Doc(FIX);
  const out = doc.apply({ op: 'duplicate', id: byText(doc, 'li', 'One') });
  assert.deepEqual(changedLines(FIX, out), { removed: [], added: ['    <li>One</li>'] });
});

test('move swaps with the sibling', () => {
  const doc = new Doc(FIX);
  const out = doc.apply({ op: 'move', id: byText(doc, 'li', 'Three'), dir: 'up' });
  assert.ok(out.includes('<li>One</li>\n    <li>Three</li>\n    <li>Two</li>'));
  assert.throws(() => doc.apply({ op: 'move', id: byText(doc, 'li', 'One'), dir: 'up' }), /already first/);
});

test('a run of siblings moves past its neighbour together', () => {
  const doc = new Doc(FIX);
  const ids = [byText(doc, 'li', 'Two'), byText(doc, 'li', 'Three')];
  assert.ok(doc.apply({ op: 'move', ids, dir: 'up' }).includes('<li>Two</li>\n    <li>Three</li>\n    <li>One</li>'));
  assert.throws(() => doc.apply({ op: 'move', ids, dir: 'down' }), /already last/);
  const down = [byText(doc, 'li', 'One'), byText(doc, 'li', 'Two')];
  assert.ok(doc.apply({ op: 'move', ids: down, dir: 'down' }).includes('<li>Three</li>\n    <li>One</li>\n    <li>Two</li>'));
});

test('a run of siblings is duplicated as a whole after itself', () => {
  const doc = new Doc(FIX);
  const out = doc.apply({ op: 'duplicate', ids: [byText(doc, 'li', 'Two'), byText(doc, 'li', 'One')] });
  assert.ok(out.includes('<li>One</li>\n    <li>Two</li>\n    <li>One</li>\n    <li>Two</li>\n    <li>Three</li>'));
});

test('blocks that are not a run of siblings are not moved or duplicated together', () => {
  const doc = new Doc(FIX);
  const gap = [byText(doc, 'li', 'One'), byText(doc, 'li', 'Three')];
  assert.throws(() => doc.apply({ op: 'move', ids: gap, dir: 'up' }), /next to each other/);
  assert.throws(() => doc.apply({ op: 'duplicate', ids: [byText(doc, 'li', 'One'), byText(doc, 'h1', 'Title')] }), /next to each other/);
  assert.throws(() => doc.apply({ op: 'note', ids: gap, text: 'x' }), /can't note several/);
});

test('note for AI becomes a comment line above the element', () => {
  const doc = new Doc(FIX);
  const out = doc.apply({ op: 'note', id: byText(doc, 'h1', 'Title'), text: 'make it shorter -- please' });
  assert.deepEqual(changedLines(FIX, out), { removed: [], added: ['  <!-- TODO(agent): make it shorter — please -->'] });
});

const edit = (src, tag, k) => {
  const doc = new Doc(src);
  return doc.apply({ op: 'edit', id: findId(doc, (n) => n.tagName === tag), k });
};

test('entities around the change stay as written', () => {
  const src = '<p>a &mdash; b &copy 2024 &#8212; AT&T &amp;c</p>';
  assert.equal(edit(src, 'p', [{ t: 'a — bb © 2024 — AT&T &c' }]), '<p>a &mdash; bb &copy 2024 &#8212; AT&T &amp;c</p>');
  assert.equal(edit(src, 'p', [{ t: 'a  b © 2024 — AT&T &c' }]), '<p>a  b &copy 2024 &#8212; AT&T &amp;c</p>');
});

test('typed text never merges with source into an entity or a tag', () => {
  for (const [src, shown] of [['<p>AT&T</p>', 'AT&lt;'], ['<p>1 < 2</p>', '1 <b> 2'], ['<p>1 < b</p>', '1 <b'], ['<p>x &amp y</p>', 'x &lt; y'], ['<p>a&b</p>', 'a&notb'], ['<p>&copy</p>', '©;']]) {
    const out = edit(src, 'p', [{ t: shown }]);
    const doc = new Doc(out);
    assert.deepEqual(doc.kids(doc.nodes.find((n) => n.tagName === 'p')), [{ t: shown }], out);
  }
});

test('a paragraph over several CRLF lines keeps its line endings', () => {
  assert.equal(edit('<p>one\r\ntwo\r\nthree</p>', 'p', [{ t: 'one\n2\nthree' }]), '<p>one\r\n2\r\nthree</p>');
});

test('the line break after <pre> stays, and a huge <pre> can be edited', () => {
  assert.equal(edit('<pre>\na &amp; b</pre>', 'pre', [{ t: 'a & bc' }]), '<pre>\na &amp; bc</pre>');
  const big = 'log line\n'.repeat(40000);
  assert.equal(edit(`<pre>${big}</pre>`, 'pre', [{ t: big + 'x' }]), `<pre>${big}x</pre>`);
});

test('making a word bold keeps the entities beside it', () => {
  assert.equal(edit('<p>a &mdash; word &hellip;</p>', 'p', [{ t: 'a — ' }, { h: '<b>word</b>' }, { t: ' …' }]), '<p>a &mdash; <b>word</b> &hellip;</p>');
});

test('a comment inside edited text stays', () => {
  assert.equal(edit('<p>a &mdash; <!-- why --> b</p>', 'p', [{ t: 'a — ' }, { c: ' why ' }, { t: ' bc' }]), '<p>a &mdash; <!-- why --> bc</p>');
});

test('text a script put on the page is not saved into the file', () => {
  const doc = new Doc('<p>Total: <span></span></p>');
  const shown = [{ t: 'Total: ' }, { id: 1, k: [{ t: '42' }] }];
  assert.throws(() => doc.apply({ op: 'edit', id: 0, base: shown, k: [{ t: 'Sum: ' }, shown[1]] }), /can't be edited here/);
});

test('one id per tag when a formatting tag is left open across paragraphs', () => {
  const doc = new Doc('<p><b>one<p>two</p>');
  assert.deepEqual(doc.nodes.map((n) => n.tagName), ['p', 'b', 'p']);
  assert.ok(!/data-hedit-id="\d+" data-hedit-id/.test(doc.instrumented()));
});

test('<noscript> is text, as in a browser that can run scripts', () => {
  assert.deepEqual(new Doc('<body><noscript><p>Hi</p></noscript></body>').nodes.map((n) => n.tagName), ['body', 'noscript']);
});

test('structure ops refuse html/head/body', () => {
  const doc = new Doc(FIX);
  assert.throws(() => doc.apply({ op: 'delete', id: findId(doc, (n) => n.tagName === 'body') }), /can't delete/);
});

test('CRLF files keep CRLF', () => {
  const crlf = FIX.replace(/\n/g, '\r\n');
  assertNoopForAll(crlf);
  const out = editText(crlf, 'li', 'Two', 'Two', '2');
  assert.equal(out, crlf.replace('<li>Two</li>', '<li>2</li>'));
  const doc = new Doc(crlf);
  assert.equal(doc.apply({ op: 'duplicate', id: byText(doc, 'li', 'One') }), crlf.replace('    <li>One</li>\r\n', '    <li>One</li>\r\n    <li>One</li>\r\n'));
});

// Optional: run against a real document, e.g. HEDIT_SAMPLE=path/to/spec.html npm test
const sample = process.env.HEDIT_SAMPLE;
test('real document: every element round-trips unchanged', { skip: !sample }, () => assertNoopForAll(fs.readFileSync(sample, 'utf8')));
