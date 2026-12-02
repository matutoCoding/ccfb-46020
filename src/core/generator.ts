// 内置测试样地生成器 (与验收脚本共用, 确定性可复现)
//
// 样地: 20m x 20m, 80 株树 (10 列 x 8 行抖动网格, 最小株间距 >1.1m)
// 每株树带真值: 坐标 / 1.3m 胸径 / 树高 / 冠幅 / 材积
// 点云模拟背包激光雷达:
//   - 地形: 平滑起伏 + 缓坡 + 厘米级噪声
//   - 树干: 圆柱/微锥度 + 树皮多瓣扰动 + 4mm 激光噪声 + 少量粗差 + 随机丢点
//   - 树冠: 针叶=层叠圆锥, 阔叶=不规则椭球 (表面+内部穿透)
//   - 地面: 抖动格网 + 随机回波; 另有林下灌木
// density=1 约 300 万点; density≈3.2 约 1000 万点。

import { Rng, DEFAULT_SEED } from './rng';
import {
  CloudArrays,
  emptyCloudArrays,
  ForestType,
  GenParams,
  PointClass,
  TruthTree,
} from './types';

export const PLOT_SIZE = 20;
export const TREE_COUNT = 80;
/** 胸高位置 (米) */
export const DBH_HEIGHT = 1.3;

/** 确定性地形高程 (米) —— 地面滤波精度的真值基准 */
export function terrainHeight(x: number, y: number): number {
  return (
    0.22 * Math.sin(x * 0.33 + 1.7) * Math.cos(y * 0.27 - 0.4) +
    0.1 * Math.sin(x * 0.85 + y * 0.62 + 0.5) +
    0.015 * (x - PLOT_SIZE / 2) -
    0.01 * (y - PLOT_SIZE / 2)
  );
}

export interface GeneratedPlot {
  arrays: CloudArrays;
  truth: TruthTree[];
  params: GenParams;
  /** 每株树的生成参数 (调试用) */
  specs: TreeSpec[];
}

export interface TreeSpec {
  id: number;
  x: number;
  y: number;
  groundZ: number;
  dbh: number;
  height: number;
  crownWidth: number;
  crownBase: number;
  species: 'conifer' | 'broadleaf';
  volume: number;
  phase: number;
}

interface PointSink {
  arrays: CloudArrays;
  cursor: number;
  add: (x: number, y: number, z: number, cls: number) => void;
  /** 收尾: 截断到实际点数并返回紧凑 CloudArrays */
  finish: () => CloudArrays;
}

/**
 * 动态扩容点写入器。点数受随机丢点/采样影响无法精确预估,
 * 不能用固定长度 TypedArray 越界写 (会静默丢点)。
 */
function makeSink(initialCapacity: number): PointSink {
  let cap = Math.max(1024, initialCapacity);
  let x = new Float32Array(cap);
  let y = new Float32Array(cap);
  let z = new Float32Array(cap);
  let h = new Float32Array(cap);
  let cls = new Uint8Array(cap);
  let tree = new Int32Array(cap);
  let count = 0;

  const grow = (need: number) => {
    let newCap = cap;
    while (newCap < need) newCap *= 2;
    const nx = new Float32Array(newCap); nx.set(x);
    const ny = new Float32Array(newCap); ny.set(y);
    const nz = new Float32Array(newCap); nz.set(z);
    const nh = new Float32Array(newCap); nh.set(h);
    const nc = new Uint8Array(newCap); nc.set(cls);
    const nt = new Int32Array(newCap); nt.set(tree);
    x = nx; y = ny; z = nz; h = nh; cls = nc; tree = nt;
    cap = newCap;
  };

  return {
    get arrays(): CloudArrays {
      return { n: count, x, y, z, h, cls, tree };
    },
    get cursor(): number {
      return count;
    },
    add(px, py, pz, c) {
      if (count >= cap) grow(count + 1);
      x[count] = px;
      y[count] = py;
      z[count] = pz;
      cls[count] = c;
      count++;
    },
    finish() {
      // 拷贝到精确长度 (避免持有超大容量)
      return {
        n: count,
        x: x.slice(0, count),
        y: y.slice(0, count),
        z: z.slice(0, count),
        h: h.slice(0, count),
        cls: cls.slice(0, count),
        tree: tree.slice(0, count),
      };
    },
  };
}

/** 与测树模块一致的材积模型 (实验形数法), 真值材积用同一模型以便对照 */
export function treeVolume(dbhM: number, heightM: number, species: 'conifer' | 'broadleaf'): number {
  const formFactor = species === 'conifer' ? 0.5 : 0.46;
  return (Math.PI / 4) * dbhM * dbhM * heightM * formFactor;
}

function buildTreeSpecs(rng: Rng, forestType: ForestType): TreeSpec[] {
  const specs: TreeSpec[] = [];
  const COLS = 10;
  const ROWS = 8;

  // 分层抽样本径, 保证 10~42cm 各径阶都有足够样本
  const dbhStrat: number[] = [];
  for (let i = 0; i < TREE_COUNT; i++) {
    const u = (i + rng.next()) / TREE_COUNT;
    dbhStrat.push(0.11 + 0.31 * Math.pow(u, 1.12));
  }
  // 洗牌, 使径阶与位置无关
  for (let i = dbhStrat.length - 1; i > 0; i--) {
    const j = Math.floor(rng.next() * (i + 1));
    [dbhStrat[i], dbhStrat[j]] = [dbhStrat[j], dbhStrat[i]];
  }

  let id = 1;
  for (let r = 0; r < ROWS; r++) {
    for (let c = 0; c < COLS; c++) {
      const x = 1.0 + (c * (PLOT_SIZE - 2)) / (COLS - 1) + rng.range(-0.42, 0.42);
      const y = 1.25 + (r * (PLOT_SIZE - 2.5)) / (ROWS - 1) + rng.range(-0.4, 0.4);
      const groundZ = terrainHeight(x, y);
      const dbh = dbhStrat[id - 1];
      const height = (2.2 + 24 * Math.pow(dbh, 0.78)) * rng.range(0.94, 1.06);

      let species: 'conifer' | 'broadleaf';
      if (forestType === 'conifer') species = 'conifer';
      else if (forestType === 'broadleaf') species = 'broadleaf';
      else species = rng.next() < 0.5 ? 'conifer' : 'broadleaf';

      let crownWidth: number;
      let crownBase: number;
      if (species === 'conifer') {
        crownWidth = Math.min(4.0, 1.25 + dbh * rng.range(6.0, 7.6));
        crownBase = height * rng.range(0.3, 0.44);
      } else {
        crownWidth = Math.min(4.8, 1.7 + dbh * rng.range(7.6, 9.2));
        crownBase = height * rng.range(0.46, 0.6);
      }
      const volume = treeVolume(dbh, height, species);
      specs.push({
        id,
        x,
        y,
        groundZ,
        dbh,
        height,
        crownWidth,
        crownBase,
        species,
        volume,
        phase: rng.range(0, Math.PI * 2),
      });
      id++;
    }
  }
  return specs;
}

/** 生成单株树干点 (胸径拟合的数据基础) */
function sampleTrunk(sink: PointSink, spec: TreeSpec, rng: Rng, density: number): void {
  const { x: cx, y: cy, groundZ, dbh, height, crownBase, phase } = spec;
  const nPts = Math.round(9500 * density * (0.72 + dbh / 0.42));
  const rBh = dbh / 2; // 1.3m 处半径 = 真值半径

  for (let k = 0; k < nPts; k++) {
    // 高度: 地面以上 0.02 到冠基上方一点; 用均匀分布 + 少量在胸高带加密
    let hAbove: number;
    if (rng.next() < 0.16) {
      // 16% 点集中在胸高 1.05~1.55m 带, 保证切片稠密
      hAbove = DBH_HEIGHT + rng.gauss(0.16);
      hAbove = Math.max(0.9, Math.min(1.62, hAbove));
    } else {
      hAbove = 0.02 + rng.next() * (crownBase + 0.4 - 0.02);
    }

    const theta = rng.next() * Math.PI * 2;
    // 锥度: 胸高以上略微收分
    const taper = 1 - 0.12 * Math.max(0, (hAbove - DBH_HEIGHT) / height);
    // 根部膨大 (仅贴近地面, 1.3m 处可忽略)
    const flare = 0.035 * Math.exp(-hAbove / 0.22);
    // 树皮多瓣扰动 (确定性谐波, 模拟树皮起伏)
    const bark =
      1 +
      0.018 * Math.sin(3 * theta + phase) +
      0.012 * Math.sin(7 * theta + phase * 2.1) +
      0.007 * Math.sin(13 * theta + phase * 0.7);
    let rad = rBh * taper * bark + flare;

    // 激光测距噪声 + 切向/竖向抖动
    rad += rng.gauss(0.0035);
    // 少量粗差 (混合回波/树皮凸起)
    if (rng.next() < 0.006) rad += rng.range(0.02, 0.06);
    // 随机丢点 (遮挡/扫描间隙)
    if (rng.next() < 0.08) continue;

    const tangential = rng.gauss(0.004);
    const vertical = rng.gauss(0.006);
    const cosT = Math.cos(theta);
    const sinT = Math.sin(theta);
    // 沿切向偏移 tangential (方向 (-sin, cos))
    const px = cx + rad * cosT - tangential * sinT;
    const py = cy + rad * sinT + tangential * cosT;
    const pz = groundZ + hAbove + vertical;
    sink.add(px, py, pz, PointClass.TRUNK);
  }
}

/** 针叶树树冠: 层叠圆锥 */
function sampleConiferCrown(sink: PointSink, spec: TreeSpec, rng: Rng, density: number): void {
  const { x: cx, y: cy, groundZ, height, crownBase, crownWidth, phase } = spec;
  const nPts = Math.round(17000 * density * (0.6 + crownWidth / 4));
  const rBase = crownWidth / 2;
  const zTop = groundZ + height;
  const zBase = groundZ + crownBase;

  for (let k = 0; k < nPts; k++) {
    let t: number;
    if (rng.next() < 0.05) {
      t = 0.96 + rng.next() * 0.04; // 顶梢
    } else {
      t = Math.pow(rng.next(), 0.85); // 偏向下部 (圆锥表面积/枝层)
    }
    const z = zBase + t * (zTop - zBase);
    // 圆锥半径 + 轮生枝层起伏
    const whorl = 1 + 0.1 * Math.sin(t * Math.PI * 9 + phase);
    let rad = rBase * Math.pow(1 - t, 0.9) * whorl * rng.range(0.82, 1.06);
    const theta = rng.next() * Math.PI * 2;
    // 20% 点为冠内穿透点
    if (rng.next() < 0.2) rad *= Math.sqrt(rng.next());
    rad += rng.gauss(0.028);
    const px = cx + rad * Math.cos(theta) + rng.gauss(0.02);
    const py = cy + rad * Math.sin(theta) + rng.gauss(0.02);
    const pz = z + rng.gauss(0.035);
    sink.add(px, py, pz, PointClass.CROWN);
  }
}

/** 阔叶树树冠: 不规则椭球 */
function sampleBroadleafCrown(sink: PointSink, spec: TreeSpec, rng: Rng, density: number): void {
  const { x: cx, y: cy, groundZ, height, crownBase, crownWidth, phase } = spec;
  const nPts = Math.round(19000 * density * (0.6 + crownWidth / 4.5));
  const zc = groundZ + (crownBase + height) / 2;
  const rz = (height - crownBase) / 2;
  const rx = (crownWidth / 2) * rng.range(0.92, 1.08);
  const ry = (crownWidth / 2) * rng.range(0.92, 1.08);

  for (let k = 0; k < nPts; k++) {
    // 均匀方向
    const u = rng.next() * 2 - 1;
    const phi = rng.next() * Math.PI * 2;
    const s = Math.sqrt(Math.max(0, 1 - u * u));
    const dx = s * Math.cos(phi);
    const dy = s * Math.sin(phi);
    const dz = u;
    // 75% 表面, 25% 内部
    let shell = rng.next() < 0.75 ? 1 : Math.cbrt(rng.next());
    // 冠形不规则
    const irregular = 1 + 0.07 * Math.sin(3 * phi + phase) * Math.sin(2 * Math.asin(u)) + 0.05 * Math.sin(5 * phi + u * 3 + phase);
    shell *= irregular;
    const px = cx + dx * rx * shell + rng.gauss(0.025);
    const py = cy + dy * ry * shell + rng.gauss(0.025);
    const pz = zc + dz * rz * shell + rng.gauss(0.03);
    sink.add(px, py, pz, PointClass.CROWN);
  }
}

/** 林下灌木 */
function sampleUnderstory(sink: PointSink, rng: Rng, density: number): void {
  const bushes = Math.round(26 * Math.min(2, 0.6 + density * 0.5));
  for (let b = 0; b < bushes; b++) {
    const bx = rng.range(0.5, PLOT_SIZE - 0.5);
    const by = rng.range(0.5, PLOT_SIZE - 0.5);
    const bz = terrainHeight(bx, by);
    const br = rng.range(0.25, 0.8);
    const bh = rng.range(0.35, 1.1);
    const n = Math.round(320 * density);
    for (let k = 0; k < n; k++) {
      const u = rng.next() * 2 - 1;
      const phi = rng.next() * Math.PI * 2;
      const s = Math.sqrt(Math.max(0, 1 - u * u));
      const shell = rng.next() < 0.7 ? 1 : Math.cbrt(rng.next());
      const px = bx + s * Math.cos(phi) * br * shell + rng.gauss(0.02);
      const py = by + s * Math.sin(phi) * br * shell + rng.gauss(0.02);
      const pz = bz + bh / 2 + u * (bh / 2) * shell + rng.gauss(0.02);
      if (pz < bz - 0.02) continue;
      sink.add(px, py, pz, PointClass.UNDERSTORY);
    }
  }
}

/** 地面点: 抖动格网 + 随机回波 */
function sampleGround(sink: PointSink, rng: Rng, density: number): void {
  const step = 0.05 / Math.sqrt(density);
  const jitter = step * 0.45;
  for (let gx = 0; gx * step < PLOT_SIZE; gx++) {
    for (let gy = 0; gy * step < PLOT_SIZE; gy++) {
      const x = gx * step + step / 2 + rng.range(-jitter, jitter);
      const y = gy * step + step / 2 + rng.range(-jitter, jitter);
      if (x > PLOT_SIZE || y > PLOT_SIZE) continue;
      const z = terrainHeight(x, y) + rng.gauss(0.008);
      sink.add(x, y, z, PointClass.GROUND);
    }
  }
  const extra = Math.round(60000 * density);
  for (let k = 0; k < extra; k++) {
    const x = rng.next() * PLOT_SIZE;
    const y = rng.next() * PLOT_SIZE;
    const z = terrainHeight(x, y) + rng.gauss(0.01);
    sink.add(x, y, z, PointClass.GROUND);
  }
}

/** 预估总点数 (用于预分配) */
export function estimatePointCount(params: GenParams): number {
  const { density, treeCount } = params;
  let trunk = 0;
  let crown = 0;
  // 与 buildTreeSpecs 相同的径阶分布近似估算
  for (let i = 0; i < treeCount; i++) {
    const u = (i + 0.5) / treeCount;
    const dbh = 0.11 + 0.31 * Math.pow(u, 1.12);
    trunk += Math.round(9500 * density * (0.72 + dbh / 0.42) * 0.92); // 丢点 8%
    const cwConifer = Math.min(4.0, 1.25 + dbh * 6.8);
    const cwBroad = Math.min(4.8, 1.7 + dbh * 8.4);
    const cw = params.forestType === 'conifer' ? cwConifer : params.forestType === 'broadleaf' ? cwBroad : (cwConifer + cwBroad) / 2;
    crown += Math.round((params.forestType === 'broadleaf' ? 19000 : 17000) * density * (0.6 + cw / 4.5));
  }
  const step = 0.05 / Math.sqrt(density);
  const gridN = Math.ceil(PLOT_SIZE / step) ** 2;
  const ground = gridN + Math.round(60000 * density);
  const under = Math.round(26 * Math.min(2, 0.6 + density * 0.5) * 320 * density * 0.8);
  return trunk + crown + ground + under + 2000; // 余量
}

export function generatePlot(opts: Partial<GenParams> = {}): GeneratedPlot {
  const params: GenParams = {
    seed: DEFAULT_SEED,
    plotSize: PLOT_SIZE,
    treeCount: TREE_COUNT,
    density: 1,
    forestType: 'mixed',
    ...opts,
  };
  const rng = new Rng(params.seed);
  const specs = buildTreeSpecs(rng, params.forestType);

  const nEst = estimatePointCount(params);
  const sink = makeSink(nEst);

  sampleGround(sink, rng, params.density);
  sampleUnderstory(sink, rng, params.density);
  for (const spec of specs) {
    sampleTrunk(sink, spec, rng, params.density);
    if (spec.species === 'conifer') sampleConiferCrown(sink, spec, rng, params.density);
    else sampleBroadleafCrown(sink, spec, rng, params.density);
  }

  const arrays = sink.finish();
  return { arrays, truth: specsToTruth(specs), params, specs };
}

function specsToTruth(specs: TreeSpec[]): TruthTree[] {
  return specs.map((s) => ({
    id: s.id,
    x: s.x,
    y: s.y,
    groundZ: s.groundZ,
    dbh: s.dbh,
    height: s.height,
    crownWidth: s.crownWidth,
    volume: s.volume,
    species: s.species,
  }));
}
