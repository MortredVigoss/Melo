import { currentRequestContext } from '../../runtime/requestScope.js';
import { developmentRuntime } from '../../development/runtime.js';

export const developmentTool = {
  id: 'development_job', name: 'Development Job', category: 'development', capability: ['readFiles', 'writeFiles', 'runCommands'], requiresPermission: true, needsWorkspace: false, concurrency: false,
  description: 'Inspect capabilities, read compact progress, start or stop a development job created by the user in the desktop task panel. Jobs use an isolated container and fixed verification policy; they never automatically merge, push or install. Cannot create or approve a job through this tool.',
  parametersSchema: { type: 'object', properties: { action: { type: 'string', enum: ['list', 'status', 'progress', 'capabilities', 'start', 'stop'] }, id: { type: 'string' } }, required: ['action'] },
  examples: [{ action: 'list' }],
  effectFor: args => ['list', 'status', 'progress', 'capabilities'].includes(args?.action) ? 'read' : 'unknown',
  async run({ action, id }, toolContext = {}) {
    // Only a desktop chat may touch development jobs. A standing "always
    // allow" rule must not let a Telegram / Discord message start one.
    if (toolContext?.chatSource && toolContext.chatSource !== 'desktop') throw new Error('Development jobs can only be inspected or controlled from a Melo desktop chat, not from a remote or mobile channel.');
    const context = currentRequestContext();
    if (!context?.capabilityScope || !context.home) throw new Error('Development capability scope missing');
    const service = developmentRuntime(context.home, context.env);
    let result;
    if (action === 'capabilities') result = await service.simulator.inventory();
    else if (action === 'list') result = (await service.list()).filter(job => job.agentId === context.capabilityScope.agentId).map(({ id, goal, status }) => ({ id, goal, status }));
    else {
      const job = await service.read(id);
      if (job.agentId !== context.capabilityScope.agentId) throw new Error('This job belongs to another Agent');
      if (action === 'status') result = await service.details(id);
      else if (action === 'progress') result = await service.progress(id);
      else if (action === 'start') result = await service.start(id, await service.prepare(job, context.capabilityScope));
      else if (action === 'stop') result = await service.stop(id);
      else throw new Error('Invalid development action');
    }
    return { ok: true, output: JSON.stringify(result) };
  },
};
