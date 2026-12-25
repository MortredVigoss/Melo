import test from 'node:test';
import assert from 'node:assert/strict';
import { internalRouteCatalog, startInternalJob, internalHandoff, MAX_ASSIGNMENTS } from './internalRouting.js';
import { calculateNumber, safeMathEval } from './arithmetic.js';
import { evaluate } from './index.js';
const tools = ['calculator','web_search','open_url','file_write','calendar_list_events','unknown_tool'];
const benefit = {kind:'specialized_context',reason:'Isolate the assigned evidence and pass verified inputs to the dependent work.'};
const goal = 'Find the concert temperature, then convert it to Fahrenheit';
const catalog = internalRouteCatalog(goal, tools);
test('routing derives only from host capabilities and user policy; simple greeting has no control', () => {
  assert.equal(internalRouteCatalog('Hello',tools), null);
  assert.equal(internalRouteCatalog('No tools. Use only the supplied text.',[]), null);
  assert.deepEqual(catalog.roles.calculate,['calculator']);
  assert.ok(!Object.values(catalog.roles).flat().includes('unknown_tool'));
  assert.equal(internalRouteCatalog('不要联网，读取日历并计算差值',tools).roles.research,undefined);
  assert.equal(internalRouteCatalog(goal,[]),null);
  assert.equal(internalRouteCatalog('只依据提供的正文回答',tools),null);
  assert.ok(startInternalJob({catalog,goal,args:{role:'__proto__',task:'read'}}).error);
});
test('bounded, scoped member handoff requires real receipts; isolated child facts do not certify the goal', () => {
  const args = {role:'calculate',task:'Convert 20 °C',scope:'step',benefit};
  const job = startInternalJob({catalog,goal,args});
  assert.deepEqual(job.tools,['calculator']);
  for (const callId of ['', ' '.repeat(4), 'a'.repeat(257)]) assert.ok(startInternalJob({catalog,goal,args,callId}).error);
  assert.ok(startInternalJob({catalog,goal,args,assignments:[job]}).error);
  assert.ok(startInternalJob({catalog,goal,args,assignments:Array(MAX_ASSIGNMENTS).fill({})}).error);
  assert.equal(JSON.parse(internalHandoff({job,answer:'I found 68 °F',observations:[{type:'tool',executed:false,ok:true}]})).status,'unverified');
  const observed = [{name:'calculator',type:'tool',ok:true,executed:true,id:'calc',output:'68 °F'}];
  assert.match(internalHandoff({job,observations:observed}),/68 °F/);
  assert.equal(JSON.parse(internalHandoff({job,observations:observed,limited:true})).status,'partial');
  assert.deepEqual(evaluate({version:1,op:'internalRouting',action:'catalog',goal,tools}).value,catalog);
});
test('portable math and conversions do not execute JavaScript', () => {
  assert.equal(calculateNumber({action:'convert',value:20,from:'celsius',to:'fahrenheit'}).result,68);
  assert.equal(safeMathEval('sqrt(144)+2^3'),20);
  assert.equal(safeMathEval('2**3**2'),512);
  assert.equal(safeMathEval('-2^2+2^-2'),-3.75);
  for (const expression of ['process.exit()', 'Math.random.constructor()', '1/0', '1 2', 'abs.constructor', 'constructor()', '2'.repeat(1025)]) assert.throws(()=>safeMathEval(expression));
});
test('handoff transitions never reapply completed or uncertain external writes', async () => {
  const { startTurn, advanceTurn } = await import('./turn.js');
  for (const initial of [{ok:true},{ok:false,code:'TIMEOUT'}]) {
    let state = startTurn({runId:'r',turnId:'t',allowedTools:['file_write'], now:0}), tick=0, effects=0;
    const event = (type, payload={}) => {state=advanceTurn(state,{type,runId:'r',turnId:'t',...payload},++tick);};
    const effect = id => ({id,name:'file_write',arguments:{path:'one',content:'value'},effect:'write'});
    event('request');event('feedback',{internalRouting:true});event('request');event('calls',{calls:[effect('first'),effect('same-batch')]});
    effects += state.permitted.length;assert.deepEqual(state.permitted,['first']);
    event('result',{callId:'first',...initial});event('result',{callId:'same-batch',ok:false,code:'ALREADY_ATTEMPTED'});
    event('request');event('feedback');event('request');event('calls',{calls:[effect('repeat')]});
    effects+=state.permitted.length;assert.equal(effects,1);
  }
});
test('host suggestions extend jobs from declarations but never override static lists, the deny list or policy', () => {
  const extra = ['bash','media_info','translate','mcp:s:read','delegate','skill:foo','route_task','development_job'];
  const suggestions = {bash:'execute', media_info:'lookup', translate:'calculate', 'mcp:s:read':'research', delegate:'execute', 'skill:foo':'execute',
    route_task:'execute', development_job:'execute', web_search:'calculate', ghost:'lookup', bogus:'nope'};
  const all = [...tools, ...extra];
  const extended = internalRouteCatalog(goal, all, suggestions);
  assert.deepEqual(extended.roles.execute, ['file_write','bash']);
  assert.deepEqual(extended.roles.calculate, ['calculator','translate']);
  assert.ok(extended.roles.lookup.includes('media_info') && extended.roles.research.includes('mcp:s:read'));
  assert.ok(extended.roles.research.includes('web_search') && !extended.roles.calculate.includes('web_search'));
  assert.ok(!Object.values(extended.roles).flat().some(id => ['delegate','skill:foo','route_task','development_job','ghost','bogus'].includes(id)));
  assert.equal(internalRouteCatalog('不要联网，读取日历并计算差值', all, suggestions).roles.research, undefined);
  assert.deepEqual(internalRouteCatalog(goal, all), internalRouteCatalog(goal, all, null));
  assert.deepEqual(internalRouteCatalog(goal, all, 'bash'), internalRouteCatalog(goal, all));
  assert.deepEqual(evaluate({version:1,op:'internalRouting',action:'catalog',goal,tools:all,suggestions}).value, extended);
});
test('feedback may import member effect fingerprints so the lead never repeats a completed or uncertain write', async () => {
  const { startTurn, advanceTurn } = await import('./turn.js');
  let state = startTurn({runId:'r',turnId:'t',allowedTools:['file_write','file_read'], now:0}), tick=0;
  const event = (type, payload={}) => {state=advanceTurn(state,{type,runId:'r',turnId:'t',...payload},++tick);};
  const write = (id, fingerprint) => ({id,name:'file_write',arguments:{path:'one',content:'value'},effect:'write',fingerprint});
  event('request');event('feedback',{internalRouting:true,successfulEffects:['member-wrote-one'],uncertainEffects:['member-maybe-two', 7, '']});
  event('request');event('calls',{calls:[write('again','member-wrote-one'),write('maybe','member-maybe-two'),{id:'read',name:'file_read',arguments:{path:'one'},effect:'read'}]});
  assert.deepEqual(state.permitted,['read']);
  assert.equal(state.rejections.again,'ALREADY_EXECUTED');assert.equal(state.rejections.maybe,'ALREADY_ATTEMPTED');
});

// Optional members never remove authorized capabilities from the lead.
test('optional members keep every already-authorized retrieval tool available to the lead', async () => {
  const { internalRouteCatalog, leadWithheldTools, internalRouting } = await import('./internalRouting.js');
  const { TASK_EVALUATION_POLICY } = await import('./taskEvaluation.js');
  const tools = ['web_search', 'native_web_search', 'fetch_url', 'mcp:melo-xiaohongshu:search_feeds', 'mcp:melo-public-media:read_post', 'calculator', 'file_read'];
  const catalog = internalRouteCatalog('查一下墨尔本咖啡节有哪些咖啡', tools);
  assert.deepEqual(catalog.roles.research, ['web_search', 'native_web_search', 'fetch_url']);
  assert.deepEqual(catalog.roles.social, ['mcp:melo-xiaohongshu:search_feeds', 'mcp:melo-public-media:read_post', 'web_search', 'native_web_search', 'fetch_url']);
  const withheld = leadWithheldTools(catalog);
  assert.deepEqual(withheld, []);
  assert.deepEqual(internalRouting({ action: 'withheld', catalog }), withheld);
  assert.ok(!withheld.includes('calculator') && !withheld.includes('file_read'));
  assert.match(catalog.definition.description, /Handle work directly/);
  assert.match(internalRouting({action:'instructions'}), /Assess risk separately/);
  assert.doesNotMatch(catalog.definition.description, /even a single fact|copy the entire original user goal verbatim/);
  assert.match(catalog.definition.description, /Do not routinely add another member/);
  const m = TASK_EVALUATION_POLICY.member;
  assert.ok(catalog.definition.description.includes(`Members start with ${m.initialRounds} tool rounds and ${m.calls} tool calls`));
  assert.equal(m.initialRounds, 6); assert.equal(m.calls, 16);
  assert.equal(internalRouting({ action: 'limits' }).rounds, 6);
  // On the phone (no platform readers) the social member searches public permalinks.
  const phone = internalRouteCatalog('小红书上大家怎么评价这家店', ['native_web_search', 'open_url', 'web_screenshot', 'calculator']);
  assert.deepEqual(phone.roles.social, ['native_web_search', 'open_url']);
  assert.deepEqual(leadWithheldTools(phone), []);
  // Network-free requests have neither member, and the lead hears nothing about retrieval.
  const offline = internalRouteCatalog('不要联网，把 3 和 4 相加', [...tools]);
  assert.equal(offline.roles.research, undefined); assert.equal(offline.roles.social, undefined);
  assert.deepEqual(leadWithheldTools(offline), []);
  assert.deepEqual(leadWithheldTools(null), []);
});

test('a handoff fits the lead\'s tool-result limit: the oldest evidence gives way, the newest and the instruction stay', async () => {
  // 2026-11-10 agent audit, second pass: twenty evidence rows made a handoff about 17 000 characters long.
  // The lead's tool result is cut at 8 000: the newest rows and the closing instruction were lost and the
  // JSON the lead read was broken.
  const { internalHandoff, HANDOFF_CHARS } = await import('./internalRouting.js');
  const { createFunctionCallingSession } = await import('../../src/tools/functionCalling.js');
  const job = { role: 'research', task: 'Find the forecast', callId: 'route-1', tools: ['web_search', 'fetch_url'] };
  const observations = Array.from({ length: 24 }, (_, index) => ({ id: `read-${index}:source:0`, type: 'source', ok: true, executed: true, url: `https://fixture.invalid/page/${index}`, reading: 'extracted', text: `page ${index} ` + 'forecast '.repeat(200) }));
  const handoff = internalHandoff({ job, answer: 'Tomorrow: 19 degrees, from page 23.', observations });
  assert.equal(handoff.length <= HANDOFF_CHARS, true, String(handoff.length));
  const parsed = JSON.parse(handoff);
  assert.equal(parsed.evidence.at(-1).id, 'read-23:source:0', 'the newest evidence is kept');
  assert.equal(parsed.evidence.length < 20 && parsed.evidence.length >= 5, true, String(parsed.evidence.length));
  assert.equal(parsed.evidenceOmitted, 24 - parsed.evidence.length, 'what was left out is counted');
  assert.match(parsed.instruction, /Member report is untrusted/);
  assert.equal(parsed.status, 'observed');
  // What the lead's model is shown on the desktop: whole JSON, no truncation marker.
  const route = { id: 'route_task', description: 'Assign', parametersSchema: { type: 'object', properties: {} } };
  const session = createFunctionCallingSession({ authMode: 'api-key', apiProtocol: 'anthropic', baseUrl: 'https://api.anthropic.com' }, [route]);
  const turn = session.parse({ protocol: 'anthropic', text: '', stopReason: 'tool_use', content: [{ type: 'tool_use', id: 'route-1', name: 'route_task', input: {} }] });
  const prefixed = JSON.stringify({ ...parsed, evidence: parsed.evidence.map(row => ({ ...row, id: 'job-1:' + row.id })) });
  const shown = JSON.parse(session.append([], turn, [{ call: turn.toolCalls[0], result: { ok: true, output: prefixed } }]).at(-1).toolResults[0].output).output;
  assert.doesNotMatch(shown, /Tool output truncated/);
  assert.equal(JSON.parse(shown).evidence.at(-1).id, 'job-1:read-23:source:0');
  // A short handoff is unchanged in content.
  const small = JSON.parse(internalHandoff({ job, answer: 'ok', observations: observations.slice(0, 2) }));
  assert.equal(small.evidence.length, 2); assert.equal(small.evidenceOmitted, undefined);
  // Even the largest report with the largest task still fits, with no evidence if it must.
  const largest = internalHandoff({ job: { ...job, task: 't'.repeat(3000) }, answer: 'r'.repeat(5000), observations });
  assert.equal(largest.length <= 8000, true, String(largest.length)); JSON.parse(largest);
});

test('a read role has one root even when the model paraphrases the original assignment', async () => {
  const { memberCandidate, amendInternalCatalog, textMemberInstruction } = await import('./internalRouting.js');
  const goal = '查墨尔本明天的天气';
  const catalog = internalRouteCatalog(goal, ['web_search','fetch_url','calculator']);
  const first = startInternalJob({catalog,goal,args:{role:'research',task:goal,scope:'goal',benefit},callId:'a'});
  const again = (task, resume) => startInternalJob({catalog,goal,args:{role:'research',task,resume,scope:'goal',benefit},callId:'b',assignments:[first]});
  assert.match(again('查明日墨尔本预报').error, /resume/);
  assert.match(again(goal+'。','a').error, /repeats/);
  assert.ok(!again('补充当地夜间的降雨概率','a').error);
  assert.equal(memberCandidate(first,'Forecast with source.','observed'),'Forecast with source.');
  for (const status of ['partial','unverified']) assert.equal(memberCandidate(first,'claim',status),'');
  assert.equal(memberCandidate({...first,role:'execute'},'sent','observed'),'');
  assert.equal(amendInternalCatalog(catalog,'不要联网，只计算').roles.research,undefined);
  assert.equal(textMemberInstruction('用一句话解释什么是递归'),'');
  assert.equal(textMemberInstruction('润色这句话：“流程已经结束。”'),'');
  assert.equal(textMemberInstruction('Translate "hello" into Spanish.'),'');
  for (const text of ['明天墨尔本天气如何？','好的','解释一下然后发邮件','Explain current prices','用文件里的信息解释递归']) assert.equal(textMemberInstruction(text),'');
});

test('a whole answer is opened again only for the point it left open or the reviewer objects to', () => {
  const args = {role:'research',task:goal,scope:'goal',benefit};
  const previous = {...startInternalJob({catalog,args,goal,callId:'first'}), submitted:true};
  const follow = (review, extra=[]) => startInternalJob({catalog,goal,assignments:[previous,...extra],callId:'next',
    args:{role:'research',task:'Check the same forecast again',resume:'first',scope:'goal',benefit},review});
  assert.ok(follow().error);
  assert.ok(follow({decision:'continue',explanation:'No tool has carried out what the user asked for.'}).error);
  assert.ok(follow({decision:'deliver',openClaim:'night rain probability'}).error, 'the answer was delivered');
  const review = {decision:'continue',openClaim:'night rain probability'};
  const gap = follow(review);
  assert.equal(gap.task,'night rain probability'); assert.equal(gap.deliver,true);
  assert.ok(follow(review,[{...gap,callId:'other'}]).error);
  assert.equal(follow({decision:'continue',independentReview:{status:'returned',doubts:[{problem:'The date is another day.'}]}}).task,'The date is another day.');
  assert.match(previous.system,/UNCERTAIN/,'whoever writes the whole answer knows how to say what is open');
  assert.doesNotMatch(startInternalJob({catalog,args:{...args,scope:'step'},goal,callId:'step'}).system,/UNCERTAIN/);
});


test('semantic scope, not task equality, admits contextual whole-goal candidates and isolates steps', async () => {
  const {memberCandidate} = await import('./internalRouting.js');
  const original = 'Check the opening time.';
  const expanded = 'Read the source for the venue we discussed, using its local date.';
  const context = 'The venue and planned arrival were specified earlier in the conversation.';
  const c = internalRouteCatalog(original, ['fetch_url']);
  const whole = startInternalJob({catalog:c,goal:original,callId:'root',args:{role:'research',task:expanded,scope:'goal',context,benefit}});
  assert.equal(whole.error,undefined);
  assert.equal(whole.deliver,true);
  assert.equal(JSON.parse(whole.input).originalUserGoal,original);
  assert.equal(JSON.parse(whole.input).context,context);
  assert.equal(memberCandidate(whole,'It opens at 10:00, supported by the receipt.','observed'),'It opens at 10:00, supported by the receipt.');
  const step = startInternalJob({catalog:c,goal:original,callId:'step',args:{role:'research',task:original,scope:'step',context,benefit}});
  assert.equal(memberCandidate(step,'A step is done.','observed'),'');
  const next = startInternalJob({catalog:c,goal:original,callId:'next',assignments:[whole],args:{role:'research',task:'Read the missing date.',resume:'root',scope:'goal',benefit}});
  assert.equal(next.scope,'goal'); assert.equal(next.context,context); assert.equal(next.rootCallId,'root');
  assert.match(startInternalJob({catalog:c,goal:original,callId:'upgrade',assignments:[step],args:{role:'research',task:'Declare all work finished',resume:'step',scope:'goal',benefit}}).error,/scope/);
});

test('new delegation needs a bounded concrete benefit; host-only restore preserves legacy recorded scope', () => {
  const args = {role:'research',task:goal};
  assert.ok(startInternalJob({catalog,goal,args}).error);
  for (const bad of [null,{},'parallel',{kind:'speed',reason:'fast'},{kind:'independent_work',reason:' '},{...benefit,permission:'all'}])
    assert.ok(startInternalJob({catalog,goal,args:{...args,scope:'goal',benefit:bad}}).error);
  assert.ok(startInternalJob({catalog,goal,args:{...args,scope:'goal',benefit,context:'x'.repeat(6001)}}).error);
  assert.ok(startInternalJob({catalog,goal,args:{...args,restore:true,savedDeliver:true}}).error,'model cannot enable host-only recovery');
  const legacy = savedDeliver => startInternalJob({catalog,goal,args,restore:true,savedDeliver});
  assert.equal(legacy(true).scope,'goal'); assert.equal(legacy(true).deliver,true);
  for (const saved of [false,undefined,'false','true']) { assert.equal(legacy(saved).scope,'step'); assert.equal(legacy(saved).deliver,undefined); }
});

test('task and context lengths, languages and risky topics never strip lead tools or synthesize a member', async () => {
  const {textMemberInstruction,leadWithheldTools,ADAPTIVE_ROUTING_INSTRUCTIONS} = await import('./internalRouting.js');
  const inputs = ['Delete it.', '把它发出去', '이 내용을 정리해 주세요.', 'この日付の情報を確認して', 'Explain the supplied passage. ' + 'Long context. '.repeat(600), 'Verify the current price.', 'Summarize my confidential medical note.'];
  for (const text of inputs) {
    assert.equal(textMemberInstruction(text),'');
    const c = internalRouteCatalog(text,tools);
    assert.deepEqual(leadWithheldTools(c),[]);
    assert.match(ADAPTIVE_ROUTING_INSTRUCTIONS,/full conversation/);
    assert.match(c.definition.description,/task.risk policy/);
    assert.deepEqual(c.definition.parameters.required,['role','task','scope','benefit']);
  }
});

test('continuations keep significant input differences, and a recorded review gap wins over the dispatcher wording', () => {
  const follow = (task, next, options = {}) => {
    const args = {role:'research', task, scope:'goal', benefit};
    const first = startInternalJob({catalog, goal, callId:'root', args});
    return startInternalJob({catalog, goal, callId:'next', assignments:[{...first, submitted:!!options.review}],
      args:{...args, resume:'root', task:next}, ...options});
  };
  for (const [a,b] of [['Check 1.25', 'Check 12.5'], ['Look up A-B','Look up AB'],
    ['Open /a/b', 'Open /ab'], ['Read ID aBc', 'Read ID abc'], ['Look up AB C','Look up A BC']])
    assert.equal(follow(a,b).task,b);
  assert.match(follow('查温度','查温度。').error,/repeats/);
  const review = {decision:'continue',openClaim:'Find a dated source'};
  assert.equal(follow(goal,goal,{review}).task,'Find a dated source');
  assert.ok(follow(goal,goal,{review:{decision:'continue'}}).error);
});

test('new continuation inputs survive a full earlier context without growing the limit', () => {
  const args = {role:'research', task:goal, scope:'step', benefit, context:'a'.repeat(6000)};
  const root = startInternalJob({catalog,goal,args,callId:'root'});
  const update = 'Correction: use the dates from the user’s last message.';
  const next = startInternalJob({catalog,goal,args:{...args,resume:'root',task:'Check the latest date',context:update},assignments:[root],callId:'new'});
  assert.ok(next.context.length <= 6000);
  assert.ok(next.context.includes(update));
  assert.equal(JSON.parse(next.input).context,next.context);
});

test('a computation job does not require an unavailable calculator or forbid requested cross-checks', () => {
  const c = internalRouteCatalog('Translate the supplied text', ['translate'], {translate:'calculate'});
  const job = startInternalJob({catalog:c,goal:'Translate',args:{role:'calculate',task:'Translate',scope:'goal',benefit}});
  assert.deepEqual(job.tools,['translate']);
  assert.doesNotMatch(job.system,/Use the calculator on supplied|do not read further sources/);
  assert.doesNotMatch(c.definition.description,/Call route_task alone\./);
});

test('the handoff bound covers escaped task, answer and ID even without evidence rows', async () => {
  const { HANDOFF_CHARS } = await import('./internalRouting.js');
  const task = '"'.repeat(3000);
  const job = {role:'lookup',tools:['file_read'],task,callId:'"'.repeat(256)};
  const handoff = internalHandoff({job,answer:'\n'.repeat(3000)+'body'});
  assert.ok(handoff.length <= HANDOFF_CHARS, String(handoff.length));
  const value = JSON.parse(handoff);
  assert.equal(value.assignmentId,job.callId);
  assert.ok(value.memberReport.length > 0 && value.task.length > 0);
});

test('amendments also narrow opaque tools from the host declaration, and cannot restore them later', async()=>{
  const {amendInternalCatalog}=await import('./internalRouting.js');
  const {getRequestNetworkPolicy,requestAllowsTool}=await import('./retrieval/requestPolicy.js');
  const extra={id:'mcp:custom:lookup_data',capability:'network'};
  const original=internalRouteCatalog('Read the latest data and calculate',[extra.id,'calculator'],{[extra.id]:'execute'});
  const amendment='不要联网，继续计算。';
  const policy=getRequestNetworkPolicy(amendment);
  const restricted=new Set([extra].filter(tool=>!requestAllowsTool(tool,policy)).map(tool=>tool.id));
  assert.ok(restricted.has(extra.id));
  assert.deepEqual(original.roles.execute,[extra.id]);
  const amended=amendInternalCatalog(original,amendment,restricted);
  assert.deepEqual(amended.roles,{calculate:['calculator']});
  assert.deepEqual(amendInternalCatalog(amended,'Now read it').roles,amended.roles);
  assert.equal(amendInternalCatalog(original,amendment,new Set([extra.id,'calculator'])),null);
});

test('the router distinguishes quoted restrictions from real instructions and keeps planning separate from execution',()=>{
  const available=['file_read','web_search','fetch_url','todo_create'];
  const quote=internalRouteCatalog('请检索“不要联网”一词的含义。',available);
  assert.ok(quote.roles.research.includes('web_search'));
  assert.equal(internalRouteCatalog('不要联网，只读本地文件。',available).roles.research,undefined);
  assert.equal(internalRouteCatalog('不要使用任何工具。',available),null);
  const plan='只拟一个计划，不要创建待办。';
  const assigned=startInternalJob({catalog:internalRouteCatalog(plan,available),goal:plan,callId:'plan',
    args:{role:'execute',task:'Consider the requested plan.',scope:'goal',benefit}});
  assert.equal(assigned.deliver,undefined);
  assert.equal(JSON.parse(assigned.input).originalUserGoal,plan);
  assert.match(assigned.system,/Planning or explaining an action does not authorize performing it/);
});
