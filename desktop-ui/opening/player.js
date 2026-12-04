// This page is bundled on iPhone and framed by the desktop shell. It never reads workspace data.
(() => {
  const native = window.webkit?.messageHandlers?.meloOpening;
  const parentOrigin = location.origin;
  const skip = document.getElementById('skip');
  const sound = document.getElementById('sound');
  const audio = document.querySelector('audio');
  const motion = matchMedia('(prefers-reduced-motion: reduce)');
  const copy = {
    zh: ['打开工作空间', '本地 AI 工作空间', '跳过', '开场音效'],
    en: ['Opening workspace', 'Local AI workspace', 'Skip', 'Opening sound'],
    ja: ['ワークスペースを開く', 'ローカル AI ワークスペース', 'スキップ', '起動音'],
    ko: ['작업 공간 열기', '로컬 AI 작업 공간', '건너뛰기', '시작 효과음'],
    es: ['Abriendo el espacio', 'Espacio de IA local', 'Omitir', 'Sonido de inicio'],
  };
  function setLanguage(value) {
    const base = (value || navigator.language).split(/[-_]/)[0];
    const [opening, caption, skipText, soundText] = copy[base] || copy.en;
    document.documentElement.lang = copy[base] ? base : 'en';
    document.getElementById('opening-title').textContent = opening;
    document.getElementById('signature-caption').textContent = caption;
    skip.textContent = skipText;
    sound.setAttribute('aria-label', soundText);
    sound.title = soundText;
  }
  setLanguage(new URLSearchParams(location.search).get('lang') || location.hash.slice(1));
  window.addEventListener('message', event => {
    if (event.source === parent && event.origin === parentOrigin && event.data?.type === 'melo-opening-language') setLanguage(event.data.language);
  });
  let done = false, startedAt = 0, endTimer;
  function finish(fade = false) {
    if (done) return;
    done = true;
    clearTimeout(endTimer);
    audio.pause();
    if (native) native.postMessage(fade ? 'arrive' : 'dismiss');
    else if (parent !== window) parent.postMessage({ type: 'melo-opening-end', fade }, parentOrigin);
  }
  skip.addEventListener('click', () => finish());
  window.addEventListener('keydown', event => { if (event.key === 'Escape') finish(); });
  document.addEventListener('visibilitychange', () => { if (document.hidden) finish(); });
  motion.addEventListener('change', () => { if (motion.matches) finish(); });
  sound.addEventListener('click', async () => {
    if (done || !startedAt) return;
    if (audio.paused) {
      try {
        audio.currentTime = (performance.now() - startedAt) / 1000;
        await audio.play();
        sound.setAttribute('aria-pressed', 'true');
      } catch { sound.setAttribute('aria-pressed', 'false'); }
    } else { audio.pause(); sound.setAttribute('aria-pressed', 'false'); }
  });
  if (motion.matches || document.hidden) { finish(); return; }
  // CSS layers must be decoded before starting the shared reveal clock.
  const artwork = ['portrait.webp','hair-left.webp','hair-right.webp','rim.webp'].map(file => {
    const image = new Image();
    image.src = file;
    return image;
  });
  Promise.all([...document.images, ...artwork].map(image => image.decode())).then(() => {
    if (done) return;
    startedAt = performance.now();
    document.body.classList.add('play');
    endTimer = setTimeout(() => finish(true), 8800);
  }).catch(() => finish());
})();
