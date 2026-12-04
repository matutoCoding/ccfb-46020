// 千万点压力测试：生成约 1000 万点的 20m×20m/80 株样地，跑完整流水线，
// 报告点数、各阶段耗时、内存与胸径精度。运行：npm run stress
import { generateSyntheticPlot } from '../src/core/synthetic';
import { runFullPipeline } from '../src/core/pipeline';

const t0 = Date.now();
console.log('生成 stress 点云（约 1000 万点）…');
const syn = generateSyntheticPlot({ seed: 20260518, treeCount: 80, plotSize: 20, preset: 'stress' });
console.log(`生成完成：${syn.pointCount.toLocaleString()} 点（地面 ${syn.groundCount.toLocaleString()}），耗时 ${Date.now() - t0} ms`);

const mem0 = process.memoryUsage().heapUsed;
const out = await runFullPipeline(syn.positions, syn.pointCount, {
  areaM2: 400, standType: 'mixed', seed: 20260518, truth: syn.truth,
  onStage: (s) => process.stdout.write(`\r  stage: ${s} ...        `),
});
console.log('\n流水线耗时:', JSON.stringify(out.timings));
console.log('检出树木:', out.trees.length, '/ 80');
const acc = out.accuracy!;
console.log(`胸径精度：匹配 ${acc.matched}/80，max=${acc.maxDbhErrCm.toFixed(3)} cm，mean=${acc.meanDbhErrCm.toFixed(3)} cm，RMSE=${acc.rmseDbhCm.toFixed(3)} cm`);
console.log(`树高最大误差 ${acc.maxHeightErrM.toFixed(2)} m；地面 DEM RMSE ${out.groundRmseMm?.toFixed(1)} mm`);
const mem1 = process.memoryUsage().heapUsed;
console.log(`堆内存增量 ${((mem1 - mem0) / 1048576).toFixed(0)} MB，峰值堆 ${(process.memoryUsage().heapTotal / 1048576).toFixed(0)} MB`);
const ok = out.trees.length === 80 && acc.maxDbhErrCm < 1;
console.log(ok ? '🎉 千万点压力流水线通过且胸径误差 < 1cm' : '❌ 压力测试未达标');
process.exit(ok ? 0 : 1);
