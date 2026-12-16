import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getRequestNetworkPolicy } from '../../../../shared/agent/retrieval/requestPolicy.js';
import { MAX_ASSIGNMENTS } from '../../../../shared/agent/internalRouting.js';
import { runWithRequestContext } from '../../../runtime/requestScope.js';
import { productSearchPlan } from '../../../testSupport/searchPlanFixture.js';
import { createTurnToolPolicy } from './turnToolPolicy.js';

const goal = '查一下公开价格';
function fixture() {
  const tools = ['web_search', 'calculator', 'mcp:sample:quotes'].map(id => ({
    id, name: id, description: id, parametersSchema: { type: 'object', properties: {} },
    ...(id.startsWith('mcp:') ? { capability: 'network' } : {}),
  }));
  return {
    graphState: {
      promptTools: tools, visibleToolIds: tools.map(t => t.id), mcpTools: tools.slice(2),
      promptSections: [{ id: 'tools', text: 'old' }, { id: 'coding', text: 'coding' }],
      searchPlan: { nativeWebSearchEnabled: true, sharedPlan: {
        availableTools: ['web_search'], instructions: 'Look up prices', research: true,
      } },
    },
    config: { toolCalling: 'legacy' }, delegatedModelConfig: { model: 'opaque' },
    assignments: [], env: {}, latestUserMessage: goal, context: { requestToolPolicy: getRequestNetworkPolicy(goal) },
  };
}

test('replaying a prepared graph never inserts duplicate routing tools', () => {
  const input = fixture();
  Object.freeze(input.graphState.promptTools);
  Object.freeze(input.graphState);
  const one = createTurnToolPolicy(input), two = createTurnToolPolicy(input);
  assert.equal(one.declaredTools.filter(t => t.id === 'route_task').length, 1);
  assert.deepEqual(one.initialToolIds, two.initialToolIds);
  assert.equal(input.graphState.promptTools.length, 3);
  one.amend([{text: '不要联网'}]);
  assert.equal(two.round().leadNativeSearch, true);
});

test('the closed phase has one presentation, a shared protocol and no router', () => {
  const input = fixture();
  const owner = createTurnToolPolicy(input);
  const initial = owner.round();
  assert.ok(initial.catalog);
  input.assignments.length = MAX_ASSIGNMENTS;
  const closed = owner.round();
  assert.equal(new Set(Array.from({length: 100}, () => owner.round().sections)).size, 1);
  assert.equal(closed, owner.round());
  assert.notEqual(closed, initial);
  assert.ok(Object.isFrozen(closed.allowedToolIdList));
  assert.equal(closed.catalog, null);
  assert.ok(!closed.sections.some(s => s.id === 'adaptive-routing'));
  assert.ok(closed.ledgerOffered);
  assert.equal(closed.roundSession.protocol, initial.roundSession.protocol);
  owner.closeRouting();
  owner.amend([{text: '价格用澳元'}]);
  assert.equal(owner.round().catalog, null);
});

test('supplements narrow the same snapshot for visibility, execution and evidence', () => {
  const owner = createTurnToolPolicy(fixture());
  const start = owner.round();
  owner.amend([{text: '不要在 App 里搜索'}]);
  assert.ok(owner.round().research);
  assert.ok(owner.round().leadNativeSearch);
  owner.amend([{text:'不要联网'}, {text:'价格用澳元'}]);
  const next = owner.round();
  assert.deepEqual(next.allowedToolIdList, ['calculator']);
  assert.equal(next.isVisible('web_search'), false);
  assert.ok(next.excludedTools.includes('mcp:sample:quotes'));
  assert.equal(next.dispatchContext.requestToolPolicy, next.policy);
  assert.ok(next.policy.fetchForbidden && !next.leadNativeSearch && !next.research);
  assert.deepEqual(next.extraTools, []);
  assert.ok(start.isVisible('web_search'));
  assert.ok(!JSON.stringify(next.sections).includes('Look up prices'));
  owner.amend([{text: '不要使用工具'}]);
  assert.deepEqual(owner.round().allowedToolIdList, []);
  assert.ok(!owner.round().catalog && !owner.round().ledgerOffered);
  assert.ok(!owner.round().sections.some(s => s.id === 'coding'));
});

test('an explicit restriction survives a less restrictive ambient request', () => {
  const input = fixture();
  input.context.requestToolPolicy = getRequestNetworkPolicy('不要使用工具');
  const ambient = { requestToolPolicy: getRequestNetworkPolicy(goal), requestId:'example' };
  const owner = runWithRequestContext(ambient, () => createTurnToolPolicy(input));
  const round = owner.round();
  assert.deepEqual(round.allowedToolIdList, []);
  assert.deepEqual(owner.declaredTools, []);
  assert.equal(round.leadNativeSearch, false);
  assert.equal(round.dispatchContext.requestId, 'example');
  assert.equal(ambient.requestToolPolicy.toolsForbidden, false);
});

for (const [message, instruction] of [
  ['不要搜索，直接读取 https://example.org/report 的正文', 'Read the requested URL with fetch_url'],
  ['不要登录，帮我查小红书的公开帖子', 'No account requested'],
]) {
  test('a scoped restriction preserves the planned alternative: ' + message, () => {
    const input = fixture();
    input.latestUserMessage = message;
    input.context.requestToolPolicy = getRequestNetworkPolicy(message);
    input.graphState.searchPlan = productSearchPlan(message, { search: 'http' });
    input.graphState.promptTools.push({id:'fetch_url', name:'fetch_url', description:'fetch_url'});
    input.graphState.visibleToolIds.push('fetch_url');
    const owner = createTurnToolPolicy(input);
    const hasGuidance = () => owner.round().sections.find(s => s.id === 'tools').text.includes(instruction);
    assert.ok(hasGuidance());
    owner.amend([{text:'用中文回答'}]);
    assert.ok(hasGuidance());
    assert.ok(owner.round().isVisible('fetch_url'));
    owner.amend([{text:'不要联网'}]);
    assert.ok(!hasGuidance());
    assert.ok(!owner.round().isVisible('fetch_url'));
  });
}

for (const [amendment,early] of [
  ['不要联网',{}],
  ['不要使用工具',{teamPlan:{members:['missing'],mode:'sequential'}}],
  ['不要使用工具',{imageTask:{action:'generate',count:1,references:[]}}],
]) test('limits apply before the first dispatch including ' + (Object.keys(early)[0] || 'native search'), async t => {
  const {createInvokeModelNode} = await import('./invokeModelNode.js');
  const {createRunBudget} = await import('../../../runtime/runBudget.js');
  const {resolveContextBudget} = await import('../contextBudget.js');
  const {beginSupplements,addSupplement,endSupplements} = await import('../supplements.js');
  const input = fixture(), id = 'amended-before-first', modelMessages = [{role:'user',content:goal,id:'u'}];
  const run = beginSupplements(id,{requestId:'early'});
  t.after(()=>endSupplements(id,run));
  addSupplement(id,amendment,{requestId:'early',supplementId:'s'});
  const requests = [];
  let resolvedImages = 0;
  const turn = {...input,...early,onImageTaskResolved:()=>{resolvedImages++;},context:{...input.context,requestId:'early',capabilityScope:{legacy:true,allowedToolIds:['web_search','image']}},
    agentId:'main',budget:createRunBudget(),chat:{id,messages:modelMessages},config:{model:'opaque',toolCalling:'legacy'},
    modelOverrides:{},modelResponses:[],state:{tasks:[]},contextBudget:resolveContextBudget({}),home:process.env.MELO_HOME,
    createReply:async req=>{requests.push(req);throw new Error('observed dispatch');}};
  const graph = {...input.graphState,activeAgentProfile:{id:'main',model:'opaque'},modelMessages};
  await assert.rejects(runWithRequestContext(turn.context,()=>createInvokeModelNode(turn)(graph)), /observed dispatch/);
  assert.equal(requests.length,1);
  assert.equal(requests[0].nativeWebSearchEnabled,false);
  assert.equal(resolvedImages,0);
  assert.ok(JSON.stringify(requests[0].messages).includes(amendment));
  assert.equal(requests[0].nativeImageGenerationEnabled,false);
  assert.equal(run.queued.length,0);
  assert.deepEqual(run.used.map(row=>row.id),['s']);
});

test('image permission refusal is an explicit blocked result before any paid request', async () => {
  const {createInvokeModelNode}=await import('./invokeModelNode.js');
  const input=fixture(),modelMessages=[{role:'user',content:'生成一张猫的图片',id:'u'}];
  const turn={...input,latestUserMessage:modelMessages[0].content,imageTask:{action:'generate',count:1,references:[]},
    context:{...input.context,requestId:'no-image',capabilityScope:{legacy:true,allowedToolIds:['web_search']}},
    agentId:'main',chat:{id:'deny',messages:modelMessages},config:{model:'opaque'},modelOverrides:{},state:{tasks:[]},
    createReply:async()=>assert.fail('no model dispatch')};
  const graph={...input.graphState,activeAgentProfile:{id:'main',model:'opaque'},modelMessages};
  const result=await runWithRequestContext(turn.context,()=>createInvokeModelNode(turn)(graph));
  assert.equal(result.completionForReply?.(result.reply)?.outcome,'blocked');
});

test('photo description and OCR reach vision without offering paid image tools', async t => {
  const {createInvokeModelNode}=await import('./invokeModelNode.js');
  const {createRunBudget}=await import('../../../runtime/runBudget.js');
  const {resolveContextBudget}=await import('../contextBudget.js');
  const sharp=(await import('sharp')).default;
  const bytes=await sharp({create:{width:8,height:8,channels:3,background:'white'}}).png().toBuffer();
  const url='data:image/png;base64,'+bytes.toString('base64');
  let paid=0, network=0;
  t.mock.method(globalThis,'fetch',async()=>{network++;throw Error('no network');});
  for(const prompt of ['能帮我描述一下这张照片吗？','请把图片中的文字提取出来','这张图片修改过吗？','这张图的对比度是不是有点高？','能帮我判断这张图是不是修改过吗？']){
    const input=fixture(),requests=[],actions=[];
    const modelMessages=[{role:'user',id:'u',content:[{type:'text',text:prompt},{type:'image_url',image_url:{url}}]}];
    const turn={...input,latestUserMessage:prompt,context:{...input.context,requestId:'vision-only',capabilityScope:{legacy:true,allowedToolIds:['image']}},
      chat:{id:'vision-only',messages:[{role:'user',content:prompt,attachments:[{id:'photo',kind:'image',url}]}]},agentId:'main',
      config:{model:'opaque',toolCalling:'legacy'},budget:createRunBudget(),modelOverrides:{},modelResponses:[],state:{tasks:[]},
      contextBudget:resolveContextBudget({}),home:process.env.MELO_HOME,
      onImageTaskResolved(task){actions.push(task.action);if(task.action!=='analyze'){paid++;throw Error('unexpected paid task');}},
      createReply:async req=>{requests.push(req);throw Error('vision observed');}};
    const graph={...input.graphState,activeAgentProfile:{id:'main',model:'opaque'},modelMessages};
    await assert.rejects(runWithRequestContext(turn.context,()=>createInvokeModelNode(turn)(graph)),/vision observed/);
    assert.deepEqual(actions,['analyze']);
    assert.equal(requests.length,1);
    assert.equal(requests[0].nativeImageGenerationEnabled,false);
    assert.equal(requests[0].workspacePath,null);
  }
  assert.equal(paid,0);
  assert.equal(network,0);
});

test('analysis limits image operations at declaration and execution, preserving local OCR',async()=>{
  const {requestAllowsTool}=await import('../../../../shared/agent/retrieval/requestPolicy.js');
  const input=fixture(),actions=['info','ocr','generate','process'];
  input.graphState.promptTools.push({id:'image',name:'image',parametersSchema:{type:'object',properties:{action:{type:'string',enum:actions}}}});
  input.graphState.visibleToolIds.push('image');
  const tools=createTurnToolPolicy({...input,task:{action:'analyze'}});
  assert.deepEqual(tools.declaredTools.find(tool=>tool.id==='image').parametersSchema.properties.action.enum,['info','ocr']);
  assert.equal(actions.length,4);
  const policy=tools.round().dispatchContext.requestToolPolicy;
  for (const action of actions) assert.equal(requestAllowsTool('image',policy,{action}),['info','ocr'].includes(action));
  assert.equal(requestAllowsTool('image_generation',policy),false);
});
