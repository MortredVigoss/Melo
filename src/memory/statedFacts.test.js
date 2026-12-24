import test from 'node:test';
import assert from 'node:assert/strict';
import { filterActiveFacts, maybeExtractSessionMemory, mergeMemoryFacts } from './sessionMemory.js';

const at = minute => new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString();
const chatOf = (texts, extra = {}) => ({ id: 'c', source: 'telegram', agentId: 'main', sessionMemory: [], messages: texts.flatMap((content, index) => [
  { id: 'u' + index, role: 'user', senderId: '7', content, createdAt: at(index * 2) }, { id: 'a' + index, role: 'assistant', content: 'ok', createdAt: at(index * 2 + 1) }]), ...extra });
const words = ['danke', 'weiter', 'gut', 'ja', 'noch was', 'fertig', 'Ich wohne jetzt in Graz', 'I prefer tea.'];
const answer = [{ fact: 'User lives in Graz', category: 'identity', sourceMessageId: 'u6', attribute: 'home_location', value: 'Graz', status: 'current' },
  { fact: 'User keeps notes', category: 'user_preference', sourceMessageId: 'u7', attribute: 'nonsense', value: 'x', status: 'odd' }, { fact: 'made up', sourceMessageId: 'a7' }];
const local = { authMode: 'local', apiProtocol: 'chat-completions', baseUrl: 'http://127.0.0.1:11434/v1', model: '' };
const reply = (seen, value = answer) => async options => { seen.push(options); return typeof value === 'function' ? value(options) : JSON.stringify(value); };
async function extract(config, replyFn, env = {}) {
  const saved = Object.fromEntries(Object.keys(env).map(name => [name, process.env[name]]));
  Object.assign(process.env, env);
  try { const chat = chatOf(words); await maybeExtractSessionMemory(chat, { config, replyFn }); return chat; }
  finally { for (const [name, value] of Object.entries(saved)) if (value === undefined) delete process.env[name]; else process.env[name] = value; }
}

test('the extraction states what a fact is about, and the rules no longer add to it', async () => {
  const seen = [], cloud = { authMode: 'api-key', baseUrl: 'https://main.invalid/v1', model: 'm' };
  const chat = await extract({ ...cloud, interpretation: { memory: 'model' } }, reply(seen));
  assert.match(seen[0].systemPrompt, /"attribute"/);
  assert.deepEqual(chat.sessionMemory.map(row => [row.fact, row.attribute, row.value, row.status, row.subjectKey]), [['User lives in Graz', 'home_location', 'Graz', 'current', 'home_location'], ['User keeps notes', undefined, undefined, 'current', undefined]]);
  const plain = [], before = await extract(cloud, reply(plain));
  assert.doesNotMatch(plain[0].systemPrompt, /"attribute"/); assert.ok(before.sessionMemory.some(row => row.fact === 'User prefer tea')); assert.ok(before.sessionMemory.every(row => row.status === undefined));
});

test('offline the model on this machine reads; without one the rules do, and a model that fails records nothing', async () => {
  const model = { ...local, interpretation: { memory: 'model' } }, offline = { MELO_OFFLINE_ONLY: '1' };
  const seen = [], chat = await extract(model, reply(seen), offline);
  assert.deepEqual([seen.length, seen[0].authMode, seen[0].baseUrl.startsWith('http://127.0.0.1:11434'), seen[0].nativeWebSearchEnabled], [1, 'local', true, false]); assert.equal(chat.sessionMemory[0].status, 'current');
  const rules = []; await extract(local, reply(rules), offline); assert.equal(rules.length, 0, 'the default asks no model offline');
  const remote = []; await extract({ authMode: 'api-key', baseUrl: 'https://main.invalid/v1', interpretation: { memory: 'model' } }, reply(remote), offline); assert.equal(remote.length, 0, 'offline never leaves this machine');
  const off = []; await extract(model, reply(off), { ...offline, MELO_OFFLINE_DISABLE_LLM: '1' }); assert.equal(off.length, 0);
  assert.ok((await extract(model, reply([]), { ...offline, MELO_OFFLINE_DISABLE_LLM: '1' })).sessionMemory.some(row => row.fact === 'User prefer tea'), 'nobody could be asked');
  // The position stays, so the same messages are read again after the next answer.
  const cloud = { authMode: 'api-key', baseUrl: 'https://main.invalid/v1', model: 'm', interpretation: { memory: 'model' } }, broken = () => { throw new Error('x'); };
  for (const [config, value, env] of [[model, () => 'no list', offline], [cloud, () => 'no list'], [cloud, broken]]) {
    const failed = await extract(config, reply([], value), env);
    assert.deepEqual([failed.sessionMemory, failed.memoryLastExtractedAtCount], [[], undefined]);
    assert.equal(await maybeExtractSessionMemory(failed, { config, replyFn: reply([]) }), true); assert.equal(failed.sessionMemory[0].fact, 'User lives in Graz');
  }
});

const stated = (fact, value, status = 'current', extra = {}) => ({ fact, category: 'identity', attribute: 'home_location', subjectKey: 'home_location', value, status, sourceSenderId: '7', ...extra });
const active = rows => filterActiveFacts(rows, Date.now() + 1).map(row => row.fact);

test('what no longer holds replaces nothing and ends the same value where it is still kept', () => {
  const graz = mergeMemoryFacts([], [stated('lives in Graz', 'Graz')]);
  const both = mergeMemoryFacts(graz, [stated('lived in Wien', 'Wien', 'historical')]);
  assert.deepEqual([both.length, active(both)], [2, ['lives in Graz', 'lived in Wien']], 'with nothing to end it is kept, not lost');
  assert.equal(mergeMemoryFacts(both, [stated('lived in Wien', 'Wien', 'historical')]).length, 2, 'history is kept once');
  const tea = { fact: 'User prefers tea', category: 'user_preference', status: 'current', sourceSenderId: null };
  assert.deepEqual(active(mergeMemoryFacts(mergeMemoryFacts([], [tea]), [{ ...tea, status: 'historical' }])), [], 'the same words can come back as no longer true');
  const works = { fact: 'User works nights', category: 'identity', sourceSenderId: '7' };
  assert.deepEqual(active(mergeMemoryFacts([{ ...works, status: 'current', statedAt: at(1) }], [{ ...works, status: 'historical', statedAt: at(2) }, { ...works, status: 'current', statedAt: at(3) }])), ['User works nights'], 'the same words can end and begin again');
  assert.equal(mergeMemoryFacts(both, [stated('used to live in Wien', 'Wien', 'historical')]).length, 2, 'one sentence read twice in other words is one memory');
  const early = { statedAt: at(1) }, late = { statedAt: at(9) }, now = mergeMemoryFacts([], [stated('lives in Wien', 'Wien', 'current', late)]);
  assert.deepEqual(active(mergeMemoryFacts(now, [stated('once lived in Wien', 'Wien', 'historical', early)])), ['lives in Wien'], 'an older sentence ends nothing newer');
  const ended = mergeMemoryFacts(mergeMemoryFacts([], [stated('lives in Wien', 'Wien', 'current', early)]), [stated('left Wien', 'Wien', 'historical', late)]);
  assert.deepEqual(active(mergeMemoryFacts(ended, [stated('lives in Wien', 'Wien', 'current', early)])), [], 'nor does it bring back what has ended');
  const moved = mergeMemoryFacts(mergeMemoryFacts([], [stated('lives in Wien', 'Wien', 'current', early)]), [stated('lives in Rom', 'Rom', 'current', late)]);
  assert.deepEqual(active(mergeMemoryFacts(moved, [stated('lives in Wien', 'Wien', 'current', early)])), ['lives in Rom'], 'nor does it replace a newer value');
  assert.deepEqual(active(mergeMemoryFacts([tea], [{ ...tea, fact: 'User no longer prefers tea', status: 'historical' }])), ['User prefers tea', 'User no longer prefers tea'], 'a correction in other words is kept');
  assert.deepEqual(active(mergeMemoryFacts(graz, [stated('no longer lives in Graz', 'graz', 'historical')])), []);
  assert.deepEqual(active(mergeMemoryFacts(graz, [stated('no longer lives in Graz', 'Graz', 'historical', { sourceSenderId: '8' })])), ['lives in Graz', 'no longer lives in Graz'], 'another person says nothing about it');
  assert.deepEqual(active(mergeMemoryFacts(graz, [stated('lives in Rom', 'Rom')])), ['lives in Rom']);
  assert.deepEqual(active(mergeMemoryFacts([], [stated('lived in Wien', 'Wien', 'historical'), stated('lives in Wien', 'Wien')])), ['lives in Wien'], 'someone can move back');
});

test('facts of one reply take effect in the order in which they were said', async () => {
  const fact = (sourceMessageId, status) => ({ fact: status + ' Graz', category: 'identity', sourceMessageId, attribute: 'home_location', value: 'Graz', status });
  const cloud = { authMode: 'api-key', baseUrl: 'https://main.invalid/v1', model: 'm', interpretation: { memory: 'model' } };
  assert.deepEqual(active((await extract(cloud, reply([], [fact('u7', 'current'), fact('u3', 'historical')]))).sessionMemory), ['current Graz']);
  assert.deepEqual(active((await extract(cloud, reply([], [fact('u7', 'historical'), fact('u3', 'current')]))).sessionMemory), []);
});
