/**
 * Parameter-validation regressions for the image tool's new
 * `generate` action and workspace auto-output routing.
 *
 * A local permission fixture exercises a synthetic workspace picture and
 * chat references. No test calls a real image service.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { imageTool } from './imageTool.js';

test('generate: missing prompt → INVALID_PARAMS', async () => {
  const result = await imageTool.run({ action: 'generate' }, { workspacePath: '/tmp/melo-test-ws' });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'INVALID_PARAMS');
  assert.match(result.output, /prompt/i);
});

test('generate: no configured engine at all → NOT_CONFIGURED with hints for every engine', async () => {
  // Force auto order to probe every engine: no MiniMax key, no Codex OAuth
  // session in the test env, no sd.cpp model.  The tool must aggregate all
  // three NOT_CONFIGURED results into a single actionable message (vs
  // GENERATE_FAILED, which would mask "the user needs to add a key").
  const prevKey = process.env.MINIMAX_API_KEY;
  const prevGroup = process.env.MINIMAX_GROUP_ID;
  const prevCodexHome = process.env.CODEX_HOME;
  delete process.env.MINIMAX_API_KEY;
  delete process.env.MINIMAX_GROUP_ID;
  // Point CODEX_HOME at a nonexistent directory so the credential resolver
  // returns a not-logged-in credential (can't accidentally pick up the
  // developer's real ~/.codex/auth.json while the suite runs on workstations).
  process.env.CODEX_HOME = '/tmp/melo-test-no-codex-home';

  try {
    // Also bust the module-level credential cache in codexAuth.js so a
    // prior test in the same process can't leak a logged-in credential
    // into this assertion.
    const { invalidateCodexCredentialCache } = await import('../../codexAuth.js');
    invalidateCodexCredentialCache();

    const result = await imageTool.run(
      { action: 'generate', prompt: 'a cat' },
      { workspacePath: '/tmp/melo-test-ws', config: {} },
    );
    assert.equal(result.ok, false);
    assert.equal(result.error, 'NOT_CONFIGURED');
    // Aggregate message should mention every engine that was attempted so
    // the user can pick one to enable.
    assert.match(result.output, /minimax/i);
    assert.match(result.output, /codex/i);
    assert.match(result.output, /minimaxApiKey/);
  } finally {
    if (prevKey !== undefined) process.env.MINIMAX_API_KEY = prevKey;
    if (prevGroup !== undefined) process.env.MINIMAX_GROUP_ID = prevGroup;
    if (prevCodexHome !== undefined) process.env.CODEX_HOME = prevCodexHome;
    else delete process.env.CODEX_HOME;
  }
});

test('generate: no workspace and no output → NO_OUTPUT_PATH', async () => {
  const result = await imageTool.run(
    { action: 'generate', prompt: 'a cat' },
    { workspacePath: undefined, config: { minimaxApiKey: 'fake-key' } },
  );
  assert.equal(result.ok, false);
  assert.equal(result.error, 'NO_OUTPUT_PATH');
});

test('process: missing path → INVALID_PARAMS (not NO_OUTPUT_PATH)', async () => {
  const result = await imageTool.run(
    { action: 'process', width: 100 },
    { workspacePath: '/tmp/melo-test-ws' },
  );
  assert.equal(result.ok, false);
  assert.equal(result.error, 'INVALID_PARAMS');
  assert.match(result.output, /path/i);
});

test('unknown action → INVALID_ACTION when path is present', async () => {
  // We need a path to pass the ocr/info/process gate before the fall-through
  // hits the INVALID_ACTION branch. Supply a non-existent path — the file
  // existence check will fail first, which is a different (valid) error.
  // Use a 0-byte temp file to clear the existence check.
  const { mkdtemp, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'melo-img-'));
  const tmpFile = join(dir, 'x.png');
  await writeFile(tmpFile, Buffer.from([0])); // 1-byte file, passes existence + size check
  const result = await imageTool.run({ action: 'bogus', path: tmpFile }, {});
  assert.equal(result.ok, false);
  assert.equal(result.error, 'INVALID_ACTION');
});

test('no action → INVALID_PARAMS', async () => {
  const result = await imageTool.run({}, {});
  assert.equal(result.ok, false);
  assert.equal(result.error, 'INVALID_PARAMS');
});

test('schema lists the generate action', () => {
  const actionEnum = imageTool.parametersSchema.properties.action.enum;
  assert.ok(Array.isArray(actionEnum));
  assert.ok(actionEnum.includes('generate'));
  assert.ok(actionEnum.includes('process'));
  assert.ok(actionEnum.includes('ocr'));
  assert.ok(actionEnum.includes('info'));
});

test('schema: action is the only required field (path no longer required)', () => {
  // Generate doesn't need `path`, so we loosened the required list.
  assert.deepEqual(imageTool.parametersSchema.required, ['action']);
});

test('schema exposes prompt + aspectRatio for the generate action', () => {
  const props = imageTool.parametersSchema.properties;
  assert.ok(props.prompt);
  assert.ok(props.aspectRatio);
  assert.ok(Array.isArray(props.aspectRatio.enum));
  assert.ok(props.aspectRatio.enum.includes('1:1'));
  assert.ok(props.aspectRatio.enum.includes('16:9'));
});

test('the resolved remote image engine refuses a network ban before allocating output',async()=>{
  for(const engine of ['minimax','codex','openai-api','auto']){
    const result=await imageTool.run({action:'generate',prompt:'fixture',engine},{
      config:{imageSettings:{engine:'minimax'}},requestContext:{requestToolPolicy:{fetchForbidden:true}},
    });
    assert.equal(result.error,'REQUEST_TOOL_DENIED',engine);
    assert.equal(result.meta.executionStarted,false);
  }
});

test('every built-in network capability and a remote image engine obey the same request denial',async()=>{
  const {requestAllowsTool}=await import('../../../shared/agent/retrieval/requestPolicy.js');
  const {legacyCapabilityRequirement}=await import('../../domain/agent/capabilities.js');
  const blocked={fetchForbidden:true};
  for(const id of ['web_search','fetch_url','web_screenshot','media_api','translate','browser_open']){
    assert.equal(legacyCapabilityRequirement(id),'network');
    assert.equal(requestAllowsTool(id,blocked),false,id);
  }
  assert.equal(requestAllowsTool('image',blocked,{action:'generate',engine:'minimax'}),false);
  assert.equal(requestAllowsTool('image',blocked,{action:'generate',engine:'sdcpp'}),true);
  assert.equal(requestAllowsTool('image',blocked,{action:'process'}),true);
});

test('view and edit find the picture in the conversation, and only the lead Agent can change one', async () => {
  const sharp = (await import('sharp')).default;
  const url = `data:image/png;base64,${(await sharp({ create: { width: 8, height: 8, channels: 3, background: '#f00' } }).png().toBuffer()).toString('base64')}`;
  const asked = [], edits = [], held = [{ label: 'a.png', url }];
  const pictures = { visible: true, find: async name => { asked.push(name); return name && name !== 'a.png' ? [] : held; },
    edit: async request => { edits.push([request.prompt, request.pictures.length]); return { artifact: { path: '/x/new.png', url: '/files/new.png', engine: 'codex' }, reply: 'Done 1/1' }; } };
  const seen = await imageTool.run({ action: 'view' }, { pictures });
  assert.deepEqual([seen.ok, seen.meta.modelImages.length, asked], [true, 1, ['']]);
  const changed = await imageTool.run({ action: 'edit', prompt: 'white background', path: 'a.png' }, { pictures });
  assert.deepEqual([changed.ok, changed.meta.path, edits], [true, '/x/new.png', [['white background', 1]]]);
  assert.equal((await imageTool.run({ action: 'edit', path: 'a.png' }, { pictures })).error, 'INVALID_PARAMS');
  assert.equal((await imageTool.run({ action: 'edit', prompt: 'x' }, { pictures: { ...pictures, edit: undefined } })).error, 'PICTURE_EDIT_UNAVAILABLE');
  assert.equal((await imageTool.run({ action: 'edit', prompt: 'x' }, { pictures: { ...pictures, find: async () => [] } })).error, 'NO_PICTURE');
  assert.equal((await imageTool.run({ action: 'edit', prompt: 'x' }, { pictures: { ...pictures, edit: async () => ({ artifact: null, reply: 'quota' }) } })).error, 'EDIT_FAILED');
  assert.equal(edits.length, 1, 'nothing is paid for without a picture and words');
});

test('image source and effect are checked independently for live tools and saved plans', async () => {
  const { requestAllowsTool } = await import('../../../shared/agent/retrieval/requestPolicy.js');
  const { toolCapabilityAllowed } = await import('../../domain/agent/capabilities.js');
  for (const tool of [undefined, imageTool]) for (const readFiles of [true, false]) for (const generateMedia of [true, false]) {
    const caps = { readFiles, generateMedia };
    for (const [args, expected] of [
      [{ action: 'view', path: 'fixture.png' }, readFiles],
      [{ action: 'edit', path: 'fixture.png' }, readFiles && generateMedia],
      [{ action: 'view', reference: 'current.png' }, true],
      [{ action: 'edit', reference: 'current.png' }, generateMedia],
      [{ action: 'generate' }, generateMedia],
    ]) {
      assert.equal(toolCapabilityAllowed('image', caps, args, tool), expected, JSON.stringify({ caps, args }));
      assert.equal(requestAllowsTool(tool || 'image', { deny_readFiles: !readFiles, deny_generate_media: !generateMedia }, args), expected, JSON.stringify({ caps, args }));
    }
  }
});

test('an edit with no file access only takes a chat picture, a missing name never falls back to disk', async t => {
  const { mkdtemp, realpath, rm, writeFile } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const { executeTool } = await import('../executor.js');
  const { runWithRequestContext } = await import('../../runtime/requestScope.js');
  const { createRequestContext } = await import('../../runtime/requestContext.js');
  const sharp = (await import('sharp')).default;
  const workspacePath = await realpath(await mkdtemp(join(tmpdir(), 'melo-edit-access-')));
  t.after(() => rm(workspacePath, { recursive: true, force: true }));
  const bytes = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#f00' } }).png().toBuffer();
  await writeFile(join(workspacePath, 'file.png'), bytes);
  const edits = [], reads = [];
  const pictures = {
    find: async name => { reads.push(name); return name === 'chat.png' ? [{ label: name, url: 'data:image/png;base64,' + bytes.toString('base64') }] : []; },
    edit: async input => { edits.push(input.pictures[0].label); return { artifact: { path: 'new.png', url: '/files/new.png' }, reply: 'ok' }; },
  };
  const call = (args, capabilities, requestToolPolicy = {}) => {
    const context = { ...createRequestContext({ home: process.env.MELO_HOME }), workspacePath, requestToolPolicy, capabilityScope: { agentId: 'main', capabilities, source: 'turn' } };
    return runWithRequestContext(context, () => executeTool(imageTool, { action: 'edit', prompt: 'crop', ...args }, { workspacePath, pictures }));
  };
  const media = { generateMedia: true }, both = { ...media, readFiles: true };
  assert.equal((await call({ path: 'file.png' }, media)).error, 'CAPABILITY_DENIED');
  assert.equal((await call({ path: 'file.png' }, both, { deny_readFiles: true })).error, 'REQUEST_TOOL_DENIED');
  assert.equal((await call({ path: 'file.png' }, { readFiles: true })).error, 'CAPABILITY_DENIED');
  assert.deepEqual([reads, edits], [[], []]);
  assert.equal((await call({ reference: 'file.png' }, media)).error, 'NO_PICTURE');
  assert.equal((await call({ reference: 'chat.png' }, media)).ok, true);
  assert.equal((await call({ path: 'file.png' }, both)).ok, true);
  assert.deepEqual(edits, ['chat.png', 'file.png']);
});
import {mkdtemp,rm,readFile,writeFile,realpath,symlink,mkdir,rename,lstat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {pngBytes} from '../../testSupport/validPng.js';
import * as gate from '../../safety/fileSafetyGate.js';

async function outputFixture(t) {
  const root=await realpath(await mkdtemp(join(tmpdir(),'melo-image-lease-')));
  const workspacePath=join(root,'workspace');
  const home=join(root,'home');
  await mkdir(workspacePath);await mkdir(home);
  const previous=process.env.MELO_HOME,fetch=globalThis.fetch;
  process.env.MELO_HOME=home;
  t.after(async()=>{
    globalThis.fetch=fetch;
    if(previous===undefined)delete process.env.MELO_HOME;else process.env.MELO_HOME=previous;
    await rm(root,{force:true,recursive:true});
  });
  const target=join(workspacePath,'photo.png');
  const next=pngBytes(2200);
  let calls=0;
  const ops={engine:'minimax',action:'generate',prompt:'generate a picture',output:target};
  const invoke=async(scope,between,args={},ctx={})=>{
    globalThis.fetch=async()=>{
      calls++;
      if(calls%2===1){
        await between?.();
        return Response.json({data:{image_urls:['https://fixture.invalid/asset.png']},base_resp:{status_code:0}});
      }
      return new Response(next);
    };
    return imageTool.run({...ops,...args},{workspacePath,config:{minimaxApiKey:'synthetic'},chatId:'image-'+root,
      sseEmitter:(_,request)=>gate.resolveFileSafety(request.requestId,scope),...ctx});
  };
  return {root,workspacePath,home,target,next,invoke,calls:()=>calls};
}

test('image output asks before replacing and a denial never starts generation',async t=>{
  const f=await outputFixture(t);
  await writeFile(f.target,'existing file');
  const result=await f.invoke('deny');
  assert.equal(result.ok,false);
  assert.equal(f.calls(),0);
  assert.equal(await readFile(f.target,'utf8'),'existing file');
});

test('image output snapshots an explicitly authorized replacement and binds its receipt',async t=>{
  const f=await outputFixture(t);
  const original=Buffer.from('previous file');
  await writeFile(f.target,original);
  const result=await f.invoke('once');
  assert.ok(result.ok,result.output);
  assert.deepEqual(await readFile(f.target),f.next);
  assert.equal(result.meta.contentSha256,createHash('sha256').update(f.next).digest('hex'));
  assert.ok(result.meta.backupOperationId);
  const {restoreFromBackup}=await import('../../safety/backup.js');
  await restoreFromBackup(result.meta.backupOperationId);
  assert.deepEqual(await readFile(f.target),original);
});

for (const change of ['arrival','same inode','substitution','parent']) {
  test('image publication preserves a concurrent '+change,async t=>{
    const f=await outputFixture(t);
    if(change!=='arrival')await writeFile(f.target,'earlier');
    const result=await f.invoke('once',async()=>{
      if(change==='substitution')await rename(f.target,f.target+'.prior');
      if(change==='parent') {await rename(f.workspacePath,f.workspacePath+'-earlier');await mkdir(f.workspacePath);}
      await writeFile(f.target,'revised');
    });
    assert.equal(result.ok,false);
    assert.equal(result.meta.outcome,'uncertain');
    assert.equal(result.meta.published,false);
    assert.ok(result.meta.operationId);
    assert.equal(await readFile(f.target,'utf8'),'revised');
    assert.equal(f.calls(),2);
  });
}
test('a workspace output cannot follow an existing leaf or generated directory link',async t=>{
  const f=await outputFixture(t);
  const outside=join(f.root,'other');
  await mkdir(outside);
  const original=join(outside,'entry');
  await writeFile(original,'prior');
  await symlink(original,f.target);
  await symlink(outside,join(f.workspacePath,'generated'));
  for(const output of [f.target,undefined]){
    const result=await f.invoke('once',undefined,{output});
    assert.equal(result.ok,false);
    assert.equal(await readFile(original,'utf8'),'prior');
    assert.equal(f.calls(),0);
  }
});
test('an automatic image output is exclusive, in the generated directory and needs no prompt',async t=>{
  const f=await outputFixture(t);
  const result=await f.invoke('deny',undefined,{output:undefined});
  assert.equal(result.ok,true,result.output);
  assert.ok(result.meta.path.startsWith(join(f.workspacePath,'generated')+'/'));
  assert.deepEqual(await readFile(result.meta.path),f.next);
  assert.equal(result.meta.contentSha256,createHash('sha256').update(f.next).digest('hex'));
});

test('owned automatic publication is bound to the active chat or project, not to a directory label',async t=>{
  const f=await outputFixture(t);
  const {createRequestContext}=await import('../../runtime/requestContext.js');
  const {runWithRequestContext}=await import('../../runtime/requestScope.js');
  const {publishGeneratedImage}=await import('../../safety/imagePublication.js');
  const base=join(f.home,'workspaces');
  const paths=[f.home,join(base,'chats','one'),join(base,'chats','two'),join(base,'project-id'),join(base,'other-project')];
  for(const path of paths) await mkdir(path,{recursive:true});
  for(const [index,binding] of [[1,{kind:'chat',id:'one'}],[3,{kind:'project',id:'project-id'}]]){
    const context={...createRequestContext({chatId:'one',home:f.home}),turnBinding:{workspace:binding}};
    await runWithRequestContext(context,async()=>{
      for (const [i,dir] of paths.entries()){
        const path=join(dir,'generated','out-'+index+'.png');
        const save=()=>publishGeneratedImage(dir,path,f.next);
        if(i!==index){
          await assert.rejects(save);
          await assert.rejects(lstat(path),{code:'ENOENT'});
        }else{
          const result=await save();
          assert.equal(result.contentSha256,createHash('sha256').update(await readFile(path)).digest('hex'));
          await assert.rejects(save);
        }
      }
    });
  }
});

test('a process transform cannot overwrite before approval, and preserves the approved version for recovery',async t=>{
  const f=await outputFixture(t);
  const path=join(f.workspacePath,'source.png');
  await writeFile(path,f.next);await writeFile(f.target,'prior');
  const args={action:'process',path,output:f.target,grayscale:true};
  assert.equal((await f.invoke('deny',undefined,args)).ok,false);
  assert.equal(await readFile(f.target,'utf8'),'prior');
  const result=await f.invoke('once',undefined,args);
  assert.ok(result.ok,result.output);
  assert.equal(result.meta.contentSha256,createHash('sha256').update(await readFile(f.target)).digest('hex'));
  assert.ok(result.meta.backupOperationId);
  assert.deepEqual(await readFile(path),f.next);
});

test('standalone codex and local workers cannot overwrite a file through a direct output path',async t=>{
  const f=await outputFixture(t);
  const {generateAndSaveImageViaCodex}=await import('../../images/codexImageEngine.js');
  const {generateWithSdcpp}=await import('../../images/sdcppEngine.js');
  const {generateAndSaveImage}=await import('../../images/imageGen.js');
  await writeFile(f.target,'protected');
  let calls=0;
  const refuse=async()=>{calls++;throw Error('unexpected generation');};
  globalThis.fetch=refuse;
  for(const engine of [generateAndSaveImageViaCodex,generateWithSdcpp,generateAndSaveImage]){
    await assert.rejects(engine({prompt:'image',outputPath:f.target,credentialProvider:refuse,apiKey:'fixture'}),{code:'FILE_SAFETY_DENIED'});
    assert.equal(await readFile(f.target,'utf8'),'protected');
    assert.equal(calls,0);
  }
});

test('a local worker can write only its private output, followed by a checked file commit',async t=>{
  const f=await outputFixture(t);
  const script=join(f.root,'worker'),model=join(f.root,'weights'),marker=join(f.root,'observed');
  await writeFile(model,'fixture');
  await writeFile(script,'#!'+process.execPath+'\n'+[
    'const fs=require("node:fs"),dest=process.argv[process.argv.indexOf("--output")+1];',
    'fs.writeFileSync('+JSON.stringify(marker)+',dest);',
    'fs.writeFileSync(dest,Buffer.from('+JSON.stringify(f.next.toString('base64'))+',"base64"));',
  ].join('\n'),{mode:0o700});
  const invoke=scope=>f.invoke(scope,undefined,{engine:'sdcpp'},{config:{sdcppBinary:script,sdcppModelPath:model}});
  await writeFile(f.target,'earlier');
  assert.equal((await invoke('deny')).ok,false);
  await assert.rejects(lstat(marker),{code:'ENOENT'});
  const saved=await invoke('once');
  assert.ok(saved.ok,saved.output);
  const privatePath=await readFile(marker,'utf8');
  assert.notEqual(privatePath,f.target);
  await assert.rejects(lstat(privatePath),{code:'ENOENT'});
  assert.deepEqual(await readFile(f.target),f.next);
  assert.ok(saved.meta.backupOperationId);
});

test('a file arriving during an Images API call remains untouched',async t=>{
  const f=await outputFixture(t);
  const config={imageSettings:{engine:'openai-api',model:'fixture-image',profileId:'api'},
    llmProfiles:{api:{id:'api',baseUrl:'https://fixture.invalid/v1',authMode:'api-key',apiKey:'synthetic'}}};
  let count=0;
  globalThis.fetch=async()=>{
    count++;
    await writeFile(f.target,'later');
    return Response.json({data:[{b64_json:f.next.toString('base64')}]});
  };
  const result=await imageTool.run({action:'generate',engine:'openai-api',prompt:'a drawing',output:f.target},
    {workspacePath:f.workspacePath,chatId:'api-image',config,sseEmitter:(_,req)=>gate.resolveFileSafety(req.requestId,'once')});
  assert.equal(result.ok,false);
  assert.equal(count,1);
  assert.equal(await readFile(f.target,'utf8'),'later');
});
