import test from 'node:test';
import assert from 'node:assert/strict';
import { interpretationModes, interpretationSettings, localFamilyDecides, measuredReader, normalizeInterpretation, parseInterpretationOverride, updateInterpretation } from './modes.js';
import { interpretationOperation } from './operation.js';
import { interpretationInput, interpretationRequest } from './request.js';
import { parseInterpretation, requestsEffect } from './parse.js';
import { interpretationSchema, LIMIT_NAMES } from './schema.js';
import { AGENT_LOOP_CONTRACT } from '../loopContract.js';
import { PROVIDER_DEFAULTS } from '../providerDefaults.js';

const POLICY = AGENT_LOOP_CONTRACT.interpretation;
const user = content => ({ role: 'user', content });
const reading = (overrides = {}) => ({ taskType: 'factual', risk: 'normal', restrictions: [], requestedEffects: [], needsCurrentData: false,
  continuesPrevious: false, replyLanguage: 'en', refersToPreviousAttachment: false, linksToRead: [], ...overrides });
const parse = (value, turn) => parseInterpretation(typeof value === 'string' ? value : JSON.stringify(value), turn);
const limit = (name, quote, standing = false) => ({ limit: name, quote, standing });
const effect = (target, { kind = 'generate_media', confidence = 0.95, ...rest } = {}) => reading({ requestedEffects: [{ kind, target, confidence }], ...rest });
const asks = (value, turn, kind = 'generate_media') => requestsEffect(parse(value, turn).value, kind);

test('no family is read separately until a valid choice is saved or set for the process', () => {
  const rules = Object.fromEntries(POLICY.families.map(family => [family, 'rules']));
  for (const saved of [undefined, null, [], 'model', { intent: 'MAYBE', unknown: 'model' }]) assert.deepEqual({ ...interpretationModes(saved) }, rules);
  const [first, second] = POLICY.families;
  assert.deepEqual({ ...interpretationModes({ [first]: 'model' }) }, { ...rules, [first]: 'model' });
  assert.deepEqual({ ...interpretationModes({ [first]: 'model' }, `model,${second}=rules`) }, { ...Object.fromEntries(POLICY.families.map(family => [family, 'model'])), [second]: 'rules' });
  assert.deepEqual(parseInterpretationOverride('nonsense, intent=nonsense, =model'), {});
  assert.deepEqual(normalizeInterpretation({ [first]: ' Model ', model: ' small-model ', extra: 1 }), { [first]: 'model', model: 'small-model' });
  assert.deepEqual(normalizeInterpretation({ [first]: 'shadow' }), { [first]: 'rules' }, 'a comparison saved earlier left the decision where it was');
});

test('what passed the evaluation is the default with an evaluated reader only, and never against a choice of the user', () => {
  const passed = ['routing', 'restrictions', 'authorization', 'continuation', 'delivery'];
  assert.deepEqual(Object.keys(POLICY.defaultModes).filter(name => POLICY.defaultModes[name] === 'model'), passed);
  assert.deepEqual(Object.entries(interpretationModes({}, '', true)).filter(([, mode]) => mode === 'model').map(([name]) => name), passed);
  const own = interpretationModes({ restrictions: 'rules', delivery: 'rules', intent: 'model' }, 'routing=rules', true);
  assert.deepEqual([own.restrictions, own.delivery, own.intent, own.routing, own.continuation], ['rules', 'rules', 'model', 'rules', 'model']);
  const [[authMode, [model]]] = Object.entries(PROVIDER_DEFAULTS.auxiliary.measuredInterpreters);
  assert.equal(measuredReader({ authMode, model }), true);
  for (const reader of [undefined, null, {}, { authMode }, { authMode, model: 'other' }, { authMode: 'api-key', model }, { authMode: 'constructor', model }]) assert.equal(measuredReader(reader), false);
  assert.equal(interpretationOperation({ action: 'modes' }).decides, false, 'a host that names no reader sends no request of its own');
  assert.equal(interpretationOperation({ action: 'modes', reader: { authMode, model } }).decides, true);
  assert.equal(interpretationSettings({}, '', true).find(row => row.family === 'routing').default, 'model');
});

test('a settings page can only save what applies', () => {
  const names = [...POLICY.families, ...POLICY.localFamilies];
  assert.deepEqual(Object.keys(POLICY.defaultModes), names);
  const rows = interpretationSettings({ intent: 'model', memory: 'nonsense' }, 'routing=model');
  assert.deepEqual(rows.map(row => row.family), names);
  const row = name => rows.find(entry => entry.family === name);
  assert.deepEqual([row('intent').saved, row('intent').value, row('intent').overridden], ['model', 'model', false]);
  assert.deepEqual([row('routing').saved, row('routing').value, row('routing').overridden], [null, 'model', true]);
  assert.deepEqual([row('memory').saved, row('memory').value, row('memory').modes], [null, 'rules', ['rules', 'model']]);
  assert.deepEqual(updateInterpretation({ intent: 'model', model: 'small' }, { intent: null, skills: 'model' }), { model: 'small', skills: 'model' });
  for (const patch of [null, [], 'model', { intent: 'nonsense' }, { skills: 'shadow' }, { model: 'other' }, { constructor: 'model' }]) assert.throws(() => updateInterpretation({}, patch), /Invalid interpretation settings/);
  assert.equal(localFamilyDecides({ skills: 'model' }, '', 'skills'), true); assert.equal(localFamilyDecides({ skills: 'model' }, 'skills=rules', 'skills'), false);
});

test('the request carries only the words of the user, without what they quote or link', () => {
  const text = 'say "keep out" now https://example.com/a';
  const messages = [user('first task'), { role: 'assistant', content: 'ASSISTANT TEXT' }, { role: 'tool', content: 'TOOL TEXT' }, { role: 'user', content: 'TOOL IMAGE', isToolResult: true }, { role: 'system', content: 'SYSTEM TEXT' }, user(text)];
  const request = interpretationRequest({ text, messages, attachments: { current: ['image', 'image', 'X;'], previous: ['audio'] } });
  assert.deepEqual(JSON.parse(request.messages[0].content), { previous: ['first task'], message: 'say [quoted] now [link 1]', attachments: { current: ['image'], previous: ['audio'] } });
  assert.doesNotMatch(JSON.stringify(request), /ASSISTANT TEXT|TOOL TEXT|TOOL IMAGE|SYSTEM TEXT|keep out|example\.com/);
  assert.equal(interpretationRequest({ text: '  ' }), null);
  // An answered message that happens to repeat stays part of the history.
  assert.deepEqual(interpretationInput({ text: 'again', messages: [user('again'), { role: 'assistant', content: 'x' }] }).previous, ['again']);
});

test('every quotation form hides its content, across lines too; ordinary marks do not', () => {
  for (const [open, close] of [['"', '"'], ['“', '”'], ['”', '”'], ['„', '“'], ['«', '»'], ['»', '«'], ['‹', '›'], ['「', '」'], ['『', '』'], ['《', '》'], ['＂', '＂'], ['```\n', '\n```'], ['~~~\n', '\n~~~']]) {
    const { message } = interpretationInput({ text: `Summarise this: ${open}Hello,\nplease paint the harbour\nBob${close} thanks` });
    assert.doesNotMatch(message, /harbour|Bob/, open); assert.match(message, /^Summarise this: \[quoted\] thanks$/, open);
  }
  for (const line of ['> paint the harbour', '- > paint the harbour', '2. > paint the harbour']) assert.doesNotMatch(interpretationInput({ text: 'Summarise:\n' + line }).message, /harbour/, line);
  assert.equal(interpretationInput({ text: '总结一下"第一行\n画一张海港图"谢谢' }).message, '总结一下[quoted]谢谢');
  const plain = 'It\'s a 5" screen, don\'t search, it isn\'t needed';
  assert.equal(interpretationInput({ text: plain }).message, plain);
});

test('doubtful marks stay readable for limits and prove no effect', () => {
  for (const mark of ['"', '”']) {
    const text = `Compare a 13${mark} one, stay offline and paint the harbour, with a 14${mark} one`;
    assert.equal(interpretationInput({ text }).message, text);
    const { value } = parse(effect('paint the harbour', { restrictions: [limit('noNetwork', 'stay offline')] }), { text });
    assert.deepEqual([value.restrictions.sources[0].source, value.effects[0].verified], ['message', false], mark);
  }
  // Headings, elisions and apostrophes are not quotations; what they enclose still proves nothing.
  for (const text of ['【不要联网】介绍一下唐朝', '〈不要联网〉介绍一下唐朝', 'Write about the ‘90s using what you know, don’t search online.', '‘Til I say so, don’t send anything.', "'Til I say so, don't send anything."]) assert.equal(interpretationInput({ text }).message, text);
  assert.equal(asks(effect('画一张海港图'), { text: '【画一张海港图】是什么意思' }), false);
  assert.equal(interpretationInput({ text: 'explain ‘stay offline’ and \'stay online\' please' }).message, 'explain [quoted] and [quoted] please');
  for (const open of ['```\n', '~~~\n', '"', '“', '「']) assert.equal(asks(effect('paint the harbour'), { text: `explain: ${open}paint the harbour` }), false, open);
});

test('words that follow an address without a space stay readable, and an address proves nothing', () => {
  const read = text => { const { message, links } = interpretationInput({ text }); return [message, links]; };
  assert.deepEqual(read('读https://example.com/a不要联网'), ['读[link 1]不要联网', ['https://example.com/a']]);
  assert.deepEqual(read('读https://example.com/a「标题」不要联网'), ['读[link 1][quoted]不要联网', ['https://example.com/a']]);
  assert.deepEqual(read('读https://example.com/wiki/海港 吧'), ['读[link 1]海港 吧', ['https://example.com/wiki/海港']]);
  assert.equal(asks(effect('请画一张海港图'), { text: '看看https://example.com/请画一张海港图' }), false);
});

test('reading stays fast whatever the paste looks like', () => {
  for (const text of [' '.repeat(2e5), '“'.repeat(2e5), '"a '.repeat(6e4), '`'.repeat(2e5), '『«'.repeat(9e4), Array.from({ length: 9000 }, (_, index) => 'https://example.com/' + index).join(' ')]) {
    const started = Date.now();
    interpretationInput({ text, messages: Array(8).fill(user(text)) });
    assert.ok(Date.now() - started < 2000, JSON.stringify(text.slice(0, 6)));
  }
  const started = Date.now(), quote = 'a'.repeat(POLICY.limits.quoteChars);
  parse(reading({ restrictions: Array(POLICY.limits.restrictions).fill(limit('noNetwork', quote)) }), { text: 'a'.repeat(POLICY.input.messageChars) });
  assert.ok(Date.now() - started < 2000);
});

test('long input stays bounded, keeps both ends and says that something is missing', () => {
  const text = '```\n' + 'a'.repeat(POLICY.input.messageChars * 2) + '\n```\n LAST WORDS\n```\nend\n```';
  const long = interpretationInput({ text, messages: Array.from({ length: 30 }, (_, index) => user(index + 'b'.repeat(POLICY.input.previousChars * 2))) });
  assert.match(long.message, / LAST WORDS\n\[quoted\]$/, 'a mark in the first half does not pair with one in the second'); assert.ok(long.message.length <= POLICY.input.messageChars + 10);
  assert.equal(long.previous.length, POLICY.input.previousMessages); assert.ok(long.previous.every(value => value.length <= POLICY.input.previousChars + 10));
  assert.equal(long.truncated, true); assert.equal(parse(reading(), { text }).value.truncated, true);
  assert.equal(parse(reading(), { text: 'short' }).value.truncated, false);
  // The cut may split a quotation, so a clipped message proves no effect. Its limits still count.
  assert.equal(asks(effect('LAST WORDS'), { text }), false); assert.equal(parse(reading({ restrictions: [limit('noNetwork', 'LAST WORDS')] }), { text }).value.restrictions.sources[0].source, 'message');
});

test('schema names come from the shared contract, and the contract stays consistent and free of examples', () => {
  const schema = interpretationSchema();
  assert.deepEqual(Object.keys(POLICY.capabilities), [...AGENT_LOOP_CONTRACT.capabilityElevation.booleanCapabilities]);
  assert.deepEqual(schema.properties.restrictions.items.properties.limit.enum, LIMIT_NAMES);
  assert.equal(new Set(LIMIT_NAMES).size, LIMIT_NAMES.length);
  assert.deepEqual(schema.required, Object.keys(schema.properties));
  for (const [name, effects] of Object.entries(POLICY.denials)) { assert.ok(LIMIT_NAMES.includes(name), name); assert.ok(effects.every(kind => POLICY.effectKinds[kind]), name); }
  assert.deepEqual([...POLICY.denials.noTools].sort(), Object.keys(POLICY.effectKinds).sort());
  assert.doesNotMatch(JSON.stringify(POLICY), /[^\x00-\x7f]|\bfor example\b|\be\.g\.|\bsuch as\b/i);
});

test('limits need no proof: an unproved limit still applies, an unreadable one fails the reading', () => {
  const text = 'stay offline and summarise it';
  const found = parse(reading({ restrictions: [limit('noNetwork', 'stay  OFFLINE'), limit('writeFiles', 'never said')] }), { text }).value.restrictions;
  assert.equal(found.noNetwork, true); assert.deepEqual(found.deniedCapabilities, ['writeFiles']);
  assert.deepEqual(found.sources.map(row => row.source), ['message', 'unverified']);
  for (const restrictions of [undefined, {}, ['noNetwork'], [limit('noImages', text)], [null], Array(POLICY.limits.restrictions + 1).fill(limit('noNetwork', text))]) {
    assert.deepEqual(parse(reading({ restrictions }), { text }), { ok: false, reason: 'INVALID_RESTRICTIONS' });
  }
});

test('each limit ends with its own task, unless it was set for later turns', () => {
  const turn = { text: 'a new question, and send nothing', messages: [user('compare them, no searching, and never go online again')] };
  const limits = [limit('noSearch', 'no searching'), limit('send', 'send nothing'), limit('noNetwork', 'never go online again', true)];
  const other = parse(reading({ restrictions: limits }), turn).value.restrictions;
  assert.deepEqual([other.noSearch, other.noNetwork, other.deniedEffects.includes('send')], [false, true, true]);
  for (const standing of [undefined, 'true', 1, null]) assert.equal(parse(reading({ restrictions: [{ ...limits[2], standing }] }), turn).value.restrictions.noNetwork, true, 'an unclear duration keeps the limit');
  for (const continuesPrevious of [true, 'unclear']) assert.equal(parse(reading({ continuesPrevious, restrictions: limits }), turn).value.restrictions.noSearch, true);
});

test('an offered answer belongs to the task it was asked for: what still holds there is read again', () => {
  const choices = { kind: 'question', question: 'Which one?', options: [{ label: 'By date' }, { label: 'Search online' }] };
  const messages = [user('three plans first, and never mind the web'), { role: 'assistant', content: 'Which one?', choices }];
  const offline = [limit('noNetwork', 'never mind the web')], held = (text, restrictions = offline) => parse(reading({ restrictions }), { text, messages }).value;
  // The reader took it for a new task. The host knows better when the words are those of an answer.
  for (const text of ['By date', 'Search online']) assert.deepEqual([held(text).restrictions.noNetwork, held(text).continuesPrevious], [true, true], text);
  assert.equal(held('Something else').restrictions.noNetwork, false);
  assert.deepEqual(held('By date', []).restrictions.sources, [], 'what is not reported again has ended');
  const { systemPrompt, messages: [sent] } = interpretationRequest({ text: 'By date', messages });
  assert.ok(systemPrompt.endsWith(AGENT_LOOP_CONTRACT.choices.readingInstruction));
  assert.deepEqual(Object.keys(JSON.parse(sent.content)), ['previous', 'question', 'message', 'attachments']);
});

test('an effect counts only with whole words of the user and enough confidence', () => {
  const turn = { text: 'please paint the harbour, how do I start?' };
  assert.equal(asks(effect('paint the harbour'), turn), true);
  for (const target of ['paint a castle', 'e', 'art', 'int the har', '', '   ', '...', 'x'.repeat(POLICY.limits.quoteChars + 1), 7, null]) assert.equal(asks(effect(target), turn), false, String(target).slice(0, 20));
  assert.equal(asks(effect('paint the harbour', { confidence: POLICY.authorizeConfidence - 0.01 }), turn), false);
  for (const confidence of [2, -1, '1', null]) assert.equal(asks(effect('paint the harbour', { confidence }), turn), false);
  assert.equal(asks(effect('harbour', { kind: 'teleport' }), turn, 'teleport'), false);
  // Scripts without spaces have no word boundary, but one character is no proof.
  assert.equal(asks(effect('画海港'), { text: '请帮我画海港吧' }), true); assert.equal(asks(effect('画'), { text: '请帮我画海港吧' }), false);
  // A short word proves nothing inside a longer message, but may be the whole request.
  assert.equal(asks(effect('how'), turn), false); assert.equal(asks(effect('画图'), { text: '画图' }), true); assert.equal(asks(effect('画图'), { text: '画图是什么意思' }), false);
});

test('quoted material never authorizes; the words around it can', () => {
  for (const target of ['paint the harbour', '[quoted]', '[link 1]']) assert.equal(asks(effect(target), { text: 'explain "paint the harbour" https://example.com/paint-the-harbour' }), false, target);
  assert.equal(asks(effect('paint [quoted]'), { text: 'paint "the harbour"' }), true);
});

test('only the message that is directly resumed can ask on behalf of the current one', () => {
  const request = user('please paint the harbour');
  assert.equal(asks(effect('paint the harbour'), { text: 'something else', messages: [request] }), false);
  assert.equal(asks(effect('paint the harbour', { continuesPrevious: true }), { text: 'again', messages: [request] }), true);
  assert.equal(asks(effect('paint the harbour', { continuesPrevious: true }), { text: 'continue', messages: [request, user('stop, leave it'), user('write a poem')] }), false);
});

test('a denial outranks a request, whichever way it is expressed', () => {
  const text = 'paint the harbour, save it, open my phone';
  for (const [name, blocked] of Object.entries({ noTools: ['generate_media', 'write', 'operate_device'], generateMedia: ['generate_media'], writeFiles: ['write'], noNetwork: ['generate_media'], operate_device: ['operate_device', 'navigate'], generate_media: ['generate_media'] })) {
    for (const kind of blocked) assert.equal(asks(effect('paint the harbour', { kind, restrictions: [limit(name, 'paint')] }), { text }, kind), false, name + ' / ' + kind);
  }
  assert.equal(asks(effect('save it', { kind: 'write', restrictions: [limit('noSearch', 'paint')] }), { text }, 'write'), true);
});

test('other unreadable fields become unknown and links can only come from the message', () => {
  const turn = { text: 'read https://example.com/a and https://example.com/ab', messages: [user('https://example.com/old')] };
  const { value } = parse(reading({ taskType: 'poetry', risk: 3, needsCurrentData: 'yes', replyLanguage: 'xx', refersToPreviousAttachment: null, linksToRead: [2, 3, 0, 'https://evil.example'] }), turn);
  assert.deepEqual([value.taskType, value.risk, value.needsCurrentData, value.replyLanguage, value.refersToPreviousAttachment], [null, null, null, null, null]);
  assert.equal(value.urlsToRead.length, 1); assert.match(value.urlsToRead[0], /^https:\/\/example\.com\/ab?$/);
  for (const reply of ['', 'casual', '[]', '{"a":', null]) assert.deepEqual(parseInterpretation(reply, { text: 'x' }), { ok: false, reason: 'INVALID_JSON' });
  assert.equal(parse('```json\n' + JSON.stringify(reading()) + '\n```', { text: 'x' }).ok, true);
  assert.deepEqual(parse(reading({ requestedEffects: {} }), { text: 'x' }), { ok: false, reason: 'INVALID_EFFECTS' });
});
