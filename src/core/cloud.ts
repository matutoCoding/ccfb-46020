// PointCloud 装配与分块工具：LAS 加载结果 -> CloudChunk；扁平坐标 <-> 分块；着色

import type { PointCloud, CloudChunk } from './types';
import type { LasLoadResult } from './las';
import { heightColor } from './math';

/** 把各块坐标按块顺序拼接为扁平 N*3（分析用），返回坐标与每块起始全局点号 */
export function flattenChunks(chunks: CloudChunk[]): { P: Float32Array; offsets: number[] } {
  const total = chunks.reduce((s, c) => s + c.count, 0);
  const P = new Float32Array(total * 3);
  const offsets: number[] = [];
  let off = 0;
  for (const c of chunks) {
    offsets.push(off);
    P.set(c.positions, off * 3);
    off += c.count;
  }
  return { P, offsets };
}

function computeBoundsFromChunks(chunks: CloudChunk[]): PointCloud['bounds'] {
  const mn: [number, number, number] = [Infinity, Infinity, Infinity];
  const mx: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (const c of chunks) {
    for (let k = 0; k < 3; k++) {
      if (c.min[k] < mn[k]) mn[k] = c.min[k];
      if (c.max[k] > mx[k]) mx[k] = c.max[k];
    }
  }
  return { min: mn, max: mx };
}

/** 由 LAS 分块加载结果构建 PointCloud。
 *  约定：chunk.positions 已是“分析/渲染统一局部帧”坐标（LAS 路径已减去头 offset），
 *  chunk.origin 仅记录该帧相对原始世界坐标的偏移，渲染与分析都直接使用 positions。 */
export function cloudFromLasLoad(
  plotId: string, name: string, load: LasLoadResult, fileSize?: number
): PointCloud {
  const cloudId = `cloud_${Date.now().toString(36)}_${Math.floor(Math.random() * 1e6).toString(36)}`;
  const chunks: CloudChunk[] = load.chunks.map((c, i) => ({
    id: i,
    count: c.count,
    positions: c.positions,
    min: c.min,
    max: c.max,
    origin: load.origin,
  }));
  const bounds = computeBoundsFromChunks(chunks);
  return {
    id: cloudId, plotId, name, source: 'las', createdAt: Date.now(),
    lasScale: load.header.scale, lasOffset: load.header.offset,
    chunks, pointCount: load.totalPoints,
    bounds, heightRange: [bounds.min[2], bounds.max[2]], fileSize,
  };
}

/**
 * 把扁平坐标按空间格网切分为渲染块（每格一块，视锥剔除高效）。
 * 分块坐标与输入 P 保持同一坐标系（不做平移），保证叠加的圆/标记与点云对齐。
 */
export function partitionSpatial(P: Float32Array, n: number, cellSize = 4): CloudChunk[] {
  let minX = Infinity, minY = Infinity;
  let maxX = -Infinity, maxY = -Infinity;
  for (let i = 0; i < n; i++) {
    const x = P[i * 3], y = P[i * 3 + 1];
    if (x < minX) minX = x; if (y < minY) minY = y;
    if (x > maxX) maxX = x; if (y > maxY) maxY = y;
  }
  const nx = Math.max(1, Math.ceil((maxX - minX) / cellSize));
  const ny = Math.max(1, Math.ceil((maxY - minY) / cellSize));
  const cellId = (x: number, y: number) => {
    const ix = Math.min(nx - 1, Math.max(0, Math.floor((x - minX) / cellSize)));
    const iy = Math.min(ny - 1, Math.max(0, Math.floor((y - minY) / cellSize)));
    return iy * nx + ix;
  };
  const cellCounts = new Map<number, number>();
  for (let i = 0; i < n; i++) {
    const k = cellId(P[i * 3], P[i * 3 + 1]);
    cellCounts.set(k, (cellCounts.get(k) ?? 0) + 1);
  }
  const chunks: CloudChunk[] = [];
  const fill = new Map<number, { arr: Float32Array; cursor: number; mn: [number, number, number]; mx: [number, number, number] }>();
  let cid = 0;
  for (const [k, cnt] of cellCounts) {
    const mn: [number, number, number] = [Infinity, Infinity, Infinity];
    const mx: [number, number, number] = [-Infinity, -Infinity, -Infinity];
    const chunk: CloudChunk = { id: cid++, count: cnt, positions: new Float32Array(cnt * 3), min: mn, max: mx, origin: [0, 0, 0] };
    chunks.push(chunk);
    fill.set(k, { arr: chunk.positions, cursor: 0, mn, mx });
  }
  const chunkOfCell = new Map<number, CloudChunk>();
  cid = 0;
  for (const k of cellCounts.keys()) chunkOfCell.set(k, chunks[cid++]);

  for (let i = 0; i < n; i++) {
    const x = P[i * 3], y = P[i * 3 + 1], z = P[i * 3 + 2];
    const k = cellId(x, y);
    const f = fill.get(k)!;
    const o = f.cursor * 3;
    f.arr[o] = x; f.arr[o + 1] = y; f.arr[o + 2] = z;
    f.cursor++;
    const c = chunkOfCell.get(k)!;
    if (x < c.min[0]) c.min[0] = x; if (y < c.min[1]) c.min[1] = y; if (z < c.min[2]) c.min[2] = z;
    if (x > c.max[0]) c.max[0] = x; if (y > c.max[1]) c.max[1] = y; if (z > c.max[2]) c.max[2] = z;
  }
  return chunks;
}

/**
 * 为点云写入每点 RGB（chunk.colors）。
 * mode:
 *  - height：按全局 z 范围高度色带
 *  - ground：地面棕 / 非地面蓝
 *  - tree：按 cloud.treeLabels 与树木颜色表着色（地面棕、未分配灰）
 * 全局点序 = chunks 顺序拼接，与 cloud.treeLabels / groundFlags 对齐。
 */
export function colorizeCloud(
  cloud: PointCloud,
  mode: 'height' | 'ground' | 'tree' = 'height',
  trees?: { id: number; color: [number, number, number] }[]
): void {
  const [z0, z1] = cloud.heightRange;
  const span = Math.max(1e-6, z1 - z0);
  const treeColorMap = new Map<number, [number, number, number]>();
  if (trees) for (const t of trees) treeColorMap.set(t.id, t.color);
  const labels = cloud.treeLabels;
  const flags = cloud.groundFlags;
  let globalBase = 0;
  for (const c of cloud.chunks) {
    const colors = new Uint8Array(c.count * 3);
    for (let i = 0; i < c.count; i++) {
      const g = globalBase + i;
      let rgb: [number, number, number];
      if (mode === 'tree' && labels) {
        const tid = labels[g];
        if (tid > 0 && treeColorMap.has(tid)) rgb = treeColorMap.get(tid)!;
        else if (flags && flags[g] === 1) rgb = [150, 118, 82];
        else rgb = [108, 114, 122];
      } else if (mode === 'ground' && flags) {
        rgb = flags[g] === 1 ? [156, 122, 84] : [74, 148, 206];
      } else {
        const z = c.positions[i * 3 + 2];
        rgb = heightColor((z - z0) / span);
      }
      colors[i * 3] = rgb[0]; colors[i * 3 + 1] = rgb[1]; colors[i * 3 + 2] = rgb[2];
    }
    c.colors = colors;
    globalBase += c.count;
  }
}
