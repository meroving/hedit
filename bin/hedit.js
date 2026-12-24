#!/usr/bin/env node
// hedit <file.html> [--port 4477] [--no-open] [--scripts]
// Serves the file with an editing layer; edits are written back to the file as
// minimal source patches. The Mac app (app/) does the same in a window of its own.

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { hash } from '../src/doc.js';
import { Session } from '../src/session.js';

const args = process.argv.slice(2);
const fileArg = args.find((a, i) => !a.startsWith('--') && args[i - 1] !== '--port');
if (!fileArg || args.includes('--help')) {
  console.log('usage: hedit <file.html> [--port 4477] [--no-open] [--scripts]\n  --scripts  let the page run its own scripts (they can then read files next to it)');
  process.exit(fileArg ? 0 : 1);
}
if (!fs.existsSync(fileArg)) { console.error(`no such file: ${fileArg}`); process.exit(1); }
const file = fs.realpathSync(fileArg);
const scripts = args.includes('--scripts');
const dir = path.dirname(file);
let port = Number(args[args.indexOf('--port') + 1]) || 4477;
const here = path.dirname(fileURLToPath(import.meta.url));
const clientPath = path.join(here, '../src/client.js');

const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.avif': 'image/avif', '.ico': 'image/x-icon', '.woff2': 'font/woff2',
  '.woff': 'font/woff', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.mp4': 'video/mp4', '.pdf': 'application/pdf',
};

// The file's text, exactly: other encodings would be damaged by saving.
const read = () => {
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(fs.readFileSync(file)); }
  catch (e) { throw e instanceof TypeError ? new Error('the file is not UTF-8; open it in the hedit app') : e; }
};
const write = (text) => {
  const tmp = path.join(dir, `.${path.basename(file)}.hedit-${process.pid}`);
  try {
    fs.writeFileSync(tmp, text, { mode: fs.statSync(file).mode });
    fs.renameSync(tmp, file);
  } catch (e) { fs.rmSync(tmp, { force: true }); throw e; }
};
let session;
try { session = new Session(read()); } catch (e) { console.error(`${file}: ${e.message}`); process.exit(1); }

const send = (res, code, type, body) => {
  res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store' });
  res.end(body);
};
const json = (res, code, obj) => send(res, code, 'application/json', JSON.stringify(obj));
const readBody = (req) => new Promise((resolve, reject) => {
  let data = '';
  req.setEncoding('utf8');
  req.on('data', (c) => { data += c; if (data.length > 10e6) { reject(new Error('body too large')); req.destroy(); } });
  req.on('end', () => resolve(data));
  req.on('error', reject);
});

function handleOp(body) {
  session.external(read());
  const next = session.prepare(body);
  if (next.error) return [next.code ? 409 : 400, next];
  if (!next.changed) return [200, next];
  write(next.text);
  return [200, session.commit()];
}

const server = http.createServer(async (req, res) => {
  try {
    // Only answer requests addressed to this local server (blocks DNS rebinding
    // and cross-site POSTs).
    const host = req.headers.host || '';
    if (!/^(127\.0\.0\.1|localhost):\d+$/.test(host)) return json(res, 403, { error: 'bad host' });
    if (req.method !== 'GET' && req.headers.origin && req.headers.origin !== `http://${host}`)
      return json(res, 403, { error: 'bad origin' });

    const u = new URL(req.url, `http://${host}`);
    const p = decodeURIComponent(u.pathname);
    if (req.method === 'GET' && (p === '/' || p === '/' + path.basename(file))) {
      session.external(read());
      const nonce = randomBytes(16).toString('base64');
      const { version } = session.open();
      // Without --scripts only the editing layer runs: the page shares this server's address,
      // so its scripts could read the files next to it.
      if (!scripts) res.setHeader('content-security-policy', `script-src 'nonce-${nonce}'`);
      return send(res, 200, MIME['.html'], session.open(`<script nonce="${nonce}" src="/__hedit/client.js" data-version="${version}"></script>`).html);
    }
    if (p === '/__hedit/client.js') return send(res, 200, MIME['.js'], fs.readFileSync(clientPath, 'utf8'));
    if (p === '/__hedit/version') { session.external(read()); return json(res, 200, { version: hash(session.text) }); }
    if (p === '/__hedit/op' && req.method === 'POST') {
      let body;
      try { body = JSON.parse(await readBody(req)); } catch { return json(res, 400, { error: 'bad json' }); }
      try {
        const [code, out] = handleOp(body);
        if (code === 200 && out.changed) console.log(`${new Date().toLocaleTimeString()}  ${body.op}${body.id !== undefined ? ' #' + body.id : ''}${Array.isArray(body.ids) ? ' #' + body.ids.join(' #') : ''}`);
        return json(res, code, out);
      } catch (e) {
        return json(res, 400, { error: e.message });
      }
    }
    // Static files next to the document (images, css, ...).
    if (req.method === 'GET') {
      const target = path.resolve(dir, '.' + p);
      if (target.startsWith(dir + path.sep) && fs.existsSync(target) && fs.statSync(target).isFile())
        return send(res, 200, MIME[path.extname(target).toLowerCase()] || 'application/octet-stream', fs.readFileSync(target));
    }
    json(res, 404, { error: 'not found' });
  } catch (e) {
    json(res, 500, { error: e.message });
  }
});

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE' && port < 4577) { port += 1; server.listen(port, '127.0.0.1'); }
  else { console.error(e.message); process.exit(1); }
});
server.on('listening', () => {
  const url = `http://127.0.0.1:${port}/`;
  console.log(`hedit: editing ${file}\n       ${url}   (Ctrl+C to stop)`);
  if (!args.includes('--no-open')) {
    const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open';
    spawn(cmd, [url], { stdio: 'ignore', detached: true }).unref();
  }
});
server.listen(port, '127.0.0.1');
