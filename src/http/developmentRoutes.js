import { BlockList, isIP } from 'node:net';
import { developmentSignals } from '../development/signals.js';
import { iterationLimits } from '../development/iteration.js';
import { createRouteRegistry } from './routeRegistry.js';
import { readJsonBody, sendJson } from './transport.js';
import { releaseAction, releasesFor, releaseDevices } from '../development/nativeRelease.js';
import { filePilot } from '../development/filePilot.js';
import { developmentRuntime } from '../development/runtime.js';

// A desktop may bind to the LAN for other services. Origin, Host and
// forwarding headers cannot establish that a caller is on this machine.
const loopback = new BlockList();
loopback.addSubnet('127.0.0.0',8,'ipv4');
loopback.addAddress('::1','ipv6');
function localPeer(address) {
  const family = typeof address === 'string' && isIP(address);
  // BlockList also matches IPv4-mapped IPv6 socket addresses.
  return !!family && loopback.check(address, family === 6 ? 'ipv6' : 'ipv4');
}

export function createDevelopmentRoutes({ home, env, service = developmentRuntime(home, env) }) {
  // Begin reconciliation when the server composes its routes, not only when a
  // user happens to open the development panel. Other app routes stay usable.
  const recovery = service.initialize?.() || Promise.resolve();
  recovery.catch(() => {});
  const action = handler => async ({ request, response, url, requireLocalOrigin }) => {
    // routeRegistry already checks the origin on every write. Apply the
    // same policy to development data, including jobs and local signals.
    if (!localPeer(request.socket?.remoteAddress) || request.headers.authorization !== undefined ||
        typeof requireLocalOrigin !== 'function') {
      sendJson(response, 403, { error: 'Development actions require the local desktop' });
      return;
    }
    if (request.method === 'GET' && !requireLocalOrigin(request,response)) return;
    try {
      await recovery;
      const input = request.method === 'POST' ? await readJsonBody(request, { maxBytes: 64000 }) : Object.fromEntries(url.searchParams);
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid development request');
      sendJson(response, 200, await handler(input));
    } catch (error) { sendJson(response, error.statusCode || 409, { error: error.message }); }
  };
  const signals = () => developmentSignals(home);
  return createRouteRegistry([
    { method: 'POST', path: '/api/development/contracts', auth: 'local-write', handler: action(input => service.checkContracts(input)) },
    { method: 'GET', path: '/api/development/signals', auth: 'local-read', handler: action(() => signals().snapshot()) },
    { method: 'POST', path: '/api/development/signals', auth: 'local-write', handler: action(async input => {
      if (input.action === 'configure' && typeof input.enabled === 'boolean') return signals().configure(input.enabled);
      if (input.action === 'scan') {
        if (input.feedback && !input.traceId) throw new Error('Select a single local trace for feedback');
        return signals().scan({traceId:input.traceId,feedback:input.feedback === true});
      }
      if (input.action === 'proposal') return signals().proposal(input.id);
      throw new Error('Unknown development signal action');
    }) },
    { method: 'GET', path: '/api/development/jobs', auth: 'local-read', handler: action(async ({ compact }) => { const jobs = await service.list(); return { iterationLimits, jobs: compact === '1' ? jobs.map(({ id, goal, status, revision, iteration, promotion }) => ({ id, goal, status, revision, generation:iteration?.generation, promoted:promotion?.valid===true && !promotion.retiredAt && !iteration?.retryOf, iterationRole: iteration?.role, comparisonState: iteration?.comparisonState })) : jobs }; }) },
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
    { method: 'POST', path: '/api/development/retry', auth: 'local-write', handler: action(({id,headSha,revision}) => service.retry(id,headSha,revision)) },
    { method: 'POST', path: '/api/development/promote', auth: 'local-write', handler: action(({id,headSha,revision}) => service.promote(id,headSha,revision)) },
    { method: 'POST', path: '/api/development/retire', auth: 'local-write', handler: action(({id,headSha,revision}) => service.retire(id,headSha,revision)) },
    { method: 'POST', path: '/api/development/integrate', auth: 'local-write', handler: action(({id,headSha,revision,operation}) => service.integrate(id,headSha,revision,operation)) },
    { method: 'POST', path: '/api/development/export', auth: 'local-write', handler: action(({ id }) => service.exportCandidate(id)) },
  ]);
}
