// 页面 2：点云导入 —— LAS 分块加载（自研 chunk reader）、内置样地、1000 万压力生成、高度着色

import { app } from '../state';
import { h, clear, icon, toast, sliderRow, statCard } from '../dom';
import { colorizeCloud } from '../../core/cloud';

export function mountImportPage(ctx: { panel: HTMLElement; setHint: (s: string) => void }): () => void {
  const { panel } = ctx;
  ctx.setHint('左键旋转 · 右键/Shift 拖动平移 · 滚轮缩放；点云按空间块上传 WebGL2');

  const fileInput = h('input', { type: 'file', accept: '.las,application/octet-stream', style: { display: 'none' } }) as HTMLInputElement;

  const dropZone = h('div', { class: 'drop-zone' },
    icon('import', 26),
    h('div', { class: 'drop-title' }, '拖入 LAS 文件，或点击选择'),
    h('div', { class: 'drop-sub' }, '支持 LAS 1.2/1.4（点格式 0–3 / 6–7）；按 20 万点/块分块读取解析，大文件不一次性入内存'),
    h('button', { class: 'btn btn-primary', onClick: () => fileInput.click() }, '选择 LAS 文件'),
    fileInput,
  );

  fileInput.addEventListener('change', async () => {
    const f = fileInput.files?.[0];
    if (!f) return;
    if (!app.currentPlot) { toast('请先在“样地管理”创建或选择样地', 'warn'); return; }
    try { await app.importLasFile(f); } catch (e) { toast(e instanceof Error ? e.message : String(e), 'error', 6000); }
    fileInput.value = '';
  });

  ['dragenter', 'dragover'].forEach((ev) => dropZone.addEventListener(ev, (e) => { e.preventDefault(); dropZone.classList.add('drag'); }));
  ['dragleave', 'drop'].forEach((ev) => dropZone.addEventListener(ev, (e) => { e.preventDefault(); dropZone.classList.remove('drag'); }));
  dropZone.addEventListener('drop', async (e) => {
    const dt = (e as DragEvent).dataTransfer;
    const f = dt?.files?.[0];
    if (!f) return;
    if (!app.currentPlot) { toast('请先创建或选择样地', 'warn'); return; }
    try { await app.importLasFile(f); } catch (err) { toast(err instanceof Error ? err.message : String(err), 'error', 6000); }
  });

  let stressPreset: 'standard' | 'stress' = 'stress';
  const presetSel = h('select', {
    class: 'input',
    onChange: (e: Event) => { stressPreset = (e.target as HTMLSelectElement).value as 'standard' | 'stress'; },
  },
    h('option', { value: 'standard' }, '标准密度（约 130 万点）'),
    h('option', { value: 'stress', selected: true }, '压力测试（约 1000 万点）'),
  ) as HTMLSelectElement;

  const stressCard = h('div', { class: 'card' },
    h('div', { class: 'card-title' }, icon('bolt', 16), '程序化生成测试云'),
    h('p', { class: 'card-desc' }, '与内置样地相同的 80 株树/真值模型，可调密度；用于验证千万点浏览流畅度。'),
    presetSel,
    h('div', { class: 'btn-row' },
      h('button', {
        class: 'btn btn-ghost',
        onClick: async (e: Event) => {
          const btn = e.currentTarget as HTMLButtonElement; btn.disabled = true;
          try { await app.generateStress(stressPreset); } finally { btn.disabled = false; }
        },
      }, icon('bolt', 16), '生成点云'),
    ),
  );

  const builtinCard = h('div', { class: 'card card-accent' },
    h('div', { class: 'card-title' }, icon('plots', 16), '内置测试样地（推荐）'),
    h('p', { class: 'card-desc' }, '20m×20m、80 株、127.6 万点 LAS + 真值 JSON；走完整 LAS 分块加载链路。胸径拟合实测最大误差 0.13cm。'),
    h('div', { class: 'btn-row' },
      h('button', {
        class: 'btn btn-primary',
        onClick: async (e: Event) => {
          const btn = e.currentTarget as HTMLButtonElement; btn.disabled = true; btn.textContent = '加载中…';
          try { await app.loadBuiltinSample(); }
          catch (err) { toast(err instanceof Error ? err.message : String(err), 'error', 6000); btn.disabled = false; btn.textContent = '重新载入'; }
        },
      }, icon('play', 16), '载入内置样地'),
    ),
  );

  const infoHost = h('div');

  function renderInfo() {
    clear(infoHost);
    const c = app.cloud;
    if (!c) {
      infoHost.appendChild(h('div', { class: 'empty-inline' }, '尚未加载点云。'));
      return;
    }
    const mb = c.fileSize ? (c.fileSize / 1048576).toFixed(1) + ' MB' : '内存生成';
    infoHost.appendChild(h('div', { class: 'stat-grid' },
      statCard('总点数', c.pointCount.toLocaleString(), `${c.chunks.length} 个渲染块`),
      statCard('来源', c.source === 'las' ? 'LAS 文件' : '程序化生成', mb),
      statCard('X 范围', `${c.bounds.min[0].toFixed(2)}~${c.bounds.max[0].toFixed(2)} m`, '样地局部坐标'),
      statCard('Z 范围', `${c.bounds.min[2].toFixed(2)}~${c.bounds.max[2].toFixed(2)} m`, '高度着色区间'),
    ));
    // 着色 / 点大小控制
    const colorBtns = h('div', { class: 'seg-control' },
      h('button', {
        class: `seg-btn ${app.colorMode === 'height' ? 'active' : ''}`,
        onClick: () => { app.colorMode = 'height'; if (app.cloud) { colorizeCloud(app.cloud, 'height'); app.viewer?.refreshColors(); } app.emit(); },
      }, '按高度着色'),
      h('button', {
        class: `seg-btn ${app.colorMode === 'ground' ? 'active' : ''}`,
        disabled: !app.groundFlags,
        onClick: () => { app.colorMode = 'ground'; if (app.cloud) { colorizeCloud(app.cloud, 'ground'); app.viewer?.refreshColors(); } app.emit(); },
      }, '地面/非地面'),
      h('button', {
        class: `seg-btn ${app.colorMode === 'tree' ? 'active' : ''}`,
        disabled: !app.labels,
        onClick: () => { app.colorMode = 'tree'; if (app.cloud) { colorizeCloud(app.cloud, 'tree', app.trees); app.viewer?.refreshColors(); } app.emit(); },
      }, '按单木着色'),
    );
    let size = app.viewer ? 2.0 : 2.0;
    infoHost.appendChild(h('div', { class: 'card' },
      h('div', { class: 'card-title' }, icon('eye', 16), '显示'),
      colorBtns,
      sliderRow('点大小', size, 0.8, 5, 0.1, (v) => app.viewer?.setPointSize(v), ' px'),
      h('p', { class: 'hint-text' }, '提示：千万点场景下可适当调小点径；渲染按块视锥剔除，仅绘制视野内分块。'),
    ));
    infoHost.appendChild(h('div', { class: 'btn-row' },
      h('button', { class: 'btn btn-primary', onClick: () => { location.hash = '#/ground'; } }, '下一步：地面滤波', icon('ground', 16)),
      h('button', { class: 'btn btn-ghost', onClick: () => app.viewer?.resetView() }, icon('reset', 16), '重置视角'),
    ));
  }

  function render() {
    clear(panel);
    panel.appendChild(h('div', { class: 'page-head' },
      h('h2', null, '点云导入'),
      h('p', null, app.currentPlot ? `当前样地：${app.currentPlot.code}（${app.currentPlot.areaM2} m² · ${app.currentPlot.standType === 'conifer' ? '针叶林' : app.currentPlot.standType === 'broadleaf' ? '阔叶林' : '针阔混交林'}）` : '尚未选择样地'),
    ));
    if (!app.currentPlot) {
      panel.appendChild(h('div', { class: 'card card-warn' },
        h('p', null, '请先在“样地管理”创建样地，或直接载入内置测试样地（会自动创建）。'),
        h('button', { class: 'btn btn-primary', onClick: () => { location.hash = '#/plots'; } }, '前往样地管理'),
      ));
    }
    panel.appendChild(builtinCard);
    if (app.currentPlot) panel.appendChild(dropZone);
    panel.appendChild(stressCard);
    panel.appendChild(h('div', { class: 'section-title' }, '点云信息'));
    panel.appendChild(infoHost);
    renderInfo();
  }

  const unsub = app.subscribe(() => renderInfo());
  render();
  return () => { unsub(); };
}
