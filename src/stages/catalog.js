'use strict';
// Stage 0: the Foldable Flight homepage embeds every plane record of the Wix CMS
// collection. One request yields video URL, designer, difficulty and flight stats.
const path = require('path');
const { DATA, writeJSON, readJSON, log, httpFetch } = require('../util');

const SITE = 'https://www.foldableflight.com/';
const FILE = path.join(DATA, 'catalog.json');

// Walk outwards from a match to the enclosing JSON object.
function enclosingObject(s, at) {
  let depth = 0, start = at;
  for (; start > 0; start--) {
    if (s[start] === '}') depth++;
    else if (s[start] === '{') { if (!depth) break; depth--; }
  }
  depth = 0;
  let inStr = false;
  for (let k = start; k < s.length; k++) {
    const ch = s[k];
    if (inStr) { if (ch === '\\') k++; else if (ch === '"') inStr = false; continue; }
    if (ch === '"') inStr = true;
    else if (ch === '{') depth++;
    else if (ch === '}' && --depth === 0) return s.slice(start, k + 1);
  }
  return null;
}

const wixImage = v => {
  const m = String(v || '').match(/^wix:image:\/\/v1\/([^/]+)\//);
  return m ? 'https://static.wixstatic.com/media/' + m[1] : null;
};
const num = v => (v === undefined || v === null || v === '' ? null : Number(String(v).trim()));

function normalise(r) {
  const slug = r['link-recipes-title'].split('/').pop();
  return {
    slug,
    title: r.title.trim(),
    url: SITE + 'planes/' + slug,
    video: r.videoUrl || null,
    designer: (r.level1 || '').trim() || null,
    type: (r.type || '').trim() || null,
    difficulty: (r.level || '').trim() || null,
    speed: num(r.level2), glide: num(r.level21), accuracy: num(r.level211),
    paper: { a4: !!r.a4, usLetter: !!r.usLetter },
    description: (r.shortDescription || '').trim(),
    image: wixImage(r.image),
    updated: r._updatedDate && r._updatedDate.$date || null,
  };
}

async function scrape() {
  log('fetch', SITE);
  const res = await httpFetch(SITE, { headers: { 'user-agent': 'Mozilla/5.0 FoldStudio catalog' } });
  if (!res.ok) throw Error('HTTP ' + res.status + ' for ' + SITE);
  const html = res.text();
  const seen = new Map();
  const re = /"link-recipes-title":"(?:\\\/|\/)planes(?:\\\/|\/)([a-z0-9-]+)"/g;
  for (let m; (m = re.exec(html));) {
    if (seen.has(m[1])) continue;
    const raw = enclosingObject(html, m.index);
    if (!raw) continue;
    try { seen.set(m[1], normalise(JSON.parse(raw))); } catch (e) { log('skip', m[1], e.message); }
  }
  const planes = [...seen.values()].sort((a, b) => a.slug.localeCompare(b.slug));
  if (!planes.length) throw Error('No plane records found; the site layout may have changed.');
  writeJSON(FILE, { source: SITE, fetched: new Date().toISOString(), count: planes.length, planes });
  log('catalog', planes.length, 'planes ->', path.relative(process.cwd(), FILE));
  return planes;
}

function load() { return readJSON(FILE).planes; }

// Resolve an index (1-based), slug, or URL to { plane, index }.
async function resolveTarget(input, { refresh = false } = {}) {
  let planes;
  try { planes = refresh ? await scrape() : load(); } catch { planes = await scrape(); }
  const s = String(input).trim();
  if (/^\d+$/.test(s)) {
    const idx = Number(s);
    if (idx < 1 || idx > planes.length) throw Error(`序号超出范围 (1~${planes.length}): ${idx}`);
    return { plane: planes[idx - 1], index: idx };
  }
  const slug = (s.match(/planes\/([a-z0-9-]+)/i)?.[1] || s).toLowerCase().replace(/[^a-z0-9-]/g, '');
  let i = planes.findIndex(x => x.slug === slug);
  if (i < 0 && !refresh) {
    planes = await scrape();
    i = planes.findIndex(x => x.slug === slug);
  }
  if (i < 0) throw Error('未在目录中找到该飞机: ' + input);
  return { plane: planes[i], index: i + 1 };
}

// Expand "1,3,5-7" or a single URL/slug into an ordered list of { plane, index }.
async function resolveMany(input) {
  const tokens = String(input).split(/[,\s]+/).map(x => x.trim()).filter(Boolean);
  const out = [];
  const seen = new Set();
  for (const tok of tokens) {
    const range = tok.match(/^(\d+)-(\d+)$/);
    if (range) {
      const a = Number(range[1]), b = Number(range[2]);
      const step = a <= b ? 1 : -1;
      for (let k = a; step > 0 ? k <= b : k >= b; k += step) {
        const item = await resolveTarget(String(k));
        if (!seen.has(item.plane.slug)) { seen.add(item.plane.slug); out.push(item); }
      }
    } else {
      const item = await resolveTarget(tok);
      if (!seen.has(item.plane.slug)) { seen.add(item.plane.slug); out.push(item); }
    }
  }
  return out;
}

async function find(slug, opts) {
  return (await resolveTarget(slug, opts)).plane;
}

module.exports = { scrape, load, find, resolveTarget, resolveMany, FILE };
