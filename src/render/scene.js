'use strict';
// Generic 3D origami lesson renderer. Works with any model built by fold.js
// and any lesson.json. Runs identically in Node (@napi-rs/canvas) and browser.
function createScene(lesson, model) {
  const PI = Math.PI, rad = PI / 180, { cos, sin, abs, hypot } = Math;
  const clamp = x => Math.max(0, Math.min(1, x));
  const ease = x => 0.5 - 0.5 * cos(PI * clamp(x));
  const mix = (a, b, u) => a + (b - a) * u;
  const phase = (u, start = 0.22, end = 0.81) => ease((u - start) / (end - start));

  let duration = 0;
  const events = [], chapters = [];
  for (const [chapter, [title, en, list]] of lesson.chapters.entries()) {
    chapters.push({ title, en, t: duration });
    list.forEach(([id, dur, sub, beats = []], index) => {
      events.push({ id, dur, sub, beats, chapter, index, title, en, t: duration, count: list.length });
      duration += dur;
    });
  }
  const at = t => events.find(e => t < e.t + e.dur - 2e-5) || events.at(-1);

  // Bounding box of a face array in world coords.
  function bbox(faces) {
    let minX = 1e9, maxX = -1e9, minY = 1e9, maxY = -1e9;
    for (const f of faces) {
      for (const p of f.p) {
        if (p[0] < minX) minX = p[0]; if (p[0] > maxX) maxX = p[0];
        if (p[1] < minY) minY = p[1]; if (p[1] > maxY) maxY = p[1];
      }
    }
    return { cx: (minX + maxX) / 2, cy: (minY + maxY) / 2, w: Math.max(20, maxX - minX), h: Math.max(20, maxY - minY) };
  }

  // Precompute a clean camera preset for each event.
  const camFor = {};
  for (const ev of events) {
    const id = ev.id;
    const st = model.byId[id];
    const b0 = bbox(model.pose(id, 0).faces);
    const b1 = bbox(model.pose(id, 1).faces);
    const cx = (b0.cx + b1.cx) / 2, cy = (b0.cy + b1.cy) / 2;
    const maxW = Math.max(b0.w, b1.w), maxH = Math.max(b0.h, b1.h);
    const fitFlat = Math.min(920 / maxW, 610 / maxH, 5.2);
    const fitSide = Math.min(920 / maxH, 560 / maxW, 5.2);

    if (id === 'hero') {
      camFor[id] = { type: 'hero', cx: b1.cx, cy: b1.cy, sc: Math.min(fitSide * 1.05, 4.4) };
    } else if (id === 'glide') {
      camFor[id] = { type: 'glide', cx: b1.cx, cy: b1.cy, sc: Math.min(fitSide * 1.05, 4.4) };
    } else if (id === 'ready') {
      camFor[id] = { type: 'flat', base: [0, model.H / 2, Math.min(920 / model.W, 610 / model.H), 0, 14, 0] };
    } else if (st && st.op === 'reverse') {
      const mx = (st.A[0] + st.B[0]) / 2, my = (st.A[1] + st.B[1]) / 2;
      const span = Math.max(60, hypot(st.B[0] - st.A[0], st.B[1] - st.A[1]) * 2.4);
      camFor[id] = { type: 'reverse', cx: mx, cy: my, sc: Math.min(680 / span, 8.2) };
    } else if (st && st.op === 'wing') {
      const az = st.view < 0 ? 180 : 0;
      camFor[id] = { type: 'wing', base: [cx, cy, fitSide, az, 6, -90], view: st.view };
    } else if (st && st.op === 'flip' && st.camera === 'flip') {
      const fromAz = st.view < 0 ? 0 : 180, toAz = st.view < 0 ? 180 : 0;
      camFor[id] = { type: 'flip3d', from: [cx, cy, fitSide, fromAz, 6, -90], to: [cx, cy, fitSide, toAz, 6, -90] };
    } else if (st && st.op === 'spread') {
      camFor[id] = { type: 'spread', cx, cy, sc: Math.min(fitSide, 4.2) };
    } else {
      camFor[id] = { type: 'flat', base: [cx, cy, fitFlat, 0, 14, 0], op: st && st.op };
    }
  }

  function camera(id, u) {
    const c = camFor[id];
    const blend = (p, q, v = phase(u, 0.05, 0.94)) => p.map((k, i) => mix(k, q[i], v));
    if (c.type === 'hero') {
      return blend([c.cx, c.cy + 6, c.sc * 1.06, 158, 18, -100], [c.cx, c.cy, c.sc, 114, -8, -98], ease(u));
    }
    if (c.type === 'glide') {
      const start = [c.cx, c.cy, c.sc, 90, 30, -90];
      const rear = [c.cx, c.cy + 14, c.sc * 1.12, 90, 80, 0];
      const end = [c.cx, c.cy, c.sc * 1.02, 136, -7, -102];
      return u < 0.35 ? blend(start, rear, ease(u / 0.35)) : blend(rear, end, phase(u, 0.45, 0.92));
    }
    if (c.type === 'spread') {
      const s = sin(PI * u);
      const p = blend([c.cx, c.cy, c.sc, 180, 6, -90], [c.cx, c.cy, c.sc, 90, 28, -90]);
      p[3] -= 18 * s; p[4] += 10 * s; p[2] *= 1 - 0.1 * s;
      return p;
    }
    if (c.type === 'flip3d') return blend(c.from, c.to);
    if (c.type === 'reverse') {
      const open = phase(u, 0.08, 0.4), close = phase(u, 0.65, 0.95);
      const amt = open * (1 - close);
      return [c.cx, c.cy - 4 * amt, c.sc, mix(0, 68, amt), mix(10, -26, amt), mix(0, 4, amt)];
    }
    if (c.type === 'wing') {
      const swing = sin(PI * phase(u, 0.05, 0.94)) ** 1.6;
      const b = c.base.slice();
      b[3] += swing * (c.view < 0 ? 34 : -34);
      b[4] += swing * 12;
      b[2] *= mix(1, 0.92, swing);
      return b;
    }
    // Flat / half / unfold / turn / show
    const b = c.base.slice();
    const st = model.byId[id];
    if (st && st.motion) {
      const swing = sin(PI * phase(u, 0.05, 0.94)) ** 1.6;
      const sideSign = st.A && st.B && st.spec && st.spec.move ? Math.sign(model.pt(st.spec.move, id)[0] - (st.A[0] + st.B[0]) / 2) || 1 : 1;
      b[3] += swing * (-26 * sideSign);
      b[4] += swing * 16;
      b[5] += swing * (3 * sideSign);
      b[2] *= mix(1, 0.89, swing);
    }
    return b;
  }

  function reflectPoint(M, A, B) {
    const dx = B[0] - A[0], dy = B[1] - A[1], l2 = dx * dx + dy * dy;
    const t = ((M[0] - A[0]) * dx + (M[1] - A[1]) * dy) / l2;
    const px = A[0] + t * dx, py = A[1] + t * dy;
    return [2 * px - M[0], 2 * py - M[1]];
  }

  const orange = '#ee4b19', ink = '#142435', muted = '#566877', light = '#b3bfbe', paper = '#f5f5ef';
  const totalSteps = Math.max(1, chapters.length - 1);
  const paperLabel = lesson.paperLabel || (model.W === 210 && model.H === 297 ? 'A4' : 'LETTER');
  const codeLabel = String(lesson.index || 1).padStart(3, '0');
  const typeLabel = (lesson.type || 'GLIDER').toUpperCase();

  function draw(c, t, opt = {}) {
    const e = at(t), { id, chapter: n, title, en, dur, sub, index } = e;
    const u = clamp((t - e.t) / dur);
    const hero = !n;
    const mono = '"DM Mono",Consolas,"DejaVu Sans Mono",monospace';
    const sans = 'Inter,"Noto Sans CJK SC","Microsoft YaHei","PingFang SC",Arial,sans-serif';
    const num = k => ('0' + k).slice(-2);

    function txt(str, x, y, size, col = ink, weight = 500, family = sans, align = 'left') {
      c.fillStyle = col; c.font = `${weight} ${size}px ${family}`; c.textAlign = align; c.textBaseline = 'alphabetic';
      c.fillText(str, x, y);
    }
    function path(points, close = false) {
      c.beginPath(); points.forEach(([x, y], i) => i ? c.lineTo(x, y) : c.moveTo(x, y)); if (close) c.closePath();
    }
    function line(p, q, color, w = 2, dash = []) {
      path([p, q]); c.strokeStyle = color; c.lineWidth = w; c.setLineDash(dash); c.stroke(); c.setLineDash([]);
    }
    function circle(x, y, r, col) { c.beginPath(); c.arc(x, y, r, 0, PI * 2); c.fillStyle = col; c.fill(); }
    function poly(points, col) { path(points, true); c.fillStyle = col; c.fill(); }

    c.save(); c.scale(c.canvas.width / 1920, c.canvas.height / 1080); c.lineJoin = 'round'; c.lineCap = 'round';
    c.fillStyle = paper; c.fillRect(0, 0, 1920, 1080);

    // Header
    poly([[78, 55], [154, 42], [99, 75]], ink);
    poly([[103, 81], [155, 45], [125, 95]], orange);
    txt('FoldStudio', 173, 85, 43, ink, 750);
    txt(`PAPER  AIRCRAFT     /     ${codeLabel}`, 656, 80, 22, muted, 500, mono);
    txt(`${(lesson.name || model.spec.name).toUpperCase()}    /    ${paperLabel}    /    ${model.W} × ${model.H} mm`, 1845, 80, 24, ink, 500, mono, 'right');
    line([76, 125], [1844, 125], ink, 2);
    line([76, 970], [1844, 970], ink, 2);

    // Left column
    if (hero) {
      txt(`${num(lesson.index || 1)}   /   ${typeLabel}`, 78, 261, 30, orange, 500, mono);
      const nameStr = lesson.name || model.spec.name;
      let nameSize = 148;
      c.font = `790 ${nameSize}px ${sans}`;
      const mw = c.measureText(nameStr).width;
      if (mw > 540) nameSize = Math.max(46, Math.floor(nameSize * 540 / mw));
      txt(nameStr, 70, 424, nameSize, ink, 790);
      txt(lesson.zhName || model.spec.zhName || '纸飞机教学', 79, 518, 60, ink, 700);
      txt(`${paperLabel}   /   ${totalSteps} STEPS`, 80, 680, 32, muted, 500, mono);
      line([80, 730], [574, 730], light);
      const heroLines = [];
      let hRest = sub || '拿张纸，咱们一起折。';
      while (hRest.length > 11) {
        let k = 11;
        for (let j = 11; j >= 5; j--) if ('。，！、；'.includes(hRest[j - 1])) { k = j; break; }
        heroLines.push(hRest.slice(0, k)); hRest = hRest.slice(k);
      }
      if (hRest) heroLines.push(hRest);
      heroLines.slice(0, 2).forEach((l, i) => txt(l, 77, 810 + i * 58, 40, ink, 500));
    } else {
      txt(num(n), 70, 349, 162, ink, 720);
      txt(`/ ${num(totalSteps)}`, 318, 345, 41, muted, 500, mono);
      txt(en, 79, 416, 27, orange, 500, mono);
      txt(title, 75, 537, title.length > 6 ? 60 : 74, ink, 720);
      line([79, 593], [568, 593], light);
      // Wrap caption cleanly into 2-3 lines.
      const lines = [];
      let rest = sub || '';
      const width = 12;
      while (rest.length > width) {
        let k = width;
        for (let j = width; j >= 5; j--) if ('。，！、；'.includes(rest[j - 1])) { k = j; break; }
        if (k === width && rest.length - width <= 3) k = Math.ceil(rest.length / 2);
        if ('。，'.includes(rest[k])) k++;
        lines.push(rest.slice(0, k)); rest = rest.slice(k);
      }
      if (rest) lines.push(rest);
      lines.slice(0, 4).forEach((l, i) => txt(l, 77, 678 + i * 62, 39, ink, 500));
      for (let i = 0; i < e.count; i++) line([80 + i * 52, 900], [116 + i * 52, 900], i <= index ? orange : '#c6cdca', 6);
      txt(num(index + 1) + ' / ' + num(e.count), 571, 908, 23, muted, 500, mono, 'right');
    }

    // 3D Stage
    const X = 1251, Y = 548;
    let [cx, cy, sc, az, tilt, roll] = camera(id, u);
    az += opt.az || 0; tilt += opt.tilt || 0; sc *= opt.zoom || 1;
    const poseRes = model.pose(id, u);
    const faces = poseRes.faces;
    const st = model.byId[id];
    const fly = !!poseRes.fly || (st && st.fly);
    let boost = 1, panX = 0, panY = 0;

    const A = az * rad, T = tilt * rad, R = roll * rad;
    const ca = cos(A), sa = sin(A), ct = cos(T), stt = sin(T), cr = cos(R), sr = sin(R);
    function project([x, y, z = 0]) {
      x -= cx; y -= cy;
      const px = x * ca - z * sa, py = y * ct - (x * sa + z * ca) * stt;
      const depth = y * stt + (x * sa + z * ca) * ct;
      const k = boost * sc / (1 - depth / Math.max(370, 2060 / sc));
      return [X + panX + k * (px * cr - py * sr) + (opt.x || 0), Y + panY + k * (px * sr + py * cr) + (opt.y || 0), sc * depth];
    }

    // Auto-fit into the stage viewport.
    {
      const pts = faces.flatMap(f => f.p.map(project));
      const xs = pts.map(p => p[0]), ys = pts.map(p => p[1]);
      const l = Math.min(...xs), r = Math.max(...xs), top = Math.min(...ys), bot = Math.max(...ys);
      const isZoom = st && st.op === 'reverse';
      if (!isZoom && !opt.x && !opt.y && !opt.zoom) {
        boost = Math.min(1, 1060 / Math.max(1, r - l), 680 / Math.max(1, bot - top));
        panX = (X - (l + r) / 2) * boost;
        panY = (Y - (top + bot) / 2) * boost;
      }
    }

    c.save(); c.beginPath(); c.rect(659, 153, 1184, 788); c.clip();
    const table = c.createLinearGradient(765, 130, 1480, 1020);
    table.addColorStop(0, '#f4f6f3'); table.addColorStop(0.5, '#e0e8e8'); table.addColorStop(1, '#c5d1d3');
    c.fillStyle = table; c.fillRect(659, 153, 1184, 788);

    // Table cutting-mat grid in flat views
    const showGrid = !fly && poseRes.mode === 'flat' && (!st || !['reverse', 'flip'].includes(st.op));
    if (showGrid) {
      c.save(); c.globalAlpha = 0.32;
      for (let i = -13; i <= 13; i++) {
        line(project([cx + 25 * i, cy - 385]), project([cx + 25 * i, cy + 385]), '#b9c9cd', 0.93);
        line(project([cx - 385, cy + 25 * i]), project([cx + 385, cy + 25 * i]), '#b9c9cd', 0.93);
      }
      c.restore();
    }

    // Project and depth-order faces
    let shape = faces.map((f, idx) => {
      const screen = f.p.map(project);
      const avgZ = screen.reduce((s, p) => s + p[2], 0) / screen.length;
      return { ...f, screen, avgZ, _idx: idx };
    });
    const back = ca * ct < 0;
    if (poseRes.mode === '3d') {
      // Painter's algorithm by camera depth, breaking ties by stack rank.
      shape.sort((p, q) => (abs(p.avgZ - q.avgZ) > 0.4 ? p.avgZ - q.avgZ : (p.rank ?? p._idx) - (q.rank ?? q._idx)));
    } else if (back) {
      shape.reverse();
    }

    function area(p) {
      let a = 0;
      for (let i = 0; i < p.length; i++) { const q = p[(i + 1) % p.length]; a += p[i][0] * q[1] - p[i][1] * q[0]; }
      return a / 2;
    }
    function outline(polys, dx = 0, dy = 0) {
      c.beginPath();
      for (let ps of polys) {
        if (area(ps) < 0) ps = [...ps].reverse();
        ps.forEach(([x, y], i) => i ? c.lineTo(x + dx, y + dy) : c.moveTo(x + dx, y + dy));
        c.closePath();
      }
    }
    function shade(polys, dx, dy, blur, color) {
      c.save();
      const unit = c.canvas.width / 1920;
      c.shadowColor = color; c.shadowBlur = blur * unit;
      c.shadowOffsetX = (dx + 2500) * unit; c.shadowOffsetY = dy * unit;
      outline(polys, -2500, 0); c.fillStyle = '#000'; c.fill(); c.restore();
    }

    const polygons = shape.map(f => f.screen);
    const lift = st && st.motion ? Math.max(0, ...shape.flatMap(f => f.p.map(v => abs(v[2])))) : 0;
    const shadowProject = ([x, y, z]) => project([x + 0.43 * z, y + 0.48 * z, 0]);
    const floor = st && st.motion && poseRes.mode === 'flat' ? shape.map(f => f.p.map(shadowProject)) : polygons;

    shade(floor, fly ? 31 : 8, fly ? 67 : 14, fly ? 49 : 18 + lift * 0.3, fly ? '#0c253c64' : '#0b263c58');
    if (!fly) shade(floor, 2, 4, 5 + lift * 0.26, '#0923374a');
    outline(polygons, 0, 3); c.fillStyle = '#153961'; c.fill();
    outline(polygons, 0, 1.45); c.fillStyle = '#ccddeb'; c.fill();

    // Paint each face with 3D normal shading + tail wing stripes
    const H = model.H, h = model.h;
    function paint(f) {
      const p = f.screen;
      if (abs(area(p)) < 0.08) return;
      let i = 1, j = 2;
      const diff = (r, s) => r.map((v, k) => v - s[k]);
      const cross = ([x, y, z], [a, b, d]) => [y * d - z * b, z * a - x * d, x * b - y * a];
      const vec = ([x, y, z]) => {
        const px = x * ca - z * sa, py = y * ct - (x * sa + z * ca) * stt;
        return [px * cr - py * sr, px * sr + py * cr, y * stt + (x * sa + z * ca) * ct];
      };
      const v = f.p.map(vec);
      let normal = cross(diff(v[i], v[0]), diff(v[j], v[0]));
      while (hypot(...normal) < 0.001 && j + 1 < p.length) { j++; normal = cross(diff(v[i], v[0]), diff(v[j], v[0])); }
      const norm = hypot(...normal); if (norm < 0.0001) return;
      const side = area(p) >= 0 ? 1 : -1;
      const [nx, ny, nz] = normal.map(k => side * k / norm);
      const diffuse = Math.max(0, -0.49 * nx - 0.56 * ny + 0.66 * nz);
      const bounce = Math.max(0, 0.8 * nx + 0.36 * ny + 0.3 * nz);
      const sheen = 24 * Math.max(0, -0.29 * nx - 0.33 * ny + 0.9 * nz) ** 12;

      const reverse = side < 0;
      let blue = reverse ? [91, 174, 246] : [20, 98, 212];
      if (f.nose) blue = [86, 177, 251];
      if (f.wing && fly) blue = f.half === 1 ? [40, 129, 232] : [79, 168, 248];
      const glow = 0.44 + 0.71 * diffuse + 0.115 * bounce;
      const rgb = m => 'rgb(' + blue.map((val, k) => Math.round(Math.min(255, Math.max(0, glow * val + m + sheen + [0, 3, 13][k])))).join(',') + ')';
      const g = c.createLinearGradient(968, 204, 1515, 875);
      g.addColorStop(0, rgb(21)); g.addColorStop(0.58, rgb(1)); g.addColorStop(1, rgb(-18));
      path(p, true); c.fillStyle = g; c.fill();
      c.strokeStyle = '#07285251'; c.lineWidth = 1.8; c.stroke();

      // Printed decorative stripes near the tail edge (carried in material coords u, v)
      const u0 = f.p[0][3], v0 = f.p[0][4];
      const du = f.p[i][3] - u0, dv = f.p[i][4] - v0, eu = f.p[j][3] - u0, ev = f.p[j][4] - v0;
      const D = du * ev - dv * eu;
      if (abs(D) > 0.0001 && Math.max(...f.p.map(pt => pt[4])) > H - 49) {
        const xy = (uu, vv) => {
          const s1 = ((uu - u0) * ev - (vv - v0) * eu) / D;
          const r1 = ((vv - v0) * du - (uu - u0) * dv) / D;
          const q = f.p[0];
          return project([0, 1, 2].map(k => q[k] + s1 * (f.p[i][k] - q[k]) + r1 * (f.p[j][k] - q[k])));
        };
        c.save(); c.clip();
        for (const s of [-1, 1]) {
          for (const [tt, ww, col] of [[15, 2, '#fffef1'], [20, 5, '#fffef1'], [28, 7, '#ff6937']]) {
            poly([xy(s * h, H - tt), xy(s * (h - 24), H - tt - 10), xy(s * (h - 24), H - tt - 10 - ww), xy(s * h, H - tt - ww)], col);
          }
        }
        c.restore();
      }
      path(p, true); c.strokeStyle = '#f6ffff70'; c.lineWidth = 1.1; c.stroke();
    }
    shape.forEach(paint);

    // Overlays: creases, active fold line, curved arrow, marks
    function dash(p, q) { line(project(p), project(q), '#fff8df', 6, [14, 10]); line(project(p), project(q), '#f54a10', 3, [14, 10]); }
    function dot(p, r = 8) { const [x, y] = project(p); circle(x, y, r + 4, '#fff'); circle(x, y, r, orange); }
    function arrow(p, q, bend = -45) {
      const [x, y] = project(p), [xx, yy] = project(q), dx = xx - x, dy = yy - y, len = hypot(dx, dy);
      if (len < 24) return;
      const mx = (x + xx) / 2 - dy / len * bend, my = (y + yy) / 2 + dx / len * bend;
      const ang = Math.atan2(yy - my, xx - mx);
      for (const [color, w] of [['#fffffa', 11], [orange, 6]]) {
        c.beginPath(); c.moveTo(x, y); c.quadraticCurveTo(mx, my, xx, yy);
        c.strokeStyle = color; c.lineWidth = w; c.stroke();
        path([[xx - 23 * cos(ang - 0.55), yy - 23 * sin(ang - 0.55)], [xx, yy], [xx - 23 * cos(ang + 0.55), yy - 23 * sin(ang + 0.55)]]);
        c.stroke();
      }
    }

    if (!opt.hide) {
      if (id === 'ready') {
        let [x, y] = project([-h, 0]), [xx, yy] = project([-h, H]);
        x = Math.min(x, xx); line([x - 41, y], [x - 41, yy], muted);
        for (const v of [y, yy]) line([x - 51, v], [x - 31, v], muted);
        c.save(); c.translate(x - 60, Y); c.rotate(-PI / 2); txt(`${H} mm`, 0, 0, 23, ink, 500, mono, 'center'); c.restore();
      }
      if (st && st.creases && poseRes.mode === 'flat') {
        for (const crLine of st.creases) line(project(crLine.A), project(crLine.B), '#ffffffa8', 2.4, [8, 7]);
      }
      if (st && st.A && st.B) {
        c.save();
        c.globalAlpha = 1 - 0.9 * phase(u, 0.24, 0.43) + 0.65 * phase(u, 0.72, 0.88);
        if (u < 0.93 || st.op === 'unfold') dash(st.A, st.B);
        c.restore();
        if (u < 0.38 && st.spec && st.spec.move) {
          const M = model.pt(st.spec.move, id);
          const T2 = reflectPoint(M, st.A, st.B);
          const from = st.op === 'unfold' ? T2 : M;
          const to = st.op === 'unfold' ? M : T2;
          c.save(); c.globalAlpha = 1 - phase(u, 0.21, 0.38); arrow(from, to, -55); c.restore();
        }
      }
      if (st && st.marks) {
        for (const m of st.marks) {
          if (m.type === 'dot') dot(model.pt(m.at, id));
          if (m.type === 'line') dash(model.pt(m.from, id), model.pt(m.to, id));
        }
      }
    }
    c.restore();

    // Corner viewfinders
    for (const x of [660, 1842]) for (const y of [154, 940]) {
      line([x, y], [x + (x < X ? 22 : -22), y], muted, 2);
      line([x, y], [x, y + (y < Y ? 22 : -22)], muted, 2);
    }

    // Studio-styled subtitle pill inside the bottom of the 3D stage.
    if (opt.subtitles !== false) {
      const elapsed = t - e.t;
      const rawBeats = (e.beats && e.beats.length) ? e.beats.map(b => b[1]).filter(Boolean) : (sub ? [sub] : []);
      // Split long sentences into clean <=24-char cues so the pill stays sleek.
      const cues = [];
      for (const s of rawBeats) {
        if (s.length <= 26) { cues.push(s); continue; }
        const parts = s.split(/(?<=[。！？；，])/).filter(Boolean);
        let cur = '';
        for (const p of parts) {
          if (cur && (cur + p).length > 26) { cues.push(cur); cur = p; }
          else cur += p;
        }
        if (cur) cues.push(cur);
      }
      if (cues.length) {
        const startT = 0.08, endT = Math.max(startT + 0.5, dur - 0.25);
        if (elapsed >= startT && elapsed <= endT) {
          const weights = cues.map(s => Math.max(4, s.replace(/[，。！？、\s]/g, '').length));
          const totalW = weights.reduce((a, b) => a + b, 0);
          const frac = clamp((elapsed - startT) / (endT - startT));
          let acc = 0, active = cues[cues.length - 1], segStart = 0, segEnd = 1;
          for (let i = 0; i < cues.length; i++) {
            const next = acc + weights[i] / totalW;
            if (frac <= next || i === cues.length - 1) { active = cues[i]; segStart = acc; segEnd = next; break; }
            acc = next;
          }
          const segDur = Math.max(0.15, (segEnd - segStart) * (endT - startT));
          const segT = (frac - segStart) * (endT - startT);
          const alpha = clamp(Math.min(segT / 0.14, (segDur - segT) / 0.14, 1));
          const display = active.replace(/[。，、]$/, '');
          c.save();
          c.globalAlpha = alpha;
          c.font = `500 28px ${sans}`;
          const tw = c.measureText(display).width;
          const padX = 28, dotSpace = 18, pillW = Math.min(1080, tw + padX * 2 + dotSpace), pillH = 52;
          const px = X - pillW / 2, py = 874, radPill = 14;
          c.shadowColor = 'rgba(10, 24, 38, 0.28)'; c.shadowBlur = 16; c.shadowOffsetY = 5;
          c.beginPath();
          c.roundRect(px, py, pillW, pillH, radPill);
          c.fillStyle = 'rgba(20, 36, 53, 0.86)';
          c.fill();
          c.shadowColor = 'transparent';
          c.strokeStyle = 'rgba(245, 245, 239, 0.22)'; c.lineWidth = 1.2; c.stroke();
          circle(px + 22, py + pillH / 2, 4.5, orange);
          c.fillStyle = '#f5f5ef';
          c.textAlign = 'left'; c.textBaseline = 'middle';
          c.fillText(display, px + 38, py + pillH / 2 + 1);
          c.restore();
        }
      }
    }

    // Footer & chapter progress bar
    txt('折纸飞行课', 78, 1034, 28, ink, 650);
    txt(' /  ' + (hero ? (lesson.name || model.spec.name).toUpperCase() : num(n) + '   ' + title), 259, 1034, 25, muted, 500, mono);
    const barW = 1182, gap = 12, segW = (barW - gap * (totalSteps - 1)) / totalSteps;
    for (let i = 0; i < totalSteps; i++) {
      const x = 660 + i * (segW + gap);
      const t0 = chapters[i + 1].t, t1 = chapters[i + 2]?.t || duration;
      line([x, 1023], [x + segW, 1023], '#cdd4d1', 7);
      if (t >= t0) line([x, 1023], [x + segW * clamp((t - t0) / Math.max(0.01, t1 - t0)), 1023], i === n - 1 ? orange : ink, 7);
    }
    c.restore();
  }

  return { draw, at, duration, events, chapters };
}

if (typeof module !== 'undefined') module.exports = createScene;
