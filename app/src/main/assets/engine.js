/* CleanScan engine: document edge detection, perspective correction,
 * scan filters and a small PDF writer. Pure JS, no dependencies.
 * Images are {w, h, d} where d is RGBA bytes (ImageData works as-is,
 * using .width/.height). */
(function (root) {
  'use strict';
  const E = {};

  function dims(img) {
    return { w: img.w || img.width, h: img.h || img.height, d: img.d || img.data };
  }

  // ------------------------------------------------------------ small helpers
  function maxFilter(src, w, h, r) {
    const tmp = new Float32Array(w * h), out = new Float32Array(w * h);
    for (let y = 0; y < h; y++) {
      const o = y * w;
      for (let x = 0; x < w; x++) {
        let m = -1e9;
        const a = x - r < 0 ? 0 : x - r, b = x + r >= w ? w - 1 : x + r;
        for (let k = a; k <= b; k++) if (src[o + k] > m) m = src[o + k];
        tmp[o + x] = m;
      }
    }
    for (let x = 0; x < w; x++) {
      for (let y = 0; y < h; y++) {
        let m = -1e9;
        const a = y - r < 0 ? 0 : y - r, b = y + r >= h ? h - 1 : y + r;
        for (let k = a; k <= b; k++) { const v = tmp[k * w + x]; if (v > m) m = v; }
        out[y * w + x] = m;
      }
    }
    return out;
  }
  function minFilter(src, w, h, r) {
    const neg = new Float32Array(w * h);
    for (let i = 0; i < neg.length; i++) neg[i] = -src[i];
    const m = maxFilter(neg, w, h, r);
    for (let i = 0; i < m.length; i++) m[i] = -m[i];
    return m;
  }
  // 5-tap binomial blur (sigma ~1), repeated `passes` times
  function blur(src, w, h, passes) {
    let a = src, t = new Float32Array(w * h);
    for (let p = 0; p < passes; p++) {
      const b = new Float32Array(w * h);
      for (let y = 0; y < h; y++) {
        const o = y * w;
        for (let x = 0; x < w; x++) {
          const x0 = x < 2 ? 0 : x - 2, x1 = x < 1 ? 0 : x - 1, x3 = x >= w - 1 ? w - 1 : x + 1, x4 = x >= w - 2 ? w - 1 : x + 2;
          t[o + x] = (a[o + x0] + 4 * a[o + x1] + 6 * a[o + x] + 4 * a[o + x3] + a[o + x4]) / 16;
        }
      }
      for (let y = 0; y < h; y++) {
        const y0 = (y < 2 ? 0 : y - 2) * w, y1 = (y < 1 ? 0 : y - 1) * w, y2 = y * w, y3 = (y >= h - 1 ? h - 1 : y + 1) * w, y4 = (y >= h - 2 ? h - 1 : y + 2) * w;
        for (let x = 0; x < w; x++) {
          b[y2 + x] = (t[y0 + x] + 4 * t[y1 + x] + 6 * t[y2 + x] + 4 * t[y3 + x] + t[y4 + x]) / 16;
        }
      }
      a = b;
    }
    return a;
  }

  function area(q) {
    let s = 0;
    for (let i = 0; i < 4; i++) { const a = q[i], b = q[(i + 1) % 4]; s += a[0] * b[1] - b[0] * a[1]; }
    return Math.abs(s) / 2;
  }

  // Order 4 points as TL, TR, BR, BL (clockwise on screen).
  function order(pts) {
    const cx = (pts[0][0] + pts[1][0] + pts[2][0] + pts[3][0]) / 4;
    const cy = (pts[0][1] + pts[1][1] + pts[2][1] + pts[3][1]) / 4;
    const s = pts.slice().sort((a, b) => Math.atan2(a[1] - cy, a[0] - cx) - Math.atan2(b[1] - cy, b[0] - cx));
    let k = 0, best = Infinity;
    for (let i = 0; i < 4; i++) { const v = s[i][0] + s[i][1]; if (v < best) { best = v; k = i; } }
    return [s[k], s[(k + 1) % 4], s[(k + 2) % 4], s[(k + 3) % 4]].map(p => [p[0], p[1]]);
  }
  E.order = order;

  function isConvex(q) {
    let sign = 0;
    for (let i = 0; i < 4; i++) {
      const a = q[i], b = q[(i + 1) % 4], c = q[(i + 2) % 4];
      const cr = (b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]);
      if (Math.abs(cr) < 1e-9) return false;
      const s = cr > 0 ? 1 : -1;
      if (!sign) sign = s; else if (s !== sign) return false;
    }
    return true;
  }
  E.isConvex = isConvex;

  function angleAt(a, b, c) {
    const ux = a[0] - b[0], uy = a[1] - b[1], vx = c[0] - b[0], vy = c[1] - b[1];
    const d = Math.hypot(ux, uy) * Math.hypot(vx, vy) || 1;
    return Math.acos(Math.max(-1, Math.min(1, (ux * vx + uy * vy) / d))) * 180 / Math.PI;
  }

  // ------------------------------------------------------------ edge detection
  // Returns {edge:Uint8Array, ex,ey:Float32Array unit gradient, lum:Float32Array, w, h}
  function edges(img, opts) {
    const { w, h, d } = dims(img);
    const N = w * h;
    const ch = [new Float32Array(N), new Float32Array(N), new Float32Array(N)];
    for (let i = 0, j = 0; i < N; i++, j += 4) { ch[0][i] = d[j]; ch[1][i] = d[j + 1]; ch[2][i] = d[j + 2]; }
    // Closing removes thin dark marks (text) so the page reads as one bright area.
    const rc = Math.max(1, Math.round(Math.min(w, h) / 150));
    for (let c = 0; c < 3; c++) ch[c] = blur(minFilter(maxFilter(ch[c], w, h, rc), w, h, rc), w, h, opts.blurPasses || 2);
    const gx = new Float32Array(N), gy = new Float32Array(N), mag = new Float32Array(N);
    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        const i = y * w + x;
        let best = -1, bx = 0, by = 0;
        for (let c = 0; c < 3; c++) {
          const a = ch[c];
          const sx = (a[i - w + 1] + 2 * a[i + 1] + a[i + w + 1]) - (a[i - w - 1] + 2 * a[i - 1] + a[i + w - 1]);
          const sy = (a[i + w - 1] + 2 * a[i + w] + a[i + w + 1]) - (a[i - w - 1] + 2 * a[i - w] + a[i - w + 1]);
          const m = sx * sx + sy * sy;
          if (m > best) { best = m; bx = sx; by = sy; }
        }
        gx[i] = bx; gy[i] = by; mag[i] = Math.sqrt(best);
      }
    }
    // non-maximum suppression
    const nms = new Float32Array(N);
    let cnt = 0;
    const hist = new Uint32Array(1024);
    let maxMag = 0;
    for (let i = 0; i < N; i++) if (mag[i] > maxMag) maxMag = mag[i];
    const hs = maxMag > 0 ? 1023 / maxMag : 0;
    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        const i = y * w + x, m = mag[i];
        if (m < 2) continue;
        const ax = Math.abs(gx[i]), ay = Math.abs(gy[i]);
        let a, b;
        if (ay <= ax * 0.4142) { a = mag[i - 1]; b = mag[i + 1]; }
        else if (ax <= ay * 0.4142) { a = mag[i - w]; b = mag[i + w]; }
        else if ((gx[i] > 0) === (gy[i] > 0)) { a = mag[i - w - 1]; b = mag[i + w + 1]; }
        else { a = mag[i - w + 1]; b = mag[i + w - 1]; }
        if (m >= a && m > b) { nms[i] = m; cnt++; hist[(m * hs) | 0]++; }
      }
    }
    // thresholds from the strongest edges
    // Keep the strongest edges: at least enough pixels to outline a page,
    // but never down into the noise floor.
    let target = Math.min(cnt, Math.max(cnt * (opts.keep || 0.12), 2.5 * (w + h))), acc = 0, hi = 0, med = 0;
    for (let k = 1023; k >= 0; k--) { acc += hist[k]; if (acc >= target) { hi = k / hs; break; } }
    // noise floor: median gradient over the whole image (mostly flat areas)
    const all = new Uint32Array(1024);
    for (let i = 0; i < N; i++) all[(mag[i] * hs) | 0]++;
    acc = 0;
    for (let k = 0; k < 1024; k++) { acc += all[k]; if (acc >= N / 2) { med = k / hs; break; } }
    hi = Math.max(hi, opts.minHi || 10, med * 4, maxMag * 0.04);
    const lo = hi * 0.45;
    const edge = new Uint8Array(N);
    const stack = [];
    for (let i = 0; i < N; i++) if (nms[i] >= hi) { edge[i] = 1; stack.push(i); }
    while (stack.length) {
      const i = stack.pop();
      const nb = [i - 1, i + 1, i - w, i + w, i - w - 1, i - w + 1, i + w - 1, i + w + 1];
      for (let k = 0; k < 8; k++) {
        const j = nb[k];
        if (j > 0 && j < N && !edge[j] && nms[j] >= lo) { edge[j] = 1; stack.push(j); }
      }
    }
    const ex = new Float32Array(N), ey = new Float32Array(N);
    for (let i = 0; i < N; i++) if (edge[i]) { const m = mag[i] || 1; ex[i] = gx[i] / m; ey[i] = gy[i] / m; }
    const lum = new Float32Array(N);
    for (let i = 0; i < N; i++) lum[i] = 0.299 * ch[0][i] + 0.587 * ch[1][i] + 0.114 * ch[2][i];
    return { edge, ex, ey, lum, w, h, hi, lo, med, maxMag, cnt };
  }
  E.edges = edges;

  // Hough transform voting only near each pixel's gradient direction.
  function houghLines(ed, maxLines) {
    const { edge, ex, ey, w, h } = ed;
    const T = 180, D = Math.ceil(Math.hypot(w, h)), R = 2 * D + 1;
    const acc = new Float32Array(T * R);
    const cosT = new Float32Array(T), sinT = new Float32Array(T);
    for (let t = 0; t < T; t++) { cosT[t] = Math.cos(t * Math.PI / 180); sinT[t] = Math.sin(t * Math.PI / 180); }
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        if (!edge[i]) continue;
        let phi = Math.atan2(ey[i], ex[i]) * 180 / Math.PI;
        if (phi < 0) phi += 180;
        const t0 = Math.round(phi);
        for (let dt = -3; dt <= 3; dt++) {
          let t = t0 + dt;
          if (t < 0) t += 180; else if (t >= 180) t -= 180;
          const r = Math.round(x * cosT[t] + y * sinT[t]) + D;
          acc[t * R + r] += dt === 0 ? 1 : (Math.abs(dt) === 1 ? 0.8 : 0.5);
        }
      }
    }
    // local maxima
    const peaks = [];
    const minVotes = Math.max(10, Math.min(w, h) * 0.08);
    for (let t = 0; t < T; t++) {
      for (let r = 1; r < R - 1; r++) {
        const v = acc[t * R + r];
        if (v < minVotes) continue;
        let isMax = true;
        for (let dt = -2; dt <= 2 && isMax; dt++) {
          let tt = t + dt, rr0 = r;
          if (tt < 0) { tt += 180; rr0 = 2 * D - r; } else if (tt >= 180) { tt -= 180; rr0 = 2 * D - r; }
          for (let dr = -2; dr <= 2; dr++) {
            if (!dt && !dr) continue;
            const rr = rr0 + dr;
            if (rr < 0 || rr >= R) continue;
            const u = acc[tt * R + rr];
            if (u > v || (u === v && (dt < 0 || (dt === 0 && dr < 0)))) { isMax = false; break; }
          }
        }
        if (isMax) peaks.push([v, t, r - D]);
      }
    }
    peaks.sort((a, b) => b[0] - a[0]);
    const lines = [];
    for (const p of peaks) {
      const th = p[1], rho = p[2];
      let dup = false;
      for (const l of lines) {
        let dth = Math.abs(l.t - th), rr = l.rho;
        if (dth > 90) { dth = 180 - dth; rr = -rr; }
        if (dth < 6 && Math.abs(rr - rho) < Math.max(8, Math.min(w, h) * 0.03)) { dup = true; break; }
      }
      if (dup) continue;
      const a = th * Math.PI / 180;
      lines.push({ t: th, rho, votes: p[0], c: Math.cos(a), s: Math.sin(a) });
      if (lines.length >= maxLines) break;
    }
    return lines;
  }

  function intersect(a, b) {
    const det = a.c * b.s - a.s * b.c;
    if (Math.abs(det) < 1e-6) return null;
    return [(a.rho * b.s - a.s * b.rho) / det, (a.c * b.rho - a.rho * b.c) / det];
  }

  // Fraction of each side backed by an edge whose gradient is perpendicular to it.
  function sideSupport(ed, p, q) {
    const { edge, ex, ey, w, h } = ed;
    const dx = q[0] - p[0], dy = q[1] - p[1], L = Math.hypot(dx, dy);
    if (L < 4) return 0;
    const tx = dx / L, ty = dy / L, nx = -ty, ny = tx;
    const n = Math.max(8, Math.floor(L / 1.5));
    let hit = 0, tot = 0;
    for (let k = 1; k < n; k++) {
      const f = k / n, sx = p[0] + dx * f, sy = p[1] + dy * f;
      if (sx < 1 || sy < 1 || sx >= w - 1 || sy >= h - 1) continue;
      tot++;
      for (let o = 0; o <= 4; o++) {
        const off = o === 0 ? 0 : (o & 1 ? (o + 1) >> 1 : -(o >> 1));
        const x = Math.round(sx + nx * off), y = Math.round(sy + ny * off);
        if (x < 0 || y < 0 || x >= w || y >= h) continue;
        const i = y * w + x;
        if (edge[i] && Math.abs(ex[i] * nx + ey[i] * ny) > 0.8) { hit++; break; }
      }
    }
    // sides running outside the frame count as unsupported for their missing part
    return tot ? hit / Math.max(tot, n * 0.6) : 0;
  }

  function contrastAcross(ed, q) {
    // mean brightness inside vs just outside the quad (helps prefer the page outline)
    const { lum, w, h } = ed;
    let inS = 0, inN = 0, outS = 0, outN = 0;
    const cx = (q[0][0] + q[1][0] + q[2][0] + q[3][0]) / 4, cy = (q[0][1] + q[1][1] + q[2][1] + q[3][1]) / 4;
    for (let i = 0; i < 4; i++) {
      const a = q[i], b = q[(i + 1) % 4];
      for (let k = 1; k < 10; k++) {
        const f = k / 10, x = a[0] + (b[0] - a[0]) * f, y = a[1] + (b[1] - a[1]) * f;
        const vx = cx - x, vy = cy - y, vl = Math.hypot(vx, vy) || 1;
        const off = Math.max(3, Math.min(w, h) * 0.02);
        const xi = Math.round(x + vx / vl * off), yi = Math.round(y + vy / vl * off);
        const xo = Math.round(x - vx / vl * off), yo = Math.round(y - vy / vl * off);
        if (xi >= 0 && yi >= 0 && xi < w && yi < h) { inS += lum[yi * w + xi]; inN++; }
        if (xo >= 0 && yo >= 0 && xo < w && yo < h) { outS += lum[yo * w + xo]; outN++; }
      }
    }
    if (!inN || !outN) return 0;
    return (inS / inN - outS / outN) / 255;
  }

  function scoreQuad(ed, q) {
    const { w, h } = ed;
    const A = area(q), frac = A / (w * h);
    if (frac < 0.04 || frac > 1.02) return null;
    const tol = Math.max(w, h) * 0.04;
    for (const p of q) if (p[0] < -tol || p[1] < -tol || p[0] > w + tol || p[1] > h + tol) return null;
    if (!isConvex(q)) return null;
    for (let i = 0; i < 4; i++) {
      const ang = angleAt(q[(i + 3) % 4], q[i], q[(i + 1) % 4]);
      if (ang < 40 || ang > 140) return null;
    }
    const s = [];
    for (let i = 0; i < 4; i++) s.push(sideSupport(ed, q[i], q[(i + 1) % 4]));
    const mean = (s[0] + s[1] + s[2] + s[3]) / 4, mn = Math.min(s[0], s[1], s[2], s[3]);
    let quality = 0.55 * mean + 0.45 * mn;
    const con = contrastAcross(ed, q);
    if (con > 0.02) quality *= 1 + Math.min(0.15, con * 0.5);
    return { score: quality * (0.35 + 0.65 * Math.sqrt(Math.min(1, frac))), support: s, quality };
  }

  // Bright-region candidate: Otsu threshold, largest blob, hull reduced to 4 corners.
  function regionQuads(ed) {
    const { lum, w, h } = ed;
    const N = w * h, hist = new Float64Array(256);
    for (let i = 0; i < N; i++) hist[Math.max(0, Math.min(255, lum[i] | 0))]++;
    let sum = 0; for (let i = 0; i < 256; i++) sum += i * hist[i];
    let sB = 0, wB = 0, best = 0, thr = 128;
    for (let t = 0; t < 256; t++) {
      wB += hist[t]; if (!wB) continue;
      const wF = N - wB; if (!wF) break;
      sB += t * hist[t];
      const mB = sB / wB, mF = (sum - sB) / wF, v = wB * wF * (mB - mF) * (mB - mF);
      if (v > best) { best = v; thr = t; }
    }
    const out = [];
    for (const bright of [true, false]) {
      const mask = new Uint8Array(N);
      for (let i = 0; i < N; i++) mask[i] = bright ? (lum[i] > thr ? 1 : 0) : (lum[i] <= thr ? 1 : 0);
      const lab = new Int32Array(N);
      let bestLab = 0, bestSize = 0, cur = 0, bestTouch = 0;
      const st = [];
      for (let i = 0; i < N; i++) {
        if (!mask[i] || lab[i]) continue;
        cur++; let size = 0, touch = 0; st.push(i); lab[i] = cur;
        while (st.length) {
          const j = st.pop(); size++;
          const x = j % w, y = (j / w) | 0;
          if (x === 0 || y === 0 || x === w - 1 || y === h - 1) touch++;
          if (x > 0 && mask[j - 1] && !lab[j - 1]) { lab[j - 1] = cur; st.push(j - 1); }
          if (x < w - 1 && mask[j + 1] && !lab[j + 1]) { lab[j + 1] = cur; st.push(j + 1); }
          if (y > 0 && mask[j - w] && !lab[j - w]) { lab[j - w] = cur; st.push(j - w); }
          if (y < h - 1 && mask[j + w] && !lab[j + w]) { lab[j + w] = cur; st.push(j + w); }
        }
        if (size > bestSize) { bestSize = size; bestLab = cur; bestTouch = touch; }
      }
      if (!bestLab || bestSize < N * 0.06) continue;
      if (!bright && bestTouch > (w + h) * 0.2) continue; // dark blob = background, not a page
      // boundary points of the blob
      const pts = [];
      for (let y = 0; y < h; y++) {
        let first = -1, last = -1;
        for (let x = 0; x < w; x++) if (lab[y * w + x] === bestLab) { if (first < 0) first = x; last = x; }
        if (first >= 0) { pts.push([first, y]); if (last !== first) pts.push([last, y]); }
      }
      const hull = convexHull(pts);
      if (hull.length < 4) continue;
      out.push(reduceToQuad(hull));
    }
    return out;
  }

  function convexHull(pts) {
    pts = pts.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
    const lower = [], upper = [];
    for (const p of pts) { while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop(); lower.push(p); }
    for (let i = pts.length - 1; i >= 0; i--) { const p = pts[i]; while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop(); upper.push(p); }
    upper.pop(); lower.pop();
    return lower.concat(upper);
  }

  // Drop hull vertices one by one, each time the one whose removal loses least area.
  function reduceToQuad(hull) {
    let p = hull.slice();
    while (p.length > 4) {
      let bi = 0, ba = Infinity;
      for (let i = 0; i < p.length; i++) {
        const a = p[(i + p.length - 1) % p.length], b = p[i], c = p[(i + 1) % p.length];
        const ar = Math.abs((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]));
        if (ar < ba) { ba = ar; bi = i; }
      }
      p.splice(bi, 1);
    }
    return order(p);
  }

  /** Find the document outline. Returns {quad:[[x,y]x4] TL,TR,BR,BL, score} or null. */
  E.detect = function (img, opts) {
    opts = opts || {};
    const ed = edges(img, opts);
    const { w, h } = ed;
    const lines = houghLines(ed, opts.maxLines || 16);
    const cands = [];
    const minSep = Math.min(w, h) * 0.1;
    const pairs = [];
    for (let i = 0; i < lines.length; i++) {
      for (let j = i + 1; j < lines.length; j++) {
        const a = lines[i], b = lines[j];
        let dth = Math.abs(a.t - b.t); if (dth > 90) dth = 180 - dth;
        if (dth > 35) continue;
        // separation measured at the image centre
        const cx = w / 2, cy = h / 2;
        const da = cx * a.c + cy * a.s - a.rho;
        let db = cx * b.c + cy * b.s - b.rho;
        if (a.c * b.c + a.s * b.s < 0) db = -db;
        if (Math.abs(da - db) < minSep) continue;
        pairs.push([a, b, (a.t + (Math.abs(a.t - b.t) > 90 ? b.t + (b.t < a.t ? 180 : -180) : b.t)) / 2]);
      }
    }
    for (let i = 0; i < pairs.length; i++) {
      for (let j = i + 1; j < pairs.length; j++) {
        const P = pairs[i], Q = pairs[j];
        let dth = Math.abs(((P[2] - Q[2]) % 180 + 180) % 180); if (dth > 90) dth = 180 - dth;
        if (dth < 45) continue;
        const p1 = intersect(P[0], Q[0]), p2 = intersect(P[0], Q[1]), p3 = intersect(P[1], Q[1]), p4 = intersect(P[1], Q[0]);
        if (!p1 || !p2 || !p3 || !p4) continue;
        cands.push(order([p1, p2, p3, p4]));
      }
    }
    for (const q of regionQuads(ed)) cands.push(q);
    let best = null;
    for (const q of cands) {
      const s = scoreQuad(ed, q);
      if (s && (!best || s.score > best.score)) best = { quad: q, score: s.score, support: s.support, quality: s.quality };
    }
    if (!best || best.quality < (opts.minQuality || 0.42)) return null;
    best.quad = best.quad.map(p => [Math.max(0, Math.min(w, p[0])), Math.max(0, Math.min(h, p[1]))]);
    best.lines = lines.length;
    return best;
  };

  E.defaultQuad = function (w, h, inset) {
    const ix = w * (inset == null ? 0.08 : inset), iy = h * (inset == null ? 0.08 : inset);
    return [[ix, iy], [w - ix, iy], [w - ix, h - iy], [ix, h - iy]];
  };

  // ------------------------------------------------------------ geometry
  function solve(A, b) {
    const n = b.length;
    for (let i = 0; i < n; i++) {
      let p = i;
      for (let r = i + 1; r < n; r++) if (Math.abs(A[r][i]) > Math.abs(A[p][i])) p = r;
      [A[i], A[p]] = [A[p], A[i]]; [b[i], b[p]] = [b[p], b[i]];
      const piv = A[i][i] || 1e-12;
      for (let r = i + 1; r < n; r++) {
        const f = A[r][i] / piv;
        for (let c = i; c < n; c++) A[r][c] -= f * A[i][c];
        b[r] -= f * b[i];
      }
    }
    const x = new Array(n).fill(0);
    for (let i = n - 1; i >= 0; i--) {
      let s = b[i];
      for (let c = i + 1; c < n; c++) s -= A[i][c] * x[c];
      x[i] = s / (A[i][i] || 1e-12);
    }
    return x;
  }
  /** Homography mapping src points -> dst points (each 4 [x,y]). Returns 9 numbers. */
  E.homography = function (src, dst) {
    const A = [], b = [];
    for (let i = 0; i < 4; i++) {
      const [x, y] = src[i], [u, v] = dst[i];
      A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]); b.push(u);
      A.push([0, 0, 0, x, y, 1, -v * x, -v * y]); b.push(v);
    }
    const s = solve(A, b);
    return [s[0], s[1], s[2], s[3], s[4], s[5], s[6], s[7], 1];
  };

  /** Width/height ratio of the real rectangle behind a perspective quad
   * (Zhang & He, "Whiteboard scanning"), principal point at image centre. */
  E.aspect = function (quad, imgW, imgH) {
    const [tl, tr, br, bl] = quad;
    const cx = imgW / 2, cy = imgH / 2;
    const m1 = [tl[0] - cx, tl[1] - cy, 1], m2 = [tr[0] - cx, tr[1] - cy, 1], m3 = [bl[0] - cx, bl[1] - cy, 1], m4 = [br[0] - cx, br[1] - cy, 1];
    const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
    const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
    const simple = () => {
      const wt = Math.hypot(tr[0] - tl[0], tr[1] - tl[1]), wb = Math.hypot(br[0] - bl[0], br[1] - bl[1]);
      const hl = Math.hypot(bl[0] - tl[0], bl[1] - tl[1]), hr = Math.hypot(br[0] - tr[0], br[1] - tr[1]);
      return Math.max(wt, wb) / Math.max(hl, hr, 1);
    };
    const k2 = dot(cross(m1, m4), m3) / dot(cross(m2, m4), m3);
    const k3 = dot(cross(m1, m4), m2) / dot(cross(m3, m4), m2);
    const n2 = [k2 * m2[0] - m1[0], k2 * m2[1] - m1[1], k2 * m2[2] - m1[2]];
    const n3 = [k3 * m3[0] - m1[0], k3 * m3[1] - m1[1], k3 * m3[2] - m1[2]];
    const diag = Math.hypot(imgW, imgH);
    if (!isFinite(k2) || !isFinite(k3)) return simple();
    if (Math.abs(n2[2]) < 1e-6 || Math.abs(n3[2]) < 1e-6) {
      const r = Math.sqrt((n2[0] * n2[0] + n2[1] * n2[1]) / (n3[0] * n3[0] + n3[1] * n3[1]));
      return isFinite(r) && r > 0 ? r : simple();
    }
    const f2 = -(n2[0] * n3[0] + n2[1] * n3[1]) / (n2[2] * n3[2]);
    if (!(f2 > 0)) return simple();
    const f = Math.sqrt(f2);
    // camera focal length outside a plausible range means the estimate is noise
    if (f < diag * 0.35 || f > diag * 6) return simple();
    const r = Math.sqrt((n2[0] * n2[0] + n2[1] * n2[1] + n2[2] * n2[2] * f2) / (n3[0] * n3[0] + n3[1] * n3[1] + n3[2] * n3[2] * f2));
    if (!isFinite(r) || r <= 0) return simple();
    const s = simple();
    // perspective estimate can still go wild on near-degenerate quads
    if (r / s > 1.6 || s / r > 1.6) return s;
    return r;
  };

  const PAPER = [1.41421, 1.29412, 1.58565]; // A-series, US Letter, ID card
  /** Output size for a quad: keeps the real proportions, snaps near-standard paper ratios. */
  E.outputSize = function (quad, imgW, imgH, maxSide) {
    let r = E.aspect(quad, imgW, imgH);
    const portrait = r < 1;
    let k = portrait ? 1 / r : r;
    for (const p of PAPER) if (Math.abs(k - p) / p < 0.035) { k = p; break; }
    r = portrait ? 1 / k : k;
    const [tl, tr, br, bl] = quad;
    const hgt = Math.max(Math.hypot(bl[0] - tl[0], bl[1] - tl[1]), Math.hypot(br[0] - tr[0], br[1] - tr[1]));
    const wid = Math.max(Math.hypot(tr[0] - tl[0], tr[1] - tl[1]), Math.hypot(br[0] - bl[0], br[1] - bl[1]));
    // size from the larger measured side, in the true proportions
    let W, H;
    if (wid / r >= hgt) { W = wid; H = wid / r; } else { H = hgt; W = hgt * r; }
    // never beyond maxSide; small captures are enlarged a little so text stays smooth
    const minSide = Math.min(maxSide, 1800);
    const s = Math.max(W, H) >= minSide ? Math.min(1, maxSide / Math.max(W, H)) : Math.min(1.5, minSide / Math.max(W, H));
    return { w: Math.max(16, Math.round(W * s)), h: Math.max(16, Math.round(H * s)), ratio: r };
  };

  /** Perspective-correct `quad` of src into a new outW x outH image (bilinear). */
  E.warp = function (src, quad, outW, outH) {
    const { w, h, d } = dims(src);
    const H = E.homography([[0, 0], [outW, 0], [outW, outH], [0, outH]], quad);
    const out = new Uint8ClampedArray(outW * outH * 4);
    const wm = w - 1, hm = h - 1, w4 = w * 4;
    for (let v = 0; v < outH; v++) {
      const vy = v + 0.5;
      let X = H[0] * 0.5 + H[1] * vy + H[2], Y = H[3] * 0.5 + H[4] * vy + H[5], Z = H[6] * 0.5 + H[7] * vy + H[8];
      let o = v * outW * 4;
      for (let u = 0; u < outW; u++, o += 4) {
        const iz = 1 / Z;
        const x = X * iz - 0.5, y = Y * iz - 0.5;
        X += H[0]; Y += H[3]; Z += H[6];
        let x0 = x | 0, y0 = y | 0;
        if (x < 0) x0 = -1;
        if (y < 0) y0 = -1;
        let fx = x - x0, fy = y - y0;
        if (x0 < 0) { x0 = 0; fx = 0; } else if (x0 >= wm) { x0 = wm - 1; fx = 1; }
        if (y0 < 0) { y0 = 0; fy = 0; } else if (y0 >= hm) { y0 = hm - 1; fy = 1; }
        const i00 = y0 * w4 + x0 * 4, i01 = i00 + w4;
        const gx = 1 - fx;
        // interpolate along x on both rows, then along y
        let t0 = d[i00] * gx + d[i00 + 4] * fx, t1 = d[i01] * gx + d[i01 + 4] * fx;
        out[o] = t0 + (t1 - t0) * fy;
        t0 = d[i00 + 1] * gx + d[i00 + 5] * fx; t1 = d[i01 + 1] * gx + d[i01 + 5] * fx;
        out[o + 1] = t0 + (t1 - t0) * fy;
        t0 = d[i00 + 2] * gx + d[i00 + 6] * fx; t1 = d[i01 + 2] * gx + d[i01 + 6] * fx;
        out[o + 2] = t0 + (t1 - t0) * fy;
        out[o + 3] = 255;
      }
    }
    return { w: outW, h: outH, d: out };
  };

  /** Shrink a quad towards its centre by fraction f (trims background slivers at the edges). */
  E.inset = function (qd, f) {
    const cx = (qd[0][0] + qd[1][0] + qd[2][0] + qd[3][0]) / 4, cy = (qd[0][1] + qd[1][1] + qd[2][1] + qd[3][1]) / 4;
    return qd.map(p => [p[0] + (cx - p[0]) * f, p[1] + (cy - p[1]) * f]);
  };

  // ------------------------------------------------------------ filters
  /** Per-area paper colour (brightest typical pixels), so shadows and tints can be divided out.
   *  Depends only on the image, not on the filter, so it can be computed once and reused. */
  function paperBackground(img) {
    const { w, h, d } = dims(img);
    const s = Math.max(4, Math.ceil(Math.max(w, h) / 110));
    const bw = Math.ceil(w / s), bh = Math.ceil(h / s), B = bw * bh;
    // block statistics only need a sample of each block's pixels
    const step = Math.max(1, Math.floor(s / 6));
    const hist = new Uint32Array(B * 32), cnt = new Uint32Array(B);
    const bx = new Int32Array(w);
    for (let x = 0; x < w; x++) bx[x] = (x / s) | 0;
    for (let y = 0; y < h; y += step) {
      const by = ((y / s) | 0) * bw, row = y * w * 4;
      for (let x = 0; x < w; x += step) {
        const i = row + x * 4, b = by + bx[x];
        hist[b * 32 + ((d[i] * 77 + d[i + 1] * 150 + d[i + 2] * 29) >> 11)]++; cnt[b]++;
      }
    }
    const cut = new Uint8Array(B);
    for (let b = 0; b < B; b++) {
      let acc = 0; const target = cnt[b] * 0.25;
      for (let k = 31; k >= 0; k--) { acc += hist[b * 32 + k]; if (acc >= target) { cut[b] = k; break; } }
    }
    const R = new Float32Array(B), G = new Float32Array(B), Bl = new Float32Array(B), n = new Float32Array(B);
    for (let y = 0; y < h; y += step) {
      const by = ((y / s) | 0) * bw, row = y * w * 4;
      for (let x = 0; x < w; x += step) {
        const i = row + x * 4, b = by + bx[x];
        if (((d[i] * 77 + d[i + 1] * 150 + d[i + 2] * 29) >> 11) >= cut[b]) { R[b] += d[i]; G[b] += d[i + 1]; Bl[b] += d[i + 2]; n[b]++; }
      }
    }
    for (let b = 0; b < B; b++) { const k = n[b] || 1; R[b] /= k; G[b] /= k; Bl[b] /= k; }
    // Blocks much darker than nearby paper are pictures or solid fills, not paper:
    // fill them in from surrounding paper blocks so they keep their colour.
    const L = new Float32Array(B);
    for (let b = 0; b < B; b++) L[b] = 0.299 * R[b] + 0.587 * G[b] + 0.114 * Bl[b];
    const Lm = maxFilter(L, bw, bh, 3);
    const ok = new Uint8Array(B);
    let bad = 0;
    for (let b = 0; b < B; b++) {
      // shadows keep paper's neutral colour; printed colour fills don't
      const mx = Math.max(R[b], G[b], Bl[b]), mn = Math.min(R[b], G[b], Bl[b]);
      const sat = mx > 0 ? (mx - mn) / mx : 0;
      const paper = L[b] >= 0.5 * Lm[b] && !(sat > 0.3 && L[b] < 0.85 * Lm[b]);
      ok[b] = paper ? 1 : 0; if (!paper) bad++;
    }
    for (let iter = 0; bad && iter < 200; iter++) {
      const next = ok.slice();
      for (let y = 0; y < bh; y++) {
        for (let x = 0; x < bw; x++) {
          const b = y * bw + x;
          if (ok[b]) continue;
          let r = 0, g = 0, bb = 0, n = 0;
          for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
            const xx = x + dx, yy = y + dy;
            if (xx < 0 || yy < 0 || xx >= bw || yy >= bh) continue;
            const c = yy * bw + xx;
            if (ok[c]) { r += R[c]; g += G[c]; bb += Bl[c]; n++; }
          }
          if (n) { R[b] = r / n; G[b] = g / n; Bl[b] = bb / n; next[b] = 1; bad--; }
        }
      }
      ok.set(next);
    }
    const out = [blur(R, bw, bh, 1), blur(G, bw, bh, 1), blur(Bl, bw, bh, 1)];
    return { s, bw, bh, w, h, ch: out };
  }
  E.paperBackground = paperBackground;
  E.background = paperBackground;

  const FILTERS = {
    original: null,
    magic: { bp: 0.12, wp: 0.86, gamma: 1.25, sat: 1.35, gray: false },
    enhance: { bp: 0.05, wp: 0.94, gamma: 1.08, sat: 1.12, gray: false },
    gray: { bp: 0.1, wp: 0.86, gamma: 1.3, sat: 0, gray: true },
    bw: { bw: true },
    eco: { bw: true, eco: true }
  };
  E.FILTERS = Object.keys(FILTERS);

  /** Brightness/contrast curve, same maths as CSS `brightness(1+b) contrast(c)`,
   *  so the live preview (CSS) and the saved file match. */
  E.adjustLut = function (bright, contrast) {
    const lut = new Uint8ClampedArray(256), bf = 1 + (bright || 0), c = contrast || 1;
    for (let k = 0; k < 256; k++) lut[k] = Math.round(((k / 255) * bf - 0.5) * c * 255 + 127.5);
    return lut;
  };

  /** Apply a scan filter in place. opts: {bright:-0.4..0.4, contrast:0.6..1.6}.
   *  bg: optional result of E.background(img) to reuse across filters. */
  E.filter = function (img, mode, opts, bg) {
    opts = opts || {};
    const { w, h, d } = dims(img);
    const f = FILTERS[mode];
    const bright = opts.bright || 0, contrast = opts.contrast || 1;
    const adjust = bright !== 0 || contrast !== 1;
    if (f) {
      if (!bg || bg.w !== w || bg.h !== h) bg = paperBackground(img);
      const { s, bw, bh, ch } = bg;
      const [BR, BG, BB] = ch;
      // levels + gamma as a lookup on (pixel / paper), range 0..1.25
      const lut = new Float32Array(1025);
      if (!f.bw) {
        for (let k = 0; k <= 1024; k++) {
          let v = (k / 1024 * 1.25 - f.bp) / (f.wp - f.bp);
          v = v < 0 ? 0 : v > 1 ? 1 : v;
          lut[k] = Math.pow(v, f.gamma) * 255;
        }
      }
      // horizontal interpolation positions, shared by every row
      const X0 = new Int32Array(w), FX = new Float32Array(w);
      for (let x = 0; x < w; x++) {
        let gx = (x + 0.5) / s - 0.5; if (gx < 0) gx = 0; if (gx > bw - 1) gx = bw - 1;
        X0[x] = gx | 0; FX[x] = gx - X0[x];
      }
      // per-row reciprocal of the paper colour at block resolution (+1 pad)
      const rR = new Float32Array(bw + 1), rG = new Float32Array(bw + 1), rB = new Float32Array(bw + 1);
      const K = 1024 / 1.25, t = f.eco ? 0.62 : 0.74, lo = t - 0.07;
      const sat = f.sat;
      for (let y = 0; y < h; y++) {
        let gy = (y + 0.5) / s - 0.5; if (gy < 0) gy = 0; if (gy > bh - 1) gy = bh - 1;
        const y0 = gy | 0, y1 = y0 + 1 < bh ? y0 + 1 : y0, fy = gy - y0;
        const a0 = y0 * bw, a1 = y1 * bw;
        for (let gx = 0; gx < bw; gx++) {
          rR[gx] = 1 / Math.max(24, BR[a0 + gx] + (BR[a1 + gx] - BR[a0 + gx]) * fy);
          rG[gx] = 1 / Math.max(24, BG[a0 + gx] + (BG[a1 + gx] - BG[a0 + gx]) * fy);
          rB[gx] = 1 / Math.max(24, BB[a0 + gx] + (BB[a1 + gx] - BB[a0 + gx]) * fy);
        }
        rR[bw] = rR[bw - 1]; rG[bw] = rG[bw - 1]; rB[bw] = rB[bw - 1];
        let i = y * w * 4;
        for (let x = 0; x < w; x++, i += 4) {
          const x0 = X0[x], fx = FX[x];
          let r = d[i] * (rR[x0] + (rR[x0 + 1] - rR[x0]) * fx);
          let g = d[i + 1] * (rG[x0] + (rG[x0 + 1] - rG[x0]) * fx);
          let b = d[i + 2] * (rB[x0] + (rB[x0 + 1] - rB[x0]) * fx);
          if (f.bw) {
            let v = (0.299 * r + 0.587 * g + 0.114 * b - lo) * 10;
            v = v < 0 ? 0 : v > 1 ? 1 : v;
            d[i] = d[i + 1] = d[i + 2] = v * v * (3 - 2 * v) * 255;
            continue;
          }
          let ir = (r * K) | 0, ig = (g * K) | 0, ib = (b * K) | 0;
          if (ir > 1024) ir = 1024; if (ig > 1024) ig = 1024; if (ib > 1024) ib = 1024;
          r = lut[ir]; g = lut[ig]; b = lut[ib];
          const l = 0.299 * r + 0.587 * g + 0.114 * b;
          if (f.gray) { d[i] = d[i + 1] = d[i + 2] = l; }
          else { d[i] = l + (r - l) * sat; d[i + 1] = l + (g - l) * sat; d[i + 2] = l + (b - l) * sat; }
        }
      }
    }
    if (adjust) {
      const lut = E.adjustLut(bright, contrast);
      for (let i = 0; i < d.length; i += 4) { d[i] = lut[d[i]]; d[i + 1] = lut[d[i + 1]]; d[i + 2] = lut[d[i + 2]]; }
    }
    return img;
  };

  /** Rotate RGBA image by 90/180/270 degrees clockwise. */
  E.rotate = function (img, deg) {
    const { w, h, d } = dims(img);
    deg = ((deg % 360) + 360) % 360;
    if (!deg) return { w, h, d };
    const W = deg === 180 ? w : h, H = deg === 180 ? h : w;
    const o = new Uint8ClampedArray(W * H * 4);
    const s32 = new Uint32Array(d.buffer, d.byteOffset, w * h), o32 = new Uint32Array(o.buffer);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        let X, Y;
        if (deg === 90) { X = h - 1 - y; Y = x; }
        else if (deg === 180) { X = w - 1 - x; Y = h - 1 - y; }
        else { X = y; Y = w - 1 - x; }
        o32[Y * W + X] = s32[y * w + x];
      }
    }
    return { w: W, h: H, d: o };
  };

  // ------------------------------------------------------------ PDF
  const HELV = [278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556, 1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556, 333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584];
  // Unicode -> WinAnsi for the 0x80-0x9F range
  const WIN = { 0x20AC: 0x80, 0x201A: 0x82, 0x0192: 0x83, 0x201E: 0x84, 0x2026: 0x85, 0x2020: 0x86, 0x2021: 0x87, 0x02C6: 0x88, 0x2030: 0x89, 0x0160: 0x8A, 0x2039: 0x8B, 0x0152: 0x8C, 0x017D: 0x8E, 0x2018: 0x91, 0x2019: 0x92, 0x201C: 0x93, 0x201D: 0x94, 0x2022: 0x95, 0x2013: 0x96, 0x2014: 0x97, 0x02DC: 0x98, 0x2122: 0x99, 0x0161: 0x9A, 0x203A: 0x9B, 0x0153: 0x9C, 0x017E: 0x9E, 0x0178: 0x9F };
  function winAnsi(str) {
    const out = [];
    for (const ch of str) {
      const c = ch.codePointAt(0);
      if (c >= 32 && c < 127) out.push(c);
      else if (c >= 160 && c <= 255) out.push(c);
      else if (WIN[c]) out.push(WIN[c]);
      else if (c === 9) out.push(32);
      else out.push(63);
    }
    return out;
  }
  function textWidth(bytes) {
    let s = 0;
    for (const b of bytes) s += (b >= 32 && b <= 126) ? HELV[b - 32] : 556;
    return s / 1000;
  }
  function pdfString(s) {
    // PDF text string (for /Title): UTF-16BE hex with BOM
    let hex = 'FEFF';
    for (let i = 0; i < s.length; i++) hex += s.charCodeAt(i).toString(16).padStart(4, '0').toUpperCase();
    return '<' + hex + '>';
  }

  const SIZES = { a4: [595.28, 841.89], letter: [612, 792], legal: [612, 1008] };

  /** Build a PDF. pages: [{jpeg:Uint8Array, w, h, ocr?:{w,h,lines:[{t,x,y,w,h}]}}]
   *  opts: {size:'auto'|'a4'|'letter'|'legal', margin:pt, title} -> Uint8Array */
  E.buildPdf = function (pages, opts) {
    opts = opts || {};
    const enc = new TextEncoder();
    const parts = [];
    let len = 0;
    const offsets = [];
    const put = (x) => { const b = typeof x === 'string' ? enc.encode(x) : x; parts.push(b); len += b.length; };
    const nObj = 3 + pages.length * 3 + 1;
    put(new Uint8Array([...enc.encode('%PDF-1.4\n%'), 0xE2, 0xE3, 0xCF, 0xD3, 10]));
    const obj = (n, body) => { offsets[n] = len; put(n + ' 0 obj\n'); if (typeof body === 'function') body(); else put(body); put('\nendobj\n'); };
    // 1 catalog, 2 pages, 3 font; per page: page, image, content; last: info
    const kids = pages.map((_, i) => (4 + i * 3) + ' 0 R').join(' ');
    obj(1, '<< /Type /Catalog /Pages 2 0 R >>');
    obj(2, `<< /Type /Pages /Kids [${kids}] /Count ${pages.length} >>`);
    obj(3, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
    const f2 = (v) => (Math.round(v * 100) / 100).toString();
    pages.forEach((pg, i) => {
      const pn = 4 + i * 3, im = pn + 1, cn = pn + 2;
      let PW, PH, dx, dy, dw, dh;
      const size = SIZES[opts.size];
      if (!size) {
        // page = image (at an A4-like width so it prints sensibly)
        const target = pg.w >= pg.h ? 841.89 : 595.28;
        const k = target / pg.w;
        PW = pg.w * k; PH = pg.h * k; dx = 0; dy = 0; dw = PW; dh = PH;
      } else {
        let [sw, sh] = size;
        if (pg.w > pg.h) [sw, sh] = [sh, sw];
        PW = sw; PH = sh;
        const m = opts.margin == null ? 0 : opts.margin;
        const k = Math.min((sw - 2 * m) / pg.w, (sh - 2 * m) / pg.h);
        dw = pg.w * k; dh = pg.h * k; dx = (sw - dw) / 2; dy = (sh - dh) / 2;
      }
      obj(pn, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${f2(PW)} ${f2(PH)}] /Resources << /XObject << /Im0 ${im} 0 R >> /Font << /F1 3 0 R >> >> /Contents ${cn} 0 R >>`);
      obj(im, () => {
        put(`<< /Type /XObject /Subtype /Image /Width ${pg.w} /Height ${pg.h} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${pg.jpeg.length} >>\nstream\n`);
        put(pg.jpeg);
        put('\nendstream');
      });
      let cs = `q ${f2(dw)} 0 0 ${f2(dh)} ${f2(dx)} ${f2(dy)} cm /Im0 Do Q\n`;
      if (pg.ocr && pg.ocr.lines && pg.ocr.lines.length) {
        const sx = dw / pg.ocr.w, sy = dh / pg.ocr.h;
        cs += 'BT 3 Tr\n';
        for (const ln of pg.ocr.lines) {
          const bytes = winAnsi(ln.t || '');
          if (!bytes.length) continue;
          const fs = Math.max(1, ln.h * sy * 0.82);
          const tw = textWidth(bytes) * fs;
          const tz = tw > 0 ? Math.max(10, Math.min(500, (ln.w * sx) / tw * 100)) : 100;
          const x = dx + ln.x * sx, y = dy + dh - (ln.y + ln.h) * sy + ln.h * sy * 0.2;
          const hex = bytes.map(b => b.toString(16).padStart(2, '0')).join('');
          cs += `/F1 ${f2(fs)} Tf ${f2(tz)} Tz 1 0 0 1 ${f2(x)} ${f2(y)} Tm <${hex}> Tj\n`;
        }
        cs += 'ET\n';
      }
      const cb = enc.encode(cs);
      obj(cn, () => { put(`<< /Length ${cb.length} >>\nstream\n`); put(cb); put('\nendstream'); });
    });
    const info = nObj;
    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const date = `D:${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
    obj(info, `<< /Title ${pdfString(opts.title || 'Scan')} /Producer (CleanScan) /Creator (CleanScan) /CreationDate (${date}) >>`);
    const xref = len;
    let x = `xref\n0 ${info + 1}\n0000000000 65535 f \n`;
    for (let n = 1; n <= info; n++) x += String(offsets[n]).padStart(10, '0') + ' 00000 n \n';
    put(x);
    put(`trailer\n<< /Size ${info + 1} /Root 1 0 R /Info ${info} 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
    const out = new Uint8Array(len);
    let o = 0;
    for (const p of parts) { out.set(p, o); o += p.length; }
    return out;
  };

  // ------------------------------------------------------------ page processing jobs
  // Runs inside a Web Worker (so the UI never freezes); also callable directly as a fallback.
  // Needs OffscreenCanvas + createImageBitmap (any Chrome/WebView since 2018).
  function quadSpan(qd) {
    let m = 0;
    for (let i = 0; i < 4; i++) m = Math.max(m, Math.hypot(qd[(i + 1) % 4][0] - qd[i][0], qd[(i + 1) % 4][1] - qd[i][1]));
    return m;
  }
  function copyImg(img) { return { w: img.w, h: img.h, d: new Uint8ClampedArray(img.d) }; }
  function ctx2d(c) { const x = c.getContext('2d', { willReadFrequently: true }); x.imageSmoothingEnabled = true; x.imageSmoothingQuality = 'high'; return x; }
  /** Straighten `quad` of the photo into an image of at most maxSide; decodes/downsizes the source only as much as needed. */
  async function warpPhoto(src, ow, oh, quad, maxSide) {
    const sz = E.outputSize(quad, ow, oh, maxSide);
    const k = Math.min(1, Math.max(sz.w, sz.h) * 1.15 / Math.max(1, quadSpan(quad)));
    const sw = Math.max(2, Math.round(ow * k)), sh = Math.max(2, Math.round(oh * k));
    let bmp = src, own = false;
    if (typeof Blob !== 'undefined' && src instanceof Blob) {
      own = true;
      try { bmp = await createImageBitmap(src, k < 1 ? { resizeWidth: sw, resizeHeight: sh, resizeQuality: 'high' } : {}); }
      catch (e) { bmp = await createImageBitmap(src); }
    }
    const c = new OffscreenCanvas(sw, sh), x = ctx2d(c);
    x.drawImage(bmp, 0, 0, sw, sh);
    if (own && bmp.close) bmp.close();
    const px = x.getImageData(0, 0, sw, sh);
    const qk = E.inset(quad.map(p => [p[0] * k, p[1] * k]), 0.004);
    return E.warp({ w: sw, h: sh, d: px.data }, qk, sz.w, sz.h);
  }
  function shrink(img, maxSide) {
    const k = Math.min(1, maxSide / Math.max(img.w, img.h));
    const c = new OffscreenCanvas(img.w, img.h);
    c.getContext('2d').putImageData(new ImageData(img.d, img.w, img.h), 0, 0);
    const w = Math.max(1, Math.round(img.w * k)), h = Math.max(1, Math.round(img.h * k));
    const t = new OffscreenCanvas(w, h), x = ctx2d(t);
    x.drawImage(c, 0, 0, w, h);
    return { w, h, d: x.getImageData(0, 0, w, h).data };
  }
  async function encode(img, rot, quality, thumbW) {
    let c = new OffscreenCanvas(img.w, img.h);
    c.getContext('2d').putImageData(new ImageData(img.d, img.w, img.h), 0, 0);
    if (rot) {
      const r = new OffscreenCanvas(rot % 180 ? img.h : img.w, rot % 180 ? img.w : img.h), x = r.getContext('2d');
      x.translate(r.width / 2, r.height / 2);
      x.rotate(rot * Math.PI / 180);
      x.drawImage(c, -img.w / 2, -img.h / 2);
      c = r;
    }
    const blob = await c.convertToBlob({ type: 'image/jpeg', quality: quality || 0.86 });
    const tk = Math.min(1, (thumbW || 360) / c.width);
    const t = new OffscreenCanvas(Math.max(1, Math.round(c.width * tk)), Math.max(1, Math.round(c.height * tk)));
    ctx2d(t).drawImage(c, 0, 0, t.width, t.height);
    const thumb = await t.convertToBlob({ type: 'image/jpeg', quality: 0.8 });
    return { blob, thumb, w: c.width, h: c.height };
  }
  let prepared = null; // enhance-screen state: straightened preview + its paper background
  /** One processing request. Returns {result..., transfer:[ArrayBuffer]} */
  E.process = async function (m) {
    if (m.op === 'prepare') {
      const base = await warpPhoto(m.src, m.ow, m.oh, m.quad, m.max);
      const mini = shrink(base, m.mini || 200);
      prepared = { key: m.key, base, bg: paperBackground(base), mini, miniBg: paperBackground(mini) };
      return { id: m.id, w: base.w, h: base.h };
    }
    if (m.op === 'chips') {
      if (!prepared || prepared.key !== m.key) throw new Error('stale');
      const chips = m.filters.map(f => { const c = copyImg(prepared.mini); E.filter(c, f, {}, prepared.miniBg); return { f, w: c.w, h: c.h, buf: c.d.buffer }; });
      return { id: m.id, chips, transfer: chips.map(c => c.buf) };
    }
    if (m.op === 'preview') {
      if (!prepared || prepared.key !== m.key) throw new Error('stale');
      const c = copyImg(prepared.base);
      E.filter(c, m.filter, {}, prepared.bg);
      return { id: m.id, key: m.key, filter: m.filter, w: c.w, h: c.h, buf: c.d.buffer, transfer: [c.d.buffer] };
    }
    if (m.op === 'release') { prepared = null; return { id: m.id }; }
    if (m.op === 'render') {
      const img = await warpPhoto(m.src, m.ow, m.oh, m.quad, m.maxOut);
      E.filter(img, m.filter, { bright: (m.bright || 0) / 100, contrast: 1 + (m.contrast || 0) / 100 });
      const r = await encode(img, m.rot || 0, m.quality, m.thumbW);
      return Object.assign({ id: m.id }, r);
    }
    throw new Error('unknown op ' + m.op);
  };

  const inWorker = typeof importScripts === 'function' && typeof document === 'undefined' && typeof module === 'undefined';
  if (inWorker) {
    self.onmessage = async e => {
      const m = e.data;
      try {
        const r = await E.process(m);
        const transfer = r.transfer || [];
        delete r.transfer;
        self.postMessage(r, transfer);
      } catch (err) {
        self.postMessage({ id: m.id, error: String((err && err.message) || err) });
      }
    };
  }

  if (typeof module !== 'undefined' && module.exports) module.exports = E;
  else root.CSEngine = E;
})(typeof self !== 'undefined' ? self : this);
