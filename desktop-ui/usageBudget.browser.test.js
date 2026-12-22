import test from 'node:test';
import assert from 'node:assert/strict';
import { journey } from '../src/testSupport/e2e/journey.js';

const KEY = 'fixture-secret', MODEL = 'unlisted-model';
const BUDGET = [['limit.day.cost', '10.25'], ['limit.day.requests', '0'], ['price.input.1000000', '1.25'], ['price.output.1000000', '2.5'], ['price.cached.1000000', '0.1'], ['price.cacheWrite.1000000', '1.5'], ['reserve.input', '1000'], ['reserve.output', '1000'], ['reserve.cached', '0'], ['reserve.cacheWrite', '0']];

test('connection budgets save through the live UI, retain secrets, and block a real request before dispatch', { timeout: 90_000 }, journey({
  entry: 'src/server.js', connected: false, locale: 'en',
}, async ({ melo, model, openPage }) => {
  await melo.post('/api/settings/llm/save', { id: 'future', providerId: 'custom', name: 'Future service', authMode: 'api-key', apiProtocol: 'chat-completions', apiKey: KEY, baseUrl: model.baseUrl, model: MODEL, revision: 0 });
  await melo.post('/api/settings/llm/activate', { id: 'future' });
  await melo.post('/api/settings', { activeView: 'model' });
  const page = await openPage({ viewport: { width: 1100, height: 760 } });
  page.setDefaultTimeout(12_000);
  const root = page.locator('[data-llm-connections]');
  await root.locator('[data-action=llm-edit]').click();
  await root.locator('[data-usage-budget] summary').first().click();
  await root.locator('[data-budget-prices] summary').click();
  await root.locator('[data-budget-reserve] summary').click();
  for (const [field, value] of BUDGET) await root.locator(`[data-budget-field="${field}"]`).fill(value);
  await root.locator('[data-action=llm-save]').click();
  await page.waitForFunction(() => !document.querySelector('[data-action=llm-save]'));
  const profile = (await melo.bootstrap()).settings.config.llmConnections.profiles.find(row => row.id === 'future');
  assert.equal(profile.usageBudget.prices[MODEL].meters.find(meter => meter.metric === 'input').price, 1.25);
  assert.equal(profile.usageBudget.limits.find(limit => limit.metric === 'cost').max, 10.25);
  assert.equal(profile.hasKey, true);
  assert.equal(profile.apiKey, undefined);

  const [response] = await Promise.all([
    page.waitForResponse(row => row.url() === `${melo.base}/api/settings/llm/test` && row.request().method() === 'POST'),
    root.locator('[data-action=llm-test]').click(),
  ]);
  const diagnosis = await response.json();
  assert.equal(diagnosis.ok, false);
  assert.equal(diagnosis.code, 'local_budget');
  assert.equal(diagnosis.error, 'A zero budget stops new requests. Increase or remove that limit to continue.');
  const status = root.locator('.llm-connection-status');
  await status.filter({ hasText: diagnosis.error }).waitFor();
  assert.match(await status.innerText(), /local budget/);
  assert.doesNotMatch(await status.innerText(), /[\u4e00-\u9fff]/);
  assert.equal((await melo.get('/api/settings/usage?id=future')).requests, 0);
  assert.deepEqual(model.requests, [], 'the blocked request never left Melo');
  assert.ok(!(await page.content()).includes(KEY));

  await page.setViewportSize({ width: 780, height: 560 });
  await root.locator('[data-action=llm-usage]').scrollIntoViewIfNeeded();
  await root.locator('[data-action=llm-usage]').click();
  await page.locator('[data-usage-summary]').waitFor();
  await page.reload();
  await root.waitFor();
  assert.equal(await root.locator('[name=model]').inputValue(), MODEL);
}));
