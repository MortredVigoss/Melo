// One owner for the current query's asynchronous work. Snapshot revisions
// describe server state, not which user input a response belongs to.
export function createSearchSession(host, paint) {
  let request = null, source = null, timer = null, frame = null;

  function cancelTimer() {
    if (timer !== null) host.clearTimeout(timer);
    timer = null;
  }
  function closeStream() {
    const previous = source;
    source = null;
    previous?.close();
  }
  function stopStream() {
    closeStream();
    if (frame !== null) host.cancelAnimationFrame(frame);
    frame = null;
  }
  function invalidate() {
    cancelTimer();
    stopStream();
    request?.abort();
    request = null;
  }

  return {
    invalidate,
    stopStream,
    schedule(callback) {
      cancelTimer();
      timer = host.setTimeout(() => {
        timer = null;
        callback();
      }, 180);
    },
    beginRead() {
      cancelTimer();
      request?.abort();
      request = new AbortController();
      return request.signal;
    },
    isCurrent(signal) { return request?.signal === signal; },
    finishRead(signal) {
      if (request?.signal !== signal) return false;
      request = null;
      return true;
    },
    owns(stream) { return source === stream; },
    hasStream(url) { return source?.url === url; },
    attach(stream) {
      stopStream();
      source = stream;
    },
    finishStream(stream) {
      if (source !== stream) return;
      closeStream();
      this.queuePaint();
    },
    queuePaint() {
      if (frame !== null) return;
      frame = host.requestAnimationFrame(() => {
        frame = null;
        paint();
      });
    },
  };
}

export function searchContext(bootstrap) {
  if (bootstrap?.settings?.activeView !== 'search') return null;
  return bootstrap.activeProject?.id || bootstrap.settings.selectedProjectId || '';
}
