// 测树因子：胸径(截面圆拟合)、树高、冠幅/冠面积(凸包)、材积(二元材积方程)、样地统计

import type { PlotStats, StandType, Tree, TreeTruth, CircleFit, SegmentParams, GroundModel } from './types';
import { groundHeightAt } from './ground';
import {
  ransacCircle, convexHullPoints, polygonArea, hullMaxSpan, treeColor,
} from './math';

/** 二元材积方程（D=胸径 cm，H=树高 m，返回 V=m³）。系数为林业常用模型参数，可按地区表替换。 */
export function volumeM3(standType: StandType, dbhCm: number, heightM: number): number {
  const D = Math.max(1, dbhCm), H = Math.max(1, heightM);
  switch (standType) {
    case 'conifer':
      // 杉木类二元立木材积式 V = a·D^b·H^c
      return 0.000058777042 * Math.pow(D, 1.9699831) * Math.pow(H, 0.89646157);
    case 'broadleaf':
      // 阔叶树类二元材积式
      return 0.000062341803 * Math.pow(D, 1.9553398) * Math.pow(H, 0.9556617);
    case 'mixed':
    default: {
      // 通用形数法：V = π/4·(D/100)²·H·f，形数 f≈0.45
      const formFactor = 0.45;
      return (Math.PI / 4) * Math.pow(D / 100, 2) * H * formFactor;
    }
  }
}

function circleFitFromBand(
  P: Float32Array, n: number, ground: GroundModel,
  labels: Int32Array, treeId: number, params: SegmentParams, rng: () => number
): CircleFit | null {
  const h0 = params.dbhHeight, half = params.sliceThickness;
  const xs: number[] = [], ys: number[] = [];
  for (let i = 0; i < n; i++) {
    if (labels[i] !== treeId) continue;
    const x = P[i * 3], y = P[i * 3 + 1], z = P[i * 3 + 2];
    const nh = z - groundHeightAt(ground, x, y);
    if (nh >= h0 - half && nh <= h0 + half) { xs.push(x); ys.push(y); }
  }
  if (xs.length < 8) return null;
  const res = ransacCircle(xs, ys, xs.length, {
    iterations: 500,
    toleranceM: 0.016,
    minInlierRatio: 0.5,
    rMin: params.trunkRadiusMin,
    rMax: params.trunkRadiusMax,
    rng,
  });
  if (!res) return null;
  return {
    cx: res.circle.cx, cy: res.circle.cy, r: res.circle.r,
    dbhCm: res.circle.r * 200, rmseMm: res.rmseMm, n: res.inliers,
    inlierRatio: res.inlierRatio, method: 'ransac-ls',
  };
}

export interface TreeMetricOptions {
  plotId: string;
  cloudId: string;
  standType: StandType;
  params: SegmentParams;
  colorSeed?: number;
  rng?: () => number;
  origin?: 'auto' | 'merged' | 'split';
  mergedFrom?: number[];
}

/** 计算单棵树的全部测树因子（对指定标签 id 做 O(N) 扫描；手动合并/拆分后调用） */
export function computeTreeMetricForId(
  P: Float32Array, n: number, ground: GroundModel,
  labels: Int32Array, treeId: number, opts: TreeMetricOptions
): Tree | null {
  const { params } = opts;
  const rng = opts.rng ?? Math.random;

  // 先拟合胸高圆以确定树干轴位置
  const circle = circleFitFromBand(P, n, ground, labels, treeId, params, rng);

  let count = 0;
  let maxNormZ = -Infinity;
  const nzAll: number[] = [];
  const axisNz: number[] = []; // 树干轴 0.6m 内的归一化高度（树高估计用，抗邻冠污染）
  const axisHist = new Int32Array(HEIGHT_BINS);
  let cxSum = 0, cySum = 0;
  const crownXY: number[] = []; // 扁平 x,y
  let crownSeen = 0;
  const CROWN_CAP_PTS = 6000; // 凸包采样上限（足够稳定）
  const ax = circle?.cx ?? 0, ay = circle?.cy ?? 0;
  const hasAxis = !!circle;

  for (let i = 0; i < n; i++) {
    if (labels[i] !== treeId) continue;
    count++;
    const x = P[i * 3], y = P[i * 3 + 1], z = P[i * 3 + 2];
    const gz = groundHeightAt(ground, x, y);
    const nh = z - gz;
    if (nh > maxNormZ) maxNormZ = nh;
    nzAll.push(nh);
    cxSum += x; cySum += y;
    if (hasAxis && (x - ax) ** 2 + (y - ay) ** 2 <= AXIS_R2) {
      axisNz.push(nh);
      pushHeightBin(axisHist, nh);
    }
    if (nh > 1.6) {
      crownSeen++;
      if (crownXY.length / 2 < CROWN_CAP_PTS || crownSeen % 3 === 0) {
        if (crownXY.length / 2 < CROWN_CAP_PTS) crownXY.push(x, y);
      }
    }
  }
  if (count === 0) return null;

  // 圆心优先用截面拟合；否则用点均值
  const cx = circle?.cx ?? cxSum / count;
  const cy = circle?.cy ?? cySum / count;
  const dbhCm = circle ? circle.dbhCm : 0;

  const colH = columnHeightFromHist(axisHist);
  const heightM = colH > 0
    ? colH
    : (axisNz.length >= 32 ? robustHeight(axisNz, maxNormZ) : robustHeight(nzAll, maxNormZ));
  let crownAreaM2 = 0, crownWidthM = 0;
  if (crownXY.length >= 6) {
    const pts: [number, number][] = [];
    for (let k = 0; k < crownXY.length; k += 2) pts.push([crownXY[k], crownXY[k + 1]]);
    const hull = convexHullPoints(pts);
    crownAreaM2 = polygonArea(hull);
    const span = hullMaxSpan(hull);
    const eqD = 2 * Math.sqrt(Math.max(crownAreaM2, 1e-6) / Math.PI);
    crownWidthM = Math.max(span * 0.82, eqD); // 冠幅：最大跨度与等效直径融合，稳健
  }

  const volumeM3 = dbhCm > 0 ? volumeM3Safe(opts.standType, dbhCm, heightM) : 0;
  const color = treeColor(treeId, opts.colorSeed ?? params.colorSeed);

  return {
    id: treeId, plotId: opts.plotId, cloudId: opts.cloudId,
    x: cx, y: cy, dbhCm: Math.round(dbhCm * 100) / 100,
    heightM: Math.round(heightM * 100) / 100,
    crownWidthM: Math.round(crownWidthM * 100) / 100,
    crownAreaM2: Math.round(crownAreaM2 * 100) / 100,
    volumeM3: Math.round(volumeM3 * 10000) / 10000,
    pointCount: count,
    circle: circle ?? undefined,
    color,
    origin: opts.origin ?? 'auto',
    mergedFrom: opts.mergedFrom,
  };
}

function volumeM3Safe(t: StandType, d: number, h: number) { return volumeM3(t, d, h); }

/**
 * 稳健树高：取归一化高度降序第 k 个值（k=min(50, 1% 点数)），
 * 既利用密集顶梢点簇，又抵御少量高空噪声/误分配点。
 */
function robustHeight(nz: number[], maxNz: number): number {
  if (nz.length < 32) return Math.max(0, maxNz);
  nz.sort((a, b) => a - b);
  const k = Math.min(50, Math.floor(nz.length * 0.01));
  const idx = nz.length - 1 - k;
  return Math.max(0, nz[idx]);
}

const HEIGHT_BIN = 0.25; // 树高垂直直方图 bin（米）
const HEIGHT_BINS = 256; // 覆盖 64m
const AXIS_R2 = 0.28 * 0.28; // 树干轴域半径平方（窄轴，排除邻冠悬垂）

/**
 * 树干柱密度法估树高：在树干轴附近的归一化高度直方图上，
 * 从地面向上找“密集 bin”（树干柱每 bin 数十点）连续延伸的顶端，
 * 仅允许 1 个空 bin 间隙；邻树悬垂冠层在窄轴域内稀疏，不会抬高柱顶。
 */
function columnHeightFromHist(hist: Int32Array, minCount = 30): number {
  let topBin = -1;
  let gap = 0;
  for (let b = 0; b < hist.length; b++) {
    if (hist[b] >= minCount) { topBin = b; gap = 0; }
    else {
      gap++;
      if (gap > 1 && topBin >= 0) break;
    }
  }
  if (topBin < 0) return 0;
  return (topBin + 1) * HEIGHT_BIN;
}

function pushHeightBin(hist: Int32Array, nh: number): void {
  const b = Math.floor(nh / HEIGHT_BIN);
  if (b >= 0 && b < HEIGHT_BINS) hist[b]++;
}

/** 一次性计算所有树（单遍扫描累积冠层坐标） */
export function computeAllTrees(
  P: Float32Array, n: number, ground: GroundModel,
  labels: Int32Array, opts: TreeMetricOptions & {
    areaM2: number;
    /** 自动分割的树干种子中心（用于轴域树高估计） */
    seedCenters?: { id: number; x: number; y: number }[];
  }
): { trees: Tree[]; stats: PlotStats } {
  const maxId = labels.reduce((m, v) => (v > m ? v : m), 0);
  const centerById = new Map<number, { x: number; y: number }>();
  for (const s of opts.seedCenters ?? []) centerById.set(s.id, { x: s.x, y: s.y });
  const acc = new Array<{
    count: number; maxNz: number; nz: number[]; axisNz: number[]; axisHist: Int32Array; sx: number; sy: number;
    crown: number[]; crownSeen: number;
  }>(maxId + 1);
  for (let id = 1; id <= maxId; id++) acc[id] = { count: 0, maxNz: -Infinity, nz: [], axisNz: [], axisHist: new Int32Array(HEIGHT_BINS), sx: 0, sy: 0, crown: [], crownSeen: 0 };

  for (let i = 0; i < n; i++) {
    const id = labels[i];
    if (id <= 0 || id > maxId) continue;
    const a = acc[id];
    a.count++;
    const x = P[i * 3], y = P[i * 3 + 1], z = P[i * 3 + 2];
    const nh = z - groundHeightAt(ground, x, y);
    if (nh > a.maxNz) a.maxNz = nh;
    a.nz.push(nh);
    const sc = centerById.get(id);
    if (sc && (x - sc.x) ** 2 + (y - sc.y) ** 2 <= AXIS_R2) {
      a.axisNz.push(nh);
      pushHeightBin(a.axisHist, nh);
    }
    a.sx += x; a.sy += y;
    if (nh > 1.6) {
      a.crownSeen++;
      if (a.crown.length / 2 < 5000) a.crown.push(x, y);
    }
  }

  const trees: Tree[] = [];
  for (let id = 1; id <= maxId; id++) {
    const a = acc[id];
    if (!a || a.count < 10) continue; // 碎标签忽略
    const circle = circleFitFromBand(P, n, ground, labels, id, opts.params, opts.rng ?? Math.random);
    const cx = circle?.cx ?? a.sx / a.count;
    const cy = circle?.cy ?? a.sy / a.count;
    const dbhCm = circle ? circle.dbhCm : 0;
    const colH = columnHeightFromHist(a.axisHist);
    const heightM = colH > 0
      ? colH
      : (a.axisNz.length >= 32 ? robustHeight(a.axisNz, a.maxNz) : robustHeight(a.nz, a.maxNz));
    let crownAreaM2 = 0, crownWidthM = 0;
    if (a.crown.length >= 6) {
      const pts: [number, number][] = [];
      for (let k = 0; k < a.crown.length; k += 2) pts.push([a.crown[k], a.crown[k + 1]]);
      const hull = convexHullPoints(pts);
      crownAreaM2 = polygonArea(hull);
      const span = hullMaxSpan(hull);
      const eqD = 2 * Math.sqrt(Math.max(crownAreaM2, 1e-6) / Math.PI);
      crownWidthM = Math.max(span * 0.82, eqD);
    }
    trees.push({
      id, plotId: opts.plotId, cloudId: opts.cloudId,
      x: cx, y: cy,
      dbhCm: Math.round(dbhCm * 100) / 100,
      heightM: Math.round(heightM * 100) / 100,
      crownWidthM: Math.round(crownWidthM * 100) / 100,
      crownAreaM2: Math.round(crownAreaM2 * 100) / 100,
      volumeM3: dbhCm > 0 ? Math.round(volumeM3(opts.standType, dbhCm, heightM) * 10000) / 10000 : 0,
      pointCount: a.count,
      circle: circle ?? undefined,
      color: treeColor(id, opts.colorSeed ?? opts.params.colorSeed),
      origin: 'auto',
    });
  }
  const stats = computeStats(trees, opts.areaM2);
  return { trees, stats };
}

export function computeStats(trees: Tree[], areaM2: number): PlotStats {
  const valid = trees.filter((t) => t.dbhCm > 0);
  const n = trees.length;
  const meanDbh = valid.length ? valid.reduce((s, t) => s + t.dbhCm, 0) / valid.length : 0;
  const meanH = n ? trees.reduce((s, t) => s + t.heightM, 0) / n : 0;
  const totalV = trees.reduce((s, t) => s + t.volumeM3, 0);
  const dbhs = valid.map((t) => t.dbhCm);
  const minD = dbhs.length ? Math.min(...dbhs) : 0;
  const maxD = dbhs.length ? Math.max(...dbhs) : 0;
  // 2cm 径阶直方图
  const bins = new Map<string, number>();
  const lo = Math.floor(minD / 2) * 2;
  const hi = Math.ceil(maxD / 2) * 2;
  for (let b = lo; b < hi; b += 2) bins.set(`${b}-${b + 2}`, 0);
  for (const d of dbhs) {
    const b = Math.floor(d / 2) * 2;
    const key = `${b}-${b + 2}`;
    bins.set(key, (bins.get(key) ?? 0) + 1);
  }
  const dbhHistogram = [...bins.entries()].map(([bin, count]) => ({ bin, count }));
  return {
    treeCount: n,
    meanDbhCm: Math.round(meanDbh * 100) / 100,
    meanHeightM: Math.round(meanH * 100) / 100,
    totalVolumeM3: Math.round(totalV * 1000) / 1000,
    volumePerHaM3: Math.round((totalV / Math.max(1, areaM2)) * 10000 * 100) / 100,
    areaM2,
    dbhMinCm: Math.round(minD * 10) / 10,
    dbhMaxCm: Math.round(maxD * 10) / 10,
    dbhHistogram,
  };
}

export interface TruthPair {
  treeId: number; truthId: number; dbhErrCm: number; hErrM: number; posErrM: number;
}

export interface AccuracyReport {
  matched: number;
  maxDbhErrCm: number;
  meanDbhErrCm: number;
  rmseDbhCm: number;
  maxHeightErrM: number;
  maxPosErrM: number;
  pairs: TruthPair[];
}

/**
 * 把真值树与分割结果按最近位置贪心匹配，写入 tree.truth。
 * 返回匹配对的误差统计（厘米），供精度验证与 UI 展示。
 */
export function attachTruth(trees: Tree[], truth: TreeTruth[], matchDistM = 1.0): AccuracyReport {
  const usedT = new Set<number>();
  const pairs: TruthPair[] = [];
  // 按距离升序贪心
  const candidates: { ti: number; ui: number; d: number }[] = [];
  trees.forEach((t, ti) => truth.forEach((u, ui) => {
    const d = Math.hypot(t.x - u.x, t.y - u.y);
    if (d < matchDistM) candidates.push({ ti, ui, d });
  }));
  candidates.sort((a, b) => a.d - b.d);
  const usedU = new Set<number>();
  for (const c of candidates) {
    if (usedT.has(c.ti) || usedU.has(c.ui)) continue;
    usedT.add(c.ti); usedU.add(c.ui);
    const t = trees[c.ti], u = truth[c.ui];
    const dbhErrCm = Math.abs(t.dbhCm - u.dbhCm);
    const hErrM = Math.abs(t.heightM - u.heightM);
    t.truth = u;
    pairs.push({ treeId: t.id, truthId: c.ui + 1, dbhErrCm, hErrM, posErrM: c.d });
  }
  const dbhErrs = pairs.map((p) => p.dbhErrCm);
  return {
    matched: pairs.length,
    maxDbhErrCm: dbhErrs.length ? Math.max(...dbhErrs) : Infinity,
    meanDbhErrCm: dbhErrs.length ? dbhErrs.reduce((a, b) => a + b, 0) / dbhErrs.length : Infinity,
    rmseDbhCm: dbhErrs.length ? Math.sqrt(dbhErrs.reduce((a, b) => a + b * b, 0) / dbhErrs.length) : Infinity,
    maxHeightErrM: pairs.length ? Math.max(...pairs.map((p) => p.hErrM)) : Infinity,
    maxPosErrM: pairs.length ? Math.max(...pairs.map((p) => p.posErrM)) : Infinity,
    pairs,
  };
}
