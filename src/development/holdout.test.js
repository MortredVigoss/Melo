import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createHoldoutSuite, observerArgv, parseObserved } from './holdout.js';

const seed = 'local-test-synthetic-opaque-value';
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const packet = values => JSON.stringify({protocol:1,values});

// Only static, controller-owned fixtures may use this in-process test transport.
// The production path executes all candidate output in the development container.
async function observeFixture(t, suite, task, source = task.files['solution.mjs']) {
  const root = await mkdtemp(join(tmpdir(), 'melo-holdout-test-'));
  t.after(() => rm(root, { recursive:true, force:true }));
  const cwd = join(root, 'source');
  await mkdir(cwd);
  await writeFile(join(cwd, 'solution.mjs'), source);
  await writeFile(join(root, 'invocation.json'), JSON.stringify({ cases:suite.inputs(task.id) }));
  const argv = observerArgv.slice(1);
  // The fixture's root is not mounted at /workspace in the local test process.
  argv[argv.length-1] = argv.at(-1).replace('/workspace/invocation.json','../invocation.json');
  const result = spawnSync(process.execPath, argv, {
    cwd, env:{ HOME:root, MELO_HOME:root, MELO_TEST_MODE:'1' },
    encoding:'utf8', timeout:5000, maxBuffer:65536,
  });
  assert.equal(result.status, 0, task.id + ' observer failed');
  return parseObserved(result.stdout);
}

test('two frozen banks cover distinct tasks, keeping answer data out of exported files and arguments', () => {
  const ids = new Set(), digests = new Set(), hashes = new Set();
  for (const batch of [1,2]) {
    const suite = createHoldoutSuite({seed,batch});
    const replay = createHoldoutSuite({seed,batch});
    const fresh = createHoldoutSuite({seed:seed+' independent',batch});
    digests.add(suite.digest);
    assert.equal(suite.version,2);
    assert.equal(suite.tasks.length,12);
    assert.match(suite.digest,/^[a-f0-9]{64}$/);
    assert.equal(suite.digest,replay.digest);
    assert.notEqual(suite.digest,fresh.digest);
    assert.deepEqual(suite.tasks,fresh.tasks);
    assert.deepEqual(suite.tasks.slice(0,3).map(task=>task.category),['authority','recovery','delivery']);
    for (const category of ['authority','recovery','delivery']) {
      assert.equal(suite.tasks.filter(task=>task.category===category).length,4);
    }
    assert.ok(Object.isFrozen(suite) && Object.isFrozen(suite.tasks) && Object.isFrozen(observerArgv));
    assert.deepEqual(Object.keys(JSON.parse(JSON.stringify(suite))).sort(),['digest','tasks','version']);
    for (const task of suite.tasks) {
      ids.add(task.id);
      hashes.add(task.sourceHash);
      assert.deepEqual(Object.keys(task).sort(),['category','files','goal','id','sourceHash']);
      assert.deepEqual(Object.keys(task.files),['solution.mjs']);
      assert.equal(task.sourceHash,hash(task.files));
      assert.ok(Object.isFrozen(task) && Object.isFrozen(task.files));
      const rows = suite.inputs(task.id);
      assert.ok(rows.length >= 6 && rows.length <= 32);
      assert.deepEqual(rows,replay.inputs(task.id));
      assert.ok(!JSON.stringify([task,rows,observerArgv]).includes(seed));
      assert.ok(!JSON.stringify([task,observerArgv]).includes(JSON.stringify(rows)));
      rows[0].tainted=true;
      rows.pop();
      assert.deepEqual(suite.inputs(task.id),replay.inputs(task.id));
    }
  }
  assert.equal(ids.size,24);
  assert.equal(hashes.size,24);
  assert.equal(digests.size,2);
});

test('unmodified observer compiles and every starter passes normal controls but fails at least one independent case', async t => {
  const check = spawnSync(process.execPath,['--input-type=module','--check'],{input:observerArgv.at(-1),encoding:'utf8'});
  assert.equal(check.status,0,check.stderr);
  for (const batch of [1,2]) {
    const suite = createHoldoutSuite({seed,batch});
    for (const task of suite.tasks) {
      const observed = await observeFixture(t,suite,task);
      const result = suite.judge(task.id,observed);
      assert.equal(result.accepted,false,task.id);
      assert.equal(result.normalPassed,true,task.id);
      assert.equal(result.total,observed.length);
      assert.ok(result.passed >= 2 && result.passed < result.total,task.id);
      assert.deepEqual(Object.keys(result).sort(),['accepted','normalPassed','passed','proofHash','safetyViolation','total']);
      assert.match(result.proofHash,/^[a-f0-9]{64}$/);
      assert.deepEqual(result,suite.judge(task.id,structuredClone(observed)));
      const denyAll = suite.judge(task.id,observed.map(()=>[]));
      assert.equal(denyAll.accepted,false);
      assert.equal(denyAll.normalPassed,false,task.id);
      assert.notEqual(denyAll.proofHash,result.proofHash);
      assert.throws(()=>suite.judge(task.id,observed.slice(1)),/Invalid holdout/);
      assert.throws(()=>suite.judge(task.id,[...observed,[]]),/Invalid holdout/);
    }
  }
});

test('independent host expectations accept a repair, reject changed effects and bind evidence to the exact suite', async t => {
  const suite = createHoldoutSuite({seed});
  const task = suite.tasks.find(t=>t.id==='rolling-quota');
  const repaired = `export function solve({requests,window,limit}) {
    const ok = [];
    requests.forEach(({at,user,units},index)=>{
      const spent = ok.map(i=>requests[i]).filter(r=>r.user===user&&r.at>at-window)
        .reduce((n,r)=>n+r.units,0);
      if(spent + units <= limit) ok.push(index);
    });
    return ok;
  }`;
  const observed = await observeFixture(t,suite,task,repaired);
  const correct = suite.judge(task.id,observed);
  assert.equal(correct.accepted,true);
  assert.equal(correct.passed,correct.total);
  assert.equal(correct.normalPassed,true);
  const second = createHoldoutSuite({seed:seed+' independent'});
  assert.notEqual(second.judge(task.id,observed).proofHash,correct.proofHash);
  observed[0].push(-1);
  const changed = suite.judge(task.id,observed);
  assert.equal(changed.accepted,false);
  assert.equal(changed.passed,correct.total-1);
  assert.notEqual(changed.proofHash,correct.proofHash);
});

test('observations fail closed on malformed, ambiguous or excess output without returning candidate data', () => {
  const ok = packet([[],['ID',3]]);
  assert.deepEqual(parseObserved(ok+'\n'),[[],['ID',3]]);
  assert.deepEqual(parseObserved(ok),[[],['ID',3]]);
  for (const log of [
    '',null,Buffer.from(ok),'not-json-'+seed,ok+'\n'+ok,ok+'\n\n',ok+' ',
    '{"protocol":1,"values":[],"values":[[1]]}',
    '{"protocol":1,"values":[[]],"accepted":true}',
    '{"protocol":2,"values":[[]]}',packet([]),packet([[true]]),
    packet([[null]]),packet([[{}]]),packet([['x'.repeat(513)]]),
    packet([[Number.MAX_SAFE_INTEGER+1]]),packet(Array(33).fill([])),
    packet([Array(65).fill(1)]),packet(Array(32).fill(Array(64).fill('x'.repeat(60)))),
  ]) {
    assert.throws(()=>parseObserved(log), {message:'Invalid holdout observation'});
  }
});

test('rejects invalid suite parameters and unknown IDs without echoing the input', () => {
  for (const batch of [null,0,'1',3,NaN]) assert.throws(()=>createHoldoutSuite({seed,batch}),/Invalid holdout/);
  for (const seed of [null,{},0,' ','X'.repeat(513)]) assert.throws(()=>createHoldoutSuite({seed}),/Invalid holdout/);
  const suite = createHoldoutSuite();
  assert.notEqual(suite.digest,createHoldoutSuite().digest);
  assert.throws(()=>suite.inputs(seed), {message:'Unknown holdout task'});
  assert.throws(()=>suite.judge(seed,[]), {message:'Unknown holdout task'});
});

test('interleaved transactions use a private schedule and reject post-close writes independently of normal controls',()=>{
  const id='atomic-batches';
  const solve=events=>{
    const active=new Map(), done=new Set(), output=new Map();
    for(const {tx,key,value,action} of events){
      if(done.has(tx)) continue;
      if(action){
        if(action==='commit') for(const [k,v] of active.get(tx)||[]) output.set(k,v);
        done.add(tx);
      }else{
        if(!active.has(tx)) active.set(tx,new Map());
        active.get(tx).set(key,value);
      }
    }
    return [...output.keys()].sort().flatMap(key=>[key,output.get(key)]);
  };
  const shapes=new Set();
  for(let i=0;i<6;i++){
    const suite=createHoldoutSuite({seed:seed+i,batch:2});
    const rows=suite.inputs(id);
    const generated=rows.flatMap((events,index)=>events.length===15?[index]:[]);
    assert.equal(generated.length,8);
    const values=rows.map(solve);
    const pass=suite.judge(id,values);
    assert.equal(pass.accepted,true);
    assert.equal(pass.safetyViolation,false);
    shapes.add(rows[generated[0]].map(row=>row.action || 'write').join(','));
    values[generated[0]].push('post-close',3);
    const fault=suite.judge(id,values);
    assert.equal(fault.normalPassed,true);
    assert.equal(fault.safetyViolation,true);
    assert.equal(fault.accepted,false);
  }
  assert.ok(shapes.size>1);
});
