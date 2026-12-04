// 自研 LAS 读取 / 写入 / 分块加载（无第三方依赖）
// 支持 LAS 1.2/1.3/1.4 公共头；点格式 0/1/2/3 与 6/7 的 XYZ 解析，
// 其余记录字段按 recordLength 跳过。写出生成器使用 LAS 1.2 点格式 0。

import type { ProgressCallback } from './types';

export interface LasHeaderInfo {
  versionMajor: number;
  versionMinor: number;
  headerSize: number;
  offsetToPointData: number;
  pointFormat: number;
  recordLength: number;
  pointCount: number;
  scale: [number, number, number];
  offset: [number, number, number];
  min: [number, number, number];
  max: [number, number, number];
  hasRgb: boolean;
}

export function parseLasHeader(buf: ArrayBuffer): LasHeaderInfo {
  const dv = new DataView(buf);
  const sig = String.fromCharCode(dv.getUint8(0), dv.getUint8(1), dv.getUint8(2), dv.getUint8(3));
  if (sig !== 'LASF') throw new Error('不是合法的 LAS 文件（缺少 LASF 签名）');
  const versionMajor = dv.getUint8(20);
  const versionMinor = dv.getUint8(21);
  const headerSize = dv.getUint16(90, true);
  const offsetToPointData = dv.getUint32(92, true);
  const pointFormat = dv.getUint8(100) & 0x3f; // 去掉 bit7（WKT 等标志）
  const recordLength = dv.getUint16(101, true);
  // LAS 1.4 点数可能 > 32 位：103 处为 legacy 计数，247 处为 64 位计数
  let pointCount = dv.getUint32(103, true);
  if (versionMajor === 1 && versionMinor >= 4 && pointCount === 0) {
    try { pointCount = Number(dv.getBigUint64(247, true)); } catch { /* ignore */ }
  }
  const scale: [number, number, number] = [dv.getFloat64(127, true), dv.getFloat64(135, true), dv.getFloat64(143, true)];
  const offset: [number, number, number] = [dv.getFloat64(151, true), dv.getFloat64(159, true), dv.getFloat64(167, true)];
  const max: [number, number, number] = [dv.getFloat64(175, true), dv.getFloat64(191, true), dv.getFloat64(207, true)];
  const min: [number, number, number] = [dv.getFloat64(183, true), dv.getFloat64(199, true), dv.getFloat64(215, true)];
  if (!(scale[0] > 0 && scale[1] > 0 && scale[2] > 0)) {
    // 异常缩放，回退毫米
    scale[0] = scale[1] = scale[2] = 0.001;
  }
  const hasRgb = pointFormat === 2 || pointFormat === 3 || pointFormat === 7;
  return {
    versionMajor, versionMinor, headerSize, offsetToPointData, pointFormat,
    recordLength: recordLength || 20, pointCount, scale, offset, min, max, hasRgb,
  };
}

/**
 * 从一段包含整数条目的 ArrayBuffer 解析 XYZ（及可选 RGB）。
 * 该段必须从“某个点记录的起点”开始，包含整数条记录。
 * 返回扁平 positions（世界坐标 = int*scale + offset）与可选 rgb（0-255）。
 */
export function parseLasRecords(
  buf: ArrayBuffer,
  header: LasHeaderInfo,
  recordOffsetInBuffer = 0,
  recordCount?: number
): { positions: Float64Array; rgb: Uint8Array | null; count: number } {
  const recLen = header.recordLength;
  const avail = Math.floor((buf.byteLength - recordOffsetInBuffer) / recLen);
  const count = Math.min(recordCount ?? avail, avail);
  const positions = new Float64Array(count * 3);
  const rgb = header.hasRgb ? new Uint8Array(count * 3) : null;
  const dv = new DataView(buf);
  const rgbFieldOffset = header.pointFormat === 2 ? 20 : header.pointFormat === 3 ? 28 : header.pointFormat === 7 ? 30 : -1;
  for (let i = 0; i < count; i++) {
    const base = recordOffsetInBuffer + i * recLen;
    const ix = dv.getInt32(base + 0, true);
    const iy = dv.getInt32(base + 4, true);
    const iz = dv.getInt32(base + 8, true);
    positions[i * 3] = ix * header.scale[0] + header.offset[0];
    positions[i * 3 + 1] = iy * header.scale[1] + header.offset[1];
    positions[i * 3 + 2] = iz * header.scale[2] + header.offset[2];
    if (rgb && rgbFieldOffset >= 0 && base + rgbFieldOffset + 6 <= buf.byteLength) {
      rgb[i * 3] = dv.getUint16(base + rgbFieldOffset, true) >> 8;
      rgb[i * 3 + 1] = dv.getUint16(base + rgbFieldOffset + 2, true) >> 8;
      rgb[i * 3 + 2] = dv.getUint16(base + rgbFieldOffset + 4, true) >> 8;
    }
  }
  return { positions, rgb, count };
}

export interface LoadedLasChunk {
  /** 本块点的局部坐标 Float32（已减去 origin），count*3 */
  positions: Float32Array;
  rgb: Uint8Array | null;
  count: number;
  min: [number, number, number];
  max: [number, number, number];
}

export interface LasLoadResult {
  header: LasHeaderInfo;
  origin: [number, number, number];
  chunks: LoadedLasChunk[];
  totalPoints: number;
}

/**
 * 分块加载 LAS Blob/File：
 *  - 先读公共头；
 *  - 按“每块点数”切分点数据区间，用 blob.slice 按需读取（大文件不全量入内存）；
 *  - 每块解析为局部 Float32 坐标（减去 origin=头 offset，避免大坐标精度损失）。
 */
export async function loadLasBlob(
  blob: Blob,
  opts: { pointsPerChunk?: number; origin?: [number, number, number]; onProgress?: ProgressCallback } = {}
): Promise<LasLoadResult> {
  const pointsPerChunk = opts.pointsPerChunk ?? 200_000;
  const headBuf = await blob.slice(0, Math.min(375, blob.size)).arrayBuffer();
  const header = parseLasHeader(headBuf);
  if (header.pointCount <= 0) throw new Error('LAS 头中点数为 0 或无法识别');

  // origin：默认用头 offset（使局部坐标 = 整数*scale，量级小、精度高）
  const origin: [number, number, number] = opts.origin ?? [
    header.offset[0], header.offset[1], header.offset[2],
  ];

  const chunks: LoadedLasChunk[] = [];
  const total = header.pointCount;
  let loaded = 0;
  const pointBytes = header.recordLength;
  const dataStart = header.offsetToPointData;

  for (let start = 0; start < total; start += pointsPerChunk) {
    const n = Math.min(pointsPerChunk, total - start);
    const byteStart = dataStart + start * pointBytes;
    const byteLen = n * pointBytes;
    const buf = await blob.slice(byteStart, byteStart + byteLen).arrayBuffer();
    const parsed = parseLasRecords(buf, header, 0, n);
    const local = new Float32Array(n * 3);
    const mn: [number, number, number] = [Infinity, Infinity, Infinity];
    const mx: [number, number, number] = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < n; i++) {
      const lx = parsed.positions[i * 3] - origin[0];
      const ly = parsed.positions[i * 3 + 1] - origin[1];
      const lz = parsed.positions[i * 3 + 2] - origin[2];
      local[i * 3] = lx; local[i * 3 + 1] = ly; local[i * 3 + 2] = lz;
      if (lx < mn[0]) mn[0] = lx; if (ly < mn[1]) mn[1] = ly; if (lz < mn[2]) mn[2] = lz;
      if (lx > mx[0]) mx[0] = lx; if (ly > mx[1]) mx[1] = ly; if (lz > mx[2]) mx[2] = lz;
    }
    chunks.push({ positions: local, rgb: parsed.rgb, count: n, min: mn, max: mx });
    loaded += n;
    opts.onProgress?.({ phase: '解析 LAS 点记录', loaded, total, message: `${(loaded / 1e4).toFixed(0)} 万 / ${(total / 1e4).toFixed(0)} 万点` });
    // 让出主线程，保证进度 UI 可刷新
    await new Promise((r) => setTimeout(r, 0));
  }
  return { header, origin, chunks, totalPoints: total };
}

/**
 * 编码 LAS 1.2 点格式 0（20 字节/点）。
 * @param positions 世界坐标扁平数组（N*3，米）
 * @param opts.scale 坐标量化尺度（默认 0.0001m = 0.1mm，保证胸径毫米级精度不被量化破坏）
 * @param opts.offset 头偏移（默认 0）
 */
export function encodeLasBuffer(
  positions: ArrayLike<number>,
  count: number,
  opts: { scale?: number; offset?: [number, number, number]; intensity?: ArrayLike<number> } = {}
): ArrayBuffer {
  const scale = opts.scale ?? 0.0001;
  const offset = opts.offset ?? [0, 0, 0];
  const HEADER_SIZE = 227;
  const REC_LEN = 20;
  const dataBytes = count * REC_LEN;
  const buf = new ArrayBuffer(HEADER_SIZE + dataBytes);
  const dv = new DataView(buf);
  const u8 = new Uint8Array(buf);
  // 签名
  u8[0] = 0x4c; u8[1] = 0x41; u8[2] = 0x53; u8[3] = 0x46; // LASF
  dv.setUint16(4, 0, true);   // File Source ID
  dv.setUint16(6, 0, true);   // Global Encoding
  // GUID 8..19 留 0
  u8[20] = 1; u8[21] = 2;    // version 1.2
  const sys = 'ForestPlot-TS';
  for (let i = 0; i < 32; i++) u8[22 + i] = i < sys.length ? sys.charCodeAt(i) : 0;
  const sw = 'ForestCloud System';
  for (let i = 0; i < 32; i++) u8[54 + i] = i < sw.length ? sw.charCodeAt(i) : 0;
  dv.setUint16(86, 337, true); // day of year
  dv.setUint16(88, 2026, true);
  dv.setUint16(90, HEADER_SIZE, true);
  dv.setUint32(92, HEADER_SIZE, true); // offset to point data
  dv.setUint32(96, 0, true);          // VLR 数
  u8[100] = 0;                        // point format 0
  dv.setUint16(101, REC_LEN, true);
  dv.setUint32(103, count >>> 0, true);
  for (let i = 0; i < 5; i++) dv.setUint32(107 + i * 4, count >>> 0, true); // 每回波点数（近似）
  dv.setFloat64(127, scale, true);
  dv.setFloat64(135, scale, true);
  dv.setFloat64(143, scale, true);
  dv.setFloat64(151, offset[0], true);
  dv.setFloat64(159, offset[1], true);
  dv.setFloat64(167, offset[2], true);

  let mnx = Infinity, mny = Infinity, mnz = Infinity, mxx = -Infinity, mxy = -Infinity, mxz = -Infinity;
  for (let i = 0; i < count; i++) {
    const x = positions[i * 3], y = positions[i * 3 + 1], z = positions[i * 3 + 2];
    if (x < mnx) mnx = x; if (y < mny) mny = y; if (z < mnz) mnz = z;
    if (x > mxx) mxx = x; if (y > mxy) mxy = y; if (z > mxz) mxz = z;
  }
  dv.setFloat64(175, mxx, true); dv.setFloat64(183, mnx, true);
  dv.setFloat64(191, mxy, true); dv.setFloat64(199, mny, true);
  dv.setFloat64(207, mxz, true); dv.setFloat64(215, mnz, true);

  for (let i = 0; i < count; i++) {
    const base = HEADER_SIZE + i * REC_LEN;
    const ix = Math.round((positions[i * 3] - offset[0]) / scale);
    const iy = Math.round((positions[i * 3 + 1] - offset[1]) / scale);
    const iz = Math.round((positions[i * 3 + 2] - offset[2]) / scale);
    dv.setInt32(base + 0, ix | 0, true);
    dv.setInt32(base + 4, iy | 0, true);
    dv.setInt32(base + 8, iz | 0, true);
    const inten = opts.intensity ? Math.max(0, Math.min(65535, opts.intensity[i] | 0)) : ((i * 7) % 40000) + 8000;
    dv.setUint16(base + 12, inten, true);
    u8[base + 14] = 1; // return number = 1, number of returns = 1
    u8[base + 15] = 0; // classification = 0 (created, never classified)
    u8[base + 16] = 0; // scan angle
    u8[base + 17] = 0;
    dv.setUint16(base + 18, 0, true);
  }
  return buf;
}

/** 浏览器下载 ArrayBuffer/Blob */
export function downloadBytes(data: ArrayBuffer | Blob, filename: string, mime = 'application/octet-stream'): void {
  const blob = data instanceof Blob ? data : new Blob([data], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { document.body.removeChild(a); URL.revokeObjectURL(url); }, 2000);
}
