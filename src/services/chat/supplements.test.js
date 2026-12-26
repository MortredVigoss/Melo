import test from 'node:test';
import assert from 'node:assert/strict';
import { beginSupplements, addSupplement, takeSupplements, usedSupplements, endSupplements, readSupplements, sealSupplements, supplementMessage, supplementReadings } from './supplements.js';

test('supplements are accepted only while a turn runs and never leak into the next turn', () => {
  assert.equal(addSupplement('chat-a', '改成五言'), null, 'no running turn: rejected (route answers 409)');
  beginSupplements('chat-a');
  assert.equal(addSupplement('chat-a', '   '), null, 'blank text is ignored');
  assert.equal(addSupplement('chat-b', '别的对话'), null, 'another chat has no running turn');
  const first = addSupplement('chat-a', ' 改成五言 ');
  assert.equal(first.text, '改成五言');
  assert.deepEqual(takeSupplements('chat-a').map(e => e.text), ['改成五言']);
  assert.deepEqual(takeSupplements('chat-a'), [], 'taken once');
  addSupplement('chat-a', '再加一个标题');
  assert.deepEqual(usedSupplements('chat-a').map(e => e.text), ['改成五言']);
  assert.deepEqual(endSupplements('chat-a').map(e => e.text), ['再加一个标题'], 'unused ones are handed back');
  assert.deepEqual(usedSupplements('chat-a'), []);
  assert.equal(addSupplement('chat-a', '太晚了'), null, 'turn ended: rejected');
  assert.match(supplementMessage([{ text: 'x' }, { text: 'y' }]), /补充[\s\S]*x\ny$/);
});

test('a second request for the same chat neither wipes the running turn\'s supplements nor loses its own', async () => {
  // 2026-11-10 agent audit, second pass: one slot per chat was reset by every arriving request and deleted by
  // every ending one.
  const { beginSupplements, addSupplement, takeSupplements, usedSupplements, endSupplements } = await import('./supplements.js');
  const chat = 'overlap-' + Date.now();
  const first = beginSupplements(chat);
  assert.ok(addSupplement(chat, 'for the running turn'));
  const second = beginSupplements(chat); // queued behind the first in the chat's lane
  assert.deepEqual(takeSupplements(chat).map(entry => entry.text), ['for the running turn'], 'the running turn still has its supplement');
  assert.deepEqual(usedSupplements(chat).map(entry => entry.text), ['for the running turn']);
  assert.ok(addSupplement(chat, 'typed late'));
  assert.deepEqual(endSupplements(chat, first).map(entry => entry.text), ['typed late'], 'what the first turn never used is handed back to it');
  assert.deepEqual(endSupplements(chat, first), [], 'ending the same turn again changes nothing');
  // The second turn is now the running one and accepts supplements.
  assert.ok(addSupplement(chat, 'for the second turn'), 'the second turn was not left without a run');
  assert.deepEqual(takeSupplements(chat).map(entry => entry.text), ['for the second turn']);
  assert.deepEqual(endSupplements(chat, second), []);
  assert.equal(addSupplement(chat, 'nobody is running'), null);
});

test('supplement ids are idempotent within the owner turn, never fall through to a newer one or another home', async () => {
  const { runWithRequestContext } = await import('../../runtime/requestScope.js');
  const chatId = 'delayed-ack';
  const first = { home: 'one', requestId: 'a' };
  const second = { home: 'one', requestId: 'b' };
  const third = { home: 'two', requestId: 'b' };
  const handles = [first, second, third].map(binding => beginSupplements(chatId, binding));
  const add = (binding, text) => addSupplement(chatId, text, { ...binding, supplementId: 's1' });
  const take = binding => runWithRequestContext(binding, () => takeSupplements(chatId).map(row => row.text));
  try {
    assert.equal(addSupplement(chatId,'no identity',{home:first.home}),null);
    const entry = add(first, 'late');
    assert.equal(entry.id, 's1');
    assert.equal(add(first, 'late'), entry);
    assert.equal(add(first, 'different'), null);
    assert.equal(addSupplement(chatId, 'half id', first), null);
    assert.ok(add(third, 'different home'));
    assert.deepEqual(take(first), ['late']);
    assert.equal(add(first, 'late'), entry, 'a retry after consumption is still deduplicated');
    assert.deepEqual(take(first), []);
    endSupplements(chatId, handles[0]);
    assert.equal(add(first, 'delayed'), null, 'old request id after same-chat restart');
    assert.ok(add(second, 'new'));
    assert.deepEqual(take(first), []);
    assert.deepEqual(take(second), ['new']);
    assert.deepEqual(take(third), ['different home']);
  } finally {
    for (const handle of handles) endSupplements(chatId, handle);
  }
});

test('oversize amendments are rejected whole and never consume an ID or alias an earlier entry', () => {
  const chatId = 'limit', binding = {requestId:'limit-r',supplementId:'limit-s'};
  const handle = beginSupplements(chatId, binding);
  try {
    const prefix = 'a'.repeat(4000);
    assert.throws(()=>addSupplement(chatId,prefix+'不要联网',binding),{code:'SUPPLEMENT_TOO_LONG',statusCode:413});
    assert.deepEqual(takeSupplements(chatId),[]);
    assert.equal(addSupplement(chatId,prefix,binding).text,prefix);
    assert.throws(()=>addSupplement(chatId,prefix+'b',binding),{code:'SUPPLEMENT_TOO_LONG'});
    assert.deepEqual(takeSupplements(chatId),[{id:binding.supplementId,text:prefix}]);
  } finally { endSupplements(chatId,handle); }
});

test('pending and consumed limits are monotone, bound to one turn and never mark the amendment used early',async () => {
  const {supplementPolicy,readSupplements} = await import('./supplements.js');
  const {runWithRequestContext} = await import('../../runtime/requestScope.js');
  const {limitsReader} = await import('../../testSupport/messageReading.js');
  const chat = 'scoped-early', a={requestId:'first',home:'one'}, b={requestId:'next',home:'two'};
  const handles = [beginSupplements(chat,a),beginSupplements(chat,b)];
  try {
    readSupplements(chat,a,limitsReader({'不要联网':['noNetwork']}));
    for (const [index,text] of ['不要联网','现在继续'].entries()) {
      addSupplement(chat,text,{...a,supplementId:'edit-'+index});
    }
    await Promise.all(handles[0].readings.values());
    const policy = ctx=>runWithRequestContext(ctx,()=>supplementPolicy(chat,{}));
    assert.equal(policy(a).fetchForbidden,true);
    assert.equal(policy(b).fetchForbidden,undefined);
    assert.equal(handles[0].used.length,0);
    assert.equal(runWithRequestContext(a,()=>takeSupplements(chat)).length,2);
    assert.equal(policy(a).searchForbidden,true);
  } finally { for (const handle of handles) endSupplements(chat,handle); }
});

test('reserve review space before accepting, count consumed entries once, and keep the queue intact on overflow', () => {
  const id='bounded-turn';
  const opts = n => ({requestId:'run',supplementId:'s'+n});
  const run=beginSupplements(id,{requestId:'run'},'x'.repeat(91999));
  try {
    const input='a'.repeat(4000);
    const accepted=addSupplement(id,input,opts(1));
    assert.equal(takeSupplements(id)[0],accepted);
    assert.equal(addSupplement(id,input,opts(1)),accepted);
    assert.throws(()=>addSupplement(id,'b',opts(2)),{statusCode:413});
    assert.deepEqual(takeSupplements(id),[]);
    assert.deepEqual(usedSupplements(id),[accepted]);
  } finally { endSupplements(id,run); }
  const second=beginSupplements(id,{requestId:'run'},'short');
  try {
    for(let n=0;n<8;n++) assert.ok(addSupplement(id,'part',opts(n)));
    assert.throws(()=>addSupplement(id,'ninth',opts(8)),{statusCode:413});
    assert.equal(takeSupplements(id).length,8);
  } finally { endSupplements(id,second); }
});

test('a resolved goal shorter on space leaves the whole batch available for explicit recovery',async()=>{
  const {startGoal}=await import('../../../shared/agent/goal.js');
  const chat='compact-batch';
  const run=beginSupplements(chat,{},'short');
  try {
    const first=addSupplement(chat,'ok');
    const second=addSupplement(chat,'不要联网');
    assert.deepEqual(takeSupplements(chat,startGoal('q'.repeat(11996))),[]);
    assert.equal(run.requiresReview,true);
    assert.deepEqual(usedSupplements(chat),[]);
    assert.deepEqual(endSupplements(chat,run),[first,second]);
  } finally { endSupplements(chat,run); }
});


test('edge: a missing predecessor never enters the model queue',()=>{
  const binding={requestId:'original',home:'h'};
  const run=beginSupplements('ordered',binding);
  const post=(id,afterId)=>addSupplement('ordered',id,{...binding,supplementId:id,afterId});
  try {
    assert.equal(post('second','first'),null);
    assert.equal(post('third','second'),null);
    assert.equal(run.queued.length,0);
    assert.ok(post('first'));assert.ok(post('second','first'));
    assert.deepEqual(run.queued.map(v=>v.text),['first','second']);
  }finally{endSupplements('ordered',run);}
});
test('edge: oversized input is rejected before deduplication or consumption',()=>{
  const binding={requestId:'original',home:'h',supplementId:'same'};
  const run=beginSupplements('bounded',binding);
  try {
    const text='a'.repeat(4000);
    assert.throws(()=>addSupplement('bounded',text+'1',binding),{code:'SUPPLEMENT_TOO_LONG',statusCode:413,maxChars:4000});
    assert.equal(run.queued.length,0);
    const entry=addSupplement('bounded',text,binding);
    assert.equal(entry.text,text);
    assert.throws(()=>addSupplement('bounded',text+'2',binding),{code:'SUPPLEMENT_TOO_LONG',statusCode:413,maxChars:4000});
    assert.equal(run.queued.length,1);
  }finally{endSupplements('bounded',run);}
});

test('a capacity gap marks the batch for review and cannot acknowledge the dependent note',()=>{
  const chat='capacity-gap', binding={requestId:'limited'};
  const run=beginSupplements(chat,binding,'original');
  try {
    for(let i=0;i<8;i++) assert.ok(addSupplement(chat,'step-'+i,{...binding,supplementId:'s'+i}));
    assert.throws(()=>addSupplement(chat,'不要联网',{...binding,supplementId:'no-net',afterId:'s7'}),{statusCode:413});
    assert.equal(run.requiresReview,true);
    assert.equal(addSupplement(chat,'查天气',{...binding,supplementId:'child',afterId:'no-net'}),null);
    assert.equal(run.queued.length,8);
    assert.equal(run.used.length,0);
  } finally { endSupplements(chat,run); }
});

test('a closed execution cannot inherit a new owner even when the request is replayed',async()=>{
  const {supplementPolicy}=await import('./supplements.js');
  const {requestAllowsTool}=await import('../../../shared/agent/retrieval/requestPolicy.js');
  const owner={home:'scope',requestId:'replay'},id='old-context';
  const old=beginSupplements(id,owner);
  const policy=supplementPolicy(id,{},owner);
  assert.equal(requestAllowsTool('file_write',policy),true);
  endSupplements(id,old);
  const next=beginSupplements(id,owner);
  try {
    assert.equal(requestAllowsTool('file_write',policy),false);
    assert.equal(requestAllowsTool('image_generation',policy),false);
    assert.equal(requestAllowsTool('file_write',supplementPolicy(id,{},owner)),true);
    endSupplements(id,old);
    assert.ok(addSupplement(id,'note',{...owner,supplementId:'only-on-next'}));
  } finally { endSupplements(id,next); }
});

test('detached callbacks cannot take notes or bind old denials to a replay with the same ID',async()=>{
  const {supplementPolicy,remoteMediaSignal}=await import('./supplements.js');
  const {runWithRequestContext}=await import('../../runtime/requestScope.js');
  const id='owner-reuse', binding={home:'one',requestId:'replay'};
  const first=beginSupplements(id,binding);
  const detached={...binding,requestToolPolicy:supplementPolicy(id,{},binding)};
  endSupplements(id,first);
  const replay=beginSupplements(id,binding);
  try {
    const note=addSupplement(id,'next',{...binding,supplementId:'only-on-replay'});
    assert.deepEqual(runWithRequestContext(detached,()=>takeSupplements(id)),[]);
    assert.equal(supplementPolicy(id,{},detached).toolsForbidden,true);
    assert.equal(remoteMediaSignal(id,detached)?.aborted,true);
    assert.ok(!supplementPolicy(id,{},binding).toolsForbidden);
    assert.deepEqual(runWithRequestContext(binding,()=>takeSupplements(id)),[note]);
    assert.deepEqual(runWithRequestContext(detached,()=>usedSupplements(id)),[]);
  } finally { endSupplements(id,replay); }
});

const limited = (limit, source = 'message') => ({ ok: true, modes: { restrictions: 'model', authorization: 'model' }, value: { effects: [], restrictions: { sources: [{ limit, source }] } } });
test('every supplement is read, also one that came before the turn could read, and its limits hold at once', async () => {
  const chat = 'read-supplements', run = beginSupplements(chat), seen = [], answers = { early: limited('noNetwork', 'previous'), late: limited('delete'), unread: { ok: false, modes: { restrictions: 'model' } } };
  try {
    const early = addSupplement(chat, 'early');
    readSupplements(chat, {}, async (text, earlier) => { seen.push([text, earlier.map(row => row.text)]); return answers[text]; });
    const late = addSupplement(chat, 'late');
    assert.deepEqual(await supplementReadings(chat, [early, late], {}), [answers.early, answers.late]);
    assert.deepEqual(seen, [['early', []], ['late', ['early']]]);
    assert.deepEqual({ ...run.restrictions }, { deny_delete: true }, 'a limit of an earlier message was settled with the turn, and asking for no picture forbids none');
    await supplementReadings(chat, [addSupplement(chat, 'unread')], {});
    assert.equal(run.restrictions.networkUnconfirmed, true, 'nobody knows what it forbids');
  } finally { endSupplements(chat, run); }
});

test('a turn that only asked for no picture may still hand a late note to the next one', () => {
  for (const [limits, review] of [[{ mediaUnconfirmed: true }, false], [{ networkUnconfirmed: true }, true], [{ fetchForbidden: true }, true]]) {
    const run = beginSupplements('seal'); run.access.restrict(limits);
    try { assert.equal(sealSupplements('seal', { requestToolPolicy: {} }).requiresReview, review); } finally { endSupplements('seal', run); }
  }
});
