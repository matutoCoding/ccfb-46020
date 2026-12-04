// 完整分析流水线：地面滤波 -> 树干检测 -> 体素分割 -> 测树因子/统计 -> 真值比对
// 浏览器 Worker 与 Node 精度验证脚本共用同一套核心逻辑。

import type {
  GroundModel, GroundParams, SegmentParams, StandType, Tree, TreeTruth, PlotStats,
} from './types';
import { DEFAULT_GROUND_PARAMS, filterGround } from './ground';
import { DEFAULT_SEGMENT_PARAMS, detectTrunks, segmentByVoxelGrowth, type TrunkSeed } from './segment';
import { computeAllTrees, attachTruth, type AccuracyReport } from './metrics';
import { mulberry32 } from './math';

export interface PipelineOptions {
  areaM2: number;
  standType: StandType;
  plotId?: string;
  cloudId?: string;
  groundParams?: GroundParams;
  segmentParams?: SegmentParams;
  seed?: number;
  truth?: TreeTruth[];
  truthTerrain?: (x: number, y: number) => number;
  onStage?: (stage: string, detail?: string) => void;
}

export interface PipelineOutput {
  ground: GroundModel;
  groundFlags: Uint8Array;
  labels: Int32Array;
  seeds: TrunkSeed[];
  trees: Tree[];
  stats: PlotStats;
  accuracy?: AccuracyReport;
  groundRmseMm?: number;
  timings: Record<string, number>;
}

export async function runFullPipeline(
  P: Float32Array,
  n: number,
  opts: PipelineOptions
): Promise<PipelineOutput> {
  const timings: Record<string, number> = {};
  const t0 = performanceNow();
  const rng = mulberry32(opts.seed ?? 20260518);
  const gp = { ...DEFAULT_GROUND_PARAMS, ...(opts.groundParams ?? {}) };
  const sp = { ...DEFAULT_SEGMENT_PARAMS, ...(opts.segmentParams ?? {}) };

  opts.onStage?.('ground', '地面点滤波与 DEM 构建');
  let t = performanceNow();
  const gr = filterGround(P, n, gp, opts.truthTerrain);
  timings.groundMs = performanceNow() - t;

  opts.onStage?.('detect', '胸高切片圆拟合检测树干');
  t = performanceNow();
  const seeds = detectTrunks(P, n, gr.ground, sp, rng);
  timings.detectMs = performanceNow() - t;

  opts.onStage?.('segment', '体素区域生长分割单木');
  t = performanceNow();
  const labels = segmentByVoxelGrowth(P, n, gr.ground, gr.flags, seeds, 0.22, sp.dbhHeight);
  timings.segmentMs = performanceNow() - t;

  opts.onStage?.('metrics', '计算胸径/树高/冠幅/材积');
  t = performanceNow();
  const { trees, stats } = computeAllTrees(P, n, gr.ground, labels, {
    plotId: opts.plotId ?? 'plot', cloudId: opts.cloudId ?? 'cloud',
    standType: opts.standType, params: sp, rng, areaM2: opts.areaM2,
    seedCenters: seeds.map((s) => ({ id: s.id, x: s.cx, y: s.cy })),
  });
  timings.metricsMs = performanceNow() - t;
  timings.totalMs = performanceNow() - t0;

  let accuracy: AccuracyReport | undefined;
  if (opts.truth && opts.truth.length) {
    accuracy = attachTruth(trees, opts.truth, 1.2);
  }

  return {
    ground: gr.ground, groundFlags: gr.flags, labels, seeds, trees, stats,
    accuracy, groundRmseMm: gr.rmseToTerrain, timings,
  };
}

/** 仅地面阶段（地面页） */
export function runGroundStage(P: Float32Array, n: number, params?: GroundParams, truthTerrain?: (x: number, y: number) => number) {
  return filterGround(P, n, { ...DEFAULT_GROUND_PARAMS, ...(params ?? {}) }, truthTerrain);
}

/** 分割 + 测树阶段（分割页），需要已有的地面模型与分类标记 */
export function runSegmentStage(
  P: Float32Array, n: number, ground: GroundModel, groundFlags: Uint8Array,
  params?: SegmentParams, standType: StandType = 'mixed', areaM2 = 400,
  plotId = 'plot', cloudId = 'cloud', seed = 20260518, truth?: TreeTruth[]
) {
  const sp = { ...DEFAULT_SEGMENT_PARAMS, ...(params ?? {}) };
  const rng = mulberry32(seed);
  const seeds = detectTrunks(P, n, ground, sp, rng);
  const labels = segmentByVoxelGrowth(P, n, ground, groundFlags, seeds, 0.22, sp.dbhHeight);
  const { trees, stats } = computeAllTrees(P, n, ground, labels, {
    plotId, cloudId, standType, params: sp, rng, areaM2,
    seedCenters: seeds.map((s) => ({ id: s.id, x: s.cx, y: s.cy })),
  });
  const accuracy = truth && truth.length ? attachTruth(trees, truth, 1.2) : undefined;
  return { seeds, labels, trees, stats, accuracy };
}

// Node 环境没有 performance 全局时的回退
function performanceNow(): number {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') return performance.now();
  return Date.now();
}
