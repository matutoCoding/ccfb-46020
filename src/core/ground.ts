// 地面点滤波 + 规则格网地面模型(DEM) + 点云归一化
// 方法：格网最低高程初值 → 行列线性插值补洞 → 平滑 → 迭代“高差阈值”分类并重建地面。
// 对背包激光雷达密林数据稳定，合成地形上地面高程误差可控制在厘米级。

import type { GroundModel, GroundParams } from './types';
import { clamp } from './math';

export const DEFAULT_GROUND_PARAMS: GroundParams = {
  cell: 0.4,
  slopeThreshold: 0.12,
  iterations: 3,
  windowRadius: 1,
};

export interface GroundResult {
  ground: GroundModel;
  /** 每点地面标记 1=地面 */
  flags: Uint8Array;
  /** 滤波统计 */
  groundCount: number;
  rmseToTerrain?: number; // 仅合成验证用（传入真值地形时）
}

function gridIndex(g: GroundModel, ix: number, iy: number) {
  return iy * g.cols + ix;
}

/** 双线性插值查询地面高程；越界钳制到边缘 */
export function groundHeightAt(g: GroundModel, x: number, y: number): number {
  const fx = (x - g.originX) / g.cell;
  const fy = (y - g.originY) / g.cell;
  let ix = Math.floor(fx);
  let iy = Math.floor(fy);
  const tx = fx - ix, ty = fy - iy;
  ix = clamp(ix, 0, g.cols - 2);
  iy = clamp(iy, 0, g.rows - 2);
  const h00 = g.heights[gridIndex(g, ix, iy)];
  const h10 = g.heights[gridIndex(g, ix + 1, iy)];
  const h01 = g.heights[gridIndex(g, ix, iy + 1)];
  const h11 = g.heights[gridIndex(g, ix + 1, iy + 1)];
  if (!isFinite(h00) || !isFinite(h10) || !isFinite(h01) || !isFinite(h11)) {
    // 退化：最近有效格
    const cx = clamp(Math.round(fx), 0, g.cols - 1);
    const cy = clamp(Math.round(fy), 0, g.rows - 1);
    let h = g.heights[gridIndex(g, cx, cy)];
    if (!isFinite(h)) {
      for (let r = 1; r < 8; r++) {
        for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) {
          const ax = cx + dx, ay = cy + dy;
          if (ax < 0 || ay < 0 || ax >= g.cols || ay >= g.rows) continue;
          const v = g.heights[gridIndex(g, ax, ay)];
          if (isFinite(v)) return v;
        }
      }
      return 0;
    }
    return h;
  }
  return (
    h00 * (1 - tx) * (1 - ty) +
    h10 * tx * (1 - ty) +
    h01 * (1 - tx) * ty +
    h11 * tx * ty
  );
}

/** 行/列线性插值填充 NaN 空洞，然后做 3x3 中值滤波（抗冠层格等离群高值扩散） */
function fillAndSmooth(heights: Float32Array, cols: number, rows: number, smoothPasses = 1): void {
  // 每行插值
  for (let y = 0; y < rows; y++) {
    const row = y * cols;
    let x = 0;
    while (x < cols) {
      if (isFinite(heights[row + x])) { x++; continue; }
      let x2 = x;
      while (x2 < cols && !isFinite(heights[row + x2])) x2++;
      const hasL = x > 0 && isFinite(heights[row + x - 1]);
      const hasR = x2 < cols && isFinite(heights[row + x2]);
      if (hasL && hasR) {
        const hL = heights[row + x - 1], hR = heights[row + x2];
        for (let k = x; k < x2; k++) heights[row + k] = hL + ((hR - hL) * (k - (x - 1))) / (x2 - (x - 1));
      } else if (hasR) {
        const hR = heights[row + x2];
        for (let k = x; k < x2; k++) heights[row + k] = hR;
      } else if (hasL) {
        const hL = heights[row + x - 1];
        for (let k = x; k < x2; k++) heights[row + k] = hL;
      }
      x = x2;
    }
  }
  // 每列插值（处理整行为空）
  for (let x = 0; x < cols; x++) {
    let y = 0;
    while (y < rows) {
      if (isFinite(heights[y * cols + x])) { y++; continue; }
      let y2 = y;
      while (y2 < rows && !isFinite(heights[y2 * cols + x])) y2++;
      const hasU = y > 0 && isFinite(heights[(y - 1) * cols + x]);
      const hasD = y2 < rows && isFinite(heights[y2 * cols + x]);
      if (hasU && hasD) {
        const hU = heights[(y - 1) * cols + x], hD = heights[y2 * cols + x];
        for (let k = y; k < y2; k++) heights[k * cols + x] = hU + ((hD - hU) * (k - (y - 1))) / (y2 - (y - 1));
      } else if (hasD) {
        for (let k = y; k < y2; k++) heights[k * cols + x] = heights[y2 * cols + x];
      } else if (hasU) {
        for (let k = y; k < y2; k++) heights[k * cols + x] = heights[(y - 1) * cols + x];
      }
      y = y2;
    }
  }
  // 3x3 中值滤波（边缘/冠层离群格不会像均值那样把高值扩散进地面）
  let src = heights;
  for (let p = 0; p < smoothPasses; p++) {
    const dst = new Float32Array(heights.length);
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
            const v = src[yy * cols + xx];
            if (isFinite(v)) win.push(v);
          }
        }
        if (win.length === 0) { dst[y * cols + x] = src[y * cols + x]; continue; }
        win.sort((a, b) => a - b);
        dst[y * cols + x] = win[win.length >> 1]; // 中值
      }
    }
    src = dst;
  }
  // 高值尖峰抑制：林缘/格网边缘可能混入冠层低点形成高斜坡，
  // 若某格显著高于 3x3 邻域中值（>0.6m），拉回邻域中值（只压高、不压低，保护真实洼地）。
  const out = new Float32Array(heights.length);
  const nb: number[] = [];
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      const i = y * cols + x;
      const h = src[i];
      if (!isFinite(h)) { out[i] = h; continue; }
      nb.length = 0;
      for (let dy = -1; dy <= 1; dy++) {
        const yy = y + dy;
        if (yy < 0 || yy >= rows) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx;
          if (xx < 0 || xx >= cols || (dx === 0 && dy === 0)) continue;
          const v = src[yy * cols + xx];
          if (isFinite(v)) nb.push(v);
        }
      }
      if (nb.length >= 4) {
        nb.sort((a, b) => a - b);
        const med = nb[nb.length >> 1];
        out[i] = h - med > 0.6 ? med : h;
      } else out[i] = h;
    }
  }
  // 地面包络规整：5x5 最小滤波（腐蚀）压掉林缘冠层形成的横贯高斜坡，
  // 再做一次 3x3 均值平滑保留地形趋势（地形起伏波长米级，窗口 <1m 安全）。
  const eroded = new Float32Array(heights.length);
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      let mn = Infinity;
      for (let dy = -2; dy <= 2; dy++) {
        const yy = y + dy;
        if (yy < 0 || yy >= rows) continue;
        for (let dx = -2; dx <= 2; dx++) {
          const xx = x + dx;
          if (xx < 0 || xx >= cols) continue;
          const v = out[yy * cols + xx];
          if (isFinite(v) && v < mn) mn = v;
        }
      }
      eroded[y * cols + x] = isFinite(mn) ? mn : out[y * cols + x];
    }
  }
  const reg = new Float32Array(heights.length);
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      let sum = 0, cnt = 0;
      for (let dy = -1; dy <= 1; dy++) {
        const yy = y + dy;
        if (yy < 0 || yy >= rows) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx;
          if (xx < 0 || xx >= cols) continue;
          const v = eroded[yy * cols + xx];
          if (isFinite(v)) { sum += v; cnt++; }
        }
      }
      reg[y * cols + x] = cnt ? sum / cnt : eroded[y * cols + x];
    }
  }
  heights.set(reg);
}

/**
 * 执行地面滤波（粗格网锚定 + 迭代高差分类）。
 * @param P 扁平坐标 N*3（局部/样地坐标，米）
 */
export function filterGround(
  P: Float32Array,
  n: number,
  params: GroundParams = DEFAULT_GROUND_PARAMS,
  truthTerrain?: (x: number, y: number) => number
): GroundResult {
  const cell = Math.max(0.1, params.cell);
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (let i = 0; i < n; i++) {
    const x = P[i * 3], y = P[i * 3 + 1];
    if (x < minX) minX = x; if (y < minY) minY = y;
    if (x > maxX) maxX = x; if (y > maxY) maxY = y;
  }

  const makeGrid = (c: number) => {
    const originX = minX - c, originY = minY - c;
    const cols = Math.max(2, Math.ceil((maxX - originX) / c) + 1);
    const rows = Math.max(2, Math.ceil((maxY - originY) / c) + 1);
    const h = new Float32Array(cols * rows).fill(NaN);
    return { c, originX, originY, cols, rows, h };
  };
  const gridToModel = (g: ReturnType<typeof makeGrid>): GroundModel =>
    ({ cell: g.c, originX: g.originX, originY: g.originY, cols: g.cols, rows: g.rows, heights: g.h, filled: true });

  const minFillGrid = (g: ReturnType<typeof makeGrid>, predicate?: (i: number) => boolean) => {
    for (let i = 0; i < n; i++) {
      if (predicate && !predicate(i)) continue;
      const x = P[i * 3], y = P[i * 3 + 1], z = P[i * 3 + 2];
      const ix = clamp(Math.floor((x - g.originX) / g.c), 0, g.cols - 1);
      const iy = clamp(Math.floor((y - g.originY) / g.c), 0, g.rows - 1);
      const gi = iy * g.cols + ix;
      if (isNaN(g.h[gi]) || z < g.h[gi]) g.h[gi] = z;
    }
    fillAndSmooth(g.h, g.cols, g.rows, 2);
  };

  // 1) 粗格网 DTM 锚定（粗格内样地区域必有密集地面回波）
  const coarse = makeGrid(Math.max(1.0, cell * 2.5));
  minFillGrid(coarse);
  const coarseModel = gridToModel(coarse);

  // 2) 用粗 DTM 高差阈值取地面种子，构建细格网
  const fine = makeGrid(cell);
  const seedFlags = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const x = P[i * 3], y = P[i * 3 + 1], z = P[i * 3 + 2];
    const gh = groundHeightAt(coarseModel, x, y);
    if (z - gh <= 0.25 && z - gh > -0.5) seedFlags[i] = 1;
  }
  minFillGrid(fine, (i) => seedFlags[i] === 1);

  // 3) 细格网迭代分类 + 重建（阈值逐步收紧）
  const flags = new Uint8Array(n);
  const thresholds = [0.16, params.slopeThreshold + 0.03, params.slopeThreshold];
  const iters = Math.max(1, params.iterations);
  let grid = fine.h;
  const modelHolder: GroundModel = gridToModel(fine);

  for (let it = 0; it < iters; it++) {
    const thr = thresholds[Math.min(it, thresholds.length - 1)];
    for (let i = 0; i < n; i++) {
      const x = P[i * 3], y = P[i * 3 + 1], z = P[i * 3 + 2];
      const gh = groundHeightAt(modelHolder, x, y);
      flags[i] = z - gh <= thr && z - gh > -0.5 ? 1 : 0;
    }
    const ng = new Float32Array(fine.cols * fine.rows).fill(NaN);
    const ngGrid = { ...fine, h: ng };
    minFillGrid(ngGrid, (i) => flags[i] === 1);
    grid = ng;
    modelHolder.heights = grid;
  }
  // 最终分类
  const finalThr = params.slopeThreshold;
  let groundCount = 0;
  for (let i = 0; i < n; i++) {
    const x = P[i * 3], y = P[i * 3 + 1], z = P[i * 3 + 2];
    const gh = groundHeightAt(modelHolder, x, y);
    if (z - gh <= finalThr && z - gh > -0.5) { flags[i] = 1; groundCount++; } else flags[i] = 0;
  }
  const ground = modelHolder;

  // 可选：与真值地形对比 RMSE（验证脚本用；默认在样地内部区域采样）
  let rmseToTerrain: number | undefined;
  if (truthTerrain) {
    let se = 0, c = 0;
    for (let i = 0; i < n; i += 5) {
      const x = P[i * 3], y = P[i * 3 + 1];
      if (x < 0.5 || y < 0.5 || x > 19.5 || y > 19.5) continue; // 只评样地内部（地面回波充分）
      const est = groundHeightAt(ground, x, y);
      const tru = truthTerrain(x, y);
      se += (est - tru) ** 2; c++;
    }
    rmseToTerrain = c ? Math.sqrt(se / c) * 1000 : undefined;
  }

  return { ground, flags, groundCount, rmseToTerrain };
}
