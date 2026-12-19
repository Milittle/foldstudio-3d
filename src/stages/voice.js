'use strict';
// Stage 3: Synthesize per-shot Mandarin narration WAVs (24 kHz, 16-bit mono PCM).
// Providers:
//   - stepfun (recommended for Chinese): StepAudio 3 TTS via Step Plan or standard endpoint
//   - gemini  (zero-config fallback):    gemini-3.8-flash-tts via GEMINI_API_KEY
//   - auto: uses stepfun if STEPFUN_API_KEY is set, otherwise gemini.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { readJSON, writeJSON, log, httpFetch } = require('../util');

const SAMPLE_RATE = 24000;
const DEFAULT_STYLE = '用亲切、自然、耐心的语气，像在桌边手把手教朋友折纸，吐字清晰，节奏从容';

// Parse PCM samples (Int16Array) from a standard RIFF WAV buffer.
function parseWav(buf) {
  if (buf.toString('ascii', 0, 4) !== 'RIFF') throw Error('Expected WAV response');
  let offset = 12, rate = SAMPLE_RATE, channels = 1, bits = 16;
  while (offset + 8 <= buf.length) {
    const id = buf.toString('ascii', offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    if (id === 'fmt ') {
      channels = buf.readUInt16LE(offset + 10);
      rate = buf.readUInt32LE(offset + 12);
      bits = buf.readUInt16LE(offset + 22);
    } else if (id === 'data') {
      const pcm = buf.subarray(offset + 8, offset + 8 + size);
      if (bits !== 16) throw Error('Unsupported WAV bit depth: ' + bits);
      const total = Math.floor(pcm.length / (2 * channels));
      const mono = new Float32Array(total);
      for (let i = 0; i < total; i++) {
        let sum = 0;
        for (let c = 0; c < channels; c++) sum += pcm.readInt16LE((i * channels + c) * 2) / 32768;
        mono[i] = sum / channels;
      }
      return { samples: mono, rate };
    }
    offset += 8 + size + (size % 2);
  }
  throw Error('WAV missing data chunk');
}

// Trim leading/trailing near-silence and normalize peak level.
function polish(samples, rate) {
  let start = 0, end = samples.length - 1;
  while (start < end && Math.abs(samples[start]) < 0.008) start++;
  while (end > start && Math.abs(samples[end]) < 0.008) end--;
  const padL = Math.round(rate * 0.05), padR = Math.round(rate * 0.09);
  const sliced = samples.subarray(Math.max(0, start - padL), Math.min(samples.length, end + padR));
  let peak = 0.05;
  for (let i = 0; i < sliced.length; i++) { const a = Math.abs(sliced[i]); if (a > peak) peak = a; }
  const out = new Float32Array(sliced.length);
  const gain = 0.82 / peak;
  for (let i = 0; i < sliced.length; i++) out[i] = Math.max(-1, Math.min(1, sliced[i] * gain));
  return out;
}

function writeWav(file, samples, rate = SAMPLE_RATE) {
  const dataLen = samples.length * 2;
  const buf = Buffer.alloc(44 + dataLen);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataLen, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(rate, 24);
  buf.writeUInt32LE(rate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataLen, 40);
  for (let i = 0; i < samples.length; i++) {
    const v = Math.max(-1, Math.min(1, samples[i]));
    buf.writeInt16LE(Math.round(v * 32767), 44 + i * 2);
  }
  fs.writeFileSync(file, buf);
}

// ---------- Provider 1: StepFun StepAudio 3 TTS ----------
async function synthStepFun(text, { speed = 1.0, voice, model, style }) {
  const key = process.env.STEPFUN_API_KEY;
  if (!key) throw Error('STEPFUN_API_KEY is not set');
  const usePlan = process.env.STEPFUN_USE_STEP_PLAN !== '0';
  const endpoint = process.env.STEPFUN_TTS_URL || (usePlan
    ? 'https://api.stepfun.com/step_plan/v1/audio/speech'
    : 'https://api.stepfun.com/v1/audio/speech');
  const body = {
    model: model || process.env.STEPFUN_TTS_MODEL || (usePlan ? 'stepaudio-2.5-tts' : 'stepaudio-3-tts'),
    input: text,
    voice: voice || process.env.STEPFUN_VOICE || 'wenrounvsheng',
    response_format: 'wav',
    sample_rate: SAMPLE_RATE,
    speed: Math.max(0.5, Math.min(2.0, speed)),
    text_normalization: 'enhanced',
    instruction: style || process.env.STEPFUN_STYLE || DEFAULT_STYLE,
  };
  const res = await httpFetch(endpoint, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const errText = res.text();
    throw Error(`StepFun TTS HTTP ${res.status}: ${errText.slice(0, 300)}`);
  }
  return parseWav(res.buffer);
}

// ---------- Provider 2: Gemini 3.8 Flash TTS ----------
async function synthGemini(text, { voice, model }) {
  const key = process.env.GEMINI_API_KEY;
  if (!key) throw Error('GEMINI_API_KEY is not set');
  const m = model || process.env.GEMINI_TTS_MODEL || 'gemini-3.8-flash-tts';
  const v = voice || process.env.GEMINI_VOICE || 'Kore';
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent`;
  const res = await httpFetch(url, {
    method: 'POST',
    headers: { 'x-goog-api-key': key, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ parts: [{ text }] }],
      generationConfig: {
        responseModalities: ['AUDIO'],
        speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: v } } },
      },
    }),
  });
  const data = res.json();
  if (!res.ok || data.error) throw Error(`Gemini TTS HTTP ${res.status}: ` + JSON.stringify(data.error || data).slice(0, 300));
  const part = data.candidates?.[0]?.content?.parts?.find(p => p.inlineData?.data);
  if (!part) throw Error('Gemini TTS returned no audio');
  return parseWav(Buffer.from(part.inlineData.data, 'base64'));
}

async function withRetry(fn, tries = 5) {
  for (let i = 1; i <= tries; i++) {
    try { return await fn(); } catch (err) {
      if (i === tries) throw err;
      const isRate = /429|quota|rate/i.test(err.message);
      const wait = isRate ? 15000 * i : 2000 * i;
      log('tts retry', `${i}/${tries - 1}`, err.message.slice(0, 100), `(wait ${Math.round(wait / 1000)}s)`);
      await new Promise(r => setTimeout(r, wait));
    }
  }
}

function resolveProvider(requested) {
  if (requested && requested !== 'auto') return requested;
  if (process.env.STEPFUN_API_KEY) return 'stepfun';
  if (process.env.GEMINI_API_KEY) return 'gemini';
  throw Error('Set STEPFUN_API_KEY or GEMINI_API_KEY for TTS');
}

async function synthesizeLesson(dir, { provider = 'auto', voice, model, style, force = false, only = [] } = {}) {
  const chosen = resolveProvider(provider);
  const lesson = readJSON(path.join(dir, 'lesson.json'));
  const clipsDir = path.join(dir, 'clips');
  fs.mkdirSync(clipsDir, { recursive: true });
  const manifestPath = path.join(clipsDir, '.manifest.json');
  const manifest = readJSON(manifestPath, {});

  const rows = lesson.chapters.flatMap(ch => ch[2]);
  log('voice', `provider=${chosen}`, `shots=${rows.length}`, voice ? `voice=${voice}` : '');

  const effectiveStyle = style || process.env.STEPFUN_STYLE || DEFAULT_STYLE;
  for (const [act, dur, sub, beats = []] of rows) {
    if (only.length && !only.includes(act)) continue;
    const effectiveBeats = beats.length ? beats : [[0.15, sub, 1.0]];
    const hash = crypto.createHash('sha1')
      .update(JSON.stringify({ chosen, voice: voice || process.env.STEPFUN_VOICE || '', model: model || process.env.STEPFUN_TTS_MODEL || '', style: effectiveStyle, effectiveBeats }))
      .digest('hex').slice(0, 12);
    const wavFile = path.join(clipsDir, act + '.wav');
    if (!force && fs.existsSync(wavFile) && manifest[act] === hash) {
      log('voice', act, '(cached)');
      continue;
    }

    const parts = [];
    let rate = SAMPLE_RATE;
    if (chosen === 'gemini') {
      // Combine all beats in one request for natural prosody & lower RPM usage.
      const leadPause = effectiveBeats[0][0] || 0.15;
      const fullText = effectiveBeats.map(b => b[1]).join(' ');
      const res = await withRetry(() => synthGemini(fullText, { voice, model }));
      rate = res.rate;
      parts.push(new Float32Array(Math.round(leadPause * rate)));
      parts.push(polish(res.samples, rate));
      await new Promise(r => setTimeout(r, 1200));
    } else {
      for (const [pause, text, speed = 1.0] of effectiveBeats) {
        const res = await withRetry(() => synthStepFun(text, { speed, voice, model, style }));
        rate = res.rate;
        parts.push(new Float32Array(Math.round(pause * rate)));
        parts.push(polish(res.samples, rate));
      }
    }
    const totalLen = parts.reduce((s, a) => s + a.length, 0);
    const merged = new Float32Array(totalLen);
    let pos = 0;
    for (const a of parts) { merged.set(a, pos); pos += a.length; }
    writeWav(wavFile, merged, rate);
    manifest[act] = hash;
    writeJSON(manifestPath, manifest);
    log('voice', act, (totalLen / rate).toFixed(2) + 's', `(min ${dur}s)`);
  }
  return { provider: chosen, count: rows.length };
}

module.exports = { synthesizeLesson, resolveProvider };
