import { portraitVS, portraitFS, pointFS, orbVS, edgeVS, flakeVS } from './portraitShaders.js';
const { min, max, cos, sin } = Math;
const tau = 2 * Math.PI;
const clamp = (x, a = 0, b = 1) => min(b, max(a, x));
function smooth(a, b, x) {
  let t = clamp((x - a) / (b - a));
  return t * t * (3 - 2 * t);
}

function seededRandom() {
  let randomState = 220418;
  return function rnd() {
    randomState = (Math.imul(1664525, randomState) + 1013904223) >>> 0;
    return randomState / 4294967296;
  };
}

function pointData() {
  const rnd = seededRandom();
  const normal = () => (rnd() + rnd() + rnd() + rnd() - 2) * 1.732;
  const orbs = [];
  for (let i = 0; i < 3; i++) {
    for (let n = 0; n < 2380; n++) {
      let y = rnd() * 2 - 1,
        t = rnd() * tau,
        radius = (n < 1250 ? 0.88 + rnd() * 0.12 : Math.cbrt(rnd())) * (1 + 0.03 * normal());
      const xy = Math.sqrt(1 - y * y),
        s = radius * xy;
      let size = 0.54 + 1.5 * rnd() ** 2;
      orbs.push(s * cos(t), radius * y, s * sin(t), size, i, 0, rnd(), rnd());
    }
    for (let n = 0; n < 740; n++) {
      let r = 1.02 + rnd() ** 1.92 * 0.71,
        t = rnd() * tau + r * 3.6;
      orbs.push(
        r * cos(t),
        normal() * (0.021 + 0.07 * (r - 1)),
        r * sin(t),
        0.82 + rnd() * 1.49,
        i,
        1,
        rnd(),
        rnd(),
      );
    }
    for (let n = 0; n < 1470; n++)
      orbs.push(rnd(), normal(), normal(), 0.52 + 1.47 * rnd() ** 2, i, 2, rnd(), rnd());
    for (let n = 0; n < 2950; n++)
      orbs.push((n / 2950) * tau, 0.00068 * normal(), 0.00063 * normal(), 0.93, i, 3, rnd(), rnd());
  }

  return orbs;
}

// Sample opacity at load time to anchor stars on the existing costume silhouette.
function contour(img) {
  const rnd = seededRandom();
  const c = img.ownerDocument.createElement('canvas');
  c.height = 480;
  c.width = Math.round((img.naturalWidth / img.naturalHeight) * c.height);
  const ctx = c.getContext('2d', { willReadFrequently: true });
  if (!ctx) return [];
  ctx.drawImage(img, 0, 0, c.width, c.height);
  const w = c.width,
    h = c.height,
    pix = ctx.getImageData(0, 0, w, h).data;
  const edge = [],
    seam = [],
    gold = [];
  for (let y = 2; y < h - 4; y++)
    for (let x = 2; x < w - 2; x++) {
      const n = (x + w * y) * 4,
        a = pix[n + 3];
      if (a < 85) continue;
      const u = x / w,
        v = y / h;
      if (a > 200 && y > h * 0.3 && pix[n] > 150 && pix[n] - pix[n + 2] > 88) gold.push([u, v]);
      const dx = pix[n - 5] - pix[n + 11],
        dy = pix[n - 8 * w + 3] - pix[n + 8 * w + 3];
      if (Math.hypot(dx, dy) > 117 && y > h * 0.026 && y < h * 0.97) edge.push([u, v, Math.atan2(dy, dx), 1]);
      else if (pix[n] - pix[n + 2] > 66 && pix[n] > 154 && pix[n + 2] < 146 && a > 175 && y > h * 0.32)
        seam.push([u, v, 0, 0]);
    }
  const data = [];
  for (let i = 0; i < 2050; i++) {
    let pool = i < 1435 || !seam.length ? edge : seam;
    if (!pool.length) continue;
    data.push(...pool[Math.floor(rnd() * pool.length)], rnd(), rnd(), rnd(), rnd());
  }
  const flakes = [];
  // Most flakes leave the outline of the shoulders and arms, the rest the gold on the coat and the sword.
  const outline = edge.filter(([u, v]) => v > 0.4 && Math.abs(u - 0.5) > 0.24);
  for (let i = 0; i < 520 && gold.length && outline.length; i++) {
    const pool = i % 8 < 5 ? outline : gold;
    const [u, v] = pool[Math.floor(rnd() * pool.length)];
    flakes.push(u, v, rnd(), rnd(), rnd(), rnd(), rnd(), rnd());
  }
  return { sparks: data, flakes };
}

// Source-space centers of the hair clasp and the shoulder brooch, indexed by pose.
const marks = {
  low: [
    [0.67, 0.245, 0.727, 0.73],
    [0.652, 0.24, 0.707, 0.689],
    [0.61, 0.278, 0.723, 0.727],
  ],
  medium: [
    [0.61, 0.25, 0.64, 0.74],
    [0.662, 0.248, 0.713, 0.684],
    [0.611, 0.274, 0.71, 0.708],
  ],
  high: [
    [0.681, 0.235, 0.732, 0.722],
    [0.659, 0.246, 0.712, 0.69],
    [0.617, 0.265, 0.72, 0.706],
  ],
  max: [
    [0.631, 0.15, 0.701, 0.38],
    [0.651, 0.346, 0.741, 0.625],
    [0.649, 0.329, 0.798, 0.586],
  ],
};

// Scale and offset of the artwork by pose, in portrait-height units.
// The largest tier is drawn from further away. Its elbows rest on the lower edge, which leaves the head
// as large and as high as in the other tiers. Only a raised sword may rise above the frame.
export const fits = {
  layered: [
    [1, 1, -0.013, 0],
  ],
  bust: [
    [0.98, 0.98, -0.032, 0.003],
    [1.04, 1.04, -0.021, 0.002],
    [1.065, 1.065, 0, 0.001],
  ],
  standing: [
    [1.85, 1.85, -0.02, 0.388],
    [1.468, 1.468, 0, -0.026],
    [1.6, 1.6, 0, 0],
  ],
};

export function createPortraitRenderer(canvas) {
  const gl = canvas.getContext('webgl2', {
    alpha: true,
    antialias: false,
    depth: false,
    powerPreference: 'low-power',
    failIfMajorPerformanceCaveat: true,
  });
  if (!gl) return null;
  // Some Chromium builds still return a software context despite the caveat flag.
  // Limit this to the local decision, before allocating pipelines or uploading textures.
  const info = gl.getExtension('WEBGL_debug_renderer_info');
  if (info && /swiftshader|llvmpipe|softpipe|software rasterizer/i.test(gl.getParameter(info.UNMASKED_RENDERER_WEBGL))) {
    return null;
  }
  const buffers = [],
    programs = [],
    arrays = [],
    maps = [];
  function dispose() {
    for (const m of maps) gl.deleteTexture(m);
    for (const b of buffers) gl.deleteBuffer(b);
    for (const p of programs) gl.deleteProgram(p);
    for (const a of arrays) gl.deleteVertexArray(a);
  }
  try {
    function pipeline(v, f, layout, data, indices) {
      const program = gl.createProgram(),
        vao = gl.createVertexArray();
      programs.push(program);
      arrays.push(vao);
      gl.bindVertexArray(vao);
      for (const [type, src] of [
        [gl.VERTEX_SHADER, v],
        [gl.FRAGMENT_SHADER, f],
      ]) {
        const sh = gl.createShader(type);
        gl.shaderSource(sh, src);
        gl.compileShader(sh);
        if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) throw Error(gl.getShaderInfoLog(sh));
        gl.attachShader(program, sh);
        gl.deleteShader(sh);
      }
      gl.linkProgram(program);
      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw Error(gl.getProgramInfoLog(program));
      const loc = {};
      for (let n = 0; n < gl.getProgramParameter(program, gl.ACTIVE_UNIFORMS); n++) {
        let x = gl.getActiveUniform(program, n);
        loc[x.name.split('[')[0]] = gl.getUniformLocation(program, x.name);
      }
      const vertices = gl.createBuffer();
      buffers.push(vertices);
      gl.bindBuffer(gl.ARRAY_BUFFER, vertices);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(data), gl.STATIC_DRAW);
      const stride = Object.values(layout).reduce((s, k) => s + k, 0);
      let count = data.length / stride,
        off = 0;
      for (const [key, k] of Object.entries(layout)) {
        const attr = gl.getAttribLocation(program, key);
        gl.enableVertexAttribArray(attr);
        gl.vertexAttribPointer(attr, k, gl.FLOAT, false, stride * 4, off * 4);
        off += k;
      }
      if (indices) {
        const elements = gl.createBuffer();
        buffers.push(elements);
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, elements);
        gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array(indices), gl.STATIC_DRAW);
      }
      function draw(params, tex) {
        gl.useProgram(program);
        gl.bindVertexArray(vao);
        if (tex) {
          gl.bindTexture(gl.TEXTURE_2D, tex);
          gl.uniform1i(loc.art, 0);
        }
        for (let k in loc) {
          if (k === 'art') continue;
          let v = params[k],
            l = loc[k];
          if (typeof v === 'number') gl.uniform1f(l, v);
          else if (v.length === 9) gl.uniform3fv(l, v);
          else if (v.length === 4) gl.uniform4fv(l, v);
          else gl.uniform2fv(l, v);
        }
        if (indices) gl.drawElements(gl.TRIANGLES, indices.length, gl.UNSIGNED_SHORT, 0);
        else gl.drawArrays(gl.POINTS, 0, count);
      }
      draw.replace = (values) => {
        count = values.length / stride;
        gl.bindBuffer(gl.ARRAY_BUFFER, vertices);
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(values), gl.DYNAMIC_DRAW);
      };
      return draw;
    }
    const grid = [],
      index = [];
    for (let y = 0; y <= 104; y++)
      for (let x = 0; x <= 156; x++) {
        grid.push(x / 156, y / 104);
        const n = y * 157 + x;
        if (x < 156 && y < 104) index.push(n, n + 1, n + 157, n + 157, n + 1, n + 158);
      }
    const drawArt = pipeline(portraitVS, portraitFS, { coord: 2 }, grid, index);

    const drawOrb = pipeline(orbVS, pointFS, { a: 4, b: 4 }, pointData());
    const sparks = pipeline(edgeVS, pointFS, { a: 4, b: 4 }, []);
    const flakes = pipeline(flakeVS, pointFS, { a: 4, b: 4 }, []);

    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    let parts, kind, fit, tier, poseNo, jewelry;
    // Reuse the same texture slots. The previous pose never accumulates in a GPU cache.
    function upload(images, level, pose) {
      kind = level === 'max' ? 2 : level === 'medium' && pose === 'idle' ? 0 : 1;
      tier = ['low', 'medium', 'high', 'max'].indexOf(level);
      poseNo = ['idle', 'think', 'work'].indexOf(pose);
      jewelry = marks[level][poseNo];
      fit = fits[['layered', 'bust', 'standing'][kind]][poseNo];
      if (tier === 0 && poseNo === 0) fit = [0.98, 0.98, -0.02, 0.003];
      while (maps.length > images.length) gl.deleteTexture(maps.pop());
      parts = images.map((img, i) => {
        const map = maps[i] ?? (maps[i] = gl.createTexture());
        gl.bindTexture(gl.TEXTURE_2D, map);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
        gl.generateMipmap(gl.TEXTURE_2D);
        return { map, aspect: img.naturalWidth / img.naturalHeight };
      });
      if (tier >= 2) {
        const points = contour(images[0]);
        sparks.replace(points.sparks);
        flakes.replace(points.flakes);
      }
      if (gl.getError() !== gl.NO_ERROR) throw Error('Portrait texture upload failed');
    }
    gl.enable(gl.BLEND);
    function paint({ w, h, scale, x, y, t, unit, look }) {
      if (!parts) return;
      const width = Math.round(w * scale),
        height = Math.round(h * scale);
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
        gl.viewport(0, 0, width, height);
      }
      const stars = [],
        radius = min(0.687, (0.388 * w) / unit);
      for (let i = 0; i < 3; i++) {
        let a = t * 0.34906585 - 0.11 + (i * tau) / 3,
          dx = radius * cos(a);
        stars.push(
          dx,
          0.037 +
            0.261 * sin(a) +
            (i === 2 ? 0.225 : -0.217) * dx +
            0.038 * Math.exp(-dx * dx * 24) * sin(a),
          0.575 * sin(a),
        );
      }
      const blinkTime = (t + 2.3) % 5.87;
      const blink = smooth(0.0, 0.062, blinkTime) * (1 - smooth(0.071, 0.197, blinkTime));
      const params = {
        viewport: [w, h],
        center: [x, y],
        poseNo,
        jewelry,
        unit,
        dpr: scale,
        time: t,
        look,
        tilt: [0.122 * look[0], 0.069 * look[1]],
        breath: 0.73 * sin(t * 1.66) + 0.27 * sin(t * 2.14 - 0.57),
        level: tier,
        tier,
        stars,
        radius,
        blink,
        portraitType: kind,
      };
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.blendFunc(gl.ONE, gl.ONE);

      if (tier > 0) drawOrb({ ...params, pass: 0 });
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      for (let i = 0; i < parts.length; i++) {
        const { map, aspect } = parts[i];
        drawArt({ ...params, part: parts.length === 1 ? 0 : (i + 1) % 3, aspect, fit }, map);
      }
      gl.blendFunc(gl.ONE, gl.ONE);
      if (tier >= 2) sparks({ ...params, aspect: parts[0].aspect, fit });
      // Not additive: a flake has to show on the white cloth as well as on the dark page.
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      if (tier >= 2) flakes({ ...params, aspect: parts[0].aspect, fit });
      if (tier > 0) drawOrb({ ...params, pass: 1 });
    }

    return { upload, paint, dispose };
  } catch (error) {
    dispose();
    throw error;
  }
}
