'use strict';
// Stage 2: Generate a friendly, well-paced Chinese teaching script (lesson.json)
// from a verified plane.json and catalog metadata.
const path = require('path');
const { callTextModel } = require('./analyze');
const { readJSON, writeJSON, log } = require('../util');

async function generateScript(plane, dir, { index = 1 } = {}) {
  const spec = readJSON(path.join(dir, 'plane.json'));
  const stepSummary = spec.steps.map((s, i) => `${i + 1}. id="${s.id}", op="${s.op}"` + (s.dir ? `, dir=${s.dir}` : '') + (s.kind ? `, kind=${s.kind}` : '') + (s.of ? `, of=${s.of}` : '')).join('\n');

  const prompt = `
你是 FoldStudio 折纸飞行课的编导。请根据下面的纸飞机折纸步骤，生成一份自然、亲切、节奏舒缓的中文教学脚本（lesson.json）。

飞机信息：
- 英文名：${spec.name}
- 中文名：${spec.zhName || plane.title}
- 类型：${spec.type || plane.type || 'Glider'}
- 简介：${plane.description || ''}
- 纸张：${spec.paper[0]} × ${spec.paper[1]} mm

必须严格按顺序包含以下所有动作 ID（不能漏、不能改名、不能调换顺序）：
开头固定：hero（片头展示成品）、ready（准备纸张）
正文步骤：
${stepSummary}
结尾固定：glide（成品滑翔展示）

输出 JSON 结构如下：
{
  "name": "${spec.name}",
  "zhName": "${spec.zhName || '折纸飞机'}",
  "type": "${spec.type || plane.type || 'Glider'}",
  "index": ${index},
  "paper": ${JSON.stringify(spec.paper)},
  "chapters": [
    [
      "纸飞机",
      "${(spec.type || 'GLIDER').toUpperCase()}",
      [
        ["hero", 5.5, "拿张纸，咱们一起折。", [[0.2, "今天咱们来折这架飞得又远又稳的飞机。", 1.0], [0.35, "拿张纸，咱们一起动手。", 1.0]]]
      ]
    ],
    [
      "折出中线",
      "CENTER CREASE",
      [
        ["ready", 3.5, "A4 纸竖放，短边在上。", [[0.15, "先把纸竖着放，短边朝上。", 1.0]]],
        ["center", 5.2, "左右对折，压出中线。", [[0.18, "左边往右翻，对齐两条长边再压平。", 1.0]]],
        ["open", 4.5, "打开纸，找到中线。", [[0.2, "打开纸，中间这道折痕等下还要用。", 1.0]]]
      ]
    ]
  ]
}

要求：
1. chapters[0] 必须是片头章节，只包含 ["hero", ...]。
2. 把相关联的动作合理分组到 6~10 个章节里（例如 ready+center+open 归为"折出中线"，tl+tr 归为"折出机头"，wing1+flip+wing2 归为"折出机翼"，spread+glide 归为"展开试飞"）。
3. 每个动作元组为 [id, minSeconds, onScreenCaption, beats]：
   - onScreenCaption：简洁的操作要点（8~18个汉字），显示在画面左侧。
   - beats：口播分段数组 [[pauseSec, text, speed], ...]，语气像在桌边手把手教朋友折纸，口语自然、短句清晰，不要生硬书面语，不要出现英文字母缩写或括号。
   - minSeconds：给足视觉演示时间（一般 3.5~6.5 秒）。
4. 只输出纯 JSON，不要任何解释文字。
`.trim();

  const expectedIds = ['hero', 'ready', ...spec.steps.map(s => s.id), 'glide'];
  let lesson = null;
  let actualIds = [];
  let lastErr = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    log('script', spec.slug, attempt === 1 ? 'generating lesson.json' : 'retrying lesson.json');
    const req = attempt === 1
      ? prompt
      : `${prompt}\n\n上次生成的 JSON 校验失败：${lastErr}\n请严格只使用以下动作 ID（不得增删改名）：${expectedIds.join(', ')}`;
    lesson = await callTextModel(req);
    actualIds = [];
    for (const ch of lesson.chapters || []) {
      for (const row of ch[2] || []) {
        actualIds.push(row[0]);
        // Ensure every shot has non-empty narration text for TTS
        const beats = Array.isArray(row[3]) ? row[3].filter(b => b && String(b[1] || '').trim()) : [];
        if (!beats.length) row[3] = [[0.2, String(row[2] || '接着往下折。').trim(), 1.0]];
        else row[3] = beats;
      }
    }
    const missing = expectedIds.filter(id => !actualIds.includes(id));
    const unknown = actualIds.filter(id => !expectedIds.includes(id));
    if (!missing.length && !unknown.length) { lastErr = null; break; }
    lastErr = [
      missing.length ? 'missing step ids: ' + missing.join(', ') : '',
      unknown.length ? 'unknown step ids: ' + unknown.join(', ') : '',
    ].filter(Boolean).join('; ');
    log('script', spec.slug, 'validation failed:', lastErr);
  }
  if (lastErr) throw Error('Generated lesson.json ' + lastErr);

  writeJSON(path.join(dir, 'lesson.json'), lesson);
  log('script', spec.slug, `${lesson.chapters.length} chapters, ${actualIds.length} shots -> lesson.json`);
  return lesson;
}

module.exports = { generateScript };
