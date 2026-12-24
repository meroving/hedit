// Drives the real app (built with the `drive` feature) through what people do in it, on copies
// of files in a temporary folder: node scripts/e2e.js [--shots <folder>]
// The app comes to the front while it runs, for about half a minute.
import { spawn, execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const shots = process.argv.includes('--shots') ? path.resolve(process.argv[process.argv.indexOf('--shots') + 1]) : null;
const BAR = 40;
execFileSync('cargo', ['build', '-q', '--features', 'drive'], { cwd: root, stdio: 'inherit' });

const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hedit-e2e-')));
const file = (name, text) => { const p = path.join(dir, name); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); return p; };
const read = (p) => fs.readFileSync(p, 'utf8');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
file('shared/style.css', 'body{font:16px -apple-system;margin:32px;max-width:720px} .note{background:#fff3cd;padding:12px;border-radius:8px}');
file('shared/dot.png', PNG);
file('docs/private.txt', 'secret');
const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><title>Spec</title>
<link rel="stylesheet" href="../shared/style.css"></head>
<body>
<h1>Delivery &mdash; spec</h1>
<p id="first">The courier arrives in 30 minutes.</p>
<p id="second">Second &amp; last <b>bold</b> paragraph.</p>
<p id="total">Total: <span>none</span></p>
<ul>
  <li>One</li>
  <li>Two</li>
</ul>
<img id="dot" src="../shared/dot.png" width="20" height="20">
<p id="link"><a href="other.html">Another page</a></p>
<div style="height:2000px"></div>
<p id="end" class="note">The end.</p>
<script>
document.querySelector('#total span').textContent = '42';
window.ran = true;
window.bridge = !!(window.webkit && webkit.messageHandlers && webkit.messageHandlers.hedit) || !!window.hedit;
window.stolen = 'pending';
fetch('private.txt').then((r) => r.text()).then((t) => { window.stolen = t; }, () => { window.stolen = 'refused'; });
</script>
</body></html>
`;
const doc = file('docs/spec.html', PAGE);
// Each frame reports its script running, and its own markup being there by the frame inside it.
const FRAME = (name) => `<p>${name}</p><iframe src='other.html'></iframe><script>setInterval(() => top.postMessage('${name}', '*'), 50)</script>`;
file('docs/framed.html', `<!doctype html><meta charset="utf-8">${FRAME('file')}`);
const frames = file('docs/frames.html', `<!doctype html><html><head><meta charset="utf-8"></head><body>
<h1>Frames</h1>
<p id="noscript">Before <noscript><b>none</b></noscript> after</p>
<p id="handler"><img src="missing.png" onerror="this.parentNode.append('handler ran')"></p>
<p id="url"><a href="javascript:void(document.querySelector('#url').append(' url ran'))">Script link</a></p>
<iframe id="srcdoc" srcdoc="${FRAME('srcdoc')}"></iframe>
<iframe id="file" src="framed.html"></iframe>
<div style="height:4000px"></div>
<iframe id="lazy" loading="lazy" srcdoc="${FRAME('lazy')}"></iframe>
</body></html>
`);
const other = file('docs/other.html', '<!doctype html><meta charset="utf-8"><h1>Other</h1>');

let app, replies;
const waiting = [];
function launch(...files) {
  app = spawn(path.join(root, 'target/debug/hedit'), files, { stdio: ['pipe', 'pipe', 'inherit'] });
  replies = readline.createInterface({ input: app.stdout });
  replies.on('line', (l) => waiting.shift()?.(JSON.parse(l).answer));
}
const send = (command) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error(`no answer to ${JSON.stringify(command)}`)), 8000);
  waiting.push((answer) => { clearTimeout(timer); resolve(answer); });
  app.stdin.write(JSON.stringify(command) + '\n');
});
const js = (script, page = false) => send({ do: 'eval', script, page });
const bar = () => send({ do: 'bar' });
const menu = (m, item) => send({ do: 'menu', menu: m, item });
async function until(what, check) {
  const end = Date.now() + 6000;
  let last;
  while (Date.now() < end) {
    try { last = await check(); if (last) return last; } catch (e) { last = e.message; }
    await sleep(60);
  }
  throw new Error(`timed out waiting for ${what} (last: ${JSON.stringify(last)}; bar: ${JSON.stringify(await bar())})`);
}
const loaded = (selector = 'h1') => until('the page', async () => (await js(`document.readyState === 'complete' && !!window.hedit && !!document.querySelector(${JSON.stringify(selector)}) ? 'yes' : 'no'`)) === 'yes');
const middle = async (selector) => {
  const [x, y, w, h] = JSON.parse(await js(`(() => { const b = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return JSON.stringify([b.left, b.top, b.width, b.height]); })()`));
  return [x + w / 2, BAR + y + h / 2];
};
async function click(selector, where = 'middle', w = '') {
  const box = JSON.parse(await js(`(() => { const r = document.createRange(); const el = document.querySelector(${JSON.stringify(selector)}); r.selectNodeContents(el); const b = r.getBoundingClientRect(); return JSON.stringify([b.left, b.top, b.width, b.height]); })()`));
  await send({ do: 'click', x: where === 'end' ? box[0] + box[2] - 1 : box[0] + box[2] / 2, y: BAR + box[1] + box[3] / 2, with: w });
}
const CODES = { Enter: ['\r', 36], Escape: ['\u001b', 53], Up: ['\uf700', 126], Down: ['\uf701', 125], Delete: ['\u007f', 51], End: ['\uf72b', 119] };
const LETTERS = { a: 0, z: 6, e: 14, c: 8, v: 9, d: 2, w: 13, n: 45, r: 15 };
const key = (k, w = '') => send({ do: 'key', key: CODES[k]?.[0] ?? k, code: CODES[k]?.[1] ?? LETTERS[k.toLowerCase()] ?? 49, with: w });
const type = async (text) => { for (const ch of text) await key(ch); };
const shot = async (name) => { if (shots) { fs.mkdirSync(shots, { recursive: true }); await sleep(250); assert.ok(await send({ do: 'shot', path: path.join(shots, `${name}.png`) })); } };
const editing = () => until('editing', async () => (await bar()).editing);
const saved = (text) => until(`the file to hold ${text}`, () => read(doc).includes(text));

const steps = {
  async 'opens the page with its own styles and images, scripts off'() {
    await loaded();
    assert.deepEqual(await send({ do: 'windows' }), ['spec.html']);
    assert.equal(await js("getComputedStyle(document.body).marginLeft"), '32px');
    assert.equal(await js("String(document.querySelector('#dot').naturalWidth)"), '1');
    assert.equal(await js("document.querySelector('#total span').textContent"), 'none');
    await shot('1-open');
  },
  async 'click, type, Enter saves only what was typed'() {
    await click('#first', 'end');
    await editing();
    await key('End');
    await type(' Hot.');
    await shot('2-editing');
    await key('Enter');
    await saved('30 minutes. Hot.');
    assert.equal(read(doc), PAGE.replace('30 minutes.', '30 minutes. Hot.'));
    await until('Saved', async () => (await bar()).status === 'Saved' && (await bar()).undo === 1);
  },
  async 'Escape cancels'() {
    await click('h1');
    await editing();
    await type('zzz');
    await key('Escape');
    await until('the edit to end', async () => !(await bar()).editing);
    assert.ok(!(await js("document.querySelector('h1').textContent")).includes('zzz'));
    assert.ok(!read(doc).includes('zzz'));
  },
  async 'Cmd+Z while typing undoes the typing, not the last save'() {
    await click('#second', 'end');
    await editing();
    await type('qqq');
    await key('z', 'cmd');
    await until('the typing to go', async () => !(await js("document.querySelector('#second').textContent")).includes('qqq'));
    assert.ok(read(doc).includes('Hot.'));
    await key('Escape');
    await until('the edit to end', async () => !(await bar()).editing);
  },
  async 'undo and redo from the menu'() {
    await menu('Edit', 'Undo');
    await until('the undo', () => read(doc) === PAGE);
    await loaded();
    await menu('Edit', 'Redo');
    await until('the redo', () => read(doc).includes('Hot.'));
    await loaded();
  },
  async 'copy and paste through the menu'() {
    const before = execFileSync('pbpaste', { encoding: 'utf8' });
    try {
      await click('#second b');
      await editing();
      await menu('Edit', 'Select All');
      await sleep(100);
      await menu('Edit', 'Copy');
      await until('the copy', () => execFileSync('pbpaste', { encoding: 'utf8' }).includes('Second & last bold'));
      execFileSync('pbcopy', { input: 'Pasted <text>' });
      await key('v', 'cmd');
      await until('the paste', async () => (await js("document.querySelector('#second').textContent")) === 'Pasted <text>');
      await key('Escape');
      await until('the edit to end', async () => !(await bar()).editing);
    } finally {
      execFileSync('pbcopy', { input: before });
    }
  },
  async 'Alt+arrows move a block and keep it selected; Cmd+D duplicates'() {
    await click('li');
    await editing();
    await key('Escape');
    await key('Down', 'alt');
    await until('the move', () => /Two<\/li>\n {2}<li>One/.test(read(doc)));
    await until('the selection', async () => (await js("String(document.querySelectorAll('li')[1]?.textContent)")) === 'One');
    await sleep(200);
    await shot('3-moved');
    await key('Up', 'alt');
    await until('the move back', () => /One<\/li>\n {2}<li>Two/.test(read(doc)));
    await sleep(300);
    await key('d', 'cmd');
    await until('the copy', () => (read(doc).match(/<li>One/g) || []).length === 2);
    await sleep(300);
    await key('z', 'cmd');
    await until('the undo', () => (read(doc).match(/<li>One/g) || []).length === 1);
    await loaded();
  },
  async 'Cmd+click selects several blocks and Delete removes them in one undo step'() {
    const boxes = () => js("String([...document.querySelector('hedit-ui').shadowRoot.querySelectorAll('.sel')].filter((b) => b.style.display === 'block').length)");
    await click('li', 'middle', 'cmd');
    await click('li:nth-child(2)', 'middle', 'cmd');
    await until('two selected blocks', async () => (await boxes()) === '2');
    assert.equal((await bar()).editing, false);
    await shot('4-two-selected');
    await key('Delete');
    await until('both deleted', () => !/<li>(One|Two)<\/li>/.test(read(doc)));
    await loaded();
    await key('z', 'cmd');
    await until('both back', () => /<li>One<\/li>\n {2}<li>Two<\/li>/.test(read(doc)));
    await loaded();
  },
  async 'Shift+click selects the blocks in between, a lasso the blocks it touches'() {
    const boxes = () => js("String([...document.querySelector('hedit-ui').shadowRoot.querySelectorAll('.sel')].filter((b) => b.style.display === 'block').length)");
    await click('#first');
    await editing();
    await key('Escape');
    await click('#total', 'middle', 'shift');
    await until('three selected blocks', async () => (await boxes()) === '3');
    assert.equal((await bar()).editing, false);
    await key('Delete');
    await until('all three deleted', () => !/id="(first|second|total)"/.test(read(doc)));
    await loaded();
    await key('z', 'cmd');
    await until('all three back', () => /id="first"[^]*id="second"[^]*id="total"/.test(read(doc)));
    await loaded();
    // From the margin, across two paragraphs and into the list: the list goes as a whole.
    const [, y1] = await middle('#second');
    const [, y2] = await middle('li');
    await send({ do: 'drag', x: 12, y: y1, to_x: 140, to_y: y2 });
    await until('three lassoed blocks', async () => (await boxes()) === '3');
    assert.equal(await js("String(document.querySelector('hedit-ui').shadowRoot.querySelector('.lasso').style.display)"), 'none');
    assert.equal((await bar()).editing, false);
    await shot('5-lassoed');
    // Inside the list only: its items.
    const [, y3] = await middle('li:nth-child(2)');
    await send({ do: 'drag', x: 12, y: y2, to_x: 140, to_y: y3 });
    await until('the two items', async () => (await boxes()) === '2' && (await js("document.querySelector('hedit-ui').shadowRoot.querySelector('.bar .tag').textContent")) === '2 blocks');
    await key('Escape');
    await until('nothing selected', async () => (await boxes()) === '0');
  },
  async 'a run of blocks moves with Alt+arrows and duplicates with Cmd+D, and stays selected'() {
    const picked = () => js("[...document.querySelector('hedit-ui').shadowRoot.querySelectorAll('.sel')].filter((b) => b.style.display === 'block').map((b) => document.elementFromPoint(parseFloat(b.style.left) + 4, parseFloat(b.style.top) + 4)?.closest('p')?.id).join(' ')");
    const original = read(doc);
    await click('#first');
    await editing();
    await key('Escape');
    await click('#second', 'middle', 'shift');
    await until('two selected', async () => (await picked()) === 'first second');
    await key('Down', 'alt');
    await until('the run moved', () => /id="total"[^]*id="first"[^]*id="second"/.test(read(doc)));
    await loaded();
    await until('the run still selected', async () => (await picked()) === 'first second');
    await shot('6-run-moved');
    await key('d', 'cmd');
    await until('the run copied', () => (read(doc).match(/id="first"/g) || []).length === 2);
    await loaded();
    await until('the copies selected', async () => (await picked()).split(' ').length === 2);
    await key('z', 'cmd');
    await until('the copy undone', () => (read(doc).match(/id="first"/g) || []).length === 1);
    await loaded();
    await key('z', 'cmd');
    await until('the move undone', () => read(doc) === original);
    await loaded();
  },
  async 'a change by the agent shows up and keeps the scroll position'() {
    await js('scrollTo(0, 900)');
    fs.writeFileSync(doc, read(doc).replace('The end.', 'The end, by the agent.'));
    await until('the reload', async () => (await js("document.querySelector('#end')?.textContent")) === 'The end, by the agent.');
    await until('the scroll', async () => (await js('String(Math.round(scrollY))')) === '900');
    await js('scrollTo(0, 0)');
    // Undo is still there and leaves the agent's words.
    for (let n = (await bar()).undo; n > 0; n--) {
      await menu('Edit', 'Undo');
      await until('the undo', async () => (await bar()).undo === n - 1);
      await loaded();
    }
    assert.ok(!read(doc).includes('Hot.'));
    assert.ok(read(doc).includes('by the agent'));
    await loaded();
  },
  async 'text being typed survives the agent changing another place'() {
    await click('#first', 'end');
    await editing();
    await key('End');
    await type(' Mine.');
    fs.writeFileSync(doc, read(doc).replace('<li>Two</li>', '<li>Agent</li>'));
    await until('the notice', async () => /changed on disk/.test((await bar()).status));
    await key('Enter');
    await saved('Mine.');
    assert.ok(read(doc).includes('<li>Agent</li>'));
    await until('the reload', async () => (await js("document.querySelectorAll('li')[1]?.textContent")) === 'Agent');
  },
  async 'text being typed where the agent also wrote is kept on screen, not saved'() {
    await loaded();
    await click('#first', 'end');
    await editing();
    await key('End');
    await type('X');
    fs.writeFileSync(doc, read(doc).replace('The courier arrives in 30 minutes. Mine.', 'Rewritten.'));
    await until('the notice', async () => /changed on disk/.test((await bar()).status));
    await key('Enter');
    await until('the refusal', async () => /also changed/.test((await bar()).status));
    await shot('4-conflict');
    assert.ok((await js("document.querySelector('#first').textContent")).includes('Mine.X'));
    await key('Escape');
    await until('the new text', async () => (await js("document.querySelector('#first').textContent")) === 'Rewritten.');
  },
  async 'page scripts run when turned on, cannot reach the editor or read files, and their text is not saved'() {
    await loaded();
    await menu('View', 'Turn Page Scripts On or Off');
    await until('the scripts', async () => (await js('String(window.ran)', true)) === 'true');
    assert.equal(await js('String(window.bridge)', true), 'false');
    assert.equal(await until('the fetch', async () => { const s = await js('window.stolen', true); return s !== 'pending' && s; }), 'refused');
    const before = read(doc);
    // Turned on right after the last step's reload, the page sometimes comes back scrolled to the
    // bottom on CI's Macs (with the old and the new editing script alike); this step is about scripts.
    await js('scrollTo(0, 0)');
    await click('#total');
    await editing();
    await type('x');
    await key('Enter');
    await until('the refusal', async () => /can't be edited here/.test((await bar()).status));
    assert.equal(read(doc), before);
    await click('#first', 'end');
    await editing();
    await key('End');
    await type(' Scripts on.');
    await key('Enter');
    await saved('Rewritten. Scripts on.');
    await menu('View', 'Turn Page Scripts On or Off');
    await until('scripts off', async () => (await bar()).scripts === false && (await js("document.querySelector('#total span')?.textContent")) === 'none');
  },
  async 'in preview a link opens the other file in its own window'() {
    await loaded();
    await key('e', 'cmd');
    await until('preview', async () => (await bar()).enabled === false);
    await shot('5-preview');
    await click('#link a');
    await until('the window', async () => (await send({ do: 'windows' })).includes('other.html'));
    await loaded();
    assert.equal(read(other), '<!doctype html><meta charset="utf-8"><h1>Other</h1>');
  },
  async 'closing a window saves text still being typed'() {
    await click('h1');
    await editing();
    await type('Q');
    await send({ do: 'close' });
    await until('the close', async () => (await send({ do: 'windows' })).length === 1);
    assert.match(read(other), /<h1>.*Q.*<\/h1>/);
  },
  async 'frames show their pages, and run scripts only when those are on'() {
    const listen = () => js("window.heard = new Set(); addEventListener('message', (e) => heard.add(e.data)); 0");
    const heard = () => js("[...heard].sort().join()");
    const filled = (id) => until(`the page in #${id}`, async () => (await js(`String(document.querySelector('#${id}').contentWindow.length)`)) === '1');
    const all = async () => {
      await loaded('#lazy');
      await listen();
      await filled('srcdoc');
      await filled('file');
      await js('scrollTo(0, 99999)');
      await filled('lazy');
      await js('scrollTo(0, 0)');
    };
    await send({ do: 'open', path: frames });
    await until('the window', async () => (await send({ do: 'windows' })).includes('frames.html'));
    await all();
    await shot('6-frames');
    await sleep(500);
    assert.equal(await heard(), '');
    // In preview clicks reach the page.
    await key('e', 'cmd');
    await until('preview', async () => (await bar()).enabled === false);
    await click('#url a');
    await sleep(300);
    assert.equal(await js("document.querySelector('#url').textContent"), 'Script link');
    assert.equal(await js("document.querySelector('#handler').textContent"), '');
    await key('e', 'cmd');
    await until('editing again', async () => (await bar()).enabled);
    // <noscript> is the same text to the browser and the engine, or this would be refused.
    await click('#noscript', 'end');
    await editing();
    await key('End');
    await type('!');
    await key('Enter');
    await until('the save', () => read(frames).includes('<p id="noscript">Before <noscript><b>none</b></noscript> after!</p>'));
    // The same checks do notice scripts that run.
    await menu('View', 'Turn Page Scripts On or Off');
    await until('the scripts', async () => (await js("document.querySelector('#handler')?.textContent")) === 'handler ran');
    await all();
    await until('the scripts in frames', async () => (await heard()) === 'file,lazy,srcdoc');
    await send({ do: 'close' });
    await until('the close', async () => !(await send({ do: 'windows' })).includes('frames.html'));
  },
  async 'quitting works'() {
    app.stdin.write(JSON.stringify({ do: 'menu', menu: 'hedit', item: 'Quit hedit' }) + '\n');
    await Promise.race([new Promise((r) => app.once('exit', r)), sleep(4000).then(() => { throw new Error('still running'); })]);
  },
};

// --only <words>: the first step (which opens the page) and the steps whose names hold the words.
const only = process.argv.includes('--only') ? process.argv[process.argv.indexOf('--only') + 1] : null;
const first = Object.keys(steps)[0];
let failed = 0;
launch(doc);
try {
  for (const [name, run] of Object.entries(steps)) {
    if (only && !name.includes(only) && name !== first) continue;
    const t = Date.now();
    try { await run(); console.log(`ok    ${name} (${Date.now() - t} ms)`); } catch (e) {
      failed++;
      if (app.exitCode === null && !(await send({ do: 'active' }))) {
        console.log(`STOP  ${name}\n      another app came to the front, so the keys went there; run this again and leave the Mac alone`);
        break;
      }
      console.log(`FAIL  ${name}\n      ${e.message.split('\n').slice(0, 12).join('\n      ')}`);
      if (app.exitCode !== null) break;
      await key('Escape').catch(() => {});
    }
  }
} finally {
  app.kill();
  fs.rmSync(dir, { recursive: true, force: true });
}
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
