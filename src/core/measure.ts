// 测树因子计算: 胸径(圆拟合) / 树高 / 冠幅 / 冠面积 / 蓄积 / 样地统计 / 精度对照

import {
  AccuracyReport, AccuracyRow, CloudArrays, GroundModelDTO, TreeRecord, TruthTree,
} from './types';
import {
  CircleFitResult, convexHullIndices, fitCircleRobust, hullWidths, polygonArea,
} from './geometry';
import { sampleModel } from './ground';
import { treeVolume } from './generator';

export interface DbhFitOptions {
  bandLow?: number;
  bandHigh?: number;
  threshold?: number;
  iterations?: number;
}

/** 取某棵树在胸高带内的点 (全局索引) 并做稳健圆拟合 */
export function fitTreeDbh(
  arrays: CloudArrays,
  treeId: number,
  opts: DbhFitOptions = {},
): { fit: CircleFitResult; indices: number[] } | null {
  const bandLow = opts.bandLow ?? 1.18;
  const bandHigh = opts.bandHigh ?? 1.42;
  const idx: number[] = [];
  for (let i = 0; i < arrays.n; i++) {
    if (arrays.tree[i] !== treeId) continue;
    const h = arrays.h[i];
    if (h >= bandLow && h <= bandHigh) idx.push(i);
  }
  if (idx.length < 12) return null;
  const xs = new Float64Array(idx.length);
  const ys = new Float64Array(idx.length);
  for (let k = 0; k < idx.length; k++) {
    xs[k] = arrays.x[idx[k]];
    ys[k] = arrays.y[idx[k]];
  }
  const fit = fitCircleRobust(xs, ys, {
    threshold: opts.threshold ?? 0.014,
    iterations: opts.iterations ?? 300,
    minInliers: Math.min(24, Math.floor(idx.length * 0.25)),
    seed: 20260101 + treeId * 7919,
  });
  if (!fit) return null;
  return { fit, indices: idx };
}

function percentileSorted(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const k = Math.min(sorted.length - 1, Math.max(0, Math.floor((p / 100) * (sorted.length - 1))));
  return sorted[k];
}

function countBandPoints(arrays: CloudArrays, treeId: number, low = 1.18, high = 1.42): number {
  let n = 0;
  for (let i = 0; i < arrays.n; i++) {
    if (arrays.tree[i] === treeId && arrays.h[i] >= low && arrays.h[i] <= high) n++;
  }
  return n;
}

export interface ComputeTreeOptions {
  cloudId: string;
  model: GroundModelDTO | null;
  /** 材积形数 (按林分类型) */
  formFactor?: number;
  species?: 'conifer' | 'broadleaf';
  band?: DbhFitOptions;
  /** 分割检测阶段已得到的圆拟合 (避免重复 RANSAC) */
  prefit?: { cx: number; cy: number; r: number; rmse: number; inliers: number; sliceN?: number };
  existing?: TreeRecord;
  now?: number;
}

/** 由点列 + 归属标签计算单木全部测树因子 */
export function computeTreeRecord(arrays: CloudArrays, treeId: number, opts: ComputeTreeOptions): TreeRecord | null {
  // ---- 胸径: 优先复用检测阶段的圆拟合, 否则在该树胸高带重新 RANSAC ----
  let cx = 0, cy = 0, dbh = 0, radius = 0, rmse = Infinity, inliers = 0, sliceN = 0;
  let fittedR = 0.1;
  if (opts.prefit) {
    cx = opts.prefit.cx; cy = opts.prefit.cy; radius = opts.prefit.r; dbh = radius * 2;
    rmse = opts.prefit.rmse; inliers = opts.prefit.inliers;
    sliceN = opts.prefit.sliceN ?? 0;
    fittedR = opts.prefit.r;
  } else {
    const dbhFit = fitTreeDbh(arrays, treeId, opts.band);
    if (dbhFit) {
      const f = dbhFit.fit;
      cx = f.cx; cy = f.cy; radius = f.r; dbh = f.r * 2;
      rmse = f.rmse; inliers = f.inliers.length; sliceN = dbhFit.indices.length;
      fittedR = f.r;
    } else {
      // 兜底: 用该树所有点的 xy 质心
      let sx = 0, sy = 0;
      for (let i = 0; i < arrays.n; i++) if (arrays.tree[i] === treeId) { sx += arrays.x[i]; sy += arrays.y[i]; }
      cx = sx || 0; cy = sy || 0;
    }
  }

  // 单次全点扫描: 收集本树归属点 + 轴心紧柱内高程 (树高用)。
  // 紧柱半径 ~0.16m (≈0.8 倍胸径半径, 下限 0.16): 本树顶梢/主干紧贴轴心,
  // 重叠冠层中邻树冠肩距本茎通常 >0.3m, 被排除; 远小于株间距。
  const colR = Math.max(0.16, fittedR * 0.8);
  const indices: number[] = [];
  const colHs: number[] = [];
  for (let i = 0; i < arrays.n; i++) {
    if (arrays.tree[i] === treeId) indices.push(i);
    const ddx = arrays.x[i] - cx;
    const ddy = arrays.y[i] - cy;
    if (ddx * ddx + ddy * ddy < colR * colR) colHs.push(arrays.h[i]);
  }
  if (indices.length < 10) return null;

  // ---- 树高: 紧柱内高百分位上包络 (p99.5, 抗个别噪声高点) ----
  let height: number;
  if (colHs.length >= 30) {
    colHs.sort((a, b) => a - b);
    height = Math.max(0.5, percentileSorted(colHs, 99.5));
  } else {
    const hs = indices.map((i) => arrays.h[i]).sort((a, b) => a - b);
    height = Math.max(0.5, percentileSorted(hs, 99.5));
  }

  // ---- 冠幅 / 冠面积: 归属冠层点 (h>1m, 非灌木) 的凸包 ----
  const crownIdx: number[] = [];
  for (const i of indices) {
    if (arrays.h[i] > 1.0 && arrays.cls[i] !== 3 /* UNDERSTORY */) crownIdx.push(i);
  }

  // ---- 冠幅 / 冠面积: 凸包 ----
  let widthX = 0, widthY = 0, crownArea = 0;
  if (crownIdx.length >= 8) {
    const xs = new Float64Array(crownIdx.length);
    const ys = new Float64Array(crownIdx.length);
    for (let k = 0; k < crownIdx.length; k++) {
      xs[k] = arrays.x[crownIdx[k]];
      ys[k] = arrays.y[crownIdx[k]];
    }
    const hull = convexHullIndices(xs, ys);
    const w = hullWidths(xs, ys, hull);
    widthX = w.widthX; widthY = w.widthY;
    crownArea = polygonArea(xs, ys, hull);
  }
  const crownWidth = (widthX + widthY) / 2;

  // ---- 地面高程 ----
  const groundZ = opts.model ? sampleModel(opts.model, cx, cy) : 0;

  // ---- 蓄积: 实验形数法 V = f * π/4 * D² * H ----
  const ff = opts.formFactor ?? (opts.species === 'conifer' ? 0.5 : opts.species === 'broadleaf' ? 0.46 : 0.48);
  const volume = dbh > 0 ? (Math.PI / 4) * dbh * dbh * height * ff : 0;

  const now = opts.now ?? Date.now();
  const rec: TreeRecord = {
    id: treeId,
    cloudId: opts.cloudId,
    label: `T${String(treeId).padStart(3, '0')}`,
    x: cx, y: cy, groundZ,
    dbh, radius,
    fitRmse: Number.isFinite(rmse) ? rmse : 0,
    fitInliers: inliers,
    slicePoints: sliceN,
    height,
    crownWidth, crownWidthX: widthX, crownWidthY: widthY, crownArea,
    volume,
    pointCount: indices.length,
    species: opts.species,
    createdAt: opts.existing?.createdAt ?? now,
    updatedAt: now,
  };
  if (opts.existing?.mergedFrom) rec.mergedFrom = opts.existing.mergedFrom;
  if (opts.existing?.truthId !== undefined) rec.truthId = opts.existing.truthId;
  if (opts.existing?.dbhTruth !== undefined) rec.dbhTruth = opts.existing.dbhTruth;
  if (rec.truthId !== undefined && rec.dbhTruth !== undefined) {
    rec.dbhError = dbh - rec.dbhTruth;
  }
  return rec;
}

export interface PlotStats {
  treeCount: number;
  meanDbhCm: number;
  meanHeight: number;
  meanCrownWidth: number;
  totalVolume: number;
  /** 每公顷蓄积 m³/ha */
  volumePerHa: number;
  totalBasalArea: number;
  meanDbhByBasalCm: number;
  areaM2: number;
}

export function computePlotStats(trees: TreeRecord[], areaM2: number): PlotStats {
  const n = trees.length;
  if (n === 0) {
    return {
      treeCount: 0, meanDbhCm: 0, meanHeight: 0, meanCrownWidth: 0,
      totalVolume: 0, volumePerHa: 0, totalBasalArea: 0, meanDbhByBasalCm: 0, areaM2,
    };
  }
  let sumD = 0, sumH = 0, sumCW = 0, sumV = 0, sumBA = 0, baWeightedD = 0;
  for (const t of trees) {
    sumD += t.dbh;
    sumH += t.height;
    sumCW += t.crownWidth;
    sumV += t.volume;
    const ba = (Math.PI / 4) * t.dbh * t.dbh;
    sumBA += ba;
    baWeightedD += t.dbh * ba;
  }
  return {
    treeCount: n,
    meanDbhCm: (sumD / n) * 100,
    meanHeight: sumH / n,
    meanCrownWidth: sumCW / n,
    totalVolume: sumV,
    volumePerHa: areaM2 > 0 ? (sumV / areaM2) * 10000 : 0,
    totalBasalArea: sumBA,
    meanDbhByBasalCm: sumBA > 0 ? (baWeightedD / sumBA) * 100 : 0,
    areaM2,
  };
}

/** 贪心最近邻匹配检测木与真值, 生成精度报告 (核心验收依据) */
export function buildAccuracyReport(cloudId: string, trees: TreeRecord[], truth: TruthTree[]): AccuracyReport {
  const pairs: { ti: number; ui: number; d: number }[] = [];
  trees.forEach((t, ti) => {
    truth.forEach((u, ui) => {
      const d = Math.hypot(t.x - u.x, t.y - u.y);
      if (d < 0.6) pairs.push({ ti, ui, d });
    });
  });
  pairs.sort((a, b) => a.d - b.d);
  const usedT = new Set<number>();
  const usedU = new Set<number>();
  const matchOfTree = new Map<number, number>();
  for (const p of pairs) {
    if (usedT.has(p.ti) || usedU.has(p.ui)) continue;
    usedT.add(p.ti); usedU.add(p.ui);
    matchOfTree.set(p.ti, p.ui);
  }

  const rows: AccuracyRow[] = [];
  let maxDbh = 0, sumAbs = 0, sumSq = 0;
  let maxH = 0, maxCW = 0;
  let volEst = 0, volTruth = 0;
  for (let ti = 0; ti < trees.length; ti++) {
    const ui = matchOfTree.get(ti);
    if (ui === undefined) continue;
    const t = trees[ti];
    const u = truth[ui];
    const errCm = (t.dbh - u.dbh) * 100;
    const abs = Math.abs(errCm) / 100;
    if (abs > maxDbh) maxDbh = abs;
    sumAbs += abs;
    sumSq += abs * abs;
    maxH = Math.max(maxH, Math.abs(t.height - u.height));
    maxCW = Math.max(maxCW, Math.abs(t.crownWidth - u.crownWidth));
    volEst += t.volume;
    volTruth += u.volume;
    rows.push({
      treeId: t.id,
      truthId: u.id,
      estDbhCm: t.dbh * 100,
      truthDbhCm: u.dbh * 100,
      dbhErrorCm: errCm,
      estHeight: t.height,
      truthHeight: u.height,
      estCrown: t.crownWidth,
      truthCrown: u.crownWidth,
    });
    // 回写真值对照到 TreeRecord
    t.truthId = u.id;
    t.dbhTruth = u.dbh;
    t.dbhError = t.dbh - u.dbh;
    if (!t.species) t.species = u.species;
  }
  const m = rows.length || 1;
  const report: AccuracyReport = {
    cloudId,
    truthCount: truth.length,
    detectedCount: trees.length,
    matchedCount: rows.length,
    detectionRate: rows.length / Math.max(1, truth.length),
    dbhMaxAbsErrorM: maxDbh,
    dbhMeanAbsErrorM: sumAbs / m,
    dbhRmseM: Math.sqrt(sumSq / m),
    dbhMaxErrorCm: maxDbh * 100,
    dbhMeanErrorCm: (sumAbs / m) * 100,
    heightMaxAbsErrorM: maxH,
    crownMaxAbsErrorM: maxCW,
    volumeTotalEst: volEst,
    volumeTotalTruth: volTruth,
    dbhGatePass: maxDbh < 0.01, // 硬指标: 最大胸径误差 < 1cm
    rows: rows.sort((a, b) => a.truthId - b.truthId),
  };
  return report;
}
