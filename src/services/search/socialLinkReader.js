// socialLinkTool.js — Phase 6 (2026-05-05).
//
// Read pipeline for CN/short-form social platforms (Xiaohongshu, Douyin,
// xhslink, iesdouyin, v.douyin). The user pasted a link → fetch_url
// noticed it's a social-link host → routes here BEFORE attempting
// jina/direct/playwright (all of which fail on these heavy-anti-bot
// JS-shell pages).
//
// Order of attempts:
//   1. Short-link resolution: HEAD-follow xhslink.com / v.douyin.com
//      to the canonical post URL. Both shorteners 301/302 to the real
//      page; the canonical URL is what yt-dlp's extractors expect.
//   2. yt-dlp metadata: same path the chat extraction pipeline uses
//      via youtubeExtractor.fetchPlatformMetadataViaYtdlp. Pulls
//      title, uploader, description, view/like counts, subtitles
//      (when available). Honours config.domainCookies for
//      authenticated reads.
//   3. Browser-rendered fallback: real Playwright page, close login /
//      app-prompt overlays, then extract visible text and video element
//      metadata. This catches Douyin/XHS pages where content is present
//      after clicking the modal X.
//   4. Optional external readers: Camoufox / Crawl4AI / Scrapling if
//      installed locally. These are not hard dependencies.
//   5. Share-preview unfurl fallback: fetch the page with chat-app /
//      crawler / mobile WebView user agents, then parse OpenGraph,
//      Twitter Card, JSON-LD, and common SSR JSON string fields. This
//      mirrors the "I pasted it into Telegram/WeChat and got a useful
//      preview" path, but it must NOT mask deeper results.
//
// What this module does NOT do:
//   • Cookie-aware Playwright session — the daemon's persistent
//     context doesn't expose a `cookies` API today. Cookies still go
//     to yt-dlp through config.domainCookies / explicitCookies.
//   • Async over-budget extraction (return optimistic + post-back) —
//     the budget refactor is structural and tracked as Phase 7.
//
// Returns a string body suitable for fetch_url's contract, or null
// when every attempt failed.

import { fetchPlatformMetadataViaYtdlp } from '../../media/extractors/youtubeExtractor.js';
import { readUrlWithExternalReaders } from '../../web/externalReaders.js';
import mediaEndpoints from '../../shared/publicMediaEndpoints.json' with { type: 'json' };
import { postIdOf, postPageScript, stillAsked, xiaohongshuPost } from './socialPost.js';

export { postIdOf as extractSocialItemId };

// ─── Phase G-1b (2026-05-10): evidenceTrail collection for social-link ────
//
// Mirrors the recordTrail/EvidenceTrailEntry contract from fetchUrlTool
// (see docs/search-system-roadmap.md §#1).  readSocialLink() now returns
// `{ ..., evidenceTrail: [{tier, outcome, latencyMs, reason?, method?, extra?}] }`
// even on success/null paths.  fetchUrlTool merges these sub-entries into
// its own trail with a `social-link.` prefix on the tier name to keep the
// flat trail shape from G-1a while still distinguishing where each entry
// originated from.
//
// Sub-tiers we record:
//   • short-link-resolve (xhslink/v.douyin → canonical URL HEAD-follow)
//   • yt-dlp             (deep metadata via youtubeExtractor)
//   • share-preview      (OG/JSON-LD/SSR cards)
//   • browser            (Playwright headless + overlay-close)
//   • external-reader    (camoufox/crawl4ai/scrapling)
// Outcome 'skip' covers the `if (signal?.aborted) return` early-bail
// branches so consumers can tell "we didn't try X" from "X failed".
// Phase G-1b follow-up #1 (Codex C 闭环 2026-05-10): mid-loop abort
// helper.  Multi-candidate loops in share-preview/browser/external-reader
// previously did a bare `if (signal?.aborted) return null;` which broke
// the G-1b contract that every social-link return carries an
// evidenceTrail.  This helper records the current tier as fail
// reason=aborted-mid-loop AND the remaining (untried) tiers as skip
// reason=aborted-by-prev-tier, so the trail is always shape-stable
// (5 entries when we reach this layer or later) and analytics scripts
// can tell "we got to share-preview and were killed" from "we never
// tried browser".  User-decided contract on 2026-05-10:
//   • current tier → fail (it WAS running when abort hit)
//   • untried tiers → skip (we never started them)
//   • aborted marker { body:'', via:'aborted', evidenceTrail, aborted:true }
function bailAbortedSocial(trail, currentTier, remainingTiers, canonical) {
  recordSocialTrail(trail, currentTier, 'fail', { reason: 'aborted-mid-loop' });
  for (const t of (remainingTiers || [])) {
    recordSocialTrail(trail, t, 'skip', { reason: 'aborted-by-prev-tier' });
  }
  return { body: '', via: 'aborted', canonicalUrl: canonical, evidenceTrail: trail, aborted: true };
}

function recordSocialTrail(trail, tier, outcome, opts = {}) {
  if (!Array.isArray(trail)) return;
  const entry = { tier, outcome, latencyMs: Math.max(0, Number(opts.latencyMs) || 0) };
  if (opts.reason) entry.reason = opts.reason;
  if (opts.method) entry.method = opts.method;
  // `extra` (not `metadata`) — same convention as fetchUrlTool to avoid
  // grep collision with the legacy social-link `meta:` return field.
  if (opts.extra && Object.keys(opts.extra).length) entry.extra = opts.extra;
  trail.push(entry);
}

// Browser-shaped UA — Douyin / Xiaohongshu CDNs reject node fetch's
// default UA with 403. Used for both the short-link resolve and the
// share-preview fallback GET.
const BROWSER_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

const MOBILE_SAFARI_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 ' +
  '(KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';

const UNFURL_FETCH_TIMEOUT_MS = 4500;
const UNFURL_FETCH_MAX_BYTES = 300_000;
const BROWSER_FETCH_TIMEOUT_MS = 12_000;
// The script in the page waits for the post itself (postPageScript); this is above its longest wait.
const POST_PAGE_TIMEOUT_MS = 20_000;
const BROWSER_FETCH_MAX_TEXT = 12_000;
const DEEP_SOCIAL_PREVIEW_SCORE = 38;

const UNFURL_PROFILES = Object.freeze([
  {
    name: 'telegram',
    headers: {
      'User-Agent': 'TelegramBot (like TwitterBot)',
      Accept: 'text/html,application/xhtml+xml',
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.6',
    },
  },
  {
    name: 'wechat',
    headers: {
      'User-Agent': `${MOBILE_SAFARI_UA} MicroMessenger/8.0.47`,
      Accept: 'text/html,application/xhtml+xml',
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.6',
    },
  },
  {
    name: 'mobile',
    headers: {
      'User-Agent': MOBILE_SAFARI_UA,
      Accept: 'text/html,application/xhtml+xml',
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.6',
    },
  },
  {
    name: 'twitterbot',
    headers: {
      'User-Agent': 'Twitterbot/1.0',
      Accept: 'text/html,application/xhtml+xml',
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.6',
    },
  },
]);

/**
 * Cheap HTTP GET that returns the body (truncated) and the address it came
 * from in the end. Returns null
 * on any failure. Used by the share-preview fallback path — a plain text
 * fetch is enough because we only parse meta tags out of the head.
 */
async function fetchHtmlBody(
  url,
  {
    signal,
    maxBytes = UNFURL_FETCH_MAX_BYTES,
    timeoutMs = UNFURL_FETCH_TIMEOUT_MS,
    headers = {},
  } = {},
) {
  if (signal?.aborted) return null;
  const ac = new AbortController();
  const onAbort = () => ac.abort();
  signal?.addEventListener?.('abort', onAbort, { once: true });
  const t = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: ac.signal,
      headers: {
        'User-Agent': BROWSER_UA,
        Accept: 'text/html,application/xhtml+xml',
        ...headers,
      },
      redirect: 'follow',
    });
    if (!res.ok) return null;
    const text = await res.text();
    return typeof text === 'string' ? { html: text.slice(0, maxBytes), url: res.url || url } : null;
  } catch {
    return null;
  } finally {
    clearTimeout(t);
    signal?.removeEventListener?.('abort', onAbort);
  }
}

const SHORT_LINK_HOSTS = new Set(['xhslink.com', 'xhslink.cn', 'v.douyin.com']);

/**
 * Canonical list of social-platform host suffixes the early-route
 * covers. Exported so `web_search`'s content-fetch blocklist can use
 * the SAME matcher — Codex review (Phase 6 🔵 P1 2026-05-05) caught
 * that web_search was using exact-match against `'douyin.com'` while
 * isSocialLinkUrl was suffix-matching `m.douyin.com` / `m.xiaohongshu.com`,
 * leaving search hitting mobile sub-hosts that fetch_url already routes
 * around. Sharing the matcher closes the gap.
 */
export const SOCIAL_HOST_SUFFIXES = Object.freeze([
  'douyin.com', 'v.douyin.com', 'iesdouyin.com',
  'xiaohongshu.com', 'xhslink.com', 'xhslink.cn', 'rednote.com',
]);

function pathnameOf(url) {
  try { return new URL(url).pathname; } catch { return ''; }
}

function hostnameOf(url) {
  try {
    const u = new URL(url);
    return u.hostname.replace(/^www\./, '').toLowerCase();
  } catch {
    return '';
  }
}

/**
 * Returns true when `host` is any of `suffixes` or a sub-host of one.
 * Exported so callers (web_search blocklist) get the same matching
 * semantics. Empty / missing host returns false; never throws.
 */
export function hostMatchesAnySuffix(host, suffixes) {
  if (!host || typeof host !== 'string') return false;
  for (const suffix of suffixes) {
    if (host === suffix || host.endsWith(`.${suffix}`)) return true;
  }
  return false;
}

/**
 * True for any URL that should bypass jina/direct/Playwright in fetch_url
 * and instead route through this module's social-link reader.
 */
export function isSocialLinkUrl(url) {
  return hostMatchesAnySuffix(hostnameOf(url), SOCIAL_HOST_SUFFIXES);
}

/**
 * Resolve a short link by following redirects until landing on the
 * canonical URL. Returns the resolved URL or the original if not a
 * known shortener / no redirect.
 *
 * Uses a HEAD request first; some servers reject HEAD with 405, so we
 * fall back to GET with manual redirect tracking. Cap at 5 hops to
 * avoid infinite-redirect tarpits.
 *
 * Codex Phase 6 follow-up (🟡 P1 2026-05-05): bail immediately when
 * signal is already aborted — otherwise we'd start the HEAD/GET
 * round-trips for a request the host has already given up on (the
 * outer 14s budget is already spent). The same gate runs at every
 * stage of readSocialLink below.
 */
export async function resolveShortLink(url, { signal, timeoutMs = 5000 } = {}) {
  if (signal?.aborted) return url;
  const host = hostnameOf(url);
  if (!SHORT_LINK_HOSTS.has(host)) return url;

  let current = url;
  for (let hop = 0; hop < 5; hop++) {
    if (signal?.aborted) break; // re-check between hops
    const ac = new AbortController();
    const onAbort = () => ac.abort();
    signal?.addEventListener?.('abort', onAbort, { once: true });
    const t = setTimeout(() => ac.abort(), timeoutMs);
    let next = null;
    try {
      const res = await fetch(current, {
        method: 'HEAD',
        redirect: 'manual',
        signal: ac.signal,
      });
      const loc = res.headers.get('location');
      if (res.status >= 300 && res.status < 400 && loc) {
        next = new URL(loc, current).toString();
      }
    } catch {
      // HEAD may be rejected by anti-bot. Fall through to the GET retry below.
    } finally {
      clearTimeout(t);
      signal?.removeEventListener?.('abort', onAbort);
    }
    if (!next) {
      // GET fallback — same redirect handling, in case HEAD was 405/blocked.
      const ac2 = new AbortController();
      const onAbort2 = () => ac2.abort();
      signal?.addEventListener?.('abort', onAbort2, { once: true });
      const t2 = setTimeout(() => ac2.abort(), timeoutMs);
      try {
        const res = await fetch(current, {
          method: 'GET',
          redirect: 'manual',
          signal: ac2.signal,
          headers: {
            // A real-browser UA is required by Douyin's CDN; default
            // node fetch UA is rejected with 403.
            'User-Agent':
              'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36 ' +
              '(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
          },
        });
        const loc = res.headers.get('location');
        if (res.status >= 300 && res.status < 400 && loc) {
          next = new URL(loc, current).toString();
        }
      } catch {
        next = null;
      } finally {
        clearTimeout(t2);
        signal?.removeEventListener?.('abort', onAbort2);
      }
    }
    if (!next || next === current) break;
    current = next;
    // If we've left the shortener domain, stop walking — we have the
    // canonical URL.
    const nextHost = hostnameOf(current);
    if (!SHORT_LINK_HOSTS.has(nextHost)) break;
  }
  return current;
}

function decodeHtmlEntities(value = '') {
  return String(value || '')
    .replace(/&quot;/g, '"')
    .replace(/&#34;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : '';
    })
    .replace(/&#(\d+);/g, (_, raw) => {
      const code = Number.parseInt(raw, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : '';
    })
    .replace(/\s+/g, ' ')
    .trim();
}

function stripTags(value = '') {
  return decodeHtmlEntities(String(value || '').replace(/<[^>]+>/g, ' '));
}

function parseHtmlAttrs(attrs = '') {
  const result = {};
  const attrRe = /([:\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  for (const match of attrs.matchAll(attrRe)) {
    result[String(match[1] || '').toLowerCase()] = decodeHtmlEntities(match[2] ?? match[3] ?? '');
  }
  return result;
}

function assignIfUseful(target, key, value, maxChars = 5000) {
  const text = decodeHtmlEntities(value || '').slice(0, maxChars).trim();
  if (!text || target[key]) return;
  target[key] = text;
}

/**
 * Parse a small set of OpenGraph / Twitter-Card / standard meta tags
 * out of a raw HTML body. Returns a {title, description, image, siteName}
 * dict; missing fields stay undefined. Cheap regex parser — no full
 * HTML parse, no DOM walk.
 */
export function parseOpenGraph(html) {
  if (typeof html !== 'string' || !html) return {};
  const result = {};
  const metaRe = /<meta\s+([^>]+?)\/?>/gi;
  for (const m of html.matchAll(metaRe)) {
    const attrs = parseHtmlAttrs(m[1]);
    const key = String(attrs.property || attrs.name || '').toLowerCase();
    const value = attrs.content || '';
    if (!key || !value) continue;
    if (key === 'og:title' || key === 'twitter:title' || key === 'title') {
      assignIfUseful(result, 'title', value, 300);
    } else if (key === 'og:description' || key === 'twitter:description' || key === 'description') {
      assignIfUseful(result, 'description', value, 5000);
    } else if (key === 'og:image' || key === 'twitter:image') {
      assignIfUseful(result, 'image', value, 1000);
    } else if (key === 'og:site_name') {
      assignIfUseful(result, 'siteName', value, 300);
    }
  }
  // Title element fallback when meta tags are missing.
  if (!result.title) {
    const titleMatch = html.match(/<title>([^<]+)<\/title>/i);
    if (titleMatch) assignIfUseful(result, 'title', titleMatch[1], 300);
  }
  return result;
}

function parseJsonMaybe(value) {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function walkJson(value, visitor, depth = 0) {
  if (depth > 8 || value == null) return;
  if (Array.isArray(value)) {
    for (const item of value) walkJson(item, visitor, depth + 1);
    return;
  }
  if (typeof value !== 'object') return;
  visitor(value);
  for (const child of Object.values(value)) walkJson(child, visitor, depth + 1);
}

function extractJsonLdPreview(html) {
  const preview = {};
  const scriptRe = /<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  for (const match of html.matchAll(scriptRe)) {
    const parsed = parseJsonMaybe(stripTags(match[1]));
    if (!parsed) continue;
    walkJson(parsed, node => {
      assignIfUseful(preview, 'title', node.headline || node.name, 300);
      assignIfUseful(preview, 'description', node.description, 5000);
      assignIfUseful(preview, 'body', node.articleBody || node.text, 8000);
      const author = Array.isArray(node.author) ? node.author[0] : node.author;
      if (author && typeof author === 'object') assignIfUseful(preview, 'author', author.name, 300);
      if (typeof author === 'string') assignIfUseful(preview, 'author', author, 300);
      const image = Array.isArray(node.image) ? node.image[0] : node.image;
      if (typeof image === 'string') assignIfUseful(preview, 'image', image, 1000);
      if (image && typeof image === 'object') assignIfUseful(preview, 'image', image.url, 1000);
    });
  }
  return preview;
}

function looksLikeBoilerplate(text = '') {
  const normalized = String(text || '').trim();
  if (normalized.length < 2) return true;
  if (/^https?:\/\//i.test(normalized)) return true;
  if (/^(小红书|抖音|TikTok|RedNote|Xiaohongshu|Douyin)\s*[-_|]?\s*$/i.test(normalized)) return true;
  if (/^(打开看看|复制链接|阅读全文|立即打开|登录后查看更多|请升级|安全验证)$/i.test(normalized)) return true;
  return false;
}

function extractBalancedJsonObject(text = '', startIndex = -1) {
  if (startIndex < 0 || text[startIndex] !== '{') return '';
  let depth = 0;
  let inString = false;
  let quote = '';
  let escaped = false;

  for (let index = startIndex; index < text.length; index += 1) {
    const ch = text[index];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === quote) {
        inString = false;
        quote = '';
      }
      continue;
    }

    if (ch === '"' || ch === "'") {
      inString = true;
      quote = ch;
      continue;
    }
    if (ch === '{') depth += 1;
    if (ch === '}') {
      depth -= 1;
      if (depth === 0) return text.slice(startIndex, index + 1);
    }
  }
  return '';
}

function parseAssignedJsonObject(script = '', assignmentName = '') {
  const index = script.indexOf(assignmentName);
  if (index < 0) return null;
  const equalsIndex = script.indexOf('=', index + assignmentName.length);
  if (equalsIndex < 0) return null;
  const braceIndex = script.indexOf('{', equalsIndex);
  const raw = extractBalancedJsonObject(script, braceIndex);
  return raw ? parseJsonMaybe(raw) : null;
}

function firstUsefulString(...values) {
  for (const value of values.flat(Infinity)) {
    const text = stripTags(value || '');
    if (text && !looksLikeBoilerplate(text)) return text;
  }
  return '';
}

function firstUrlString(...values) {
  for (const value of values.flat(Infinity)) {
    const text = decodeHtmlEntities(value || '').trim();
    if (/^(https?:\/\/|data:)/i.test(text)) return text;
  }
  return '';
}

function compactCount(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return '';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 10_000) return `${(n / 10_000).toFixed(1)}万`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}

function durationSeconds(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return null;
  return n > 1000 ? Math.round(n / 1000) : Math.round(n);
}

function findDouyinItem(data, id) {
  let found = null;
  walkJson(data, node => {
    if (!found && String(node.aweme_id || node.awemeId || '') === id && (node.desc || node.video || node.author)) found = node;
  });
  return found;
}

function buildDouyinItemPreview(item = {}) {
  if (!item || typeof item !== 'object') return {};
  const video = item.video && typeof item.video === 'object' ? item.video : {};
  const author = item.author && typeof item.author === 'object' ? item.author : {};
  const stats = item.statistics && typeof item.statistics === 'object' ? item.statistics : {};
  const desc = firstUsefulString(item.desc, item.share_info?.share_desc);
  const authorName = firstUsefulString(author.nickname, author.unique_id, author.short_id);
  const cover = firstUrlString(
    video.cover?.url_list,
    video.origin_cover?.url_list,
    video.dynamic_cover?.url_list,
    item.share_info?.share_qrcode_url?.url_list,
  );
  const playUrl = firstUrlString(video.play_addr?.url_list, video.download_addr?.url_list);
  const duration = durationSeconds(video.duration || item.music?.duration);
  const tags = Array.isArray(item.text_extra)
    ? item.text_extra
        .map(extra => firstUsefulString(extra?.hashtag_name, extra?.hashtagName))
        .filter(Boolean)
        .slice(0, 8)
    : [];
  const statLine = [
    stats.play_count != null ? `Views ${compactCount(stats.play_count)}` : '',
    stats.digg_count != null ? `Likes ${compactCount(stats.digg_count)}` : '',
    stats.comment_count != null ? `Comments ${compactCount(stats.comment_count)}` : '',
    stats.collect_count != null ? `Collects ${compactCount(stats.collect_count)}` : '',
    stats.share_count != null ? `Shares ${compactCount(stats.share_count)}` : '',
  ].filter(Boolean).join(' · ');
  const notice = firstUsefulString(item.risk_infos?.content, item.risk_infos?.warn_content);
  const createdAt = Number.isFinite(Number(item.create_time))
    ? new Date(Number(item.create_time) * 1000).toISOString().slice(0, 10)
    : '';
  const body = [
    desc,
    tags.length ? `Tags: ${tags.map(tag => `#${tag}`).join(' ')}` : '',
    statLine,
    createdAt ? `Posted ${createdAt}` : '',
    notice ? `Notice: ${notice}` : '',
  ].filter(Boolean).join('\n');

  const media = playUrl
    ? [{
        src: playUrl,
        poster: cover,
        duration,
        width: Number(video.width || 0) || 0,
        height: Number(video.height || 0) || 0,
      }]
    : [];

  return {
    title: desc.slice(0, 300),
    description: desc,
    body,
    author: authorName,
    image: cover,
    siteName: 'Douyin',
    itemId: String(item.aweme_id || item.awemeId || '').trim(),
    media,
    profile: 'douyin-ssr',
    // The author's words about the video; what is said in it is not part of this.
    reading: 'partial',
    shown: true,
    comments: notice ? [notice] : [],
    stats,
  };
}

function douyinPost(html, id) {
  if (typeof html !== 'string' || !id) return null;
  const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map(match => match[1]);
  for (const script of scripts) {
    for (const name of ['window._ROUTER_DATA', 'window._SSR_DATA', 'window.__INITIAL_STATE__']) {
      const item = findDouyinItem(parseAssignedJsonObject(script, name), id);
      if (item) return buildDouyinItemPreview(item);
    }
  }
  return null;
}

/**
 * What a fetched page says. For the address of a post (`id`) that is the post in the page's own data and nothing
 * else: titles and descriptions are filled in for a post that is gone as well. Any other page has its share card.
 */
export function parseSocialPreview(html, id = '') {
  if (id) return douyinPost(html, id) || xiaohongshuPost(html, id) || {};
  const og = parseOpenGraph(html);
  const jsonLd = extractJsonLdPreview(html);
  return {
    ...og,
    ...jsonLd,
    title: jsonLd.title || og.title || '',
    description: jsonLd.description || og.description || '',
    body: jsonLd.body || '',
    author: jsonLd.author || '',
    image: jsonLd.image || og.image || '',
    siteName: og.siteName || '',
    comments: [], media: [], itemId: '', profile: '',
  };
}

function scorePreview(preview = {}) {
  let score = 0;
  if (preview.title && !looksLikeBoilerplate(preview.title)) score += 10;
  if (preview.description && !looksLikeBoilerplate(preview.description)) score += Math.min(30, preview.description.length / 20);
  if (preview.body && !looksLikeBoilerplate(preview.body)) score += Math.min(60, preview.body.length / 30);
  if (preview.author) score += 8;
  if (preview.image) score += 4;
  if (Array.isArray(preview.comments) && preview.comments.length) score += 6;
  if (preview.itemId) score += 10;
  if (Array.isArray(preview.media) && preview.media.length) score += 12;
  return score;
}

async function fetchSocialPreview(url, { signal, askedUrl = url, short = false } = {}) {
  if (signal?.aborted) return null;
  const attempts = await Promise.all(
    UNFURL_PROFILES.map(async profile => {
      const page = await fetchHtmlBody(url, {
        signal,
        headers: profile.headers,
        timeoutMs: UNFURL_FETCH_TIMEOUT_MS,
      });
      if (!page || !stillAsked(page.url, askedUrl, { short })) return null;
      const preview = parseSocialPreview(page.html, postIdOf(page.url));
      const score = scorePreview(preview);
      if (!preview.shown && score < 10) return null;
      return {
        ...preview,
        url: page.url,
        profile: preview.profile ? `${profile.name}+${preview.profile}` : profile.name,
        score,
      };
    }),
  ).catch(() => []);
  const best = attempts.filter(Boolean).sort((a, b) => Number(Boolean(b.shown)) - Number(Boolean(a.shown)) || b.score - a.score)[0];
  return best || null;
}

/** A preview that says where it came from, or which post it is, has to be about what was asked for. */
function previewIsAsked(preview, askedUrl, short) {
  const id = postIdOf(askedUrl);
  if (preview.url && !stillAsked(preview.url, askedUrl, { short })) return false;
  return !id || !preview.itemId || preview.itemId === id;
}

function cleanBrowserExtractedText(text = '') {
  const seen = new Set();
  return String(text || '')
    .split('\n')
    .map(line => line.replace(/\s+/g, ' ').trim())
    .filter(line => {
      if (!line || line.length < 2) return false;
      if (seen.has(line)) return false;
      seen.add(line);
      if (/^(登录|注册|扫码登录|密码登录|验证码登录|手机号登录|打开 App|打开APP|立即打开|阅读全文|同意|取消)$/i.test(line)) {
        return false;
      }
      if (/^(抖音|小红书|TikTok|RedNote|Xiaohongshu|Douyin)$/i.test(line)) {
        return false;
      }
      return true;
    })
    .join('\n')
    .trim();
}

function scoreBrowserPreview(preview = {}) {
  let score = scorePreview(preview);
  if (preview.body && cleanBrowserExtractedText(preview.body).length > 80) score += 20;
  if (Array.isArray(preview.media) && preview.media.length) score += 8;
  if (preview.closedOverlays) score += 4;
  return score;
}

/**
 * What a browser saw (postPageScript). `missing` marks a page that was opened for a post and never showed it: its
 * text is the site's own frame, navigation and recommendations, and is not passed on as the post.
 */
export function browserPreviewFromPayload(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const url = String(payload.url || '').trim().slice(0, 1000);
  if (payload.postId && !payload.post) return { missing: true, url };
  const page = cleanBrowserExtractedText(payload.body || '');
  const own = String(payload.post?.text || '').trim();
  const rest = own ? page.split('\n').filter(line => !own.includes(line)).join('\n').slice(0, BROWSER_FETCH_MAX_TEXT / 2) : '';
  const preview = {
    title: (String(payload.post?.title || '').trim() || own.split('\n')[0].slice(0, 120) || cleanBrowserExtractedText(payload.title || '')).slice(0, 300),
    // It repeats the post; without a named author it is also the one place that names them.
    description: own && payload.post.author ? '' : cleanBrowserExtractedText(payload.description || '').slice(0, 1000),
    body: (own ? [own, rest && `[Rest of the page: comments, other people's posts, navigation]\n${rest}`].filter(Boolean).join('\n\n') : page).slice(0, BROWSER_FETCH_MAX_TEXT),
    author: (String(payload.post?.author || '').trim() || cleanBrowserExtractedText(payload.author || '')).slice(0, 300),
    siteName: cleanBrowserExtractedText(payload.siteName || '').slice(0, 300),
    image: String(payload.image || '').trim().slice(0, 1000),
    comments: [],
    media: Array.isArray(payload.media) ? payload.media.filter(item => item && typeof item === 'object').slice(0, 4) : [],
    closedOverlays: Number(payload.closedOverlays || 0),
    url,
    itemId: String(payload.postId || ''),
    shown: Boolean(payload.post),
    profile: 'browser',
  };
  preview.score = scoreBrowserPreview(preview);
  return preview.shown || preview.score >= 18 ? preview : null;
}

function uniqueStrategyUrls(...urls) {
  const seen = new Set();
  const result = [];
  for (const url of urls) {
    const text = String(url || '').trim();
    if (!text || seen.has(text)) continue;
    seen.add(text);
    result.push(text);
  }
  return result;
}

async function parsePlaywrightRawJson(raw) {
  let value = raw;
  try {
    value = JSON.parse(raw);
  } catch {
    // Accept raw strings from older CLI versions below.
  }
  if (typeof value === 'string') {
    try {
      return JSON.parse(value);
    } catch {
      return { body: value };
    }
  }
  return value && typeof value === 'object' ? value : null;
}

/**
 * Real-browser social fallback. Some Douyin / Xiaohongshu pages serve
 * a login/app-prompt modal above otherwise readable content. This helper
 * opens the page, clicks only close/later-style controls, waits until the
 * page shows the post, then extracts its text and video metadata.
 */
async function fetchSocialBrowserPreview(url, { signal, askedUrl = url } = {}) {
  if (signal?.aborted) return null;
  let playwright;
  try {
    playwright = await import('../../web/playwrightFetcher.js');
  } catch {
    return null;
  }

  try {
    if (signal?.aborted || !(await playwright.isPlaywrightCliAvailable())) return null;
    return await playwright.withPwLock(async () => {
      if (signal?.aborted) return null;
      await playwright.pwNavigate(url, BROWSER_FETCH_TIMEOUT_MS);
      if (signal?.aborted) return null;
      const raw = await playwright.runPlaywrightCli(['eval', postPageScript(postIdOf(askedUrl))], POST_PAGE_TIMEOUT_MS);
      return browserPreviewFromPayload(await parsePlaywrightRawJson(raw));
    });
  } catch {
    return null;
  }
}

/**
 * Render a yt-dlp metadata bundle as a plain-text body matching what
 * fetch_url normally returns for a successful page read. Mirrors the
 * shape extractYoutubeContent uses.
 */
function renderYtdlpBody(meta, url) {
  const stats = [];
  if (meta.viewCount != null)    stats.push(`Views ${meta.viewCount}`);
  if (meta.likeCount != null)    stats.push(`Likes ${meta.likeCount}`);
  if (meta.commentCount != null) stats.push(`Comments ${meta.commentCount}`);
  if (meta.uploadDate)           stats.push(`Posted ${meta.uploadDate}`);
  const parts = [meta.title].filter(Boolean);
  if (meta.uploader) parts.push(`by ${meta.uploader}`);
  if (meta.duration) parts.push(`Duration: ${meta.duration}`);
  if (stats.length)  parts.push(stats.join(' · '));
  if (meta.description) parts.push(meta.description);
  if (meta.subtitleText) parts.push(`\nTranscript/Subtitles:\n${meta.subtitleText}`);
  parts.push(`\nSource: ${url}`);
  return parts.filter(Boolean).join('\n\n');
}

function previewFromYtdlpMeta(meta = {}) {
  return {
    title: meta.title || '',
    description: meta.description || meta.subtitleText || '',
    body: [meta.description, meta.subtitleText ? `Transcript/Subtitles:\n${meta.subtitleText}` : '']
      .filter(Boolean)
      .join('\n\n'),
    author: meta.uploader || '',
    siteName: meta.platform || '',
    image: '',
    comments: [],
    profile: 'yt-dlp',
    score: 100,
  };
}

function renderMediaLines(media = []) {
  if (!Array.isArray(media) || !media.length) return [];
  return media
    .map((item, index) => {
      const details = [
        item.duration ? `duration ${item.duration}s` : '',
        item.width && item.height ? `${item.width}x${item.height}` : '',
        item.paused === false ? 'playing' : '',
        item.src ? `src ${String(item.src).slice(0, 180)}` : '',
        item.poster ? `poster ${String(item.poster).slice(0, 180)}` : '',
      ].filter(Boolean).join(' · ');
      return details ? `- Video ${index + 1}: ${details}` : '';
    })
    .filter(Boolean);
}

/**
 * Render the same kind of share preview Telegram / WeChat would surface:
 * title, author/site, description/body, cover image, and a few visible
 * comment snippets when the SSR payload exposes them.
 */
function renderSocialPreviewBody(preview, url) {
  const parts = [];
  if (preview.title) parts.push(preview.title);
  const byline = [
    preview.author ? `by ${preview.author}` : '',
    preview.siteName ? `from ${preview.siteName}` : '',
    preview.profile ? `via ${preview.profile} preview` : '',
  ].filter(Boolean).join(' · ');
  if (byline) parts.push(byline);
  if (preview.description) parts.push(preview.description);
  if (preview.body && preview.body !== preview.description) parts.push(preview.body);
  if (Array.isArray(preview.comments) && preview.comments.length) {
    parts.push(`Visible comments:\n${preview.comments.map(comment => `- ${comment}`).join('\n')}`);
  }
  const mediaLines = renderMediaLines(preview.media);
  if (mediaLines.length) parts.push(`Detected media:\n${mediaLines.join('\n')}`);
  if (preview.image) parts.push(`Preview image: ${preview.image}`);
  parts.push(`\nSource: ${url}`);
  parts.push(preview.shown
    ? '\n[Note: this is the post as its public page carries it. What is said or shown in a video, and most comments, are not part of it.]'
    : '\n[Note: this is the public share preview/unfurl content, similar to what ' +
    'Telegram/WeChat can preview without logging in. Full comments or gated ' +
    'sections may still be omitted.]',
  );
  return parts.filter(Boolean).join('\n\n');
}

function renderBrowserPreviewBody(preview, url) {
  const parts = [];
  if (preview.title && !String(preview.body || '').startsWith(preview.title)) parts.push(preview.title);
  const byline = [
    preview.author ? `by ${preview.author}` : '',
    preview.siteName ? `from ${preview.siteName}` : '',
    'via rendered browser after closing visible login/app overlays',
  ].filter(Boolean).join(' · ');
  if (byline) parts.push(byline);
  if (preview.description) parts.push(preview.description);
  if (preview.body && preview.body !== preview.description) parts.push(preview.body);
  if (Array.isArray(preview.media) && preview.media.length) {
    const mediaLines = renderMediaLines(preview.media);
    if (mediaLines.length) parts.push(`Detected media:\n${mediaLines.join('\n')}`);
  }
  if (preview.image) parts.push(`Preview image: ${preview.image}`);
  parts.push(`\nSource: ${url}`);
  parts.push(
    '\n[Note: this was read from a real browser after closing visible login/app ' +
    'overlays. If the platform still gates full captions, comments, or audio, ' +
    'those parts may be incomplete.]',
  );
  return parts.filter(Boolean).join('\n\n');
}

function renderExternalReaderBody(result, url) {
  const method = result?.method || 'external-reader';
  const content = String(result?.content || '').trim();
  if (!content) return '';
  return [
    content,
    `\nSource: ${result?.finalUrl || url}`,
    `\n[Note: this was read through the optional local ${method} fallback. Social-platform captions, comments, or audio may still be incomplete if the page requires a logged-in session.]`,
  ].filter(Boolean).join('\n\n');
}

/**
 * Build a per-call config that merges the caller's explicit cookie
 * string into config.domainCookies, keyed under the canonical host
 * (post-short-link resolve). This honours fetch_url's "explicit cookies
 * wins, then config.domainCookies" contract — the explicit value
 * overrides whatever the global config has for that host.
 *
 * Codex follow-up (Phase 6 🔵 P0 2026-05-05): the previous version
 * silently dropped the caller's cookies parameter. fetch_url's other
 * code paths (direct / jina) honour the explicit cookies; the social
 * route now matches.
 */
function configWithExplicitCookie(config, canonicalUrl, explicitCookies) {
  if (!explicitCookies || typeof explicitCookies !== 'string') {
    return config || {};
  }
  const host = hostnameOf(canonicalUrl);
  if (!host) return config || {};
  const baseCookies = (config?.domainCookies && typeof config.domainCookies === 'object')
    ? config.domainCookies
    : {};
  return {
    ...(config || {}),
    domainCookies: { ...baseCookies, [host]: explicitCookies },
  };
}

/**
 * Top-level read: try each strategy in order and return the first
 * non-empty result.
 *
 * Return shape:
 *   { body: string, via: 'yt-dlp' | 'share-preview:*', canonicalUrl: string }
 *   on success. When every strategy missed, body is '' and `miss` says
 *   what happened: { reason: 'sent-elsewhere' | 'post-not-shown' |
 *   'no-post-in-address' | 'not-read' | 'out-of-time', landedUrl }.
 *   The structured shape
 *   replaces the prior bare-string return so callers can record which
 *   sub-strategy succeeded (Phase 6 follow-up — fetch_url uses this in
 *   meta.via to distinguish a yt-dlp-rich body from an OG-only stub).
 *
 * `budgetMs` is how long the caller will wait: the reader ends by then.
 *
 * Honours an optional `explicitCookies` string — bound to the
 * canonical host post-resolveShortLink. Any cookie set under
 * config.domainCookies for the same host is overridden for this call.
 */
export async function readSocialLink(url, options = {}) {
  if (!isSocialLinkUrl(url)) return null;
  const { budgetMs = 0, signal } = options;
  const held = { trail: [], card: null, landedUrl: '' };
  if (!(budgetMs > 0)) return readTiers(url, options, held);
  // The caller stops waiting at a time of its own and would get nothing at all, not even a card that was already
  // read. So the reader ends before that, with what it has.
  const clock = new AbortController();
  let timer;
  const timeUp = new Promise(resolve => { timer = setTimeout(() => { clock.abort(); resolve(null); }, budgetMs); });
  try {
    const result = await Promise.race([readTiers(url, { ...options, signal: signal ? AbortSignal.any([signal, clock.signal]) : clock.signal }, held), timeUp]);
    if (result?.body || !clock.signal.aborted || signal?.aborted) return result;
    return held.card ? { ...held.card, evidenceTrail: held.trail }
      : { body: '', via: 'none', canonicalUrl: url, evidenceTrail: held.trail, missed: true, miss: { reason: 'out-of-time', landedUrl: held.landedUrl } };
  } finally { clearTimeout(timer); }
}

async function readTiers(url, {
  config = {},
  explicitCookies = '',
  signal,
  previewFn = fetchSocialPreview,
  browserPreviewFn = fetchSocialBrowserPreview,
  externalReaderFn = readUrlWithExternalReaders,
  ytdlpFn = fetchPlatformMetadataViaYtdlp,
} = {}, held) {
  const { trail } = held;
  // Codex Phase 6 follow-up (🟡 P1 2026-05-05): abort gate at entry +
  // before each strategy. abort is "host gave up, stop now"; we must
  // not waste more budget on yt-dlp / OG fetch.
  if (signal?.aborted) {
    recordSocialTrail(trail, 'short-link-resolve', 'skip', { reason: 'aborted-at-entry' });
    return { body: '', via: 'aborted', canonicalUrl: url, evidenceTrail: trail, aborted: true };
  }

  // Step 1 — short-link resolve.
  // resolveShortLink never throws: every network / URL step inside it is
  // caught and falls back to the URL it already has.
  const tShort = Date.now();
  const canonical = await resolveShortLink(url, { signal });
  recordSocialTrail(trail, 'short-link-resolve', 'ok', {
    latencyMs: Date.now() - tShort,
    extra: { resolved: canonical !== url, canonical },
  });
  if (signal?.aborted) {
    recordSocialTrail(trail, 'yt-dlp', 'skip', { reason: 'aborted-after-short-link' });
    return { body: '', via: 'aborted', canonicalUrl: canonical, evidenceTrail: trail, aborted: true };
  }

  // A short link that leads nowhere in particular (an expired one opens the home page) names no post of its own:
  // only a page of some post answers it.
  const short = SHORT_LINK_HOSTS.has(hostnameOf(canonical)) || (canonical !== url && pathnameOf(canonical) === '/');
  const postId = postIdOf(canonical);
  // The place of a post with no number behind it: every such address opens the site's empty frame.
  if (!postId && /\/(?:video|note|discovery\/item)\/?$/i.test(pathnameOf(canonical))) {
    return { body: '', via: 'none', canonicalUrl: canonical, evidenceTrail: trail, missed: true, miss: { reason: 'no-post-in-address', landedUrl: '' } };
  }

  // Build the effective config now that we know the canonical host —
  // explicit cookies bind to the resolved host, not the shortener.
  const effectiveConfig = configWithExplicitCookie(config, canonical, explicitCookies);

  // Step 2 — deep yt-dlp metadata. This must run BEFORE share-preview:
  // a social preview may contain only a title/thumbnail, and returning it
  // early makes Melo "guess" a Douyin/Xiaohongshu video instead of reading
  // the real metadata/subtitles when yt-dlp can access them.
  let ytdlpAborted = false;
  const tYtdlp = Date.now();
  try {
    const meta = await ytdlpFn(canonical, effectiveConfig, { signal });
    if (meta && (meta.title || meta.description || meta.subtitleText)) {
      recordSocialTrail(trail, 'yt-dlp', 'ok', {
        latencyMs: Date.now() - tYtdlp,
        extra: { hasTitle: !!meta.title, hasDescription: !!meta.description, hasSubtitles: !!meta.subtitleText },
      });
      return {
        body: renderYtdlpBody(meta, canonical),
        via: 'yt-dlp',
        canonicalUrl: canonical,
        preview: previewFromYtdlpMeta(meta),
        meta,
        evidenceTrail: trail,
      };
    }
    recordSocialTrail(trail, 'yt-dlp', 'fail', {
      latencyMs: Date.now() - tYtdlp,
      reason: meta ? 'no-title-or-body' : 'unsupported-or-no-meta',
    });
  } catch (err) {
    // If yt-dlp failed BECAUSE the signal aborted, preview fallback is also pointless —
    // bail. Other error reasons (yt-dlp not installed / unsupported
    // platform / network blip) → fall through to preview; preview is independent
    // of yt-dlp's transport and may still succeed.
    ytdlpAborted = signal?.aborted || err?.name === 'AbortError';
    recordSocialTrail(trail, 'yt-dlp', 'fail', {
      latencyMs: Date.now() - tYtdlp,
      reason: ytdlpAborted ? 'aborted' : classifySocialError(err),
    });
  }
  if (signal?.aborted || ytdlpAborted) {
    recordSocialTrail(trail, 'share-preview', 'skip', { reason: 'aborted-after-yt-dlp' });
    return { body: '', via: 'aborted', canonicalUrl: canonical, evidenceTrail: trail, aborted: true };
  }

  // Step 3 — chat-app style share preview / SSR fallback. This is the
  // path users observe when Telegram / WeChat can show a Xiaohongshu /
  // Douyin card without a logged-in browser. Now that Douyin SSR parsing
  // extracts item ids + media URLs, a high-score preview is often more
  // reliable and much faster than a real browser (which may land on a
  // recommended video after redirect).
  const tShare = Date.now();
  let sharePreviewBestScore = 0;
  let sharePreviewMissReason = null;
  try {
    if (typeof previewFn === 'function') {
      // www.douyin.com sends an empty frame to anything but a browser; its share page carries the video's data.
      const sharePage = postId && hostMatchesAnySuffix(hostnameOf(canonical), ['douyin.com', 'iesdouyin.com']) ? mediaEndpoints.douyinSharePage + postId : '';
      for (const candidateUrl of uniqueStrategyUrls(url, canonical, sharePage)) {
        if (signal?.aborted) return bailAbortedSocial(trail, 'share-preview', ['browser', 'external-reader'], canonical);
        const preview = await previewFn(candidateUrl, { signal, askedUrl: canonical, short });
        // G-1b follow-up #2 (Codex C 闭环 2026-05-10): also check abort
        // AFTER each await — single-candidate loops (url === canonical)
        // would otherwise complete normally and the signal abort that
        // happened mid-await would be silently swallowed by the outer
        // "no-match" record path, breaking the 5-row schema contract.
        if (signal?.aborted) return bailAbortedSocial(trail, 'share-preview', ['browser', 'external-reader'], canonical);
        const score = preview ? scorePreview(preview) : 0;
        sharePreviewBestScore = Math.max(sharePreviewBestScore, score);
        if (
          preview &&
          (preview.shown || score >= 10) &&
          previewIsAsked(preview, canonical, short)
        ) {
          const result = {
            body: renderSocialPreviewBody(preview, candidateUrl),
            via: `share-preview:${preview.profile || 'generic'}`,
            canonicalUrl: candidateUrl,
            originalUrl: url,
            preview,
            ...(preview.reading ? { reading: preview.reading } : {}),
          };
          if (preview.shown || score >= DEEP_SOCIAL_PREVIEW_SCORE) {
            recordSocialTrail(trail, 'share-preview', 'ok', {
              latencyMs: Date.now() - tShare,
              method: preview.profile || 'generic',
              extra: { score, deep: true },
            });
            return { ...result, evidenceTrail: trail };
          }
          held.card ||= result;
        }
      }
      // Loop completed without returning a deep preview.
      if (!held.card) {
        sharePreviewMissReason = sharePreviewBestScore === 0 ? 'no-preview' : 'low-score';
      }
    } else {
      sharePreviewMissReason = 'no-preview-fn';
    }
  } catch (err) {
    // G-1b follow-up #3 (Codex C round-3 闭环 2026-05-10): if the catch
    // is firing because the signal was aborted (either signal.aborted
    // flipped during the await, or sub-fn rejected with AbortError),
    // route through bailAbortedSocial to keep the same 5-row schema as
    // the await-resolve / loop-top abort paths.  Without this, AbortError
    // throws were classified by classifySocialError (returning 'aborted'
    // generic, not 'aborted-mid-loop') and remaining tiers were never
    // skipped.
    if (signal?.aborted || err?.name === 'AbortError') {
      return bailAbortedSocial(trail, 'share-preview', ['browser', 'external-reader'], canonical);
    }
    // Preview miss — continue to browser fallback.
    sharePreviewMissReason = classifySocialError(err);
  }
  // Record a single share-preview entry for this strategy block (deep
  // success path returns above; this path covers shallow + complete miss).
  if (held.card) {
    recordSocialTrail(trail, 'share-preview', 'ok', {
      latencyMs: Date.now() - tShare,
      method: held.card.via.replace(/^share-preview:/, ''),
      extra: { score: sharePreviewBestScore, deep: false, kept: 'shallow-pending-deeper' },
    });
  } else {
    recordSocialTrail(trail, 'share-preview', 'fail', {
      latencyMs: Date.now() - tShare,
      reason: sharePreviewMissReason || 'no-match',
      extra: { bestScore: sharePreviewBestScore },
    });
  }
  if (signal?.aborted) {
    recordSocialTrail(trail, 'browser', 'skip', { reason: 'aborted-after-share-preview' });
    return { body: '', via: 'aborted', canonicalUrl: canonical, evidenceTrail: trail, aborted: true };
  }

  // Step 4 — rendered browser fallback. Some Douyin/XHS pages look
  // blocked only because a top-level login modal covers the page; after
  // clicking the modal X, the visible caption/text/video element is usable.
  //
  // Important: try the ORIGINAL pasted URL before the canonical URL.
  // Douyin short/share links can mint temporary visitor credentials during
  // their browser redirect chain. If we resolve the short link with Node
  // fetch first and then open only the final canonical URL, the page may
  // complain that the redirected request lacks a temporary credential even
  // though the same link works in a normal browser.
  const tBrowser = Date.now();
  let browserBestScore = 0;
  let browserMissReason = null;
  let notShown = false;
  try {
    if (typeof browserPreviewFn === 'function') {
      for (const candidateUrl of uniqueStrategyUrls(url, canonical)) {
        if (signal?.aborted) return bailAbortedSocial(trail, 'browser', ['external-reader'], canonical);
        const browserPreview = await browserPreviewFn(candidateUrl, { signal, askedUrl: canonical });
        // G-1b follow-up #2: post-await abort check (see share-preview block).
        if (signal?.aborted) return bailAbortedSocial(trail, 'browser', ['external-reader'], canonical);
        if (browserPreview?.url) held.landedUrl = browserPreview.url;
        if (browserPreview?.missing) { notShown = true; continue; }
        const bScore = browserPreview ? scoreBrowserPreview(browserPreview) : 0;
        browserBestScore = Math.max(browserBestScore, bScore);
        if (
          browserPreview &&
          (browserPreview.shown || bScore >= 18) &&
          previewIsAsked(browserPreview, canonical, short)
        ) {
          const sourceUrl = browserPreview.url || candidateUrl;
          recordSocialTrail(trail, 'browser', 'ok', {
            latencyMs: Date.now() - tBrowser,
            method: browserPreview.profile || 'rendered',
            extra: { score: bScore },
          });
          return {
            body: renderBrowserPreviewBody(browserPreview, sourceUrl),
            via: `browser:${browserPreview.profile || 'rendered'}`,
            canonicalUrl: sourceUrl,
            originalUrl: url,
            preview: browserPreview,
            evidenceTrail: trail,
          };
        }
      }
      // Loop done without returning — record fail with best-score context.
      browserMissReason = notShown ? 'post-not-shown' : browserBestScore === 0 ? 'no-preview' : 'low-score';
    } else {
      browserMissReason = 'no-browser-fn';
    }
  } catch (err) {
    // G-1b follow-up #3: catch-path abort routes through bailAbortedSocial
    // (see share-preview block above for full rationale).
    if (signal?.aborted || err?.name === 'AbortError') {
      return bailAbortedSocial(trail, 'browser', ['external-reader'], canonical);
    }
    // Browser miss — continue to cheap unfurl fallback.
    browserMissReason = classifySocialError(err);
  }
  recordSocialTrail(trail, 'browser', 'fail', {
    latencyMs: Date.now() - tBrowser,
    reason: browserMissReason || 'no-match',
    extra: { bestScore: browserBestScore },
  });
  if (signal?.aborted) {
    recordSocialTrail(trail, 'external-reader', 'skip', { reason: 'aborted-after-browser' });
    return { body: '', via: 'aborted', canonicalUrl: canonical, evidenceTrail: trail, aborted: true };
  }

  // Step 4b — optional local extraction CLIs. This keeps the old
  // Playwright path as the first browser fallback while letting users who
  // install Camoufox / Crawl4AI / Scrapling get deeper reads on difficult
  // social pages without paying for a hosted scraping API.
  const tExternal = Date.now();
  let externalMissReason = null;
  try {
    if (typeof externalReaderFn === 'function') {
      for (const candidateUrl of uniqueStrategyUrls(url, canonical)) {
        if (signal?.aborted) return bailAbortedSocial(trail, 'external-reader', [], canonical);
        const external = await externalReaderFn(candidateUrl, {
          // The other two return the text of whatever page came up, and nothing tells it from the post.
          preferred: postId || short ? ['camoufox'] : ['camoufox', 'crawl4ai', 'scrapling'],
          ...(postId || short ? { pageScript: postPageScript(postId) } : {}),
          signal,
          config: effectiveConfig,
          maxChars: BROWSER_FETCH_MAX_TEXT,
          timeoutMs: postId || short ? POST_PAGE_TIMEOUT_MS : BROWSER_FETCH_TIMEOUT_MS,
        });
        // G-1b follow-up #2: post-await abort check (see share-preview block).
        if (signal?.aborted) return bailAbortedSocial(trail, 'external-reader', [], canonical);
        const seen = external?.page ? browserPreviewFromPayload(external.page) : null;
        if (seen?.url) held.landedUrl = seen.url;
        if (seen?.missing) { notShown = true; continue; }
        if (seen && previewIsAsked(seen, canonical, short)) {
          recordSocialTrail(trail, 'external-reader', 'ok', { latencyMs: Date.now() - tExternal, method: external.method, extra: { score: seen.score } });
          return { body: renderBrowserPreviewBody(seen, seen.url || candidateUrl), via: `external:${external.method}`, canonicalUrl: seen.url || candidateUrl, originalUrl: url, preview: seen, evidenceTrail: trail };
        }
        if (external?.content && !external.page && cleanBrowserExtractedText(external.content).length > 120
          && (!external.finalUrl || stillAsked(external.finalUrl, canonical, { short }))) {
          const body = renderExternalReaderBody(external, external.finalUrl || candidateUrl);
          recordSocialTrail(trail, 'external-reader', 'ok', {
            latencyMs: Date.now() - tExternal,
            method: external.method || 'reader',
            extra: { bytes: external.content.length },
          });
          return {
            body,
            via: `external:${external.method || 'reader'}`,
            canonicalUrl: external.finalUrl || candidateUrl,
            originalUrl: url,
            preview: {
              title: cleanBrowserExtractedText(external.content).split('\n')[0]?.slice(0, 300) || '',
              body: external.content,
              profile: external.method || 'external-reader',
            },
            evidenceTrail: trail,
          };
        }
      }
      externalMissReason = notShown ? 'post-not-shown' : 'no-content-or-too-short';
    } else {
      externalMissReason = 'no-reader-fn';
    }
  } catch (err) {
    // G-1b follow-up #3: catch-path abort routes through bailAbortedSocial
    // (see share-preview block above).  external-reader has no remaining
    // tiers, so the helper records just the current tier as fail.
    if (signal?.aborted || err?.name === 'AbortError') {
      return bailAbortedSocial(trail, 'external-reader', [], canonical);
    }
    // External reader miss — keep the existing shallow preview fallback.
    externalMissReason = classifySocialError(err);
  }
  recordSocialTrail(trail, 'external-reader', 'fail', {
    latencyMs: Date.now() - tExternal,
    reason: externalMissReason || 'no-match',
  });
  if (signal?.aborted) {
    return { body: '', via: 'aborted', canonicalUrl: canonical, evidenceTrail: trail, aborted: true };
  }

  if (held.card) {
    // The card was already recorded as ok above; return it as the
    // final result with the full trail attached.
    return { ...held.card, evidenceTrail: trail };
  }

  const elsewhere = held.landedUrl && !stillAsked(held.landedUrl, canonical, { short });
  return { body: '', via: 'none', canonicalUrl: canonical, evidenceTrail: trail, missed: true,
    miss: { reason: elsewhere ? 'sent-elsewhere' : notShown ? 'post-not-shown' : postId || short ? 'not-read' : 'no-post-in-address', landedUrl: held.landedUrl } };
}

// ─── Phase G-1b error classifier (mirrors fetchUrlTool's) ─────────────────
//
// Same vocabulary as fetchUrlTool.classifyFetchError so cross-tool trail
// analysis works without translating reason codes.  Kept as a separate
// function (rather than imported) to avoid creating a circular dep
// (fetchUrlTool imports socialLinkTool, not the other way around).
function classifySocialError(err) {
  const msg = String(err?.message || err || '').toLowerCase();
  if (!msg) return 'error';
  if (msg.includes('abort')) return 'aborted';
  if (msg.includes('timeout') || msg.includes('timed out')) return 'timeout';
  if (msg.includes('socket') || msg.includes('econnreset') || msg.includes('econnrefused')) return 'network';
  if (msg.includes('certificate') || msg.includes('ssl')) return 'tls';
  if (/\b4\d\d\b/.test(msg)) return '4xx';
  if (/\b5\d\d\b/.test(msg)) return '5xx';
  if (msg.includes('parse')) return 'parse-error';
  return 'error';
}
