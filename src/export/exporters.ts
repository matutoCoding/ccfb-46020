// 成果导出：单木表 CSV、单棵树 LAS、全部单木点云 ZIP（每树一个 LAS + 表）

import type { PointCloud, Tree, Plot, PlotStats } from '../core/types';
import { encodeLasBuffer, downloadBytes } from '../core/las';
import { buildZip, type ZipEntry } from './zip';

function csvCell(v: string | number): string {
  const s = String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** 单木调查表 CSV（含真值对比列，若有真值） */
export function buildTreesCsv(plot: Plot, trees: Tree[], stats: PlotStats): string {
  const header = [
    '样地编号', '林分类型', '树号', 'X(m)', 'Y(m)',
    '胸径DBH(cm)', '胸径拟合RMSE(mm)', '截面点数', '拟合内点率',
    '树高(m)', '冠幅(m)', '冠面积(m2)', '材积(m3)', '点云点数',
    '分割来源', '合并自',
    '真值胸径(cm)', '胸径误差(cm)', '真值树高(m)', '树高误差(m)',
  ];
  const typeLabel: Record<string, string> = { conifer: '针叶林', broadleaf: '阔叶林', mixed: '针阔混交林' };
  const rows = trees.slice().sort((a, b) => a.id - b.id).map((t) => [
    plot.code, typeLabel[plot.standType] ?? plot.standType, t.id,
    t.x.toFixed(3), t.y.toFixed(3),
    t.dbhCm.toFixed(2), t.circle ? t.circle.rmseMm.toFixed(2) : '',
    t.circle?.n ?? '', t.circle ? (t.circle.inlierRatio * 100).toFixed(1) + '%' : '',
    t.heightM.toFixed(2), t.crownWidthM.toFixed(2), t.crownAreaM2.toFixed(2),
    t.volumeM3.toFixed(4), t.pointCount,
    t.origin === 'merged' ? '手动合并' : t.origin === 'split' ? '手动拆分' : '自动分割',
    (t.mergedFrom ?? []).join('|'),
    t.truth ? t.truth.dbhCm.toFixed(2) : '',
    t.truth ? Math.abs(t.dbhCm - t.truth.dbhCm).toFixed(3) : '',
    t.truth ? t.truth.heightM.toFixed(2) : '',
    t.truth ? Math.abs(t.heightM - t.truth.heightM).toFixed(2) : '',
  ].map(csvCell).join(','));
  const summary = [
    '', '', '样地统计', '', '',
    `株数=${stats.treeCount}`, `平均胸径=${stats.meanDbhCm}cm`, `平均树高=${stats.meanHeightM}m`,
    `总蓄积=${stats.totalVolumeM3}m3`, `每公顷蓄积=${stats.volumePerHaM3}m3/ha`,
    `面积=${stats.areaM2}m2`, `DBH范围=${stats.dbhMinCm}-${stats.dbhMaxCm}cm`,
  ].map(csvCell).join(',');
  return '﻿' + [header.join(','), ...rows, summary].join('\r\n');
}

export function downloadTreesCsv(plot: Plot, trees: Tree[], stats: PlotStats): void {
  const csv = buildTreesCsv(plot, trees, stats);
  downloadBytes(new Blob([csv], { type: 'text/csv;charset=utf-8' }), `${plot.code}_单木调查表.csv`, 'text/csv');
}

/** 抽取某棵树的点坐标（分析帧）并编码为 LAS ArrayBuffer */
export function buildTreeLas(cloud: PointCloud, treeId: number): ArrayBuffer {
  const P = cloud.flatPositions;
  const labels = cloud.treeLabels;
  if (!P || !labels) throw new Error('缺少扁平化点云或标签');
  let count = 0;
  for (let i = 0; i < labels.length; i++) if (labels[i] === treeId) count++;
  const coords = new Float32Array(count * 3);
  let o = 0;
  for (let i = 0; i < labels.length; i++) {
    if (labels[i] !== treeId) continue;
    coords[o * 3] = P[i * 3]; coords[o * 3 + 1] = P[i * 3 + 1]; coords[o * 3 + 2] = P[i * 3 + 2];
    o++;
  }
  return encodeLasBuffer(coords, count, { scale: 0.001, offset: [0, 0, 0] });
}

export function downloadTreeLas(cloud: PointCloud, tree: Tree, plotCode: string): void {
  const buf = buildTreeLas(cloud, tree.id);
  const name = `${plotCode}_tree_${String(tree.id).padStart(3, '0')}_DBH${tree.dbhCm.toFixed(1)}cm.las`;
  downloadBytes(buf, name, 'application/octet-stream');
}

/** 导出全部单木点云 ZIP（每树一个 LAS + 单木表 CSV） */
export function exportAllTreesZip(plot: Plot, cloud: PointCloud, trees: Tree[], stats: PlotStats): number {
  const entries: ZipEntry[] = [];
  const sorted = trees.slice().sort((a, b) => a.id - b.id);
  for (const t of sorted) {
    const buf = buildTreeLas(cloud, t.id);
    const name = `${plot.code}_tree_${String(t.id).padStart(3, '0')}_DBH${t.dbhCm.toFixed(1)}cm_H${t.heightM.toFixed(1)}m.las`;
    entries.push({ name: `trees/${name}`, data: buf });
  }
  entries.push({ name: `${plot.code}_单木调查表.csv`, data: buildTreesCsv(plot, trees, stats) });
  entries.push({
    name: `${plot.code}_样地统计.txt`,
    data: [
      `样地编号: ${plot.code}`,
      `面积: ${plot.areaM2} m2`,
      `林分类型: ${plot.standType}`,
      `株数: ${stats.treeCount}`,
      `平均胸径: ${stats.meanDbhCm} cm`,
      `平均树高: ${stats.meanHeightM} m`,
      `总蓄积: ${stats.totalVolumeM3} m3`,
      `每公顷蓄积: ${stats.volumePerHaM3} m3/ha`,
      `胸径范围: ${stats.dbhMinCm} ~ ${stats.dbhMaxCm} cm`,
      `生成时间: ${new Date().toLocaleString('zh-CN')}`,
    ].join('\r\n'),
  });
  const zip = buildZip(entries);
  downloadBytes(zip, `${plot.code}_单木点云成果.zip`, 'application/zip');
  return sorted.length;
}
