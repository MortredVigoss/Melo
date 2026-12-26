import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../shared/agent/index.js';
import { checkExecution, verifyExecution } from './verify-execution-contracts.mjs';

test('execution contract matches independent expectations on source and both shipped cores', () => {
  const reports=Object.entries(verifyExecution());
  assert.equal(reports.length,3);
  for (const [name,report] of reports) {
    assert.deepEqual(report.errors,[],name);
    assert.ok(report.passed>=138);
  }
});

test('a broken resolver that allows repeated dispatches cannot pass the contract', () => {
  const {counts}=checkExecution(input=>input.action==='admit' ? {ok:true,value:{decision:'start'}} : evaluate(input));
  assert.equal(counts.admission.failed,24);
  assert.equal(counts.claims.failed,0);
});
