// Runs feature state: what the background service is running and what the user has not looked at, as last read.
function createRunsState() {
  return { runs: [], unread: [], open: false, notice: 0, revision: 0, request: null, stopping: new Set(), timer: null, chat: null, sending: false,
    // Requests whose saved reply was on screen while the user was at this window.
    presented: null, reloadRequired:false, shown: new Set() };
}

export let runsState = createRunsState();

export function resetRunsState() {
  clearTimeout(runsState.timer);
  runsState.request?.waiting?.abort();
  runsState = createRunsState();
  return runsState;
}
