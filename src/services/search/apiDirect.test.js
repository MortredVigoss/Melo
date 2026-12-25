/**
 * One named site instead of the whole web: which queries name one, and what each site returns.
 * All HTTP is mocked via _setFetchForTests; no real network.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  namedSite,
  fetchFromWikipedia,
  tryApiDirect,
  _setFetchForTests,
  fetchFromHN,
  fetchFromArxiv,
  fetchFromGitHub,
  fetchFromStackOverflow,
} from './apiDirect.js';

// Reset fetch impl after every test so cross-test leakage is impossible.
test.afterEach(() => _setFetchForTests(null));

// ─── Which queries name a site ───────────────────────────────────────────────

test('a site is used only when the query starts with its name', () => {
  for (const [query, site] of [
    ['wikipedia: Marie Curie', 'wikipedia'], ['wiki: Marie Curie', 'wikipedia'], ['维基百科：居里夫人', 'wikipedia'], ['维基: 居里夫人', 'wikipedia'],
    ['hn: rust async', 'hackernews'], ['hacker news: rust async', 'hackernews'], ['arxiv:1706.03762', 'arxiv'],
    ['github: vue.js', 'github'], ['gh: vue.js', 'github'], ['Stack Overflow: javascript closure', 'stackoverflow'],
  ]) assert.equal(namedSite(query)?.name, site, query);
});

test('the wording of a query never replaces the web search', () => {
  // Each of these used to be answered by one site alone (2026-12-26): a politician for the visa question,
  // three unknown repositories for the price, a shopping centre in Sydney for the market in Melbourne.
  for (const query of ['什么是澳洲打工度假签证的最新年龄限制', '什么是光合作用', '谁是现任维州州长', 'what is photosynthesis',
    'who is the current premier of Victoria', 'what are the opening hours of Queen Victoria Market', 'define photosynthesis',
    'github copilot pricing 2026', 'vue.js on github', 'hacker news discussion on AI safety', 'paper on transformer architecture',
    'transformer 论文', 'search arxiv for transformer', 'javascript closure on stack overflow', 'so: I went home',
    'wikipedia: ', '', '   ', null, undefined, 42]) assert.equal(namedSite(query), null, String(query));
});

// ─── fetchFromWikipedia happy path ───────────────────────────────────────────

function mockJsonFetch(routes) {
  // routes: Map<urlSubstring, { status?, json? } | (url) => same>
  return async (url, opts) => {
    if (opts?.signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }
    for (const [match, handler] of routes) {
      if (!url.includes(match)) continue;
      const resp = typeof handler === 'function' ? handler(url, opts) : handler;
      const status = resp.status ?? 200;
      return {
        ok: status >= 200 && status < 300,
        status,
        json: async () => resp.json ?? {},
      };
    }
    throw new Error(`mockJsonFetch: unmatched URL ${url}`);
  };
}

test('fetchFromWikipedia: search→summary happy path returns shaped result', async () => {
  _setFetchForTests(mockJsonFetch([
    ['list=search', {
      json: {
        query: {
          search: [{ title: 'Marie Curie', snippet: 'Polish-born <span>physicist</span>' }],
        },
      },
    }],
    ['rest_v1/page/summary', {
      json: {
        title: 'Marie Curie',
        description: 'Polish-French physicist and chemist',
        extract: 'Maria Salomea Skłodowska-Curie was a Polish-born physicist...',
        content_urls: { desktop: { page: 'https://en.wikipedia.org/wiki/Marie_Curie' } },
      },
    }],
  ]));

  const result = await fetchFromWikipedia('who is Marie Curie');
  assert.equal(result.provider, 'wikipedia');
  assert.equal(result.ok, true);
  assert.equal(result.results.length, 1);
  assert.equal(result.results[0].title, 'Marie Curie');
  assert.equal(result.results[0].url, 'https://en.wikipedia.org/wiki/Marie_Curie');
  assert.equal(result.results[0].snippet, 'Polish-French physicist and chemist');
  // contentMap keyed by final URL with the extract paragraph
  assert.equal(result.contentMap.size, 1);
  assert.match(
    result.contentMap.get('https://en.wikipedia.org/wiki/Marie_Curie'),
    /Maria Salomea/,
  );
  assert.equal(typeof result.latencyMs, 'number');
});

test('fetchFromWikipedia: zh path uses zh.wikipedia host', async () => {
  let observedUrl = '';
  _setFetchForTests(async (url) => {
    observedUrl = url;
    return {
      ok: true,
      status: 200,
      json: async () => ({
        query: { search: [{ title: '光合作用', snippet: '光合' }] },
      }),
    };
  });
  // Only the search call matters here — make summary 404 to skip second call's
  // host check; since the test asserts on the first observed URL it's fine.
  await fetchFromWikipedia('光合作用');
  assert.ok(observedUrl.startsWith('https://zh.wikipedia.org/'), `expected zh host, got ${observedUrl}`);
});

// ─── fetchFromWikipedia failure paths ────────────────────────────────────────

test('fetchFromWikipedia: empty cleaned query → ok=false reason=empty-query', async () => {
  // Setup a fetch that should never be called — assert via throw.
  _setFetchForTests(async () => { throw new Error('fetch should not be called for empty query'); });
  const result = await fetchFromWikipedia(' ? ');
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'empty-query');
  assert.equal(result.provider, 'wikipedia');
});

test('fetchFromWikipedia: search HTTP 500 → ok=false reason=http-500', async () => {
  _setFetchForTests(async () => ({ ok: false, status: 500, json: async () => ({}) }));
  const result = await fetchFromWikipedia('who is X');
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'http-500');
});

test('fetchFromWikipedia: search returns 0 results → ok=false reason=no-results', async () => {
  _setFetchForTests(mockJsonFetch([
    ['list=search', { json: { query: { search: [] } } }],
  ]));
  const result = await fetchFromWikipedia('who is Nonexistentperson');
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'no-results');
});

test('fetchFromWikipedia: summary 404 soft-degrades to snippet-only result', async () => {
  _setFetchForTests(mockJsonFetch([
    ['list=search', {
      json: { query: { search: [{ title: 'OddPage', snippet: '<i>obscure</i> topic' }] } },
    }],
    ['rest_v1/page/summary', { status: 404, json: {} }],
  ]));
  const result = await fetchFromWikipedia('what is OddPage');
  assert.equal(result.ok, true, 'must still succeed using search snippet');
  assert.equal(result.results[0].title, 'OddPage');
  assert.equal(result.results[0].snippet, 'obscure topic'); // HTML stripped
  assert.equal(result.contentMap.size, 0, 'no extract when summary failed');
});

test('fetchFromWikipedia: pre-aborted signal → ok=false reason=aborted', async () => {
  _setFetchForTests(async (url, opts) => {
    if (opts?.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    throw new Error('unexpected: signal should be aborted');
  });
  const ac = new AbortController();
  ac.abort();
  const result = await fetchFromWikipedia('what is X', ac.signal);
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'aborted');
});

test('fetchFromWikipedia: thrown network error → ok=false reason=network', async () => {
  _setFetchForTests(async () => { throw new Error('ECONNREFUSED 127.0.0.1:443'); });
  const result = await fetchFromWikipedia('what is X');
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'network');
});

// ─── tryApiDirect router ─────────────────────────────────────────────────────

test('tryApiDirect: no named site returns null without any request', async () => {
  _setFetchForTests(async () => { throw new Error('fetch should not be called'); });
  assert.equal(await tryApiDirect('what is photosynthesis', null), null);
});

test('tryApiDirect: the site gets the query without its own name', async () => {
  const asked = [];
  _setFetchForTests(async url => { asked.push(url); return { ok: false, status: 503, json: async () => ({}) }; });
  for (const [query, provider, host, term] of [
    ['wiki: hacker news ranking?', 'wikipedia', 'en.wikipedia.org', 'hacker news ranking'], ['维基百科：光合作用', 'wikipedia', 'zh.wikipedia.org', '光合作用'],
    ['hn: rust async', 'hackernews', 'hn.algolia.com', 'rust async'], ['arxiv: latest transformer research', 'arxiv', 'api.semanticscholar.org', 'latest transformer research'],
    ['github: vue', 'github', 'api.github.com', 'vue'], ['stackoverflow: closure', 'stackoverflow', 'api.stackexchange.com', 'closure'],
  ]) {
    const result = await tryApiDirect(query, null);
    assert.deepEqual([result.provider, result.ok, result.reason], [provider, false, 'http-503'], query);
    const url = new URL(asked.at(-1));
    assert.equal(url.host, host);
    assert.ok([...url.searchParams.values()].includes(term), url.href);
  }
});

// ─── HN Algolia provider ─────────────────────────────────────────────────────

test('fetchFromHN: happy path returns shaped results', async () => {
  _setFetchForTests(async (url) => {
    assert.match(url, /hn\.algolia\.com\/api\/v1\/search/, 'expected HN Algolia URL');
    return {
      ok: true, status: 200,
      json: async () => ({
        hits: [
          {
            objectID: '12345',
            title: 'Show HN: Rust async runtime',
            url: 'https://example.com/rust-async',
            points: 240,
            num_comments: 89,
            created_at: '2026-05-10T08:00:00Z',
            story_text: 'A new async runtime for Rust...',
          },
        ],
      }),
    };
  });
  const result = await fetchFromHN('hn: rust async');
  assert.equal(result.provider, 'hackernews');
  assert.equal(result.ok, true);
  assert.equal(result.results.length, 1);
  assert.equal(result.results[0].title, 'Show HN: Rust async runtime');
  assert.equal(result.results[0].url, 'https://news.ycombinator.com/item?id=12345');
  assert.match(result.results[0].snippet, /240 points · 89 comments/);
  assert.equal(result.contentMap.size, 1);
});

test('fetchFromHN: no hits → no-results', async () => {
  _setFetchForTests(async () => ({ ok: true, status: 200, json: async () => ({ hits: [] }) }));
  const result = await fetchFromHN('hn: obscure xyz');
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'no-results');
});

test('fetchFromHN: HTTP error → http-NNN reason', async () => {
  _setFetchForTests(async () => ({ ok: false, status: 503, json: async () => ({}) }));
  const result = await fetchFromHN('hn: rust');
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'http-503');
});

// ─── arXiv provider (via Semantic Scholar) ───────────────────────────────────

test('fetchFromArxiv: filters Semantic Scholar results to arXiv-only papers', async () => {
  _setFetchForTests(async (url) => {
    assert.match(url, /api\.semanticscholar\.org\/graph\/v1\/paper\/search/);
    return {
      ok: true, status: 200,
      json: async () => ({
        data: [
          {
            title: 'Attention Is All You Need',
            authors: [{ name: 'Vaswani' }, { name: 'Shazeer' }, { name: 'Parmar' }, { name: 'Uszkoreit' }],
            abstract: 'The dominant sequence transduction models...',
            year: 2017,
            externalIds: { ArXiv: '1706.03762', DOI: '10.5555/3295222' },
          },
          {
            title: 'Not on arXiv',
            authors: [{ name: 'X' }],
            abstract: 'irrelevant',
            year: 2020,
            externalIds: { DOI: '10.1000/abcd' }, // no ArXiv — must be filtered out
          },
        ],
      }),
    };
  });
  const result = await fetchFromArxiv('paper on transformer');
  assert.equal(result.ok, true);
  assert.equal(result.results.length, 1, 'non-arXiv paper must be filtered');
  assert.equal(result.results[0].title, 'Attention Is All You Need');
  assert.equal(result.results[0].url, 'https://arxiv.org/abs/1706.03762');
  assert.match(result.results[0].snippet, /\(2017\) · Vaswani, Shazeer, Parmar et al\./);
  assert.match(result.contentMap.get('https://arxiv.org/abs/1706.03762'), /dominant sequence/);
});

test('fetchFromArxiv: all results lack ArXiv id → no-results', async () => {
  _setFetchForTests(async () => ({
    ok: true, status: 200,
    json: async () => ({ data: [{ title: 'X', externalIds: { DOI: 'x' } }] }),
  }));
  const result = await fetchFromArxiv('arxiv: nonexistent');
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'no-results');
});

// ─── GitHub provider ─────────────────────────────────────────────────────────

test('fetchFromGitHub: happy path returns repo list', async () => {
  _setFetchForTests(async (url, opts) => {
    assert.match(url, /api\.github\.com\/search\/repositories/);
    assert.equal(opts?.headers?.Accept, 'application/vnd.github+json');
    return {
      ok: true, status: 200,
      json: async () => ({
        items: [
          {
            full_name: 'vuejs/vue',
            html_url: 'https://github.com/vuejs/vue',
            description: 'A progressive, incrementally-adoptable framework',
            stargazers_count: 207000,
            language: 'JavaScript',
            updated_at: '2026-05-15T00:00:00Z',
          },
        ],
      }),
    };
  });
  const result = await fetchFromGitHub('github: vue');
  assert.equal(result.ok, true);
  assert.equal(result.results[0].title, 'vuejs/vue');
  assert.equal(result.results[0].url, 'https://github.com/vuejs/vue');
  assert.match(result.results[0].snippet, /★ 207000/);
  assert.match(result.results[0].snippet, /JavaScript/);
  assert.match(result.contentMap.get('https://github.com/vuejs/vue'), /progressive/);
});

test('fetchFromGitHub: HTTP 403 (rate limited) → http-403', async () => {
  _setFetchForTests(async () => ({ ok: false, status: 403, json: async () => ({}) }));
  const result = await fetchFromGitHub('github: rate-limit-test');
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'http-403');
});

// ─── Stack Overflow provider ────────────────────────────────────────────────

test('fetchFromStackOverflow: decodes HTML entities in title', async () => {
  _setFetchForTests(async (url) => {
    assert.match(url, /api\.stackexchange\.com\/2\.3\/search\/advanced/);
    assert.match(url, /site=stackoverflow/);
    return {
      ok: true, status: 200,
      json: async () => ({
        items: [
          {
            title: 'What does &quot;use strict&quot; do in JavaScript &amp; why?',
            link: 'https://stackoverflow.com/q/1335851',
            score: 7800,
            answer_count: 30,
            is_answered: true,
            tags: ['javascript', 'syntax', 'strict-mode'],
          },
        ],
      }),
    };
  });
  const result = await fetchFromStackOverflow('stack overflow javascript strict');
  assert.equal(result.ok, true);
  assert.equal(
    result.results[0].title,
    'What does "use strict" do in JavaScript & why?',
    'HTML entities must be decoded',
  );
  assert.match(result.results[0].snippet, /↑ 7800/);
  assert.match(result.results[0].snippet, /✓ answered/);
  assert.match(result.results[0].snippet, /tags: javascript, syntax, strict-mode/);
});
