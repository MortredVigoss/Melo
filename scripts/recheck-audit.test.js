import test from 'node:test';
import assert from 'node:assert/strict';
import { inventory, validate } from './recheck-audit.mjs';
import { discoverRunnableTests } from './test-discovery.js';

test('the original range and all 18 regression groups remain independently checkable', async()=>{
  const {groups,rows,start,end}=inventory();
  assert.match(start,/^[a-f0-9]{40}$/);
  assert.match(end,/^[a-f0-9]{40}$/);
  assert.equal(new Set(rows.map(r=>r.file)).size,963);
  assert.equal(rows.length,963);
  for(const [key,total] of [['added',75208],['removed',40862]])
    assert.equal(rows.reduce((n,r)=>n+(Number(r[key])||0),0),total);
  const {files}=await discoverRunnableTests();
  validate(groups,files);
  assert.throws(()=>validate(groups.slice(1),files),/18/);
  assert.throws(()=>validate(groups,files.filter(p=>p!==groups[0].tests[0])),/R01/);
});
