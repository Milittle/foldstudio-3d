#!/usr/bin/env node
'use strict';
// Foldable Flight Studio CLI:
//   URL or slug -> catalog -> Gemini video analysis -> verified 3D fold model
//               -> Chinese lesson script -> StepFun/Gemini TTS -> mix & render MP4 + HTML
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { execFileSync } = require('child_process');
const { ROOT, slugOf, planeDir, readJSON, log } = require('./src/util');
const catalog = require('./src/stages/catalog');
const { analyzePlane } = require('./src/stages/analyze');
const { generateScript } = require('./src/stages/script');
const { synthesizeLesson } = require('./src/stages/voice');
const { buildModel } = require('./src/engine/fold');
const { verifyModel } = require('./src/engine/verify');
const { renderPlane } = require('./src/render/render');
const { buildHtml } = require('./src/render/build_html');

function parseArgs(argv) {
  const opts = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) opts[k] = true;
      else { opts[k] = next; i++; }
    } else opts._.push(a);
  }
  return opts;
}

function runScore(dir) {
  log('score', path.relative(ROOT, dir));
  const py = process.platform === 'win32' ? 'python' : 'python3';
  execFileSync(py, [path.join(ROOT, 'src', 'render', 'score.py'), dir], { stdio: 'inherit' });
}

function printCatalog(opts = {}) {
  const all = catalog.load();
  let rows = all.map((p, i) => ({ ...p, index: i + 1 }));
  if (opts.type) rows = rows.filter(p => (p.type || '').toLowerCase() === String(opts.type).toLowerCase());
  if (opts.difficulty) rows = rows.filter(p => (p.difficulty || '').toLowerCase().includes(String(opts.difficulty).toLowerCase()));
  if (opts.limit) rows = rows.slice(0, Number(opts.limit));
  for (const p of rows) {
    const num = String(p.index).padStart(3, '0');
    const outDir = path.join(planeDir(p.slug, p.index), 'out');
    const built = (fs.existsSync(path.join(outDir, `${num}-${p.slug}-3D.mp4`)) || fs.existsSync(path.join(outDir, `${p.slug}-3D.mp4`))) ? '✓' : ' ';
    console.log(`[${num}] ${built} ${p.title.padEnd(22)} ${(p.type || '').padEnd(8)} ${(p.difficulty || '').padEnd(12)} ${p.slug}`);
  }
  console.log(`共 ${rows.length} / ${all.length} 架飞机（✓ 表示已生成 MP4）`);
}

async function buildOne(target, opts) {
  const { plane, index: planeIndex } = typeof target === 'object' ? target : await catalog.resolveTarget(target);
  const slug = plane.slug;
  const dir = planeDir(slug, planeIndex);
  fs.mkdirSync(dir, { recursive: true });

  // Stage 1: Analyze video -> plane.json
  const planeFile = path.join(dir, 'plane.json');
  if (opts.force || !fs.existsSync(planeFile)) {
    await analyzePlane(plane, dir);
  } else {
    const spec = readJSON(planeFile);
    const rep = verifyModel(buildModel(spec));
    if (!rep.ok) throw Error('Existing plane.json invalid: ' + rep.errors.join('; '));
    log('plane.json', slug, '(cached, verified)', JSON.stringify(rep.stats));
  }

  // Stage 2: Script -> lesson.json
  const lessonFile = path.join(dir, 'lesson.json');
  if (opts.force || opts['force-script'] || !fs.existsSync(lessonFile)) {
    await generateScript(plane, dir, { index: planeIndex });
  } else {
    log('lesson.json', slug, '(cached)');
  }

  // Stage 3: Voice -> clips/*.wav
  if (!opts['skip-voice']) {
    await synthesizeLesson(dir, {
      provider: opts.voice || 'auto',
      voice: opts.speaker,
      model: opts['tts-model'],
      force: !!opts.force || !!opts['force-voice'],
    });
  }

  // Stage 4: Audio mix + SRT + chapters
  runScore(dir);

  // Stage 5: Interactive HTML + MP4 video
  const html = buildHtml(dir);
  let mp4 = null;
  if (!opts['html-only']) {
    mp4 = await renderPlane(dir, {
      width: Number(opts.width || 1920),
      fps: Number(opts.fps || 30),
      jobs: Number(opts.jobs || 3),
    });
  }
  return { slug, html, mp4 };
}

async function runBatch(targets, opts) {
  const ok = [], failed = [];
  for (const item of targets) {
    const tag = `[${String(item.index).padStart(3, '0')}] ${item.plane.title}`;
    log('===', tag, '===');
    try {
      const res = await buildOne(item, opts);
      log('DONE', res.slug, 'mp4:', res.mp4 || '-', 'html:', res.html);
      ok.push(tag);
    } catch (err) {
      log('FAIL', tag, err.message);
      failed.push({ tag, error: err.message });
    }
  }
  if (targets.length > 1) {
    log(`批量完成: 成功 ${ok.length}/${targets.length}` + (failed.length ? `, 失败 ${failed.length}` : ''));
    for (const f of failed) console.log('  FAILED:', f.tag, '->', f.error);
  }
  if (failed.length && !ok.length) process.exitCode = 1;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const cmd = opts._[0];

  if (!cmd || cmd === 'help' || opts.help) {
    console.log(`Foldable Flight Studio CLI

Usage:
  npm start                                   交互模式：列出全部 109 架飞机，输入序号直接生成视频
  node ff.js catalog                          抓取 foldableflight.com 全部飞机目录
  node ff.js list [--type Glider] [--limit N] 查看带序号的飞机列表
  node ff.js build <序号|范围|网址|名称>      一键构建（支持 25 / 1,3,5 / 1-5 / URL）
  node ff.js analyze <序号|网址|名称>         Stage 1: Gemini 视频解析 -> plane.json
  node ff.js script <序号|网址|名称>          Stage 2: 生成中文教学脚本 -> lesson.json
  node ff.js voice <序号|网址|名称>           Stage 3: 合成配音 -> clips/*.wav
  node ff.js render <序号|网址|名称>          Stage 4-5: 混音 + 渲染 MP4 + HTML
  node ff.js verify <序号|名称>               校验 plane.json 几何等距性

Options:
  --voice auto|stepfun|gemini   TTS provider (default: auto -> stepfun if key set, else gemini)
  --speaker <name>              Voice name (e.g. linjiajiejie for StepFun, Kore for Gemini)
  --width <px>                  Video width (default: 1920; e.g. 1280 for fast preview)
  --jobs <n>                    Parallel ffmpeg shot workers (default: 3)
  --force                       Re-run all stages ignoring cached files
  --force-voice                 Re-synthesize voice clips
  --html-only                   Skip MP4 rendering, build standalone HTML only
`);
    return;
  }

  if (cmd === 'start') {
    printCatalog(opts);
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const ask = q => new Promise(r => rl.question(q, r));
    const answer = (await ask('\n请输入飞机序号（如 25，或批量 1,3,5 / 1-5，也可输入名称或网址）: ')).trim();
    rl.close();
    if (!answer) throw Error('未输入序号');
    const targets = await catalog.resolveMany(answer);
    await runBatch(targets, opts);
    return;
  }

  if (cmd === 'catalog') {
    await catalog.scrape();
    return;
  }

  if (cmd === 'list') {
    printCatalog(opts);
    return;
  }

  const target = opts._[1];
  if (!target) throw Error(`Command "${cmd}" requires a plane index, URL or slug`);

  if (cmd === 'build') {
    const targets = await catalog.resolveMany(target);
    await runBatch(targets, opts);
    return;
  }

  const { plane, index: planeIndex } = await catalog.resolveTarget(target);
  const slug = plane.slug;
  const dir = planeDir(slug, planeIndex);

  if (cmd === 'analyze') {
    fs.mkdirSync(dir, { recursive: true });
    await analyzePlane(plane, dir);
  } else if (cmd === 'script') {
    await generateScript(plane, dir, { index: planeIndex });
  } else if (cmd === 'voice') {
    await synthesizeLesson(dir, {
      provider: opts.voice || 'auto',
      voice: opts.speaker,
      model: opts['tts-model'],
      force: !!opts.force || !!opts['force-voice'],
    });
  } else if (cmd === 'render') {
    runScore(dir);
    buildHtml(dir);
    if (!opts['html-only']) {
      await renderPlane(dir, {
        width: Number(opts.width || 1920),
        fps: Number(opts.fps || 30),
        jobs: Number(opts.jobs || 3),
      });
    }
  } else if (cmd === 'verify') {
    const spec = readJSON(path.join(dir, 'plane.json'));
    const report = verifyModel(buildModel(spec), { samplesPerStep: 10 });
    console.log(JSON.stringify(report, null, 2));
    if (!report.ok) process.exitCode = 1;
  } else {
    throw Error('Unknown command: ' + cmd);
  }
}

main().catch(err => {
  console.error('ERROR:', err.message);
  process.exitCode = 1;
});
