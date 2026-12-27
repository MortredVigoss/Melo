// Signing in to a remote MCP server the standard way, against a server that enforces the rules. The test plays the browser.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { startOAuthMcpServer } from '../../testSupport/oauthMcpServer.js';
import { runWithRequestContext } from '../../runtime/requestScope.js';
import { createRequestContext } from '../../runtime/requestContext.js';
import { getMcpTool } from '../../tools/mcpRegistry.js';
import { connectMcpServer, disconnectMcpServer, mcpServerStates, mcpSignIn } from '../manager.js';
import { SignInStore } from './signInStore.js';
import { ServerSignIn } from './serverSignIn.js';
import { CALLBACK_URL } from './callback.js';

process.env.MELO_KEYCHAIN = '0'; // The user's Keychain is not for tests.
const eventually = async check => { for (let n = 0; n < 200; n++) { const value = await check(); if (value) return value; await new Promise(done => setTimeout(done, 10)); } assert.fail('did not happen'); };

async function setup(t, options) {
  const home = await mkdtemp(join(tmpdir(), 'melo-sign-in-')), id = `signin-${randomBytes(3).toString('hex')}`;
  const service = await startOAuthMcpServer(t, options), context = createRequestContext({ home });
  const inHome = work => runWithRequestContext(context, work), output = [];
  for (const level of ['log', 'info', 'warn', 'error']) t.mock.method(console, level, (...args) => { output.push(args.join(' ')); });
  t.after(async () => { disconnectMcpServer(id); await rm(home, { recursive: true, force: true }); });
  const connect = () => inHome(() => connectMcpServer(id, { url: service.url }));
  const view = async () => (await inHome(mcpServerStates))[id];
  return { home, id, service, output, connect, view, inHome, step: (action, more) => inHome(() => mcpSignIn(id, { action, ...more })),
    note: (args = {}) => inHome(() => getMcpTool(`mcp:${id}:note`).run(args, { chatId: 'c' })),
    signIn: async () => { const { url } = await inHome(() => mcpSignIn(id, { action: 'start' })); const page = await service.visit(url); await eventually(async () => (await view()).status === 'connected' && (await view()).signIn.status === 'signed-in'); return { url: new URL(url), page }; } };
}

test('a service that asks for it: the user signs in once, the token is renewed by itself, and signing out ends it', async t => {
  const { home, service, output, connect, view, step, note, signIn } = await setup(t);
  assert.equal((await connect()).connected, false);
  assert.equal((await view()).signIn.status, 'needed');
  assert.equal(service.state.registrations, 0, 'nothing is registered before the user asks');

  const { url, page } = await signIn();
  assert.deepEqual([page.status, url.searchParams.get('code_challenge_method'), url.searchParams.get('resource'), url.searchParams.get('scope')], [200, 'S256', service.url, 'read']);
  assert.equal(url.searchParams.get('redirect_uri'), CALLBACK_URL);
  assert.equal((await note({ text: 'a' })).ok, true);

  service.expire();
  const [one, two] = await Promise.all([note({ text: 'b' }), note({ text: 'c' })]);
  assert.deepEqual([one.ok, two.ok, service.state.refreshes], [true, true, 1], 'calls side by side renew it once');
  // A new start of Melo: only what was saved is left.
  const saved = JSON.parse(await readFile(join(home, 'mcp-sign-ins.json'), 'utf8')).servers;
  const again = new ServerSignIn({ name: Object.keys(saved)[0], url: service.url, store: new SignInStore(home, { keys: null }) });
  assert.equal((await again.view()).status, 'signed-in');

  const { access_token: access, refresh_token: refresh } = Object.values(saved)[0].plain.tokens;
  assert.equal((await stat(join(home, 'mcp-sign-ins.json'))).mode & 0o777, 0o600);
  const shown = JSON.stringify(await view()) + output.join('\n') + page.text;
  for (const secret of [access, refresh, url.searchParams.get('state')]) assert.equal(shown.includes(secret), false, 'no token in the log, the settings or the page');

  await step('sign-out');
  assert.deepEqual([(await view()).signIn.status, service.state.revoked], ['needed', [refresh]]);
  assert.equal((await readFile(join(home, 'mcp-sign-ins.json'), 'utf8')).includes(refresh), false);
  await signIn();
  assert.equal(service.state.registrations, 1, 'the registration is used again');
});

test('a sign-in that ended at the service: the call reports it, nothing runs, and signing in again helps', async t => {
  const { service, connect, view, note, signIn } = await setup(t);
  await connect(); await signIn();
  service.forget();
  const result = await note({ text: 'x' });
  assert.deepEqual([result.ok, result.error, result.meta.executionStarted, service.state.calls], [false, 'MCP_SIGN_IN_REQUIRED', false, []]);
  assert.equal((await view()).signIn.status, 'needed');
  await signIn();
  assert.equal((await note({ text: 'y' })).ok, true);
});

test('a service that lets anybody look and asks only at the first call; its further permission is asked for at the next sign-in', async t => {
  const { service, connect, view, note, signIn } = await setup(t, { anonymous: true });
  assert.equal((await connect()).connected, true);
  assert.equal((await view()).signIn.status, 'none');
  assert.equal((await note()).error, 'MCP_SIGN_IN_REQUIRED');
  await signIn();
  assert.equal((await note()).ok, true);
  service.state.needScope = 'write';
  assert.equal((await note()).error, 'MCP_SIGN_IN_REQUIRED');
  const { url } = await signIn();
  assert.deepEqual(url.searchParams.get('scope').split(' ').sort(), ['read', 'write']);
  assert.equal((await note()).ok, true);
});

test("an application of the user's own is used where the service registers nobody, and its secret stays out of the settings", async t => {
  const { service, connect, view, step, signIn } = await setup(t, { registration: false, apps: { mine: { secret: 'app-secret', redirect: CALLBACK_URL } }, methods: ['client_secret_post'] });
  await connect();
  await assert.rejects(step('start'), { reason: 'own-app' });
  assert.equal((await view()).signIn.problem, 'own-app');
  await step('app', { clientId: 'mine', clientSecret: 'app-secret', scope: 'read extra' });
  const { url } = await signIn();
  assert.deepEqual([url.searchParams.get('client_id'), url.searchParams.get('scope'), service.state.registrations], ['mine', 'read extra', 0]);
  const shown = (await view()).signIn;
  assert.deepEqual([shown.clientId, shown.hasSecret, JSON.stringify(shown).includes('app-secret')], ['mine', true, false]);
});

for (const [what, leave] of [
  ['signing out', async ({ step }) => { await step('sign-out'); }],
  ['naming another application', async ({ step }) => { await step('app', { clientId: 'other' }); }],
]) test(`${what} while the token is being renewed is final: nothing comes back, and the late token is ended too`, async t => {
  const setting = await setup(t), { home, service, connect, view, note, signIn } = setting, renewal = Promise.withResolvers();
  await connect(); await signIn();
  service.state.hold = renewal.promise;
  service.expire();
  const running = note({ text: 'late' });
  await eventually(() => service.state.refreshes === 1);
  await leave(setting);
  renewal.resolve();
  assert.equal((await running).ok, false);
  await eventually(() => service.live() === 0);
  assert.deepEqual([(await view()).signIn.status, (await view()).signIn.signedIn, service.state.calls], ['needed', false, []]);
  assert.equal(Object.values(JSON.parse(await readFile(join(home, 'mcp-sign-ins.json'), 'utf8')).servers)[0].plain.tokens, undefined);
});

test('a service the user disconnected stays off, whatever happens to its sign-in', async t => {
  const { id, service, connect, view, step, signIn } = await setup(t, { anonymous: true });
  await connect();
  const { url } = await step('start');
  disconnectMcpServer(id);
  await service.visit(url).catch(() => {}); // the page is still open in the browser
  assert.equal((await view()).status, 'disconnected');
  await signIn(); // asked for again, so it is wanted
  disconnectMcpServer(id);
  await step('sign-out');
  assert.deepEqual([(await view()).status, service.live()], ['disconnected', 0]);
});

test('a service that has forgotten the registration gets a new one', async t => {
  const { service, connect, step, note, signIn } = await setup(t);
  await connect(); await signIn();
  // It says so when the token is renewed ...
  service.clients.clear(); service.expire();
  assert.equal((await note()).error, 'MCP_SIGN_IN_REQUIRED');
  await signIn();
  assert.equal(service.state.registrations, 2);
  // ... or only on its own page, from which the browser never returns.
  await step('sign-out');
  service.clients.clear();
  assert.equal((await service.visit((await step('start')).url)).status, 400);
  await signIn();
  assert.deepEqual([service.state.registrations, (await note()).ok], [3, true]);
});

test('after the sign-in the service is connected with the configuration it has now', async t => {
  const { id, service, connect, inHome, signIn } = await setup(t);
  await connect();
  await inHome(() => connectMcpServer(id, { url: service.url, headers: { 'x-team': 'new' } }));
  await signIn();
  assert.equal(service.state.headers['x-team'], 'new');
});

test('one refused call does not turn a good sign-in into a missing one', async t => {
  const { service, connect, view, note, signIn } = await setup(t), shown = async () => { const { signIn } = await view(); return [signIn.status, signIn.signedIn]; };
  await connect(); await signIn();
  service.state.needScope = 'write';
  assert.equal((await note()).error, 'MCP_SIGN_IN_REQUIRED');
  assert.deepEqual(await shown(), ['more', true], 'signed in, and one action wants more');
  await signIn();
  assert.deepEqual(await shown(), ['signed-in', true]);
  service.state.refuse = true;
  assert.equal((await note()).error, 'MCP_SIGN_IN_REQUIRED');
  assert.deepEqual(await shown(), ['needed', true]);
  service.state.refuse = false;
  assert.equal((await note()).ok, true);
  assert.deepEqual(await shown(), ['signed-in', true], 'the service takes it again');
});

test('a refusal, a foreign answer and a cancelled sign-in save nothing', async t => {
  const { home, service, connect, view, step } = await setup(t);
  await connect();
  service.state.deny = true;
  assert.equal((await service.visit((await step('start')).url)).status, 400);
  assert.equal((await view()).signIn.problem, 'denied');
  service.state.deny = false;
  const { url } = await step('start');
  assert.equal((await fetch(`${CALLBACK_URL}?code=stolen&state=guess`)).status, 400);
  assert.equal((await view()).signIn.status, 'pending', 'an answer without the right state changes nothing');
  await step('cancel');
  assert.equal((await view()).signIn.status, 'needed');
  await eventually(() => fetch(url).then(() => false, () => true));
  await assert.rejects(readFile(join(home, 'mcp-sign-ins.json')), { code: 'ENOENT' });
});

test('with the usual port in use Melo registers another one; an application of the user cannot move and says so', async t => {
  const blocker = createServer(); blocker.listen(Number(new URL(CALLBACK_URL).port), '127.0.0.1'); await once(blocker, 'listening');
  t.after(() => blocker.close());
  const { connect, step, signIn } = await setup(t);
  await connect();
  const { url } = await signIn();
  assert.notEqual(url.searchParams.get('redirect_uri'), CALLBACK_URL);
  await step('app', { clientId: 'mine' });
  await assert.rejects(step('start'), { reason: 'port' });
});

test('a service that only knows tokens says no to a sign-in instead of opening a page', async t => {
  const { service, connect, view, step } = await setup(t, { metadata: false });
  await connect();
  await assert.rejects(step('start'), { reason: 'no-sign-in' });
  assert.deepEqual([(await view()).signIn.problem, service.state.registrations], ['no-sign-in', 0]);
});

test('a service that sends its sign-in to an address without HTTPS is not followed', async t => {
  const home = await mkdtemp(join(tmpdir(), 'melo-sign-in-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const asked = [];
  t.mock.method(globalThis, 'fetch', async input => { asked.push(String(input)); return Response.json({ resource: 'https://203.0.113.7/mcp', authorization_servers: ['http://203.0.113.8'] }); });
  const signIn = new ServerSignIn({ name: 'x', url: 'https://203.0.113.7/mcp', store: new SignInStore(home, { keys: null }) });
  await assert.rejects(runWithRequestContext(createRequestContext({ home }), () => signIn.start({ port: 0 })), { reason: 'unreachable' });
  assert.equal(asked.some(url => url.startsWith('http:')), false);
});

test('saved sign-ins are encrypted where there is a key; without the right key they count as none', async t => {
  const home = await mkdtemp(join(tmpdir(), 'melo-sign-in-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  let key = null;
  const keys = { read: async () => key, create: async () => (key = randomBytes(32)) };
  const value = { url: 'https://a.example/mcp', tokens: { access_token: 'very-secret' } };
  await Promise.all([new SignInStore(home, { keys }).set('a', value)]);
  const raw = await readFile(join(home, 'mcp-sign-ins.json'), 'utf8');
  assert.equal(raw.includes('very-secret') || raw.includes('a.example'), false);
  assert.deepEqual(await new SignInStore(home, { keys }).get('a'), value);
  assert.equal(await new SignInStore(home, { keys: { read: async () => randomBytes(32) } }).get('a'), null);
  await assert.rejects(new SignInStore(home, { keys: { read: async () => { throw new Error('locked'); } } }).get('a'), /locked/);
  assert.equal(await readFile(join(home, 'mcp-sign-ins.json'), 'utf8'), raw, 'a Keychain that does not answer loses nothing');
});

test('a failed local sign-out must not publish an in-memory logout or revoke a usable session', async () => {
  const url='https://unit.invalid/', name='fixture';
  const original={url,tokens:{access_token:'local-fixture'}};
  let events=0;
  const store={get:async()=>structuredClone(original), set:async()=>{throw new Error('disk unavailable');}};
  const live=new ServerSignIn({name,url,store});
  live.onChange=()=>events++;
  assert.equal((await live.view()).signedIn,true);
  await assert.rejects(live.signOut());
  assert.equal((await live.view()).signedIn,true);
  assert.equal(await live.transport.authProvider.token(),'local-fixture');
  assert.equal(events,0);
});

test('a second instance observes replacement and sign-out before using a cached connection', async t=>{
  const home=await mkdtemp(join(tmpdir(),'sign-in-shared-'));
  t.after(()=>rm(home,{recursive:true,force:true}));
  const url='https://unit.invalid/',name='sample';
  const store=new SignInStore(home,{keys:null});
  const other=new ServerSignIn({url,name,store:new SignInStore(home,{keys:null})});
  const client=new ServerSignIn({url,name,store});
  const save=value=>store.set(name,{url,tokens:{access_token:value}});
  await save('v1'); assert.equal(await other.transport.authProvider.token(),'v1');
  await save('v2'); assert.equal(await other.transport.authProvider.token(),'v2');
  await client.signOut();
  assert.equal((await other.view()).signedIn,false);
  assert.equal(await other.transport.authProvider.token(),undefined);
  assert.equal((await client.view()).revocation,'unconfirmed');
});
