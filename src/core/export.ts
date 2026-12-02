// 成果导出: 单木因子 CSV (Excel 友好 BOM) + 每棵树点云 LAS 打包 ZIP (自研 store+CRC32)

import { CloudArrays, TreeRecord } from './types';
import { encodeLas } from './las';

function csvCell(v: string | number): string {
  const s = String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** 单木因子表 CSV (首行中文表头, 带 UTF-8 BOM) */
export function treesToCsv(trees: TreeRecord[], plotInfo?: { code?: string; areaM2?: number; forestType?: string }): string {
  const header = [
    '树号', '编号', 'X(m)', 'Y(m)', '地面高程(m)',
    '胸径(cm)', '胸径拟合RMSE(mm)', '拟合内点数', '胸高切片点数',
    '树高(m)', '冠幅(m)', '冠幅东西(m)', '冠幅南北(m)', '冠面积(m2)',
    '蓄积量(m3)', '点数', '真值胸径(cm)', '胸径误差(mm)', '合并来源',
  ];
  const lines: string[] = ['﻿' + header.map(csvCell).join(',')];
  if (plotInfo) {
    lines.push(['# 样地', plotInfo.code ?? '', '面积(m2)', plotInfo.areaM2 ?? '', '林分类型', plotInfo.forestType ?? ''].map(csvCell).join(','));
  }
  const sorted = [...trees].sort((a, b) => a.id - b.id);
  for (const t of sorted) {
    lines.push([
      t.id,
      t.label,
      t.x.toFixed(3),
      t.y.toFixed(3),
      t.groundZ.toFixed(3),
      (t.dbh * 100).toFixed(2),
      (t.fitRmse * 1000).toFixed(2),
      t.fitInliers,
      t.slicePoints,
      t.height.toFixed(2),
      t.crownWidth.toFixed(2),
      t.crownWidthX.toFixed(2),
      t.crownWidthY.toFixed(2),
      t.crownArea.toFixed(2),
      t.volume.toFixed(4),
      t.pointCount,
      t.dbhTruth !== undefined ? (t.dbhTruth * 100).toFixed(2) : '',
      t.dbhError !== undefined ? (t.dbhError * 1000).toFixed(1) : '',
      t.mergedFrom ? t.mergedFrom.join('|') : '',
    ].map(csvCell).join(','));
  }
  return lines.join('\r\n');
}

// ---------------- 最小 ZIP 写入 (STORE, 无压缩) ----------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export interface ZipFile {
  name: string;
  data: Uint8Array;
}

/** 打包为 ZIP (method=0 store), 返回 ArrayBuffer */
export function buildZip(files: ZipFile[]): ArrayBuffer {
  const enc = new TextEncoder();
  const chunks: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;

  const u16 = (v: number) => new Uint8Array([v & 0xff, (v >>> 8) & 0xff]);
  const u32 = (v: number) => new Uint8Array([v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff]);
  const concat = (parts: Uint8Array[]): Uint8Array => {
    const len = parts.reduce((s, p) => s + p.length, 0);
    const out = new Uint8Array(len);
    let o = 0;
    for (const p of parts) { out.set(p, o); o += p.length; }
    return out;
  };

  for (const f of files) {
    const nameBytes = enc.encode(f.name);
    const crc = crc32(f.data);
    const size = f.data.length;

    const local = concat([
      u32(0x04034b50), u16(20), u16(0x0800) /* UTF8 flag */, u16(0) /* store */,
      u16(0), u16(0) /* time/date */,
      u32(crc), u32(size), u32(size),
      u16(nameBytes.length), u16(0),
      nameBytes, f.data,
    ]);
    chunks.push(local);

    const cen = concat([
      u32(0x02014b50), u16(20), u16(20), u16(0x0800), u16(0),
      u16(0), u16(0),
      u32(crc), u32(size), u32(size),
      u16(nameBytes.length), u16(0), u16(0), u16(0), u16(0),
      u32(0), u32(offset),
      nameBytes,
    ]);
    central.push(cen);
    offset += local.length;
  }

  const centralBuf = concat(central);
  const eocd = concat([
    u32(0x06054b50), u16(0), u16(0),
    u16(files.length), u16(files.length),
    u32(centralBuf.length), u32(offset),
    u16(0),
  ]);
  return concat([...chunks, centralBuf, eocd]).buffer as ArrayBuffer;
}

/** 导出每棵树一个 LAS 文件并打包 ZIP */
export function buildTreeLasZip(arrays: CloudArrays, trees: TreeRecord[], namePrefix = 'tree'): ArrayBuffer {
  const files: ZipFile[] = [];
  const sorted = [...trees].sort((a, b) => a.id - b.id);
  for (const t of sorted) {
    const indices: number[] = [];
    for (let i = 0; i < arrays.n; i++) if (arrays.tree[i] === t.id) indices.push(i);
    if (indices.length === 0) continue;
    const lasBuf = encodeLas(arrays, { pointIndices: indices, software: `LinYun-${t.label}` });
    files.push({
      name: `${namePrefix}_${String(t.id).padStart(3, '0')}_D${(t.dbh * 100).toFixed(1)}cm.las`,
      data: new Uint8Array(lasBuf),
    });
  }
  return buildZip(files);
}

/** 导出样地统计 JSON 报告 */
export function buildReportJson(args: {
  plotCode: string;
  forestType: string;
  areaM2: number;
  cloudName: string;
  pointCount: number;
  trees: TreeRecord[];
  stats: unknown;
  accuracy?: unknown;
}): string {
  return JSON.stringify({
    generatedAt: new Date().toISOString(),
    system: '林云测树 · 林业样地点云单木分割系统',
    ...args,
  }, null, 2);
}

/** 触发浏览器下载 */
export function downloadBytes(data: BlobPart, filename: string, mime = 'application/octet-stream'): void {
  const blob = new Blob([data], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

export function downloadText(text: string, filename: string, mime = 'text/csv;charset=utf-8'): void {
  downloadBytes(text, filename, mime);
}
