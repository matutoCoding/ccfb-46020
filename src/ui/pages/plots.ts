// 页面 1：样地管理（按编号/面积/林分类型建立，IndexedDB 持久化）

import { app } from '../state';
import { h, clear, icon, toast, modal, badge } from '../dom';
import { STAND_TYPE_LABEL, type Plot, type StandType } from '../../core/types';

export function mountPlotsPage(ctx: { panel: HTMLElement; setHint: (s: string) => void }): () => void {
  const { panel } = ctx;
  ctx.setHint('在右侧管理样地；或一键载入内置 20m×20m / 80 株测试样地');

  const typeOptions = (Object.keys(STAND_TYPE_LABEL) as StandType[]).map((v) => ({ value: v, label: STAND_TYPE_LABEL[v] }));

  const codeInput = h('input', { class: 'input', type: 'text', value: 'YD-2026-001', placeholder: '如 YD-2026-001' }) as HTMLInputElement;
  const areaInput = h('input', { class: 'input', type: 'number', value: '400', min: '1', step: '1' }) as HTMLInputElement;
  const locInput = h('input', { class: 'input', type: 'text', placeholder: '地点/备注（可选）' }) as HTMLInputElement;
  let standType: StandType = 'mixed';
  const typeSel = h('select', {
    class: 'input',
    onChange: (e: Event) => { standType = (e.target as HTMLSelectElement).value as StandType; },
  }) as HTMLSelectElement;
  for (const o of typeOptions) typeSel.appendChild(h('option', { value: o.value, selected: o.value === 'mixed' }, o.label));

  const newForm = h('div', { class: 'card' },
    h('div', { class: 'card-title' }, icon('plots', 16), '新建样地'),
    h('div', { class: 'form-grid' },
      h('label', { class: 'field' }, h('span', { class: 'field-label' }, '样地编号'), codeInput),
      h('label', { class: 'field' }, h('span', { class: 'field-label' }, '面积 (m²)'), areaInput),
      h('label', { class: 'field' }, h('span', { class: 'field-label' }, '林分类型'), typeSel),
      h('label', { class: 'field' }, h('span', { class: 'field-label' }, '地点/备注'), locInput),
    ),
    h('div', { class: 'btn-row' },
      h('button', {
        class: 'btn btn-primary',
        onClick: async () => {
          const code = (codeInput.value || '').trim() || `YD-${Date.now().toString().slice(-6)}`;
          const area = Math.max(1, Number(areaInput.value) || 400);
          if (app.plots.some((p) => p.code === code)) { toast('样地编号已存在', 'error'); return; }
          const p = await app.createPlot({ code, areaM2: area, standType, location: locInput.value.trim() });
          toast(`样地 ${p.code} 已创建`, 'success');
          location.hash = '#/import';
        },
      }, icon('check', 16), '创建并进入导入'),
    ),
  );

  const sampleCard = h('div', { class: 'card card-accent' },
    h('div', { class: 'card-title' }, icon('bolt', 16), '内置测试样地（自动生成，含真值）'),
    h('p', { class: 'card-desc' }, '20m × 20m 样地、80 棵树、约 128 万点（LAS 24MB）。树干带毫米级噪声与真值胸径，用于验证胸径拟合 < 1cm 精度。'),
    h('div', { class: 'btn-row' },
      h('button', {
        class: 'btn btn-primary',
        onClick: async (e: Event) => {
          const btn = e.currentTarget as HTMLButtonElement;
          btn.disabled = true; btn.textContent = '正在加载…';
          try {
            await app.loadBuiltinSample();
            toast('测试样地就绪，可进入地面滤波', 'success');
            location.hash = '#/import';
          } catch (err) {
            toast(err instanceof Error ? err.message : String(err), 'error', 6000);
            btn.disabled = false; btn.textContent = '一键载入测试样地';
          }
        },
      }, icon('play', 16), '一键载入测试样地'),
    ),
  );

  const listHost = h('div', { class: 'plot-list' });

  function statusOf(p: Plot): { text: string; kind: string } {
    if (p.resultId) return { text: '已完成分析', kind: 'badge-green' };
    if (p.cloudId) return { text: '已导入点云', kind: 'badge-blue' };
    return { text: '空样地', kind: 'badge-gray' };
  }

  function renderList() {
    clear(listHost);
    if (app.plots.length === 0) {
      listHost.appendChild(h('div', { class: 'empty-inline' }, '还没有样地，请新建或载入内置测试样地。'));
      return;
    }
    for (const p of app.plots) {
      const st = statusOf(p);
      const card = h('div', { class: 'plot-card' },
        h('div', { class: 'plot-card-head' },
          h('div', { class: 'plot-code' }, p.code),
          badge(st.text, st.kind),
        ),
        h('div', { class: 'plot-meta' },
          h('span', null, `${STAND_TYPE_LABEL[p.standType]}`),
          h('span', null, `面积 ${p.areaM2} m²`),
          p.location ? h('span', { class: 'plot-loc' }, p.location) : null,
        ),
        h('div', { class: 'plot-date' }, `创建于 ${new Date(p.createdAt).toLocaleString('zh-CN')}`),
        h('div', { class: 'btn-row' },
          h('button', {
            class: 'btn btn-primary btn-sm',
            onClick: async () => {
              await app.openPlot(p);
              location.hash = p.resultId ? '#/trees' : p.cloudId ? '#/ground' : '#/import';
            },
          }, icon('eye', 15), '打开'),
          h('button', {
            class: 'btn btn-ghost btn-sm',
            onClick: () => {
              modal({
                title: `删除样地 ${p.code}？`,
                body: h('p', { style: { lineHeight: '1.7' } }, '将同时删除该样地的点云记录与分析结果（IndexedDB），此操作不可撤销。'),
                actions: [
                  { label: '取消' },
                  {
                    label: '删除', kind: 'danger',
                    onClick: async (close) => { await app.deletePlot(p); close(); toast('样地已删除', 'info'); },
                  },
                ],
              });
            },
          }, icon('trash', 15), '删除'),
        ),
      );
      listHost.appendChild(card);
    }
  }

  function render() {
    clear(panel);
    panel.appendChild(h('div', { class: 'page-head' },
      h('h2', null, '样地管理'),
      h('p', null, '样地按编号、面积、林分类型建档，数据保存在浏览器 IndexedDB。'),
    ));
    panel.appendChild(sampleCard);
    panel.appendChild(newForm);
    panel.appendChild(h('div', { class: 'section-title' }, `我的样地（${app.plots.length}）`));
    panel.appendChild(listHost);
    renderList();
  }

  const unsub = app.subscribe(renderList);
  render();
  return () => { unsub(); };
}
