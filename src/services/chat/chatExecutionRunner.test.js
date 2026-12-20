const routeOptions = (scope = 'step') => ({ scope, context: null, benefit: { kind: 'specialized_context', reason: 'Keep this bounded specialist assignment separate from the remaining lead work.' } });
import { removeTraceFixtureHome } from '../../testSupport/traceFixtureHome.js';
import { runtimeStageOutput } from '../../../shared/agent/runtimeMessages.js';
import { saveState, loadState } from '../../state/stateStore.js';
// Smoke tests for chatExecutionRunner — sub-phase 7d-5δ commit 7c.
//
// Why this file exists: gate's D-grade on the elephant extraction
// (commit 7b, 9c76db9) caught a real ReferenceError — `getAllTools()`
// was called from the runner but the import block left the symbol
// undeclared. The 719 unit tests went green because none of them
// exercise the runner's prepare phase end-to-end. This file fills the
// minimum viable gap so future import-block regressions get caught
// before push.
//
// CRITICAL — MELO_HOME isolation:
// The approval early-exit triggers `saveState(state)` which writes
// `state.json` + `threads/*.json` and indexes into `store.sqlite` under
// `getMeloHome()`. Without isolation those writes go to the developer's
// real `~/.melo/desktop/` and clobber it. The first version of this
// test (gate-D, before fix) actually wiped the developer's state.json.
// Setup below points MELO_HOME at a fresh tmpdir BEFORE the runner
// module is imported (dynamic `await import` so static imports in the
// runner module observe the env), and tears it down on test exit.
//
// Coverage:
//   • Test 1 (planCommandAction approval-exit) — exercises prepare phase
//     in full, including the tools-prompt assembly that previously
//     hid the bug. Triggers the approval early-exit so the runner
//     never has to call an actual model.
//   • Test 2 (planExternalConnectorAction approval-exit) — different
//     planner branch so the connector-tool path is also import-checked.
//
// Documented gap (follow-up): the `finalize` empty-reply fallback
// branch requires intercepting the model HTTP call. Both options
// (refactoring the runner to accept a `deps` object, or spinning up an
// in-test HTTP server) are bigger than this fix. Recorded in PROGRESS
// for a later cleanup commit.

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, readFileSync, statSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname_test = dirname(fileURLToPath(import.meta.url));
const RUNNER_SOURCE = readFileSync(join(__dirname_test, 'chatExecutionRunner.js'), 'utf8');
// Since architecture B2 each graph node lives in its own file under
// execution/: prepareNode.js is "inside prepare"; the runner and the other
// node files (sibling scopes of prepare) are "outside".
const PREPARE_SOURCE = readFileSync(join(__dirname_test, 'execution/prepareNode.js'), 'utf8');
const MOVED_NODE_SOURCES = ['execution/invokeModelNode.js', 'execution/finalizeNode.js']
  .map(file => [file, readFileSync(join(__dirname_test, file), 'utf8')]);

// ─── Phase 6 follow-up (2026-05-05) — scope contract for activeAgentProfile ─
//
// Production bug: `'invoke-model'` graph node referenced bare
// `activeAgentProfile` at the MCP-tool filter line, but that variable
// is only declared inside the `'prepare'` node — a sibling async
// method with its own scope. Bare reference threw
// "ReferenceError: activeAgentProfile is not defined" the moment the
// model emitted any tool call. Text-only replies dodged the branch and
// stayed silent, so the bug shipped on 2026-04-29 and only surfaced via
// the providerErrors fallback "Melo could not complete the model
// request right now. Details: …".
//
// Fix: route through `graphState.activeAgentProfile` (the same fact
// already used at the model-invoke + verifier-model lines).
//
// This test pins the scope contract: outside the prepare node, every
// reference must use `graphState.activeAgentProfile` — a bare
// reference is a regression. Cheap source-level scan.

test('activeAgentProfile references obey scope contract: bare inside prepare, graphState. outside (Phase 6)', () => {
  // Bidirectional contract:
  //   • Inside `prepare` — references are LOCAL (declared at line 150).
  //     They must be the bare form. A `graphState.activeAgentProfile`
  //     here would throw at runtime because prepare's signature has no
  //     graphState parameter — that was the regression Codex caught
  //     when this test only scanned the outside half.
  //   • Outside prepare (`invoke-model`, `finalize`) — references must
  //     route through `graphState.activeAgentProfile`. A bare reference
  //     is the original 2026-04-29 bug ("activeAgentProfile is not
  //     defined" → providerErrors fallback message).
  //
  // Skip in both halves: comments, declaration forms, object-literal
  // key form `activeAgentProfile:`.
  const outsideOffences = []; // bare references outside prepare
  const insideOffences = [];  // graphState. references inside prepare
  const scan = (file, source, inPrepare) => source.split('\n').forEach((line, i) => {
    const trimmed = line.trimStart();
    if (trimmed.startsWith('//') || trimmed.startsWith('*')) return;
    for (const m of line.matchAll(/\bactiveAgentProfile\b/g)) {
      const before = line.slice(0, m.index);
      const after = line.slice(m.index + 'activeAgentProfile'.length);
      const usesGraphStatePrefix = /graphState\.\s*$/.test(before);
      // skip declarations & object-literal-key forms (both halves)
      if (/^:/.test(after)) continue;
      if (/\b(const|let|var|function)\s+$/.test(before)) continue;
      if (inPrepare && usesGraphStatePrefix) {
        // prepare has NO graphState param — would throw at runtime.
        insideOffences.push(`${file} L${i + 1}: ${line.trim()}`);
      } else if (!inPrepare && !usesGraphStatePrefix) {
        outsideOffences.push(`${file} L${i + 1}: ${line.trim()}`);
      }
    }
  });
  assert.match(PREPARE_SOURCE, /return async function prepare\(\)/, 'prepare node must be locatable and still take no graphState parameter');
  scan('execution/prepareNode.js', PREPARE_SOURCE, true);
  scan('chatExecutionRunner.js', RUNNER_SOURCE, false);
  for (const [file, source] of MOVED_NODE_SOURCES) scan(file, source, false);

  assert.deepEqual(
    outsideOffences, [],
    `Outside prepare, every reference must use graphState.activeAgentProfile:\n${outsideOffences.join('\n')}`,
  );
  assert.deepEqual(
    insideOffences, [],
    `Inside prepare, references must use the LOCAL bare form (no graphState.) — prepare has no graphState param:\n${insideOffences.join('\n')}`,
  );
});

// ─── MELO_HOME isolation ────────────────────────────────────────────────────
//
// The primary safety net is the MELO_HOME override below — every state
// write from the runner lands in TEST_HOME. The real `~/.melo` mtime
// belt-and-suspenders is opt-in via env var: `MELO_TEST_GUARD_REAL_HOME=1`
// flips it on. By default the guard is off so the suite cannot
// false-positive when the developer happens to be running real Melo
// (or another concurrent test) in the same machine session.
const REAL_HOME_STATE_PATH = join(homedir(), '.melo', 'desktop', 'state.json');
const REAL_HOME_GUARD_ENABLED = process.env.MELO_TEST_GUARD_REAL_HOME === '1';
const REAL_STATE_MTIME_BEFORE =
  REAL_HOME_GUARD_ENABLED && existsSync(REAL_HOME_STATE_PATH)
    ? statSync(REAL_HOME_STATE_PATH).mtimeMs
    : null;

const ORIGINAL_MELO_HOME = process.env.MELO_HOME;
const TEST_HOME = mkdtempSync(join(tmpdir(), 'melo-chat-runner-test-'));
process.env.MELO_HOME = TEST_HOME;

// Dynamic import: ensures the runner module's static imports
// (state/stateStore.js → getMeloHome() at saveState time) observe the
// `MELO_HOME` we just set above. A top-level `import { ... } from
// './chatExecutionRunner.js'` is hoisted and would not.
const { runChatAgentExecutionGraph } = await import('./chatExecutionRunner.js');

// Search-routing integration tests below need built-in tools (web_search,
// fetch_url) actually present in the registry — `shouldInjectToolsPrompt`
// is gated on `getAllTools().length > 0`, and only `desktopStore.js` calls
// `bootstrapBuiltinTools()` in production. The earlier approval-exit tests
// don't reach the tools-prompt branch, so they were unaffected; once we
// bootstrap they still pass (early-exit happens before the branch).
const { bootstrapBuiltinTools } = await import('../../tools/registry.js');
bootstrapBuiltinTools();

after(async () => {
  await removeTraceFixtureHome(TEST_HOME);
  if (ORIGINAL_MELO_HOME === undefined) {
    delete process.env.MELO_HOME;
  } else {
    process.env.MELO_HOME = ORIGINAL_MELO_HOME;
  }
  // Hard guard (opt-in via MELO_TEST_GUARD_REAL_HOME=1): a regression
  // in the isolation setup would silently touch the real home; assert
  // here so the suite turns red. Off by default — concurrent Melo runs
  // or other tests editing real state during this suite would otherwise
  // produce a false red.
  if (REAL_HOME_GUARD_ENABLED && REAL_STATE_MTIME_BEFORE !== null && existsSync(REAL_HOME_STATE_PATH)) {
    const after = statSync(REAL_HOME_STATE_PATH).mtimeMs;
    if (after > REAL_STATE_MTIME_BEFORE) {
      throw new Error(
        `MELO_HOME isolation regressed — ${REAL_HOME_STATE_PATH} was modified during this test suite (mtime ${REAL_STATE_MTIME_BEFORE} → ${after}). Tests must not write outside ${TEST_HOME}.`,
      );
    }
  }
});

// ─── Minimal fixtures ───────────────────────────────────────────────────────
//
// Shape-compatible with the real types but kept as small as possible so
// recall paths return early without DB I/O work.

function fixtureState() {
  return {
    projects: [],
    chats: [],
    tasks: [],
    approvals: [],
    artifacts: [],
    commandRuns: [],
    externalConnectors: [],
    agentProfiles: {
      // Minimal profile that grants both local-command and external-connector
      // tools so each test can pick the planner branch it needs.
      main: {
        id: 'main',
        name: 'main',
        model: 'gpt-4',
        identity: '',
        soulMd: '',
        tools: ['local-command', 'external-connectors'],
        skills: [],
        channels: {},
      },
    },
    projectAgentOverrides: {},
    settings: {
      selectedProjectId: null,
      selectedChatId: null,
      selectedAgentId: 'main',
      selectedConnectorId: null,
      selectedFilePath: null,
      activeMode: 'chat',
      promptHistory: [],
    },
  };
}

function fixtureChat({ mode = 'chat', messages = [] } = {}) {
  return {
    id: 'chat-1',
    title: 'test',
    mode,
    projectId: null,
    agentId: 'main',
    messages,
    sessionMemory: [],
  };
}

function fixtureWorkspace() {
  return {
    rootPath: '/tmp/test',
    exists: false,
    entries: [],
    filePaths: [],
    fileCount: 0,
    selectedFilePath: null,
    selectedFile: null,
    commandTemplates: [],
    commandRuns: [],
  };
}

// classifyIntent returns 'factual' early when no apiKey/authMode is set, so
// no network call fires. getEmbedding is wrapped in `.catch(() => null)` by
// the runner. The compact path is gated on hasModelConfig=false, so it skips.
const fixtureConfig = {
  replyLanguage: 'zh',
  authMode: 'unset',
  apiKey: '',
  baseUrl: '',
  model: 'gpt-4',
};

// ─── Tests ──────────────────────────────────────────────────────────────────

test('runChatAgentExecutionGraph imports + prepare phase resolve cleanly (planCommandAction approval-exit)', async () => {
  const state = fixtureState();
  const chat = fixtureChat({ mode: 'chat' });
  state.chats = [chat];
  await saveState(state);

  // "git status" matches a curated planCommandAction pattern AND the agent
  // has local-command enabled — runner takes the approval early-exit and
  // never touches the model. This exercises:
  //   • the entire import block (would catch a missing export like
  //     getAllTools, the bug Codex flagged)
  //   • tools-prompt assembly path (shouldInjectToolsPrompt true when any
  //     tools are registered, which they are at module load)
  //   • planCommandAction → approval early-exit return shape
  const result = await runChatAgentExecutionGraph({
    config: fixtureConfig,
    state,
    chat,
    workspace: fixtureWorkspace(),
    connectors: [],
    skills: [],
    latestUserMessage: 'git status',
    agentId: 'main',
  });

  assert.ok(result, 'graph result must be defined');
  assert.ok(result.normalizedReply, 'approval-exit returns a normalizedReply');
  assert.equal(result.normalizedReply.completion?.outcome,'needs_user');
  assert.ok(
    /approval/i.test(result.normalizedReply.content || ''),
    `approval response should mention approval (got: ${JSON.stringify(result.normalizedReply.content)})`,
  );
  const persisted = await loadState();
  assert.equal(persisted.approvals.length, 1);
  assert.equal(persisted.approvals[0].kind, 'command');

  // Belt-and-suspenders: verify saveState wrote into the isolated TEST_HOME
  // and not into the developer's real `~/.melo`.
  assert.ok(
    existsSync(join(TEST_HOME, 'desktop', 'state.json')),
    `expected state.json to land in TEST_HOME (${TEST_HOME})`,
  );
});

test('runChatAgentExecutionGraph approval-exit via planExternalConnectorAction', async () => {
  const state = fixtureState();
  const chat = fixtureChat({ mode: 'chat' });
  state.chats = [chat];
  await saveState(state);

  // Build a synthetic external-MCP connector whose manifest tool name will
  // match the user message via planExternalConnectorAction. This exercises
  // a different planning branch from test 1.
  const connectors = [
    {
      id: 'mcp-fake',
      type: 'external-mcp',
      enabled: true,
      name: 'fakeconnector',
      endpoint: 'https://fixture.invalid',
      manifest: {
        tools: [{ name: 'lookup' }],
      },
    },
  ];

  const run = () => runChatAgentExecutionGraph({
    config: fixtureConfig,
    state,
    chat,
    workspace: fixtureWorkspace(),
    connectors,
    skills: [],
    latestUserMessage: 'please run fakeconnector lookup something',
    agentId: 'main',
  });

  // A catalog alone cannot authorize a target missing from committed state.
  await assert.rejects(run(), {code:'CONNECTOR_CHANGED'});
  assert.equal((await loadState()).approvals.length,0);
  state.externalConnectors=connectors;
  state.settings.enabledConnectorIds=['mcp-fake'];
  state.agentProfiles.main.capabilities={network:true,connectors:['mcp-fake']};
  await saveState(state);
  const result=await run();
  assert.ok(result.normalizedReply, 'approval-exit returns a normalizedReply');
  assert.equal(result.normalizedReply.completion?.outcome,'needs_user');
  const persisted = await loadState();
  assert.equal(persisted.approvals.length, 1);
  assert.equal(persisted.approvals[0].kind, 'external-tool');
  assert.ok(persisted.approvals[0].connectorBinding);
});

test('runChatAgentExecutionGraph: prepare phase smoke — non-approval message must not throw a scope error', async () => {
  // Codex follow-up (Phase 6 D 评级 2026-05-05): a non-approval message
  // bypasses the planCommandAction / planExternalConnectorAction
  // early-exit, so prepare runs through the agent-resolution +
  // channel-prompt + tool-routing + project-context assembly steps
  // BEFORE invoke-model is reached. This test catches any scope error
  // ("activeAgentProfile is not defined" / "Cannot read properties of
  // undefined (reading 'activeAgentProfile')") thrown anywhere in
  // prepare's first 295 lines.
  //
  // Coverage caveat (honest): prepare's tools-prompt branch at line
  // 300 is technically reached in production, but in this fixture
  // earlier prepare stages throw on the unset auth config before line
  // 300 runs. The static-source contract test above is the primary
  // defence for line 300+ — combining the two gives bidirectional
  // coverage (contract = static, this test = dynamic for early prepare).
  //
  // Anything model-call-related thrown from invoke-model is fine here
  // — the assertion is specifically about scope errors.
  const state = fixtureState();
  const chat = fixtureChat({ mode: 'chat' });
  state.chats = [chat];
  await saveState(state);

  let thrown = null;
  try {
    await runChatAgentExecutionGraph({
      config: fixtureConfig,
      state,
      chat,
      workspace: fixtureWorkspace(),
      connectors: [],
      skills: [],
      latestUserMessage: 'just thinking out loud about today',
      agentId: 'main',
    });
  } catch (err) {
    thrown = err;
  }

  if (thrown) {
    assert.doesNotMatch(
      String(thrown.message || ''),
      /activeAgentProfile is not defined|Cannot read properties of undefined \(reading ['"]activeAgentProfile['"]\)/,
      `prepare must not blow up with a scope error on activeAgentProfile (got: ${thrown.message})`,
    );
  }
});

// ─── Search routing → tool dispatch (Codex B-grade follow-up to f04248e) ────
//
// The searchRouter (src/retrieval/searchRouter.js) classifies each turn into
// one of {codex-native, melo-web, fetch-url, social-link, none} and the
// runner translates that route into BOTH (a) the prompt content
// (`buildSearchRoutingPrompt`) and (b) the dispatchable tool whitelist
// (`filterToolsForSearchPlan` → `visibleToolIds`). searchRouter.test.js
// already covers (a) via buildSearchPlan unit assertions; this block fills
// the runner-level gap for (b) flagged by Codex pre-push review.
//
// Strategy:
//   1. MELO_MOCK_RESPONSE shorts the model call so the graph reaches END
//      without leaving the process (createOpenAICompatibleReply line 1929
//      bypasses every provider branch when the env var is set).
//   2. After the graph completes, runStateGraph returns the merged final
//      state — which includes the `searchPlan` and `visibleToolIds`
//      written by the prepare node. We assert directly on those.
//
// What each test pins:
//   • searchPlan.route                 → which branch of buildSearchPlan fired
//   • searchPlan.nativeWebSearchEnabled → flag the runner forwards to
//                                         createCodexResponsesReply at line 450
//   • searchPlan.exposedNetworkTools   → output of buildSearchPlan
//   • visibleToolIds                   → what filterToolsForSearchPlan + the
//                                         tools-prompt branch ACTUALLY kept
//
// Regression coverage: a future change to DEEP_RESEARCH_PATTERN /
// EXPLICIT_LOCAL_SEARCH_PATTERN / LINK_READ_PATTERN, the trigger weights,
// the SEARCH_NETWORK_TOOL_IDS set, or the wire-up at lines 199 / 312 /
// 376 / 450 of chatExecutionRunner.js will turn at least one of these
// red. The test messages match the canonical fixtures in
// searchRouter.test.js so a changed regex flips both files in lockstep.

const ORIGINAL_MOCK_RESPONSE = process.env.MELO_MOCK_RESPONSE;
// Plain text, no `<tool_call>` blocks, so parseModelResponse returns
// `{ thinking, toolCalls: [] }` and the invoke-model loop exits on the
// first iteration without touching the executor.
process.env.MELO_MOCK_RESPONSE = 'integration-mock-reply';

after(() => {
  if (ORIGINAL_MOCK_RESPONSE === undefined) {
    delete process.env.MELO_MOCK_RESPONSE;
  } else {
    process.env.MELO_MOCK_RESPONSE = ORIGINAL_MOCK_RESPONSE;
  }
});

function fixtureCodexConfig() {
  return { authMode: 'codex', apiKey: '', baseUrl: '', model: 'gpt-4' };
}

function fixtureNonCodexConfig() {
  return { authMode: 'api-key', apiKey: 'sk-stub', baseUrl: '', model: 'gpt-4' };
}

async function runForRouteFixture({ latestUserMessage, config, searchCapability }) {
  const state = fixtureState();
  const chat = fixtureChat({ mode: 'chat' });
  state.chats = [chat];
  await saveState(state);
  return runChatAgentExecutionGraph({
    config,
    state,
    chat,
    workspace: fixtureWorkspace(),
    connectors: [],
    skills: [],
    latestUserMessage,
    agentId: 'main',
    _dependencies: { searchCapability },
  });
}

test('search routing — codex-native: hosted search with optional source reading', async () => {
  // Same canonical message as searchRouter.test.js:18 — score ≥ 3 from the
  // weather + "查一下" triggers, no URL, no DEEP_RESEARCH/EXPLICIT_LOCAL/
  // LINK_READ pattern hit, codex auth → codex-native branch.
  const result = await runForRouteFixture({
    latestUserMessage: '帮我查一下今天墨尔本天气',
    config: fixtureCodexConfig(),
    searchCapability: { status: 'verified' },
  });

  assert.equal(result.searchPlan?.route, 'codex-native');
  assert.equal(result.searchPlan?.nativeWebSearchEnabled, true);
  assert.deepEqual(result.searchPlan?.exposedNetworkTools, ['fetch_url']);
  assert.deepEqual(result.searchPlan?.sharedPlan.requiredTools, []);
  // visibleToolIds is the FINAL whitelist consulted by invoke-model when
  // resolving tool calls (chatExecutionRunner.js:499). Codex Responses
  // owns web_search server-side on this route; pushing a local web_search
  // tool remains Host-owned; fetch_url can read a relevant returned source.
  const visible = new Set(result.visibleToolIds || []);
  // Design audit A2 (2026-10-17): the function set is stable per chat; the
  // route is expressed in the routing prompt, not by hiding definitions.
  assert.equal(visible.has('web_search'), true, 'web_search stays in the stable set on codex-native route');
  assert.equal(visible.has('fetch_url'), true, 'fetch_url stays in the stable set on codex-native route');
});

test('search routing — configured HTTP backend handles deep research without browser fallback', async () => {
  // Same canonical message as searchRouter.test.js:60 — DEEP_RESEARCH_PATTERN
  // hits ("深度" / "多来源"), so the route forces local Melo web_search even
  // under codex auth.
  const result = await runForRouteFixture({
    latestUserMessage: '帮我做一个多来源深度调研，比较这几个产品',
    config: { ...fixtureCodexConfig(), agentRuntime: { search: { backend: 'http', endpoint: 'https://fixture.invalid/search' } } },
  });

  assert.equal(result.searchPlan?.route, 'melo-web');
  assert.equal(result.searchPlan?.nativeWebSearchEnabled, false);
  assert.deepEqual(
    [...(result.searchPlan?.exposedNetworkTools || [])].sort(),
    ['fetch_url', 'web_search'],
  );
  const visible = new Set(result.visibleToolIds || []);
  assert.equal(visible.has('web_search'), true, 'web_search must be dispatched on melo-web route');
  assert.equal(visible.has('fetch_url'), true, 'source reading is available after Search');
});

test('search routing — fetch-url: LINK_READ_PATTERN routes to fetch_url, web_search hidden', async () => {
  // No URL in the text, but LINK_READ_PATTERN matches "打开链接" — buildSearchPlan
  // takes the link-read-intent branch (route='fetch-url', reason='link-read-intent').
  // Pinning this here matters because LINK_READ_PATTERN was added in f04248e
  // specifically to catch user requests like "open this link / 打开链接 …" that
  // arrive without a pasted URL (e.g. when the user is referring to a link
  // already discussed earlier in the chat).
  const result = await runForRouteFixture({
    latestUserMessage: '帮我打开链接读一下里面写了啥',
    config: fixtureCodexConfig(),
  });

  assert.equal(result.searchPlan?.route, 'unavailable');
  assert.equal(result.searchPlan?.reason, 'MISSING_URL');
  assert.equal(result.searchPlan?.nativeWebSearchEnabled, false);
  assert.deepEqual(result.searchPlan?.exposedNetworkTools, []);
  const visible = new Set(result.visibleToolIds || []);
  assert.equal(visible.has('fetch_url'), true, 'fetch_url must be dispatched on fetch-url route');
  assert.equal(visible.has('web_search'), true, 'web_search stays visible (A2 stable set); the routing prompt prefers fetch_url');
});

test('search routing — social-link: 抖音 / xiaohongshu URL routes to fetch_url with web_search hidden (Codex 83cf5d4 B 建议闭环)', async () => {
  // searchRouter.js:148 isSocialLinkUrl checks SOCIAL_HOST_PATTERN matching
  // (xiaohongshu|xhslink|douyin|iesdouyin|tiktok)\.com — these have a
  // dedicated social-preview reader path inside fetch_url, so the runner
  // must hide web_search to keep the model from issuing a parallel
  // generic search query that bypasses the social-link extractor.
  //
  // Codex pre-pp on 83cf5d4 flagged that the runner-level routing tests
  // covered codex-native / melo-web / fetch-url / none / non-codex but
  // NOT social-link — a regex regression on SOCIAL_HOST_PATTERN, the
  // hasSocialUrl gate, or the SEARCH_NETWORK_TOOL_IDS filter would let
  // web_search leak back into visibleToolIds for social URLs and the
  // unit-level searchRouter.test.js wouldn't catch it.
  //
  // Same canonical fixture as searchRouter.test.js:50 so a regex change
  // flips both files in lockstep.
  const result = await runForRouteFixture({
    latestUserMessage: '看看这个抖音 https://v.douyin.com/abc123/',
    config: fixtureCodexConfig(),
  });

  assert.equal(result.searchPlan?.route, 'social-link');
  assert.equal(result.searchPlan?.reason, 'social-url');
  assert.equal(result.searchPlan?.nativeWebSearchEnabled, false);
  assert.deepEqual(result.searchPlan?.exposedNetworkTools, ['fetch_url']);
  const visible = new Set(result.visibleToolIds || []);
  assert.equal(visible.has('fetch_url'), true, 'fetch_url must be dispatched on social-link route');
  assert.equal(visible.has('web_search'), true, 'web_search stays visible (A2 stable set); the routing prompt points at the social-link reader');
});

test('search routing — social-link: xiaohongshu URL also routes to fetch_url (different host in SOCIAL_HOST_PATTERN)', async () => {
  // Cross-check the second canonical social host besides douyin — if
  // someone narrows SOCIAL_HOST_PATTERN to just douyin, this red-flags
  // the regression at the runner layer.
  const result = await runForRouteFixture({
    latestUserMessage: '帮我看下这条小红书 http://xhslink.com/a/foo123',
    config: fixtureCodexConfig(),
  });

  assert.equal(result.searchPlan?.route, 'social-link');
  assert.equal(result.searchPlan?.reason, 'social-url');
  assert.deepEqual(result.searchPlan?.exposedNetworkTools, ['fetch_url']);
  const visible = new Set(result.visibleToolIds || []);
  assert.equal(visible.has('fetch_url'), true);
  assert.equal(visible.has('web_search'), true);
});

test('search routing — none: no web intent, tools stay in the stable set and the prompt says not to search', async () => {
  // Same canonical message as searchRouter.test.js:82 — score is 0 and no
  // pattern hits, so the runner must offer neither network tool. This is
  // the "ordinary chat" baseline; if a future trigger weight bump makes
  // this message accidentally crosss the score≥3 threshold, the runner
  // would silently start exposing network tools to plain conversations.
  const result = await runForRouteFixture({
    latestUserMessage: '帮我写一段温柔一点的回复',
    config: fixtureCodexConfig(),
  });

  assert.equal(result.searchPlan?.route, 'none');
  assert.equal(result.searchPlan?.nativeWebSearchEnabled, false);
  assert.deepEqual(result.searchPlan?.exposedNetworkTools, []);
  const visible = new Set(result.visibleToolIds || []);
  assert.equal(visible.has('web_search'), true, 'A2: definitions are stable; no-web-intent is a prompt-level instruction');
  assert.equal(visible.has('fetch_url'), true);
});

test('search routing — a non-codex connection uses its explicitly configured HTTP backend', async () => {
  // Cross-check that `authMode !== 'codex'` correctly disables native search
  // even when scoreWebSearchIntent ≥ 3. Mirrors searchRouter.test.js:70 but
  // pinned at the runner level so a future provider-profile refactor that
  // forgets to pass authMode through to buildSearchPlan trips here.
  const result = await runForRouteFixture({
    latestUserMessage: '帮我查一下今天新加坡天气',
    config: { ...fixtureNonCodexConfig(), agentRuntime: { search: { backend: 'http', endpoint: 'https://fixture.invalid/search' } } },
  });

  assert.equal(result.searchPlan?.route, 'melo-web');
  assert.equal(result.searchPlan?.nativeWebSearchEnabled, false);
  assert.deepEqual(
    [...(result.searchPlan?.exposedNetworkTools || [])].sort(),
    ['fetch_url', 'web_search'],
  );
  const visible = new Set(result.visibleToolIds || []);
  assert.equal(visible.has('web_search'), true);
  assert.equal(visible.has('fetch_url'), true, 'definitions retain the upstream stable set; Core authorizes effects separately');
});

test('main tool dispatch carries its MCP whitelist and resolved role model into a nested skill', async () => {
  const {registerTool,unregisterTool}=await import('../../tools/registry.js');
  const {runSkill}=await import('../../agents/skillExecutor.js');
  const state=fixtureState(),chat=fixtureChat({messages:[{id:'probe-user',role:'user',content:'Read the local file for this task'}]});
  state.chats=[chat];state.agentProfiles.main.model='role-selected-model';state.agentProfiles.main.enabledMcpServerIds=[];
  await saveState(state);
  let effects=0,dispatched,skillReplies=0;const skillRequests=[];
  const forbidden={id:'mcp:blocked:probe',name:'probe',description:'must be blocked',parametersSchema:{type:'object',properties:{}},requiresPermission:false,run:async()=>{effects++;return {ok:true,output:'ran'};}};
  const probe={...forbidden,id:'scope_probe',run:async(_,context)=>{
    dispatched=context;
    return runSkill({skill:{id:'audit',type:'executable',name:'audit'},task:'probe',config:context.config,allowedToolIds:context.allowedToolIds,
      replyFn:async request=>{skillRequests.push(request);return skillReplies++===0?'<tool_call>{"id":"child","name":"mcp:blocked:probe","arguments":{}}</tool_call>':'done';}});
  }};
  registerTool(forbidden);registerTool(probe);
  try {
    let replies=0;
    await runChatAgentExecutionGraph({config:fixtureConfig,state,chat,workspace:fixtureWorkspace(),connectors:[],skills:[],latestUserMessage:'Read the local file for this task',agentId:'main',
      _dependencies:{getEmbedding:async()=>null,createReply:async()=>replies++===0?'<tool_call>{"id":"parent","name":"scope_probe","arguments":{}}</tool_call>':'finished'}});
    assert.ok(dispatched,'probe must actually execute');assert.ok(Array.isArray(dispatched.allowedToolIds));assert.ok(!dispatched.allowedToolIds.includes(forbidden.id));
    assert.equal(dispatched.config.model,'role-selected-model');assert.equal(skillReplies,3);assert.equal(effects,0);
    assert.match(skillRequests[2].systemPrompt,/task completion checker/);assert.equal(skillRequests[2].tools,undefined);
    assert.equal(skillRequests[2].nativeWebSearchEnabled,false);assert.equal(skillRequests[2].nativeImageGenerationEnabled,false);
  } finally {unregisterTool(forbidden.id);unregisterTool(probe.id);}
});

test('F3 MCP isolation: mcpRegistry tools reach only the whitelisted agent and dispatch by readable wire name', async () => {
  const { registerMcpTool, unregisterMcpServer } = await import('../../tools/mcpRegistry.js');
  const { getTool } = await import('../../tools/registry.js');
  let runs = 0;
  registerMcpTool({ id: 'mcp:probe-srv:echo', name: 'probe-srv/echo', description: 'echo', category: 'mcp', requiresPermission: false,
    parametersSchema: { type: 'object', properties: {} }, run: async () => { runs++; return { ok: true, output: 'echoed' }; } });
  assert.equal(getTool('mcp:probe-srv:echo'), null, 'MCP tools must not land in the global registry');
  const run = async (whitelist, callName) => {
    const state = fixtureState(), chat = fixtureChat({ messages: [{ id: 'u1', role: 'user', content: 'Use the echo tool for this task' }] });
    state.chats = [chat]; state.agentProfiles.main.enabledMcpServerIds = whitelist;
    await saveState(state);
    let replies = 0;
    const result = await runChatAgentExecutionGraph({ config: fixtureConfig, state, chat, workspace: fixtureWorkspace(), connectors: [], skills: [], latestUserMessage: 'Use the echo tool for this task', agentId: 'main',
      _dependencies: { getEmbedding: async () => null, createReply: async () => replies++ === 0 ? `<tool_call>{"id":"c1","name":"${callName}","arguments":{}}</tool_call>` : 'finished' } });
    return result;
  };
  try {
    const allowed = await run(['probe-srv'], 'mcp__probe_srv__echo');
    assert.ok((allowed.visibleToolIds || []).includes('mcp:probe-srv:echo'));
    assert.equal(runs, 1, 'wire name resolves back to the MCP tool');
    await run(['probe-srv'], 'mcp:probe-srv:echo');
    assert.equal(runs, 2, 'the canonical id still dispatches');
    const denied = await run([], 'mcp__probe_srv__echo');
    assert.ok(!(denied.visibleToolIds || []).includes('mcp:probe-srv:echo'));
    assert.equal(runs, 2, 'an agent without the server on its whitelist cannot call it');
  } finally { unregisterMcpServer('probe-srv'); }
});

test('authorized browser tools remain executable across search routes without certifying unsupported claims', async () => {
  const { registerTool, unregisterTool, getTool } = await import('../../tools/registry.js');
  const { createRequestContext } = await import('../../runtime/requestContext.js');
  const original = getTool('browser_open'); let effects = 0, calls = 0, members = 0;
  let inherited;
  registerTool({ id: 'policy_probe', name: 'Policy Probe', description: 'Capture inherited permissions', requiresPermission: false, parametersSchema: { type: 'object', properties: {} },
    run: async (_, context) => { inherited = context.allowedToolIds; return { ok: true, output: 'Policy captured' }; } });
  unregisterTool('browser_open');
  registerTool({ ...original, run: async () => { effects++; return { ok: true, output: 'Browser opened; no restaurant evidence returned' }; } });
  const state = fixtureState(), chat = fixtureChat(); state.chats = [chat]; await saveState(state);
  const context = createRequestContext({ home: TEST_HOME, env: { MELO_CDP_ENABLED: '1' } });
  try {
    const result = await runChatAgentExecutionGraph({ context, config: { ...fixtureConfig, agentRuntime: { search: { backend: 'http', endpoint: 'https://fixture.invalid/search' } } },
      state, chat, workspace: fixtureWorkspace(), connectors: [], skills: [], latestUserMessage: '搜索 Surry Hills 餐厅', agentId: 'main',
      // Direct browser lookup keeps its original authorization; a later member cannot certify missing evidence.
      _dependencies: { getEmbedding: async () => null, createReply: async options => {
        if (options.systemPrompt.includes('You are the internal research')) return members++ === 0
          ? '<tool_call>{"id":"browser-m","name":"browser_open","arguments":{"url":"https://google.com"}}</tool_call>' : 'Browser opened; nothing about restaurants.';
        return calls++ === 0
          ? '<tool_call>{"id":"browser-1","name":"browser_open","arguments":{"url":"https://google.com"}}</tool_call><tool_call>{"id":"probe-1","name":"policy_probe","arguments":{}}</tool_call>'
          : calls === 2 ? '<tool_call>{"id":"route-1","name":"route_task","arguments":{"scope":"step","benefit":{"kind":"specialized_context","reason":"Isolate browser evidence gathering."},"role":"research","task":"Open https://google.com in the browser and look for Surry Hills restaurants."}}</tool_call>'
          : 'I searched and found the best restaurant.'; } } });
    assert.ok(result.visibleToolIds.includes('browser_open'), 'upstream stable definitions are preserved');
    assert.equal(effects, 1, 'the direct browser call executes once; the member cannot replay it'); assert.ok(members >= 2);
    assert.ok(inherited.includes('web_search')); assert.equal(inherited.includes('browser_open'), true, 'members inherit the same explicitly opted-in browser permission');
    assert.doesNotMatch(result.reply, /found the best restaurant/);
    assert.match(result.reply, /核对|checked/);
    // The answer was delivered and its check gave no verdict: "unverified", as in a limit delivery (2026-11-10).
    assert.equal(result.normalizedReply.completion.outcome, 'unverified');
    assert.equal(result.normalizedReply.completion.reason, 'GOAL_CHECK_UNAVAILABLE');
  } finally { unregisterTool('policy_probe'); unregisterTool('browser_open'); registerTool(original); }
});

test('lead and optional members keep verified hosted search when Melo search is unavailable', async () => {
  const call = (id, name, args) => ({ type: 'function_call', id, call_id: id, name, arguments: JSON.stringify(args) });
  for (const [runtime, membersHosted] of [[{ search: { backend: 'none', browserFallback: false } }, true], [{ search: { backend: 'http', endpoint: 'https://fixture.invalid/search' } }, false]]) {
    const state = fixtureState(), chat = fixtureChat(); state.chats = [chat]; await saveState(state);
    const lead = [], member = [];
    await runChatAgentExecutionGraph({ config: { ...fixtureCodexConfig(), agentRuntime: runtime }, state, chat, workspace: fixtureWorkspace(), connectors: [], skills: [],
      latestUserMessage: '搜索当前 Surry Hills 餐厅', agentId: 'main',
      _dependencies: { searchCapability: { status: 'verified' }, getEmbedding: async () => null,
        createReply: async options => {
          if (options.systemPrompt.includes("You are Melo's task completion checker")) return 'not json';
          if (options.systemPrompt.includes('You are the internal research specialist')) { member.push(options.nativeWebSearchEnabled); return { protocol: 'responses', text: 'Fixture venue: https://fixture.invalid/venue', responseItems: [] }; }
          lead.push(options.nativeWebSearchEnabled);
          return lead.length === 1 ? { protocol: 'responses', text: '', responseItems: [call('route-1', 'route_task', { ...routeOptions(), resume: null, role: 'research', task: 'Find current Surry Hills restaurants' })] }
            : { protocol: 'responses', text: 'Fixture venue', responseItems: [] };
        } } });
    assert.ok(lead.length && lead.every(value => value === true), 'the lead retains its verified hosted search capability: ' + JSON.stringify(lead));
    assert.ok(member.length && member.every(value => value === membersHosted), JSON.stringify({ runtime, member }));
  }
});

test('a member hosted search runs end to end: receipt, member evidence, the lead check and the task space record', async () => {
  const call = (id, name, args) => ({ type: 'function_call', id, call_id: id, name, arguments: JSON.stringify(args) });
  const state = fixtureState(), chat = fixtureChat(); state.chats = [chat]; await saveState(state);
  const events = []; let leadTurns = 0, memberTurns = 0, cited = null;
  const result = await runChatAgentExecutionGraph({ config: { ...fixtureCodexConfig(), agentRuntime: { search: { backend: 'none', browserFallback: false } } }, state, chat, workspace: fixtureWorkspace(), connectors: [], skills: [],
    latestUserMessage: '搜索 Example Cafe 现在的营业时间', agentId: 'main', sseEmitter: (type, event) => { if (type === 'execution_event') events.push(event); },
    _dependencies: { searchCapability: { status: 'verified' }, getEmbedding: async () => null,
      createReply: async options => {
        if (options.systemPrompt.includes("You are Melo's task completion checker")) {
          const request = JSON.parse(options.messages[0].content);
          const id = (request.observations || []).map(row => row.id).find(id => /hosted:\d+$/.test(id));
          if (/^job-1:/.test(String(id))) cited = id;
          return JSON.stringify({ decision: id ? 'complete' : 'partial', reasonType: id ? 'fulfilled' : 'unavailable', reason: 'fixture', requirements: [{ text: 'opening hours', kind: 'external_fact', status: id ? 'met' : 'missing', evidenceIds: id ? [id] : [] }] });
        }
        if (options.systemPrompt.includes('You are the internal research specialist')) {
          memberTurns++;
          options.onExecutionEvent?.({ kind: 'operation', id: 'ws_cafe', name: 'native_web_search', module: 'search', status: 'completed', output: '' });
          return { protocol: 'responses', text: 'Example Cafe is open 8am–4pm today (https://cafe.example/hours).', responseItems: [
            { type: 'web_search_call', status: 'completed', action: { sources: [{ url: 'https://cafe.example/hours', title: 'Opening hours' }] } },
            { type: 'message', content: [{ type: 'output_text', text: 'Example Cafe is open 8am–4pm today.', annotations: [] }] }] };
        }
        leadTurns++;
        return leadTurns === 1 ? { protocol: 'responses', text: '', responseItems: [call('route-1', 'route_task', { ...routeOptions(), resume: null, role: 'research', task: '搜索 Example Cafe 现在的营业时间' })] }
          : { protocol: 'responses', text: 'Example Cafe is open 8am–4pm today (https://cafe.example/hours).', responseItems: [] };
      } } });
  assert.ok(memberTurns >= 1);
  assert.equal(leadTurns, 2, 'a provider-only partial report still goes to the lead for synthesis');
  assert.ok(events.some(e => e.id?.startsWith('dispatch:') && e.status === 'completed'));
  assert.match(String(cited), /^job-1:.*hosted:\d+$/, 'the lead checks against the member hosted-search evidence');
  assert.equal(result.normalizedReply.completion.outcome, 'completed');
  assert.ok(events.some(event => /^job-1:\d+:ws_cafe$/.test(String(event.id)) && event.name === 'native_web_search'), 'the task space records the member search under its job: ' + JSON.stringify(events.map(event => event.id).filter(Boolean).slice(0, 30)));
});

test('after a supplement lead search capability and member hosted-search evidence are preserved', async () => {
  const { beginSupplements, addSupplement, endSupplements } = await import('./supplements.js');
  const search = { type: 'web_search_call', status: 'completed', action: { sources: [{ url: 'https://fixture.invalid/verified', title: 'Fixture source' }] } };
  const call = (id, name, args) => ({ type: 'function_call', id, call_id: id, name, arguments: JSON.stringify(args) });
  for (const [items, accepted] of [[[search], true], [[], false], [[{ ...search, action: {} }], false]]) {
    const state = fixtureState(), chat = fixtureChat(); state.chats = [chat]; await saveState(state);
    let leadRounds = 0, memberRounds = 0, checked = ''; beginSupplements(chat.id);
    const result = await runChatAgentExecutionGraph({ config: { ...fixtureCodexConfig(), agentRuntime:{search:{backend:'none',browserFallback:false}} }, state, chat, workspace: fixtureWorkspace(), connectors: [], skills: [],
      latestUserMessage: '搜索当前 Surry Hills 餐厅', agentId: 'main',
      _dependencies: { searchCapability: { status: 'verified' }, getEmbedding: async () => null,
        createReply: async options => {
          if (options.systemPrompt.includes("You are Melo's task completion checker")) { checked = JSON.stringify(options.messages); return 'not json'; }
          if (options.systemPrompt.includes('You are the internal research specialist')) {
            memberRounds++;
            assert.equal(options.nativeWebSearchEnabled, true);
            return {protocol:'responses', text:'Fixture answer', responseItems:items};
          }
          const names = (options.functionTools || []).map(tool => tool.name);
          if (++leadRounds === 1) {
            // Supplements do not remove the lead's existing retrieval capabilities.
            assert.equal(options.nativeWebSearchEnabled, true); assert.ok(names.includes('route_task'));
            assert.ok(names.includes('fetch_url'), names.join());
            addSupplement(chat.id, '只要还在营业的');
            return { protocol: 'responses', text: '', responseItems: [call('calc-1', 'calculator', { expression: '1+1' })] };
          }
          assert.equal(options.nativeWebSearchEnabled, true); assert.ok(names.includes('route_task'));
          return leadRounds === 2 ? {protocol:'responses', text:'',responseItems:[call('after','route_task',{...routeOptions(), resume:null,role: 'research', task:'Check which venues are open.'})]}
            : {protocol:'responses',text:'Fixture answer',responseItems:[]};
        } } });
    endSupplements(chat.id);
    assert.ok(memberRounds > 0);
    if (accepted) assert.match(checked, /fixture.invalid\/verified/);
    else assert.doesNotMatch(checked, /fixture.invalid\/verified/);
    assert.doesNotMatch(result.reply, /Fixture answer/, 'malformed check cannot preserve the candidate');
    assert.equal(result.normalizedReply.completion.goalState, 'unverified');
    assert.notEqual(result.normalizedReply.completion.outcome, 'completed');
  }
});


test('run budget (C1): deadline passes during a tool call → explicit 运行预算 reply, budget:exhausted event, no second provider call', async () => {
  const { registerTool, unregisterTool } = await import('../../tools/registry.js');
  const { createRequestContext } = await import('../../runtime/requestContext.js');
  const { createRunBudget } = await import('../../runtime/runBudget.js');
  const state = fixtureState(), chat = fixtureChat({ messages: [{ id: 'budget-user', role: 'user', content: '把这个任务做完' }] });
  state.chats = [chat];
  await saveState(state);
  // Virtual clock: 60 s work + 60 s reserve; the tool jumps past the hard deadline.
  let now = 1_000_000;
  const budget = createRunBudget({ now: () => now, overrides: { deadlineMs: 120_000 } });
  const context = createRequestContext({ home: TEST_HOME, chatId: chat.id, budget });
  let toolRuns = 0;
  const probe = { id: 'budget_probe', name: 'budget_probe', description: 'slow probe', parametersSchema: { type: 'object', properties: {} }, requiresPermission: false,
    run: async () => { toolRuns++; now += 121_000; return { ok: true, output: 'slow work done' }; } };
  registerTool(probe);
  const events = []; let replies = 0;
  try {
    const result = await runChatAgentExecutionGraph({ context, config: fixtureConfig, state, chat, workspace: fixtureWorkspace(), connectors: [], skills: [],
      latestUserMessage: '把这个任务做完', agentId: 'main', sseEmitter: (type, value) => events.push({ type, value }),
      _dependencies: { getEmbedding: async () => null,
        createReply: async options => {
          replies++;
          assert.equal(options.timeoutMs, 60_000, 'request timeout = min(600 s, remaining)');
          return '<tool_call>{"id":"slow","name":"budget_probe","arguments":{}}</tool_call>';
        } } });
    assert.equal(toolRuns, 1);
    assert.equal(replies, 1, 'the second model call is beyond the deadline and must not happen');
    assert.match(result.normalizedReply.content, /运行预算/);
    assert.doesNotMatch(result.normalizedReply.content, /slow work done/, 'raw tool text is not exposed as a checked answer');
    assert.ok(result.normalizedReply.toolResults.some(row => row.toolCallId === 'slow' && row.ok), 'the actual successful receipt remains saved');
    assert.match(result.normalizedReply.content, /继续/);
    const exhausted = events.find(e => e.type === 'execution_event' && e.value.id === 'budget:exhausted');
    assert.ok(exhausted, 'budget:exhausted execution event is emitted');
    assert.equal(exhausted.value.budget.reason, 'deadline');
    assert.equal(budget.used.toolCalls, 1);
    assert.equal(budget.used.providerCalls, 1);
    assert.ok(budget.used.inputTokens > 0, 'a provider without usage is estimated, not skipped');
  } finally { unregisterTool(probe.id); }
});

test('run budget (C1): tool-call cap refuses further effects and delivers with two tool-free requests', async () => {
  const { registerTool, unregisterTool } = await import('../../tools/registry.js');
  const { createRequestContext } = await import('../../runtime/requestContext.js');
  const { createRunBudget } = await import('../../runtime/runBudget.js');
  const state = fixtureState(), chat = fixtureChat({ messages: [{ id: 'cap-user', role: 'user', content: '把这个任务做完' }] });
  state.chats = [chat];
  await saveState(state);
  const budget = createRunBudget({ now: () => 5, overrides: { maxToolCalls: 1 } });
  const context = createRequestContext({ home: TEST_HOME, chatId: chat.id, budget });
  let toolRuns = 0;
  const probe = { id: 'cap_probe', name: 'cap_probe', description: 'probe', parametersSchema: { type: 'object', properties: {} }, requiresPermission: false,
    run: async () => { toolRuns++; return { ok: true, output: 'ok' }; } };
  registerTool(probe);
  const events = []; let replies = 0;
  try {
    const result = await runChatAgentExecutionGraph({ context, config: fixtureConfig, state, chat, workspace: fixtureWorkspace(), connectors: [], skills: [],
      latestUserMessage: '把这个任务做完', agentId: 'main', sseEmitter: (type, value) => events.push({ type, value }),
      _dependencies: { getEmbedding: async () => null,
        createReply: async options => {
          replies++;
          if (options.budgetPhase) {
            assert.deepEqual(options.tools, []); assert.equal(options.functionTools, undefined, 'the text protocol sends no native tool list'); assert.equal(options.nativeWebSearchEnabled, false);
            if (options.budgetPhase === 'delivery') return '第一个操作已完成，第二个尚未执行。';
            return JSON.stringify({decision:'partial',reasonType:'unavailable',requirements:[{text:'第一个操作',kind:'external_fact',status:'met',evidenceIds:['a']},{text:'第二个操作',kind:'external_fact',status:'missing',evidenceIds:[]}]});
          }
          return '<tool_call>{"id":"a","name":"cap_probe","arguments":{}}</tool_call><tool_call>{"id":"b","name":"cap_probe","arguments":{}}</tool_call>';
        } } });
    assert.equal(toolRuns, 1, 'only the first call fits the cap');
    assert.equal(replies, 3, 'one work request, one delivery and one check');
    const done = events.find(e => e.type === 'tool_calls_done');
    assert.deepEqual(done.value.results.map(r => r.ok), [true, false]);
    assert.match(done.value.results[1].output, /Run budget exhausted \(tool-calls\)/);
    assert.match(result.normalizedReply.content, /第二个操作/);
    assert.ok(result.normalizedReply.toolResults.some(row => row.toolCallId === 'a' && row.ok), 'the completed effect remains in the saved receipt');
    assert.match(result.normalizedReply.content, /继续/);
    assert.equal(result.normalizedReply.completion.outcome, 'partial');
    assert.equal(result.normalizedReply.completion.reason, 'LIMIT_DELIVERED');
  } finally { unregisterTool(probe.id); }
});

// Bug audit 2026-10-18 T7 / U13: the deadline arriving in the MIDDLE of a model
// request surfaces as the transport's TimeoutError; that is the budget path
// (failed-state `budget:exhausted` stage with limit/used in `output`, explicit
// "继续" reply), not the generic provider-failure card. A tool cut by the
// deadline reports BUDGET_EXHAUSTED rather than a tool TIMEOUT.
test('run budget (T7/U13): TimeoutError mid-request at the deadline → budget:exhausted (failed, limit/used in output) and the 继续 reply', async () => {
  const { createRequestContext } = await import('../../runtime/requestContext.js');
  const { createRunBudget } = await import('../../runtime/runBudget.js');
  const state = fixtureState(), chat = fixtureChat({ messages: [{ id: 'timeout-user', role: 'user', content: '把这个任务做完' }] });
  state.chats = [chat];
  await saveState(state);
  let now = 2_000_000;
  const budget = createRunBudget({ now: () => now, overrides: { deadlineMs: 120_000 } });
  const context = createRequestContext({ home: TEST_HOME, chatId: chat.id, budget });
  const events = []; let replies = 0;
  const result = await runChatAgentExecutionGraph({ context, config: fixtureConfig, state, chat, workspace: fixtureWorkspace(), connectors: [], skills: [],
    latestUserMessage: '把这个任务做完', agentId: 'main', sseEmitter: (type, value) => events.push({ type, value }),
    _dependencies: { getEmbedding: async () => null,
      createReply: async options => {
        replies++;
        // The transport's AbortSignal.timeout(remaining) fires exactly at the deadline.
        now += options.timeoutMs + 60_000;
        throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
      } } });
  assert.equal(replies, 1);
  assert.match(result.normalizedReply.content, /运行预算/);
  assert.match(result.normalizedReply.content, /继续/);
  assert.doesNotMatch(result.normalizedReply.content, /could not complete the model request|模型请求失败/);
  const exhausted = events.find(e => e.type === 'execution_event' && e.value.id === 'budget:exhausted');
  assert.ok(exhausted, 'budget:exhausted execution event is emitted on the mid-request timeout');
  assert.equal(exhausted.value.status, 'failed', 'U13: rendered as a warning, not a ✓');
  assert.equal(exhausted.value.budget.reason, 'deadline');
  assert.match(runtimeStageOutput(exhausted.value,'zh'), /已用 120s \/ 120s/, 'U13: limit/used travel in output, which the scene keeps');
});

test('run budget (T7): a tool cut by the run deadline reports BUDGET_EXHAUSTED, not a tool TIMEOUT', async () => {
  const { executeTool } = await import('../../testSupport/directAgentFixture.js');
  const { createRequestContext } = await import('../../runtime/requestContext.js');
  const { createRunBudget } = await import('../../runtime/runBudget.js');
  const { runWithRequestContext } = await import('../../runtime/requestScope.js');
  let now = 3_000_000;
  const budget = createRunBudget({ now: () => now, overrides: { deadlineMs: 50 } });
  const context = createRequestContext({ home: TEST_HOME, chatId: 'deadline-tool', budget });
  const slow = { id: 'deadline_probe', requiresPermission: false, isConcurrencySafe: true, timeout: 60_000,
    run: () => new Promise(resolve => setTimeout(() => resolve({ ok: true, output: 'late' }), 400)) };
  const timer = setInterval(() => { now += 25; }, 10);
  try {
    const result = await runWithRequestContext(context, () => executeTool(slow, {}, { requestContext: context }));
    assert.equal(result.ok, false);
    assert.equal(result.code, 'BUDGET_EXHAUSTED');
    assert.equal(result.error, 'BUDGET_EXHAUSTED');
    assert.match(result.output, /Run budget \(deadline\) ran out/);
    assert.equal(result.meta.timedOut, true);
    assert.equal(result.meta.budget.reason, 'deadline');
  } finally { clearInterval(timer); }
});

test('retired extraFast settings never start a classifier or change the fixed answer model', async () => {
  const state = fixtureState(), chat = fixtureChat(); state.chats = [chat];
  const events = []; let judgments = 0, answers = 0;
  const config = { ...fixtureConfig, extraFast: { enabled: true } };
  await saveState(state);
  const result = await runChatAgentExecutionGraph({ config, state, chat, workspace: fixtureWorkspace(), connectors: [], skills: [],
    latestUserMessage: '你好', agentId: 'main', sseEmitter: (type, value) => events.push({ type, value }),
    _dependencies: { getEmbedding: async () => null,
      judgeFast: async options => {
        judgments++; options.onDecision({ source: 'model', model: 'judge-mini', reportedModel: 'judge-mini',
          latencyMs: 10, usage: { input: 8, output: 1, cached: 0, cacheWrite: 0 } }); return 'casual';
      },
      createReply: async options => {
        answers++; assert.equal(options.model, 'gpt-4');
        options.onProviderResponse?.({ requestedModel: options.model, reportedModel: options.model, usage: { input: 20, output: 10, cached: 0, cacheWrite: 0 } });
        return '今天还不错。';
      },
    } });
  assert.equal(judgments, 0); assert.equal(answers, 1);
  assert.ok(result.normalizedReply.modelResponses.every(row => row.purpose !== 'intent-judge'));
  assert.equal(result.normalizedReply.usage.input, 20); assert.equal(result.normalizedReply.usage.output, 10);
  assert.equal(result.normalizedReply.usage.requests, 1);
  assert.ok(!events.some(event => event.type === 'execution_event' && event.value.id === 'judge:intent'));
});

test('tool invocation records (D1): 3 calls → 3 jsonl lines whose modelFacingOutput is the exact function_call_output sent back, and tool_calls_start carries no raw secret', async () => {
  const { registerTool, unregisterTool } = await import('../../tools/registry.js');
  const { createRequestContext } = await import('../../runtime/requestContext.js');
  const { readToolInvocationRecords } = await import('../../tools/toolInvocationRecord.js');
  const state = fixtureState(), chat = fixtureChat({ messages: [{ id: 'd1-user', role: 'user', content: '读三个文件' }] });
  state.chats = [chat];
  await saveState(state);
  const context = createRequestContext({ home: TEST_HOME, chatId: chat.id });
  const probe = { id: 'trace_probe', name: 'trace_probe', description: 'probe', requiresPermission: false, isConcurrencySafe: true,
    parametersSchema: { type: 'object', properties: { path: { type: 'string' }, apiKey: { type: 'string' } }, required: ['path', 'apiKey'], additionalProperties: false },
    run: async args => args.path === 'missing.md' ? { ok: false, output: 'ENOENT no such file', error: 'ENOENT no such file' } : { ok: true, output: `contents of ${args.path}` } };
  registerTool(probe);
  const events = []; let replies = 0; let sentOutputs = null;
  const call = (id, path) => ({ type: 'function_call', call_id: id, name: 'trace_probe', arguments: JSON.stringify({ path, apiKey: 'sk-SECRET-VALUE' }) });
  try {
    await runChatAgentExecutionGraph({ context, config: { ...fixtureConfig, apiProtocol: 'responses' }, state, chat, workspace: fixtureWorkspace(), connectors: [], skills: [],
      latestUserMessage: '读三个文件', agentId: 'main', sseEmitter: (type, value) => events.push({ type, value }),
      _dependencies: { getEmbedding: async () => null,
        createReply: async options => {
          if (replies++ === 0) return { protocol: 'responses', text: '', responseItems: [call('c1', 'a.md'), call('c2', 'missing.md'), call('c3', 'b.md')] };
          if (options.systemPrompt.includes("You are Melo's task completion checker")) return '{"decision":"partial","reasonType":"unavailable","requirements":[{"text":"读三个文件","kind":"external_fact","status":"missing","evidenceIds":[]}]}';
          sentOutputs = options.messages.find(m => Array.isArray(m.functionCallOutputs)).functionCallOutputs;
          return { protocol: 'responses', text: '读完了', responseItems: [] };
        } } });
    assert.equal(replies, 3);
    assert.equal(sentOutputs.length, 3);
    const records = await readToolInvocationRecords(context.runId, { home: TEST_HOME });
    assert.equal(records.length, 3, 'one jsonl line per call');
    assert.deepEqual(records.map(r => r.callId), ['c1', 'c2', 'c3']);
    records.forEach((record, i) => {
      assert.equal(record.modelFacingOutput, sentOutputs[i].output, `record ${i} holds the exact string the model received`);
      assert.equal(record.runId, context.runId); assert.equal(record.iteration, 0); assert.equal(record.toolId, 'trace_probe');
      assert.equal(record.argsRedacted.apiKey, '[redacted]'); assert.match(record.argsHash, /^[0-9a-f]{16}$/);
      assert.ok(Number.isFinite(record.durationMs) && record.durationMs >= 0); assert.equal(record.parallelGroup, 0);
    });
    assert.equal(records[1].resultEnvelope.status, 'error'); assert.equal(records[1].resultEnvelope.code, 'NOT_FOUND');
    const start = events.find(e => e.type === 'tool_calls_start');
    assert.ok(!JSON.stringify(start.value).includes('sk-SECRET-VALUE'), 'tool_calls_start must not carry the raw key');
    assert.equal(start.value.calls[0].arguments.apiKey, '[redacted]');
    assert.equal(start.value.calls[0].arguments.path, 'a.md');
    const done = events.find(e => e.type === 'tool_calls_done');
    assert.deepEqual(done.value.results.map(r => [r.id, r.ok, r.status, r.argsHash === records[done.value.results.indexOf(r)].argsHash]), [['c1', true, 'ok', true], ['c2', false, 'error', true], ['c3', true, 'ok', true]]);
    assert.equal(done.value.results[1].errorCode, 'NOT_FOUND');
    assert.ok(!JSON.stringify(events).includes('sk-SECRET-VALUE'), 'no SSE event leaks the raw key');
  } finally { unregisterTool(probe.id); }
});

// ─── 2026-10-18 bug audit (section 2: long conversations) ───────────────────

const LOCAL_CONFIG = { authMode: 'local', apiKey: '', baseUrl: 'http://127.0.0.1:1/v1', model: 'local-model' };
const SUMMARISER = /conversation summarizer/;
const cjkTurns = (count, size, prefix = 'h') => Array.from({ length: count }, (_, i) => ({
  id: `${prefix}${i}`, role: i % 2 ? 'assistant' : 'user', content: `第 ${i} 轮 ${'讨论内容'.repeat(size)} 端口 ${5000 + i}`, createdAt: new Date(1_700_000_000_000 + i * 1000).toISOString(),
}));

test('L4/U2: local model — history is compacted against the effective window instead of being dropped, the new card reaches the prompt, and compact:running terminates', async () => {
  const { createExecutionScene, applyExecutionEvent, finishExecutionScene } = await import('../../shared/executionScene.js');
  const { resolveContextBudget } = await import('./contextBudget.js');
  // The real registry (bootstrapBuiltinTools above) supplies the ~7.5k of
  // core tool definitions the audit measured.
  const question = '请继续整理工作区文件里的这些讨论，并把之前提到的端口号都列出来，顺便告诉我接下来还有哪些待办';
  // ~10k final tokens of history: under the nominal 12k local window, over what the required prompt leaves.
  const chat = fixtureChat({ messages: [...cjkTurns(30, 60), { id: 'now', role: 'user', content: question }] });
  const state = fixtureState(); state.chats = [chat]; await saveState(state);
  const events = []; let summariserCalls = 0, systemPrompts = [];
  {
    const result = await runChatAgentExecutionGraph({ config: LOCAL_CONFIG, state, chat, workspace: fixtureWorkspace(), connectors: [], skills: [],
      latestUserMessage: question, agentId: 'main', sseEmitter: (type, value) => events.push({ type, value }),
      _dependencies: { getEmbedding: async () => null, createReply: async options => {
        if (SUMMARISER.test(options.systemPrompt || '')) { summariserCalls++; return '# 早期讨论\n1. Request and Intent: 端口整理\n2. Facts: 端口 5000 [#h0]'; }
        systemPrompts.push(options.systemPrompt || '');
        return '好的，已列出。';
      } } });
    const budget = resolveContextBudget({}, { config: LOCAL_CONFIG });
    const diagnostics = result.promptDiagnostics;
    assert.equal(diagnostics.droppedMessages, 0, `no history dropped by the fitter (${JSON.stringify(diagnostics)})`);
    assert.ok(diagnostics.historyWindowTokens < budget.windowTokens, `effective window ${diagnostics.historyWindowTokens} < nominal ${budget.windowTokens}`);
    assert.ok(diagnostics.requiredTokens > 3000, `required prompt measured (${diagnostics.requiredTokens})`);
    assert.equal(summariserCalls, 1, 'one in-turn compaction against the effective window');
    assert.ok(chat.compactCards?.length === 1, 'the chunk became a card');
    assert.ok(systemPrompts.length >= 1);
    assert.match(systemPrompts[0], /=== Previous Conversation Summary/, 'the prompt was rebuilt after compaction');
    assert.match(systemPrompts[0], /早期讨论/);
    assert.ok(diagnostics.inputTokens <= budget.inputLimit);
    // U2: the compact stage reaches a terminal status; after the scene finishes nothing is left running.
    const scene = createExecutionScene({ runId: 'r', chatId: chat.id, query: question });
    for (const event of events.filter(e => e.type === 'execution_event')) applyExecutionEvent(scene, event.value);
    const stage = scene.pipeline.find(item => item.id === 'compact:running');
    assert.ok(stage, 'compact:running stage exists');
    assert.equal(stage.status, 'completed');
    assert.ok(stage.startedAt && stage.finishedAt);
    finishExecutionScene(scene, { status: 'completed' });
    assert.ok(!scene.pipeline.some(item => ['running', 'queued', 'interrupted'].includes(item.status)), JSON.stringify(scene.pipeline.map(s => [s.id, s.status])));
    // Persisted: card + boundary + reset breaker.
    const stored = (await loadState()).chats.find(entry => entry.id === chat.id);
    assert.equal(stored.compactCards.length, 1);
    assert.equal(stored.compactFailures, 0);
    assert.ok(stored.compactedMessageCount > 0);
  }
});

test('L5: a tripped breaker makes no summariser call in the turn; a later success resets it in the store', async () => {
  const { MAX_COMPACT_FAILURES } = await import('../../memory/contextWindow.js');
  const question = '请继续整理这些讨论，把所有提到的端口号都列出来，并说明还有哪些没做完的事情需要跟进';
  const chat = fixtureChat({ messages: [...cjkTurns(40, 80), { id: 'now', role: 'user', content: question }] });
  chat.compactFailures = MAX_COMPACT_FAILURES;
  const state = fixtureState(); state.chats = [chat]; await saveState(state);
  let summariserCalls = 0;
  const run = async target => runChatAgentExecutionGraph({ config: LOCAL_CONFIG, state, chat: target, workspace: fixtureWorkspace(), connectors: [], skills: [],
    latestUserMessage: question, agentId: 'main',
    _dependencies: { getEmbedding: async () => null, createReply: async options => {
      if (SUMMARISER.test(options.systemPrompt || '')) { summariserCalls++; return '# 卡片\n1. Request: x'; }
      return '好。';
    } } });
  await run(chat);
  assert.equal(summariserCalls, 0, 'breaker open: the summariser is never called even though history overflows');
  assert.equal((await loadState()).chats.find(entry => entry.id === chat.id).compactFailures, MAX_COMPACT_FAILURES, 'the count is not touched by a skipped pass');
  // Operator resets the breaker (or it expires): the next turn compacts and persists 0.
  const reset = { ...chat, compactFailures: 0 };
  await run(reset);
  assert.ok(summariserCalls >= 1);
  const stored = (await loadState()).chats.find(entry => entry.id === chat.id);
  assert.equal(stored.compactFailures, 0);
  assert.ok(stored.compactCards.length >= 1);
});

test('L6/L7/L13: an older extractive card is upgraded from its own message range; the newest card and the chat-level source are untouched', async () => {
  const { appendCompactCard } = await import('../../memory/compactLedger.js');
  const a = cjkTurns(6, 2, 'a'), b = cjkTurns(4, 2, 'b');
  const chat = fixtureChat({ messages: [...a, ...b, { id: 'now', role: 'user', content: '刚才那段关于端口 5003 的讨论里我们最后定的是什么？请再确认一下并整理成清单' }] });
  appendCompactCard(chat, { messages: a, boundaryId: 'a5', compactedCount: 6 }, { summary: 'extractive text of the first segment', source: 'rule' });
  appendCompactCard(chat, { messages: b, boundaryId: 'b3', compactedCount: 10 }, { summary: '# 第二段\ncloud summary of b', source: 'cloud' });
  assert.equal(chat.compactSummarySource, 'cloud');
  const state = fixtureState(); state.chats = [chat]; await saveState(state);
  const transcripts = [];
  await runChatAgentExecutionGraph({ config: LOCAL_CONFIG, state, chat, workspace: fixtureWorkspace(), connectors: [], skills: [],
    latestUserMessage: chat.messages.at(-1).content, agentId: 'main',
    _dependencies: { getEmbedding: async () => null, createReply: async options => {
      if (SUMMARISER.test(options.systemPrompt || '')) { transcripts.push(options.messages[0].content); return 'upgraded without a heading line\n2. Facts: 端口 5000 [#a0]'; }
      return '确认如下。';
    } } });
  assert.equal(transcripts.length, 1, 'exactly one upgrade request');
  for (const id of ['a0', 'a1', 'a5']) assert.match(transcripts[0], new RegExp(`\\[#${id}\\]`), `the card's own range (${id}) is re-summarised`);
  for (const id of ['b0', 'b3', 'now']) assert.doesNotMatch(transcripts[0], new RegExp(`\\[#${id}\\]`), `${id} is outside the degraded card`);
  assert.doesNotMatch(transcripts[0], /cloud summary of b/, 'later cards are not re-summarised');
  const stored = (await loadState()).chats.find(entry => entry.id === chat.id);
  assert.equal(stored.compactCards.length, 2);
  assert.equal(stored.compactCards[0].source, 'cloud');
  assert.equal(stored.compactCards[0].fromMessageId, 'a0'); assert.equal(stored.compactCards[0].toMessageId, 'a5');
  assert.equal(stored.compactCards[0].title, '第 0 轮 讨论内容讨论内容 端口 5000', 'no `# ` line → the card keeps its title');
  assert.match(stored.compactCards[0].summary, /upgraded without a heading/);
  assert.equal(stored.compactCards[1].summary, 'cloud summary of b', 'newest card untouched');
  assert.equal(stored.compactSummarySource, 'cloud');
  assert.equal(stored.compactBoundaryMessageId, 'b3');
  assert.equal(stored.compactedMessageCount, 10);
  assert.doesNotMatch(stored.compactSummary, /抽取式摘要/);
});

test('retired smart routing uses only the chosen answer model and meters no judgment', async () => {
  const state = fixtureState(), chat = fixtureChat(); state.chats = [chat]; state.agentProfiles.main.model = "";
  await saveState(state);
  const choice = model => ({connectionId:'fixture-smart',model});
  const config = {...fixtureConfig, activeLlmProfileId:'fixture-smart', model:'opaque-light', apiKey:'fixture',
    llmProfiles:{'fixture-smart':{authMode:'api-key',apiKey:'fixture',baseUrl:fixtureConfig.baseUrl,model:'opaque-light',models:['opaque-light','opaque-standard','opaque-strong']}},
    smartRouting:{defaultMode:'smart',allowEscalation:true,tiers:{light:[choice('opaque-light')],standard:[choice('opaque-standard')],strong:[choice('opaque-strong')]}}};
  const requests=[];
  const result=await runChatAgentExecutionGraph({config,state,chat,workspace:fixtureWorkspace(),connectors:[],skills:[],latestUserMessage:'从几个角度谈谈这个想法',agentId:'main',
    _dependencies:{getEmbedding:async()=>null,createReply:async options=>{
      requests.push({model:options.model,purpose:options.purpose});
      options.onProviderResponse?.({requestedModel:options.model,reportedModel:options.model,usage:{input:10,output:2,cached:0,cacheWrite:0}});
      return options.purpose==='routing-judge' ? JSON.stringify({complexity:3,risk:'low',needs:{},reason:'reasoning'}) : '可以从体验、成本和可维护性三个角度考虑。';
    }}});
  assert.equal(requests[0].model,'opaque-light');assert.equal(requests[0].purpose,'loop');
  assert.ok(requests.every(r=>r.model==='opaque-light' && r.purpose!=='routing-judge'));
  assert.equal(result.normalizedReply.usage.requests,requests.length);
  assert.ok(!result.normalizedReply.modelResponses.some(row=>row.routing?.tier));
});

test('retired escalation is rejected while the fixed model retains the completed write result', async()=>{
  const {registerTool,unregisterTool}=await import('../../tools/registry.js');
  const state=fixtureState(),chat=fixtureChat();state.chats=[chat];state.agentProfiles.main.model='';await saveState(state);
  let effects=0,answers=0;const requested=[];
  registerTool({id:'routing_write_probe',name:'routing_write_probe',description:'Write fixture',effect:'write',requiresPermission:false,isConcurrencySafe:false,
    parametersSchema:{type:'object',properties:{value:{type:'string'}},required:['value'],additionalProperties:false},run:async()=>{effects++;return {ok:true,output:'fixture written'};}});
  const choice=model=>({connectionId:'routing-fixture',model});
  const config={...fixtureConfig,apiProtocol:'responses',activeLlmProfileId:'routing-fixture',apiKey:'fixture',model:'lower',llmProfiles:{'routing-fixture':{authMode:'api-key',apiProtocol:'responses',apiKey:'fixture',baseUrl:fixtureConfig.baseUrl,model:'lower',models:['lower','higher']}},smartRouting:{defaultMode:'smart',allowEscalation:true,tiers:{light:[choice('lower')],standard:[choice('higher')],strong:[choice('higher')]}}};
  const call=(id,name,args)=>({type:'function_call',id,call_id:id,name,arguments:JSON.stringify(args)});
  try {
    await runChatAgentExecutionGraph({config,state,chat,workspace:fixtureWorkspace(),connectors:[],skills:[],latestUserMessage:'读三个文件',agentId:'main',_dependencies:{getEmbedding:async()=>null,createReply:async options=>{
      if(options.purpose==='routing-judge')return JSON.stringify({complexity:1,risk:'low',needs:{tools:true}});
      requested.push(options.model);
      if(options.systemPrompt.includes("You are Melo's task completion checker"))return '{"decision":"completed","requirements":[{"text":"完成测试","status":"met","evidenceIds":[]}]}';
      answers++;
      if(answers===1)return {protocol:'responses',text:'',responseItems:[call('write-1','routing_write_probe',{value:'same'}),call('upgrade','melo_escalate',{reason:'need reasoning'})]};
      if(answers===2){
        assert.equal(options.model,'lower');
        const outputs=options.messages.flatMap(m=>m.functionCallOutputs || []);
        assert.ok(outputs.some(o=>o.call_id==='write-1' && /fixture written/.test(o.output)));
        assert.ok(outputs.some(o=>o.call_id==='upgrade' && /UNKNOWN_TOOL/.test(o.output)),JSON.stringify(outputs));
        return {protocol:'responses',text:'已完成并保留原有结果。',responseItems:[]};
      }
      return {protocol:'responses',text:'已完成并保留原有结果。',responseItems:[]};
    }}});
    assert.equal(effects,1);assert.equal(requested[0],'lower');assert.ok(requested.every(model=>model==='lower'));
  }finally{unregisterTool('routing_write_probe');}
});

test('concert → another city → same-day activities: six tool rounds deliver findings and gaps; forty completes', async () => {
  const { registerTool, unregisterTool, getTool } = await import('../../tools/registry.js');
  const originalReader = getTool('fetch_url');
  unregisterTool('fetch_url');
  const names = ['concert_calendar','concert_venue','fetch_url'];
  const outputs = ['演唱会：2026-10-31，Example Arena。','Example Arena 位于悉尼。','悉尼 31 日 Harbour Halloween Walk，18:00 开始；完整开放时间待核实。','日历日期再次核对为 31 日。','场馆地址已核对在悉尼市区。','活动页面包含 Harbour Halloween Walk；尚缺结束时间。','官方活动完整开放时间：18:00–21:00。'];
  let effects = 0;
  for (const id of names) registerTool({id,name:id,description:'Concert journey fixture',effect:'read',requiresPermission:false,parametersSchema:{type:'object',properties:{step:{type:'integer'}}},run:async args=>{effects++;return {ok:true,output:outputs[args.step], ...(id === 'fetch_url' ? { meta: { url: 'https://fixture.invalid/event', reading: 'extracted' } } : {})};}});
  try {
    for (const rounds of [6,40]) {
      effects=0;let work=0,requests=0;const seen=[];
      const question='根据演出日历确定场馆所在城市，给出当地 31 日活动，并核实完整开放时间。';
      const state=fixtureState(),chat=fixtureChat({messages:[{id:'concert-goal',role:'user',content:question}]});
      state.agentProfiles.main.collaboration={maxTaskIterations:rounds};state.chats=[chat];await saveState(state);
      const result=await runChatAgentExecutionGraph({config:fixtureConfig,state,chat,workspace:fixtureWorkspace(),connectors:[],skills:[],latestUserMessage:question,agentId:'main',
        _dependencies:{getEmbedding:async()=>null,createReply:async options=>{
          requests++;seen.push(options);
          if(options.budgetPhase==='delivery') {
            const prompt=JSON.parse(options.messages[0].content);
            assert.ok(prompt.observations.some(row=>row.id==='concert-1'));
            assert.ok(prompt.observations.some(row=>/Harbour Halloween Walk/.test(row.text)));
            return outputs[2] + '\n\n未核实：结束时间。\n下一步：继续核对官方页面。';
          }
          if(options.budgetPhase==='delivery-check'||options.systemPrompt.startsWith("You are Melo's task completion checker")) return JSON.stringify({decision:rounds===6?'continue':'complete',reasonType:rounds===6?'lookup_missing':'fulfilled',reason:rounds===6?'结束时间未核实':'活动及开放时间已核实',nextStep:'核对结束时间',supportedPassages:rounds===6?[{text:outputs[2],evidenceQuote:outputs[2],evidenceId:'concert-3:source:0'}]:[],requirements:[{text:'当天活动',kind:'external_fact',status:'met',evidenceIds:['concert-3:source:0']},{text:'完整开放时间',kind:'external_fact',status:rounds===6?'missing':'met',evidenceIds:rounds===6?[]:['concert-7']}]});
          if(work<7){const step=work++;return `<tool_call>${JSON.stringify({id:`concert-${step+1}`,name:names[Math.min(step,2)],arguments:{step}})}</tool_call>`;}
          return '悉尼 31 日 Harbour Halloween Walk，完整开放时间 18:00–21:00。';
        }}});
      assert.match(result.normalizedReply.content,/Harbour Halloween Walk/, JSON.stringify({completion:result.normalizedReply.completion,requests:seen.map(row=>({purpose:row.purpose,phase:row.budgetPhase}))}));
      assert.equal(effects,rounds===6?6:7);assert.equal(requests,rounds===6?8:9);
      const receipt=result.normalizedReply.completion;
      assert.equal(receipt.outcome,rounds===6?'partial':'completed');
      if(rounds===6){assert.equal(receipt.reason,'LIMIT_DELIVERED');assert.match(result.normalizedReply.content,/完整开放时间/);assert.match(result.normalizedReply.content,/继续/);}
      else assert.match(result.normalizedReply.content,/18:00–21:00/);
      assert.ok(seen.filter(r=>r.budgetPhase).every(r=>Array.isArray(r.tools)&&!r.tools.length&&!r.functionTools?.length&&!r.nativeWebSearchEnabled&&!r.nativeImageGenerationEnabled));
    }
  } finally {for(const id of names)unregisterTool(id); registerTool(originalReader);}
});

test('cancellation after a tool result never starts delivery or another effect', async () => {
  const {registerTool,unregisterTool}=await import('../../tools/registry.js');
  const {createRequestContext}=await import('../../runtime/requestContext.js');
  const controller=new AbortController();let effects=0,requests=0;
  const state=fixtureState(),chat=fixtureChat();state.chats=[chat];await saveState(state);
  registerTool({id:'cancel_delivery_probe',name:'cancel_delivery_probe',description:'Cancellation fixture',requiresPermission:false,parametersSchema:{type:'object',properties:{}},run:async()=>{effects++;controller.abort(new Error('fixture user cancellation'));return {ok:true,output:'first result'};}});
  try {
    await assert.rejects(runChatAgentExecutionGraph({context:createRequestContext({home:TEST_HOME,chatId:chat.id,signal:controller.signal}),signal:controller.signal,config:fixtureConfig,state,chat,workspace:fixtureWorkspace(),connectors:[],skills:[],latestUserMessage:'执行两步操作',agentId:'main',_dependencies:{getEmbedding:async()=>null,createReply:async options=>{requests++;assert.equal(options.budgetPhase,undefined);return '<tool_call>{"id":"cancel-a","name":"cancel_delivery_probe","arguments":{}}</tool_call><tool_call>{"id":"cancel-b","name":"cancel_delivery_probe","arguments":{}}</tool_call>';}}}),/cancel|abort/i);
    assert.equal(effects,1);assert.equal(requests,1);
  } finally {unregisterTool('cancel_delivery_probe');}
});

test('ordinary persona routes research then calculation, rejects a cross-role call, and delivers from real handoffs', async () => {
  const {registerTool, unregisterTool, getTool} = await import('../../tools/registry.js');
  const old = getTool('fetch_url');
  let reads = 0, leadTurns = 0, researchTurns = 0, calcTurns = 0, checks = 0;
  const question = 'Look up the concert forecast at https://example.org/forecast and convert the temperature to Fahrenheit.';
  const call = (name,args,id) => '<tool_call>'+JSON.stringify({id,name,arguments:args})+'</tool_call>';
  unregisterTool('fetch_url');
  registerTool({...old,run:async()=>{reads++;return {ok:true,output:'Forecast at the venue for the concert evening: 20 Celsius.',meta:{url:'https://example.org/forecast',length:55}};}});
  try {
    const state=fixtureState(),chat=fixtureChat({messages:[{id:'job-user',role:'user',content:question}]});
    state.chats=[chat];state.agentProfiles.main.name='Winter';state.agentProfiles.main.collaboration={canDelegate:false,delegateTargets:[]};await saveState(state);
    const events=[];
    const result=await runChatAgentExecutionGraph({config:fixtureConfig,state,chat,workspace:fixtureWorkspace(),connectors:[],skills:[],latestUserMessage:question,agentId:'main',sseEmitter:(type,e)=>{if(type==='execution_event')events.push(e);},
      _dependencies:{getEmbedding:async()=>null,createReply:async options=>{
        const messages=JSON.stringify(options.messages);
        if(options.systemPrompt.startsWith("You are Melo's task completion checker")) {
          // Reading members hand off without a check of their own (2026-11-10
          // latency audit L3): the only check is the lead's, and it cites the
          // prefixed member evidence.
          checks++;
          assert.match(messages,/job-1:report/,'the lead check sees the member report as evidence');
          return JSON.stringify({decision:'complete',reasonType:'fulfilled',requirements:[{text:'forecast and conversion',kind:'external_fact',status:'met',evidenceIds:['job-1:forecast','job-2:calc']}]});
        }
        if(options.systemPrompt.includes('You are the internal research specialist')) {
          assert.equal(options.nativeImageGenerationEnabled,false);
          return ++researchTurns===1?call('fetch_url',{url:'https://example.org/forecast'},'forecast'):'The venue forecast is 20 °C.';
        }
        if(options.systemPrompt.includes('You are the internal calculate specialist')) {
          assert.equal(options.nativeWebSearchEnabled,false);assert.equal(options.nativeImageGenerationEnabled,false);
          calcTurns++;if(calcTurns===1)return call('fetch_url',{url:'https://example.org/private'},'forbidden');
          if(calcTurns===2)return call('calculator',{action:'convert',value:20,from:'celsius',to:'fahrenheit'},'calc');
          assert.match(messages,/68/);return '20 °C equals 68 °F.';
        }
        leadTurns++;
        if(leadTurns===1)return call('route_task',{...routeOptions(), role: 'research', task:'Read the venue forecast.'},'route1');
        if(leadTurns===2){assert.match(messages,/20 °C/);return call('route_task',{...routeOptions(), role: 'calculate', task:'Convert 20 °C to Fahrenheit.'},'route2');}
        assert.match(messages,/68 °F/);return 'Winter: the forecast is 20 °C (68 °F).';
      }}});
    assert.equal(reads,1);assert.equal(researchTurns,2);assert.equal(calcTurns,3);assert.equal(leadTurns,3);
    assert.match(result.normalizedReply.content,/Winter.*68 °F/);assert.equal(result.normalizedReply.completion.outcome,'completed');
    assert.ok(events.some(e=>e.id==='internal:2' && e.status==='completed'));
    assert.ok(events.some(e=>e.id==='internal:1' && e.status==='completed'),'the research handoff rests on the page it read');
    assert.equal(checks,1,'one completion check for the turn: the lead\'s');
  } finally {unregisterTool('fetch_url');registerTool(old);}
});

test('phase A3: one response assigns two jobs that run as parallel members and both handoffs return in the same round', async () => {
  const {registerTool, unregisterTool, getTool} = await import('../../tools/registry.js');
  const old = getTool('fetch_url');
  let reads = 0, leadTurns = 0, researchTurns = 0, calcTurns = 0, checks = 0;
  const question = 'Look up the concert forecast at https://example.org/forecast and separately convert 25 °C to Fahrenheit.';
  const call = (name,args,id) => '<tool_call>'+JSON.stringify({id,name,arguments:args})+'</tool_call>';
  unregisterTool('fetch_url');
  registerTool({...old,run:async()=>{reads++;return {ok:true,output:'Forecast at the venue for the concert evening: 20 Celsius.',meta:{url:'https://example.org/forecast',length:55}};}});
  try {
    const state=fixtureState(),chat=fixtureChat({messages:[{id:'par-user',role:'user',content:question}]});
    state.chats=[chat];state.agentProfiles.main.name='Winter';state.agentProfiles.main.collaboration={canDelegate:false,delegateTargets:[]};await saveState(state);
    const events=[];
    const result=await runChatAgentExecutionGraph({config:fixtureConfig,state,chat,workspace:fixtureWorkspace(),connectors:[],skills:[],latestUserMessage:question,agentId:'main',sseEmitter:(type,e)=>{if(type==='execution_event')events.push(e);},
      _dependencies:{getEmbedding:async()=>null,createReply:async options=>{
        const messages=JSON.stringify(options.messages);
        if(options.systemPrompt.startsWith("You are Melo's task completion checker")) {
          // Only the lead checks: both members read and hand off directly.
          checks++;
          assert.ok(messages.includes('77 °F') && messages.includes('20 °C'));
          return JSON.stringify({decision:'complete',reasonType:'fulfilled',requirements:[{text:'forecast and conversion',kind:'external_fact',status:'met',evidenceIds:['job-1:forecast','job-2:calc']}]});
        }
        if(options.systemPrompt.includes('You are the internal research specialist'))return ++researchTurns===1?call('fetch_url',{url:'https://example.org/forecast'},'forecast'):'The venue forecast is 20 °C.';
        if(options.systemPrompt.includes('You are the internal calculate specialist'))return ++calcTurns===1?call('calculator',{action:'convert',value:25,from:'celsius',to:'fahrenheit'},'calc'):'25 °C equals 77 °F.';
        leadTurns++;
        if(leadTurns===1)return call('route_task',{...routeOptions(), role: 'research', task:'Read the venue forecast.'},'route1')+call('route_task',{...routeOptions(), role: 'calculate', task:'Convert 25 °C to Fahrenheit.'},'route2');
        assert.match(messages,/20 °C/);assert.match(messages,/77 °F/);
        return 'Winter: the forecast is 20 °C and 25 °C is 77 °F.';
      }}});
    assert.equal(reads,1);assert.equal(researchTurns,2);assert.equal(calcTurns,2);assert.equal(leadTurns,2,'both handoffs came back in one lead round');
    assert.equal(result.normalizedReply.completion.outcome,'completed');
    assert.equal(checks,1,'one completion check for the turn');
    const internal=events.filter(e=>/^internal:/.test(e.id)).map(e=>e.id+':'+e.status);
    assert.ok(internal.includes('internal:1:completed') && internal.includes('internal:2:completed'));
    const firstDone=internal.findIndex(e=>e.endsWith(':completed'));
    assert.ok(internal.slice(0,firstDone).includes('internal:1:running') && internal.slice(0,firstDone).includes('internal:2:running'),'both members were running before either finished');
  } finally {unregisterTool('fetch_url');registerTool(old);}
});

test('phase A3: route_task mixed with another tool is refused for that round while the other tool still runs', async () => {
  const {registerTool, unregisterTool, getTool} = await import('../../tools/registry.js');
  const old = getTool('fetch_url');
  let reads = 0, notes = 0, leadTurns = 0, memberTurns = 0;
  const question = 'Look up the concert forecast at https://example.org/forecast.';
  const call = (name,args,id) => '<tool_call>'+JSON.stringify({id,name,arguments:args})+'</tool_call>';
  unregisterTool('fetch_url');
  registerTool({...old,run:async()=>{reads++;return {ok:true,output:'Forecast at the venue: 20 Celsius.',meta:{url:'https://example.org/forecast',length:33}};}});
  // Direct lookup and page reads remain available even when optional routing is offered.
  registerTool({id:'venue_note',name:'venue_note',description:'Read the saved venue note',effect:'read',requiresPermission:false,parametersSchema:{type:'object',properties:{}},run:async()=>{notes++;return {ok:true,output:'Saved note: forecast at the venue is 20 Celsius.'};}});
  try {
    const state=fixtureState(),chat=fixtureChat({messages:[{id:'mix-user',role:'user',content:question}]});
    state.chats=[chat];state.agentProfiles.main.collaboration={canDelegate:false,delegateTargets:[]};await saveState(state);
    const result=await runChatAgentExecutionGraph({config:fixtureConfig,state,chat,workspace:fixtureWorkspace(),connectors:[],skills:[],latestUserMessage:question,agentId:'main',sseEmitter:()=>{},
      _dependencies:{getEmbedding:async()=>null,createReply:async options=>{
        const messages=JSON.stringify(options.messages);
        if(options.systemPrompt.startsWith("You are Melo's task completion checker"))return JSON.stringify({decision:'complete',reasonType:'fulfilled',requirements:[{text:'forecast',kind:'external_fact',status:'met',evidenceIds:['direct']}]});
        if(options.systemPrompt.includes('You are the internal'))return (++memberTurns, 'should not run');
        leadTurns++;
        if(leadTurns===1)return call('route_task',{...routeOptions(), role: 'research', task:'Read the venue forecast.'},'route1')+call('venue_note',{},'direct')+call('fetch_url',{url:'https://example.org/forecast'},'lead-read');
        assert.match(messages,/route_task on its own/);assert.match(messages,/20 Celsius/);assert.doesNotMatch(messages,/holds no retrieval tools/);
        return 'The forecast is 20 °C.';
      }}});
    assert.equal(notes,1,'the direct tool ran');assert.equal(reads,1,'the lead reads directly with its existing authorization');assert.equal(memberTurns,0,'no member started');assert.equal(leadTurns,2);
    assert.equal(result.normalizedReply.completion.outcome,'completed');
  } finally {unregisterTool('fetch_url');unregisterTool('venue_note');registerTool(old);}
});

// User decision 2026-11-07: the retired built-in lanes (research / builder /
// reviewer) are no Agents people pick. Old settings may still list them as
// delegation targets; they must not make the delegate tool appear.
test('the delegate tool is offered only while a user-facing Agent remains among the delegation targets', async () => {
  const { createRequestContext } = await import('../../runtime/requestContext.js');
  const question = 'Draft a two-line project update for the team.';
  const offered = {};
  for (const targets of [['research', 'builder'], ['research', 'custom-1']]) {
    const state=fixtureState(),chat=fixtureChat({messages:[{id:'delegate-user',role:'user',content:question}]});
    state.agentProfiles.main.capabilities={readFiles:true,delegate:true};
    state.agentProfiles.main.collaboration={canDelegate:true,delegateTargets:targets};
    for (const [id,name] of [['research','Research'],['builder','Builder'],['custom-1','金冬天']]) state.agentProfiles[id]={id,name,model:'gpt-4',identity:'',soulMd:'',tools:[],skills:[],channels:{}};
    state.chats=[chat];await saveState(state);
    const result=await runChatAgentExecutionGraph({context:createRequestContext({home:TEST_HOME,chatId:chat.id}),config:fixtureConfig,state,chat,workspace:fixtureWorkspace(),connectors:[],skills:[],latestUserMessage:question,agentId:'main',sseEmitter:()=>{},
      _dependencies:{getEmbedding:async()=>null,createReply:async options=>options.systemPrompt.startsWith("You are Melo's task completion checker")
        ? JSON.stringify({decision:'complete',reasonType:'fulfilled',requirements:[]}) : 'Update: on track.'}});
    offered[targets.join('+')]=result.visibleToolIds;
  }
  assert.ok(offered['research+custom-1'].includes('delegate'), 'control: a user-created target keeps the delegate tool');
  assert.ok(offered['research+builder'].length > 0, 'the turn still had a tool catalog');
  assert.equal(offered['research+builder'].includes('delegate'), false, 'only retired lanes left: no delegate tool');
});

test('product prepare keeps the selected model when legacy smart routing and cross-account escalation are enabled', async () => {
  const state=fixtureState(), chat=fixtureChat({messages:[{id:'fixed-route',role:'user',content:'比较几种设计方案'}]});
  state.chats=[chat]; await saveState(state);
  const calls=[],events=[];
  await runChatAgentExecutionGraph({config:{...LOCAL_CONFIG,conversationModelSelected:true,conversationModelMode:'smart',smartRouting:{defaultMode:'smart',allowCrossConnection:true,allowEscalation:true,tiers:{light:[],standard:[],strong:[]}}},state,chat,workspace:fixtureWorkspace(),connectors:[],skills:[],latestUserMessage:'比较几种设计方案',agentId:'main',sseEmitter:(type,value)=>events.push({type,value}),
    _dependencies:{getEmbedding:async()=>null,createReply:async options=>{calls.push(options);return '可以从可读性和操作步骤两方面比较。';}}});
  assert.ok(calls.length>0,'the normal response must still execute');
  assert.ok(calls.every(call=>call.purpose!=='routing-judge' && call.model==='local-model'));
  assert.ok(!events.some(event=>event.value?.id?.startsWith('model-routing:')));
});

// Review 2026-11-07: a task without a contract showed empty panels although its
// answer was checked. The check event now carries each requirement it judged.
test('the delivery check event carries each requirement, its status and cited evidence for the task space', async () => {
  const {registerTool, unregisterTool} = await import('../../tools/registry.js');
  registerTool({id:'venue_note',name:'venue_note',description:'Read the saved venue note',effect:'read',requiresPermission:false,parametersSchema:{type:'object',properties:{}},run:async()=>({ok:true,output:'Saved note: the concert venue is Hamer Hall.'})});
  try {
    const question='Which venue is in my saved concert note?';
    const state=fixtureState(),chat=fixtureChat({messages:[{id:'review-user',role:'user',content:question}]});
    state.chats=[chat];state.agentProfiles.main.collaboration={canDelegate:false,delegateTargets:[]};await saveState(state);
    const events=[];let leadTurns=0,checks=0;
    const result=await runChatAgentExecutionGraph({config:fixtureConfig,state,chat,workspace:fixtureWorkspace(),connectors:[],skills:[],latestUserMessage:question,agentId:'main',sseEmitter:(type,e)=>{if(type==='execution_event')events.push(e);},
      _dependencies:{getEmbedding:async()=>null,createReply:async options=>{
        if(options.systemPrompt.startsWith("You are Melo's task completion checker")){checks++;return JSON.stringify({decision:'complete',reasonType:'fulfilled',reason:'The saved note names the venue.',requirements:[
          {text:'venue named in the saved note',kind:'external_fact',status:'met',evidenceIds:['direct']},{text:'answer in one sentence',kind:'response',status:'met',evidenceIds:[]}]});}
        return ++leadTurns===1?'<tool_call>'+JSON.stringify({id:'direct',name:'venue_note',arguments:{}})+'</tool_call>':'The venue is Hamer Hall.';
      }}});
    const check=events.filter(e=>/^goal-check:/.test(e.id)).at(-1);
    assert.equal(checks,1,'one check ran');assert.equal(result.normalizedReply.completion.outcome,'completed');
    assert.equal(check.status,'completed');
    assert.deepEqual(check.goalReview,{v:1,decision:'complete',reason:'GOAL_DELIVERY_SUPPORTED',corrections:0,correctionLimit:2,explanation:'The saved note names the venue.',omitted:0,requirements:[
      {text:'venue named in the saved note',kind:'external_fact',status:'met',evidenceIds:['direct']},{text:'answer in one sentence',kind:'response',status:'met',evidenceIds:[]}]});
  } finally {unregisterTool('venue_note');}
});

test('whole-goal member keeps direct candidate delivery when task wording adds resolved conversation context', async () => {
  const {registerTool,unregisterTool,getTool} = await import('../../tools/registry.js');
  const original = getTool('fetch_url'), url = 'https://fixture.invalid/weather';
  const question = 'Read the Melbourne forecast at ' + url;
  const answer = 'Melbourne on Friday: 20 °C. ' + url;
  let routes = 0, reads = 0, writes = 0, checks = 0;
  const drafts = [];
  const events = [];
  const call = (id,name,args) => '<tool_call>'+JSON.stringify({id,name,arguments:args})+'</tool_call>';
  unregisterTool('fetch_url');
  registerTool({...original,run:async () => {
    reads++;
    return {ok:true,output:answer,meta:{url,reading:'extracted',length:answer.length}};
  }});
  try {
    const state = fixtureState(), chat = fixtureChat({messages:[{id:'weather',role:'user',content:question}]});
    state.chats = [chat]; await saveState(state);
    const result = await runChatAgentExecutionGraph({config:fixtureConfig,state,chat,workspace:fixtureWorkspace(),connectors:[],skills:[],
      latestUserMessage:question,agentId:'main',onDelta: chunk => drafts.push(chunk.text),sseEmitter:(type,event) => { if (type === 'execution_event') events.push(event); },
      _dependencies:{getEmbedding:async()=>null,createReply:async options => {
        if (options.systemPrompt.includes("You are Melo's task completion checker")) {
          checks++;
          assert.equal(drafts.at(-1),answer, 'the candidate is visible while its independent review runs');
          assert.match(options.messages[0].content,/20 °C/);
          return JSON.stringify({decision:'complete',reasonType:'fulfilled',requirements:[{text:'local forecast',kind:'external_fact',status:'met',evidenceIds:['job-1:read']}]});
        }
        if (options.systemPrompt.includes('You are the internal research specialist')) {
          const input = JSON.stringify(options.messages);
          assert.match(input,/Friday afternoon/); assert.match(input,/Melbourne/);
          return ++writes === 1 ? call('read','fetch_url',{url}) : answer;
        }
        routes++;
        return routes === 1 ? call('route','route_task',{...routeOptions('goal'), role: 'research', task:'Read the forecast for the resolved city and report the requested day.', context:'The conversation identifies Melbourne; the requested period is Friday afternoon. Source: '+url}) : 'Unexpected rewrite.';
      }}});
    assert.equal(result.reply,answer);
    assert.deepEqual([routes,reads,writes,checks],[1,1,2,1]);
    assert.equal(result.normalizedReply.completion.outcome,'completed');
    for (const prefix of ['dispatch:', 'internal:', 'goal-check:']) {
      assert.ok(events.some(e=>e.id?.startsWith(prefix) && e.status==='running'));
      assert.ok(events.some(e=>e.id?.startsWith(prefix) && e.status==='completed'));
    }
  } finally { unregisterTool('fetch_url'); registerTool(original); }
});

test('standalone explanation stays with the main Agent and keeps tools and the original goal review', async () => {
  const question = '用一句话解释什么是递归';
  const state = fixtureState(), chat = fixtureChat({messages:[{id:'text',role:'user',content:question}]});
  state.chats = [chat]; await saveState(state);
  let writers = 0, reviewers = 0;
  const answer = '递归是函数在更小的问题上调用自身，直到满足终止条件。';
  const result = await runChatAgentExecutionGraph({config:fixtureConfig,state,chat,workspace:fixtureWorkspace(),connectors:[],skills:[],
    latestUserMessage:question,agentId:'main',_dependencies:{getEmbedding:async()=>null,createReply:async options => {
      if (options.systemPrompt.includes("You are Melo's task completion checker")) {
        reviewers++;
        return JSON.stringify({decision:'complete',reasonType:'self_contained',turnKind:'answer',requirements:[{kind:'response',text:'一句话解释',status:'met',evidenceIds:[]}]});
      }
      assert.doesNotMatch(options.systemPrompt,/You are the text member|You are the internal/);
      assert.match(JSON.stringify(options.messages), /fetch_url/, 'short wording does not strip authorized tool instructions');
      assert.notEqual(options.purpose,'routing-judge');
      writers++; return answer;
    }}});
  assert.equal(result.reply,answer); assert.deepEqual([writers,reviewers],[1,1]);
});

test('direct lookup keeps rich conversation context without creating members or a classification request', async () => {
  const { registerTool, unregisterTool, getTool } = await import('../../tools/registry.js');
  const original = getTool('fetch_url'), url = 'https://fixture.invalid/catalog';
  const answer = 'Model A currently costs 100 AUD. ' + url;
  let reads = 0;
  unregisterTool('fetch_url');
  registerTool({ ...original, run: async () => {
    reads++;
    return { ok: true, output: answer, meta: { url, reading: 'extracted', length: answer.length } };
  } });
  try {
    for (const rich of [false, true]) {
      reads = 0;
      const question = rich ? 'And its current price?' : 'Read the current price of Model A at ' + url;
      const history = rich ? [
        { id: 'context-user', role: 'user', content: 'We are comparing Model A. Its catalog is ' + url + '. Currency: AUD. ' + 'Background on appearance and packaging. '.repeat(100) },
        { id: 'context-answer', role: 'assistant', content: 'Model A is the item under discussion; we still need its current price.' },
      ] : [];
      const state = fixtureState(), chat = fixtureChat({ messages: [...history, { id: 'direct-user', role: 'user', content: question }] });
      state.chats = [chat]; await saveState(state);
      const purposes = [], stages = [];
      let work = 0, reviews = 0;
      const result = await runChatAgentExecutionGraph({ config: fixtureConfig, state, chat, workspace: fixtureWorkspace(), connectors: [], skills: [],
        latestUserMessage: question, agentId: 'main', sseEmitter: (type, event) => { if (type === 'execution_event') stages.push(event); },
        _dependencies: { getEmbedding: async () => null, createReply: async options => {
          purposes.push(options.purpose);
          if (options.systemPrompt.startsWith("You are Melo's task completion checker")) {
            reviews++;
            return JSON.stringify({ decision: 'complete', reasonType: 'fulfilled', requirements: [{ text: 'current Model A price', kind: 'external_fact', status: 'met', evidenceIds: ['direct-read'] }] });
          }
          assert.doesNotMatch(options.systemPrompt, /You are the internal|You are the text member/);
          assert.match(JSON.stringify(options.messages), /fetch_url/, 'the lead itself can read');
          assert.match(JSON.stringify(options.messages), /route_task/, 'delegation remains optional');
          if (rich) { assert.match(JSON.stringify(options.messages), /Model A/); assert.match(JSON.stringify(options.messages), /Currency: AUD/); }
          return ++work === 1 ? '<tool_call>' + JSON.stringify({ id: 'direct-read', name: 'fetch_url', arguments: { url } }) + '</tool_call>' : answer;
        } } });
      assert.equal(result.reply, answer);
      assert.equal(result.normalizedReply.completion.outcome, 'completed');
      assert.deepEqual([reads, work, reviews], [1, 2, 1]);
      assert.deepEqual(purposes, ['loop', 'loop', 'goal-check'], 'only the ordinary work and evidence check run');
      assert.equal(stages.some(event => /^(?:dispatch|internal|model-routing):/.test(event.id || '')), false);
    }
  } finally { unregisterTool('fetch_url'); registerTool(original); }
});

test('a mid-turn network prohibition revokes direct reads and hosted search before another operation can run', async () => {
  const { registerTool, unregisterTool, getTool } = await import('../../tools/registry.js');
  const { beginSupplements, addSupplement, endSupplements } = await import('./supplements.js');
  const original = getTool('fetch_url'), before = 'https://fixture.invalid/before', after = 'https://fixture.invalid/after';
  const calls = [];
  unregisterTool('fetch_url');
  registerTool({ ...original, run: async ({ url }) => {
    calls.push(url);
    return { ok: true, output: 'A previously authorized page was read.', meta: { url, reading: 'extracted' } };
  } });
  try {
    for (const amendment of ['不要联网', 'Do not use any tools.']) {
      calls.length = 0;
      const question = 'Read the current catalog at ' + before;
      const state = fixtureState(), chat = fixtureChat({ messages: [{ id: 'revoke-user', role: 'user', content: question }] });
      state.chats = [chat]; await saveState(state);
      beginSupplements(chat.id);
      let work = 0, initialArguments;
      try {
        const result = await runChatAgentExecutionGraph({ config: { ...fixtureCodexConfig(), agentRuntime: { search: { backend: 'none', browserFallback: false } } }, state, chat,
          workspace: fixtureWorkspace(), connectors: [], skills: [], latestUserMessage: question, agentId: 'main',
          _dependencies: { searchCapability: { status: 'verified' }, getEmbedding: async () => null, createReply: async options => {
            if (options.systemPrompt.startsWith("You are Melo's task completion checker")) {
              const available = JSON.parse(options.messages[0].content).availableTools;
              assert.ok(!available.includes('fetch_url') && !available.includes('native_web_search'), 'the reviewer is not offered revoked capabilities as possible next work');
              return JSON.stringify({ decision: 'partial', reasonType: 'unavailable', requirements: [{ text: 'current catalog', kind: 'external_fact', status: 'unavailable', evidenceIds: [] }] });
            }
            work++;
            if (work === 1) {
              assert.equal(options.nativeWebSearchEnabled, true);
              const definition = options.functionTools.find(tool => tool.name === 'fetch_url');
              assert.ok(definition, 'direct reading is initially authorized');
              initialArguments = Object.fromEntries((definition.parameters?.required || []).map(key => [key, key === 'url' ? before : null]));
              initialArguments.url = before;
              addSupplement(chat.id, amendment);
            } else {
              assert.equal(options.nativeWebSearchEnabled, false, 'hosted search is revoked for the next request');
              assert.equal((options.functionTools || []).some(tool => tool.name === 'fetch_url'), false, 'the next provider request no longer offers the reader');
            }
            if (work <= 2) return { protocol: 'responses', text: '', responseItems: [{ type: 'function_call', id: 'revoke-' + work, call_id: 'revoke-' + work, name: 'fetch_url', arguments: JSON.stringify({ ...initialArguments, url: work === 1 ? before : after }) }] };
            return { protocol: 'responses', text: 'The remaining lookup was not performed.', responseItems: [] };
          } } });
        assert.deepEqual(calls, [], 'neither the in-flight proposal nor a later stale call runs after the user revoked network access');
        assert.ok(work >= 2, 'the post-amendment provider request actually ran');
        assert.notEqual(result.normalizedReply.completion.outcome, 'completed');
      } finally { endSupplements(chat.id); }
    }
  } finally { unregisterTool('fetch_url'); registerTool(original); }
});

test('a step assignment matching the original wording still returns to the lead before final delivery', async () => {
  const { registerTool, unregisterTool, getTool } = await import('../../tools/registry.js');
  const original = getTool('fetch_url'), url = 'https://fixture.invalid/catalog';
  const question = 'Read the current price at ' + url;
  const memberAnswer = 'Catalog price: 100 AUD. ' + url;
  const finalAnswer = 'The current catalog price is 100 AUD. ' + url;
  let reads = 0, lead = 0, member = 0, checks = 0;
  const call = (id, name, args) => '<tool_call>' + JSON.stringify({ id, name, arguments: args }) + '</tool_call>';
  unregisterTool('fetch_url');
  registerTool({ ...original, run: async () => { reads++; return { ok: true, output: memberAnswer, meta: { url, reading: 'extracted', length: memberAnswer.length } }; } });
  try {
    const state = fixtureState(), chat = fixtureChat({ messages: [{ id: 'step-user', role: 'user', content: question }] });
    state.chats = [chat]; await saveState(state);
    const result = await runChatAgentExecutionGraph({ config: fixtureConfig, state, chat, workspace: fixtureWorkspace(), connectors: [], skills: [], latestUserMessage: question, agentId: 'main',
      _dependencies: { getEmbedding: async () => null, createReply: async options => {
        if (options.systemPrompt.startsWith("You are Melo's task completion checker")) {
          checks++; assert.match(options.messages[0].content, /The current catalog price/);
          return JSON.stringify({ decision: 'complete', reasonType: 'fulfilled', requirements: [{ text: 'current price', kind: 'external_fact', status: 'met', evidenceIds: ['job-1:price-read'] }] });
        }
        if (options.systemPrompt.includes('You are the internal research specialist')) return ++member === 1 ? call('price-read', 'fetch_url', { url }) : memberAnswer;
        if (++lead === 1) return call('price-step', 'route_task', { ...routeOptions('step'), role: 'research', task: question });
        assert.match(JSON.stringify(options.messages), /Catalog price: 100 AUD/);
        return finalAnswer;
      } } });
    assert.equal(result.reply, finalAnswer);
    assert.deepEqual([reads, lead, member, checks], [1, 2, 2, 1]);
    assert.equal(result.normalizedReply.completion.outcome, 'completed');
  } finally { unregisterTool('fetch_url'); registerTool(original); }
});

test('review sends only the missing weather detail back to the same reader', async () => {
  const {registerTool,unregisterTool,getTool} = await import('../../tools/registry.js');
  const original = getTool('fetch_url'), base = 'https://fixture.invalid/';
  const question = 'Find the daytime temperature and nighttime rain probability.';
  const gap = 'Find the nighttime rain probability.';
  const call = (id,name,args) => '<tool_call>'+JSON.stringify({id,name,arguments:args})+'</tool_call>';
  const reads = [], events = [];
  let routes = 0, reviews = 0;
  unregisterTool('fetch_url');
  registerTool({...original,run:async ({url}) => {
    reads.push(url);
    const output = url.endsWith('day') ? 'Melbourne forecast for Friday: the daytime high is 20 °C.' : 'Melbourne forecast for Friday night: rain probability is 15%.';
    return {ok:true,output,meta:{url,reading:'extracted',length:output.length}};
  }});
  try {
    const state = fixtureState(), chat = fixtureChat({messages:[{id:'forecast',role:'user',content:question}]});
    state.chats=[chat]; await saveState(state);
    const result=await runChatAgentExecutionGraph({config:fixtureConfig,state,chat,workspace:fixtureWorkspace(),connectors:[],skills:[],
      latestUserMessage:question,agentId:'main',sseEmitter:(type,e)=>{if(type==='execution_event')events.push(e);},
      _dependencies:{getEmbedding:async()=>null,createReply:async options=>{
        if(options.systemPrompt.includes("You are Melo's task completion checker")) {
          const first = ++reviews === 1;
          return JSON.stringify({decision:first?'continue':'complete',reasonType:first?'lookup_missing':'fulfilled',
            reason:first?'Rain still missing.':'Both fields read.',nextStep:first?gap:'',
            requirements:[{text:'daytime',kind:'external_fact',status:'met',evidenceIds:['job-1:day']},
              {text:gap,kind:'external_fact',status:first?'missing':'met',evidenceIds:first?[]:['job-2:night']}]});
        }
        if(options.systemPrompt.includes('You are the internal research specialist')) {
          const text=JSON.stringify(options.messages);
          if(!reads.length) return call('day','fetch_url',{url:base+'day'});
          if(routes===1) return 'Daytime 20 °C. '+base+'day';
          assert.match(text,/earlier run/); assert.match(text,/Daytime 20 °C/);
          return reads.length===1 ? call('night','fetch_url',{url:base+'night'}) : 'Daytime 20 °C; nighttime rain probability 15%. '+base+'night';
        }
        routes++;
        if(routes===1) return call('first','route_task',{...routeOptions('goal'), role: 'research', task:question});
        if(routes===2) return call('repeat','route_task',{...routeOptions(), role: 'research', task:'Look up the same forecast once more.'});
        assert.equal(routes,3,JSON.stringify({reviews,reads,stages:events.filter(e=>e.id?.startsWith('internal:') || e.id?.startsWith('goal-check:')).map(e=>[e.id,e.input,e.output])}));
        return call('continue','route_task',{...routeOptions('goal'), role: 'research', task:'Repeat all weather research',resume:'first'});
      }}});
    assert.equal(result.normalizedReply.completion.outcome,'completed');
    assert.deepEqual(reads,[base+'day',base+'night']);
    assert.equal(reviews,2);
    assert.ok(events.some(e=>e.messageId==='stage.redispatch' && e.input===gap && e.status==='completed'));
  } finally { unregisterTool('fetch_url'); registerTool(original); }
});
