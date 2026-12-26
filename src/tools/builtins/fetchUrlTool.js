import {readPart} from '../../services/search/pageWindow.js';
import {mediaLink} from '../../services/search/mediaPermalink.js';
import {readMediaPost} from '../../services/search/publicMediaReader.js';
import {readPublicPost} from '../../mcp/publicPost.js';
import { captureBehavior } from '../../runtime/runtimeBehavior.js';
import { searchLimits, scopedSearchRun, normalizeSearchLimits } from '../../services/search/searchLimits.js';
/**
 * fetch_url tool
 *
 * Fetches and extracts readable content from a URL.
 * Primary: Jina AI Reader (https://r.jina.ai/<url>) — handles JS-rendered pages, free, no API key.
 * Fallback: Direct fetch + @mozilla/readability for static HTML.
 *
 * Returns clean markdown/text content with source citation markers.
 */

import { Readability } from '@mozilla/readability';
import { JSDOM } from 'jsdom';
import { debugWarn } from '../../debug.js';
import { fetchPageViaPlaywright, isPlaywrightCliAvailable } from '../../web/playwrightFetcher.js';
import { withMeloChrome } from '../../services/browser/connect.js';
import { guardPage } from '../../services/browser/pageGuard.js';
import { guardedFetch } from '../../web/guardedFetch.js';
import { createNetworkGuard, isAddressError } from '../../web/networkGuard.js';
import { withNetworkAccess } from '../networkAccess.js';
import { readUrlWithExternalReaders } from '../../web/externalReaders.js';
import { readLinkedMedia } from '../../media/linkedMedia.js';
import { isSocialLinkUrl, readSocialLink } from '../../services/search/socialLinkReader.js';
import { wrapWithTrailLog } from '../../services/search/trailLogger.js';

const JINA_READER_BASE = 'https://r.jina.ai/';
// The menus of a site are not its page. On whatson.melbourne.vic.gov.au they filled the first 20 000
// characters, so every page took a second read before its text began (2026-12-26).
export const JINA_PAGE_HEADERS = Object.freeze({ 'X-Return-Format': 'markdown', 'X-Remove-Selector': 'nav, footer' });
export { JINA_READER_BASE };

// Minimum character count at which we trust the extracted content is "real"
// (not a cookie wall, not an empty SPA shell). Below this we escalate to the
// next extractor.
const CONTENT_OK_THRESHOLD = 120;

// ─── Phase G-1a (2026-05-10): evidenceTrail collection ────────────────────────
//
// Every `fetch_url` call now collects a structured trail of which fallback
// tier ran, with what outcome, in how long, and why if it failed.  See
// docs/search-system-roadmap.md §#1 for the full schema and rationale.
//
// POC scope (this commit): collect + propagate via `evidenceTrail` on the
// return object (top-level for fail paths, top-level for success paths too —
// callers ignore unknown fields, so this is back-compat).  Surfacing the
// trail in chat thread state, prompt context, and UI is later milestones
// (G-1d / G-1e / G-1f) — first we need real production data on what
// fallback chains actually look like in the wild.
//
// Tier vocabulary (lowercase, hyphen-separated): 'cookie-resolve' |
// 'social-link' | 'direct' | 'direct+cookie' | 'jina' | 'playwright' |
// 'external-reader' | 'validate'.  Outcome: 'ok' | 'fail' | 'skip'.  Reason
// codes are free-form short tokens — keep them grep-able ('login-wall',
// 'extractor-throw', 'parse-empty', 'no-content', 'timeout', '4xx', '5xx',
// 'cli-missing', 'invalid-url'), used by future analytics + UI labels.
function recordTrail(trail, tier, outcome, opts = {}) {
  if (!Array.isArray(trail)) return;
  const entry = { tier, outcome, latencyMs: Math.max(0, Number(opts.latencyMs) || 0) };
  if (opts.reason) entry.reason = opts.reason;
  if (opts.method) entry.method = opts.method;
  // Field name is `extra` (not `metadata`) to avoid colliding with the
  // top-level `meta:` legacy contract on social-link returns — a regression
  // test (fetchUrlTool.socialRoute.test.js) greps the file for stray
  // `metadata:` keys to catch ae80457's regression, and trail entries
  // would false-positive that grep otherwise.
  if (opts.extra && Object.keys(opts.extra).length) entry.extra = opts.extra;
  trail.push(entry);
}

// ─── Jina AI Reader ───────────────────────────────────────────────────────────

async function fetchViaJina(url, signal) {
  const jinaUrl = `${JINA_READER_BASE}${encodeURIComponent(url)}`;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), searchLimits().fetchTimeoutMs);
  const combined = signal
    ? AbortSignal.any([signal, ac.signal])
    : ac.signal;

  try {
    const res = await fetch(jinaUrl, {
      signal: combined,
      headers: {
        'Accept': 'text/plain, text/markdown, */*',
        ...JINA_PAGE_HEADERS,
        'X-Timeout': '20',
      },
    });
    clearTimeout(timer);
    if (!res.ok) throw new Error(`Jina returned ${res.status}`);
    const text = await res.text();
    return text.trim();
  } finally {
    clearTimeout(timer);
  }
}

// ─── Cookie resolver ──────────────────────────────────────────────────────────

/**
 * Resolve the best cookie string for a given URL from the config's domainCookies map.
 * config.domainCookies: { "y.qq.com": "uin=xxx; skey=yyy", "bilibili.com": "SESSDATA=zzz" }
 * Matches exact hostname or suffix (e.g. "qq.com" covers "y.qq.com").
 */
function resolveCookiesForUrl(url, config) {
  const domainCookies = config?.domainCookies;
  if (!domainCookies || typeof domainCookies !== 'object') return '';
  try {
    const hostname = new URL(url).hostname.replace(/^www\./, '');
    for (const [domain, cookieStr] of Object.entries(domainCookies)) {
      const d = domain.replace(/^\./, '').replace(/^www\./, '');
      if (hostname === d || hostname.endsWith(`.${d}`)) {
        return String(cookieStr || '').trim();
      }
    }
  } catch (error) {
    debugWarn('fetch_url', `cookie resolution failed for ${url}:`, error?.message || error);
  }
  return '';
}

// ─── Direct fetch + Readability fallback ─────────────────────────────────────

async function fetchDirect(url, signal, cookieStr = '', info = null, guard) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), searchLimits().fetchTimeoutMs);
  const combined = signal
    ? AbortSignal.any([signal, ac.signal])
    : ac.signal;

  const headers = { 'User-Agent': 'Mozilla/5.0 (compatible; Melo/1.0)' };
  if (cookieStr) headers['Cookie'] = cookieStr;

  try {
    const res = await guardedFetch(url, {
      signal: combined,
      headers,
      guard,
    });
    clearTimeout(timer);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);

    const contentType = res.headers.get('content-type') || '';
    // Lets the hedged read tell a resource served as is (JSON, XML, text) from an extracted HTML page.
    if (info) info.html = contentType.includes('text/html') || contentType.includes('application/xhtml');
    if (!contentType.includes('text/html') && !contentType.includes('application/xhtml')) {
      // Apply the output window once, after extraction, so later pages remain readable.
      const text = await res.text();
      return text.trim();
    }

    const html = await res.text();
    const dom = new JSDOM(html, { url });
    const reader = new Readability(dom.window.document);
    const article = reader.parse();
    if (!article) throw new Error('Could not parse article content');

    const lines = [];
    if (article.title) lines.push(`# ${article.title}`);
    if (article.textContent) lines.push(article.textContent.trim());
    return lines.join('\n\n');
  } finally {
    clearTimeout(timer);
  }
}

// ─── Hedged auto read ─────────────────────────────────────────────────────────
//
// Jina answers most pages in well under a second, but a slow one used to hold
// the whole read until it answered or timed out: 21.7 s in the 2026-11-10
// latency probes, on a host that answered a direct request in about a second.
// When Jina has not answered after `hedgeMs`, the direct read starts alongside
// it. Inside the hedge window nothing changes: Jina first, direct only when
// Jina throws.
//
// Once both run, Jina's rendered page is still the better read of an HTML
// page: a direct read of a script-driven site extracts its navigation and
// little else, and the first live probe of this change showed exactly that. So
// Jina keeps `graceMs` to answer; only after that, or when Jina fails, the
// direct page is used. A direct response that is not HTML (JSON, XML, plain
// text) is the resource itself and is used as soon as it arrives. Whichever
// request loses is aborted.
export async function hedgedRead({ jina, direct, hedgeMs, graceMs = 0, signal, looksEmpty }) {
  const started = Date.now();
  const events = [];
  const aborts = { jina: new AbortController(), direct: new AbortController() };
  const scoped = tier => signal ? AbortSignal.any([signal, aborts[tier].signal]) : aborts[tier].signal;
  // A reader returns its text, or `{ text, exact }` where exact marks a non-HTML resource.
  const settle = (tier, run, since) => Promise.resolve().then(() => run(scoped(tier)))
    .then(raw => ({ tier, value: String((raw && typeof raw === 'object' ? raw.text : raw) ?? ''), exact: raw?.exact === true, latencyMs: Date.now() - since }), error => ({ tier, error, latencyMs: Date.now() - since }));
  const note = (result, extra = {}) => events.push({ tier: result.tier, latencyMs: result.latencyMs,
    ...(result.error ? { outcome: 'fail', error: result.error } : looksEmpty(result.value) ? { outcome: 'fail', reason: 'parse-empty', bytes: result.value.length } : { outcome: 'ok', bytes: result.value.length }), ...extra });
  const usable = result => !!result && !result.error && !looksEmpty(result.value);
  const jinaRun = settle('jina', jina, started);
  let timer;
  const early = await Promise.race([jinaRun, new Promise(resolve => { timer = setTimeout(() => resolve(null), hedgeMs); })]);
  clearTimeout(timer);
  if (early) {
    note(early);
    if (!early.error) return { content: early.value, method: 'jina', events };
    const fallback = await settle('direct', direct, Date.now());
    note(fallback);
    return { content: fallback.error ? '' : fallback.value, method: fallback.error ? '' : 'direct', events };
  }
  const state = { jina: null, direct: null, graceOver: graceMs <= 0 };
  const waits = {
    jina: jinaRun.then(result => { state.jina = result; }),
    direct: settle('direct', direct, Date.now()).then(result => { state.direct = result; }),
    grace: state.graceOver ? null : new Promise(resolve => { timer = setTimeout(() => { state.graceOver = true; resolve(); }, graceMs); }),
  };
  try {
    for (;;) {
      if (usable(state.jina)) {
        aborts.direct.abort();
        if (state.direct) events.push({ tier: 'direct', outcome: 'skip', reason: 'jina-preferred', latencyMs: state.direct.latencyMs });
        note(state.jina, { hedged: true });
        return { content: state.jina.value, method: 'jina', events };
      }
      if (usable(state.direct) && (state.direct.exact || state.graceOver || state.jina)) {
        aborts.jina.abort();
        // Melo gave this request up for the direct page; the trail shows it as aborted, not as a failed tier.
        if (state.jina) note(state.jina, { hedged: true }); else events.push({ tier: 'jina', outcome: 'aborted', reason: 'slow', latencyMs: Date.now() - started });
        note(state.direct, { hedged: true });
        return { content: state.direct.value, method: 'direct', events };
      }
      if (state.jina && state.direct) break;
      await Promise.race([!state.jina && waits.jina, !state.direct && waits.direct, !state.graceOver && waits.grace].filter(Boolean));
    }
  } finally { clearTimeout(timer); }
  // Neither produced a usable page: report both, and keep what the old chain kept.
  for (const result of [state.jina, state.direct].sort((left, right) => left.latencyMs - right.latencyMs)) note(result, { hedged: true });
  if (!state.jina.error) return { content: state.jina.value, method: 'jina', events };
  return { content: state.direct.error ? '' : state.direct.value, method: state.direct.error ? '' : 'direct', events };
}

// ─── Tool definition ──────────────────────────────────────────────────────────

const SIGN_IN = 'If the user can see the post when signed in, they can save the site\'s cookie under Customize → Safety → Web-fetch cookies.';
/** What happened when a post could not be read: only what was seen, so that nobody is told to sign in to a post that is gone. */
function describeSocialMiss({ reason = '', landedUrl = '' } = {}) {
  if (reason === 'sent-elsewhere') return `The site opened ${landedUrl} instead of the post. It does this for a post that was deleted, is private or is only shown to someone signed in, and sometimes to an automatic reader; which of them it is, is not known. ${SIGN_IN}`;
  if (reason === 'post-not-shown') return `The address opened, but the page never showed a post with this number: only the site's own frame. The post was deleted, is private, is only shown to someone signed in, or the site did not show it to an automatic reader; which of them it is, is not known. ${SIGN_IN}`;
  if (reason === 'no-post-in-address') return 'The address names no post: there is no video or note number in it. A link to one post is needed.';
  if (reason === 'out-of-time') return 'The page did not load in time. It may load on another try.';
  return `The page could not be opened. ${SIGN_IN}`;
}

export const fetchUrlTool = {
  id: 'fetch_url',
  name: 'Fetch URL',
  description:
    'Read what a URL holds: web pages (JavaScript-rendered ones too), documentation, articles, and linked picture, audio or video files.',
  category: 'web',
  isConcurrencySafe: true,
  requiresPermission: false,
  // The readers run side by side, then the browser tier, each for as long as the settings allow.
  timeoutFor: config => { const limits = normalizeSearchLimits(config); return limits.fetchTimeoutMs + limits.browserTimeoutMs + 5000; },
  // Self-description (tools/tool.js); see that file for the fallback tables.
  capability: 'network',
  needsWorkspace: false,
  uiModule: 'search',
  // Each result is one window of the page ending with the next offset; the
  // loop shows the model that whole window (functionCalling.modelFacingCap).
  windowedOutput: true,
  inputKeys: ['url', 'extract_mode','offset','find'],
  parametersSchema: {
    type: 'object',
    properties: {
      url: {
        type: 'string',
        description: 'The full http:// or https:// URL.',
      },
      offset: {type:'integer',minimum:0,description:'Go on reading a long page here: the returned next offset.'},
      find: {type:'string',maxLength:200,description:'Words to look for in a long page: returns the text around every place that has them.'},
      extract_mode: {
        type: 'string',
        enum: ['auto', 'jina', 'direct', 'playwright', 'cdp-chrome', 'crawl4ai', 'scrapling', 'camoufox'],
        description:
          'auto tries Jina, direct HTTP, a browser, then optional local readers. cdp-chrome uses the configured browser session; other values select a specific reader.',
        default: 'auto',
      },
      cookies: {
        type: 'string',
        description:
          'Optional Cookie header for a signed-in request, e.g. "uin=xxx; skey=yyy".',
      },
    },
    required: ['url'],
  },
  examples: [
    { url: 'https://example.com' },
    { url: 'https://docs.python.org/3/library/json.html', extract_mode: 'jina' },
  ],

  // G-2b Phase 2 (2026-05-11 lesson #5): wrap run so every return path
  // is captured into $MELO_HOME/desktop/search-trail-log/YYYY-MM-DD.jsonl
  // when env var MELO_SEARCH_TRAIL_LOG=1.  No-op by default.  See
  // docs/search-task-rfc.md §7 for the rationale (4 Codex C-rounds on
  // adapter fixtures that turned out to be hand-written guesses; we
  // need real production shape snapshots before G-2b round-5 push).
  run: wrapWithTrailLog('url-fetch', async function run({ url, extract_mode = 'auto', cookies, offset = 0, find = '' }, {
    signal,
    config, pictures, networkGuard = createNetworkGuard({ config }),
    _readPublicPost = readPublicPost, _readMediaPost = readMediaPost, _readSocialLink,
    _readExternalUrl,
    // Phase G-1a follow-up #2 (Codex 2026-05-10): test seams for the
    // remaining three internal fetchers — without these, evidenceTrail
    // regression tests can only assert source shape, not actual runtime
    // behavior on the parse-empty / throw paths Codex flagged.
    // Production callers never set these (same convention as
    // _readSocialLink / _readExternalUrl above).
    _fetchViaJina,
    _fetchDirect,
    _tryPlaywright: _tryPlaywrightOverride,
    _tryCdpChrome: _tryCdpChromeOverride,
  } = {}) {
    const behavior = captureBehavior(config);
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > 1000000) return {ok:false,error:'INVALID_OFFSET',output:'Use a returned offset from 0 to 1000000.'};
    // Ask capped readers for one character beyond this window, or they mistake their own cutoff for EOF.
    // Words are looked for in the whole page.
    const readerLimit = (find ? 1000000 : offset + searchLimits().fetchMaxChars) + 1;
    const trail = [];
    const tStart = Date.now();
    // Local aliases — when an override is supplied, all call sites in
    // run() route through the mock; otherwise they hit the real module-
    // scope implementation.  Keeping the variable name distinct (`call*`)
    // makes the seam explicit and avoids accidentally shadowing the
    // imported helper across the file.
    let callJina = typeof _fetchViaJina === 'function' ? _fetchViaJina : fetchViaJina;
    const callDirect = typeof _fetchDirect === 'function' ? _fetchDirect : (target, scopedSignal, cookie, info) => fetchDirect(target, scopedSignal, cookie, info, networkGuard);
    // Basic URL validation
    if (!url || typeof url !== 'string') {
      recordTrail(trail, 'validate', 'fail', { reason: 'invalid-url', latencyMs: 0 });
      return { ok: false, output: 'Missing or invalid url parameter.', error: 'INVALID_URL', evidenceTrail: trail };
    }
    const normalized = url.trim();
    if (!/^https?:\/\//i.test(normalized)) {
      recordTrail(trail, 'validate', 'fail', { reason: 'invalid-url', latencyMs: 0 });
      return { ok: false, output: `URL must start with http:// or https://: ${normalized}`, error: 'INVALID_URL', evidenceTrail: trail };
    }

    // Phase 6 (2026-05-05) early-route: CN/short-form social platforms
    // (Xiaohongshu, Douyin, xhslink, iesdouyin, v.douyin) bypass the
    // jina/direct/playwright chain entirely. Those endpoints serve
    // login walls, JS shells, anti-bot challenges — every hop in the
    // generic chain wastes the budget and returns shell-only HTML.
    // The dedicated socialLinkTool tries short-link resolve → yt-dlp
    // (with config.domainCookies) → rendered browser overlay-close
    // fallback → OpenGraph fallback. The user can
    // still pass extract_mode='playwright' explicitly to override
    // (escape hatch for diagnosis), but auto / direct / jina all
    // re-route here when the host matches.
    //
    // Phase 6 follow-up (Codex 🔵 P0 2026-05-05):
    //   • Honour the explicit `cookies` param — fetch_url's existing
    //     contract is "explicit cookies wins, then config.domainCookies".
    //     We now thread the explicit cookie string into a per-call config
    //     overlay so socialLinkTool's yt-dlp branch picks it up. The
    //     overlay binds to the CANONICAL host (post-short-link resolve),
    //     so a user-provided xiaohongshu.com cookie hits xhslink.com →
    //     xiaohongshu.com correctly.
    //   • Return shape: success uses `meta` (matches the legacy
    //     fetch_url contract at the bottom of run()), NOT `metadata`.
    // Codex Stage 2b round-3 闭环 (2026-05-16): explicit cdp-chrome must
    // also bypass the social-link short-circuit — user-intent override
    // beats domain-pattern routing.  Pre-fix, `extract_mode='cdp-chrome'`
    // on a twitter/reddit/小红书 URL got rerouted to social-link, the
    // CDP branch never ran, and the schema contract ("explicit modes
    // force their tier") was silently broken.
    const media=mediaLink(normalized);
    if(media && extract_mode==='auto'){
      const item=await _readMediaPost(normalized,{signal});
      if(!item)return {ok:false,error:'PUBLIC_POST_UNAVAILABLE',output:'No verifiable public content was returned for this post.'};
      const part=readPart(item.text,{offset,find},searchLimits().fetchMaxChars);
      if(!part.body)return {ok:false,error:'OFFSET_OUT_OF_RANGE',output:'The requested offset exceeds this post.'};
      const reading=item.reading==='snippet'?'snippet':part.truncated?'partial':item.reading;
      const mediaOutput='['+item.kind+'] '+part.body+part.suffix;
      return {ok:true,output:mediaOutput,meta:{url:item.url,reading,kind:item.kind,truncated:part.truncated,nextOffset:part.nextOffset,windowChars:mediaOutput.length},
        evidenceTrail:[{tier:'public-media',outcome:'ok',method:media.platform.id,reason:item.kind}]};
    }
    // A link straight to a picture, a recording or a video. Whatever cannot be read as one is tried as a page.
    if (extract_mode === 'auto' && !isSocialLinkUrl(normalized)) {
      const started = Date.now();
      const file = await readLinkedMedia(normalized, { config, guard: networkGuard, signal, seesPictures: pictures?.visible !== false }).catch(error => {
        signal?.throwIfAborted();
        recordTrail(trail, 'media-file', 'fail', { latencyMs: Date.now() - started, reason: String(error?.message || error).slice(0, 200) });
        return null;
      });
      const shown = file ? [file.picture, ...(file.pictures || [])].filter(Boolean) : [];
      if (file && (file.text || shown.length)) {
        const part = file.text ? readPart(file.text, { offset, find }, searchLimits().fetchMaxChars) : { body: 'Shown below.', suffix: '' };
        if (!part.body) return { ok: false, error: 'OFFSET_OUT_OF_RANGE', output: 'The requested offset exceeds this file.' };
        recordTrail(trail, 'media-file', 'ok', { latencyMs: Date.now() - started, method: file.kind });
        const output = `[${file.kind}] ${part.body}${part.suffix}`;
        return { ok: true, output, meta: { url: normalized, method: 'media-file', kind: file.kind, length: file.text.length, reading: part.truncated ? 'partial' : 'extracted', truncated: part.truncated,
          nextOffset: part.nextOffset, windowChars: output.length, ...(shown.length ? { modelImages: shown, imageDetail: 'high' } : {}) }, evidenceTrail: trail };
      }
    }
    if (isSocialLinkUrl(normalized) && extract_mode !== 'playwright' && extract_mode !== 'cdp-chrome') {
      const tSocial = Date.now();
      try {
        const explicitCookies = (cookies && String(cookies).trim()) || '';
        // _readSocialLink is a test seam — production callers never set
        // it. Lets unit tests inject a controlled reader so success-shape
        // assertions don't have to wrestle with the live yt-dlp binary
        // or external network. Codex Phase 6 follow-up (⚪ P2 2026-05-05).
        const reader = typeof _readSocialLink === 'function' ? _readSocialLink : readSocialLink;
        const guest = reader === readSocialLink ? await _readPublicPost(normalized,{signal}) : null;
        const socialResult = guest ? {body:guest.text,canonicalUrl:guest.url,reading:guest.reading,via:'public-post:'+guest.kind,
          evidenceTrail:[{tier:'public-page',outcome:'ok',reason:guest.kind}]} : await reader(normalized, {
          config,
          explicitCookies,
          signal,
          // Ends before this call's own time limit (timeoutFor), which would throw away what was read.
          budgetMs: Math.max(5000, searchLimits().fetchTimeoutMs + searchLimits().browserTimeoutMs - (Date.now() - tSocial)),
        });
        // Phase G-1b (2026-05-10): merge social sub-trail into our flat
        // trail with a `social-link.` tier prefix so downstream analytics
        // can distinguish where each entry originated (outer fetchUrl tier
        // vs nested socialLink sub-tier) without losing the depth info.
        // Done unconditionally — even miss/abort paths return a trail
        // worth knowing about (which sub-strategy got far enough to fail).
        if (Array.isArray(socialResult?.evidenceTrail)) {
          for (const e of socialResult.evidenceTrail) {
            trail.push({ ...e, tier: `social-link.${e.tier}` });
          }
        }
        if (socialResult?.body) {
          const body = socialResult.body;
          const part = readPart(body,{offset,find},searchLimits().fetchMaxChars);
          if(!part.body) return {ok:false,error:'OFFSET_OUT_OF_RANGE',output:'Requested offset exceeds the available page.',evidenceTrail:trail};
          const preview = socialResult.via?.startsWith('share-preview:') && !socialResult.reading;
          const reading = preview ? 'snippet' : socialResult.reading==='partial' || part.truncated || socialResult.via==='yt-dlp' || socialResult.via?.startsWith('browser:') ? 'partial' : 'extracted';
          const truncated = part.body + part.suffix + (preview?'\n[Share preview only. Open the platform detail before citing the body.]':'');
          recordTrail(trail, 'social-link', 'ok', {
            latencyMs: Date.now() - tSocial,
            method: socialResult.via,
            extra: { hasExplicitCookies: !!explicitCookies, canonicalUrl: socialResult.canonicalUrl },
          });
          return {
            ok: true,
            output: truncated,
            meta: {
              url: normalized,
              method: 'social-link',
              length: body.length, reading, truncated:part.truncated,nextOffset:part.nextOffset, windowChars: truncated.length,
              // socialResult.via lets the caller see which sub-strategy
              // succeeded — 'yt-dlp' / 'browser:*' / 'share-preview:*' — useful for
              // debugging extractor health without re-running.
              via: socialResult.via,
              canonicalUrl: socialResult.canonicalUrl,
            },
            evidenceTrail: trail,
          };
        }
        // social-link miss — fall through to a clear actionable error
        // (NOT to jina/direct/playwright, which are guaranteed to also
        // miss and would just burn the budget).
        recordTrail(trail, 'social-link', 'fail', {
          latencyMs: Date.now() - tSocial,
          reason: socialResult?.miss?.reason || 'not-read',
          extra: { hasExplicitCookies: !!explicitCookies, ...(socialResult?.miss?.landedUrl ? { landedUrl: socialResult.miss.landedUrl } : {}) },
        });
        return {
          ok: false,
          output:
            `Could not read this social-link URL: ${normalized}\n\n${describeSocialMiss(socialResult?.miss)}`,
          error: 'SOCIAL_LINK_BLOCKED',
          evidenceTrail: trail,
        };
      } catch (err) {
        debugWarn('fetch_url', `social-link extractor threw for ${normalized}:`, err?.message || err);
        recordTrail(trail, 'social-link', 'fail', {
          latencyMs: Date.now() - tSocial,
          reason: 'extractor-throw',
          extra: { errMessage: String(err?.message || err).slice(0, 200) },
        });
        return {
          ok: false,
          output: `Social-link extractor failed: ${err?.message || err}`,
          error: 'SOCIAL_LINK_FAILED',
          evidenceTrail: trail,
        };
      }
    }

    // The address itself is checked before any reader starts; the readers check every redirect.
    // An address on this network means nothing to a remote reader and is not sent to one.
    if ((await networkGuard.preflight(normalized)).local) callJina = async () => { throw new Error('A remote reader cannot open a local address'); };

    // Resolve cookies: explicit param wins, then config.domainCookies
    const cookieStr = (cookies && String(cookies).trim())
      || resolveCookiesForUrl(normalized, config);
    recordTrail(trail, 'cookie-resolve', cookieStr ? 'ok' : 'skip', {
      latencyMs: 0,
      reason: cookieStr ? undefined : 'no-cookie',
      extra: { hasExplicit: !!(cookies && String(cookies).trim()) },
    });

    let content = '';
    let method = '';

    // Helper: decide whether content is "real enough" to return without
    // escalating to the next extractor. Very short payloads from an SPA shell,
    // a JS-challenge page, or a cookie/consent wall should be treated as an
    // extractor miss, not success.
    const looksEmpty = (c) => !c || c.replace(/\s+/g, '').length < CONTENT_OK_THRESHOLD;

    // Playwright fallback helper — shared-session browser, cookies NOT applied
    // (the CLI runs its own Chromium context). We only reach this when Jina and
    // direct-fetch both failed or returned shell-only HTML.
    const tryPlaywright = async () => {
      // Phase G-1a follow-up #2: test override path — when supplied, the
      // mock entirely replaces the real CLI probe + fetch (lets tests
      // force throw or short content without depending on host CLI state).
      if (typeof _tryPlaywrightOverride === 'function') {
        return _tryPlaywrightOverride();
      }
      if (!(await isPlaywrightCliAvailable())) {
        return null;
      }
      const { content: pwContent, blocked } = await fetchPageViaPlaywright(normalized, {
        timeoutMs: searchLimits().browserTimeoutMs,
        maxChars: readerLimit,
        guard: networkGuard,
      });
      if (blocked) throw blocked;
      return pwContent || null;
    };

    // Stage 2b (2026-05-16): CDP-attach real-browser tier.  Uses the
    // user's Melo Chrome (visible window, dedicated profile, logged-in
    // cookies for sites they've signed into) instead of the headless
    // CLI Chromium that tryPlaywright uses.  Wins on anti-bot SPAs +
    // auth-walled content where Playwright tier returns shells.
    //
    // Auto path: called only when MELO_CDP_ENABLED=1 (opt-in until we've
    // collected enough trail data to know when it's worth the launch
    // latency).  Explicit extract_mode='cdp-chrome' always uses this
    // regardless of env, so the agent can force it per-call.
    const tryCdpChrome = async () => {
      if (typeof _tryCdpChromeOverride === 'function') {
        return _tryCdpChromeOverride();
      }
      return await withMeloChrome(async (browser) => {
        // Codex Stage 2b round-2 闭环 (2026-05-16): MUST reuse the
        // CDP-attached browser's default persistent context, NOT call
        // browser.newContext().  newContext() creates an isolated profile
        // with no cookies / localStorage / login state — that defeats
        // the entire point of CDP attach (the user's real Chrome session,
        // logged in to GitHub / Twitter / Notion etc., is invisible to
        // an isolated context).  contexts()[0] is the default persistent
        // context that connectOverCDP gives us; it sees everything the
        // user's Melo Chrome profile sees.
        const contexts = typeof browser.contexts === 'function' ? browser.contexts() : [];
        const context = (Array.isArray(contexts) && contexts[0])
          ? contexts[0]
          : await browser.newContext(); // defensive fallback — shouldn't fire with CDP attach
        const page = await context.newPage();
        try {
          // Codex Stage 2b round-3 闭环 (2026-05-16): `networkidle` is
          // unreachable on most modern sites (Twitter / Slack / Discord
          // / anything with long-polling, WebSockets, or background
          // telemetry).  The pre-fix would 20s-timeout on those, making
          // cdp-chrome unusable for the very sites it's most useful for.
          // domcontentloaded + a short stability wait is the industry-
          // standard recipe for "page is interactive enough to extract"
          // without waiting for never-arriving network silence.
          const guarded = await guardPage(page, networkGuard);
          await guarded.goto(normalized, {
            waitUntil: 'domcontentloaded',
            timeout: searchLimits().browserTimeoutMs,
          });
          // Give SPAs ~1.5s to finish first-paint / hydration after DOM
          // ready before reading innerText.  Capped — don't let a
          // long-polling page hold us hostage past this window.
          try {
            await page.waitForLoadState('load', { timeout: 3000 });
          } catch { /* load may never fire on streamy pages — fine */ }
          await new Promise(r => setTimeout(r, 1500));
          await guarded.assertAllowed();
          const text = await page.evaluate(() => document?.body?.innerText || '');
          return String(text || '').trim() || null;
        } finally {
          // Close ONLY the page we opened.  The shared persistent
          // context stays alive — closing it would destroy the user's
          // login state, defeating the whole CDP-attach value
          // proposition.  Browser handle close (CDP detach) is handled
          // by withMeloChrome's finally.
          try { await page.close(); } catch { /* best-effort */ }
        }
      }, { signal });
    };

    const tryExternalReaders = async (preferred = ['crawl4ai', 'scrapling', 'camoufox']) => {
      const reader = typeof _readExternalUrl === 'function'
        ? _readExternalUrl
        : readUrlWithExternalReaders;
      return reader(normalized, {
        preferred,
        signal,
        config,
        cookies: cookieStr,
        maxChars: readerLimit,
        timeoutMs: searchLimits().browserTimeoutMs,
        guard: networkGuard,
      });
    };

    // Phase G-1a follow-up #1 (Codex pre-pp B 2026-05-10): track which tier
    // was about to throw so the outer catch records the right tier instead
    // of `unknown`.  Each forced branch sets pendingTier + pendingTierStart
    // before the await; the outer catch reads them for the trail entry.
    let pendingTier = null;
    let pendingTierStart = 0;
    try {
      if (extract_mode === 'direct') {
        pendingTier = cookieStr ? 'direct+cookie' : 'direct';
        pendingTierStart = Date.now();
        content = await callDirect(normalized, signal, cookieStr);
        method = pendingTier;
        recordTrail(trail, method, 'ok', { latencyMs: Date.now() - pendingTierStart, extra: { extractMode: 'direct', bytes: content.length } });
        pendingTier = null;
      } else if (extract_mode === 'jina') {
        // Jina doesn't forward our cookies — fall through to direct for authenticated URLs
        if (cookieStr) {
          pendingTier = 'direct+cookie';
          pendingTierStart = Date.now();
          content = await callDirect(normalized, signal, cookieStr);
          method = 'direct+cookie';
          recordTrail(trail, 'direct+cookie', 'ok', { latencyMs: Date.now() - pendingTierStart, extra: { extractMode: 'jina-with-cookie', bytes: content.length } });
          pendingTier = null;
        } else {
          pendingTier = 'jina';
          pendingTierStart = Date.now();
          content = await callJina(normalized, signal);
          method = 'jina';
          recordTrail(trail, 'jina', 'ok', { latencyMs: Date.now() - pendingTierStart, extra: { extractMode: 'jina', bytes: content.length } });
          pendingTier = null;
        }
      } else if (extract_mode === 'playwright') {
        pendingTier = 'playwright';
        pendingTierStart = Date.now();
        const pwContent = await tryPlaywright();
        if (!pwContent) {
          recordTrail(trail, 'playwright', 'fail', { latencyMs: Date.now() - pendingTierStart, reason: 'no-content', extra: { extractMode: 'playwright' } });
          pendingTier = null;
          return {
            ok: false,
            output: `Playwright extraction returned no content for "${normalized}".`,
            error: 'NO_CONTENT',
            evidenceTrail: trail,
          };
        }
        content = pwContent;
        method = 'playwright';
        recordTrail(trail, 'playwright', 'ok', { latencyMs: Date.now() - pendingTierStart, extra: { extractMode: 'playwright', bytes: content.length } });
        pendingTier = null;
      } else if (extract_mode === 'cdp-chrome') {
        // Codex Stage 2b round-4 闭环 (2026-05-16): env gate is mandatory
        // for BOTH auto and explicit paths — explicit is the AGENT'S
        // choice (via schema enum), not the user's.  Allowing explicit to
        // bypass MELO_CDP_ENABLED would let the agent unilaterally read
        // the user's logged-in Chrome session without consent.  The env
        // flag IS the user's consent gate (set via launchctl setenv /
        // LaunchAgent / shell export).
        if (behavior.MELO_CDP_ENABLED !== '1') {
          recordTrail(trail, 'cdp-chrome', 'skip', {
            reason: 'cdp-disabled',
            extra: { extractMode: 'cdp-chrome' },
          });
          return {
            ok: false,
            output: `cdp-chrome extraction requires MELO_CDP_ENABLED=1 (user-set env flag — see docs for how to enable).`,
            error: 'FETCH_FAILED',
            evidenceTrail: trail,
          };
        }
        pendingTier = 'cdp-chrome';
        pendingTierStart = Date.now();
        let cdpContent;
        try {
          cdpContent = await tryCdpChrome();
        } catch (err) {
          if (isAddressError(err)) throw err;
          recordTrail(trail, 'cdp-chrome', 'fail', {
            latencyMs: Date.now() - pendingTierStart,
            reason: classifyFetchError(err),
            extra: { extractMode: 'cdp-chrome' },
          });
          pendingTier = null;
          return {
            ok: false,
            output: `cdp-chrome extraction failed for "${normalized}": ${err?.message || err}`,
            error: 'FETCH_FAILED',
            evidenceTrail: trail,
          };
        }
        if (!cdpContent) {
          recordTrail(trail, 'cdp-chrome', 'fail', { latencyMs: Date.now() - pendingTierStart, reason: 'no-content', extra: { extractMode: 'cdp-chrome' } });
          pendingTier = null;
          return {
            ok: false,
            output: `cdp-chrome extraction returned no content for "${normalized}".`,
            error: 'NO_CONTENT',
            evidenceTrail: trail,
          };
        }
        content = cdpContent;
        method = 'cdp-chrome';
        recordTrail(trail, 'cdp-chrome', 'ok', { latencyMs: Date.now() - pendingTierStart, extra: { extractMode: 'cdp-chrome', bytes: content.length } });
        pendingTier = null;
      } else if (['crawl4ai', 'scrapling', 'camoufox'].includes(extract_mode)) {
        pendingTier = 'external-reader';
        pendingTierStart = Date.now();
        const external = await tryExternalReaders([extract_mode]);
        if (!external?.content) {
          recordTrail(trail, 'external-reader', 'fail', { latencyMs: Date.now() - pendingTierStart, reason: 'cli-missing-or-no-content', method: extract_mode });
          pendingTier = null;
          return {
            ok: false,
            output: `${extract_mode} extraction returned no content for "${normalized}". Make sure the local CLI/package is installed.`,
            error: 'NO_CONTENT',
            evidenceTrail: trail,
          };
        }
        content = external.content;
        method = external.method || extract_mode;
        recordTrail(trail, 'external-reader', 'ok', { latencyMs: Date.now() - pendingTierStart, method: external.method || extract_mode, extra: { bytes: content.length } });
        pendingTier = null;
      } else {
        // auto: cookies present → direct first; otherwise Jina first.
        // Final escalation tier: Playwright (real browser) for SPA / JS-heavy
        // pages that return empty shells via both HTTP-level fetchers. If that
        // still misses, try optional local extraction CLIs (Crawl4AI,
        // Scrapling, Camoufox) without making them hard dependencies.
        // Phase G-1a follow-up #2 (Codex post-push B 2026-05-10): record
        // ok ONLY when the returned content passes the looksEmpty gate;
        // short content (parse-empty) gets recorded as fail so escalation
        // up to playwright/external is reflected in the trail as
        // "jina.fail parse-empty → playwright.ok" rather than the misleading
        // "jina.ok → playwright.ok".
        const tierOutcome = (c) => looksEmpty(c)
          ? { outcome: 'fail', reason: 'parse-empty' }
          : { outcome: 'ok' };
        if (cookieStr) {
          const tDc = Date.now();
          try {
            content = await callDirect(normalized, signal, cookieStr);
            method = 'direct+cookie';
            const r = tierOutcome(content);
            recordTrail(trail, 'direct+cookie', r.outcome, { latencyMs: Date.now() - tDc, reason: r.reason, extra: { bytes: content.length } });
          } catch (err) {
            if (isAddressError(err)) throw err;
            debugWarn('fetch_url', `direct+cookie failed, falling back to Jina for ${normalized}:`, err?.message || err);
            recordTrail(trail, 'direct+cookie', 'fail', { latencyMs: Date.now() - tDc, reason: classifyFetchError(err) });
            const tJ = Date.now();
            content = await callJina(normalized, signal);
            method = 'jina';
            const r = tierOutcome(content);
            recordTrail(trail, 'jina', r.outcome, { latencyMs: Date.now() - tJ, reason: r.reason, extra: { bytes: content.length } });
          }
        } else {
          const read = await hedgedRead({ jina: scopedSignal => callJina(normalized, scopedSignal),
            direct: async scopedSignal => { const info = {}; const text = await callDirect(normalized, scopedSignal, '', info); return { text, exact: info.html === false }; },
            hedgeMs: searchLimits().fetchHedgeMs, graceMs: searchLimits().fetchHedgeGraceMs, signal, looksEmpty });
          content = read.content;
          method = read.method;
          // The remote reader may still have the page. Without it, the user decides about the address.
          const refused = looksEmpty(content) && read.events.find(event => isAddressError(event.error));
          if (refused) throw refused.error;
          for (const event of read.events) {
            if (event.error) debugWarn('fetch_url', `${event.tier} failed for ${normalized}:`, event.error?.message || event.error);
            recordTrail(trail, event.tier, event.outcome, { latencyMs: event.latencyMs, reason: event.error ? classifyFetchError(event.error) : event.reason,
              extra: { ...(event.bytes !== undefined ? { bytes: event.bytes } : {}), ...(event.hedged ? { hedged: true } : {}) } });
          }
        }

        // Stage 2b (2026-05-16): CDP-chrome escalation — gated by env.
        // When MELO_CDP_ENABLED=1, attach to the user's logged-in Melo
        // Chrome BEFORE falling back to headless playwright.  CDP wins
        // on anti-bot SPAs + auth-walled content; if it fails (Chrome
        // not installed, launch timeout, etc) we still fall through to
        // playwright so the chain doesn't regress on env-on hosts where
        // Chrome happens to be down.  Skipped entirely when env not set,
        // preserving pre-Stage-2b behavior bit-for-bit.
        if (looksEmpty(content) && behavior.MELO_CDP_ENABLED === '1') {
          const tCdp = Date.now();
          try {
            const cdpContent = await tryCdpChrome();
            if (cdpContent && !looksEmpty(cdpContent)) {
              content = cdpContent;
              method = method ? `${method}→cdp-chrome` : 'cdp-chrome';
              recordTrail(trail, 'cdp-chrome', 'ok', { latencyMs: Date.now() - tCdp, extra: { escalation: true, bytes: content.length } });
            } else {
              recordTrail(trail, 'cdp-chrome', 'fail', { latencyMs: Date.now() - tCdp, reason: cdpContent ? 'parse-empty' : 'no-content' });
            }
          } catch (err) {
            if (isAddressError(err)) throw err;
            debugWarn('fetch_url', `cdp-chrome escalation failed for ${normalized}:`, err?.message || err);
            recordTrail(trail, 'cdp-chrome', 'fail', { latencyMs: Date.now() - tCdp, reason: classifyFetchError(err) });
          }
        }

        // 3rd-layer escalation: if neither HTTP-level extractor produced usable
        // content, try a real browser. This is slow (~5-15s) but catches sites
        // that render everything client-side.
        if (looksEmpty(content)) {
          const tPw = Date.now();
          try {
            const pwContent = await tryPlaywright();
            if (pwContent && !looksEmpty(pwContent)) {
              content = pwContent;
              method = method ? `${method}→playwright` : 'playwright';
              recordTrail(trail, 'playwright', 'ok', { latencyMs: Date.now() - tPw, extra: { escalation: true, bytes: content.length } });
            } else {
              recordTrail(trail, 'playwright', 'fail', { latencyMs: Date.now() - tPw, reason: pwContent ? 'parse-empty' : 'cli-missing-or-no-content' });
            }
          } catch (err) {
            if (isAddressError(err)) throw err;
            debugWarn('fetch_url', `Playwright escalation failed for ${normalized}:`, err?.message || err);
            recordTrail(trail, 'playwright', 'fail', { latencyMs: Date.now() - tPw, reason: classifyFetchError(err) });
          }
        }

        if (looksEmpty(content)) {
          const tEx = Date.now();
          try {
            const external = await tryExternalReaders();
            if (external?.content && !looksEmpty(external.content)) {
              content = external.content;
              method = method ? `${method}→${external.method}` : external.method;
              recordTrail(trail, 'external-reader', 'ok', { latencyMs: Date.now() - tEx, method: external.method, extra: { escalation: true, bytes: content.length } });
            } else {
              recordTrail(trail, 'external-reader', 'fail', { latencyMs: Date.now() - tEx, reason: 'no-content' });
            }
          } catch (err) {
            debugWarn('fetch_url', `external readers failed for ${normalized}:`, err?.message || err);
            recordTrail(trail, 'external-reader', 'fail', { latencyMs: Date.now() - tEx, reason: classifyFetchError(err) });
          }
        }
      }
    } catch (err) {
      if (isAddressError(err)) throw err;
      // Phase G-1a follow-up #1: tier resolution priority — pendingTier
      // (set by forced branches just before the await that may throw),
      // then `method` (set after a forced branch successfully returned but
      // a downstream operation threw, which today shouldn't happen but
      // keep as a safety net), then 'unknown' (truly unrecoverable).
      const failTier = pendingTier || method || 'unknown';
      const failStart = pendingTier ? pendingTierStart : tStart;
      recordTrail(trail, failTier, 'fail', { latencyMs: Date.now() - failStart, reason: classifyFetchError(err) });
      return {
        ok: false,
        output: `Failed to fetch "${normalized}": ${err.message}`,
        error: err.message,
        evidenceTrail: trail,
      };
    }

    if (!content.trim()) {
      recordTrail(trail, 'validate', 'fail', { latencyMs: 0, reason: 'no-content-after-fallbacks' });
      return { ok: false, output: `No readable content found at "${normalized}".`, error: 'NO_CONTENT', evidenceTrail: trail };
    }

    // Truncate
    const part=readPart(content,{offset,find},searchLimits().fetchMaxChars);
    if(!part.body) return {ok:false,error:'OFFSET_OUT_OF_RANGE',output:'Requested offset exceeds the available page.',evidenceTrail:trail};
    const truncated=part.body+part.suffix;
    const output = `${truncated}\n\n[source: ${normalized}] [via: ${method}]`;

    return { ok: true, output, meta: { url: normalized, method, length: content.length, truncated:part.truncated,nextOffset:part.nextOffset,reading:part.truncated?"partial":"extracted", windowChars: output.length }, evidenceTrail: trail };
  }),
};

// ─── Phase G-1a (2026-05-10): error classifier for evidenceTrail.reason ────
//
// Maps raw error messages thrown by fetchDirect / fetchViaJina /
// playwrightFetcher / externalReaders into short, grep-able reason codes.
// Keep the vocabulary small — analytics are easier with 5 buckets than
// 500 unique error.message strings.  Unknown errors fall back to 'error'
// so the trail still records "something went wrong" without losing the
// original message (the debugWarn line above keeps the verbatim text in
// stderr for debugging).
function classifyFetchError(err) {
  const msg = String(err?.message || err || '').toLowerCase();
  if (!msg) return 'error';
  if (msg.includes('abort')) return 'aborted';
  if (msg.includes('timeout') || msg.includes('timed out')) return 'timeout';
  if (msg.includes('socket') || msg.includes('econnreset') || msg.includes('econnrefused')) return 'network';
  if (msg.includes('certificate') || msg.includes('ssl')) return 'tls';
  if (/\b4\d\d\b/.test(msg)) return '4xx';
  if (/\b5\d\d\b/.test(msg)) return '5xx';
  if (msg.includes('parse') || msg.includes('readability')) return 'parse-error';
  return 'error';
}

const readPage = fetchUrlTool.run;
fetchUrlTool.run = scopedSearchRun((args, options = {}) =>
  withNetworkAccess('fetch_url', options, networkGuard => readPage(args, { ...options, networkGuard })));
