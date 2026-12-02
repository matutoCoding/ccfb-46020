/**
 * 生成测试样地点云 (20m×20m, 80 株, 确定性种子) 并写出 LAS + 真值 JSON。
 *   npm run gen:test -- --density=1
 *   npm run gen:test -- --density=3.2 --out=testdata/plot10m.las
 * density=1 约 320 万点; density≈3.2 约 1000 万点。
 * 同时把标准 80 株 LAS 复制到 public/sample/ 供应用内"加载样例 LAS"与无头验收使用。
 */
import { writeFileSync, mkdirSync, copyFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generatePlot } from '../src/core/generator';
import { encodeLas } from '../src/core/las';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const args = Object.fromEntries(process.argv.slice(2).map((a) => {
  const [k, v] = a.replace(/^--/, '').split('=');
  return [k, v ?? 'true'];
}));
const density = Number(args.density ?? 1);
const outName = args.out ?? (density === 1 ? 'testdata/plot20x20_80trees.las' : `testdata/plot20x20_80trees_d${density}.las`);
const outPath = join(root, outName);
mkdirSync(dirname(outPath), { recursive: true });

console.log(`生成样地 density=${density} ...`);
const t0 = Date.now();
const gen = generatePlot({ density, forestType: (args.type as 'mixed' | 'conifer' | 'broadleaf') ?? 'mixed' });
console.log(`点数 ${gen.arrays.n.toLocaleString()}, 用时 ${Date.now() - t0} ms`);

const las = encodeLas(gen.arrays);
writeFileSync(outPath, Buffer.from(las));
console.log(`LAS 写出: ${outName} (${(las.byteLength / 1024 / 1024).toFixed(1)} MB)`);

const truthPath = outPath.replace(/\.las$/i, '.truth.json');
writeFileSync(truthPath, JSON.stringify({
  params: gen.params,
  note: '胸径真值为 1.3m 处直径; 地形函数见 src/core/generator.ts terrainHeight()',
  trees: gen.truth,
}, null, 2), 'utf8');
console.log(`真值写出: ${truthPath}`);

if (density === 1) {
  const pub = join(root, 'public', 'sample', 'plot20x20_80trees.las');
  mkdirSync(dirname(pub), { recursive: true });
  copyFileSync(outPath, pub);
  console.log(`已复制到 public/sample/plot20x20_80trees.las (应用内样例)`);
}
console.log('完成。运行 npm run verify 可校验胸径精度 (<1cm 硬指标)。');
