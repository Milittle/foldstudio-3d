'use strict';
// Bundles fold.js, scene.js, plane.json, lesson.json and soundtrack.m4a into a
// single self-contained interactive HTML player in planes/<slug>/out/.
const fs = require('fs');
const path = require('path');
const { readJSON, outputStem, log } = require('../util');

function buildHtml(dir) {
  const spec = readJSON(path.join(dir, 'plane.json'));
  const lesson = readJSON(path.join(dir, 'lesson.json'));
  const outDir = path.join(dir, 'out');
  fs.mkdirSync(outDir, { recursive: true });
  const tpl = fs.readFileSync(path.join(__dirname, 'player.html'), 'utf8');
  const foldSrc = fs.readFileSync(path.join(__dirname, '..', 'engine', 'fold.js'), 'utf8');
  const sceneSrc = fs.readFileSync(path.join(__dirname, 'scene.js'), 'utf8');
  const audioFile = path.join(dir, 'soundtrack.m4a');
  const audioB64 = fs.existsSync(audioFile) ? fs.readFileSync(audioFile).toString('base64') : '';

  const prefix = Number.isFinite(Number(lesson.index)) && Number(lesson.index) > 0
    ? String(lesson.index).padStart(3, '0') + ' '
    : '';
  const html = tpl
    .replace('%%TITLE%%', prefix + (lesson.name || spec.name))
    .replace('%%AUDIO%%', audioB64)
    .replace('%%FOLD%%', () => foldSrc)
    .replace('%%SCENE%%', () => sceneSrc)
    .replace('%%PLANE%%', () => JSON.stringify(spec))
    .replace('%%LESSON%%', () => JSON.stringify(lesson));

  const outFile = path.join(outDir, `${outputStem(spec, lesson)}.html`);
  fs.writeFileSync(outFile, html, 'utf8');
  log('html ->', path.relative(process.cwd(), outFile));
  return outFile;
}

module.exports = { buildHtml };
