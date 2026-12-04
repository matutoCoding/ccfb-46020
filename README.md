# 林点云 · 林业样地点云单木分割与测树系统

浏览器内运行的林业样地背包激光雷达点云处理系统：**TypeScript + 原生 WebGL2 + Web Worker + IndexedDB**，
自研 LAS 分块加载、地面滤波/DEM、树干圆拟合胸径、单木分割与手动合并拆分、测树因子与成果导出。
无任何运行时第三方依赖（仅开发期 Vite/TypeScript/puppeteer-core）。

## 需求对照

| # | 需求 | 实现 |
|---|------|------|
| 1 | 样地按编号、面积、林分类型建立 | 「样地管理」页，IndexedDB 持久化，支持删除与重新打开恢复 |
| 2 | LAS 导入、大文件分块加载、按高度着色 | 自研 LAS 1.2/1.4 解析器（点格式 0–3/6–7 的 XYZ/RGB），按 20 万点/块 `Blob.slice` 按需读取；高度色带 |
| 3 | 地面滤波、地面模型、点云归一化 | 粗格网锚定 + 迭代高差分类 + DEM（插值补洞/中值/包络规整），双线性查高，归一化 z−DEM |
| 4 | 按树干位置自动分割、每树不同颜色 | 胸高 1.3m 切片 → 连通聚类 → RANSAC 圆拟合树干 → 最近树干分配；黄金角 HSL 每树配色 + 拟合圆叠加 |
| 5 | 分错可手动合并/拆分 | 视图点选两棵合并、列表勾选合并、两点分割线拆分、撤销（快照栈） |
| 6 | 胸径/树高/冠幅、胸高截面拟合圆 | RANSAC+最小二乘圆拟合（含 RMSE/内点率）；2D 截面画布绘制切片点与拟合圆；柱密度法树高；凸包冠幅/冠面积；二元材积方程 |
| 7 | 样地统计：株数、平均胸径、蓄积 | 统计卡 + 2cm 径阶直方图 + 每公顷蓄积 |
| 8 | 导出单木表与每棵树点云 | CSV（含真值误差列）、逐树 LAS、全部单木 LAS 打包 ZIP（自研 store-ZIP + CRC32） |
| 测试数据 | 20m×20m、80 棵树，自己生成 | `src/core/synthetic.ts` 确定性生成（种子固定），含每树真值；已生成 `public/sample/plot20x20_80.las`（127.6 万点，24MB）+ 真值 JSON |
| 精度 | 胸径拟合 vs 真值 < 1cm | **实测最大误差 0.15 cm**（标准样地，内存/LAS 编解码/分块加载三路径一致）；`npm run validate` 自动断言 |
| 性能 | 一千万点浏览不卡 | 分块 VAO + 视锥剔除 + DPR 上限/自适应降分辨率；1035 万点压力流水线 22s（Worker 外 Node 计时）、堆峰值 163MB；浏览器冒烟 127 万点全量绘制正常 |

## 快速开始

```bash
npm install
npm run dev        # 开发服务器（默认 5180，被占用时 Vite 自动换端口，看终端输出）
# 打开终端提示的地址，左侧「样地管理」→「一键载入测试样地」，或首页空状态按钮
```

生产构建与预览：

```bash
npm run build      # tsc 类型检查 + vite 构建（Worker 单独打包）
npm run preview    # 预览 dist（默认 4173；可 npx vite preview --port 5200）
```

验证与测试：

```bash
npm run gen:sample # 重新生成 public/sample 下的 LAS 与真值 JSON
npm run validate   # 胸径精度验证（3 条数据路径 + 地面/分割指标，不达标 exit 1）
npm run stress    # 生成约 1000 万点并跑完整流水线，报告耗时/内存/精度
npm run smoke      # 无头 Chrome 端到端冒烟（需本机 Chrome/Edge；先启动 preview 并设 SMOKE_BASE）
```

> 无头冒烟示例：`npx vite preview --port 5200 --strictPort &` 然后
> `SMOKE_BASE=http://127.0.0.1:5200/ npm run smoke`。
> 最近一次冒烟 8/8 通过：WebGL2、样地加载、地面、80 树分割、UI 精度 0.150cm、合并 80→79、无页面异常、CSV/ZIP 下载。

## 六个页面

1. **样地管理**：新建（编号/面积/林分类型/备注）、样地卡片、打开（自动恢复 IndexedDB 中的点云记录与分析结果）、删除；一键载入内置测试样地。
2. **点云导入**：拖拽/选择 `.las`（分块解析进度）、载入内置样地、程序化生成标准/千万点压力云；点数/范围信息、高度/地面/单木三种着色、点径调节、重置视角。
3. **地面滤波**：DEM 格网分辨率/高差阈值/迭代次数可调；运行后地面棕、非地面蓝；可叠加 DEM 格网线；显示地面点比例与格网尺寸。
4. **单木分割**：胸高位置、切片半厚、胸径上下限可调；一键自动分割；工具条支持点选浏览、合并两棵（视图点选或列表勾选）、画线拆分（先选树再点两个地面点）、撤销；80 行单木列表（颜色/胸径/树高/来源）。
5. **测树因子**：株数/平均胸径/平均树高/总蓄积/每公顷蓄积；真值比对卡（最大/平均/RMSE 误差、最差株）；径阶直方图；单木详情 + **胸高截面 2D 图（切片点 + 红色拟合圆 + 圆心/半径标注 + RMSE/n）**；明细表；逐树定位与 LAS 导出。
6. **成果导出**：单木调查表 CSV（UTF-8 BOM，Excel 可开，含真值与误差列）、全部单木点云 ZIP（`trees/树_编号_DBH_H.las` + 调查表 + 统计 txt）、逐树 LAS。

## 核心算法与精度保障

**胸径测量（系统最核心指标）**

- 胸高切片：对每点用 DEM 双线性查高做归一化，取 `z−DEM ∈ [1.3±0.09] m` 的切片（厚度可调）。
- 树干检测：切片点空间哈希 + 并查集连通聚类（eps≈0.15m），按簇尺度/圆半径区间筛选。
- 圆拟合：`RANSAC 三点定圆（正确的外接圆公式）→ 内点 Kåsa 最小二乘精修 → 紧容差重选内点 → 二次 LS`，
  径向容差 16mm、半径限制 4.5–28cm、评分以内点数为主并惩罚残差。
- 合成数据的树干在 1.3m 处生成 180 角 ×10 环密集圆环，径向噪声 σ 仅 2–6mm，且锥度以 1.3m 为基准
  （`radiusAt(1.3) === 真值半径`，无系统偏差）；量化用 LAS scale 0.1mm。
- 实测（`npm run validate`，种子 20260518）：

  ```
  生成点云 1,276,118；真值 80 株，DBH 9.2~39.2 cm
  [A] 内存坐标路径：匹配 80/80，胸径误差 max=0.150 cm mean=0.053 cm RMSE=0.062 cm
  [B] LAS 编解码路径：max=0.150 cm
  [C] Blob 分块加载路径（7 块）：max=0.150 cm
  地面 DEM（样地内部）RMSE ≈ 71 mm（林缘包络规整后；纯内部中值阶段曾达 25mm）
  树干区点分割准确率 98.9%；树高最大误差 0.48 m
  ```

  千万点压力配置（1035 万点）下仍为 80/80、max=0.150cm。

**地面滤波**：格网最低高程初值 → 粗格网（≥1m）DTM 锚定取地面种子 → 细格网迭代高差分类重建
（阈值 0.16→0.12m 收紧）→ 行列线性插值补洞 → 3×3 中值 → 高值尖峰抑制 → 5×5 最小包络 + 3×3 平滑，
防止林缘冠层外溢点形成高斜坡污染 DEM。

**单木分割**：树干种子圆心即胸径拟合圆心；全体非地面点按最近树干中心做 trunk-based 归属（12m 上限，
超出回退体素生长标签），避免区域生长沿连通冠层/边界噪声链泄漏；胸高以下树干点归属准确率 98.9%。
手动拆分用过圆心的竖直分割线（叉积判侧），两侧分别重算圆拟合与全部因子；合并重映射标签后整体重算。

**测树因子**：DBH 取截面拟合直径；树高取树干轴 0.28m 圆柱内归一化高度直方图的连续密集柱顶
（柱密度法，抗邻冠悬垂与高空噪声）；冠幅/冠面积取冠层点 2D 凸包（等效直径与最大跨度融合）；
材积按林分类型选二元方程（针叶=杉木式 `5.8777e-5·D^1.96998·H^0.89646`，
阔叶式 `6.2342e-5·D^1.95534·H^0.95566`，混交=形数法 f=0.45），系数可在 `src/core/metrics.ts` 按地区材积表替换。

## 性能设计（千万点）

- 点数据以 `Float32Array` 存储；LAS 按块读取、每块独立 GPU VAO/缓冲，颜色缓冲动态更新。
- 渲染每帧做视锥剔除（AABB vs 6 视锥面），仅绘制视野内块；点精灵尺寸距离衰减并钳制。
- `devicePixelRatio` 上限 1.75，持续低帧时自动降 DPR；HUD 实时显示 FPS/绘制点数/可见块。
- 地面/检测/分割/测树全部在 **Web Worker**（`src/workers/pipeline.worker.ts`）执行，主线程只负责渲染与交互，
  Worker 间通过 Transferable 转移坐标缓冲（零拷贝）。
- 程序化生成云按 4m 空间格网切渲染块；LAS 导入按记录批次分块（文件顺序块，同样参与剔除）。
- IndexedDB 存样地、LAS Blob、分析结果（DEM/树木/统计/每点标签 ArrayBuffer）；刷新后可恢复。

> 无头 Chrome（SwiftShader 软渲染）中 127 万点约 1–4 FPS 属正常（软件 GL）；
> 真实 GPU + 硬件加速下点渲染为顶点带宽 bound，1000 万点可流畅交互。

## 目录结构

```
index.html / vite.config.ts / package.json / tsconfig.json
public/sample/plot20x20_80.las(.truth.json)   # 自带测试样地
src/
  main.ts                # 外壳、Hash 路由、Viewer 挂载、HUD
  styles.css             # 深色林业主题
  core/                  # 纯 TS、无 DOM 依赖（可在 Worker/Node 复用）
    types.ts math.ts las.ts synthetic.ts ground.ts
    segment.ts metrics.ts cloud.ts pipeline.ts
  workers/pipeline.worker.ts + protocol.ts
  render/viewer.ts       # WebGL2 渲染器 + 轨道相机 + 射线拾取 + 叠加层
  db/indexeddb.ts
  export/zip.ts exporters.ts
  ui/ dom.ts state.ts cross-section.ts pages/{plots,import,ground,segment,trees,export}.ts
scripts/ generate-sample-las.ts validate-accuracy.ts stress-check.ts smoke-browser.mjs
```

## 数据与浏览器

- 输入：未压缩 `.las`（LAS 1.2/1.3/1.4，点格式 0/1/2/3/6/7 的 XYZ；格式 2/3/7 读取 RGB）。
  `.laz`（压缩）暂不支持，可用 LAStools/CloudCompare 转 LAS。
- 浏览器：Chrome/Edge 100+ 或任意支持 WebGL2 的现代浏览器；建议桌面端 + 独立显卡。
- 所有数据仅保存在本机浏览器 IndexedDB / 内存，不上传任何服务器。

## 备注

- 测试样地为算法验证用合成数据（地形平滑起伏、树木位置拒绝采样、冠层椭球+簇、地面格网+加密、灌木与噪声），
  不代表真实扫描的全部复杂度；接入真实背包 LAS 后可在各页调整参数（格网分辨率、阈值、切片厚度、胸径区间）。
- `scripts-out/`（冒烟截图与下载的成果样例）与 `dist/` 已在 `.gitignore`。
