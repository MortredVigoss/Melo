import test from 'node:test';
import assert from 'node:assert/strict';
import {connectionDiagnosis} from './connectionDiagnosis.js';
test('local budget refusal is distinct from provider quota and network failure',()=>{
 assert.equal(connectionDiagnosis({code:'BUDGET_EXCEEDED',message:'day cost budget reached'}).code,'local_budget');
 assert.equal(connectionDiagnosis(new Error('insufficient quota')).code,'quota');
 assert.equal(connectionDiagnosis(new Error('connection lost')).code,'connection');
});
