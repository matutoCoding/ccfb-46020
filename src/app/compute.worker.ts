/// <reference lib="webworker" />
// 后台计算 Worker: 测试云生成 / 地面滤波 / 单木分割, 带进度消息。
// 核心算法是纯 TS, 与主线程共用同一份 src/core。

import { generatePlot } from '../core/generator';
import { filterGround, GroundFilterOptions } from '../core/ground';
import { runSegmentation, SegmentOptions } from '../core/segment';
import { CloudArrays, GroundModelDTO, TreeRecord, GenParams } from '../core/types';

export interface WireArrays {
  n: number;
  x: Float32Array; y: Float32Array; z: Float32Array;
  h: Float32Array; cls: Uint8Array; tree: Int32Array;
}

function toWire(a: CloudArrays): WireArrays {
  return { n: a.n, x: a.x, y: a.y, z: a.z, h: a.h, cls: a.cls, tree: a.tree };
}
function fromWire(w: WireArrays): CloudArrays {
  return { n: w.n, x: w.x, y: w.y, z: w.z, h: w.h, cls: w.cls, tree: w.tree };
}
function transferOf(w: WireArrays): Transferable[] {
  return [w.x.buffer, w.y.buffer, w.z.buffer, w.h.buffer, w.cls.buffer, w.tree.buffer];
}

export type WorkerRequest =
  | { id: number; type: 'generate'; params: GenParams }
  | { id: number; type: 'ground'; arrays: WireArrays; opts?: GroundFilterOptions }
  | { id: number; type: 'segment'; arrays: WireArrays; model: GroundModelDTO | null; opts?: Omit<SegmentOptions, 'model'> };

const ctx = self as unknown as DedicatedWorkerGlobalScope;

function progress(id: number, phase: string, done: number, total: number, message?: string) {
  ctx.postMessage({ id, kind: 'progress', phase, done, total, message });
}

ctx.onmessage = (e: MessageEvent<WorkerRequest>) => {
  const msg = e.data;
  try {
    if (msg.type === 'generate') {
      const gen = generatePlot(msg.params);
      const w = toWire(gen.arrays);
      ctx.postMessage(
        { id: msg.id, kind: 'result', type: 'generate', arrays: w, truth: gen.truth, params: gen.params, specs: gen.specs },
        transferOf(w),
      );
      return;
    }
    if (msg.type === 'ground') {
      const a = fromWire(msg.arrays);
      const res = filterGround(a, msg.opts ?? {}, (phase, done, total, message) => progress(msg.id, phase, done, total, message));
      const w = toWire(a);
      ctx.postMessage(
        { id: msg.id, kind: 'result', type: 'ground', arrays: w, model: res.model, groundCount: res.groundCount, rmse: res.rmse, maxAbs: res.maxAbs },
        transferOf(w),
      );
      return;
    }
    if (msg.type === 'segment') {
      const a = fromWire(msg.arrays);
      const res = runSegmentation(a, { ...(msg.opts ?? {}), model: msg.model }, (phase, done, total, message) =>
        progress(msg.id, phase, done, total, message));
      const w = toWire(a);
      ctx.postMessage(
        { id: msg.id, kind: 'result', type: 'segment', arrays: w, trees: res.trees as TreeRecord[], candidates: res.candidates.length, assigned: res.assignedCount, unassigned: res.unassignedCount },
        transferOf(w),
      );
      return;
    }
  } catch (err) {
    ctx.postMessage({ id: (msg as { id: number }).id, kind: 'error', error: err instanceof Error ? err.message : String(err) });
  }
};
