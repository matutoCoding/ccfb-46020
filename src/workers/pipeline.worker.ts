/// <reference lib="webworker" />
// 流水线 Worker：把地面滤波 / 单木分割 / 测树因子等重计算移出主线程，
// 保证 1000 万点级数据在分析期间 UI 仍可响应、浏览不卡。

import { generateSyntheticPlot } from '../core/synthetic';
import { runGroundStage, runSegmentStage } from '../core/pipeline';
import type { WorkerRequest, WorkerOut } from './protocol';

const ctx = self as unknown as DedicatedWorkerGlobalScope;

function post(msg: WorkerOut, transfer: Transferable[] = []) {
  ctx.postMessage(msg, transfer);
}

ctx.onmessage = async (e: MessageEvent<WorkerRequest>) => {
  const req = e.data;
  try {
    if (req.kind === 'generate') {
      post({ type: 'progress', id: req.id, phase: '生成合成样地点云', message: '按 20m×20m、80 株树建模…' });
      await new Promise((r) => setTimeout(r, 30));
      const syn = generateSyntheticPlot(req.params);
      post(
        {
          id: req.id, type: 'result', kind: 'generate', ok: true,
          P: syn.positions, pointCount: syn.pointCount, truth: syn.truth, groundCount: syn.groundCount,
        },
        [syn.positions.buffer]
      );
      return;
    }

    if (req.kind === 'ground') {
      post({ type: 'progress', id: req.id, phase: '地面滤波', message: '构建 DEM 并分类地面点…' });
      await new Promise((r) => setTimeout(r, 20));
      const gr = runGroundStage(req.P, req.n, req.params);
      post(
        { id: req.id, type: 'result', kind: 'ground', ok: true, P: req.P, ground: gr.ground, flags: gr.flags, groundCount: gr.groundCount },
        [req.P.buffer]
      );
      return;
    }

    if (req.kind === 'segment') {
      post({ type: 'progress', id: req.id, phase: '树干检测与分割', message: '胸高圆拟合 + 体素区域生长…' });
      await new Promise((r) => setTimeout(r, 20));
      const out = runSegmentStage(
        req.P, req.n, req.ground, req.flags, req.params,
        req.standType, req.areaM2, req.plotId, req.cloudId, req.seed ?? 20260518, req.truth
      );
      post(
        {
          id: req.id, type: 'result', kind: 'segment', ok: true, P: req.P,
          seeds: out.seeds, labels: out.labels, trees: out.trees, stats: out.stats, accuracy: out.accuracy,
        },
        [req.P.buffer, out.labels.buffer]
      );
      return;
    }
  } catch (err) {
    post({ id: (req as { id: number }).id, type: 'error', ok: false, error: err instanceof Error ? err.message : String(err) });
  }
};
