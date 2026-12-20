import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { setLanguage, escapeHtml } from '../../i18n.js';
import { renderDevelopmentPanel, handleDevelopment, refreshDevelopment } from './panel.js';

async function createWithAgents(action) {
  const dom = new JSDOM('<div data-development-form><input name="repository" value="fixture-repo"><input name="agentId" value="writer"><input name="reviewerId" value="reviewer"></div>');
  const previous = globalThis.document;
  try {
    globalThis.document = dom.window.document;
    await action('create');
  } finally {
    dom.window.close();
    if (previous) globalThis.document = previous;
    else delete globalThis.document;
  }
}

test('development panel displays real stages and exposes no automatic merge or install action', async () => {
  setLanguage('zh-CN');
  const context = { api: async () => ({ jobs: [{ id: 'dev_fixture', goal: '<script>bad</script>', status: 'blocked' }] }), render: () => {} };
  await refreshDevelopment(context);
  const html = renderDevelopmentPanel({ ...context, escapeHtml, profiles: [] });
  assert.match(html, /隔离开发/); assert.match(html, /&lt;script&gt;/); assert.ok(!html.includes('<script>'));
  assert.match(html, /data-action="development-create"/); assert.ok(!html.includes('data-action="development-merge"'));
});
test('double clicks cannot start duplicate development mutations', async () => {
  let requests = 0, finish;
  const response = new Promise(resolve => { finish = resolve; });
  const context = { api: async path => { if (path.endsWith('/start')) { requests++; await response; return {}; } return { jobs: [] }; }, render: () => {} };
  const first = handleDevelopment('development-start', { dataset: { id: 'dev_fixture' } }, context);
  const second = handleDevelopment('development-start', { dataset: { id: 'dev_fixture' } }, context);
  finish(); await Promise.all([first, second]); assert.equal(requests, 1);
});

test('comparison estimates count repetitions, refuse overspend, and leave ordinary jobs usable', async () => {
  const { previewComparison } = await import('./comparison.js');
  setLanguage('zh-CN');
  const limits = { tokensPerPair:180000, maxRepetitions:3, trialPairs:3, promotionTasks:12 };
  const draft = { nextGoal:'test', acceptance:'assert', totalTokens:'200000', repetitions:'1', minutes:'90' };
  const first = previewComparison(draft, limits);
  assert.equal(first.blocked, false);
  assert.match(first.message, /试跑/);
  assert.match(first.message, /180,000/);
  const over = previewComparison({...draft, repetitions:3}, limits);
  assert.ok(over.blocked);
  assert.match(over.message, /540,000/);
  assert.equal(previewComparison({...draft, totalTokens:540000, repetitions:3}, limits).blocked, false);
  assert.ok(previewComparison({...draft, totalTokens:540000, repetitions:4}, limits).blocked);
  assert.ok(previewComparison({...draft, acceptance:'   '}, limits).blocked);
  assert.ok(previewComparison(draft, null).blocked);
  assert.equal(previewComparison({...draft, acceptance:'', nextGoal:''}, null).blocked, false);
  assert.equal(previewComparison({...draft, totalTokens:210000, repetitions:2}, {...limits,tokensPerPair:100000}).blocked, false);
});

test('engineering success does not approve a trial or open native release controls', async () => {
  setLanguage('zh-CN');
  let revision = 1;
  const job = { id:'testjob', goal:'test', status:'awaiting_merge', headSha:'abc', tests:[], commands:[],
    iteration:{ role:'initial', generation:1, attempts:[], comparisonState:'recorded',
      assessment: {decision:'regression', wins:0, losses:1, bothPassed:1, bothFailed:0, invalid:1, distinctTasks:2, improvement:0.4, promotable:false, metric:'tokens'} } };
  const context = { escapeHtml, render:()=>{}, api:async path => {
    if (path.includes('/jobs?')) return {jobs:[{...job, revision}]};
    if (path.includes('/job?')) return {job:structuredClone({...job,revision}),diff:'code',runs:[]};
    if (path.includes('/releases?')) return {releases:[]};
    throw Error(path);
  }};
  await handleDevelopment('development-open',{dataset:{id:job.id}},context);
  let html = renderDevelopmentPanel(context);
  assert.match(html,/工程验证通过/);
  assert.match(html,/退步 1/);
  assert.match(html,/不可比较 1/);
  assert.ok(!html.includes('development-prepare-mac'));
  assert.ok(!html.includes('development-phones'));
  assert.match(html,/development-export/);
  revision++;
  job.iteration.assessment.decision = 'repair-observed';
  Object.assign(job.iteration.assessment, {wins:1,losses:0});
  await refreshDevelopment(context);
  html = renderDevelopmentPanel(context);
  assert.match(html,/新增通过 1/);
  assert.ok(!html.includes('development-prepare-mac'));
  revision++;
  delete job.iteration;
  await refreshDevelopment(context);
  html = renderDevelopmentPanel(context);
  assert.match(html,/development-prepare-mac/);
});

test('local signals have explicit opt in, require inspection before replacing drafts and attach only to a created job', async () => {
  setLanguage('zh-CN');
  const id = 'signal_example';
  const seen = [];
  const signals = {enabled:false,issues:[{id,kind:'image_plan_changed', status:'open', risk:'high', version:'<old>', count:2}],invalid:1};
  const job = { id:'dev_next', goal:'proposal', status:'created', revision:0,tests:[], commands:[] };
  const context = { escapeHtml, render(){}, async api(path,options) {
    const body = options?.body;
    seen.push({path,body});
    if(path.endsWith('/signals')) {
      if(body?.action === 'proposal') return {id,goal:'<test>new</test>',commands:[['node','check.js']]};
      if(body?.action === 'configure') signals.enabled=body.enabled;
      return structuredClone(signals);
    }
    if(path.endsWith('/create')) return job;
    if(path.includes('/jobs?')) return {jobs:[job]};
    if(path.includes('/job?')) return {job,diff:'',runs:[]};
    if(path.includes('/releases?')) return {releases:[]};
    throw Error(path);
  }};
  const action = op => handleDevelopment('development-'+op, {dataset:{issue:id}}, context);
  await action('signal-load');
  const html = () => renderDevelopmentPanel(context);
  assert.match(html(),/图片计划已变更/);
  assert.match(html(),/&lt;old&gt;/);
  await action('signal-scan');
  assert.equal(seen.length,1,'cannot scan unrelated traces without opting in');
  await action('signal-enable');
  assert.deepEqual(seen.at(-1).body,{action:'configure',enabled:true});
  await action('signal-propose');
  assert.match(html(),/&lt;test&gt;new/);
  assert.doesNotMatch(html(),/name="goal">&lt;test&gt;/);
  await action('signal-adopt');
  assert.match(html(),/name="goal">&lt;test&gt;/);
  assert.ok(!seen.some(item=>item.path.endsWith('/create')));
  await createWithAgents(action);
  const create=seen.find(item=>item.path.endsWith('/create'));
  assert.equal(create.body.issueId,id);
  assert.deepEqual(create.body.commands,[['node','check.js']]);
  assert.equal(create.body.iteration,null);
  assert.doesNotMatch(html(),/development-signal-adopt/);
});

test('transfer separates the ordinary draft, includes the original reference cost and binds a retained G1 only', async () => {
  setLanguage('zh-CN');
  const { previewTransfer, guideDefaults } = await import('./transfer.js');
  const { transferLimits, transferPlan } = await import('../../../src/development/transferPlan.js');
  const { iterationLimits } = await import('../../../src/development/iteration.js');
  const parentId='dev_a70c5b97-42c0-4799-8001-13b1f82d6d09';
  const policy = {...iterationLimits,transfer:transferLimits};
  const draft = {...guideDefaults,transferGoal:'test',transferTasks:'12',parentId};
  const jobs = [{id:parentId,promoted:true,generation:1}];
  const preview=()=>previewTransfer({draft,jobs,iterationLimits:policy});
  assert.ok(preview().blocked);
  assert.match(preview().message,/248,000/);
  draft.transferTokens='248000';
  assert.equal(preview().blocked,false);
  assert.equal(transferPlan(preview().iteration).predecessor,parentId);
  jobs[0].promoted=false;
  assert.ok(preview().blocked);
  jobs[0].promoted=true; jobs[0].generation=2;
  assert.ok(preview().blocked);
  draft.parentId='';
  assert.equal(preview().iteration.parentId,undefined);
  assert.equal(transferPlan(preview().iteration).generation,1);
  const job = { id:'transferJob', goal:'test', status:'created', revision:0, tests:[], commands:[] };
  const created = [];
  const context = { escapeHtml, render(){}, async api(path,options) {
    if(path.endsWith('/create')) {created.push(options.body); return job;}
    if(path.includes('/jobs?')) return {jobs,iterationLimits};
    if(path.includes('/job?')) return {job,diff:'',runs:[]};
    if(path.includes('/releases?')) return {releases:[]};
    throw Error(path);
  }};
  await refreshDevelopment(context);
  const regular = renderDevelopmentPanel(context).match(/name="goal">([^<]*)/)[1];
  const action = op => handleDevelopment('development-'+op,{dataset:{}},context);
  await action('transfer');
  const html = renderDevelopmentPanel(context);
  assert.match(html,/repairGuide\.js/);
  assert.match(html,/仅供试跑/);
  assert.doesNotMatch(html,/name="nextGoal"/);
  await createWithAgents(action);
  assert.equal(created.length,1);
  assert.deepEqual(created[0].commands,[['node','--check','src/development/repairGuide.js']]);
  assert.deepEqual(created[0].iteration,{mode:'transfer',objective:'quality',metric:'tokens',minutes:90,totalTokens:200000,tasks:1});
  assert.equal(created[0].issueId,undefined);
  await action('regular');
  assert.equal(renderDevelopmentPanel(context).match(/name="goal">([^<]*)/)[1],regular);
});

test('promotion decisions are version-bound, two-step and never replayed after refresh or retirement', async () => {
  setLanguage('zh-CN');
  const job = { id:'retained', goal:'test', status:'awaiting_merge', revision:1, headSha:'head',
    repository:'/sample/<repo>', branch:'test', commands:[], tests:[],
    iteration:{ mode:'transfer', generation:1, role:'initial', attempts:[], comparisonState:'recorded',
      assessment:{promotable:true,decision:'quality-improved'} } };
  const written = [];
  const context = {escapeHtml, render(){}, async api(path,options) {
    if(path.includes('/jobs?')) return {jobs:[job]};
    if(path.includes('/job?')) return {job:structuredClone(job),diff:'',runs:[]};
    if(path.includes('/releases?')) return {releases:[{target:'mac',phase:'interrupted',head:'head',key:'k',canRecover:true}]};
    const body = options.body;
    written.push(body);
    job.revision++;
    if(path.endsWith('/promote')) job.promotion={valid:true};
    if(path.endsWith('/retire')) job.promotion={valid:false,retiredAt:'date'};
    if(path.endsWith('/integrate')) {
      assert.equal(body.headSha,job.headSha);
      assert.equal(body.revision,job.revision-1);
      job.integration ||= {};
      if(body.operation==='merge') job.integration.merged=body.headSha;
      else job.integration.pushed=body.headSha;
    }
    return {};
  }};
  const click = op => handleDevelopment('development-decision-'+op,
    {dataset:{id:job.id,head:job.headSha,revision:String(job.revision)}},context);
  const html = () => renderDevelopmentPanel(context);
  await handleDevelopment('development-open',{dataset:{id:job.id}},context);
  assert.match(html(),/decision-promote/);
  assert.doesNotMatch(html(),/decision-merge/);
  await click('promote');
  assert.match(html(),/data-promotion-confirm/);
  assert.match(html(),/sample\/&lt;repo&gt;/);
  await refreshDevelopment(context);
  await click('confirm-promote');
  assert.equal(written.length,0);
  await click('promote');
  await click('confirm-promote');
  assert.equal(written.length,1);
  assert.match(html(),/decision-merge/);
  assert.doesNotMatch(html(),/decision-push/);
  await click('merge');
  await click('confirm-push');
  assert.equal(written.length,1);
  await click('merge');
  await click('confirm-merge');
  assert.equal(written[1].operation,'merge');
  assert.match(html(),/decision-push/);
  await click('push');
  await click('confirm-push');
  assert.equal(written[2].operation,'push');
  assert.doesNotMatch(html(),/decision-push/);
  await click('retire');
  await click('confirm-retire');
  assert.match(html(),/实验版本已停用/);
  assert.match(html(),/development-release-rollback/);
  assert.doesNotMatch(html(),/development-prepare-mac|development-release-resume|decision-promote/);
  await click('confirm-merge');
  assert.equal(written.length,4);
});

test('only a failed first-generation transfer may create one separate retry, never start it automatically', async () => {
  setLanguage('zh-CN');
  const parent = {id:'old',status:'awaiting_review',revision:7,headSha:'frozen',goal:'old',
    sensitiveFiles:[],commands:[],tests:[],iteration:{role:'initial',mode:'transfer',generation:1,
      attempts:[],comparisonState:'recorded',assessment:{decision:'regression',promotable:false}}};
  const child = {...parent,id:'child',goal:'fresh trial',headSha:null,revision:1,status:'created',
    iteration:{...parent.iteration,comparisonState:undefined,assessment:undefined,retryOf:parent.id}};
  const writes=[];
  let insufficient=true;
  const context = {escapeHtml,render(){},async api(path,options) {
    if(path.includes('/jobs?')) return {jobs:[parent,child]};
    if(path.includes('/job?')) return {job:structuredClone(path.includes('id=old')?parent:child),diff:'sample',runs:[]};
    if(path.includes('/releases?')) return {releases:[]};
    writes.push([path,options.body]);
    if(!path.endsWith('/retry')) throw Error(path);
    if(insufficient) throw Error('Insufficient remaining experiment budget');
    parent.iteration.retryId=child.id; parent.revision++;
    return child;
  }};
  const open=()=>handleDevelopment('development-open',{dataset:{id:parent.id}},context);
  const click=op=>handleDevelopment('development-decision-'+op,
    {dataset:{id:parent.id,head:parent.headSha,revision:String(parent.revision)}},context);
  const html=()=>renderDevelopmentPanel(context);
  await open();
  assert.match(html(),/按失败摘要再试/);
  assert.match(html(),/停用实验版本/);
  await click('retry');
  assert.match(html(),/确认另建试验/);
  assert.equal(writes.length,0);
  await click('confirm-retry');
  assert.match(html(),/剩余额度不足/);
  assert.equal(writes.length,1);
  insufficient=false;
  await click('retry');
  await Promise.all([click('confirm-retry'),click('confirm-retry')]);
  assert.deepEqual(writes,[['/api/development/retry',{id:'old',headSha:'frozen',revision:7}],
    ['/api/development/retry',{id:'old',headSha:'frozen',revision:7}]]);
  assert.match(html(),/fresh trial<\/h3>/);
  assert.doesNotMatch(html(),/decision-retry/);
  await open();
  assert.doesNotMatch(html(),/decision-retry/);
  delete parent.iteration.retryId;
  for(const extra of [{generation:2},{retryOf:'older'},{comparisonState:'running'},{assessment:{promotable:true}}]) {
    const saved=parent.iteration;
    parent.iteration={...saved,...extra};
    await open();
    assert.doesNotMatch(html(),/decision-retry/);
    parent.iteration=saved;
  }
  parent.promotion={retiredAt:'time'};
  await open();
  assert.doesNotMatch(html(),/decision-retry|development-approve/);
});

test('generated regression cases require a recorded recheck before approval, export or release',async()=>{
  setLanguage('zh-CN');
  const before={passed:false,total:12,failed:1};
  const job={id:'dev_contract',goal:'repair',headSha:'<candidate>',revision:1,status:'awaiting_merge',
    commands:[],tests:[],sensitiveFiles:[],regression:{caseId:'budget.A+B+A-A-',seed:0,before,status:'planned'}};
  const writes=[];
  const context={escapeHtml,render(){},async api(path,options){
    if (options) {writes.push([path,options.body]);return {};}
    if (path.includes('/jobs?')) return {jobs:[job]};
    if (path.includes('/job?')) return {job:structuredClone(job),diff:'sample',runs:[]};
    if (path.includes('/releases?')) return {releases:[]};
    throw Error(path);
  }};
  const action=op=>handleDevelopment('development-'+op,{dataset:{id:job.id}},context);
  const html=()=>renderDevelopmentPanel(context);
  for (const status of ['planned','unreproduced','reproduced','failed','passed','unknown']) {
    job.regression.status=status;
    job.regression.after={passed:false,total:12,failed:1};
    job.revision++;
    await action('open');
    assert.match(html(),/data-contract-regression/);
    assert.doesNotMatch(html(),/development-export|development-prepare-mac|development-phones|<candidate>/);
    await action('export'); await action('prepare-mac');
    job.status='awaiting_review';job.revision++;await action('open');
    assert.doesNotMatch(html(),/development-approve/);
    job.status='awaiting_merge';
  }
  assert.equal(writes.length,0);
  job.regression.status='passed';
  job.regression.after={passed:true,total:12,failed:0};
  job.revision++;
  await action('open');
  assert.match(html(),/回归通过/);
  assert.match(html(),/development-export/);
  assert.match(html(),/development-prepare-mac/);
});

test('a pending or invalid experiment never exposes promotion or integration controls',async()=>{
  const {promotionControls,releaseAllowed}=await import('./promotion.js');
  for(const status of [{pending:true},{inFlight:true},{invalid:true},{comparisonState:'interrupted'}]) {
    const job={id:'trial',headSha:'a',branch:'test',repository:'repo',status:'awaiting_merge',
      iteration:{mode:'transfer',comparisonState:'recorded',assessment:{promotable:true},...status}};
    const state={detail:{job}};
    assert.doesNotMatch(promotionControls(state),/decision-promote/);
    job.promotion={valid:true};
    assert.equal(releaseAllowed(job),false);
    assert.doesNotMatch(promotionControls(state),/decision-merge|decision-push/);
  }
});

test('independent comparison must be recorded before a transfer candidate can be reviewed',async()=>{
  const writes=[];
  const job={id:'transfer-evidence',goal:'change',status:'awaiting_review',revision:1,headSha:'frozen',tests:[],commands:[],sensitiveFiles:[],
    iteration:{mode:'transfer',role:'initial',attempts:[],assessment:{promotable:true,decision:'quality-improved'}}};
  const ctx={escapeHtml,render(){},async api(path,options){
    if(options)writes.push(path);
    if(path.includes('/jobs?'))return {jobs:[job]};
    if(path.includes('/job?'))return {job:structuredClone(job),diff:'actual patch',runs:[]};
    if(path.includes('/releases?'))return {releases:[]};
    return {};
  }};
  const action=op=>handleDevelopment('development-'+op,{dataset:{id:job.id,revision:String(job.revision),head:job.headSha}},ctx);
  for (const phase of [undefined,'interrupted','blocked','awaiting_review']) {
    job.iteration.comparisonState=phase;
    job.revision++;
    await action('open');
    assert.doesNotMatch(renderDevelopmentPanel(ctx),/development-approve/);
    await action('approve');
  }
  job.revision++;
  job.iteration.comparisonState='recorded';
  await action('open');
  assert.match(renderDevelopmentPanel(ctx),/development-approve/);
  assert.deepEqual(writes,[]);
});

test('incomplete contract observations do not publish stale success or automatically rerun',async()=>{
  const {runContracts}=await import('./contracts.js');
  const state={draft:{repository:'fixture',image:'local',contractSeed:'0'},contractResult:{report:'prior'}};
  let requests=0;
  await assert.rejects(runContracts(state,'scan',{dataset:{}},{render(){},async api(){
    requests++;
    throw Error('Incomplete independent observations');
  }}), /检查回执不完整/);
  assert.equal(requests,1);
  assert.equal(state.contractResult,null);
  assert.equal(state.checking,false);
});
