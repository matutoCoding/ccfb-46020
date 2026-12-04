// 数学 / 几何 / 颜色 基础工具（无 DOM 依赖，可在 Worker 与 Node 脚本中复用）

export type Vec3 = [number, number, number];
export type Mat4 = Float32Array; // 列主序 4x4

export const clamp = (v: number, lo: number, hi: number) => (v < lo ? lo : v > hi ? hi : v);
export const lerp = (a: number, b: number, t: number) => a + (b - a) * t;

/** 确定性伪随机数发生器（mulberry32），保证测试数据可复现 */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 高斯随机（Box-Muller） */
export function gaussian(rng: () => number): number {
  let u = 0, v = 0;
  while (u === 0) u = rng();
  while (v === 0) v = rng();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

// ---------------- 矩阵（列主序，与 WebGL 一致） ----------------

export function mat4Identity(): Mat4 {
  const m = new Float32Array(16);
  m[0] = m[5] = m[10] = m[15] = 1;
  return m;
}

export function mat4Perspective(fovyRad: number, aspect: number, near: number, far: number): Mat4 {
  const f = 1 / Math.tan(fovyRad / 2);
  const nf = 1 / (near - far);
  const m = new Float32Array(16);
  m[0] = f / aspect;
  m[5] = f;
  m[10] = (far + near) * nf;
  m[11] = -1;
  m[14] = 2 * far * near * nf;
  return m;
}

export function mat4LookAt(eye: Vec3, center: Vec3, up: Vec3): Mat4 {
  let zx = eye[0] - center[0], zy = eye[1] - center[1], zz = eye[2] - center[2];
  let zl = Math.hypot(zx, zy, zz) || 1;
  zx /= zl; zy /= zl; zz /= zl;
  let xx = up[1] * zz - up[2] * zy;
  let xy = up[2] * zx - up[0] * zz;
  let xz = up[0] * zy - up[1] * zx;
  const xl = Math.hypot(xx, xy, xz) || 1;
  xx /= xl; xy /= xl; xz /= xl;
  const yx = zy * xz - zz * xy;
  const yy = zz * xx - zx * xz;
  const yz = zx * xy - zy * xx;
  const m = new Float32Array(16);
  m[0] = xx; m[1] = yx; m[2] = zx; m[3] = 0;
  m[4] = xy; m[5] = yy; m[6] = zy; m[7] = 0;
  m[8] = xz; m[9] = yz; m[10] = zz; m[11] = 0;
  m[12] = -(xx * eye[0] + xy * eye[1] + xz * eye[2]);
  m[13] = -(yx * eye[0] + yy * eye[1] + yz * eye[2]);
  m[14] = -(zx * eye[0] + zy * eye[1] + zz * eye[2]);
  m[15] = 1;
  return m;
}

/** m = a * b（列主序） */
export function mat4Multiply(a: Mat4, b: Mat4): Mat4 {
  const out = new Float32Array(16);
  for (let c = 0; c < 4; c++) {
    for (let r = 0; r < 4; r++) {
      out[c * 4 + r] =
        a[0 * 4 + r] * b[c * 4 + 0] +
        a[1 * 4 + r] * b[c * 4 + 1] +
        a[2 * 4 + r] * b[c * 4 + 2] +
        a[3 * 4 + r] * b[c * 4 + 3];
    }
  }
  return out;
}

/** 通用 4x4 矩阵求逆（列主序输入输出），失败返回 null */
export function mat4Invert(m: Mat4): Mat4 | null {
  // 取行主序矩阵
  const M: number[][] = [];
  for (let r = 0; r < 4; r++) {
    const row = [m[r], m[4 + r], m[8 + r], m[12 + r]];
    M.push([...row, r === 0 ? 1 : 0, r === 1 ? 1 : 0, r === 2 ? 1 : 0, r === 3 ? 1 : 0]);
  }
  for (let col = 0; col < 4; col++) {
    let piv = col;
    for (let r = col + 1; r < 4; r++) if (Math.abs(M[r][col]) > Math.abs(M[piv][col])) piv = r;
    if (Math.abs(M[piv][col]) < 1e-12) return null;
    if (piv !== col) { const t = M[col]; M[col] = M[piv]; M[piv] = t; }
    const pv = M[col][col];
    for (let c = 0; c < 8; c++) M[col][c] /= pv;
    for (let r = 0; r < 4; r++) {
      if (r === col) continue;
      const f = M[r][col];
      if (f === 0) continue;
      for (let c = 0; c < 8; c++) M[r][c] -= f * M[col][c];
    }
  }
  const out = new Float32Array(16);
  for (let r = 0; r < 4; r++) for (let c = 0; c < 4; c++) out[c * 4 + r] = M[r][4 + c];
  return out;
}

/** 用矩阵变换点（齐次），返回 xyz 与齐次 w */
export function mat4Transform(m: Mat4, x: number, y: number, z: number): [number, number, number, number] {
  const w = m[3] * x + m[7] * y + m[11] * z + m[15];
  return [
    m[0] * x + m[4] * y + m[8] * z + m[12],
    m[1] * x + m[5] * y + m[9] * z + m[13],
    m[2] * x + m[6] * y + m[10] * z + m[14],
    w,
  ];
}

// ---------------- 颜色 ----------------

/** 高度色带：深蓝(低) -> 青 -> 绿 -> 黄 -> 红(高)，返回 RGB 0-255 */
export function heightColor(t: number): [number, number, number] {
  t = clamp(t, 0, 1);
  const stops: [number, [number, number, number]][] = [
    [0.0, [38, 62, 160]],
    [0.25, [30, 150, 200]],
    [0.5, [46, 178, 92]],
    [0.75, [230, 200, 60]],
    [1.0, [214, 64, 48]],
  ];
  for (let i = 0; i < stops.length - 1; i++) {
    const [t0, c0] = stops[i];
    const [t1, c1] = stops[i + 1];
    if (t >= t0 && t <= t1) {
      const k = (t - t0) / (t1 - t0);
      return [
        Math.round(lerp(c0[0], c1[0], k)),
        Math.round(lerp(c0[1], c1[1], k)),
        Math.round(lerp(c0[2], c1[2], k)),
      ];
    }
  }
  return stops[stops.length - 1][1];
}

/** 地面点颜色（棕褐） */
export const GROUND_COLOR: [number, number, number] = [150, 118, 82];
/** 未分类/噪声颜色 */
export const NOISE_COLOR: [number, number, number] = [120, 124, 130];

/** 为单木生成区分度高的颜色（黄金角色相散布） */
export function treeColor(id: number, seed = 7): [number, number, number] {
  const hue = ((id * 137.508 + seed * 47) % 360) / 360;
  const sat = 0.62 + ((id * 31 + seed) % 20) / 100;
  const lig = 0.42 + ((id * 17 + seed * 3) % 16) / 100;
  return hslToRgb(hue, sat, lig);
}

export function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  if (s === 0) return [Math.round(l * 255), Math.round(l * 255), Math.round(l * 255)];
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const f = (t: number) => {
    if (t < 0) t += 1;
    if (t > 1) t -= 1;
    if (t < 1 / 6) return p + (q - p) * 6 * t;
    if (t < 1 / 2) return q;
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
    return p;
  };
  return [Math.round(f(h + 1 / 3) * 255), Math.round(f(h) * 255), Math.round(f(h - 1 / 3) * 255)];
}

// ---------------- 二维几何 / 圆拟合 ----------------

export interface Circle { cx: number; cy: number; r: number; }

/** 三点定圆 */
export function circleFrom3Points(
  x1: number, y1: number, x2: number, y2: number, x3: number, y3: number
): Circle | null {
  const d = 2 * (x1 * (y2 - y3) + x2 * (y3 - y1) + x3 * (y1 - y2));
  if (Math.abs(d) < 1e-12) return null;
  const s1 = x1 * x1 + y1 * y1, s2 = x2 * x2 + y2 * y2, s3 = x3 * x3 + y3 * y3;
  const ux = (s1 * (y2 - y3) + s2 * (y3 - y1) + s3 * (y1 - y2)) / d;
  const uy = (s1 * (x3 - x2) + s2 * (x1 - x3) + s3 * (x2 - x1)) / d;
  const r = Math.hypot(x1 - ux, y1 - uy);
  if (!isFinite(r) || r <= 0) return null;
  return { cx: ux, cy: uy, r };
}

/** 3x3 线性方程组求解（高斯-约当消元） */
export function solveLinear3(A: number[][], b: number[]): number[] | null {
  const M = [
    [A[0][0], A[0][1], A[0][2], b[0]],
    [A[1][0], A[1][1], A[1][2], b[1]],
    [A[2][0], A[2][1], A[2][2], b[2]],
  ];
  for (let col = 0; col < 3; col++) {
    let piv = col;
    for (let r = col + 1; r < 3; r++) if (Math.abs(M[r][col]) > Math.abs(M[piv][col])) piv = r;
    if (Math.abs(M[piv][col]) < 1e-14) return null;
    if (piv !== col) { const t = M[col]; M[col] = M[piv]; M[piv] = t; }
    for (let r = 0; r < 3; r++) {
      if (r === col) continue;
      const f = M[r][col] / M[col][col];
      for (let c = col; c < 4; c++) M[r][c] -= f * M[col][c];
    }
  }
  return [M[0][3] / M[0][0], M[1][3] / M[1][1], M[2][3] / M[2][2]];
}

/**
 * 最小二乘圆拟合（Kåsa 代数拟合）。
 * xs/ys 为等长坐标数组，n 为点数。返回圆与径向 RMSE（毫米）。
 */
export function fitCircleLS(xs: ArrayLike<number>, ys: ArrayLike<number>, n: number): { circle: Circle; rmseMm: number } | null {
  let sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0, sxxx = 0, syyy = 0, sxyy = 0, sxxy = 0;
  for (let i = 0; i < n; i++) {
    const x = xs[i], y = ys[i];
    const x2 = x * x, y2 = y * y;
    sx += x; sy += y;
    sxx += x2; syy += y2; sxy += x * y;
    sxxx += x2 * x; syyy += y2 * y;
    sxyy += x * y2; sxxy += x2 * y;
  }
  const A = [
    [sxx, sxy, sx],
    [sxy, syy, sy],
    [sx, sy, n],
  ];
  const b = [-(sxxx + sxyy), -(syyy + sxxy), -(sxx + syy)];
  const sol = solveLinear3(A, b);
  if (!sol) return null;
  const [D, E, F] = sol;
  const cx = -D / 2, cy = -E / 2;
  const r2 = (D * D + E * E) / 4 - F;
  if (r2 <= 0 || !isFinite(r2)) return null;
  const r = Math.sqrt(r2);
  let se = 0;
  for (let i = 0; i < n; i++) {
    const e = Math.hypot(xs[i] - cx, ys[i] - cy) - r;
    se += e * e;
  }
  return { circle: { cx, cy, r }, rmseMm: Math.sqrt(se / n) * 1000 };
}

export interface RansacCircleResult {
  circle: Circle;
  rmseMm: number;
  inliers: number;
  total: number;
  inlierRatio: number;
  inlierIdx: Int32Array;
}

/**
 * RANSAC 圆拟合 + 内点最小二乘精修（胸径测量核心）。
 * 对胸高切片点做稳健圆拟合，抗枝叶/噪声干扰。
 */
export function ransacCircle(
  xs: ArrayLike<number>,
  ys: ArrayLike<number>,
  n: number,
  opts: {
    iterations?: number;
    toleranceM?: number;
    minInlierRatio?: number;
    rMin?: number;
    rMax?: number;
    rng?: () => number;
  } = {}
): RansacCircleResult | null {
  if (n < 8) return null;
  const iterations = opts.iterations ?? 400;
  const tol = opts.toleranceM ?? 0.012;
  const rMin = opts.rMin ?? 0.04;
  const rMax = opts.rMax ?? 0.30;
  const rng = opts.rng ?? Math.random;
  const minInlierRatio = opts.minInlierRatio ?? 0.55;

  let best: { circle: Circle; idx: number[]; score: number } | null = null;
  const pick3 = [0, 0, 0];
  for (let it = 0; it < iterations; it++) {
    for (let k = 0; k < 3; k++) {
      let j = (rng() * n) | 0;
      let guard = 0;
      while ((j === pick3[0] || j === pick3[1] || j === pick3[2]) && guard++ < 20) j = (rng() * n) | 0;
      pick3[k] = j;
    }
    const c = circleFrom3Points(xs[pick3[0]], ys[pick3[0]], xs[pick3[1]], ys[pick3[1]], xs[pick3[2]], ys[pick3[2]]);
    if (!c || c.r < rMin || c.r > rMax) continue;
    const inl: number[] = [];
    for (let i = 0; i < n; i++) {
      if (Math.abs(Math.hypot(xs[i] - c.cx, ys[i] - c.cy) - c.r) <= tol) inl.push(i);
    }
    if (inl.length < 8) continue;
    let se = 0;
    for (const i of inl) {
      const e = Math.hypot(xs[i] - c.cx, ys[i] - c.cy) - c.r;
      se += e * e;
    }
    const rmse = Math.sqrt(se / inl.length);
    const score = inl.length - rmse * 2000;
    if (!best || score > best.score) best = { circle: c, idx: inl, score };
    if (inl.length / n >= 0.98 && rmse < 0.004) break;
  }

  if (!best || best.idx.length / n < minInlierRatio) {
    const ls = fitCircleLS(xs, ys, n);
    if (!ls || ls.circle.r < rMin || ls.circle.r > rMax) return null;
    return {
      circle: ls.circle, rmseMm: ls.rmseMm, inliers: n, total: n, inlierRatio: 1,
      inlierIdx: Int32Array.from({ length: n }, (_, i) => i),
    };
  }

  // 内点 LS 精修 + 紧容差重选 + 再 LS
  const gather = (idx: number[]) => {
    const ix = new Float64Array(idx.length), iy = new Float64Array(idx.length);
    idx.forEach((gi, k) => { ix[k] = xs[gi]; iy[k] = ys[gi]; });
    return { ix, iy };
  };
  const first = gather(best.idx);
  const ls = fitCircleLS(first.ix, first.iy, best.idx.length);
  let finalCircle = best.circle;
  let finalIdx = best.idx;
  let rmseMm = 0;
  if (ls) {
    finalCircle = ls.circle;
    const tol2 = tol * 0.8;
    const inl2: number[] = [];
    let se = 0;
    for (let i = 0; i < n; i++) {
      const e = Math.hypot(xs[i] - finalCircle.cx, ys[i] - finalCircle.cy) - finalCircle.r;
      if (Math.abs(e) <= tol2) { inl2.push(i); se += e * e; }
    }
    if (inl2.length >= 8) {
      finalIdx = inl2;
      rmseMm = Math.sqrt(se / inl2.length) * 1000;
      const g2 = gather(inl2);
      const ls2 = fitCircleLS(g2.ix, g2.iy, inl2.length);
      if (ls2) { finalCircle = ls2.circle; rmseMm = ls2.rmseMm; }
    } else {
      rmseMm = ls.rmseMm;
    }
  }
  return {
    circle: finalCircle, rmseMm, inliers: finalIdx.length, total: n,
    inlierRatio: finalIdx.length / n, inlierIdx: Int32Array.from(finalIdx),
  };
}

/** 二维凸包（Andrew monotone chain），返回逆时针凸包顶点 */
export function convexHullFlat(xy: Float32Array | Float64Array | number[], n: number, stride = 2): [number, number][] {
  const pts: [number, number][] = [];
  for (let i = 0; i < n; i++) pts.push([xy[i * stride], xy[i * stride + 1]]);
  return convexHullPoints(pts);
}

export function convexHullPoints(pts: [number, number][]): [number, number][] {
  if (pts.length <= 2) return pts.slice();
  const sorted = pts.slice().sort((a, b) => (a[0] - b[0]) || (a[1] - b[1]));
  const cross = (o: [number, number], a: [number, number], b: [number, number]) =>
    (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower: [number, number][] = [];
  for (const p of sorted) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 1e-12) lower.pop();
    lower.push(p);
  }
  const upper: [number, number][] = [];
  for (let i = sorted.length - 1; i >= 0; i--) {
    const p = sorted[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 1e-12) upper.pop();
    upper.push(p);
  }
  lower.pop(); upper.pop();
  return lower.concat(upper);
}

/** 多边形面积（鞋带公式，绝对值，平方米） */
export function polygonArea(hull: [number, number][]): number {
  let a = 0;
  for (let i = 0; i < hull.length; i++) {
    const [x1, y1] = hull[i];
    const [x2, y2] = hull[(i + 1) % hull.length];
    a += x1 * y2 - x2 * y1;
  }
  return Math.abs(a / 2);
}

/** 凸包最大跨度（米） */
export function hullMaxSpan(hull: [number, number][]): number {
  let maxD = 0;
  for (let i = 0; i < hull.length; i++) {
    for (let j = i + 1; j < hull.length; j++) {
      const d = Math.hypot(hull[i][0] - hull[j][0], hull[i][1] - hull[j][1]);
      if (d > maxD) maxD = d;
    }
  }
  return maxD;
}

/** 射线与轴对齐包围盒相交（slab 法），返回 [tmin,tmax] 或 null */
export function rayAABB(
  ox: number, oy: number, oz: number,
  dx: number, dy: number, dz: number,
  mn: Vec3, mx: Vec3
): [number, number] | null {
  let tmin = -Infinity, tmax = Infinity;
  const o = [ox, oy, oz], d = [dx, dy, dz], lo = [mn[0], mn[1], mn[2]], hi = [mx[0], mx[1], mx[2]];
  for (let i = 0; i < 3; i++) {
    if (Math.abs(d[i]) < 1e-12) {
      if (o[i] < lo[i] || o[i] > hi[i]) return null;
    } else {
      let t1 = (lo[i] - o[i]) / d[i];
      let t2 = (hi[i] - o[i]) / d[i];
      if (t1 > t2) { const t = t1; t1 = t2; t2 = t; }
      tmin = Math.max(tmin, t1);
      tmax = Math.min(tmax, t2);
      if (tmin > tmax) return null;
    }
  }
  return [tmin, tmax];
}
