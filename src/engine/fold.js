'use strict';
/*
 Generic paper-plane fold engine.

 A plane is described declaratively (plane.json). Coordinates are millimetres in
 the frame of the sheet as the viewer sees it: origin at the middle of the top
 edge, +x right, +y down toward the tail, +z toward the viewer. The sheet spans
 x in [-h, h], y in [0, H] with h = W/2.

 Every vertex is [x, y, z, u, v]; u,v are the material coordinates of the flat
 sheet and never change, so each frame can be checked for isometry.

 Three stages:
   flat   fold / unfold / flip / turn / show  -> stacked 2D state, layer order = array order
   half   fold in half along the spine          -> two halves (s = +1 near, -1 far)
   3d     reverse (inside|outside) / wing / spread -> rigid panels in 3D

 Step ops (see docs/plane-spec.md):
   {id, op:"fold",    line:[P,Q], move:P, dir:"valley"|"mountain", only?, except?}
   {id, op:"unfold",  of:"<fold id>"}            undo the most recent geometric fold
   {id, op:"flip"}                                turn the paper over left-right
   {id, op:"turn",    angle:180}                  rotate in the table plane
   {id, op:"show",    marks:[...]}                emphasis shot, no geometry change
   {id, op:"half",    line?:[P,Q], move:P, dir:"mountain"|"valley"}
   {id, op:"reverse", line:[P,Q], move:P, kind:"inside"|"outside"}
   {id, op:"wing",    line:[P,Q], move:P, side:"near"|"far"|"both", angle?:180, final:deg, dir?}
   {id, op:"spread",  angles?:{wingId:deg}}
 Points are [x,y] where each coordinate is a number or an expression string
 over W, H, h and the plane's vars, e.g. ["a", "h+a"].
*/

const PI = Math.PI, { sin, cos, abs, hypot } = Math;
const EPS = 1e-7;
const clamp = x => Math.max(0, Math.min(1, x));
const ease = x => 0.5 - 0.5 * cos(PI * clamp(x));
const mix = (a, b, u) => a + (b - a) * u;
const phase = (u, start = 0.22, end = 0.81) => ease((u - start) / (end - start));

class ModelError extends Error {
  constructor(step, msg) { super((step ? `step "${step}": ` : '') + msg); this.step = step; }
}

// ---------- expressions ----------
function makeEvaluator(spec) {
  const [W, H] = spec.paper;
  const scope = { W, H, h: W / 2 };
  const fnNames = ['sqrt', 'sin', 'cos', 'tan', 'atan', 'atan2', 'abs', 'min', 'max', 'hypot', 'PI'];
  const evalExpr = (expr, where) => {
    if (typeof expr === 'number') return expr;
    if (typeof expr !== 'string' || !/^[\w\s+\-*/().,]*$/.test(expr)) throw new ModelError(where, 'bad expression ' + JSON.stringify(expr));
    const names = Object.keys(scope);
    // eslint-disable-next-line no-new-func
    const fn = Function(...names, ...fnNames, '"use strict";return (' + expr + ');');
    const v = fn(...names.map(k => scope[k]), ...fnNames.map(k => k === 'PI' ? PI : Math[k]));
    if (!Number.isFinite(v)) throw new ModelError(where, `expression "${expr}" is not finite`);
    return v;
  };
  for (const [k, v] of Object.entries(spec.vars || {})) scope[k] = evalExpr(v, 'vars.' + k);
  const pt = (p, where) => {
    if (typeof p === 'string') {
      if (!spec.points || !(p in spec.points)) throw new ModelError(where, 'unknown point ' + p);
      p = spec.points[p];
    }
    if (!Array.isArray(p) || p.length < 2) throw new ModelError(where, 'bad point ' + JSON.stringify(p));
    return [evalExpr(p[0], where), evalExpr(p[1], where)];
  };
  return { scope, evalExpr, pt };
}

// ---------- geometry primitives ----------
const point = (x, y) => [x, y, 0, x, y];

// Signed distance of p from the directed line A->B (positive on the left).
function offsetOf(p, A, B) {
  const dx = B[0] - A[0], dy = B[1] - A[1], len = hypot(dx, dy);
  return (dx * (p[1] - A[1]) - dy * (p[0] - A[0])) / len;
}

// Split face f by line A->B; returns [rest, flap] where flap is on side dir*offset >= 0.
function cut(f, A, B, dir) {
  const pts = f.p, inside = [], outside = [];
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i], q = pts[(i + 1) % pts.length];
    const u = dir * offsetOf(p, A, B), v = dir * offsetOf(q, A, B);
    if (u >= -EPS) inside.push(p);
    if (u <= EPS) outside.push(p);
    if ((u > EPS && v < -EPS) || (u < -EPS && v > EPS)) {
      const r = p.map((k, j) => mix(k, q[j], u / (u - v)));
      inside.push(r); outside.push(r);
    }
  }
  const keep = ps => ps.length >= 3 && abs(polyArea(ps)) > 1e-6 ? { ...f, p: ps, tags: { ...f.tags } } : null;
  return [keep(outside), keep(inside)];
}
function polyArea(ps, ix = 3, iy = 4) {
  let a = 0;
  for (let i = 0; i < ps.length; i++) { const p = ps[i], q = ps[(i + 1) % ps.length]; a += p[ix] * q[iy] - q[ix] * p[iy]; }
  return a / 2;
}
const mapFace = (f, fn) => ({ ...f, p: f.p.map(p => [...fn(p), p[3], p[4]]) });

// Rotate a 3D point about the axis through A,B (in the z=0 plane). Positive angles
// lift points on the left of A->B toward +z.
function turn(p, A, B, angle) {
  const dx = B[0] - A[0], dy = B[1] - A[1], len = hypot(dx, dy), nx = -dy / len, ny = dx / len;
  const off = nx * (p[0] - A[0]) + ny * (p[1] - A[1]);
  const delta = off * (cos(angle) - 1) - p[2] * sin(angle);
  return [p[0] + nx * delta, p[1] + ny * delta, off * sin(angle) + p[2] * cos(angle)];
}

const hasAll = (f, tags = []) => tags.every(t => f.tags[t]);
const hasAny = (f, tags = []) => tags.some(t => f.tags[t]);

// ---------- model builder ----------
function buildModel(spec) {
  if (!spec || !Array.isArray(spec.paper) || !Array.isArray(spec.steps)) throw new ModelError(null, 'spec needs paper and steps');
  const [W, H] = spec.paper, h = W / 2;
  const ev = makeEvaluator(spec);
  const sheet = [{ p: [point(-h, 0), point(h, 0), point(h, H), point(-h, H)], side: 1, tags: {} }];
  const steps = [];
  const byId = {};
  let state = sheet;               // current flat state (stage flat/half)
  let stage = 'flat';
  let half = null;                 // {id, A, B, sMoved, ds}
  let history = [];                // stack of {id, before} for unfold
  let creases = [];                // [{A,B,id}] shown as faint dashed lines
  let rest = null, hinges = [], angles = null, view = 1; // 3d stage
  const halfSign = f => (f.tags[half.id] ? half.sMoved : -half.sMoved);

  const add = (s, extra) => {
    const st = { id: s.id, op: s.op, spec: s, stage, creases: creases.slice(), ...extra };
    steps.push(st); byId[s.id] = st; return st;
  };
  const moveSign = (s, A, B) => {
    const M = ev.pt(s.move, s.id), o = offsetOf(M, A, B);
    if (abs(o) < 1e-6) throw new ModelError(s.id, 'move point lies on the fold line');
    return Math.sign(o);
  };
  const line = s => {
    if (!Array.isArray(s.line) || s.line.length !== 2) throw new ModelError(s.id, 'line must be [P,Q]');
    const A = ev.pt(s.line[0], s.id), B = ev.pt(s.line[1], s.id);
    if (hypot(B[0] - A[0], B[1] - A[1]) < 1e-6) throw new ModelError(s.id, 'line endpoints coincide');
    return [A, B];
  };

  // Generic flat fold of the stacked state.
  function flatFold(s, input, A, B, dir, front, filter) {
    const fixed = [], flap = [];
    for (const f of input) {
      const [stay, move] = filter(f) ? cut(f, A, B, dir) : [f, null];
      if (stay) fixed.push(stay);
      if (move) flap.push({ ...move, tags: { ...move.tags, [s.id]: true } });
    }
    if (!flap.length || !fixed.length) {
      const elig = input.filter(filter);
      let info = 'no eligible faces';
      if (elig.length) {
        let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
        for (const f of elig) for (const p of f.p) {
          if (p[0] < x0) x0 = p[0]; if (p[0] > x1) x1 = p[0];
          if (p[1] < y0) y0 = p[1]; if (p[1] > y1) y1 = p[1];
        }
        info = `eligible paper bounds x=[${x0.toFixed(1)}..${x1.toFixed(1)}], y=[${y0.toFixed(1)}..${y1.toFixed(1)}]`;
      }
      const msg = !flap.length
        ? 'fold selects no paper (check line, move point and layer filter)'
        : 'fold moves all the paper; the move point is on the wrong side';
      throw new ModelError(s.id, `${msg} (line=[${A.map(n => n.toFixed(1))}]->[${B.map(n => n.toFixed(1))}], ${info})`);
    }
    const sample = fraction => {
      const angle = dir * front * PI * fraction;
      let part = flap.map(f => ({ ...mapFace(f, p => turn(p, A, B, angle)), motion: front, side: f.side * (fraction > 0.5 ? -1 : 1) }));
      if (fraction > 0.5) part.reverse();
      return front === 1 ? [...fixed, ...part] : [...part, ...fixed];
    };
    const after = sample(1).map(({ motion, ...f }) => ({ ...f, p: f.p.map(p => [p[0], p[1], 0, p[3], p[4]]) }));
    return { sample, after, A, B, flap };
  }

  for (const s of spec.steps) {
    if (!s.id || byId[s.id]) throw new ModelError(s.id, 'every step needs a unique id');
    if (['hero', 'ready', 'glide'].includes(s.id)) throw new ModelError(s.id, 'reserved step id');
    const before = state;
    switch (s.op) {
      case 'fold': case 'half': {
        if (stage === '3d') throw new ModelError(s.id, 'flat folds must come before reverse/wing folds');
        if (s.op === 'half' && half) throw new ModelError(s.id, 'only one fold-in-half is allowed');
        let [A, B] = s.op === 'half' && !s.line ? [[0, 0], [0, H]] : line(s);
        const dir = moveSign(s, A, B);
        const front = (s.dir || (s.op === 'half' ? 'mountain' : 'valley')) === 'mountain' ? -1 : 1;
        const filter = f => hasAll(f, s.only) && !hasAny(f, s.except);
        const r = flatFold(s, state, A, B, dir, front, filter);
        if (s.op === 'half') {
          half = { id: s.id, A, B, sMoved: front, ds: dir };
          stage = 'half';
        }
        add(s, { before, after: r.after, A, B, sample: u => ({ faces: r.sample(phase(u)), mode: 'flat' }), motion: true });
        history.push({ id: s.id, before, A, B });
        state = r.after;
        break;
      }
      case 'unfold': {
        if (stage === '3d') throw new ModelError(s.id, 'cannot unfold in the 3D stage');
        const last = history.at(-1);
        if (!last || (s.of && last.id !== s.of)) throw new ModelError(s.id, 'unfold must undo the most recent fold' + (last ? ` ("${last.id}")` : ''));
        if (half && last.id === half.id) { half = null; stage = 'flat'; }
        history.pop();
        const folded = byId[last.id];
        creases.push({ A: last.A, B: last.B, id: last.id });
        add(s, { before, after: last.before, A: last.A, B: last.B, of: last.id, sample: u => ({ faces: folded.sample(1 - u).faces, mode: 'flat' }), motion: true });
        state = last.before;
        break;
      }
      case 'flip': {
        if (stage === '3d') {
          // Turning the finished plane over only moves the camera.
          view = -view;
          const snap = rest3d(angles);
          add(s, { before: snap, after: snap, sample: () => ({ faces: snap, mode: '3d' }), view, camera: 'flip' });
          break;
        }
        const after = state.slice().reverse().map(f => ({ ...mapFace(f, p => [-p[0], p[1], -p[2]]), side: -f.side }));
        const sample = u => {
          const t = phase(u, 0.15, 0.85), ang = PI * t;
          if (t >= 1) return { faces: after, mode: 'flat' };
          let faces = state.map(f => ({ ...mapFace(f, ([x, y, z]) => [x * cos(ang) - z * sin(ang), y, x * sin(ang) + z * cos(ang)]), side: f.side * (t > 0.5 ? -1 : 1) }));
          if (t > 0.5) faces = faces.reverse();
          return { faces, mode: 'flat' };
        };
        if (half) { half = { ...half, A: [-half.A[0], half.A[1]], B: [-half.B[0], half.B[1]], ds: -half.ds }; }
        creases = creases.map(c => ({ ...c, A: [-c.A[0], c.A[1]], B: [-c.B[0], c.B[1]] }));
        add(s, { before, after, sample, motion: true });
        history.push({ id: s.id, before, flip: true });
        state = after;
        break;
      }
      case 'turn': {
        if (stage === '3d') throw new ModelError(s.id, 'turn is only for the flat stage');
        const deg = ev.evalExpr(s.angle ?? 180, s.id), ang = deg * PI / 180;
        const pts = state.flatMap(f => f.p), cx = (Math.min(...pts.map(p => p[0])) + Math.max(...pts.map(p => p[0]))) / 2;
        const cy = (Math.min(...pts.map(p => p[1])) + Math.max(...pts.map(p => p[1]))) / 2;
        const rot = a => ([x, y, z]) => [cx + (x - cx) * cos(a) - (y - cy) * sin(a), cy + (x - cx) * sin(a) + (y - cy) * cos(a), z];
        const after = state.map(f => mapFace(f, rot(ang)));
        const rp = ([x, y]) => rot(ang)([x, y, 0]).slice(0, 2);
        if (half) half = { ...half, A: rp(half.A), B: rp(half.B) };
        creases = creases.map(c => ({ ...c, A: rp(c.A), B: rp(c.B) }));
        add(s, { before, after, sample: u => ({ faces: state === after ? after : before.map(f => mapFace(f, rot(ang * phase(u, 0.15, 0.85)))), mode: 'flat' }), motion: true });
        history.push({ id: s.id, before, turn: true });
        state = after;
        break;
      }
      case 'show': {
        const snap = stage === '3d' ? rest3d(angles) : state;
        add(s, { before: snap, after: snap, sample: () => ({ faces: snap, mode: stage === '3d' ? '3d' : 'flat' }), marks: s.marks || [] });
        break;
      }
      case 'reverse': {
        if (!half) throw new ModelError(s.id, 'reverse folds need the plane folded in half first');
        if (hinges.length) throw new ModelError(s.id, 'reverse folds must come before wing folds');
        stage = '3d';
        const [A, B] = line(s);
        const dm = moveSign(s, A, B);
        const inside = (s.kind || 'inside') !== 'outside';
        const split = [];
        for (const f of state) {
          const [stay, mv] = cut(f, A, B, dm);
          if (stay) split.push({ ...stay, flap: false });
          if (mv) split.push({ ...mv, flap: true, tags: { ...mv.tags, [s.id]: true } });
        }
        if (!split.some(f => f.flap)) throw new ModelError(s.id, 'reverse fold selects no paper');
        if (!split.some(f => !f.flap)) throw new ModelError(s.id, 'reverse fold moves all the paper');
        const sOf = f => halfSign(f);
        // Spine axis, oriented so the closed body lies on its left (ds > 0).
        const S1 = half.A, S2 = half.B, bodySide = Math.sign(offsetOf(centroid(split), S1, S2)) || 1;
        const open = (p, s0, th) => turn(p, S1, S2, s0 * bodySide * th);
        const fold = (p, s0, psi) => turn(p, A, B, (inside ? -1 : 1) * s0 * dm * psi);
        // A point on the spine inside the flap; its image must stay in the symmetry plane.
        const S = intersect(A, B, S1, S2);
        let E = null;
        if (S) {
          const len = hypot(S2[0] - S1[0], S2[1] - S1[1]), ex = (S2[0] - S1[0]) / len, ey = (S2[1] - S1[1]) / len;
          for (const k of [1, -1]) { const q = [S[0] + k * ex * 20, S[1] + k * ey * 20]; if (Math.sign(offsetOf(q, A, B)) === dm) E = [q[0], q[1], 0]; }
        }
        const coupled = psi => {
          if (!E || !inside) return 0;
          const z = th => open(fold(E, 1, psi), 1, th)[2];
          let lo = 0, hi = PI / 2, zlo = z(lo), zhi = z(hi);
          if (Math.sign(zlo) === Math.sign(zhi)) return abs(zlo) < abs(zhi) ? lo : hi;
          for (let i = 0; i < 50; i++) { const m = (lo + hi) / 2, zm = z(m); if (Math.sign(zm) === Math.sign(zlo)) { lo = m; zlo = zm; } else hi = m; }
          return (lo + hi) / 2;
        };
        const order = f => {
          const s0 = sOf(f);
          if (!f.flap) return s0 * 2;
          return inside ? s0 * 1 : s0 * 3;
        };
        const poseAt = (th, psi, done) => {
          const faces = split.map((f, i) => {
            const s0 = sOf(f);
            const g = mapFace(f, p => open(f.flap ? fold(p, s0, psi) : p, s0, th));
            const up = upVector(f.flap ? (p => open(fold(p, s0, psi), s0, th)) : (p => open(p, s0, th)), f);
            return { ...g, side: f.flap && psi > PI / 2 ? -f.side : f.side, half: s0, panel: (s0 > 0 ? 'p' : 'n') + (f.flap ? 'F' : 'B'), up, rank: i, nose: f.flap };
          });
          if (done) {
            // Flat closed result: stable sort by layer group, reversing each flap stack.
            const groups = {};
            faces.forEach(f => (groups[order(f)] ||= []).push(f));
            return Object.keys(groups).map(Number).sort((a, b) => a - b).flatMap(k => (k % 2 ? groups[k].reverse() : groups[k]));
          }
          return faces;
        };
        const after = poseAt(0, PI, true).map(f => ({ ...f, p: f.p.map(p => [p[0], p[1], 0, p[3], p[4]]) }));
        const sample = u => {
          if (u >= 1) return { faces: after, mode: 'flat' };
          let th, psi;
          if (inside) {
            const a = phase(u, 0.1, 0.35), b = phase(u, 0.38, 0.88), c = phase(u, 0.88, 0.97);
            psi = PI * b;
            th = b > 0 ? coupled(psi) : (PI / 2) * a;
            th *= 1 - c;
          } else { th = 0; psi = PI * phase(u, 0.15, 0.9); }
          return { faces: poseAt(th, psi, false), mode: '3d' };
        };
        add(s, { before, after, A, B, sample, motion: true, inside });
        state = after;
        break;
      }
      case 'wing': {
        if (!half) throw new ModelError(s.id, 'wing folds need the plane folded in half first');
        if (!rest) {
          stage = '3d';
          rest = state.map((f, i) => ({ ...f, chain: [], half: halfSign(f), rank: i }));
          angles = {};
        }
        let hinge;
        if (s.of) {
          hinge = hinges.find(hg => hg.id === s.of);
          if (!hinge) throw new ModelError(s.id, 'unknown wing hinge ' + s.of);
        } else {
          const [A, B] = line(s);
          const dm = moveSign(s, A, B);
          const M = ev.pt(s.move, s.id);
          // Parent hinge: the latest hinge whose flap contains the move point.
          let parent = null;
          for (const hg of hinges.slice().reverse()) {
            if (Math.sign(offsetOf(M, hg.A, hg.B)) === hg.dm) { parent = hg; break; }
          }
          const next = [];
          let moved = 0;
          for (const f of rest) {
            const eligible = (parent ? f.chain.at(-1) === parent.id : true) && hasAll(f, s.only) && !hasAny(f, s.except);
            if (!eligible) { next.push(f); continue; }
            const [stay, mv] = cut(f, A, B, dm);
            if (stay) next.push(stay);
            if (mv) { next.push({ ...mv, chain: [...f.chain, s.id], tags: { ...mv.tags, [s.id]: true } }); moved++; }
          }
          if (!moved) {
            const elig = rest.filter(f => (parent ? f.chain.at(-1) === parent.id : true) && hasAll(f, s.only) && !hasAny(f, s.except));
            let info = 'no eligible faces';
            if (elig.length) {
              let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
              for (const f of elig) for (const p of f.p) {
                if (p[0] < x0) x0 = p[0]; if (p[0] > x1) x1 = p[0];
                if (p[1] < y0) y0 = p[1]; if (p[1] > y1) y1 = p[1];
              }
              info = `eligible paper bounds x=[${x0.toFixed(1)}..${x1.toFixed(1)}], y=[${y0.toFixed(1)}..${y1.toFixed(1)}]`;
            }
            throw new ModelError(s.id, `wing fold selects no paper (line=[${A.map(n => n.toFixed(1))}]->[${B.map(n => n.toFixed(1))}], move=[${M.map(n => n.toFixed(1))}], parent=${parent ? parent.id : 'none'}, ${info})`);
          }
          rest = next.map((f, i) => ({ ...f, rank: i }));
          const valley = (s.dir || 'valley') !== 'mountain';
          hinge = { id: s.id, A, B, dm, sign: valley ? 1 : -1, parent: parent && parent.id, final: ev.evalExpr(s.final ?? (parent ? 90 : 85), s.id) * PI / 180 };
          hinges.push(hinge);
        }
        const target = ev.evalExpr(s.angle ?? 180, s.id) * PI / 180;
        const sides = s.side === 'both' ? [1, -1] : [s.side === 'far' ? -view : view];
        const from = { ...angles };
        for (const hg of hinges) from[hg.id] ||= [0, 0];
        const to = { ...from, [hinge.id]: [...from[hinge.id]] };
        for (const sd of sides) to[hinge.id][sd > 0 ? 0 : 1] = target;
        angles = to;
        const snap = rest3d(to);
        add(s, {
          before: rest3d(from), after: snap, A: hinge.A, B: hinge.B, hingeId: hinge.id, motion: true, sides, view,
          sample: u => ({ faces: rest3d(lerpAngles(from, to, phase(u))), mode: '3d' }),
        });
        break;
      }
      case 'spread': {
        if (!hinges.length) throw new ModelError(s.id, 'spread needs wing folds');
        const from = { ...angles }, to = {};
        for (const hg of hinges) {
          const deg = s.angles && s.angles[hg.id] !== undefined ? ev.evalExpr(s.angles[hg.id], s.id) * PI / 180 : hg.final;
          to[hg.id] = [deg, deg];
        }
        angles = to;
        add(s, { before: rest3d(from), after: rest3d(to), motion: true, sample: u => ({ faces: rest3d(lerpAngles(from, to, phase(u, 0.1, 0.9))), mode: '3d' }), fly: true });
        break;
      }
      default: throw new ModelError(s.id, 'unknown op ' + s.op);
    }
  }

  // Pose of the 3D stage for a map hingeId -> [angle for s=+1, angle for s=-1].
  function rest3d(ang) {
    if (!rest) return state;
    const hingeById = Object.fromEntries(hinges.map(hg => [hg.id, hg]));
    const eps = 0.35;
    return rest.map(f => {
      const s0 = f.half;
      const chain = f.chain;
      const tf = p => {
        let q = [p[0], p[1], p[2] || 0];
        for (let k = chain.length - 1; k >= 0; k--) {
          const hg = hingeById[chain[k]], a = (ang && ang[hg.id] ? ang[hg.id][s0 > 0 ? 0 : 1] : 0);
          q = turn(q, hg.A, hg.B, hg.sign * hg.dm * s0 * a);
        }
        return q;
      };
      // Separate coincident layers slightly so depth sorting is stable.
      const lift = s0 * eps * (0.5 + chain.length);
      const g = mapFace(f, p => { const q = tf(p); return [q[0], q[1], q[2] + lift * (chain.length ? flatness(ang, chain, s0) : 1)]; });
      const leaf = chain.at(-1), a = leaf && ang && ang[leaf] ? ang[leaf][s0 > 0 ? 0 : 1] : 0;
      return { ...g, half: s0, panel: (s0 > 0 ? 'p' : 'n') + chain.join('/'), up: upVector(tf, f), rank: f.rank, wing: !!chain.length, depthLevel: chain.length, side: f.side * (oddFlip(ang, chain, s0) ? -1 : 1), wt: a };
    });
  }
  function flatness(ang, chain, s0) {
    // 1 when the flap lies folded flat on the body, fading as it opens.
    const a = ang && ang[chain.at(-1)] ? ang[chain.at(-1)][s0 > 0 ? 0 : 1] : 0;
    return 1 + 2 * Math.max(0, -cos(a));
  }
  function oddFlip(ang, chain, s0) {
    let n = 0;
    for (const id of chain) { const a = ang && ang[id] ? ang[id][s0 > 0 ? 0 : 1] : 0; if (a > PI / 2) n++; }
    return n % 2 === 1;
  }

  const finalFaces = rest ? rest3d(angles) : state;
  const model = {
    spec, W, H, h, scope: ev.scope, pt: ev.pt, steps, byId, hinges, half,
    sheet, final: finalFaces, has3d: !!rest || steps.some(s => s.stage === '3d'),
    // Pose of a step at normalized time u in [0,1]; also the reserved shots.
    pose(id, u = 1) {
      if (id === 'ready') return { faces: sheet, mode: 'flat' };
      if (id === 'hero' || id === 'glide') return { faces: finalFaces, mode: model.has3d ? '3d' : 'flat', fly: true };
      const st = byId[id];
      if (!st) throw Error('unknown step ' + id);
      return st.sample(clamp(u));
    },
  };
  return model;
}

function lerpAngles(a, b, t) {
  const out = {};
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
    const x = a[k] || [0, 0], y = b[k] || [0, 0];
    out[k] = [mix(x[0], y[0], t), mix(x[1], y[1], t)];
  }
  return out;
}
function upVector(tf, f) {
  const p = f.p[0], q0 = tf([p[0], p[1], 0]), q1 = tf([p[0], p[1], 1]);
  return [q1[0] - q0[0], q1[1] - q0[1], q1[2] - q0[2]];
}
function centroid(faces) {
  let x = 0, y = 0, n = 0;
  for (const f of faces) for (const p of f.p) { x += p[0]; y += p[1]; n++; }
  return [x / n, y / n];
}
function intersect(A, B, C, D) {
  const r = [B[0] - A[0], B[1] - A[1]], s = [D[0] - C[0], D[1] - C[1]];
  const den = r[0] * s[1] - r[1] * s[0];
  if (abs(den) < 1e-9) return null;
  const t = ((C[0] - A[0]) * s[1] - (C[1] - A[1]) * s[0]) / den;
  return [A[0] + t * r[0], A[1] + t * r[1]];
}

module.exports = { buildModel, ModelError, phase, ease, mix, clamp, polyArea, turn, cut, offsetOf };
