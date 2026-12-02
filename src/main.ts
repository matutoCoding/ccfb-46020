import './styles.css';
import { Viewer, type BoxRect } from './render/viewer';
import { session } from './app/session';
import { mountPage, type Bridge, type Route } from './ui/pages';
import { installApi } from './app/api';
import { treeColor } from './core/geometry';

const ROUTES: Route[] = ['plots', 'import', 'ground', 'segment', 'measure', 'export'];
const NAV_ITEMS: { r: Route; no: string; label: string; icon: string }[] = [
  { r: 'plots', no: '1', label: '样地', icon: '🗺️' },
  { r: 'import', no: '2', label: '点云导入', icon: '📥' },
  { r: 'ground', no: '3', label: '地面滤波', icon: '⛰️' },
  { r: 'segment', no: '4', label: '单木分割', icon: '🌳' },
  { r: 'measure', no: '5', label: '测树因子', icon: '📐' },
  { r: 'export', no: '6', label: '成果导出', icon: '📤' },
];

const app = document.getElementById('app')!;
app.innerHTML = `
  <div class="shell">
    <header class="topbar">
      <div class="brand">
        <div class="brand-logo">林</div>
        <div>
          <div class="brand-title">林云测树</div>
          <div class="brand-sub">FOREST PLOT LiDAR · 单木分割与测树</div>
        </div>
      </div>
      <nav class="nav" id="nav">
        ${NAV_ITEMS.map((n) => `<a href="#/${n.r}" data-route="${n.r}"><span class="step-no">${n.no}</span>${n.icon} ${n.label}</a>`).join('')}
      </nav>
      <div class="top-right">
        <div class="plot-chip" id="plot-chip"><span class="dot"></span><span id="plot-chip-text">未选择样地</span></div>
        <div class="fps-badge" id="fps-badge">-- FPS</div>
      </div>
    </header>
    <div class="workspace">
      <aside class="side" id="side"></aside>
      <main class="stage" id="stage">
        <canvas id="viewer-canvas"></canvas>
        <div id="label-layer"></div>
        <div id="box-overlay"></div>

        <div class="hud hud-tl">
          <div class="seg" id="mode-seg">
            <button data-mode="height" class="active">高度着色</button>
            <button data-mode="class">分类着色</button>
            <button data-mode="tree">单木颜色</button>
          </div>
          <div class="hud-card">
            <span>点大小</span>
            <input type="range" id="point-size" min="1" max="4" step="0.1" value="2"/>
          </div>
        </div>
        <div class="hud hud-tr">
          <div class="hud-card">
            <label><input type="checkbox" id="tg-ground" checked/> 地面模型</label>
            <label><input type="checkbox" id="tg-wire"/> 线框</label>
            <label><input type="checkbox" id="tg-labels" checked/> 树标签</label>
          </div>
          <button class="hud-btn" id="btn-reset-view" title="重置视角">🎥 重置视角</button>
        </div>
        <div class="hint" id="stage-hint">左键旋转 · 右键/Shift+左键平移 · 滚轮缩放 · 单击树木点选</div>
        <div class="stage-empty" id="stage-empty">
          <div class="box">
            <div class="icon">🌲</div>
            <h3>林业样地点云三维视图</h3>
            <p>在左侧创建样地并导入 LAS, 或一键生成 80 株测试样地</p>
          </div>
        </div>
      </main>
    </div>
  </div>
  <div id="toast-layer"></div>
`;

const side = document.getElementById('side')!;
const canvas = document.getElementById('viewer-canvas') as HTMLCanvasElement;
const fpsBadge = document.getElementById('fps-badge')!;
const plotChipText = document.getElementById('plot-chip-text')!;
const labelLayer = document.getElementById('label-layer')!;
const boxOverlay = document.getElementById('box-overlay')!;
const stageEmpty = document.getElementById('stage-empty')!;

const viewer = new Viewer(canvas);
session.attachViewer(viewer);

// ---------- HUD 交互 ----------
document.querySelectorAll<HTMLButtonElement>('#mode-seg button').forEach((b) => {
  b.addEventListener('click', () => {
    document.querySelectorAll('#mode-seg button').forEach((x) => x.classList.remove('active'));
    b.classList.add('active');
    viewer.mode = b.dataset.mode as 'height' | 'class' | 'tree';
  });
});
(document.getElementById('point-size') as HTMLInputElement).addEventListener('input', (e) => {
  viewer.pointSize = Number((e.target as HTMLInputElement).value);
});
(document.getElementById('tg-ground') as HTMLInputElement).addEventListener('change', (e) => { viewer.showGround = (e.target as HTMLInputElement).checked; });
(document.getElementById('tg-wire') as HTMLInputElement).addEventListener('change', (e) => { viewer.showWire = (e.target as HTMLInputElement).checked; });
let labelsEnabled = true;
(document.getElementById('tg-labels') as HTMLInputElement).addEventListener('change', (e) => {
  labelsEnabled = (e.target as HTMLInputElement).checked;
  if (!labelsEnabled) labelLayer.innerHTML = '';
});
document.getElementById('btn-reset-view')!.addEventListener('click', () => viewer.frameCloud());
viewer.onFps = (fps) => {
  fpsBadge.textContent = `${fps} FPS`;
  fpsBadge.className = 'fps-badge' + (fps < 24 ? ' bad' : fps < 45 ? ' low' : '');
};

// ---------- 树标签 (每帧投影) ----------
const labelEls = new Map<number, HTMLDivElement>();
let lastLabelSig = '';
viewer.onFrame = (_vp, _w, _h) => {
  const route = currentRoute();
  const showLabels = labelsEnabled && (route === 'segment' || route === 'measure') && session.trees.length > 0;
  stageEmpty.style.display = session.cloud ? 'none' : 'grid';
  if (!showLabels) {
    if (labelLayer.children.length) labelLayer.innerHTML = '';
    labelEls.clear();
    return;
  }
  const sig = session.trees.map((t) => `${t.id}:${t.label}:${(t.dbh * 100).toFixed(0)}`).join('|');
  if (sig !== lastLabelSig) {
    lastLabelSig = sig;
    labelLayer.innerHTML = '';
    labelEls.clear();
    for (const t of session.trees) {
      const el = document.createElement('div');
      el.className = 'tree-label';
      const [r, g, b] = treeColor(t.id);
      el.innerHTML = `<span class="sw" style="background:rgb(${Math.round(r * 255)},${Math.round(g * 255)},${Math.round(b * 255)})"></span>${t.label} ${(t.dbh * 100).toFixed(0)}cm`;
      labelLayer.appendChild(el);
      labelEls.set(t.id, el);
    }
  }
  const rect = canvas.getBoundingClientRect();
  for (const t of session.trees) {
    const el = labelEls.get(t.id);
    if (!el) continue;
    const p = viewer.project(t.x, t.y, t.groundZ + t.height * 0.92);
    if (!p) { el.style.display = 'none'; continue; }
    el.style.display = 'flex';
    el.style.left = `${p[0]}px`;
    el.style.top = `${p[1]}px`;
    el.classList.toggle('sel', false);
  }
  void rect;
};

// ---------- 框选覆盖层 + 桥接 ----------
let boxComplete: ((r: BoxRect) => void) | null = null;
session.ui.onBoxRect = (r, active) => {
  if (active && r) {
    const x = Math.min(r.x0, r.x1), y = Math.min(r.y0, r.y1);
    const w = Math.abs(r.x1 - r.x0), h = Math.abs(r.y1 - r.y0);
    boxOverlay.style.display = 'block';
    boxOverlay.style.left = `${x}px`;
    boxOverlay.style.top = `${y}px`;
    boxOverlay.style.width = `${w}px`;
    boxOverlay.style.height = `${h}px`;
  } else {
    boxOverlay.style.display = 'none';
    if (r && boxComplete) { const cb = boxComplete; boxComplete = null; cb(r); }
  }
};

// ---------- 路由 + 页面桥 ----------
let cleanup: (() => void) | null = null;
function currentRoute(): Route {
  const h = (location.hash || '').replace(/^#\/?/, '');
  return (ROUTES.includes(h as Route) ? h : 'plots') as Route;
}
const bridge: Bridge = {
  go(r) { location.hash = `#/${r}`; },
  setPickHandler(fn) { session.ui.onPickTree = fn ?? undefined; },
  setBoxMode(on, complete) {
    viewer.boxSelectMode = on;
    canvas.classList.toggle('box-mode', on);
    boxComplete = on ? (complete ?? null) : null;
    if (!on) boxOverlay.style.display = 'none';
  },
};

function updatePlotChip() {
  const p = session.currentPlot;
  plotChipText.textContent = p ? `${p.code} · ${p.areaM2}m²` : '未选择样地';
}
session.subscribe(updatePlotChip);

function route() {
  const r = currentRoute();
  document.querySelectorAll<HTMLAnchorElement>('#nav a').forEach((a) => {
    a.classList.toggle('active', a.dataset.route === r);
  });
  cleanup?.();
  cleanup = null;
  session.ui.onPickTree = undefined;
  bridge.setBoxMode(false);
  side.scrollTop = 0;
  cleanup = mountPage(r, side, bridge);
}
window.addEventListener('hashchange', route);

// ---------- 启动 ----------
installApi({ viewer });
session.init().then(() => {
  updatePlotChip();
  route();
  // 若上次有云, 视图模式跟随分割状态
  if (session.cloud?.segmented && session.trees.length) viewer.mode = 'tree';
}).catch((e) => {
  side.innerHTML = `<div class="card"><div class="empty-note">初始化失败: ${e.message}<br/>请使用现代浏览器 (支持 WebGL2 与 IndexedDB)。</div></div>`;
  route();
});
