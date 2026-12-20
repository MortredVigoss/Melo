import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createDevelopmentRoutes } from './developmentRoutes.js';
import { createJobStore } from '../development/store.js';
import { randomUUID } from 'node:crypto';

test('development HTTP rejects foreign origins and sync credentials before any mutation', async t => {
  let creates = 0, approvals = 0;
  const service = { list: async () => [], prepare: async () => ({}), create: async body => { creates++; return body; }, approve: async () => { approvals++; return {}; } };
  const routes = createDevelopmentRoutes({ service });
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://localhost');
    await routes.handle(request, response, url, (req, res) => {
      if (req.headers.origin === 'http://local.test') return true;
      res.writeHead(403); res.end(); return false;
    });
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening'); t.after(() => new Promise(resolve => server.close(resolve)));
  const post = (path, headers = {}, body = {}) => fetch(`http://127.0.0.1:${server.address().port}/api/development/${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  assert.equal((await post('create', { origin: 'https://evil.test' })).status, 403);
  assert.equal((await post('approve', { origin: 'http://local.test', authorization: 'Bearer sync-token' })).status, 403);
  assert.equal((await post('signals', { origin: 'https://evil.test' },{action:'configure',enabled:true})).status, 403);
  assert.equal((await post('signals', { origin: 'http://local.test', authorization:'Bearer phone' },{action:'scan'})).status, 403);
  for (const action of ['contracts','promote','retire','integrate','release']) {
    assert.equal((await post(action,{origin:'http://local.test', authorization:'Bearer sync-token'})).status,403);
    assert.equal((await post(action,{origin:'https://other.test'})).status,403);
  }
  assert.equal(creates, 0); assert.equal(approvals, 0);
  assert.equal((await post('create', { origin: 'http://local.test' }, { goal: 'fixture' })).status, 200);
  assert.equal(creates, 1);
});

test('real server exposes development jobs and keeps mutations behind the origin gate', { timeout: 45000 }, async t => {
  const home = await mkdtemp(join(tmpdir(), 'melo-dev-http-'));
  const interruptedId = `dev_${randomUUID()}`;
  await createJobStore(home).save({ id: interruptedId, status: 'implementing', goal: 'Interrupted fixture', revision: 1 });
  const child = spawn(process.execPath, ['src/server.js', '--host', '127.0.0.1', '--port', '0'], { cwd: fileURLToPath(new URL('../../', import.meta.url)), env: { ...process.env, MELO_HOME: home, MELO_TEST_MODE: '1', MELO_MEMORY_RUNTIME: '0', MELO_DREAMING_ENABLED: '0' }, stdio: ['ignore', 'pipe', 'pipe'] });
  const closed = once(child, 'exit');
  t.after(async () => { const timer = setTimeout(() => child.kill('SIGKILL'), 5000); child.kill('SIGTERM'); await closed; clearTimeout(timer); await rm(home, { recursive: true, force: true }); });
  let log = '';
  child.stderr.on('data', chunk => { log += chunk; });
  const base = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(log.slice(-2000))), 20000);
    child.once('exit', () => { clearTimeout(timer); reject(new Error(log.slice(-2000))); });
    child.stdout.on('data', chunk => { log += chunk; const match = log.match(/listening at (http:\/\/127\.0\.0\.1:\d+)/); if (match) { clearTimeout(timer); resolve(match[1]); } });
  });
  // Read the individual job before ever requesting the list/panel: startup
  // recovery must already be wired, rather than relying on a UI list request.
  const detail = await (await fetch(base + `/api/development/job?id=${interruptedId}`)).json();
  assert.equal(detail.job.status, 'interrupted');
  const result = await fetch(base + '/api/development/jobs'); assert.equal(result.status, 200); assert.equal((await result.json()).jobs[0].status, 'interrupted');
  const foreignRead = await fetch(base + '/api/development/jobs', { headers:{origin:'https://other.invalid'} });
  assert.equal(foreignRead.status,403);
  const denied = await fetch(base + '/api/development/create', { method: 'POST', headers: { origin: 'https://evil.test', 'content-type': 'application/json' }, body: '{}' });
  assert.equal(denied.status, 403);
});

function localProbe(routes, { path = '/api/development/jobs', method = 'GET', address, origin, header, gate = true } = {}) {
  let responseCode, reads = 0;
  const request = {
    method, socket: { remoteAddress:address },
    headers: { host:'localhost:43127', origin, 'x-forwarded-for':'127.0.0.1', ...header },
    async *[Symbol.asyncIterator]() { reads++; yield Buffer.from('{}'); },
  };
  const response = { writeHead(code) { responseCode = code; }, end() {} };
  const check = (req, res) => {
    if (req.headers.origin === undefined || req.headers.origin === 'http://localhost:43127') return true;
    res.writeHead(403); res.end(); return false;
  };
  return routes.handle(request,response,new URL(path,'http://localhost:43127'),gate ? check : undefined)
    .then(matched => ({matched,responseCode,reads}));
}

test('development read requires both a local peer and the browser origin gate', async () => {
  let reads = 0;
  const routes = createDevelopmentRoutes({service:{list:async()=>{reads++;return [];}}});
  for (const entry of [{address:'192.0.2.7'}, {address:'::ffff:192.0.2.7'}, {address:'2001:db8::7'}, {},
      {address:'localhost'}, {address:'::1',gate:false}, {address:'127.0.0.1',origin:'https://other.invalid'},
      {address:'127.0.0.1',header:{authorization:'Bearer remote'}}]) {
    assert.equal((await localProbe(routes,entry)).responseCode,403);
  }
  assert.equal(reads,0);
  for (const address of ['127.0.0.1','127.0.1.1','::1','::ffff:127.0.0.1','::ffff:7f00:1']) {
    assert.equal((await localProbe(routes,{address})).responseCode,200);
  }
  assert.equal(reads,5);
});

test('all development writes reject a non-local socket before parsing any request body', async () => {
  const routes = createDevelopmentRoutes({service:{}});
  const writes = routes.inventory.filter(r=>r.method==='POST');
  assert.ok(writes.some(r=>r.path.endsWith('/release')));
  for (const {path,method} of writes) {
    for (const address of ['192.0.2.7','::ffff:192.0.2.7','2001:db8::7',undefined]) {
      const result = await localProbe(routes,{path,method,address,origin:'http://localhost:43127'});
      assert.deepEqual(result,{matched:true,responseCode:403,reads:0},path);
    }
  }
});
