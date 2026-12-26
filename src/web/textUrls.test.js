import test from 'node:test';
import assert from 'node:assert/strict';
import { extractTextUrls } from '../media/textUrls.js';

test('prose delimiters do not become URL paths; valid URL characters survive', () => {
  for (const tail of ['。', '，帮我总结', '；然后回答', '”', '」']) {
    assert.deepEqual(extractTextUrls(`看 https://example.com/报告${tail}`), ['https://example.com/报告']);
  }
  assert.deepEqual(extractTextUrls('(https://example.com/a_(b))'), ['https://example.com/a_(b)']);
  assert.deepEqual(extractTextUrls('https://example.com/%E3%80%82?q=a,b&x=1'), ['https://example.com/%E3%80%82?q=a,b&x=1']);
});

test('Markdown destinations stop at unmatched closers before adjacent prose', () => {
  const url = 'https://www.kayak.com.au/flights/MEL-SYD/2026-10-31/2026-11-01?sort=price_a';
  assert.deepEqual(extractTextUrls(`[去看看](${url})查看当前价格`), [url]);
  assert.deepEqual(extractTextUrls('[百科](https://example.com/a_(b))查看'), ['https://example.com/a_(b)']);
  assert.deepEqual(extractTextUrls('https://[::1]/path?q=(a)&x=%29'), ['https://[::1]/path?q=(a)&x=%29']);
});
