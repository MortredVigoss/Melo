import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { journey } from '../../testSupport/e2e/journey.js';
import { openWindow } from '../../testSupport/e2e/runWindow.js';

// Through the real server: which earlier picture a message means is understood by the answering model.
// It looks at that picture with the image tool; nothing about the words of the message sends one along.
const picture = async color => `data:image/png;base64,${(await sharp({ create: { width: 64, height: 64, channels: 3, background: color } }).png().toBuffer()).toString('base64')}`;
const imagesOf = body => [...JSON.stringify(body.input ?? body.messages).matchAll(/data:image\/[a-z]+;base64,[A-Za-z0-9+/=]+/g)].map(([url]) => url);
const colorOf = async url => { const { dominant } = await sharp(Buffer.from(url.split(',')[1], 'base64')).stats(); return dominant.r > dominant.b ? 'red' : 'blue'; };

let look = null;
test('an earlier picture is shown to the model when the model asks for it, the last one or one by name', { timeout: 60_000 }, journey({
  entry: 'src/server.js', model: { reply: ({ body, toolResults }) => {
    if (!look || toolResults.length) return 'Seen.';
    const offered = body.tools.find(tool => tool.name === 'image'), blank = Object.fromEntries(Object.keys(offered.parameters.properties).map(name => [name, null]));
    return { toolCalls: [{ name: 'image', arguments: { ...blank, action: 'view', ...look } }] };
  } },
}, async ({ melo, model }) => {
  const chatId = await melo.openChat();
  let serial = 0;
  const ask = async (content, attachments = []) => {
    await openWindow(melo, '/api/chat/send/stream', { chatId, requestId: `ask-${++serial}`, mode: 'chat', content, attachments }).ended;
    return model.turns().at(-1);
  };
  await ask('one', [{ kind: 'image', fileName: 'red.png', mimeType: 'image/png', url: await picture('#ff0000') }]);
  await ask('two', [{ kind: 'image', fileName: 'blue.png', mimeType: 'image/png', url: await picture('#0000ff') }]);
  for (let filler = 0; filler < 3; filler += 1) await ask('something else entirely');
  for (const [named, expected] of [[{}, 'blue'], [{ path: 'red.png' }, 'red']]) {
    look = named;
    const { body, toolResults } = await ask('and the corner of it?');
    assert.match(toolResults.at(-1).output, new RegExp(`Shown below: ${expected}\\.png`));
    assert.equal(await colorOf(imagesOf(body).at(-1)), expected);
  }
}));
