// The narrow context app.js hands the schedules feature (features/README.md).
// onHome() tells whether the home page, which shows today's next task, is in view.
import { checkFeatureContext } from '../featureContext.js';

const SCHEDULES_CONTEXT = Object.freeze(['getBootstrap', 'api', 'render', 'bgRender', 'notify', 'escapeHtml', 'onHome']);

export let getBootstrap, render, bgRender, notify, escapeHtml, onHome, schedulesApi;

export function bindSchedulesContext(context) {
  checkFeatureContext('schedules', context, SCHEDULES_CONTEXT);
  ({ getBootstrap, render, bgRender, notify, escapeHtml, onHome } = context);
  schedulesApi = {
    list: () => context.api('/api/scheduled-tasks'),
    /** { id, action, command? }, answered with the list as it is afterwards. */
    act: body => context.api('/api/scheduled-tasks/action', { method: 'POST', body }),
  };
}
