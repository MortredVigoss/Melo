// Schedules feature entry: the Customize → Scheduled tasks page. The card that
// asks before a task is created belongs to the approvals feature, which words
// it with text.js.
import { installSchedulesController, ensureSchedules, refreshOnReturn, schedulesActions, schedulesState } from './controller.js';
import { renderSchedulesPane } from './view.js';

export function installSchedulesFeature(context) {
  installSchedulesController(context);
  return {
    actions: schedulesActions, renderPane: renderSchedulesPane, getState: () => schedulesState,
    // The home page: the tasks as last read, kept current while it is in view.
    currentTasks: () => { ensureSchedules(); return schedulesState.tasks; },
    refreshOnReturn,
  };
}
