// 原生 WebGL2 点云渲染器：
//  - 每个空间/加载块一个 VAO + 位置/颜色缓冲，支持分块上传与视锥剔除
//  - 圆点精灵 + 距离衰减点径；DPR 上限与低帧率自适应降分辨率
//  - 叠加层：胸径拟合圆、分割线、DEM 格网（线段）
//  - 自研轨道相机（旋转/平移/缩放/触摸）与射线拾取

import type { PointCloud, GroundModel } from '../core/types';
import {
  mat4Perspective, mat4LookAt, mat4Multiply, mat4Invert, mat4Transform, rayAABB,
} from '../core/math';
import { groundHeightAt } from '../core/ground';
import type { Vec3, Mat4 } from '../core/math';

export interface ViewerStats {
  fps: number;
  drawnPoints: number;
  totalPoints: number;
  visibleChunks: number;
  totalChunks: number;
  dpr: number;
}

export interface OverlayCircle {
  x: number; y: number; z: number; r: number;
  color: [number, number, number]; // 0-255
  highlight?: boolean;
}

export interface Ray { origin: Vec3; dir: Vec3; }

interface ChunkGL {
  vao: WebGLVertexArrayObject;
  posBuf: WebGLBuffer;
  colBuf: WebGLBuffer;
  count: number;
  min: Vec3; max: Vec3;
}

interface OverlaySeg { p0: Vec3; p1: Vec3; color: [number, number, number]; }

const POINT_VS = `#version 300 es
precision highp float;
in vec3 aPos;
in vec3 aColor;
uniform mat4 uVP;
uniform float uSizePx;
uniform float uDpr;
uniform float uRefDist;
out vec3 vColor;
void main() {
  vec4 vp = uVP * vec4(aPos, 1.0);
  gl_Position = vp;
  float dist = max(vp.w, 0.05);
  float ps = uSizePx * uDpr * (uRefDist / dist);
  gl_PointSize = clamp(ps, 1.0 * uDpr, 12.0 * uDpr);
  vColor = aColor;
}`;

const POINT_FS = `#version 300 es
precision mediump float;
in vec3 vColor;
out vec4 outColor;
void main() {
  vec2 q = gl_PointCoord - vec2(0.5);
  float d2 = dot(q, q);
  if (d2 > 0.25) discard;
  float shade = 0.82 + 0.18 * smoothstep(0.25, 0.10, d2);
  outColor = vec4(vColor * shade, 1.0);
}`;

const LINE_VS = `#version 300 es
precision highp float;
in vec3 aPos;
in vec3 aColor;
uniform mat4 uVP;
out vec3 vColor;
void main() { gl_Position = uVP * vec4(aPos, 1.0); vColor = aColor; }`;

const LINE_FS = `#version 300 es
precision mediump float;
in vec3 vColor;
out vec4 outColor;
void main() { outColor = vec4(vColor, 1.0); }`;

function compile(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader {
  const sh = gl.createShader(type)!;
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) throw new Error('Shader 编译失败: ' + gl.getShaderInfoLog(sh));
  return sh;
}
function program(gl: WebGL2RenderingContext, vs: string, fs: string): WebGLProgram {
  const p = gl.createProgram()!;
  gl.attachShader(p, compile(gl, gl.VERTEX_SHADER, vs));
  gl.attachShader(p, compile(gl, gl.FRAGMENT_SHADER, fs));
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error('Program 链接失败: ' + gl.getProgramInfoLog(p));
  return p;
}

/** 从 VP 矩阵提取 6 个视锥平面（行式：平面 = (a,b,c,d)，点满足 a*x+b*y+c*z+d>=0 在内） */
function extractPlanes(m: Mat4): number[][] {
  const row = (r: number) => [m[r], m[4 + r], m[8 + r], m[12 + r]]; // 列主序取行
  const r0 = row(0), r1 = row(1), r2 = row(2), r3 = row(3);
  const planes: number[][] = [];
  const add = (a: number[], b: number[], sign: number) => {
    const p = [a[0] + sign * b[0], a[1] + sign * b[1], a[2] + sign * b[2], a[3] + sign * b[3]];
    const n = Math.hypot(p[0], p[1], p[2]) || 1;
    planes.push([p[0] / n, p[1] / n, p[2] / n, p[3] / n]);
  };
  add(r3, r0, 1); add(r3, r0, -1);
  add(r3, r1, 1); add(r3, r1, -1);
  add(r3, r2, 1); add(r3, r2, -1);
  return planes;
}

function aabbInFrustum(planes: number[][], mn: Vec3, mx: Vec3): boolean {
  for (const p of planes) {
    // AABB 在平面法向上的最大投影
    const px = p[0] >= 0 ? mx[0] : mn[0];
    const py = p[1] >= 0 ? mx[1] : mn[1];
    const pz = p[2] >= 0 ? mx[2] : mn[2];
    if (p[0] * px + p[1] * py + p[2] * pz + p[3] < 0) return false;
  }
  return true;
}

export class PointViewer {
  canvas: HTMLCanvasElement;
  gl: WebGL2RenderingContext;
  private pointProg: WebGLProgram;
  private lineProg: WebGLProgram;
  private pointLoc: Record<string, number | WebGLUniformLocation | null> = {};
  private lineLoc: Record<string, number | WebGLUniformLocation | null> = {};
  private overlayVAO: WebGLVertexArrayObject;
  private overlayBuf: WebGLBuffer;
  private overlayCount = 0;

  cloud: PointCloud | null = null;
  private chunksGL: ChunkGL[] = [];

  // 相机
  target: Vec3 = [10, 10, 2];
  azimuth = 0.7;
  polar = 0.95;
  distance = 34;
  fov = (52 * Math.PI) / 180;
  private viewProj: Mat4 = mat4IdentityLike();
  private invVP: Mat4 | null = null;
  private refDist = 34;
  pointSizePx = 2.0;
  private dpr = 1;
  private raf = 0;
  private disposed = false;

  // 交互
  private pointers = new Map<number, { x: number; y: number }>();
  private dragMoved = false;
  private lastX = 0; private lastY = 0;
  private dragButton = 0;
  private pinchDist = 0;
  onClickRay: ((ray: Ray, ev: PointerEvent) => void) | null = null;
  onStats: ((s: ViewerStats) => void) | null = null;

  private circles: OverlayCircle[] = [];
  private extraSegs: OverlaySeg[] = [];
  private groundGrid: GroundModel | null = null;
  private groundGridVisible = false;

  private fpsFrames = 0; private fpsLast = performance.now(); private fps = 60;
  private frameMsAvg = 16; private adaptCooldown = 0;

  private ro: ResizeObserver;

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    const gl = canvas.getContext('webgl2', { antialias: false, alpha: false, powerPreference: 'high-performance', preserveDrawingBuffer: false });
    if (!gl) throw new Error('当前浏览器不支持 WebGL2');
    this.gl = gl;
    this.pointProg = program(gl, POINT_VS, POINT_FS);
    this.lineProg = program(gl, LINE_VS, LINE_FS);
    this.pointLoc = {
      aPos: gl.getAttribLocation(this.pointProg, 'aPos'),
      aColor: gl.getAttribLocation(this.pointProg, 'aColor'),
      uVP: gl.getUniformLocation(this.pointProg, 'uVP'),
      uSizePx: gl.getUniformLocation(this.pointProg, 'uSizePx'),
      uDpr: gl.getUniformLocation(this.pointProg, 'uDpr'),
      uRefDist: gl.getUniformLocation(this.pointProg, 'uRefDist'),
    };
    this.lineLoc = {
      aPos: gl.getAttribLocation(this.lineProg, 'aPos'),
      aColor: gl.getAttribLocation(this.lineProg, 'aColor'),
      uVP: gl.getUniformLocation(this.lineProg, 'uVP'),
    };
    this.overlayVAO = gl.createVertexArray()!;
    this.overlayBuf = gl.createBuffer()!;
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);
    gl.clearColor(0.055, 0.075, 0.066, 1);

    this.dpr = Math.min(window.devicePixelRatio || 1, 1.75);
    this.ro = new ResizeObserver(() => this.resize());
    this.ro.observe(canvas.parentElement ?? canvas);
    this.resize();
    this.bindEvents();
    this.loop();
  }

  // ---------------- 云数据 ----------------

  setCloud(cloud: PointCloud | null): void {
    const gl = this.gl;
    for (const c of this.chunksGL) {
      gl.deleteBuffer(c.posBuf); gl.deleteBuffer(c.colBuf); gl.deleteVertexArray(c.vao);
    }
    this.chunksGL = [];
    this.cloud = cloud;
    if (!cloud) return;
    for (const c of cloud.chunks) {
      const vao = gl.createVertexArray()!;
      gl.bindVertexArray(vao);
      const posBuf = gl.createBuffer()!;
      gl.bindBuffer(gl.ARRAY_BUFFER, posBuf);
      gl.bufferData(gl.ARRAY_BUFFER, c.positions, gl.STATIC_DRAW);
      gl.enableVertexAttribArray(this.pointLoc.aPos as number);
      gl.vertexAttribPointer(this.pointLoc.aPos as number, 3, gl.FLOAT, false, 0, 0);
      const colBuf = gl.createBuffer()!;
      gl.bindBuffer(gl.ARRAY_BUFFER, colBuf);
      const cols = c.colors ?? new Uint8Array(c.count * 3).fill(200);
      gl.bufferData(gl.ARRAY_BUFFER, cols, gl.DYNAMIC_DRAW);
      gl.enableVertexAttribArray(this.pointLoc.aColor as number);
      gl.vertexAttribPointer(this.pointLoc.aColor as number, 3, gl.UNSIGNED_BYTE, true, 0, 0);
      this.chunksGL.push({ vao, posBuf, colBuf, count: c.count, min: c.min, max: c.max });
    }
    gl.bindVertexArray(null);
    this.homeView();
    this.rebuildOverlay();
  }

  /** 颜色缓冲更新（着色模式切换 / 分割着色 / 手动编辑后） */
  refreshColors(): void {
    const gl = this.gl;
    if (!this.cloud) return;
    this.cloud.chunks.forEach((c, i) => {
      const g = this.chunksGL[i];
      if (!g || !c.colors) return;
      gl.bindBuffer(gl.ARRAY_BUFFER, g.colBuf);
      gl.bufferData(gl.ARRAY_BUFFER, c.colors, gl.DYNAMIC_DRAW);
    });
  }

  setPointSize(px: number): void { this.pointSizePx = px; }

  setCircles(circles: OverlayCircle[]): void { this.circles = circles; this.rebuildOverlay(); }
  setExtraSegments(segs: OverlaySeg[]): void { this.extraSegs = segs; this.rebuildOverlay(); }
  setGroundGrid(gm: GroundModel | null, visible: boolean): void {
    this.groundGrid = gm; this.groundGridVisible = visible; this.rebuildOverlay();
  }

  // ---------------- 相机 ----------------

  homeView(): void {
    if (!this.cloud) return;
    const b = this.cloud.bounds;
    this.target = [(b.min[0] + b.max[0]) / 2, (b.min[1] + b.max[1]) / 2, (b.min[2] + b.max[2]) / 2];
    const sx = b.max[0] - b.min[0], sy = b.max[1] - b.min[1], sz = b.max[2] - b.min[2];
    const span = Math.max(sx, sy, sz, 5);
    this.distance = span * 1.35 + 6;
    this.refDist = this.distance;
    this.azimuth = 0.75; this.polar = 0.92;
  }

  flyTo(x: number, y: number, z: number, dist?: number): void {
    const start = { t: [...this.target] as Vec3, d: this.distance };
    const endT: Vec3 = [x, y, z];
    const endD = dist ?? Math.max(6, this.distance * 0.35);
    const t0 = performance.now();
    const dur = 450;
    const step = (now: number) => {
      const k = Math.min(1, (now - t0) / dur);
      const e = 1 - Math.pow(1 - k, 3);
      this.target = [lerp(start.t[0], endT[0], e), lerp(start.t[1], endT[1], e), lerp(start.t[2], endT[2], e)];
      this.distance = lerp(start.d, endD, e);
      if (k < 1 && !this.disposed) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }

  resetView(): void { this.homeView(); }

  private cameraMatrices(): { vp: Mat4; inv: Mat4 | null } {
    const w = this.canvas.clientWidth || 1, h = this.canvas.clientHeight || 1;
    const proj = mat4Perspective(this.fov, w / h, 0.05, 2000);
    const eye: Vec3 = [
      this.target[0] + this.distance * Math.sin(this.polar) * Math.sin(this.azimuth),
      this.target[1] + this.distance * Math.sin(this.polar) * Math.cos(this.azimuth),
      this.target[2] + this.distance * Math.cos(this.polar),
    ];
    const view = mat4LookAt(eye, this.target, [0, 0, 1]);
    const vp = mat4Multiply(proj, view);
    return { vp, inv: mat4Invert(vp) };
  }

  // ---------------- 尺寸 / 渲染循环 ----------------

  private resize(): void {
    const parent = this.canvas.parentElement;
    const w = parent?.clientWidth ?? this.canvas.clientWidth;
    const h = parent?.clientHeight ?? this.canvas.clientHeight;
    if (w === 0 || h === 0) return;
    this.canvas.style.width = `${w}px`;
    this.canvas.style.height = `${h}px`;
    const pw = Math.max(1, Math.round(w * this.dpr));
    const ph = Math.max(1, Math.round(h * this.dpr));
    if (this.canvas.width !== pw || this.canvas.height !== ph) {
      this.canvas.width = pw; this.canvas.height = ph;
    }
  }

  private loop = (): void => {
    if (this.disposed) return;
    this.raf = requestAnimationFrame(this.loop);
    const tStart = performance.now();
    this.render();
    const dt = performance.now() - tStart;
    this.frameMsAvg = this.frameMsAvg * 0.95 + dt * 0.05;
    this.fpsFrames++;
    const now = performance.now();
    if (now - this.fpsLast > 600) {
      this.fps = Math.round((this.fpsFrames * 1000) / (now - this.fpsLast));
      this.fpsFrames = 0; this.fpsLast = now;
      this.adaptCooldown -= 600;
      if (this.frameMsAvg > 34 && this.dpr > 1.01 && this.adaptCooldown <= 0) {
        this.dpr = Math.max(1, this.dpr - 0.25);
        this.adaptCooldown = 2000;
        this.resize();
      }
      this.reportStats();
    }
  };

  private reportStats(): void {
    if (!this.onStats || !this.cloud) return;
    let drawn = 0, vis = 0;
    // 用最近一次渲染的剔除结果（render 中记录）
    drawn = this.lastDrawnPoints; vis = this.lastVisibleChunks;
    this.onStats({
      fps: this.fps, drawnPoints: drawn, totalPoints: this.cloud.pointCount,
      visibleChunks: vis, totalChunks: this.chunksGL.length, dpr: this.dpr,
    });
  }
  private lastDrawnPoints = 0; private lastVisibleChunks = 0;

  private render(): void {
    const gl = this.gl;
    this.resize();
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    const { vp, inv } = this.cameraMatrices();
    this.viewProj = vp; this.invVP = inv;
    const planes = extractPlanes(vp);

    // 点云
    if (this.cloud && this.chunksGL.length) {
      gl.useProgram(this.pointProg);
      gl.uniformMatrix4fv(this.pointLoc.uVP as WebGLUniformLocation, false, vp);
      gl.uniform1f(this.pointLoc.uSizePx as WebGLUniformLocation, this.pointSizePx);
      gl.uniform1f(this.pointLoc.uDpr as WebGLUniformLocation, this.dpr);
      gl.uniform1f(this.pointLoc.uRefDist as WebGLUniformLocation, this.refDist);
      let drawn = 0, vis = 0;
      for (let i = 0; i < this.chunksGL.length; i++) {
        const c = this.chunksGL[i];
        if (!aabbInFrustum(planes, c.min, c.max)) continue;
        vis++; drawn += c.count;
        gl.bindVertexArray(c.vao);
        gl.drawArrays(gl.POINTS, 0, c.count);
      }
      gl.bindVertexArray(null);
      this.lastDrawnPoints = drawn; this.lastVisibleChunks = vis;
    }

    // 叠加线段
    if (this.overlayCount > 0) {
      gl.useProgram(this.lineProg);
      gl.uniformMatrix4fv(this.lineLoc.uVP as WebGLUniformLocation, false, vp);
      gl.bindVertexArray(this.overlayVAO);
      gl.drawArrays(gl.LINES, 0, this.overlayCount);
      gl.bindVertexArray(null);
    }
  }

  // ---------------- 叠加层构建 ----------------

  private rebuildOverlay(): void {
    const segs: OverlaySeg[] = [];
    const pushCircle = (c: OverlayCircle) => {
      const N = 72;
      const col: [number, number, number] = c.highlight ? [1.0, 0.85, 0.25] : [c.color[0] / 255, c.color[1] / 255, c.color[2] / 255];
      const rr = c.highlight ? c.r + 0.06 : c.r;
      for (let i = 0; i < N; i++) {
        const a0 = (i / N) * Math.PI * 2, a1 = ((i + 1) / N) * Math.PI * 2;
        segs.push({
          p0: [c.x + rr * Math.cos(a0), c.y + rr * Math.sin(a0), c.z],
          p1: [c.x + rr * Math.cos(a1), c.y + rr * Math.sin(a1), c.z],
          color: col,
        });
      }
      if (c.highlight) {
        // 圆心十字
        segs.push({ p0: [c.x - 0.12, c.y, c.z], p1: [c.x + 0.12, c.y, c.z], color: [1, 0.85, 0.25] });
        segs.push({ p0: [c.x, c.y - 0.12, c.z], p1: [c.x, c.y + 0.12, c.z], color: [1, 0.85, 0.25] });
      }
    };
    for (const c of this.circles) pushCircle(c);
    for (const s of this.extraSegs) segs.push(s);
    if (this.groundGridVisible && this.groundGrid) {
      const gm = this.groundGrid;
      const gc: [number, number, number] = [0.55, 0.42, 0.24];
      const hAt = (ix: number, iy: number) => gm.heights[iy * gm.cols + ix];
      // 横线（沿 x）
      for (let iy = 0; iy < gm.rows; iy++) {
        for (let ix = 0; ix < gm.cols - 1; ix++) {
          const h0 = hAt(ix, iy), h1 = hAt(ix + 1, iy);
          if (!isFinite(h0) || !isFinite(h1)) continue;
          const y = gm.originY + iy * gm.cell;
          segs.push({ p0: [gm.originX + ix * gm.cell, y, h0], p1: [gm.originX + (ix + 1) * gm.cell, y, h1], color: gc });
        }
      }
      // 竖线（沿 y）
      for (let ix = 0; ix < gm.cols; ix++) {
        for (let iy = 0; iy < gm.rows - 1; iy++) {
          const h0 = hAt(ix, iy), h1 = hAt(ix, iy + 1);
          if (!isFinite(h0) || !isFinite(h1)) continue;
          const x = gm.originX + ix * gm.cell;
          segs.push({ p0: [x, gm.originY + iy * gm.cell, h0], p1: [x, gm.originY + (iy + 1) * gm.cell, h1], color: gc });
        }
      }
    }
    // 交错顶点 pos3 + color3
    const data = new Float32Array(segs.length * 6);
    let o = 0;
    for (const s of segs) {
      data[o++] = s.p0[0]; data[o++] = s.p0[1]; data[o++] = s.p0[2];
      data[o++] = s.color[0]; data[o++] = s.color[1]; data[o++] = s.color[2];
      data[o++] = s.p1[0]; data[o++] = s.p1[1]; data[o++] = s.p1[2];
      data[o++] = s.color[0]; data[o++] = s.color[1]; data[o++] = s.color[2];
    }
    const gl = this.gl;
    gl.bindVertexArray(this.overlayVAO);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.overlayBuf);
    gl.bufferData(gl.ARRAY_BUFFER, data, gl.DYNAMIC_DRAW);
    const stride = 6 * 4;
    gl.enableVertexAttribArray(this.lineLoc.aPos as number);
    gl.vertexAttribPointer(this.lineLoc.aPos as number, 3, gl.FLOAT, false, stride, 0);
    gl.enableVertexAttribArray(this.lineLoc.aColor as number);
    gl.vertexAttribPointer(this.lineLoc.aColor as number, 3, gl.FLOAT, false, stride, 12);
    gl.bindVertexArray(null);
    this.overlayCount = segs.length * 2;
  }

  // ---------------- 射线 / 拾取 ----------------

  rayFromEvent(ev: PointerEvent | MouseEvent): Ray {
    const rect = this.canvas.getBoundingClientRect();
    const nx = ((ev.clientX - rect.left) / rect.width) * 2 - 1;
    const ny = -(((ev.clientY - rect.top) / rect.height) * 2 - 1);
    const inv = this.invVP ?? this.cameraMatrices().inv;
    if (!inv) return { origin: [0, 0, 0], dir: [0, 0, -1] };
    const pNear = mat4Transform(inv, nx, ny, -1);
    const pFar = mat4Transform(inv, nx, ny, 1);
    const ox = pNear[0] / pNear[3], oy = pNear[1] / pNear[3], oz = pNear[2] / pNear[3];
    let dx = pFar[0] / pFar[3] - ox, dy = pFar[1] / pFar[3] - oy, dz = pFar[2] / pFar[3] - oz;
    const dl = Math.hypot(dx, dy, dz) || 1;
    return { origin: [ox, oy, oz], dir: [dx / dl, dy / dl, dz / dl] };
  }

  /** 点云拾取：返回最近点所属树 id（0=地面/未分配） */
  pickTree(ray: Ray, pickRadius = 0.14): number {
    if (!this.cloud) return 0;
    const labels = this.cloud.treeLabels;
    let bestT = Infinity; let bestGlobal = -1;
    let globalBase = 0;
    this.cloud.chunks.forEach((c, ci) => {
      const off = this.cloud!.chunkOffsets?.[ci] ?? globalBase;
      globalBase += c.count;
      const hit = rayAABB(ray.origin[0], ray.origin[1], ray.origin[2], ray.dir[0], ray.dir[1], ray.dir[2], c.min, c.max);
      if (!hit) return;
      const P = c.positions;
      for (let i = 0; i < c.count; i++) {
        const x = P[i * 3], y = P[i * 3 + 1], z = P[i * 3 + 2];
        const vx = x - ray.origin[0], vy = y - ray.origin[1], vz = z - ray.origin[2];
        const t = vx * ray.dir[0] + vy * ray.dir[1] + vz * ray.dir[2];
        if (t < 0 || t > bestT) continue;
        const dist2 = vx * vx + vy * vy + vz * vz - t * t;
        if (dist2 <= pickRadius * pickRadius) { bestT = t; bestGlobal = off + i; }
      }
    });
    if (bestGlobal < 0 || !labels) return 0;
    return labels[bestGlobal] ?? 0;
  }

  /** 射线与 DEM 地面求交（步进 + 二分），用于分割线两点拾取 */
  intersectGround(ray: Ray): Vec3 | null {
    const gm = this.groundGrid ?? this.cloud?.ground ?? null;
    if (!gm) {
      // 退化为包围盒最低水平面
      const z = this.cloud ? this.cloud.bounds.min[2] : 0;
      if (Math.abs(ray.dir[2]) < 1e-6) return null;
      const t = (z - ray.origin[2]) / ray.dir[2];
      if (t < 0) return null;
      return [ray.origin[0] + ray.dir[0] * t, ray.origin[1] + ray.dir[1] * t, z];
    }
    let prevT = 0;
    for (let t = 0; t < 240; t += 0.25) {
      const x = ray.origin[0] + ray.dir[0] * t;
      const y = ray.origin[1] + ray.dir[1] * t;
      const z = ray.origin[2] + ray.dir[2] * t;
      const gh = groundHeightAt(gm, x, y);
      if (z <= gh) {
        let lo = prevT, hi = t;
        for (let k = 0; k < 10; k++) {
          const mid = (lo + hi) / 2;
          const mx = ray.origin[0] + ray.dir[0] * mid;
          const my = ray.origin[1] + ray.dir[1] * mid;
          const mz = ray.origin[2] + ray.dir[2] * mid;
          if (mz <= groundHeightAt(gm, mx, my)) hi = mid; else lo = mid;
        }
        const ft = (lo + hi) / 2;
        return [ray.origin[0] + ray.dir[0] * ft, ray.origin[1] + ray.dir[1] * ft, ray.origin[2] + ray.dir[2] * ft];
      }
      prevT = t;
    }
    return null;
  }

  // ---------------- 指针交互 ----------------

  private onPointerDown = (e: PointerEvent) => {
    this.canvas.setPointerCapture(e.pointerId);
    this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    this.lastX = e.clientX; this.lastY = e.clientY;
    this.dragMoved = false;
    this.dragButton = e.button;
    if (this.pointers.size === 2) {
      const pts = [...this.pointers.values()];
      this.pinchDist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
    }
  };

  private onPointerMove = (e: PointerEvent) => {
    if (!this.pointers.has(e.pointerId)) return;
    const prev = this.pointers.get(e.pointerId)!;
    this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const dx = e.clientX - this.lastX, dy = e.clientY - this.lastY;
    this.lastX = e.clientX; this.lastY = e.clientY;
    if (Math.hypot(e.clientX - prev.x, e.clientY - prev.y) > 0) {
      if (Math.abs(e.clientX - (this._downX ?? e.clientX)) + Math.abs(e.clientY - (this._downY ?? e.clientY)) > 6) this.dragMoved = true;
    }
    if (this.pointers.size === 2) {
      const pts = [...this.pointers.values()];
      const d = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
      if (this.pinchDist > 0) this.distance = clampNum(this.distance * (this.pinchDist / d), 0.5, 800);
      this.pinchDist = d;
      // 双指平移
      this.panBy(dx * 0.5, dy * 0.5);
      return;
    }
    const pan = (e.buttons & 2) || e.shiftKey || this.dragButton === 2;
    if (pan) this.panBy(dx, dy);
    else {
      this.azimuth -= dx * 0.0052;
      this.polar = clampNum(this.polar + dy * 0.0052, 0.06, Math.PI - 0.06);
    }
  };
  private _downX = 0; private _downY = 0;

  private onPointerUp = (e: PointerEvent) => {
    const wasClick = !this.dragMoved && this.pointers.size === 1;
    this.pointers.delete(e.pointerId);
    if (this.canvas.hasPointerCapture(e.pointerId)) this.canvas.releasePointerCapture(e.pointerId);
    if (this.pointers.size < 2) this.pinchDist = 0;
    if (wasClick && e.button === 0) {
      const ray = this.rayFromEvent(e);
      this.onClickRay?.(ray, e);
    }
  };

  private onPointerCancel = (e: PointerEvent) => { this.pointers.delete(e.pointerId); };

  private onWheel = (e: WheelEvent) => {
    e.preventDefault();
    this.distance = clampNum(this.distance * Math.exp(e.deltaY * 0.0011), 0.5, 800);
  };

  private onContextMenu = (e: Event) => e.preventDefault();

  private panBy(dxPx: number, dyPx: number): void {
    const h = this.canvas.clientHeight || 1;
    const worldPerPx = (2 * this.distance * Math.tan(this.fov / 2)) / h;
    // 与 mat4LookAt 一致的相机右/上方向（世界坐标）
    const right: Vec3 = [-Math.cos(this.azimuth), Math.sin(this.azimuth), 0];
    const cp = Math.cos(this.polar), sp = Math.sin(this.polar);
    const up: Vec3 = [-cp * Math.sin(this.azimuth), -cp * Math.cos(this.azimuth), sp];
    this.target[0] += (-dxPx * right[0] + dyPx * up[0]) * worldPerPx;
    this.target[1] += (-dxPx * right[1] + dyPx * up[1]) * worldPerPx;
    this.target[2] += dyPx * up[2] * worldPerPx;
  }

  private bindEvents(): void {
    this.canvas.addEventListener('pointerdown', (e) => { this._downX = e.clientX; this._downY = e.clientY; this.onPointerDown(e); });
    this.canvas.addEventListener('pointermove', this.onPointerMove);
    this.canvas.addEventListener('pointerup', this.onPointerUp);
    this.canvas.addEventListener('pointercancel', this.onPointerCancel);
    this.canvas.addEventListener('wheel', this.onWheel, { passive: false });
    this.canvas.addEventListener('contextmenu', this.onContextMenu);
  }

  dispose(): void {
    this.disposed = true;
    cancelAnimationFrame(this.raf);
    this.ro.disconnect();
    const gl = this.gl;
    for (const c of this.chunksGL) { gl.deleteBuffer(c.posBuf); gl.deleteBuffer(c.colBuf); gl.deleteVertexArray(c.vao); }
    gl.deleteBuffer(this.overlayBuf); gl.deleteVertexArray(this.overlayVAO);
    gl.deleteProgram(this.pointProg); gl.deleteProgram(this.lineProg);
  }
}

function mat4IdentityLike(): Mat4 {
  const m = new Float32Array(16); m[0] = m[5] = m[10] = m[15] = 1; return m;
}
function lerp(a: number, b: number, t: number) { return a + (b - a) * t; }
function clampNum(v: number, lo: number, hi: number) { return v < lo ? lo : v > hi ? hi : v; }
