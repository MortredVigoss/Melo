import { bilibiliVideoUrl, douyinVideoUrl, youtubeWatchUrl } from './publicPlatforms.js';
// Portable policy only. Native hosts own Intent dispatch and visible verification.
const invalid = (code = 'MEDIA_LINK_UNSUPPORTED', error = '请提供 B站、YouTube 或抖音具体视频的 HTTPS 链接；分享短链请先在网页侧解析。') => ({ ok: false, code, error });

export function mediaAppLink(url, { sources, requireSource = false } = {}) {
  if (typeof url !== 'string' || url.length > 2048 || /[\s\\\u0000-\u001f\u007f]/u.test(url)) return invalid();
  const match = /^https:\/\/([a-z0-9.-]+)(?::443)?(\/[^?#]*)?(?:\?([^#]*))?(?:#[^\s]*)?$/iu.exec(url);
  if (!match) return invalid();
  const [, authority, pathname = '/', query = ''] = match;
  const host = authority.toLowerCase(), params = new Map();
  try {
    for (const pair of query.split('&').filter(Boolean)) {
      const at = pair.indexOf('='), key = decodeURIComponent(at < 0 ? pair : pair.slice(0, at));
      const value = decodeURIComponent(at < 0 ? '' : pair.slice(at + 1));
      if (params.has(key) && ['v', 'p'].includes(key)) return invalid();
      params.set(key, value);
    }
  } catch { return invalid(); }
  let link;
  if (['bilibili.com', 'www.bilibili.com', 'm.bilibili.com'].includes(host)) {
    const id = /^\/video\/(BV[a-zA-Z0-9]{10}|av[1-9]\d{0,19})\/?$/u.exec(pathname)?.[1];
    if (!id) return invalid();
    const part = params.get('p') || '1';
    if (!/^[1-9]\d{0,3}$/u.test(part)) return invalid();
    link = { provider: 'bilibili', packageName: 'tv.danmaku.bili', contentId: id, part: Number(part), url: bilibiliVideoUrl(id, part) };
  } else if (['youtube.com', 'www.youtube.com', 'm.youtube.com', 'youtu.be'].includes(host)) {
    const id = host === 'youtu.be' ? /^\/([A-Za-z0-9_-]{11})\/?$/u.exec(pathname)?.[1]
      : pathname === '/watch' ? params.get('v') : /^\/(?:shorts|live)\/([A-Za-z0-9_-]{11})\/?$/u.exec(pathname)?.[1];
    if (!id || !/^[A-Za-z0-9_-]{11}$/u.test(id)) return invalid();
    link = { provider: 'youtube', packageName: 'com.google.android.youtube', contentId: id, url: youtubeWatchUrl(id) };
  } else if (['douyin.com', 'www.douyin.com', 'www.iesdouyin.com', 'iesdouyin.com'].includes(host)) {
    const id = /^\/(?:share\/)?video\/([1-9]\d{5,23})\/?$/u.exec(pathname)?.[1];
    if (!id) return invalid();
    link = { provider: 'douyin', packageName: 'com.ss.android.ugc.aweme', contentId: id, url: douyinVideoUrl(id) };
  } else return invalid();
  if (requireSource && !(Array.isArray(sources) && sources.some(source => mediaAppLink(source)?.url === link.url))) {
    return invalid('MEDIA_SOURCE_UNVERIFIED', '该具体视频链接尚未出现在用户输入或本轮检索来源中；请先网页核对，不会接管手机屏幕。');
  }
  return { ok: true, ...link };
}
