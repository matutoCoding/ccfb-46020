// 页面 6：成果导出 —— 单木表 CSV、每棵树 LAS（ZIP 打包）、单树 LAS

import { app } from '../state';
import { h, clear, icon, toast, statCard } from '../dom';
import { downloadTreesCsv, exportAllTreesZip, downloadTreeLas } from '../../export/exporters';

export function mountExportPage(ctx: { panel: HTMLElement; setHint: (s: string) => void }): () => void {
  const { panel } = ctx;
  ctx.setHint('导出内容：单木调查表 CSV、每棵树独立 LAS（打包 ZIP）、样地统计');

  const listHost = h('div', { class: 'tree-table-wrap' });

  function render() {
    clear(panel);
    panel.appendChild(h('div', { class: 'page-head' },
      h('h2', null, '成果导出'),
      h('p', null, '导出单木测树表与每棵树的点云（LAS），可直接接入其他林业软件。'),
    ));

    if (!app.currentPlot) {
      panel.appendChild(h('div', { class: 'card card-warn' }, h('p', null, '请先选择样地。'),
        h('button', { class: 'btn btn-primary', onClick: () => { location.hash = '#/plots'; } }, '前往样地管理')));
      return;
    }
    const plot = app.currentPlot;
    const s = app.stats;
    if (!s || !app.trees.length) {
      panel.appendChild(h('div', { class: 'card card-warn' },
        h('p', null, '还没有分析结果，请先完成“单木分割”。'),
        h('button', { class: 'btn btn-primary', onClick: () => { location.hash = '#/segment'; } }, '前往分割')));
      return;
    }

    panel.appendChild(h('div', { class: 'stat-grid' },
      statCard('样地', plot.code, `${plot.areaM2} m²`),
      statCard('株数', String(s.treeCount)),
      statCard('总蓄积', `${s.totalVolumeM3.toFixed(2)} m³`, `${s.volumePerHaM3.toFixed(1)} m³/ha`),
      statCard('平均胸径', `${s.meanDbhCm.toFixed(2)} cm`),
    ));

    panel.appendChild(h('div', { class: 'card export-card' },
      h('div', { class: 'card-title' }, icon('chart', 16), '单木调查表（CSV）'),
      h('p', { class: 'card-desc' }, '含树号、坐标、胸径/拟合 RMSE、树高、冠幅、冠面积、材积、点数、分割来源；内置样地另附真值与误差列。Excel 可直接打开（UTF-8 BOM）。'),
      h('button', {
        class: 'btn btn-primary',
        onClick: () => { try { downloadTreesCsv(plot, app.trees, s); toast('CSV 已导出', 'success'); } catch (e) { toast(String(e), 'error'); } },
      }, icon('export', 16), '导出 单木调查表.csv'),
    ));

    panel.appendChild(h('div', { class: 'card export-card' },
      h('div', { class: 'card-title' }, icon('import', 16), '每棵树点云（LAS / ZIP）'),
      h('p', { class: 'card-desc' }, `将 ${app.trees.length} 棵树的点云分别编码为 LAS 1.2（0.1mm 量化），连同调查表与统计文件打包为一个 ZIP；也可在下方逐树下载。`),
      h('button', {
        class: 'btn btn-primary',
        onClick: () => {
          try {
            const n = exportAllTreesZip(plot, app.cloud!, app.trees, s);
            toast(`已打包 ${n} 棵树的 LAS + 表格`, 'success', 4000);
          } catch (e) { toast(e instanceof Error ? e.message : String(e), 'error', 6000); }
        },
      }, icon('export', 16), `导出全部单木点云 ZIP（${app.trees.length} 个 LAS）`),
    ));

    panel.appendChild(h('div', { class: 'section-title' }, '逐树下载'));
    clear(listHost);
    const rows = app.trees.slice().sort((a, b) => a.id - b.id).map((t) => h('tr', null,
      h('td', null, h('span', { class: 'tree-dot', style: { background: `rgb(${t.color.join(',')})` } }), `#${t.id}`),
      h('td', { class: 'num' }, `${t.dbhCm.toFixed(2)} cm`),
      h('td', { class: 'num' }, `${t.heightM.toFixed(2)} m`),
      h('td', { class: 'num' }, t.pointCount.toLocaleString()),
      h('td', null, h('button', {
        class: 'btn btn-ghost btn-sm',
        onClick: () => { try { downloadTreeLas(app.cloud!, t, plot.code); } catch (e) { toast(String(e), 'error'); } },
      }, icon('export', 14), 'LAS')),
    ));
    listHost.appendChild(h('table', { class: 'data-table' },
      h('thead', null, h('tr', null, h('th', null, '树号'), h('th', null, '胸径'), h('th', null, '树高'), h('th', null, '点数'), h('th', null, '下载'))),
      h('tbody', null, ...rows),
    ));
    panel.appendChild(listHost);
  }

  const unsub = app.subscribe(render);
  render();
  return () => { unsub(); };
}
