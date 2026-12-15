import { createPortraitRenderer } from './portraitRenderer.js';

const tiers = ['low', 'medium', 'high', 'max'];
const poses = ['idle', 'think', 'work'];

export function portraitSelection({ tier, pose }) {
  tier = tiers.includes(tier) ? tier : 'medium';
  pose = poses.includes(pose) ? pose : 'idle';
  const files =
    tier === 'medium' && pose === 'idle'
      ? ['hair-left', 'hair-right', 'portrait']
      : ['pose-' + tier + '-' + pose];
  return { tier, pose, files: files.map((name) => '/opening/' + name + '.webp') };
}

// A late decode must never restore an older turn or override new input.
export function portraitLoader(decode, apply, onFailure) {
  let active;
  return {
    load(state) {
      const next = portraitSelection(state);
      if (next.tier === active?.tier && next.pose === active?.pose) return;
      active = next;
      return Promise.all(next.files.map(decode))
        .then((images) => {
          if (active === next) apply(images, next);
        })
        .catch((error) => {
          if (active === next) onFailure(error);
        });
    },
    invalidate() {
      active = null;
    },
  };
}

function mount(figure, canvas) {
  const doc = figure.ownerDocument;
  const win = doc.defaultView;
  const thread = figure.closest('.chat-thread');
  const motion = win.matchMedia('(prefers-reduced-motion: reduce)');
  const events = new win.AbortController();
  const { signal } = events;
  let renderer = null,
    staticOnly = false,
    loaded = false,
    inView = false,
    frame = 0,
    last = 0,
    time = 0,
    w = 0,
    h = 0;
  let aimX = 0,
    aimY = 0,
    lookX = 0,
    lookY = 0,
    lastPointer = -Infinity;
  const reduced = () => motion.matches || figure.dataset.still === 'true';
  const visible = () =>
    inView &&
    !doc.hidden &&
    !thread?.hasAttribute('data-wide-visible') &&
    doc.documentElement.dataset.warRoom !== 'true' &&
    figure.isConnected &&
    w > 0 &&
    h > 0;
  const canAnimate = () => loaded && !reduced() && visible();

  function stop() {
    if (frame) win.cancelAnimationFrame(frame);
    frame = 0;
    last = 0;
    canvas.dataset.running = 'false';
  }
  function fallback(error) {
    stop();
    loader.invalidate();
    loaded = false;
    delete figure.dataset.portraitReady;
    if (error) console.warn('Melo portrait: using the local still image.', error);
  }
  function paint() {
    if (!loaded || !visible()) return;
    const still = reduced();
    const look = still
      ? [0, 0]
      : [lookX + 0.32 * Math.sin(time * 0.655), lookY + 0.175 * Math.sin(time * 0.78 + 0.41)];
    try {
      renderer.paint({
        w,
        h,
        x: w * 0.5,
        y: h * 0.501,
        t: still ? 0 : time,
        unit: h * 0.947,
        look,
        scale: Math.min(Math.max(1.4, win.devicePixelRatio || 1), 2, 1600 / w),
      });
      if (figure.dataset.portraitReady !== 'true') figure.dataset.portraitReady = 'true';
    } catch (error) {
      fallback(error);
    }
  }
  function tick(now) {
    frame = 0;
    if (!canAnimate()) {
      stop();
      return;
    }
    // The compact figure is rendered behind text. Keep the large hero fluid.
    if (!last || now - last >= 1000 / (thread ? 30 : 60) - 0.75) {
      const dt = last ? Math.min(0.07, (now - last) / 1000) : 0;
      last = now;
      time += dt;
      const rate = 1 - Math.exp(-dt * 7);
      const recent = now - lastPointer < 1800;
      lookX += ((recent ? aimX : 0) - lookX) * rate;
      lookY += ((recent ? aimY : 0) - lookY) * rate;
      paint();
    }
    if (canAnimate()) frame = win.requestAnimationFrame(tick);
  }
  function refresh() {
    if (!canAnimate()) stop();
    if (!visible()) return;
    if (!loaded) {
      if (!staticOnly && !reduced()) loader.load(figure.dataset);
      return;
    }
    paint();
    if (canAnimate() && !frame) {
      canvas.dataset.running = 'true';
      frame = win.requestAnimationFrame(tick);
    }
  }
  const loader = portraitLoader(
    async (url) => {
      const image = new win.Image();
      image.src = url;
      await image.decode();
      return image;
    },
    (images, { tier, pose }) => {
      if (signal.aborted) return;
      if (reduced()) {
        loader.invalidate();
        return;
      }
      renderer ??= createPortraitRenderer(canvas);
      if (!renderer) {
        staticOnly = true;
        return;
      }
      renderer.upload(images, tier, pose);
      Object.assign(canvas.dataset, { tier, pose });
      loaded = true;
      refresh();
    },
    fallback,
  );
  let state;
  function sync() {
    const next = portraitSelection(figure.dataset);
    if (state && state.tier === next.tier && state.pose === next.pose) return;
    state = next;
    fallback();
    refresh();
  }
  const resize = new win.ResizeObserver(([entry]) => {
    w = entry.contentRect.width;
    h = entry.contentRect.height;
    refresh();
  });
  const observer = new win.IntersectionObserver(([entry]) => {
    inView = entry.isIntersecting;
    refresh();
  });
  const changes = new win.MutationObserver(refresh);
  resize.observe(canvas);
  observer.observe(canvas);
  changes.observe(doc.documentElement, { attributes: true, attributeFilter: ['data-war-room'] });
  changes.observe(figure, { attributes: true, attributeFilter: ['data-still'] });
  if (thread) changes.observe(thread, { attributes: true, attributeFilter: ['data-wide-visible'] });
  doc.addEventListener('visibilitychange', refresh, { signal });
  motion.addEventListener('change', refresh, { signal });
  win.addEventListener('pagehide', stop, { signal });
  win.addEventListener('pageshow', refresh, { signal });
  win.addEventListener(
    'pointermove',
    (event) => {
      if (!frame || event.pointerType === 'touch') return;
      aimX = (event.clientX / win.innerWidth) * 2 - 1;
      aimY = (event.clientY / win.innerHeight) * 2 - 1;
      lastPointer = win.performance.now();
    },
    { signal, passive: true },
  );
  canvas.addEventListener(
    'webglcontextlost',
    (event) => {
      event.preventDefault();
      fallback();
      renderer = null;
      staticOnly = true;
    },
    { signal },
  );
  canvas.addEventListener(
    'webglcontextrestored',
    () => {
      staticOnly = false;
      loader.invalidate();
      refresh();
    },
    { signal },
  );
  return {
    canvas,
    sync,
    dispose() {
      events.abort();
      resize.disconnect();
      observer.disconnect();
      changes.disconnect();
      fallback();
      renderer?.dispose();
    },
  };
}

// The app reconciles its page DOM on every delta. Only the keyed canvas owns a GL context.
let stage;
export function syncPortraitStage(figure) {
  const win = figure?.ownerDocument?.defaultView;
  const canvas =
    win?.WebGL2RenderingContext && win.ResizeObserver && win.IntersectionObserver
      ? figure.querySelector('canvas[data-portrait-stage]')
      : null;
  if (stage && stage.canvas !== canvas) {
    stage.dispose();
    stage = null;
  }
  if (!canvas) return;
  stage ??= mount(figure, canvas);
  stage.sync();
}
