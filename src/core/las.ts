// 自研 LAS 1.2/1.3/1.4 读取与写入 (无第三方依赖)
//
// 读取: 支持点格式 0/1/2/3 (LAS1.2) 与 6/7 (LAS1.4), 解析 XYZ/强度/分类/RGB。
// 大文件: readLasFileStream 按字节区间分片读取, 每次只把一个记录批读入内存,
//         配合空间分块写入 IndexedDB, 不一次性载入整个 LAS。
// 写入: LAS 1.2 点格式 0 (20 字节/点), 比例 0.001m (毫米量化)。

import { CloudArrays, PointClass } from './types';

export interface LasHeaderInfo {
  versionMajor: number;
  versionMinor: number;
  headerSize: number;
  pointDataOffset: number;
  vlrCount: number;
  pointFormat: number;
  recordLength: number;
  pointCount: number;
  scale: [number, number, number];
  offset: [number, number, number];
  max: [number, number, number];
  min: [number, number, number];
  isLas14: boolean;
}

const LAS_MAGIC = 0x4653414c; // 'LASF' little-endian u32

export function parseLasHeader(buf: ArrayBuffer | Uint8Array): LasHeaderInfo {
  const u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  if (u8.length < 235) throw new Error('LAS 文件头过短, 不是合法 LAS');
  const magic = dv.getUint32(0, true);
  if (magic !== LAS_MAGIC) throw new Error('文件签名不是 LASF, 请选择 .las 文件 (不支持 .laz 压缩)');

  const versionMajor = u8[24] ?? 1;
  const versionMinor = u8[25] ?? 2;
  const headerSize = dv.getUint16(102, true);
  const pointDataOffset = dv.getUint32(104, true);
  const vlrCount = dv.getUint32(108, true);
  const pointFormat = u8[112] & 0x3f; // 高 2 位是位标志
  const recordLength = dv.getUint16(113, true);
  const legacyCount = dv.getUint32(115, true);
  const scale: [number, number, number] = [dv.getFloat64(139, true), dv.getFloat64(147, true), dv.getFloat64(155, true)];
  const offset: [number, number, number] = [dv.getFloat64(163, true), dv.getFloat64(171, true), dv.getFloat64(179, true)];
  const max: [number, number, number] = [dv.getFloat64(187, true), dv.getFloat64(203, true), dv.getFloat64(219, true)];
  const min: [number, number, number] = [dv.getFloat64(195, true), dv.getFloat64(211, true), dv.getFloat64(227, true)];

  const isLas14 = versionMajor === 1 && versionMinor >= 4;
  let pointCount = legacyCount;
  if (isLas14 && u8.length >= 263) {
    const bigCount = Number(dv.getBigUint64(255, true));
    if (bigCount > 0) pointCount = bigCount;
  }
  if (!recordLength || recordLength < 20) throw new Error(`LAS 点记录长度异常: ${recordLength}`);
  if (!(scale[0] > 0 && scale[1] > 0 && scale[2] > 0)) {
    scale[0] = scale[1] = scale[2] = 0.001;
  }
  return {
    versionMajor, versionMinor, headerSize, pointDataOffset, vlrCount,
    pointFormat, recordLength, pointCount, scale, offset, max, min, isLas14,
  };
}

interface FormatLayout {
  x: number; y: number; z: number;
  intensity: number;
  classification: number;
  rgb?: [number, number, number];
}

const FORMAT_LAYOUTS: Record<number, FormatLayout> = {
  0: { x: 0, y: 4, z: 8, intensity: 12, classification: 15 },
  1: { x: 0, y: 4, z: 8, intensity: 12, classification: 15 },
  2: { x: 0, y: 4, z: 8, intensity: 12, classification: 15, rgb: [20, 22, 24] },
  3: { x: 0, y: 4, z: 8, intensity: 12, classification: 15, rgb: [28, 30, 32] },
  6: { x: 0, y: 4, z: 8, intensity: 12, classification: 16 },
  7: { x: 0, y: 4, z: 8, intensity: 12, classification: 16, rgb: [30, 32, 34] },
};

export interface LasPointBatch {
  count: number;
  x: Float64Array;
  y: Float64Array;
  z: Float64Array;
  cls: Uint8Array;
  intensity: Uint16Array;
  rgb: Uint16Array | null; // interleaved r,g,b * count
}

/** 解析一段包含若干完整点记录的 ArrayBuffer (从点数据起点对齐) */
export function parseLasPointBuffer(
  buf: ArrayBuffer,
  header: LasHeaderInfo,
  recordOffsetInBuf = 0,
  maxRecords?: number,
): LasPointBatch {
  const layout = FORMAT_LAYOUTS[header.pointFormat];
  if (!layout) throw new Error(`暂不支持的 LAS 点格式 ${header.pointFormat} (支持 0/1/2/3/6/7)`);
  const dv = new DataView(buf);
  const u8 = new Uint8Array(buf);
  const recLen = header.recordLength;
  let count = Math.floor((buf.byteLength - recordOffsetInBuf) / recLen);
  if (maxRecords !== undefined) count = Math.min(count, maxRecords);

  const x = new Float64Array(count);
  const y = new Float64Array(count);
  const z = new Float64Array(count);
  const cls = new Uint8Array(count);
  const intensity = new Uint16Array(count);
  const rgb = layout.rgb ? new Uint16Array(count * 3) : null;

  const [sx, sy, sz] = header.scale;
  const [ox, oy, oz] = header.offset;
  for (let i = 0; i < count; i++) {
    const base = recordOffsetInBuf + i * recLen;
    x[i] = dv.getInt32(base + layout.x, true) * sx + ox;
    y[i] = dv.getInt32(base + layout.y, true) * sy + oy;
    z[i] = dv.getInt32(base + layout.z, true) * sz + oz;
    intensity[i] = dv.getUint16(base + layout.intensity, true);
    cls[i] = u8[base + layout.classification];
    if (rgb && layout.rgb) {
      rgb[i * 3] = dv.getUint16(base + layout.rgb[0], true);
      rgb[i * 3 + 1] = dv.getUint16(base + layout.rgb[1], true);
      rgb[i * 3 + 2] = dv.getUint16(base + layout.rgb[2], true);
    }
  }
  return { count, x, y, z, cls, intensity, rgb };
}

export interface StreamHandlers {
  /** 每解析出一批点 (坐标已还原为米) */
  onBatch: (batch: LasPointBatch, batchIndex: number) => void | Promise<void>;
  /** 字节级进度 0..1 */
  onProgress?: (ratio: number, readBytes: number, totalBytes: number) => void;
  /** 每批记录数, 默认 131072 */
  batchRecords?: number;
  /** 读取分片字节数, 默认 16MB */
  sliceBytes?: number;
  signal?: { cancelled: boolean };
}

/**
 * 浏览器端分块流式读取 LAS 文件:
 * 先读头部 -> 按 sliceBytes 切片 -> 每片内按记录对齐解析 -> 回调批次。
 * 不会把整个大文件读入内存。
 */
export async function streamLasFile(file: File, handlers: StreamHandlers): Promise<LasHeaderInfo> {
  const headBuf = await file.slice(0, Math.min(4096, file.size)).arrayBuffer();
  const header = parseLasHeader(headBuf);
  const batchRecords = handlers.batchRecords ?? 131072;

  const dataStart = header.pointDataOffset;
  const totalRecords = header.pointCount || Math.floor((file.size - dataStart) / header.recordLength);
  const dataEnd = dataStart + totalRecords * header.recordLength;

  // 按固定记录批读取: 每批字节数 = batchRecords * recordLength, 天然记录对齐,
  // 任意大文件都只在内存中保留一个批次。
  let recordPos = 0;
  let batchIndex = 0;
  while (recordPos < totalRecords) {
    if (handlers.signal?.cancelled) break;
    const recs = Math.min(batchRecords, totalRecords - recordPos);
    const byteStart = dataStart + recordPos * header.recordLength;
    const byteLen = recs * header.recordLength;
    const chunkBuf = await file.slice(byteStart, byteStart + byteLen).arrayBuffer();
    const batch = parseLasPointBuffer(chunkBuf, header, 0, recs);
    await handlers.onBatch(batch, batchIndex++);
    recordPos += recs;
    handlers.onProgress?.(recordPos / totalRecords, recordPos * header.recordLength, dataEnd - dataStart);
  }
  return header;
}

/** 一次性解析整个 LAS ArrayBuffer (测试/小文件用) */
export function parseLasAll(buf: ArrayBuffer): { header: LasHeaderInfo; batch: LasPointBatch } {
  const header = parseLasHeader(buf);
  const pointBuf = buf.slice(header.pointDataOffset);
  const batch = parseLasPointBuffer(pointBuf, header, 0, header.pointCount || undefined);
  return { header, batch };
}

/**
 * 写 LAS 1.2 点格式 0。
 * @param arrays 点列 (世界坐标, 米)
 * @param pointIndices 可选子集 (导出单木点云用)
 * @param classificationMap 可选: 用 cls 覆盖 LAS classification
 */
export function encodeLas(
  arrays: CloudArrays,
  opts: {
    pointIndices?: ArrayLike<number>;
    scale?: number;
    software?: string;
  } = {},
): ArrayBuffer {
  const scale = opts.scale ?? 0.001;
  const indices = opts.pointIndices;
  const n = indices ? indices.length : arrays.n;

  let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (let k = 0; k < n; k++) {
    const i = indices ? indices[k] : k;
    const x = arrays.x[i], y = arrays.y[i], z = arrays.z[i];
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
    if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
  }
  // 偏移取最小值向下取整到毫米, 保证量化非负且精度足够
  const ox = Math.floor(minX * 1000) / 1000;
  const oy = Math.floor(minY * 1000) / 1000;
  const oz = Math.floor(minZ * 1000) / 1000;

  const HEADER_SIZE = 235;
  const REC_LEN = 20;
  const total = HEADER_SIZE + n * REC_LEN;
  const buf = new ArrayBuffer(total);
  const dv = new DataView(buf);
  const u8 = new Uint8Array(buf);

  // 签名
  u8[0] = 0x4c; u8[1] = 0x41; u8[2] = 0x53; u8[3] = 0x46; // LASF
  dv.setUint16(4, 0, true); // file source id
  dv.setUint16(6, 0, true); // global encoding
  // GUID (24 字节) 留 0
  u8[24] = 1; u8[25] = 2; // version 1.2
  const sys = 'ForestCloud-TS';
  for (let i = 0; i < 32; i++) u8[34 + i] = i < sys.length ? sys.charCodeAt(i) : 0;
  const sw = opts.software ?? 'LinYunCeShu';
  for (let i = 0; i < 32; i++) u8[66 + i] = i < sw.length ? sw.charCodeAt(i) : 0;
  const now = new Date();
  const start = new Date(now.getFullYear(), 0, 0);
  const doy = Math.floor((now.getTime() - start.getTime()) / 86400000);
  dv.setUint16(98, doy, true);
  dv.setUint16(100, now.getFullYear(), true);
  dv.setUint16(102, HEADER_SIZE, true);
  dv.setUint32(104, HEADER_SIZE, true); // offset to point data
  dv.setUint32(108, 0, true); // VLR count
  u8[112] = 0; // point format 0
  dv.setUint16(113, REC_LEN, true);
  dv.setUint32(115, Math.min(n, 0xffffffff), true);
  // by return counts 全 0
  dv.setFloat64(139, scale, true);
  dv.setFloat64(147, scale, true);
  dv.setFloat64(155, scale, true);
  dv.setFloat64(163, ox, true);
  dv.setFloat64(171, oy, true);
  dv.setFloat64(179, oz, true);
  dv.setFloat64(187, maxX, true);
  dv.setFloat64(195, minX, true);
  dv.setFloat64(203, maxY, true);
  dv.setFloat64(211, minY, true);
  dv.setFloat64(219, maxZ, true);
  dv.setFloat64(227, minZ, true);

  for (let k = 0; k < n; k++) {
    const i = indices ? indices[k] : k;
    const base = HEADER_SIZE + k * REC_LEN;
    const ix = Math.round((arrays.x[i] - ox) / scale);
    const iy = Math.round((arrays.y[i] - oy) / scale);
    const iz = Math.round((arrays.z[i] - oz) / scale);
    dv.setInt32(base + 0, ix, true);
    dv.setInt32(base + 4, iy, true);
    dv.setInt32(base + 8, iz, true);
    dv.setUint16(base + 12, 0, true); // intensity
    u8[base + 14] = 0; // return bits / number of returns
    // classification: 映射我们的类码到 LAS 标准分类 (2=ground, 3=veg, 4/5=...); 保留原值偏移亦可
    const c = arrays.cls[i];
    let lasCls = 1; // unclassified
    if (c === PointClass.GROUND) lasCls = 2;
    else if (c === PointClass.TRUNK) lasCls = 5; // high vegetation
    else if (c === PointClass.CROWN) lasCls = 5;
    else if (c === PointClass.UNDERSTORY) lasCls = 4; // medium vegetation
    u8[base + 15] = lasCls;
    u8[base + 16] = 0; // scan angle rank
    u8[base + 17] = 0; // user data
    dv.setUint16(base + 18, 0, true); // point source id
  }
  return buf;
}

/** 把流式批次写入一个 CloudArrays 累加器 (供导入管线使用) */
export function batchesToArrays(
  batches: LasPointBatch[],
  totalHint?: number,
): CloudArrays {
  const n = batches.reduce((s, b) => s + b.count, 0) || totalHint || 0;
  const a: CloudArrays = {
    n,
    x: new Float32Array(n),
    y: new Float32Array(n),
    z: new Float32Array(n),
    h: new Float32Array(n),
    cls: new Uint8Array(n),
    tree: new Int32Array(n),
  };
  let off = 0;
  for (const b of batches) {
    for (let i = 0; i < b.count; i++) {
      const g = off + i;
      a.x[g] = b.x[i];
      a.y[g] = b.y[i];
      a.z[g] = b.z[i];
      const c = b.cls[i];
      // LAS 分类 -> 内部类码 (粗映射)
      if (c === 2) a.cls[g] = PointClass.GROUND;
      else if (c === 3 || c === 4 || c === 5) a.cls[g] = PointClass.CROWN;
      else a.cls[g] = PointClass.OTHER;
    }
    off += b.count;
  }
  a.n = off;
  return a;
}
