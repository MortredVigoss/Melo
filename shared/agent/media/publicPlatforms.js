// Public media hosts recognized by Melo's video-link detector. The desktop
// index and the portable planner use the same names and preferred domains.
const videoHosts = Object.freeze({ youtube: 'www.youtube.com', bilibili: 'www.bilibili.com', douyin: 'www.douyin.com' });
export const YOUTUBE_ORIGIN = 'https://' + videoHosts.youtube;
export function youtubeWatchUrl(id) { return YOUTUBE_ORIGIN + '/watch?v=' + id; }
export function douyinVideoUrl(id) { return 'https://' + videoHosts.douyin + '/video/' + id; }
export function bilibiliVideoUrl(id, part) {
  return 'https://' + videoHosts.bilibili + '/video/' + id + '/' + (part === '1' ? '' : '?p=' + part);
}
export const PUBLIC_MEDIA_SERVER = 'melo-public-media';
export const MEDIA_PLATFORMS = Object.freeze([
  {id:'instagram', site:'instagram.com', hosts:['www.instagram.com','instagram.com']},
  {id:'youtube', site:'youtube.com', hosts:[videoHosts.youtube,'youtube.com','m.youtube.com','youtu.be']},
  {id:'vimeo', site:'vimeo.com', hosts:['www.vimeo.com','vimeo.com','player.vimeo.com']},
  {id:'bilibili', site:'bilibili.com', hosts:[videoHosts.bilibili,'bilibili.com','m.bilibili.com','b23.tv']},
  {id:'tiktok', site:'tiktok.com', hosts:['www.tiktok.com','tiktok.com','m.tiktok.com','vm.tiktok.com','vt.tiktok.com']},
  {id:'x', site:'x.com', hosts:['x.com','www.x.com','twitter.com','www.twitter.com','mobile.twitter.com']},
  {id:'facebook', site:'facebook.com', hosts:['facebook.com','www.facebook.com','m.facebook.com','fb.watch']},
  {id:'weibo', site:'weibo.com', hosts:['weibo.com','www.weibo.com','m.weibo.cn','weibo.cn']},
  {id:'qqvideo', site:'v.qq.com', hosts:['v.qq.com','m.v.qq.com']},
  {id:'kuaishou', site:'kuaishou.com', hosts:['kuaishou.com','www.kuaishou.com','v.kuaishou.com','www.kwai.com','kwai.com']},
]);
export function mediaPlatformForHost(host) {
  return MEDIA_PLATFORMS.find(platform=>platform.hosts.includes(host));
}
