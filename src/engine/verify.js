'use strict';
// Geometric invariants checked on every plane model before rendering.
// Verifies:
//  1. Every polygon edge preserves its flat-sheet (u, v) length in 3D (isometry).
//  2. Total material area equals W * H on every sampled frame.
//  3. Final 3D model has a positive symmetric wingspan (when wings exist).
const { abs, hypot } = Math;

function verifyModel(model, { samplesPerStep = 6, tol = 1e-4 } = {}) {
  const expectedArea = model.W * model.H;
  let checkedFrames = 0;
  let checkedEdges = 0;
  const errors = [];

  const checkFrame = (label, faces) => {
    let area = 0;
    for (const f of faces) {
      const p = f.p;
      let fa = 0;
      for (let i = 0; i < p.length; i++) {
        const [x, y, z, u, v] = p[i];
        const [X, Y, Z, U, V] = p[(i + 1) % p.length];
        const len3 = hypot(x - X, y - Y, z - Z);
        const len2 = hypot(u - U, v - V);
        if (abs(len3 - len2) > tol) {
          errors.push(`${label}: edge stretch ${len3.toFixed(4)} != ${len2.toFixed(4)}`);
          if (errors.length >= 10) return;
        }
        checkedEdges++;
        fa += u * V - U * v;
      }
      area += abs(fa / 2);
    }
    if (abs(area - expectedArea) > 1e-2) {
      errors.push(`${label}: material area ${area.toFixed(3)} != ${expectedArea}`);
    }
    checkedFrames++;
  };

  checkFrame('ready', model.pose('ready', 0).faces);
  for (const st of model.steps) {
    for (let k = 0; k <= samplesPerStep; k++) {
      const u = k / samplesPerStep;
      checkFrame(`${st.id}@${u.toFixed(2)}`, model.pose(st.id, u).faces);
      if (errors.length >= 10) break;
    }
    if (errors.length >= 10) break;
  }
  checkFrame('glide', model.pose('glide', 1).faces);

  // Measure final bounding box & wingspan
  const pts = model.final.flatMap(f => f.p);
  const xs = pts.map(p => p[0]), ys = pts.map(p => p[1]), zs = pts.map(p => p[2]);
  const spanZ = Math.max(...zs) - Math.min(...zs);
  const lengthY = Math.max(...ys) - Math.min(...ys);
  const heightX = Math.max(...xs) - Math.min(...xs);
  if (model.hinges.length && spanZ < 10) {
    errors.push(`final wingspan too narrow (${spanZ.toFixed(1)} mm)`);
  }

  return {
    ok: errors.length === 0,
    errors,
    stats: {
      steps: model.steps.length,
      frames: checkedFrames,
      edges: checkedEdges,
      area: expectedArea,
      wingspan: Number(spanZ.toFixed(1)),
      length: Number(lengthY.toFixed(1)),
      height: Number(heightX.toFixed(1)),
    },
  };
}

module.exports = { verifyModel };
