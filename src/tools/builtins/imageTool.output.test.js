/**
 * Parameter-validation regressions for the image tool's new
 * `generate` action and workspace auto-output routing.
 *
 * A local permission fixture exercises a synthetic workspace picture and
 * chat references. No test calls a real image service.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { imageTool } from './imageTool.js';

test('generate: missing prompt → INVALID_PARAMS', async () => {
  const result = await imageTool.run({ action: 'generate' }, { workspacePath: '/tmp/melo-test-ws' });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'INVALID_PARAMS');
  assert.match(result.output, /prompt/i);
});

test('generate: no configured engine at all → NOT_CONFIGURED with hints for every engine', async () => {
  // Force auto order to probe every engine: no MiniMax key, no Codex OAuth
  // session in the test env, no sd.cpp model.  The tool must aggregate all
  // three NOT_CONFIGURED results into a single actionable message (vs
  // GENERATE_FAILED, which would mask "the user needs to add a key").
  const prevKey = process.env.MINIMAX_API_KEY;
  const prevGroup = process.env.MINIMAX_GROUP_ID;
  const prevCodexHome = process.env.CODEX_HOME;
  delete process.env.MINIMAX_API_KEY;
  delete process.env.MINIMAX_GROUP_ID;
  // Point CODEX_HOME at a nonexistent directory so the credential resolver
  // returns a not-logged-in credential (can't accidentally pick up the
  // developer's real ~/.codex/auth.json while the suite runs on workstations).
  process.env.CODEX_HOME = '/tmp/melo-test-no-codex-home';

  try {
    // Also bust the module-level credential cache in codexAuth.js so a
    // prior test in the same process can't leak a logged-in credential
    // into this assertion.
    const { invalidateCodexCredentialCache } = await import('../../codexAuth.js');
    invalidateCodexCredentialCache();

    const result = await imageTool.run(
      { action: 'generate', prompt: 'a cat' },
      { workspacePath: '/tmp/melo-test-ws', config: {} },
    );
    assert.equal(result.ok, false);
    assert.equal(result.error, 'NOT_CONFIGURED');
    // Aggregate message should mention every engine that was attempted so
    // the user can pick one to enable.
    assert.match(result.output, /minimax/i);
    assert.match(result.output, /codex/i);
    assert.match(result.output, /minimaxApiKey/);
  } finally {
    if (prevKey !== undefined) process.env.MINIMAX_API_KEY = prevKey;
    if (prevGroup !== undefined) process.env.MINIMAX_GROUP_ID = prevGroup;
    if (prevCodexHome !== undefined) process.env.CODEX_HOME = prevCodexHome;
    else delete process.env.CODEX_HOME;
  }
});

test('generate: no workspace and no output → NO_OUTPUT_PATH', async () => {
  const result = await imageTool.run(
    { action: 'generate', prompt: 'a cat' },
    { workspacePath: undefined, config: { minimaxApiKey: 'fake-key' } },
  );
  assert.equal(result.ok, false);
  assert.equal(result.error, 'NO_OUTPUT_PATH');
});

test('process: missing path → INVALID_PARAMS (not NO_OUTPUT_PATH)', async () => {
  const result = await imageTool.run(
    { action: 'process', width: 100 },
    { workspacePath: '/tmp/melo-test-ws' },
  );
  assert.equal(result.ok, false);
  assert.equal(result.error, 'INVALID_PARAMS');
  assert.match(result.output, /path/i);
});

test('unknown action → INVALID_ACTION when path is present', async () => {
  // We need a path to pass the ocr/info/process gate before the fall-through
  // hits the INVALID_ACTION branch. Supply a non-existent path — the file
  // existence check will fail first, which is a different (valid) error.
  // Use a 0-byte temp file to clear the existence check.
  const { mkdtemp, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'melo-img-'));
  const tmpFile = join(dir, 'x.png');
  await writeFile(tmpFile, Buffer.from([0])); // 1-byte file, passes existence + size check
  const result = await imageTool.run({ action: 'bogus', path: tmpFile }, {});
  assert.equal(result.ok, false);
  assert.equal(result.error, 'INVALID_ACTION');
});

test('no action → INVALID_PARAMS', async () => {
  const result = await imageTool.run({}, {});
  assert.equal(result.ok, false);
  assert.equal(result.error, 'INVALID_PARAMS');
});

test('schema lists the generate action', () => {
  const actionEnum = imageTool.parametersSchema.properties.action.enum;
  assert.ok(Array.isArray(actionEnum));
  assert.ok(actionEnum.includes('generate'));
  assert.ok(actionEnum.includes('process'));
  assert.ok(actionEnum.includes('ocr'));
  assert.ok(actionEnum.includes('info'));
});

test('schema: action is the only required field (path no longer required)', () => {
  // Generate doesn't need `path`, so we loosened the required list.
  assert.deepEqual(imageTool.parametersSchema.required, ['action']);
});

test('schema exposes prompt + aspectRatio for the generate action', () => {
  const props = imageTool.parametersSchema.properties;
  assert.ok(props.prompt);
  assert.ok(props.aspectRatio);
  assert.ok(Array.isArray(props.aspectRatio.enum));
  assert.ok(props.aspectRatio.enum.includes('1:1'));
  assert.ok(props.aspectRatio.enum.includes('16:9'));
});

test('the resolved remote image engine refuses a network ban before allocating output',async()=>{
  for(const engine of ['minimax','codex','openai-api','auto']){
    const result=await imageTool.run({action:'generate',prompt:'fixture',engine},{
      config:{imageSettings:{engine:'minimax'}},requestContext:{requestToolPolicy:{fetchForbidden:true}},
    });
    assert.equal(result.error,'REQUEST_TOOL_DENIED',engine);
    assert.equal(result.meta.executionStarted,false);
  }
});

test('every built-in network capability and a remote image engine obey the same request denial',async()=>{
  const {requestAllowsTool}=await import('../../../shared/agent/retrieval/requestPolicy.js');
  const {legacyCapabilityRequirement}=await import('../../domain/agent/capabilities.js');
  const blocked={fetchForbidden:true};
  for(const id of ['web_search','fetch_url','web_screenshot','media_api','translate','browser_open']){
    assert.equal(legacyCapabilityRequirement(id),'network');
    assert.equal(requestAllowsTool(id,blocked),false,id);
  }
  assert.equal(requestAllowsTool('image',blocked,{action:'generate',engine:'minimax'}),false);
  assert.equal(requestAllowsTool('image',blocked,{action:'generate',engine:'sdcpp'}),true);
  assert.equal(requestAllowsTool('image',blocked,{action:'process'}),true);
});

test('view and edit find the picture in the conversation, and only the lead Agent can change one', async () => {
  const sharp = (await import('sharp')).default;
  const url = `data:image/png;base64,${(await sharp({ create: { width: 8, height: 8, channels: 3, background: '#f00' } }).png().toBuffer()).toString('base64')}`;
  const asked = [], edits = [], held = [{ label: 'a.png', url }];
  const pictures = { visible: true, find: async name => { asked.push(name); return name && name !== 'a.png' ? [] : held; },
    edit: async request => { edits.push([request.prompt, request.pictures.length]); return { artifact: { path: '/x/new.png', url: '/files/new.png', engine: 'codex' }, reply: 'Done 1/1' }; } };
  const seen = await imageTool.run({ action: 'view' }, { pictures });
  assert.deepEqual([seen.ok, seen.meta.modelImages.length, asked], [true, 1, ['']]);
  const changed = await imageTool.run({ action: 'edit', prompt: 'white background', path: 'a.png' }, { pictures });
  assert.deepEqual([changed.ok, changed.meta.path, edits], [true, '/x/new.png', [['white background', 1]]]);
  assert.equal((await imageTool.run({ action: 'edit', path: 'a.png' }, { pictures })).error, 'INVALID_PARAMS');
  assert.equal((await imageTool.run({ action: 'edit', prompt: 'x' }, { pictures: { ...pictures, edit: undefined } })).error, 'PICTURE_EDIT_UNAVAILABLE');
  assert.equal((await imageTool.run({ action: 'edit', prompt: 'x' }, { pictures: { ...pictures, find: async () => [] } })).error, 'NO_PICTURE');
  assert.equal((await imageTool.run({ action: 'edit', prompt: 'x' }, { pictures: { ...pictures, edit: async () => ({ artifact: null, reply: 'quota' }) } })).error, 'EDIT_FAILED');
  assert.equal(edits.length, 1, 'nothing is paid for without a picture and words');
});

test('image source and effect are checked independently for live tools and saved plans', async () => {
  const { requestAllowsTool } = await import('../../../shared/agent/retrieval/requestPolicy.js');
  const { toolCapabilityAllowed } = await import('../../domain/agent/capabilities.js');
  for (const tool of [undefined, imageTool]) for (const readFiles of [true, false]) for (const generateMedia of [true, false]) {
    const caps = { readFiles, generateMedia };
    for (const [args, expected] of [
      [{ action: 'view', path: 'fixture.png' }, readFiles],
      [{ action: 'edit', path: 'fixture.png' }, readFiles && generateMedia],
      [{ action: 'view', reference: 'current.png' }, true],
      [{ action: 'edit', reference: 'current.png' }, generateMedia],
      [{ action: 'generate' }, generateMedia],
    ]) {
      assert.equal(toolCapabilityAllowed('image', caps, args, tool), expected, JSON.stringify({ caps, args }));
      assert.equal(requestAllowsTool(tool || 'image', { deny_readFiles: !readFiles, deny_generate_media: !generateMedia }, args), expected, JSON.stringify({ caps, args }));
    }
  }
});

test('an edit with no file access only takes a chat picture, a missing name never falls back to disk', async t => {
  const { mkdtemp, realpath, rm, writeFile } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const { executeTool } = await import('../executor.js');
  const { runWithRequestContext } = await import('../../runtime/requestScope.js');
  const { createRequestContext } = await import('../../runtime/requestContext.js');
  const sharp = (await import('sharp')).default;
  const workspacePath = await realpath(await mkdtemp(join(tmpdir(), 'melo-edit-access-')));
  t.after(() => rm(workspacePath, { recursive: true, force: true }));
  const bytes = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#f00' } }).png().toBuffer();
  await writeFile(join(workspacePath, 'file.png'), bytes);
  const edits = [], reads = [];
  const pictures = {
    find: async name => { reads.push(name); return name === 'chat.png' ? [{ label: name, url: 'data:image/png;base64,' + bytes.toString('base64') }] : []; },
    edit: async input => { edits.push(input.pictures[0].label); return { artifact: { path: 'new.png', url: '/files/new.png' }, reply: 'ok' }; },
  };
  const call = (args, capabilities, requestToolPolicy = {}) => {
    const context = { ...createRequestContext({ home: process.env.MELO_HOME }), workspacePath, requestToolPolicy, capabilityScope: { agentId: 'main', capabilities, source: 'turn' } };
    return runWithRequestContext(context, () => executeTool(imageTool, { action: 'edit', prompt: 'crop', ...args }, { workspacePath, pictures }));
  };
  const media = { generateMedia: true }, both = { ...media, readFiles: true };
  assert.equal((await call({ path: 'file.png' }, media)).error, 'CAPABILITY_DENIED');
  assert.equal((await call({ path: 'file.png' }, both, { deny_readFiles: true })).error, 'REQUEST_TOOL_DENIED');
  assert.equal((await call({ path: 'file.png' }, { readFiles: true })).error, 'CAPABILITY_DENIED');
  assert.deepEqual([reads, edits], [[], []]);
  assert.equal((await call({ reference: 'file.png' }, media)).error, 'NO_PICTURE');
  assert.equal((await call({ reference: 'chat.png' }, media)).ok, true);
  assert.equal((await call({ path: 'file.png' }, both)).ok, true);
  assert.deepEqual(edits, ['chat.png', 'file.png']);
});
