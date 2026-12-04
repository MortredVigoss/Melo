// This page is bundled on iPhone and framed by the desktop shell. It never reads workspace data.
(() => {
  const native = window.webkit?.messageHandlers?.meloOpening;
  const parentOrigin = location.origin === 'null' ? '*' : location.origin;
  const skip = document.getElementById('skip');
  const sound = document.getElementById('sound');
  const motion = matchMedia('(prefers-reduced-motion: reduce)');
  const copy = {
    zh: ['打开工作空间', '欢迎使用 Melo Harness', '跳过', '开场声音'],
    en: ['Opening workspace', 'Welcome to Melo Harness', 'Skip', 'Opening audio'],
    ja: ['ワークスペースを開く', 'Melo Harness へようこそ', 'スキップ', '起動音'],
    ko: ['작업 공간 열기', '로컬 AI 작업 공간', '건너뛰기', '시작 효과음'],
    es: ['Abriendo el espacio', 'Te damos la bienvenida a Melo Harness', 'Omitir', 'Sonido de inicio'],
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
    if (event.source !== parent || event.origin !== location.origin) return;
    if (event.data?.type === 'melo-opening-language') setLanguage(event.data.language);
    if (event.data?.type === 'melo-opening-continue') finish(true);
  });
  let done = false, startedAt = 0, endTimer;
  const duration = 8.8;
  const cues = [{ start: 0.45, end: 1.714 }, { start: 5.10, end: 6.874 }];
  const played = new Set();
  let context, bufferLoad, piano, bedGain;
  let scheduledVoice = [];
  let pianoOffset = 0, pianoStartedAt = 0;
  let playbackRequest = 0, soundOn = false, userChoseSound = false;
  let finishVoiceAt = 0, manualLoadDeadline = 0;
  let sceneReady;
  const ready = new Promise(resolve => { sceneReady = resolve; });

  // A local script can load from the bundled WKWebView file URL without network or file XHR.
  function loadBuffers(ctx) {
    if (!bufferLoad) {
      const script = document.createElement('script');
      script.src = 'audio-bank.js';
      const loaded = new Promise((resolve, reject) => {
        script.onload = resolve;
        script.onerror = () => reject(new Error('Opening audio assets could not load'));
      });
      document.head.append(script);
      bufferLoad = loaded.then(async () => {
        const { piano, voice } = window.meloOpeningTracks;
        const decode = data => ctx.decodeAudioData(Uint8Array.from(atob(data), c => c.charCodeAt(0)).buffer);
        return Promise.all([decode(piano), decode(voice)]);
      }).catch(error => { bufferLoad = null; throw error; }).finally(() => {
        script.remove();
        delete window.meloOpeningTracks;
      });
    }
    return bufferLoad;
  }
  function setSound(on) {
    soundOn = on;
    sound.setAttribute('aria-pressed', String(on));
  }
  function silence() {
    playbackRequest++;
    finishVoiceAt = manualLoadDeadline = 0;
    setSound(false);
    for (const { source, cue, when } of scheduledVoice) {
      if (context.currentTime >= when) played.add(cue);
      source.stop();
      source.disconnect();
    }
    scheduledVoice = [];
    if (piano) {
      pianoOffset = (pianoOffset + context.currentTime - pianoStartedAt) % piano.loopEnd;
      piano.stop();
    }
    piano?.disconnect();
    bedGain?.disconnect();
    piano = bedGain = null;
    if (context?.state === 'running') context.suspend().catch(() => {});
  }
  function finish(fade = false) {
    if (done) return;
    done = true;
    clearTimeout(endTimer);
    silence();
    sceneReady();
    if (context && context.state !== 'closed') context.close().catch(() => {});
    if (native) native.postMessage(fade ? 'arrive' : 'dismiss');
    else if (parent !== window) parent.postMessage({ type: 'melo-opening-end', fade }, parentOrigin);
  }
  skip.addEventListener('click', () => finish());
  window.addEventListener('keydown', event => { if (event.key === 'Escape') finish(); });
  document.addEventListener('visibilitychange', () => { if (document.hidden) finish(); });
  motion.addEventListener('change', () => { if (motion.matches) finish(); });
  window.addEventListener('pagehide', () => finish());
  async function enableSound(mode) {
    const request = ++playbackRequest;
    if (native && mode === 'playback') manualLoadDeadline = performance.now() + 1200;
    setSound(true);
    try {
      // Explicit unmute is media playback even when the physical switch is silent.
      if (native && navigator.audioSession) navigator.audioSession.type = mode;
      context ??= new AudioContext();
      const [, [music, voice]] = await Promise.all([context.resume(), loadBuffers(context), ready]);
      if (done || request !== playbackRequest) return;
      manualLoadDeadline = 0;
      const elapsed = Math.max(0, (performance.now() - startedAt) / 1000);
      const now = context.currentTime;
      bedGain = context.createGain();
      bedGain.connect(context.destination);
      bedGain.gain.setValueAtTime(0.55, now);
      piano = context.createBufferSource();
      piano.buffer = music;
      piano.loop = true;
      // The source is a complete 20-second phrase. Ignore trailing MP3 decoder padding.
      piano.loopEnd = Math.min(20, music.duration);
      piano.connect(bedGain);
      pianoStartedAt = now;
      piano.start(now, pianoOffset);
      const includeMissed = native && mode === 'playback';
      let nextVoiceAt = now;
      for (const cue of cues) {
        if (played.has(cue) || (!includeMissed && elapsed >= cue.end)) continue;
        const when = Math.max(nextVoiceAt, now + cue.start - elapsed);
        const length = cue.end - cue.start;
        const source = context.createBufferSource();
        source.buffer = voice;
        source.connect(context.destination);
        scheduledVoice.push({ source, cue, when });
        source.start(when, cue.start, length);
        nextVoiceAt = when + length + 0.45;
        if (includeMissed) finishVoiceAt = when + length;
        // Ease the piano below the narrator, then return to its listening level.
        bedGain.gain.setValueAtTime(0.55, Math.max(now, when - 0.10));
        bedGain.gain.linearRampToValueAtTime(0.30, when);
        bedGain.gain.setValueAtTime(0.30, when + length);
        bedGain.gain.linearRampToValueAtTime(0.55, when + length + 0.35);
      }
    } catch {
      if (request === playbackRequest) silence();
    }
  }
  sound.addEventListener('click', () => {
    if (done) return;
    userChoseSound = true;
    if (soundOn) silence(); else void enableSound('playback');
  });
  if (motion.matches || document.hidden) { finish(); return; }
  if (native) window.addEventListener('melo-opening-ringing', () => {
    if (!done && !userChoseSound) void enableSound('ambient');
  }, { once: true });
  else if (window.webkit?.messageHandlers?.meloVoice) void enableSound('playback');
  function arrive() {
    const loading = manualLoadDeadline - performance.now();
    if (loading > 0) { endTimer = setTimeout(arrive, loading + 10); return; }
    const tail = finishVoiceAt - (context?.currentTime || 0);
    if (native && tail > 0) {
      endTimer = setTimeout(() => finish(true), Math.min(tail * 1000 + 50, 4000));
    } else if (native || parent === window) finish(true);
    else parent.postMessage({ type: 'melo-opening-ready' }, parentOrigin);
  }
  // CSS layers must be decoded before starting the shared reveal clock.
  const artwork = ['portrait.webp','hair-left.webp','hair-right.webp','rim.webp'].map(file => {
    const image = new Image();
    image.src = file;
    return image;
  });
  Promise.all([...document.images, ...artwork].map(image => image.decode())).then(() => {
    if (done) return;
    startedAt = performance.now();
    sceneReady();
    document.body.classList.add('play');
    endTimer = setTimeout(arrive, duration * 1000);
  }).catch(() => finish());
})();
