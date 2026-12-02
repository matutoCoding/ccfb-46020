// 自研空间分块二进制容器 (FPC1) 与分块网格
//
// 存储布局 (小端, 头部 16 字节):
//   u32 magic = 0x31435046 ('FPC1')
//   u16 version = 1
//   u16 reserved = 0
//   u32 count
//   f32 x[count]   @16
//   f32 y[count]   @16 + 4N
//   f32 z[count]   @16 + 8N
//   f32 h[count]   @16 + 12N   (归一化高度)
//   i32 tree[count] @16 + 16N (树归属 id, 0=未分配)
//   u8  cls[count]  @16 + 20N
// 总长 = 16 + 21N。所有 4 字节列对齐。

import { CloudArrays } from './types';

export const FPC_MAGIC = 0x31435046;
export const FPC_VERSION = 1;
export const CHUNK_HEADER = 16;

export interface ChunkGrid {
  originX: number;
  originY: number;
  cell: number;
  cols: number;
  rows: number;
}

export interface ChunkMeta {
  index: number;
  cx: number;
  cy: number;
  count: number;
  minX: number; minY: number; minZ: number;
  maxX: number; maxY: number; maxZ: number;
}

export interface ChunkColumns {
  count: number;
  x: Float32Array;
  y: Float32Array;
  z: Float32Array;
  h: Float32Array;
  tree: Int32Array;
  cls: Uint8Array;
}

export function buildGrid(minX: number, minY: number, maxX: number, maxY: number, cell: number): ChunkGrid {
  const cols = Math.max(1, Math.ceil((maxX - minX) / cell - 1e-9));
  const rows = Math.max(1, Math.ceil((maxY - minY) / cell - 1e-9));
  return { originX: minX, originY: minY, cell, cols, rows };
}

export function chunkCellOf(x: number, y: number, grid: ChunkGrid): { cx: number; cy: number; index: number } {
  let cx = Math.floor((x - grid.originX) / grid.cell);
  let cy = Math.floor((y - grid.originY) / grid.cell);
  cx = Math.max(0, Math.min(grid.cols - 1, cx));
  cy = Math.max(0, Math.min(grid.rows - 1, cy));
  return { cx, cy, index: cy * grid.cols + cx };
}

/** 把全局点列按空间网格分块; 返回每块的元信息与编码后的 blob (顺序按 chunk index) */
export function partitionIntoChunks(
  arrays: CloudArrays,
  grid: ChunkGrid,
): { metas: ChunkMeta[]; blobs: ArrayBuffer[]; pointChunk: Int32Array } {
  const n = arrays.n;
  const totalCells = grid.cols * grid.rows;
  const counts = new Uint32Array(totalCells);
  const pointChunk = new Int32Array(n);

  for (let i = 0; i < n; i++) {
    const { index } = chunkCellOf(arrays.x[i], arrays.y[i], grid);
    pointChunk[i] = index;
    counts[index]++;
  }

  // 每块分配精确大小 buffer 与写入游标
  const blobs: ArrayBuffer[] = new Array(totalCells);
  const views: {
    x: Float32Array; y: Float32Array; z: Float32Array; h: Float32Array;
    tree: Int32Array; cls: Uint8Array; cur: number;
  }[] = new Array(totalCells);
  const metas: ChunkMeta[] = [];

  for (let ci = 0; ci < totalCells; ci++) {
    const count = counts[ci];
    const cx = ci % grid.cols;
    const cy = Math.floor(ci / grid.cols);
    if (count === 0) {
      blobs[ci] = new ArrayBuffer(0);
      continue;
    }
    const buf = new ArrayBuffer(CHUNK_HEADER + 21 * count);
    const dv = new DataView(buf);
    dv.setUint32(0, FPC_MAGIC, true);
    dv.setUint16(4, FPC_VERSION, true);
    dv.setUint16(6, 0, true);
    dv.setUint32(8, count, true);
    const x = new Float32Array(buf, CHUNK_HEADER + 0 * 4 * count, count);
    const y = new Float32Array(buf, CHUNK_HEADER + 4 * count, count);
    const z = new Float32Array(buf, CHUNK_HEADER + 8 * count, count);
    const h = new Float32Array(buf, CHUNK_HEADER + 12 * count, count);
    const tree = new Int32Array(buf, CHUNK_HEADER + 16 * count, count);
    const cls = new Uint8Array(buf, CHUNK_HEADER + 20 * count, count);
    views[ci] = { x, y, z, h, tree, cls, cur: 0 };
    metas.push({
      index: ci, cx, cy, count,
      minX: Infinity, minY: Infinity, minZ: Infinity,
      maxX: -Infinity, maxY: -Infinity, maxZ: -Infinity,
    });
    blobs[ci] = buf;
  }

  const metaByIndex = new Map<number, ChunkMeta>();
  for (const m of metas) metaByIndex.set(m.index, m);

  for (let i = 0; i < n; i++) {
    const ci = pointChunk[i];
    const v = views[ci];
    const k = v.cur++;
    v.x[k] = arrays.x[i];
    v.y[k] = arrays.y[i];
    v.z[k] = arrays.z[i];
    v.h[k] = arrays.h[i];
    v.tree[k] = arrays.tree[i];
    v.cls[k] = arrays.cls[i];
    const m = metaByIndex.get(ci)!;
    const x = arrays.x[i], y = arrays.y[i], z = arrays.z[i];
    if (x < m.minX) m.minX = x; if (x > m.maxX) m.maxX = x;
    if (y < m.minY) m.minY = y; if (y > m.maxY) m.maxY = y;
    if (z < m.minZ) m.minZ = z; if (z > m.maxZ) m.maxZ = z;
  }

  // 只保留非空块, 但 index 保持网格编号 (渲染/持久化用)
  const nonEmpty = metas.sort((a, b) => a.index - b.index);
  const nonEmptyBlobs = nonEmpty.map((m) => blobs[m.index]);
  return { metas: nonEmpty, blobs: nonEmptyBlobs, pointChunk };
}

/** 解码一个 FPC1 chunk blob (返回内部视图; 若需长期持有可自行 slice) */
export function decodeChunk(blob: ArrayBuffer | Uint8Array): ChunkColumns {
  const buf = blob instanceof Uint8Array ? blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength) : blob;
  const dv = new DataView(buf);
  if (dv.getUint32(0, true) !== FPC_MAGIC) throw new Error('非法分块数据 (magic 不匹配)');
  const count = dv.getUint32(8, true);
  return {
    count,
    x: new Float32Array(buf, CHUNK_HEADER, count),
    y: new Float32Array(buf, CHUNK_HEADER + 4 * count, count),
    z: new Float32Array(buf, CHUNK_HEADER + 8 * count, count),
    h: new Float32Array(buf, CHUNK_HEADER + 12 * count, count),
    tree: new Int32Array(buf, CHUNK_HEADER + 16 * count, count),
    cls: new Uint8Array(buf, CHUNK_HEADER + 20 * count, count),
  };
}

/** 从列数据重新编码一个 chunk (标签/高程更新后写回用) */
export function encodeChunk(cols: ChunkColumns): ArrayBuffer {
  const count = cols.count;
  const buf = new ArrayBuffer(CHUNK_HEADER + 21 * count);
  const dv = new DataView(buf);
  dv.setUint32(0, FPC_MAGIC, true);
  dv.setUint16(4, FPC_VERSION, true);
  dv.setUint16(6, 0, true);
  dv.setUint32(8, count, true);
  new Float32Array(buf, CHUNK_HEADER, count).set(cols.x);
  new Float32Array(buf, CHUNK_HEADER + 4 * count, count).set(cols.y);
  new Float32Array(buf, CHUNK_HEADER + 8 * count, count).set(cols.z);
  new Float32Array(buf, CHUNK_HEADER + 12 * count, count).set(cols.h);
  new Int32Array(buf, CHUNK_HEADER + 16 * count, count).set(cols.tree);
  new Uint8Array(buf, CHUNK_HEADER + 20 * count, count).set(cols.cls);
  return buf;
}

/**
 * 把若干 chunk 列按顺序拼接成全局 CloudArrays。
 * 返回 arrays 与每块在全局中的偏移 (用于把修改写回 chunk)。
 */
export function assembleChunks(chunks: ChunkColumns[]): { arrays: CloudArrays; offsets: number[] } {
  const n = chunks.reduce((s, c) => s + c.count, 0);
  const arrays: CloudArrays = {
    n,
    x: new Float32Array(n), y: new Float32Array(n), z: new Float32Array(n),
    h: new Float32Array(n), cls: new Uint8Array(n), tree: new Int32Array(n),
  };
  const offsets: number[] = [];
  let off = 0;
  for (const c of chunks) {
    offsets.push(off);
    arrays.x.set(c.x, off);
    arrays.y.set(c.y, off);
    arrays.z.set(c.z, off);
    arrays.h.set(c.h, off);
    arrays.tree.set(c.tree, off);
    arrays.cls.set(c.cls, off);
    off += c.count;
  }
  return { arrays, offsets };
}
