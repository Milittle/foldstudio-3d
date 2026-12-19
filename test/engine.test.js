'use strict';
const assert = require('node:assert/strict');
const path = require('path');
const { buildModel } = require('../src/engine/fold');
const { verifyModel } = require('../src/engine/verify');
const { readJSON } = require('../src/util');

// 1. A-3 Afterburner (real generated spec fixture)
const afterburnerSpec = readJSON(path.join(__dirname, 'fixtures', 'a-3-afterburner.json'));
const afterburner = buildModel(afterburnerSpec);
const afterburnerReport = verifyModel(afterburner, { samplesPerStep: 10 });
assert.ok(afterburnerReport.ok, 'A-3 Afterburner failed verification: ' + afterburnerReport.errors.join('; '));
console.log('PASS a-3-afterburner:', afterburnerReport.stats);

// 2. Classic Dart (verifies multi-fold + wing without reverse fold)
const dartSpec = {
  slug: 'classic-dart',
  name: 'Classic Dart',
  paper: [210, 297],
  vars: { k: 'h * 0.41421356' },
  steps: [
    { id: 'center', op: 'fold', line: [[0, 0], [0, 'H']], move: ['-h', 'H/2'], dir: 'valley' },
    { id: 'open', op: 'unfold', of: 'center' },
    { id: 'tl', op: 'fold', line: [[0, 0], ['-h', 'h']], move: ['-h', 0], dir: 'valley' },
    { id: 'tr', op: 'fold', line: [[0, 0], ['h', 'h']], move: ['h', 0], dir: 'valley' },
    { id: 'nl', op: 'fold', line: [[0, 0], ['-h', 'h/0.41421356']], move: ['-h', 'h'], dir: 'valley' },
    { id: 'nr', op: 'fold', line: [[0, 0], ['h', 'h/0.41421356']], move: ['h', 'h'], dir: 'valley' },
    { id: 'body', op: 'half', line: [[0, 0], [0, 'H']], move: ['-h', 'H - 20'], dir: 'mountain' },
    { id: 'wing1', op: 'wing', line: [[22, 0], [22, 'H']], move: ['h', 'H - 20'], side: 'near', angle: 180, final: 88 },
    { id: 'flip', op: 'flip' },
    { id: 'wing2', op: 'wing', of: 'wing1', side: 'near', angle: 180 },
    { id: 'spread', op: 'spread' },
  ],
};
const dart = buildModel(dartSpec);
const dartReport = verifyModel(dart, { samplesPerStep: 10 });
assert.ok(dartReport.ok, 'Dart failed verification: ' + dartReport.errors.join('; '));
console.log('PASS classic-dart:', dartReport.stats);
