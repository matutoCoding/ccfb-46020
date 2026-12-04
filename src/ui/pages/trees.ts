// 页面 5：测树因子 —— 样地统计、真值精度、胸高截面拟合圆、单木明细表、径阶分布

import { app } from '../state';
import { h, clear, icon, statCard, badge, toast } from '../dom';
import { drawCrossSection, gatherSlice } from '../cross-section';
import { downloadTreeLas } from '../../export/exporters';

export function mountTreesPage(ctx: { panel: HTMLElement; setHint: (s: string) => void }): () => void {
  const { panel } = ctx;
  ctx.setHint('点击单木行或视图中的树查看胸高截面与拟合圆；红色圆为 RANSAC+最小二乘拟合');

  const detailHost = h('div');
  const tableHost = h('div', { class: 'tree-table-wrap' });
  const histHost = h('div');
  const accHost = h('div');
  let selectedId: number | null = app.selectedTreeId ?? app.trees[0]?.id ?? null;

  function renderAccuracy() {
    clear(accHost);
    const acc = app.accuracyReport();
    if (!acc) {
      accHost.appendChild(h('div', { class: 'card' },
        h('div', { class: 'card-title' }, icon('chart', 16), '精度验证'),
        h('p', { class: 'card-desc' }, '载入内置测试样地时，这里会显示拟合胸径与生成真值的逐株误差。命令行运行 `npm run validate` 可输出完整验证报告（含 LAS 全链路）。'),
      ));
      return;
    }
    const pass = acc.maxDbhErrCm < 1;
    accHost.appendChild(h('div', { class: `card ${pass ? 'card-ok' : 'card-warn'}` },
      h('div', { class: 'card-title' }, icon(pass ? 'check' : 'warn', 16),
        `真值比对：${acc.matched}/80 株匹配`,
        badge(pass ? '胸径最大误差 < 1cm ✓' : '精度未达标', pass ? 'badge-green' : 'badge-red')),
      h('div', { class: 'stat-grid' },
        statCard('最大胸径误差', `${acc.maxDbhErrCm.toFixed(3)} cm`, '要求 < 1 cm'),
        statCard('平均胸径误差', `${acc.meanDbhErrCm.toFixed(3)} cm`),
        statCard('RMSE', `${acc.rmseDbhCm.toFixed(3)} cm`),
        statCard('最大树高误差', `${acc.maxHeightErrM.toFixed(2)} m`),
      ),
      h('div', { class: 'acc-worst' },
        ...[...acc.pairs].sort((a, b) => b.dbhErrCm - a.dbhErrCm).slice(0, 5).map((p) =>
          h('div', { class: 'acc-row' },
            h('span', null, `结果#${p.treeId} ↔ 真值#${p.truthId}`),
            h('span', { class: p.dbhErrCm < 1 ? 'ok' : 'bad' }, `ΔDBH ${p.dbhErrCm.toFixed(3)} cm`),
          )),
      ),
    ));
  }

  function renderHistogram() {
    clear(histHost);
    const s = app.stats;
    if (!s) return;
    const maxC = Math.max(1, ...s.dbhHistogram.map((b) => b.count));
    histHost.appendChild(h('div', { class: 'card' },
      h('div', { class: 'card-title' }, icon('chart', 16), '胸径径阶分布（2 cm 组距）'),
      h('div', { class: 'hist' },
        ...s.dbhHistogram.map((b) => h('div', { class: 'hist-col', title: `${b.bin} cm：${b.count} 株` },
          h('div', { class: 'hist-bar', style: { height: `${Math.max(2, (b.count / maxC) * 130)}px` } }),
          h('div', { class: 'hist-label' }, b.bin.split('-')[0]),
          h('div', { class: 'hist-count' }, String(b.count)),
        )),
      ),
    ));
  }

  function renderDetail() {
    clear(detailHost);
    const t = app.trees.find((x) => x.id === selectedId) ?? null;
    if (!t || !app.cloud?.flatPositions || !app.ground || !app.labels) {
      detailHost.appendChild(h('div', { class: 'empty-inline' }, '选择一棵树查看胸高截面。'));
      return;
    }
    const canvas = h('canvas', { class: 'cross-canvas' }) as HTMLCanvasElement;
    detailHost.appendChild(h('div', { class: 'card cross-card' },
      h('div', { class: 'card-title' },
        icon('trees', 16), `单木 #${t.id} 胸高截面（1.3 m）`,
        t.truth ? badge(`真值 DBH ${t.truth.dbhCm.toFixed(2)} cm`, 'badge-blue') : null,
      ),
      canvas,
      h('div', { class: 'btn-row' },
        h('button', { class: 'btn btn-ghost btn-sm', onClick: () => app.locateTree(t.id) }, icon('locate', 14), '视图定位'),
        h('button', {
          class: 'btn btn-ghost btn-sm',
          onClick: () => { try { downloadTreeLas(app.cloud!, t, app.currentPlot!.code); } catch (e) { toast(String(e), 'error'); } },
        }, icon('export', 14), '导出该树 LAS'),
      ),
    ));
    // 下一帧绘制（canvas 已有布局尺寸）
    requestAnimationFrame(() => {
      const data = gatherSlice(app.cloud!.flatPositions!, app.cloud!.flatPositions!.length / 3, app.ground!, app.labels!, t, app.params.segment);
      drawCrossSection(canvas, data, t);
    });

    // 因子卡片
    detailHost.appendChild(h('div', { class: 'stat-grid' },
      statCard('胸径 DBH', `${t.dbhCm.toFixed(2)} cm`, t.circle ? `拟合 RMSE ${t.circle.rmseMm.toFixed(2)} mm · ${t.circle.n} 点` : '未拟合'),
      statCard('树高', `${t.heightM.toFixed(2)} m`, `点云 ${t.pointCount.toLocaleString()} 点`),
      statCard('冠幅', `${t.crownWidthM.toFixed(2)} m`, `冠面积 ${t.crownAreaM2.toFixed(1)} m²`),
      statCard('材积', `${t.volumeM3.toFixed(3)} m³`, app.currentPlot?.standType === 'conifer' ? '杉木二元式' : app.currentPlot?.standType === 'broadleaf' ? '阔叶二元式' : '通用形数法 f=0.45'),
    ));
    if (t.truth) {
      const err = Math.abs(t.dbhCm - t.truth.dbhCm);
      detailHost.appendChild(h('div', { class: `card ${err < 1 ? 'card-ok' : 'card-warn'}` },
        h('div', { class: 'card-title' }, icon('check', 16), '真值对比'),
        h('div', { class: 'truth-row' },
          h('span', null, `拟合 ${t.dbhCm.toFixed(2)} cm / 真值 ${t.truth.dbhCm.toFixed(2)} cm`),
          badge(`误差 ${err.toFixed(3)} cm`, err < 1 ? 'badge-green' : 'badge-red'),
        ),
        h('div', { class: 'truth-row' },
          h('span', null, `树高 ${t.heightM.toFixed(2)} m / 真值 ${t.truth.heightM.toFixed(2)} m`),
          badge(`Δ ${Math.abs(t.heightM - t.truth.heightM).toFixed(2)} m`, 'badge-gray'),
        ),
      ));
    }
  }

  function renderTable() {
    clear(tableHost);
    if (!app.trees.length) {
      tableHost.appendChild(h('div', { class: 'empty-inline' }, '暂无单木结果，请先在“单木分割”页运行分割。'));
      return;
    }
    const rows = app.trees.slice().sort((a, b) => a.id - b.id).map((t) => {
      const tr = h('tr', {
        class: selectedId === t.id ? 'row-selected' : '',
        onClick: () => { selectedId = t.id; app.selectTree(t.id); renderDetail(); renderTable(); },
      },
        h('td', null, h('span', { class: 'tree-dot', style: { background: `rgb(${t.color.join(',')})` } }), `#${t.id}`),
        h('td', { class: 'num' }, t.x.toFixed(2)),
        h('td', { class: 'num' }, t.y.toFixed(2)),
        h('td', { class: 'num strong' }, t.dbhCm.toFixed(2)),
        h('td', { class: 'num' }, t.circle ? t.circle.rmseMm.toFixed(1) : '—'),
        h('td', { class: 'num' }, t.heightM.toFixed(2)),
        h('td', { class: 'num' }, t.crownWidthM.toFixed(2)),
        h('td', { class: 'num' }, t.volumeM3.toFixed(3)),
        h('td', { class: 'num' }, t.pointCount.toLocaleString()),
        h('td', null, t.origin === 'auto' ? badge('自动', 'badge-blue') : t.origin === 'merged' ? badge('合并', 'badge-warn') : badge('拆分', 'badge-warn')),
        h('td', null, h('button', {
          class: 'icon-btn', title: '导出该树 LAS',
          onClick: (e: MouseEvent) => { e.stopPropagation(); try { downloadTreeLas(app.cloud!, t, app.currentPlot!.code); } catch (err) { toast(String(err), 'error'); } },
        }, icon('export', 15))),
      );
      return tr;
    });
    const table = h('table', { class: 'data-table' },
      h('thead', null, h('tr', null,
        h('th', null, '树号'), h('th', null, 'X'), h('th', null, 'Y'),
        h('th', null, '胸径cm'), h('th', null, 'RMSEmm'), h('th', null, '树高m'),
        h('th', null, '冠幅m'), h('th', null, '材积m³'), h('th', null, '点数'), h('th', null, '来源'), h('th', null, '导出'),
      )),
      h('tbody', null, ...rows),
    );
    tableHost.appendChild(table);
  }

  function renderStats() {
    const host = panel.querySelector('#stats-host');
    if (!host || !app.stats) return;
    clear(host as HTMLElement);
    const s = app.stats;
    (host as HTMLElement).appendChild(h('div', { class: 'stat-grid' },
      statCard('株数', String(s.treeCount), `样地 ${s.areaM2} m²`),
      statCard('平均胸径', `${s.meanDbhCm.toFixed(2)} cm`, `范围 ${s.dbhMinCm}–${s.dbhMaxCm}`),
      statCard('平均树高', `${s.meanHeightM.toFixed(2)} m`),
      statCard('总蓄积', `${s.totalVolumeM3.toFixed(2)} m³`, `每公顷 ${s.volumePerHaM3.toFixed(1)} m³/ha`),
    ));
  }

  function render() {
    clear(panel);
    panel.appendChild(h('div', { class: 'page-head' },
      h('h2', null, '测树因子与胸径拟合'),
      h('p', null, '每棵树计算胸径（1.3m 截面 RANSAC 圆拟合）、树高、冠幅、冠面积与二元材积；截面点与拟合圆可查看。'),
    ));
    const statsHost = h('div', { id: 'stats-host' });
    panel.appendChild(statsHost);
    renderStats();
    panel.appendChild(accHost);
    renderAccuracy();
    panel.appendChild(histHost);
    renderHistogram();
    panel.appendChild(h('div', { class: 'section-title' }, '单木详情 / 胸高截面'));
    panel.appendChild(detailHost);
    renderDetail();
    panel.appendChild(h('div', { class: 'section-title' }, `单木明细表（${app.trees.length}）`));
    panel.appendChild(tableHost);
    renderTable();
    panel.appendChild(h('div', { class: 'btn-row' },
      h('button', { class: 'btn btn-primary', onClick: () => { location.hash = '#/export'; } }, '前往成果导出', icon('export', 16)),
      h('button', { class: 'btn btn-ghost', onClick: () => { location.hash = '#/segment'; } }, '返回分割校正', icon('segment', 16)),
    ));
  }

  const unsub = app.subscribe(() => {
    if (!app.trees.some((t) => t.id === selectedId)) selectedId = app.trees[0]?.id ?? null;
    renderStats(); renderAccuracy(); renderHistogram(); renderDetail(); renderTable();
  });
  render();
  return () => { unsub(); };
}
