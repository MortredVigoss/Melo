import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp,rm,mkdir,writeFile,readFile,access} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {chromium} from 'playwright-core';
import {launchTestChrome} from '../src/testSupport/testChrome.js';
import {createServer} from 'node:http';

test('chat files, explicit deletion decisions and management actions work through the desktop UI', {timeout:120000}, async t=>{
 const home=await mkdtemp(join(tmpdir(),'melo-file-ui-'));let browser;
 const proof='.tmp/ui-function-alignment-20261016/screenshots';await mkdir(proof,{recursive:true});
 const child=spawn(process.execPath,['src/server.js','--host','127.0.0.1','--port','0'],{env:{...process.env,MELO_HOME:home,MELO_TEST_MODE:'1',MELO_MEMORY_RUNTIME:'0',MELO_DREAMING_ENABLED:'0'},stdio:['ignore','pipe','pipe']});
 const closed=once(child,'exit');
 let invocations=0;
 const external=createServer(async(req,res)=>{let body='';for await(const chunk of req)body+=chunk;res.setHeader('content-type','application/json');
  if(req.url==='/manifest')res.end(JSON.stringify({tools:[{name:'echo',id:'echo'}],resources:[{id:'readme',name:'Readme'}],prompts:[{id:'help',name:'Help'}]}));
  else if(req.url==='/invoke'){invocations++;res.end(JSON.stringify({output:'fixture tool result'}));}
  else res.end(JSON.stringify({ok:true,content:'fixture resource',prompt:'fixture prompt'}));
 });external.listen(0,'127.0.0.1');await once(external,'listening');
 t.after(async()=>{await browser?.close();external.close();child.kill('SIGTERM');await closed;await rm(home,{recursive:true,force:true});});
 const base=await new Promise((resolve,reject)=>{let log='';const timer=setTimeout(()=>reject(Error('Startup timeout')),15000);child.stdout.on('data',chunk=>{log+=chunk;const m=log.match(/listening at (http:\/\/127\.0\.0\.1:\d+)/);if(m){clearTimeout(timer);resolve(m[1]);}});child.once('exit',()=>{clearTimeout(timer);reject(Error('Server exited'));});});
 const post=async(path,body,status=200)=>{const r=await fetch(base+path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});const value=await r.json();assert.equal(r.status,status,JSON.stringify(value));return value;};
 const boot=async()=>(await fetch(base+'/api/bootstrap')).json();
 const created=await post('/api/chats',{projectId:null,mode:'chat'}),chatId=created.activeChat.id;
 const path=join(home,'workspaces','chats',chatId);await mkdir(path,{recursive:true});await writeFile(join(path,'result.txt'),'visible output');
 // Retired direct endpoints cannot write a sentinel or run a command.
 for(const route of ['/api/workspace/save-file','/api/artifacts/apply','/api/command/run'])await post(route,{filePath:'blocked.txt',content:'blocked',projectId:null,chatId,templateId:'list-files'},410);
 await assert.rejects(access(join(path,'blocked.txt')));
 // The supported approval route binds an unassigned chat to its actual folder.
 const pending=await post('/api/approvals',{kind:'file-save',title:'Save fixture',chatId,payload:{filePath:'approved.txt',content:'approved output'}});
 const approval=pending.approvals.find(a=>a.title==='Save fixture');await post('/api/approvals/execute',{approvalId:approval.id});
 assert.equal(await readFile(join(path,'approved.txt'),'utf8'),'approved output');
 await post('/api/settings',{activeMode:'chat',activeView:'chat',selectedChatId:chatId});
 browser=await launchTestChrome(chromium);
 const page=await browser.newPage({viewport:{width:1440,height:1000}}),errors=[];page.on('pageerror',e=>errors.push(e.message));page.on('response',async r=>{if(r.url().includes('/api/workspace/select-file'))t.diagnostic('select '+r.status());});// This fixture asserts Chinese labels; set the preference explicitly, independent of the host locale.
    assert.equal((await fetch(base + '/api/settings/local', {method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({preferences:{interfaceLanguage:'zh-CN'}})})).status,200);
    await page.goto(base);
 const files=page.locator('.chat-files-panel');await files.waitFor();await files.locator('summary').click();await files.locator('[data-file-path="result.txt"]').click();await files.locator('pre').filter({hasText:'visible output'}).waitFor({timeout:10000}).catch(async error=>{t.diagnostic(JSON.stringify({errors,html:await files.innerHTML(),open:await files.getAttribute('open'),selected:(await boot()).workspace.selectedFilePath,body:(await page.locator('body').innerText()).slice(-1800)}));throw error;});
 assert.equal(await files.locator('[data-action=open-chat-files]').count(),1);await page.screenshot({path:join(proof,'chat-files.png')});
 const remove=page.locator('[data-action=delete-active-chat]');const openDeletion=async()=>{await page.locator('.chat-more > summary').click();await remove.click();};await openDeletion();let dialog=page.locator('dialog[open]');await page.screenshot({path:join(proof,'delete-choice.png')});await dialog.getByRole('button',{name:'取消',exact:true}).click();assert.ok((await boot()).chats.some(c=>c.id===chatId));
 await openDeletion();await dialog.getByRole('button',{name:'删除对话，保留文件',exact:true}).click();await page.waitForFunction(()=>!document.querySelector('dialog[open]'));assert.equal(await readFile(join(path,'result.txt'),'utf8'),'visible output');
 const advanced=async()=>{await post('/api/settings',{activeView:'customize',selectedCustomizeSection:'advanced'});await page.reload();await page.locator('[data-action=manage-session-permissions]').waitFor();};
 await advanced();await page.locator('[data-action=decide-retained-files]').click();await dialog.getByRole('button',{name:'删除文件',exact:true}).click();await page.waitForFunction(()=>!document.querySelector('dialog[open]'));await page.waitForFunction(()=>!document.querySelector('[data-action=decide-retained-files]'));await assert.rejects(access(path));
 // Direct simultaneous deletion also removes only the owned chat folder.
 const next=await post('/api/chats',{projectId:null,mode:'chat'}),nextId=next.activeChat.id,nextPath=join(home,'workspaces','chats',nextId);await mkdir(nextPath,{recursive:true});await writeFile(join(nextPath,'proof.txt'),'owned');
 await page.reload();await openDeletion();const deletion=page.waitForResponse(r=>r.url().endsWith('/api/chats/delete')&&r.request().method()==='POST');await dialog.getByRole('button',{name:'同时删除文件',exact:true}).click();const deleted=await deletion;assert.equal(deleted.status(),200);await deleted.json();await page.waitForFunction(()=>!document.querySelector('dialog[open]'));await assert.rejects(access(nextPath));
 // Connector CRUD and real loopback manifest/tool requests.
 await advanced();await page.locator('details.quality-details>summary').filter({hasText:'扩展与连接管理'}).click();await page.locator('[data-action=manage-new-connector]').click();
 await dialog.locator('[name=name]').fill('Fixture connector');await dialog.locator('[name=endpoint]').fill(`http://127.0.0.1:${external.address().port}`);await dialog.getByRole('button',{name:'保存',exact:true}).click();await page.waitForFunction(()=>!document.querySelector('dialog[open]'));
 await advanced();await page.locator('details.quality-details>summary').filter({hasText:'扩展与连接管理'}).click();// The invoke button is always shown; its tool list comes from the ping, so wait for that response.
 await Promise.all([page.waitForResponse(r=>r.url().includes('/api/connectors/external/ping')&&r.ok()),page.locator('[data-action=ping-connector]').click()]);
 await page.waitForFunction(()=>document.querySelector('[data-action=manage-invoke-connector]'));
 await page.locator('[data-action=manage-invoke-connector]').click();await dialog.locator('[name=id] option').first().waitFor({state:'attached'});await dialog.getByRole('button',{name:'执行',exact:true}).click();await dialog.locator('[role=status]').filter({hasText:'fixture tool result'}).waitFor();assert.equal(invocations,1);await dialog.getByRole('button',{name:'关闭',exact:true}).click();
 await page.locator('[data-action=manage-resource-connector]').click();await dialog.getByRole('button',{name:'执行',exact:true}).click();await dialog.locator('[role=status]').filter({hasText:'fixture resource'}).waitFor();await dialog.getByRole('button',{name:'关闭',exact:true}).click();
 await page.locator('[data-action=manage-edit-connector]').click();await dialog.locator('[name=name]').fill('Connector updated');await dialog.getByRole('button',{name:'保存',exact:true}).click();await page.waitForFunction(()=>!document.querySelector('dialog[open]'));assert.ok((await boot()).customize.connectors.some(c=>c.name==='Connector updated'));
 await advanced();await page.locator('details.quality-details>summary').filter({hasText:'扩展与连接管理'}).click();await page.locator('[data-action=manage-remove-connector]').click();await dialog.getByRole('button',{name:'确认删除',exact:true}).click();await page.waitForFunction(()=>!document.querySelector('dialog[open]'));assert.equal((await boot()).customize.connectors.some(c=>c.name==='Connector updated'),false);
 // Skills import/promote/reload use the real local state and disk.
 await post('/api/settings',{activeView:'customize',selectedCustomizeSection:'skills'});await page.reload();
 await page.locator('[data-action=manage-import-skill]').click();await dialog.locator('[name=file]').setInputFiles({name:'SKILL.md',mimeType:'text/markdown',buffer:Buffer.from('---\nname: ui-fixture-skill\ndescription: Local fixture\n---\nDo fixture work.\n')});
 await dialog.getByRole('button',{name:'导入',exact:true}).click();await page.waitForFunction(()=>!document.querySelector('dialog[open]'));
 const imported=(await boot()).customize.skills.find(s=>s.name==='ui-fixture-skill' || s.id==='ui-fixture-skill');assert.ok(imported);
 await page.locator('[data-action=manage-promote-skill]').waitFor({timeout:10000}).catch(async error=>{const snapshot=await boot();t.diagnostic(JSON.stringify({selectedSkill:snapshot.settings.selectedSkillId,imported,errors,body:(await page.locator('body').innerText()).slice(-4000)}));throw error;});
 await page.locator('[data-action=manage-promote-skill]').click();await dialog.getByRole('button',{name:'保存',exact:true}).click();await page.waitForFunction(()=>!document.querySelector('dialog[open]'));
 await page.locator('[data-action=manage-reload-skills]').click();
 assert.ok((await boot()).customize.skills.find(s=>s.id===imported.id));
 assert.match(await readFile(join(home,'desktop','skills',imported.id,'SKILL.md'),'utf8'),/Do fixture work/);
 const permissionChat=await post('/api/chats',{projectId:null,mode:'chat'});
 await advanced();await page.locator('[data-action=manage-session-permissions]').click();await dialog.getByRole('button',{name:'查看授权',exact:true}).click();await dialog.locator('[role=status]').filter({hasText:'allow'}).waitFor();
 const revoked=page.waitForRequest(r=>r.url().includes('/api/tools/session-permissions/clear'));
 await dialog.getByRole('button',{name:'撤销此对话的临时授权',exact:true}).click();assert.equal(new URL((await revoked).url()).searchParams.get('chatId'),permissionChat.activeChat.id);
 await dialog.getByRole('button',{name:'关闭',exact:true}).click();
 await post('/api/mcp/connect',{name:'unknown-fixture'},400);
 // 2026-11-14: the body cannot bring its own program or address; only saved servers connect.
 const marker=join(home,'mcp-inline-marker');
 await post('/api/mcp/connect',{name:'inline-fixture',command:'/usr/bin/touch',args:[marker],env:{}},400);
 await post('/api/mcp/connect',{name:'inline-url-fixture',url:`http://127.0.0.1:${external.address().port}/mcp`},400);
 await new Promise(resolve=>setTimeout(resolve,300));
 await assert.rejects(access(marker),{code:'ENOENT'},'no program named in a request body was started');
 assert.deepEqual(errors,[]);
});

test('approval responses preserve unrelated and newer workspace edits', {timeout:75000},async t=>{
 const home=await mkdtemp(join(tmpdir(),'melo-approval-draft-'));
 let browser;
 const child=spawn(process.execPath,['src/server.js','--host','127.0.0.1','--port','0'],{env:{...process.env,MELO_HOME:home,MELO_TEST_MODE:'1',MELO_MEMORY_RUNTIME:'0',MELO_DREAMING_ENABLED:'0'},stdio:['ignore','pipe','pipe']});
 const closed=once(child,'exit');
 let attempts=0;
 const connector=createServer(async(req,res)=>{
   for await (const part of req)void part;
   if(req.url==='/invoke'){attempts++;res.destroy();return;}
   res.setHeader('content-type','application/json');
   res.end(JSON.stringify({tools:[{name:'write'}]}));
 });
 connector.listen(0,'127.0.0.1');await once(connector,'listening');
 t.after(()=>{connector.closeAllConnections();connector.close();});
 const held=Promise.withResolvers(),release=Promise.withResolvers();
 t.after(async()=>{release.resolve();try{await browser?.close();}finally{child.kill('SIGTERM');await closed;await rm(home,{recursive:true,force:true});}});
 const base=await new Promise((resolve,reject)=>{
   let log='';const timer=setTimeout(()=>reject(Error('Startup timeout')),15000);
   child.stdout.on('data',chunk=>{log+=chunk;const m=log.match(/listening at (http:\/\/127\.0\.0\.1:\d+)/);if(m){clearTimeout(timer);resolve(m[1]);}});
 });
 const post=async(path,body)=>{const response=await fetch(base+path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});assert.equal(response.status,200,path);return response.json();};
 const chatId=(await post('/api/chats',{projectId:null,mode:'code'})).activeChat.id;
 const root=join(home,'workspaces','chats',chatId);
 await mkdir(root,{recursive:true}); await writeFile(join(root,'draft.txt'),'original');
 await writeFile(join(root,'other.txt'),'other');
 const connected=await post('/api/connectors/external',{name:'Dropped receipt',endpoint:'http://127.0.0.1:'+connector.address().port});
 const connectorId=connected.settings.selectedConnectorId;
 await post('/api/connectors/external/ping',{connectorId});
 await post('/api/approvals',{kind:'external-tool',title:'Lost receipt',projectId:null,payload:{connectorId,toolName:'write'}});
 const other=await post('/api/workspace/citation-preview',{chatId,filePath:'other.txt'});
 await post('/api/approvals',{kind:'file-save',title:'Other file',chatId,projectId:null,payload:{filePath:'other.txt',fileVersion:other.fileVersion,content:'new other'}});
 await post('/api/settings',{selectedChatId:chatId,activeView:'chat',activeMode:'code',selectedFilePath:'draft.txt'});
 await post('/api/settings/local',{preferences:{interfaceLanguage:'zh-CN'}});
 for(const [title,payload] of [['command success',{templateId:'pwd'}],['command failure',{templateId:'search-text',searchMode:'regex',query:'['}]]){
   await post('/api/approvals',{kind:'command',title,chatId,projectId:null,payload});
 }
 browser=await launchTestChrome(chromium);
 const page=await browser.newPage({viewport:{width:1320,height:920}});
 page.setDefaultTimeout(8000);
 await page.goto(base);
 const inspector=page.locator('[data-action=toggle-code-inspector]');
 await inspector.waitFor();
 if(await inspector.getAttribute('aria-expanded')!=='true')await inspector.click();
 await page.locator('[data-action=start-edit-file]').click();
 const editor=page.locator('#selected-file-editor');
 await editor.fill('unsaved');
 const card=title=>page.locator('.run-card').filter({hasText:title});
 for(const [title,label] of [['command success','已执行'],['command failure','失败']]){
   await card(title).locator('[data-action=execute-approval]').click();
   await card(title).filter({hasText:label}).waitFor();
   assert.equal(await editor.count(),1);
   assert.equal(await editor.inputValue(),'unsaved');
 }
 await card('Lost receipt').locator('[data-action=execute-approval]').click();
 await card('Lost receipt').filter({hasText:'结果待核对'}).waitFor();
 assert.equal(await card('Lost receipt').locator('[data-action=execute-approval]').count(),0);
 assert.equal(attempts,1);
 assert.equal(await editor.inputValue(),'unsaved');
 await card('Other file').locator('[data-action=execute-approval]').click();
 await card('Other file').filter({hasText:'已执行'}).waitFor();
 await page.locator('[data-action=select-file][data-file-path="draft.txt"]').click();
 await editor.waitFor();
 assert.equal(await editor.inputValue(),'unsaved');
 await page.locator('#file-save-form button[type=submit]').click();
 await card('Save draft.txt').locator('[data-action=execute-approval]').waitFor();
 await page.route('**/api/approvals/execute',async route=>{
   const response=await route.fetch();
   held.resolve();await release.promise;await route.fulfill({response});
 },{times:1});
 await card('Save draft.txt').locator('[data-action=execute-approval]').click();
 await held.promise;
 // Queuing a file save returns the form to read-only. Edit again while
 // the approval response is deliberately held by the fixture.
 await page.locator('#file-save-form [data-action=form-settings-edit]').click();
 await editor.fill('typed while waiting');
 release.resolve();
 await card('Save draft.txt').filter({hasText:'已执行'}).waitFor();
 assert.equal(await editor.inputValue(),'typed while waiting');
 assert.equal(await readFile(join(root,'draft.txt'),'utf8'),'unsaved');
 await page.setViewportSize({width:880,height:640});
 assert.equal(await editor.inputValue(),'typed while waiting');
 await page.locator('#file-save-form button[type=submit]').click();
 await card('Save draft.txt').locator('[data-action=execute-approval]').click();
 await editor.waitFor({state:'detached'});
 assert.equal(await readFile(join(root,'draft.txt'),'utf8'),'typed while waiting');
});

test('workspace editor keeps the exact reviewed bytes and path through the real approval API',{timeout:60000},async t=>{
  const home=await mkdtemp(join(tmpdir(),'melo-file-publication-'));
  const child=spawn(process.execPath,['src/server.js','--host','127.0.0.1','--port','0'],{
    env:{...process.env,MELO_HOME:home,MELO_TEST_MODE:'1',MELO_MEMORY_RUNTIME:'0',MELO_DREAMING_ENABLED:'0'},
    stdio:['ignore','pipe','pipe'],
  });
  const closed=once(child,'exit');
  let browser;
  t.after(async()=>{try{await browser?.close();}finally{child.kill('SIGTERM');await closed;await rm(home,{recursive:true,force:true});}});
  const base=await new Promise((resolve,reject)=>{
    let log='';
    const timer=setTimeout(()=>reject(Error('Startup timeout')),15000);
    child.stdout.on('data',chunk=>{
      log+=chunk;
      const m=log.match(/listening at (http:\/\/127\.0\.0\.1:\d+)/);
      if(m){clearTimeout(timer);resolve(m[1]);}
    });
  });
  const post=async(path,body)=>{
    const response=await fetch(base+path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
    assert.equal(response.status,200,path);
    return response.json();
  };
  const chatId=(await post('/api/chats',{projectId:null,mode:'code'})).activeChat.id;
  const root=join(home,'workspaces','chats',chatId);
  const name=' notes.txt ';
  const secondId=(await post('/api/chats',{projectId:null,mode:'code'})).activeChat.id;
  const secondRoot=join(home,'workspaces','chats',secondId);
  await mkdir(secondRoot,{recursive:true});
  await writeFile(join(secondRoot,name),'other chat');
  await mkdir(root,{recursive:true});
  await writeFile(join(root,'needle.txt'),'search fallback');
  const readonly=[['partial.txt',Buffer.from('tail'.repeat(5000))],['binary',Buffer.from([1,0,3,255])]];
  for (const [file,bytes] of [...readonly,[name,'\r\nfirst\r\n'],[name.trim(),'sibling']]) await writeFile(join(root,file),bytes);
  await post('/api/settings',{selectedChatId:chatId,activeView:'chat',activeMode:'code',selectedFilePath:'notes.txt'});
  await post('/api/settings/local',{preferences:{interfaceLanguage:'zh-CN'}});
  browser=await launchTestChrome(chromium);
  const page=await browser.newPage({viewport:{width:1320,height:920}});
  const errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  page.setDefaultTimeout(10000);
  await page.goto(base);
  const inspector=page.locator('[data-action=toggle-code-inspector]');
  await inspector.waitFor();
  if(await inspector.getAttribute('aria-expanded')!=='true')await inspector.click();
  async function select(file){
    const pending=page.waitForResponse(r=>r.url().endsWith('/api/workspace/select-file'));
    await page.locator('[data-action=select-file][data-file-path="'+file+'"]').click();
    const response=await (await pending).json();
    const workspace=response.set?.workspace ?? response.workspace ?? (await (await fetch(base+'/api/bootstrap')).json()).workspace;
    assert.equal(workspace.selectedFile.path,file);
    await page.locator('[data-action=select-file].is-active[data-file-path="'+file+'"]').waitFor();
    return workspace.selectedFile;
  }
  const edit=page.locator('[data-action=start-edit-file]');
  const editor=page.locator('#selected-file-editor');
  const submit=page.locator('#file-save-form button[type=submit]');
  const proof=process.env.MELO_FILE_UI_PROOF;
  for(const [file,bytes] of readonly) {
    const opened=await select(file);
    assert.equal(opened.fileVersion,null);
    assert.equal(await edit.count(),0);
    assert.equal(await editor.count(),0);
    assert.deepEqual(await readFile(join(root,file)),bytes);
    if(proof) await page.screenshot({path:join(proof,'files-'+file+'.png')});
  }
  const original=await select(name);
  await edit.click();
  assert.equal(await editor.inputValue(),'\nfirst\n');
  await editor.fill('\nupdated\n');
  await select(name.trim());
  await edit.click();
  await editor.fill('independent draft');
  await select(name);
  assert.equal(await editor.count(),1);
  assert.equal(await editor.inputValue(),'\nupdated\n');
  await select(name.trim());
  assert.equal(await editor.inputValue(),'independent draft');
  await page.locator('#file-save-form [data-action=form-settings-cancel]').click();
  assert.equal(await editor.count(),0);
  await select(name);
  assert.equal(await editor.inputValue(),'\nupdated\n');
  const switchChat=async id=>{
    await page.locator('[data-action=open-chat][data-chat-id="'+id+'"]').first().click();
    await page.locator('[data-action=open-chat-files][data-chat-id="'+id+'"]').waitFor({state:'attached'});
    if(await inspector.getAttribute('aria-expanded')!=='true')await inspector.click();
    await select(name);
  };
  await switchChat(secondId);
  await edit.click();
  assert.equal(await editor.inputValue(),'other chat');
  await editor.fill('independent chat');
  await switchChat(chatId);
  assert.equal(await editor.inputValue(),'\nupdated\n');
  await page.locator('[data-view=search]').first().click();
  await page.locator('#global-search').fill('needle');
  await page.locator('[data-action=open-search-result]').filter({hasText:'needle.txt'}).first().click();
  await page.locator('[data-action=select-file].is-active[data-file-path="needle.txt"]').waitFor();
  await select(name);
  assert.equal(await editor.inputValue(),'\nupdated\n');
  const pending=page.waitForRequest(r=>r.url().endsWith('/api/approvals'));
  await submit.click();
  const payload=(await pending).postDataJSON().payload;
  assert.equal(payload.filePath,name);
  assert.equal(payload.fileVersion,original.fileVersion);
  assert.equal(payload.content,'\r\nupdated\r\n');
  assert.equal(await readFile(join(root,name),'utf8'),'\r\nfirst\r\n');
  await page.locator('[data-action=execute-approval]').click();
  await editor.waitFor({state:'detached'});
  assert.equal(await readFile(join(root,name),'utf8'),'\r\nupdated\r\n');
  assert.equal(await readFile(join(root,name.trim()),'utf8'),'sibling');
  assert.equal(await readFile(join(secondRoot,name),'utf8'),'other chat');
  await switchChat(secondId);
  assert.equal(await editor.inputValue(),'independent chat');
  await switchChat(chatId);
  assert.equal(await editor.count(),0);
  await page.setViewportSize({width:880,height:640});
  await edit.click();
  await editor.fill('keep draft');
  await writeFile(join(root,name),'outside change');
  const rejected=page.waitForResponse(r=>r.url().endsWith('/api/approvals'));
  await submit.click();
  assert.equal((await rejected).status(),409);
  await page.locator('#file-save-form [role=alert]').waitFor();
  assert.equal(await editor.inputValue(),'keep draft');
  assert.equal(await readFile(join(root,name),'utf8'),'outside change');
  assert.equal(await page.locator('[data-action=execute-approval]').count(),0);
  if(proof) await page.screenshot({path:join(proof,'files-conflict.png')});
  assert.deepEqual(errors,[]);
});
