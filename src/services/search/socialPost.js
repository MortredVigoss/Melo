// Which post an address names, and whether a page really shows that post.
//
// Douyin and Xiaohongshu answer for a post that is gone, private or withheld with a page of their own: a 404 page,
// a sign-in page, or the empty frame of the site at the very same address, with the number of the post repeated in
// its links and in its description ("… 已经收获了0个喜欢"). Until 2026-12-26 the text of such a page was returned as
// the post. The frame of a post that does exist looks the same until the post has loaded, so a reader that waited a
// fixed two seconds returned the frame for real posts too.
//
// So there is one test, for a fetched page and for a browser alike: the page's own data, or the element that shows
// the post, carries the number of the post. No wording is compared.
import { overlayCloserSource } from '../../web/overlayCloser.js';
import { assignedState } from '../../mcp/publicPost.js';

/** The number of the post an address names, '' when it names none. Runs inside pages too: keep it self-contained. */
export function postIdOf(url = '') {
  let address;
  try { address = new URL(String(url || '')); } catch { return ''; }
  // Only the path and the two parameters that name a post: a 404 page repeats the whole address in its query.
  const inPath = address.pathname.match(/\/(?:video|note|light)\/([\w-]{3,})/i) || address.pathname.match(/\/(?:explore|discovery\/item)\/([\w-]{6,})/i);
  return inPath?.[1] || address.searchParams.get('modal_id') || address.searchParams.get('aweme_id') || '';
}

const lastPart = url => { try { return new URL(url).pathname.split('/').filter(Boolean).at(-1) || ''; } catch { return ''; } };

/** Is the page that was reached still what was asked for? A site that will not show a post sends the reader elsewhere. */
export function stillAsked(reachedUrl, askedUrl, { short = false } = {}) {
  const asked = postIdOf(askedUrl), reached = postIdOf(reachedUrl);
  if (asked) return reached === asked;
  return short ? Boolean(reached) : lastPart(reachedUrl) === lastPart(askedUrl);
}

const text = value => (typeof value === 'string' ? value.trim() : '');

/** The note with this number in the data of a Xiaohongshu page, or null. */
export function xiaohongshuPost(html, id) {
  if (typeof html !== 'string' || !id) return null;
  const state = assignedState(html, '__INITIAL_STATE__');
  const data = state?.noteData?.data;
  const note = [state?.note?.noteDetailMap?.[id]?.note, data?.noteData, data?.note].find(item => item && String(item.noteId || item.id) === id);
  if (!note || !(text(note.title) || text(note.desc))) return null;
  const counts = note.interactInfo || {}, video = note.video?.media?.stream?.h264?.[0];
  const numbers = [['Likes', counts.likedCount], ['Collects', counts.collectedCount], ['Comments', counts.commentCount], ['Shares', counts.shareCount]];
  const posted = Number(note.time) > 0 ? new Date(Number(note.time)).toISOString().slice(0, 10) : '';
  return {
    title: text(note.title), description: '',
    body: [text(note.desc), numbers.filter(([, count]) => count).map(([name, count]) => `${name} ${count}`).join(' · '), posted && `Posted ${posted}`].filter(Boolean).join('\n'),
    author: text(note.user?.nickname || note.user?.nickName),
    image: text(note.imageList?.[0]?.urlDefault || note.imageList?.[0]?.url),
    siteName: 'Xiaohongshu', itemId: id, profile: 'xhs-record', reading: 'extracted', shown: true,
    comments: (data?.commentData?.comments || []).map(comment => text(comment?.content)).filter(Boolean).slice(0, 5),
    media: /^https?:/.test(video?.masterUrl || '') ? [{ src: video.masterUrl, duration: Math.round(Number(video.duration) / 1000) || null, width: Number(video.width) || 0, height: Number(video.height) || 0 }] : [],
  };
}

/**
 * The script a browser runs in the opened page. It waits until the page shows the post, and stops early once the
 * site has gone to an address that is not the post's. Its answer says which post was looked for (`postId`) and
 * what was found (`post`, null when the page never showed it).
 */
export function postPageScript(askedId = '', { waitMs = 8500 } = {}) {
  return `(async () => {
    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
    const postIdOf = ${postIdOf.toString()};
    // What may be pressed is decided in web/overlayCloser.js: only controls whose own label is a close / later phrase.
    const closeOverlays = ${overlayCloserSource()};
    const asked = ${JSON.stringify(String(askedId || ''))};
    const findPost = id => {
      const note = window.__INITIAL_STATE__?.note?.noteDetailMap?.[id]?.note;
      if (note && String(note.noteId || note.id) === id) return { title: String(note.title || ''), text: String(note.desc || ''), author: String(note.user?.nickname || note.user?.nickName || '') };
      const box = Array.from(document.querySelectorAll('*')).find(el => Array.from(el.attributes).some(attr => attr.name.startsWith('data-') && attr.value === id) && (el.innerText || '').trim().length > 1);
      return box ? { title: '', text: box.innerText.trim(), author: '' } : null;
    };
    const started = Date.now();
    let postId = '', post = null, elsewhere = 0, closedOverlays = null;
    for (;;) {
      const here = postIdOf(location.href);
      postId = asked || here;
      post = postId ? findPost(postId) : null;
      elsewhere = asked && here !== asked ? elsewhere + 1 : 0;
      const waited = Date.now() - started;
      if (post || elsewhere > 5 || waited > (postId ? ${Number(waitMs)} : 2500)) break;
      // Only when the post is not there yet: Xiaohongshu shows a note in an overlay of its own, and closing that
      // one goes back to the home page.
      if (closedOverlays === null && waited > ${Math.min(2000, Number(waitMs) / 2)}) closedOverlays = await closeOverlays();
      await sleep(300);
    }
    for (const video of Array.from(document.querySelectorAll('video')).slice(0, 3)) {
      try { video.muted = true; video.play?.().catch?.(() => {}); } catch {}
    }
    await sleep(post ? 800 : 0);
    const meta = name => document.querySelector(\`meta[property="\${name}"],meta[name="\${name}"]\`)?.content || '';
    const media = Array.from(document.querySelectorAll('video')).slice(0, 4).map(video => ({
      src: video.currentSrc || video.src || '',
      poster: video.poster || '',
      duration: Number.isFinite(video.duration) ? Math.round(video.duration) : null,
      paused: Boolean(video.paused),
      width: video.videoWidth || video.clientWidth || 0,
      height: video.videoHeight || video.clientHeight || 0,
    })).filter(item => item.src || item.poster || item.duration);
    return JSON.stringify({
      url: location.href, postId, post,
      title: document.title || meta('og:title') || '',
      description: meta('og:description') || meta('description') || '',
      author: meta('author') || '',
      siteName: meta('og:site_name') || location.hostname,
      image: meta('og:image') || meta('twitter:image') || '',
      body: (document.body?.innerText || '').trim(),
      media, closedOverlays: closedOverlays || 0,
    });
  })()`;
}
