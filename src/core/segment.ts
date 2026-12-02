// 单木分割: 胸高带树干检测 (DBSCAN 聚类 + 稳健圆拟合) -> 全局点分配 -> 单木记录
// 以及手动合并 / 框选拆分的标签操作。

import { CloudArrays, GroundModelDTO, ProgressFn, TreeRecord } from './types';
import { fitCircleRobust } from './geometry';
import { computeTreeRecord } from './measure';

export interface TrunkCandidate {
  id: number;
  cx: number;
  cy: number;
  radius: number;
  dbh: number;
  rmse: number;
  clusterSize: number;
  inliers: number;
  /** 胸高带全局点索引 (聚类内全部点) */
  bandIndices: number[];
}

export interface SegmentOptions {
  /** 胸高带下限 (相对地面, m) */
  bandLow?: number;
  /** 胸高带上限 */
  bandHigh?: number;
  /** DBSCAN 邻域半径 (m) */
  eps?: number;
  /** DBSCAN 核心点最小邻点数 */
  minPts?: number;
  /** 聚类最少点数 */
  minCluster?: number;
  /** 圆拟合径向阈值 */
  circleThreshold?: number;
  /** 点分配最大水平距离 (m) */
  assignRadius?: number;
  /** 材积形数 */
  formFactor?: number;
  species?: 'conifer' | 'broadleaf';
  cloudId?: string;
  model?: GroundModelDTO | null;
  /** 已有的树记录 (重跑/手动操作时保留 createdAt/truth 对照) */
  existing?: Map<number, TreeRecord>;
}

export interface SegmentResult {
  trees: TreeRecord[];
  candidates: TrunkCandidate[];
  bandPointCount: number;
  assignedCount: number;
  unassignedCount: number;
}

// ---------------- 二维网格 DBSCAN ----------------

interface BandPoint {
  x: number;
  y: number;
  gi: number; // 全局点索引
}

export function dbscanClusters(points: BandPoint[], eps: number, minPts: number): number[][] {
  const n = points.length;
  if (n === 0) return [];
  const cell = eps;
  const hash = new Map<number, number[]>();
  const key = (cx: number, cy: number) => (cx + 100000) * 1000000 + (cy + 100000);
  const cellOf = (v: number) => Math.floor(v / cell);
  for (let i = 0; i < n; i++) {
    const p = points[i];
    const k = key(cellOf(p.x), cellOf(p.y));
    let arr = hash.get(k);
    if (!arr) { arr = []; hash.set(k, arr); }
    arr.push(i);
  }

  const neighbors = (i: number): number[] => {
    const p = points[i];
    const cx = cellOf(p.x), cy = cellOf(p.y);
    const out: number[] = [];
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const arr = hash.get(key(cx + dx, cy + dy));
        if (!arr) continue;
        for (const j of arr) {
          if (j === i) continue;
          const q = points[j];
          const ddx = q.x - p.x, ddy = q.y - p.y;
          if (ddx * ddx + ddy * ddy <= eps * eps) out.push(j);
        }
      }
    }
    return out;
  };

  // state: 0=未访问, 1=核心/已处理, 2=噪声(暂)
  const state = new Uint8Array(n);
  const clusters: number[][] = [];

  for (let i = 0; i < n; i++) {
    if (state[i] !== 0) continue;
    const nb = neighbors(i);
    if (nb.length + 1 < minPts) {
      state[i] = 2; // 暂噪声
      continue;
    }
    // 新簇, BFS 扩张
    const cluster: number[] = [];
    const queue: number[] = [i];
    state[i] = 1;
    while (queue.length) {
      const k = queue.pop()!;
      cluster.push(k);
      const kn = neighbors(k);
      for (const j of kn) {
        if (state[j] === 0) {
          state[j] = 1;
          const jn = neighbors(j);
          if (jn.length + 1 >= minPts) queue.push(j);
          else state[j] = 2;
        } else if (state[j] === 2) {
          state[j] = 1;
        }
      }
    }
    clusters.push(cluster);
  }
  // 注意: 被标记噪声但实际邻接簇的点在扩张中会被吸收; 剩余 state=2 的保持噪声
  return clusters.filter((c) => c.length >= 4);
}

/** 检测胸高带中的树干, 返回按 (行,y,x) 排序并编号的候选 */
export function detectTrunks(a: CloudArrays, opts: SegmentOptions = {}, progress?: ProgressFn): TrunkCandidate[] {
  const bandLow = opts.bandLow ?? 1.18;
  const bandHigh = opts.bandHigh ?? 1.42;
  const eps = opts.eps ?? 0.09;
  const minPts = opts.minPts ?? 22;
  const minCluster = opts.minCluster ?? 40;
  const circleThreshold = opts.circleThreshold ?? 0.015;

  const band: BandPoint[] = [];
  for (let i = 0; i < a.n; i++) {
    const h = a.h[i];
    if (h >= bandLow && h <= bandHigh) band.push({ x: a.x[i], y: a.y[i], gi: i });
  }
  progress?.('segment-band', 0.1, 1, `胸高带 ${band.length} 点, 聚类树干`);

  const clusters = dbscanClusters(band, eps, minPts);
  progress?.('segment-cluster', 0.4, 1, `${clusters.length} 个聚类, 圆拟合`);

  const candidates: TrunkCandidate[] = [];
  for (const cl of clusters) {
    if (cl.length < minCluster) continue;
    const xs = new Float64Array(cl.length);
    const ys = new Float64Array(cl.length);
    const gi: number[] = new Array(cl.length);
    for (let k = 0; k < cl.length; k++) {
      const bp = band[cl[k]];
      xs[k] = bp.x; ys[k] = bp.y; gi[k] = bp.gi;
    }
    const fit = fitCircleRobust(xs, ys, {
      threshold: circleThreshold,
      iterations: 260,
      minInliers: Math.min(28, Math.floor(cl.length * 0.3)),
      seed: 987654 + cl.length,
    });
    if (!fit) continue;
    // 合理树干半径 4cm ~ 60cm, 拟合残差 < 2.5cm
    if (fit.r < 0.04 || fit.r > 0.6) continue;
    if (fit.rmse > 0.025 || fit.inliers.length < 25 || fit.inlierRatio < 0.45) continue;
    // 角覆盖度检验: 真树干切片是近整圆环, 内点绕圆心不应有大缺口;
    // 枝条/冠层轮廓的小角度弧段常会拟出"大圆", 用最大角间隙拒绝
    const angles: number[] = [];
    for (const li of fit.inliers) {
      angles.push(Math.atan2(ys[li] - fit.cy, xs[li] - fit.cx));
    }
    angles.sort((p, q) => p - q);
    let maxGap = 0;
    for (let k = 0; k < angles.length; k++) {
      const a0 = angles[k];
      const a1 = k + 1 < angles.length ? angles[k + 1] : angles[0] + Math.PI * 2;
      const gap = a1 - a0;
      if (gap > maxGap) maxGap = gap;
    }
    if (maxGap > 2.1) continue; // 最大缺口 > 120° => 只是弧段而非树干环
    candidates.push({
      id: 0,
      cx: fit.cx, cy: fit.cy,
      radius: fit.r, dbh: fit.r * 2,
      rmse: fit.rmse,
      clusterSize: cl.length,
      inliers: fit.inliers.length,
      bandIndices: gi,
    });
  }

  // 行优先编号: 按 y 聚类成行 (行距 > 1.2m 换行), 行内按 x 排序 (与样地网格编号一致)
  candidates.sort((p, q) => p.cy - q.cy || p.cx - q.cx);
  const rows: TrunkCandidate[][] = [];
  for (const c of candidates) {
    const row = rows[rows.length - 1];
    if (row && Math.abs(c.cy - row[row.length - 1].cy) < 1.2) row.push(c);
    else rows.push([c]);
  }
  const ordered = rows
    .map((row) => [...row].sort((p, q) => p.cx - q.cx))
    .flat()
    .map((c, i) => ({ ...c, id: i + 1 }));
  progress?.('segment-detect', 0.7, 1, `检出 ${ordered.length} 株树干`);
  return ordered;
}

// ---------------- 冠剖面 (随高度的水平半径包络) ----------------

interface CrownProfile {
  id: number;
  cx: number;
  cy: number;
  /** 高度分箱 (箱高 0.5m) 的冠半径 (90 分位, 已平滑); NaN=无数据 */
  bins: Float32Array;
  binH: number;
  hMax: number;
  /** 轴顶近似树高 */
  top: number;
}

const PROFILE_BIN_H = 0.5;
const PROFILE_BINS = 60; // 覆盖 0~30m

function buildProfiles(a: CloudArrays, candidates: TrunkCandidate[]): Map<number, CrownProfile> {
  const acc = new Map<number, number[][]>();
  const candById = new Map<number, TrunkCandidate>();
  for (const c of candidates) {
    acc.set(c.id, Array.from({ length: PROFILE_BINS }, () => []));
    candById.set(c.id, c);
  }
  const tops = new Map<number, number[]>();
  for (const c of candidates) tops.set(c.id, []);

  for (let i = 0; i < a.n; i++) {
    const id = a.tree[i];
    if (id === 0) continue;
    const bins = acc.get(id);
    const c = candById.get(id);
    if (!bins || !c) continue;
    const h = a.h[i];
    if (h < 0.4 || h > PROFILE_BIN_H * PROFILE_BINS) continue;
    const rho = Math.hypot(a.x[i] - c.cx, a.y[i] - c.cy);
    bins[Math.floor(h / PROFILE_BIN_H)].push(rho);
    tops.get(id)!.push(h);
  }

  const profiles = new Map<number, CrownProfile>();
  for (const c of candidates) {
    const binsRaw = acc.get(c.id)!;
    const bins = new Float32Array(PROFILE_BINS).fill(NaN);
    let hMax = 0;
    for (let b = 0; b < PROFILE_BINS; b++) {
      const vals = binsRaw[b];
      if (vals.length >= 5) {
        vals.sort((p, q) => p - q);
        bins[b] = vals[Math.floor(vals.length * 0.9)]; // 90 分位半径
        hMax = Math.max(hMax, (b + 1) * PROFILE_BIN_H);
      }
    }
    // 轻度平滑 (3 箱加权)
    const smooth = new Float32Array(PROFILE_BINS).fill(NaN);
    for (let b = 0; b < PROFILE_BINS; b++) {
      const vs: number[] = [];
      for (let db = -1; db <= 1; db++) {
        const bb = b + db;
        if (bb >= 0 && bb < PROFILE_BINS && isFinite(bins[bb])) vs.push(bins[bb]);
      }
      if (vs.length) smooth[b] = vs.reduce((s, v) => s + v, 0) / vs.length;
    }
    const topHs = tops.get(c.id)!;
    topHs.sort((p, q) => p - q);
    const top = topHs.length ? topHs[Math.floor(topHs.length * 0.995)] : hMax;
    profiles.set(c.id, { id: c.id, cx: c.cx, cy: c.cy, bins: smooth, binH: PROFILE_BIN_H, hMax, top });
  }
  return profiles;
}

/** 剖面在高度 h 处的期望冠半径; 超出树顶返回 null */
function profileRadius(p: CrownProfile, h: number): number | null {
  if (h > p.top + 0.6) return null;
  const f = h / p.binH;
  const b0 = Math.floor(f);
  const t = f - b0;
  const r0 = b0 >= 0 && b0 < PROFILE_BINS ? p.bins[b0] : NaN;
  const r1 = b0 + 1 < PROFILE_BINS ? p.bins[b0 + 1] : NaN;
  if (isFinite(r0) && isFinite(r1)) return Math.max(0.12, r0 + (r1 - r0) * t);
  if (isFinite(r0)) return Math.max(0.12, r0);
  if (isFinite(r1)) return Math.max(0.12, r1);
  // 无剖面数据 (极少): 树干半径先验
  return 0.3;
}

/**
 * 点分配: 初始最近树干 -> 冠剖面竞争 -> 重建剖面 -> 再竞争 (两轮)。
 * 重叠冠层中, 点按"谁的冠 envelope 更吻合"归属, 而非单纯 XY 最近,
 * 避免大树冠肩/顶梢被 Voronoi 中线分给邻接小树。
 */
export function assignPoints(a: CloudArrays, candidates: TrunkCandidate[], assignRadius = 7): { assigned: number; unassigned: number } {
  for (let i = 0; i < a.n; i++) {
    if (a.cls[i] !== 0 /* GROUND */) a.tree[i] = 0;
  }

  const cell = 2.0;
  const grid = new Map<number, TrunkCandidate[]>();
  const key = (cx: number, cy: number) => (cx + 100000) * 1000000 + (cy + 100000);
  for (const c of candidates) {
    const k = key(Math.floor(c.cx / cell), Math.floor(c.cy / cell));
    let arr = grid.get(k);
    if (!arr) { arr = []; grid.set(k, arr); }
    arr.push(c);
  }
  const nearby = (x: number, y: number): TrunkCandidate[] => {
    const gx = Math.floor(x / cell), gy = Math.floor(y / cell);
    const out: TrunkCandidate[] = [];
    for (let dy = -2; dy <= 2; dy++) {
      for (let dx = -2; dx <= 2; dx++) {
        const arr = grid.get(key(gx + dx, gy + dy));
        if (arr) out.push(...arr);
      }
    }
    return out;
  };

  const assignRound = (profiles: Map<number, CrownProfile> | null): { assigned: number; unassigned: number } => {
    let assigned = 0;
    let unassigned = 0;
    const maxD2 = assignRadius * assignRadius;
    for (let i = 0; i < a.n; i++) {
      if (a.cls[i] === 0) continue;
      const x = a.x[i], y = a.y[i], h = a.h[i];
      const near = nearby(x, y);
      let bestId = 0;
      let bestCost = Infinity;
      let nearestId = 0;
      let nearestD2 = maxD2;

      for (const c of near) {
        const ddx = x - c.cx, ddy = y - c.cy;
        const d2 = ddx * ddx + ddy * ddy;
        if (d2 >= maxD2) continue;
        if (d2 < nearestD2) { nearestD2 = d2; nearestId = c.id; }

        let cost: number;
        if (profiles) {
          const prof = profiles.get(c.id)!;
          const R = profileRadius(prof, h);
          if (R === null) continue; // 高于该树估计树顶 -> 不可能属于它
          const rho = Math.sqrt(d2);
          // 包络比: 1 = 在冠表面; 加极小距离项做平局裁决
          cost = rho / R + 0.015 * rho;
          // 树干带 (h<2.2): 用树干半径做强先验, 保证主干点归本树
          if (h < 2.2) {
            const trunkR = Math.max(c.radius * 2.4, 0.22);
            cost = Math.min(cost, (rho / trunkR) * 0.8 + 0.01 * rho);
          }
        } else {
          cost = d2; // 初始轮: 纯最近
        }
        if (cost < bestCost) { bestCost = cost; bestId = c.id; }
      }

      const chosen = bestId || nearestId;
      if (chosen) { a.tree[i] = chosen; assigned++; }
      else unassigned++;
    }
    return { assigned, unassigned };
  };

  // 第一轮: 最近邻种子标签
  const r0 = assignRound(null);
  // 迭代两轮剖面竞争
  let result = r0;
  for (let iter = 0; iter < 2; iter++) {
    const profiles = buildProfiles(a, candidates);
    result = assignRound(profiles);
  }
  return result;
}

/** 完整分割流程: 检测 -> 分配 -> 逐树算因子, 结果写入 arrays.tree 并返回记录 */
export function runSegmentation(
  a: CloudArrays,
  opts: SegmentOptions = {},
  progress?: ProgressFn,
): SegmentResult {
  const cloudId = opts.cloudId ?? 'cloud';
  const candidates = detectTrunks(a, opts, progress);
  const bandPointCount = candidates.reduce((s, c) => s + c.clusterSize, 0);

  progress?.('segment-assign', 0.8, 1, '点云分配到单木');
  const { assigned, unassigned } = assignPoints(a, candidates, opts.assignRadius ?? 6);

  progress?.('segment-measure', 0.9, 1, '计算测树因子');
  const trees: TreeRecord[] = [];
  const now = Date.now();
  for (const c of candidates) {
    const existing = opts.existing?.get(c.id);
    const rec = computeTreeRecord(a, c.id, {
      cloudId,
      model: opts.model ?? null,
      formFactor: opts.formFactor,
      species: opts.species,
      existing,
      now,
      prefit: { cx: c.cx, cy: c.cy, r: c.radius, rmse: c.rmse, inliers: c.inliers, sliceN: c.clusterSize },
    });
    if (rec) trees.push(rec);
  }
  progress?.('segment-done', 1, 1, `分割完成: ${trees.length} 株, 分配 ${assigned} 点`);
  return { trees, candidates, bandPointCount, assignedCount: assigned, unassignedCount: unassigned };
}

// ---------------- 手动合并 / 拆分 ----------------

/**
 * 合并多棵树为一棵: 把所有属于 removeIds 的点改标为 keepId (keepId 必须在 ids 中),
 * 然后重算 keepId 的因子。返回更新后的记录与被删除的 id 列表。
 */
export function mergeTrees(
  a: CloudArrays,
  cloudId: string,
  keepId: number,
  removeIds: number[],
  opts: { model?: GroundModelDTO | null; formFactor?: number; species?: 'conifer' | 'broadleaf'; existing?: TreeRecord } = {},
): { record: TreeRecord; removedIds: number[] } {
  const removeSet = new Set(removeIds);
  const mergedHistory = new Set<number>(opts.existing?.mergedFrom ?? []);
  for (const id of removeIds) {
    if (id !== keepId) mergedHistory.add(id);
  }
  for (let i = 0; i < a.n; i++) {
    if (a.tree[i] === keepId || removeSet.has(a.tree[i])) a.tree[i] = keepId;
  }
  const record = computeTreeRecord(a, keepId, {
    cloudId, model: opts.model ?? null, formFactor: opts.formFactor,
    species: opts.species, existing: opts.existing,
  })!;
  record.mergedFrom = Array.from(mergedHistory).sort((p, q) => p - q);
  record.updatedAt = Date.now();
  return { record, removedIds: removeIds.filter((id) => id !== keepId) };
}

/**
 * 拆分: 把指定全局点索引从原树改标为 newTreeId, 然后分别重算。
 * 典型用法: 框选一棵被误合并的树的一部分 (含其胸高切片)。
 * 返回新树记录与重算后的原树记录 (若原树仍有足够点)。
 */
export function splitPointsToNewTree(
  a: CloudArrays,
  cloudId: string,
  sourceTreeId: number,
  pointIndices: ArrayLike<number>,
  newTreeId: number,
  opts: { model?: GroundModelDTO | null; formFactor?: number; species?: 'conifer' | 'broadleaf'; sourceExisting?: TreeRecord } = {},
): { newRecord: TreeRecord; sourceRecord: TreeRecord | null } {
  for (let k = 0; k < pointIndices.length; k++) {
    const i = pointIndices[k];
    if (a.tree[i] === sourceTreeId) a.tree[i] = newTreeId;
  }
  const newRecord = computeTreeRecord(a, newTreeId, {
    cloudId, model: opts.model ?? null, formFactor: opts.formFactor, species: opts.species,
  })!;
  const sourceRecord = computeTreeRecord(a, sourceTreeId, {
    cloudId, model: opts.model ?? null, formFactor: opts.formFactor,
    species: opts.species, existing: opts.sourceExisting,
  });
  if (sourceRecord) sourceRecord.updatedAt = Date.now();
  return { newRecord, sourceRecord };
}

/** 按世界坐标 AABB 选取点 (API/测试用) */
export function selectPointsInBox(
  a: CloudArrays,
  box: { minX: number; minY: number; minZ: number; maxX: number; maxY: number; maxZ: number },
  treeId?: number,
): number[] {
  const out: number[] = [];
  for (let i = 0; i < a.n; i++) {
    if (treeId !== undefined && a.tree[i] !== treeId) continue;
    if (
      a.x[i] >= box.minX && a.x[i] <= box.maxX &&
      a.y[i] >= box.minY && a.y[i] <= box.maxY &&
      a.z[i] >= box.minZ && a.z[i] <= box.maxZ
    ) out.push(i);
  }
  return out;
}
