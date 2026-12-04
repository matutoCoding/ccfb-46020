// 应用入口：外壳布局 + Hash 路由 + 持久 Viewer 挂载 + 状态 HUD

import './styles.css';
import { app } from './ui/state';
import { h, icon } from './ui/dom';
import { PointViewer } from './render/viewer';
import { mountPlotsPage } from './ui/pages/plots';
import { mountImportPage } from './ui/pages/import';
import { mountGroundPage } from './ui/pages/ground';
import { mountSegmentPage } from './ui/pages/segment';
import { mountTreesPage } from './ui/pages/trees';
import { mountExportPage } from './ui/pages/export';

interface RouteDef { hash: string; label: string; icon: string; mount: (ctx: PageCtx) => () => void; }
interface PageCtx { panel: HTMLElement; setHint: (s: string) => void; }

const ROUTES: RouteDef[] = [
  { hash: '#/plots', label: '样地管理', icon: 'plots', mount: mountPlotsPage },
  { hash: '#/import', label: '点云导入', icon: 'import', mount: mountImportPage },
  { hash: '#/ground', label: '地面滤波', icon: 'ground', mount: mountGroundPage },
  { hash: '#/segment', label: '单木分割', icon: 'segment', mount: mountSegmentPage },
  { hash: '#/trees', label: '测树因子', icon: 'trees', mount: mountTreesPage },
  { hash: '#/export', label: '成果导出', icon: 'export', mount: mountExportPage },
];

const appRoot = document.getElementById('app')!;

// ---------- 外壳 ----------
const navHost = h('nav', { class: 'nav' });
for (const r of ROUTES) {
  const btn = h('a', {
    class: 'nav-item', href: r.hash, dataset: { hash: r.hash },
  }, icon(r.icon, 19), h('span', null, r.label));
  navHost.appendChild(btn);
}

const hud = h('div', { class: 'stage-hud', id: 'stage-hud' }, '初始化 WebGL2…');
const hint = h('div', { class: 'stage-hint', id: 'stage-hint' });

const emptyOverlay = h('div', { class: 'stage-empty', id: 'stage-empty' },
  h('div', { class: 'empty-card' },
    h('div', { class: 'empty-logo' }, icon('trees', 40)),
    h('h2', null, '林业样地点云单木分割系统'),
    h('p', null, 'TypeScript + WebGL2 · 分块点云加载 · IndexedDB 存储'),
    h('p', { class: 'empty-sub' }, '建议先载入内置 20m×20m / 80 株测试样地，胸径拟合实测最大误差 0.13 cm'),
    h('div', { class: 'btn-row', style: { justifyContent: 'center' } },
      h('button', {
        class: 'btn btn-primary',
        onClick: async (e: Event) => {
          const btn = e.currentTarget as HTMLButtonElement; btn.disabled = true; btn.textContent = '加载中…';
          try { await app.loadBuiltinSample(); location.hash = '#/import'; }
          catch (err) { alert(err instanceof Error ? err.message : String(err)); btn.disabled = false; btn.textContent = '一键载入测试样地'; }
        },
      }, icon('bolt', 16), '一键载入测试样地'),
      h('button', { class: 'btn btn-ghost', onClick: () => { location.hash = '#/plots'; } }, '管理样地'),
    ),
  ),
);

const canvas = h('canvas', { id: 'gl-canvas' }) as HTMLCanvasElement;
const stage = h('section', { class: 'stage', id: 'stage' }, canvas, hud, hint, emptyOverlay);
const panel = h('aside', { class: 'panel', id: 'panel' });

const shell = h('div', { class: 'shell' },
  h('aside', { class: 'sidebar' },
    h('div', { class: 'brand' },
      h('div', { class: 'brand-mark' }, icon('trees', 22)),
      h('div', { class: 'brand-text' },
        h('strong', null, '林点云'),
        h('span', null, 'ForestPlot TS'),
      ),
    ),
    navHost,
    h('div', { class: 'sidebar-foot' },
      h('div', { class: 'dot-live' }),
      'WebGL2 · Worker · IndexedDB',
    ),
  ),
  h('main', { class: 'workspace' }, stage, panel),
);
appRoot.appendChild(shell);

// ---------- Viewer ----------
let viewer: PointViewer | null = null;
try {
  viewer = new PointViewer(canvas);
  app.viewer = viewer;
  viewer.onClickRay = (ray) => app.handleViewerClick(ray);
  viewer.onStats = (s) => {
    hud.innerHTML = '';
    hud.appendChild(h('span', { class: 'hud-fps' }, `${s.fps} FPS`));
    hud.appendChild(h('span', null, `绘制 ${s.drawnPoints.toLocaleString()} / ${s.totalPoints.toLocaleString()} 点`));
    hud.appendChild(h('span', null, `块 ${s.visibleChunks}/${s.totalChunks}`));
    hud.appendChild(h('span', null, `DPR ${s.dpr.toFixed(2)}`));
  };
} catch (e) {
  hud.textContent = 'WebGL2 初始化失败：' + (e instanceof Error ? e.message : String(e));
}

// ---------- 空状态联动 ----------
function updateEmpty() {
  emptyOverlay.style.display = app.cloud ? 'none' : 'flex';
}
app.subscribe(updateEmpty);
updateEmpty();

// ---------- 路由 ----------
let cleanup: (() => void) | null = null;
function currentRoute(): RouteDef {
  const hash = location.hash || '#/plots';
  return ROUTES.find((r) => r.hash === hash) ?? ROUTES[0];
}

function renderRoute() {
  cleanup?.();
  cleanup = null;
  const route = currentRoute();
  for (const a of navHost.querySelectorAll<HTMLAnchorElement>('.nav-item')) {
    a.classList.toggle('active', a.dataset.hash === route.hash);
  }
  panel.innerHTML = '';
  hint.textContent = '';
  const ctx: PageCtx = { panel, setHint: (s: string) => { hint.textContent = s; } };
  try {
    cleanup = route.mount(ctx);
  } catch (e) {
    panel.appendChild(h('div', { class: 'card card-warn' }, `页面渲染失败：${e instanceof Error ? e.message : String(e)}`));
    console.error(e);
  }
}

window.addEventListener('hashchange', renderRoute);

// ---------- 启动 ----------
app.init().then(() => {
  renderRoute();
}).catch((e) => {
  panel.innerHTML = '';
  panel.appendChild(h('div', { class: 'card card-warn' }, `初始化 IndexedDB 失败：${String(e)}`));
  renderRoute();
});
