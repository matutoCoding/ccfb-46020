// 应用中枢：全局状态 + Worker 客户端 + 业务动作 + IndexedDB 持久化 + Viewer 联动

import { db, uid, type CloudRecord, type ResultRecord } from '../db/indexeddb';
import { loadLasBlob } from '../core/las';
import { cloudFromLasLoad, partitionSpatial, flattenChunks, colorizeCloud } from '../core/cloud';
import { generateSyntheticPlot, type GenParams } from '../core/synthetic';
import { mergeTreeLabels, splitTreeByLine, maxLabelId } from '../core/segment';
import { computeTreeMetricForId, computeStats, attachTruth } from '../core/metrics';
import { DEFAULT_GROUND_PARAMS, groundHeightAt } from '../core/ground';
import { DEFAULT_SEGMENT_PARAMS } from '../core/segment';
import { mulberry32 } from '../core/math';
import { h, toast } from './dom';
import type {
  Plot, PointCloud, GroundModel, Tree, PlotStats, TreeTruth,
  GroundParams, SegmentParams, StandType,
} from '../core/types';
import type { WorkerRequest, WorkerResponse, ProgressMsg } from '../workers/protocol';
import type { PointViewer, OverlayCircle, Ray } from '../render/viewer';

export type ToolMode = 'orbit' | 'select' | 'merge' | 'split';

interface Snapshot { labels: Int32Array; trees: Tree[]; }

class PipelineClient {
  private worker: Worker;
  private seq = 0;
  private pending = new Map<number, { resolve: (m: WorkerResponse) => void; reject: (e: Error) => void }>();
  onProgress: ((p: ProgressMsg) => void) | null = null;

  constructor() {
    this.worker = new Worker(new URL('../workers/pipeline.worker.ts', import.meta.url), { type: 'module' });
    this.worker.onmessage = (e: MessageEvent<WorkerResponse | ProgressMsg>) => {
      const m = e.data;
      if (m.type === 'progress') { this.onProgress?.(m); return; }
      const p = this.pending.get(m.id);
      if (!p) return;
      this.pending.delete(m.id);
      if (m.type === 'error') p.reject(new Error(m.error));
      else p.resolve(m);
    };
    this.worker.onerror = (e) => {
      for (const [, p] of this.pending) p.reject(new Error(e.message || 'Worker 错误'));
      this.pending.clear();
    };
  }

  call(req: WorkerRequest, transfer: Transferable[] = []): Promise<WorkerResponse> {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (m: WorkerResponse) => void, reject });
      this.worker.postMessage({ ...req, id }, transfer);
    });
  }
}

class AppController {
  plots: Plot[] = [];
  currentPlot: Plot | null = null;
  cloud: PointCloud | null = null;
  ground: GroundModel | null = null;
  groundFlags: Uint8Array | null = null;
  labels: Int32Array | null = null;
  trees: Tree[] = [];
  stats: PlotStats | null = null;
  truth: TreeTruth[] | null = null;
  resultId: string | null = null;
  params: { ground: GroundParams; segment: SegmentParams } = {
    ground: { ...DEFAULT_GROUND_PARAMS },
    segment: { ...DEFAULT_SEGMENT_PARAMS },
  };
  colorMode: 'height' | 'ground' | 'tree' = 'height';
  selectedTreeId: number | null = null;
  tool: ToolMode = 'select';
  mergePick: number[] = [];
  splitA: { x: number; y: number; z: number } | null = null;
  busy: { phase: string; message: string; indeterminate: boolean } | null = null;
  sampleLoaded = false;

  viewer: PointViewer | null = null;
  private client = new PipelineClient();
  private listeners = new Set<() => void>();
  private undoStack: Snapshot[] = [];
  private busyEl: HTMLElement | null = null;

  constructor() {
    this.client.onProgress = (p) => this.setBusy({ phase: p.phase, message: p.message ?? '', indeterminate: true });
  }

  subscribe(fn: () => void): () => void { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  emit(): void { this.listeners.forEach((fn) => fn()); }

  // ---------------- 忙碌遮罩 ----------------
  setBusy(b: AppController['busy']): void {
    this.busy = b;
    if (!this.busyEl) {
      this.busyEl = h('div', { class: 'busy-overlay', hidden: true },
        h('div', { class: 'busy-card' },
          h('div', { class: 'spinner' }),
          h('div', { class: 'busy-phase' }),
          h('div', { class: 'busy-msg' }),
        ),
      );
      document.body.appendChild(this.busyEl);
    }
    const el = this.busyEl;
    if (b) {
      el.hidden = false;
      (el.querySelector('.busy-phase') as HTMLElement).textContent = b.phase;
      (el.querySelector('.busy-msg') as HTMLElement).textContent = b.message;
      requestAnimationFrame(() => el.classList.add('show'));
    } else {
      el.classList.remove('show');
      setTimeout(() => { if (this.busyEl && !this.busy) this.busyEl.hidden = true; }, 250);
    }
  }

  // ---------------- 初始化 / 样地 ----------------
  async init(): Promise<void> {
    this.plots = await db.allPlots();
    this.plots.sort((a, b) => b.createdAt - a.createdAt);
    this.emit();
  }

  async createPlot(input: { code: string; areaM2: number; standType: StandType; location?: string }): Promise<Plot> {
    const now = Date.now();
    const plot: Plot = {
      id: uid('plot'), code: input.code, areaM2: input.areaM2, standType: input.standType,
      location: input.location, createdAt: now, updatedAt: now,
    };
    await db.putPlot(plot);
    this.plots.unshift(plot);
    this.currentPlot = plot;
    this.resetAnalysisState();
    this.emit();
    return plot;
  }

  async deletePlot(plot: Plot): Promise<void> {
    if (plot.cloudId) { const c = await db.getCloud(plot.cloudId).catch(() => undefined); if (c) await db.deleteCloud(c.id); }
    const r = await db.getResultByPlot(plot.id).catch(() => undefined);
    if (r) await db.deleteResult(r.id);
    await db.deletePlot(plot.id);
    this.plots = this.plots.filter((p) => p.id !== plot.id);
    if (this.currentPlot?.id === plot.id) { this.currentPlot = null; this.resetAnalysisState(); }
    this.emit();
  }

  resetAnalysisState(): void {
    this.cloud = null; this.ground = null; this.groundFlags = null; this.labels = null;
    this.trees = []; this.stats = null; this.truth = null; this.resultId = null;
    this.selectedTreeId = null; this.mergePick = []; this.splitA = null; this.undoStack = [];
    this.colorMode = 'height'; this.sampleLoaded = false;
    this.viewer?.setCloud(null);
  }

  /** 打开样地：恢复索引数据、点云 Blob 与分析结果 */
  async openPlot(plot: Plot): Promise<void> {
    this.currentPlot = plot;
    this.resetAnalysisState();
    // 恢复分析结果
    const rec = await db.getResultByPlot(plot.id).catch(() => undefined);
    if (rec) {
      this.resultId = rec.id;
      this.ground = rec.ground ?? null;
      this.trees = rec.trees ?? [];
      this.stats = rec.stats ?? null;
      this.params.segment = { ...DEFAULT_SEGMENT_PARAMS, ...(rec.params?.segment ?? {}) };
      this.params.ground = { ...DEFAULT_GROUND_PARAMS, ...(rec.params?.ground ?? {}) };
      this.truth = rec.truth ?? null;
      if (rec.labelsBuffer) this.labels = new Int32Array(rec.labelsBuffer);
      if (rec.flagsBuffer) this.groundFlags = new Uint8Array(rec.flagsBuffer);
    }
    // 恢复点云
    if (plot.cloudId) {
      const cloudRec = await db.getCloud(plot.cloudId).catch(() => undefined);
      if (cloudRec?.blob) {
        await this.loadLasFromBlob(cloudRec.blob, cloudRec.fileName, { persist: false, cloudId: cloudRec.id });
      }
    }
    if (this.cloud && this.labels && this.ground) {
      this.cloud.treeLabels = this.labels;
      this.cloud.groundFlags = this.groundFlags ?? undefined;
      this.cloud.ground = this.ground;
      this.colorMode = 'tree';
      colorizeCloud(this.cloud, 'tree', this.trees);
      this.viewer?.setCloud(this.cloud);
      this.viewer?.refreshColors();
      this.syncCircleOverlays();
      this.sampleLoaded = !!this.truth;
    } else if (this.cloud) {
      colorizeCloud(this.cloud, 'height');
      this.viewer?.setCloud(this.cloud);
    }
    this.emit();
  }

  // ---------------- 内置测试样地 / LAS 导入 / 压力生成 ----------------

  async loadBuiltinSample(onProgress?: (m: string) => void): Promise<void> {
    let plot = this.plots.find((p) => p.code === 'SAMPLE-20x20-80');
    if (!plot) {
      plot = await this.createPlot({ code: 'SAMPLE-20x20-80', areaM2: 400, standType: 'mixed', location: '内置合成测试样地（20m×20m，80株，含真值）' });
    } else {
      this.currentPlot = plot; this.resetAnalysisState();
    }
    const base = import.meta.env.BASE_URL || '/';
    const lasUrl = `${base}sample/plot20x20_80.las`;
    const truthUrl = `${base}sample/plot20x20_80.truth.json`;
    onProgress?.('下载内置样地 LAS（24MB）…');
    const [lasResp, truthResp] = await Promise.all([fetch(lasUrl), fetch(truthUrl)]);
    if (!lasResp.ok) throw new Error(`样地 LAS 下载失败 (${lasResp.status})`);
    const blob = await lasResp.blob();
    const truth = (await truthResp.json()) as { trees: TreeTruth[] };
    this.truth = truth.trees;
    await this.loadLasFromBlob(blob, 'plot20x20_80.las', { persist: true });
    this.sampleLoaded = true;
    this.emit();
  }

  async importLasFile(file: File): Promise<void> {
    if (!this.currentPlot) throw new Error('请先创建或选择一个样地');
    if (!/\.las$/i.test(file.name)) throw new Error('仅支持 .las 文件（LAS 1.2/1.4，点格式 0-3/6/7）');
    await this.loadLasFromBlob(file, file.name, { persist: true });
    this.emit();
  }

  private async loadLasFromBlob(
    blob: Blob, fileName: string, opts: { persist: boolean; cloudId?: string }
  ): Promise<void> {
    this.setBusy({ phase: '分块加载 LAS', message: fileName, indeterminate: true });
    try {
      const load = await loadLasBlob(blob, {
        pointsPerChunk: 200_000,
        onProgress: (p) => this.setBusy({ phase: p.phase, message: p.message ?? '', indeterminate: true }),
      });
      const cloud = cloudFromLasLoad(this.currentPlot!.id, fileName, load, blob.size);
      if (opts.cloudId) cloud.id = opts.cloudId;
      const { P, offsets } = flattenChunks(cloud.chunks);
      cloud.flatPositions = P;
      cloud.chunkOffsets = offsets;
      this.cloud = cloud;
      this.ground = null; this.groundFlags = null; this.labels = null; this.trees = []; this.stats = null;
      this.colorMode = 'height';
      colorizeCloud(cloud, 'height');
      this.viewer?.setCloud(cloud);
      this.viewer?.setCircles([]);
      this.viewer?.setGroundGrid(null, false);

      if (opts.persist && this.currentPlot) {
        const rec: CloudRecord = { id: cloud.id, plotId: this.currentPlot.id, fileName, source: 'las', blob, createdAt: Date.now() };
        await db.putCloud(rec);
        this.currentPlot.cloudId = cloud.id;
        this.currentPlot.updatedAt = Date.now();
        await db.putPlot(this.currentPlot);
      }
      toast(`点云加载完成：${cloud.pointCount.toLocaleString()} 点，${cloud.chunks.length} 块`, 'success');
    } finally {
      this.setBusy(null);
    }
  }

  async generateStress(preset: GenParams['preset'] = 'stress'): Promise<void> {
    if (!this.currentPlot) {
      await this.createPlot({ code: `STRESS-${Date.now().toString(36).toUpperCase()}`, areaM2: 400, standType: 'mixed', location: '千万点压力测试' });
    }
    this.setBusy({ phase: '生成压力点云', message: preset === 'stress' ? '约 1000 万点…' : '标准样地…', indeterminate: true });
    try {
      const resp = await this.client.call(
        { id: 0, kind: 'generate', params: { seed: 20260518, treeCount: 80, plotSize: 20, preset } },
        []
      );
      if (resp.type === 'error') throw new Error(resp.error);
      if (resp.kind !== 'generate') throw new Error('Worker 返回异常');
      const P = resp.P;
      const chunks = partitionSpatial(P, resp.pointCount, 4);
      const cloud: PointCloud = {
        id: uid('cloud'), plotId: this.currentPlot!.id, name: `合成压力云 ${resp.pointCount.toLocaleString()}点`,
        source: 'generated', createdAt: Date.now(), chunks, pointCount: resp.pointCount,
        bounds: {
          min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity],
        },
        heightRange: [0, 1],
      };
      for (const c of chunks) {
        for (let k = 0; k < 3; k++) {
          if (c.min[k] < cloud.bounds.min[k]) cloud.bounds.min[k] = c.min[k];
          if (c.max[k] > cloud.bounds.max[k]) cloud.bounds.max[k] = c.max[k];
        }
      }
      cloud.heightRange = [cloud.bounds.min[2], cloud.bounds.max[2]];
      const flat = flattenChunks(chunks);
      cloud.flatPositions = flat.P;
      cloud.chunkOffsets = flat.offsets;
      this.cloud = cloud;
      this.truth = resp.truth;
      this.ground = null; this.groundFlags = null; this.labels = null; this.trees = []; this.stats = null;
      this.colorMode = 'height';
      colorizeCloud(cloud, 'height');
      this.viewer?.setCloud(cloud);
      this.viewer?.setCircles([]);
      toast(`压力点云已生成：${resp.pointCount.toLocaleString()} 点 / ${chunks.length} 空间块`, 'success');
      this.emit();
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), 'error');
    } finally {
      this.setBusy(null);
    }
  }

  // ---------------- 分析阶段 ----------------

  async runGround(): Promise<void> {
    if (!this.cloud?.flatPositions) { toast('请先导入或生成点云', 'warn'); return; }
    const P = this.cloud.flatPositions;
    try {
      const resp = await this.client.call(
        { id: 0, kind: 'ground', P, n: P.length / 3, params: this.params.ground },
        [P.buffer]
      );
      if (resp.type === 'error') throw new Error(resp.error);
      if (resp.kind !== 'ground') throw new Error('Worker 返回异常');
      this.cloud.flatPositions = resp.P; // 所有权回传
      this.ground = resp.ground;
      this.groundFlags = resp.flags;
      this.cloud.ground = resp.ground;
      this.cloud.groundFlags = resp.flags;
      this.colorMode = 'ground';
      colorizeCloud(this.cloud, 'ground');
      this.viewer?.refreshColors();
      this.viewer?.setGroundGrid(this.ground, true);
      toast(`地面滤波完成：地面点 ${resp.groundCount.toLocaleString()}，DEM ${this.ground.cols}×${this.ground.rows} 格网`, 'success');
      this.emit();
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), 'error');
    } finally {
      this.setBusy(null);
    }
  }

  async runSegment(): Promise<void> {
    if (!this.cloud?.flatPositions) { toast('请先导入或生成点云', 'warn'); return; }
    if (!this.ground || !this.groundFlags) {
      await this.runGround();
      if (!this.ground) return;
    }
    const P = this.cloud.flatPositions;
    const plot = this.currentPlot!;
    this.setBusy({ phase: '单木分割与测树', message: '胸径拟合 / 区域生长 / 因子计算…', indeterminate: true });
    try {
      const resp = await this.client.call(
        {
          id: 0, kind: 'segment', P, n: P.length / 3,
          ground: this.ground!, flags: this.groundFlags!,
          params: this.params.segment, standType: plot.standType as StandType,
          areaM2: plot.areaM2, plotId: plot.id, cloudId: this.cloud!.id,
          truth: this.truth ?? undefined, seed: 20260518,
        },
        [P.buffer]
      );
      if (resp.type === 'error') throw new Error(resp.error);
      if (resp.kind !== 'segment') throw new Error('Worker 返回异常');
      this.cloud!.flatPositions = resp.P;
      this.labels = resp.labels;
      this.trees = resp.trees;
      this.stats = resp.stats;
      this.cloud!.treeLabels = resp.labels;
      this.cloud!.groundFlags = this.groundFlags ?? undefined;
      this.cloud!.ground = this.ground;
      this.resultId = uid('result');
      this.undoStack = [];
      this.colorMode = 'tree';
      colorizeCloud(this.cloud!, 'tree', this.trees);
      this.viewer?.refreshColors();
      this.syncCircleOverlays();
      this.viewer?.setGroundGrid(this.ground, true);

      const rec: ResultRecord = {
        id: this.resultId, plotId: plot.id, cloudId: this.cloud!.id, createdAt: Date.now(),
        ground: this.ground ?? undefined, trees: this.trees, stats: this.stats!,
        params: { ground: this.params.ground, segment: this.params.segment },
        labelsBuffer: resp.labels.buffer as ArrayBuffer,
        flagsBuffer: this.groundFlags!.buffer as ArrayBuffer,
        truth: this.truth ?? undefined,
        cloudName: this.cloud!.name,
      };
      await db.putResult(rec);
      plot.resultId = this.resultId;
      plot.updatedAt = Date.now();
      await db.putPlot(plot);

      const acc = resp.accuracy;
      toast(
        acc
          ? `分割完成：${this.trees.length} 株；真值比对 ${acc.matched}/80，胸径最大误差 ${acc.maxDbhErrCm.toFixed(2)} cm`
          : `分割完成：检出 ${this.trees.length} 株，平均胸径 ${this.stats!.meanDbhCm} cm`,
        acc && acc.maxDbhErrCm < 1 ? 'success' : 'info', 5200
      );
      this.emit();
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), 'error');
    } finally {
      this.setBusy(null);
    }
  }

  // ---------------- 选择 / 叠加 ----------------

  selectTree(id: number | null): void {
    this.selectedTreeId = id;
    this.syncCircleOverlays();
    this.emit();
  }

  locateTree(id: number): void {
    const t = this.trees.find((x) => x.id === id);
    if (t && this.viewer) {
      const gz = this.ground ? groundHeightAt(this.ground, t.x, t.y) : 0;
      this.viewer.flyTo(t.x, t.y, gz + t.heightM * 0.5, Math.max(5, t.crownWidthM * 2.4));
    }
  }

  syncCircleOverlays(): void {
    if (!this.viewer) return;
    const circles: OverlayCircle[] = this.trees.map((t) => {
      const gz = this.ground ? groundHeightAt(this.ground, t.x, t.y) : 0;
      return {
        x: t.x, y: t.y, z: gz + this.params.segment.dbhHeight,
        r: t.circle?.r ?? t.dbhCm / 200,
        color: t.color,
        highlight: t.id === this.selectedTreeId,
      };
    });
    this.viewer.setCircles(circles);
    this.updateSplitPreview();
  }

  private updateSplitPreview(): void {
    if (!this.viewer) return;
    const segs: { p0: [number, number, number]; p1: [number, number, number]; color: [number, number, number] }[] = [];
    if (this.tool === 'split' && this.splitA) {
      const a = this.splitA;
      segs.push({ p0: [a.x, a.y, a.z + 0.05], p1: [a.x, a.y, a.z + 6], color: [1, 0.85, 0.25] });
    }
    this.viewer.setExtraSegments(segs);
  }

  setTool(mode: ToolMode): void {
    this.tool = mode;
    this.mergePick = [];
    this.splitA = null;
    this.updateSplitPreview();
    this.emit();
  }

  // ---------------- Viewer 点击路由 ----------------

  handleViewerClick(ray: Ray): void {
    if (!this.cloud) return;
    if (this.tool === 'split') {
      if (this.selectedTreeId == null) { toast('请先在树列表或视图中选择要拆分的树', 'warn'); return; }
      const hit = this.viewer?.intersectGround(ray);
      if (!hit) return;
      if (!this.splitA) {
        this.splitA = { x: hit[0], y: hit[1], z: hit[2] };
        this.updateSplitPreview();
        toast('已取分割线第一点，请点击第二点确定分割线', 'info', 2600);
      } else {
        const line = { x1: this.splitA.x, y1: this.splitA.y, x2: hit[0], y2: hit[1] };
        this.splitA = null;
        this.updateSplitPreview();
        this.splitTree(this.selectedTreeId, line);
      }
      return;
    }
    const treeId = this.viewer?.pickTree(ray) ?? 0;
    if (this.tool === 'merge') {
      if (treeId > 0) {
        if (this.mergePick.includes(treeId)) return;
        this.mergePick.push(treeId);
        this.selectTree(treeId);
        if (this.mergePick.length === 2) {
          const [a, b] = this.mergePick;
          this.mergeTrees(a, [b]);
          this.mergePick = [];
        } else {
          toast(`已选第一棵 #${treeId}，再点要合并的树`, 'info', 2600);
        }
      }
      return;
    }
    // select / orbit：点选树
    this.selectTree(treeId > 0 ? treeId : null);
  }

  // ---------------- 手动合并 / 拆分 / 撤销 ----------------

  private snapshot(): void {
    if (!this.labels) return;
    this.undoStack.push({ labels: this.labels.slice(), trees: this.trees.map((t) => ({ ...t, circle: t.circle ? { ...t.circle } : undefined })) });
    if (this.undoStack.length > 10) this.undoStack.shift();
  }

  async mergeTrees(keepId: number, removeIds: number[]): Promise<void> {
    if (!this.labels || !this.cloud?.flatPositions || !this.ground) return;
    removeIds = removeIds.filter((id) => id !== keepId && this.trees.some((t) => t.id === id));
    if (!removeIds.length) { toast('请选择至少两棵不同的树', 'warn'); return; }
    this.snapshot();
    mergeTreeLabels(this.labels, keepId, removeIds);
    const P = this.cloud.flatPositions;
    const kept = this.trees.find((t) => t.id === keepId);
    const mergedFrom = Array.from(new Set([...(kept?.mergedFrom ?? [keepId]), ...removeIds]));
    const recomputed = computeTreeMetricForId(P, P.length / 3, this.ground, this.labels, keepId, {
      plotId: this.currentPlot!.id, cloudId: this.cloud.id, standType: this.currentPlot!.standType,
      params: this.params.segment, rng: mulberry32(7), origin: 'merged', mergedFrom,
    });
    if (recomputed) {
      recomputed.origin = 'merged'; recomputed.mergedFrom = mergedFrom;
      this.trees = this.trees.filter((t) => t.id !== keepId && !removeIds.includes(t.id));
      this.trees.push(recomputed);
      this.trees.sort((a, b) => a.id - b.id);
    }
    this.afterEdit(`已合并 ${removeIds.length + 1} 棵为 #${keepId}`);
  }

  async splitTree(treeId: number, line: { x1: number; y1: number; x2: number; y2: number }): Promise<number | null> {
    if (!this.labels || !this.cloud?.flatPositions || !this.ground) return null;
    this.snapshot();
    const newId = splitTreeByLine(this.labels, treeId, maxLabelId(this.labels), line, this.cloud.flatPositions);
    const P = this.cloud.flatPositions;
    const baseOpts = {
      plotId: this.currentPlot!.id, cloudId: this.cloud.id, standType: this.currentPlot!.standType,
      params: this.params.segment, rng: mulberry32(11),
    };
    const a = computeTreeMetricForId(P, P.length / 3, this.ground, this.labels, treeId, { ...baseOpts, origin: 'split' });
    const b = computeTreeMetricForId(P, P.length / 3, this.ground, this.labels, newId, { ...baseOpts, origin: 'split' });
    this.trees = this.trees.filter((t) => t.id !== treeId);
    if (a) { a.origin = 'split'; this.trees.push(a); }
    if (b) { b.origin = 'split'; this.trees.push(b); }
    this.trees.sort((x, y) => x.id - y.id);
    this.selectedTreeId = newId;
    this.afterEdit(`已按分割线拆分为 #${treeId} 与 #${newId}`);
    return newId;
  }

  async undo(): Promise<void> {
    const snap = this.undoStack.pop();
    if (!snap || !this.cloud) { toast('没有可撤销的操作', 'info'); return; }
    this.labels = snap.labels;
    this.trees = snap.trees;
    this.cloud.treeLabels = snap.labels;
    this.selectedTreeId = null;
    this.afterEdit('已撤销上一步手动编辑', true);
  }

  canUndo(): boolean { return this.undoStack.length > 0; }

  private afterEdit(message: string, silent = false): void {
    if (!this.cloud || !this.currentPlot) return;
    this.stats = computeStats(this.trees, this.currentPlot.areaM2);
    if (this.truth) attachTruth(this.trees, this.truth, 1.2);
    this.cloud.treeLabels = this.labels ?? undefined;
    colorizeCloud(this.cloud, 'tree', this.trees);
    this.viewer?.refreshColors();
    this.syncCircleOverlays();
    // 持久化
    if (this.resultId && this.labels) {
      const rec: ResultRecord = {
        id: this.resultId, plotId: this.currentPlot.id, cloudId: this.cloud.id, createdAt: Date.now(),
        ground: this.ground ?? undefined, trees: this.trees, stats: this.stats,
        params: { ground: this.params.ground, segment: this.params.segment },
        labelsBuffer: this.labels.buffer as ArrayBuffer,
        flagsBuffer: this.groundFlags?.buffer as ArrayBuffer | undefined,
        truth: this.truth ?? undefined,
        cloudName: this.cloud.name,
      };
      void db.putResult(rec);
    }
    if (!silent) toast(message, 'success');
    this.emit();
  }

  /** 重新运行真值比对（ Trees 页精度面板用） */
  accuracyReport() {
    if (!this.truth || !this.trees.length) return null;
    return attachTruth(this.trees, this.truth, 1.2);
  }
}

export const app = new AppController();
