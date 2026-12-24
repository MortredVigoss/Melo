import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createNetworkGuard } from '../../web/networkGuard.js';
import { guardedFetch } from '../../web/guardedFetch.js';
import { extractLinkContent, extractReadableHtml } from './linkExtractor.js';

const SAMPLE_HTML = `
  <html>
    <head><title>Test Article</title></head>
    <body>
      <article>
        <h1>Test Heading</h1>
        <p>This is the article body text used for extraction testing.</p>
      </article>
    </body>
  </html>
`;

test('extractLinkContent accepts text/html content-type', async () => {
  const fetchPage = async () => ({
    ok: true,
    headers: {
      get: header => {
        if (header === 'content-type') return 'text/html; charset=utf-8';
        return null;
      },
    },
    text: async () => SAMPLE_HTML,
  });

  const result = await extractLinkContent('https://example.com/article', { fetchPage });
  assert.ok(result !== null, 'should extract text/html pages');
  assert.equal(result?.kind, 'article');
  assert.match(result?.text || '', /article body text/);
});

test('extractLinkContent accepts application/xhtml+xml content-type', async () => {
  const fetchPage = async () => ({
    ok: true,
    headers: {
      get: header => {
        if (header === 'content-type') return 'application/xhtml+xml; charset=utf-8';
        return null;
      },
    },
    text: async () => SAMPLE_HTML,
  });

  const result = await extractLinkContent('https://example.com/page.xhtml', { fetchPage });
  assert.ok(result !== null, 'should extract application/xhtml+xml pages');
  assert.equal(result?.kind, 'article');
});

test('extractLinkContent rejects non-HTML content-type like application/json', async () => {
  const fetchPage = async () => ({
    ok: true,
    headers: {
      get: header => {
        if (header === 'content-type') return 'application/json';
        return null;
      },
    },
    text: async () => '{}',
  });

  const result = await extractLinkContent('https://example.com/api', { fetchPage });
  assert.equal(result, null, 'should return null for non-HTML content');
});

test('extractLinkContent returns null for failed HTTP responses', async () => {
  const fetchPage = async () => ({
    ok: false,
    status: 404,
    headers: { get: () => null },
  });

  const result = await extractLinkContent('https://example.com/missing', { fetchPage });
  assert.equal(result, null);
});

test('a link that redirects to this machine is not read, and nobody is asked', async t => {
  let reached = 0;
  const inside = createServer((_, response) => { reached++; response.writeHead(200, { 'content-type': 'text/html' }).end(SAMPLE_HTML); });
  const page = createServer((_, response) => response.writeHead(302, { location: `http://127.0.0.1:${inside.address().port}/` }).end());
  for (const server of [inside, page]) { server.listen(0, '127.0.0.1'); await once(server, 'listening'); t.after(() => server.close()); }
  // Only the first address is allowed, as for a public page.
  const address = `http://127.0.0.1:${page.address().port}/`;
  const guard = createNetworkGuard({ config: {}, allow: [address] });
  assert.equal(await extractLinkContent(address, { fetchPage: (url, options) => guardedFetch(url, { ...options, guard }) }), null);
  assert.equal(await extractLinkContent(`http://127.0.0.1:${inside.address().port}/`), null);
  assert.equal(reached, 0);
});

test('extractReadableHtml extracts xhtml content correctly', () => {
  const xhtmlContent = `
    <?xml version="1.0" encoding="UTF-8"?>
    <!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Strict//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-strict.dtd">
    <html xmlns="http://www.w3.org/1999/xhtml">
      <head><title>XHTML Page</title></head>
      <body>
        <article>
          <h1>XHTML Article</h1>
          <p>Content from an XHTML document.</p>
        </article>
      </body>
    </html>
  `;

  const result = extractReadableHtml(xhtmlContent, 'https://example.com/page.xhtml');
  assert.ok(result !== null, 'should extract XHTML documents');
  assert.match(result?.text || '', /XHTML Article/);
});
