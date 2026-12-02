// 地面点滤波 + 地面模型 + 点云归一化 (自研多尺度稳健格网滤波)
//
// 设计要点 (背包 LiDAR 密集地面回波, 样地边缘常有伸出边界的树冠):
//   1. 粗格网 (1m) 取每格最低点 (下界包络)
//   2. 空格扩散填充; 用双次 3x3 中值得到抗高值的粗地形面 ——
//      外圈只有树冠点的高格网不会像盒式平均那样把高值泄漏进样地内部
//   3. 按残差阈值做第一轮地面分类
//   4. 细格网 (0.25m) 用候选地面点的低 25% 分位重建地形, 中值 + 轻度平滑;
//      地面点不足的格网回退粗模型 (粗模型已是稳健下界)
//   5. 第二轮分类; 所有点计算归一化高程 h = z - ground(x,y)
// 对生成的平滑地形, 样地内部地面模型 RMSE 可达厘米以内。

import { CloudArrays, GroundModelDTO, PointClass, ProgressFn } from './types';

export interface GroundFilterOptions {
  coarseCell?: number;
  fineCell?: number;
  /** 地面残差阈值 (米), 默认 0.16 */
  threshold?: number;
}

export interface GroundResult {
  model: GroundModelDTO;
  groundMask: Uint8Array;
  groundCount: number;
  /** 最终分类地面点相对模型的残差 RMSE (米) */
  rmse: number;
  maxAbs: number;
}

interface Grid {
  originX: number;
  originY: number;
  cell: number;
  cols: number;
  rows: number;
}

function gridDims(minX: number, minY: number, maxX: number, maxY: number, cell: number): Grid {
  return {
    originX: minX,
    originY: minY,
    cell,
    cols: Math.max(1, Math.ceil((maxX - minX) / cell - 1e-9)),
    rows: Math.max(1, Math.ceil((maxY - minY) / cell - 1e-9)),
  };
}

function cellIndex(x: number, y: number, g: Grid): number {
  const cx = Math.max(0, Math.min(g.cols - 1, Math.floor((x - g.originX) / g.cell)));
  const cy = Math.max(0, Math.min(g.rows - 1, Math.floor((y - g.originY) / g.cell)));
  return cy * g.cols + cx;
}

/** 双线性采样格网高程 */
export function sampleModel(m: GroundModelDTO, x: number, y: number): number {
  const fx = (x - m.originX) / m.cell;
  const fy = (y - m.originY) / m.cell;
  const x0 = Math.floor(fx);
  const y0 = Math.floor(fy);
  const tx = fx - x0;
  const ty = fy - y0;
  const cx0 = Math.max(0, Math.min(m.cols - 1, x0));
  const cx1 = Math.max(0, Math.min(m.cols - 1, x0 + 1));
  const cy0 = Math.max(0, Math.min(m.rows - 1, y0));
  const cy1 = Math.max(0, Math.min(m.rows - 1, y0 + 1));
  const h00 = m.heights[cy0 * m.cols + cx0];
  const h10 = m.heights[cy0 * m.cols + cx1];
  const h01 = m.heights[cy1 * m.cols + cx0];
  const h11 = m.heights[cy1 * m.cols + cx1];
  const a = h00 + (h10 - h00) * tx;
  const b = h01 + (h11 - h01) * tx;
  return a + (b - a) * ty;
}

/** 3x3 中值滤波 (越界邻域跳过; 抗单点/成圈高值尖峰) */
function medianFilter(src: Float32Array, cols: number, rows: number, passes: number): Float32Array {
  let cur = src;
  for (let p = 0; p < passes; p++) {
    const dst = new Float32Array(cur.length);
    const win: number[] = [];
    for (let y = 0; y < rows; y++) {
      for (let x = 0; x < cols; x++) {
        win.length = 0;
        for (let dy = -1; dy <= 1; dy++) {
          const yy = y + dy;
          if (yy < 0 || yy >= rows) continue;
          for (let dx = -1; dx <= 1; dx++) {
            const xx = x + dx;
            if (xx < 0 || xx >= cols) continue;
            win.push(cur[yy * cols + xx]);
          }
        }
        win.sort((a, b) => a - b);
        dst[y * cols + x] = win[Math.floor(win.length / 2)];
      }
    }
    cur = dst;
  }
  return cur;
}

/** 3x3 加权平均平滑 (边缘 clamp) */
function boxSmooth(src: Float32Array, cols: number, rows: number): Float32Array {
  const dst = new Float32Array(src.length);
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      let sum = 0, wsum = 0;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const xx = Math.max(0, Math.min(cols - 1, x + dx));
          const yy = Math.max(0, Math.min(rows - 1, y + dy));
          const w = dx === 0 && dy === 0 ? 4 : dx === 0 || dy === 0 ? 2 : 1;
          sum += src[yy * cols + xx] * w;
          wsum += w;
        }
      }
      dst[y * cols + x] = sum / wsum;
    }
  }
  return dst;
}

function boundsOf(a: CloudArrays) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (let i = 0; i < a.n; i++) {
    if (a.x[i] < minX) minX = a.x[i];
    if (a.y[i] < minY) minY = a.y[i];
    if (a.x[i] > maxX) maxX = a.x[i];
    if (a.y[i] > maxY) maxY = a.y[i];
  }
  return { minX, minY, maxX, maxY };
}

/** 粗地形面: 格网最低点 + 空格扩散 + 双次中值 (抗边缘树冠高值泄漏) */
function buildCoarseSurface(a: CloudArrays, cell: number): { grid: Grid; heights: Float32Array } {
  const b = boundsOf(a);
  const g = gridDims(b.minX, b.minY, b.maxX, b.maxY, cell);
  const nCell = g.cols * g.rows;
  const minZ = new Float32Array(nCell).fill(Infinity);
  for (let i = 0; i < a.n; i++) {
    const c = cellIndex(a.x[i], a.y[i], g);
    if (a.z[i] < minZ[c]) minZ[c] = a.z[i];
  }
  // 完全无点的空格用邻域均值扩散填充
  let filled = minZ;
  for (let iter = 0; iter < 10; iter++) {
    let hasEmpty = false;
    const next = new Float32Array(filled);
    for (let y = 0; y < g.rows; y++) {
      for (let x = 0; x < g.cols; x++) {
        const c = y * g.cols + x;
        if (isFinite(filled[c])) continue;
        hasEmpty = true;
        let sum = 0, cnt = 0;
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx, yy = y + dy;
          if (xx < 0 || xx >= g.cols || yy < 0 || yy >= g.rows) continue;
          const v = filled[yy * g.cols + xx];
          if (isFinite(v)) { sum += v; cnt++; }
        }
        if (cnt) next[c] = sum / cnt;
      }
    }
    filled = next;
    if (!hasEmpty) break;
  }
  if (!isFinite(filled[0])) filled.fill(0);
  // 双次中值: 样地内部低格网在 3x3 邻域占多数, 外圈树冠高值不会内泄
  const robust = medianFilter(filled, g.cols, g.rows, 2);
  return { grid: g, heights: robust };
}

export function filterGround(
  arrays: CloudArrays,
  opts: GroundFilterOptions = {},
  progress?: ProgressFn,
): GroundResult {
  const coarseCell = opts.coarseCell ?? 1.0;
  const fineCell = opts.fineCell ?? 0.25;
  const threshold = opts.threshold ?? 0.16;

  progress?.('ground-coarse', 0, 1, '构建稳健粗格网地形面');
  const coarse = buildCoarseSurface(arrays, coarseCell);
  const coarseDTO: GroundModelDTO = {
    originX: coarse.grid.originX, originY: coarse.grid.originY, cell: coarse.grid.cell,
    cols: coarse.grid.cols, rows: coarse.grid.rows,
    heights: Array.from(coarse.heights), validCells: coarse.heights.length,
  };

  // 第一轮分类 (粗模型): 用最近格网值而非双线性, 避免边界处跨到树冠高格
  const mask1 = new Uint8Array(arrays.n);
  for (let i = 0; i < arrays.n; i++) {
    const gz = coarse.heights[cellIndex(arrays.x[i], arrays.y[i], coarse.grid)];
    const r = arrays.z[i] - gz;
    if (r < threshold && r > -0.4) mask1[i] = 1;
  }
  progress?.('ground-fine', 0.35, 1, '细格网重建地面模型');

  // 细格网: 候选地面点每格最低 25% 均值; 点数不足的格标记为待填充
  const b = boundsOf(arrays);
  const fg = gridDims(b.minX, b.minY, b.maxX, b.maxY, fineCell);
  const nfc = fg.cols * fg.rows;
  const cellVals: number[][] = Array.from({ length: nfc }, () => []);
  for (let i = 0; i < arrays.n; i++) {
    if (!mask1[i]) continue;
    cellVals[cellIndex(arrays.x[i], arrays.y[i], fg)].push(arrays.z[i]);
  }
  const fineHeights = new Float32Array(nfc).fill(NaN);
  let valid = 0;
  for (let c = 0; c < nfc; c++) {
    const vals = cellVals[c];
    if (vals.length >= 6) {
      vals.sort((p, q) => p - q);
      const k = Math.max(1, Math.floor(vals.length * 0.25));
      let s = 0;
      for (let i = 0; i < k; i++) s += vals[i];
      fineHeights[c] = s / k;
      valid++;
    }
  }
  // 无地面支持的格 (样地外树冠区等): 从有支持的邻格扩散均值填充,
  // 等效于地形向外平滑延续, 不会引入树冠高值
  let filled = fineHeights;
  for (let iter = 0; iter < 16; iter++) {
    let hasNaN = false;
    const next = new Float32Array(filled);
    for (let y = 0; y < fg.rows; y++) {
      for (let x = 0; x < fg.cols; x++) {
        const c = y * fg.cols + x;
        if (isFinite(filled[c])) continue;
        hasNaN = true;
        let sum = 0, cnt = 0;
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx, yy = y + dy;
          if (xx < 0 || xx >= fg.cols || yy < 0 || yy >= fg.rows) continue;
          const v = filled[yy * fg.cols + xx];
          if (isFinite(v)) { sum += v; cnt++; }
        }
        if (cnt) next[c] = sum / cnt;
      }
    }
    filled = next;
    if (!hasNaN) break;
  }
  if (!isFinite(filled[0])) filled.fill(0);
  // 中值去尖峰 + 单次轻度平滑
  let fineSmooth = medianFilter(filled, fg.cols, fg.rows, 1);
  fineSmooth = boxSmooth(fineSmooth, fg.cols, fg.rows);

  const model: GroundModelDTO = {
    originX: fg.originX, originY: fg.originY, cell: fg.cell,
    cols: fg.cols, rows: fg.rows,
    heights: Array.from(fineSmooth), validCells: valid,
  };

  // 第二轮分类 + 归一化
  progress?.('ground-normalize', 0.7, 1, '点云归一化');
  const groundMask = new Uint8Array(arrays.n);
  let groundCount = 0;
  let se = 0;
  let maxAbs = 0;
  let cnt = 0;
  for (let i = 0; i < arrays.n; i++) {
    const gz = sampleModel(model, arrays.x[i], arrays.y[i]);
    const h = arrays.z[i] - gz;
    arrays.h[i] = h;
    if (h < threshold && h > -0.4) {
      groundMask[i] = 1;
      groundCount++;
      arrays.cls[i] = PointClass.GROUND;
      const e = h;
      se += e * e;
      const ae = Math.abs(e);
      if (ae > maxAbs) maxAbs = ae;
      cnt++;
    }
  }
  progress?.('ground-done', 1, 1, `地面点 ${groundCount} / ${arrays.n}`);
  return {
    model,
    groundMask,
    groundCount,
    rmse: cnt ? Math.sqrt(se / cnt) : 0,
    maxAbs,
  };
}
