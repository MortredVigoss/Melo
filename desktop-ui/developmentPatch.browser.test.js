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
