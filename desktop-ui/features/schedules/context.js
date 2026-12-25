// The narrow context app.js hands the schedules feature (features/README.md).
import { checkFeatureContext } from '../featureContext.js';

const SCHEDULES_CONTEXT = Object.freeze(['getBootstrap', 'api', 'render', 'bgRender', 'notify', 'escapeHtml']);

export let getBootstrap, render, bgRender, notify, escapeHtml, schedulesApi;

export function bindSchedulesContext(context) {
  checkFeatureContext('schedules', context, SCHEDULES_CONTEXT);
  ({ getBootstrap, render, bgRender, notify, escapeHtml } = context);
  schedulesApi = {
    list: () => context.api('/api/scheduled-tasks'),
    /** { id, action, command? }, answered with the list as it is afterwards. */
    act: body => context.api('/api/scheduled-tasks/action', { method: 'POST', body }),
  };
}
