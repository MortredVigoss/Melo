import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { minimize, measure } from './harness.js';
import { validSchedule, budgetCases } from './fixtures.js';
import { checkPermissions } from './properties.js';

test('a trivially restrictive implementation cannot pass the permissions oracle',()=>{
  const report=checkPermissions((a)=>Object.fromEntries(Object.keys(a).map(k=>[k,true])));
  assert.equal(report.checked,262144);
  assert.equal(report.failed,227152);
});
test('seeded schedules are deterministic, valid and cover independent receipt permutations',()=>{
  const cases=[...budgetCases(720)];
  assert.deepEqual(cases,[...budgetCases(720)]);
  assert.notDeepEqual(cases,[...budgetCases(721)]);
  assert.equal(cases.length,90);
  assert.ok(cases.every(c=>validSchedule(c.events)));
  assert.equal(new Set(cases.map(c=>c.id)).size,cases.length);
});
test('reduction preserves causal admission and the same failing property',()=>{
  const check=steps=>steps.filter(s=>s==='A-').length>1 ? {rule:'double'} : null;
  const events=['B+','A+','B-','A-','C+','A-','C-'];
  assert.deepEqual(minimize(events,check,validSchedule),['A+','A-','A-']);
  const run=measure(42);
  run.trace('broken',events,check,validSchedule,'repeated');
  assert.deepEqual(run.report().results[0].minimal,['A+','A-','A-']);
  assert.throws(()=>measure(42,'missing').report(),/No matching/);
});
test('contract gate verifies the checkout and can replay one deterministic case', {timeout:60000},()=>{
  const call=(...args)=>{
    const result=spawnSync(process.execPath,[fileURLToPath(new URL('../verify-contracts.js',import.meta.url)),'--json',...args],
      {encoding:'utf8',timeout:50000});
    assert.equal(result.status,0,result.stderr+' '+result.stdout.slice(-1800));
    return JSON.parse(result.stdout);
  };
  const all=call();
  assert.equal(all.passed,true);
  assert.equal(all.results.length,177);
  assert.equal(new Set(all.results.map(row=>row.id)).size,177);
  assert.equal(all.groups.finite.passed,2);
  assert.equal(all.groups['budget-normal'].passed,6);
  assert.equal(all.groups['budget-duplicate'].passed,20);
  assert.equal(all.groups['generated-normal'].passed,32);
  assert.equal(all.groups['generated-duplicate'].passed,32);
  assert.equal(all.groups.usage.passed,1);
  assert.equal(all.groups.recovery.passed,1);
  assert.equal(all.results.find(r=>r.id==='permissions').checked,262144);
  assert.equal(all.results.find(r=>r.id==='lifecycle').planned,4096);
  assert.equal(all.groups.image.passed,8);
  assert.equal(all.groups.approval.passed,4);
  assert.equal(all.groups.operation.passed,7);
  assert.equal(all.groups.restart.passed,8);
  assert.equal(all.groups.completion.passed,5);
  assert.equal(all.groups.files.passed,23);
  assert.equal(all.groups.protocol.passed,28);
  assert.equal(all.results.find(r=>r.id==='recovery.decisions').checked,2744);
  const id='generated.37';
  assert.deepEqual(call('--replay',id).results,[all.results.find(r=>r.id===id)]);
});
