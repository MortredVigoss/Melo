import test from 'node:test';
import assert from 'node:assert/strict';
import { updateTaskEvaluation, taskProgressResult } from './taskEvaluation.js';
import { startGoal, goalCandidate, goalSnapshot, goalOperation } from './goal.js';
import { startTurn, advanceTurn } from './turn.js';
import { completionObservation } from './completion.js';

// 2026-11-10 agent audit, second pass: shared-core findings that were reported and are now confirmed and fixed.

const page = (id, text, url = 'https://fixture.invalid/' + id) => completionObservation({ id, name: 'fetch_url', ok: true, executed: true, output: text, data: { url, text } });
const ledger = (items, observations, goal = 'Compare the phones in the catalog', previous) => {
  const contract = previous || updateTaskEvaluation(null, { action: 'contract', data: { category: 'products' } }, { goal, revision: 1, observations });
  return updateTaskEvaluation(contract, { action: 'batch', data: { items, gaps: [] } }, { goal, revision: 1, observations });
};
const field = (value, quote, id) => ({ value, evidence: [{ id, quote }] });

test('a model and its plus variant are two ledger entities', () => {
  const text = 'Galaxy S24 costs 1199 AUD in AU, available now. Galaxy S24+ costs 1499 AUD in AU, available now.';
  const observations = page('catalog', text);
  const source = observations.find(row => row.type === 'source').id;
  const item = (model, price) => ({ fields: { name: field(model, `${model} costs ${price} AUD`, source), model: field(model, `${model} costs ${price} AUD`, source), price: field(price, `${model} costs ${price} AUD`, source), currency: field('AUD', `${model} costs ${price} AUD`, source), region: field('AU', `${price} AUD in AU`, source), availability: field('available', `${price} AUD in AU, available now`, source) }, match: 30, diversity: 5, reason: 'Listed.', conflicts: [], tags: [] });
  const state = ledger([item('Galaxy S24', 1199), item('Galaxy S24+', 1499)], observations);
  assert.equal(state.error, null);
  assert.equal(state.items.length, 2, 'the plus model is not merged into the base model');
  assert.deepEqual(state.items.map(row => row.key).sort(), ['galaxys24', 'galaxys24+']);
  assert.deepEqual(state.items.map(row => row.fields.price.value).sort(), [1199, 1499], 'each keeps its own price');
  // A sign inside a value is still punctuation: the same event listed with two spellings of its time merges.
  const events = updateTaskEvaluation(null, { action: 'contract', data: { category: 'events' } }, { goal: 'Find events', revision: 1, observations: [] });
  const listing = 'Jazz Night at Town Hall, 2026-10-31T19:30+11:00, free entry, open to all.';
  const eventRows = page('events', listing);
  const eventSource = eventRows.find(row => row.type === 'source').id;
  const event = startsAt => ({ fields: { name: field('Jazz Night', 'Jazz Night at Town Hall', eventSource), startsAt: field(startsAt, '2026-10-31T19:30+11:00', eventSource), place: field('Town Hall', 'Jazz Night at Town Hall', eventSource), participation: field('open to all', 'free entry, open to all', eventSource) }, match: 30, diversity: 5, reason: 'Listed.', conflicts: [], tags: [] });
  const merged = updateTaskEvaluation(events, { action: 'batch', data: { items: [event('2026-10-31T19:30+11:00'), event('2026-10-31T19:30 +11:00')], gaps: [] } }, { goal: 'Find events', revision: 1, observations: eventRows });
  assert.equal(merged.error, null);
  assert.equal(merged.items.length, 1);
});

test('the page text the ledger keeps for the model is not saved with the receipt', () => {
  const text = 'Model A costs 100 AUD in AU, available now. ' + 'detail '.repeat(400);
  const observations = page('catalog', text), source = observations.find(row => row.type === 'source').id, quote = 'Model A costs 100 AUD in AU';
  const evaluation = ledger([{ fields: Object.fromEntries(['name', 'model', 'price', 'currency', 'region', 'availability'].map(key => [key, field(key === 'price' ? 100 : 'Model A', quote, source)])), match: 30, diversity: 5, reason: 'fits' }], observations);
  assert.equal(taskProgressResult(evaluation).availableEvidence.length > 0, true, 'the task_progress result tells the model what it may cite');
  const state = goalCandidate({ ...startGoal('Compare the phones in the catalog'), evaluation }, { reply: 'Model A costs 100 AUD.', observations, tools: ['fetch_url', 'task_progress'] });
  assert.equal(goalSnapshot(state).evaluation.availableEvidence, undefined);
  assert.equal(goalSnapshot(state).evaluation.contract.category, 'products');
  assert.equal(state.evaluation.availableEvidence.length > 0, true, 'the live state keeps it');
});

test('a result that arrives at the deadline is recorded before the turn stops', () => {
  let state = startTurn({ runId: 'r', turnId: 't', allowedTools: ['file_write'], now: 0, limits: { timeoutMs: 1000 }, hostToolSchemas: true });
  const step = (type, fields, now) => { state = advanceTurn(state, { type, runId: 'r', turnId: 't', ...fields }, now); };
  step('request', {}, 10);
  step('calls', { calls: [{ id: 'w', name: 'file_write', arguments: { path: 'a', content: 'x' }, effect: 'write', fingerprint: 'write-a' }] }, 20);
  step('result', { callId: 'w', ok: true }, 1000);
  assert.equal(state.status, 'blocked'); assert.equal(state.reason, 'DEADLINE_EXCEEDED');
  assert.deepEqual(state.successfulEffects, ['write-a'], 'the write that finished in the last moment is known to have happened');
  assert.deepEqual(state.successfulTools, ['file_write']);
  // Anything else at the deadline still just stops the turn, and a closed turn takes no further events.
  let late = startTurn({ runId: 'r', turnId: 't', allowedTools: ['file_write'], now: 0, limits: { timeoutMs: 1000 } });
  late = advanceTurn(late, { type: 'request', runId: 'r', turnId: 't' }, 1000);
  assert.equal(late.reason, 'DEADLINE_EXCEEDED');
  assert.throws(() => advanceTurn(state, { type: 'request', runId: 'r', turnId: 't' }, 1001), { code: 'TURN_CLOSED' });
  assert.equal(goalOperation({ action: 'snapshot', state: startGoal('x') }).version, 1);
});

test('a stop reply says why in words, in every language, and never hides a code it does not know', async () => {
  const { turnStopReply } = await import('./turn.js');
  const { RUNTIME_MESSAGES, runtimeMessage } = await import('./runtimeMessages.js');
  assert.equal(turnStopReply('REPEATED_TOOL_FAILURE', '', 'zh'), '本轮已停止（工具连续几轮失败）。已有操作和回执已保留，尚未确认任务完成；请调整目标或补充信息后继续。');
  for (const code of ['REPEATED_TOOL_FAILURE', 'REPEATED_DEVICE_FAILURE', 'NO_PROGRESS', 'DEADLINE_EXCEEDED', 'GOAL_CHECK_LIMIT', 'GOAL_CHECK_TOOLS', 'UNEXPECTED_HOSTED_CALL', 'MISSING_TOOL_EVIDENCE', 'TASK_EVALUATION_LIMIT', 'TOKEN_LIMIT', 'BUDGET_EXHAUSTED', 'CANCELLED', undefined])
    for (const locale of ['zh', 'en', 'ja', 'ko', 'es']) assert.doesNotMatch(turnStopReply(code, '', locale), /[A-Z]{3,}_[A-Z_]+|LOOP_STOPPED|undefined/, `${code} ${locale}`);
  assert.match(turnStopReply('SOME_NEW_REASON', '', 'zh'), /SOME_NEW_REASON/, 'an unknown code is shown rather than dropped');
  // The total-token budget has a label like the other three limits.
  for (const reason of ['deadline', 'input_tokens', 'tool_calls', 'total_tokens']) for (const locale of ['zh', 'en', 'ja', 'ko', 'es']) assert.notEqual(runtimeMessage('value.budget_' + reason, locale), 'value.budget_' + reason);
  // Every row of the table has all five languages.
  assert.deepEqual(Object.entries(RUNTIME_MESSAGES).filter(([, row]) => ['zh', 'en', 'ja', 'ko', 'es'].some(locale => typeof row[locale] !== 'string' || !row[locale])).map(([id]) => id), []);
});

test('progress is measured per drained batch and does not depend on the last receipt', () => {
  for (const order of [['B','A','A'],['A','A','B']]) {
    let state = startTurn({ runId:'r', turnId:'t', allowedTools:['file_read'], hostToolSchemas:true, now:0, limits:{stagnant:2} });
    const step = (type, data={}) => { state = advanceTurn(state, { runId:'r', turnId:'t', type, ...data }, 1); };
    const round = keys => {
      step('request');
      const calls = keys.map((path, i) => ({id:state.rounds + '-' + i, name:'file_read', arguments:{path}}));
      step('calls',{calls});
      keys.forEach((progressKey,i) => step('result',{callId:calls[i].id, ok:true, progressKey}));
    };
    round(['A']); round(order);
    assert.equal(state.stagnant, 0);
    round(['A','B','A']);
    assert.equal(state.status,'running');
    assert.equal(state.stagnant,1);
    round(['A']);
    assert.equal(state.reason,'NO_PROGRESS');
  }
});

test('late batch keeps all already issued effects and cannot authorize new work', () => {
  let state = startTurn({runId:'r', turnId:'t', allowedTools:['file_write'], now:0, hostToolSchemas:true, limits:{timeoutMs:10}});
  const step = (type, fields={}, now=1) => { state=advanceTurn(state,{type,runId:'r',turnId:'t',...fields},now); };
  step('request');
  step('calls',{calls:['a','b','c'].map(id=>({id,name:'file_write',arguments:{path:id},fingerprint:id}))});
  step('result',{callId:'a',ok:true},10);
  assert.deepEqual(state.permitted,[]);
  assert.throws(()=>step('extend-deadline',{deadline:40},11));
  step('result',{callId:'b',ok:true},12);
  step('result',{callId:'c',ok:false,code:'TIMEOUT'},13);
  assert.deepEqual(state.successfulEffects,['a','b']);
  assert.deepEqual(state.uncertainEffects,['c']);
  assert.equal(state.reason,'DEADLINE_EXCEEDED');
  assert.equal(state.status,'blocked');
});

test('a successful host response with no execution cannot certify a tool or a write', () => {
  let state=startTurn({runId:'r',turnId:'t',allowedTools:['file_write'],requiredTools:['file_write'],now:0,hostToolSchemas:true});
  const step=(type,fields={})=>{state=advanceTurn(state,{type,runId:'r',turnId:'t',...fields},1);};
  step('request'); step('calls',{calls:[{name:'file_write',id:'a',arguments:{path:'a'}}]});
  step('result',{callId:'a',ok:true,executionStarted:false,progressKey:'catalog'});
  assert.deepEqual(state.successfulEffects,[]);
  assert.deepEqual(state.successfulTools,[]);
  assert.deepEqual(state.progressKeys,['catalog']);
  step('request'); step('complete');
  assert.equal(state.reason,'MISSING_TOOL_EVIDENCE');
});

test('declared writes are not replayed on direct turns, observations and repeated swipes still work', () => {
  let state=startTurn({runId:'r',turnId:'t',allowedTools:['file_write','file_read','phone_action','browser_next'],hostToolSchemas:true,now:0});
  const step=(type,fields={})=>{state=advanceTurn(state,{type,runId:'r',turnId:'t',...fields},1);};
  const batch=suffix=>['file_write','file_read','phone_action','browser_next'].map(name=>({name,id:name+suffix,arguments:name==='phone_action'?{action:'swipe'}:{path:'same'}}));
  step('request'); step('calls',{calls:batch('1')});
  for(const call of batch('1')) step('result',{callId:call.id,ok:true});
  step('request'); step('calls',{calls:batch('2')});
  assert.equal(state.rejections.file_write2,'ALREADY_EXECUTED');
  assert.deepEqual(state.permitted,['file_read2','phone_action2','browser_next2']);
});

test('positive oversized guard counts are clamped just like the round limit', () => {
  const start=limits=>startTurn({runId:'r',turnId:'t',now:0,limits}).limits;
  const limits=start({errors:99,stagnant:99,rounds:99});
  assert.deepEqual([limits.errors,limits.stagnant,limits.rounds],[10,20,64]);
  assert.deepEqual(start({errors:0,stagnant:-1}),start({}));
});
