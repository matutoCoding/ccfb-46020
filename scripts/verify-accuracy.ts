/**
 * 胸径精度验收脚本:
 *   npm run verify
 * 1. 生成 20m×20m / 80 株确定性测试样地 (含真值)
 * 2. 跑 地面滤波 -> 归一化 -> 树干检测 -> 分割 -> 测树因子
 * 3. 与真值逐株匹配, 断言胸径最大误差 < 1cm、检出 80 株
 * 4. 额外走一遍 LAS 写出 -> 自研流式解析 -> 全流程 (毫米量化 + 分类映射)
 * 5. 分块编解码往返校验
 * 失败时进程退出码 1。
 */
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generatePlot } from '../src/core/generator';
import { filterGround } from '../src/core/ground';
import { runSegmentation, mergeTrees, selectPointsInBox, splitPointsToNewTree } from '../src/core/segment';
import { buildAccuracyReport, computePlotStats } from '../src/core/measure';
import { encodeLas, parseLasAll } from '../src/core/las';
import { partitionIntoChunks, assembleChunks, decodeChunk } from '../src/core/chunkcodec';
import { buildGrid } from '../src/core/chunkcodec';
import type { CloudArrays } from '../src/core/types';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const testdataDir = join(root, 'testdata');
mkdirSync(testdataDir, { recursive: true });

function runPipeline(label: string, arrays: CloudArrays, truth: ReturnType<typeof generatePlot>['truth']) {
  const t0 = Date.now();
  const ground = filterGround(arrays, { coarseCell: 1.0, fineCell: 0.25, threshold: 0.14 });
  const tGround = Date.now() - t0;

  const t1 = Date.now();
  const seg = runSegmentation(arrays, {
    cloudId: 'verify',
    model: ground.model,
    formFactor: 0.48,
  });
  const tSeg = Date.now() - t1;

  const report = buildAccuracyReport('verify', seg.trees, truth);
  const stats = computePlotStats(seg.trees, 400);

  console.log(`\n===== ${label} =====`);
  console.log(`点数: ${arrays.n.toLocaleString()}  地面点: ${ground.groundCount.toLocaleString()} (${(100 * ground.groundCount / arrays.n).toFixed(1)}%)`);
  console.log(`地面模型残差 RMSE: ${(ground.rmse * 1000).toFixed(1)} mm, 最大 ${(ground.maxAbs * 1000).toFixed(1)} mm`);
  console.log(`地面滤波耗时 ${tGround} ms, 分割测树耗时 ${tSeg} ms`);
  console.log(`检出树: ${report.detectedCount} / 真值 ${report.truthCount}, 匹配 ${report.matchedCount}, 检出率 ${(report.detectionRate * 100).toFixed(1)}%`);
  console.log(`胸径误差: 最大 ${report.dbhMaxErrorCm.toFixed(3)} cm | 平均绝对 ${report.dbhMeanErrorCm.toFixed(3)} cm | RMSE ${(report.dbhRmseM * 100).toFixed(3)} cm`);
  console.log(`树高最大误差 ${(report.heightMaxAbsErrorM * 100).toFixed(1)} cm | 冠幅最大误差 ${(report.crownMaxAbsErrorM * 100).toFixed(1)} cm`);
  console.log(`样地统计: 株数 ${stats.treeCount} | 平均胸径 ${stats.meanDbhCm.toFixed(2)} cm | 平均树高 ${stats.meanHeight.toFixed(2)} m | 总蓄积 ${stats.totalVolume.toFixed(3)} m³ (真值 ${report.volumeTotalTruth.toFixed(3)}) | ${stats.volumePerHa.toFixed(1)} m³/ha`);

  const worst = [...report.rows].sort((a, b) => Math.abs(b.dbhErrorCm) - Math.abs(a.dbhErrorCm)).slice(0, 10);
  console.log('胸径误差最大的 10 株 (估计 cm / 真值 cm / 误差 mm):');
  for (const r of worst) {
    console.log(`  T${String(r.treeId).padStart(3, '0')} (真值#${String(r.truthId).padStart(2, '0')}): ${r.estDbhCm.toFixed(2)} / ${r.truthDbhCm.toFixed(2)}  ${(r.dbhErrorCm * 10).toFixed(2)} mm`);
  }
  return { report, ground, seg, stats };
}

let failures = 0;
function assert(cond: boolean, msg: string) {
  if (cond) {
    console.log(`  ✅ ${msg}`);
  } else {
    console.error(`  ❌ ${msg}`);
    failures++;
  }
}

// ---------- 1. 直接浮点全流程 ----------
console.log('生成测试样地 (seed=20261203, density=1)...');
const gen = generatePlot({ density: 1 });
console.log(`实际点数 ${gen.arrays.n.toLocaleString()}, 真值树 ${gen.truth.length}`);

const direct = runPipeline('路径 A: 内存浮点点云', gen.arrays, gen.truth);
assert(direct.report.detectedCount === 80, `自动分割检出 80 株 (实际 ${direct.report.detectedCount})`);
assert(direct.report.matchedCount === 80, `80 株全部匹配真值 (实际 ${direct.report.matchedCount})`);
assert(direct.report.dbhGatePass, `胸径最大误差 < 1cm (实际 ${direct.report.dbhMaxErrorCm.toFixed(3)} cm)`);
assert(direct.report.dbhMaxErrorCm < 0.5, `胸径最大误差 < 0.5cm 裕量目标 (实际 ${direct.report.dbhMaxErrorCm.toFixed(3)} cm)`);

// 保存真值 JSON
writeFileSync(join(testdataDir, 'plot20x20_80trees.truth.json'), JSON.stringify({
  params: gen.params,
  terrain: 'terrainHeight(x,y) in src/core/generator.ts',
  trees: gen.truth,
}, null, 2), 'utf8');

// ---------- 2. LAS 写出 -> 解析 -> 全流程 ----------
console.log('\n写 LAS 1.2 (格式0, 毫米量化) 并走自研解析器...');
const lasBuf = encodeLas(gen.arrays, { software: 'verify-script' });
writeFileSync(join(testdataDir, 'plot20x20_80trees.las'), Buffer.from(lasBuf));
console.log(`LAS 已写出: ${(lasBuf.byteLength / 1024 / 1024).toFixed(1)} MB -> testdata/plot20x20_80trees.las`);

const parsed = parseLasAll(lasBuf);
console.log(`LAS 头: v${parsed.header.versionMajor}.${parsed.header.versionMinor} fmt=${parsed.header.pointFormat} recLen=${parsed.header.recordLength} count=${parsed.header.pointCount}`);
const lasArrays: CloudArrays = {
  n: parsed.batch.count,
  x: new Float32Array(parsed.batch.count),
  y: new Float32Array(parsed.batch.count),
  z: new Float32Array(parsed.batch.count),
  h: new Float32Array(parsed.batch.count),
  cls: new Uint8Array(parsed.batch.count),
  tree: new Int32Array(parsed.batch.count),
};
for (let i = 0; i < parsed.batch.count; i++) {
  lasArrays.x[i] = parsed.batch.x[i];
  lasArrays.y[i] = parsed.batch.y[i];
  lasArrays.z[i] = parsed.batch.z[i];
  const c = parsed.batch.cls[i];
  lasArrays.cls[i] = c === 2 ? 0 : c === 5 ? 2 : c === 4 ? 3 : 4;
}
const viaLas = runPipeline('路径 B: LAS 毫米量化往返', lasArrays, gen.truth);
assert(viaLas.report.detectedCount === 80, `LAS 路径检出 80 株 (实际 ${viaLas.report.detectedCount})`);
assert(viaLas.report.dbhGatePass, `LAS 往返后胸径最大误差 < 1cm (实际 ${viaLas.report.dbhMaxErrorCm.toFixed(3)} cm)`);

// ---------- 3. 分块编解码往返 (按 pointChunk 映射回原始点序逐块比对) ----------
const grid = buildGrid(0, 0, 20, 20, 4);
const { metas, blobs, pointChunk } = partitionIntoChunks(gen.arrays, grid);
let roundtripOk = true;
let checkedPoints = 0;
for (let j = 0; j < metas.length; j++) {
  const m = metas[j];
  const cols = decodeChunk(blobs[j]);
  if (cols.count !== m.count) { roundtripOk = false; break; }
  let k = 0;
  for (let i = 0; i < gen.arrays.n; i++) {
    if (pointChunk[i] !== m.index) continue;
    if (Math.abs(cols.x[k] - gen.arrays.x[i]) > 1e-6 ||
        Math.abs(cols.y[k] - gen.arrays.y[i]) > 1e-6 ||
        Math.abs(cols.z[k] - gen.arrays.z[i]) > 1e-6 ||
        cols.cls[k] !== gen.arrays.cls[i] ||
        cols.tree[k] !== gen.arrays.tree[i]) {
      roundtripOk = false;
    }
    k++;
    checkedPoints++;
  }
  if (k !== m.count) roundtripOk = false;
}
const { arrays: reassembled } = assembleChunks(metas.map((_, j) => decodeChunk(blobs[j])));
if (reassembled.n !== gen.arrays.n) roundtripOk = false;
assert(roundtripOk && checkedPoints === gen.arrays.n,
  `FPC1 分块编解码往返一致 (${metas.length} 块, 校验 ${checkedPoints.toLocaleString()} 点)`);

// ---------- 4. 合并/拆分逻辑冒烟 ----------
{
  const a = gen.arrays;
  // 把 T001 与 T002 合并
  const m = mergeTrees(a, 'verify', 1, [2], { model: direct.ground.model, formFactor: 0.48 });
  assert(m.record.pointCount > 0 && m.record.dbh > 0, `手动合并 T001+T002 后重算成功 (点数 ${m.record.pointCount}, D=${(m.record.dbh * 100).toFixed(1)}cm)`);
  // 框选拆分: 取 T003 的一小块点 (世界盒) 拆成新树 81
  const t3 = direct.seg.trees.find((t) => t.id === 3)!;
  const box = { minX: t3.x - 0.5, minY: t3.y - 0.5, minZ: 0, maxX: t3.x + 0.5, maxY: t3.y + 0.5, maxZ: t3.groundZ + 2.0 };
  const sel = selectPointsInBox(a, box, 3);
  if (sel.length > 20) {
    const s = splitPointsToNewTree(a, 'verify', 3, sel, 81, { model: direct.ground.model, formFactor: 0.48 });
    assert(!!s.newRecord && s.newRecord.pointCount > 0, `框选拆分生成新树 T081 (选点 ${sel.length}, 新树点数 ${s.newRecord?.pointCount ?? 0})`);
  } else {
    console.log(`  ⚠ 拆分冒烟跳过: T003 盒内仅 ${sel.length} 点`);
  }
}

// 写精度报告 JSON 供 UI/验收参考
writeFileSync(join(testdataDir, 'accuracy-report.json'), JSON.stringify({
  direct: direct.report,
  viaLas: viaLas.report,
  stats: direct.stats,
  generatedAt: new Date().toISOString(),
}, null, 2), 'utf8');

console.log(`\n${failures === 0 ? '🎉 全部断言通过: 胸径精度满足 <1cm 硬指标' : `💥 ${failures} 条断言失败`}`);
process.exit(failures === 0 ? 0 : 1);
