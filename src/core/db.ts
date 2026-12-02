// IndexedDB 持久化: 样地 / 点云元数据 / 空间分块二进制 / 单木记录 / KV 设置
// 纯浏览器 API; Node 验证脚本不经过本模块。

import { CloudRecord, PlotRecord, TreeRecord } from './types';

const DB_NAME = 'forest-cloud-db';
const DB_VERSION = 1;

export const STORE = {
  PLOTS: 'plots',
  CLOUDS: 'clouds',
  CHUNKS: 'chunks',
  TREES: 'trees',
  KV: 'kv',
} as const;

export interface ChunkRecord {
  /** `${cloudId}:${index}` */
  key: string;
  cloudId: string;
  index: number;
  cx: number;
  cy: number;
  count: number;
  minX: number; minY: number; minZ: number;
  maxX: number; maxY: number; maxZ: number;
  blob: ArrayBuffer;
}

export interface TreeKeyRecord extends TreeRecord {
  key: string;
}

let dbPromise: Promise<IDBDatabase> | null = null;

export function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('当前环境不支持 IndexedDB'));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE.PLOTS)) db.createObjectStore(STORE.PLOTS, { keyPath: 'id' });
      if (!db.objectStoreNames.contains(STORE.CLOUDS)) db.createObjectStore(STORE.CLOUDS, { keyPath: 'id' });
      if (!db.objectStoreNames.contains(STORE.CHUNKS)) {
        const s = db.createObjectStore(STORE.CHUNKS, { keyPath: 'key' });
        s.createIndex('cloudId', 'cloudId', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE.TREES)) {
        const s = db.createObjectStore(STORE.TREES, { keyPath: 'key' });
        s.createIndex('cloudId', 'cloudId', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE.KV)) db.createObjectStore(STORE.KV, { keyPath: 'k' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function tx<T>(store: string, mode: IDBTransactionMode, run: (s: IDBObjectStore) => IDBRequest<T> | void): Promise<T> {
  return openDb().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const t = db.transaction(store, mode);
        const s = t.objectStore(store);
        let req: IDBRequest<T> | undefined;
        try {
          req = run(s) as IDBRequest<T> | undefined;
        } catch (e) {
          reject(e);
          return;
        }
        t.oncomplete = () => resolve(req ? req.result : (undefined as T));
        t.onerror = () => reject(t.error);
        t.onabort = () => reject(t.abort);
      }),
  );
}

export async function idbPut<T>(store: string, value: T): Promise<void> {
  await tx(store, 'readwrite', (s) => s.put(value as never));
}

export async function idbGet<T>(store: string, key: string): Promise<T | undefined> {
  return tx<T | undefined>(store, 'readonly', (s) => s.get(key) as IDBRequest<T | undefined>);
}

export async function idbGetAll<T>(store: string): Promise<T[]> {
  return tx<T[]>(store, 'readonly', (s) => s.getAll() as IDBRequest<T[]>);
}

export async function idbDelete(store: string, key: string): Promise<void> {
  await tx(store, 'readwrite', (s) => s.delete(key));
}

export async function idbClear(store: string): Promise<void> {
  await tx(store, 'readwrite', (s) => s.clear());
}

export async function idbGetAllByIndex<T>(store: string, index: string, value: string): Promise<T[]> {
  const db = await openDb();
  return new Promise<T[]>((resolve, reject) => {
    const t = db.transaction(store, 'readonly');
    const req = t.objectStore(store).index(index).getAll(value);
    req.onsuccess = () => resolve(req.result as T[]);
    req.onerror = () => reject(req.error);
  });
}

export async function idbBulkPut(store: string, values: unknown[]): Promise<void> {
  const db = await openDb();
  return new Promise<void>((resolve, reject) => {
    const t = db.transaction(store, 'readwrite');
    const s = t.objectStore(store);
    for (const v of values) s.put(v as never);
    t.oncomplete = () => resolve();
    t.onerror = () => reject(t.error);
  });
}

// ---------------- 领域仓储 ----------------

export const PlotRepo = {
  list: () => idbGetAll<PlotRecord>(STORE.PLOTS),
  get: (id: string) => idbGet<PlotRecord>(STORE.PLOTS, id),
  put: (p: PlotRecord) => idbPut(STORE.PLOTS, p),
  remove: (id: string) => idbDelete(STORE.PLOTS, id),
};

export const CloudRepo = {
  list: () => idbGetAll<CloudRecord>(STORE.CLOUDS),
  get: (id: string) => idbGet<CloudRecord>(STORE.CLOUDS, id),
  put: (c: CloudRecord) => idbPut(STORE.CLOUDS, c),
  remove: (id: string) => idbDelete(STORE.CLOUDS, id),
};

export const ChunkRepo = {
  byCloud: (cloudId: string) => idbGetAllByIndex<ChunkRecord>(STORE.CHUNKS, 'cloudId', cloudId),
  put: (c: ChunkRecord) => idbPut(STORE.CHUNKS, c),
  bulkPut: (cs: ChunkRecord[]) => idbBulkPut(STORE.CHUNKS, cs),
  removeByCloud: async (cloudId: string) => {
    const cs = await ChunkRepo.byCloud(cloudId);
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const t = db.transaction(STORE.CHUNKS, 'readwrite');
      const s = t.objectStore(STORE.CHUNKS);
      for (const c of cs) s.delete(c.key);
      t.oncomplete = () => resolve();
      t.onerror = () => reject(t.error);
    });
  },
};

export const TreeRepo = {
  byCloud: (cloudId: string) => idbGetAllByIndex<TreeKeyRecord>(STORE.TREES, 'cloudId', cloudId),
  put: (t: TreeRecord) => idbPut(STORE.TREES, { ...t, key: `${t.cloudId}:${t.id}` } satisfies TreeKeyRecord),
  bulkPut: (ts: TreeRecord[]) => idbBulkPut(STORE.TREES, ts.map((t) => ({ ...t, key: `${t.cloudId}:${t.id}` }))),
  remove: (cloudId: string, id: number) => idbDelete(STORE.TREES, `${cloudId}:${id}`),
  removeByCloud: async (cloudId: string) => {
    const ts = await TreeRepo.byCloud(cloudId);
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const t = db.transaction(STORE.TREES, 'readwrite');
      const s = t.objectStore(STORE.TREES);
      for (const x of ts) s.delete(x.key);
      t.oncomplete = () => resolve();
      t.onerror = () => reject(t.error);
    });
  },
};

export const KvRepo = {
  get: async <T>(k: string): Promise<T | undefined> => {
    const rec = await idbGet<{ k: string; value: T }>(STORE.KV, k);
    return rec?.value;
  },
  set: (k: string, value: unknown) => idbPut(STORE.KV, { k, value }),
};

/** 删除样地及其全部关联数据 */
export async function deletePlotCascade(plotId: string): Promise<void> {
  const clouds = (await CloudRepo.list()).filter((c) => c.plotId === plotId);
  for (const c of clouds) {
    await ChunkRepo.removeByCloud(c.id);
    await TreeRepo.removeByCloud(c.id);
    await CloudRepo.remove(c.id);
  }
  await PlotRepo.remove(plotId);
}
