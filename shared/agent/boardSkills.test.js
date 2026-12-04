import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeRuntimeConfig, toolCatalog, validateCommonTool, boardSkillsRequest, normalizeBoardSkillsResponse } from './tools.js';
import { planRequest } from './search.js';
import { evaluate } from './index.js';

const BOARD = 'https://board.example.com';
const config = { board: { endpoint: BOARD } };

test('board settings: a malformed address never becomes an executable capability', () => {
  for (const endpoint of ['invalid', 'file:///private', 'https://user:secret@example.com', 'https://', 'https://example.com/#fragment', 'https://example.com/with space']) {
    const bad = { board: { endpoint } };
    assert.equal(normalizeRuntimeConfig(bad).board.endpoint, '', endpoint);
    assert.equal(normalizeRuntimeConfig(bad).board.credentialRef, '');
    assert.throws(() => boardSkillsRequest({ query: 'x' }, bad, 'search'), { code: 'BOARD_UNAVAILABLE' });
  }
  assert.equal(normalizeRuntimeConfig().board.endpoint, '');
  assert.equal(normalizeRuntimeConfig(config).board.endpoint, BOARD);
  assert.equal(normalizeRuntimeConfig(config).board.credentialRef, 'board');
  assert.equal(normalizeRuntimeConfig({ board: { endpoint: BOARD + '///' } }).board.endpoint, BOARD);
  // search settings are untouched by the board addition
  assert.equal(normalizeRuntimeConfig(config).search.backend, 'none');
});

test('board tools are declared and validated like every common tool', () => {
  const names = toolCatalog(['board_skill_search', 'board_skill_get']).map(t => t.name);
  assert.deepEqual(names, ['board_skill_search', 'board_skill_get']);
  assert.deepEqual(validateCommonTool('board_skill_search', { query: '部署 CDK', limit: 5 }), { query: '部署 CDK', limit: 5 });
  assert.deepEqual(validateCommonTool('board_skill_get', { name: 'aws-cdk', file: 'references/x.md' }), { name: 'aws-cdk', file: 'references/x.md' });
  for (const [name, args] of [['board_skill_search', {}], ['board_skill_search', { query: '' }], ['board_skill_search', { query: 'x', limit: 99 }],
    ['board_skill_get', {}], ['board_skill_get', { name: 'x', extra: 1 }]]) {
    assert.throws(() => validateCommonTool(name, args), { code: 'INVALID_TOOL_ARGUMENTS' });
  }
});

test('board request shaping: GETs under the configured address, token never in the shape', () => {
  const search = boardSkillsRequest({ query: '中文 & / 😀', limit: 5 }, config, 'search');
  assert.equal(search.method, 'GET');
  assert.equal(search.credentialHeader, 'Authorization');
  assert.equal(search.credentialPrefix, 'Bearer ');
  assert.equal('credential' in search, false);
  const url = new URL(search.url);
  assert.equal(url.origin + url.pathname, BOARD + '/board/agent-api/skills/search');
  assert.equal(url.searchParams.get('q'), '中文 & / 😀');
  assert.equal(url.searchParams.get('limit'), '5');
  const get = new URL(boardSkillsRequest({ name: 'aws-cdk', file: 'references/a b.md' }, config, 'get').url);
  assert.equal(get.pathname, '/board/agent-api/skills/get');
  assert.equal(get.searchParams.get('name'), 'aws-cdk');
  assert.equal(get.searchParams.get('file'), 'references/a b.md');
  const bare = new URL(boardSkillsRequest({ name: 'pdf' }, config, 'get').url);
  assert.equal(bare.searchParams.has('file'), false);
  assert.throws(() => boardSkillsRequest({ query: 'x' }, {}, 'search'), { code: 'BOARD_UNAVAILABLE' });
});

test('board receipts: search rows, skill body, supporting file, refusals and empties', () => {
  const at = '2026-12-02T00:00:00Z';
  const found = normalizeBoardSkillsResponse({ skills: [{ name: 'aws-cdk', description: 'CDK', tier: 'search', group: 'aws' }, { name: 'x'.repeat(300) }] }, { fetchedAt: at, kind: 'search' });
  assert.equal(found.ok, true);
  assert.equal(found.status, 'ok');
  assert.equal(found.skills[0].name, 'aws-cdk');
  assert.equal(found.skills[1].name.length, 128);
  assert.equal(found.fetchedAt, at);
  const empty = normalizeBoardSkillsResponse({ skills: [] }, { fetchedAt: at, kind: 'search' });
  assert.equal(empty.ok, true);
  assert.equal(empty.status, 'empty');
  assert.equal(empty.code, 'NO_RESULTS');
  assert.equal(normalizeBoardSkillsResponse({ error: '没有这个 skill' }, { fetchedAt: at }).code, 'BOARD_REFUSED');
  assert.equal(normalizeBoardSkillsResponse(null, { fetchedAt: at }).code, 'INVALID_BOARD_RESPONSE');
  assert.equal(normalizeBoardSkillsResponse({ skills: [{}] }, { fetchedAt: at }).code, 'INVALID_BOARD_RESPONSE');
  const body = normalizeBoardSkillsResponse({ name: 'pdf', commit: 'abc1234', body: '# PDF', files: ['scripts/a.py', 42] }, { fetchedAt: at, kind: 'get' });
  assert.equal(body.ok, true);
  assert.equal(body.body, '# PDF');
  assert.deepEqual(body.files, ['scripts/a.py', '42']);
  const file = normalizeBoardSkillsResponse({ name: 'pdf', file: 'scripts/a.py', commit: 'abc1234', text: 'print(1)' }, { fetchedAt: at, kind: 'get' });
  assert.equal(file.text, 'print(1)');
  assert.equal(normalizeBoardSkillsResponse({ nope: true }, { fetchedAt: at, kind: 'get' }).code, 'INVALID_BOARD_RESPONSE');
});

test('plan offers the board tools only with a grant, an executor and a configured address', () => {
  const capabilities = { executors: ['board_skill_search', 'board_skill_get'], grants: ['board_skill_search', 'board_skill_get'] };
  const request = { text: '帮我看看有什么 skill', capabilities, config };
  const plan = planRequest(request);
  assert.ok(plan.availableTools.includes('board_skill_search'));
  assert.ok(plan.availableTools.includes('board_skill_get'));
  const noAddress = planRequest({ ...request, config: {} });
  assert.equal(noAddress.availableTools.includes('board_skill_search'), false);
  const noGrant = planRequest({ ...request, capabilities: { executors: capabilities.executors, grants: [] } });
  assert.equal(noGrant.availableTools.includes('board_skill_get'), false);
});

test('the bundled Core exposes both board operations', () => {
  const request = evaluate({ version: 1, op: 'boardSkillsRequest', arguments: { query: 'pptx' }, config, kind: 'search' });
  assert.equal(request.ok, true);
  assert.ok(request.value.url.startsWith(BOARD + '/board/agent-api/skills/search'));
  const receipt = evaluate({ version: 1, op: 'boardSkillsResult', result: { skills: [{ name: 'pptx', description: 'slides', tier: 'pinned', group: 'anthropic' }] }, observation: { fetchedAt: 'now', kind: 'search' } });
  assert.equal(receipt.ok, true);
  assert.equal(receipt.value.skills[0].name, 'pptx');
  const unavailable = evaluate({ version: 1, op: 'boardSkillsRequest', arguments: { query: 'x' }, config: {}, kind: 'search' });
  assert.equal(unavailable.ok, false);
  assert.equal(unavailable.error.code, 'BOARD_UNAVAILABLE');
});
