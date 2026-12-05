import { visualColor, visualRgb } from '../src/shared/visualTokens.js';

// The galaxy and the three orbiting stars share one clock. Depth selects the pass before or after the portrait.
export function createGoldGalaxy(card) {
  const canvas = card.querySelector('canvas'),
    portrait = card.querySelector('img');
  const win = card.ownerDocument.defaultView;
  const view =
    win.ResizeObserver && win.IntersectionObserver && win.requestAnimationFrame
      ? canvas.getContext('2d', { alpha: false })
      : null;
  if (!view) {
    card.dataset.mode = 'portrait';
    return { dispose() {} };
  }
  card.dataset.mode = 'orbit';
  const period = 32,
    tau = 2 * Math.PI;
  let seed = 246810;
  function random() {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  }
  const colours = ['amber', 'gold', 'light', 'pale', 'ivory'].map(shade => visualColor('orbit-dust-' + shade));
  const background = visualColor('orbit-space');
  const trail = visualColor('orbit-star-trail');
  const ray = visualColor('orbit-star-ray');
  const core = visualColor('orbit-star-core');
  const haloCenter = `rgba(${visualRgb('orbit-halo-center')},.56)`;
  const haloMiddle = `rgba(${visualRgb('orbit-halo-middle')},.23)`;
  const haloEdge = `rgba(${visualRgb('orbit-halo-edge')},0)`;
  const dust = Array.from({ length: 736 }, () => {
    const u = random(),
      band = random(),
      phase = random() * tau,
      size = random(),
      colour = random();
    return {
      u,
      phase,
      band: band < 0.45 ? 0 : band < 0.76 ? 1 : 2,
      scatter: random() + random() + random() - 1.5,
      radius: 0.28 + 0.75 * size ** 3,
      colour: colours[Math.floor(colour * colours.length)],
      alpha: 0.4 + 0.59 * random(),
      speed: random() < 0.82 ? 1 : 2,
    };
  });
  const sentinels = [
    { offset: 0.016, rx: 0.443, ry: 0.122, tilt: -0.089, cy: 0.513, scale: 1.15 },
    { offset: 0.371, rx: 0.415, ry: 0.138, tilt: -0.134, cy: 0.549, scale: 0.94 },
    { offset: 0.857, rx: 0.439, ry: 0.099, tilt: -0.077, cy: 0.572, scale: 0.83 },
  ];
  let picture = null,
    pictureW = 0,
    pictureH = 0;
  function getPortrait(w, h) {
    if (picture && w === pictureW && h === pictureH) return picture;
    if (!portrait.naturalWidth) return null;
    const img = document.createElement('canvas');
    img.width = w;
    img.height = h;
    const g = img.getContext('2d'),
      s = Math.min((w * 0.91) / portrait.naturalWidth, (h * 0.91) / portrait.naturalHeight);
    const iw = portrait.naturalWidth * s,
      ih = portrait.naturalHeight * s;
    g.imageSmoothingQuality = 'high';
    g.drawImage(portrait, (w - iw) / 2, (h - ih) / 2, iw, ih);
    picture = img;
    pictureW = w;
    pictureH = h;
    return img;
  }
  function trailPosition(star, angle, w, h) {
    const c = Math.cos(angle),
      d = Math.sin(angle);
    return { x: w * (0.5 + star.rx * c), y: h * (star.cy + star.ry * d + star.tilt * c), z: d };
  }
  function disc(g, x, y, r) {
    g.beginPath();
    g.arc(x, y, r, 0, tau);
    g.fill();
  }
  function glint(g, star, angle, w, h, unit) {
    const p = trailPosition(star, angle, w, h),
      depth = (1 + p.z) / 2;
    const r = unit * (2.1 + depth * 0.75) * star.scale;
    // A handful of distinct co-moving sparks suggests direction without drawing an orbit.
    for (let i = 6; i > 0; i--) {
      const q = trailPosition(star, angle - i * 0.012, w, h);
      g.fillStyle = trail;
      g.globalAlpha = (7 - i) * 0.054;
      disc(g, q.x, q.y, unit * (0.34 + (7 - i) * 0.07));
    }
    g.globalAlpha = 0.8 + depth * 0.19;
    g.save();
    g.translate(p.x, p.y);
    g.rotate(0.13 * Math.sin(angle) + 0.09);
    // A bounded halo belongs to the star only; the field beneath remains unpainted.
    const halo = g.createRadialGradient(0, 0, 0, 0, 0, r * 3.1);
    halo.addColorStop(0, haloCenter);
    halo.addColorStop(0.29, haloMiddle);
    halo.addColorStop(1, haloEdge);
    g.fillStyle = halo;
    disc(g, 0, 0, r * 3.1);
    g.fillStyle = ray;
    g.beginPath();
    g.moveTo(0, -2.85 * r);
    g.quadraticCurveTo(0.2 * r, -0.24 * r, 2.1 * r, 0);
    g.quadraticCurveTo(0.2 * r, 0.24 * r, 0, 2.85 * r);
    g.quadraticCurveTo(-0.2 * r, 0.24 * r, -2.1 * r, 0);
    g.quadraticCurveTo(-0.2 * r, -0.24 * r, 0, -2.65 * r);
    g.fill();
    g.fillStyle = core;
    disc(g, 0, 0, 0.52 * r);
    g.restore();
    g.globalAlpha = 1;
  }
  function paint(g, w, h, seconds) {
    const f = (((seconds % period) + period) % period) / period,
      unit = Math.min(w / 320, h / 480);
    g.globalAlpha = 1;
    g.fillStyle = background;
    g.fillRect(0, 0, w, h);
    for (const d of dust) {
      const u = (d.u + f * d.speed) % 1,
        x = u * 1.14 - 0.07,
        a = tau * u;
      const arc = 0.7 - 0.47 * x + 0.026 * Math.sin(a - 0.56) + 0.018 * Math.sin(Math.PI * x);
      const strand = (d.band - 1) * (0.01 + 0.022 * Math.sin(a * 1.45 + 0.38));
      const spread =
        (0.008 + 0.013 * Math.cos(a * 1.5) ** 2) * (d.band === 0 ? 0.61 : d.band === 2 ? 1.8 : 1.08);
      const y = arc + strand + d.scatter * spread + 0.0045 * Math.sin(d.phase + tau * f);
      const strength = 0.84 + 0.16 * Math.sin(d.phase + tau * f * 2);
      g.fillStyle = d.colour;
      g.globalAlpha = d.alpha * strength;
      disc(g, x * w, y * h, Math.max(0.3, d.radius * unit));
    }
    g.globalAlpha = 1;
    const angle = (star) => tau * (f + star.offset);
    for (const s of sentinels) if (Math.sin(angle(s)) < 0) glint(g, s, angle(s), w, h, unit);
    const art = getPortrait(w, h);
    if (art) g.drawImage(art, 0, 0);
    for (const s of sentinels) if (Math.sin(angle(s)) >= 0) glint(g, s, angle(s), w, h, unit);
    g.globalAlpha = 1;
  }
  let seconds = 0,
    frame = 0,
    stamp = null,
    visible = true,
    destroyed = false;
  const reduced = win.matchMedia?.('(prefers-reduced-motion: reduce)');
  function draw() {
    if (destroyed || card.dataset.mode !== 'orbit') return;
    paint(view, canvas.width, canvas.height, seconds);
    card.dataset.frames = String((Number(card.dataset.frames) || 0) + 1);
    if (portrait.naturalWidth) card.classList.add('drawn');
  }
  function resize() {
    const rect = canvas.getBoundingClientRect(),
      scale = Math.min(win.devicePixelRatio || 1, 2);
    if (!rect.width || !rect.height) return;
    const width = Math.round(rect.width * scale),
      height = Math.round(rect.height * scale);
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    draw();
  }
  function shouldRun() {
    return (
      !destroyed &&
      card.dataset.mode === 'orbit' &&
      visible &&
      !card.ownerDocument.hidden &&
      !reduced?.matches &&
      card.dataset.playing === 'true'
    );
  }
  function tick(now) {
    frame = 0;
    if (!shouldRun()) {
      stamp = null;
      return;
    }
    const elapsed = stamp === null ? 0 : now - stamp;
    if (stamp === null || elapsed >= 1000 / 30 - 0.5) {
      seconds += Math.min(elapsed / 1000, 0.1);
      stamp = now;
      draw();
    }
    frame = win.requestAnimationFrame(tick);
  }
  function refresh() {
    if (!shouldRun()) {
      if (frame) win.cancelAnimationFrame(frame);
      frame = 0;
      stamp = null;
    } else if (!frame) frame = win.requestAnimationFrame(tick);
  }
  const size = new win.ResizeObserver(resize);
  size.observe(canvas);
  const intersection = new win.IntersectionObserver((entries) => {
    visible = entries[0].isIntersecting;
    refresh();
  });
  intersection.observe(card);
  const state = new win.MutationObserver(refresh);
  state.observe(card, { attributes: true, attributeFilter: ['data-playing'] });
  function lost(event) {
    event.preventDefault();
    card.dataset.mode = 'portrait';
    card.classList.remove('drawn');
    refresh();
  }
  function restored() {
    picture = null;
    card.dataset.mode = 'orbit';
    resize();
    refresh();
  }
  canvas.addEventListener('contextlost', lost);
  canvas.addEventListener('contextrestored', restored);
  portrait.addEventListener('load', resize);
  reduced?.addEventListener('change', refresh);
  card.ownerDocument.addEventListener('visibilitychange', refresh);
  resize();
  refresh();
  return {
    dispose() {
      destroyed = true;
      refresh();
      size.disconnect();
      intersection.disconnect();
      state.disconnect();
      portrait.removeEventListener('load', resize);
      reduced?.removeEventListener('change', refresh);
      card.ownerDocument.removeEventListener('visibilitychange', refresh);
      canvas.removeEventListener('contextlost', lost);
      canvas.removeEventListener('contextrestored', restored);
      picture = null;
    },
  };
}
