# 林云测树 · 林业样地点云单木分割与测树系统

浏览器里的林业样地激光雷达点云处理系统：**TypeScript + WebGL2 + 自研分块加载 + IndexedDB**，
无任何运行时第三方依赖（构建仅用 Vite/TypeScript/tsx）。面向背包激光雷达一块样地
几千万点、人工框树量胸径耗时两天的痛点，覆盖 **样地 → 点云导入 → 地面滤波 → 单木分割 →
测树因子（胸径圆拟合）→ 成果导出** 全流程。

## 快速开始

```bash
npm install
npm run dev        # 开发服务器 http://127.0.0.1:5173
npm run build      # tsc 类型检查 + vite 生产构建 (dist/)
npm run preview    # 预览构建产物 http://127.0.0.1:4173
# 或零依赖静态服务器 (端口可用 PORT 覆盖):
npm run build && node server.mjs          # http://127.0.0.1:4173
PORT=47820 node server.mjs
```

## 测试数据与精度验收（最在意的胸径 < 1cm）

测试点云由内置确定性生成器 `src/core/generator.ts` 生成：**20m × 20m 样地、80 株树**
（10×8 抖动网格，最小株间距 >1.1m），含平滑起伏地形、逼真树干圆环采样
（锥度 + 树皮多瓣扰动 + 3.5mm 激光噪声 + 粗差 + 随机丢点 + 胸高带加密）、
针叶层叠圆锥 / 阔叶不规则椭球树冠、地面抖动格网与林下灌木。每株带真值
（坐标 / 1.3m 胸径 / 树高 / 冠幅 / 材积），种子固定 `20261203` 可复现。

```bash
npm run gen:test   # 生成 testdata/plot20x20_80trees.las (~61MB, 318 万点) + 真值 JSON
npm run verify     # 全流程精度断言 (双路径: 内存浮点 + LAS 毫米量化往返 + 分块往返 + 合并拆分冒烟)
npm run bench      # density=3.2 (~1000 万点) 管线吞吐/内存基准
node scripts/e2e-headless.mjs   # 无头 Chrome 端到端 (需先 build 并在 47820 起 server)
```

最近一次 `npm run verify` 结果（`testdata/verify-run5.log`）：

- 自动分割 **检出 80/80 株，80 株全部匹配真值，检出率 100%**（浮点与 LAS 往返两路径一致）
- **胸径最大误差 0.099 cm（约 1 mm）**，平均绝对误差 0.048 cm，RMSE 0.052 cm
  —— 远优于 **< 1 cm** 硬指标（约 10 倍裕量）；LAS 毫米量化往返后最大 0.098 cm
- 胸径拟合残差 RMSE 约 3–4 mm，内点率 ~94%
- FPC1 空间分块编解码 318 万点逐点一致；手动合并 / 框选拆分逻辑冒烟通过

> 说明：树高/冠幅在本合成数据的重度冠层重叠区存在少数米级偏差（相邻树冠实体互相穿透，
> 属重叠林分的固有歧义）；胸径测量基于胸高带圆环，不受冠层重叠影响，是本系统的精度核心。

## 功能与页面

| 页面 | 能力 |
|---|---|
| 样地 | 按编号 / 面积 / 林分类型（针叶 / 阔叶 / 混交）建样地，列表、切换、级联删除；数据存 IndexedDB |
| 点云导入 | 自研 LAS 1.2–1.4 流式分块解析（点格式 0/1/2/3/6/7，按记录批读取、不整文件入内存）；拖拽/选择导入；内置 80 株测试云一键生成（标准 ~320 万 / 千万点两档）；按高度着色（蓝→绿→黄→红）、分类着色、单木树色 |
| 地面滤波 | 多尺度稳健格网滤波：粗格网最低点 + 双次 3×3 中值（抗样地边缘树冠高值泄漏）→ 首轮分类 → 细格网低 25% 分位重建 + 中值/平滑 → 二次分类；生成地面模型网格并归一化 `h = z − ground(x,y)`；阈值/格网可调；地面模型可在 3D 中显示 |
| 单木分割 | 1.18–1.42m 胸高带 DBSCAN 聚类 → 三点定圆 RANSAC + Kasa 最小二乘精拟合 + 角覆盖度检验（拒绝弧段假候选）定位树干；冠剖面包络竞争分配（两轮迭代）把全点分到单木；每树 HSL 黄金角色；**手动合并**（勾选多树）与**框选/盒选拆分**（3D 拖框或 API 世界盒），操作后重算因子并回写分块 |
| 测树因子 | 每树胸径（拟合圆直径）、树高（轴心紧柱高百分位包络）、冠幅（凸包东西/南北均值）、冠面积、蓄积（实验形数法 `V=f·π/4·D²·H`，形数按林分 0.50/0.46/0.48）；样地株数/平均胸径/平均树高/总蓄积/每公顷蓄积/总断面积；**胸高截面拟合圆 2D 图**（内点/外点/拟合圆/直径/RMSE），可调节阈值重新拟合；内置真值时给出逐株误差与 <1cm 达标门 |
| 成果导出 | 单木因子表 CSV（UTF-8 BOM，Excel 直开，含真值误差列）；每棵树点云独立 LAS 打包 ZIP（自研 STORE+CRC32）；样地统计/精度报告 JSON；整块点云 LAS 导出 |

## 性能设计（千万点浏览不卡）

- **空间分块**：4m 格网把点云切成 FPC1 二进制块（21 字节/点列布局），每块一个 WebGL2 VAO/VBO；
  块元信息含包围盒，渲染时按视锥剔除，每帧仅绘制可见块。
- **GPU 渲染**：单 draw call / 块 `gl.POINTS`，顶点着色器做透视点大小衰减与 clamp；
  树色走 4096 色查找纹理；三种着色模式切换无数据重传；DPR 上限 2。
- **分块加载与持久化**：LAS 按记录批流式解析 → 空间分块 → IndexedDB（`chunks` 仓存 ArrayBuffer）；
  重载样地时从 IDB 解码块并装配；标签/高程更新按块 `bufferSubData`/重编码写回。
- **计算 Off-Main-Thread**：生成 / 地面滤波 / 分割在 Web Worker（`src/app/compute.worker.ts`）中执行，
  带阶段进度消息，UI 与渲染不被长计算阻塞。
- 基准脚本 `npm run bench` 可测 density=3.2（约 1000 万点）的生成/滤波/分割/分块吞吐与内存；
  应用内右上角有实时 FPS 徽章，E2E 会读取 `viewerFps()`。

## 自动化验收 API

应用启动后在控制台 / 无头测试中可用 `window.__FOREST__`（`src/app/api.ts`）：

```js
await __FOREST__.runFullDemo({ density: 0.6 });
// => { pointCount, treeCount:80, detected:80, matched:80, dbhMaxErrorCm:<1, gatePass:true }
__FOREST__.getState()          // 样地/云/树/统计/精度/进度/FPS 全量快照
await __FOREST__.runGround();  await __FOREST__.runSegmentation({ eps: 0.09 });
await __FOREST__.merge(1, [2]);
await __FOREST__.splitWorldBox({minX:..,minY:..,minZ:..,maxX:..,maxY:..,maxZ:..}, 3);
__FOREST__.exportCsv();  __FOREST__.exportZipSize();  __FOREST__.viewerFps();
```

`scripts/e2e-headless.mjs` 用 CDP 驱动本机 Chrome 跑完整流程并断言（端口可用
`E2E_CDP_PORT` / `E2E_URL` / `E2E_DENSITY` / `E2E_10M` 环境变量调整）。

## 目录结构

```
src/
  core/            纯 TS 算法与领域层 (Node 脚本与浏览器共用, 无 DOM 依赖)
    rng.ts         确定性随机
    types.ts       领域类型
    geometry.ts    三点定圆 / Kasa LS / RANSAC 稳健圆拟合 / 凸包 / 配色
    generator.ts   80 株测试样地生成器 + 真值 + 材积模型
    las.ts         LAS 1.2-1.4 头解析 / 流式分块读 / LAS 写出
    chunkcodec.ts  FPC1 空间分块编解码
    ground.ts      多尺度格网地面滤波 + 地面模型 + 归一化
    segment.ts     DBSCAN 树干检测 / 角覆盖检验 / 冠剖面竞争分配 / 合并拆分
    measure.ts     胸径/树高/冠幅/蓄积/样地统计/精度报告
    export.ts      CSV / ZIP(CRC32) / 报告 JSON / 下载
    db.ts          IndexedDB 仓储
  render/
    camera.ts      轨道相机 + mat4 + 视锥剔除 + 屏幕投影
    shaders.ts     GLSL ES 3.00 (点云/网格/线)
    viewer.ts      WebGL2 查看器 (分块 VAO/点选 FBO/地面网格/框选投影/FPS)
  app/
    compute.worker.ts  后台计算 Worker
    session.ts        应用会话中枢 (IDB 编排 + Worker 客户端 + 查看器绑定)
    api.ts            window.__FOREST__ 自动化 API
  ui/
    widgets.ts     Toast/Modal/胸径截面图
    pages.ts       六个页面
  main.ts          外壳/路由/HUD/标签层
  styles.css
scripts/           verify-accuracy / gen-test-data / bench-perf / e2e-headless
public/sample/     内置样例 LAS (npm run gen:test 生成, 应用内"加载样例 LAS")
testdata/          生成的 LAS / 真值 / 精度报告 / 日志 (不入库大文件)
```

## 浏览器要求

支持 WebGL2 与 IndexedDB 的现代浏览器（Chrome/Edge/Firefox 近年版本）。
LAS 导入仅支持未压缩 `.las`（不支持 `.laz`）。
