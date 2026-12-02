// 通用 UI 组件: toast / modal / 胸高截面拟合圆图

import { session } from '../app/session';
import { fitTreeDbh } from '../core/measure';
import { treeColor } from '../core/geometry';
import type { TreeRecord } from '../core/types';

export function toast(message: string, type: 'ok' | 'error' | 'warn' | 'info' = 'ok', ms = 3600): void {
  let layer = document.getElementById('toast-layer');
  if (!layer) {
    layer = document.createElement('div');
    layer.id = 'toast-layer';
    document.body.appendChild(layer);
  }
  const el = document.createElement('div');
  el.className = `toast ${type === 'ok' ? '' : type}`;
  el.textContent = message;
  layer.appendChild(el);
  setTimeout(() => {
    el.style.transition = 'opacity .3s, transform .3s';
    el.style.opacity = '0';
    el.style.transform = 'translateX(24px)';
    setTimeout(() => el.remove(), 320);
  }, ms);
}

export function confirmModal(title: string, body: string, confirmText = '确认', danger = false): Promise<boolean> {
  return new Promise((resolve) => {
    const mask = document.createElement('div');
    mask.className = 'modal-mask';
    mask.innerHTML = `
      <div class="modal">
        <h3>${title}</h3>
        <p>${body}</p>
        <div class="modal-actions">
          <button class="btn" data-act="cancel">取消</button>
          <button class="btn ${danger ? 'btn-danger' : 'btn-primary'}" data-act="ok">${confirmText}</button>
        </div>
      </div>`;
    document.body.appendChild(mask);
    const close = (v: boolean) => { mask.remove(); resolve(v); };
    mask.querySelector('[data-act=cancel]')!.addEventListener('click', () => close(false));
    mask.querySelector('[data-act=ok]')!.addEventListener('click', () => close(true));
    mask.addEventListener('click', (e) => { if (e.target === mask) close(false); });
  });
}

/**
 * 胸高截面拟合圆图: 绘制该树胸高带 (默认 1.18~1.42m) 点云 XY 投影,
 * 内点/外点分色, 叠加 RANSAC+LS 拟合圆与圆心。
 */
export function renderSectionChart(canvas: HTMLCanvasElement, tree: TreeRecord, band?: { bandLow?: number; bandHigh?: number; threshold?: number }): void {
  const ctx2d = canvas.getContext('2d');
  if (!ctx2d) return;
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const cssW = canvas.clientWidth || 340;
  const cssH = canvas.clientHeight || 260;
  canvas.width = Math.round(cssW * dpr);
  canvas.height = Math.round(cssH * dpr);
  ctx2d.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx2d.clearRect(0, 0, cssW, cssH);
  ctx2d.fillStyle = '#0a0f18';
  ctx2d.fillRect(0, 0, cssW, cssH);

  const arrays = session.arrays;
  if (!arrays) return;
  const fitResult = fitTreeDbh(arrays, tree.id, band ?? { bandLow: 1.18, bandHigh: 1.42, threshold: 0.014 });
  if (!fitResult) {
    ctx2d.fillStyle = '#9aa7bd';
    ctx2d.font = '13px sans-serif';
    ctx2d.textAlign = 'center';
    ctx2d.fillText('胸高带点数不足, 无法拟合', cssW / 2, cssH / 2);
    return;
  }
  const { fit, indices } = fitResult;
  const inlierSet = new Set(fit.inliers);

  // 坐标范围: 以圆心为中心, 包含所有切片点与圆
  let maxR = fit.r * 1.6;
  for (const gi of indices) {
    maxR = Math.max(maxR, Math.hypot(arrays.x[gi] - fit.cx, arrays.y[gi] - fit.cy) * 1.15);
  }
  const pad = 16;
  const scale = Math.min(cssW, cssH) / 2 / maxR;
  const cx0 = cssW / 2;
  const cy0 = cssH / 2 - 6;
  const X = (x: number) => cx0 + (x - fit.cx) * scale;
  const Y = (y: number) => cy0 - (y - fit.cy) * scale;

  // 网格十字
  ctx2d.strokeStyle = 'rgba(255,255,255,.05)';
  ctx2d.lineWidth = 1;
  ctx2d.beginPath();
  ctx2d.moveTo(cx0, 8); ctx2d.lineTo(cx0, cssH - 8);
  ctx2d.moveTo(8, cy0); ctx2d.lineTo(cssW - 8, cy0);
  ctx2d.stroke();

  // 外点 (灰)
  ctx2d.fillStyle = 'rgba(148,163,184,.55)';
  for (let k = 0; k < indices.length; k++) {
    if (inlierSet.has(k)) continue;
    const gi = indices[k];
    ctx2d.fillRect(X(arrays.x[gi]) - 1, Y(arrays.y[gi]) - 1, 2, 2);
  }
  // 内点 (树色)
  const [cr, cg, cb] = treeColor(tree.id);
  ctx2d.fillStyle = `rgb(${Math.round(cr * 255)},${Math.round(cg * 255)},${Math.round(cb * 255)})`;
  for (const k of fit.inliers) {
    const gi = indices[k];
    ctx2d.fillRect(X(arrays.x[gi]) - 1.1, Y(arrays.y[gi]) - 1.1, 2.4, 2.4);
  }

  // 拟合圆
  ctx2d.strokeStyle = '#fbbf24';
  ctx2d.lineWidth = 2;
  ctx2d.beginPath();
  ctx2d.arc(X(fit.cx), Y(fit.cy), fit.r * scale, 0, Math.PI * 2);
  ctx2d.stroke();
  // 圆心
  ctx2d.fillStyle = '#fbbf24';
  ctx2d.beginPath();
  ctx2d.arc(cx0, cy0, 3, 0, Math.PI * 2);
  ctx2d.fill();
  // 直径线
  ctx2d.strokeStyle = 'rgba(251,191,36,.55)';
  ctx2d.lineWidth = 1;
  ctx2d.setLineDash([4, 3]);
  ctx2d.beginPath();
  ctx2d.moveTo(X(fit.cx - fit.r), Y(fit.cy));
  ctx2d.lineTo(X(fit.cx + fit.r), Y(fit.cy));
  ctx2d.stroke();
  ctx2d.setLineDash([]);

  // 标注
  ctx2d.fillStyle = '#fbbf24';
  ctx2d.font = 'bold 12px Consolas, monospace';
  ctx2d.textAlign = 'left';
  ctx2d.fillText(`D = ${(fit.r * 200).toFixed(2)} cm`, 10, 18);
  ctx2d.fillStyle = '#9aa7bd';
  ctx2d.font = '11px Consolas, monospace';
  ctx2d.fillText(`RMSE ${(fit.rmse * 1000).toFixed(2)} mm · 内点 ${fit.inliers.length}/${indices.length}`, 10, cssH - 10);
  ctx2d.textAlign = 'right';
  ctx2d.fillText(`半径 ${(fit.r * 100).toFixed(2)} cm`, cssW - 10, 18);
}
