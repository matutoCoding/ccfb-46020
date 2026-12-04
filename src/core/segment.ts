// 单木检测与分割：
//  1) 胸高(1.3m)切片 -> 二维格网连通聚类 -> 每簇 RANSAC 圆拟合 -> 树干位置/胸径种子
//  2) 全体非地面点体素化 -> 以树干为标记的多源 BFS 区域生长 -> 每点单木标签
//  3) 手动合并 / 按分割线拆分 的标签操作

import type { GroundModel, SegmentParams } from './types';
import { groundHeightAt } from './ground';
import { ransacCircle, type RansacCircleResult } from './math';

export const DEFAULT_SEGMENT_PARAMS: SegmentParams = {
  dbhHeight: 1.3,
  sliceThickness: 0.09,
  trunkRadiusMin: 0.045,
  trunkRadiusMax: 0.28,
  clusterCell: 0.14,
  minTrunkPoints: 24,
  crownAssignMode: 'region',
  colorSeed: 11,
};

export interface TrunkSeed {
  id: number;            // 最终树 id（1..M，按 y,x 排序后赋值）
  cx: number; cy: number; // 胸高圆心（样地坐标）
  r: number;
  dbhCm: number;
  fit: RansacCircleResult;
  /** 胸高切片中属于该圆内点的全局点索引 */
  bandGlobalIdx: Int32Array;
  clusterSize: number;
  score: number;
}

interface BandPoint { x: number; y: number; gi: number; }

/** 空间哈希 + 并查集，对胸高切片点做连通聚类（距离 eps） */
function clusterBandPoints(bp: BandPoint[], eps: number): number[][] {
  const n = bp.length;
  const parent = new Int32Array(n);
  for (let i = 0; i < n; i++) parent[i] = i;
  const find = (a: number): number => { while (parent[a] !== a) { parent[a] = parent[parent[a]]; a = parent[a]; } return a; };
  const union = (a: number, b: number) => { const ra = find(a), rb = find(b); if (ra !== rb) parent[rb] = ra; };

  const cell = eps;
  const hash = new Map<number, number[]>();
  const keyOf = (ix: number, iy: number) => (ix + 100000) * 200000 + (iy + 100000);
  for (let i = 0; i < n; i++) {
    const ix = Math.floor(bp[i].x / cell), iy = Math.floor(bp[i].y / cell);
    const k = keyOf(ix, iy);
    let arr = hash.get(k);
    if (!arr) { arr = []; hash.set(k, arr); }
    arr.push(i);
  }
  for (let i = 0; i < n; i++) {
    const ix = Math.floor(bp[i].x / cell), iy = Math.floor(bp[i].y / cell);
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
      const arr = hash.get(keyOf(ix + dx, iy + dy));
      if (!arr) continue;
      for (const j of arr) {
        if (j <= i) continue;
        const d = Math.hypot(bp[i].x - bp[j].x, bp[i].y - bp[j].y);
        if (d <= eps) union(i, j);
      }
    }
  }
  const groups = new Map<number, number[]>();
  for (let i = 0; i < n; i++) {
    const r = find(i);
    let g = groups.get(r);
    if (!g) { g = []; groups.set(r, g); }
    g.push(i);
  }
  return [...groups.values()];
}

/** 检测树干：返回去重、排序后的种子（id 从 1 开始） */
export function detectTrunks(
  P: Float32Array,
  n: number,
  ground: GroundModel,
  params: SegmentParams = DEFAULT_SEGMENT_PARAMS,
  rng: () => number = Math.random
): TrunkSeed[] {
  const h0 = params.dbhHeight;
  const half = params.sliceThickness;
  const bp: BandPoint[] = [];
  const xs: number[] = [];
  const ys: number[] = [];
  const gidx: number[] = [];
  for (let i = 0; i < n; i++) {
    const x = P[i * 3], y = P[i * 3 + 1], z = P[i * 3 + 2];
    const gz = groundHeightAt(ground, x, y);
    const nh = z - gz;
    if (nh >= h0 - half && nh <= h0 + half) {
      bp.push({ x, y, gi: i });
      xs.push(x); ys.push(y); gidx.push(i);
    }
  }
  if (bp.length < params.minTrunkPoints) return [];

  const clusters = clusterBandPoints(bp, params.clusterCell * 1.1);
  const candidates: TrunkSeed[] = [];

  for (const cl of clusters) {
    if (cl.length < params.minTrunkPoints) continue;
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    const cxArr = new Float64Array(cl.length), cyArr = new Float64Array(cl.length);
    for (let k = 0; k < cl.length; k++) {
      const p = bp[cl[k]];
      cxArr[k] = p.x; cyArr[k] = p.y;
      if (p.x < minX) minX = p.x; if (p.x > maxX) maxX = p.x;
      if (p.y < minY) minY = p.y; if (p.y > maxY) maxY = p.y;
    }
    const ext = Math.max(maxX - minX, maxY - minY);
    // 树干截面尺度合理（直径约 0.09–0.6m）
    if (ext < params.trunkRadiusMin * 1.2 || ext > params.trunkRadiusMax * 2.6) continue;

    const fit = ransacCircle(cxArr, cyArr, cl.length, {
      iterations: 300,
      toleranceM: 0.016,
      minInlierRatio: 0.5,
      rMin: params.trunkRadiusMin,
      rMax: params.trunkRadiusMax,
      rng,
    });
    if (!fit) continue;
    if (fit.rmseMm > 22 || fit.inlierRatio < 0.5) continue;
    const r = fit.circle.r;
    // 圆应位于簇包围盒内且半径与簇尺度相容
    const ccx = fit.circle.cx, ccy = fit.circle.cy;
    if (ccx < minX - 0.15 || ccx > maxX + 0.15 || ccy < minY - 0.15 || ccy > maxY + 0.15) continue;
    if (ext > r * 3.2 + 0.12) continue; // 簇不能远大于圆环（排除大片枝簇）

    const bandGlobalIdx = Int32Array.from(fit.inlierIdx, (localK) => gidx[cl[localK]]);
    const score = fit.inliers - fit.rmseMm * 2;
    candidates.push({
      id: 0, cx: ccx, cy: ccy, r, dbhCm: r * 200, fit,
      bandGlobalIdx, clusterSize: cl.length, score,
    });
  }

  // 去重：圆心相距 < 0.35m 视为同一树干，保留评分高者
  candidates.sort((a, b) => b.score - a.score);
  const kept: TrunkSeed[] = [];
  for (const c of candidates) {
    let dup = false;
    for (const k of kept) {
      if (Math.hypot(c.cx - k.cx, c.cy - k.cy) < 0.35) { dup = true; break; }
    }
    if (!dup) kept.push(c);
  }
  // 稳定编号：按 y 再 x 排序
  kept.sort((a, b) => (a.cy - b.cy) || (a.cx - b.cx));
  kept.forEach((s, i) => { s.id = i + 1; });
  return kept;
}

/**
 * 体素多源 BFS 区域生长分割全体点。
 * 返回与点同序的标签 Int32Array：0=地面/未分配，>0=树 id（对应 TrunkSeed.id）。
 */
export function segmentByVoxelGrowth(
  P: Float32Array,
  n: number,
  ground: GroundModel,
  groundFlags: Uint8Array,
  seeds: TrunkSeed[],
  voxelSize = 0.22,
  dbhHeight = DEFAULT_SEGMENT_PARAMS.dbhHeight,
  crownVorHeight = 1.8,
  crownVorDist = 7
): Int32Array {
  const labels = new Int32Array(n);
  if (seeds.length === 0) return labels;

  let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (let i = 0; i < n; i++) {
    const x = P[i * 3], y = P[i * 3 + 1], z = P[i * 3 + 2];
    if (x < minX) minX = x; if (y < minY) minY = y; if (z < minZ) minZ = z;
    if (x > maxX) maxX = x; if (y > maxY) maxY = y; if (z > maxZ) maxZ = z;
  }
  const v = voxelSize;
  const nx = Math.ceil((maxX - minX) / v) + 2;
  const ny = Math.ceil((maxY - minY) / v) + 2;
  const nz = Math.ceil((maxZ - minZ) / v) + 2;
  const useGrid = nx * ny * nz <= 9_000_000;

  const cellOf = (x: number, y: number, z: number): [number, number, number] => [
    Math.floor((x - minX) / v) + 1,
    Math.floor((y - minY) / v) + 1,
    Math.floor((z - minZ) / v) + 1,
  ];

  // 体素标签：-1 空/未访问；占用标记
  let voxLabel: Int32Array;
  let occupied: Uint8Array | null = null;
  const hashLabel = new Map<number, number>(); // 哈希回退：key -> 树标签
  const hashOcc = new Set<number>();
  const hashKey = (ix: number, iy: number, iz: number) =>
    (ix * 73856093) ^ (iy * 19349663) ^ (iz * 83492791); // 32 位哈希（可能碰撞，回退路径罕见）

  if (useGrid) {
    const total = nx * ny * nz;
    voxLabel = new Int32Array(total).fill(-1);
    occupied = new Uint8Array(total);
    for (let i = 0; i < n; i++) {
      if (groundFlags[i]) continue;
      const [ix, iy, iz] = cellOf(P[i * 3], P[i * 3 + 1], P[i * 3 + 2]);
      occupied[iz * nx * ny + iy * nx + ix] = 1;
    }
  } else {
    voxLabel = new Int32Array(0);
    for (let i = 0; i < n; i++) {
      if (groundFlags[i]) continue;
      const [ix, iy, iz] = cellOf(P[i * 3], P[i * 3 + 1], P[i * 3 + 2]);
      hashOcc.add(hashKey(ix, iy, iz));
    }
  }

  const gridIdx = (ix: number, iy: number, iz: number) => iz * nx * ny + iy * nx + ix;
  const isOcc = (ix: number, iy: number, iz: number): boolean => {
    if (useGrid) {
      if (ix < 0 || iy < 0 || iz < 0 || ix >= nx || iy >= ny || iz >= nz) return false;
      return occupied![gridIdx(ix, iy, iz)] === 1;
    }
    return hashOcc.has(hashKey(ix, iy, iz));
  };
  const getLab = (ix: number, iy: number, iz: number): number => {
    if (useGrid) {
      if (ix < 0 || iy < 0 || iz < 0 || ix >= nx || iy >= ny || iz >= nz) return -1;
      return voxLabel[gridIdx(ix, iy, iz)];
    }
    return hashLabel.get(hashKey(ix, iy, iz)) ?? -1;
  };
  const setLab = (ix: number, iy: number, iz: number, lab: number) => {
    if (useGrid) voxLabel[gridIdx(ix, iy, iz)] = lab;
    else hashLabel.set(hashKey(ix, iy, iz), lab);
  };

  // 多源 BFS 队列（体素坐标）
  const qx: number[] = [], qy: number[] = [], qz: number[] = [], ql: number[] = [];
  const enqueueSeed = (x: number, y: number, z: number, lab: number) => {
    const [ix, iy, iz] = cellOf(x, y, z);
    if (!isOcc(ix, iy, iz)) {
      // 种子体素可能因地面分类/体素化差异未标记占用：强制视为种子
      if (useGrid) { /* 直接在 label 上播种，传播时再要求邻居占用 */ }
      else hashOcc.add(hashKey(ix, iy, iz));
    }
    if (getLab(ix, iy, iz) === -1) {
      setLab(ix, iy, iz, lab);
      qx.push(ix); qy.push(iy); qz.push(iz); ql.push(lab);
    }
  };

  for (const s of seeds) {
    // 用胸高内点播种（圆环落在若干体素）
    for (let k = 0; k < s.bandGlobalIdx.length; k++) {
      const gi = s.bandGlobalIdx[k];
      enqueueSeed(P[gi * 3], P[gi * 3 + 1], P[gi * 3 + 2], s.id);
    }
    // 圆心处胸高高度也播一个（保证树干核心）
    enqueueSeed(s.cx, s.cy, groundHeightAt(ground, s.cx, s.cy) + dbhHeight, s.id);
  }

  // BFS（26 邻域）
  let head = 0;
  const NB: [number, number, number][] = [];
  for (let dz = -1; dz <= 1; dz++) for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
    if (dx || dy || dz) NB.push([dx, dy, dz]);
  }
  while (head < qx.length) {
    const ix = qx[head], iy = qy[head], iz = qz[head], lab = ql[head];
    head++;
    for (const [dx, dy, dz] of NB) {
      const ax = ix + dx, ay = iy + dy, az = iz + dz;
      if (!isOcc(ax, ay, az)) continue;
      if (getLab(ax, ay, az) !== -1) continue;
      setLab(ax, ay, az, lab);
      qx.push(ax); qy.push(ay); qz.push(az); ql.push(lab);
    }
  }

  // 点 -> 标签：以树干位置为标记的最近邻分配（trunk-based Voronoi）。
  // 胸高切片/树干点距自身圆心 <0.3m，株间距 ≥1.7m，归属稳定；
  // 相比体素洪水，不会沿林缘连通条带/噪声链泄漏到无关树。
  const seedCenters = seeds.map((s) => ({ id: s.id, x: s.cx, y: s.cy }));
  const ASSIGN_R = 12; // 最大归属半径（米），超出视为未分配
  const assignR2 = ASSIGN_R * ASSIGN_R;
  for (let i = 0; i < n; i++) {
    if (groundFlags[i]) { labels[i] = 0; continue; }
    const x = P[i * 3], y = P[i * 3 + 1];
    let bestId = 0, bestD = assignR2;
    for (const c of seedCenters) {
      const d = (x - c.x) ** 2 + (y - c.y) ** 2;
      if (d < bestD) { bestD = d; bestId = c.id; }
    }
    if (bestId > 0) {
      labels[i] = bestId;
    } else {
      // 超出归属半径的孤立碎片：沿用体素生长标签（若有）
      const z = P[i * 3 + 2];
      const [ix, iy, iz] = cellOf(x, y, z);
      labels[i] = Math.max(0, getLab(ix, iy, iz));
    }
  }
  return labels;
}

/** 手动合并：把 removeIds 的所有点标签改为 keepId */
export function mergeTreeLabels(labels: Int32Array, keepId: number, removeIds: number[]): void {
  const remap = new Map<number, number>();
  for (const id of removeIds) if (id !== keepId) remap.set(id, keepId);
  if (remap.size === 0) return;
  for (let i = 0; i < labels.length; i++) {
    const v = labels[i];
    const to = remap.get(v);
    if (to !== undefined) labels[i] = to;
  }
}

/**
 * 手动按分割线拆分：过 (x1,y1)-(x2,y2) 的竖直平面把 treeId 的点分两侧。
 * 叉积 cross = dx*(y-y1) - dy*(x-x1)；cross>=0 一侧赋给 newId。
 * 返回新树 id（调用方负责后续指标重算）。
 */
export function splitTreeByLine(
  labels: Int32Array,
  treeId: number,
  maxId: number,
  line: { x1: number; y1: number; x2: number; y2: number },
  P: Float32Array
): number {
  const newId = maxId + 1;
  const dx = line.x2 - line.x1, dy = line.y2 - line.y1;
  for (let i = 0; i < labels.length; i++) {
    if (labels[i] !== treeId) continue;
    const x = P[i * 3], y = P[i * 3 + 1];
    const cross = dx * (y - line.y1) - dy * (x - line.x1);
    if (cross >= 0) labels[i] = newId;
  }
  return newId;
}

/** 当前标签中出现的最大树 id */
export function maxLabelId(labels: Int32Array): number {
  let m = 0;
  for (let i = 0; i < labels.length; i++) if (labels[i] > m) m = labels[i];
  return m;
}
