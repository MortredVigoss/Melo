// What a request to the ChatGPT connection carries, and how its stream is read.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createCodexResponsesReply, messagesHaveInputImages, readCodexSseResponse } from './openai.js';

function mockResponseFromEvents(events) {
  const stream = new ReadableStream({
    start(controller) {
      const encoder = new TextEncoder();
      for (const event of events) {
        controller.enqueue(encoder.encode(`${event}\n\n`));
      }
      controller.close();
    },
  });
  return { body: stream };
}

function sseTextDelta(text) {
  return `event: response.output_text.delta\ndata: ${JSON.stringify({
    type: 'response.output_text.delta',
    delta: text,
  })}`;
}

function sseCompleted(response = null) {
  return `event: response.completed\ndata: ${JSON.stringify({
    type: 'response.completed',
    response,
  })}`;
}

function loggedInCredentialStub() {
  return {
    loggedIn: true,
    expired: false,
    accessToken: 'oauth-tok-abc',
    accountId: 'acct-test',
    email: 'user@example.com',
    plan: 'plus',
    source: 'codex',
    authPath: '/tmp/auth.json',
    authMode: 'oauth',
    expiresAt: Date.now() + 3600_000,
  };
}

// Builds a minimal Response-shaped object whose body is an empty SSE
// stream that just terminates with response.completed. createCodex...
// will read this, see no events, and resolve to either deltaText or
// the canonical text — we don't care which because the assertions are
// on the REQUEST body, not the response.
function emptyCompletedResponse() {
  const block = `event: response.completed\ndata: ${JSON.stringify({
    type: 'response.completed',
    response: {
      output: [{ type: 'message', content: [{ text: 'ok' }] }],
    },
  })}\n\n`;
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(block));
      controller.close();
    },
  });
  return { ok: true, status: 200, body: stream };
}

async function captureCodexRequestPayload(callOpts) {
  let captured = null;
  await createCodexResponsesReply({
    baseUrl: 'https://chatgpt.com/backend-api',
    model: 'gpt-4.1',
    systemPrompt: 'You are a helpful assistant.',
    messages: [],
    ...callOpts,
    _credentialProvider: async () => loggedInCredentialStub(),
    _fetchImpl: async (url, init) => {
      captured = { url, body: JSON.parse(init.body), headers: init.headers };
      return emptyCompletedResponse();
    },
  });
  return captured;
}

test('readCodexSseResponse surfaces nested Codex SSE error messages', async () => {
  const response = mockResponseFromEvents([
    `event: error\ndata: ${JSON.stringify({
      type: 'error',
      error: {
        code: 'cyber_policy',
        message: 'This content was flagged for possible cybersecurity risk.',
      },
    })}`,
  ]);

  await assert.rejects(
    () => readCodexSseResponse(response),
    /possible cybersecurity risk/i,
  );
});

test('the completed text is preferred to the streamed one', async () => {
  // Without any image events, prefer the canonical completed response text
  // so trailing-whitespace / encoding glitches in deltaText don't bleed
  // through. This is the historical behaviour.
  const response = mockResponseFromEvents([
    sseTextDelta('hi'),
    sseCompleted({
      output: [
        {
          type: 'message',
          content: [{ text: 'hi (canonical)' }],
        },
      ],
    }),
  ]);
  const reply = await readCodexSseResponse(response, {});
  assert.equal(reply, 'hi (canonical)');
});

test('the plan alone decides whether the hosted search goes along; no word of the message does, and no hosted picture tool ever does', async () => {
  for (const [nativeWebSearchEnabled, tools] of [[true, ['web_search']], [false, []], [undefined, []]]) for (const text of ['帮我查一下今天墨尔本天气', '画一张猫的图片', 'hello']) {
    const { body } = await captureCodexRequestPayload({ nativeWebSearchEnabled, messages: [{ role: 'user', content: [{ type: 'text', text }, { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo' } }] }] });
    assert.deepEqual([(body.tools || []).map(tool => tool.type), body.model], [tools, 'gpt-4.1'], text);
  }
});

test('messagesHaveInputImages — detects an image_url part in a user message', () => {
  const messages = [
    {
      role: 'user',
      content: [
        { type: 'text', text: 'change 5.5 to gpt' },
        {
          type: 'image_url',
          image_url: { url: 'data:image/png;base64,iVBORw0KGgo' },
        },
      ],
    },
  ];
  assert.equal(messagesHaveInputImages(messages), true);
});

test('messagesHaveInputImages — detects remote https image url', () => {
  const messages = [
    {
      role: 'user',
      content: [
        {
          type: 'image_url',
          image_url: { url: 'https://cdn.example.com/screenshot.png' },
        },
      ],
    },
  ];
  assert.equal(messagesHaveInputImages(messages), true);
});

test('messagesHaveInputImages — pure-text user message returns false', () => {
  const messages = [
    { role: 'user', content: [{ type: 'text', text: 'hello' }] },
    { role: 'user', content: 'plain string content' },
  ];
  assert.equal(messagesHaveInputImages(messages), false);
});

test('messagesHaveInputImages — image attached only to assistant role does NOT count', () => {
  const messages = [
    {
      role: 'assistant',
      content: [
        {
          type: 'image_url',
          image_url: { url: 'data:image/png;base64,QQAA' },
        },
      ],
    },
  ];
  assert.equal(messagesHaveInputImages(messages), false);
});

test('messagesHaveInputImages — empty / blank url skipped', () => {
  const messages = [
    {
      role: 'user',
      content: [
        { type: 'image_url', image_url: { url: '' } },
        { type: 'image_url', image_url: { url: '   ' } },
        { type: 'image_url', image_url: {} },
      ],
    },
  ];
  assert.equal(messagesHaveInputImages(messages), false);
});

test('messagesHaveInputImages — defensive: bad shapes never throw', () => {
  for (const bad of [null, undefined, 'string', 42, {}, []]) {
    assert.equal(
      messagesHaveInputImages(bad),
      false,
      `bad input ${JSON.stringify(bad)} should return false, not throw`,
    );
  }
});

test('a switch after assembly cannot send the old turn from a new account, including delivery requests',async t=>{
  const {mkdtemp,rm,writeFile}=await import('node:fs/promises');
  const {tmpdir}=await import('node:os');
  const {join}=await import('node:path');
  const {withCodexRecipient,getCodexCredential}=await import('./codexAuth.js');
  const {createOpenAICompatibleReply}=await import('./openai.js');
  const previous=process.env.CODEX_HOME, home=await mkdtemp(join(tmpdir(),'melo-recipient-'));
  process.env.CODEX_HOME=home;
  t.after(async()=>{ if(previous===undefined)delete process.env.CODEX_HOME;else process.env.CODEX_HOME=previous;await rm(home,{recursive:true,force:true}); });
  const login=(id,token)=>writeFile(join(home,'auth.json'),JSON.stringify({tokens:{account_id:id,access_token:token}}));
  await login('first','dummy');
  const sender=t.mock.method(globalThis,'fetch',async()=>{throw Error('unexpected network');});
  await withCodexRecipient(async original=>{
    assert.equal(original,'first');
    await login('first','rotated');
    assert.equal((await getCodexCredential()).accessToken,'rotated');
    await login('second','other');
    for(const purpose of ['loop','independent-review','limit-delivery']) {
      await assert.rejects(createOpenAICompatibleReply({authMode:'codex',model:'fixture',purpose,messages:[{role:'user',content:'item'}]}),{code:'CONTINUATION_CHANGED'});
    }
    assert.equal(sender.mock.callCount(),0);
  });
});
