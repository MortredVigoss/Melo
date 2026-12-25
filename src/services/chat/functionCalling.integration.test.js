import { removeTraceFixtureHome } from '../../testSupport/traceFixtureHome.js';
import test from 'node:test';
import {emptyCapabilities} from '../../domain/agent/capabilities.js';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { runChatAgentExecutionGraph } from './chatExecutionRunner.js';
import { createRequestContext } from '../../runtime/requestContext.js';
import { runWithRequestContext } from '../../runtime/requestScope.js';
import { registerTool, unregisterTool, getTool } from '../../tools/registryCore.js';
import { webSearchTool } from '../../tools/builtins/webSearchTool.js';
import { resolvePermission } from '../../tools/permissions.js';
import { resolveFileSafety } from '../../safety/fileSafetyGate.js';
import { stopLiveCommand } from '../../tools/liveCommand.js';
import { bashTool } from '../../tools/builtins/bashTool.js';
import { beginSupplements, addSupplement, usedSupplements, endSupplements } from './supplements.js';

const fn = (id, query, name = 'fixture_lookup') => ({ type: 'function_call', id: `item-${id}`,
  call_id: id, name, arguments: JSON.stringify({ query }), status: 'completed' });
const reasoning = id => ({ type: 'reasoning', id, summary: [], encrypted_content: 'opaque-fixture' });
const done = output => `data: ${JSON.stringify({ type: 'response.completed', response: { id: 'fixture-response', model: 'fixture-model', status: 'completed', output } })}\n\n`;
const message = { type: 'message', role: 'assistant', id: 'answer', status: 'completed', content: [{ type: 'output_text', text: '核对完成。', annotations: [] }] };

async function harness(t, respond, options={}) {
  const home = await mkdtemp(join(tmpdir(), 'melo-main-functions-'));
  const requests = [], events = [], executions = [], permissions = [];
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw); requests.push({ path: req.url, body });
    res.setHeader('content-type', 'text/event-stream');
    res.end(await respond(requests.length, body));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  registerTool({ id: 'fixture_lookup', capability:options.toolCapability, name: 'Fixture lookup', description: 'Read the requested fixture entry.',
    parametersSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
    requiresPermission: true, isConcurrencySafe: true,
    run: async args => { executions.push(args.query); return options.toolResult?.(args) ?? options.outcome ?? { ok: true, output: `found ${args.query}` }; } });
  t.after(async () => { unregisterTool('fixture_lookup'); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await removeTraceFixtureHome(home); });
  const config = { authMode: 'api-key', apiProtocol: 'responses', apiKey: 'fixture-key', model: 'fixture-model',
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`, activeLlmProfileId: 'fixture', conversationModelSelected: true };
  const text = options.text || '请调用工具读取本地代码并核对其中的内容';
  const chat = { id: 'fixture-chat', title: 'Fixture', mode: 'chat', agentId: 'main', projectId: null,
    messages: [{ id: 'user-1', role: 'user', content: text, createdAt: new Date().toISOString() }], sessionMemory: [] };
  const state = { projects: [], chats: [chat], tasks: [], approvals: [], artifacts: [], commandRuns: [], externalConnectors: [],
    agentProfiles: { main: { id: 'main', name: 'Fixture', model: 'fixture-model', tools: [], skills: [], channels: {}, identity: '', soulMd: '' } },
    projectAgentOverrides: {}, settings: { selectedChatId: chat.id, selectedAgentId: 'main', activeMode: 'chat', promptHistory: [] } };
  if (options.project) {
    await mkdir(join(home, '.git'));
    await writeFile(join(home, 'AGENTS.md'), 'Fixture rule: use the amber test suite.');
    await writeFile(join(home, 'package.json'), JSON.stringify({ scripts: { test: 'echo LOG_READY && sleep 10' } }));
    chat.projectId = 'coding-project';
    state.projects.push({ id: chat.projectId, name: 'Fixture repo', workspacePath: home });
  }
  if(options.profiles)state.agentProfiles=options.profiles;
  const context = Object.freeze({ ...createRequestContext({ home, chatId: chat.id, config,
    env: { MELO_MOCK_RESPONSE: '', MELO_DIAGNOSTICS_RECORD: '0', MELO_FUNCTION_CALLING: '', MELO_PROMPT_DEBUG: '0' } }),
    turnBinding: { role: 'main', project: null, taskId: null } });
  const run = signal => runWithRequestContext(context, () => runChatAgentExecutionGraph({ context, config, state, chat, signal, teamPlan:options.teamPlan,
    workspace: { rootPath: home, exists: false, entries: [], filePaths: [], fileCount: 0, commandTemplates: [], commandRuns: [] },
    connectors: [], skills: [], latestUserMessage: text, agentId: 'main', _dependencies: { getEmbedding: async () => null, deadlineClock: options.deadlineClock },
    sseEmitter(type, event) {
      events.push({ type, event });
      options.onEvent?.(type, event);
      if (type === 'tool_permission') {
        permissions.push(event);
        void resolvePermission(event.requestId, event.args?.query !== 'B');
      }
    },
  }));
  return { requests, events, executions, permissions, run };
}
// Explicit delegation fixtures exercise the same metered endpoint as direct lead work.
const routeCall = (id, task, role = 'research') => ({ ...fn(id, '', 'route_task'), arguments: JSON.stringify({ resume: null, role, task, scope: 'step', context: null, benefit: { kind: 'specialized_context', reason: 'Isolate evidence gathering for this fixture step.' } }) });
const memberBody = body => JSON.stringify(body).includes('You are the internal research specialist');
const checkerRequest = body => { try { return JSON.parse(body.input[0].content[0].text); } catch { return {}; } };
const observedId = (body, suffix) => (checkerRequest(body).observations || []).map(row => row.id).find(id => String(id).endsWith(suffix));
const successfulReadReview = (body, description = 'Read the permitted fixture entries') => {
  const evidenceIds = (checkerRequest(body).observations || []).filter(row => row.ok === true && row.executed === true && ['tool', 'source'].includes(row.type)).map(row => row.id);
  assert.ok(evidenceIds.length, 'successful review requires actual executed observations');
  return textReply(JSON.stringify({ decision: 'complete', reasonType: 'fulfilled', requirements: [{ text: description, kind: 'external_fact', status: 'met', evidenceIds }] }));
};

test('a real HTTP connectivity reply finishes as an answer with no tools or approvals', async t => {
  const text = '这是更新后的连通性检查。请只回复：更新验证通过。不要调用工具。';
  const h = await harness(t, () => done([{ ...message, content: [
    { type: 'output_text', text: '更新验证通过。', annotations: [] },
  ] }]), { text });
  const { normalizedReply } = await h.run();
  assert.equal(normalizedReply.content, '更新验证通过。');
  assert.equal(normalizedReply.completion.kind, 'answer');
  assert.equal(normalizedReply.completion.outcome, 'completed');
  assert.equal(normalizedReply.completion.summary, '回答已交付');
  assert.equal(h.requests.length, 1, 'one answer; retired intent classification makes no request and no verification retry');
  assert.equal(h.executions.length, 0);
  assert.equal(h.permissions.length, 0);
});

test('a short direct request still obeys refusal and cannot report the denied action as successful', async t => {
  let work = 0;
  const h = await harness(t, (_, body) => {
    if (goalReviewBody(body)) return textReply(JSON.stringify({ decision: 'needs_user', reasonType: 'permission', reason: 'The requested operation was denied.',
      requirements: [{ text: 'perform the requested operation', kind: 'external_effect', status: 'unavailable', evidenceIds: [] }] }));
    assert.equal(memberBody(body), false, 'a short task need not create a member');
    return ++work === 1 ? done([fn('denied-direct', 'B')]) : textReply('The operation succeeded.');
  }, { text: 'Do it.' });
  const result = await h.run();
  assert.equal(h.permissions.length, 1, 'the real approval gate is still reached');
  assert.equal(h.executions.length, 0, 'refusal prevents the underlying operation');
  assert.equal(work, 2);
  assert.notEqual(result.normalizedReply.completion.outcome, 'completed');
  assert.doesNotMatch(result.normalizedReply.content, /operation succeeded/);
  assert.equal(h.events.some(row => /^internal:/.test(row.event?.id || '')), false);
});

test('main chat sends native definitions, authorizes valid calls and returns all outputs across three real HTTP turns', async t => {
  const h = await harness(t, (round, body) => goalReviewBody(body) ? successfulReadReview(body) : done(round === 1
    ? [reasoning('rs-1'), fn('a', 'A'), fn('b', 'B'), fn('bad', 9), fn('hidden', 'secret', 'not_in_role')]
    : round === 2 ? [reasoning('rs-2'), fn('c', 'C')] : [message]));
  const result = await h.run();
  assert.equal(result.normalizedReply.content, '核对完成。');
  assert.deepEqual(h.executions, ['A', 'C']);
  assert.equal(h.permissions.length, 3, 'invalid/unknown calls never reach the authorization gate');
  assert.equal(new Set(h.permissions.map(p => p.requestId)).size, 3);
  assert.equal(h.requests.length, 4);
  assert.ok(h.requests.slice(0, 3).every(r => r.path === '/v1/responses' && r.body.tools.some(t => t.name === 'fixture_lookup' && t.strict)));
  assert.equal(h.requests[3].body.tools, undefined, 'the goal check has no tool definitions');
  const input = h.requests[2].body.input;
  const outputs = input.filter(i => i.type === 'function_call_output');
  assert.deepEqual(outputs.map(i => i.call_id), ['a', 'b', 'bad', 'hidden', 'c']);
  assert.equal(JSON.parse(outputs[1].output).ok, false);
  assert.equal(JSON.parse(outputs[2].output).error, 'INVALID_TOOL_ARGUMENTS');
  assert.equal(JSON.parse(outputs[3].output).error, 'UNKNOWN_TOOL');
  assert.deepEqual(input.filter(i => i.type === 'reasoning').map(i => i.id), ['rs-1', 'rs-2']);
  assert.equal(JSON.stringify(h.requests).includes('<tool_result'), false);
  assert.ok(h.events.some(e => e.type === 'execution_event' && e.event.status === 'completed' && e.event.name === 'fixture_lookup'));
  assert.equal(result.normalizedReply.content.includes('opaque-fixture'), false);
});

for (const hasBody of [true, false]) test(hasBody
  ? 'natural recommendation reaches API-key search execution and retains returned sources'
  : 'a search title and URL reach the lead but cannot prove a verified recommendation', async t => {
  const original = getTool('web_search');
  let searches = 0;
  unregisterTool('web_search');
  registerTool({ ...webSearchTool, requiresPermission: false, run: async () => {
    searches++;
    return { ok: true, output: 'Verified fixture venue: https://example.com/venue',
      ...(hasBody ? { completionSources: [{url:'https://example.com/venue', content:'Fixture venue serves brunch in Surry Hills and is well reviewed.'}] } : {}),
      meta: { sources: [{ url: 'https://example.com/venue', title: 'Fixture venue' }] } };
  } });
  t.after(() => { unregisterTool('web_search'); if (original) registerTool(original); });
  const searchCall = { ...fn('search', 'Surry Hills brunch', 'web_search'),
    arguments: JSON.stringify({ query: 'Surry Hills brunch', weatherLocation: null, num_results: null, freshness: null, noCache: null, allowBlockedDomains: null }) };
  const venue = [{ ...message, content: [{ type: 'output_text', text: '[Fixture venue](https://example.com/venue)', annotations: [] }] }];
  const lead = [], member = [];
  const h = await harness(t, (_, body) => {
    if (goalReviewBody(body)) {
      if (!hasBody) return successfulReadReview(body, 'The venue and its returned source link');
      const page = checkerRequest(body).observations.find(row => row.type === 'source' && row.url === 'https://example.com/venue');
      assert.ok(page?.ok && page.executed && page.reading === 'extracted');
      assert.match(page.text, /brunch in Surry Hills/);
      return textReply(JSON.stringify({ decision:'complete', reasonType:'fulfilled',
        requirements:[{text:'The venue and its returned source link', kind:'external_fact', status:'met', evidenceIds:[page.id]}] }));
    }
    if (memberBody(body)) { member.push(body); return done(member.length === 1 ? [searchCall] : venue); }
    lead.push(body); return done(lead.length === 1 ? [routeCall('route-1', 'Find well-reviewed Surry Hills restaurants and keep their source links.')] : venue);
  }, { text: 'Surry Hills 有什么好吃的饭店？' });
  const result = await h.run();
  assert.equal(searches, 1, JSON.stringify(h.requests.at(-1)?.body.input));
  assert.ok(lead[0].tools.some(tool => tool.name === 'route_task') && lead[0].tools.some(tool => tool.name === 'web_search'), 'the lead keeps its authorized search tool alongside optional routing');
  assert.ok(member[0].tools.some(tool => tool.name === 'web_search'), 'the research member searches');
  assert.match(JSON.stringify(lead[0]), /retrieve public evidence/);
  assert.match(JSON.stringify(member[1].input), /https:\/\/example.com\/venue/);
  assert.match(JSON.stringify(lead[1].input), /https:\/\/example.com\/venue/, 'the source reaches the lead through the handoff');
  if (hasBody) {
    assert.match(result.normalizedReply.content, /https:\/\/example.com\/venue/);
    assert.equal(result.normalizedReply.completion.outcome, 'completed');
  } else {
    assert.equal(result.normalizedReply.completion.outcome, 'unverified');
    assert.doesNotMatch(result.normalizedReply.content, /https:\/\/example.com\/venue/);
  }
});

test('network-disabled Agent gets an honest unavailable plan for a natural recommendation', async t => {
  const h = await harness(t, () => done([message]), { text: 'Surry Hills 有什么好吃的饭店？', profiles: {
    main: { id: 'main', name: 'Offline', capabilities: emptyCapabilities(), tools: [], skills: [] },
  } });
  await h.run();
  assert.match(JSON.stringify(h.requests[0].body), /search-unavailable/);
  assert.ok(!h.requests[0].body.tools?.some(tool => tool.name === 'web_search'));
});

test('main chat never executes calls from a truncated stream or a cancelled turn', async t => {
  const h = await harness(t, () => `data: ${JSON.stringify({ type: 'response.output_item.done', output_index: 0, item: fn('a', 'A') })}\n\n`);
  await assert.rejects(h.run(), /completion|complete/i);
  assert.equal(h.executions.length, 0); assert.equal(h.permissions.length, 0);
  const requests = h.requests.length;
  await assert.rejects(h.run(AbortSignal.abort()), /abort/i);
  assert.equal(h.requests.length, requests, 'cancelled turn performs no model request');
  assert.equal(h.executions.length, 0); assert.equal(h.permissions.length, 0);
});

test('shared Core ends the production loop after repeated permanent failure receipts', async t => {
  const h = await harness(t, round => done([fn('failure-' + round, 'A')]), { outcome: { ok: false, output: 'fixture unavailable', error: 'FIXTURE_UNAVAILABLE' } });
  const result = await h.run();
  assert.equal(h.requests.length, 3);
  assert.equal(h.executions.length, 2, 'existing repeat guard suppresses the third identical failing effect');
  // The reply says why in words; the code stays in the receipt (2026-11-10: it used to be printed in the reply).
  assert.match(result.normalizedReply.content, /工具连续几轮失败/); assert.doesNotMatch(result.normalizedReply.content, /REPEATED_TOOL_FAILURE/);
  assert.equal(result.normalizedReply.completion.reason, 'REPEATED_TOOL_FAILURE');
});

// From codex/reply-latency-20261109 (merged 2026-11-14), with master's bound. That branch let a response whose
// assignments were all refused fall through to the ordinary failure counter and ended after three requests.
// Master closes routing after three such responses and gives the lead its retrieval tools back
// (invokeModelNode.js, `refusedRouteRounds`); a route_task after that is an ordinary failed call, and the
// repeat guard ends the turn three requests later. Either way nothing is assigned, run or asked for.
test('responses whose assignments are all refused end the turn without running a tool', async t => {
  const original = getTool('web_search');
  let searches = 0;
  unregisterTool('web_search');
  registerTool({ ...webSearchTool, requiresPermission: false, run: async () => { searches++; return { ok: true, output: 'Fixture source' }; } });
  t.after(() => { unregisterTool('web_search'); if (original) registerTool(original); });
  const h = await harness(t, round => done(round <= 8
    ? ['a', 'b'].map(id => ({ ...routeCall('invalid-' + id + '-' + round, 'Read source'), arguments: JSON.stringify({...JSON.parse(routeCall('schema', 'Read source').arguments), resume:'missing-assignment'}) }))
    : [message]), { text: 'Search both public sources' });
  const result = await h.run();
  assert.ok(h.requests[0].body.tools.some(tool => tool.name === 'route_task'), 'The real router must be offered by the host');
  assert.equal(searches, 0);
  assert.equal(h.requests.length, 6, 'three refused responses close routing, three more identical failed calls end the turn');
  assert.equal(h.executions.length, 0);
  assert.equal(h.permissions.length, 0);
  assert.equal(result.normalizedReply.completion.outcome, 'blocked'); assert.equal(result.normalizedReply.completion.reason, 'REPEATED_TOOL_FAILURE');
});

test('shared Core ends identical successful reads before the old ten-round cap', async t => {
  const h = await harness(t, round => done([fn('read-' + round, 'A')]));
  const result = await h.run();
  assert.equal(h.requests.length, 6); assert.equal(h.executions.length, 6);
  assert.match(result.normalizedReply.content, /连续几轮没有新进展/); assert.doesNotMatch(result.normalizedReply.content, /NO_PROGRESS/);
  assert.equal(result.normalizedReply.completion.reason, 'NO_PROGRESS');
});

test('a turn deadline aborts an in-flight model request without executing a late tool', { timeout: 15000 }, async t => {
  let now = 0, advanceToDeadline;
  const deadlineClock = {
    now: () => now,
    setTimer(callback, delay) { advanceToDeadline = () => { now += delay; callback(); }; },
    clearTimer() {},
  };
  const response = Promise.withResolvers();
  t.after(() => response.resolve(done([fn('late', 'A')])));
  const h = await harness(t, () => {
    // The request has reached the real HTTP server. Advance only the turn's
    // monotonic clock while the response remains in flight.
    advanceToDeadline();
    return response.promise;
  }, { deadlineClock });
  const result = await h.run();
  assert.equal(result.normalizedReply.completion.reason, 'DEADLINE_EXCEEDED');
  assert.match(result.normalizedReply.content, /continue|继续/);
  assert.equal(h.requests.length, 1);
  assert.equal(h.executions.length, 0);
});


test('a supplement typed during a tool step reaches the very next model request, and one typed while the answer is written sends the turn back to work', async t => {
  const h = await harness(t, (round, body) => {
    if (goalReviewBody(body)) return successfulReadReview(body, 'Read C after the user amendment and summarize');
    // The first amendment arrives after A actually executed; the second arrives while a draft is in flight.
    if (round === 2) addSupplement('fixture-chat', '最后再写个总结');
    return done(round === 1 ? [fn('a', 'A')] : round === 3 ? [fn('c', 'C')] : [message]);
  }, { toolResult: args => { if (args.query === 'A') addSupplement('fixture-chat', '只核对 C，不要 A'); } });
  beginSupplements('fixture-chat');
  t.after(() => endSupplements('fixture-chat'));
  const result = await h.run();
  assert.equal(result.normalizedReply.content, '核对完成。');
  // Tool round, the answer written while the second supplement arrived, the answer written with it in view,
  // the requested C read, the fresh summary, and its check. The stale answer is never checked.
  assert.equal(h.requests.length, 5);
  assert.equal(JSON.stringify(h.requests[0].body).includes('只核对 C'), false);
  const next = JSON.stringify(h.requests[1].body.input);
  assert.ok(next.includes('只核对 C，不要 A'), 'the next model request carries the supplement');
  assert.ok(next.includes('found A'), 'the finished tool step is kept');
  assert.deepEqual(h.executions, ['A', 'C']);
  assert.ok(h.events.some(e => e.type === 'execution_event' && e.event.id?.startsWith('supplement:') && e.event.output === '只核对 C，不要 A'));
  assert.deepEqual(usedSupplements('fixture-chat').map(e => e.text), ['只核对 C，不要 A', '最后再写个总结']);
  assert.match(JSON.stringify(h.requests[2].body.input), /最后再写个总结/, 'the work request after the second supplement carries it');
  assert.equal(goalReviewBody(h.requests[2].body), false, 'that request is work, not the check of the stale answer');
  assert.equal(goalReviewBody(h.requests[4].body), true);
  assert.deepEqual(endSupplements('fixture-chat'), [], 'both supplements reached the model before the answer that was checked');
});

// Team members are Agents the user created (the built-in lanes are no team members since 2026-11-07).
test('manual chat team reaches real member HTTP requests with own models, persona, handoffs and inherited capabilities',async t=>{
 const cap={...emptyCapabilities(),delegate:true};
 const profiles={main:{id:'main',name:'Main',instructions:'parent',model:'parent',capabilities:cap,collaboration:{canDelegate:true,delegateTargets:['scout','critic']}},scout:{id:'scout',name:'Research',instructions:'research persona',model:'research-model',capabilities:emptyCapabilities()},critic:{id:'critic',name:'Reviewer',instructions:'review persona',model:'review-model',capabilities:emptyCapabilities()}};
 const h=await harness(t,round=>done([{...message,content:[{type:'output_text',text:round<3?JSON.stringify({conclusion:'result '+round,evidence:['fixture source'],changedFiles:[],unfinished:[],review:'approve'}):'lead summary of both members',annotations:[]}]}]),{text:'比较这些选择',profiles,teamPlan:{members:['scout','critic'],mode:'sequential'}});
 const result=await h.run();
 // Two members, then one summary request written by the lead with its own model and persona.
 assert.equal(h.requests.length,3);
 // Members run on their own models. The lead's summary is this conversation's reply and runs on the model the
 // turn resolved for the conversation, like every other reply of it (2026-11-10 audit; it used the lead Agent's own).
 assert.deepEqual(h.requests.map(r=>r.body.model),['research-model','review-model','fixture-model']);
 assert.match(JSON.stringify(h.requests[2].body),/parent/);
 assert.match(JSON.stringify(h.requests[2].body),/result 1/);
 assert.match(JSON.stringify(h.requests[2].body),/result 2/);
 assert.equal(result.normalizedReply.content,'lead summary of both members');
 assert.match(JSON.stringify(h.requests[0].body),/research persona/);
 assert.match(JSON.stringify(h.requests[1].body),/review persona/);
 assert.match(JSON.stringify(h.requests[1].body),/result 1/);
 assert.ok(h.requests.every(r=>!(r.body.tools||[]).some(t=>t.type==='web_search'||t.type==='image_generation'||t.name==='bash')));
 assert.equal(h.events.filter(e=>e.event.handoff).length,2);
});
test('a team is refused before any member request when the lead has not chosen that member',async t=>{
 const cap={...emptyCapabilities(),delegate:true};
 const profiles={main:{id:'main',name:'Main',model:'parent',capabilities:cap,collaboration:{canDelegate:true,delegateTargets:['research']}},research:{id:'research',name:'Research',model:'research-model',capabilities:emptyCapabilities()},reviewer:{id:'reviewer',name:'Reviewer',model:'review-model',capabilities:emptyCapabilities()}};
 const h=await harness(t,()=>done([message]),{text:'比较这些选择',profiles,teamPlan:{members:['research','reviewer'],mode:'sequential'}});
 await assert.rejects(h.run(),/reviewer/);
 assert.equal(h.requests.length,0);
});
test('a team is refused when the lead has the capability on but the synced delegation flag off',async t=>{
 const cap={...emptyCapabilities(),delegate:true};
 const profiles={main:{id:'main',name:'Main',model:'parent',capabilities:cap,collaboration:{canDelegate:true,delegateTargets:['research']}},research:{id:'research',name:'Research',model:'research-model',capabilities:emptyCapabilities()}};
 const off={...profiles,main:{...profiles.main,collaboration:{canDelegate:false,delegateTargets:['research','reviewer']}}};
 const h2=await harness(t,()=>done([message]),{text:'比较这些选择',profiles:off,teamPlan:{members:['research'],mode:'sequential'}});
 await assert.rejects(h2.run(),/未开启委派/);
 assert.equal(h2.requests.length,0);
});


test('disabled native capabilities are absent from the actual main-turn provider request body',async t=>{
 const profiles={main:{id:'main',name:'Main',instructions:'parent',capabilities:emptyCapabilities()}};
 const h=await harness(t,()=>done([message]),{profiles,text:'请联网搜索并核对本地文件中的结论'});
 await h.run();assert.ok(h.requests.length>0);
 for(const {body} of h.requests)assert.ok(!(body.tools||[]).some(tool=>['web_search','web_search_preview','image_generation'].includes(tool.type)));
 assert.equal(h.executions.length,0);assert.equal(h.permissions.length,0);
});

for (const failing of [false, true]) test(`shared main loop bounds ${failing ? 'permanent failures' : 'unchanged successful reads'} before another model or permission request`, async t => {
  const h = await harness(t, round => done([fn(`repeat-${round}`, 'A')]), failing
    ? { toolResult: () => ({ ok: false, error: 'NOT_FOUND', output: 'missing' }) } : {});
  const result = await h.run();
  assert.equal(h.requests.length, failing ? 3 : 6);
  assert.equal(h.executions.length, failing ? 2 : 6);
  assert.equal(h.permissions.length, failing ? 2 : 6);
  assert.match(result.normalizedReply.content, failing ? /工具连续几轮失败/ : /连续几轮没有新进展/);
  assert.equal(result.normalizedReply.completion.reason, failing ? 'REPEATED_TOOL_FAILURE' : 'NO_PROGRESS');
  assert.equal(h.events.filter(e => e.type === 'tool_calls_done').length, failing ? 3 : 6, 'all executed and locally refused batches keep receipts');
});

test('shared main loop admits 32 sibling calls', async t => {
  const h = await harness(t, round => done(round === 1 ? Array.from({ length: 32 }, (_, i) => fn(`batch-${i}`, `entry-${i}`)) : [message]));
  await h.run(); assert.equal(h.executions.length, 32);
});

test('shared main loop rejects 33 calls atomically before permission', async t => {
  const bad = await harness(t, () => done(Array.from({ length: 33 }, (_, i) => fn(`bad-${i}`, 'A'))));
  await assert.rejects(bad.run(), /32|batch|limit|calls/i);
  assert.equal(bad.executions.length, 0); assert.equal(bad.permissions.length, 0);
});

for (const evidence of ['read', 'snippet', 'unrelated', 'empty']) test('completion receipt uses actual research bodies: ' + evidence, async t => {
  const original = getTool('web_search'); let searches = 0;
  unregisterTool('web_search');
  registerTool({ ...webSearchTool, requiresPermission: false, run: async () => {
    searches++;
    return { ok: true, output: 'Query Research Sydney brunch; https://fixture.invalid/menu', completionSources: evidence === 'empty' ? [] : [{ url: 'https://fixture.invalid/menu', reading: evidence === 'snippet' ? 'snippet' : 'extracted', content: evidence === 'unrelated' ? 'Distant stars and galaxies have different spectra and their light is redshifted.' : 'Sydney brunch menu with breakfast dishes and observed opening hours for this fixture.' }] };
  } });
  t.after(() => { unregisterTool('web_search'); if (original) registerTool(original); });
  const call = { ...fn('research-read', 'Sydney brunch', 'web_search'), arguments: JSON.stringify({ query: 'Sydney brunch', weatherLocation: null, num_results: null, freshness: null, noCache: null, allowBlockedDomains: null }) };
  let modelTurns = 0, memberTurns = 0;
  const h = await harness(t, (_, body) => {
    if (JSON.stringify(body).includes("You are Melo's task completion checker")) {
      assert.equal(body.tools?.length || 0, 0);
      const read = observedId(body, 'research-read:source:0'), checked = evidence === 'read' && !!read;
      return done([{ ...message, content: [{ type: 'output_text', text: JSON.stringify({ decision: checked ? 'complete' : 'partial', reasonType: checked ? 'fulfilled' : 'unavailable', reason: 'Fixture review of supplied page evidence', requirements: [{ text: 'Research Sydney brunch', kind: 'external_fact', status: checked ? 'met' : 'missing', evidenceIds: checked ? [read] : [] }] }), annotations: [] }] }]);
    }
    if (!body.tools?.length) return done([{ ...message, content: [{ type: 'output_text', text: 'factual', annotations: [] }] }]);
    if (memberBody(body)) return done(++memberTurns === 1 ? [call] : [{ ...message, content: [{ type: 'output_text', text: 'Sydney brunch: https://fixture.invalid/menu', annotations: [] }] }]);
    return done(++modelTurns === 1 ? [routeCall('route-1', 'Research Sydney brunch and read the menu page.')] : [{ ...message, content: [{ type: 'output_text', text: 'Sydney brunch: https://fixture.invalid/menu', annotations: [] }] }]);
  }, { text: 'Research Sydney brunch' });
  const result = await h.run();
  assert.equal(searches, 1); assert.equal(modelTurns, 2, 'the separate goal check cannot replay actions'); assert.equal(memberTurns, 2);
  assert.equal(result.normalizedReply.completion.outcome, evidence === 'read' ? 'completed' : 'partial');
  assert.equal(result.normalizedReply.completion.goalState, evidence === 'read' ? 'supported' : 'unverified');
  assert.equal(JSON.stringify(result.normalizedReply.completion).includes('breakfast dishes'), false);
});
test('tool ok and final prose are not goal verification', async t => {
  const h = await harness(t, round => done(round === 1 ? [fn('effect', 'A')] : [message]));
  const result = await h.run();
  assert.equal(h.executions.length, 1); assert.equal(h.requests.length, 3);
  // Delivered, and the check gave no verdict: never "completed", and since 2026-11-10 "unverified" rather than "partial".
  assert.equal(result.normalizedReply.completion.outcome, 'unverified');
  assert.equal(result.normalizedReply.completion.reason, 'GOAL_CHECK_UNAVAILABLE');
});

for (const count of [9, 32]) {
  test(`main chat executes and pairs all ${count} accepted calls before requesting the final answer`, async t => {
    const queries = Array.from({ length: count }, (_, i) => `batch-${i}`);
    const h = await harness(t, (round, body) => goalReviewBody(body) ? successfulReadReview(body) : done(round === 1
      ? queries.map((query, i) => fn(`batch-call-${i}`, query))
      : [message]));
    const result = await h.run();
    assert.equal(result.normalizedReply.content, '核对完成。');
    assert.deepEqual([...h.executions].sort(), [...queries].sort(), 'concurrent tools may execute out of order, but each call must execute exactly once');
    assert.equal(h.permissions.length, count);
    assert.equal(h.requests.length, 3);
    const outputs = h.requests[1].body.input.filter(item => item.type === 'function_call_output');
    assert.deepEqual(outputs.map(item => item.call_id), queries.map((_, i) => `batch-call-${i}`));
    assert.ok(outputs.every(item => JSON.parse(item.output).ok));
  });
}

test('main chat rejects an oversized batch before any authorization or execution', async t => {
  const h = await harness(t, () => done(Array.from({ length: 33 }, (_, i) => fn(`oversized-${i}`, `query-${i}`))));
  await assert.rejects(h.run(), /per-response tool call limit/);
  assert.equal(h.requests.length, 1);
  assert.equal(h.permissions.length, 0);
  assert.equal(h.executions.length, 0);
});

const goalReviewBody = body => JSON.stringify(body).includes("You are Melo's task completion checker");
const goalReport = (decision, evidenceIds = [], reasonType = 'lookup_missing') => JSON.stringify({ decision, reasonType, reason: decision === 'complete' ? '已回答演唱会当天天气' : '还缺场馆和天气', nextStep: '根据演出名称查询公开场馆，再查询演出当天天气', requirements: [{ text: '演唱会当天天气', kind: 'external_fact', status: decision === 'complete' ? 'met' : 'missing', evidenceIds }] });
const textReply = text => done([{ ...message, content: [{ type: 'output_text', text, annotations: [] }] }]);

test('calendar intermediate answer continues through venue and weather in one metered HTTP turn', async t => {
  const original = getTool('web_search'); let calendars = 0; const queries = [];
  registerTool({ id: 'calendar_list_events', name: 'Calendar fixture', description: 'Read the calendar fixture', readOnly: true, requiresPermission: false,
    parametersSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
    run: async () => { calendars++; return { ok: true, output: 'BigBang concert, 31 October 2026. Venue not recorded.' }; } });
  unregisterTool('web_search');
  registerTool({ ...webSearchTool, requiresPermission: false, run: async args => { queries.push(args.query); return { ok: true, output: queries.length === 1 ? 'Official event: Example Arena, Sydney, 31 October 2026.' : 'Weather at Example Arena on 31 October 2026: 18 C, rain probability 20%.', completionSources: [{ url: `https://fixture.invalid/${queries.length === 1 ? 'venue' : 'weather'}`, reading: 'extracted', content: queries.length === 1 ? 'Official event BigBang at Example Arena, Sydney, 31 October 2026.' : 'Forecast for Sydney Example Arena on 31 October 2026: 18 C, rain probability 20%.' }] }; } });
  t.after(() => { unregisterTool('calendar_list_events'); unregisterTool('web_search'); if (original) registerTool(original); });
  let work = 0, checks = 0, memberTurns = 0, memberChecks = 0;
  const h = await harness(t, (_, body) => {
    if (goalReviewBody(body)) {
      assert.equal(body.tools, undefined);
      // The member checks its own assignment; the lead checks the user's goal.
      if (!String(checkerRequest(body).goal || '').includes('下周演唱会当天')) { memberChecks++; return textReply(goalReport('complete', [observedId(body, 'weather:source:0')].filter(Boolean), 'fulfilled')); }
      checks++; return textReply(goalReport(checks === 1 ? 'continue' : 'complete', checks === 1 ? [] : [observedId(body, 'weather:source:0')], checks === 1 ? 'lookup_missing' : 'fulfilled'));
    }
    if (!body.tools?.length) return textReply('factual');
    if (memberBody(body)) {
      memberTurns++;
      if (memberTurns <= 2) { const first = memberTurns === 1; return done([{ ...fn(first ? 'venue' : 'weather', first ? 'BigBang 31 October official venue' : 'Example Arena Sydney 31 October weather', 'web_search'), arguments: JSON.stringify({ query: first ? 'BigBang 31 October official venue' : 'Example Arena Sydney 31 October weather', weatherLocation: null, num_results: null, freshness: null, noCache: null, allowBlockedDomains: null }) }]); }
      return textReply('Example Arena, Sydney; 31 October 2026: 18 C, rain probability 20%.');
    }
    work++;
    if (work === 1) return done([fn('calendar', 'next concert', 'calendar_list_events')]);
    if (work === 2) return textReply('找到了演唱会，请告诉我场馆地址。');
    if (work === 3) return done([routeCall('route-venue', 'Find the official venue of the BigBang concert on 31 October 2026, then the weather there that day.')]);
    return textReply('演唱会在 Example Arena，当天约 18 度，降雨概率 20%。');
  }, { text: '帮我看看日历，下周演唱会当天的天气怎么样？' });
  const result = await h.run();
  assert.equal(calendars, 1); assert.equal(queries.length, 2); assert.equal(work, 4); assert.equal(checks, 2); assert.equal(memberTurns, 3);
  assert.equal(h.requests.length, work + checks + memberTurns + memberChecks, 'lead, member and every check use the original metered request path');
  assert.equal(result.normalizedReply.completion.outcome, 'completed');
  assert.equal(result.normalizedReply.completion.task.corrections, 1);
  assert.match(result.normalizedReply.content, /18 度/); assert.doesNotMatch(result.normalizedReply.content, /告诉我场馆/);
});

for (const mode of ['ambiguity', 'malformed', 'attempted-tool', 'repeated-missing', 'changing-missing']) test('goal review stops safely: ' + mode, async t => {
  let work = 0, checks = 0;
  const h = await harness(t, (_, body) => {
    if (goalReviewBody(body)) {
      checks++; assert.equal(body.tools, undefined);
      if (mode === 'ambiguity') return textReply(goalReport('needs_user', [], 'ambiguity'));
      if (mode === 'attempted-tool') return done([fn('forbidden-review-call', 'extra')]);
      if (['repeated-missing','changing-missing'].includes(mode)) return textReply(goalReport('continue'));
      return textReply('not valid JSON');
    }
    return ++work === 1 ? done([fn('initial', 'A')]) : textReply(mode === 'changing-missing' ? `已有内容保留。改写 ${work}` : '已有内容保留。');
  });
  const result = await h.run();
  assert.deepEqual(h.executions, ['A']); assert.equal(h.permissions.length, 1);
  assert.doesNotMatch(result.normalizedReply.content, /已有内容保留/, 'a rejected candidate cannot remain as a certain answer');
  assert.match(result.normalizedReply.content, mode === 'ambiguity' ? /确认|input/ : ['repeated-missing', 'changing-missing'].includes(mode) ? /尚未完成|incomplete/ : /核对|checked/);
  // The same answer offered again after it was sent back gets that verdict again without a check request
  // (goal.js, merged from codex/reply-latency-20261109); an answer whose wording changed is checked every time.
  assert.equal(checks, mode === 'changing-missing' ? 3 : 1);
  // A check that judged the answer keeps its verdict; one that gave none (unreadable, or it tried a tool) leaves the answer unverified.
  assert.equal(result.normalizedReply.completion.outcome, mode === 'ambiguity' ? 'needs_user' : ['repeated-missing', 'changing-missing'].includes(mode) ? 'partial' : 'unverified');
  if (['repeated-missing', 'changing-missing'].includes(mode)) assert.equal(result.normalizedReply.completion.reason, 'GOAL_CORRECTION_LIMIT');
  // Four work requests either way: the correction allowance is the same. Three checks, or one.
  if (mode === 'changing-missing') { assert.equal(h.requests.length, 7); assert.equal(work, 4); }
  if (mode === 'repeated-missing') { assert.equal(h.requests.length, 5); assert.equal(work, 4); }
  // Every verdict is shown in the task space, the two that were applied again without a request too.
  if (['repeated-missing', 'changing-missing'].includes(mode)) {
    const shown = h.events.filter(row => row.type === 'execution_event' && /^goal-check:/u.test(row.event?.id || '') && row.event.status === 'failed');
    assert.equal(new Set(shown.map(row => row.event.id)).size, 3);
    assert.ok(shown.every(row => row.event.goalReview), 'each with the requirements the check listed');
  }
});

test('a provider failure during the tool-free check withholds the candidate and executes nothing else', async t => {
  let work = 0;
  const h = await harness(t, (_, body) => goalReviewBody(body) ? 'data: broken-json\n\n' : ++work === 1 ? done([fn('initial', 'A')]) : textReply('已经取得的结果。'));
  const result = await h.run();
  assert.doesNotMatch(result.normalizedReply.content, /已经取得的结果/);
  assert.match(result.normalizedReply.content, /核对|checked/);
  assert.equal(result.normalizedReply.completion.outcome, 'unverified');
  assert.equal(h.executions.length, 1); assert.equal(h.requests.length, 3);
});

test('cancelling during a goal check cannot continue tools or publish a fabricated completion', async t => {
  const controller = new AbortController(); let work = 0;
  const h = await harness(t, (_, body) => {
    if (goalReviewBody(body)) { controller.abort(new Error('stop goal check')); return textReply(goalReport('continue')); }
    return ++work === 1 ? done([fn('initial', 'A')]) : textReply('candidate');
  });
  await assert.rejects(h.run(controller.signal));
  assert.deepEqual(h.executions, ['A']); assert.equal(h.permissions.length, 1);
  assert.equal(h.requests.length, 3);
  assert.equal(h.events.filter(row => row.type === 'reply_text').length, 0);
});

test('partial team member returns findings and the lead continues missing work through real HTTP', async t => {
  const cap = {...emptyCapabilities(),readFiles:true,delegate:true};
  const profiles = {main:{id:'main',name:'Lead',model:'parent',capabilities:cap,collaboration:{canDelegate:true,delegateTargets:['scout']}},scout:{id:'scout',name:'Research',model:'research-model',capabilities:{...emptyCapabilities(),readFiles:true},collaboration:{maxIterations:1,maxTokens:100000}}};
  let memberWork = 0, leadWork = 0, deliveries = 0;
  const h = await harness(t, (_n, body) => {
    const member = body.model === 'research-model';
    if (goalReviewBody(body)) return textReply(JSON.stringify(member
      ? {decision:'partial',requirements:[{text:'Read C',kind:'external_fact',status:'missing',evidenceIds:[]}]}
      : {decision:'complete',reasonType:'fulfilled',requirements:[{text:'Read A and C',kind:'external_fact',status:'met',evidenceIds:['member:0:member-read','lead-gap']}]}));
    if (JSON.stringify(body).includes('execution allowance is ending')) {deliveries++; return textReply('Found A. C remains unread.');}
    if (member) {memberWork++;return done([fn('member-read','A')]);}
    leadWork++;
    assert.match(JSON.stringify(body), /Found A|found A/);
    return leadWork === 1 ? done([fn('lead-gap','C')]) : textReply('A and C were read and checked.');
  }, {profiles,toolCapability:'readFiles',text:'Read local A and C and report both findings.',teamPlan:{members:['scout'],mode:'sequential'}});
  const result = await h.run();
  assert.equal(memberWork,1);assert.equal(deliveries,1);assert.equal(leadWork,2);
  assert.deepEqual(h.executions,['A','C'],'the lead fills the gap without repeating the member read');
  assert.equal(h.requests.length,6);assert.equal(result.normalizedReply.completion.outcome,'completed');
  assert.match(result.normalizedReply.content,/A and C/);
});

test('a coding chat reads its rules, streams a real command and continues the same turn after a single stop', async t => {
  const previous = getTool('bash');
  if (!previous) { registerTool(bashTool); t.after(() => unregisterTool('bash')); }
  const h = await harness(t, round => done(round === 1
    ? [{ ...fn('check-1', '', 'bash'), arguments: JSON.stringify({ command: 'npm test', cwd: null, timeout: 8000, outside_sandbox: null }) }]
    : [message]), {
    project: true,
    text: 'Run npm test in this code project and report its result.',
    profiles: { main: { id: 'main', name: 'Developer', capabilities: { ...emptyCapabilities(), runCommands: true }, tools: ['bash'], skills: [] } },
    onEvent(type, event) {
      if (type === 'tool_permission' && event.requestId) queueMicrotask(() => resolveFileSafety(event.requestId, 'once'));
      if (type === 'tool_output' && event.text?.includes('LOG_READY')) {
        assert.equal(stopLiveCommand('another-chat', event.handle), false);
        assert.equal(stopLiveCommand(event.chatId, event.handle), true);
      }
    },
  });
  const result = await h.run();
  assert.match(JSON.stringify(h.requests[0].body), /Fixture rule: use the amber test suite/);
  assert.match(JSON.stringify(h.requests[0].body), /Work like a careful engineer/);
  assert.ok(h.events.some(({event}) => event.messageId === 'stage.repositoryGuidance' && event.output.includes('AGENTS.md')));
  const started = h.events.find(({type}) => type === 'command_started')?.event;
  assert.equal(started?.callId, 'check-1', JSON.stringify(h.events.filter(e => e.type === 'tool_calls_done').map(e => e.event.results)));
  assert.ok(h.events.some(({type, event}) => type === 'tool_output' && event.handle === started.handle && /LOG_READY/.test(event.text)));
  assert.ok(h.events.some(({type, event}) => type === 'command_finished' && event.handle === started.handle));
  assert.equal(stopLiveCommand(started.chatId, started.handle), false);
  assert.match(JSON.stringify(h.requests[1].body.input), /STOPPED_BY_USER|stopped by the user/i);
  assert.doesNotMatch(result.normalizedReply.content, /核对完成/);
  assert.notEqual(result.normalizedReply.completion.outcome, 'completed');
});

test('a queued network ban reaches an explicit team before its first HTTP call',async t=>{
  const {beginSupplements,addSupplement,endSupplements}=await import('./supplements.js');
  const cap={...emptyCapabilities(),network:true,delegate:true};
  const profiles={main:{id:'main',name:'Main',model:'parent',capabilities:cap,collaboration:{canDelegate:true,delegateTargets:['scout']}},
    scout:{id:'scout',name:'Research',model:'research-model',capabilities:{...cap,delegate:false}}};
  const h=await harness(t,()=>done([{...message,content:[{type:'output_text',text:JSON.stringify({
    status:'completed',conclusion:'known only',unfinished:[]}),annotations:[]}]}]),
    {text:'查一下公开价格',profiles,toolCapability:'network',teamPlan:{members:['scout'],mode:'sequential'}});
  const run=beginSupplements('fixture-chat');
  t.after(()=>endSupplements('fixture-chat',run));
  assert.ok(addSupplement('fixture-chat','不要联网'));
  await h.run();
  const members=h.requests.filter(r=>r.body.model==='research-model');
  assert.ok(members.length);
  assert.ok(members.every(r=>!(r.body.tools || []).some(tool=>['fixture_lookup','web_search','fetch_url'].includes(tool.name) || tool.type.startsWith('web_search'))));
  assert.deepEqual(h.executions,[]);
});
