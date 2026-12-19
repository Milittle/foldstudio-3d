'use strict';
// Renders a plane's lesson.json + plane.json into per-shot MP4s and stitches
// them with soundtrack.m4a, subtitles.srt and chapters.txt into final MP4.
const fs = require('fs');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { once } = require('events');
const { createCanvas } = require('@napi-rs/canvas');
const { buildModel } = require('../engine/fold');
const createScene = require('./scene');
const { readJSON, outputStem, log } = require('../util');

async function renderPlane(dir, { width = 1920, fps = 30, jobs = 3, shots = [], shotsOnly = false } = {}) {
  const spec = readJSON(path.join(dir, 'plane.json'));
  const lesson = readJSON(path.join(dir, 'lesson.json'));
  const model = buildModel(spec);
  const scene = createScene(lesson, model);

  const folder = path.join(dir, 'frames-' + width);
  const outDir = path.join(dir, 'out');
  fs.mkdirSync(folder, { recursive: true });
  fs.mkdirSync(outDir, { recursive: true });
  const output = path.join(outDir, `${outputStem(spec, lesson)}.mp4`);

  const height = Math.round(width * 9 / 16);
  const queue = scene.events.map((_, i) => i).filter(i => !shots.length || shots.includes(scene.events[i].id));
  for (const id of shots) if (!scene.events.find(e => e.id === id)) throw Error('Unknown shot: ' + id);

  async function renderShot(k) {
    const ev = scene.events[k];
    const canvas = createCanvas(width, height);
    const ctx = canvas.getContext('2d');
    const file = path.join(folder, ev.id + '.mp4');
    const child = spawn('ffmpeg', [
      '-y', '-v', 'error', '-f', 'rawvideo', '-pix_fmt', 'rgba',
      '-s', `${width}x${height}`, '-r', String(fps), '-i', 'pipe:0',
      '-an', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '16',
      '-threads', '2', '-pix_fmt', 'yuv420p',
      '-colorspace', 'bt709', '-color_trc', 'bt709', '-color_primaries', 'bt709',
      '-vf', 'scale=out_color_matrix=bt709', file,
    ], { stdio: ['pipe', 'inherit', 'inherit'] });
    const done = once(child, 'close');
    const frames = Math.round((ev.t + ev.dur) * fps) - Math.round(ev.t * fps);
    for (let i = 0; i < frames; i++) {
      scene.draw(ctx, ev.t + i / fps);
      if (!child.stdin.write(canvas.data())) await once(child.stdin, 'drain');
    }
    child.stdin.end();
    if ((await done)[0]) throw Error('ffmpeg failed on shot: ' + ev.id);
    log('shot', `${k + 1}/${scene.events.length}`, ev.id, frames + 'f');
  }

  async function worker() { while (queue.length) await renderShot(queue.shift()); }
  await Promise.all(Array.from({ length: Math.max(1, jobs) }, worker));

  if (shotsOnly) return null;
  if (!scene.events.every(e => fs.existsSync(path.join(folder, e.id + '.mp4')))) return null;

  const concatFile = path.join(folder, 'concat.txt');
  fs.writeFileSync(concatFile, scene.events.map(e => `file '${e.id}.mp4'`).join('\n'));

  const audio = path.join(dir, 'soundtrack.m4a');
  const chapters = path.join(dir, 'chapters.txt');
  const args = ['-y', '-v', 'error', '-f', 'concat', '-safe', '0', '-i', concatFile];
  if (fs.existsSync(audio)) args.push('-i', audio);
  if (fs.existsSync(chapters)) args.push('-i', chapters);
  args.push('-map', '0:v');
  let idx = 1;
  if (fs.existsSync(audio)) args.push('-map', `${idx++}:a`);
  if (fs.existsSync(chapters)) args.push('-map_chapters', String(idx++));
  args.push('-c:v', 'copy');
  if (fs.existsSync(audio)) args.push('-c:a', 'copy');
  args.push('-movflags', '+faststart', output);

  execFileSync('ffmpeg', args, { stdio: 'inherit' });
  log('video ->', path.relative(process.cwd(), output));
  return output;
}

module.exports = { renderPlane };
