// 胸径拟合精度验证（用户最核心验收指标：拟合胸径 vs 生成真值，误差 < 1cm）
// 同时验证：80 棵树全部检出、地面模型精度、LAS 分块读取->流水线 端到端精度。
// 运行：npm run validate
import { generateSyntheticPlot } from '../src/core/synthetic';
import { runFullPipeline } from '../src/core/pipeline';
import { encodeLasBuffer, parseLasHeader, parseLasRecords, loadLasBlob } from '../src/core/las';
import { flattenChunks } from '../src/core/cloud';

const HARD_LIMIT_CM = 1.0; // 用户要求：真值误差小于 1cm

function line(s: string) { console.log(s); }

async function main() {
  line('='.repeat(78));
  line('林业样地系统 · 胸径拟合精度验证  (20m×20m, 80 棵树, seed=20260518)');
  line('='.repeat(78));

  const syn = generateSyntheticPlot({ seed: 20260518, treeCount: 80, plotSize: 20, preset: 'standard' });
  line(`生成点云：${syn.pointCount.toLocaleString()} 点（地面 ${syn.groundCount.toLocaleString()}），真值树 ${syn.truth.length} 株`);
  line(`真值胸径范围：${Math.min(...syn.truth.map((t) => t.dbhCm)).toFixed(1)} ~ ${Math.max(...syn.truth.map((t) => t.dbhCm)).toFixed(1)} cm`);
  line(`树干径向噪声 σ：${Math.min(...syn.truth.map((t) => t.radiusNoiseMm)).toFixed(1)} ~ ${Math.max(...syn.truth.map((t) => t.radiusNoiseMm)).toFixed(1)} mm`);

  // ---------- 路径 A：直接对生成坐标跑完整流水线 ----------
  const t0 = Date.now();
  const out = await runFullPipeline(syn.positions, syn.pointCount, {
    areaM2: 400, standType: 'mixed', plotId: 'validate', cloudId: 'syn',
    seed: 20260518, truth: syn.truth, truthTerrain: syn.terrain,
    onStage: (s) => process.stdout.write(`\r  stage: ${s} ...        `),
  });
  line(`\n流水线耗时 ${Date.now() - t0} ms  ${JSON.stringify(out.timings)}`);
  line(`地面 DEM 对真值地形 RMSE：${out.groundRmseMm?.toFixed(2)} mm`);
  line(`检出树木：${out.trees.length}（真值 80）；检测种子：${out.seeds.length}`);

  const acc = out.accuracy!;
  line('-'.repeat(78));
  line(`[A] 内存坐标路径：匹配 ${acc.matched}/80`);
  line(`    胸径误差  max=${acc.maxDbhErrCm.toFixed(3)} cm  mean=${acc.meanDbhErrCm.toFixed(3)} cm  RMSE=${acc.rmseDbhCm.toFixed(3)} cm`);
  line(`    树高误差  max=${acc.maxHeightErrM.toFixed(3)} m   位置误差 max=${(acc.maxPosErrM * 100).toFixed(1)} cm`);

  // 最差 12 株
  const worst = [...acc.pairs].sort((a, b) => b.dbhErrCm - a.dbhErrCm).slice(0, 12);
  line('    胸径误差最大的 12 株：');
  line('    树号(结果/真值)  真值DBH   拟合DBH   误差cm   拟合RMSE(mm)  截面点数');
  for (const p of worst) {
    const t = out.trees.find((x) => x.id === p.treeId)!;
    line(`    #${String(p.treeId).padStart(3)}/${String(p.truthId).padStart(3)}        ${syn.truth[p.truthId - 1].dbhCm.toFixed(2).padStart(6)}   ${t.dbhCm.toFixed(2).padStart(6)}   ${p.dbhErrCm.toFixed(3).padStart(6)}   ${(t.circle?.rmseMm ?? 0).toFixed(2).padStart(7)}      ${t.circle?.n ?? 0}`);
  }

  // 分割点精度（与生成标签对比；结果树 id 按空间排序，需经真值匹配映射）
  const idMap = new Map<number, number>(); // 结果 treeId -> 真值下标(0-based)
  for (const p of acc.pairs) idMap.set(p.treeId, p.truthId - 1);
  let segCorrect = 0, segTreeTotal = 0;
  let trunkCorrect = 0, trunkTotal = 0;
  for (let i = 0; i < syn.pointCount; i++) {
    const gt = syn.pointTreeId[i];
    if (gt > 0) {
      segTreeTotal++;
      const mapped = idMap.get(out.labels[i]);
      if (mapped === gt - 1) segCorrect++;
      // 树干区（归一化高度 < 2m，测树关键区域）
      const x = syn.positions[i * 3], y = syn.positions[i * 3 + 1], z = syn.positions[i * 3 + 2];
      if (z - syn.terrain(x, y) < 2.0) {
        trunkTotal++;
        if (mapped === gt - 1) trunkCorrect++;
      }
    }
  }
  const segAcc = 100 * segCorrect / Math.max(1, segTreeTotal);
  const trunkAcc = 100 * trunkCorrect / Math.max(1, trunkTotal);
  line(`    单木点分割准确率（全部树点，重叠冠层）：${segAcc.toFixed(1)}%  (${segCorrect.toLocaleString()}/${segTreeTotal.toLocaleString()})`);
  line(`    树干区点分割准确率（nh<2m，测树关键）：${trunkAcc.toFixed(1)}%  (${trunkCorrect.toLocaleString()}/${trunkTotal.toLocaleString()})`);

  // ---------- 路径 B：LAS 编码 -> 自研分块读取器 -> 流水线（与浏览器“载入内置样地”同路径） ----------
  line('-'.repeat(78));
  const lasBuf = encodeLasBuffer(syn.positions, syn.pointCount, { scale: 0.0001 });
  const header = parseLasHeader(lasBuf);
  const rec = parseLasRecords(lasBuf, header, header.offsetToPointData, syn.pointCount);
  const lasP = new Float32Array(rec.count * 3);
  for (let i = 0; i < rec.count * 3; i++) lasP[i] = rec.positions[i];
  const outB = await runFullPipeline(lasP, rec.count, {
    areaM2: 400, standType: 'mixed', seed: 20260518, truth: syn.truth,
  });
  const accB = outB.accuracy!;
  line(`[B] LAS 编解码路径(scale=0.1mm)：匹配 ${accB.matched}/80`);
  line(`    胸径误差  max=${accB.maxDbhErrCm.toFixed(3)} cm  mean=${accB.meanDbhErrCm.toFixed(3)} cm  RMSE=${accB.rmseDbhCm.toFixed(3)} cm`);

  // 路径 C：Blob 分块加载器（浏览器实际使用的 chunked loader）
  const blob = new Blob([lasBuf], { type: 'application/octet-stream' });
  const loaded = await loadLasBlob(blob, { pointsPerChunk: 150_000 });
  const { P: chunkP } = flattenChunks(loaded.chunks as any);
  const outC = await runFullPipeline(chunkP, chunkP.length / 3, {
    areaM2: 400, standType: 'mixed', seed: 20260518, truth: syn.truth,
  });
  const accC = outC.accuracy!;
  line(`[C] Blob 分块加载路径（${loaded.chunks.length} 块）：匹配 ${accC.matched}/80`);
  line(`    胸径误差  max=${accC.maxDbhErrCm.toFixed(3)} cm  mean=${accC.meanDbhErrCm.toFixed(3)} cm  RMSE=${accC.rmseDbhCm.toFixed(3)} cm`);

  // ---------- 判定 ----------
  line('='.repeat(78));
  const checks: [string, boolean, string][] = [
    ['A 路径检出 80 株', out.trees.length === 80 || acc.matched === 80, `trees=${out.trees.length}, matched=${acc.matched}`],
    [`A 路径最大胸径误差 < ${HARD_LIMIT_CM}cm`, acc.maxDbhErrCm < HARD_LIMIT_CM, `max=${acc.maxDbhErrCm.toFixed(3)}cm`],
    [`B LAS 路径最大误差 < ${HARD_LIMIT_CM}cm`, accB.maxDbhErrCm < HARD_LIMIT_CM, `max=${accB.maxDbhErrCm.toFixed(3)}cm`],
    [`C 分块加载路径最大误差 < ${HARD_LIMIT_CM}cm`, accC.maxDbhErrCm < HARD_LIMIT_CM, `max=${accC.maxDbhErrCm.toFixed(3)}cm`],
    ['地面 DEM RMSE < 100mm（含林缘规整）', (out.groundRmseMm ?? 999) < 100, `${out.groundRmseMm?.toFixed(2)}mm`],
    ['树干区点分割准确率 > 95%', trunkAcc > 95, `${trunkAcc.toFixed(1)}%`],
    ['树高最大误差 < 1.0m', acc.maxHeightErrM < 1.0, `${acc.maxHeightErrM.toFixed(2)}m`],
  ];
  let allPass = true;
  for (const [name, ok, detail] of checks) {
    line(`  ${ok ? '✅ PASS' : '❌ FAIL'}  ${name}  (${detail})`);
    if (!ok) allPass = false;
  }
  line('='.repeat(78));
  if (!allPass) { line('精度验证未通过，请调整算法参数。'); process.exit(1); }
  line('🎉 全部精度指标通过：胸径拟合最大误差满足 < 1cm 要求。');
}

main().catch((e) => { console.error(e); process.exit(1); });
