// The real workspace boots behind the opening and retains control of retry/diagnostics.
(() => {
  // Launch belongs to the app window. Opening a workspace link in a browser stays immediate.
  const appWindow = Boolean(window.webkit?.messageHandlers?.meloVoice);
  const preview = new URLSearchParams(location.search).get('opening') === '1';
  if (!appWindow && !preview) return;
  if (document.hidden || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  try {
    if (sessionStorage.getItem('melo-opening-seen')) return;
    sessionStorage.setItem('melo-opening-seen', '1');
  } catch { /* Storage is optional in restricted WebViews. */ }
  const dialog = document.createElement('dialog');
  dialog.className = 'melo-opening-host';
  dialog.setAttribute('aria-label', 'Melo');
  const frame = document.createElement('iframe');
  frame.title = 'Melo';
  frame.src = '/opening/index.html?lang=' + encodeURIComponent(navigator.language);
  dialog.append(frame);
  document.body.append(dialog);
  let deadline, fadeTimer, waitObserver, closing = false;
  const lifetime = new AbortController();
  const options = {signal: lifetime.signal};
  function close() {
    clearTimeout(deadline);
    clearTimeout(fadeTimer);
    observer.disconnect();
    waitObserver?.disconnect();
    lifetime.abort();
    dialog.close();
    dialog.remove();
  }
  function setLanguage() {
    frame.contentWindow?.postMessage({ type: 'melo-opening-language', language: document.documentElement.lang }, location.origin);
  }
  const observer = new MutationObserver(setLanguage);
  observer.observe(document.documentElement, {attributes:true, attributeFilter:['lang']});
  frame.addEventListener('load', setLanguage, options);
  // Allow the full 13.5 s sequence plus time for loading local artwork.
  deadline = setTimeout(close, 18000);
  function releaseWhenReady() {
    if (document.querySelector('#app .melo-launch')) return;
    waitObserver.disconnect();
    clearTimeout(deadline);
    deadline = setTimeout(close, 1500);
    frame.contentWindow.postMessage({ type: 'melo-opening-continue' }, location.origin);
  }
  window.addEventListener('message', event => {
    if (closing || event.origin !== location.origin || event.source !== frame.contentWindow) return;
    if (event.data?.type === 'melo-opening-ready' && !waitObserver) {
      clearTimeout(deadline);
      waitObserver = new MutationObserver(releaseWhenReady);
      waitObserver.observe(document.getElementById('app'), { childList: true, subtree: true });
      releaseWhenReady();
      return;
    }
    if (event.data?.type !== 'melo-opening-end') return;
    if (!event.data.fade) { close(); return; }
    closing = true;
    dialog.classList.add('arriving');
    fadeTimer = setTimeout(close, 480);
  }, options);
  window.addEventListener('melo-launch-error', close, options);
  window.addEventListener('pagehide', close, options);
  document.addEventListener('visibilitychange', () => { if (document.hidden) close(); }, options);
  dialog.addEventListener('cancel', event => { event.preventDefault(); close(); }, options);
  dialog.showModal();
})();
