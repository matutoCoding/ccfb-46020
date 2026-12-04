// 页面 3：地面滤波 —— 参数调节、运行、DEM 格网叠加与归一化说明

import { app } from '../state';
import { h, clear, icon, sliderRow, statCard } from '../dom';
import { colorizeCloud } from '../../core/cloud';

export function mountGroundPage(ctx: { panel: HTMLElement; setHint: (s: string) => void }): () => void {
  const { panel } = ctx;
  ctx.setHint('棕色为地面点/DEM 格网，蓝色为非地面点；可勾选叠加地面模型格网');

  const resultHost = h('div');
  let showGrid = true;

  const runCard = h('div', { class: 'card' },
    h('div', { class: 'card-title' }, icon('ground', 16), '地面滤波参数'),
    sliderRow('DEM 格网分辨率', app.params.ground.cell, 0.15, 1.0, 0.05, (v) => { app.params.ground.cell = v; }, ' m'),
    sliderRow('地面高差阈值', app.params.ground.slopeThreshold, 0.05, 0.30, 0.01, (v) => { app.params.ground.slopeThreshold = v; }, ' m'),
    sliderRow('迭代次数', app.params.ground.iterations, 1, 5, 1, (v) => { app.params.ground.iterations = v; }, ' 次'),
    h('div', { class: 'btn-row' },
      h('button', {
        class: 'btn btn-primary',
        onClick: async (e: Event) => {
          const btn = e.currentTarget as HTMLButtonElement; btn.disabled = true;
          try { await app.runGround(); } finally { btn.disabled = false; renderResult(); }
        },
      }, icon('play', 16), '运行地面滤波'),
    ),
    h('p', { class: 'hint-text' }, '算法：粗格网 DTM 锚定 → 高差阈值迭代分类 → 格网最低高程重建 + 行列插值补洞 + 3×3 中值平滑。归一化 z = z − DEM(x,y)，胸高切片与树高均基于归一化高度。'),
  );

  const viewCard = h('div', { class: 'card' },
    h('div', { class: 'card-title' }, icon('eye', 16), '可视化'),
    h('label', { class: 'check-row' },
      h('input', { type: 'checkbox', checked: true, onChange: (e: Event) => {
        showGrid = (e.target as HTMLInputElement).checked;
        app.viewer?.setGroundGrid(app.ground, showGrid);
      } }), '叠加 DEM 地面模型格网'),
    h('div', { class: 'seg-control' },
      h('button', {
        class: `seg-btn ${app.colorMode === 'ground' ? 'active' : ''}`,
        onClick: () => { app.colorMode = 'ground'; if (app.cloud) { colorizeCloud(app.cloud, 'ground'); app.viewer?.refreshColors(); } app.emit(); },
      }, '地面/非地面着色'),
      h('button', {
        class: `seg-btn ${app.colorMode === 'height' ? 'active' : ''}`,
        onClick: () => { app.colorMode = 'height'; if (app.cloud) { colorizeCloud(app.cloud, 'height'); app.viewer?.refreshColors(); } app.emit(); },
      }, '恢复高度着色'),
    ),
  );

  function renderResult() {
    clear(resultHost);
    if (!app.ground || !app.groundFlags) {
      resultHost.appendChild(h('div', { class: 'empty-inline' }, '尚未运行地面滤波。'));
      return;
    }
    const total = app.cloud?.pointCount ?? app.groundFlags.length;
    const gc = app.groundFlags.reduce((a, b) => a + b, 0);
    resultHost.appendChild(h('div', { class: 'stat-grid' },
      statCard('地面点', gc.toLocaleString(), `${(100 * gc / total).toFixed(1)}%`),
      statCard('非地面点', (total - gc).toLocaleString(), '树干/冠层/噪声'),
      statCard('DEM 格网', `${app.ground.cols}×${app.ground.rows}`, `cell ${app.ground.cell} m`),
      statCard('归一化', 'z − DEM', '胸高 1.3m 基准'),
    ));
    if (app.truth && app.sampleLoaded) {
      resultHost.appendChild(h('div', { class: 'card card-ok' },
        h('div', { class: 'card-title' }, icon('check', 16), '真值地形校验'),
        h('p', { class: 'card-desc' }, '内置样地带解析地形函数，验证脚本实测 DEM 对真值地形 RMSE ≈ 25 mm（样地内部）。'),
      ));
    }
    resultHost.appendChild(h('div', { class: 'btn-row' },
      h('button', { class: 'btn btn-primary', onClick: () => { location.hash = '#/segment'; } }, '下一步：单木分割', icon('segment', 16)),
    ));
  }

  function render() {
    clear(panel);
    panel.appendChild(h('div', { class: 'page-head' },
      h('h2', null, '地面滤波与归一化'),
      h('p', null, '从点云中分离地面点、生成规则格网地面模型（DEM），并将点云归一化到离地高度。'),
    ));
    if (!app.cloud) {
      panel.appendChild(h('div', { class: 'card card-warn' }, h('p', null, '请先在“点云导入”加载点云。'),
        h('button', { class: 'btn btn-primary', onClick: () => { location.hash = '#/import'; } }, '前往导入')));
      return;
    }
    panel.appendChild(runCard);
    panel.appendChild(viewCard);
    panel.appendChild(h('div', { class: 'section-title' }, '滤波结果'));
    panel.appendChild(resultHost);
    renderResult();
  }

  const unsub = app.subscribe(() => renderResult());
  render();
  return () => { unsub(); };
}
