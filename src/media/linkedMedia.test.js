import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import sharp from 'sharp';
import { createNetworkGuard } from '../web/networkGuard.js';
import { fetchUrlTool } from '../tools/builtins/fetchUrlTool.js';
import { readLinkedMedia } from './linkedMedia.js';

test('a link straight to a picture is shown to the model; a page behind such an address is read as a page', async t => {
  const photo = await sharp({ create: { width: 2400, height: 1200, channels: 3, background: '#ff0000' } }).jpeg().toBuffer(), asked = [];
  const server = createServer((request, response) => {
    asked.push(request.url);
    if (request.url === '/photo.jpg') return response.writeHead(200, { 'content-type': 'image/jpeg' }).end(photo);
    if (request.url === '/gone.jpg') return response.writeHead(404, { 'content-type': 'text/html' }).end('gone');
    response.writeHead(200, { 'content-type': 'text/html' }).end('<html><body>A page around a picture</body></html>');
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`, guard = createNetworkGuard({ config: {}, allow: [base] }), read = path => readLinkedMedia(base + path, { config: {}, guard });
  const file = await read('/photo.jpg');
  assert.deepEqual([file.kind, file.bytes, file.text], ['image', photo.length, '']);
  const shown = await sharp(Buffer.from(file.picture.split(',')[1], 'base64')).metadata();
  assert.deepEqual([shown.width, shown.height], [1600, 800], 'small enough to travel with the request');
  assert.equal(await read('/wrapped.jpg'), null);
  await assert.rejects(read('/gone.jpg'), /HTTP 404/);
  asked.length = 0;
  assert.equal(await read('/article'), null); assert.deepEqual(asked, [], 'any other address is not downloaded here');
  // An address on this computer is not one the tool may open by itself.
  const refused = await fetchUrlTool.run({ url: base + '/photo.jpg' }, { config: {} });
  assert.equal(refused.ok, false); assert.deepEqual(asked, []);
});
