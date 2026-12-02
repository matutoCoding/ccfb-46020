// WebGL2 点云查看器: 空间分块 VAO + 视锥剔除 + 三种着色 + 树色纹理
// + 地面模型网格 + GPU 树 id 点选 + 屏幕框选投影 + FPS 统计。

import { ChunkMeta } from '../core/chunkcodec';
import { CloudArrays, GroundModelDTO } from '../core/types';
import { treeColor } from '../core/geometry';
import { OrbitCamera, extractFrustumPlanes, mat4Identity, mat4Perspective, mat4LookAt, mat4Multiply, projectToScreen, sphereInFrustum, Mat4 } from './camera';
import { POINT_VS, POINT_FS, MESH_VS, MESH_FS, LINE_VS, LINE_FS } from './shaders';

export type ColorMode = 'height' | 'class' | 'tree';

export interface CloudChunkRef {
  meta: ChunkMeta;
  /** 该块在全局 CloudArrays 中的起始偏移 */
  offset: number;
}

interface ChunkGL {
  meta: ChunkMeta;
  offset: number;
  count: number;
  vao: WebGLVertexArrayObject;
  buffer: WebGLBuffer;
  center: [number, number, number];
  radius: number;
}

export interface BoxRect { x0: number; y0: number; x1: number; y1: number }

export class Viewer {
  readonly canvas: HTMLCanvasElement;
  readonly gl: WebGL2RenderingContext;
  readonly camera = new OrbitCamera();
  dpr = 1;

  mode: ColorMode = 'height';
  pointSize = 2.0;
  opacity = 0.95;
  showPoints = true;
  showGround = true;
  showWire = false;
  boxSelectMode = false;

  hMin = 0;
  hMax = 16;

  onPickTree: ((treeId: number | null) => void) | null = null;
  onBoxRect: ((rect: BoxRect | null, active: boolean) => void) | null = null;
  onFps: ((fps: number) => void) | null = null;
  /** 每帧回调 (用于 HTML 标签投影) */
  onFrame: ((vp: Mat4, width: number, height: number) => void) | null = null;

  private pointProg: WebGLProgram;
  private meshProg: WebGLProgram;
  private lineProg: WebGLProgram;
  private pu: Record<string, WebGLUniformLocation | null> = {};
  private mu: Record<string, WebGLUniformLocation | null> = {};
  private lu: Record<string, WebGLUniformLocation | null> = {};

  private chunks: ChunkGL[] = [];
  private arrays: CloudArrays | null = null;
  private chunkRefs: CloudChunkRef[] = [];

  private treeTex: WebGLTexture;
  private palette = new Uint8Array(4096 * 4);

  private groundVAO: WebGLVertexArrayObject | null = null;
  private groundIndex: WebGLBuffer | null = null;
  private groundWireIndex: WebGLBuffer | null = null;
  private groundVertCount = 0;
  private groundTriCount = 0;
  private groundLineCount = 0;
  private groundNormalData: Float32Array | null = null;

  private rectVAO: WebGLVertexArrayObject | null = null;
  private rectBuffer: WebGLBuffer | null = null;
  private rectCount = 0;

  private pickFbo: WebGLFramebuffer;
  private pickTex: WebGLTexture;
  private pickDepth: WebGLRenderbuffer;

  private raf = 0;
  private running = false;
  private fpsEma = 60;
  private fpsAccum = 0;
  private fpsFrames = 0;
  private lastFpsPush = 0;
  private lastT = 0;

  private pointer = {
    down: false, x: 0, y: 0, startX: 0, startY: 0, button: 0,
    moved: false, downT: 0,
  };
  private boxRect: BoxRect | null = null;
  private resizeObs: ResizeObserver | null = null;

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    const gl = canvas.getContext('webgl2', {
      antialias: false, alpha: false, depth: true, stencil: false,
      powerPreference: 'high-performance', preserveDrawingBuffer: false,
    });
    if (!gl) throw new Error('当前浏览器不支持 WebGL2');
    this.gl = gl;

    this.pointProg = this.createProgram(POINT_VS, POINT_FS);
    this.meshProg = this.createProgram(MESH_VS, MESH_FS);
    this.lineProg = this.createProgram(LINE_VS, LINE_FS);
    for (const n of ['uProj', 'uView', 'uPointSize', 'uDpr', 'uSizeScale', 'uMode', 'uHMin', 'uHMax', 'uTreeTex', 'uOpacity', 'uPick']) {
      this.pu[n] = gl.getUniformLocation(this.pointProg, n);
    }
    for (const n of ['uProj', 'uView', 'uColor', 'uAlpha', 'uWire']) this.mu[n] = gl.getUniformLocation(this.meshProg, n);
    for (const n of ['uProj', 'uView', 'uColor', 'uAlpha']) this.lu[n] = gl.getUniformLocation(this.lineProg, n);

    // 树色查找纹理 (4096 色, RGBA8, 最近邻)
    this.treeTex = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, this.treeTex);
    for (let i = 0; i < 4096; i++) {
      const [r, g, b] = i === 0 ? [0.36, 0.4, 0.47] : treeColor(i);
      this.palette[i * 4] = Math.round(r * 255);
      this.palette[i * 4 + 1] = Math.round(g * 255);
      this.palette[i * 4 + 2] = Math.round(b * 255);
      this.palette[i * 4 + 3] = 255;
    }
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 4096, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, this.palette);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    // GPU 点选 FBO
    this.pickTex = gl.createTexture()!;
    this.pickDepth = gl.createRenderbuffer()!;
    this.pickFbo = gl.createFramebuffer()!;
    this.resizePickFbo();

    this.bindEvents();
    this.resize();
    this.resizeObs = new ResizeObserver(() => this.resize());
    this.resizeObs.observe(canvas);
    this.start();
  }

  private createProgram(vsSrc: string, fsSrc: string): WebGLProgram {
    const gl = this.gl;
    const compile = (type: number, src: string) => {
      const sh = gl.createShader(type)!;
      gl.shaderSource(sh, src);
      gl.compileShader(sh);
      if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
        throw new Error('Shader 编译失败: ' + gl.getShaderInfoLog(sh));
      }
      return sh;
    };
    const p = gl.createProgram()!;
    gl.attachShader(p, compile(gl.VERTEX_SHADER, vsSrc));
    gl.attachShader(p, compile(gl.FRAGMENT_SHADER, fsSrc));
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
      throw new Error('Program 链接失败: ' + gl.getProgramInfoLog(p));
    }
    return p;
  }

  private resizePickFbo() {
    const gl = this.gl;
    const w = Math.max(1, this.canvas.width);
    const h = Math.max(1, this.canvas.height);
    gl.bindTexture(gl.TEXTURE_2D, this.pickTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.bindRenderbuffer(gl.RENDERBUFFER, this.pickDepth);
    gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, w, h);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.pickFbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.pickTex, 0);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, this.pickDepth);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  resize() {
    const c = this.canvas;
    const rect = c.getBoundingClientRect();
    const cssW = Math.max(1, rect.width || c.clientWidth || 800);
    const cssH = Math.max(1, rect.height || c.clientHeight || 600);
    this.dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = Math.round(cssW * this.dpr);
    const h = Math.round(cssH * this.dpr);
    if (c.width !== w || c.height !== h) {
      c.width = w;
      c.height = h;
      this.resizePickFbo();
    }
  }

  // ---------------- 点云分块上传 ----------------

  setCloud(arrays: CloudArrays, refs: CloudChunkRef[], heightRange?: { min: number; max: number }) {
    this.clearChunks();
    this.arrays = arrays;
    this.chunkRefs = refs;
    const gl = this.gl;

    for (const ref of refs) {
      const { meta, offset } = ref;
      const n = meta.count;
      const inter = new Float32Array(n * 6);
      for (let k = 0; k < n; k++) {
        const i = offset + k;
        const o = k * 6;
        inter[o] = arrays.x[i];
        inter[o + 1] = arrays.y[i];
        inter[o + 2] = arrays.z[i];
        inter[o + 3] = arrays.h[i];
        inter[o + 4] = arrays.tree[i];
        inter[o + 5] = arrays.cls[i];
      }
      const vao = gl.createVertexArray()!;
      gl.bindVertexArray(vao);
      const buf = gl.createBuffer()!;
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.bufferData(gl.ARRAY_BUFFER, inter, gl.STATIC_DRAW);
      const stride = 24;
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 3, gl.FLOAT, false, stride, 0);
      gl.enableVertexAttribArray(1);
      gl.vertexAttribPointer(1, 1, gl.FLOAT, false, stride, 12);
      gl.enableVertexAttribArray(2);
      gl.vertexAttribPointer(2, 1, gl.FLOAT, false, stride, 16);
      gl.enableVertexAttribArray(3);
      gl.vertexAttribPointer(3, 1, gl.FLOAT, false, stride, 20);
      gl.bindVertexArray(null);

      const cx = (meta.minX + meta.maxX) / 2;
      const cy = (meta.minY + meta.maxY) / 2;
      const cz = (meta.minZ + meta.maxZ) / 2;
      const radius = Math.max(
        Math.hypot(meta.maxX - cx, meta.maxY - cy, meta.maxZ - cz),
        0.5,
      );
      this.chunks.push({ meta, offset, count: n, vao, buffer: buf, center: [cx, cy, cz], radius });
    }

    if (heightRange) {
      this.hMin = heightRange.min;
      this.hMax = heightRange.max;
    } else {
      let mn = Infinity, mx = -Infinity;
      for (let i = 0; i < arrays.n; i += 37) {
        if (arrays.h[i] < mn) mn = arrays.h[i];
        if (arrays.h[i] > mx) mx = arrays.h[i];
      }
      this.hMin = Math.min(0, mn);
      this.hMax = Math.max(4, mx);
    }
    // 相机初始取景: 点云水平中心与尺度
    this.frameCloud();
  }

  /** 单个分块在标签/高程更新后重新上传 */
  refreshChunk(index: number) {
    const ch = this.chunks.find((c) => c.meta.index === index);
    if (!ch || !this.arrays) return;
    const gl = this.gl;
    const n = ch.count;
    const inter = new Float32Array(n * 6);
    for (let k = 0; k < n; k++) {
      const i = ch.offset + k;
      const o = k * 6;
      inter[o] = this.arrays.x[i];
      inter[o + 1] = this.arrays.y[i];
      inter[o + 2] = this.arrays.z[i];
      inter[o + 3] = this.arrays.h[i];
      inter[o + 4] = this.arrays.tree[i];
      inter[o + 5] = this.arrays.cls[i];
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, ch.buffer);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, inter);
  }

  refreshAllChunks() {
    for (const ch of this.chunks) this.refreshChunk(ch.meta.index);
  }

  private clearChunks() {
    const gl = this.gl;
    for (const ch of this.chunks) {
      gl.deleteVertexArray(ch.vao);
      gl.deleteBuffer(ch.buffer);
    }
    this.chunks = [];
  }

  frameCloud() {
    if (this.chunks.length === 0) return;
    let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    for (const ch of this.chunks) {
      const m = ch.meta;
      minX = Math.min(minX, m.minX); maxX = Math.max(maxX, m.maxX);
      minY = Math.min(minY, m.minY); maxY = Math.max(maxY, m.maxY);
      minZ = Math.min(minZ, m.minZ); maxZ = Math.max(maxZ, m.maxZ);
    }
    const cx = (minX + maxX) / 2;
    const cy = (minY + maxY) / 2;
    const cz = (minZ + maxZ) / 2;
    const span = Math.max(maxX - minX, maxY - minY, maxZ - minZ, 10);
    this.camera.target = [cx, cy, cz + Math.min(2, span * 0.05)];
    this.camera.distance = span * 1.25;
    this.camera.yaw = -Math.PI * 0.72;
    this.camera.pitch = 0.62;
    this.camera.near = 0.05;
    this.camera.far = Math.max(500, span * 20);
  }

  focusTree(x: number, y: number, z: number, dist = 9) {
    this.camera.frameTo(x, y, z + 1.2, dist);
  }

  // ---------------- 地面模型网格 ----------------

  setGroundModel(model: GroundModelDTO | null) {
    const gl = this.gl;
    if (this.groundVAO) {
      gl.deleteVertexArray(this.groundVAO);
      gl.deleteBuffer(this.groundIndex!);
      gl.deleteBuffer(this.groundWireIndex!);
      this.groundVAO = null;
    }
    if (!model) return;
    const { cols, rows, cell, originX, originY, heights } = model;
    const verts = new Float32Array(cols * rows * 6);
    const normals = new Float32Array(cols * rows * 3);
    const H = (cx: number, cy: number) => heights[Math.max(0, Math.min(rows - 1, cy)) * cols + Math.max(0, Math.min(cols - 1, cx))];
    for (let cy = 0; cy < rows; cy++) {
      for (let cx = 0; cx < cols; cx++) {
        const i = cy * cols + cx;
        const x = originX + cx * cell;
        const y = originY + cy * cell;
        const z = heights[i];
        verts[i * 6] = x; verts[i * 6 + 1] = y; verts[i * 6 + 2] = z;
        // 有限差分法向
        const dzdx = (H(cx + 1, cy) - H(cx - 1, cy)) / (2 * cell);
        const dzdy = (H(cx, cy + 1) - H(cx, cy - 1)) / (2 * cell);
        let nx = -dzdx, ny = -dzdy, nz = 1;
        const nl = Math.hypot(nx, ny, nz);
        nx /= nl; ny /= nl; nz /= nl;
        normals[i * 3] = nx; normals[i * 3 + 1] = ny; normals[i * 3 + 2] = nz;
        verts[i * 6 + 3] = nx; verts[i * 6 + 4] = ny; verts[i * 6 + 5] = nz;
      }
    }
    const triIdx: number[] = [];
    const lineIdx: number[] = [];
    for (let cy = 0; cy < rows - 1; cy++) {
      for (let cx = 0; cx < cols - 1; cx++) {
        const a = cy * cols + cx;
        const b = a + 1;
        const c = a + cols;
        const d = c + 1;
        triIdx.push(a, c, b, b, c, d);
        lineIdx.push(a, b, a, c, b, d, c, d);
      }
    }
    // 外边框线
    for (let cx = 0; cx < cols; cx++) { lineIdx.push(cx, (rows - 1) * cols + cx); }
    for (let cy = 0; cy < rows; cy++) { lineIdx.push(cy * cols, cy * cols + cols - 1); }

    const vao = gl.createVertexArray()!;
    gl.bindVertexArray(vao);
    const vbo = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.bufferData(gl.ARRAY_BUFFER, verts, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 24, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 24, 12);
    const ibo = gl.createBuffer()!;
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibo);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint32Array(triIdx), gl.STATIC_DRAW);
    const wibo = gl.createBuffer()!;
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, wibo);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint32Array(lineIdx), gl.STATIC_DRAW);
    gl.bindVertexArray(null);

    this.groundVAO = vao;
    this.groundIndex = ibo;
    this.groundWireIndex = wibo;
    this.groundVertCount = cols * rows;
    this.groundTriCount = triIdx.length;
    this.groundLineCount = lineIdx.length;
    this.groundNormalData = normals;
  }

  /** 样地矩形边界线 (世界坐标, z 取地面近似) */
  setPlotRect(x0: number, y0: number, x1: number, y1: number, z: number) {
    const gl = this.gl;
    if (this.rectVAO) { gl.deleteVertexArray(this.rectVAO); gl.deleteBuffer(this.rectBuffer!); }
    const p = new Float32Array([
      x0, y0, z, x1, y0, z,
      x1, y0, z, x1, y1, z,
      x1, y1, z, x0, y1, z,
      x0, y1, z, x0, y0, z,
    ]);
    const vao = gl.createVertexArray()!;
    gl.bindVertexArray(vao);
    const buf = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, p, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 12, 0);
    gl.bindVertexArray(null);
    this.rectVAO = vao;
    this.rectBuffer = buf;
    this.rectCount = 8;
  }

  // ---------------- GPU 点选 ----------------

  pickAt(clientX: number, clientY: number): number | null {
    const gl = this.gl;
    this.resize();
    const rect = this.canvas.getBoundingClientRect();
    const cssX = clientX - rect.left;
    const cssY = clientY - rect.top;
    const px = Math.round(cssX * this.dpr);
    const py = Math.round((rect.height - cssY) * this.dpr);
    const W = this.canvas.width, H = this.canvas.height;
    if (px < 0 || py < 0 || px >= W || py >= H) return null;

    gl.bindFramebuffer(gl.FRAMEBUFFER, this.pickFbo);
    gl.viewport(0, 0, W, H);
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.enable(gl.DEPTH_TEST);
    gl.disable(gl.BLEND);
    this.drawPoints(true);

    const R = 4;
    const x0 = Math.max(0, px - R), y0 = Math.max(0, py - R);
    const w = Math.min(W - x0, R * 2 + 1), h = Math.min(H - y0, R * 2 + 1);
    const buf = new Uint8Array(w * h * 4);
    gl.readPixels(x0, y0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, buf);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);

    const votes = new Map<number, number>();
    for (let i = 0; i < w * h; i++) {
      const r = buf[i * 4], g = buf[i * 4 + 1], b = buf[i * 4 + 2];
      const v = r | (g << 8) | (b << 16);
      if (v > 0) {
        const id = v - 1;
        if (id > 0) votes.set(id, (votes.get(id) ?? 0) + 1);
      }
    }
    let best: number | null = null, bestN = 0;
    for (const [id, n] of votes) if (n > bestN) { bestN = n; best = id; }
    return best;
  }

  /** 屏幕坐标 -> 世界射线? 这里提供世界点投影到 CSS 像素 (标签/框选用) */
  project(x: number, y: number, z: number): [number, number] | null {
    const rect = this.canvas.getBoundingClientRect();
    const aspect = rect.width / Math.max(1, rect.height);
    const { vp } = this.camera.matrices(aspect);
    const p = projectToScreen(vp, x, y, z, rect.width, rect.height);
    return p ? [p[0], p[1]] : null;
  }

  /** 用当前相机把屏幕矩形内的点选出来 (CPU 投影, 框选拆分用) */
  selectPointsInScreenRect(rect: BoxRect, treeId?: number): number[] {
    if (!this.arrays) return [];
    const a = this.arrays;
    const crect = this.canvas.getBoundingClientRect();
    const aspect = crect.width / Math.max(1, crect.height);
    const { vp } = this.camera.matrices(aspect);
    const x0 = Math.min(rect.x0, rect.x1), x1 = Math.max(rect.x0, rect.x1);
    const y0 = Math.min(rect.y0, rect.y1), y1 = Math.max(rect.y0, rect.y1);
    const out: number[] = [];
    // 分块包围盒粗筛 + 逐点投影
    for (const ch of this.chunks) {
      if (ch.center) {
        const p = projectToScreen(vp, ch.center[0], ch.center[1], ch.center[2], crect.width, crect.height);
        if (p && (p[0] < x0 - 200 || p[0] > x1 + 200 || p[1] < y0 - 200 || p[1] > y1 + 200)) {
          // 中心远离矩形不代表块内无点, 仍逐块检查 (块数少)
        }
      }
      const end = ch.offset + ch.count;
      for (let i = ch.offset; i < end; i++) {
        if (treeId !== undefined && a.tree[i] !== treeId) continue;
        const p = projectToScreen(vp, a.x[i], a.y[i], a.z[i], crect.width, crect.height);
        if (p && p[0] >= x0 && p[0] <= x1 && p[1] >= y0 && p[1] <= y1) out.push(i);
      }
    }
    return out;
  }

  // ---------------- 事件 ----------------

  private bindEvents() {
    const c = this.canvas;
    c.addEventListener('pointerdown', (e) => {
      c.setPointerCapture(e.pointerId);
      this.pointer.down = true;
      this.pointer.button = e.button;
      this.pointer.startX = this.pointer.x = e.offsetX;
      this.pointer.startY = this.pointer.y = e.offsetY;
      this.pointer.moved = false;
      this.pointer.downT = performance.now();
      if (this.boxSelectMode && e.button === 0) {
        this.boxRect = { x0: e.offsetX, y0: e.offsetY, x1: e.offsetX, y1: e.offsetY };
        this.onBoxRect?.(this.boxRect, true);
      }
    });
    c.addEventListener('pointermove', (e) => {
      if (!this.pointer.down) return;
      const dx = e.offsetX - this.pointer.x;
      const dy = e.offsetY - this.pointer.y;
      this.pointer.x = e.offsetX;
      this.pointer.y = e.offsetY;
      if (Math.abs(e.offsetX - this.pointer.startX) + Math.abs(e.offsetY - this.pointer.startY) > 5) this.pointer.moved = true;
      if (this.boxSelectMode && this.pointer.button === 0) {
        this.boxRect = { x0: this.pointer.startX, y0: this.pointer.startY, x1: e.offsetX, y1: e.offsetY };
        this.onBoxRect?.(this.boxRect, true);
      } else if (this.pointer.button === 2 || e.shiftKey) {
        this.camera.pan(dx, dy, c.clientWidth, c.clientHeight);
      } else if (this.pointer.button === 0) {
        this.camera.rotate(dx, dy, c.clientWidth, c.clientHeight);
      }
    });
    const endPointer = (e: PointerEvent) => {
      if (!this.pointer.down) return;
      this.pointer.down = false;
      const dt = performance.now() - this.pointer.downT;
      if (this.boxSelectMode && this.pointer.button === 0 && this.boxRect) {
        this.onBoxRect?.(this.boxRect, false);
        this.boxRect = null;
        return;
      }
      if (!this.pointer.moved && dt < 500 && e.button === 0) {
        const id = this.pickAt(e.clientX, e.clientY);
        this.onPickTree?.(id);
      }
    };
    c.addEventListener('pointerup', endPointer);
    c.addEventListener('pointercancel', () => { this.pointer.down = false; this.boxRect = null; });
    c.addEventListener('contextmenu', (e) => e.preventDefault());
    c.addEventListener('wheel', (e) => {
      e.preventDefault();
      this.camera.zoom(Math.exp(e.deltaY * 0.0011));
    }, { passive: false });
  }

  // ---------------- 渲染循环 ----------------

  private start() {
    if (this.running) return;
    this.running = true;
    const loop = (t: number) => {
      if (!this.running) return;
      this.raf = requestAnimationFrame(loop);
      const dt = this.lastT ? t - this.lastT : 16;
      this.lastT = t;
      this.fpsEma = this.fpsEma * 0.95 + (1000 / Math.max(1, dt)) * 0.05;
      this.fpsFrames++;
      this.fpsAccum += dt;
      if (t - this.lastFpsPush > 600) {
        this.onFps?.(Math.round(this.fpsEma));
        this.lastFpsPush = t;
      }
      this.camera.updateAnim(t);
      this.render();
    };
    this.raf = requestAnimationFrame(loop);
  }

  getFps(): number { return Math.round(this.fpsEma); }

  private render() {
    const gl = this.gl;
    this.resize();
    const W = this.canvas.width, H = this.canvas.height;
    const aspect = W / Math.max(1, H);
    const { proj, view, vp } = this.camera.matrices(aspect);

    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, W, H);
    gl.clearColor(0.043, 0.055, 0.075, 1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);

    // 地面模型
    if (this.showGround && this.groundVAO) this.drawGround(proj, view);
    // 样地矩形
    if (this.rectVAO) this.drawRect(proj, view);

    // 点云
    if (this.showPoints && this.chunks.length) {
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      this.drawPoints(false, proj, view, vp);
      gl.disable(gl.BLEND);
    }

    this.onFrame?.(vp, this.canvas.clientWidth, this.canvas.clientHeight);
  }

  private drawGround(proj: Mat4, view: Mat4) {
    const gl = this.gl;
    gl.useProgram(this.meshProg);
    gl.uniformMatrix4fv(this.mu.uProj, false, proj);
    gl.uniformMatrix4fv(this.mu.uView, false, view);
    gl.uniform3f(this.mu.uColor, 0.30, 0.38, 0.27);
    gl.uniform1f(this.mu.uAlpha, 0.9);
    gl.uniform1i(this.mu.uWire, 0);
    gl.bindVertexArray(this.groundVAO);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.groundIndex);
    gl.drawElements(gl.TRIANGLES, this.groundTriCount, gl.UNSIGNED_INT, 0);
    if (this.showWire && this.groundWireIndex) {
      gl.useProgram(this.lineProg);
      gl.uniformMatrix4fv(this.lu.uProj, false, proj);
      gl.uniformMatrix4fv(this.lu.uView, false, view);
      gl.uniform3f(this.lu.uColor, 0.55, 0.68, 0.5);
      gl.uniform1f(this.lu.uAlpha, 0.35);
      gl.bindVertexArray(this.groundVAO);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.groundWireIndex);
      gl.drawElements(gl.LINES, this.groundLineCount, gl.UNSIGNED_INT, 0);
    }
    gl.bindVertexArray(null);
  }

  private drawRect(proj: Mat4, view: Mat4) {
    const gl = this.gl;
    gl.useProgram(this.lineProg);
    gl.uniformMatrix4fv(this.lu.uProj, false, proj);
    gl.uniformMatrix4fv(this.lu.uView, false, view);
    gl.uniform3f(this.lu.uColor, 0.95, 0.8, 0.3);
    gl.uniform1f(this.lu.uAlpha, 0.9);
    gl.bindVertexArray(this.rectVAO);
    gl.drawArrays(gl.LINES, 0, this.rectCount);
    gl.bindVertexArray(null);
  }

  private drawPoints(pick: boolean, proj?: Mat4, view?: Mat4, vp?: Mat4) {
    const gl = this.gl;
    const P = proj ?? mat4Perspective(mat4Identity(), this.camera.fov, this.canvas.width / Math.max(1, this.canvas.height), this.camera.near, this.camera.far);
    const V = view ?? mat4LookAt(mat4Identity(), this.camera.eye(), this.camera.target, [0, 0, 1]);
    const VP = vp ?? mat4Multiply(mat4Identity(), P, V);
    const planes = extractFrustumPlanes(VP);

    gl.useProgram(this.pointProg);
    gl.uniformMatrix4fv(this.pu.uProj, false, P);
    gl.uniformMatrix4fv(this.pu.uView, false, V);
    gl.uniform1f(this.pu.uPointSize, this.pointSize);
    gl.uniform1f(this.pu.uDpr, this.dpr);
    gl.uniform1f(this.pu.uSizeScale, 14.0);
    gl.uniform1i(this.pu.uMode, this.mode === 'height' ? 0 : this.mode === 'class' ? 1 : 2);
    gl.uniform1f(this.pu.uHMin, this.hMin);
    gl.uniform1f(this.pu.uHMax, this.hMax);
    gl.uniform1f(this.pu.uOpacity, this.opacity);
    gl.uniform1i(this.pu.uPick, pick ? 1 : 0);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.treeTex);
    gl.uniform1i(this.pu.uTreeTex, 0);

    for (const ch of this.chunks) {
      if (!pick && !sphereInFrustum(planes, ch.center[0], ch.center[1], ch.center[2], ch.radius)) continue;
      gl.bindVertexArray(ch.vao);
      gl.drawArrays(gl.POINTS, 0, ch.count);
    }
    gl.bindVertexArray(null);
  }

  dispose() {
    this.running = false;
    cancelAnimationFrame(this.raf);
    this.resizeObs?.disconnect();
    this.clearChunks();
    const gl = this.gl;
    gl.deleteProgram(this.pointProg);
    gl.deleteProgram(this.meshProg);
    gl.deleteProgram(this.lineProg);
    gl.deleteTexture(this.treeTex);
    gl.deleteTexture(this.pickTex);
    gl.deleteRenderbuffer(this.pickDepth);
    gl.deleteFramebuffer(this.pickFbo);
    if (this.groundVAO) gl.deleteVertexArray(this.groundVAO);
    if (this.rectVAO) gl.deleteVertexArray(this.rectVAO);
  }
}
