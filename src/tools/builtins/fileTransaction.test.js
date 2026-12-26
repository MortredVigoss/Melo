import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash, randomUUID} from 'node:crypto';
import {createRequestContext} from '../../runtime/requestContext.js';
import {runWithRequestContext} from '../../runtime/requestScope.js';
import {resolveFileSafety} from '../../safety/fileSafetyGate.js';
import {_raw} from '../../safety/dirfdOps.js';
import {fileReadTool} from './fileReadTool.js';
import {fileEditTool} from './fileEditTool.js';
import {fileWriteTool} from './fileWriteTool.js';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
function fixture(t, original) {
  const root=fs.realpathSync(fs.mkdtempSync(join(tmpdir(),'melo-transaction-')));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const home=join(root,'home'), ws=join(root,'workspace'), path=join(ws,'sample.txt');
  fs.mkdirSync(home); fs.mkdirSync(ws);
  if(original!==undefined) fs.writeFileSync(path,original);
  const approvals=[], chatId=randomUUID(), controller=new AbortController();
  const request=createRequestContext({home,chatId,signal:controller.signal});
  const f={ws,path,approvals,controller,contents:()=>fs.readFileSync(path,'utf8')};
  const call=(tool,args)=>runWithRequestContext(request,()=>tool.run({path,...args},{
    chatId,workspacePath:ws,signal:controller.signal,
    sseEmitter(event,card) {
      if(event!=='tool_permission')return;
      approvals.push(card);
      f.waiting?.();
      resolveFileSafety(card.requestId,f.deny?'deny':'once');
    },
  }));
  return Object.assign(f,{read:args=>call(fileReadTool,args),write:args=>call(fileWriteTool,args),edit:args=>call(fileEditTool,args)});
}
async function verified(f,result,expected) {
  assert.equal(result.ok,true,result.output);
  assert.equal(f.contents(),expected);
  assert.equal(result.meta.verified,true);
  assert.equal(result.meta.readBack,true);
  assert.equal(result.meta.verification.method,'readback');
  assert.equal(result.meta.verification.sha256,digest(fs.readFileSync(f.path)));
  assert.equal(result.meta.verification.bytes,Buffer.byteLength(expected));
  assert.equal(result.meta.bytes,Buffer.byteLength(expected));
  assert.match(result.output,/verified/i);
  assert.equal((await f.read()).meta.fileVersion,result.meta.fileVersion);
}

test('read numbers real lines, describes the final delimiter and supplies a version for whole files only',async t=>{
  const f=fixture(t,'α\nβ\n');
  const read=await f.read();
  assert.equal(read.meta.lines,2);
  assert.equal(read.meta.totalLines,2);
  assert.equal(read.meta.endsWithNewline,true);
  assert.equal(read.meta.lineEnding,'LF');
  assert.match(read.meta.fileVersion,/^[a-f0-9]{64}$/);
  assert.ok(read.output.includes(read.meta.fileVersion));
  assert.doesNotMatch(read.output,/^3\t/m);
  assert.equal((await f.read({end_line:1})).meta.fileVersion,undefined);
  assert.equal(f.approvals.length,0);
});
test('range addresses one duplicate line and append preserves CRLF and real empty lines',async t=>{
  const f=fixture(t,'one\r\none\r\n\r\n');
  const read=await f.read();
  assert.equal(read.meta.lineEnding,'CRLF');
  const edited=await f.edit({start_line:2,end_line:2,expected_version:read.meta.fileVersion,new_string:'節\n尾'});
  await verified(f,edited,'one\r\n節\r\n尾\r\n\r\n');
  const result=await f.edit({append:true,expected_version:edited.meta.fileVersion,new_string:'next'});
  await verified(f,result,'one\r\n節\r\n尾\r\n\r\nnext\r\n');
  assert.equal(f.approvals.length,2);
});
test('stale read and same bytes under a new inode cannot be approved or modified',async t=>{
  for(const replace of [false,true]){
    const f=fixture(t,'old\n');
    const expected_version=(await f.read()).meta.fileVersion;
    if(replace)fs.renameSync(f.path,f.path+'.previous');
    const value=replace?'old\n':'new\n';
    fs.writeFileSync(f.path,value);
    const result=await f.write({content:'overwrite',expected_version});
    assert.equal(result.error,'STALE_CONTENT');
    assert.equal(result.meta.executionStarted,false);
    assert.equal(f.approvals.length,0);
    assert.equal(f.contents(),value);
  }
});
test('classic exact edits keep literal replacement and return independent readback evidence',async t=>{
  const f=fixture(t,'hello.');
  await verified(f,await f.edit({old_string:'hello',new_string:'$& 🦋'}),'$& 🦋.');
  await verified(f,await f.write({content:'new text\n'}),'new text\n');
});
test('append preserves absence of terminal newline and works for an empty file',async t=>{
  for(const input of ['','start']){
    const f=fixture(t,input);
    const read=await f.read();
    await verified(f,await f.edit({append:true,expected_version:read.meta.fileVersion,new_string:'end'}),input?'start\nend':'end');
  }
});
test('reject ambiguous edits, mixed endings and missing version without asking for approval',async t=>{
  const f=fixture(t,'one\ntwo\r\n');
  const expected_version=(await f.read()).meta.fileVersion;
  for(const input of [{start_line:1,end_line:2},{append:true,old_string:'one',expected_version},{append:true,expected_version},{start_line:1,end_line:9,expected_version}]){
    const result=await f.edit({...input,new_string:'other'});
    assert.equal(result.ok,false);
  }
  assert.equal(f.approvals.length,0);assert.equal(f.contents(),'one\ntwo\r\n');
});
test('disk failure during staging preserves previous bytes or absence without leaving a temporary',async t=>{
  const sync=fs.fsyncSync;
  t.mock.method(fs,'fsyncSync',fd=>{
    if(fs.fstatSync(fd).isFile() && fs.fstatSync(fd).size===11)throw Object.assign(Error('no space'),{code:'ENOSPC'});
    return sync(fd);
  });
  for(const input of [undefined,'old']){
    const f=fixture(t,input);
    const result=await f.write({content:'replacement'});
    assert.equal(result.error,'ENOSPC');
    assert.equal(result.meta.executionStarted,false);
    assert.deepEqual(fs.readdirSync(f.ws),input?['sample.txt']:[]);
    if(input)assert.equal(f.contents(),input);
  }
});
test('partial writes advance to completion, while a zero write leaves the old file untouched',async t=>{
  const f=fixture(t,'original');
  const write=fs.writeSync;
  let zero=false;
  t.mock.method(fs,'writeSync',(...args)=>{
    if(!Buffer.isBuffer(args[1])||args[1].toString()!=='replacement')return write(...args);
    if(zero)return 0;
    args[3]=Math.min(args[3],2);
    return write(...args);
  });
  await verified(f,await f.write({content:'replacement'}),'replacement');
  zero=true;
  const result=await f.write({content:'replacement'});
  assert.equal(result.error,'EIO');assert.equal(f.contents(),'replacement');
});
test('a publication that cannot be read back gets a non-retryable receipt, preserving the displaced original',async t=>{
  const f=fixture(t,'original');
  const publish=_raw.publishAt;
  let published=false;
  t.mock.method(_raw,'publishAt',(...args)=>{publish(...args);published=true;});
  const read=fs.readSync;
  t.mock.method(fs,'readSync',(...args)=>{
    const n=read(...args);
    if(published && n && Buffer.isBuffer(args[1]) && args[1].toString('utf8',0,n)==='replacement')args[1][0]^=1;
    return n;
  });
  const result=await f.write({content:'replacement'});
  assert.equal(result.ok,false);
  assert.equal(result.error,'FILE_OUTCOME_UNKNOWN');
  assert.equal(result.meta.verified,false);
  assert.equal(result.meta.executionStarted,true);
  assert.ok(result.meta.backupOperationId);
  assert.equal(fs.readFileSync(join(f.ws,result.meta.recoveryPath),'utf8'),'original');
});
test('a changed target, cancellation after staging and lost publication acknowledgement are distinct outcomes',async t=>{
  const publish=_raw.publishAt, sync=fs.fsyncSync;
  const changed=fixture(t,'before');
  const cancelled=fixture(t,'before');
  const unknown=fixture(t,'before');
  let stage='changed', publishes=0;
  t.mock.method(fs,'fsyncSync',fd=>{
    if(fs.fstatSync(fd).isFile()&&fs.fstatSync(fd).size===5){
      if(stage==='changed')fs.writeFileSync(changed.path,'concurrent');
      if(stage==='cancel')cancelled.controller.abort();
    }
    return sync(fd);
  });
  t.mock.method(_raw,'publishAt',(...args)=>{
    publishes++;
    if(stage==='lost'){publish(...args);throw Object.assign(Error('ack lost'),{code:'EIO'});}
    return publish(...args);
  });
  const first=await changed.write({content:'after'});
  assert.equal(first.error,'STALE_CONTENT');
  assert.equal(changed.contents(),'concurrent');
  stage='cancel';
  const second=await cancelled.write({content:'after'});
  assert.equal(second.ok,false);
  assert.equal(second.meta.executionStarted,false);
  assert.equal(cancelled.contents(),'before');
  assert.deepEqual(fs.readdirSync(cancelled.ws),['sample.txt']);
  assert.equal(publishes,1); // Only the native stale check, no call after revocation.
  stage='lost';
  const third=await unknown.write({content:'after'});
  assert.equal(third.error,'FILE_OUTCOME_UNKNOWN');
  assert.equal(unknown.contents(),'after');
  assert.equal(fs.readFileSync(join(unknown.ws,third.meta.recoveryPath),'utf8'),'before');
});
test('unrepresentable text, multiply linked files and a version from a different path fail before approval',async t=>{
  const bytes=Buffer.from([0xC3,0x28]);
  const binary=fixture(t,bytes);
  assert.equal((await binary.read()).meta.fileVersion,undefined);
  assert.equal((await binary.write({content:'corruption'})).error,'INVALID_CONTENT');
  assert.deepEqual(fs.readFileSync(binary.path),bytes);
  const a=fixture(t,'same'), b=fixture(t,'same');
  assert.equal((await b.edit({old_string:'same',new_string:'changed',expected_version:(await a.read()).meta.fileVersion})).error,'STALE_CONTENT');
  fs.linkSync(a.path,join(a.ws,'link'));
  assert.equal((await a.write({content:'changed'})).error,'MULTIPLE_LINKS');
  assert.equal((await b.write({content:'\ud800'})).error,'INVALID_CONTENT');
  for(const f of [a,b,binary])assert.equal(f.approvals.length,0);
  for(const f of [a,b])assert.equal(f.contents(),'same');
});
test('exact new-file expectation prevents an accidental overwrite and replacement preserves permissions',async t=>{
  const f=fixture(t);
  await verified(f,await f.write({content:'new',expected_version:'missing'}),'new');
  assert.equal((await f.write({content:'overwritten',expected_version:'missing'})).error,'STALE_CONTENT');
  fs.chmodSync(f.path,0o640);
  await verified(f,await f.write({content:'newest',expected_version:(await f.read()).meta.fileVersion}),'newest');
  assert.equal(fs.statSync(f.path).mode&0o777,0o640);
  assert.equal(f.approvals.length,2);
});
test('authorizing one version never allows a newer file to be edited',async t=>{
  const f=fixture(t,'red\ngreen\nblue\n');
  const expected_version=(await f.read()).meta.fileVersion;
  f.waiting=()=>fs.writeFileSync(f.path,'new\nscene\n');
  const result=await f.edit({expected_version,start_line:2,end_line:2,new_string:'orange'});
  assert.equal(result.error,'STALE_CONTENT');
  assert.equal(result.meta.executionStarted,false);
  assert.equal(f.contents(),'new\nscene\n');
  assert.equal(f.approvals.length,1);
});
