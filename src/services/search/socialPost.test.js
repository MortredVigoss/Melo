import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { postIdOf, postPageScript, stillAsked, xiaohongshuPost } from './socialPost.js';
import { browserPreviewFromPayload, parseSocialPreview, readSocialLink } from './socialLinkReader.js';

const video = '7568302360376790323', note = '69f8b5500000000035029791';
const videoUrl = `https://www.douyin.com/video/${video}`, noteUrl = `https://www.xiaohongshu.com/explore/${note}`;
const miss = { ytdlpFn: async () => null, previewFn: async () => null, browserPreviewFn: async () => null, externalReaderFn: async () => null };

test('the number of a post is read from the path, not from an address repeated in a query', () => {
  assert.equal(postIdOf(videoUrl), video);
  assert.equal(postIdOf(`https://www.iesdouyin.com/share/note/${video}/?from=x`), video);
  assert.equal(postIdOf(`https://www.douyin.com/discover?modal_id=${video}`), video);
  assert.equal(postIdOf(`https://www.rednote.com/404?source=/404/sec_x?redirectPath=http%3A%2F%2Fwww.rednote.com%2Fexplore%2F${note}`), '');
  assert.equal(postIdOf(`https://www.rednote.com/404?originalUrl=http://www.rednote.com/explore/${note}`), '');
  assert.equal(postIdOf('https://www.douyin.com/video/'), '');
});

test('a page counts only while it is still what was asked for', () => {
  assert.equal(stillAsked(`https://www.rednote.com/discovery/item/${note}`, noteUrl), true);
  assert.equal(stillAsked('https://www.rednote.com/website-login/error?redirectPath=x', noteUrl), false);
  assert.equal(stillAsked(videoUrl, 'https://v.douyin.com/AbCdEf/', { short: true }), true);
  assert.equal(stillAsked('https://www.douyin.com/', 'https://v.douyin.com/AbCdEf/', { short: true }), false);
  assert.equal(stillAsked('https://www.douyin.com/user/MS4w', 'https://www.iesdouyin.com/share/user/MS4w'), true);
});

test('a note is taken from its own record, with undefined fields in the data and other notes around it', () => {
  const html = `<title>小红书</title><script>window.__INITIAL_STATE__={"translation":{"lang":"zh_cn","title":"zh_cn"},"x":undefined,"noteData":{"data":{"noteData":{"noteId":"${note}","title":"必打卡公园","desc":"被低估了","user":{"nickName":"Alice"},"interactInfo":{"likedCount":"305"},"imageList":[{"url":"http://img/1"}],"time":1777907024000},"commentData":{"comments":[{"content":"去过，好玩"}]},"userOtherNotesData":[{"noteId":"other","title":"别的笔记"}]}}}</script>`;
  const post = parseSocialPreview(html, note);
  assert.deepEqual([post.title, post.author, post.reading, post.comments, post.shown], ['必打卡公园', 'Alice', 'extracted', ['去过，好玩'], true]);
  assert.match(post.body, /^被低估了\nLikes 305\nPosted 2026-05-04$/);
  assert.equal(xiaohongshuPost(html, 'other'), null);
  assert.deepEqual(parseSocialPreview(html, 'f'.repeat(24)), {});
});

test('the description a site fills in for a video that is gone is not the video', () => {
  const html = '<title>抖音</title><meta name="description" content="于20261226发布在抖音，已经收获了0个喜欢，来抖音，记录美好生活！"><script>window._ROUTER_DATA = {"loaderData":{"page":{"videoInfoRes":{"item_list":[]}}}};</script>';
  assert.deepEqual(parseSocialPreview(html, video), {});
});

async function runInPage(html, url, askedId, { waitMs = 1500, later } = {}) {
  const dom = new JSDOM(html, { url, runScripts: 'outside-only' });
  Object.defineProperty(dom.window.HTMLElement.prototype, 'innerText', { configurable: true, get() { return this.textContent; } });
  if (later) setTimeout(() => later(dom.window.document), 900);
  try { return browserPreviewFromPayload(JSON.parse(await dom.window.eval(postPageScript(askedId, { waitMs })))); } finally { dom.window.close(); }
}
const frame = `<title>在抖音记录美好生活 - 抖音</title><link rel="canonical" href="${videoUrl}"><nav>精选 推荐 关注 京ICP备16016397号-3 京公网安备11010802050006号</nav><a href="${videoUrl}">x</a><main></main>`;

test('a browser waits for the post itself; the frame of the site at the same address is not the post', async () => {
  const shown = await runInPage(frame, videoUrl, video, { waitMs: 4000, later: document => { document.querySelector('main').innerHTML = `<div data-e2e-aweme-id="${video}">漫步共青国家森林公园</div>`; } });
  assert.equal(shown.shown, true);
  assert.match(shown.body, /^漫步共青国家森林公园/);
  assert.match(shown.body, /\[Rest of the page: .*\]\n精选 推荐/);
  assert.deepEqual(await runInPage(frame, videoUrl, video), { missing: true, url: videoUrl });
});

test('an overlay is closed only while the post is missing: a note is shown in an overlay itself', async () => {
  const html = `<title>笔记</title><div class="overlay" style="position:fixed"><button aria-label="关闭">×</button></div><script>0</script>`;
  const dom = new JSDOM(html, { url: noteUrl, runScripts: 'outside-only' });
  Object.defineProperty(dom.window.HTMLElement.prototype, 'innerText', { configurable: true, get() { return this.textContent; } });
  dom.window.document.querySelector('button').addEventListener('click', () => assert.fail('closed the note'));
  dom.window.__INITIAL_STATE__ = { note: { noteDetailMap: { [note]: { note: { noteId: note, title: '公园', desc: '正文', user: { nickname: 'A' } } } } } };
  const shown = browserPreviewFromPayload(JSON.parse(await dom.window.eval(postPageScript(note, { waitMs: 1500 }))));
  dom.window.close();
  assert.deepEqual([shown.title, shown.author, shown.url], ['公园', 'A', noteUrl]);
});

test('a short link is held to the post it opened, and a page that is no post is read as a page', async () => {
  const opened = await runInPage(frame.replace('<main>', `<main><p data-e2e-aweme-id="${video}">文案</p>`), videoUrl, '');
  assert.deepEqual([opened.itemId, opened.shown], [video, true]);
  const profile = await runInPage(`<title>陈子山人的主页</title><p>${'介绍这个人的一段话。'.repeat(20)}</p>`, 'https://www.douyin.com/user/MS4w', '');
  assert.match(profile.body, /介绍这个人/);
});

test('a post nobody showed is reported with what was seen, never with the text of the page', async () => {
  const gone = await readSocialLink(videoUrl, { ...miss, browserPreviewFn: async url => ({ missing: true, url }) });
  assert.deepEqual([gone.body, gone.miss], ['', { reason: 'post-not-shown', landedUrl: videoUrl }]);
  const away = await readSocialLink(noteUrl, { ...miss, browserPreviewFn: async () => ({ missing: true, url: 'https://www.rednote.com/404?x=1' }) });
  assert.deepEqual(away.miss, { reason: 'sent-elsewhere', landedUrl: 'https://www.rednote.com/404?x=1' });
  assert.equal((await readSocialLink('https://www.douyin.com/video/', { ...miss, browserPreviewFn: () => assert.fail('nothing to open') })).miss.reason, 'no-post-in-address');
});

test('the other browser runs the same test, and readers that cannot are not asked about a post', async () => {
  let asked;
  const read = page => readSocialLink(noteUrl, { ...miss, externalReaderFn: async (url, options) => { asked = options; return { method: 'camoufox', content: page.body, finalUrl: page.url, page }; } });
  const shown = await read({ url: noteUrl, postId: note, post: { title: '公园', text: '短', author: 'A' }, body: '导航\n短' });
  assert.deepEqual([shown.via, asked.preferred, asked.pageScript.includes(note)], ['external:camoufox', ['camoufox'], true]);
  assert.match(shown.body, /公园[\s\S]*短/);
  assert.equal((await read({ url: noteUrl, postId: note, post: null, body: '导航'.repeat(200) })).body, '');
});

test('a record of the post is the answer however short it is, and its share page is asked for a video', async () => {
  const visited = [];
  const result = await readSocialLink(videoUrl, { ...miss, previewFn: async url => { visited.push(url); return url.includes('iesdouyin') ? { title: '短', body: '短', itemId: video, shown: true, reading: 'partial', profile: 'wechat+douyin-ssr' } : null; }, browserPreviewFn: () => assert.fail('nothing left to look for') });
  assert.deepEqual([result.via, result.reading, visited.at(-1)], ['share-preview:wechat+douyin-ssr', 'partial', `https://www.iesdouyin.com/share/video/${video}`]);
});

test('the reader ends within its time with what it has, and a stop by the user keeps nothing', async () => {
  const hang = () => new Promise(() => {});
  const profile = 'https://www.douyin.com/user/MS4w', card = { title: '某人的主页', description: '简介', profile: 'telegram' };
  const kept = await readSocialLink(profile, { ...miss, previewFn: async () => card, browserPreviewFn: hang, budgetMs: 60 });
  assert.match(kept.body, /某人的主页/);
  const nothing = await readSocialLink(videoUrl, { ...miss, browserPreviewFn: hang, budgetMs: 60 });
  assert.deepEqual([nothing.missed, nothing.miss.reason], [true, 'out-of-time']);
  const user = new AbortController();
  const stopped = readSocialLink(profile, { ...miss, previewFn: async () => card, browserPreviewFn: async () => { user.abort(); return null; }, budgetMs: 5000, signal: user.signal });
  assert.deepEqual([(await stopped).body, (await stopped).aborted], ['', true]);
});
