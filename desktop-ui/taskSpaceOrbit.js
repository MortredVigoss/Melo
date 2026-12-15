import { visualColor } from '../src/shared/visualTokens.js';

// Only the transparent artwork and three moving point clouds are composited here.
export function createGoldGalaxy(card) {
  const canvas = card.querySelector('canvas'),
    portrait = card.querySelector('img');
  const win = card.ownerDocument.defaultView;
  const view =
    win.ResizeObserver && win.IntersectionObserver && win.requestAnimationFrame
      ? canvas.getContext('2d', { alpha: true })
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
  // Project three small rotating volumes. Keep the face clear on the near pass.
  const sentinels = [
    { offset: 0.044, rx: 0.403, ry: 0.163, tilt: -0.065, cy: 0.628, scale: 1.07, channel: 'files' },
    { offset: 0.391, rx: 0.385, ry: 0.145, tilt: -0.105, cy: 0.673, scale: 0.88, channel: 'compute' },
    { offset: 0.728, rx: 0.412, ry: 0.174, tilt: 0.065, cy: 0.629, scale: 0.95, channel: 'create' },
  ].map(star=>({
    ...star, color: visualColor('execution-' + star.channel),
    particles: Array.from({length:154},()=>{
      const angle=random()*tau, y=2*random()-1, ring=Math.sqrt(1-y*y), radius=Math.cbrt(random());
      return {x:Math.cos(angle)*ring*radius, y:y*radius, z:Math.sin(angle)*ring*radius, size:.4+random()*.62};
    })
  }));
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
      s = Math.min(w / portrait.naturalWidth, h / portrait.naturalHeight);
    const iw = portrait.naturalWidth * s,
      ih = portrait.naturalHeight * s;
    g.imageSmoothingQuality = 'high';
    g.drawImage(portrait, (w - iw) / 2, (h - ih) / 2, iw, ih);
    // Fade in artwork coordinates so the transparent orbit is never clipped.
    const bottom = (h + ih) / 2;
    const mask = g.createLinearGradient(0, bottom - ih * .18, 0, bottom - ih * .065);
    mask.addColorStop(0, 'black');
    mask.addColorStop(1, 'transparent');
    g.globalCompositeOperation = 'destination-in';
    g.fillStyle = mask;
    g.fillRect(0, 0, w, h);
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
    const p = trailPosition(star, angle, w, h);
    const size=star.scale*unit*(9+1.2*p.z);
    const cos=Math.cos(angle*5),sin=Math.sin(angle*5);
    g.fillStyle=star.color;
    for (const v of star.particles) {
      const x=v.x*cos-v.z*sin, z=v.z*cos+v.x*sin;
      g.globalAlpha=.35+.29*z+.11*p.z;
      disc(g,p.x+x*size,p.y+v.y*size,Math.max(.32,v.size*unit*(.93+.3*z)));
    }
  }
  function paint(g, w, h, seconds) {
    const f = (((seconds % period) + period) % period) / period;
    const unit=Math.min(w/252,h/160);
    g.clearRect(0,0,w,h);
    g.globalAlpha = 1;
    const angle = (star) => tau * (f + star.offset);
    for (const s of sentinels) if (Math.sin(angle(s)) < 0) glint(g, s, angle(s), w, h, unit);
    const art = getPortrait(w, h);
    // The far orbit must never modulate the alpha of the artwork.
    g.globalAlpha = 1;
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
