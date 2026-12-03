// Nicht-destruktive Bildbearbeitung auf der GPU (WebGL2).
// Filterketten werden im Picasa-Format gespeichert, z.B. "crop64=1,30a7…;tilt=1,0.05,0.0;bw=1;"

// ---------------------------------------------------------------------------
// Filterkette
// ---------------------------------------------------------------------------

export const MAX_TILT_DEG = 45; // Annahme: Picasa-Wert ±1 entspricht ±45°

export const FILTER_NAMES = {
  crop64: 'Zuschneiden', tilt: 'Ausrichten', autolight: 'Auto-Kontrast', autocontrast: 'Auto-Kontrast', autocolor: 'Auto-Farbe',
  enhance: 'Auf gut Glück', fill: 'Aufhelllicht', finetune2: 'Feinabstimmung', finetune: 'Feinabstimmung', bw: 'Schwarzweiß',
  sepia: 'Sepia', warm: 'Wärmer', grain2: 'Filmkörnung', grain: 'Filmkörnung', sat: 'Sättigung', unsharp2: 'Schärfen', unsharp: 'Schärfen',
  tint: 'Färbung', ansel: 'Gefiltertes S/W', radsat: 'Fokussiertes S/W', radblur: 'Weichzeichnen', glow2: 'Glühen', glow: 'Glühen',
  dir_tint: 'Verlaufsfarbton', redeye: 'Rote Augen', retouch: 'Retusche', picnik: 'Creative Kit', save: 'Gespeichert',
};

export function parseFilters(str) {
  return (str || '')
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => {
      const eq = s.indexOf('=');
      const id = eq < 0 ? s : s.slice(0, eq);
      const parts = eq < 0 ? ['1'] : s.slice(eq + 1).split(',');
      return { id: id.trim(), on: parts[0] !== '0', args: parts.slice(1) };
    });
}

export function formatFilters(list) {
  return list.map((f) => `${f.id}=${f.on ? 1 : 0}${f.args.length ? `,${f.args.join(',')}` : ''};`).join('');
}

export const num = (v) => Number(v).toFixed(6);

export function hexToRgb(h) {
  const s = (h || '').replace(/^#/, '');
  const v = s.length >= 8 ? s.slice(-6) : s.padStart(6, '0');
  const n = parseInt(v, 16);
  if (Number.isNaN(n)) return [1, 1, 1];
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}
export function rgbToHex([r, g, b]) {
  const c = (x) => Math.round(Math.max(0, Math.min(1, x)) * 255).toString(16).padStart(2, '0');
  return `ff${c(r)}${c(g)}${c(b)}`;
}

// rect64: 4 × 16 Bit (links, oben, rechts, unten)
export function parseRect64(hex) {
  const h = (hex || '').replace(/^rect64\(|\)$/g, '').padStart(16, '0');
  if (!/^[0-9a-f]{16}$/i.test(h)) return null;
  const v = (i) => parseInt(h.slice(i * 4, i * 4 + 4), 16) / 65535;
  const [l, t, r, b] = [v(0), v(1), v(2), v(3)];
  if (r <= l || b <= t) return null;
  return [l, t, r - l, b - t];
}
export function formatRect64([x, y, w, h]) {
  const c = (v) => Math.round(Math.max(0, Math.min(1, v)) * 65535).toString(16).padStart(4, '0');
  return `${c(x)}${c(y)}${c(x + w)}${c(y + h)}`;
}

/** Wandelt Filterliste + Statistik in Shader-Parameter um. */
export function buildParams(list, rotate, stats, { skipCrop = false, extra = null } = {}) {
  const p = {
    rot: ((rotate % 4) + 4) % 4, angle: 0, crop: [0, 0, 1, 1],
    lo: [0, 0, 0], hi: [1, 1, 1], fill: 0, hl: 0, sh: 0, temp: 0, gain: [1, 1, 1],
    sat: 0, warm: 0, mono: 0, ansel: [0.299, 0.587, 0.114], tint: [1, 1, 1, 0],
    focal: [0.5, 0.5, -1, 0], grad: [0.5, 0.5, 0.5, 0], gradColor: [1, 1, 1],
    sharp: 0, soft: [0.5, 0.5, 0.3, 0], glow: [0, 0], grain: 0,
  };
  const all = extra ? [...list, extra] : list;
  const n = (a, i, d = 0) => (a[i] === undefined || a[i] === '' ? d : Number(a[i]));
  const levels = (mode) => {
    if (!stats) return;
    if (mode === 'light') {
      p.lo = [stats.lumLo, stats.lumLo, stats.lumLo];
      p.hi = [stats.lumHi, stats.lumHi, stats.lumHi];
    } else {
      p.lo = [...stats.lo];
      p.hi = [...stats.hi];
    }
  };
  for (const f of all) {
    if (!f.on) continue;
    const a = f.args;
    switch (f.id) {
      case 'crop64': if (!skipCrop) { const r = parseRect64(a[0]); if (r) p.crop = r; } break;
      case 'tilt': p.angle = (n(a, 0) * MAX_TILT_DEG * Math.PI) / 180; break;
      case 'autolight': case 'autocontrast': levels('light'); break;
      case 'autocolor': case 'enhance': levels('color'); break;
      case 'fill': p.fill += n(a, 0); break;
      case 'finetune': case 'finetune2':
        p.fill += n(a, 0); p.hl += n(a, 1); p.sh += n(a, 2);
        if (a[3] && stats) {
          const c = hexToRgb(a[3]);
          const l = 0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2];
          if (l > 0.02 && Math.min(...c) > 0.01 && !/^f*$/i.test(a[3])) p.gain = c.map((x) => Math.max(0.5, Math.min(2, l / x)));
        }
        p.temp += n(a, 4); break;
      case 'bw': p.mono = 1; break;
      case 'sepia': p.mono = 2; break;
      case 'ansel': p.mono = 3; { const c = hexToRgb(a[0] || 'ff555555'); const s = c[0] + c[1] + c[2] || 1; p.ansel = c.map((x) => x / s); } break;
      case 'warm': p.warm = 1; break;
      case 'grain': case 'grain2': p.grain = 0.09; break;
      case 'sat': p.sat += n(a, 0, 0.2); break;
      case 'unsharp': case 'unsharp2': p.sharp += n(a, 0, 0.6); break;
      case 'tint': { const c = hexToRgb(a[1] || 'ff7bb4d8'); p.tint = [...c, 1 - Math.max(0, Math.min(1, n(a, 0, 0)))]; break; }
      case 'radsat': p.focal = [n(a, 3, 0.5), n(a, 4, 0.5), Math.max(0.02, n(a, 0, 0.1) + 0.15), n(a, 1, 0)]; break;
      case 'radblur': p.soft = [n(a, 3, 0.5), n(a, 4, 0.5), Math.max(0.02, n(a, 0, 0.1) + 0.1), Math.max(0.05, (n(a, 1, 0) + 1) / 2)]; break;
      case 'glow': case 'glow2': p.glow = [n(a, 0, 0.65), n(a, 1, 0.3)]; break;
      case 'dir_tint': p.grad = [n(a, 3, 0.5), n(a, 4, 0.5), n(a, 0, 0.25), n(a, 1, 0.25)]; p.gradColor = hexToRgb(a[5] || 'ff7bb4d8'); break;
      default: break;
    }
  }
  return p;
}

/** Bildstatistik für Auto-Kontrast/Auto-Farbe (Perzentile aus kleiner Kopie). */
export function computeStats(bitmap) {
  const s = 256 / Math.max(bitmap.width, bitmap.height);
  const w = Math.max(1, Math.round(bitmap.width * Math.min(1, s)));
  const h = Math.max(1, Math.round(bitmap.height * Math.min(1, s)));
  const cv = new OffscreenCanvas(w, h);
  const ctx = cv.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(bitmap, 0, 0, w, h);
  const d = ctx.getImageData(0, 0, w, h).data;
  const hist = [new Uint32Array(256), new Uint32Array(256), new Uint32Array(256), new Uint32Array(256)];
  for (let i = 0; i < d.length; i += 4) {
    hist[0][d[i]]++; hist[1][d[i + 1]]++; hist[2][d[i + 2]]++;
    hist[3][Math.round(0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2])]++;
  }
  const total = w * h;
  const pct = (hst, q) => {
    let acc = 0;
    for (let i = 0; i < 256; i++) { acc += hst[i]; if (acc >= q * total) return i / 255; }
    return 1;
  };
  const lo = [0, 1, 2].map((c) => pct(hist[c], 0.004));
  const hi = [0, 1, 2].map((c) => pct(hist[c], 0.996));
  for (let c = 0; c < 3; c++) if (hi[c] - lo[c] < 0.1) { lo[c] = 0; hi[c] = 1; }
  let lumLo = pct(hist[3], 0.004);
  let lumHi = pct(hist[3], 0.996);
  if (lumHi - lumLo < 0.1) { lumLo = 0; lumHi = 1; }
  return { lo, hi, lumLo, lumHi, small: { w, h, data: d } };
}

// ---------------------------------------------------------------------------
// Renderer
// ---------------------------------------------------------------------------

const VS = `#version 300 es
in vec2 a_uv; uniform vec4 u_rect; out vec2 v_uv;
void main(){ v_uv=a_uv; gl_Position=vec4(mix(u_rect.x,u_rect.z,a_uv.x), mix(u_rect.y,u_rect.w,a_uv.y), 0., 1.); }`;

const FS_COLOR = `#version 300 es
precision highp float;
in vec2 v_uv; out vec4 o;
uniform sampler2D u_src;
uniform vec4 u_crop; uniform vec2 u_rdim; uniform float u_angle; uniform float u_scale; uniform int u_rot;
uniform vec3 u_lo; uniform vec3 u_hi; uniform float u_fill; uniform float u_hl; uniform float u_sh; uniform float u_temp; uniform vec3 u_gain;
uniform float u_sat; uniform float u_warm; uniform int u_mono; uniform vec3 u_ansel; uniform vec4 u_tint;
uniform vec4 u_focal; uniform vec4 u_grad; uniform vec3 u_gradColor; uniform float u_aspect;
float lum(vec3 c){ return dot(c, vec3(0.299, 0.587, 0.114)); }
vec2 srcUV(vec2 uv){
  vec2 p = u_crop.xy + uv * u_crop.zw;
  vec2 q = (p - 0.5) * u_rdim;
  float c = cos(-u_angle), s = sin(-u_angle);
  q = vec2(c*q.x - s*q.y, s*q.x + c*q.y) / u_scale;
  vec2 r = q / u_rdim + 0.5;
  if (u_rot == 1) return vec2(r.y, 1.0 - r.x);
  if (u_rot == 2) return vec2(1.0 - r.x, 1.0 - r.y);
  if (u_rot == 3) return vec2(1.0 - r.y, r.x);
  return r;
}
void main(){
  vec3 c = texture(u_src, srcUV(v_uv)).rgb;
  c = clamp((c - u_lo) / max(u_hi - u_lo, vec3(0.02)), 0.0, 1.0);
  c = clamp((c - u_sh) / max(1.0 - u_sh - u_hl, 0.05), 0.0, 1.0);
  if (u_fill > 0.0) c = 1.0 - pow(1.0 - c, vec3(1.0 + u_fill * 2.0));
  c *= vec3(1.0 + 0.12 * u_temp, 1.0, 1.0 - 0.12 * u_temp) * u_gain;
  c = clamp(c, 0.0, 1.0);
  c = clamp(mix(vec3(lum(c)), c, 1.0 + u_sat), 0.0, 1.0);
  if (u_warm > 0.0) { c *= vec3(1.08, 1.0, 0.88); c = clamp(mix(vec3(lum(c)), c, 1.12), 0.0, 1.0); }
  float l = lum(c);
  if (u_mono == 1) c = vec3(l);
  else if (u_mono == 2) c = clamp(vec3(l) * vec3(1.07, 0.95, 0.75) + vec3(0.04, 0.02, 0.0), 0.0, 1.0);
  else if (u_mono == 3) c = vec3(clamp(dot(c, u_ansel), 0.0, 1.0));
  if (u_tint.a > 0.0) {
    vec3 t = clamp(vec3(lum(c)) * u_tint.rgb / max(lum(u_tint.rgb), 0.1), 0.0, 1.0);
    c = mix(c, t, u_tint.a);
  }
  if (u_focal.z > 0.0) {
    float d = length((v_uv - u_focal.xy) * vec2(u_aspect, 1.0));
    float m = smoothstep(u_focal.z, u_focal.z + mix(0.6, 0.02, u_focal.w), d);
    c = mix(c, vec3(lum(c)), m);
  }
  if (u_grad.w > 0.0) {
    float m = 1.0 - smoothstep(u_grad.y - u_grad.z * 0.5, u_grad.y + u_grad.z * 0.5 + 0.001, v_uv.y);
    c = clamp(mix(c, c * u_gradColor * 1.6, m * u_grad.w * 1.5), 0.0, 1.0);
  }
  o = vec4(c, 1.0);
}`;

const FS_BLUR = `#version 300 es
precision highp float;
in vec2 v_uv; out vec4 o; uniform sampler2D u_t; uniform vec2 u_dir;
const float w[5] = float[](0.227027, 0.1945946, 0.1216216, 0.054054, 0.016216);
void main(){
  vec3 c = texture(u_t, v_uv).rgb * w[0];
  for (int i = 1; i < 5; i++) {
    c += texture(u_t, v_uv + u_dir * float(i)).rgb * w[i];
    c += texture(u_t, v_uv - u_dir * float(i)).rgb * w[i];
  }
  o = vec4(c, 1.0);
}`;

const FS_COMPOSE = `#version 300 es
precision highp float;
in vec2 v_uv; out vec4 o;
uniform sampler2D u_a; uniform sampler2D u_b; uniform vec2 u_texel; uniform float u_sharp;
uniform vec4 u_soft; uniform vec2 u_glow; uniform float u_grain; uniform float u_aspect; uniform float u_gscale;
void main(){
  vec3 c = texture(u_a, v_uv).rgb;
  if (u_sharp > 0.0) {
    vec3 n = (texture(u_a, v_uv + vec2(u_texel.x, 0.0)).rgb + texture(u_a, v_uv - vec2(u_texel.x, 0.0)).rgb +
              texture(u_a, v_uv + vec2(0.0, u_texel.y)).rgb + texture(u_a, v_uv - vec2(0.0, u_texel.y)).rgb) * 0.25;
    c = clamp(c + u_sharp * 1.5 * (c - n), 0.0, 1.0);
  }
  vec3 bl = texture(u_b, v_uv).rgb;
  if (u_soft.w > 0.0) {
    float d = length((v_uv - u_soft.xy) * vec2(u_aspect, 1.0));
    c = mix(c, bl, smoothstep(u_soft.z, u_soft.z + 0.35, d) * clamp(u_soft.w, 0.0, 1.0));
  }
  if (u_glow.x > 0.0) c = 1.0 - (1.0 - c) * (1.0 - bl * u_glow.x * 0.7);
  if (u_grain > 0.0) {
    vec2 g = floor(gl_FragCoord.xy / u_gscale);
    float n = fract(sin(dot(g, vec2(12.9898, 78.233))) * 43758.5453);
    c += (n - 0.5) * u_grain;
  }
  o = vec4(clamp(c, 0.0, 1.0), 1.0);
}`;

const FS_SCREEN = `#version 300 es
precision highp float;
in vec2 v_uv; out vec4 o; uniform sampler2D u_t;
void main(){ o = vec4(texture(u_t, v_uv).rgb, 1.0); }`;

function compile(gl, vs, fs) {
  const mk = (type, src) => {
    const s = gl.createShader(type);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
    return s;
  };
  const p = gl.createProgram();
  gl.attachShader(p, mk(gl.VERTEX_SHADER, vs));
  gl.attachShader(p, mk(gl.FRAGMENT_SHADER, fs));
  gl.bindAttribLocation(p, 0, 'a_uv');
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
  const u = {};
  const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
  for (let i = 0; i < n; i++) {
    const info = gl.getActiveUniform(p, i);
    u[info.name.replace(/\[0\]$/, '')] = gl.getUniformLocation(p, info.name);
  }
  return { p, u };
}

/** Geometrie: Größe nach Drehung/Ausrichten/Zuschnitt. */
export function geometry(srcW, srcH, params) {
  const rw = params.rot % 2 ? srcH : srcW;
  const rh = params.rot % 2 ? srcW : srcH;
  const a = Math.abs(params.angle);
  const scale = Math.max((rw * Math.cos(a) + rh * Math.sin(a)) / rw, (rw * Math.sin(a) + rh * Math.cos(a)) / rh);
  return { rw, rh, scale, ow: Math.max(1, rw * params.crop[2]), oh: Math.max(1, rh * params.crop[3]) };
}

/** Zuordnung Ausgabe-Koordinate → Quellbild-Koordinate (0..1), identisch zum Shader. */
export function outputToSource(u, v, srcW, srcH, params) {
  const g = geometry(srcW, srcH, params);
  const px = params.crop[0] + u * params.crop[2];
  const py = params.crop[1] + v * params.crop[3];
  let qx = (px - 0.5) * g.rw;
  let qy = (py - 0.5) * g.rh;
  const c = Math.cos(-params.angle);
  const s = Math.sin(-params.angle);
  [qx, qy] = [(c * qx - s * qy) / g.scale, (s * qx + c * qy) / g.scale];
  const rx = qx / g.rw + 0.5;
  const ry = qy / g.rh + 0.5;
  switch (params.rot) {
    case 1: return [ry, 1 - rx];
    case 2: return [1 - rx, 1 - ry];
    case 3: return [1 - ry, rx];
    default: return [rx, ry];
  }
}

export class Renderer {
  constructor(canvas) {
    this.canvas = canvas;
    const gl = canvas.getContext('webgl2', { preserveDrawingBuffer: true, antialias: false, premultipliedAlpha: false });
    if (!gl) throw new Error('WebGL2 wird nicht unterstützt');
    this.gl = gl;
    this.maxTex = gl.getParameter(gl.MAX_TEXTURE_SIZE);
    this.pColor = compile(gl, VS, FS_COLOR);
    this.pBlur = compile(gl, VS, FS_BLUR);
    this.pCompose = compile(gl, VS, FS_COMPOSE);
    this.pScreen = compile(gl, VS, FS_SCREEN);
    this.vao = gl.createVertexArray();
    gl.bindVertexArray(this.vao);
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    this.targets = {};
    this.src = null;
    this.lastRect = null;
  }

  setImage(bitmap) {
    const gl = this.gl;
    if (this.src) gl.deleteTexture(this.src);
    this.src = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.src);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, bitmap);
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    this.srcW = bitmap.width;
    this.srcH = bitmap.height;
  }

  target(name, w, h, mip = false) {
    const gl = this.gl;
    let t = this.targets[name];
    if (t && t.w === w && t.h === h) return t;
    if (t) { gl.deleteTexture(t.tex); gl.deleteFramebuffer(t.fb); }
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    const levels = mip ? Math.floor(Math.log2(Math.max(w, h))) + 1 : 1;
    gl.texStorage2D(gl.TEXTURE_2D, levels, gl.RGBA8, w, h);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, mip ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    const fb = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    t = { tex, fb, w, h, mip };
    this.targets[name] = t;
    return t;
  }

  draw(prog, target, rect = [-1, -1, 1, 1]) {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, target ? target.fb : null);
    if (target) gl.viewport(0, 0, target.w, target.h);
    gl.uniform4f(prog.u.u_rect, ...rect);
    gl.bindVertexArray(this.vao);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  bindTex(unit, tex) {
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, tex);
  }

  /** Rendert die Filterkette in Ziel "final" mit langer Kante ≤ maxSide. */
  process(params, maxSide) {
    const gl = this.gl;
    const g = geometry(this.srcW, this.srcH, params);
    const limit = Math.min(maxSide, this.maxTex);
    const f = Math.min(1, limit / Math.max(g.ow, g.oh));
    const w = Math.max(1, Math.round(g.ow * f));
    const h = Math.max(1, Math.round(g.oh * f));
    const A = this.target('a', w, h);
    // 1) Geometrie + Farbe
    const P = this.pColor;
    gl.useProgram(P.p);
    this.bindTex(0, this.src);
    gl.uniform1i(P.u.u_src, 0);
    gl.uniform4f(P.u.u_crop, ...params.crop);
    gl.uniform2f(P.u.u_rdim, g.rw, g.rh);
    gl.uniform1f(P.u.u_angle, params.angle);
    gl.uniform1f(P.u.u_scale, g.scale);
    gl.uniform1i(P.u.u_rot, params.rot);
    gl.uniform3f(P.u.u_lo, ...params.lo);
    gl.uniform3f(P.u.u_hi, ...params.hi);
    gl.uniform1f(P.u.u_fill, params.fill);
    gl.uniform1f(P.u.u_hl, params.hl);
    gl.uniform1f(P.u.u_sh, params.sh);
    gl.uniform1f(P.u.u_temp, params.temp);
    gl.uniform3f(P.u.u_gain, ...params.gain);
    gl.uniform1f(P.u.u_sat, params.sat);
    gl.uniform1f(P.u.u_warm, params.warm);
    gl.uniform1i(P.u.u_mono, params.mono);
    gl.uniform3f(P.u.u_ansel, ...params.ansel);
    gl.uniform4f(P.u.u_tint, ...params.tint);
    gl.uniform4f(P.u.u_focal, ...params.focal);
    gl.uniform4f(P.u.u_grad, ...params.grad);
    gl.uniform3f(P.u.u_gradColor, ...params.gradColor);
    gl.uniform1f(P.u.u_aspect, w / h);
    this.draw(P, A);
    // 2) Unschärfe (für Weichzeichnen/Glühen) auf 1/4 Auflösung
    const needBlur = params.soft[3] > 0 || params.glow[0] > 0;
    let B = A;
    if (needBlur) {
      const bw = Math.max(16, Math.round(w / 4));
      const bh = Math.max(16, Math.round(h / 4));
      const B1 = this.target('b1', bw, bh);
      const B2 = this.target('b2', bw, bh);
      const radius = params.glow[0] > 0 ? 2 + params.glow[1] * 30 : 10;
      const step = radius / 4;
      const Bp = this.pBlur;
      gl.useProgram(Bp.p);
      gl.uniform1i(Bp.u.u_t, 0);
      this.bindTex(0, A.tex);
      gl.uniform2f(Bp.u.u_dir, step / bw, 0);
      this.draw(Bp, B1);
      this.bindTex(0, B1.tex);
      gl.uniform2f(Bp.u.u_dir, 0, step / bh);
      this.draw(Bp, B2);
      this.bindTex(0, B2.tex);
      gl.uniform2f(Bp.u.u_dir, step / bw, 0);
      this.draw(Bp, B1);
      this.bindTex(0, B1.tex);
      gl.uniform2f(Bp.u.u_dir, 0, step / bh);
      this.draw(Bp, B2);
      B = B2;
    }
    // 3) Zusammensetzen
    const D = this.target('final', w, h, true);
    const C = this.pCompose;
    gl.useProgram(C.p);
    this.bindTex(0, A.tex);
    this.bindTex(1, B.tex);
    gl.uniform1i(C.u.u_a, 0);
    gl.uniform1i(C.u.u_b, 1);
    gl.uniform2f(C.u.u_texel, 1 / w, 1 / h);
    gl.uniform1f(C.u.u_sharp, params.sharp);
    gl.uniform4f(C.u.u_soft, ...params.soft);
    gl.uniform2f(C.u.u_glow, ...params.glow);
    gl.uniform1f(C.u.u_grain, params.grain);
    gl.uniform1f(C.u.u_aspect, w / h);
    gl.uniform1f(C.u.u_gscale, Math.max(1, w / 1600));
    this.draw(C, D);
    gl.bindTexture(gl.TEXTURE_2D, D.tex);
    gl.generateMipmap(gl.TEXTURE_2D);
    return D;
  }

  /** Bildschirmdarstellung mit Zoom (1 = einpassen) und Verschiebung (CSS-Pixel). */
  renderToScreen(params, view = { zoom: 1, panX: 0, panY: 0 }, bg = [0.125, 0.125, 0.125]) {
    const gl = this.gl;
    const dpr = window.devicePixelRatio || 1;
    const cw = Math.max(1, Math.round(this.canvas.clientWidth * dpr));
    const ch = Math.max(1, Math.round(this.canvas.clientHeight * dpr));
    if (this.canvas.width !== cw || this.canvas.height !== ch) {
      this.canvas.width = cw;
      this.canvas.height = ch;
    }
    const g = geometry(this.srcW, this.srcH, params);
    // Einpassen; kleine Bilder nicht über 100 % vergrößern
    const fitScale = Math.min((cw - 20 * dpr) / g.ow, (ch - 20 * dpr) / g.oh, dpr);
    const scale = fitScale * view.zoom;
    const want = Math.max(g.ow, g.oh) * scale;
    const D = this.process(params, Math.max(512, Math.ceil(want)));
    const dw = g.ow * scale;
    const dh = g.oh * scale;
    const x = (cw - dw) / 2 + view.panX * dpr;
    const y = (ch - dh) / 2 + view.panY * dpr;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, cw, ch);
    gl.clearColor(bg[0], bg[1], bg[2], 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    const S = this.pScreen;
    gl.useProgram(S.p);
    this.bindTex(0, D.tex);
    gl.uniform1i(S.u.u_t, 0);
    const rect = [(x / cw) * 2 - 1, 1 - (y / ch) * 2, ((x + dw) / cw) * 2 - 1, 1 - ((y + dh) / ch) * 2];
    this.draw(S, null, rect);
    this.lastRect = { x: x / dpr, y: y / dpr, w: dw / dpr, h: dh / dpr, fitScale, dpr };
    return this.lastRect;
  }

  /** RGB-/Helligkeits-Histogramm des zuletzt gerenderten (bearbeiteten) Bildes. */
  histogram() {
    const D = this.targets.final;
    if (!D) return null;
    const gl = this.gl;
    const s = Math.min(1, 192 / Math.max(D.w, D.h));
    const w = Math.max(1, Math.round(D.w * s));
    const h = Math.max(1, Math.round(D.h * s));
    const H = this.target('hist', w, h);
    const S = this.pScreen;
    gl.useProgram(S.p);
    this.bindTex(0, D.tex);
    gl.uniform1i(S.u.u_t, 0);
    this.draw(S, H);
    const px = new Uint8Array(w * h * 4);
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    const r = new Uint32Array(256);
    const g = new Uint32Array(256);
    const b = new Uint32Array(256);
    const l = new Uint32Array(256);
    for (let i = 0; i < px.length; i += 4) {
      r[px[i]]++; g[px[i + 1]]++; b[px[i + 2]]++;
      l[(px[i] * 77 + px[i + 1] * 150 + px[i + 2] * 29) >> 8]++;
    }
    return { r, g, b, l, total: w * h };
  }

  /** Volle Auflösung (oder ≤ maxSide) als JPEG-Bytes. */
  async renderToJpeg(params, maxSide = 1e9, quality = 0.92) {
    const gl = this.gl;
    const D = this.process(params, maxSide);
    gl.bindFramebuffer(gl.FRAMEBUFFER, D.fb);
    const px = new Uint8ClampedArray(D.w * D.h * 4);
    gl.readPixels(0, 0, D.w, D.h, gl.RGBA, gl.UNSIGNED_BYTE, px);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    const cv = new OffscreenCanvas(D.w, D.h);
    cv.getContext('2d').putImageData(new ImageData(px, D.w, D.h), 0, 0);
    const blob = await cv.convertToBlob({ type: 'image/jpeg', quality });
    return new Uint8Array(await blob.arrayBuffer());
  }

  dispose() {
    const gl = this.gl;
    for (const t of Object.values(this.targets)) { gl.deleteTexture(t.tex); gl.deleteFramebuffer(t.fb); }
    this.targets = {};
    if (this.src) gl.deleteTexture(this.src);
    this.src = null;
  }
}

/** Lädt ein Bild (Original oder Vorschau) EXIF-korrekt ausgerichtet als ImageBitmap. */
export async function loadBitmap(source, maxTex = 8192) {
  let blob;
  if (source instanceof Blob) {
    blob = source;
  } else {
    const r = await fetch(source);
    if (!r.ok) {
      const detail = (await r.text()).trim();
      throw new Error(detail || `Bild konnte nicht geladen werden (${r.status})`);
    }
    blob = await r.blob();
  }
  let bmp = await createImageBitmap(blob, { imageOrientation: 'from-image' });
  if (Math.max(bmp.width, bmp.height) > maxTex) {
    const f = maxTex / Math.max(bmp.width, bmp.height);
    const w = Math.round(bmp.width * f);
    const h = Math.round(bmp.height * f);
    bmp.close();
    bmp = await createImageBitmap(blob, { imageOrientation: 'from-image', resizeWidth: w, resizeHeight: h, resizeQuality: 'high' });
  }
  return bmp;
}
