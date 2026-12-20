'use strict';
// Stage 1: Analyze a Foldable Flight plane's YouTube tutorial directly with Gemini
// multimodal video understanding, compile into our declarative plane.json DSL,
// and self-verify/self-repair against fold.js + verify.js.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { buildModel } = require('../engine/fold');
const { verifyModel } = require('../engine/verify');
const { writeJSON, log, httpFetch } = require('../util');

const MODEL = process.env.GEMINI_ANALYSIS_MODEL || 'gemini-4-neon';
const EXTRA_FALLBACKS = (process.env.GEMINI_FALLBACK_MODELS || 'gemini-3.8-flash,gemini-3.5-flash,gemini-2.5-flash')
  .split(',').map(s => s.trim()).filter(Boolean);
const FALLBACK_MODELS = [MODEL, ...EXTRA_FALLBACKS].filter((v, i, a) => a.indexOf(v) === i);
const THINKING_LEVEL = process.env.GEMINI_THINKING_LEVEL || 'low';

function extractJson(text) {
  const s = String(text || '').trim();
  const fenced = s.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  const body = (fenced ? fenced[1] : s).trim();
  const tryParse = raw => {
    try { return JSON.parse(raw); } catch (_) {
      const start = raw.indexOf('{');
      const end = raw.lastIndexOf('}');
      if (start >= 0 && end > start) return JSON.parse(raw.slice(start, end + 1));
      throw _;
    }
  };
  try { return tryParse(body); } catch (firstErr) {
    // Repair unquoted algebraic coordinate expressions like [-h, H/2] -> ["-h", "H/2"]
    const fixed = body
      .replace(/,\s*([}\]])/g, '$1')
      .replace(/([\[,]\s*)(-?[a-zA-Z_][a-zA-Z0-9_.\s*\/+\-()]*?)(\s*[,\]])/g, (m, pre, expr, post) => {
        const t = expr.trim();
        if (/^(true|false|null)$/.test(t)) return m;
        return `${pre}"${t}"${post}`;
      });
    try { return tryParse(fixed); } catch (_) {
      throw firstErr;
    }
  }
}

function getVideoProvider() {
  const mode = (process.env.VIDEO_PROVIDER || 'gemini').toLowerCase();
  if (mode === 'stepfun') return 'stepfun';
  if (mode === 'auto') return process.env.STEPFUN_API_KEY ? 'stepfun' : 'gemini';
  return 'gemini';
}

function getTextProvider() {
  const mode = (process.env.TEXT_PROVIDER || 'auto').toLowerCase();
  if (mode === 'stepfun' || mode === 'openai' || mode === 'gemini') return mode;
  if (process.env.VIDEO_PROVIDER === 'stepfun' && process.env.STEPFUN_API_KEY) return 'stepfun';
  if (process.env.OPENAI_API_KEY) return 'openai';
  return 'gemini';
}

function useOpenAIText() {
  return getTextProvider() === 'openai';
}

async function callStepFunChat(messages, { models, reasoningEffort, timeoutSec = 240 } = {}) {
  const key = process.env.STEPFUN_API_KEY;
  if (!key) throw Error('STEPFUN_API_KEY is not set');
  const usePlan = process.env.STEPFUN_USE_STEP_PLAN !== '0';
  const base = (process.env.STEPFUN_BASE_URL || (usePlan
    ? 'https://api.stepfun.com/step_plan/v1'
    : 'https://api.stepfun.com/v1')).replace(/\/+$/, '');
  const url = `${base}/chat/completions`;
  const list = (models && models.length ? models : [process.env.STEPFUN_VIDEO_MODEL || 'step-3.7-flash'])
    .filter((v, i, a) => v && a.indexOf(v) === i);
  const effort = reasoningEffort || process.env.STEPFUN_REASONING_EFFORT || 'low';
  let lastErr = null;
  for (const m of list) {
    for (let retry = 1; retry <= 2; retry++) {
      let res, data;
      try {
        const payload = { model: m, messages, temperature: 0.2, response_format: { type: 'json_object' } };
        if (effort && /^step-(3\.7|5)/.test(m)) payload.reasoning_effort = effort;
        res = await httpFetch(url, {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
          timeoutSec,
        });
        data = res.json();
      } catch (netErr) {
        lastErr = Error(`StepFun (${m}) network error: ${netErr.message}`);
        log('stepfun retry', `${m} (${netErr.message.slice(0, 60)})`, 'wait 3s');
        await new Promise(r => setTimeout(r, 3000));
        continue;
      }
      if (res.ok && !data.error) {
        const text = data.choices?.[0]?.message?.content;
        if (!text) throw Error('Empty response from StepFun ' + m);
        return extractJson(text);
      }
      const code = data.error?.code || res.status;
      lastErr = Error(`StepFun (${m}) HTTP ${code}: ` + JSON.stringify(data.error || data).slice(0, 260));
      if (code === 429 || code === 500 || code === 503) {
        const wait = code === 429 ? retry * 6000 : retry * 3000;
        log('stepfun retry', `${m} (${code})`, `wait ${wait / 1000}s`);
        await new Promise(r => setTimeout(r, wait));
        continue;
      }
      break;
    }
    if (list.length > 1) log('stepfun fallback', `switching from ${m}...`);
  }
  throw lastErr;
}

async function callOpenAI(messages, { model } = {}) {
  const key = process.env.OPENAI_API_KEY;
  if (!key) throw Error('OPENAI_API_KEY is not set');
  const base = (process.env.OPENAI_BASE_URL || 'https://open.bigmodel.cn/api/coding/paas/v4').replace(/\/+$/, '');
  const m = model || process.env.OPENAI_MODEL || 'glm-5.4';
  const url = `${base}/chat/completions`;
  let lastErr = null;
  for (let retry = 1; retry <= 3; retry++) {
    try {
      const res = await httpFetch(url, {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: m,
          messages,
          temperature: 0.2,
          response_format: { type: 'json_object' },
        }),
        timeoutSec: 120,
      });
      const data = res.json();
      if (res.ok && !data.error) {
        const text = data.choices?.[0]?.message?.content;
        if (!text) throw Error('Empty response from ' + m);
        return JSON.parse(text.replace(/^```json\s*|\s*```$/g, '').trim());
      }
      const code = data.error?.code || res.status;
      lastErr = Error(`OpenAI (${m}) HTTP ${code}: ` + JSON.stringify(data.error || data).slice(0, 260));
      if (code === 429 || code === 500 || code === 503) {
        log('openai retry', `${m} (${code})`, `wait ${retry * 4}s`);
        await new Promise(r => setTimeout(r, retry * 4000));
        continue;
      }
      throw lastErr;
    } catch (err) {
      lastErr = err;
      if (retry < 3) {
        log('openai retry', `${m} (${err.message.slice(0, 60)})`, `wait ${retry * 3}s`);
        await new Promise(r => setTimeout(r, retry * 3000));
      }
    }
  }
  throw lastErr;
}

async function callTextModel(prompt) {
  const provider = getTextProvider();
  if (provider === 'stepfun') {
    const m = process.env.STEPFUN_TEXT_MODEL || process.env.STEPFUN_VIDEO_MODEL || 'step-3.7-flash';
    log('text', `provider=stepfun model=${m}`);
    return callStepFunChat([{ role: 'user', content: prompt }], { models: [m], timeoutSec: 120 });
  }
  if (provider === 'openai') {
    const m = process.env.OPENAI_MODEL || 'glm-5.4';
    log('text', `provider=openai model=${m}`);
    return callOpenAI([{ role: 'user', content: prompt }]);
  }
  return callGemini([{ role: 'user', parts: [{ text: prompt }] }]);
}

const DSL_SPEC = `
You are an expert origami geometer. Watch this paper airplane folding video carefully and output a valid JSON object matching the FoldStudio declarative plane DSL.

COORDINATE SYSTEM (millimetres):
- Origin (0, 0) is the middle of the TOP edge of the flat sheet.
- +x points RIGHT, +y points DOWN toward the tail, +z points toward the viewer.
- The flat sheet spans x in [-h, h], y in [0, H] where h = W / 2.
- Use paper: [210, 297] for A4 (or [216, 279] if the plane specifically requires US Letter).
- You may define algebraic helper constants in "vars" using expressions over W, H, h, sqrt, sin, cos, tan, abs, min, max, hypot, PI.
- Every point [x, y] can use numbers or expression strings referencing W, H, h, and vars (e.g. ["-h", "h"], ["a", "H"]).

SUPPORTED STEP OPS (in "steps" array):
1. {"id":"...", "op":"fold", "line":[[x1,y1],[x2,y2]], "move":[mx,my], "dir":"valley"|"mountain", "only":[...], "except":[...]}
   - Splits the paper along line A->B. The side containing "move" folds 180 deg onto the other side.
   - "move" MUST lie strictly on the moving side (never on the fold line) and inside existing paper material.
   - Optional "only" / "except" filter which previously tagged layers move.
2. {"id":"...", "op":"unfold", "of":"<previous fold id>"}
   - Unfolds the immediately preceding fold (leaves a visible crease).
3. {"id":"...", "op":"flip"}
   - Turns the paper over left-to-right (in flat stage) or flips the camera to the other side (in 3D wing stage).
4. {"id":"...", "op":"turn", "angle":180}
   - Rotates the paper in the table plane (flat stage only).
5. {"id":"...", "op":"half", "line":[[0,0],[0,"H"]], "move":["-h","H-20"], "dir":"mountain"|"valley"}
   - Folds the entire plane in half along the spine. Must happen ONCE before any "reverse" or "wing" step.
   - Note: after "half" with move=["-h", ...] and dir="mountain", the plane lies on the RIGHT side (x >= 0) with the spine along x = 0.
6. {"id":"...", "op":"reverse", "line":[[x1,y1],[x2,y2]], "move":[mx,my], "kind":"inside"|"outside"}
   - Inside or outside reverse fold (e.g., nose tuck). Must come AFTER "half" and BEFORE "wing".
7. {"id":"...", "op":"wing", "line":[[x1,y1],[x2,y2]], "move":[mx,my], "side":"near"|"far"|"both", "angle":180, "final":85}
   - Folds a wing or winglet. For symmetric left/right wings:
     First fold near wing: {"id":"wing1","op":"wing","line":[[22,0],[22,"H"]],"move":["h","H-20"],"side":"near","angle":180,"final":85}
     Then flip:            {"id":"flip","op":"flip"}
     Then fold other wing: {"id":"wing2","op":"wing","of":"wing1","side":"near","angle":180}
   - For winglets, define a second wing hinge whose "move" point lies inside the wing flap, then reuse it with "of" on the other side, or use "side":"both" with "angle":90,"final":90.
8. {"id":"...", "op":"spread"}
   - Opens all wings/winglets to their "final" flight dihedral angles. Always the LAST step.

WORKED EXAMPLE (Classic Dart):
{
  "slug": "classic-dart",
  "name": "Classic Dart",
  "zhName": "经典飞镖机",
  "type": "Dart",
  "paper": [210, 297],
  "vars": { "k": "h * 0.41421356" },
  "steps": [
    { "id": "center", "op": "fold", "line": [[0, 0], [0, "H"]], "move": ["-h", "H/2"], "dir": "valley" },
    { "id": "open", "op": "unfold", "of": "center" },
    { "id": "tl", "op": "fold", "line": [[0, 0], ["-h", "h"]], "move": ["-h", 0], "dir": "valley" },
    { "id": "tr", "op": "fold", "line": [[0, 0], ["h", "h"]], "move": ["h", 0], "dir": "valley" },
    { "id": "nl", "op": "fold", "line": [[0, 0], ["-h", "h/0.41421356"]], "move": ["-h", "h"], "dir": "valley" },
    { "id": "nr", "op": "fold", "line": [[0, 0], ["h", "h/0.41421356"]], "move": ["h", "h"], "dir": "valley" },
    { "id": "body", "op": "half", "line": [[0, 0], [0, "H"]], "move": ["-h", "H - 20"], "dir": "mountain" },
    { "id": "wing1", "op": "wing", "line": [[22, 0], [22, "H"]], "move": ["h", "H - 20"], "side": "near", "angle": 180, "final": 88 },
    { "id": "flip", "op": "flip" },
    { "id": "wing2", "op": "wing", "of": "wing1", "side": "near", "angle": 180 },
    { "id": "spread", "op": "spread" }
  ]
}

CRITICAL RULES:
- Never use reserved step ids: "hero", "ready", "glide".
- Every step id must be short, lowercase alphanumeric (e.g. center, open, tl, tr, down, lock, body, wing1, flip, wing2, spread).
- Double check geometry: when folding top-left corner to center line, line is [[0,0],[-h,h]], move is [-h,0].
- Double check that after "half" (with move=[-h, H-20]), all material has x >= 0, so wing hinge lines and move points MUST have x >= 0!
- Output ONLY valid JSON matching the schema above. No markdown fences.
`.trim();

async function callGemini(contents, { model } = {}) {
  const key = process.env.GEMINI_API_KEY;
  if (!key) throw Error('GEMINI_API_KEY is not set');
  const candidates = model ? [model] : FALLBACK_MODELS;
  let lastErr = null;
  for (const m of candidates) {
    for (let retry = 1; retry <= 2; retry++) {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent`;
      let res, data;
      const generationConfig = { responseMimeType: 'application/json', temperature: 0.2 };
      if (/^gemini-4/.test(m)) generationConfig.thinkingConfig = { thinkingLevel: THINKING_LEVEL };
      try {
        res = await httpFetch(url, {
          method: 'POST',
          headers: { 'x-goog-api-key': key, 'content-type': 'application/json' },
          body: JSON.stringify({ contents, generationConfig }),
          timeoutSec: 110,
        });
        data = res.json();
      } catch (netErr) {
        lastErr = Error(`Gemini (${m}) network error: ${netErr.message}`);
        log('gemini retry', `${m} (${netErr.message.slice(0, 60)})`, 'wait 3s');
        await new Promise(r => setTimeout(r, 3000));
        continue;
      }
      if (res.ok && !data.error) {
        const text = data.candidates?.[0]?.content?.parts?.[0]?.text;
        if (!text) throw Error('Empty response from Gemini');
        return JSON.parse(text.replace(/^```json\s*|\s*```$/g, '').trim());
      }
      const code = data.error?.code || res.status;
      lastErr = Error(`Gemini (${m}) HTTP ${code}: ` + JSON.stringify(data.error || data).slice(0, 260));
      if (code === 503 || code === 429 || code === 500) {
        const wait = code === 429 ? retry * 6000 : retry * 3000;
        log('gemini retry', `${m} (${code})`, `wait ${wait / 1000}s`);
        await new Promise(r => setTimeout(r, wait));
        continue;
      }
      break;
    }
    log('gemini fallback', `switching from ${m}...`);
  }
  throw lastErr;
}

async function uploadVideoViaYtDlp(videoUrl, slug) {
  const key = process.env.GEMINI_API_KEY;
  if (!key) throw Error('GEMINI_API_KEY is not set');
  const tmpFile = path.join(os.tmpdir(), `foldstudio-${slug}-${Date.now()}.mp4`);
  try {
    log('yt-dlp', `downloading ${slug} (<=480p)...`);
    execFileSync('yt-dlp', [
      '-q', '--no-warnings', '--no-playlist',
      '-f', 'bestvideo[height<=480][ext=mp4]+bestaudio[ext=m4a]/best[height<=480][ext=mp4]/best[ext=mp4]/best',
      '--merge-output-format', 'mp4',
      '-o', tmpFile,
      videoUrl,
    ], { stdio: 'inherit' });
    if (!fs.existsSync(tmpFile)) throw Error('yt-dlp did not produce ' + tmpFile);

    const mb = (fs.statSync(tmpFile).size / 1048576).toFixed(1);
    log('gemini-files', `uploading ${slug}.mp4 (${mb} MB)...`);
    const uploadUrl = `https://generativelanguage.googleapis.com/upload/v1beta/files?uploadType=media&key=${encodeURIComponent(key)}`;
    const out = execFileSync('curl', [
      '-sS', '-L', '--http1.1', '-m', '300', '-X', 'POST',
      '-H', 'Content-Type: video/mp4',
      '--data-binary', '@' + tmpFile,
      uploadUrl,
    ], { encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 });
    const parsed = JSON.parse(out);
    const file = parsed.file || parsed;
    if (!file?.uri || !file?.name) throw Error('Gemini Files upload failed: ' + out.slice(0, 260));

    let state = file.state;
    for (let i = 0; i < 30 && state === 'PROCESSING'; i++) {
      await new Promise(r => setTimeout(r, 3000));
      const stRes = await httpFetch(`https://generativelanguage.googleapis.com/v1beta/${file.name}?key=${encodeURIComponent(key)}`, { timeoutSec: 30 });
      const stData = stRes.json();
      state = stData.state || stData.file?.state;
      if (state === 'FAILED') throw Error('Gemini Files processing failed for ' + file.name);
    }
    if (state !== 'ACTIVE') throw Error(`Gemini Files unexpected state: ${state}`);
    log('gemini-files', `ready ${file.name}`);
    return { fileUri: file.uri, fileName: file.name };
  } finally {
    if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
  }
}

function downloadVideoBase64(videoUrl, slug) {
  const stamp = Date.now();
  const rawFile = path.join(os.tmpdir(), `foldstudio-${slug}-${stamp}.mp4`);
  const slimFile = path.join(os.tmpdir(), `foldstudio-${slug}-${stamp}-slim.mp4`);
  try {
    const tm = String(videoUrl).match(/[?&]t=(\d+)/);
    const startSec = tm ? Number(tm[1]) : 0;
    const dlArgs = [
      '-q', '--no-warnings', '--no-playlist',
      '-f', '18/bestvideo[height<=360][protocol^=m3u8][ext=mp4]/230/229/bestvideo[height<=360][ext=mp4]/best[height<=480]/best',
      '--merge-output-format', 'mp4',
      '-o', rawFile,
    ];
    if (startSec > 0) dlArgs.push('--download-sections', `*${startSec}-${startSec + 480}`);
    dlArgs.push(videoUrl);
    log('yt-dlp', `downloading ${slug} (<=360p${startSec ? `, from ${startSec}s` : ''})...`);
    execFileSync('yt-dlp', dlArgs, { stdio: 'inherit' });
    if (!fs.existsSync(rawFile)) throw Error('yt-dlp did not produce ' + rawFile);

    let target = rawFile;
    const rawMb = fs.statSync(rawFile).size / 1048576;
    if (rawMb > 12) {
      log('ffmpeg', `compressing ${slug}.mp4 (${rawMb.toFixed(1)} MB -> 360p 2fps)...`);
      execFileSync('ffmpeg', [
        '-y', '-v', 'error', '-i', rawFile,
        '-vf', 'scale=-2:360', '-r', '2',
        '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '28',
        '-an', '-movflags', '+faststart', slimFile,
      ], { stdio: 'inherit' });
      target = slimFile;
    }
    const finalMb = (fs.statSync(target).size / 1048576).toFixed(1);
    log('stepfun-video', `prepared ${slug}.mp4 (${finalMb} MB)`);
    return 'data:video/mp4;base64,' + fs.readFileSync(target).toString('base64');
  } finally {
    if (fs.existsSync(rawFile)) fs.unlinkSync(rawFile);
    if (fs.existsSync(slimFile)) fs.unlinkSync(slimFile);
  }
}

async function analyzePlane(plane, dir, { maxAttempts = 3 } = {}) {
  if (!plane.video) throw Error('Plane has no video URL: ' + plane.slug);
  const videoProvider = getVideoProvider();
  log('analyze', plane.slug, `provider=${videoProvider}`, '<-', plane.video);

  const userPrompt = `${DSL_SPEC}

PLANE METADATA:
- slug: ${plane.slug}
- name: ${plane.title}
- type: ${plane.type || 'Glider'}
- description: ${plane.description || ''}
- paper: ${plane.paper?.a4 ? 'A4 [210, 297]' : 'US Letter [216, 279]'}

Watch the video and produce the accurate plane.json for "${plane.title}".`;

  if (videoProvider === 'stepfun') {
    const primary = process.env.STEPFUN_VIDEO_MODEL || 'step-3.7-flash';
    const extras = (process.env.STEPFUN_VIDEO_FALLBACK_MODELS || 'step-5')
      .split(',').map(s => s.trim()).filter(Boolean);
    const models = [primary, ...extras];
    const dataUri = downloadVideoBase64(plane.video, plane.slug);

    const totalAttempts = Math.max(maxAttempts, 4);
    let lastError = null;
    let lastSpec = null;
    for (let attempt = 1; attempt <= totalAttempts; attempt++) {
      let spec;
      if (attempt === 1) {
        log('analyze', `${plane.slug} attempt ${attempt}/${totalAttempts} (stepfun:${primary})`);
        spec = await callStepFunChat([
          {
            role: 'user',
            content: [
              { type: 'video_url', video_url: { url: dataUri } },
              { type: 'text', text: userPrompt },
            ],
          },
        ], { models, timeoutSec: 240 });
      } else {
        const repairModel = attempt >= 2 && extras.length ? extras[0] : (process.env.STEPFUN_TEXT_MODEL || primary);
        const effort = attempt >= 3 ? 'high' : 'medium';
        log('analyze', `${plane.slug} repair ${attempt}/${totalAttempts} (stepfun:${repairModel}, effort=${effort})`);
        const repairPrompt = `${DSL_SPEC}\n\nPREVIOUS plane.json:\n${JSON.stringify(lastSpec, null, 1)}\n\nVALIDATION ERROR:\n${lastError}\n\nFix the exact step coordinates, move point, or layer filters so every fold selects real paper, preserves edge lengths, and produces valid wings. Return ONLY the full corrected plane.json.`;
        spec = await callStepFunChat([{ role: 'user', content: repairPrompt }], { models: [repairModel, ...models], reasoningEffort: effort, timeoutSec: 180 });
      }
      spec.slug = plane.slug;
      spec.name = spec.name || plane.title;
      spec.type = spec.type || plane.type || 'Glider';
      lastSpec = spec;

      try {
        const model = buildModel(spec);
        const report = verifyModel(model);
        if (report.ok) {
          writeJSON(path.join(dir, 'plane.json'), spec);
          log('verified', plane.slug, JSON.stringify(report.stats));
          return { spec, model, report };
        }
        lastError = 'Geometric verification failed:\n' + report.errors.join('\n');
      } catch (err) {
        lastError = 'Model build failed:\n' + err.message;
      }
      log('repair', plane.slug, lastError.split('\n')[0]);
    }
    throw Error(`Failed to build valid geometry for ${plane.slug} after ${maxAttempts} attempts: ${lastError}`);
  }

  const history = [
    {
      role: 'user',
      parts: [
        { fileData: { fileUri: plane.video, mimeType: 'video/mp4' } },
        { text: userPrompt },
      ],
    },
  ];

  let uploaded = null;
  let lastError = null;
  let lastSpec = null;
  try {
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      let spec;
      if (attempt === 1 || !useOpenAIText()) {
        log('analyze', `${plane.slug} attempt ${attempt}/${maxAttempts} (${MODEL})`);
        try {
          spec = await callGemini(history);
        } catch (err) {
          if (attempt === 1 && !uploaded && /HTTP 403|PERMISSION_DENIED/.test(err.message)) {
            log('analyze', `${plane.slug} YouTube 403 -> falling back to yt-dlp + Gemini Files API`);
            uploaded = await uploadVideoViaYtDlp(plane.video, plane.slug);
            history[0].parts[0].fileData.fileUri = uploaded.fileUri;
            spec = await callGemini(history);
          } else {
            throw err;
          }
        }
      } else {
        const m = process.env.OPENAI_MODEL || 'glm-5.4';
        log('analyze', `${plane.slug} repair ${attempt}/${maxAttempts} (openai:${m})`);
        const repairPrompt = `${DSL_SPEC}\n\nPREVIOUS plane.json:\n${JSON.stringify(lastSpec, null, 1)}\n\nVALIDATION ERROR:\n${lastError}\n\nFix the exact step coordinates, move point, or layer filters so every fold selects real paper, preserves edge lengths, and produces valid wings. Return ONLY the full corrected plane.json.`;
        spec = await callOpenAI([{ role: 'user', content: repairPrompt }]);
      }
      spec.slug = plane.slug;
      spec.name = spec.name || plane.title;
      spec.type = spec.type || plane.type || 'Glider';
      lastSpec = spec;

      try {
        const model = buildModel(spec);
        const report = verifyModel(model);
        if (report.ok) {
          writeJSON(path.join(dir, 'plane.json'), spec);
          log('verified', plane.slug, JSON.stringify(report.stats));
          return { spec, model, report };
        }
        lastError = 'Geometric verification failed:\n' + report.errors.join('\n');
      } catch (err) {
        lastError = 'Model build failed:\n' + err.message;
      }

      log('repair', plane.slug, lastError.split('\n')[0]);
      history.push({ role: 'model', parts: [{ text: JSON.stringify(spec) }] });
      history.push({
        role: 'user',
        parts: [{
          text: `The JSON failed geometric validation:\n${lastError}\n\nFix the exact step coordinates, move point, or layer filters so every fold selects real paper, preserves edge lengths, and produces valid wings. Return the full corrected plane.json only.`,
        }],
      });
    }
    throw Error(`Failed to build valid geometry for ${plane.slug} after ${maxAttempts} attempts: ${lastError}`);
  } finally {
    if (uploaded?.fileName && process.env.GEMINI_API_KEY) {
      httpFetch(`https://generativelanguage.googleapis.com/v1beta/${uploaded.fileName}?key=${encodeURIComponent(process.env.GEMINI_API_KEY)}`, {
        method: 'DELETE',
        timeoutSec: 20,
      }).catch(() => {});
    }
  }
}

module.exports = { analyzePlane, callGemini, callOpenAI, callStepFunChat, callTextModel };
