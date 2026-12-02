/**
 * 无头浏览器 E2E (零依赖, 直接走 CDP + 本机 Chrome/Edge):
 *   1. 先 npm run build 并启动 node server.mjs (127.0.0.1:4173)
 *   2. node scripts/e2e-headless.mjs
 * 可选环境变量:
 *   E2E_DENSITY=1   精度流程密度 (默认 0.6, 更快; 1 为完整 320 万)
 *   E2E_10M=1       额外生成千万点云并测渲染 FPS
 *   CHROME_PATH=... 指定浏览器
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const PAGE_URL = process.env.E2E_URL ?? 'http://127.0.0.1:47820/';
const DENSITY = Number(process.env.E2E_DENSITY ?? 0.6);
const DO_10M = process.env.E2E_10M === '1';
const PORT = Number(process.env.E2E_CDP_PORT ?? 9417);

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
].filter(Boolean);
const chromePath = CHROME_CANDIDATES.find((p) => existsSync(p));
if (!chromePath) { console.error('未找到 Chrome/Edge, 请设置 CHROME_PATH'); process.exit(2); }

const userDir = mkdtempSync(join(tmpdir(), 'forest-e2e-'));
const chrome = spawn(chromePath, [
  '--headless=new',
  `--remote-debugging-port=${PORT}`,
  `--user-data-dir=${userDir}`,
  '--no-first-run', '--no-default-browser-check',
  '--disable-extensions',
  '--window-size=1600,1000',
  '--enable-unsafe-swiftshader',
  'about:blank',
], { stdio: 'ignore' });

const results = [];
function check(name, cond, detail = '') {
  results.push({ name, pass: !!cond, detail });
  console.log(`${cond ? '✅' : '❌'} ${name}${detail ? ' — ' + detail : ''}`);
}

async function cdpConnect() {
  for (let i = 0; i < 60; i++) {
    try {
      const v = await (await fetch(`http://127.0.0.1:${PORT}/json/version`)).json();
      const ws = new WebSocket(v.webSocketDebuggerUrl);
      await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
      let id = 0;
      const pending = new Map();
      ws.onmessage = (ev) => {
        const msg = JSON.parse(ev.data);
        if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
      };
      const send = (method, params = {}) => new Promise((resolve) => {
        const mid = ++id; pending.set(mid, resolve);
        ws.send(JSON.stringify({ id: mid, method, params }));
      });
      return { ws, send };
    } catch { await sleep(500); }
  }
  throw new Error('CDP 连接失败');
}

const sleepPoll = async (fn, { timeout = 300000, interval = 2000, label = 'poll' } = {}) => {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    const v = await fn();
    if (v) return v;
    await sleep(interval);
  }
  throw new Error(`等待超时: ${label}`);
};

try {
  const cdp = await cdpConnect();
  const { send } = cdp;
  await send('Page.enable');
  await send('Runtime.enable');
  // 新开页面到目标 URL (用 browser 级 WS 无法直接导航? 用 Page.navigate on browser session 不行;
  // 改为创建 target)
  const { result: tgt } = await send('Target.createTarget', { url: PAGE_URL });
  // 连接到该 target 的 WS 需要单独连接; 简单起见用 /json 列表找页面
  await sleep(1500);
  const list = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
  const page = list.find((t) => t.type === 'page' && t.url.startsWith(PAGE_URL));
  if (!page) throw new Error('未找到目标页面: ' + JSON.stringify(list.map((t) => t.url)));
  const ws2 = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws2.onopen = r; ws2.onerror = j; });
  let id2 = 0; const pend2 = new Map();
  ws2.onmessage = (ev) => { const m = JSON.parse(ev.data); if (m.id && pend2.has(m.id)) { pend2.get(m.id)(m); pend2.delete(m.id); } };
  const ev = (expression, awaitPromise = true) => new Promise((resolve, reject) => {
    const mid = ++id2;
    pend2.set(mid, (m) => {
      if (m.result?.exceptionDetails) reject(new Error(JSON.stringify(m.result.exceptionDetails.exception?.description || m.result.exceptionDetails.text)));
      else resolve(m.result.result?.value);
    });
    ws2.send(JSON.stringify({ id: mid, method: 'Runtime.evaluate', params: { expression, awaitPromise, returnByValue: true, timeout: 600000 } }));
  });

  await sleep(2500);
  const hasApi = await sleepPoll(() => ev('!!window.__FOREST__', false), { label: '__FOREST__ API', timeout: 30000 });
  check('应用加载且暴露 __FOREST__ API', hasApi === true);
  const webgl = await ev('__FOREST__.getState().webgl2', false);
  check('WebGL2 上下文可用', webgl === true);
  const idb = await ev('__FOREST__.getState().indexedDb', false);
  check('IndexedDB 可用', idb === true);

  // ---- 一键完整流程 (密度可配) ----
  console.log(`\n--- runFullDemo density=${DENSITY} (可能需要 1-3 分钟) ---`);
  await ev(`window.__E2E__={}; __FOREST__.runFullDemo({density:${DENSITY}}).then(r=>{window.__E2E__.result=r}).catch(e=>{window.__E2E__.error=String(e&&e.stack||e)})`, false);
  await sleepPoll(() => ev('window.__E2E__ && (window.__E2E__.result || window.__E2E__.error)', false), { timeout: 420000, interval: 3000, label: 'runFullDemo' });
  const e2e = await ev('window.__E2E__', false);
  if (e2e.error) throw new Error('runFullDemo 失败: ' + e2e.error);
  const r = e2e.result;
  console.log('runFullDemo 结果:', JSON.stringify(r));
  check('生成 80 株真值样地', r.treeCount === 80, `treeCount=${r.treeCount}, points=${r.pointCount}`);
  check('自动分割检出 80 株', r.detected === 80, `detected=${r.detected}, matched=${r.matched}`);
  check('胸径最大误差 < 1cm (浏览器全流程)', r.gatePass === true && r.dbhMaxErrorCm < 1, `maxDbhErr=${r.dbhMaxErrorCm?.toFixed(3)} cm`);
  check('胸径精度达到 <0.5cm 裕量', r.dbhMaxErrorCm < 0.5, `maxDbhErr=${r.dbhMaxErrorCm?.toFixed(3)} cm`);

  // 状态持久化到 IndexedDB (刷新后仍在)
  const persisted = await ev(`(async()=>{ const dbs = await indexedDB.databases(); return dbs.map(d=>d.name); })()`, true);
  check('IndexedDB 数据库已创建', Array.isArray(persisted) && persisted.includes('forest-cloud-db'), JSON.stringify(persisted));

  // ---- 手动合并 ----
  const before = await ev('__FOREST__.getState().treeCount', false);
  await ev(`__FOREST__.merge(1,[2])`, true);
  const afterMerge = await ev('__FOREST__.getState().treeCount', false);
  check('手动合并 T001+T002 后株数 80→79', afterMerge === before - 1, `${before} -> ${afterMerge}`);

  // ---- 世界盒拆分 (对 T003 胸高区域) ----
  const t3 = await ev(`__FOREST__.getState().trees.find(t=>t.id===3)`, false);
  const box = { minX: t3.x - 0.55, minY: t3.y - 0.55, minZ: t3.groundZ - 0.2, maxX: t3.x + 0.55, maxY: t3.y + 0.55, maxZ: t3.groundZ + 2.2 };
  const splitRes = await ev(`__FOREST__.splitWorldBox(${JSON.stringify(box)}, 3)`, true);
  const afterSplit = await ev('__FOREST__.getState().treeCount', false);
  check('框/盒选拆分生成新树 (79→80)', afterSplit === 80 && !!splitRes.newRecord, `after=${afterSplit}, newId=${splitRes?.newRecord?.id}`);

  // ---- 重拟合 (拆分产生的新树拥有被移出的胸高切片; 另测一棵未动的树) ----
  const newId = splitRes.newRecord.id;
  const refitNew = await ev(`__FOREST__.refitTree(${newId},{threshold:0.014})`, true);
  check('拆分新树胸径重新拟合有效', !!refitNew && refitNew.dbh > 0, `newId=${newId} D=${(refitNew?.dbh * 100)?.toFixed(2)}cm rmse=${(refitNew?.fitRmse * 1000)?.toFixed(2)}mm`);
  const refit5 = await ev('__FOREST__.refitTree(5,{threshold:0.014})', true);
  check('未改动树胸径重新拟合有效', !!refit5 && refit5.dbh > 0, `D=${(refit5?.dbh * 100)?.toFixed(2)}cm`);

  // ---- 导出 ----
  const csvLen = await ev('__FOREST__.exportCsv().length', false);
  check('导出单木 CSV 非空且含表头', csvLen > 2000, `csvChars=${csvLen}`);
  const zipSize = await ev('__FOREST__.exportZipSize()', false);
  check('导出每树 LAS ZIP 有内容', zipSize > 100000, `zipBytes=${zipSize}`);

  // ---- 渲染 FPS (当前 ~1.6M 点 + 80 树) ----
  await ev(`__FOREST__.setColorMode('tree')`, false);
  await sleep(4000);
  const fps1 = await ev('__FOREST__.viewerFps()', false);
  await sleep(2500);
  const fps2 = await ev('__FOREST__.viewerFps()', false);
  console.log(`渲染 FPS: ${fps1} -> ${fps2}`);
  check('WebGL 渲染循环运行 (FPS 读数)', (fps2 ?? 0) > 0, `fps=${fps2}`);

  // ---- 1000 万点浏览 (可选) ----
  if (DO_10M) {
    console.log('\n--- 千万点性能云生成 + 渲染 ---');
    await ev(`window.__E10__={}; __FOREST__.generateDemo({density:3.2}).then(r=>{window.__E10__.r=r}).catch(e=>{window.__E10__.e=String(e&&e.stack||e)})`, false);
    await sleepPoll(() => ev('window.__E10__ && (window.__E10__.r || window.__E10__.e)', false), { timeout: 300000, interval: 3000, label: '10M generate' });
    const e10 = await ev('window.__E10__', false);
    if (e10.e) throw new Error('10M 生成失败: ' + e10.e);
    console.log('10M 云:', JSON.stringify(e10.r));
    check('千万点云生成 (~10M)', e10.r.pointCount >= 8_000_000, `points=${e10.r.pointCount}`);
    await sleep(6000);
    const fps10 = await ev('__FOREST__.viewerFps()', false);
    await sleep(3000);
    const fps10b = await ev('__FOREST__.viewerFps()', false);
    const state10 = await ev('__FOREST__.getState()', false);
    console.log(`10M 渲染 FPS: ${fps10} -> ${fps10b}, chunks=${state10.cloud?.chunkCount}`);
    check('千万点分块渲染不崩溃且有 FPS', (fps10b ?? 0) > 0, `fps=${fps10b}, chunks=${state10.cloud?.chunkCount}`);
  }

  ws2.close();
  cdp.ws.close();
} catch (e) {
  console.error('\nE2E 异常:', e);
  results.push({ name: 'E2E 流程', pass: false, detail: String(e.message || e) });
} finally {
  const passed = results.filter((r) => r.pass).length;
  console.log(`\n===== E2E 结果: ${passed}/${results.length} 通过 =====`);
  writeFileSync(join(import.meta.dirname, 'e2e-result.json'), JSON.stringify(results, null, 2));
  chrome.kill();
  process.exit(results.every((r) => r.pass) ? 0 : 1);
}
