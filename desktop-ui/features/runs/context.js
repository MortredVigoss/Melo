// The narrow context app.js hands the runs feature (features/README.md).
// chatInView() is the id of the chat on screen, or null; followRuns() lets the
// chat feature show the run of that chat; settledHere() tells whether this
// window shows or already showed a run itself; endedHere() whether it received the end; sendingHere() whether it shows a running reply;
// userHere() whether the user is at this window, so that what is on screen is seen.
import { checkFeatureContext } from '../featureContext.js';
import { createRunsApi } from './api.js';

const RUNS_CONTEXT = Object.freeze([
  'getBootstrap', 'api', 'render', 'bgRender', 'notify', 'refreshBootstrap', 'chatInView', 'followRuns', 'settledHere', 'endedHere', 'sendingHere', 'pageIdle', 'userHere', 'escapeHtml',
]);

export let getBootstrap, render, bgRender, notify, refreshBootstrap, chatInView, followRuns, settledHere, endedHere, sendingHere, pageIdle, userHere, escapeHtml, runsApi;

export function bindRunsContext(context) {
  checkFeatureContext('runs', context, RUNS_CONTEXT);
  ({ getBootstrap, render, bgRender, notify, refreshBootstrap, chatInView, followRuns, settledHere, endedHere, sendingHere, pageIdle, userHere, escapeHtml } = context);
  runsApi = createRunsApi(context.api);
}
