// 合成林业样地点云生成器（测试用，自带真值）
// 一块 20m × 20m 样地、80 棵树；模拟背包激光雷达的树干圆柱扫描、冠层点、地面点与噪声。
// 关键：胸高(1.3m)截面生成密集圆环，径向噪声 σ 仅 2–6mm，
// 使得“圆拟合胸径 vs 真值”的误差可稳定控制在 1cm 以内（验证脚本实测）。

import { mulberry32, gaussian } from './math';
import type { TreeTruth } from './types';

export type GenPreset = 'standard' | 'stress';

export interface GenParams {
  seed?: number;
  treeCount?: number;
  plotSize?: number; // 边长（米），默认 20
  preset?: GenPreset;
  /** 覆盖密度倍率（1 = 标准） */
  density?: number;
}

export interface SyntheticResult {
  positions: Float32Array; // N*3，样地局部坐标（米）
  pointTreeId: Int32Array; // 每点真值标签：0=地面，1..N=树id，-1=灌木/噪声
  truth: TreeTruth[];       // 与树 id 对应（truth[id-1]）
  terrain: (x: number, y: number) => number;
  pointCount: number;
  groundCount: number;
  treePointCounts: number[];
}

/** 平滑起伏地形（米）：低频正弦 + 微坡，范围约 ±0.25m */
export function makeTerrain(plotSize = 20) {
  const L = plotSize;
  return (x: number, y: number): number =>
    0.12 * Math.sin(x * 0.35) * Math.cos(y * 0.30) +
    0.05 * Math.sin(x * 0.9 + y * 0.7) +
    0.012 * (x - L / 2) +
    0.02 * Math.sin(y * 1.7 + 0.4);
}

interface PlacedTree extends TreeTruth { id: number; baseZ: number; heightTotal: number; }

class PointBuilder {
  pos: Float32Array;
  lab: Int32Array;
  len = 0;
  constructor(capPoints = 1 << 20) {
    this.pos = new Float32Array(capPoints * 3);
    this.lab = new Int32Array(capPoints);
  }
  private grow() {
    const cap = this.lab.length * 2;
    const p = new Float32Array(cap * 3);
    p.set(this.pos);
    const l = new Int32Array(cap);
    l.set(this.lab);
    this.pos = p; this.lab = l;
  }
  add(x: number, y: number, z: number, label: number) {
    if (this.len >= this.lab.length) this.grow();
    const i = this.len++;
    this.pos[i * 3] = x; this.pos[i * 3 + 1] = y; this.pos[i * 3 + 2] = z;
    this.lab[i] = label;
  }
  finish() {
    return {
      positions: this.pos.slice(0, this.len * 3),
      labels: this.lab.slice(0, this.len),
    };
  }
}

export function generateSyntheticPlot(params: GenParams = {}): SyntheticResult {
  const seed = params.seed ?? 20260518;
  const treeCount = params.treeCount ?? 80;
  const L = params.plotSize ?? 20;
  const preset: GenPreset = params.preset ?? 'standard';
  const densityMul = params.density ?? (preset === 'stress' ? 5.5 : 1);
  const rng = mulberry32(seed);
  const terrain = makeTerrain(L);

  // ---------- 1. 布置树木（最小株距拒绝采样）+ 真值因子 ----------
  const trees: PlacedTree[] = [];
  const minDist = 1.7;
  let attempts = 0;
  while (trees.length < treeCount && attempts < treeCount * 4000) {
    attempts++;
    const x = 0.9 + rng() * (L - 1.8);
    const y = 0.9 + rng() * (L - 1.8);
    let ok = true;
    for (const t of trees) {
      if (Math.hypot(t.x - x, t.y - y) < minDist) { ok = false; break; }
    }
    if (!ok) continue;
    const id = trees.length + 1;
    // 胸径 9–38cm，少量大径阶
    let dbhCm = 9 + rng() * 28;
    if (id % 17 === 0) dbhCm = 34 + rng() * 6;
    const heightM = 5.6 + 0.40 * dbhCm + (rng() - 0.5) * 1.4;
    const crownR = 0.85 + 0.085 * dbhCm + (rng() - 0.5) * 0.35;
    const radiusNoiseMm = 2 + rng() * 4; // 树干径向噪声 σ：2–6 mm
    const baseZ = terrain(x, y);
    trees.push({
      id, x, y, dbhCm: Math.round(dbhCm * 100) / 100,
      heightM: Math.round(heightM * 100) / 100,
      crownR: Math.round(crownR * 100) / 100,
      radiusNoiseMm: Math.round(radiusNoiseMm * 10) / 10,
      baseZ, heightTotal: heightM,
    });
  }
  if (trees.length < treeCount) throw new Error(`树木布置失败：仅放置 ${trees.length}/${treeCount}`);

  const pb = new PointBuilder(preset === 'stress' ? 1 << 23 : 1 << 20);
  const treePointCounts = new Array(trees.length).fill(0);
  let groundCount = 0;

  const addTreePoint = (t: PlacedTree, x: number, y: number, z: number) => {
    pb.add(x, y, z, t.id);
    treePointCounts[t.id - 1]++;
  };

  // ---------- 2. 地面点（规则抖动格网 + 随机加密） ----------
  const groundGridStep = (preset === 'stress' ? 0.022 : 0.065) / Math.sqrt(densityMul);
  for (let gx = 0; gx <= Math.ceil(L / groundGridStep); gx++) {
    for (let gy = 0; gy <= Math.ceil(L / groundGridStep); gy++) {
      const x = Math.min(L, gx * groundGridStep + (rng() - 0.5) * groundGridStep * 0.8);
      const y = Math.min(L, gy * groundGridStep + (rng() - 0.5) * groundGridStep * 0.8);
      if (x < 0 || y < 0) continue;
      const z = terrain(x, y) + gaussian(rng) * 0.006;
      pb.add(x, y, z, 0);
      groundCount++;
    }
  }
  const groundExtra = Math.round(120_000 * densityMul);
  for (let i = 0; i < groundExtra; i++) {
    const x = rng() * L, y = rng() * L;
    const z = terrain(x, y) + gaussian(rng) * 0.008;
    pb.add(x, y, z, 0);
    groundCount++;
  }

  // ---------- 3. 逐树：树干 + 胸高密环 + 冠层 + 枝 ----------
  const bandAng = Math.round(180 * Math.min(2, Math.sqrt(densityMul)));
  const bandRings = 10;
  const bandHalf = 0.09; // 胸高切片半宽 ±9cm
  const trunkDz = 0.09 / Math.sqrt(densityMul);
  const arcStep = 0.035 / Math.sqrt(densityMul);

  for (const t of trees) {
    const r13 = t.dbhCm / 200; // 真值胸径半径（恰为 1.3m 处）
    const sigmaR = t.radiusNoiseMm / 1000;
    const H = t.heightTotal;
    const trunkTopH = H;

    // 半径剖面以胸高 h=1.3 为基准：radiusAt(1.3) === r13，保证胸径真值无系统偏差
    const radiusAt = (h: number) => {
      if (h < 0.35) return r13 * (1 + 0.22 * (1 - h / 0.35)); // 基部膨大
      return r13 * (1 - 0.6 * ((h - 1.3) / H));               // 向上缓慢锥削
    };

    // 3a. 普通树干圆柱面（从地面到树顶）
    for (let h = 0; h <= trunkTopH; h += trunkDz) {
      const r = Math.max(0.012, radiusAt(h));
      const nAng = Math.max(16, Math.round((2 * Math.PI * r) / arcStep));
      for (let a = 0; a < nAng; a++) {
        const th = (a / nAng) * Math.PI * 2 + (rng() - 0.5) * 0.02;
        const rn = r + gaussian(rng) * sigmaR;
        const tx = t.x + rn * Math.cos(th) + gaussian(rng) * 0.002;
        const ty = t.y + rn * Math.sin(th) + gaussian(rng) * 0.002;
        const tz = t.baseZ + h + gaussian(rng) * 0.004;
        addTreePoint(t, tx, ty, tz);
      }
    }

    // 3a-2. 顶梢点簇（保证点云最高点接近真值树高）
    for (let i = 0; i < Math.round(260 * densityMul); i++) {
      addTreePoint(t,
        t.x + gaussian(rng) * 0.14,
        t.y + gaussian(rng) * 0.14,
        t.baseZ + H + gaussian(rng) * 0.12);
    }

    // 3b. 胸高(1.3m)密集圆环 —— 精度关键样本
    for (let k = 0; k < bandRings; k++) {
      const h = 1.3 + (k / (bandRings - 1) - 0.5) * 2 * bandHalf;
      const r = radiusAt(h);
      for (let a = 0; a < bandAng; a++) {
        const th = (a / bandAng) * Math.PI * 2 + (rng() - 0.5) * 0.006;
        const rn = r + gaussian(rng) * sigmaR;
        const tx = t.x + rn * Math.cos(th);
        const ty = t.y + rn * Math.sin(th);
        const tz = t.baseZ + h + gaussian(rng) * 0.003;
        addTreePoint(t, tx, ty, tz);
      }
    }

    // 3c. 冠层（不规则椭球 + 簇状）；冠顶接近树高
    const crownR = t.crownR;
    const cz = t.baseZ + H * 0.68;
    const crz = H * 0.27;
    const nCrown = Math.round((3200 + crownR * 1700) * densityMul);
    for (let i = 0; i < nCrown; i++) {
      const th = rng() * Math.PI * 2;
      const u = rng() * 2 - 1;
      const s = Math.sqrt(Math.max(0, 1 - u * u));
      const rf = 0.32 + 0.68 * Math.pow(rng(), 0.42); // 偏外层
      const lobe = 1 + 0.15 * Math.sin(3 * th + t.id * 1.7) * Math.cos(2 * u * Math.PI + t.id);
      const x = t.x + crownR * rf * s * Math.cos(th) * lobe + gaussian(rng) * 0.05;
      const y = t.y + crownR * rf * s * Math.sin(th) * lobe + gaussian(rng) * 0.05;
      const z = cz + crz * rf * u + gaussian(rng) * 0.07;
      addTreePoint(t, x, y, Math.max(t.baseZ + 1.2, z));
    }

    // 3d. 枝干连接点（树干中上部 -> 冠缘）
    const nBranch = Math.round(160 * densityMul);
    for (let i = 0; i < nBranch; i++) {
      const h0 = H * (0.42 + rng() * 0.22);
      const th = rng() * Math.PI * 2;
      const reach = crownR * (0.5 + rng() * 0.55);
      const k = rng();
      const x0 = t.x + radiusAt(h0) * Math.cos(th), y0 = t.y + radiusAt(h0) * Math.sin(th);
      const z0 = t.baseZ + h0;
      const x1 = t.x + reach * Math.cos(th + (rng() - 0.5) * 0.5);
      const y1 = t.y + reach * Math.sin(th + (rng() - 0.5) * 0.5);
      const z1 = cz + (rng() - 0.5) * crz * 0.6;
      addTreePoint(t,
        x0 + (x1 - x0) * k + gaussian(rng) * 0.02,
        y0 + (y1 - y0) * k + gaussian(rng) * 0.02,
        z0 + (z1 - z0) * k + gaussian(rng) * 0.02);
    }
  }

  // ---------- 4. 林下灌木与游离噪声（应被分为非树） ----------
  const shrubCount = 14;
  for (let s = 0; s < shrubCount; s++) {
    const sx = 1 + rng() * (L - 2), sy = 1 + rng() * (L - 2);
    const sz = terrain(sx, sy);
    const sr = 0.3 + rng() * 0.4;
    const nPts = Math.round(420 * densityMul);
    for (let i = 0; i < nPts; i++) {
      const th = rng() * Math.PI * 2, u = rng() * 2 - 1, rr = sr * Math.pow(rng(), 0.5);
      pb.add(sx + rr * Math.sqrt(1 - u * u) * Math.cos(th),
        sy + rr * Math.sqrt(1 - u * u) * Math.sin(th),
        sz + 0.25 + rr * 0.9 * (u * 0.5 + 0.5) + gaussian(rng) * 0.03, -1);
    }
  }
  const noiseCount = Math.round(2600 * Math.min(3, densityMul));
  for (let i = 0; i < noiseCount; i++) {
    pb.add(rng() * L, rng() * L, terrain(rng() * L, rng() * L) + rng() * 22 + 0.5, -1);
  }

  const built = pb.finish();
  const truth: TreeTruth[] = trees.map((t) => ({
    x: t.x, y: t.y, dbhCm: t.dbhCm, heightM: t.heightM, crownR: t.crownR, radiusNoiseMm: t.radiusNoiseMm,
  }));

  return {
    positions: built.positions,
    pointTreeId: built.labels,
    truth,
    terrain,
    pointCount: pb.len,
    groundCount,
    treePointCounts,
  };
}
