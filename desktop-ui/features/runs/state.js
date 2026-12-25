// Runs feature state: what the background service is running, as last read.
function createRunsState() {
  return { runs: [], open: false, notice: 0, stopping: new Set(), timer: null, reading: false, chat: null, sending: false };
}

export let runsState = createRunsState();

export function resetRunsState() {
  clearTimeout(runsState.timer);
  runsState = createRunsState();
  return runsState;
}
