import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { capabilitiesFromAtoms } from '../src/domain/agent/capabilityElevation.js';
import { journey } from '../src/testSupport/e2e/journey.js';

const { texts } = JSON.parse(await readFile(new URL('../shared/protocol/agent-loop.json', import.meta.url), 'utf8')).capabilityElevation;

// Capability elevation end to end (2026-10-20): Melo (main) delegates to
// Builder, an Agent the user created (the built-in lanes are no delegation
// targets since 2026-11-07, src/shared/userAgents.js); Builder needs 『知识与记忆』, which main lacks but Builder's own
// settings allow → the prompt card appears in the chat → «本对话 24 小时» →
// the tool runs and the reply completes → the grant is listed on Builder's
// Agent page → revoke empties the list and the ledger.
test('beyond-parent prompt → approve → tool runs → grant listed → revoke', { timeout: 120_000 }, journey({
  entry: 'src/server.js', locale: 'zh-CN',
  state: { agentProfiles: {
    main: { id: 'main', capabilities: capabilitiesFromAtoms(['readFiles', 'delegate']), collaboration: { canDelegate: true, delegateTargets: ['custom-builder'] } },
    'custom-builder': { id: 'custom-builder', name: 'Builder', capabilities: capabilitiesFromAtoms(['readFiles', 'knowledgeMemory']) },
  } },
  model: {
    reply: ({ toolResults }) => toolResults.length ? '主 Agent 已完成。'
      : { toolCalls: [{ name: 'delegate', arguments: { agentId: 'custom-builder', task: '查一下以前的对话', instructions: null } }] },
    // Builder's own requests carry its role prompt, not the main one. Its last one, the report, has no tools.
    internal: { other: ({ tools, toolResults }) => toolResults.length || !tools.length ? 'Builder 查完了。'
      : { toolCalls: [{ name: 'search_history', arguments: { query: '月亮', limit: null, after: null, chatId: null, scope: null } }] } },
  },
}, async ({ melo, model, openPage }) => {
  await melo.openChat();
  const page = await openPage();
  const errors = [], failed = [];
  // Headless Chrome asks for /favicon.ico on its own (the native WebView does not); that 404 is not the page's.
  page.on('console', message => { if (message.type() === 'error' && !/favicon\.ico$/.test(message.location()?.url || '')) errors.push(`${message.text()} ${message.location()?.url || ''}`); });
  page.on('response', response => { if (response.status() >= 400) failed.push(`${response.status()} ${new URL(response.url()).pathname}`); });
  await page.reload(); // The harness opens the page before the listeners exist; they have to see a load as well.
  const composer = page.locator('#composer');
  await composer.fill('请让 Builder 查一下以前的对话');
  await composer.press('Enter');

  // The prompt card: beyond the parent, inside Builder's own settings.
  const card = page.locator('.capability-prompt-shell');
  await card.waitFor({ timeout: 20_000 });
  const copy = await card.textContent();
  assert.match(copy, /需要『知识与记忆』，.*没有这个能力/);
  assert.ok(copy.includes(texts.toolLine.replace('{tool}', 'search_history')), 'the card names the tool in the words all apps share');
  const options = await card.locator('[data-action="capability-request-respond"]').allTextContents();
  assert.deepEqual(options.map(text => text.trim()), ['仅本次任务', '本对话 24 小时', '拒绝']);
  assert.equal(await page.locator('[role=dialog][aria-labelledby^="capability-prompt-title"]').count(), 1);
  assert.equal(await page.evaluate(() => document.activeElement?.dataset?.decision), 'run', 'the first option has keyboard focus');
  await card.locator('[data-decision="project"]').click();
  await card.waitFor({ state: 'detached', timeout: 10_000 });

  // The tool ran inside Builder's loop and the turn finished. At the member's
  // token allowance the result arrives as an observation in the report request
  // instead of a tool output.
  await page.locator('[data-action=stop-send]').waitFor({ state: 'detached', timeout: 30_000 });
  const searched = ({ toolResults, tools, userText }) => tools.length ? toolResults.some(result => JSON.parse(result.output).ok === true)
    : JSON.parse(userText).observations.some(row => row.name === 'search_history' && row.ok === true && row.executed === true && row.text?.trim());
  assert.ok(model.requests.some(request => request.kind === 'other' && searched(request)), 'Builder got the successful search_history result');
  assert.equal((await melo.bootstrap()).activeChat.messages.at(-1).role, 'assistant');
  const grants = async () => (await melo.get('/api/capability-grants')).grants;
  assert.deepEqual((await grants()).map(grant => [grant.agentId, grant.scope, grant.atoms.join()]), [['custom-builder', 'chat', 'knowledgeMemory']]);

  // Builder's Agent page lists it; revoke empties the list and the ledger.
  await melo.post('/api/settings', { activeView: 'agent', selectedAgentId: 'custom-builder', selectedAgentScope: 'global' });
  await page.reload();
  const row = page.locator('.capability-grant-row').first();
  await row.waitFor({ timeout: 10_000 });
  assert.match(await row.textContent(), /知识与记忆[\s\S]*本对话 24 小时/);
  await row.locator('[data-action="capability-grant-revoke"]').click();
  await row.waitFor({ state: 'detached', timeout: 10_000 });
  await page.locator('.capability-grants').filter({ hasText: '这个 Agent 还没有临时授权' }).waitFor({ timeout: 10_000 });
  assert.deepEqual(await grants(), []);
  assert.deepEqual(failed, []);
  assert.deepEqual(errors, []);
}));
