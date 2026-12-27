import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { observe } from './contractObserver.js';
import { generateRegressions, judgeRegressions } from './regression.js';
import { evaluate } from '../../shared/agent/index.js';
import { requestAllowsTool } from '../../shared/agent/retrieval/requestPolicy.js';
import { amendmentLimits } from '../../shared/agent/interpretation/limits.js';
import { parseInterpretation, imageBatchChange } from '../../shared/agent/interpretation/parse.js';

const core = { evaluate, requestAllowsTool, amendmentLimits, parseInterpretation, imageBatchChange };
test('seeded cases cover independent controls and record the first failing prefix',()=>{
  const suite=generateRegressions(0);
  assert.equal(suite.length,61);
  assert.deepEqual(suite,generateRegressions(0));
  assert.notDeepEqual(suite,generateRegressions(1));
  for(const seed of [-1,1.1,'0',2**32]) assert.throws(()=>generateRegressions(seed));
  const actual=suite.map(row=>observe(core,row.input));
  assert.equal(judgeRegressions(suite,actual).passed,true);
  assert.throws(()=>judgeRegressions(suite,actual.slice(1)),/Incomplete/);
  const index=suite.findIndex(x=>x.id==='budget.duplicate.0');
  actual[index][3][2]++;
  const bad=judgeRegressions(suite,actual);
  assert.equal(bad.failed,1);
  assert.deepEqual(bad.failures[0].minimal,['reserve-A','reserve-B','settle-A','settle-A']);
});


test('seeded regression probes expose both refusal of valid work and unexpected dispatch',()=>{
  const cases=generateRegressions(1234).filter(row=>row.input.op==='turnAccess');
  assert.equal(cases.length,19);
  for (const allowed of [true,false]) {
    const fake={...core,requestAllowsTool:()=>allowed};
    const report=judgeRegressions(cases,cases.map(row=>observe(fake,row.input)));
    assert.ok(report.failures.some(row=>row.id.startsWith('access.')));
    assert.ok(report.failures.some(row=>row.id.startsWith('image.')));
  }
  const blind={...core,imageBatchChange:()=>null};
  const report=judgeRegressions(cases,cases.map(row=>observe(blind,row.input)));
  assert.deepEqual(report.failures.map(row=>row.id),['image.regroup']);
});

test('the independent gate never changes the 177-case baseline and can print one reproducible sample',()=>{
  const seed=7341;
  const run=(...args)=>{
    const result=spawnSync(process.execPath,[fileURLToPath(new URL('../verify-contracts.js',import.meta.url)),
      '--json','--regressions','--seed',String(seed),...args],{encoding:'utf8',timeout:20000});
    assert.equal(result.status,0,result.stderr+' '+result.stdout.slice(-900));
    return JSON.parse(result.stdout);
  };
  const report=run();
  assert.equal(report.seed,seed);
  assert.equal(report.results.length,61);
  assert.equal(report.passed,true);
  const id='effect.file_edit.replace';
  const [row]=run('--replay',id).results;
  const sample=generateRegressions(seed).find(row=>row.id===id);
  assert.deepEqual(row.input,sample.input);
  assert.deepEqual(row.expected,sample.expected);
  assert.deepEqual(row.actual,sample.expected);
});
