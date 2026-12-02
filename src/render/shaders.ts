// GLSL ES 3.00 着色器 (WebGL2)

export const POINT_VS = `#version 300 es
precision highp float;

layout(location = 0) in vec3 aPos;
layout(location = 1) in float aH;
layout(location = 2) in float aTree;
layout(location = 3) in float aCls;

uniform mat4 uProj;
uniform mat4 uView;
uniform float uPointSize;   // 基础点大小 (CSS px)
uniform float uDpr;         // devicePixelRatio
uniform float uSizeScale;   // 距离衰减系数

out float vH;
out float vTree;
out float vCls;
out float vViewZ;

void main() {
  vec4 mv = uView * vec4(aPos, 1.0);
  gl_Position = uProj * mv;
  vViewZ = -mv.z;
  vH = aH;
  vTree = aTree;
  vCls = aCls;
  // 透视衰减: 近大远小, 并限制上下限避免近点变成巨块
  float sz = uPointSize * uDpr * (uSizeScale / max(vViewZ, 0.1));
  gl_PointSize = clamp(sz, 1.0 * uDpr, 9.0 * uDpr);
}`;

export const POINT_FS = `#version 300 es
precision highp float;

in float vH;
in float vTree;
in float vCls;
in float vViewZ;

uniform int uMode;        // 0=高度着色 1=分类 2=树色
uniform float uHMin;
uniform float uHMax;
uniform sampler2D uTreeTex;
uniform float uOpacity;
uniform int uPick;        // 1=GPU 点选输出 treeId 编码

out vec4 outColor;

vec3 heightRamp(float t) {
  t = clamp(t, 0.0, 1.0);
  vec3 c0 = vec3(0.10, 0.32, 0.55);
  vec3 c1 = vec3(0.12, 0.62, 0.42);
  vec3 c2 = vec3(0.85, 0.78, 0.22);
  vec3 c3 = vec3(0.86, 0.24, 0.18);
  if (t < 0.30) return mix(c0, c1, t / 0.30);
  if (t < 0.60) return mix(c1, c2, (t - 0.30) / 0.30);
  return mix(c2, c3, (t - 0.60) / 0.40);
}

vec3 classColor(float c) {
  if (c < 0.5) return vec3(0.42, 0.36, 0.28);   // 地面 土褐
  if (c < 1.5) return vec3(0.55, 0.34, 0.18);   // 树干 棕
  if (c < 2.5) return vec3(0.16, 0.52, 0.28);   // 树冠 绿
  if (c < 3.5) return vec3(0.45, 0.62, 0.25);   // 灌木 浅绿
  return vec3(0.62, 0.65, 0.70);                // 其他 灰
}

// 24bit treeId -> RGB (id+1, 0 保留给背景/未选)
vec3 encodeId(float id) {
  float v = floor(id + 1.0);
  float r = mod(v, 256.0);
  float g = mod(floor(v / 256.0), 256.0);
  float b = mod(floor(v / 65536.0), 256.0);
  return vec3(r / 255.0, g / 255.0, b / 255.0);
}

void main() {
  vec2 pc = gl_PointCoord - vec2(0.5);
  float d = length(pc);
  if (d > 0.5) discard;
  float edge = smoothstep(0.5, 0.32, d);

  if (uPick == 1) {
    // 点选通道: 输出树 id 编码 (无抗锯齿混合, 供 readPixels)
    outColor = vec4(encodeId(vTree), 1.0);
    return;
  }

  vec3 col;
  if (uMode == 0) {
    float t = (vH - uHMin) / max(0.001, uHMax - uHMin);
    col = heightRamp(t);
  } else if (uMode == 1) {
    col = classColor(vCls);
    // 树冠按高度轻微明暗
    if (vCls > 1.5 && vCls < 2.5) col *= 0.85 + 0.3 * clamp(vH / 15.0, 0.0, 1.0);
  } else {
    if (vTree < 0.5) {
      col = vec3(0.36, 0.40, 0.47); // 未分配
    } else {
      // 树色查找纹理 (宽度 = 调色板大小, 最近邻)
      float u = (vTree + 0.5) / float(textureSize(uTreeTex, 0).x);
      col = texture(uTreeTex, vec2(u, 0.5)).rgb;
    }
  }
  // 轻微深度暗化, 增强层次
  col *= 0.82 + 0.18 * edge;
  outColor = vec4(col, edge * uOpacity);
}`;

export const MESH_VS = `#version 300 es
precision highp float;
layout(location = 0) in vec3 aPos;
layout(location = 1) in vec3 aNormal;
uniform mat4 uProj;
uniform mat4 uView;
out vec3 vN;
out vec3 vPos;
void main() {
  vec4 wp = vec4(aPos, 1.0);
  vPos = aPos;
  vN = aNormal;
  gl_Position = uProj * uView * wp;
}`;

export const MESH_FS = `#version 300 es
precision highp float;
in vec3 vN;
in vec3 vPos;
uniform vec3 uColor;
uniform float uAlpha;
uniform int uWire;
out vec4 outColor;
void main() {
  if (uWire == 1) { outColor = vec4(uColor, uAlpha); return; }
  vec3 n = normalize(vN);
  vec3 lightDir = normalize(vec3(0.4, -0.5, 0.9));
  float diff = max(dot(n, lightDir), 0.0);
  float amb = 0.55;
  vec3 col = uColor * (amb + 0.45 * diff);
  outColor = vec4(col, uAlpha);
}`;

export const LINE_VS = `#version 300 es
precision highp float;
layout(location = 0) in vec3 aPos;
uniform mat4 uProj;
uniform mat4 uView;
void main() { gl_Position = uProj * uView * vec4(aPos, 1.0); }`;

export const LINE_FS = `#version 300 es
precision highp float;
uniform vec3 uColor;
uniform float uAlpha;
out vec4 outColor;
void main() { outColor = vec4(uColor, uAlpha); }`;
