// The script the Windows and Linux app puts in every page: app/src/shell/channel.js with the
// editing script inside it (shell/mod.rs does the same replacements).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8');

test('the channel with the editing script inside is one valid script', () => {
  const channel = read('../app/src/shell/channel.js');
  for (const mark of ['/*MAIN*/', '/*TOKEN*/', '/*CLIENT*/']) {
    assert.equal(channel.split(mark).length, 2, `${mark} appears once`);
  }
  const script = channel
    .replace('/*MAIN*/', JSON.stringify('hedit://file/tmp/a.html'))
    .replace('/*TOKEN*/', JSON.stringify('0123456789abcdef'))
    .replace('/*CLIENT*/', () => read('../src/client.js'));
  assert.doesNotThrow(() => new vm.Script(script));
});
