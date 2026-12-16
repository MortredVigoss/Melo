import { createRouteRegistry } from './routeRegistry.js';
import { readJsonBody, sendJson } from './transport.js';
import { releaseAction, releasesFor, releaseDevices } from '../development/nativeRelease.js';
import { filePilot } from '../development/filePilot.js';
import { developmentRuntime } from '../development/runtime.js';

export function createDevelopmentRoutes({ home, env, service = developmentRuntime(home, env) }) {
  // Begin reconciliation when the server composes its routes, not only when a
  // user happens to open the development panel. Other app routes stay usable.
  const recovery = service.initialize?.() || Promise.resolve();
  recovery.catch(() => {});
  const action = handler => async ({ request, response, url }) => {
    // Remote sync tokens never authorize development or candidate approval.
    if (request.headers.authorization) { sendJson(response, 403, { error: 'Development actions require the local desktop' }); return; }
    try {
      await recovery;
      const input = request.method === 'POST' ? await readJsonBody(request, { maxBytes: 64000 }) : Object.fromEntries(url.searchParams);
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid development request');
      sendJson(response, 200, await handler(input));
    } catch (error) { sendJson(response, error.statusCode || 409, { error: error.message }); }
  };
  return createRouteRegistry([
    { method: 'GET', path: '/api/development/jobs', auth: 'local-read', handler: action(async ({ compact }) => { const jobs = await service.list(); return { jobs: compact === '1' ? jobs.map(({ id, goal, status, revision, iteration }) => ({ id, goal, status, revision, comparisonState: iteration?.comparisonState })) : jobs }; }) },
    { method: 'GET', path: '/api/development/job', auth: 'local-read', handler: action(({ id, compact }) => service.details(id, { compact: compact === '1' })) },
    { method: 'POST', path: '/api/development/create', auth: 'local-write', handler: action(async input => { await service.prepare(input); return service.create(input); }) },
    { method: 'GET', path: '/api/development/file-pilot', auth: 'local-read', handler: action(() => filePilot) },
    { method: 'GET', path: '/api/development/capabilities', auth: 'local-read', handler: action(() => service.simulator.inventory()) },
    { method: 'GET', path: '/api/development/release-devices', auth: 'local-read', handler: action(async () => ({ devices: await releaseDevices() })) },
    { method: 'GET', path: '/api/development/releases', auth: 'local-read', handler: action(async ({ id }) => ({ releases: await releasesFor(home,id) })) },
    { method: 'POST', path: '/api/development/release', auth: 'local-write', handler: action(input => releaseAction({ service,home,env },input)) },
    { method: 'GET', path: '/api/development/progress', auth: 'local-read', handler: action(({ id }) => service.progress(id)) },
    { method: 'GET', path: '/api/development/screenshot', auth: 'local-read', handler: action(({ id, hash }) => service.simulator.screenshot(id, hash)) },
    { method: 'POST', path: '/api/development/device-hub', auth: 'local-write', handler: action(() => service.simulator.deviceHub()) },
    { method: 'POST', path: '/api/development/simulator', auth: 'local-write', handler: action(({ id, action, selector, text, points }) => service.deviceAction(id, { action, selector, text, points })) },
    { method: 'POST', path: '/api/development/compare', auth: 'local-write', handler: action(async ({ id }) => service.compare(id, await service.prepare(await service.read(id)))) },
    { method: 'POST', path: '/api/development/start', auth: 'local-write', handler: action(async ({ id }) => service.start(id, await service.prepare(await service.read(id)))) },
    { method: 'POST', path: '/api/development/stop', auth: 'local-write', handler: action(({ id }) => service.stop(id)) },
    { method: 'POST', path: '/api/development/recover', auth: 'local-write', handler: action(({ id }) => service.recover(id)) },
    { method: 'POST', path: '/api/development/approve', auth: 'local-write', handler: action(({ id, headSha, revision }) => service.approve(id, headSha, revision)) },
    { method: 'POST', path: '/api/development/export', auth: 'local-write', handler: action(({ id }) => service.exportCandidate(id)) },
  ]);
}
