// 自动化验收 API: 挂在 window.__FOREST__ 上, 供无头浏览器 E2E / 外部评测驱动完整流程。
// 所有方法都是异步的; 长任务进度可轮询 getState().progress / busy。

import { session } from './session';
import { treesToCsv, buildTreeLasZip } from '../core/export';
import type { Viewer } from '../render/viewer';
import type { ForestType } from '../core/types';

export interface ForestApi {
  version: string;
  getState(): Record<string, unknown>;
  createPlot(input: { code?: string; areaM2?: number; forestType?: ForestType }): Promise<unknown>;
  generateDemo(opts?: { density?: number; forestType?: ForestType; seed?: number }): Promise<{ cloudId: string; pointCount: number; treeCount: number }>;
  importSampleLas(): Promise<{ id: string; pointCount: number }>;
  runGround(opts?: { threshold?: number; coarseCell?: number; fineCell?: number }): Promise<{ groundCount: number; rmse: number }>;
  runSegmentation(opts?: { bandLow?: number; bandHigh?: number; eps?: number }): Promise<{ count: number; accuracy: unknown }>;
  /** 一键完整流程: 建样地(如需) -> 生成 -> 滤波 -> 分割, 返回关键指标 */
  runFullDemo(opts?: { density?: number }): Promise<{ pointCount: number; treeCount: number; dbhMaxErrorCm: number; gatePass: boolean; detected: number; matched: number }>;
  merge(keepId: number, removeIds: number[]): Promise<unknown>;
  splitWorldBox(box: { minX: number; minY: number; minZ: number; maxX: number; maxY: number; maxZ: number }, treeId?: number): Promise<unknown>;
  refitTree(id: number, band?: { bandLow?: number; bandHigh?: number; threshold?: number }): Promise<unknown>;
  exportCsv(): string;
  exportZipSize(): number;
  viewerFps(): number | null;
  setColorMode(m: 'height' | 'class' | 'tree'): void;
}

declare global {
  interface Window { __FOREST__?: ForestApi }
}

export function installApi(_deps: { viewer: Viewer }): void {
  const api: ForestApi = {
    version: '1.0.0',
    getState() {
      return {
        ready: true,
        busy: session.busy,
        progress: session.progress,
        plot: session.currentPlot ? {
          id: session.currentPlot.id, code: session.currentPlot.code,
          areaM2: session.currentPlot.areaM2, forestType: session.currentPlot.forestType,
        } : null,
        cloud: session.cloud ? {
          id: session.cloud.id, name: session.cloud.name, source: session.cloud.source,
          pointCount: session.cloud.pointCount, chunkCount: session.cloud.chunkCount,
          bounds: session.cloud.bounds, groundFiltered: session.cloud.groundFiltered,
          segmented: session.cloud.segmented, truthCount: session.cloud.truth?.length ?? 0,
          hasGroundModel: !!session.cloud.groundModel,
        } : null,
        treeCount: session.trees.length,
        trees: session.trees,
        stats: session.stats,
        accuracy: session.accuracy,
        fps: session.viewer?.getFps() ?? null,
        webgl2: !!document.createElement('canvas').getContext('webgl2'),
        indexedDb: typeof indexedDB !== 'undefined',
      };
    },
    async createPlot(input) {
      return session.createPlot({
        code: input.code ?? `API-${Date.now().toString(36)}`,
        areaM2: input.areaM2 ?? 400,
        forestType: input.forestType ?? 'mixed',
      });
    },
    async generateDemo(opts) {
      return session.generateDemo(opts ?? {});
    },
    async importSampleLas() {
      const c = await session.importSampleLas();
      return { id: c.id, pointCount: c.pointCount };
    },
    async runGround(opts) {
      return session.runGround(opts ?? {});
    },
    async runSegmentation(opts) {
      return session.runSegmentation(opts ?? {});
    },
    async runFullDemo(opts) {
      if (!session.currentPlot) {
        await session.createPlot({ code: 'YP-API-20x20', areaM2: 400, forestType: 'mixed' });
      }
      const gen = await session.generateDemo({ density: opts?.density ?? 1 });
      await session.runGround({ threshold: 0.16 });
      const seg = await session.runSegmentation({});
      const acc = session.accuracy;
      return {
        pointCount: gen.pointCount,
        treeCount: gen.treeCount,
        detected: seg.count,
        matched: acc?.matchedCount ?? 0,
        dbhMaxErrorCm: acc?.dbhMaxErrorCm ?? -1,
        gatePass: !!acc?.dbhGatePass,
      };
    },
    async merge(keepId, removeIds) {
      return session.merge(keepId, removeIds);
    },
    async splitWorldBox(box, treeId) {
      return session.splitByWorldBox(box, treeId);
    },
    async refitTree(id, band) {
      return session.refitTree(id, band);
    },
    exportCsv() {
      const { trees, cloud, plot } = session.exportContext();
      return treesToCsv(trees, { code: plot?.code, areaM2: plot?.areaM2, forestType: plot?.forestType });
    },
    exportZipSize() {
      const { arrays, trees } = session.exportContext();
      return buildTreeLasZip(arrays, trees).byteLength;
    },
    viewerFps() {
      return session.viewer ? session.viewer.getFps() : null;
    },
    setColorMode(m) {
      if (session.viewer) session.viewer.mode = m;
    },
  };
  window.__FOREST__ = api;
  // 便于控制台/验收确认
  console.info('[林云测树] window.__FOREST__ API 已就绪; 可调用 __FOREST__.runFullDemo() 一键跑通。');
}
