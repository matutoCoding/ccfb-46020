// 胸高(1.3m)截面二维视图：绘制切片点 + 拟合圆 + 残差/统计信息

import type { Tree, GroundModel, SegmentParams } from '../core/types';
import { groundHeightAt } from '../core/ground';

export interface CrossSectionData {
  xs: number[]; ys: number[];
  circle: { cx: number; cy: number; r: number; rmseMm: number; n: number } | null;
}

/** 提取某树胸高切片点（与 circleFitFromBand 同条件） */
export function gatherSlice(
  P: Float32Array, n: number, ground: GroundModel, labels: Int32Array,
  tree: Tree, params: SegmentParams
): CrossSectionData {
  const xs: number[] = [], ys: number[] = [];
  const h0 = params.dbhHeight, half = params.sliceThickness;
  for (let i = 0; i < n; i++) {
    if (labels[i] !== tree.id) continue;
    const x = P[i * 3], y = P[i * 3 + 1], z = P[i * 3 + 2];
    const nh = z - groundHeightAt(ground, x, y);
    if (nh >= h0 - half && nh <= h0 + half) { xs.push(x); ys.push(y); }
  }
  const c = tree.circle ? { cx: tree.circle.cx, cy: tree.circle.cy, r: tree.circle.r, rmseMm: tree.circle.rmseMm, n: tree.circle.n } : null;
  return { xs, ys, circle: c };
}

export function drawCrossSection(canvas: HTMLCanvasElement, data: CrossSectionData, tree: Tree): void {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const W = canvas.clientWidth || 340, H = canvas.clientHeight || 300;
  canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr);
  const ctx = canvas.getContext('2d')!;
  ctx.scale(dpr, dpr);
  // 背景
  ctx.fillStyle = '#0c1310';
  ctx.fillRect(0, 0, W, H);

  const c = data.circle;
  const cx0 = c?.cx ?? tree.x, cy0 = c?.cy ?? tree.y;
  // 视野半宽（米）：容纳拟合圆与切片点
  let half = Math.max(0.14, (c?.r ?? 0.1) * 2.4);
  for (let i = 0; i < data.xs.length; i++) {
    half = Math.max(half, Math.abs(data.xs[i] - cx0) * 1.12, Math.abs(data.ys[i] - cy0) * 1.12);
  }
  const padL = 46, padR = 14, padT = 14, padB = 34;
  const pw = W - padL - padR, ph = H - padT - padB;
  const scale = Math.min(pw, ph) / (2 * half);
  const toX = (x: number) => padL + pw / 2 + (x - cx0) * scale;
  const toY = (y: number) => padT + ph / 2 - (y - cy0) * scale;

  // 网格 + 坐标标注（cm）
  ctx.strokeStyle = 'rgba(120,160,140,0.14)';
  ctx.fillStyle = 'rgba(170,200,185,0.75)';
  ctx.font = '10px ui-monospace, monospace';
  ctx.lineWidth = 1;
  const gridStepM = half > 0.35 ? 0.1 : 0.05;
  const g0 = Math.ceil(-half / gridStepM) * gridStepM;
  for (let g = g0; g <= half + 1e-6; g += gridStepM) {
    const gx = toX(cx0 + g), gy = toY(cy0 + g);
    ctx.beginPath(); ctx.moveTo(gx, padT); ctx.lineTo(gx, H - padB); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(padL, gy); ctx.lineTo(W - padR, gy); ctx.stroke();
    if (Math.abs(g) > 1e-6) {
      ctx.fillText(`${Math.round(g * 100)}`, gx - 8, H - padB + 14);
      ctx.fillText(`${Math.round(g * 100)}`, 6, gy + 3);
    }
  }
  // 轴
  ctx.strokeStyle = 'rgba(150,190,170,0.5)';
  ctx.beginPath(); ctx.moveTo(padL, toY(cy0)); ctx.lineTo(W - padR, toY(cy0)); ctx.stroke();
  ctx.beginPath(); ctx.moveTo(toX(cx0), padT); ctx.lineTo(toX(cx0), H - padB); ctx.stroke();
  ctx.fillText('X / cm', W - padR - 42, H - 6);
  ctx.save();
  ctx.translate(12, padT + ph / 2); ctx.rotate(-Math.PI / 2);
  ctx.fillText('Y / cm', -14, 0);
  ctx.restore();

  // 切片点
  const [tr, tg, tb] = tree.color;
  ctx.fillStyle = `rgba(${tr},${tg},${tb},0.85)`;
  const pr = data.xs.length > 900 ? 1.4 : 2.0;
  for (let i = 0; i < data.xs.length; i++) {
    ctx.beginPath();
    ctx.arc(toX(data.xs[i]), toY(data.ys[i]), pr, 0, Math.PI * 2);
    ctx.fill();
  }

  // 拟合圆
  if (c) {
    ctx.strokeStyle = '#ff5d5d';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(toX(c.cx), toY(c.cy), c.r * scale, 0, Math.PI * 2);
    ctx.stroke();
    // 圆心
    ctx.strokeStyle = '#ffd166';
    ctx.lineWidth = 1.6;
    const ccx = toX(c.cx), ccy = toY(c.cy);
    ctx.beginPath(); ctx.moveTo(ccx - 6, ccy); ctx.lineTo(ccx + 6, ccy); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(ccx, ccy - 6); ctx.lineTo(ccx, ccy + 6); ctx.stroke();
    // 半径标注线
    ctx.strokeStyle = 'rgba(255,209,102,0.8)';
    ctx.setLineDash([4, 3]);
    ctx.beginPath(); ctx.moveTo(ccx, ccy); ctx.lineTo(toX(c.cx + c.r), ccy); ctx.stroke();
    ctx.setLineDash([]);
  }

  // 信息条
  ctx.fillStyle = 'rgba(10,18,14,0.85)';
  ctx.fillRect(padL, 4, pw, 20);
  ctx.fillStyle = '#9fe8b8';
  ctx.font = '12px ui-monospace, monospace';
  const info = c
    ? `DBH ${tree.dbhCm.toFixed(2)} cm   r ${(c.r * 100).toFixed(1)} cm   RMSE ${c.rmseMm.toFixed(2)} mm   n ${c.n}   切片点 ${data.xs.length}`
    : `切片点 ${data.xs.length}（未拟合到圆）`;
  ctx.fillText(info, padL + 8, 18);
}
