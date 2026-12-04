// 无头浏览器端到端冒烟：真实 Chrome + WebGL2(SwiftShader) 跑完整 UI 流程。
// 运行：node scripts/smoke-browser.mjs （需系统 Chrome 或 Edge）
import puppeteer from 'puppeteer-core';
import { mkdirSync, existsSync, readdirSync, statSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const outDir = resolve(__dirname, '..', 'scripts-out');
const dlDir = resolve(outDir, 'downloads');
mkdirSync(dlDir, { recursive: true });

const BASE = process.env.SMOKE_BASE || 'http://127.0.0.1:5180/';
const CHROME_CANDIDATES = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
];
const executablePath = CHROME_CANDIDATES.find((p) => existsSync(p));
if (!executablePath) { console.error('未找到 Chrome/Edge'); process.exit(2); }
console.log('使用浏览器:', executablePath);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const errors = [];
const consoleErrors = [];

const browser = await puppeteer.launch({
  executablePath,
  headless: true,
  defaultViewport: { width: 1600, height: 1000 },
  args: [
    '--no-sandbox', '--disable-setuid-sandbox',
    '--enable-unsafe-swiftshader', '--use-angle=swiftshader',
    '--ignore-gpu-blocklist', '--disable-dev-shm-usage',
    '--window-size=1600,1000',
  ],
});
const page = await browser.newPage();
page.on('pageerror', (e) => { errors.push('pageerror: ' + e.message); console.log('[PAGEERROR]', e.message); });
page.on('console', (m) => {
  if (m.type() === 'error') { consoleErrors.push(m.text()); console.log('[CONSOLE.ERROR]', m.text().slice(0, 300)); }
});

async function clickText(scopeSelector, text, timeout = 30000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const handle = await page.evaluateHandle((scope, t) => {
      const root = scope ? document.querySelector(scope) : document;
      const els = [...(root ?? document).querySelectorAll('button, a, label, .tool-btn')];
      return els.find((e) => e.textContent && e.textContent.includes(t) && !e.disabled) ?? null;
    }, scopeSelector, text);
    const el = handle.asElement();
    if (el) { await el.click(); return; }
    await sleep(400);
  }
  throw new Error(`找不到可点击元素: ${text} (scope=${scopeSelector})`);
}

async function waitText(text, timeout = 180000) {
  await page.waitForFunction((t) => document.body.innerText.includes(t), { timeout, polling: 500 }, text);
}

const results = {};
try {
  await page.goto(BASE + '#/plots', { waitUntil: 'networkidle0', timeout: 60000 });
  await page.waitForSelector('.nav-item', { timeout: 30000 });
  await sleep(800);
  const gl2 = await page.evaluate(() => !!document.querySelector('#gl-canvas')?.getContext('webgl2'));
  results.webgl2 = gl2;
  console.log('WebGL2 context:', gl2);

  // 1) 载入内置样地（面板卡片按钮）
  await clickText('#panel', '一键载入测试样地');
  await waitText('1,276,118', 120000);
  await waitText('点云信息', 30000);
  console.log('✓ 样地 LAS 加载并渲染');
  await page.screenshot({ path: resolve(outDir, '01-import.png') });

  // 2) 地面滤波
  await page.click('a[href="#/ground"]');
  await waitText('地面滤波参数');
  await clickText('#panel', '运行地面滤波');
  await waitText('DEM 格网', 120000);
  await sleep(1500);
  results.groundHud = await page.$eval('#stage-hud', (e) => e.textContent).catch(() => '');
  console.log('✓ 地面滤波完成; HUD:', results.groundHud);
  await page.screenshot({ path: resolve(outDir, '02-ground.png') });

  // 3) 自动分割
  await page.click('a[href="#/segment"]');
  await waitText('自动分割参数');
  await clickText('#panel', '运行自动分割');
  await page.waitForFunction(() => document.querySelectorAll('.tree-row').length >= 75, { timeout: 240000, polling: 1000 });
  results.treeRows = await page.$$eval('.tree-row', (els) => els.length);
  console.log('✓ 分割完成，树行数:', results.treeRows);
  await sleep(2000);
  await page.screenshot({ path: resolve(outDir, '03-segment.png') });
  results.hudSegment = await page.$eval('#stage-hud', (e) => e.textContent).catch(() => '');
  console.log('  HUD:', results.hudSegment);

  // 4) 测树页 + 精度
  await page.click('a[href="#/trees"]');
  await waitText('真值比对', 60000);
  await page.waitForFunction(() => document.querySelector('.cross-canvas')?.width > 100, { timeout: 30000 });
  await sleep(1500);
  const accValues = await page.$$eval('.card-ok .stat-value', (els) => els.map((e) => e.textContent.trim()));
  results.accValues = accValues;
  const dbhMax = parseFloat(accValues[0] || '999');
  results.dbhMaxErrCm = dbhMax;
  console.log('✓ 测树/精度面板，最大胸径误差显示:', accValues[0]);
  await page.screenshot({ path: resolve(outDir, '04-trees.png') });

  // FPS 采样（停留渲染几秒）
  await sleep(4000);
  results.hudTrees = await page.$eval('#stage-hud', (e) => e.textContent).catch(() => '');
  console.log('  HUD(trees):', results.hudTrees);

  // 5) 手动合并：segment 页勾选前两棵 -> 合并
  await page.click('a[href="#/segment"]');
  await page.waitForSelector('.tree-check-list input[type=checkbox]', { timeout: 30000 });
  const cbs = await page.$$('.tree-check-list input[type=checkbox]');
  await cbs[0].click(); await sleep(150); await cbs[1].click(); await sleep(150);
  await clickText('#panel', '合并选中');
  const expectedRows = results.treeRows - 1;
  await page.waitForFunction((n) => document.querySelectorAll('.tree-row').length === n, { timeout: 60000, polling: 500 }, expectedRows);
  results.afterMergeRows = await page.$$eval('.tree-row', (els) => els.length);
  console.log('✓ 手动合并后树行数:', results.afterMergeRows);
  await page.screenshot({ path: resolve(outDir, '05-merge.png') });

  // 6) 导出 CSV + ZIP（配置下载目录）
  try {
    const cdp = await page.createCDPSession();
    await cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: dlDir, eventsEnabled: true });
  } catch (e) { console.log('下载行为配置跳过:', e.message); }
  await page.click('a[href="#/export"]');
  await waitText('成果导出', 30000);
  await clickText('#panel', '导出 单木调查表.csv');
  await sleep(2500);
  await clickText('#panel', '导出全部单木点云 ZIP');
  await sleep(8000); // ZIP 含 79 个 LAS 编码（主线程导出）
  const files = existsSync(dlDir) ? readdirSync(dlDir) : [];
  results.downloads = files;
  console.log('✓ 下载目录文件:', files);
  await page.screenshot({ path: resolve(outDir, '06-export.png') });
} catch (e) {
  results.fatal = e.message;
  console.error('SMOKE FAIL:', e);
  await page.screenshot({ path: resolve(outDir, '00-error.png') }).catch(() => {});
} finally {
  await browser.close();
}

// ---------- 判定 ----------
const checks = [
  ['WebGL2 可用', results.webgl2 === true],
  ['样地加载点数锚点', (results.treeRows ?? 0) >= 75],
  ['分割树行 ~80', (results.treeRows ?? 0) >= 75 && (results.treeRows ?? 0) <= 82],
  ['UI 显示最大胸径误差 < 1cm', (results.dbhMaxErrCm ?? 99) < 1],
  ['合并后树数 -1', results.afterMergeRows === results.treeRows - 1],
  ['无页面未捕获异常', errors.length === 0],
  ['导出 CSV', (results.downloads ?? []).some((f) => f.endsWith('.csv'))],
  ['导出 ZIP', (results.downloads ?? []).some((f) => f.endsWith('.zip'))],
];
console.log('\n================ 冒烟判定 ================');
let pass = true;
for (const [name, ok] of checks) { console.log(`  ${ok ? '✅' : '❌'} ${name}`); if (!ok) pass = false; }
if (errors.length) console.log('页面错误:', errors);
if (consoleErrors.length) console.log('Console error 条数:', consoleErrors.length, '（前 5 条）\n' + consoleErrors.slice(0, 5).join('\n'));
console.log('截图与下载输出:', outDir);
process.exit(pass ? 0 : 1);
