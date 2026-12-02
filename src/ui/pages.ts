// 六个功能页面: 样地 / 点云导入 / 地面滤波 / 单木分割 / 测树因子 / 成果导出

import { session } from '../app/session';
import { toast, confirmModal, renderSectionChart } from './widgets';
import {
  FOREST_TYPE_LABEL, ForestType, TreeRecord, fmtCm,
} from '../core/types';
import { treeColor } from '../core/geometry';
import { treesToCsv, buildTreeLasZip, buildReportJson, downloadText, downloadBytes } from '../core/export';
import { encodeLas } from '../core/las';
import type { BoxRect } from '../render/viewer';

export type Route = 'plots' | 'import' | 'ground' | 'segment' | 'measure' | 'export';

export interface Bridge {
  go: (r: Route) => void;
  setPickHandler: (fn: ((id: number | null) => void) | null) => void;
  setBoxMode: (on: boolean, complete?: (rect: BoxRect) => void) => void;
}

const fmtN = (n: number) => n.toLocaleString('zh-CN');
const cssColor = (id: number) => {
  const [r, g, b] = treeColor(id);
  return `rgb(${Math.round(r * 255)},${Math.round(g * 255)},${Math.round(b * 255)})`;
};
const fmtTime = (t: number) => new Date(t).toLocaleString('zh-CN', { hour12: false });

function progressBlock(): { el: HTMLDivElement; update: (p: string, d: number, t: number, m?: string) => void } {
  const el = document.createElement('div');
  el.className = 'progress-row hidden';
  el.innerHTML = `<div class="progress" style="flex:1"><i></i></div><span class="phase"></span><span class="pct">0%</span>`;
  const bar = el.querySelector('i') as HTMLElement;
  const phase = el.querySelector('.phase') as HTMLElement;
  const pct = el.querySelector('.pct') as HTMLElement;
  return {
    el,
    update(p, d, t, m) {
      el.classList.remove('hidden');
      const ratio = t > 0 ? Math.min(1, d / t) : 0;
      const pctV = Math.round(ratio * 100);
      bar.style.width = `${pctV}%`;
      pct.textContent = `${pctV}%`;
      phase.textContent = m || p || '';
    },
  };
}

function guardNoCloud(root: HTMLElement, bridge: Bridge, text = '还没有点云数据'): boolean {
  if (session.cloud) return false;
  root.innerHTML = `<div class="card"><div class="empty-note">
    <span class="big">☁️</span>${text}<br/>请先在「点云导入」页导入 LAS 文件, 或一键生成 20m×20m / 80 株测试样地。
    <div class="mt-16"><button class="btn btn-primary" id="go-import">前往点云导入 →</button></div>
  </div></div>`;
  root.querySelector('#go-import')!.addEventListener('click', () => bridge.go('import'));
  return true;
}

// ================= 1. 样地管理 =================

function mountPlots(root: HTMLElement, bridge: Bridge): () => void {
  const render = () => {
    const plots = session.plots;
    const curId = session.currentPlot?.id;
    root.innerHTML = `
      <div class="page-head">
        <h2>🗺️ 样地管理</h2>
        <p>按编号、面积、林分类型建立样地档案; 样地数据与点云、分割结果均保存在本机 IndexedDB。</p>
      </div>
      <div class="card">
        <div class="card-title">新建样地</div>
        <div class="field-row">
          <div class="field"><label>样地编号</label><input type="text" id="p-code" placeholder="如 YP-2026-001" /></div>
          <div class="field" style="max-width:130px"><label>面积 (m²)</label><input type="number" id="p-area" value="400" min="1" /></div>
        </div>
        <div class="field"><label>林分类型</label>
          <select id="p-type">
            <option value="mixed">针阔混交林</option>
            <option value="conifer">针叶林 (杉木/松类)</option>
            <option value="broadleaf">阔叶林 (栎/樟类)</option>
          </select>
        </div>
        <div class="field"><label>备注 (可选)</label><input type="text" id="p-note" placeholder="地点、班次、扫描设备等" /></div>
        <div class="btn-row">
          <button class="btn btn-primary" id="p-create">创建样地</button>
          <button class="btn btn-cyan" id="p-demo">⚡ 创建 20×20 测试样地 (80株)</button>
        </div>
      </div>
      <div class="card">
        <div class="card-title">样地列表 <span class="tag">${plots.length} 个</span></div>
        ${plots.length === 0 ? `<div class="empty-note"><span class="big">🌲</span>暂无样地, 先创建一个吧</div>` : `
        <div class="table-wrap" style="max-height:none">
          <table class="data">
            <thead><tr><th>编号</th><th>林分</th><th>面积</th><th>创建时间</th><th>操作</th></tr></thead>
            <tbody>
              ${plots.map((p) => `
                <tr data-id="${p.id}" class="${p.id === curId ? 'sel' : ''}">
                  <td class="name-cell">${p.code}${p.id === curId ? ' <span class="badge badge-green">当前</span>' : ''}</td>
                  <td><span class="badge badge-blue">${FOREST_TYPE_LABEL[p.forestType]}</span></td>
                  <td>${p.areaM2} m²</td>
                  <td style="font-family:var(--font)">${fmtTime(p.createdAt)}</td>
                  <td style="text-align:right">
                    <button class="btn btn-sm btn-primary" data-act="open">进入</button>
                    <button class="btn btn-sm btn-danger" data-act="del">删除</button>
                  </td>
                </tr>`).join('')}
            </tbody>
          </table>
        </div>`}
      </div>`;

    root.querySelector('#p-create')!.addEventListener('click', async () => {
      const code = (root.querySelector('#p-code') as HTMLInputElement).value;
      const area = Number((root.querySelector('#p-area') as HTMLInputElement).value) || 400;
      const type = (root.querySelector('#p-type') as HTMLSelectElement).value as ForestType;
      const note = (root.querySelector('#p-note') as HTMLInputElement).value;
      await session.createPlot({ code, areaM2: area, forestType: type, note });
      toast(`样地 ${session.currentPlot?.code} 已创建`);
      render();
    });
    root.querySelector('#p-demo')!.addEventListener('click', async () => {
      const p = await session.createPlot({ code: 'YP-TEST-20x20', areaM2: 400, forestType: 'mixed', note: '系统内置确定性测试样地' });
      toast(`已创建测试样地 ${p.code}, 前往生成点云`);
      bridge.go('import');
    });
    root.querySelectorAll('tbody tr').forEach((tr) => {
      const id = (tr as HTMLElement).dataset.id!;
      tr.querySelector('[data-act=open]')!.addEventListener('click', async (e) => {
        e.stopPropagation();
        await session.selectPlot(id);
        toast(`已切换到样地 ${session.currentPlot?.code}`);
        bridge.go('import');
      });
      tr.querySelector('[data-act=del]')!.addEventListener('click', async (e) => {
        e.stopPropagation();
        const p = session.plots.find((x) => x.id === id);
        const ok = await confirmModal('删除样地', `将删除样地 <b>${p?.code}</b> 及其全部点云分块、分割与测树数据 (IndexedDB), 此操作不可恢复。`, '确认删除', true);
        if (ok) { await session.deletePlot(id); toast('样地已删除', 'warn'); render(); }
      });
    });
  };
  render();
  return () => { /* 无全局监听 */ };
}

// ================= 2. 点云导入 =================

function mountImport(root: HTMLElement, bridge: Bridge): () => void {
  const prog = progressBlock();
  const render = () => {
    const plot = session.currentPlot;
    const cloud = session.cloud;
    root.innerHTML = `
      <div class="page-head">
        <h2>📥 点云导入</h2>
        <p>自研 LAS 流式分块解析 (LAS 1.2–1.4 点格式 0/1/2/3/6/7), 大文件按记录批读取、空间分块写入 IndexedDB 与 WebGL 分块 VAO。</p>
      </div>
      ${!plot ? `<div class="card"><div class="empty-note">请先在「样地」页创建或选择一个样地。<div class="mt-12"><button class="btn btn-primary" id="go-plots">去建样地</button></div></div></div>` : `
      <div class="card">
        <div class="card-title">当前样地 <span class="tag">${plot.code}</span><span class="badge badge-blue">${FOREST_TYPE_LABEL[plot.forestType]}</span><span class="badge badge-gray">${plot.areaM2} m²</span></div>
      </div>`}
      <div class="card">
        <div class="card-title">LAS 文件导入</div>
        <div class="dropzone" id="dz">
          <div class="dz-icon">📄</div>
          <div>把 <b>.las</b> 文件拖到这里, 或 <b>点击选择文件</b></div>
          <div class="hint-line mt-8">支持 LAS 1.2/1.3/1.4 · 不支持 .laz 压缩 · 分块流式加载, 千万点不一次性入内存</div>
          <input type="file" id="las-file" accept=".las,application/octet-stream" class="hidden" />
        </div>
        <div class="btn-row mt-12">
          <button class="btn" id="pick-las">选择 LAS 文件</button>
          <button class="btn btn-cyan" id="sample-las">🧪 加载内置样例 LAS (80株)</button>
        </div>
        <div id="prog-slot"></div>
      </div>
      <div class="card">
        <div class="card-title">内置测试点云生成器 <span class="tag">真值可校验</span></div>
        <div class="field"><label>点云规模 (密度)</label>
          <select id="gen-density">
            <option value="1">标准样地 · 约 320 万点 (80 株, 推荐)</option>
            <option value="0.5">快速 · 约 160 万点</option>
            <option value="3.2">千万点性能模式 · 约 1000 万点</option>
          </select>
        </div>
        <button class="btn btn-primary btn-block" id="gen-demo">🌲 生成 20m×20m / 80 株测试样地</button>
        <div class="hint-line mt-8">确定性种子 20261203: 平滑地形 + 逼真树干圆环噪声 + 针叶/阔叶树冠, 附带每株胸径/树高/冠幅真值。</div>
      </div>
      ${cloud ? cloudInfoHTML(cloud) : `<div class="card"><div class="empty-note"><span class="big">📦</span>尚未导入点云</div></div>`}`;

    root.querySelector('#prog-slot')!.appendChild(prog.el);
    const fileInput = root.querySelector('#las-file') as HTMLInputElement;
    const dz = root.querySelector('#dz')!;
    root.querySelector('#pick-las')!.addEventListener('click', () => fileInput.click());
    dz.addEventListener('click', () => fileInput.click());
    fileInput.addEventListener('change', () => { const f = fileInput.files?.[0]; if (f) doImport(f); });
    ['dragover', 'dragenter'].forEach((ev) => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.add('drag'); }));
    ['dragleave', 'drop'].forEach((ev) => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.remove('drag'); }));
    dz.addEventListener('drop', (e) => {
      const f = (e as DragEvent).dataTransfer?.files?.[0];
      if (f) doImport(f);
    });
    root.querySelector('#sample-las')!.addEventListener('click', () => doSample());
    root.querySelector('#gen-demo')!.addEventListener('click', () => doGenerate());
    root.querySelector('#go-plots')?.addEventListener('click', () => bridge.go('plots'));
    root.querySelectorAll('[data-next]').forEach((b) => b.addEventListener('click', () => bridge.go('ground')));
    root.querySelectorAll('[data-view]').forEach((b) => b.addEventListener('click', () => {
      if (session.viewer) { session.viewer.mode = 'height'; session.viewer.frameCloud(); }
      toast('已切换到高度着色视角');
    }));
  };

  async function runWithProgress(label: string, fn: () => Promise<unknown>) {
    prog.update('start', 0, 100, label);
    try {
      await fn();
      prog.update('done', 100, 100, '完成');
      toast(label + ' 完成');
      render();
    } catch (e) {
      toast((e as Error).message, 'error', 6000);
      prog.update('error', 0, 100, (e as Error).message);
    }
  }
  const doImport = (file: File) => runWithProgress(`导入 ${file.name}`, async () => {
    await session.importLasFile(file, (p, d, t, m) => prog.update(p, d, t, m));
  });
  const doSample = () => runWithProgress('加载内置样例 LAS', async () => {
    await session.importSampleLas((p, d, t, m) => prog.update(p, d, t, m));
  });
  const doGenerate = () => {
    const density = Number((root.querySelector('#gen-density') as HTMLSelectElement).value);
    runWithProgress(`生成测试样地 (density=${density})`, async () => {
      await session.generateDemo({ density }, (p, d, t, m) => prog.update(p, d, t, m));
    });
  };

  render();
  return () => {};
}

function cloudInfoHTML(c: NonNullable<typeof session.cloud>): string {
  const sizeMB = c.fileSize ? (c.fileSize / 1024 / 1024).toFixed(1) + ' MB' : '内存生成';
  return `
  <div class="card">
    <div class="card-title">当前点云 <span class="tag">${c.source === 'builtin' ? '内置生成' : 'LAS 导入'}</span></div>
    <dl class="kv-list">
      <dt>名称</dt><dd style="text-align:left;font-family:var(--font)">${c.name}</dd>
      <dt>点数</dt><dd>${fmtN(c.pointCount)}</dd>
      <dt>文件大小</dt><dd>${sizeMB}</dd>
      <dt>范围 X</dt><dd>${c.bounds.minX.toFixed(2)} ~ ${c.bounds.maxX.toFixed(2)} m</dd>
      <dt>范围 Y</dt><dd>${c.bounds.minY.toFixed(2)} ~ ${c.bounds.maxY.toFixed(2)} m</dd>
      <dt>高程 Z</dt><dd>${c.bounds.minZ.toFixed(2)} ~ ${c.bounds.maxZ.toFixed(2)} m</dd>
      <dt>空间分块</dt><dd>${c.chunkCount} 块 × ${c.chunkSize}m</dd>
      ${c.lasVersion ? `<dt>LAS</dt><dd>v${c.lasVersion} / 格式 ${c.lasPointFormat}</dd>` : ''}
      <dt>地面滤波</dt><dd>${c.groundFiltered ? '<span class="badge badge-green">已完成</span>' : '<span class="badge badge-amber">未处理</span>'}</dd>
      <dt>单木分割</dt><dd>${c.segmented ? '<span class="badge badge-green">已完成</span>' : '<span class="badge badge-gray">未处理</span>'}</dd>
      ${c.truth ? '<dt>真值</dt><dd><span class="badge badge-green">' + c.truth.length + ' 株真值</span></dd>' : ''}
    </dl>
    <div class="btn-row mt-12">
      <button class="btn btn-primary" data-next>下一步: 地面滤波 →</button>
      <button class="btn" data-view>🎥 在 3D 视图查看</button>
    </div>
  </div>`;
}

// ================= 3. 地面滤波 =================

function mountGround(root: HTMLElement, bridge: Bridge): () => void {
  const prog = progressBlock();
  const render = () => {
    if (guardNoCloud(root, bridge)) return;
    const c = session.cloud!;
    const g = c.groundModel;
    root.innerHTML = `
      <div class="page-head">
        <h2>⛰️ 地面滤波与归一化</h2>
        <p>多尺度稳健格网滤波: 粗格网最低点 + 双次中值抗边缘树冠泄漏, 细格网低百分位重建地面模型, 逐点计算相对高程 h = z − ground(x,y)。</p>
      </div>
      <div class="card">
        <div class="card-title">滤波参数</div>
        <div class="field-row">
          <div class="field"><label>粗格网 (m)</label>
            <select id="g-coarse"><option value="1">1.0 (推荐)</option><option value="0.5">0.5 更细</option><option value="2">2.0 更稳</option></select></div>
          <div class="field"><label>细格网 (m)</label>
            <select id="g-fine"><option value="0.25">0.25 (推荐)</option><option value="0.15">0.15</option><option value="0.5">0.5</option></select></div>
        </div>
        <div class="field"><label>地面残差阈值</label>
          <div class="range-row"><input type="range" id="g-thr" min="0.08" max="0.35" step="0.01" value="0.16"/><span class="range-val" id="g-thr-v">0.16 m</span></div>
          <div class="hint-line">阈值越大越多低矮植被被归为地面; 平滑地形测试数据推荐 0.14–0.18。</div>
        </div>
        <button class="btn btn-primary btn-block" id="g-run">${g ? '重新运行地面滤波' : '▶ 运行地面滤波'}</button>
        <div id="prog-slot"></div>
      </div>
      ${g ? `
      <div class="card">
        <div class="card-title">滤波结果 <span class="tag">模型 ${g.cols}×${g.rows} 格网</span></div>
        <div class="stat-grid">
          <div class="stat accent"><div class="k">地面点数</div><div class="v">${fmtN(session.arrays ? countGround() : 0)}</div></div>
          <div class="stat cyan"><div class="k">地面点占比</div><div class="v">${(100 * countGround() / Math.max(1, c.pointCount)).toFixed(1)}<small>%</small></div></div>
          <div class="stat"><div class="k">模型格距</div><div class="v">${g.cell}<small>m</small></div></div>
          <div class="stat warn"><div class="k">归一化高程范围</div><div class="v">${hRange().min.toFixed(1)}~${hRange().max.toFixed(1)}<small>m</small></div></div>
        </div>
        <div class="chart-legend mt-12">
          <label><input type="checkbox" id="t-ground" ${session.viewer?.showGround ? 'checked' : ''}/> 显示地面模型网格</label>
          <label><input type="checkbox" id="t-wire" ${session.viewer?.showWire ? 'checked' : ''}/> 显示格网线框</label>
        </div>
        <div class="btn-row mt-12">
          <button class="btn btn-primary" id="g-next">下一步: 单木分割 →</button>
          <button class="btn" id="g-view">🎥 查看归一化高度着色</button>
        </div>
      </div>` : `<div class="card"><div class="empty-note">尚未运行地面滤波。<br/>滤波后才能进行胸高带树干检测与胸径拟合。</div></div>`}`;

    root.querySelector('#prog-slot')!.appendChild(prog.el);
    const thr = root.querySelector('#g-thr') as HTMLInputElement;
    thr.addEventListener('input', () => { (root.querySelector('#g-thr-v') as HTMLElement).textContent = `${Number(thr.value).toFixed(2)} m`; });
    root.querySelector('#g-run')!.addEventListener('click', async () => {
      const opts = {
        coarseCell: Number((root.querySelector('#g-coarse') as HTMLSelectElement).value),
        fineCell: Number((root.querySelector('#g-fine') as HTMLSelectElement).value),
        threshold: Number(thr.value),
      };
      prog.update('ground', 1, 100, '地面滤波中…');
      try {
        const r = await session.runGround(opts, (p, d, t, m) => prog.update(p, d, t, m));
        prog.update('done', 100, 100, `地面点 ${fmtN(r.groundCount)}, 残差 RMSE ${(r.rmse * 1000).toFixed(1)} mm`);
        toast(`地面滤波完成: ${fmtN(r.groundCount)} 地面点`);
        render();
      } catch (e) { toast((e as Error).message, 'error', 6000); }
    });
    root.querySelector('#t-ground')?.addEventListener('change', (e) => { if (session.viewer) session.viewer.showGround = (e.target as HTMLInputElement).checked; });
    root.querySelector('#t-wire')?.addEventListener('change', (e) => { if (session.viewer) session.viewer.showWire = (e.target as HTMLInputElement).checked; });
    root.querySelector('#g-next')?.addEventListener('click', () => bridge.go('segment'));
    root.querySelector('#g-view')?.addEventListener('click', () => {
      if (session.viewer) { session.viewer.mode = 'height'; session.viewer.hMin = 0; session.viewer.hMax = 16; session.viewer.frameCloud(); }
      toast('已切换到按归一化高度着色 (蓝→绿→黄→红)');
    });
  };
  const countGround = () => {
    const a = session.arrays; if (!a) return 0;
    let n = 0; for (let i = 0; i < a.n; i++) if (a.cls[i] === 0) n++;
    return n;
  };
  const hRange = () => {
    const a = session.arrays; if (!a) return { min: 0, max: 16 };
    let mn = Infinity, mx = -Infinity;
    for (let i = 0; i < a.n; i += 17) { if (a.h[i] < mn) mn = a.h[i]; if (a.h[i] > mx) mx = a.h[i]; }
    return { min: mn, max: mx };
  };
  render();
  return () => {};
}

// ================= 4. 单木分割 =================

function mountSegment(root: HTMLElement, bridge: Bridge): () => void {
  const prog = progressBlock();
  let selectedId: number | null = null;
  const checked = new Set<number>();
  let boxArmed = false;

  const render = () => {
    if (guardNoCloud(root, bridge)) return;
    const c = session.cloud!;
    const trees = session.trees;
    const acc = session.accuracy;
    root.innerHTML = `
      <div class="page-head">
        <h2>🌳 单木分割</h2>
        <p>在 1.18–1.42m 胸高带做 DBSCAN 聚类 + RANSAC 圆拟合定位树干, 再按冠剖面包络把全部点分配到单木; 每棵树独立颜色, 支持手动合并与框选拆分。</p>
      </div>
      <div class="card">
        <div class="card-title">自动分割参数</div>
        <div class="field-row">
          <div class="field"><label>胸高带下限 (m)</label><input type="number" id="s-bl" value="1.18" step="0.02" min="0.8" max="1.6"/></div>
          <div class="field"><label>胸高带上限 (m)</label><input type="number" id="s-bh" value="1.42" step="0.02" min="1.0" max="1.8"/></div>
        </div>
        <div class="field"><label>DBSCAN 邻域 eps</label>
          <div class="range-row"><input type="range" id="s-eps" min="0.05" max="0.16" step="0.01" value="0.09"/><span class="range-val" id="s-eps-v">0.09</span></div>
        </div>
        <button class="btn btn-primary btn-block" id="s-run" ${c.groundFiltered ? '' : 'disabled'}>${trees.length ? '重新自动分割' : '▶ 运行单木分割'}</button>
        ${!c.groundFiltered ? '<div class="hint-line mt-8" style="color:var(--warn)">请先在「地面滤波」页完成滤波</div>' : ''}
        <div id="prog-slot"></div>
      </div>
      ${acc ? `
      <div class="gate ${acc.dbhGatePass ? '' : 'fail'}">
        <div class="gate-icon">${acc.dbhGatePass ? '🎯' : '⚠️'}</div>
        <div class="gate-main">
          <div class="gate-title">胸径真值校验: 最大误差 ${acc.dbhMaxErrorCm.toFixed(3)} cm ${acc.dbhGatePass ? '· 满足 &lt;1cm 硬指标' : '· 未达标'}</div>
          <div class="gate-sub">检出 ${acc.detectedCount}/${acc.truthCount} · 匹配 ${acc.matchedCount} · 平均绝对误差 ${acc.dbhMeanErrorCm.toFixed(3)} cm · RMSE ${(acc.dbhRmseM * 100).toFixed(3)} cm</div>
        </div>
      </div>` : ''}
      ${trees.length ? `
      <div class="card">
        <div class="card-title">手动纠错 <span class="tag">${trees.length} 株</span></div>
        <div class="btn-row mb-?">
          <button class="btn btn-cyan btn-sm" id="s-pick">🖱️ 点选树木</button>
          <button class="btn btn-warn btn-sm" id="s-box">▱ 框选拆分</button>
          <button class="btn btn-danger btn-sm" id="s-merge" disabled>合并勾选 (<span id="merge-n">0</span>)</button>
        </div>
        <div class="hint-line mt-8">勾选列表中多棵树后点「合并勾选」(保留最小编号); 「框选拆分」后在 3D 视图拖出矩形框住误并的树; 点选/点列表可聚焦。</div>
      </div>
      <div class="card">
        <div class="card-title">单木列表 <span class="tag">勾选可合并</span></div>
        <div class="table-wrap" style="max-height:520px">
          <table class="data">
            <thead><tr><th style="width:30px"></th><th>树号</th><th>胸径cm</th><th>树高m</th><th>冠幅m</th><th>点数</th></tr></thead>
            <tbody>
              ${[...trees].sort((a, b) => a.id - b.id).map((t) => `
                <tr data-id="${t.id}" class="${t.id === selectedId ? 'sel' : ''}">
                  <td><input type="checkbox" class="merge-check" data-id="${t.id}" ${checked.has(t.id) ? 'checked' : ''}/></td>
                  <td class="name-cell"><span class="swatch" style="background:${cssColor(t.id)}"></span>${t.label}</td>
                  <td>${(t.dbh * 100).toFixed(1)}</td>
                  <td>${t.height.toFixed(2)}</td>
                  <td>${t.crownWidth.toFixed(2)}</td>
                  <td>${fmtN(t.pointCount)}</td>
                </tr>`).join('')}
            </tbody>
          </table>
        </div>
      </div>` : `<div class="card"><div class="empty-note">分割结果将在这里列出, 每棵树一种颜色并同步到 3D 视图。</div></div>`}`;

    root.querySelector('#prog-slot')!.appendChild(prog.el);
    const eps = root.querySelector('#s-eps') as HTMLInputElement;
    eps.addEventListener('input', () => { (root.querySelector('#s-eps-v') as HTMLElement).textContent = Number(eps.value).toFixed(2); });

    root.querySelector('#s-run')!.addEventListener('click', async () => {
      prog.update('segment', 1, 100, '树干检测中…');
      try {
        const r = await session.runSegmentation({
          bandLow: Number((root.querySelector('#s-bl') as HTMLInputElement).value),
          bandHigh: Number((root.querySelector('#s-bh') as HTMLInputElement).value),
          eps: Number(eps.value),
        }, (p, d, t, m) => prog.update(p, d, t, m));
        prog.update('done', 100, 100, `分割完成 ${r.count} 株`);
        toast(`自动分割完成: ${r.count} 株`);
        checked.clear(); selectedId = null;
        render();
      } catch (e) { toast((e as Error).message, 'error', 6000); }
    });

    // 勾选合并
    root.querySelectorAll('.merge-check').forEach((cb) => {
      cb.addEventListener('change', () => {
        const id = Number((cb as HTMLInputElement).dataset.id);
        if ((cb as HTMLInputElement).checked) checked.add(id); else checked.delete(id);
        const btn = root.querySelector('#s-merge') as HTMLButtonElement;
        const n = root.querySelector('#merge-n')!;
        n.textContent = String(checked.size);
        btn.disabled = checked.size < 2;
      });
    });
    root.querySelector('#s-merge')?.addEventListener('click', async () => {
      const ids = [...checked].sort((a, b) => a - b);
      if (ids.length < 2) return;
      const keep = ids[0];
      const ok = await confirmModal('合并单木', `将把 ${ids.map((i) => `T${String(i).padStart(3, '0')}`).join('、')} 合并为 <b>T${String(keep).padStart(3, '0')}</b>, 并重新计算测树因子。`, '确认合并');
      if (!ok) return;
      try {
        await session.merge(keep, ids.slice(1));
        toast(`已合并为 T${String(keep).padStart(3, '0')}`);
        checked.clear(); selectedId = keep;
        render();
      } catch (e) { toast((e as Error).message, 'error'); }
    });

    // 行点击 -> 聚焦 + 选中
    root.querySelectorAll('tbody tr').forEach((tr) => {
      tr.addEventListener('click', (e) => {
        if ((e.target as HTMLElement).tagName === 'INPUT') return;
        const id = Number((tr as HTMLElement).dataset.id);
        selectedId = id;
        const t = session.trees.find((x) => x.id === id);
        if (t && session.viewer) session.viewer.focusTree(t.x, t.y, t.groundZ, 8);
        render();
      });
    });

    // 点选模式
    root.querySelector('#s-pick')?.addEventListener('click', () => {
      bridge.setPickHandler((id) => {
        if (id == null) return;
        selectedId = id;
        const t = session.trees.find((x) => x.id === id);
        if (t && session.viewer) session.viewer.focusTree(t.x, t.y, t.groundZ, 8);
        toast(`选中 ${t?.label ?? `#${id}`} · 胸径 ${t ? (t.dbh * 100).toFixed(1) : '?'} cm`);
        render();
      });
      toast('点选模式: 在 3D 视图中点击任意树', 'info');
    });

    // 框选拆分
    const boxBtn = root.querySelector('#s-box') as HTMLButtonElement | null;
    boxBtn?.addEventListener('click', () => {
      boxArmed = !boxArmed;
      if (boxArmed) {
        boxBtn.classList.add('btn-warn');
        boxBtn.textContent = '▱ 框选模式中… 在视图拖框 (点此取消)';
        bridge.setBoxMode(true, async (rect: BoxRect) => {
          try {
            const r = await session.splitByScreenRect(rect, selectedId ?? undefined);
            toast(`拆分完成: 新树 ${r.newRecord.label}`);
            selectedId = r.newRecord.id;
          } catch (e) { toast((e as Error).message, 'error', 5000); }
          boxArmed = false;
          render();
        });
        toast('框选拆分: 在 3D 视图按住左键拖出矩形, 框住误并的树 (含胸高部位)', 'info', 5200);
      } else {
        bridge.setBoxMode(false);
        bridge.setPickHandler(null);
        render();
      }
    });
  };

  render();
  return () => { bridge.setPickHandler(null); bridge.setBoxMode(false); };
}

// ================= 5. 测树因子 =================

function mountMeasure(root: HTMLElement, bridge: Bridge): () => void {
  let selectedId: number | null = null;
  const render = () => {
    if (guardNoCloud(root, bridge, '还没有分割结果')) return;
    const trees = session.trees;
    if (!trees.length) {
      root.innerHTML = `<div class="page-head"><h2>📐 测树因子</h2></div>
        <div class="card"><div class="empty-note"><span class="big">📏</span>请先在「单木分割」页运行自动分割。
        <div class="mt-16"><button class="btn btn-primary" id="go-seg">去分割 →</button></div></div></div>`;
      root.querySelector('#go-seg')!.addEventListener('click', () => bridge.go('segment'));
      return;
    }
    if (selectedId == null || !trees.some((t) => t.id === selectedId)) selectedId = trees[0].id;
    const t = trees.find((x) => x.id === selectedId)!;
    const st = session.stats;
    const acc = session.accuracy;
    const sorted = [...trees].sort((a, b) => a.id - b.id);
    root.innerHTML = `
      <div class="page-head">
        <h2>📐 测树因子与胸径拟合</h2>
        <p>每棵树计算胸径 (1.3m 胸高截面 RANSAC+最小二乘圆拟合)、树高 (轴心紧柱上包络)、冠幅 (凸包宽度) 与蓄积 (实验形数法)。</p>
      </div>
      ${acc ? `<div class="gate ${acc.dbhGatePass ? '' : 'fail'}">
        <div class="gate-icon">${acc.dbhGatePass ? '🎯' : '⚠️'}</div>
        <div class="gate-main">
          <div class="gate-title">胸径精度 (对比生成真值)</div>
          <div class="gate-sub">最大误差 <b>${acc.dbhMaxErrorCm.toFixed(3)} cm</b> (硬指标 &lt;1cm) · 平均 ${acc.dbhMeanErrorCm.toFixed(3)} cm · RMSE ${(acc.dbhRmseM * 100).toFixed(3)} cm · 匹配 ${acc.matchedCount}/${acc.truthCount}</div>
        </div>
      </div>` : ''}
      <div class="card">
        <div class="card-title">样地统计 <span class="tag">${session.currentPlot?.code ?? ''} · ${session.currentPlot?.areaM2 ?? 400} m²</span></div>
        <div class="stat-grid">
          <div class="stat accent"><div class="k">株数</div><div class="v">${st?.treeCount ?? trees.length}<small>株</small></div></div>
          <div class="stat cyan"><div class="k">平均胸径</div><div class="v">${(st?.meanDbhCm ?? 0).toFixed(2)}<small>cm</small></div></div>
          <div class="stat"><div class="k">平均树高</div><div class="v">${(st?.meanHeight ?? 0).toFixed(2)}<small>m</small></div></div>
          <div class="stat warn"><div class="k">总蓄积</div><div class="v">${(st?.totalVolume ?? 0).toFixed(2)}<small>m³</small></div></div>
          <div class="stat"><div class="k">每公顷蓄积</div><div class="v">${(st?.volumePerHa ?? 0).toFixed(1)}<small>m³/ha</small></div></div>
          <div class="stat"><div class="k">总断面积</div><div class="v">${(st?.totalBasalArea ?? 0).toFixed(3)}<small>m²</small></div></div>
        </div>
      </div>
      <div class="card">
        <div class="card-title">单木明细 <span class="spacer"></span><span class="tag">点击行查看拟合圆</span></div>
        <div class="table-wrap" style="max-height:300px">
          <table class="data">
            <thead><tr><th>树号</th><th>胸径cm</th><th>树高m</th><th>冠幅m</th><th>蓄积m³</th><th>拟合RMSE</th>${acc ? '<th>真值误差mm</th>' : ''}</tr></thead>
            <tbody>
              ${sorted.map((x) => {
                const row = acc?.rows.find((r) => r.treeId === x.id);
                const errMm = row ? (row.dbhErrorCm * 10).toFixed(2) : x.dbhError !== undefined ? (x.dbhError * 1000).toFixed(2) : '—';
                const errCls = row && Math.abs(row.dbhErrorCm) < 0.1 ? 'style="color:var(--accent)"' : '';
                return `<tr data-id="${x.id}" class="${x.id === selectedId ? 'sel' : ''}">
                  <td class="name-cell"><span class="swatch" style="background:${cssColor(x.id)}"></span>${x.label}</td>
                  <td>${(x.dbh * 100).toFixed(2)}</td>
                  <td>${x.height.toFixed(2)}</td>
                  <td>${x.crownWidth.toFixed(2)}</td>
                  <td>${x.volume.toFixed(3)}</td>
                  <td>${(x.fitRmse * 1000).toFixed(1)} mm</td>
                  ${acc ? `<td ${errCls}>${errMm}</td>` : ''}
                </tr>`;
              }).join('')}
            </tbody>
          </table>
        </div>
      </div>
      <div class="card">
        <div class="card-title">${t.label} · 胸高截面拟合圆 <span class="tag">D = ${(t.dbh * 100).toFixed(2)} cm</span></div>
        <div class="chart-wrap"><canvas id="section-chart"></canvas></div>
        <div class="chart-legend">
          <span><i style="background:${cssColor(t.id)}"></i>圆内点 (拟合内点 ${t.fitInliers})</span>
          <span><i style="background:rgba(148,163,184,.55)"></i>剔除点</span>
          <span><i style="background:#fbbf24"></i>拟合圆/直径</span>
        </div>
        <div class="stat-grid mt-12">
          <div class="stat"><div class="k">拟合半径</div><div class="v" style="font-size:17px">${(t.radius * 100).toFixed(2)}<small>cm</small></div></div>
          <div class="stat"><div class="k">切片点数</div><div class="v" style="font-size:17px">${t.slicePoints}</div></div>
          <div class="stat"><div class="k">树高</div><div class="v" style="font-size:17px">${t.height.toFixed(2)}<small>m</small></div></div>
          <div class="stat"><div class="k">冠幅 / 冠面积</div><div class="v" style="font-size:17px">${t.crownWidth.toFixed(2)}<small>m / ${t.crownArea.toFixed(1)}m²</small></div></div>
        </div>
        <div class="field mt-12"><label>拟合稳健阈值 (mm, 越小越严格)</label>
          <div class="range-row"><input type="range" id="fit-thr" min="6" max="30" step="1" value="${Math.round((t.fitRmse || 0.004) * 1000 * 2.4)}"/><span class="range-val" id="fit-thr-v">${Math.max(6, Math.min(30, Math.round((t.fitRmse || 0.004) * 1000 * 2.4)))} mm</span></div>
        </div>
        <div class="btn-row">
          <button class="btn btn-primary btn-sm" id="fit-refit">🔄 重新拟合该树</button>
          <button class="btn btn-sm" id="fit-focus">🎥 3D 聚焦</button>
          <button class="btn btn-sm" id="fit-export">💾 导出该树 LAS</button>
        </div>
      </div>`;

    const canvas = root.querySelector('#section-chart') as HTMLCanvasElement;
    requestAnimationFrame(() => renderSectionChart(canvas, t));

    root.querySelectorAll('tbody tr').forEach((tr) => {
      tr.addEventListener('click', () => { selectedId = Number((tr as HTMLElement).dataset.id); render(); });
    });
    const thr = root.querySelector('#fit-thr') as HTMLInputElement;
    thr.addEventListener('input', () => { (root.querySelector('#fit-thr-v') as HTMLElement).textContent = `${thr.value} mm`; });
    root.querySelector('#fit-refit')!.addEventListener('click', async () => {
      const threshold = Number(thr.value) / 1000;
      toast('正在重新拟合…', 'info');
      const rec = await session.refitTree(t.id, { threshold });
      if (rec) { toast(`${rec.label} 重新拟合: D=${(rec.dbh * 100).toFixed(2)} cm, RMSE ${(rec.fitRmse * 1000).toFixed(2)} mm`); render(); }
    });
    root.querySelector('#fit-focus')!.addEventListener('click', () => {
      session.viewer?.focusTree(t.x, t.y, t.groundZ, 8);
      if (session.viewer) session.viewer.mode = 'tree';
      toast(`已聚焦 ${t.label}`);
    });
    root.querySelector('#fit-export')!.addEventListener('click', () => {
      try {
        const { arrays } = session.exportContext();
        const indices: number[] = [];
        for (let i = 0; i < arrays.n; i++) if (arrays.tree[i] === t.id) indices.push(i);
        const buf = encodeLas(arrays, { pointIndices: indices, software: `LinYun-${t.label}` });
        downloadBytes(buf, `${t.label}_D${(t.dbh * 100).toFixed(1)}cm.las`, 'application/octet-stream');
        toast(`已导出 ${t.label} 点云 LAS (${fmtN(indices.length)} 点)`);
      } catch (e) { toast((e as Error).message, 'error'); }
    });
  };
  render();
  return () => {};
}

// ================= 6. 成果导出 =================

function mountExport(root: HTMLElement, bridge: Bridge): () => void {
  const render = () => {
    if (guardNoCloud(root, bridge, '还没有可导出的成果')) return;
    const { trees, cloud, plot } = session.exportContext();
    const csv = treesToCsv(trees, { code: plot?.code, areaM2: plot?.areaM2, forestType: plot ? FOREST_TYPE_LABEL[plot.forestType] : '' });
    root.innerHTML = `
      <div class="page-head">
        <h2>📤 成果导出</h2>
        <p>导出单木因子表 (CSV, Excel 可直接打开)、每棵树的点云 LAS 打包 ZIP、样地统计/精度报告 JSON, 以及整块点云 LAS。</p>
      </div>
      <div class="card">
        <div class="card-title">导出选项 <span class="tag">${trees.length} 株树 · ${fmtN(cloud.pointCount)} 点</span></div>
        <div class="btn-row">
          <button class="btn btn-primary" id="ex-csv">📊 导出单木表 CSV</button>
          <button class="btn btn-cyan" id="ex-zip">🗜️ 导出每棵树点云 ZIP (${trees.length} 个 LAS)</button>
          <button class="btn" id="ex-json">📄 导出统计/精度报告 JSON</button>
          <button class="btn" id="ex-las">☁️ 导出整块点云 LAS</button>
        </div>
        <div class="hint-line mt-12">CSV 含胸径/树高/冠幅/冠面积/蓄积/拟合 RMSE/点数及真值误差列 (若为内置测试云)。ZIP 为无压缩 store 格式, 内含每树独立 LAS 1.2 文件。</div>
      </div>
      <div class="card">
        <div class="card-title">单木表预览 (前 8 行)</div>
        <div class="table-wrap" style="max-height:360px"><pre style="margin:0;padding:10px;font-family:var(--mono);font-size:11px;color:var(--fg-dim);white-space:pre;overflow:auto">${escapeHtml(csv.split('\r\n').slice(0, 9).join('\r\n'))}</pre></div>
      </div>
      <div class="card">
        <div class="card-title">导出说明</div>
        <div class="kv-list">
          <dt>单木表</dt><dd>单木因子表_${plot?.code ?? 'plot'}.csv (UTF-8 BOM)</dd>
          <dt>单木点云</dt><dd>单木点云_${plot?.code ?? 'plot'}.zip → T001_Dxx.xcm.las …</dd>
          <dt>报告</dt><dd>样地报告_${plot?.code ?? 'plot'}.json (含统计与胸径精度)</dd>
          <dt>整云</dt><dd>${cloud.name.replace(/[\\/:*?"<>|]/g, '_')}.las (LAS 1.2, 毫米量化)</dd>
        </div>
      </div>`;

    root.querySelector('#ex-csv')!.addEventListener('click', () => {
      downloadText(csv, `单木因子表_${plot?.code ?? 'plot'}.csv`);
      toast('单木表 CSV 已导出');
    });
    root.querySelector('#ex-zip')!.addEventListener('click', () => {
      try {
        toast('正在打包每棵树点云…', 'info', 2000);
        const zip = buildTreeLasZip(session.arrays!, trees);
        downloadBytes(zip, `单木点云_${plot?.code ?? 'plot'}.zip`, 'application/zip');
        toast(`ZIP 已导出: ${trees.length} 个单木 LAS`);
      } catch (e) { toast((e as Error).message, 'error', 6000); }
    });
    root.querySelector('#ex-json')!.addEventListener('click', () => {
      const report = buildReportJson({
        plotCode: plot?.code ?? '', forestType: plot ? FOREST_TYPE_LABEL[plot.forestType] : '',
        areaM2: plot?.areaM2 ?? 0, cloudName: cloud.name, pointCount: cloud.pointCount,
        trees, stats: session.stats ?? {}, accuracy: session.accuracy ?? undefined,
      });
      downloadText(report, `样地报告_${plot?.code ?? 'plot'}.json`, 'application/json;charset=utf-8');
      toast('报告 JSON 已导出');
    });
    root.querySelector('#ex-las')!.addEventListener('click', () => {
      try {
        toast('正在编码整块 LAS (大文件请稍候)…', 'info', 3000);
        const buf = encodeLas(session.arrays!);
        downloadBytes(buf, `${cloud.name.replace(/[\\/:*?"<>|]/g, '_')}.las`, 'application/octet-stream');
        toast(`整块 LAS 已导出 (${(buf.byteLength / 1024 / 1024).toFixed(1)} MB)`);
      } catch (e) { toast((e as Error).message, 'error', 6000); }
    });
  };
  render();
  return () => {};
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function mountPage(route: Route, root: HTMLElement, bridge: Bridge): () => void {
  switch (route) {
    case 'plots': return mountPlots(root, bridge);
    case 'import': return mountImport(root, bridge);
    case 'ground': return mountGround(root, bridge);
    case 'segment': return mountSegment(root, bridge);
    case 'measure': return mountMeasure(root, bridge);
    case 'export': return mountExport(root, bridge);
    default: return mountPlots(root, bridge);
  }
}
