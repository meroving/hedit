// Bundles the engine for the Mac app. The result is committed, so building the app needs only
// Cargo; test/engine.test.js fails when it is out of date.
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
export const OUT = `${root}app/assets/engine.js`;

export async function bundle() {
  const out = await build({
    absWorkingDir: root, entryPoints: ['src/engine.js'], bundle: true, format: 'iife', target: 'safari16',
    minifySyntax: true, minifyWhitespace: true, legalComments: 'inline', charset: 'utf8', write: false,
  });
  return out.outputFiles[0].text;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { readFileSync, writeFileSync } = await import('node:fs');
  writeFileSync(OUT, await bundle());
  // For the license file in the signed app (scripts/bundle.sh).
  const texts = ['parse5', 'entities'].map((name) => {
    const dir = `${root}node_modules/${name}`;
    const { version } = JSON.parse(readFileSync(`${dir}/package.json`, 'utf8'));
    return `\n${'='.repeat(80)}\n${name} ${version}\n${'-'.repeat(80)}\n${readFileSync(`${dir}/LICENSE`, 'utf8')}`;
  });
  writeFileSync(`${root}app/assets/engine-licenses.txt`, texts.join(''));
}
