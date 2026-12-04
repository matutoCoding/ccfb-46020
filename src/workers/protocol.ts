// 主线程 <-> 流水线 Worker 消息协议

import type { GroundModel, GroundParams, SegmentParams, StandType, TreeTruth, Tree, PlotStats } from '../core/types';
import type { GenParams } from '../core/synthetic';
import type { TrunkSeed } from '../core/segment';
import type { AccuracyReport } from '../core/metrics';

export interface ProgressMsg {
  type: 'progress';
  id: number;
  phase: string;
  message?: string;
}

export type WorkerRequest =
  | { id: number; kind: 'generate'; params: GenParams }
  | {
      id: number; kind: 'ground';
      P: Float32Array; n: number; params: GroundParams;
    }
  | {
      id: number; kind: 'segment';
      P: Float32Array; n: number;
      ground: GroundModel; flags: Uint8Array;
      params: SegmentParams; standType: StandType; areaM2: number;
      plotId: string; cloudId: string; truth?: TreeTruth[]; seed?: number;
    };

export type WorkerResponse =
  | { id: number; type: 'result'; kind: 'generate'; ok: true; P: Float32Array; pointCount: number; truth: TreeTruth[]; groundCount: number }
  | { id: number; type: 'result'; kind: 'ground'; ok: true; P: Float32Array; ground: GroundModel; flags: Uint8Array; groundCount: number }
  | {
      id: number; type: 'result'; kind: 'segment'; ok: true; P: Float32Array;
      seeds: TrunkSeed[]; labels: Int32Array; trees: Tree[]; stats: PlotStats;
      accuracy?: AccuracyReport;
    }
  | { id: number; type: 'error'; ok: false; error: string };

export type WorkerOut = ProgressMsg | WorkerResponse;
