// 极简 mat4 / 轨道相机 (自研, 无依赖)

export type Mat4 = Float32Array;

export function mat4Identity(): Mat4 {
  const m = new Float32Array(16);
  m[0] = m[5] = m[10] = m[15] = 1;
  return m;
}

export function mat4Perspective(out: Mat4, fovyRad: number, aspect: number, near: number, far: number): Mat4 {
  const f = 1 / Math.tan(fovyRad / 2);
  out.fill(0);
  out[0] = f / aspect;
  out[5] = f;
  out[10] = (far + near) / (near - far);
  out[11] = -1;
  out[14] = (2 * far * near) / (near - far);
  return out;
}

export function mat4LookAt(out: Mat4, eye: number[], center: number[], up: number[]): Mat4 {
  let zx = eye[0] - center[0], zy = eye[1] - center[1], zz = eye[2] - center[2];
  let zl = Math.hypot(zx, zy, zz) || 1;
  zx /= zl; zy /= zl; zz /= zl;
  let xx = up[1] * zz - up[2] * zy;
  let xy = up[2] * zx - up[0] * zz;
  let xz = up[0] * zy - up[1] * zx;
  const xl = Math.hypot(xx, xy, xz) || 1;
  xx /= xl; xy /= xl; xz /= xl;
  const yx = zy * xz - zz * xy;
  const yy = zz * xx - zx * xz;
  const yz = zx * xy - zy * xx;
  out[0] = xx; out[1] = yx; out[2] = zx; out[3] = 0;
  out[4] = xy; out[5] = yy; out[6] = zy; out[7] = 0;
  out[8] = xz; out[9] = yz; out[10] = zz; out[11] = 0;
  out[12] = -(xx * eye[0] + xy * eye[1] + xz * eye[2]);
  out[13] = -(yx * eye[0] + yy * eye[1] + yz * eye[2]);
  out[14] = -(zx * eye[0] + zy * eye[1] + zz * eye[2]);
  out[15] = 1;
  return out;
}

export function mat4Multiply(out: Mat4, a: Mat4, b: Mat4): Mat4 {
  const a00 = a[0], a01 = a[1], a02 = a[2], a03 = a[3];
  const a10 = a[4], a11 = a[5], a12 = a[6], a13 = a[7];
  const a20 = a[8], a21 = a[9], a22 = a[10], a23 = a[11];
  const a30 = a[12], a31 = a[13], a32 = a[14], a33 = a[15];
  for (let i = 0; i < 4; i++) {
    const b0 = b[i * 4], b1 = b[i * 4 + 1], b2 = b[i * 4 + 2], b3 = b[i * 4 + 3];
    out[i * 4] = b0 * a00 + b1 * a10 + b2 * a20 + b3 * a30;
    out[i * 4 + 1] = b0 * a01 + b1 * a11 + b2 * a21 + b3 * a31;
    out[i * 4 + 2] = b0 * a02 + b1 * a12 + b2 * a22 + b3 * a32;
    out[i * 4 + 3] = b0 * a03 + b1 * a13 + b2 * a23 + b3 * a33;
  }
  return out;
}

/** 把世界点投影到画布像素坐标; 返回 [sx, sy, depth(clip w)] 或 null (在相机后) */
export function projectToScreen(
  vp: Mat4, x: number, y: number, z: number, width: number, height: number,
): [number, number, number] | null {
  const cx = vp[0] * x + vp[4] * y + vp[8] * z + vp[12];
  const cy = vp[1] * x + vp[5] * y + vp[9] * z + vp[13];
  const cw = vp[3] * x + vp[7] * y + vp[11] * z + vp[15];
  if (cw <= 0.0001) return null;
  const nx = cx / cw;
  const ny = cy / cw;
  return [(nx * 0.5 + 0.5) * width, (1 - (ny * 0.5 + 0.5)) * height, cw];
}

/** 视锥平面 (从 VP 矩阵提取), 用于球包围体剔除 */
export function extractFrustumPlanes(vp: Mat4): Float32Array {
  // 6 平面: 行? 标准 Gribb-Hartmann 从列向量矩阵取行
  const p = new Float32Array(24);
  const row = (i: number) => [vp[i], vp[4 + i], vp[8 + i], vp[12 + i]];
  const r0 = row(0), r1 = row(1), r2 = row(2), r3 = row(3);
  const set = (idx: number, a: number[], sign: number) => {
    const x = r3[0] + sign * a[0];
    const y = r3[1] + sign * a[1];
    const z = r3[2] + sign * a[2];
    const w = r3[3] + sign * a[3];
    const l = Math.hypot(x, y, z) || 1;
    p[idx * 4] = x / l; p[idx * 4 + 1] = y / l; p[idx * 4 + 2] = z / l; p[idx * 4 + 3] = w / l;
  };
  set(0, r0, 1);   // left
  set(1, r0, -1);  // right
  set(2, r1, 1);   // bottom
  set(3, r1, -1);  // top
  set(4, r2, 1);   // near
  set(5, r2, -1);  // far
  return p;
}

export function sphereInFrustum(planes: Float32Array, cx: number, cy: number, cz: number, r: number): boolean {
  for (let i = 0; i < 6; i++) {
    const d = planes[i * 4] * cx + planes[i * 4 + 1] * cy + planes[i * 4 + 2] * cz + planes[i * 4 + 3];
    if (d < -r) return false;
  }
  return true;
}

export interface CameraState {
  target: [number, number, number];
  yaw: number;   // 绕 Z? 我们的场景 Z 是高程 (林业坐标 x,y 平面, z 高)
  pitch: number;
  distance: number;
  fov: number;
}

/**
 * 轨道相机: 林业点云用 Z 轴朝上 (数据坐标 x/y 平面, z 高程)。
 * yaw=0 时相机位于 +Y 方向? 定义: eye = target + dist * (cos(pitch)*sin(yaw)? ...)
 * 采用: 水平方向角 yaw 绕 Z 轴; pitch 为仰角 (0 = 水平, PI/2 = 俯视)。
 */
export class OrbitCamera {
  target: [number, number, number] = [10, 10, 4];
  yaw = -Math.PI * 0.75;
  pitch = 0.62;
  distance = 34;
  fov = (55 * Math.PI) / 180;
  near = 0.05;
  far = 2000;

  // 动画目标
  private anim: {
    t0: number; dur: number;
    fromTarget: [number, number, number]; toTarget: [number, number, number];
    fromDist: number; toDist: number;
    fromYaw: number; toYaw: number; fromPitch: number; toPitch: number;
  } | null = null;

  eye(): [number, number, number] {
    const cp = Math.cos(this.pitch);
    return [
      this.target[0] + this.distance * cp * Math.cos(this.yaw),
      this.target[1] + this.distance * cp * Math.sin(this.yaw),
      this.target[2] + this.distance * Math.sin(this.pitch),
    ];
  }

  matrices(aspect: number): { proj: Mat4; view: Mat4; vp: Mat4; eye: [number, number, number] } {
    const proj = mat4Perspective(mat4Identity(), this.fov, aspect, this.near, this.far);
    const eye = this.eye();
    const view = mat4LookAt(mat4Identity(), eye, this.target, [0, 0, 1]);
    const vp = mat4Multiply(mat4Identity(), proj, view);
    return { proj, view, vp, eye };
  }

  rotate(dxPixels: number, dyPixels: number, width: number, height: number) {
    const k = 2 * Math.PI / Math.max(300, Math.min(width, height));
    this.yaw -= dxPixels * k * 0.6;
    this.pitch = Math.max(0.05, Math.min(1.55, this.pitch + dyPixels * k * 0.6));
    this.anim = null;
  }

  pan(dxPixels: number, dyPixels: number, width: number, height: number) {
    // 相机右向量与上向量 (Z 上) 在目标平面的投影
    const eye = this.eye();
    let fx = this.target[0] - eye[0], fy = this.target[1] - eye[1], fz = this.target[2] - eye[2];
    const fl = Math.hypot(fx, fy, fz) || 1;
    fx /= fl; fy /= fl; fz /= fl;
    // right = normalize(cross(forward, upZ))
    let rx = fy * 1 - fz * 0; // cross(f, (0,0,1)) = (fy*1 - fz*0, fz*0 - fx*1, fx*0 - fy*0)
    let ry = -fx;
    let rz = 0;
    const rl = Math.hypot(rx, ry, rz) || 1;
    rx /= rl; ry /= rl; rz /= rl;
    // up-ish = cross(right, forward)
    const ux = ry * fz - rz * fy;
    const uy = rz * fx - rx * fz;
    const uz = rx * fy - ry * fx;
    const scale = this.distance * Math.tan(this.fov / 2) * 2 / Math.max(1, height);
    this.target[0] += (-rx * dxPixels + ux * dyPixels) * scale;
    this.target[1] += (-ry * dxPixels + uy * dyPixels) * scale;
    this.target[2] += (-rz * dxPixels + uz * dyPixels) * scale;
    this.anim = null;
  }

  zoom(factor: number) {
    this.distance = Math.max(0.3, Math.min(500, this.distance * factor));
    this.anim = null;
  }

  /** 平滑聚焦到某点 */
  frameTo(x: number, y: number, z: number, distance = 12, now = performance.now()) {
    this.anim = {
      t0: now, dur: 650,
      fromTarget: [...this.target] as [number, number, number],
      toTarget: [x, y, z],
      fromDist: this.distance, toDist: distance,
      fromYaw: this.yaw, toYaw: this.yaw,
      fromPitch: this.pitch, toPitch: Math.max(0.25, Math.min(1.2, this.pitch)),
    };
  }

  updateAnim(now: number): boolean {
    if (!this.anim) return false;
    const a = this.anim;
    let t = (now - a.t0) / a.dur;
    if (t >= 1) {
      this.target = [...a.toTarget] as [number, number, number];
      this.distance = a.toDist;
      this.anim = null;
      return true;
    }
    t = t * t * (3 - 2 * t); // smoothstep
    this.target[0] = a.fromTarget[0] + (a.toTarget[0] - a.fromTarget[0]) * t;
    this.target[1] = a.fromTarget[1] + (a.toTarget[1] - a.fromTarget[1]) * t;
    this.target[2] = a.fromTarget[2] + (a.toTarget[2] - a.fromTarget[2]) * t;
    this.distance = a.fromDist + (a.toDist - a.fromDist) * t;
    return true;
  }
}
