// 页面 4：单木分割 —— 自动树干检测+分割，手动合并/拆分，撤销

import { app } from '../state';
import { h, clear, icon, toast, sliderRow, badge } from '../dom';

export function mountSegmentPage(ctx: { panel: HTMLElement; setHint: (s: string) => void }): () => void {
  const { panel } = ctx;

  const toolHint = () => {
    if (app.tool === 'merge') ctx.setHint('合并模式：在视图中依次点击要合并的两棵树（或在下方列表勾选后合并）');
    else if (app.tool === 'split') ctx.setHint(`拆分模式：先选中一棵树，再在地面点击两点确定分割线（当前${app.splitA ? '已取第一点，等待第二点' : '未取点'}）`);
    else ctx.setHint('点选树可高亮胸径圆；左键旋转 / 右键平移 / 滚轮缩放');
  };

  const runCard = h('div', { class: 'card' },
    h('div', { class: 'card-title' }, icon('segment', 16), '自动分割参数'),
    sliderRow('胸高位置', app.params.segment.dbhHeight, 1.2, 1.5, 0.05, (v) => { app.params.segment.dbhHeight = v; }, ' m'),
    sliderRow('切片半厚', app.params.segment.sliceThickness, 0.04, 0.16, 0.01, (v) => { app.params.segment.sliceThickness = v; }, ' m'),
    sliderRow('最小胸径', app.params.segment.trunkRadiusMin * 200, 6, 16, 0.5, (v) => { app.params.segment.trunkRadiusMin = v / 200; }, ' cm'),
    sliderRow('最大胸径', app.params.segment.trunkRadiusMax * 200, 30, 80, 1, (v) => { app.params.segment.trunkRadiusMax = v / 200; }, ' cm'),
    h('div', { class: 'btn-row' },
      h('button', {
        class: 'btn btn-primary',
        onClick: async (e: Event) => {
          const btn = e.currentTarget as HTMLButtonElement; btn.disabled = true;
          try { await app.runSegment(); } finally { btn.disabled = false; renderTreeList(); toolHint(); }
        },
      }, icon('play', 16), '运行自动分割'),
      h('button', {
        class: 'btn btn-ghost',
        onClick: async () => { await app.undo(); renderTreeList(); toolHint(); },
        title: '撤销上一步合并/拆分',
      }, icon('reset', 16), '撤销编辑'),
    ),
    h('p', { class: 'hint-text' }, '流程：胸高切片点 → 连通聚类 → RANSAC 圆拟合树干 → 体素多源区域生长 + 冠层最近树干归属。每棵树独立颜色并叠加拟合圆。'),
  );

  const toolCard = h('div', { class: 'card' },
    h('div', { class: 'card-title' }, icon('split', 16), '手动校正'),
    h('div', { class: 'tool-grid' },
      toolBtn('select', '点选/浏览', 'eye'),
      toolBtn('merge', '合并两棵', 'merge'),
      toolBtn('split', '画线拆分', 'split'),
    ),
    h('p', { class: 'hint-text', id: 'tool-hint' }),
    h('div', { class: 'btn-row' },
      h('button', { class: 'btn btn-ghost btn-sm', onClick: () => app.viewer?.resetView() }, icon('reset', 14), '重置视角'),
      h('button', { class: 'btn btn-ghost btn-sm', onClick: () => { app.setTool('select'); app.selectTree(null); renderToolState(); toolHint(); } }, '取消工具'),
    ),
  );

  function toolBtn(mode: 'select' | 'merge' | 'split', label: string, ic: string) {
    return h('button', {
      class: `tool-btn ${app.tool === mode ? 'active' : ''}`,
      id: `tool-${mode}`,
      onClick: () => { app.setTool(mode); renderToolState(); toolHint(); },
    }, icon(ic, 18), h('span', null, label));
  }
  function renderToolState() {
    for (const m of ['select', 'merge', 'split'] as const) {
      const b = panel.querySelector(`#tool-${m}`);
      b?.classList.toggle('active', app.tool === m);
    }
    const hintEl = panel.querySelector('#tool-hint');
    if (hintEl) hintEl.textContent = app.tool === 'merge'
      ? '在视图中依次点击两棵树即可合并；也可在下方列表勾选后点“合并选中”。'
      : app.tool === 'split'
        ? '先点选要拆分的树，再在地面依次点击两点形成分割线，线一侧将拆为新树。'
        : '默认浏览/点选模式：点击树高亮并在“测树因子”页查看截面拟合。';
  }

  const listHost = h('div', { class: 'tree-check-list' });
  const mergeBar = h('div', { class: 'merge-bar' });

  function renderTreeList() {
    clear(listHost);
    clear(mergeBar);
    const countTitle = panel.querySelector('#tree-count-title');
    if (countTitle) countTitle.textContent = `单木列表（${app.trees.length}）`;
    if (!app.trees.length) {
      listHost.appendChild(h('div', { class: 'empty-inline' }, '尚未分割。设置参数后点击“运行自动分割”。'));
      return;
    }
    const checked = new Set<number>();
    const rows = app.trees.slice().sort((a, b) => a.id - b.id).map((t) => {
      const cb = h('input', {
        type: 'checkbox',
        onChange: (e: Event) => {
          if ((e.target as HTMLInputElement).checked) checked.add(t.id); else checked.delete(t.id);
          renderMergeBar();
        },
      }) as HTMLInputElement;
      const row = h('div', {
        class: `tree-row ${app.selectedTreeId === t.id ? 'selected' : ''}`,
        onClick: (e: MouseEvent) => {
          if ((e.target as HTMLElement).tagName === 'INPUT') return;
          app.selectTree(t.id);
          app.locateTree(t.id);
          renderTreeList();
        },
      },
        cb,
        h('span', { class: 'tree-dot', style: { background: `rgb(${t.color.join(',')})` } }),
        h('span', { class: 'tree-id' }, `#${t.id}`),
        h('span', { class: 'tree-dbh' }, `${t.dbhCm.toFixed(1)} cm`),
        h('span', { class: 'tree-ht' }, `${t.heightM.toFixed(1)} m`),
        t.origin !== 'auto' ? badge(t.origin === 'merged' ? '合并' : '拆分', 'badge-warn') : null,
      );
      return row;
    });
    for (const r of rows) listHost.appendChild(r);

    function renderMergeBar() {
      clear(mergeBar);
      const ids = [...checked];
      mergeBar.appendChild(h('span', { class: 'merge-count' }, `已选 ${ids.length} 棵`));
      mergeBar.appendChild(h('button', {
        class: 'btn btn-primary btn-sm',
        disabled: ids.length < 2,
        onClick: async () => {
          const [keep, ...rest] = ids;
          await app.mergeTrees(keep, rest);
          renderTreeList(); renderToolState();
        },
      }, icon('merge', 14), `合并选中（${ids.length}）`));
    }
    renderMergeBar();
  }

  function render() {
    clear(panel);
    panel.appendChild(h('div', { class: 'page-head' },
      h('h2', null, '单木分割与手动校正'),
      h('p', null, '按树干胸高位置自动分割单木，每棵树独立着色；分错可合并、可按线拆分、可撤销。'),
    ));
    if (!app.cloud) {
      panel.appendChild(h('div', { class: 'card card-warn' }, h('p', null, '请先导入点云并完成地面滤波。'),
        h('button', { class: 'btn btn-primary', onClick: () => { location.hash = '#/import'; } }, '前往导入')));
      return;
    }
    panel.appendChild(runCard);
    panel.appendChild(toolCard);
    panel.appendChild(h('div', { class: 'section-title', id: 'tree-count-title' }, `单木列表（${app.trees.length}）`));
    panel.appendChild(mergeBar);
    panel.appendChild(listHost);
    panel.appendChild(h('div', { class: 'btn-row' },
      h('button', { class: 'btn btn-primary', onClick: () => { location.hash = '#/trees'; } }, '下一步：测树因子与截面', icon('trees', 16)),
      h('button', { class: 'btn btn-ghost', onClick: () => { location.hash = '#/export'; } }, '成果导出', icon('export', 16)),
    ));
    renderTreeList();
    renderToolState();
    toolHint();
  }

  const unsub = app.subscribe(() => { renderTreeList(); renderToolState(); toolHint(); });
  render();
  return () => { unsub(); };
}
