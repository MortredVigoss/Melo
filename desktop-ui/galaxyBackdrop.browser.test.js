import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp,rm,mkdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {chromium} from 'playwright-core';

test('chat and settings use a quiet glass surface without drawing a second galaxy', {timeout:90000}, async t=>{
 const home=await mkdtemp(join(tmpdir(),'melo-galaxy-'));let browser;
 const proof='.tmp/workspace-glass/screenshots';await mkdir(proof,{recursive:true});
 const child=spawn(process.execPath,['src/server.js','--host','127.0.0.1','--port','0'],{env:{...process.env,MELO_HOME:home,MELO_TEST_MODE:'1',MELO_MEMORY_RUNTIME:'0',MELO_DREAMING_ENABLED:'0'},stdio:['ignore','pipe','pipe']});
 const closed=once(child,'exit');
 t.after(async()=>{await browser?.close();child.kill('SIGTERM');await closed;await rm(home,{recursive:true,force:true});});
 const base=await new Promise((resolve,reject)=>{let log='';const timer=setTimeout(()=>reject(Error('Startup timeout '+log)),15000);child.stdout.on('data',chunk=>{log+=chunk;const m=log.match(/listening at (http:\/\/[^\s]+)/i);if(m){clearTimeout(timer);resolve(m[1].replace(/\/$/,''));}});child.stderr.on('data',chunk=>{log+=chunk;});});
 const post=async(path,body)=>{const r=await fetch(base+path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});assert.equal(r.status,200,path);return r.json();};
 await post('/api/settings/model',{productivityMcpsConsented:true});
 const chatId=(await post('/api/chats',{projectId:null,mode:'chat'})).activeChat.id;
 await post('/api/settings',{activeMode:'chat',activeView:'chat',selectedChatId:chatId});
 browser=await chromium.launch({executablePath:process.env.MELO_TEST_CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true});
 const page=await browser.newPage({viewport:{width:1440,height:900}}),errors=[];page.on('pageerror',e=>errors.push(e.message));
 const workspace = page.locator('.neural-shell:not(.is-overview) .neural-dashboard.workspace');
 const surface = async () => {
   await workspace.waitFor();
   return workspace.evaluate(element => {
     const veil = getComputedStyle(element, '::after');
     return {
       panel: getComputedStyle(element).backgroundImage,
       decoration: getComputedStyle(element, '::before').content,
       image: getComputedStyle(document.documentElement).getPropertyValue('--melo-galaxy'),
       loadedGalaxy: performance.getEntriesByType('resource').some(entry => entry.name.endsWith('/galaxyBackdrop.js')),
       veilZ: veil.zIndex,
       veilEvents: veil.pointerEvents,
     };
   });
 };
 await page.goto(base);
 const first = await surface();
 assert.equal(first.decoration, 'none');
 assert.equal(first.image, '');
 assert.equal(first.loadedGalaxy, false);
 assert.equal(first.veilZ, '-1');
 assert.equal(first.veilEvents, 'none');
 await page.locator('#composer').click();
 assert.equal(await page.evaluate(() => document.activeElement?.id), 'composer');
 await page.screenshot({path: join(proof, 'chat.png')});

 await post('/api/settings', {activeView: 'settings'});
 await page.reload();
 const card = page.locator('.local-settings-card').first();
 await card.waitFor();
 const cdp = await page.context().newCDPSession(page);
 for (const mode of ['no-preference', 'reduce']) {
   await cdp.send('Emulation.setEmulatedMedia', {features: [{name: 'prefers-reduced-transparency', value: mode}]});
   const panel = await surface();
   assert.equal(panel.decoration, 'none');
   assert.equal(panel.loadedGalaxy, false);
   const background = await card.evaluate(el => getComputedStyle(el).backgroundImage);
   assert.match(background, /linear-gradient/);
   if (mode === 'reduce') {
     assert.doesNotMatch(background, /rgba/);
   } else {
     assert.match(background, /rgba/);
     assert.match(panel.panel, /linear-gradient/);
   }
   await page.locator('[data-action=settings-edit]').click();
   await page.locator('[name=localName]').waitFor();
   await page.locator('[data-action=settings-cancel]').click();
   await page.screenshot({path: join(proof, 'settings-' + mode + '.png')});
 }
 assert.deepEqual(errors, []);
});
