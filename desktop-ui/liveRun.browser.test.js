import test from 'node:test';
import assert from 'node:assert/strict';
import { COMPLETE_CHECK } from '../src/testSupport/e2e/modelFixture.js';
import { journey } from '../src/testSupport/e2e/journey.js';

const POEM = '不要使用工具，写一首关于月亮的诗', SHORTER = '改成五言';
const SEARCH = '查一下以前的诗', ONLY = '只要五言';
const VERSE = ['床前', '明月', '光，', '疑是', '地上', '霜。'];
// This fixture does not verify a complete historical poem.
const PARTIAL_CHECK = JSON.stringify({ ...COMPLETE_CHECK, decision: 'partial', reasonType: 'unavailable', reason: 'The poem cannot be verified here.', requirements: [{ text: '找出以前的五言诗', kind: 'external_fact', status: 'unavailable', evidenceIds: [] }] });

const replyGate = Promise.withResolvers(), toolStarted = Promise.withResolvers(), toolGate = Promise.withResolvers();
const mentions = (request, text) => JSON.stringify(request.body).includes(text);

function searchHistory(request, id, query) {
  const definition = request.body.tools.find(tool => tool.name === 'search_history');
  assert.ok(definition, 'the fixture may only request a currently offered history tool');
  const names = Object.keys(definition.parameters.properties);
  return { toolCalls: [{ id, name: 'search_history', arguments: Object.fromEntries(names.map(name => [name, name === 'query' ? query : null])) }] };
}

async function reply(request, turns) {
  // The answers are held until the browser has sent its supplement: a slow
  // machine must not race against a fixed streaming duration.
  if (turns === 1) return { stream: [VERSE[0], replyGate.promise, ...VERSE.slice(1)] };
  if (!mentions(request, SEARCH)) return { stream: VERSE };
  if (!request.toolResults.length) {
    toolStarted.resolve();
    await toolGate.promise;
    return searchHistory(request, 'call_poems', '诗');
  }
  return request.toolResults.some(row => row.id === 'call_poems_replanned') ? { stream: VERSE } : searchHistory(request, 'call_poems_replanned', '五言诗');
}

// While a reply runs: the steps show in the chat, Agent/model stay changeable, and
// text typed into the composer is a supplement. A supplement arriving while a
// response is in flight invalidates that proposal and stays in the same turn.
test('a running reply shows its steps, keeps controls usable and takes a supplement', { timeout: 90_000 }, journey({
  entry: 'src/server.js', locale: 'zh-CN', model: { reply, internal: { check: () => PARTIAL_CHECK } },
}, async ({ melo, model, openPage }) => {
  const chatId = await melo.openChat();
  const page = await openPage();
  const composer = page.locator('#composer'), stop = page.locator('[data-action=stop-send]');
  // The stop button goes once the page has the saved turn.
  const settled = async count => {
    await stop.waitFor({ state: 'detached', timeout: 20_000 });
    const { activeChat } = await melo.bootstrap();
    assert.equal(activeChat.id, chatId);
    assert.deepEqual(activeChat.messages.map(message => message.role), ['user', 'assistant', 'user', 'assistant'].slice(0, count), 'a supplement stays in its turn');
    return activeChat.messages;
  };
  const supplement = async text => {
    await composer.fill(text);
    await composer.press('Enter');
    await page.locator('.run-steps-note').filter({ hasText: text }).waitFor({ timeout: 5000 });
  };

  await composer.fill(POEM);
  await page.locator('[data-form=composer] button[type=submit]').click();
  // Mid-reply: the stop button is there, steps render in the chat, and the controls are not locked.
  await stop.waitFor();
  assert.equal(await stop.evaluate(el => !!el.closest('[inert]')), false, 'click-to-send keeps stop interactive');
  await page.locator('.run-steps .run-step').first().waitFor({ timeout: 10_000 });
  const record = page.locator('.live-record'), summary = record.locator(':scope > summary').first();
  assert.equal(await record.getAttribute('open'), null);
  await summary.click();
  await record.locator('.activity-steps .run-step').first().waitFor();
  assert.ok(await record.locator('.activity-body').isVisible());
  assert.equal(await record.locator('.activity-steps .run-step-title').first().innerText(), '模型请求', 'a step has its name in the interface language, not the recorded one');
  const layout = await record.evaluate(el => {
    const outer = getComputedStyle(el), body = getComputedStyle(el.querySelector('.activity-body'));
    return [outer.backgroundColor, outer.backgroundImage, outer.boxShadow, outer.borderTopWidth, body.borderInlineStartWidth, parseFloat(body.paddingInlineStart)];
  });
  assert.deepEqual(layout.slice(0, 5), ['rgba(0, 0, 0, 0)', 'none', 'none', '0px', '1px']);
  assert.ok(layout[5] >= 10, 'expanded steps are indented beside a single vertical guide');
  await summary.click();
  const steps = page.locator('.run-steps');
  assert.ok(await steps.isVisible() && await steps.evaluate(el => { const box = el.getBoundingClientRect(); return box.top >= 0 && box.bottom <= innerHeight; }), 'steps are in view');
  assert.equal(await page.locator('[data-action=toggle-agent-selector]').isDisabled(), false, 'Agent selector stays usable');
  assert.equal(await page.locator('[data-action=toggle-voice-input]').isDisabled(), false, 'voice input stays usable');
  assert.match(await composer.getAttribute('placeholder'), /补充/);

  await supplement(SHORTER);
  assert.equal(await composer.inputValue(), '', 'the composer is cleared after a supplement');
  const before = model.turns().length;
  replyGate.resolve();
  // Even a plain draft must incorporate the amendment before it is delivered.
  const [question, answer] = await settled(2);
  assert.equal(question.content, `${POEM}\n\n补充：${SHORTER}`);
  assert.equal(answer.content, VERSE.join(''));
  assert.ok(model.turns().length > before && mentions(model.turns().at(-1), SHORTER), 'the supplement reached the model');

  // During a proposed tool step the supplement also stays in the same turn. A
  // new proposal must run before the model receives a real history result.
  await composer.fill(SEARCH);
  await composer.press('Enter');
  // The stop button is optimistic. This scenario specifically amends an
  // in-flight proposal, not the separately tested pre-dispatch queue.
  await toolStarted.promise;
  await supplement(ONLY);
  toolGate.resolve();
  const messages = await settled(4);
  assert.equal(messages[2].content, `${SEARCH}\n\n补充：${ONLY}`);

  const requests = model.requests.filter(request => mentions(request, SEARCH));
  assert.deepEqual(requests.map(request => request.kind), ['turn', 'turn', 'turn', 'check'], 'superseded proposal, replan, actual tool result and delivery check');
  const [proposal, replan, delivery, check] = requests;
  assert.equal(mentions(proposal, ONLY), false);
  assert.equal(proposal.toolResults.length, 0);
  assert.ok(mentions(replan, ONLY) && replan.toolResults.length === 1, 'the replan carries the superseded proposal receipt and supplement');
  assert.equal(JSON.parse(replan.toolResults[0].output).ok, false);
  assert.match(replan.toolResults[0].output, /REQUEST_CHANGED/);
  assert.equal(delivery.toolResults.length, 2);
  const executed = delivery.toolResults.find(row => row.id === 'call_poems_replanned');
  assert.ok(executed, 'the new proposal has a real tool receipt');
  assert.equal(JSON.parse(executed.output).ok, true, `the requested history lookup actually runs: ${executed.output}`);
  const records = messages[3].toolResults || [];
  assert.equal(records.some(row => row.toolCallId === 'call_poems'), false, 'the obsolete proposal has no actual tool execution');
  assert.equal(records.filter(row => row.toolCallId === 'call_poems_replanned' && row.ok).length, 1, 'only the new lookup is recorded as executed');
  assert.ok(mentions(check, ONLY), 'the delivery check retains the supplement');
  assert.equal(check.body.tools, undefined, 'delivery checks cannot execute tools');
}));
