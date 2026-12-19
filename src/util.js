'use strict';
// Shared paths and small helpers used by every stage.
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const DATA = path.join(ROOT, 'data');
const PLANES = path.join(ROOT, 'planes');

// Load KEY=VALUE pairs from .env without overriding the real environment.
function loadEnv() {
  const file = path.join(ROOT, '.env');
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}
loadEnv();

// Proxy-aware HTTP helper: uses native fetch when direct, or curl when
// HTTP_PROXY / HTTPS_PROXY is set (Node 22 undici ignores env proxies by default).
async function httpFetch(url, { method = 'GET', headers = {}, body = null, timeoutSec = 240 } = {}) {
  const hasProxy = !!(process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy);
  if (!hasProxy) {
    const res = await fetch(url, { method, headers, body });
    const buf = Buffer.from(await res.arrayBuffer());
    return { ok: res.ok, status: res.status, buffer: buf, text: () => buf.toString('utf8'), json: () => JSON.parse(buf.toString('utf8')) };
  }
  return new Promise((resolve, reject) => {
    const marker = '\n__HTTP_STATUS__:';
    const args = ['-sS', '-L', '--http1.1', '--retry', '2', '--retry-delay', '2', '-m', String(timeoutSec), '-X', method, '-w', marker + '%{http_code}'];
    for (const [k, v] of Object.entries(headers)) args.push('-H', `${k}: ${v}`);
    if (body !== null && body !== undefined) args.push('--data-binary', '@-');
    args.push(url);
    const child = spawn('curl', args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const out = [], err = [];
    child.stdout.on('data', d => out.push(d));
    child.stderr.on('data', d => err.push(d));
    child.on('error', reject);
    child.on('close', code => {
      if (code !== 0) return reject(Error(`curl exit ${code}: ${Buffer.concat(err).toString('utf8').trim()}`));
      const full = Buffer.concat(out);
      const idx = full.lastIndexOf(Buffer.from(marker));
      const status = idx >= 0 ? Number(full.subarray(idx + marker.length).toString('utf8').trim()) : 0;
      const buf = idx >= 0 ? full.subarray(0, idx) : full;
      resolve({ ok: status >= 200 && status < 300, status, buffer: buf, text: () => buf.toString('utf8'), json: () => JSON.parse(buf.toString('utf8')) });
    });
    if (body !== null && body !== undefined) child.stdin.write(typeof body === 'string' ? body : Buffer.from(body));
    child.stdin.end();
  });
}

const readJSON = (file, fallback) => {
  if (!fs.existsSync(file)) {
    if (fallback !== undefined) return fallback;
    throw Error('Missing file: ' + path.relative(ROOT, file));
  }
  return JSON.parse(fs.readFileSync(file, 'utf8'));
};
const writeJSON = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 1) + '\n', 'utf8');
};

// Accept a full plane URL, a /planes/<slug> path or a bare slug.
function slugOf(input) {
  const m = String(input).match(/planes\/([a-z0-9-]+)/i);
  return (m ? m[1] : String(input)).toLowerCase().replace(/[^a-z0-9-]/g, '');
}
function planeDir(slug, index) {
  const idx = Number(index);
  const prefix = Number.isFinite(idx) && idx > 0 ? String(idx).padStart(3, '0') + '-' : '';
  const indexed = path.join(PLANES, `${prefix}${slug}`);
  const legacy = path.join(PLANES, slug);
  if (prefix && !fs.existsSync(indexed) && fs.existsSync(legacy)) return legacy;
  return indexed;
}
function outputStem(spec, lesson) {
  const idx = Number(lesson?.index);
  const prefix = Number.isFinite(idx) && idx > 0 ? String(idx).padStart(3, '0') + '-' : '';
  return `${prefix}${spec.slug}-3D`;
}

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

module.exports = { ROOT, DATA, PLANES, readJSON, writeJSON, slugOf, planeDir, outputStem, log, httpFetch };
