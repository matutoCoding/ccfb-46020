// 生成内置测试样地：20m×20m、80 棵树的 LAS（LAS1.2 点格式0，0.1mm 量化）+ 真值 JSON
// 运行：npm run gen:sample
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateSyntheticPlot } from '../src/core/synthetic';
import { encodeLasBuffer } from '../src/core/las';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dirname, '..');
const outDir = resolve(root, 'public', 'sample');
mkdirSync(outDir, { recursive: true });

const syn = generateSyntheticPlot({ seed: 20260518, treeCount: 80, plotSize: 20, preset: 'standard' });

const lasBuf = encodeLasBuffer(syn.positions, syn.pointCount, { scale: 0.0001, offset: [0, 0, 0] });
const lasPath = resolve(outDir, 'plot20x20_80.las');
writeFileSync(lasPath, Buffer.from(lasBuf));

const truthPath = resolve(outDir, 'plot20x20_80.truth.json');
writeFileSync(truthPath, JSON.stringify({
  seed: 20260518,
  plotSizeM: 20,
  treeCount: 80,
  pointCount: syn.pointCount,
  groundCount: syn.groundCount,
  generator: 'src/core/synthetic.ts',
  trees: syn.truth,
}, null, 2), 'utf8');

const mb = (lasBuf.byteLength / 1024 / 1024).toFixed(1);
console.log(`[gen:sample] 点数=${syn.pointCount.toLocaleString()}  地面点=${syn.groundCount.toLocaleString()}`);
console.log(`[gen:sample] LAS 写入 ${lasPath}  (${mb} MB)`);
console.log(`[gen:sample] 真值写入 ${truthPath}  (${syn.truth.length} 棵树)`);
