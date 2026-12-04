// IndexedDB 持久化：样地、点云源文件 Blob、分析结果（地面模型/树木/统计/每点标签）

import type { Plot, AnalysisResult, PointCloud, GroundParams, SegmentParams, TreeTruth } from '../core/types';

const DB_NAME = 'forest-plot-db';
const DB_VERSION = 1;
const STORE_PLOTS = 'plots';
const STORE_CLOUDS = 'clouds';
const STORE_RESULTS = 'results';

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_PLOTS)) db.createObjectStore(STORE_PLOTS, { keyPath: 'id' });
      if (!db.objectStoreNames.contains(STORE_CLOUDS)) db.createObjectStore(STORE_CLOUDS, { keyPath: 'id' });
      if (!db.objectStoreNames.contains(STORE_RESULTS)) db.createObjectStore(STORE_RESULTS, { keyPath: 'id' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function tx<T>(store: string, mode: IDBTransactionMode, run: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return openDb().then((db) => new Promise<T>((resolve, reject) => {
    const t = db.transaction(store, mode);
    const req = run(t.objectStore(store));
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  }));
}

export interface CloudRecord {
  id: string;
  plotId: string;
  fileName: string;
  source: PointCloud['source'];
  blob?: Blob;            // LAS 原始文件（导入或由生成点编码）
  genSeed?: number;       // 程序化生成参数（可复现）
  genPreset?: string;
  createdAt: number;
}

export interface ResultRecord extends Omit<AnalysisResult, 'params'> {
  /** 同时保存地面滤波与分割参数 */
  params: { ground: GroundParams; segment: SegmentParams };
  /** 每点树标签 Int32 原始字节（与点序对应） */
  labelsBuffer?: ArrayBuffer;
  /** 地面分类 Uint8 原始字节 */
  flagsBuffer?: ArrayBuffer;
  /** 真值（合成样地） */
  truth?: TreeTruth[];
  cloudName?: string;
}

export const db = {
  async putPlot(p: Plot): Promise<void> { await tx(STORE_PLOTS, 'readwrite', (s) => s.put(p)); },
  async getPlot(id: string): Promise<Plot | undefined> { return tx<Plot | undefined>(STORE_PLOTS, 'readonly', (s) => s.get(id) as IDBRequest<Plot | undefined>); },
  async allPlots(): Promise<Plot[]> { return tx<Plot[]>(STORE_PLOTS, 'readonly', (s) => s.getAll() as IDBRequest<Plot[]>); },
  async deletePlot(id: string): Promise<void> { await tx(STORE_PLOTS, 'readwrite', (s) => s.delete(id)); },

  async putCloud(c: CloudRecord): Promise<void> { await tx(STORE_CLOUDS, 'readwrite', (s) => s.put(c)); },
  async getCloud(id: string): Promise<CloudRecord | undefined> { return tx<CloudRecord | undefined>(STORE_CLOUDS, 'readonly', (s) => s.get(id) as IDBRequest<CloudRecord | undefined>); },
  async deleteCloud(id: string): Promise<void> { await tx(STORE_CLOUDS, 'readwrite', (s) => s.delete(id)); },

  async putResult(r: ResultRecord): Promise<void> { await tx(STORE_RESULTS, 'readwrite', (s) => s.put(r)); },
  async getResult(id: string): Promise<ResultRecord | undefined> { return tx<ResultRecord | undefined>(STORE_RESULTS, 'readonly', (s) => s.get(id) as IDBRequest<ResultRecord | undefined>); },
  async getResultByPlot(plotId: string): Promise<ResultRecord | undefined> {
    const all = await tx<ResultRecord[]>(STORE_RESULTS, 'readonly', (s) => s.getAll() as IDBRequest<ResultRecord[]>);
    return all.filter((r) => r.plotId === plotId).sort((a, b) => b.createdAt - a.createdAt)[0];
  },
  async deleteResult(id: string): Promise<void> { await tx(STORE_RESULTS, 'readwrite', (s) => s.delete(id)); },
};

/** 生成唯一 id */
export function uid(prefix = 'id'): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.floor(Math.random() * 1e6).toString(36)}`;
}
