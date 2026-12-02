// 领域类型定义 —— 样地 / 点云 / 地面模型 / 单木 / 成果

export type ForestType = 'conifer' | 'broadleaf' | 'mixed';

export const FOREST_TYPE_LABEL: Record<ForestType, string> = {
  conifer: '针叶林',
  broadleaf: '阔叶林',
  mixed: '针阔混交林',
};

export const FOREST_TYPE_OPTIONS: { value: ForestType; label: string }[] = [
  { value: 'conifer', label: '针叶林 (杉木/松类)' },
  { value: 'broadleaf', label: '阔叶林 (栎/樟类)' },
  { value: 'mixed', label: '针阔混交林' },
];

/** 点分类码 (写入点记录 pack 低 8 位 / LAS classification) */
export const PointClass = {
  GROUND: 0,
  TRUNK: 1,
  CROWN: 2,
  UNDERSTORY: 3,
  OTHER: 4,
} as const;
export type PointClassCode = (typeof PointClass)[keyof typeof PointClass];

export interface PlotRecord {
  id: string;
  /** 样地编号, 如 YP-2026-001 */
  code: string;
  /** 面积 (平方米) */
  areaM2: number;
  forestType: ForestType;
  note?: string;
  createdAt: number;
}

export interface Bounds {
  minX: number;
  minY: number;
  minZ: number;
  maxX: number;
  maxY: number;
  maxZ: number;
}

/** 地面模型: 规则格网高程栅格 (米, 世界坐标) */
export interface GroundModelDTO {
  originX: number;
  originY: number;
  cell: number;
  cols: number;
  rows: number;
  /** cols*rows, 行优先 (y 方向) */
  heights: number[];
  /** 有效格网数 (无数据格已插值填充, 此值供参考) */
  validCells: number;
}

export interface TruthTree {
  id: number;
  x: number;
  y: number;
  /** 地面高程 */
  groundZ: number;
  /** 真值胸径 (米, 1.3m 处) */
  dbh: number;
  /** 真值树高 (米) */
  height: number;
  /** 真值冠幅 (米, 平均冠径) */
  crownWidth: number;
  /** 真值材积 (立方米, 与系统同一材积模型) */
  volume: number;
  species: 'conifer' | 'broadleaf';
}

export interface CloudRecord {
  id: string;
  plotId: string;
  name: string;
  source: 'las' | 'builtin';
  fileName?: string;
  fileSize?: number;
  pointCount: number;
  bounds: Bounds;
  /** 空间分块边长 (米) */
  chunkSize: number;
  originX: number;
  originY: number;
  cols: number;
  rows: number;
  chunkCount: number;
  lasVersion?: string;
  lasPointFormat?: number;
  /** LAS 量化比例/偏移 (导入自 LAS 时记录) */
  lasScale?: [number, number, number];
  lasOffset?: [number, number, number];
  createdAt: number;
  groundModel: GroundModelDTO | null;
  groundFiltered: boolean;
  segmented: boolean;
  /** 内置生成器附带的真值 (用于精度校验) */
  truth: TruthTree[] | null;
  /** 生成参数 (可复现) */
  genParams?: GenParams;
}

export interface GenParams {
  seed: number;
  plotSize: number;
  treeCount: number;
  /** 密度倍率: 1 ≈ 250~350 万点; 4 ≈ 1000 万点 */
  density: number;
  forestType: ForestType;
}

export interface TreeRecord {
  /** 云内树 id (1..N), 持久化 key = cloudId#id */
  id: number;
  cloudId: string;
  label: string;
  /** 胸高圆心 (地面平面坐标) */
  x: number;
  y: number;
  groundZ: number;
  /** 拟合胸径 (米) */
  dbh: number;
  /** 圆拟合半径 (米) */
  radius: number;
  /** 圆拟合残差 RMS (米) */
  fitRmse: number;
  /** 拟合内点数 */
  fitInliers: number;
  /** 胸高切片点数 */
  slicePoints: number;
  /** 树高 (米) */
  height: number;
  /** 冠幅 (米, 东西/南北平均) */
  crownWidth: number;
  crownWidthX: number;
  crownWidthY: number;
  crownArea: number;
  /** 蓄积量 (立方米) */
  volume: number;
  /** 该树点数 */
  pointCount: number;
  /** 被合并来源树 id 历史 */
  mergedFrom?: number[];
  /** 树种 (生成数据/林分类型推断) */
  species?: 'conifer' | 'broadleaf';
  /** 匹配到的真值 id */
  truthId?: number;
  dbhTruth?: number;
  /** 胸径误差 (米, 估计-真值) */
  dbhError?: number;
  createdAt: number;
  updatedAt: number;
}

export interface AccuracyReport {
  cloudId: string;
  truthCount: number;
  detectedCount: number;
  matchedCount: number;
  /** 检出率 (匹配数/真值数) */
  detectionRate: number;
  dbhMaxAbsErrorM: number;
  dbhMeanAbsErrorM: number;
  dbhRmseM: number;
  dbhMaxErrorCm: number;
  dbhMeanErrorCm: number;
  heightMaxAbsErrorM: number;
  crownMaxAbsErrorM: number;
  volumeTotalEst: number;
  volumeTotalTruth: number;
  /** 是否满足 <1cm 硬指标 */
  dbhGatePass: boolean;
  rows: AccuracyRow[];
}

export interface AccuracyRow {
  treeId: number;
  truthId: number;
  estDbhCm: number;
  truthDbhCm: number;
  dbhErrorCm: number;
  estHeight: number;
  truthHeight: number;
  estCrown: number;
  truthCrown: number;
}

/** 内存中的点云列数据 (核心算法统一输入) */
export interface CloudArrays {
  n: number;
  x: Float32Array;
  y: Float32Array;
  z: Float32Array;
  /** 归一化高程 (相对地面模型, 米); 地面滤波后填充 */
  h: Float32Array;
  /** 点分类码 */
  cls: Uint8Array;
  /** 树归属: 0=未分配, >=1 = TreeRecord.id */
  tree: Int32Array;
}

export interface ProgressFn {
  (phase: string, done: number, total: number, message?: string): void;
}

export function emptyCloudArrays(n: number): CloudArrays {
  return {
    n,
    x: new Float32Array(n),
    y: new Float32Array(n),
    z: new Float32Array(n),
    h: new Float32Array(n),
    cls: new Uint8Array(n),
    tree: new Int32Array(n),
  };
}

export function fmtCm(m: number, digits = 1): string {
  return (m * 100).toFixed(digits);
}

export function uid(prefix = 'id'): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.floor(Math.random() * 1e6).toString(36)}`;
}
