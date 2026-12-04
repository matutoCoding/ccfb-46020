// 全局核心类型定义 —— 林业样地点云单木分割系统

/** 林分类型（决定材积方程参数） */
export type StandType = 'conifer' | 'broadleaf' | 'mixed';

export const STAND_TYPE_LABEL: Record<StandType, string> = {
  conifer: '针叶林',
  broadleaf: '阔叶林',
  mixed: '针阔混交林',
};

/** 样地 */
export interface Plot {
  id: string;
  code: string;          // 样地编号，如 YD-2026-001
  areaM2: number;        // 面积（平方米）
  standType: StandType;  // 林分类型
  location?: string;     // 地点/备注
  createdAt: number;
  updatedAt: number;
  /** 关联点云数据集 id */
  cloudId?: string;
  /** 关联分析结果 id */
  resultId?: string;
}

/** 点云分块（加载与渲染的基本单位） */
export interface CloudChunk {
  id: number;
  /** 块内点数 */
  count: number;
  /** 局部坐标：Float32Array(count*3)，xyz，单位米，已平移到块原点 */
  positions: Float32Array;
  /** 每点颜色 RGB0-255，Uint8Array(count*3)；按高度着色时生成 */
  colors?: Uint8Array;
  /** 块世界包围盒（局部坐标 + origin） */
  min: [number, number, number];
  max: [number, number, number];
  /** 块原点（世界坐标）；positions 为相对该原点的坐标 */
  origin: [number, number, number];
}

/** 一个完整点云数据集 */
export interface PointCloud {
  id: string;
  plotId: string;
  name: string;
  source: 'las' | 'synthetic' | 'generated';
  createdAt: number;
  /** LAS 原始缩放/偏移（用于导出保真） */
  lasScale?: [number, number, number];
  lasOffset?: [number, number, number];
  chunks: CloudChunk[];
  pointCount: number;
  /** 各块在“展开点顺序”中的起始全局索引（与 chunks 等长） */
  chunkOffsets?: number[];
  /** 展开后的扁平坐标 N*3（分析/编辑用，与 treeLabels/groundFlags 同序） */
  flatPositions?: Float32Array;
  bounds: { min: [number, number, number]; max: [number, number, number] };
  /** 高度着色模式用的 z 范围（世界坐标） */
  heightRange: [number, number];
  /** 归一化后的地面高度场（每点地面高可查），由地面滤波产生 */
  ground?: GroundModel;
  /** 每点的地面分类标记：0=非地面 1=地面（与“展开后的点顺序”对应） */
  groundFlags?: Uint8Array;
  /** 每点所属单木 id（0 = 未分割/噪声；树 id 从 1 开始），与展开顺序对应 */
  treeLabels?: Int32Array;
  /** 点的展开顺序索引 -> (chunkId, localIndex) 的映射，按需构建 */
  /** 原始 LAS 文件大小（字节），用于展示 */
  fileSize?: number;
}

/** 地面模型：规则格网 DEM（用于归一化与地面渲染） */
export interface GroundModel {
  cell: number;                 // 格网边长（米）
  originX: number;
  originY: number;
  cols: number;
  rows: number;
  /** 每格地面高程（米，世界 z）；NaN 表示无数据 */
  heights: Float32Array;
  /** 插值/填充后是否可用 */
  filled: boolean;
}

/** 圆拟合结果（胸高截面） */
export interface CircleFit {
  cx: number; cy: number;       // 圆心（世界 xy，米）
  r: number;                    // 半径（米）
  dbhCm: number;                // 胸径 = 2r*100
  rmseMm: number;               // 径向残差 RMSE（毫米）
  n: number;                    // 参与拟合点数
  inlierRatio: number;          // RANSAC 内点比例
  method: 'ransac-ls' | 'ls';
}

/** 单木 */
export interface Tree {
  id: number;                   // 树编号（1..N）
  plotId: string;
  cloudId: string;
  /** 树干位置（胸高处圆心，世界坐标 xy；z 为地面+1.3） */
  x: number; y: number;
  /** 胸径（厘米），由 1.3m 截面圆拟合得到 */
  dbhCm: number;
  /** 树高（米）：该树归一化最高点 - 地面高 */
  heightM: number;
  /** 冠幅（米）：冠层点 xy 凸包/最大跨度的等效直径 */
  crownWidthM: number;
  /** 冠面积（平方米，凸包面积） */
  crownAreaM2: number;
  /** 材积（立方米），二元材积方程 */
  volumeM3: number;
  /** 该树点数 */
  pointCount: number;
  /** 胸高截面拟合 */
  circle?: CircleFit;
  /** 渲染颜色 RGB */
  color: [number, number, number];
  /** 分割来源：自动 / 手动合并 / 手动拆分 */
  origin: 'auto' | 'merged' | 'split';
  /** 合并自哪些树 id（用于溯源） */
  mergedFrom?: number[];
  /** 备注 */
  note?: string;
  /** 真值（仅合成测试数据有），用于精度验证 */
  truth?: TreeTruth;
}

/** 合成数据真值 */
export interface TreeTruth {
  x: number; y: number;
  dbhCm: number;      // 真实胸径
  heightM: number;     // 真实树高
  crownR: number;     // 真实冠半径
  radiusNoiseMm: number;
}

/** 样地统计 */
export interface PlotStats {
  treeCount: number;
  meanDbhCm: number;
  meanHeightM: number;
  totalVolumeM3: number;
  volumePerHaM3: number;
  areaM2: number;
  dbhMinCm: number;
  dbhMaxCm: number;
  /** 胸径分布直方图（组距 2cm） */
  dbhHistogram: { bin: string; count: number }[];
}

/** 分析结果（持久化到 IndexedDB） */
export interface AnalysisResult {
  id: string;
  plotId: string;
  cloudId: string;
  createdAt: number;
  ground?: GroundModel;
  trees: Tree[];
  stats: PlotStats;
  /** 分割参数快照 */
  params: SegmentParams;
}

export interface GroundParams {
  cell: number;          // DEM 格网分辨率
  slopeThreshold: number; // 坡度/高差阈值
  iterations: number;
  windowRadius: number;  // 形态学窗口（格数）
}

export interface SegmentParams {
  dbhHeight: number;     // 胸高（米），默认 1.3
  sliceThickness: number;// 胸径切片半厚（米）
  trunkRadiusMin: number;// 树干半径下限（米）
  trunkRadiusMax: number;// 树干半径上限（米）
  clusterCell: number;  // 树干点聚类格网（米）
  minTrunkPoints: number;
  crownAssignMode: 'nearest' | 'region';
  /** 颜色种子 */
  colorSeed: number;
}

/** 导入/生成进度回调 */
export interface ProgressInfo {
  phase: string;
  loaded: number;
  total: number;
  message?: string;
}

export type ProgressCallback = (p: ProgressInfo) => void;

/** 持久化记录（IndexedDB） */
export interface PlotRecord extends Plot {
  /** 点云是否以分块二进制形式存于 DB */
  cloudStored?: boolean;
}
