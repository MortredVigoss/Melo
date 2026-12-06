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
  const app = document.getElementById('app');
  let deadline, fadeTimer, closing = false, welcomeFinished = false, released = false;
  let lastReady, lastLabel;
  const lifetime = new AbortController();
  const options = {signal: lifetime.signal};
  function close() {
    if (!dialog.isConnected) return;
    clearTimeout(deadline);
    clearTimeout(fadeTimer);
    observer.disconnect();
    workspaceObserver.disconnect();
    lifetime.abort();
    dialog.close();
    dialog.remove();
  }
  function setLanguage() {
    frame.contentWindow?.postMessage({ type: 'melo-opening-language', language: document.documentElement.lang }, location.origin);
  }
  const observer = new MutationObserver(setLanguage);
  observer.observe(document.documentElement, {attributes:true, attributeFilter:['lang']});
  function publishWorkspace(force = false) {
    const launch = app.querySelector('.melo-launch');
    const ready = !launch && Boolean(app.querySelector('[data-neural-key="workspace"]'));
    const label = launch?.querySelector('[data-launch-caption]')?.textContent || '';
    if (force || lastReady !== ready || lastLabel !== label) {
      frame.contentWindow?.postMessage({ type: 'melo-opening-workspace-state', ready, label }, location.origin);
      lastReady = ready;
      lastLabel = label;
    }
    if (ready) workspaceObserver.disconnect();
    else workspaceObserver.observe(app, { childList: true, subtree: true, characterData: true });
    if (!welcomeFinished || released) return;
    if (ready) {
      released = true;
      clearTimeout(deadline);
      deadline = setTimeout(close, 1500);
      frame.contentWindow?.postMessage({ type: 'melo-opening-continue' }, location.origin);
    } else if (launch) {
      // Real startup is still in progress. Errors and the player's Skip action reveal native recovery.
      clearTimeout(deadline);
      deadline = 0;
    } else if (!deadline) {
      // If rendering failed after the loader was removed, let the user return to the app.
      deadline = setTimeout(close, 1500);
    }
  }
  const workspaceObserver = new MutationObserver(() => publishWorkspace());
  workspaceObserver.observe(app, { childList: true, subtree: true, characterData: true });
  frame.addEventListener('load', () => {
    setLanguage();
    publishWorkspace(true);
  }, options);
  // Recover if the local opening resources fail before the welcome handoff.
  deadline = setTimeout(close, 18000);
  window.addEventListener('message', event => {
    if (closing || event.origin !== location.origin || event.source !== frame.contentWindow) return;
    if (event.data?.type === 'melo-opening-ready') {
      welcomeFinished = true;
      publishWorkspace(true);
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
