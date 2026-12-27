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

test('model receives concise exact readback of new text, never old content, private paths or version tokens',async t=>{
  const {createFunctionCallingSession}=await import('../functionCalling.js');
  const session=createFunctionCallingSession({authMode:'codex'},[fileWriteTool,fileEditTool]);
  const f=fixture(t,'private prior text\n');
  const text='cat 🐈\r\ndog\r\n';
  const result=await f.write({content:text});
  await verified(f,result,text);
  assert.match(result.output,/reopen/i);
  assert.match(result.output,/verified/i);
  assert.ok(result.output.includes(JSON.stringify(text)));
  assert.ok(!result.output.includes(f.ws));
  assert.ok(!result.output.includes(result.meta.fileVersion));
  assert.ok(!result.output.includes(result.meta.verification.sha256));
  assert.ok(result.output.length<192);
  for(const turn of [{text:'',responseItems:[]},{text:''}]){
    const pairs=[{call:{id:'c1',name:'file_write'},result}];
    const wire=JSON.stringify(session.append([],turn,pairs));
    assert.match(wire,/cat 🐈/);
    assert.doesNotMatch(wire,/private prior text/);
  }
});
test('edit proof includes the replacement only, and does not suppress a separate file read',async t=>{
  const f=fixture(t,'do not expose\nkey=old\nprivate neighbor\n');
  const changed=await f.edit({old_string:'key=old',new_string:'key=new'});
  assert.equal(changed.ok,true);
  assert.match(changed.output,/key=new/);
  assert.doesNotMatch(changed.output,/key=old|private neighbor|do not expose/);
  fs.writeFileSync(f.path,'different version');
  const read=await f.read();
  assert.match(read.output,/different version/);
  assert.notEqual(changed.meta.fileVersion,read.meta.fileVersion);
});
test('a write-only range edit never echoes unchanged lines and oversized or secret values stay out',async t=>{
  const f=fixture(t,'hidden header\nprevious data\nhidden footer\n');
  const v=(await f.read()).meta.fileVersion;
  const result=await f.edit({start_line:2,end_line:2,expected_version:v,new_string:'change'});
  assert.equal(result.ok,true);
  assert.match(result.output,/change/);
  assert.doesNotMatch(result.output,/hidden|previous/);
  for(const content of ['large-section-'.repeat(800),'Authorization: Bearer aaaaaaaaaaaaaaaaaaaaaaaaaaaa']){
    const written=await f.write({content});
    assert.equal(written.ok,true);
    assert.doesNotMatch(written.output,/large-section|aaaaaaaaa/);
    assert.ok(written.output.length<180);
  }
});
test('an identical replacement, concurrent mutation or late revocation invalidates the verified result',async t=>{
  const originalDiscard=_raw.discardAt;
  let after;
  t.mock.method(_raw,'discardAt',(...args)=>{
    const v=originalDiscard(...args);
    queueMicrotask(after);
    return v;
  });
  for(const kind of ['new inode','same size','revoked']){
    const f=fixture(t,'original-private-marker');
    after=()=>{
      if(kind==='revoked') f.controller.abort();
      else if(kind==='new inode'){
        fs.renameSync(f.path,f.path+'.previous');
        fs.writeFileSync(f.path,'committed');
      }else fs.writeFileSync(f.path,'different');
    };
    const result=await f.write({content:'committed'});
    assert.equal(result.ok,false,kind);
    assert.equal(result.error,'FILE_OUTCOME_UNKNOWN',kind);
    assert.equal(result.meta.verified,false);
    assert.equal(result.meta.executionStarted,true);
    assert.equal(result.meta.verification,undefined);
    assert.ok(result.meta.backupOperationId);
    assert.doesNotMatch(result.output,/committed|different|original-private-marker|verified/i);
    assert.equal(f.contents(),kind==='same size'?'different':'committed');
  }
});

test('switching the lexical target after readback cannot confirm a different file or expose its text',async t=>{
  const f=fixture(t,'old bytes');
  const other=join(f.ws,'other.txt'), link=join(f.ws,'alias');
  fs.writeFileSync(other,'private second file');
  fs.symlinkSync(f.path,link);
  const discard=_raw.discardAt;
  t.mock.method(_raw,'discardAt',(...args)=>{
    const result=discard(...args);
    queueMicrotask(()=>{
      fs.unlinkSync(link);
      fs.symlinkSync(other,link);
    });
    return result;
  });
  const result=await f.write({path:link,content:'new bytes'});
  assert.equal(result.error,'FILE_OUTCOME_UNKNOWN');
  assert.equal(result.meta.verified,false);
  assert.doesNotMatch(result.output,/old bytes|new bytes|private second file/);
  assert.equal(f.contents(),'new bytes');
  assert.equal(fs.readFileSync(link,'utf8'),'private second file');
});

test('an ill-formed tool path cannot alias an existing literal replacement character', async t=>{
  const f=fixture(t,'untouched');
  const genuine='draft-\uFFFD.txt';
  fs.writeFileSync(join(f.ws,genuine),'old');
  const invalid=['draft-\uD800.txt','draft-\uDC00.txt','   '];
  for(const path of invalid){
    for(const action of [()=>f.write({path,content:'unapproved'}),()=>f.edit({path,old_string:'old',new_string:'unapproved'})]){
      const result=await action();
      assert.equal(result.error,'INVALID_PATH',path);
      assert.equal(result.meta.executionStarted,false);
      assert.equal(f.approvals.length,0);
      assert.equal(fs.readFileSync(join(f.ws,genuine),'utf8'),'old');
    }
  }
  assert.equal(fs.existsSync(join(f.ws,'   ')),false);
  assert.ok((await f.write({path:genuine,content:'approved'})).ok);
  assert.equal(fs.readFileSync(join(f.ws,genuine),'utf8'),'approved');
  assert.ok((await f.write({path:'  report .txt',content:'ok'})).ok);
  assert.equal(fs.readFileSync(join(f.ws,'  report .txt'),'utf8'),'ok');
});
