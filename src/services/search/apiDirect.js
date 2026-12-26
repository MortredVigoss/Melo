/**
 * One named site instead of the whole web.
 *
 * A search that starts with a site's name ("wiki: Marie Curie", "github: vue")
 * goes to the public API of that site. Whoever writes the query names the site.
 * Until 2026-12-26 the wording of any query could choose one, and its answer
 * replaced the web search: "什么是澳洲打工度假签证的最新年龄限制" returned the
 * article on a politician, "github copilot pricing 2026" three unknown
 * repositories. A sentence that merely mentions a site is searched on the web.
 *
 * Each fetch returns one of:
 *   - `{ provider, ok: true, results, contentMap, latencyMs }`
 *   - `{ provider, ok: false, reason, latencyMs }`: the caller records the
 *     reason and searches the web instead.
 *
 * Result shape: `results: [{ title, url, snippet }]`, `contentMap: Map<url, fullText>`.
 */

// DI seam for tests — same convention as _setWhisperCliForTests etc.
// Production uses globalThis.fetch; tests can swap in a mock that returns
// canned JSON without standing up an HTTP server.
let _fetchImpl = globalThis.fetch;

export function _setFetchForTests(fn) {
  _fetchImpl = fn || globalThis.fetch;
}

// User-Agent string — Wikipedia and many other APIs require a contact-able
// UA for anonymous traffic.  Keep generic; if any provider 403s we can
// override per-provider later.
const UA = 'Melo/0.2 (https://github.com/MortredVigoss/Melo) Node.js';

function classifyErrorReason(err) {
  const msg = String(err?.message || err || '').toLowerCase();
  if (!msg) return 'error';
  if (msg.includes('abort')) return 'aborted';
  if (msg.includes('timeout') || msg.includes('timed out')) return 'timeout';
  if (msg.includes('socket') || msg.includes('econnreset') || msg.includes('econnrefused')) return 'network';
  if (msg.includes('json') || msg.includes('parse')) return 'parse-error';
  return 'error';
}

function combineApiDirectSignal(externalSignal, timeoutMs) {
  // Local combine helper.  Not using src/media/common.js because that
  // module's signal helpers are media-extractor-shaped (timeoutMs is
  // mandatory there).  Here timeoutMs is per-provider, signal is optional.
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new DOMException('Timeout', 'TimeoutError')), timeoutMs);
  let cleanup = () => clearTimeout(timer);
  if (externalSignal) {
    if (externalSignal.aborted) {
      ac.abort(new DOMException('Aborted', 'AbortError'));
    } else {
      const fwd = () => ac.abort(new DOMException('Aborted', 'AbortError'));
      externalSignal.addEventListener('abort', fwd, { once: true });
      cleanup = () => {
        clearTimeout(timer);
        try { externalSignal.removeEventListener('abort', fwd); } catch {}
      };
    }
  }
  return { signal: ac.signal, cleanup };
}

const searchTerm = query => String(query).trim().replace(/[?？.。!！]+$/, '').trim();

// ─── Wikipedia provider ──────────────────────────────────────────────────────

function detectWikiLang(query) {
  // CJK majority → Chinese Wikipedia; otherwise English.  Simple coverage
  // of the two languages most Melo users actually query.  Future: detect
  // ja / ko / es / fr similarly; for now zh+en covers ≥ 95% of traffic.
  return /[一-鿿]/.test(query) ? 'zh' : 'en';
}

export async function fetchFromWikipedia(query, signal) {
  const startTs = Date.now();
  const cleaned = searchTerm(query);
  if (!cleaned) {
    return { provider: 'wikipedia', ok: false, reason: 'empty-query', latencyMs: 0 };
  }

  const lang = detectWikiLang(cleaned);
  const { signal: reqSignal, cleanup } = combineApiDirectSignal(signal, 5000);

  try {
    // Step 1 — opensearch for the top match.  We use action=query/list=search
    // rather than the simpler `/page/summary/{term}` direct hit because the
    // summary endpoint requires an EXACT title match (or a redirect target);
    // search handles fuzzy/partial queries and returns a canonical title.
    const searchUrl = `https://${lang}.wikipedia.org/w/api.php?` +
      `action=query&format=json&list=search&srlimit=1&origin=*&srsearch=${encodeURIComponent(cleaned)}`;
    const sRes = await _fetchImpl(searchUrl, {
      signal: reqSignal,
      headers: { 'User-Agent': UA, Accept: 'application/json' },
    });
    if (!sRes.ok) {
      return { provider: 'wikipedia', ok: false, reason: `http-${sRes.status}`, latencyMs: Date.now() - startTs };
    }
    const sData = await sRes.json();
    const top = sData?.query?.search?.[0];
    if (!top || !top.title) {
      return { provider: 'wikipedia', ok: false, reason: 'no-results', latencyMs: Date.now() - startTs };
    }

    const title = String(top.title);
    const pageSlug = encodeURIComponent(title.replace(/ /g, '_'));
    const pageUrl = `https://${lang}.wikipedia.org/wiki/${pageSlug}`;

    // Step 2 — REST summary for the extract paragraph.  Soft-degrade: if
    // this 404s or errors, we still return the search-result snippet as a
    // valid (lower-quality) answer rather than failing the whole api-direct
    // tier.  search snippet contains HTML — strip tags before returning.
    const stripHtml = s => String(s || '').replace(/<[^>]+>/g, '').trim();
    const baseSnippet = stripHtml(top.snippet);

    let extract = '';
    let finalTitle = title;
    let finalUrl = pageUrl;
    let finalSnippet = baseSnippet;
    try {
      const sumUrl = `https://${lang}.wikipedia.org/api/rest_v1/page/summary/${pageSlug}`;
      const dRes = await _fetchImpl(sumUrl, {
        signal: reqSignal,
        headers: { 'User-Agent': UA, Accept: 'application/json' },
      });
      if (dRes.ok) {
        const dData = await dRes.json();
        extract = String(dData?.extract || '').trim();
        finalTitle = String(dData?.title || title);
        finalUrl = String(dData?.content_urls?.desktop?.page || pageUrl);
        const desc = String(dData?.description || '').trim();
        if (desc) finalSnippet = desc;
      }
    } catch (sumErr) {
      // Summary fetch failed but search succeeded — degrade gracefully.
      if (signal?.aborted) {
        return { provider: 'wikipedia', ok: false, reason: 'aborted', latencyMs: Date.now() - startTs };
      }
      // Otherwise fall through with just the search snippet.
    }

    const contentMap = new Map();
    if (extract) contentMap.set(finalUrl, extract);

    return {
      provider: 'wikipedia',
      ok: true,
      results: [{ title: finalTitle, url: finalUrl, snippet: finalSnippet }],
      contentMap,
      latencyMs: Date.now() - startTs,
    };
  } catch (err) {
    if (signal?.aborted || err?.name === 'AbortError') {
      return { provider: 'wikipedia', ok: false, reason: 'aborted', latencyMs: Date.now() - startTs };
    }
    return { provider: 'wikipedia', ok: false, reason: classifyErrorReason(err), latencyMs: Date.now() - startTs };
  } finally {
    cleanup();
  }
}

// ─── HN Algolia provider ─────────────────────────────────────────────────────
//
// Hacker News full-text search via the public Algolia mirror.  Anonymous
// access, no rate-limit issues at Melo scale.

export async function fetchFromHN(query, signal) {
  const startTs = Date.now();
  const cleaned = searchTerm(query);
  if (!cleaned) {
    return { provider: 'hackernews', ok: false, reason: 'empty-query', latencyMs: 0 };
  }
  const { signal: reqSignal, cleanup } = combineApiDirectSignal(signal, 5000);
  try {
    const url = `https://hn.algolia.com/api/v1/search?query=${encodeURIComponent(cleaned)}&tags=story&hitsPerPage=3`;
    const res = await _fetchImpl(url, {
      signal: reqSignal,
      headers: { 'User-Agent': UA, Accept: 'application/json' },
    });
    if (!res.ok) {
      return { provider: 'hackernews', ok: false, reason: `http-${res.status}`, latencyMs: Date.now() - startTs };
    }
    const data = await res.json();
    const hits = Array.isArray(data?.hits) ? data.hits : [];
    if (!hits.length) {
      return { provider: 'hackernews', ok: false, reason: 'no-results', latencyMs: Date.now() - startTs };
    }
    const results = [];
    const contentMap = new Map();
    for (const hit of hits) {
      if (!hit?.objectID) continue;
      const title = String(hit.title || hit.story_title || 'HN story');
      const itemUrl = `https://news.ycombinator.com/item?id=${hit.objectID}`;
      const externalUrl = String(hit.url || '');
      const points = Number(hit.points || 0);
      const numComments = Number(hit.num_comments || 0);
      const created = hit.created_at ? String(hit.created_at).slice(0, 10) : '';
      const snippet = [
        `${points} points`,
        `${numComments} comments`,
        created ? `posted ${created}` : '',
        externalUrl ? `→ ${externalUrl}` : '',
      ].filter(Boolean).join(' · ');
      results.push({ title, url: itemUrl, snippet });
      const body = String(hit.story_text || '').replace(/<[^>]+>/g, '').trim();
      if (body) contentMap.set(itemUrl, body);
    }
    if (!results.length) {
      return { provider: 'hackernews', ok: false, reason: 'no-results', latencyMs: Date.now() - startTs };
    }
    return { provider: 'hackernews', ok: true, results, contentMap, latencyMs: Date.now() - startTs };
  } catch (err) {
    if (signal?.aborted || err?.name === 'AbortError') {
      return { provider: 'hackernews', ok: false, reason: 'aborted', latencyMs: Date.now() - startTs };
    }
    return { provider: 'hackernews', ok: false, reason: classifyErrorReason(err), latencyMs: Date.now() - startTs };
  } finally {
    cleanup();
  }
}

// ─── arXiv provider (via Semantic Scholar) ───────────────────────────────────
//
// arXiv's native API is Atom-XML which we'd need a parser for.  Semantic
// Scholar's free Graph API aggregates arXiv + other sources and returns
// clean JSON, no key required.  We filter results to those with an
// externalIds.ArXiv entry so this stays "arXiv-shaped" — Codex G-2b
// round-5 lesson: don't pretend to be one provider while quietly serving
// another's data.

export async function fetchFromArxiv(query, signal) {
  const startTs = Date.now();
  const cleaned = searchTerm(query);
  if (!cleaned) {
    return { provider: 'arxiv', ok: false, reason: 'empty-query', latencyMs: 0 };
  }
  const { signal: reqSignal, cleanup } = combineApiDirectSignal(signal, 6000);
  try {
    const fields = 'title,authors,abstract,year,externalIds,url';
    const url = `https://api.semanticscholar.org/graph/v1/paper/search?query=${encodeURIComponent(cleaned)}&limit=5&fields=${fields}`;
    const res = await _fetchImpl(url, {
      signal: reqSignal,
      headers: { 'User-Agent': UA, Accept: 'application/json' },
    });
    if (!res.ok) {
      return { provider: 'arxiv', ok: false, reason: `http-${res.status}`, latencyMs: Date.now() - startTs };
    }
    const data = await res.json();
    const all = Array.isArray(data?.data) ? data.data : [];
    // Keep only papers actually on arXiv — anything else is Semantic
    // Scholar's broader corpus and shouldn't be billed as "arXiv".
    const arxivOnly = all.filter(p => p?.externalIds?.ArXiv).slice(0, 3);
    if (!arxivOnly.length) {
      return { provider: 'arxiv', ok: false, reason: 'no-results', latencyMs: Date.now() - startTs };
    }
    const results = [];
    const contentMap = new Map();
    for (const paper of arxivOnly) {
      const arxivId = String(paper.externalIds.ArXiv);
      const paperUrl = `https://arxiv.org/abs/${arxivId}`;
      const title = String(paper.title || `arXiv:${arxivId}`).trim();
      const authorList = Array.isArray(paper.authors) ? paper.authors.slice(0, 3).map(a => a.name).filter(Boolean) : [];
      const authorTail = (Array.isArray(paper.authors) && paper.authors.length > 3) ? ' et al.' : '';
      const year = paper.year ? String(paper.year) : '';
      const snippet = [
        year ? `(${year})` : '',
        authorList.length ? authorList.join(', ') + authorTail : '',
        `arXiv:${arxivId}`,
      ].filter(Boolean).join(' · ');
      results.push({ title, url: paperUrl, snippet });
      const abstract = String(paper.abstract || '').trim();
      if (abstract) contentMap.set(paperUrl, abstract);
    }
    return { provider: 'arxiv', ok: true, results, contentMap, latencyMs: Date.now() - startTs };
  } catch (err) {
    if (signal?.aborted || err?.name === 'AbortError') {
      return { provider: 'arxiv', ok: false, reason: 'aborted', latencyMs: Date.now() - startTs };
    }
    return { provider: 'arxiv', ok: false, reason: classifyErrorReason(err), latencyMs: Date.now() - startTs };
  } finally {
    cleanup();
  }
}

// ─── GitHub provider ─────────────────────────────────────────────────────────
//
// Repository search.  Anonymous, 60 req/h rate limit (enough for typical
// Melo usage where this is a fallback path, not a polling target).  User
// search / code search are intentionally out of scope for v1 — same
// matchKind/fetch pattern, just deferred until shape signal warrants it.

export async function fetchFromGitHub(query, signal) {
  const startTs = Date.now();
  const cleaned = searchTerm(query);
  if (!cleaned) {
    return { provider: 'github', ok: false, reason: 'empty-query', latencyMs: 0 };
  }
  const { signal: reqSignal, cleanup } = combineApiDirectSignal(signal, 5000);
  try {
    const url = `https://api.github.com/search/repositories?q=${encodeURIComponent(cleaned)}&per_page=3&sort=best-match`;
    const res = await _fetchImpl(url, {
      signal: reqSignal,
      headers: {
        'User-Agent': UA,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
      },
    });
    if (!res.ok) {
      return { provider: 'github', ok: false, reason: `http-${res.status}`, latencyMs: Date.now() - startTs };
    }
    const data = await res.json();
    const items = Array.isArray(data?.items) ? data.items : [];
    if (!items.length) {
      return { provider: 'github', ok: false, reason: 'no-results', latencyMs: Date.now() - startTs };
    }
    const results = [];
    const contentMap = new Map();
    for (const repo of items.slice(0, 3)) {
      if (!repo?.full_name) continue;
      const title = String(repo.full_name);
      const url2 = String(repo.html_url || `https://github.com/${repo.full_name}`);
      const stars = Number(repo.stargazers_count || 0);
      const lang = String(repo.language || '');
      const updated = repo.updated_at ? String(repo.updated_at).slice(0, 10) : '';
      const snippet = [
        `★ ${stars}`,
        lang || '',
        updated ? `updated ${updated}` : '',
      ].filter(Boolean).join(' · ');
      results.push({ title, url: url2, snippet });
      const desc = String(repo.description || '').trim();
      if (desc) contentMap.set(url2, desc);
    }
    if (!results.length) {
      return { provider: 'github', ok: false, reason: 'no-results', latencyMs: Date.now() - startTs };
    }
    return { provider: 'github', ok: true, results, contentMap, latencyMs: Date.now() - startTs };
  } catch (err) {
    if (signal?.aborted || err?.name === 'AbortError') {
      return { provider: 'github', ok: false, reason: 'aborted', latencyMs: Date.now() - startTs };
    }
    return { provider: 'github', ok: false, reason: classifyErrorReason(err), latencyMs: Date.now() - startTs };
  } finally {
    cleanup();
  }
}

// ─── Stack Overflow provider ────────────────────────────────────────────────
//
// Stack Exchange API anonymous tier (10k queries/day, far above Melo's
// needs).  Stackoverflow site only for v1; superuser/serverfault/codereview
// can be added as separate providers later if there's signal in the trail.

export async function fetchFromStackOverflow(query, signal) {
  const startTs = Date.now();
  const cleaned = searchTerm(query);
  if (!cleaned) {
    return { provider: 'stackoverflow', ok: false, reason: 'empty-query', latencyMs: 0 };
  }
  const { signal: reqSignal, cleanup } = combineApiDirectSignal(signal, 5000);
  try {
    const url = 'https://api.stackexchange.com/2.3/search/advanced' +
      `?order=desc&sort=relevance&site=stackoverflow&pagesize=3` +
      `&q=${encodeURIComponent(cleaned)}`;
    const res = await _fetchImpl(url, {
      signal: reqSignal,
      headers: { 'User-Agent': UA, Accept: 'application/json' },
    });
    if (!res.ok) {
      return { provider: 'stackoverflow', ok: false, reason: `http-${res.status}`, latencyMs: Date.now() - startTs };
    }
    const data = await res.json();
    const items = Array.isArray(data?.items) ? data.items : [];
    if (!items.length) {
      return { provider: 'stackoverflow', ok: false, reason: 'no-results', latencyMs: Date.now() - startTs };
    }
    const results = [];
    const contentMap = new Map();
    for (const item of items.slice(0, 3)) {
      if (!item?.link) continue;
      // Stack Exchange returns title encoded as HTML entities — decode the
      // common ones so the chat UI doesn't render literal `&quot;` etc.
      const title = String(item.title || 'Stack Overflow question')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>');
      const url2 = String(item.link);
      const score = Number(item.score || 0);
      const answerCount = Number(item.answer_count || 0);
      const isAnswered = Boolean(item.is_answered);
      const tags = Array.isArray(item.tags) ? item.tags.slice(0, 4).join(', ') : '';
      const snippet = [
        `↑ ${score}`,
        `${answerCount} answers`,
        isAnswered ? '✓ answered' : '',
        tags ? `tags: ${tags}` : '',
      ].filter(Boolean).join(' · ');
      results.push({ title, url: url2, snippet });
    }
    if (!results.length) {
      return { provider: 'stackoverflow', ok: false, reason: 'no-results', latencyMs: Date.now() - startTs };
    }
    return { provider: 'stackoverflow', ok: true, results, contentMap, latencyMs: Date.now() - startTs };
  } catch (err) {
    if (signal?.aborted || err?.name === 'AbortError') {
      return { provider: 'stackoverflow', ok: false, reason: 'aborted', latencyMs: Date.now() - startTs };
    }
    return { provider: 'stackoverflow', ok: false, reason: classifyErrorReason(err), latencyMs: Date.now() - startTs };
  } finally {
    cleanup();
  }
}

// ─── Router ──────────────────────────────────────────────────────────────────

const PROVIDERS = [
  { name: 'wikipedia', prefix: /^(?:wikipedia|wiki|维基百科|维基)\s*[:：]\s*(?=\S)/i, fetch: fetchFromWikipedia },
  { name: 'hackernews', prefix: /^(?:hn|hackernews|hacker\s+news)\s*[:：]\s*(?=\S)/i, fetch: fetchFromHN },
  { name: 'arxiv', prefix: /^arxiv\s*[:：]\s*(?=\S)/i, fetch: fetchFromArxiv },
  { name: 'github', prefix: /^(?:github|gh)\s*[:：]\s*(?=\S)/i, fetch: fetchFromGitHub },
  { name: 'stackoverflow', prefix: /^(?:stackoverflow|stack\s+overflow)\s*[:：]\s*(?=\S)/i, fetch: fetchFromStackOverflow },
];

/** The site a query names in front, or null for a search of the whole web. */
export function namedSite(query) {
  const text = typeof query === 'string' ? query.trim() : '';
  return PROVIDERS.find(provider => provider.prefix.test(text)) || null;
}

/** Null when no site is named; otherwise the result of that site. */
export async function tryApiDirect(query, signal) {
  const provider = namedSite(query);
  return provider ? provider.fetch(query.trim().replace(provider.prefix, ''), signal) : null;
}
