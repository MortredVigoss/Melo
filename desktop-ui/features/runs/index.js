// Runs feature entry: the list of everything the background service is running.
import { installRunsController, runsActions, refreshRuns, followAfterRender, closeRunsOnOutsideClick } from './controller.js';
import { runsState } from './state.js';
import { renderLiveRuns, waitingRuns } from './view.js';

export { createNotificationOpener } from './controller.js';

export function installRunsFeature(context) {
  installRunsController(context);
  return {
    actions: runsActions,
    // The top bar (render).
    renderLiveRuns,
    // The home page.
    waitingRuns,
    // After the first page data, when the window comes back, and when a reply starts here.
    refresh: refreshRuns,
    // render() hook, after the chat hooks.
    followAfterRender,
    // 'click', next to the other outside-click checks.
    closeOnOutsideClick: closeRunsOnOutsideClick,
    getState: () => runsState,
  };
}
