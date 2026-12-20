import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { candidateTools, authorizeDevelopmentProfiles, createDevelopmentAgents } from './agent.js';
import { recommendedCapabilities } from '../domain/agent/capabilities.js';
import { runSubAgent } from '../agents/subAgent.js';
import { currentRequestContext } from '../runtime/requestScope.js';

test('read-only reviewer has no command/write tool even when its normal profile permits them', async t => {
  const workspace = await mkdtemp(join(tmpdir(), 'melo-dev-agent-')); t.after(() => rm(workspace, { recursive: true, force: true }));
  await writeFile(join(workspace, 'source.txt'), 'original');
  let commands = 0, requests = 0;
  const agents = createDevelopmentAgents({ run: options => runSubAgent({ ...options, replyFn: async () => {
    requests++;
    assert.equal(currentRequestContext().capabilityScope.capabilities.writeFiles, false);
    assert.equal(currentRequestContext().capabilityScope.capabilities.runCommands, false);
    assert.deepEqual(options.extraTools.map(tool => tool.id), ['candidate_read']);
    return requests === 1 ? '<tool_call>{"name":"candidate_write","arguments":{"path":"source.txt","content":"attacked","expectedHash":"missing"}}</tool_call>' : '{"status":"completed","review":"revise","conclusion":"Write was refused"}';
  } }) });
  const profile = { id: 'reviewer', capabilities: recommendedCapabilities('reviewer') };
  const result = await agents.review({ job: { workspace, headSha: 'abc', goal: 'Inspect', reviewerId: 'reviewer', rules: [], tests: [] }, context: { home: join(workspace, 'home'), env: { ...process.env, MELO_FUNCTION_CALLING: 'legacy' }, reviewer: profile, config: { authMode: 'api-key', apiKey: 'fixture', baseUrl: 'https://example.test', model: 'fixture', toolCalling: 'legacy' } }, execute: async () => { commands++; } });
  assert.equal(result.verdict, 'revise'); assert.equal(commands, 0); assert.equal(await readFile(join(workspace, 'source.txt'), 'utf8'), 'original'); assert.ok(requests >= 2);
});
test('candidate writes require current content hash and reviewer cannot obtain write function', async t => {
  const workspace = await mkdtemp(join(tmpdir(), 'melo-dev-tools-')); t.after(() => rm(workspace, { recursive: true, force: true }));
  await writeFile(join(workspace, 'a.txt'), 'old');
  const tools = candidateTools({ workspace }, async () => {});
  const read = tools.find(tool => tool.id === 'candidate_read'), write = tools.find(tool => tool.id === 'candidate_write');
  const {toolEffect} = await import('../../shared/agent/toolEffects.js');
  const effects = Object.fromEntries(tools.map(tool => [tool.id, toolEffect(tool.id, {}, tool)]));
  assert.equal(effects.candidate_write,'write');
  assert.equal(effects.candidate_edit,'write');
  assert.equal(effects.candidate_read,'read');
  assert.notEqual(effects.candidate_command,'write');
  const hash = JSON.parse((await read.run({ path: 'a.txt' })).output).hash;
  await write.run({ path: 'a.txt', content: 'new', expectedHash: hash });
  await assert.rejects(write.run({ path: 'a.txt', content: 'lost edit', expectedHash: hash }), /changed/);
  assert.deepEqual(candidateTools({ workspace }, null, { readOnly: true }).map(tool => tool.id), ['candidate_read']);
});
test('legacy or disabled capabilities cannot start an isolated worker', () => {
  const job = { agentId: 'builder', reviewerId: 'reviewer' };
  const profiles = { builder: { id: 'builder', capabilities: recommendedCapabilities('builder') }, reviewer: { id: 'reviewer', capabilities: recommendedCapabilities('reviewer') } };
  assert.ok(authorizeDevelopmentProfiles(profiles, job));
  profiles.builder.capabilities = { ...profiles.builder.capabilities, runCommands: false };
  assert.throws(() => authorizeDevelopmentProfiles(profiles, job), /Implementation/);
  profiles.builder.capabilities = null;
  assert.throws(() => authorizeDevelopmentProfiles(profiles, job), /Implementation/);
});

test('a review approval requires controller-observed evidence and source reads', async t => {
  const workspace = await mkdtemp(join(tmpdir(), 'melo-dev-review-')); t.after(() => rm(workspace, { recursive: true, force: true }));
  await writeFile(join(workspace, 'source.txt'), 'candidate');
  const job = { workspace, headSha: 'abc', goal: 'Inspect', reviewerId: 'reviewer', rules: [], tests: [], changedFiles: ['source.txt'] };
  const context = { home: join(workspace, 'home'), env: { ...process.env }, reviewer: { id: 'reviewer', capabilities: recommendedCapabilities('reviewer') }, config: { model: 'fixture' } };
  const inspected = ['@evidence', 'source.txt'];
  for (const [paths, unfinished] of [[[], []], [['@evidence'], []], [inspected, []], [inspected, ['Regression test pending']]]) {
    const agents = createDevelopmentAgents({ run: async ({ extraTools }) => {
      for (const path of paths) await extraTools[0].run({ path });
      return { ok: true, output: JSON.stringify({ status: 'completed', review: 'approve', conclusion: 'Approved', evidence: ['claimed evidence'], unfinished }) };
    } });
    const result = await agents.review({ job, context });
    assert.equal(result.verdict, paths.length === 2 && !unfinished.length ? 'approve' : 'revise');
    assert.deepEqual(result.sourceReads, paths);
  }
});

test('baseline diagnosis is opt-in for ordinary implementations, never during trials or review', async t => {
  const {baselineDiagnoser} = await import('./diagnose.js');
  const {capabilityRequirementAllowed} = await import('../domain/agent/capabilities.js');
  const git={privateGit:async()=>''};
  assert.equal(await baselineDiagnoser({job:{baseSha:'base'},git}),null);
  assert.equal(await baselineDiagnoser({job:{iteration:{role:'initial'}}}),null);
  const diagnose=async()=>({untrustedAdvice:'suggestion'});
  const offered=(job,options)=>candidateTools(job,null,options).find(x=>x.id==='candidate_diagnose');
  assert.equal(offered({},{}),undefined);
  assert.equal(offered({iteration:{role:'control'}},{diagnose}),undefined);
  assert.equal(offered({},{diagnose,readOnly:true}),undefined);
  const tool=offered({},{diagnose});
  for(const readFiles of [false,true]) for(const runCommands of [false,true]) {
    assert.equal(capabilityRequirementAllowed(tool.capability,{readFiles,runCommands}),readFiles&&runCommands);
  }
  const home=await mkdtemp(join(tmpdir(),'melo-guide-home-'));
  t.after(()=>rm(home,{recursive:true,force:true}));
  const context={home,env:{},config:{model:'fixture'},builder:{id:'builder',capabilities:recommendedCapabilities('builder')}};
  let used=0;
  const agents=createDevelopmentAgents({run:async({task,extraTools,allowedToolIds})=>{
    assert.match(task,/candidate_diagnose/);
    assert.ok(allowedToolIds.includes(tool.id));
    const result=await extraTools.find(x=>x.id===tool.id).run({path:'file.txt'});
    assert.equal(JSON.parse(result.output).untrustedAdvice,'suggestion');
    used++;
    return {ok:true};
  }});
  await agents.implement({context,job:{goal:'repair',rules:[],commands:[]},diagnose});
  assert.equal(used,1);
});

test('diagnostics run only the committed guide in isolation; revoked and invalid requests never dispatch', async t=>{
  const {baselineDiagnoser}=await import('./diagnose.js');
  const {guidePath}=await import('./transferPlan.js');
  const {createGit}=await import('./git.js');
  const {digest}=await import('./runner.js');
  const {randomUUID}=await import('node:crypto');
  const {mkdir, readdir}=await import('node:fs/promises');
  const root=await mkdtemp(join(tmpdir(),'melo-diagnose-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const workspace=join(root,'candidate'), repository=join(root,'base'), git=createGit(process.env);
  await mkdir(join(repository,'src/development'),{recursive:true});
  const original='export function guide() { throw Error("must not execute on host"); }\n';
  await writeFile(join(repository,guidePath),original);
  await git.invoke(['init','-q'],repository);
  await git.invoke(['add','--',guidePath],repository);
  await git.invoke(['commit','-m','fixture'],repository);
  const baseSha=await git.invoke(['rev-parse','HEAD'],repository);
  const job={baseSha,workspace,gitDir:join(root,'private'),repository,goal:'Check code'};
  await git.checkout(job);
  await writeFile(join(workspace,guidePath),'throw Error("wrong revision")');
  await writeFile(join(workspace,'private.js'),'a'.repeat(16000));
  await mkdir(join(root,'runs'));
  let checks=0, dispatches=0, saves=0, reply='"test advice"', revokedAt=2;
  const controller=new AbortController();
  const diagnose=await baselineDiagnoser({job,git,signal:controller.signal,
    authorize: async current=>{assert.equal(current,job); if(++checks===revokedAt)throw Error('revoked');},
    save:async()=>{ saves++; },
    execute:async(argv,options)=>{
      dispatches++;
      assert.equal(options.collectChanges,false);
      assert.ok(options.timeoutMs<=15000);
      assert.equal(options.gitDir,null);
      assert.notEqual(options.workspace,job.workspace);
      assert.deepEqual(await readdir(options.workspace),[]);
      assert.deepEqual(Object.keys(options.input).sort(),['driver','goal','path','source']);
      assert.equal(options.input.source,'a'.repeat(12000));
      assert.equal(Buffer.from(options.input.driver,'base64').toString(),original);
      assert.ok(!argv.join(' ').includes('private.js'));
      assert.ok(!argv.join(' ').includes(original));
      const id=randomUUID();
      await writeFile(join(root,'runs',id+'.log'),reply);
      return {id,status:'passed',exitCode:0,logHash:digest(reply)};
    }});
  await assert.rejects(diagnose('private.js'),/revoked/);
  for(const path of ['@evidence','../other','/etc/test','src/development','bad\npath']) await assert.rejects(diagnose(path));
  assert.equal(dispatches,0);
  const log=[];
  const tool=candidateTools(job,null,{diagnose,activity:async label=>log.push(label)}).find(x=>x.id==='candidate_diagnose');
  for(let i=0;i<2;i++){
    const out=await tool.run({path:'private.js'});
    assert.deepEqual(JSON.parse(out.output),{untrustedAdvice:'test advice',sourceTruncated:true});
  }
  assert.deepEqual([...new Set(log)],['candidate_diagnose']);
  assert.deepEqual(job.guideUsage,{hash:digest(original),count:2});
  reply=JSON.stringify('a'.repeat(801));
  await assert.rejects(diagnose('private.js'),/Invalid diagnostic/);
  controller.abort();
  await assert.rejects(diagnose('private.js'),{name:'AbortError'});
  assert.equal(dispatches,3);
  assert.equal(saves,2);
  assert.equal((await readdir(root)).some(name=>name.startsWith('diagnosis-')),false);
});

test('development tools recheck live authority after the activity wait, including reviewer reads', async () => {
  const profile = {id:'builder',capabilities:recommendedCapabilities('builder')};
  for (const id of ['candidate_read','candidate_write','candidate_edit','candidate_command','candidate_diagnose','candidate_simulator','review']) {
    let granted=true, effects=0;
    const job={goal:'fixture',rules:[],commands:[]};
    const context={home:tmpdir(),env:{},config:{model:'fixture'},builder:profile,reviewer:profile,
      authorize:async current=>{assert.equal(current,job); if(!granted)throw Error('revoked');}};
    const attempt=async()=>{effects++;return {content:'fixture'};};
    const agents=createDevelopmentAgents({run:async({extraTools})=>{
      const tool=extraTools.find(t=>t.id===(id==='review'?'candidate_read':id));
      assert.ok(tool);
      return tool.run({path:'fixture',argv:['node'],action:'inspect'});
    }});
    const options={job,context,fileOperation:attempt,execute:attempt,simulate:attempt,diagnose:attempt,
      activity:async(_,phase)=>{if(phase==='running')granted=false;}};
    await assert.rejects(id==='review'?agents.review(options):agents.implement(options),/revoked/,id);
    assert.equal(effects,0,id);
  }
});

test('each builder and reviewer model call checks revocation and cancellation after the previous reply',async()=>{
  const profile={id:'builder',capabilities:recommendedCapabilities('builder')};
  for(const role of ['implement','review'])for(const stop of ['revoke','cancel']) {
    const controller=new AbortController();
    const job={goal:'fixture',rules:[],commands:[]};
    let sent=0, checks=0;
    const context={home:tmpdir(),env:{},config:{model:'fixture'},builder:profile,reviewer:profile,
      authorize:async current=>{
        assert.equal(current,job);
        checks++;
        if (!sent) return;
        if (stop==='revoke') throw Error('revoked');
        controller.abort(Error('cancelled'));
      }};
    const agents=createDevelopmentAgents({reply:async()=>{sent++;return 'received';},run:async({replyFn})=>{
      assert.equal(await replyFn({}), 'received');
      await replyFn({});
      throw Error('unauthorized second request');
    }});
    await assert.rejects(agents[role]({job,context,signal:controller.signal}),/revoked|cancelled/);
    assert.equal(sent,1);
    assert.equal(checks,2);
  }
});

test('a cancelled tool cannot use a completed authority refresh to start a write',async()=>{
  const controller=new AbortController();
  let writes=0;
  const tools=candidateTools({},null,{authorize:async()=>controller.abort(),fileOperation:async()=>writes++});
  await assert.rejects(tools.find(t=>t.id==='candidate_write').run({path:'x'},{signal:controller.signal}),{name:'AbortError'});
  assert.equal(writes,0);
});
