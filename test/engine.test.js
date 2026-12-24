import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { bundle, OUT } from '../scripts/build.js';

test('app/assets/engine.js is up to date (npm run build)', async () => {
  assert.equal(fs.readFileSync(OUT, 'utf8'), await bundle());
});

test('the bundled engine works without Node', () => {
  const ctx = vm.createContext({});
  vm.runInContext(fs.readFileSync(OUT, 'utf8'), ctx);
  const { hedit } = ctx;
  hedit.load('<p>a &mdash; b</p>');
  const { version, html } = JSON.parse(hedit.open());
  assert.equal(html, '<p data-hedit-id="0">a &mdash; b</p>');
  const next = JSON.parse(hedit.prepare(JSON.stringify({ op: 'edit', id: 0, version, k: [{ t: 'a — c' }] })));
  assert.equal(next.text, '<p>a &mdash; c</p>');
  assert.equal(JSON.parse(hedit.commit(next.text)).stable, true);
  assert.equal(hedit.history(), '{"undo":1,"redo":0}');
});
