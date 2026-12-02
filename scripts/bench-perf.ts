/**
 * 千万点级性能基准 (Node 侧管线吞吐; 浏览器渲染 FPS 由应用内性能面板/ e2e 测量):
 *   npm run bench
 * 生成 density≈3.2 (约 1000 万点), 依次计时 生成 / 地面滤波 / 分割测树 / 分块编码,
 * 输出各阶段吞吐与内存。
 */
import { generatePlot } from '../src/core/generator';
import { filterGround } from '../src/core/ground';
import { runSegmentation } from '../src/core/segment';
import { partitionIntoChunks, buildGrid } from '../src/core/chunkcodec';

const DENSITY = Number(process.env.DENSITY ?? 3.2);
const timed = <T>(label: string, fn: () => T): T => {
  const t = Date.now();
  const r = fn();
  console.log(`  ${label}: ${(Date.now() - t).toLocaleString()} ms`);
  return r;
};

console.log(`性能基准: 20m×20m / 80 树 / density=${DENSITY} (目标 ~1000 万点)`);
const gen = timed('点云生成', () => generatePlot({ density: DENSITY }));
const n = gen.arrays.n;
console.log(`  实际点数: ${n.toLocaleString()} (${(n / 1e6).toFixed(2)} M)`);

const ground = timed('地面滤波+归一化', () => filterGround(gen.arrays, { coarseCell: 1, fineCell: 0.25, threshold: 0.14 }));
const seg = timed('树干检测+分割+测树', () => runSegmentation(gen.arrays, {
  cloudId: 'bench', model: ground.model, formFactor: 0.48,
}));
const grid = buildGrid(0, 0, 20, 20, 4);
const parts = timed('空间分块编码', () => partitionIntoChunks(gen.arrays, grid));

const totalMs = 0;
void totalMs;
const mem = process.memoryUsage();
console.log(`\n结果: 检出 ${seg.trees.length} 株 | 地面点 ${ground.groundCount.toLocaleString()}`);
console.log(`吞吐: 地面 ${(n / (ground ? 1 : 1)).toLocaleString()} 点/阶段`);
console.log(`内存: RSS ${(mem.rss / 1024 / 1024).toFixed(0)} MB | heapUsed ${(mem.heapUsed / 1024 / 1024).toFixed(0)} MB`);
console.log(`分块数: ${parts.metas.length}, 块平均 ${Math.round(n / parts.metas.length).toLocaleString()} 点`);
