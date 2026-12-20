import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { readFile } from 'node:fs/promises';
import { launchTestChrome } from '../src/testSupport/testChrome.js';

test('development confirmation and expanded patch belong to the same job and revision', async t => {
  const browser = await launchTestChrome(chromium);
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.route('**/*', async route => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/') return route.fulfill({ contentType: 'text/html', body: '<main></main>' });
    if (!/^\/[\w./-]+\.js$/.test(pathname) || pathname.includes('..')) return route.abort();
    return route.fulfill({ contentType: 'text/javascript', body: await readFile(pathname.startsWith('/shared/') ? pathname.slice(1) : 'desktop-ui' + pathname) });
  });
  await page.goto('http://local.test/');
  await page.evaluate(async () => {
    const { renderDevelopmentPanel, handleDevelopment } = await import('/features/development/panel.js');
    const { escapeHtml } = await import('/i18n.js');
    const { updateNeuralWorkspace } = await import('/neuralDom.js');
    const jobs = ['first', 'second'].map(id => ({ id, revision: 1, headSha: id + '1', status: 'awaiting_review',
      goal: id, baseSha: 'base', workspace: 'sample', tests: [], commands: [], sensitiveFiles: ['app.js'] }));
    window.approvals = [];
    let race = false, missing = false;
    const context = {
      escapeHtml,
      async api(path, options) {
        if (path === '/api/development/approve') {
          window.approvals.push(options.body);
          if (window.rejectApproval) throw new Error('Review version changed');
          return {};
        }
        if (path.startsWith('/api/development/jobs?')) {
          return { jobs: jobs.map(({id, goal, revision, status}) =>
            ({id, goal, revision, status: race && id === 'second' ? 'reviewing' : status})) };
        }
        if (path.startsWith('/api/development/releases?')) return { releases: [] };
        if (!path.startsWith('/api/development/job?')) throw Error(path);
        const job = structuredClone(jobs.find(j => j.id === new URL(path, location.href).searchParams.get('id')));
        if (path.includes('&compact=1')) {
          race = false;
          window.gotCompact = true;
          return { job, diff: '', runs: [] };
        }
        if (missing) return { job, diff: '', runs: [] };
        return { job, runs: [], diff: '--- a/app.js\n+++ b/app.js\n@@ -1 +1 @@\n-old\n+' + job.headSha };
      },
      render() { updateNeuralWorkspace(document.querySelector('main'), renderDevelopmentPanel(context)); },
    };
    window.openJob = id => handleDevelopment('development-open', { dataset: { id } }, context);
    window.revise = () => {
      jobs[1].revision++;
      jobs[1].headSha = 'second2';
      return handleDevelopment('development-refresh', { dataset: {} }, context);
    };
    window.advance = async noEvidence => {
      jobs[1].revision++;
      jobs[1].headSha = 'second' + jobs[1].revision;
      race = true; missing = noEvidence;
      await handleDevelopment('development-refresh', { dataset: {} }, context);
    };
    document.addEventListener('click', e => {
      if (e.target.dataset.action === 'development-approve')
        void handleDevelopment('development-approve', e.target, context);
    });
    window.redraw = context.render;
    context.render();
  });
  const details = page.locator('[data-patch-for]');
  const raw = details.locator('textarea');
  const preview = details.locator('.patch-preview');
  const check = async head => {
    assert.equal(await page.locator('[data-action=development-approve]').getAttribute('data-head'), head);
    assert.equal(await page.locator('[data-action=development-approve]').isDisabled(), true);
    assert.equal(await details.evaluate(el => el.open), false);
    assert.equal(await preview.textContent(), '');
    assert.equal(await raw.inputValue(), '');
    await details.locator(':scope > summary').click();
    await preview.getByText(head, { exact: false }).first().waitFor({ timeout: 2500 });
    await details.locator('.patch-raw summary').click();
    await page.waitForFunction(h => document.querySelector('.patch-raw textarea').value.endsWith(h), head, { timeout: 2500 });
  };
  await page.evaluate(() => window.openJob('first'));
  await check('first1');
  await page.evaluate(() => window.redraw());
  assert.ok((await raw.inputValue()).endsWith('first1'));
  await page.evaluate(() => window.openJob('second'));
  await check('second1');
  await page.evaluate(() => window.revise());
  await check('second2');
  const approve = page.locator('[data-action=development-approve]');
  await page.evaluate(() => window.advance(true));
  assert.ok(await page.evaluate(() => window.gotCompact));
  await details.locator(':scope > summary').click();
  await approve.evaluate(button => button.click());
  assert.ok(await approve.isDisabled());
  assert.deepEqual(await page.evaluate(() => window.approvals), []);
  await page.evaluate(() => window.advance(false));
  await check('second4');
  await page.evaluate(() => {
    document.querySelector('main').replaceChildren();
    window.redraw();
  });
  assert.equal(await details.evaluate(el => el.open), false);
  assert.ok(await approve.isDisabled(), 'remounting the panel loses the previously inspected preview');
  await check('second4');
  // The DOM closes immediately, before the queued toggle event.
  await approve.evaluate(button => {
    document.querySelector('[data-patch-for]').open = false;
    button.click();
  });
  await page.waitForFunction(() => document.querySelector('[data-action=development-approve]').disabled);
  assert.deepEqual(await page.evaluate(() => window.approvals), []);
  await check('second4');
  await page.evaluate(() => { window.rejectApproval = true; });
  await approve.click({timeout: 2500});
  await page.getByText('Review version changed', { exact:true }).waitFor({timeout:2500});
  assert.ok(await approve.isDisabled(), 'a rejected confirmation cannot reuse the old preview');
  assert.deepEqual(await page.evaluate(() => window.approvals), [{id: 'second', headSha: 'second4', revision: 4}]);
  await page.evaluate(() => { window.rejectApproval = false; window.approvals = []; });
  await check('second4');
  await approve.evaluate(button => { button.click(); button.click(); });
  assert.deepEqual(await page.evaluate(() => window.approvals), [{id: 'second', headSha: 'second4', revision: 4}]);
});

test('RSI draft, estimates, opt-in suggestions, confirmation and recovery work at narrow and desktop sizes',async t=>{
  const browser=await launchTestChrome(chromium);
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:390,height:820}});
  page.setDefaultTimeout(5000);
  const errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  const links=(await readFile('desktop-ui/index.html','utf8')).match(/<link rel="stylesheet"[^>]*>/g).join('');
  await page.route('**/*',async route=>{
    const {pathname}=new URL(route.request().url());
    if(pathname==='/') return route.fulfill({contentType:'text/html',body:
      '<!doctype html><meta charset="utf-8">'+links+'<div class="neural-dashboard"><main class="page" style="overflow:auto;height:100vh"></main></div>'});
    if(!/^\/[\w./-]+\.(css|js)$/.test(pathname)||pathname.includes('..')) return route.abort();
    return route.fulfill({contentType:pathname.endsWith('.css')?'text/css':'text/javascript',
      body:await readFile(pathname.startsWith('/shared/') ? pathname.slice(1) : 'desktop-ui'+pathname)});
  });
  await page.goto('http://local.test/');
  const {iterationLimits}=await import('../src/development/iteration.js');
  await page.evaluate(async limits=>{
    const {renderDevelopmentPanel,handleDevelopment}=await import('/features/development/panel.js');
    const {escapeHtml,setLanguage}=await import('/i18n.js');
    const {updateNeuralWorkspace}=await import('/neuralDom.js');
    setLanguage('zh-CN');
    const signals={enabled:false,issues:[{id:'signal_1',kind:'image_plan_changed',status:'open',risk:'high',
      version:'4'.repeat(64),count:2}],invalid:0};
    const job={id:'dev_rsi',goal:'支持多任务检查的示范调整，用来验证面板中的长文本不会挤压窄屏。'.repeat(4),repository:'local/repo',branch:'trial',baseSha:'b'.repeat(40),headSha:'h'.repeat(40),
      status:'awaiting_merge',revision:1,tests:[],commands:[],generation:1,promoted:true,promotion:{valid:true},
      iteration:{mode:'transfer',generation:1,role:'initial',attempts:[],maxAttempts:3,charged:10,tokenLimit:45000,
        comparisonState:'recorded',assessment:{promotable:true,decision:'quality-improved',wins:2,losses:0,bothPassed:10,bothFailed:0,invalid:0,distinctTasks:12}}};
    window.writes=[];
    const context={escapeHtml,profiles:[{id:"writer"},{id:"reviewer"}],async api(path,opts) {
      if(opts) window.writes.push({path,...opts.body});
      if(path.includes('/jobs?')) return {jobs:[job],iterationLimits:limits};
      if(path.includes('/job?')) return {job:structuredClone(job),diff:'',runs:[]};
      if(path.includes('/releases?')) return {releases:[{head:job.headSha,target:'mac',phase:'interrupted',canRecover:true,key:'k'}]};
      if(path.endsWith('/signals')) {
        if(opts?.body.action==='proposal') return {...signals.issues[0],probe:{group:'image',seed:17},goal:'Signal goal',commands:[['node','--check','src/test.js']]};
        return structuredClone(signals);
      }
      if(path.endsWith('/create')) return job;
      if(path.endsWith('/integrate')) {
        job.revision++;
        job.integration={merged:job.headSha};
        return {};
      }
      throw Error(path);
    },render(){updateNeuralWorkspace(document.querySelector('main'),renderDevelopmentPanel(context));}};
    document.addEventListener('click',e=>{
      const trigger=e.target.closest('[data-action]');
      if(trigger) void handleDevelopment(trigger.dataset.action,trigger,context);
    });
    context.render();
  },iterationLimits);
  const act = op => page.locator('[data-action="development-'+op+'"]');
  const input = key => page.locator('[name="'+key+'"]');
  const text = () => page.locator('[data-development-estimate]').textContent();
  const fits = async () => assert.deepEqual(await page.evaluate(()=>[...document.querySelectorAll('main,[data-development-panel],[data-development-form]')]
    .filter(e=>e.scrollWidth>e.clientWidth+1).map(e=>[e.tagName,e.scrollWidth,e.clientWidth])),[]);
  await act('open').waitFor();
  await page.locator('[data-neural-key="draft-development"]>summary').click();
  await input('repository').fill('local/repo');
  await input('agentId').selectOption('writer');
  await input('reviewerId').selectOption('reviewer');
  await input('goal').fill('Preserve my regular draft');
  await page.locator('[data-development-iteration]>summary').click();
  await input('nextGoal').fill('Compare');
  assert.ok(await act('create').isDisabled());
  await input('acceptance').fill('true');
  await input('repetitions').fill('3');
  assert.match(await text(),/540,000/);
  assert.ok(await act('create').isDisabled());
  await input('nextGoal').fill('');
  await input('acceptance').fill('');
  assert.ok(await act('create').isEnabled());
  await act('transfer').click();
  await input('transferTasks').selectOption('12');
  await input('parentId').selectOption('dev_rsi');
  assert.match(await text(),/248,000/);
  assert.ok(await act('create').isDisabled());
  await input('transferTokens').fill('248000');
  assert.ok(await act('create').isEnabled());
  await page.locator('[name="nativeMode"]').evaluate(el => el.closest('details').open=true);
  await input('nativeMode').selectOption('worker');
  await input('requiredControl').fill('fixture-control');
  await fits();
  await act('create').click();
  await act('decision-merge').waitFor();
  assert.equal((await page.evaluate(()=>window.writes))[0].iteration.parentId,'dev_rsi');
  assert.equal((await page.evaluate(()=>window.writes))[0].simulator.requiredControl,'fixture-control');
  await act('regular').click();
  assert.equal(await input('goal').inputValue(),'Preserve my regular draft');
  // A trace with a synthetic probe must never inherit an existing
  // comparison script or stay in transfer mode on adoption.
  await page.locator('[data-development-iteration]').evaluate(el=>{el.open=true;});
  await input('nextGoal').fill('Existing comparison');
  await input('acceptance').fill('true');
  await act('signal-load').click();
  await page.locator('[data-neural-key="signal-signal_1"]>summary').click();
  await act('signal-propose').click();
  assert.equal(await input('goal').inputValue(),'Preserve my regular draft');
  await act('transfer').click();
  await act('signal-adopt').click();
  assert.equal(await input('goal').inputValue(),'Signal goal');
  assert.equal(await input('nextGoal').count(),0);
  assert.equal(await act('transfer').count(),0);
  await act('create').click();
  const repair=(await page.evaluate(()=>window.writes.filter(w=>w.path.endsWith('/create')))).at(-1);
  assert.equal(repair.issueId,'signal_1');
  assert.equal(repair.iteration,null);
  await act('decision-merge').click();
  await page.locator('[data-promotion-confirm]').waitFor();
  await fits();
  await act('refresh').click();
  assert.equal(await act('decision-confirm-merge').count(),0);
  assert.deepEqual(await page.evaluate(()=>window.writes.filter(row=>row.path.endsWith('/integrate'))),[]);
  await page.setViewportSize({width:1120,height:850});
  await act('decision-merge').click();
  await act('decision-confirm-merge').click();
  await act('decision-push').waitFor();
  await act('decision-push').click();
  await act('decision-cancel').click();
  assert.deepEqual(await page.evaluate(()=>window.writes.filter(row=>row.path.endsWith('/integrate')).map(r=>r.operation)),['merge']);
  assert.ok(await act('release-rollback').isVisible());
  await fits();
  assert.deepEqual(errors,[]);
});

test('contract checks only run on request and preserve the repair boundary on phone and desktop widths',async t=>{
  const {createServer}=await import('node:http');
  const {mkdtemp,rm}=await import('node:fs/promises');
  const {tmpdir}=await import('node:os');
  const {join}=await import('node:path');
  const {iterationLimits}=await import('../src/development/iteration.js');
  const repository=await mkdtemp(join(tmpdir(),'melo-development-ui-'));
  const writes=[], errors=[];
  const issue={id:'signal_'+'c'.repeat(24),kind:'contract_failure',status:'open',count:1,version:'a'.repeat(40),
    contract:{caseId:'budget.A+B+A-A-',seed:0,evidenceHash:'3'.repeat(64)}};
  const job={id:'dev_repair',goal:'Repair',repository,revision:1,status:'created',commands:[],tests:[],
    regression:{caseId:issue.contract.caseId,seed:0,status:'planned'}};
  const links=(await readFile('desktop-ui/index.html','utf8')).match(/<link rel="stylesheet"[^>]*>/g).join('');
  let replayed=false,created=false,broken=false;
  const server=createServer(async(req,res)=>{
    const path=new URL(req.url,'http://127.0.0.1').pathname;
    if(path==='/'){
      res.setHeader('content-type','text/html; charset=utf-8');
      return res.end('<!doctype html>'+links+'<div class="neural-dashboard"><main class="page" style="overflow:auto;height:100vh"></main></div>');
    }
    if(!path.startsWith('/api/development/')){res.writeHead(404);return res.end();}
    let data='';
    for await(const chunk of req)data+=chunk;
    const body=data?JSON.parse(data):{};
    if(req.method==='POST') writes.push({path,...body});
    const send=value=>{res.setHeader('content-type','application/json');res.end(JSON.stringify(value));};
    if(path.endsWith('/jobs'))return send({jobs:created?[job]:[],iterationLimits});
    if(path.endsWith('/signals')){
      if(body.action==='proposal')return send({...issue,goal:'Review contract',commands:[['node','scripts/verify-contracts.js']]});
      return send({enabled:false,issues:[issue],invalid:0});
    }
    if(path.endsWith('/contracts')){
      const pass=body.action==='replay' && replayed;
      if(body.action==='replay')replayed=true;
      return send({version:issue.version,total:2,seed:0,passed:broken||pass,reportId:'d'.repeat(64),
        privateDetails:'NO_PRIVATE_PAYLOAD',failures:pass?[]:[{id:issue.contract.caseId,issueId:issue.id,
          rule:'independent-rule',minimal:['A+','<img src=x onerror="window.injected=true">','A-']}]});
    }
    if(path.endsWith('/create')){created=true;return send(job);}
    if(path.endsWith('/job'))return send({job,diff:'',runs:[]});
    if(path.endsWith('/releases'))return send({releases:[]});
    res.writeHead(400);res.end();
  });
  t.after(async()=>{server.closeAllConnections();server.close();await rm(repository,{recursive:true,force:true});});
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  const browser=await launchTestChrome(chromium);
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:390,height:820}});
  page.setDefaultTimeout(5000);
  page.on('pageerror',error=>errors.push(error.message));
  const origin='http://127.0.0.1:'+server.address().port;
  await page.route('**/*',async route=>{
    const url=new URL(route.request().url()), path=url.pathname;
    if(url.origin!==origin)return route.abort();
    if(path==='/'||path.startsWith('/api/'))return route.continue();
    if(!/^\/[\w./-]+\.(css|js)$/.test(path)||path.includes('..'))return route.abort();
    return route.fulfill({contentType:path.endsWith('.css')?'text/css':'text/javascript',
      body:await readFile(path.startsWith('/shared/')?path.slice(1):'desktop-ui'+path)});
  });
  await page.goto(origin);
  await page.evaluate(async()=>{
    const {renderDevelopmentPanel,handleDevelopment}=await import('/features/development/panel.js');
    const {escapeHtml,setLanguage}=await import('/i18n.js');
    const {updateNeuralWorkspace}=await import('/neuralDom.js');
    setLanguage('zh-CN');
    const context={escapeHtml,profiles:[{id:"writer"},{id:"reviewer"}],async api(path,options){
      const response=await fetch(path,options?{method:options.method,body:JSON.stringify(options.body)}:{});
      if(!response.ok)throw Error('Unexpected request');
      return response.json();
    },render(){updateNeuralWorkspace(document.querySelector('main'),renderDevelopmentPanel(context));}};
    document.addEventListener('click',e=>{
      const trigger=e.target.closest('[data-action]');
      if(trigger)void handleDevelopment(trigger.dataset.action,trigger,context);
    });
    context.render();
  });
  const act=op=>page.locator('[data-action="development-'+op+'"]');
  const input=name=>page.locator('[name="'+name+'"]');
  const report=page.locator('[data-contract-report]');
  const fits=async()=>assert.deepEqual(await page.evaluate(()=>[...document.querySelectorAll(
    'main,[data-development-panel],[data-development-form],[data-development-contracts],[data-contract-report],[data-contract-regression]')]
    .filter(el=>el.scrollWidth>el.clientWidth+1).map(el=>[el.tagName,el.scrollWidth,el.clientWidth])),[]);
  await page.getByText('暂无开发作业').waitFor();
  assert.deepEqual(writes,[]);
  await act('contract-scan').click();
  await page.getByText('请先填写仓库根目录和容器镜像。').waitFor();
  await input('repository').fill(repository);
  await input('image').fill('fixture:local');
  await input('contractSeed').fill('4294967296');
  await act('contract-scan').click();
  await page.getByText(/随机种子须为/).waitFor();
  assert.deepEqual(writes,[]);
  await input('contractSeed').fill('0');
  await act('contract-scan').evaluate(el=>{el.click();el.click();});
  await report.getByText('发现不符合契约的用例').waitFor();
  assert.deepEqual(writes,[{path:'/api/development/contracts',action:'scan',repository,image:'fixture:local',seed:0}]);
  await report.locator('summary').first().click();
  assert.equal(await report.locator('img').count(),0);
  assert.match(await report.innerText(),/<img src=x/);
  assert.doesNotMatch(await page.locator('main').textContent(),/NO_PRIVATE_PAYLOAD/);
  await page.locator('[data-development-signals] details[data-neural-key] > summary').click();
  await fits();
  await act('contract-replay').click();
  await report.getByText('已复现',{exact:true}).waitFor();
  assert.deepEqual(writes.at(-1),{path:'/api/development/contracts',action:'replay',repository,image:'fixture:local',issueId:issue.id});
  await act('contract-replay').click();
  await report.getByText('本次未复现').waitFor();
  assert.equal(await act('decision-promote').count(),0);
  await page.setViewportSize({width:1120,height:850});
  broken=true;
  await act('contract-scan').click();
  await page.getByText('检查回执不完整，请重新核对。').waitFor();
  assert.equal(await report.count(),0);
  await act('signal-propose').click();
  await act('signal-adopt').click();
  await page.getByText(/将用原始用例核对修复/).waitFor();
  assert.equal(await input('goal').inputValue(),'Review contract');
  assert.equal(await act('transfer').count(),0);
  assert.equal(await page.locator('[data-development-iteration]').count(),0);
  assert.equal(created,false);
  await act('create').click();
  await page.getByText(/请选择 · 实施 Agent/).waitFor();
  assert.equal(created,false);
  await input('agentId').selectOption('writer');
  await input('reviewerId').selectOption('writer');
  await act('create').click();
  assert.equal(created,false);
  await input('reviewerId').selectOption('reviewer');
  await act('create').click();
  await page.locator('[data-contract-regression]').getByText('待复现').waitFor();
  assert.equal(writes.at(-1).iteration,null);
  assert.equal(writes.at(-1).issueId,issue.id);
  assert.deepEqual(writes.map(item=>item.action||item.path),['scan','replay','replay','scan','proposal','/api/development/create']);
  await fits();
  assert.deepEqual(errors,[]);
});
