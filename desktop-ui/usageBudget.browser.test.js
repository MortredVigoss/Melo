import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { launchTestChrome } from '../src/testSupport/testChrome.js';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp,mkdir,writeFile,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join,resolve } from 'node:path';

test('connection budgets save through the live UI, retain secrets, and block a real request before dispatch', {timeout:90000},async()=>{
  const home=await mkdtemp(join(tmpdir(),'melo-budget-ui-')),proof=resolve('.tmp/usage-budget-ui');
  await mkdir(join(home,'desktop'));await mkdir(proof,{recursive:true});
  await writeFile(join(home,'config.json'),JSON.stringify({authMode:'api-key',apiKey:'fixture-secret',baseUrl:'https://future.example/v1',model:'unlisted-model',activeLlmProfileId:'future',llmProfiles:{future:{id:'future',providerId:'custom',name:'Future service',authMode:'api-key',apiProtocol:'chat-completions',apiKey:'fixture-secret',baseUrl:'https://future.example/v1',model:'unlisted-model',revision:1}}}));
  await writeFile(join(home,'desktop/state.json'),JSON.stringify({settings:{activeView:'model'}}));
  const child=spawn(process.execPath,['src/server.js','--host','127.0.0.1','--port','0'],{cwd:resolve('.'),env:{...process.env,MELO_HOME:home,MELO_TEST_MODE:'1',MELO_MEMORY_RUNTIME:'0',MELO_DREAMING_ENABLED:'0'},stdio:['ignore','pipe','pipe']});
  const exited=once(child,'exit');let log='',browser;
  child.stderr.on('data',c=>log+=c);
  try {
    const base=await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(new Error(log.slice(-1000))),20000);child.stdout.on('data',c=>{log+=c;const m=log.match(/listening at (http:\/\/127\.0\.0\.1:\d+)/);if(m){clearTimeout(timer);resolve(m[1]);}});child.once('exit',()=>{clearTimeout(timer);reject(new Error(log.slice(-1000)));});});
    const post=async(path,body)=>{const r=await fetch(base+path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});const data=await r.json();assert.equal(r.status,200,JSON.stringify(data));return data;};
    await post('/api/settings/local',{preferences:{interfaceLanguage:'en'}});
    await post('/api/settings',{activeView:'model'});
    browser=await launchTestChrome(chromium);const page=await browser.newPage({viewport:{width:1100,height:760}});page.setDefaultTimeout(12000);
    const errors=[];page.on('pageerror',e=>errors.push(e.message));await page.goto(base);
    const root=page.locator('[data-llm-connections]');await root.waitFor();
    await root.locator('[data-action=llm-edit]').click();
    await root.locator('[data-usage-budget] summary').first().click();
    await root.locator('[data-budget-prices] summary').click();
    await root.locator('[data-budget-reserve] summary').click();
    for(const [key,value] of [['limit.day.cost','10.25'],['limit.day.requests','0'],['price.input.1000000','1.25'],['price.output.1000000','2.5'],['price.cached.1000000','0.1'],['price.cacheWrite.1000000','1.5'],['reserve.input','1000'],['reserve.output','1000'],['reserve.cached','0'],['reserve.cacheWrite','0']]) await root.locator(`[data-budget-field="${key}"]`).fill(value);
    await root.locator('[data-action=llm-save]').click();
    await page.waitForFunction(()=>!document.querySelector('[data-action=llm-save]'));
    const profile=(await (await fetch(base+'/api/bootstrap')).json()).settings.config.llmConnections.profiles.find(p=>p.id==='future');
    assert.equal(profile.usageBudget.prices['unlisted-model'].meters.find(m=>m.metric==='input').price,1.25);
    assert.equal(profile.usageBudget.limits.find(l=>l.metric==='cost').max,10.25);assert.equal(profile.hasKey,true);assert.equal(profile.apiKey,undefined);
    const [response]=await Promise.all([
      page.waitForResponse(r=>r.url()===base+'/api/settings/llm/test'&&r.request().method()==='POST'),
      root.locator('[data-action=llm-test]').click(),
    ]);
    const diagnosis=await response.json();
    assert.equal(diagnosis.ok,false);
    assert.equal(diagnosis.code,'local_budget');
    assert.equal(diagnosis.error,'A zero budget stops new requests. Increase or remove that limit to continue.');
    await page.waitForFunction(message=>document.querySelector('.llm-connection-status')?.textContent.includes(message),diagnosis.error);
    assert.match(await root.locator('.llm-connection-status').innerText(),/local budget/);
    assert.doesNotMatch(await root.locator('.llm-connection-status').innerText(),/[\u4e00-\u9fff]/);
    const summary=await (await fetch(base+'/api/settings/usage?id=future')).json();assert.equal(summary.requests,0);
    assert.ok(!(await page.content()).includes('fixture-secret'));
    await page.screenshot({path:join(proof,'desktop.png')});
    await page.setViewportSize({width:780,height:560});await root.locator('[data-action=llm-usage]').scrollIntoViewIfNeeded();await root.locator('[data-action=llm-usage]').click();await page.locator('[data-usage-summary]').waitFor();
    await page.screenshot({path:join(proof,'compact.png')});
    await page.reload();await root.waitFor();assert.equal(await root.locator('[name=model]').inputValue(),'unlisted-model');assert.deepEqual(errors,[]);
  } finally { await browser?.close();child.kill('SIGTERM');await exited;await rm(home,{recursive:true,force:true}); }
});
