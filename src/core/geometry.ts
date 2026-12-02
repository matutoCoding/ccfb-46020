// 几何工具 + 稳健圆拟合 (胸径测量核心)
//
// 胸径测量流程:
//   1. 取每棵树 1.25~1.35m (相对地面) 高度带的树干点
//   2. 用 RANSAC 圆拟合剔除枝条/噪声/邻树混入点
//   3. 对内点做代数最小二乘 (Kasa) 精拟合
//   4. 必要时做一次加权/迭代重拟合
// 合成真值下直径误差目标 < 1cm (即半径误差 < 5mm)。

export interface Circle {
  cx: number;
  cy: number;
  r: number;
}

export interface CircleFitResult extends Circle {
  /** 内点 (参与最终拟合) 索引 */
  inliers: number[];
  /** 径向残差 RMS (米) */
  rmse: number;
  /** 最大内点残差 (米) */
  maxResidual: number;
  /** 内点占比 */
  inlierRatio: number;
  /** RANSAC 迭代次数 */
  iterations: number;
}

/** 三点定圆 (外接圆); 共线返回 null */
export function circleFrom3(
  x1: number, y1: number,
  x2: number, y2: number,
  x3: number, y3: number,
): Circle | null {
  const d = 2 * (x1 * (y2 - y3) + x2 * (y3 - y1) + x3 * (y1 - y2));
  if (Math.abs(d) < 1e-12) return null;
  const s1 = x1 * x1 + y1 * y1;
  const s2 = x2 * x2 + y2 * y2;
  const s3 = x3 * x3 + y3 * y3;
  const cx = (s1 * (y2 - y3) + s2 * (y3 - y1) + s3 * (y1 - y2)) / d;
  const cy = (s1 * (x3 - x2) + s2 * (x1 - x3) + s3 * (x2 - x1)) / d;
  const r = Math.hypot(x1 - cx, y1 - cy);
  return { cx, cy, r };
}

/**
 * Kasa 代数最小二乘圆拟合:
 *   x^2 + y^2 + D x + E y + F = 0
 *   cx = -D/2, cy = -E/2, r = sqrt((D^2+E^2)/4 - F)
 * 输入为点坐标数组与可选的参与索引。
 */
export function fitCircleLS(
  xs: ArrayLike<number>,
  ys: ArrayLike<number>,
  indices?: ArrayLike<number>,
): Circle & { rmse: number } {
  const n = indices ? indices.length : xs.length;
  if (n < 3) return { cx: 0, cy: 0, r: 0, rmse: Infinity };

  // 正规方程 (3x3), 用累加和
  let sX = 0, sY = 0, sXX = 0, sYY = 0, sXY = 0;
  let sXXX = 0, sYYY = 0, sXYY = 0, sYXX = 0;
  for (let k = 0; k < n; k++) {
    const i = indices ? indices[k] : k;
    const x = xs[i];
    const y = ys[i];
    const x2 = x * x;
    const y2 = y * y;
    sX += x; sY += y;
    sXX += x2; sYY += y2; sXY += x * y;
    sXXX += x2 * x; sYYY += y2 * y;
    sXYY += x * y2; sYXX += y * x2;
  }
  // [sXX sXY sX; sXY sYY sY; sX sY n] [D E F]^T = -[sXXX+sXYY; sYYY+sYXX; sXX+sYY]
  const a00 = sXX, a01 = sXY, a02 = sX;
  const a10 = sXY, a11 = sYY, a12 = sY;
  const a20 = sX, a21 = sY, a22 = n;
  const b0 = -(sXXX + sXYY);
  const b1 = -(sYYY + sYXX);
  const b2 = -(sXX + sYY);

  const det =
    a00 * (a11 * a22 - a12 * a21) -
    a01 * (a10 * a22 - a12 * a20) +
    a02 * (a10 * a21 - a11 * a20);
  if (Math.abs(det) < 1e-18) return { cx: 0, cy: 0, r: 0, rmse: Infinity };

  const d0 =
    b0 * (a11 * a22 - a12 * a21) -
    a01 * (b1 * a22 - a12 * b2) +
    a02 * (b1 * a21 - a11 * b2);
  const d1 =
    a00 * (b1 * a22 - a12 * b2) -
    b0 * (a10 * a22 - a12 * a20) +
    a02 * (a10 * b2 - b1 * a20);
  const d2 =
    a00 * (a11 * b2 - b1 * a21) -
    a01 * (a10 * b2 - b1 * a20) +
    b0 * (a10 * a21 - a11 * a20);

  const D = d0 / det;
  const E = d1 / det;
  const F = d2 / det;
  const cx = -D / 2;
  const cy = -E / 2;
  const r2 = (D * D + E * E) / 4 - F;
  if (r2 <= 0) return { cx, cy, r: 0, rmse: Infinity };
  const r = Math.sqrt(r2);

  let se = 0;
  for (let k = 0; k < n; k++) {
    const i = indices ? indices[k] : k;
    const d = Math.hypot(xs[i] - cx, ys[i] - cy);
    const e = d - r;
    se += e * e;
  }
  return { cx, cy, r, rmse: Math.sqrt(se / n) };
}

export interface RansacCircleOptions {
  /** 径向内点阈值 (米), 默认 0.012 (12mm) */
  threshold?: number;
  /** 最大迭代, 默认 400 */
  iterations?: number;
  /** 随机种子 */
  seed?: number;
  /** 最少内点数 */
  minInliers?: number;
  /** 精拟合后是否迭代重选内点 */
  refine?: boolean;
}

/**
 * RANSAC + LS 精拟合圆。
 * 对树干胸高切片: 树干点近似圆环 (带激光噪声 ~3-8mm), 夹杂枝条/邻树/地面点。
 */
export function fitCircleRobust(
  xs: ArrayLike<number>,
  ys: ArrayLike<number>,
  opts: RansacCircleOptions = {},
): CircleFitResult | null {
  const threshold = opts.threshold ?? 0.012;
  const maxIter = opts.iterations ?? 400;
  const minInliers = opts.minInliers ?? 12;
  const doRefine = opts.refine ?? true;
  const n = xs.length;
  if (n < 8) return null;

  // 确定性随机
  let seed = (opts.seed ?? 1234567) >>> 0;
  const rand = () => {
    seed = (seed + 0x6d2b79f5) >>> 0;
    let t = seed;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  let bestInliers: number[] = [];
  let bestCircle: Circle | null = null;
  let bestCount = 0;
  let bestRmse = Infinity;

  const residualOf = (c: Circle, i: number) =>
    Math.abs(Math.hypot(xs[i] - c.cx, ys[i] - c.cy) - c.r);

  const iterCount = Math.min(maxIter, Math.max(60, n * 2));
  for (let it = 0; it < iterCount; it++) {
    const i1 = Math.floor(rand() * n);
    let i2 = Math.floor(rand() * n);
    let i3 = Math.floor(rand() * n);
    if (i2 === i1) i2 = (i2 + 1) % n;
    if (i3 === i1 || i3 === i2) i3 = (i3 + 1 + Math.floor(rand() * (n - 1))) % n;
    const c = circleFrom3(xs[i1], ys[i1], xs[i2], ys[i2], xs[i3], ys[i3]);
    if (!c || !isFinite(c.r) || c.r < 0.02 || c.r > 1.2) continue;

    const inl: number[] = [];
    for (let i = 0; i < n; i++) {
      if (residualOf(c, i) <= threshold) inl.push(i);
    }
    // 只在内点数刷新纪录时做一次 LS 精算 (最终还有迭代精修), 大幅降低开销
    if (inl.length >= minInliers && inl.length > bestCount) {
      const ls = fitCircleLS(xs, ys, inl);
      if (isFinite(ls.r) && ls.r > 0) {
        bestCount = inl.length;
        bestInliers = inl;
        bestCircle = { cx: ls.cx, cy: ls.cy, r: ls.r };
        bestRmse = ls.rmse;
      }
    }
  }

  if (!bestCircle || bestInliers.length < minInliers) {
    // 兜底: 全部点 LS (数据很干净时也能用)
    const ls = fitCircleLS(xs, ys);
    if (!isFinite(ls.r) || ls.r <= 0) return null;
    const inl: number[] = [];
    for (let i = 0; i < n; i++) if (residualOf(ls, i) <= threshold * 2.5) inl.push(i);
    return finalize(xs, ys, ls, inl.length >= minInliers ? inl : Array.from({ length: n }, (_, i) => i), iterCount, threshold);
  }

  let circle = bestCircle;
  let inliers = bestInliers;

  if (doRefine) {
    // 迭代: 用精拟合圆重选内点 (阈值收紧到 ~1.2*RMSE 与原阈值的较小者)
    for (let round = 0; round < 3; round++) {
      const ls = fitCircleLS(xs, ys, inliers);
      if (!isFinite(ls.r) || ls.r <= 0) break;
      circle = { cx: ls.cx, cy: ls.cy, r: ls.r };
      const thr = Math.min(threshold, Math.max(0.004, ls.rmse * 2.2));
      const newInl: number[] = [];
      for (let i = 0; i < n; i++) {
        if (residualOf(circle, i) <= thr) newInl.push(i);
      }
      if (newInl.length < minInliers) break;
      if (newInl.length === inliers.length && round > 0) {
        inliers = newInl;
        break;
      }
      inliers = newInl;
    }
    const ls = fitCircleLS(xs, ys, inliers);
    circle = { cx: ls.cx, cy: ls.cy, r: ls.r };
  }

  return finalize(xs, ys, circle, inliers, iterCount, threshold);
}

function finalize(
  xs: ArrayLike<number>,
  ys: ArrayLike<number>,
  circle: Circle,
  inliers: number[],
  iterations: number,
  threshold: number,
): CircleFitResult {
  let se = 0;
  let maxR = 0;
  for (const i of inliers) {
    const e = Math.hypot(xs[i] - circle.cx, ys[i] - circle.cy) - circle.r;
    se += e * e;
    const ae = Math.abs(e);
    if (ae > maxR) maxR = ae;
  }
  const rmse = inliers.length ? Math.sqrt(se / inliers.length) : Infinity;
  return {
    cx: circle.cx,
    cy: circle.cy,
    r: circle.r,
    inliers,
    rmse,
    maxResidual: maxR,
    inlierRatio: inliers.length / Math.max(1, xs.length),
    iterations,
  };
}

/** 点集 (xy) 的凸包 (Andrew monotone chain), 返回索引 */
export function convexHullIndices(xs: ArrayLike<number>, ys: ArrayLike<number>): number[] {
  const n = xs.length;
  const idx = Array.from({ length: n }, (_, i) => i).sort((a, b) => xs[a] - xs[b] || ys[a] - ys[b]);
  if (n <= 2) return idx;
  const cross = (o: number, a: number, b: number) =>
    (xs[a] - xs[o]) * (ys[b] - ys[o]) - (ys[a] - ys[o]) * (xs[b] - xs[o]);
  const lower: number[] = [];
  for (const i of idx) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], i) <= 0) lower.pop();
    lower.push(i);
  }
  const upper: number[] = [];
  for (let k = idx.length - 1; k >= 0; k--) {
    const i = idx[k];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], i) <= 0) upper.pop();
    upper.push(i);
  }
  lower.pop();
  upper.pop();
  return lower.concat(upper);
}

/** 凸包面积 (平方米) */
export function polygonArea(xs: ArrayLike<number>, ys: ArrayLike<number>, indices: ArrayLike<number>): number {
  let a = 0;
  const m = indices.length;
  if (m < 3) return 0;
  for (let i = 0; i < m; i++) {
    const j = (i + 1) % m;
    a += xs[indices[i]] * ys[indices[j]] - xs[indices[j]] * ys[indices[i]];
  }
  return Math.abs(a) / 2;
}

/** 凸包在 x / y 方向的宽度 */
export function hullWidths(
  xs: ArrayLike<number>,
  ys: ArrayLike<number>,
  hull: ArrayLike<number>,
): { widthX: number; widthY: number } {
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (let k = 0; k < hull.length; k++) {
    const i = hull[k];
    if (xs[i] < minX) minX = xs[i];
    if (xs[i] > maxX) maxX = xs[i];
    if (ys[i] < minY) minY = ys[i];
    if (ys[i] > maxY) maxY = ys[i];
  }
  return { widthX: maxX - minX, widthY: maxY - minY };
}

/** 5 色/多色树着色 (HSL 黄金角, 保证相邻树颜色差异大) */
export function treeColor(treeId: number): [number, number, number] {
  const hue = ((treeId * 137.508) % 360) / 360;
  // HSL -> RGB, 饱和度 0.72, 亮度 0.58 (深色背景下清晰)
  const s = 0.72;
  const l = 0.6;
  const a = s * Math.min(l, 1 - l);
  const f = (n: number) => {
    const k = (n + hue * 12) % 12;
    return l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1));
  };
  return [f(0), f(8), f(4)];
}

/** 高度着色 ramp (低->高: 蓝绿->黄->红), 返回 0..1 RGB */
export function heightColor(t: number): [number, number, number] {
  const x = Math.max(0, Math.min(1, t));
  // 四段: 深青(0.0) -> 绿(0.33) -> 黄(0.66) -> 红(1.0)
  const stops: [number, [number, number, number]][] = [
    [0.0, [0.10, 0.32, 0.55]],
    [0.3, [0.12, 0.62, 0.42]],
    [0.6, [0.85, 0.78, 0.22]],
    [1.0, [0.86, 0.24, 0.18]],
  ];
  for (let i = 0; i < stops.length - 1; i++) {
    const [t0, c0] = stops[i];
    const [t1, c1] = stops[i + 1];
    if (x <= t1) {
      const k = (x - t0) / (t1 - t0);
      return [c0[0] + (c1[0] - c0[0]) * k, c0[1] + (c1[1] - c0[1]) * k, c0[2] + (c1[2] - c0[2]) * k];
    }
  }
  return stops[stops.length - 1][1];
}
