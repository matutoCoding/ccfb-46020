// 应用会话中枢: 样地/点云/分块/单木状态, IndexedDB 持久化编排,
// 计算 Worker 客户端, 以及与 WebGL Viewer 的数据绑定。

import {
  CloudRecord, GenParams, PlotRecord, ProgressFn, TreeRecord, AccuracyReport,
  ForestType, uid,
} from '../core/types';
import {
  ChunkRecord, ChunkRepo, CloudRepo, PlotRepo, TreeRepo, KvRepo,
} from '../core/db';
import {
  ChunkMeta, assembleChunks, buildGrid, decodeChunk, encodeChunk, partitionIntoChunks,
} from '../core/chunkcodec';
import { LasPointBatch, streamLasFile } from '../core/las';
import { buildAccuracyReport, computePlotStats } from '../core/measure';
import { mergeTrees, splitPointsToNewTree, selectPointsInBox } from '../core/segment';
import type { Viewer, BoxRect, CloudChunkRef } from '../render/viewer';

interface WorkerResultMsg {
  id: number; kind: 'result' | 'error' | 'progress';
  type?: string;
  phase?: string; done?: number; total?: number; message?: string;
  error?: string;
  arrays?: import('../app/compute.worker').WireArrays;
  truth?: CloudRecord['truth'];
  params?: GenParams;
  model?: CloudRecord['groundModel'];
  groundCount?: number; rmse?: number; maxAbs?: number;
  trees?: TreeRecord[]; assigned?: number; unassigned?: number; candidates?: number;
}

class ComputeWorker {
  private worker: Worker;
  private seq = 1;
  private pending = new Map<number, { resolve: (m: WorkerResultMsg) => void; reject: (e: Error) => void; onProgress?: ProgressFn }>();

  constructor() {
    this.worker = new Worker(new URL('./compute.worker.ts', import.meta.url), { type: 'module' });
    this.worker.onmessage = (e: MessageEvent<WorkerResultMsg>) => {
      const m = e.data;
      if (m.kind === 'progress') {
        const p = this.pending.get(m.id);
        p?.onProgress?.(m.phase ?? '', m.done ?? 0, m.total ?? 1, m.message);
        return;
      }
      const p = this.pending.get(m.id);
      if (!p) return;
      this.pending.delete(m.id);
      if (m.kind === 'error') p.reject(new Error(m.error ?? 'worker 计算失败'));
      else p.resolve(m);
    };
    this.worker.onerror = (e) => {
      for (const [, p] of this.pending) p.reject(new Error(e.message || 'Worker 错误'));
      this.pending.clear();
    };
  }

  call(msg: Record<string, unknown>, transfer: Transferable[] = [], onProgress?: ProgressFn): Promise<WorkerResultMsg> {
    const id = this.seq++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, onProgress });
      this.worker.postMessage({ ...msg, id }, transfer);
    });
  }
}

export interface SessionProgress { phase: string; done: number; total: number; message: string }

export class Session {
  plots: PlotRecord[] = [];
  currentPlot: PlotRecord | null = null;
  cloud: CloudRecord | null = null;
  arrays: import('../core/types').CloudArrays | null = null;
  refs: CloudChunkRef[] = [];
  chunkRecords: ChunkRecord[] = [];
  trees: TreeRecord[] = [];
  accuracy: AccuracyReport | null = null;
  stats: ReturnType<typeof computePlotStats> | null = null;
  viewer: Viewer | null = null;
  progress: SessionProgress | null = null;
  busy = false;

  /** 活动页面注册的 3D 交互回调 */
  ui: {
    onPickTree?: (treeId: number | null) => void;
    onBoxRect?: (rect: BoxRect | null, active: boolean) => void;
  } = {};

  private worker = new ComputeWorker();
  private listeners = new Set<() => void>();

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  emit() { this.listeners.forEach((fn) => fn()); }

  formFactor(): number {
    return this.currentPlot?.forestType === 'conifer' ? 0.5
      : this.currentPlot?.forestType === 'broadleaf' ? 0.46 : 0.48;
  }

  async init(): Promise<void> {
    this.plots = await PlotRepo.list();
    this.plots.sort((a, b) => b.createdAt - a.createdAt);
    const lastPlotId = await KvRepo.get<string>('currentPlotId');
    if (lastPlotId) {
      const p = await PlotRepo.get(lastPlotId);
      if (p) {
        await this.selectPlot(p.id, true);
        return;
      }
    }
    this.emit();
  }

  async createPlot(input: { code: string; areaM2: number; forestType: ForestType; note?: string }): Promise<PlotRecord> {
    const p: PlotRecord = {
      id: uid('plot'),
      code: input.code.trim() || `YP-${new Date().getFullYear()}-${String(this.plots.length + 1).padStart(3, '0')}`,
      areaM2: input.areaM2 || 400,
      forestType: input.forestType,
      note: input.note,
      createdAt: Date.now(),
    };
    await PlotRepo.put(p);
    this.plots = await PlotRepo.list();
    this.plots.sort((a, b) => b.createdAt - a.createdAt);
    await KvRepo.set('currentPlotId', p.id);
    this.currentPlot = p;
    this.emit();
    return p;
  }

  async deletePlot(id: string): Promise<void> {
    const { deletePlotCascade } = await import('../core/db');
    await deletePlotCascade(id);
    this.plots = await PlotRepo.list();
    this.plots.sort((a, b) => b.createdAt - a.createdAt);
    if (this.currentPlot?.id === id) {
      this.currentPlot = null;
      this.cloud = null; this.arrays = null; this.trees = []; this.accuracy = null; this.stats = null;
      this.refs = []; this.chunkRecords = [];
      this.viewer?.setCloud({ n: 0 } as never, []);
      await KvRepo.set('currentPlotId', '');
    }
    this.emit();
  }

  async selectPlot(plotId: string, silent = false): Promise<void> {
    const p = await PlotRepo.get(plotId);
    if (!p) return;
    this.currentPlot = p;
    await KvRepo.set('currentPlotId', plotId);
    const clouds = (await CloudRepo.list()).filter((c) => c.plotId === plotId).sort((a, b) => b.createdAt - a.createdAt);
    if (clouds.length) await this.loadCloud(clouds[0].id);
    else {
      this.cloud = null; this.arrays = null; this.trees = []; this.accuracy = null; this.stats = null;
      this.refs = []; this.chunkRecords = [];
      this.viewer?.setCloud({ n: 0 } as never, []);
      this.viewer?.setGroundModel(null);
    }
    if (!silent) this.emit();
  }

  async loadCloud(cloudId: string): Promise<void> {
    const cloud = await CloudRepo.get(cloudId);
    if (!cloud) return;
    this.cloud = cloud;
    const records = await ChunkRepo.byCloud(cloudId);
    records.sort((a, b) => a.index - b.index);
    this.chunkRecords = records;
    const cols = records.map((r) => decodeChunk(r.blob));
    const { arrays, offsets } = assembleChunks(cols);
    this.arrays = arrays;
    this.refs = records.map((r, j) => ({
      meta: {
        index: r.index, cx: r.cx, cy: r.cy, count: r.count,
        minX: r.minX, minY: r.minY, minZ: r.minZ, maxX: r.maxX, maxY: r.maxY, maxZ: r.maxZ,
      } satisfies ChunkMeta,
      offset: offsets[j],
    }));
    const treeRecs = await TreeRepo.byCloud(cloudId);
    this.trees = treeRecs.map(({ key: _key, ...t }) => t as TreeRecord).sort((a, b) => a.id - b.id);
    this.stats = computePlotStats(this.trees, this.currentPlot?.areaM2 ?? cloud.bounds ? this.currentPlot?.areaM2 ?? 400 : 400);
    if (cloud.truth && cloud.truth.length && this.trees.length) {
      this.accuracy = buildAccuracyReport(cloudId, this.trees, cloud.truth);
    } else this.accuracy = null;
    this.pushViewer();
    this.emit();
  }

  attachViewer(v: Viewer) {
    this.viewer = v;
    v.onPickTree = (id) => this.ui.onPickTree?.(id);
    v.onBoxRect = (r, active) => this.ui.onBoxRect?.(r, active);
    this.pushViewer();
  }

  pushViewer() {
    const v = this.viewer;
    const c = this.cloud;
    if (!v || !c || !this.arrays || this.refs.length === 0) return;
    const spanZ = c.bounds.maxZ - c.bounds.minZ;
    v.setCloud(this.arrays, this.refs, { min: 0, max: Math.max(8, spanZ) });
    v.setGroundModel(c.groundModel ?? null);
    if (c.genParams) {
      const s = c.genParams.plotSize;
      v.setPlotRect(0, 0, s, s, c.bounds.minZ - 0.05);
    } else {
      const b = c.bounds;
      v.setPlotRect(b.minX, b.minY, b.maxX, b.maxY, b.minZ - 0.05);
    }
    if (this.trees.length) v.mode = 'tree';
  }

  private setProgress(p: SessionProgress | null) {
    this.progress = p;
    this.emit();
  }

  /** 把当前 arrays 的 h/cls/tree 按分块切片编码并写回 IDB */
  private async persistChunks(): Promise<void> {
    if (!this.arrays) return;
    const a = this.arrays;
    const updated: ChunkRecord[] = [];
    for (let j = 0; j < this.refs.length; j++) {
      const ref = this.refs[j];
      const n = ref.meta.count;
      const off = ref.offset;
      const cols = {
        count: n,
        x: a.x.subarray(off, off + n),
        y: a.y.subarray(off, off + n),
        z: a.z.subarray(off, off + n),
        h: a.h.subarray(off, off + n),
        tree: a.tree.subarray(off, off + n),
        cls: a.cls.subarray(off, off + n),
      };
      const blob = encodeChunk(cols);
      const rec = this.chunkRecords[j];
      rec.blob = blob;
      updated.push(rec);
    }
    await ChunkRepo.bulkPut(updated);
  }

  /** 由点列 + 分块网格创建云记录与分块持久化 (生成/LAS 共用) */
  private async ingestArrays(
    arrays: import('../core/types').CloudArrays,
    meta: { name: string; source: 'las' | 'builtin'; fileName?: string; fileSize?: number; lasInfo?: Partial<CloudRecord>; truth?: CloudRecord['truth']; genParams?: GenParams },
    onProgress?: ProgressFn,
  ): Promise<CloudRecord> {
    const bounds = boundsOf(arrays);
    const chunkSize = 4;
    const grid = buildGrid(bounds.minX, bounds.minY, bounds.maxX, bounds.maxY, chunkSize);
    onProgress?.('chunk', 0.2, 1, '空间分块编码');
    const { metas, blobs } = partitionIntoChunks(arrays, grid);
    // 按块顺序重组 (与持久化/查看器偏移一致)
    const decoded = metas.map((_, j) => decodeChunk(blobs[j]));
    const { arrays: ordered, offsets } = assembleChunks(decoded);

    const cloudId = uid('cloud');
    const chunkRecs: ChunkRecord[] = metas.map((m, j) => ({
      key: `${cloudId}:${m.index}`,
      cloudId, index: m.index, cx: m.cx, cy: m.cy, count: m.count,
      minX: m.minX, minY: m.minY, minZ: m.minZ, maxX: m.maxX, maxY: m.maxY, maxZ: m.maxZ,
      blob: blobs[j],
    }));
    await ChunkRepo.bulkPut(chunkRecs);

    const cloud: CloudRecord = {
      id: cloudId,
      plotId: this.currentPlot!.id,
      name: meta.name,
      source: meta.source,
      fileName: meta.fileName,
      fileSize: meta.fileSize,
      pointCount: ordered.n,
      bounds,
      chunkSize,
      originX: grid.originX, originY: grid.originY, cols: grid.cols, rows: grid.rows,
      chunkCount: metas.length,
      createdAt: Date.now(),
      groundModel: null,
      groundFiltered: false,
      segmented: false,
      truth: meta.truth ?? null,
      genParams: meta.genParams,
      ...meta.lasInfo,
    };
    await CloudRepo.put(cloud);
    await KvRepo.set('lastCloudId', cloudId);

    this.cloud = cloud;
    this.arrays = ordered;
    this.chunkRecords = chunkRecs;
    this.refs = metas.map((m, j) => ({ meta: m, offset: offsets[j] }));
    this.trees = [];
    this.accuracy = null;
    this.stats = null;
    // 未滤波前用相对最低高程做预览着色
    for (let i = 0; i < ordered.n; i++) ordered.h[i] = ordered.z[i] - bounds.minZ;
    this.pushViewer();
    this.viewer && (this.viewer.mode = meta.source === 'builtin' ? 'class' : 'height');
    this.emit();
    return cloud;
  }

  async generateDemo(opts: { density?: number; forestType?: ForestType; seed?: number } = {}, onProgress?: ProgressFn): Promise<{ cloudId: string; pointCount: number; treeCount: number }> {
    if (!this.currentPlot) {
      await this.createPlot({ code: 'YP-2026-001', areaM2: 400, forestType: opts.forestType ?? 'mixed' });
    }
    this.busy = true;
    try {
      const params: GenParams = {
        seed: opts.seed ?? 20261203, plotSize: 20, treeCount: 80,
        density: opts.density ?? 1, forestType: opts.forestType ?? this.currentPlot!.forestType,
      };
      const res = await this.worker.call({ type: 'generate', params }, [], (p, d, t, m) => {
        this.setProgress({ phase: p, done: d, total: t, message: m ?? '' });
        onProgress?.(p, d, t, m);
      });
      if (res.kind === 'error') throw new Error(res.error);
      const w = res.arrays!;
      const arrays: import('../core/types').CloudArrays = { n: w.n, x: w.x, y: w.y, z: w.z, h: w.h, cls: w.cls, tree: w.tree };
      const cloud = await this.ingestArrays(arrays, {
        name: `测试样地 20×20 · 80株 (密度${params.density})`,
        source: 'builtin',
        truth: res.truth ?? null,
        genParams: res.params ?? params,
      }, onProgress);
      return { cloudId: cloud.id, pointCount: cloud.pointCount, treeCount: res.truth?.length ?? 80 };
    } finally {
      this.busy = false;
      this.setProgress(null);
    }
  }

  async importLasFile(file: File, onProgress?: ProgressFn): Promise<CloudRecord> {
    if (!this.currentPlot) await this.createPlot({ code: 'YP-2026-001', areaM2: 400, forestType: 'mixed' });
    this.busy = true;
    try {
      const batches: LasPointBatch[] = [];
      let headerInfo: { version: string; format: number; scale: [number, number, number]; offset: [number, number, number] } | null = null;
      await streamLasFile(file, {
        batchRecords: 131072,
        onBatch: (b) => { batches.push(b); },
        onProgress: (ratio) => {
          this.setProgress({ phase: 'las-read', done: Math.round(ratio * 100), total: 100, message: `分块读取 ${(ratio * 100).toFixed(0)}%` });
          onProgress?.('las-read', ratio, 1, `读取 ${file.name}`);
        },
      });
      // 重新读头信息 (streamLasFile 内部已解析; 这里从首批无法拿 header, 用文件头再读一次小片段)
      const head = await file.slice(0, 4096).arrayBuffer();
      const { parseLasHeader } = await import('../core/las');
      const h = parseLasHeader(head);
      headerInfo = { version: `${h.versionMajor}.${h.versionMinor}`, format: h.pointFormat, scale: h.scale, offset: h.offset };

      const n = batches.reduce((s, b) => s + b.count, 0);
      const arrays: import('../core/types').CloudArrays = {
        n, x: new Float32Array(n), y: new Float32Array(n), z: new Float32Array(n),
        h: new Float32Array(n), cls: new Uint8Array(n), tree: new Int32Array(n),
      };
      let off = 0;
      for (const b of batches) {
        for (let i = 0; i < b.count; i++) {
          const g = off + i;
          arrays.x[g] = b.x[i]; arrays.y[g] = b.y[i]; arrays.z[g] = b.z[i];
          const c = b.cls[i];
          arrays.cls[g] = c === 2 ? 0 : c === 3 || c === 4 || c === 5 ? 2 : 4;
        }
        off += b.count;
      }
      const cloud = await this.ingestArrays(arrays, {
        name: file.name, source: 'las', fileName: file.name, fileSize: file.size,
        lasInfo: {
          lasVersion: headerInfo.version, lasPointFormat: headerInfo.format,
          lasScale: headerInfo.scale, lasOffset: headerInfo.offset,
        },
      }, onProgress);
      return cloud;
    } finally {
      this.busy = false;
      this.setProgress(null);
    }
  }

  async importSampleLas(onProgress?: ProgressFn): Promise<CloudRecord> {
    const url = new URL('sample/plot20x20_80trees.las', document.baseURI).href;
    const resp = await fetch(url);
    if (!resp.ok) throw new Error(`样例 LAS 加载失败 (${resp.status}), 请先运行 npm run gen:test`);
    const blob = await resp.blob();
    const file = new File([blob], 'plot20x20_80trees.las', { type: 'application/octet-stream' });
    return this.importLasFile(file, onProgress);
  }

  async runGround(
    opts: { threshold?: number; coarseCell?: number; fineCell?: number } = {},
    onProgress?: ProgressFn,
  ): Promise<{ groundCount: number; rmse: number }> {
    if (!this.cloud || !this.arrays) throw new Error('请先导入或生成点云');
    this.busy = true;
    try {
      const w = { n: this.arrays.n, x: this.arrays.x, y: this.arrays.y, z: this.arrays.z, h: this.arrays.h, cls: this.arrays.cls, tree: this.arrays.tree };
      const groundOpts = { coarseCell: opts.coarseCell ?? 1, fineCell: opts.fineCell ?? 0.25, threshold: opts.threshold ?? 0.16 };
      const res = await this.worker.call({ type: 'ground', arrays: w, opts: groundOpts },
        [w.x.buffer, w.y.buffer, w.z.buffer, w.h.buffer, w.cls.buffer, w.tree.buffer],
        (p, d, t, m) => { this.setProgress({ phase: p, done: d, total: t, message: m ?? '' }); onProgress?.(p, d, t, m); });
      if (res.kind === 'error') throw new Error(res.error);
      const aw = res.arrays!;
      this.arrays = { n: aw.n, x: aw.x, y: aw.y, z: aw.z, h: aw.h, cls: aw.cls, tree: aw.tree };
      this.cloud.groundModel = res.model!;
      this.cloud.groundFiltered = true;
      await CloudRepo.put(this.cloud);
      await this.persistChunks();
      this.viewer?.setGroundModel(res.model!);
      this.viewer?.refreshAllChunks();
      if (this.viewer) { this.viewer.hMin = 0; this.viewer.hMax = 16; }
      this.emit();
      return { groundCount: res.groundCount ?? 0, rmse: res.rmse ?? 0 };
    } finally {
      this.busy = false;
      this.setProgress(null);
    }
  }

  async runSegmentation(
    opts: { bandLow?: number; bandHigh?: number; eps?: number; minPts?: number; circleThreshold?: number } = {},
    onProgress?: ProgressFn,
  ): Promise<{ count: number; accuracy: AccuracyReport | null }> {
    if (!this.cloud || !this.arrays) throw new Error('请先导入或生成点云');
    if (!this.cloud.groundModel) throw new Error('请先执行地面滤波');
    this.busy = true;
    try {
      const w = { n: this.arrays.n, x: this.arrays.x, y: this.arrays.y, z: this.arrays.z, h: this.arrays.h, cls: this.arrays.cls, tree: this.arrays.tree };
      const segOpts = { cloudId: this.cloud.id, formFactor: this.formFactor(), ...opts };
      const res = await this.worker.call({
        type: 'segment', arrays: w, model: this.cloud.groundModel,
        opts: segOpts,
      }, [w.x.buffer, w.y.buffer, w.z.buffer, w.h.buffer, w.cls.buffer, w.tree.buffer],
        (p, d, t, m) => { this.setProgress({ phase: p, done: d, total: t, message: m ?? '' }); onProgress?.(p, d, t, m); });
      if (res.kind === 'error') throw new Error(res.error);
      const aw = res.arrays!;
      this.arrays = { n: aw.n, x: aw.x, y: aw.y, z: aw.z, h: aw.h, cls: aw.cls, tree: aw.tree };
      this.trees = res.trees!;
      this.cloud.segmented = true;
      await CloudRepo.put(this.cloud);
      await TreeRepo.bulkPut(this.trees);
      await this.persistChunks();
      this.stats = computePlotStats(this.trees, this.currentPlot?.areaM2 ?? 400);
      if (this.cloud.truth?.length) {
        this.accuracy = buildAccuracyReport(this.cloud.id, this.trees, this.cloud.truth);
      }
      this.viewer?.refreshAllChunks();
      if (this.viewer) this.viewer.mode = 'tree';
      this.emit();
      return { count: this.trees.length, accuracy: this.accuracy };
    } finally {
      this.busy = false;
      this.setProgress(null);
    }
  }

  /** 手动合并 (主线程, 单次扫描 + 重算) */
  async merge(keepId: number, removeIds: number[]): Promise<TreeRecord> {
    if (!this.arrays || !this.cloud) throw new Error('无点云');
    this.busy = true;
    try {
      const existing = this.trees.find((t) => t.id === keepId);
      const { record, removedIds } = mergeTrees(this.arrays, this.cloud.id, keepId, removeIds, {
        model: this.cloud.groundModel, formFactor: this.formFactor(),
        species: this.currentPlot?.forestType === 'mixed' ? undefined : this.currentPlot?.forestType,
        existing,
      });
      this.trees = this.trees.filter((t) => !removedIds.includes(t.id));
      const idx = this.trees.findIndex((t) => t.id === keepId);
      if (idx >= 0) this.trees[idx] = record; else this.trees.push(record);
      this.trees.sort((a, b) => a.id - b.id);
      await TreeRepo.put(record);
      for (const id of removedIds) await TreeRepo.remove(this.cloud.id, id);
      await this.persistChunks();
      this.stats = computePlotStats(this.trees, this.currentPlot?.areaM2 ?? 400);
      if (this.cloud.truth?.length) this.accuracy = buildAccuracyReport(this.cloud.id, this.trees, this.cloud.truth);
      this.viewer?.refreshAllChunks();
      this.emit();
      return record;
    } finally {
      this.busy = false;
      this.emit();
    }
  }

  /** 框选点拆分为新树 */
  async splitByIndices(sourceTreeId: number, indices: number[]): Promise<{ newRecord: TreeRecord; sourceRecord: TreeRecord | null }> {
    if (!this.arrays || !this.cloud) throw new Error('无点云');
    if (indices.length < 20) throw new Error('框选点数太少, 请框住整棵树 (含胸高部位)');
    this.busy = true;
    try {
      const newId = Math.max(0, ...this.trees.map((t) => t.id)) + 1;
      const sourceExisting = this.trees.find((t) => t.id === sourceTreeId);
      const { newRecord, sourceRecord } = splitPointsToNewTree(
        this.arrays, this.cloud.id, sourceTreeId, indices, newId,
        { model: this.cloud.groundModel, formFactor: this.formFactor(), sourceExisting },
      );
      this.trees.push(newRecord);
      if (sourceRecord) {
        const idx = this.trees.findIndex((t) => t.id === sourceTreeId);
        if (idx >= 0) this.trees[idx] = sourceRecord;
      }
      this.trees.sort((a, b) => a.id - b.id);
      await TreeRepo.bulkPut(this.trees);
      await this.persistChunks();
      this.stats = computePlotStats(this.trees, this.currentPlot?.areaM2 ?? 400);
      if (this.cloud.truth?.length) this.accuracy = buildAccuracyReport(this.cloud.id, this.trees, this.cloud.truth);
      this.viewer?.refreshAllChunks();
      this.emit();
      return { newRecord, sourceRecord };
    } finally {
      this.busy = false;
      this.emit();
    }
  }

  /** 屏幕矩形框选拆分 (Viewer 做投影) */
  async splitByScreenRect(rect: BoxRect, sourceTreeId?: number): Promise<{ newRecord: TreeRecord }> {
    if (!this.viewer) throw new Error('视图未就绪');
    const ids = this.viewer.selectPointsInScreenRect(rect, sourceTreeId);
    // 选区内若主要属于多棵树, 默认拆到选区中点数最多的源树; 否则要求指定
    const counts = new Map<number, number>();
    for (const i of ids) { const tid = this.arrays!.tree[i]; if (tid) counts.set(tid, (counts.get(tid) ?? 0) + 1); }
    let src = sourceTreeId;
    if (!src) {
      let best = 0;
      for (const [tid, c] of counts) if (c > best) { best = c; src = tid; }
    }
    if (!src) throw new Error('框选区域内没有已分割的树点');
    const sel = ids.filter((i) => this.arrays!.tree[i] === src);
    const r = await this.splitByIndices(src, sel);
    this.viewer?.focusTree(r.newRecord.x, r.newRecord.y, r.newRecord.groundZ, 8);
    return { newRecord: r.newRecord };
  }

  /** 世界盒选拆分 (自动化 API 用) */
  async splitByWorldBox(box: { minX: number; minY: number; minZ: number; maxX: number; maxY: number; maxZ: number }, treeId?: number) {
    const sel = selectPointsInBox(this.arrays!, box, treeId);
    let src = treeId;
    if (!src) {
      const counts = new Map<number, number>();
      for (const i of sel) { const tid = this.arrays!.tree[i]; if (tid) counts.set(tid, (counts.get(tid) ?? 0) + 1); }
      let best = 0;
      for (const [tid, c] of counts) if (c > best) { best = c; src = tid; }
    }
    if (!src) throw new Error('盒内无树点');
    return this.splitByIndices(src, sel.filter((i) => this.arrays!.tree[i] === src));
  }

  async refitTree(treeId: number, band?: { bandLow?: number; bandHigh?: number; threshold?: number }): Promise<TreeRecord | null> {
    if (!this.arrays || !this.cloud) return null;
    const existing = this.trees.find((t) => t.id === treeId);
    const { computeTreeRecord } = await import('../core/measure');
    const rec = computeTreeRecord(this.arrays, treeId, {
      cloudId: this.cloud.id, model: this.cloud.groundModel, formFactor: this.formFactor(),
      existing, band,
    });
    if (rec) {
      const idx = this.trees.findIndex((t) => t.id === treeId);
      if (idx >= 0) this.trees[idx] = rec;
      await TreeRepo.put(rec);
      this.stats = computePlotStats(this.trees, this.currentPlot?.areaM2 ?? 400);
      this.emit();
    }
    return rec;
  }

  /** 导出用: 当前 arrays + trees */
  exportContext() {
    if (!this.arrays || !this.cloud) throw new Error('无点云可导出');
    return { arrays: this.arrays, trees: this.trees, cloud: this.cloud, plot: this.currentPlot };
  }
}

function boundsOf(a: import('../core/types').CloudArrays) {
  let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (let i = 0; i < a.n; i++) {
    if (a.x[i] < minX) minX = a.x[i]; if (a.x[i] > maxX) maxX = a.x[i];
    if (a.y[i] < minY) minY = a.y[i]; if (a.y[i] > maxY) maxY = a.y[i];
    if (a.z[i] < minZ) minZ = a.z[i]; if (a.z[i] > maxZ) maxZ = a.z[i];
  }
  return { minX, minY, minZ, maxX, maxY, maxZ };
}

export const session = new Session();
